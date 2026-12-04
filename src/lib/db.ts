import pg from "pg";

// Small query interface used by the routes: prepare(sql).bind(...).first() / .all() / .run(),
// and batch([...]) to run several statements in one transaction.
// SQL uses "?" (or "?1", "?2" to repeat a value); they are turned into PostgreSQL's $1, $2.

export interface RunResult {
  meta: { changes: number; last_row_id: number | null };
}

export interface Stmt {
  bind(...values: unknown[]): Stmt;
  first<T = Record<string, any>>(): Promise<T | null>;
  all<T = Record<string, any>>(): Promise<{ results: T[] }>;
  run(): Promise<RunResult>;
}

export interface Database {
  prepare(sql: string): Stmt;
  /** Runs the statements in order inside one transaction. `lock` serialises batches that share the same key. */
  batch(stmts: Stmt[], opts?: { lock?: string }): Promise<RunResult[]>;
}

// BIGINT (ids, timestamps, COUNT) and NUMERIC (SUM) arrive as strings by default: return numbers.
pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1700, (v) => Number(v));

/** "?" → $n in order; "?n" → $n. Skips quoted strings. */
export function toPg(sql: string): string {
  let out = "";
  let n = 0;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (c === "'") {
      const j = sql.indexOf("'", i + 1);
      const end = j < 0 ? sql.length : j;
      out += sql.slice(i, end + 1);
      i = end;
      continue;
    }
    if (c === "?") {
      let k = i + 1;
      while (k < sql.length && sql[k] >= "0" && sql[k] <= "9") k++;
      out += "$" + (k > i + 1 ? sql.slice(i + 1, k) : String(++n));
      i = k - 1;
      continue;
    }
    out += c;
  }
  return out;
}

type Queryable = { query: (text: string, values: unknown[]) => Promise<pg.QueryResult> };

class PgStmt implements Stmt {
  values: unknown[] = [];
  constructor(private db: PgDatabase, readonly sql: string) {}
  bind(...values: unknown[]): Stmt {
    const s = new PgStmt(this.db, this.sql);
    s.values = values.map((v) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v));
    return s;
  }
  exec(q: Queryable = this.db.pool) {
    return q.query(this.sql, this.values);
  }
  async first<T>(): Promise<T | null> {
    return ((await this.exec()).rows[0] as T) ?? null;
  }
  async all<T>(): Promise<{ results: T[] }> {
    return { results: (await this.exec()).rows as T[] };
  }
  async run(): Promise<RunResult> {
    return toRun(await this.exec());
  }
}

function toRun(r: pg.QueryResult): RunResult {
  const id = r.rows?.[0]?.id;
  return { meta: { changes: r.rowCount ?? 0, last_row_id: typeof id === "number" ? id : null } };
}

export class PgDatabase implements Database {
  constructor(readonly pool: pg.Pool) {}
  prepare(sql: string): Stmt {
    return new PgStmt(this, toPg(sql));
  }
  async batch(stmts: Stmt[], opts: { lock?: string } = {}): Promise<RunResult[]> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (opts.lock) await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [opts.lock]);
      const out: RunResult[] = [];
      for (const s of stmts) out.push(toRun(await (s as PgStmt).exec(client)));
      await client.query("COMMIT");
      return out;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
}

/** True for a unique-constraint violation (PostgreSQL error 23505). */
export function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string })?.code === "23505";
}
