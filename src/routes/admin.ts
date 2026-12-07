import {
  Env, HttpError, json, readJson, getCookie, cookie, randomToken, sha256, hashPassword, verifyPassword,
  randomPin, clientIp, rateLimited, rateHit, str, int,
} from "../lib/util";
import { isUniqueViolation, type Database } from "../lib/db";
import {
  ExamRow, getExam, sweepExam, baseRemaining, attemptRemaining, finalizeAttempt, logEvent, examListIds, IN_EXAM_LISTS, CURRENT, roster, saveRoster, perStudent,
} from "../lib/exam";

const SESSION_COOKIE = "ep_admin";
const SESSION_MS = 12 * 60 * 60_000;

// ---------- auth ----------

async function ensureSeedAdmin(env: Env) {
  const any = await env.DB.prepare("SELECT 1 FROM admins LIMIT 1").first();
  if (any) return;
  if (!env.ADMIN_USERNAME || !env.ADMIN_PASSWORD) return;
  await env.DB.prepare("INSERT INTO admins (username, password_hash, created_at) VALUES (?, ?, ?) ON CONFLICT (username) DO NOTHING")
    .bind(env.ADMIN_USERNAME, await hashPassword(env.ADMIN_PASSWORD), Date.now())
    .run();
}

/** The signed-in account. Examiners can only watch exams; they pick the group they watch on the page. */
export interface Me { id: number; username: string; role: "admin" | "examiner" }

async function currentAdmin(req: Request, env: Env): Promise<Me | null> {
  const token = getCookie(req, SESSION_COOKIE);
  if (!token) return null;
  const row = await env.DB.prepare(
    `SELECT a.id, a.username, a.role
     FROM admin_sessions s JOIN admins a ON a.id = s.admin_id
     WHERE s.token_hash = ? AND s.expires_at > ?`
  )
    .bind(await sha256(token), Date.now())
    .first<{ id: number; username: string; role: "admin" | "examiner" }>();
  if (!row) return null;
  return { id: Number(row.id), username: row.username, role: row.role };
}


async function login(req: Request, env: Env) {
  const body = await readJson(req);
  const key = `login:${clientIp(req)}`;
  if (await rateLimited(env.DB, key, 10, 10 * 60_000)) throw new HttpError(429, "Too many attempts. Try again in a few minutes.");
  await ensureSeedAdmin(env);
  const row = await env.DB.prepare("SELECT id, password_hash FROM admins WHERE username = ?")
    .bind(String(body.username || ""))
    .first<{ id: number; password_hash: string }>();
  if (!row || !(await verifyPassword(String(body.password || ""), row.password_hash))) {
    await rateHit(env.DB, key, 10 * 60_000);
    throw new HttpError(401, "Wrong username or password");
  }
  const token = randomToken();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM admin_sessions WHERE expires_at < ?").bind(Date.now()),
    env.DB.prepare("INSERT INTO admin_sessions (token_hash, admin_id, expires_at) VALUES (?, ?, ?)")
      .bind(await sha256(token), row.id, Date.now() + SESSION_MS),
  ]);
  return json({ ok: true }, 200, { "set-cookie": cookie(req, SESSION_COOKIE, token, { maxAge: SESSION_MS / 1000, sameSite: "Strict" }) });
}

async function logout(req: Request, env: Env) {
  const token = getCookie(req, SESSION_COOKIE);
  if (token) await env.DB.prepare("DELETE FROM admin_sessions WHERE token_hash = ?").bind(await sha256(token)).run();
  return json({ ok: true }, 200, { "set-cookie": cookie(req, SESSION_COOKIE, "", { maxAge: 0, sameSite: "Strict" }) });
}

async function changePassword(req: Request, env: Env, admin: { id: number }) {
  const body = await readJson(req);
  const row = await env.DB.prepare("SELECT password_hash FROM admins WHERE id = ?").bind(admin.id).first<{ password_hash: string }>();
  if (!row || !(await verifyPassword(String(body.current || ""), row.password_hash))) throw new HttpError(400, "Current password is wrong");
  const next = String(body.next || "");
  if (next.length < 8) throw new HttpError(400, "New password must be at least 8 characters");
  const token = getCookie(req, SESSION_COOKIE)!;
  await env.DB.batch([
    env.DB.prepare("UPDATE admins SET password_hash = ? WHERE id = ?").bind(await hashPassword(next), admin.id),
    // sign out every other session
    env.DB.prepare("DELETE FROM admin_sessions WHERE admin_id = ? AND token_hash != ?").bind(admin.id, await sha256(token)),
  ]);
  return json({ ok: true });
}

// ---------- helpers ----------

async function mustExam(env: Env, id: number): Promise<ExamRow> {
  const e = await getExam(env.DB, id);
  if (!e) throw new HttpError(404, "Exam not found");
  return e;
}

function examSummary(e: ExamRow) {
  return {
    id: e.id, title: e.title, durationMin: e.duration_min, pin: e.pin, enabled: !!e.enabled, state: e.state,
    questionCount: e.question_count,
    boardVisible: !!e.board_visible, boardNameMode: e.board_name_mode,
    remainingMs: Math.max(0, baseRemaining(e)),
  };
}

interface QIn { type: string; text: string; options: string[]; correct: number }

export function validateQuestions(input: unknown): QIn[] {
  if (!Array.isArray(input)) throw new HttpError(400, "questions must be a list");
  if (input.length > 500) throw new HttpError(400, "Too many questions (max 500)");
  return input.map((q: any, i: number) => {
    const n = `Question ${i + 1}`;
    const type = q?.type === "tf" ? "tf" : q?.type === "mcq" ? "mcq" : null;
    if (!type) throw new HttpError(400, `${n}: type must be "mcq" or "tf"`);
    const text = str(q.text, 5000, `${n} text`);
    let options: string[];
    if (type === "tf") options = ["True", "False"];
    else {
      if (!Array.isArray(q.options)) throw new HttpError(400, `${n}: options missing`);
      options = q.options.map((o: unknown) => (typeof o === "string" ? o.trim() : "")).filter(Boolean);
      if (options.length !== q.options.length) throw new HttpError(400, `${n}: options cannot be empty`);
      if (options.length < 2 || options.length > 6) throw new HttpError(400, `${n}: needs 2–6 options`);
      if (options.some((o) => o.length > 1000)) throw new HttpError(400, `${n}: option too long`);
    }
    const correct = int(q.correct, 0, options.length - 1, `${n} correct answer`);
    return { type, text, options, correct };
  });
}

/** Validate a list of student-list ids and store them as the exam's lists. */
async function parseListIds(env: Env, v: unknown): Promise<number[]> {
  if (v === null || v === undefined) return [];
  if (!Array.isArray(v) || v.length > 50) throw new HttpError(400, "Bad student list selection");
  const ids = [...new Set(v.map((x) => int(x, 1, 1e12, "listId")))];
  if (ids.length) {
    const { results } = await env.DB.prepare(`SELECT id FROM student_lists WHERE id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all();
    if (results.length !== ids.length) throw new HttpError(400, "Student list not found");
  }
  return ids;
}

async function hasAttempts(env: Env, examId: number) {
  return !!(await env.DB.prepare("SELECT 1 FROM attempts WHERE exam_id = ? LIMIT 1").bind(examId).first());
}

// ---------- exams ----------

async function listExams(env: Env) {
  const { results } = await env.DB.prepare(
    `SELECT e.*, (SELECT COUNT(*) FROM questions q WHERE q.exam_id = e.id) AS qcount,
            (SELECT string_agg(l.name, ' · ' ORDER BY l.name) FROM exam_lists x JOIN student_lists l ON l.id = x.list_id WHERE x.exam_id = e.id) AS list_names,
            (SELECT string_agg(x.list_id::text, ',') FROM exam_lists x WHERE x.exam_id = e.id) AS list_ids
     FROM exams e ORDER BY e.created_at DESC, e.id DESC`
  ).all<ExamRow & { qcount: number; list_names: string | null; list_ids: string | null }>();
  return json({
    exams: results.map((e) => ({
      ...examSummary(e), bankSize: e.qcount, perStudent: perStudent(e, e.qcount), listNames: e.list_names,
      listIds: e.list_ids ? e.list_ids.split(",").map(Number) : [],
    })),
  });
}

async function createExam(req: Request, env: Env) {
  const b = await readJson(req);
  const title = str(b.title, 200, "Title");
  const duration = int(b.durationMin, 1, 600, "Time limit");
  const listIds = await parseListIds(env, b.listIds);
  // One statement: the exam and its list links are created together or not at all.
  const row = await env.DB.prepare(
    `WITH e AS (INSERT INTO exams (title, duration_min, pin, created_at) VALUES (?, ?, ?, ?) RETURNING id),
          l AS (INSERT INTO exam_lists (exam_id, list_id) SELECT e.id, v::bigint FROM e, jsonb_array_elements_text(?::jsonb) AS v)
     SELECT id FROM e`
  ).bind(title, duration, randomPin(), Date.now(), JSON.stringify(listIds)).first<{ id: number }>();
  return json({ id: row!.id });
}

/** Copy an exam (settings, question bank, linked lists) under a new PIN, switched off and not started. */
async function duplicateExam(env: Env, id: number) {
  const e = await mustExam(env, id);
  const db = env.DB;
  const title = (e.title + " (copy)").slice(0, 200);
  // One statement: exam, questions and list links are copied together or not at all.
  const row = await db.prepare(
    `WITH e AS (
       INSERT INTO exams (title, duration_min, pin, enabled, board_visible, board_name_mode, question_count, created_at)
       SELECT ?1::text, duration_min, ?2::text, 0, board_visible, board_name_mode, question_count, ?3::bigint FROM exams WHERE id = ?4::bigint RETURNING id),
     q AS (
       INSERT INTO questions (exam_id, position, type, text, options, correct)
       SELECT e.id, q.position, q.type, q.text, q.options, q.correct FROM e, questions q WHERE q.exam_id = ?4::bigint),
     l AS (
       INSERT INTO exam_lists (exam_id, list_id) SELECT e.id, x.list_id FROM e, exam_lists x WHERE x.exam_id = ?4::bigint)
     SELECT id FROM e`
  ).bind(title, randomPin(), Date.now(), id).first<{ id: number }>();
  return json({ id: row!.id, title });
}

async function getExamDetail(env: Env, id: number) {
  const e = await mustExam(env, id);
  const { results } = await env.DB.prepare("SELECT type, text, options, correct FROM questions WHERE exam_id = ? ORDER BY position")
    .bind(id).all<{ type: string; text: string; options: string; correct: number }>();
  return json({
    exam: { ...examSummary(e), listIds: await examListIds(env.DB, id) },
    locked: await hasAttempts(env, id),
    questions: results.map((q) => ({ ...q, options: JSON.parse(q.options) })),
  });
}

async function updateExam(req: Request, env: Env, id: number) {
  const e = await mustExam(env, id);
  const b = await readJson(req);
  const title = b.title !== undefined ? str(b.title, 200, "Title") : e.title;
  const duration = b.durationMin !== undefined ? int(b.durationMin, 1, 600, "Time limit") : e.duration_min;
  const enabled = b.enabled !== undefined ? (b.enabled ? 1 : 0) : e.enabled;
  const boardVisible = b.boardVisible !== undefined ? (b.boardVisible ? 1 : 0) : e.board_visible;
  const mode = b.boardNameMode !== undefined ? String(b.boardNameMode) : e.board_name_mode;
  if (!["full", "short", "id"].includes(mode)) throw new HttpError(400, "Bad name display mode");
  let questionCount = e.question_count;
  if (b.questionCount !== undefined) {
    questionCount = b.questionCount === null || b.questionCount === "" || b.questionCount === 0 ? null : int(b.questionCount, 1, 500, "Questions per student");
    if (questionCount !== e.question_count && (await hasAttempts(env, id)))
      throw new HttpError(409, "Students already joined this exam. Reset the exam before changing how many questions each student gets.");
  }
  const listIds = b.listIds !== undefined ? await parseListIds(env, b.listIds) : null;
  if (duration !== e.duration_min && e.state !== "idle")
    throw new HttpError(409, "Time limit can't change after the exam has started. Use “add extra time” per student instead.");
  const stmts = [
    env.DB.prepare(
      "UPDATE exams SET title = ?, duration_min = ?, enabled = ?, board_visible = ?, board_name_mode = ?, question_count = ? WHERE id = ?"
    ).bind(title, duration, enabled, boardVisible, mode, questionCount, id),
  ];
  if (listIds) {
    const wanted = JSON.stringify(listIds);
    stmts.push(
      // Unlink lists that were unticked, but never one whose students already joined.
      // The check is part of the DELETE itself, so a student joining at the same moment can't slip through.
      env.DB.prepare(
        `DELETE FROM exam_lists WHERE exam_id = ?1 AND list_id NOT IN (SELECT v::bigint FROM jsonb_array_elements_text(?2::jsonb) AS v)
           AND NOT EXISTS (SELECT 1 FROM attempts a JOIN list_students s ON s.id = a.list_student_id
                           WHERE a.exam_id = ?1 AND s.list_id = exam_lists.list_id)`
      ).bind(id, wanted),
      env.DB.prepare(
        "INSERT INTO exam_lists (exam_id, list_id) SELECT ?, v::bigint FROM jsonb_array_elements_text(?::jsonb) AS v ON CONFLICT DO NOTHING"
      ).bind(id, wanted)
    );
  }
  // Same lock as a student joining this exam, so a join and an unlink can't interleave.
  await env.DB.batch(stmts, { lock: `exam:${id}` });
  if (listIds) {
    const kept = (await examListIds(env.DB, id)).filter((l) => !listIds.includes(l));
    if (kept.length)
      throw new HttpError(409, "Settings saved, but a list you unticked was kept: its students already joined this exam. Reset the exam to remove it.");
  }
  return json({ ok: true });
}

async function deleteExam(env: Env, me: Me, id: number) {
  const e = await mustExam(env, id);
  await saveVersion(env, me, await sweepExam(env.DB, e), "exam_deleted");
  await env.DB.batch([
    env.DB.prepare("DELETE FROM events WHERE exam_id = ?").bind(id),
    env.DB.prepare("DELETE FROM answers WHERE attempt_id IN (SELECT id FROM attempts WHERE exam_id = ?)").bind(id),
    env.DB.prepare("DELETE FROM attempts WHERE exam_id = ?").bind(id),
    env.DB.prepare("DELETE FROM questions WHERE exam_id = ?").bind(id),
    env.DB.prepare("DELETE FROM exams WHERE id = ?").bind(id),
  ]);
  return json({ ok: true });
}

async function saveQuestions(req: Request, env: Env, id: number) {
  await mustExam(env, id);
  if (await hasAttempts(env, id))
    throw new HttpError(409, "Students already joined this exam. Reset the exam before editing questions.");
  const qs = validateQuestions((await readJson(req)).questions);
  const stmts = [env.DB.prepare("DELETE FROM questions WHERE exam_id = ?").bind(id)];
  qs.forEach((q, i) =>
    stmts.push(
      env.DB.prepare("INSERT INTO questions (exam_id, position, type, text, options, correct) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(id, i, q.type, q.text, JSON.stringify(q.options), q.correct)
    )
  );
  await env.DB.batch(stmts);
  return json({ ok: true, count: qs.length });
}

async function control(req: Request, env: Env, me: Me, id: number) {
  const e = await mustExam(env, id);
  const { action } = await readJson(req);
  const now = Date.now();
  const db = env.DB;
  switch (action) {
    case "start": {
      if (e.state === "paused") return control2(db, e, "resume", now);
      if (e.state !== "idle") throw new HttpError(409, `Exam is already ${e.state}`);
      await startExam(db, e, now);
      break;
    }
    case "pause":
    case "resume":
    case "end":
      return control2(db, e, action, now);
    case "reopen": {
      // Back to the waiting room for students who have not sat it yet. Submitted marks are kept,
      // and those students stay locked out unless the admin resets them one by one.
      if (e.state !== "ended") throw new HttpError(409, "Only an ended exam can be reopened");
      await db.batch([
        db.prepare(
          "UPDATE exams SET state = 'idle', enabled = 1, started_at = NULL, paused_at = NULL, paused_total_ms = 0, ended_at = NULL WHERE id = ? AND state = 'ended'"
        ).bind(id),
        db.prepare("DELETE FROM exam_roster WHERE exam_id = ?").bind(id), // open again: back to the lists as they are
      ]);
      await logEvent(db, id, null, "exam_reopened", "info", `🔁 ${e.title} reopened – submitted marks are kept`);
      break;
    }
    case "reset": {
      await saveVersion(env, me, await sweepExam(db, e), "exam_reset");
      await db.batch([
        db.prepare("DELETE FROM answers WHERE attempt_id IN (SELECT id FROM attempts WHERE exam_id = ?)").bind(id),
        db.prepare("DELETE FROM attempts WHERE exam_id = ?").bind(id),
        db.prepare("DELETE FROM events WHERE exam_id = ?").bind(id),
        db.prepare("DELETE FROM exam_roster WHERE exam_id = ?").bind(id),
        db.prepare("UPDATE exams SET state = 'idle', started_at = NULL, paused_at = NULL, paused_total_ms = 0, ended_at = NULL WHERE id = ?").bind(id),
      ]);
      break;
    }
    default:
      throw new HttpError(400, "Unknown action");
  }
  return json({ ok: true });
}

async function startExam(db: Database, e: ExamRow, now: number) {
  const q = await db.prepare("SELECT COUNT(*) AS n FROM questions WHERE exam_id = ?").bind(e.id).first<{ n: number }>();
  if (!q?.n) throw new HttpError(409, `“${e.title}” has no questions`);
  if (e.question_count && e.question_count > q.n)
    throw new HttpError(409, `“${e.title}” is set to ${e.question_count} questions per student but its bank has only ${q.n}`);
  if (!(await examListIds(db, e.id)).length) throw new HttpError(409, `“${e.title}” has no student list`);
  await db.prepare("UPDATE exams SET state = 'running', started_at = ?, paused_at = NULL, paused_total_ms = 0, enabled = 1 WHERE id = ? AND state = 'idle'")
    .bind(now, e.id).run();
  await logEvent(db, e.id, null, "exam_started", "info", `▶️ ${e.title} started`);
}

async function control2(db: Database, e: ExamRow, action: string, now: number) {
  if (action === "pause") {
    if (e.state !== "running") throw new HttpError(409, "Exam is not running");
    await db.prepare("UPDATE exams SET state = 'paused', paused_at = ? WHERE id = ?").bind(now, e.id).run();
    await logEvent(db, e.id, null, "exam_paused", "info", `⏸ ${e.title} paused`);
  } else if (action === "resume") {
    if (e.state !== "paused") throw new HttpError(409, "Exam is not paused");
    await db.prepare("UPDATE exams SET state = 'running', paused_total_ms = paused_total_ms + ?, paused_at = NULL WHERE id = ?")
      .bind(now - (e.paused_at ?? now), e.id).run();
    await logEvent(db, e.id, null, "exam_resumed", "info", `▶️ ${e.title} resumed`);
  } else if (action === "end") {
    if (e.state === "ended") throw new HttpError(409, "Exam already ended");
    if (e.state === "idle") throw new HttpError(409, "Exam has not started");
    const pausedExtra = e.state === "paused" ? now - (e.paused_at ?? now) : 0;
    await db.batch([
      db.prepare("UPDATE exams SET state = 'ended', ended_at = ?, paused_at = NULL, paused_total_ms = paused_total_ms + ? WHERE id = ?")
        .bind(now, pausedExtra, e.id),
      saveRoster(db, e.id),
    ]);
    await logEvent(db, e.id, null, "exam_ended", "info", `⏹ ${e.title} ended by admin`);
    const ended = (await getExam(db, e.id))!;
    await sweepExam(db, ended, now);
  }
  return json({ ok: true });
}

async function startAll(env: Env) {
  const { results } = await env.DB.prepare("SELECT * FROM exams WHERE enabled = 1 AND state IN ('idle','paused')").all<ExamRow>();
  const started: string[] = [];
  const skipped: string[] = [];
  const now = Date.now();
  for (const e of results) {
    try {
      if (e.state === "paused") await control2(env.DB, e, "resume", now);
      else await startExam(env.DB, e, now);
      started.push(e.title);
    } catch (err: any) {
      skipped.push(`${e.title}: ${err.message}`);
    }
  }
  return json({ ok: true, started, skipped });
}

async function regeneratePin(env: Env, id: number) {
  await mustExam(env, id);
  const pin = randomPin();
  await env.DB.prepare("UPDATE exams SET pin = ? WHERE id = ?").bind(pin, id).run();
  return json({ pin });
}

// ---------- live monitoring ----------

async function examCounts(env: Env, e: ExamRow) {
  const c = await env.DB.prepare(
    `SELECT COUNT(*) AS joined,
            COUNT(*) FILTER (WHERE a.status = 'submitted') AS submitted,
            COUNT(*) FILTER (WHERE a.status = 'active' AND (a.locked = 1 OR a.violations > 0)) AS flagged,
            COUNT(*) FILTER (WHERE a.status = 'active') AS active
     FROM attempts a WHERE a.exam_id = ?`
  ).bind(e.id).first<{ joined: number; submitted: number | null; flagged: number | null; active: number | null }>();
  const total =
    (await env.DB.prepare(`SELECT COUNT(*) AS n FROM (${roster(e)}) s`).first<{ n: number }>())?.n || 0;
  return { total, joined: c?.joined || 0, submitted: c?.submitted || 0, flagged: c?.flagged || 0, active: c?.active || 0 };
}

async function overview(env: Env) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM exams WHERE enabled = 1 OR state IN ('running','paused') ORDER BY created_at, id"
  ).all<ExamRow>();
  const cards = [];
  const swept: ExamRow[] = [];
  for (let e of results) {
    e = await sweepExam(env.DB, e);
    swept.push(e);
    cards.push({ ...examSummary(e), ...(await examCounts(env, e)) });
  }
  // Flagged students of these exams (same rule as the cards' "flagged" count), for the group filter.
  const ids = JSON.stringify(results.map((e) => e.id));
  const { results: flagged } = await env.DB.prepare(
    `SELECT a.id AS "attemptId", a.exam_id AS "examId", e.title AS exam, a.student_name AS name, a.student_code AS code,
            l.name AS "group", a.violations, a.locked
     FROM attempts a JOIN exams e ON e.id = a.exam_id
     LEFT JOIN list_students s ON s.id = a.list_student_id
     LEFT JOIN student_lists l ON l.id = s.list_id
     WHERE a.status = 'active' AND (a.locked = 1 OR a.violations > 0)
       AND a.exam_id IN (SELECT v::bigint FROM jsonb_array_elements_text(?::jsonb) AS v)
     ORDER BY l.name, a.locked DESC, a.violations DESC, a.student_name`
  ).bind(ids).all();
  // Each exam's groups with that group's own numbers, so the page can show one group's view of every exam.
  // (each exam's students and groups as in roster())
  const { results: byGroup } = swept.length ? await env.DB.prepare(
    `SELECT s.exam_id AS "examId", s.grp AS "group", COUNT(*) AS total, COUNT(a.id) AS joined,
            COUNT(a.id) FILTER (WHERE a.status = 'submitted') AS submitted,
            COUNT(a.id) FILTER (WHERE a.status = 'active' AND (a.locked = 1 OR a.violations > 0)) AS flagged,
            COUNT(a.id) FILTER (WHERE a.status = 'active') AS active
     FROM (${swept.map((e) => `SELECT ${Number(e.id)}::bigint AS exam_id, r.* FROM (${roster(e)}) r`).join(" UNION ALL ")}) s
     LEFT JOIN attempts a ON a.list_student_id = s.sid AND a.exam_id = s.exam_id
     GROUP BY 1, 2 ORDER BY 2`
  ).all<{ examId: number; group: string; total: number; joined: number; submitted: number; flagged: number; active: number }>()
    : { results: [] };
  for (const c of cards as any[]) {
    c.groups = byGroup.filter((g) => Number(g.examId) === Number(c.id)).map(({ examId, ...g }) => ({
      ...g, total: Number(g.total), joined: Number(g.joined), submitted: Number(g.submitted), flagged: Number(g.flagged), active: Number(g.active),
    }));
  }
  const groups = [...new Set(byGroup.map((g) => g.group))].sort((a, b) => a.localeCompare(b));
  // Every group that exists, so a device can forget a remembered group that was deleted or renamed.
  const { results: all } = await env.DB.prepare("SELECT DISTINCT name FROM student_lists").all<{ name: string }>();
  return json({ exams: cards, flagged, groups, allGroups: all.map((r) => r.name) });
}

async function monitor(env: Env, id: number, url: URL) {
  let e = await mustExam(env, id);
  e = await sweepExam(env.DB, e);
  const now = Date.now();
  const since = Number(url.searchParams.get("since") || 0);
  const { results: rows } = await env.DB.prepare(
    // A student who joined is shown with the name and ID they joined with; the group is the list's
    // (as saved when the exam ended, or as it is now), so a renamed list stays one group.
    `SELECT s.sid, COALESCE(a.student_name, s.name) AS name, CASE WHEN a.id IS NULL THEN s.code ELSE a.student_code END AS code,
            s.grp,
            a.id AS aid, a.status, a.locked, a.violations, a.strikes, a.extra_ms, a.score, a.max_score,
            a.last_seen, a.submitted_at, a.submit_reason,
            (SELECT COUNT(*) FROM answers x WHERE x.attempt_id = a.id AND x.choice IS NOT NULL) AS answered
     FROM (${roster(e)}) s
     LEFT JOIN attempts a ON a.list_student_id = s.sid AND a.exam_id = ?
     ORDER BY s.grp, s.list_id, s.pos`
  ).bind(id).all<any>();
  const qcount = (await env.DB.prepare("SELECT COUNT(*) AS n FROM questions WHERE exam_id = ?").bind(id).first<{ n: number }>())?.n || 0;
  const students = rows.map((r) => {
    let status = "not_joined";
    if (r.aid) {
      if (r.status === "submitted") status = "submitted";
      else if (r.locked) status = "locked";
      else if (e.state === "idle") status = "waiting";
      else status = r.violations > 0 ? "flagged" : "answering";
    }
    return {
      studentId: r.sid, name: r.name, code: r.code, group: r.grp, attemptId: r.aid, status,
      violations: r.violations || 0, strikes: r.strikes || 0, extraMin: Math.round((r.extra_ms || 0) / 60000),
      answered: r.answered || 0, score: r.score, maxScore: r.max_score, lastSeen: r.last_seen,
      submittedAt: r.submitted_at, submitReason: r.submit_reason,
      remainingMs: r.aid && r.status === "active" ? Math.max(0, attemptRemaining(e, { extra_ms: r.extra_ms })) : null,
    };
  });
  // Each alert carries the group (student list) of the student it is about, for the group filter.
  // Exam-wide alerts (exam started, paused…) and alerts of reset attempts have no group.
  const EVENT_COLS = `SELECT ev.id, ev.kind, ev.level, ev.message, ev.created_at, l.name AS grp
     FROM events ev
     LEFT JOIN attempts a ON a.id = ev.attempt_id
     LEFT JOIN list_students s ON s.id = a.list_student_id
     LEFT JOIN student_lists l ON l.id = s.list_id`;
  const { results: events } = since
    ? await env.DB.prepare(`${EVENT_COLS} WHERE ev.exam_id = ? AND ev.id > ? ORDER BY ev.id DESC LIMIT 200`).bind(id, since).all()
    : await env.DB.prepare(`${EVENT_COLS} WHERE ev.exam_id = ? ORDER BY ev.id DESC LIMIT 100`).bind(id).all();
  return json({ exam: examSummary(e), counts: await examCounts(env, e), questionCount: perStudent(e, qcount), students, events, now });
}

async function attemptAction(req: Request, env: Env, me: Me, attemptId: number, action: string) {
  const db = env.DB;
  if (me.role === "examiner" && !["lock", "unlock", "extra"].includes(action)) throw new HttpError(403, "Only an admin can do this");
  const a = await db.prepare("SELECT * FROM attempts WHERE id = ?").bind(attemptId).first<any>();
  if (!a) throw new HttpError(404, "Attempt not found");
  const e = (await getExam(db, a.exam_id))!;
  const by = me.role === "examiner" ? `examiner ${me.username}` : "admin";
  switch (action) {
    case "lock":
      await db.prepare("UPDATE attempts SET locked = 1 WHERE id = ?").bind(a.id).run();
      await logEvent(db, e.id, a.id, "locked", "alert", `🔒 ${e.title} – ${a.student_name} locked by ${by}`);
      break;
    case "unlock":
      await db.prepare("UPDATE attempts SET locked = 0, strikes = 0 WHERE id = ?").bind(a.id).run();
      await logEvent(db, e.id, a.id, "unlocked", "info", `🔓 ${e.title} – ${a.student_name} unlocked by ${by}`);
      break;
    case "extra": {
      const b = await readJson(req);
      const minutes = int(b.minutes, 1, 240, "Minutes");
      if (a.status !== "active") throw new HttpError(409, "This student has already submitted");
      if (e.state === "ended") throw new HttpError(409, "The exam has ended");
      await db.prepare("UPDATE attempts SET extra_ms = extra_ms + ? WHERE id = ?").bind(minutes * 60_000, a.id).run();
      await logEvent(db, e.id, a.id, "extra_time", "info", `⏱ ${e.title} – ${a.student_name} got +${minutes} min`);
      break;
    }
    case "reset":
      await saveVersion(env, me, e, "student_reset", a.student_name, a.id);
      await db.batch([
        db.prepare("DELETE FROM answers WHERE attempt_id = ?").bind(a.id),
        db.prepare("DELETE FROM attempts WHERE id = ?").bind(a.id),
      ]);
      await logEvent(db, e.id, null, "reset", "info", `♻️ ${e.title} – ${a.student_name} was reset (name freed)`);
      break;
    case "submit":
      if (a.status !== "active") throw new HttpError(409, "Already submitted");
      await finalizeAttempt(db, e, a, "exam_ended");
      break;
    default:
      throw new HttpError(400, "Unknown action");
  }
  return json({ ok: true });
}

async function results(env: Env, id: number) {
  let e = await mustExam(env, id);
  e = await sweepExam(env.DB, e);
  return json(await buildResults(env, e));
}

/** The results of exam `e`. With `onlyAttempt`, just that student's row. */
async function buildResults(env: Env, e: ExamRow, onlyAttempt?: number) {
  const id = e.id;
  const { results: qs } = await env.DB.prepare("SELECT id, position, text, options, correct FROM questions WHERE exam_id = ? ORDER BY position")
    .bind(id).all<any>();
  const { results: rows } = await env.DB.prepare(
    // A student who joined is listed with the name and ID they joined with. The students and groups are
    // the exam's list as it was when the exam ended (or now, if it hasn't), so editing a list later
    // doesn't change it.
    `SELECT COALESCE(a.student_name, s.name) AS name, CASE WHEN a.id IS NULL THEN s.code ELSE a.student_code END AS code,
            s.grp, a.id AS aid, a.status, a.score, a.max_score, a.violations,
            a.joined_at, a.submitted_at, a.submit_reason, a.extra_ms, a.q_order
     FROM (${roster(e)}) s
     LEFT JOIN attempts a ON a.list_student_id = s.sid AND a.exam_id = ?
     WHERE (?::bigint IS NULL OR a.id = ?::bigint)
     ORDER BY s.grp, s.list_id, s.pos`
  ).bind(id, onlyAttempt ?? null, onlyAttempt ?? null).all<any>();
  const { results: ans } = await env.DB.prepare(
    "SELECT x.attempt_id, x.question_id, x.choice FROM answers x JOIN attempts a ON a.id = x.attempt_id WHERE a.exam_id = ?"
  ).bind(id).all<{ attempt_id: number; question_id: number; choice: number | null }>();
  const byAttempt = new Map<number, Map<number, number | null>>();
  for (const r of ans) {
    if (!byAttempt.has(r.attempt_id)) byAttempt.set(r.attempt_id, new Map());
    byAttempt.get(r.attempt_id)!.set(r.question_id, r.choice);
  }
  const letters = "ABCDEF";
  return {
    exam: examSummary(e),
    questions: qs.map((q) => ({ n: q.position + 1, text: q.text, correct: letters[q.correct], options: JSON.parse(q.options) as string[] })),
    rows: rows.map((r) => ({
      name: r.name, code: r.code, group: r.grp,
      status: !r.aid ? "absent" : r.status === "submitted" ? "submitted" : "in progress",
      score: r.score, maxScore: r.max_score, violations: r.violations ?? 0,
      joinedAt: r.joined_at, submittedAt: r.submitted_at, submitReason: r.submit_reason,
      extraMin: r.extra_ms ? Math.round(r.extra_ms / 60000) : 0,
      // One column per bank question: letter chosen, "" = given but unanswered, "-" = not in this student's set
      answers: ((asked: Set<number>) => qs.map((q) => {
        if (!r.aid) return "";
        if (!asked.has(q.id)) return "-";
        const c = byAttempt.get(r.aid)?.get(q.id);
        return c === undefined || c === null ? "" : letters[c];
      }))(new Set<number>(r.q_order ? JSON.parse(r.q_order) : [])),
    })),
  };
}

// ---------- saved result versions ----------

/** Save a copy of the exam's results. Skipped when nobody has joined (nothing to lose). */
async function saveVersion(env: Env, me: Me | null, e: ExamRow, reason: string, note: string | null = null, onlyAttempt?: number) {
  const d = await buildResults(env, e, onlyAttempt);
  const joined = d.rows.filter((r) => r.status !== "absent");
  if (!joined.length && reason !== "manual") return null;
  if (onlyAttempt) d.rows = joined;
  const row = await env.DB.prepare(
    `INSERT INTO result_versions (exam_id, exam_title, reason, note, saved_by, students, submitted, data, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`
  ).bind(e.id, e.title, reason, note, me?.username ?? null, joined.length, joined.filter((r) => r.status === "submitted").length,
    JSON.stringify(d), Date.now()).first<{ id: number }>();
  return row?.id ?? null;
}

async function listVersions(env: Env, examId: number | null) {
  const { results } = await env.DB.prepare(
    `SELECT v.id, v.exam_id AS "examId", v.exam_title AS "examTitle", v.reason, v.note, v.saved_by AS "savedBy",
            v.students, v.submitted, v.created_at AS "createdAt", (e.id IS NOT NULL) AS "examExists"
     FROM result_versions v LEFT JOIN exams e ON e.id = v.exam_id
     WHERE (?::bigint IS NULL OR v.exam_id = ?::bigint) ORDER BY v.id DESC LIMIT 500`
  ).bind(examId, examId).all();
  return json({ versions: results });
}

async function getVersion(env: Env, id: number) {
  const v = await env.DB.prepare(
    `SELECT id, exam_id AS "examId", exam_title AS "examTitle", reason, note, saved_by AS "savedBy", created_at AS "createdAt", data
     FROM result_versions WHERE id = ?`
  ).bind(id).first<any>();
  if (!v) throw new HttpError(404, "Saved copy not found");
  const { data, ...meta } = v;
  return json({ version: meta, ...JSON.parse(data) });
}

// ---------- student lists ----------

async function lists(env: Env) {
  const { results } = await env.DB.prepare(
    `SELECT l.id, l.name, l.created_at, (SELECT COUNT(*) FROM list_students s WHERE s.list_id = l.id AND ${CURRENT}) AS count,
            (SELECT string_agg(e.title, ', ' ORDER BY e.id) FROM exam_lists x JOIN exams e ON e.id = x.exam_id WHERE x.list_id = l.id) AS used_by
     FROM student_lists l ORDER BY l.created_at DESC, l.id DESC`
  ).all();
  return json({ lists: results });
}

function validateStudents(input: unknown, allowEmpty = false) {
  if (!Array.isArray(input) || (!input.length && !allowEmpty)) throw new HttpError(400, "The list has no students");
  if (input.length > 2000) throw new HttpError(400, "Too many students (max 2000)");
  const seen = new Set<string>();
  return input.map((s: any, i: number) => {
    const name = str(s?.name, 200, `Row ${i + 1} name`).normalize("NFC");
    const code = s?.code ? String(s.code).trim().slice(0, 64) || null : null;
    const key = `${name.toLowerCase()}|${code || ""}`;
    if (seen.has(key)) throw new HttpError(400, `Duplicate student: ${name}${code ? ` (${code})` : ""}`);
    seen.add(key);
    return { name, code };
  });
}

async function createList(req: Request, env: Env) {
  const b = await readJson(req);
  const name = str(b.name, 200, "List name");
  const students = validateStudents(b.students);
  const row = await env.DB.prepare(
    `WITH l AS (INSERT INTO student_lists (name, created_at) VALUES (?, ?) RETURNING id),
          s AS (INSERT INTO list_students (list_id, name, student_code, position)
                SELECT l.id, x.name, x.code, x.pos
                FROM l, jsonb_to_recordset(?::jsonb) AS x(name text, code text, pos int))
     SELECT id FROM l`
  ).bind(name, Date.now(), JSON.stringify(students.map((st, pos) => ({ name: st.name, code: st.code, pos })))).first<{ id: number }>();
  const id = row!.id;
  return json({ id, count: students.length });
}

async function getList(env: Env, id: number) {
  const l = await env.DB.prepare("SELECT id, name FROM student_lists WHERE id = ?").bind(id).first();
  if (!l) throw new HttpError(404, "List not found");
  const { results } = await env.DB.prepare(
    `SELECT s.id, s.name, s.student_code AS code
     FROM list_students s WHERE s.list_id = ? AND ${CURRENT} ORDER BY s.position`
  ).bind(id).all();
  return json({ list: l, students: results });
}

/** Save an edited list: its name and students in order. Students with an id are kept (name and ID
 *  can change), those without one are added, and the list's students left out are removed.
 *  None of this changes an exam that already happened: a student who joined an exam keeps the name, ID
 *  and group they had then, an ended exam keeps the copy of its students saved when it ended (roster),
 *  and a removed student is hidden rather than deleted, so an open exam they joined still lists them. */
async function updateList(req: Request, env: Env, id: number) {
  const b = await readJson(req);
  const l = await env.DB.prepare("SELECT id, name FROM student_lists WHERE id = ?").bind(id).first<{ id: number; name: string }>();
  if (!l) throw new HttpError(404, "List not found");
  // An exam whose time ran out is only marked ended (and its list saved) when it is next swept: sweep
  // this list's open exams first, so one that is over keeps the list as it was before this edit.
  const { results: open } = await env.DB.prepare(
    "SELECT e.* FROM exams e JOIN exam_lists x ON x.exam_id = e.id WHERE x.list_id = ? AND e.state IN ('running','paused')"
  ).bind(id).all<ExamRow>();
  for (const e of open) await sweepExam(env.DB, e);
  const name = str(b.name, 200, "List name");
  const students = validateStudents(b.students, true); // an edited list may end up empty
  const ids = (b.students as any[]).map((st) => (st?.id === undefined || st?.id === null ? null : Number(st.id)));
  const { results: current } = await env.DB.prepare(`SELECT s.id FROM list_students s WHERE s.list_id = ? AND ${CURRENT}`)
    .bind(id).all<{ id: number }>();
  const known = new Set(current.map((c) => c.id));
  const seen = new Set<number>();
  for (const sid of ids) {
    if (sid === null) continue;
    if (!known.has(sid) || seen.has(sid)) throw new HttpError(400, "The list changed meanwhile. Reload it and try again.");
    seen.add(sid);
  }
  const removed = current.filter((c) => !seen.has(c.id)).map((c) => c.id);
  const now = Date.now();
  const rows = students.map((st, pos) => ({ id: ids[pos], name: st.name, code: st.code, pos }));
  const stmts = [
    env.DB.prepare("UPDATE student_lists SET name = ? WHERE id = ?").bind(name, id),
    env.DB.prepare(
      `UPDATE list_students SET removed_at = ? WHERE list_id = ? AND removed_at IS NULL
         AND id IN (SELECT v::bigint FROM jsonb_array_elements_text(?::jsonb) AS v)`
    ).bind(now, id, JSON.stringify(removed)),
    env.DB.prepare(
      `UPDATE list_students s SET name = x.name, student_code = x.code, position = x.pos
       FROM jsonb_to_recordset(?::jsonb) AS x(id bigint, name text, code text, pos int) WHERE s.id = x.id AND s.list_id = ?`
    ).bind(JSON.stringify(rows.filter((r) => r.id !== null)), id),
    env.DB.prepare(
      `INSERT INTO list_students (list_id, name, student_code, position)
       SELECT ?, x.name, x.code, x.pos FROM jsonb_to_recordset(?::jsonb) AS x(name text, code text, pos int)`
    ).bind(id, JSON.stringify(rows.filter((r) => r.id === null))),
  ];
  // Screens pick a group by list name: follow a rename, unless another list still has the old name.
  if (name !== l.name)
    stmts.push(env.DB.prepare(
      "UPDATE screens SET group_name = ? WHERE group_name = ? AND NOT EXISTS (SELECT 1 FROM student_lists WHERE name = ? AND id <> ?)"
    ).bind(name, l.name, l.name, id));
  await env.DB.batch(stmts);
  return json({ ok: true, count: students.length, added: rows.filter((r) => r.id === null).length, removed: removed.length });
}

async function deleteList(env: Env, id: number) {
  const inUse = await env.DB.prepare(
    "SELECT 1 FROM attempts a JOIN list_students s ON s.id = a.list_student_id WHERE s.list_id = ? LIMIT 1"
  ).bind(id).first();
  if (inUse) throw new HttpError(409, "Students from this list have exam attempts. Reset or delete those exams first.");
  await env.DB.prepare("DELETE FROM student_lists WHERE id = ?").bind(id).run();
  return json({ ok: true });
}

// ---------- screens ----------

async function screens(env: Env) {
  const { results } = await env.DB.prepare("SELECT * FROM screens ORDER BY name").all<any>();
  const { results: groups } = await env.DB.prepare("SELECT DISTINCT name FROM student_lists ORDER BY name").all<{ name: string }>();
  return json({
    groups: groups.map((g) => g.name),
    screens: results.map((s) => ({ ...s, exam_ids: JSON.parse(s.exam_ids), online: s.last_seen && Date.now() - s.last_seen < 20_000 })),
  });
}

async function updateScreen(req: Request, env: Env, id: number) {
  const b = await readJson(req);
  const mode = String(b.mode);
  if (!["auto", "blank", "single", "split", "rotate"].includes(mode)) throw new HttpError(400, "Bad mode");
  if (!Array.isArray(b.examIds) || b.examIds.length > 12) throw new HttpError(400, "Bad exam selection");
  const ids = b.examIds.map((x: unknown) => int(x, 1, 1e12, "examId"));
  if (["single", "split", "rotate"].includes(mode) && !ids.length) throw new HttpError(400, "Tick at least one exam for this layout, or choose Automatic.");
  if (mode === "single" && ids.length > 1) throw new HttpError(400, "Full-screen layout shows one exam. Use split or rotate for several.");
  if (mode === "split" && ids.length > 4) throw new HttpError(400, "Split layout shows up to 4 exams");
  const rotate = int(b.rotateSec ?? 15, 5, 600, "Rotate seconds");
  const group = b.group ? str(b.group, 200, "Group") : null;
  const splitBy = b.splitBy === "exam" ? "exam" : "group";
  const res = await env.DB.prepare("UPDATE screens SET mode = ?, exam_ids = ?, rotate_sec = ?, group_name = ?, split_by = ? WHERE id = ?")
    .bind(mode, JSON.stringify(ids), rotate, group, splitBy, id).run();
  if (!res.meta.changes) throw new HttpError(404, "Screen not found");
  return json({ ok: true });
}

// ---------- admin users ----------
// Two roles. An admin can do everything, including managing accounts. An examiner can only watch
// exams (overview, live monitor, results) and lock / unlock / give extra time; they choose which
// group to watch on the page. You can't remove yourself or change your own role, so there is
// always at least one admin left.

const USERNAME_RE = /^[\p{L}\p{N}._@-]{3,40}$/u;

async function listAdmins(env: Env, me: { id: number }) {
  const { results } = await env.DB.prepare(
    `SELECT a.id, a.username, a.created_at, a.role,
            (SELECT COUNT(*) FROM admin_sessions s WHERE s.admin_id = a.id AND s.expires_at > ?) AS sessions
     FROM admins a ORDER BY a.role, a.username`
  )
    .bind(Date.now())
    .all<{ id: number; username: string; created_at: number; role: string; sessions: number }>();
  return json(results.map((a) => ({
    id: a.id, username: a.username, createdAt: a.created_at, role: a.role, signedIn: a.sessions > 0, you: a.id === me.id,
  })));
}

function newPassword(v: unknown): string {
  const pw = typeof v === "string" ? v : "";
  if (pw.length < 8) throw new HttpError(400, "Password must be at least 8 characters");
  if (pw.length > 200) throw new HttpError(400, "Password is too long");
  return pw;
}

function parseRole(v: unknown): "admin" | "examiner" {
  if (v === undefined || v === null || v === "admin") return "admin";
  if (v === "examiner") return "examiner";
  throw new HttpError(400, "Role must be admin or examiner");
}

async function createAdmin(req: Request, env: Env) {
  const body = await readJson(req);
  const username = str(body.username, 40, "Username");
  if (!USERNAME_RE.test(username)) throw new HttpError(400, "Username: 3–40 letters, digits, . _ - or @, no spaces");
  const password = newPassword(body.password);
  const role = parseRole(body.role);
  const taken = await env.DB.prepare("SELECT 1 FROM admins WHERE lower(username) = lower(?)").bind(username).first();
  if (taken) throw new HttpError(409, "That username is already taken");
  try {
    await env.DB.prepare("INSERT INTO admins (username, password_hash, created_at, role) VALUES (?, ?, ?, ?)")
      .bind(username, await hashPassword(password), Date.now(), role)
      .run();
  } catch (e) {
    if (isUniqueViolation(e)) throw new HttpError(409, "That username is already taken");
    throw e;
  }
  return json({ ok: true });
}

async function updateAccess(req: Request, env: Env, me: Me, id: number) {
  if (id === me.id) throw new HttpError(400, "You can't change your own role");
  const body = await readJson(req);
  const role = parseRole(body.role);
  const res = await env.DB.prepare("UPDATE admins SET role = ? WHERE id = ?").bind(role, id).run();
  if (!res.meta.changes) throw new HttpError(404, "Account not found");
  return json({ ok: true });
}

async function setAdminPassword(req: Request, env: Env, me: { id: number }, id: number) {
  if (id === me.id) throw new HttpError(400, "Use “Change password” for your own account");
  const password = newPassword((await readJson(req)).password);
  const res = await env.DB.batch([
    env.DB.prepare("UPDATE admins SET password_hash = ? WHERE id = ?").bind(await hashPassword(password), id),
    env.DB.prepare("DELETE FROM admin_sessions WHERE admin_id = ?").bind(id), // sign them out everywhere
  ]);
  if (!res[0].meta.changes) throw new HttpError(404, "Admin not found");
  return json({ ok: true });
}

async function deleteAdmin(env: Env, me: { id: number }, id: number) {
  if (id === me.id) throw new HttpError(400, "You can't remove your own account");
  const res = await env.DB.prepare("DELETE FROM admins WHERE id = ?").bind(id).run(); // sessions go with it (ON DELETE CASCADE)
  if (!res.meta.changes) throw new HttpError(404, "Admin not found");
  return json({ ok: true });
}

// ---------- router ----------

export async function handleAdmin(req: Request, env: Env, path: string, url: URL): Promise<Response> {
  const m = req.method;
  if (m === "POST" && path === "login") return login(req, env);
  if (m === "POST" && path === "logout") return logout(req, env);

  const admin = await currentAdmin(req, env);
  if (!admin) throw new HttpError(401, "Please log in", "unauthorized");

  const seg = path.split("/");
  const id = seg[1] ? Number(seg[1]) : NaN;

  if (m === "GET" && path === "me") return json({ username: admin.username, role: admin.role });
  if (m === "POST" && path === "password") return changePassword(req, env, admin);

  // Examiners: watch only (overview, live monitor, results) and lock / unlock / extra time.
  if (admin.role === "examiner") {
    if (m === "GET" && path === "overview") return overview(env);
    if (seg[0] === "exams" && Number.isInteger(id) && seg.length === 3 && m === "GET") {
      if (seg[2] === "monitor") return monitor(env, id, url);
      if (seg[2] === "results") return results(env, id);
    }
    if (seg[0] === "attempts" && Number.isInteger(id) && seg[2] && m === "POST") return attemptAction(req, env, admin, id, seg[2]);
    throw new HttpError(403, "Only an admin can do this");
  }

  if (seg[0] === "admins") {
    if (seg.length === 1 && m === "GET") return listAdmins(env, admin);
    if (seg.length === 1 && m === "POST") return createAdmin(req, env);
    if (Number.isInteger(id) && seg.length === 2 && m === "DELETE") return deleteAdmin(env, admin, id);
    if (Number.isInteger(id) && seg[2] === "password" && m === "POST") return setAdminPassword(req, env, admin, id);
    if (Number.isInteger(id) && seg[2] === "access" && m === "PUT") return updateAccess(req, env, admin, id);
  }
  if (m === "GET" && path === "overview") return overview(env);
  if (m === "POST" && path === "start-all") return startAll(env);

  if (seg[0] === "exams") {
    if (seg.length === 1) {
      if (m === "GET") return listExams(env);
      if (m === "POST") return createExam(req, env);
    } else if (Number.isInteger(id)) {
      const sub = seg[2] || "";
      if (!sub && m === "GET") return getExamDetail(env, id);
      if (!sub && m === "PUT") return updateExam(req, env, id);
      if (!sub && m === "DELETE") return deleteExam(env, admin, id);
      if (sub === "questions" && m === "PUT") return saveQuestions(req, env, id);
      if (sub === "pin" && m === "POST") return regeneratePin(env, id);
      if (sub === "control" && m === "POST") return control(req, env, admin, id);
      if (sub === "versions" && m === "GET") return listVersions(env, id);
      if (sub === "versions" && m === "POST") {
        const e = await sweepExam(env.DB, await mustExam(env, id));
        return json({ id: await saveVersion(env, admin, e, "manual") });
      }
      if (sub === "duplicate" && m === "POST") return duplicateExam(env, id);
      if (sub === "monitor" && m === "GET") return monitor(env, id, url);
      if (sub === "results" && m === "GET") return results(env, id);
    }
  }
  if (seg[0] === "attempts" && Number.isInteger(id) && seg[2] && m === "POST") return attemptAction(req, env, admin, id, seg[2]);
  if (seg[0] === "versions") {
    if (seg.length === 1 && m === "GET") return listVersions(env, null);
    if (Number.isInteger(id) && seg.length === 2 && m === "GET") return getVersion(env, id);
  }
  if (seg[0] === "lists") {
    if (seg.length === 1 && m === "GET") return lists(env);
    if (seg.length === 1 && m === "POST") return createList(req, env);
    if (Number.isInteger(id) && m === "GET") return getList(env, id);
    if (Number.isInteger(id) && m === "PUT") return updateList(req, env, id);
    if (Number.isInteger(id) && m === "DELETE") return deleteList(env, id);
  }
  if (seg[0] === "screens") {
    if (seg.length === 1 && m === "GET") return screens(env);
    if (Number.isInteger(id) && m === "PUT") return updateScreen(req, env, id);
    if (Number.isInteger(id) && m === "DELETE") {
      await env.DB.prepare("DELETE FROM screens WHERE id = ?").bind(id).run();
      return json({ ok: true });
    }
  }
  throw new HttpError(404, "Not found");
}

