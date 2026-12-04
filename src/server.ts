import http from "node:http";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { PgDatabase } from "./lib/db";
import { CLIENT_IP_HEADER, Env } from "./lib/util";
import { handle } from "./index";

// ---- configuration (environment variables) ----
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || "0.0.0.0";
const DATABASE_URL = process.env.DATABASE_URL;
/** Public address students use, e.g. https://exam.example.com. Needed behind a tunnel/proxy. */
const PUBLIC_URL = (process.env.PUBLIC_URL || "").replace(/\/+$/, "");
/** "1" when a reverse proxy or tunnel (cloudflared, nginx) sits in front: trust its client-IP headers. */
const TRUST_PROXY = /^(1|true|yes)$/i.test(process.env.TRUST_PROXY || "");
const MAX_BODY = 3 * 1024 * 1024;
const APP_DIR = process.env.APP_DIR || process.cwd();

if (!DATABASE_URL) {
  console.error("DATABASE_URL is not set (e.g. postgres://exam:secret@host:5432/exam)");
  process.exit(1);
}

const pool = new pg.Pool({
  connectionString: DATABASE_URL,
  max: Number(process.env.PG_POOL_MAX || 20),
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
});
pool.on("error", (err) => console.error("postgres pool error:", err.message));
const env: Env = { DB: new PgDatabase(pool), ADMIN_USERNAME: process.env.ADMIN_USERNAME || "admin", ADMIN_PASSWORD: process.env.ADMIN_PASSWORD };

// ---- migrations: run every migrations/*.sql once, in name order ----
async function migrate() {
  const dir = join(APP_DIR, "migrations");
  const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  const c = await pool.connect();
  try {
    await c.query("SELECT pg_advisory_lock(hashtext('exam-protector-migrations'))");
    await c.query("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)");
    const done = new Set((await c.query("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
    for (const f of files) {
      if (done.has(f)) continue;
      console.log(`migration: applying ${f}`);
      await c.query("BEGIN");
      try {
        await c.query(readFileSync(join(dir, f), "utf8"));
        await c.query("INSERT INTO schema_migrations (name, applied_at) VALUES ($1, $2)", [f, Date.now()]);
        await c.query("COMMIT");
      } catch (e) {
        await c.query("ROLLBACK");
        throw e;
      }
      if (f === files[0] && process.env.SEED_DEMO === "1") {
        console.log("migration: loading demo data (SEED_DEMO=1)");
        await c.query(readFileSync(join(APP_DIR, "scripts", "seed.sql"), "utf8"));
      }
    }
  } finally {
    await c.query("SELECT pg_advisory_unlock(hashtext('exam-protector-migrations'))").catch(() => {});
    c.release();
  }
}

// ---- housekeeping: old rate-limit rows and expired admin sessions ----
async function cleanup() {
  const now = Date.now();
  try {
    await pool.query("DELETE FROM rate_limits WHERE window_start < $1", [now - 24 * 3600_000]);
    await pool.query("DELETE FROM admin_sessions WHERE expires_at < $1", [now]);
  } catch (e) {
    console.error("cleanup failed:", (e as Error).message);
  }
}

// ---- Node request → web Request → handler → Node response ----
function firstHeader(v: string | string[] | undefined): string {
  return (Array.isArray(v) ? v[0] : v || "").split(",")[0].trim();
}

function baseUrl(req: http.IncomingMessage): string {
  if (PUBLIC_URL) return PUBLIC_URL;
  const proto = (TRUST_PROXY && firstHeader(req.headers["x-forwarded-proto"])) || "http";
  const host = (TRUST_PROXY && firstHeader(req.headers["x-forwarded-host"])) || req.headers.host || `localhost:${PORT}`;
  return `${proto}://${host}`;
}

function clientIpOf(req: http.IncomingMessage): string {
  if (TRUST_PROXY) {
    const ip = firstHeader(req.headers["cf-connecting-ip"]) || firstHeader(req.headers["x-real-ip"]) || firstHeader(req.headers["x-forwarded-for"]);
    if (ip) return ip;
  }
  return req.socket.remoteAddress || "local";
}

class TooLarge extends Error {}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new TooLarge());
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function onRequest(req: http.IncomingMessage, res: http.ServerResponse) {
  try {
    const url = new URL(req.url || "/", baseUrl(req));
    if (url.pathname === "/healthz") {
      await pool.query("SELECT 1");
      res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" }).end("ok");
      return;
    }
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || k.startsWith(":")) continue;
      if (Array.isArray(v)) for (const x of v) headers.append(k, x);
      else headers.set(k, v);
    }
    headers.set(CLIENT_IP_HEADER, clientIpOf(req)); // overwrites anything the client sent
    const method = req.method || "GET";
    const body = method === "GET" || method === "HEAD" ? undefined : new Uint8Array(await readBody(req));
    const request = new Request(url, { method, headers, body });

    const response = await handle(request, env);

    const out: Record<string, string | string[]> = {};
    response.headers.forEach((v, k) => {
      if (k !== "set-cookie") out[k] = v;
    });
    const cookies = response.headers.getSetCookie();
    if (cookies.length) out["set-cookie"] = cookies;
    const buf = method === "HEAD" || !response.body ? null : Buffer.from(await response.arrayBuffer());
    if (buf) out["content-length"] = String(buf.length);
    res.writeHead(response.status, out);
    res.end(buf);
  } catch (err) {
    if (err instanceof TooLarge) {
      if (!res.headersSent) res.writeHead(413, { "Content-Type": "text/plain" }).end("Request too large");
      return;
    }
    console.error(err);
    if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Server error. Please try again.", code: "server_error" }));
  }
}

async function main() {
  await migrate();
  await cleanup();
  const timer = setInterval(cleanup, 15 * 60_000);
  timer.unref();

  const server = http.createServer(onRequest);
  server.keepAliveTimeout = 65_000; // longer than common proxy/tunnel idle timeouts
  server.headersTimeout = 66_000;
  server.requestTimeout = 30_000;
  server.listen(PORT, HOST, () => console.log(`exam-protector listening on http://${HOST}:${PORT}${PUBLIC_URL ? ` (public URL ${PUBLIC_URL})` : ""}`));

  const stop = (sig: string) => {
    console.log(`${sig}: shutting down`);
    server.close(() => pool.end().finally(() => process.exit(0)));
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
}

main().catch((err) => {
  console.error("startup failed:", err);
  process.exit(1);
});
