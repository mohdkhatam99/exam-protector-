import {
  Env, HttpError, json, readJson, getCookie, cookie, randomToken, sha256, shuffle,
  clientIp, rateLimited, rateHit, int,
} from "../lib/util";
import { isUniqueViolation } from "../lib/db";
import {
  ExamRow, AttemptRow, getExam, attemptRemaining, baseRemaining, finalizeAttempt, logEvent,
  GRACE_MS, MAX_STRIKES, violationMessage, VIOLATION_TEXT, IN_EXAM_LISTS, CURRENT, perStudent, keepOptionOrder,
} from "../lib/exam";

const DEVICE_COOKIE = "ep_dev";
const PIN_DEVICE_LIMIT = 5; // wrong PINs per device per window
const PIN_IP_LIMIT = 150; // wrong PINs per IP per window (whole hall usually shares one IP)
const PIN_WINDOW_MS = 5 * 60_000;

interface Ctx {
  env: Env;
  req: Request;
  deviceHash: string;
  setCookie?: string;
}

async function deviceCtx(req: Request, env: Env): Promise<Ctx> {
  let token = getCookie(req, DEVICE_COOKIE);
  let setCookie: string | undefined;
  if (!token || token.length < 20 || token.length > 100) {
    token = randomToken();
    setCookie = cookie(req, DEVICE_COOKIE, token, { maxAge: 60 * 60 * 24 * 30, sameSite: "Lax" });
  }
  return { env, req, deviceHash: await sha256(token), setCookie };
}

function reply(ctx: Ctx, data: unknown, status = 200): Response {
  return json(data, status, ctx.setCookie ? { "set-cookie": ctx.setCookie } : {});
}

async function activeAttempt(ctx: Ctx): Promise<AttemptRow | null> {
  return ctx.env.DB.prepare("SELECT * FROM attempts WHERE device_hash = ? AND status = 'active' ORDER BY id DESC LIMIT 1")
    .bind(ctx.deviceHash)
    .first<AttemptRow>();
}

function publicStatus(exam: ExamRow, a: AttemptRow): string {
  if (a.status === "submitted") return "submitted";
  if (a.locked) return "locked";
  if (exam.state === "idle") return "waiting";
  if (exam.state === "paused") return "paused";
  return "answering";
}

/** Load the device's active attempt and enforce the timer. Throws if none. */
async function requireAttempt(ctx: Ctx): Promise<{ a: AttemptRow; exam: ExamRow }> {
  const a = await activeAttempt(ctx);
  if (!a) throw new HttpError(409, "You are not in an exam", "no_attempt");
  const exam = await getExam(ctx.env.DB, a.exam_id);
  if (!exam) throw new HttpError(409, "Exam not found", "no_attempt");
  if (exam.state === "ended") {
    await finalizeAttempt(ctx.env.DB, exam, a, "exam_ended");
    throw new HttpError(409, "The exam has ended", "submitted");
  }
  if (exam.state === "running" && attemptRemaining(exam, a) <= -GRACE_MS) {
    await finalizeAttempt(ctx.env.DB, exam, a, "time");
    throw new HttpError(409, "Time is up", "submitted");
  }
  return { a, exam };
}

/** Throws unless the attempt may change answers right now. */
function assertAnswering(exam: ExamRow, a: AttemptRow) {
  if (a.locked) throw new HttpError(423, "You are locked. Please call the proctor.", "locked");
  if (exam.state === "idle") throw new HttpError(409, "The exam has not started yet", "waiting");
  if (exam.state === "paused") throw new HttpError(409, "The exam is paused", "paused");
}

// GET /api/student/state — single polling endpoint for every phase of the student site.
async function state(ctx: Ctx) {
  const db = ctx.env.DB;
  const { results: exams } = await db
    .prepare("SELECT id, title, duration_min, state FROM exams WHERE enabled = 1 ORDER BY created_at, id")
    .all<{ id: number; title: string; duration_min: number; state: string }>();

  let attempt: Record<string, unknown> | null = null;
  // Latest attempt of this device (active or submitted), so a refresh shows the right screen.
  const a = await db.prepare("SELECT * FROM attempts WHERE device_hash = ? ORDER BY id DESC LIMIT 1")
    .bind(ctx.deviceHash).first<AttemptRow>();
  if (a && a.status === "submitted") {
    attempt = { id: a.id, examId: a.exam_id, name: a.student_name, status: "submitted",
      examTitle: (await getExam(db, a.exam_id))?.title || "" };
  } else if (a) {
    let exam = await getExam(db, a.exam_id);
    let row: AttemptRow = a;
    if (exam) {
      const now = Date.now();
      if (exam.state === "ended" || (exam.state === "running" && attemptRemaining(exam, a, now) <= -GRACE_MS)) {
        await finalizeAttempt(db, exam, a, exam.state === "ended" ? "exam_ended" : "time");
        row = { ...a, status: "submitted" };
      } else {
        // presence heartbeat, written at most once a minute to save database writes
        await db.prepare("UPDATE attempts SET last_seen = ? WHERE id = ? AND (last_seen IS NULL OR last_seen < ?)")
          .bind(now, a.id, now - 60_000).run();
      }
      attempt = {
        id: row.id,
        examId: exam.id,
        examTitle: exam.title,
        name: row.student_name,
        status: publicStatus(exam, row),
        remainingMs: Math.max(0, attemptRemaining(exam, row, now)),
        durationMin: exam.duration_min,
        strikes: row.strikes,
        maxStrikes: MAX_STRIKES,
      };
    }
  }
  return reply(ctx, { exams, attempt, serverTime: Date.now() });
}

async function checkPin(ctx: Ctx, examId: number, pin: unknown): Promise<ExamRow> {
  const db = ctx.env.DB;
  const devKey = `pin:dev:${ctx.deviceHash}`;
  const ipKey = `pin:ip:${clientIp(ctx.req)}`;
  if ((await rateLimited(db, devKey, PIN_DEVICE_LIMIT, PIN_WINDOW_MS)) || (await rateLimited(db, ipKey, PIN_IP_LIMIT, PIN_WINDOW_MS)))
    throw new HttpError(429, "Too many wrong PIN attempts. Wait a few minutes and try again.", "rate_limited");

  const exam = await getExam(db, examId);
  if (!exam || !exam.enabled) throw new HttpError(404, "This exam is not available", "not_available");
  if (typeof pin !== "string" || !/^\d{6}$/.test(pin) || pin !== exam.pin) {
    await rateHit(db, devKey, PIN_WINDOW_MS);
    await rateHit(db, ipKey, PIN_WINDOW_MS);
    throw new HttpError(403, "Wrong PIN for this exam", "wrong_pin");
  }
  if (exam.state === "ended") throw new HttpError(409, "This exam has ended", "ended");
  return exam;
}

// POST /api/student/verify {examId, pin} → the exam's name list
async function verify(ctx: Ctx) {
  const body = await readJson(ctx.req);
  const exam = await checkPin(ctx, int(body.examId, 1, 1e12, "examId"), body.pin);
  const { results } = await ctx.env.DB
    .prepare(
      `SELECT s.id, s.name, s.student_code AS code, l.name AS grp, l.id AS "grpId", (a.id IS NOT NULL)::int AS taken
       FROM list_students s JOIN student_lists l ON l.id = s.list_id
       LEFT JOIN attempts a ON a.list_student_id = s.id AND a.exam_id = ?
       WHERE ${IN_EXAM_LISTS} AND ${CURRENT} ORDER BY l.name, s.list_id, s.position`
    )
    .bind(exam.id, exam.id)
    .all();
  if (!results.length) throw new HttpError(409, "No student list is linked to this exam yet", "no_list");
  return reply(ctx, { exam: { id: exam.id, title: exam.title, state: exam.state }, students: results });
}

// POST /api/student/join {examId, pin, studentId}
async function join(ctx: Ctx) {
  const db = ctx.env.DB;
  const body = await readJson(ctx.req);
  const exam = await checkPin(ctx, int(body.examId, 1, 1e12, "examId"), body.pin);
  const studentId = int(body.studentId, 1, 1e12, "studentId");
  if (exam.state === "running" && baseRemaining(exam) <= 0) throw new HttpError(409, "This exam has ended", "ended");

  // This device's own attempt resumes even if the student was removed from the list since.
  const mine = await activeAttempt(ctx);
  if (mine && mine.exam_id === exam.id && mine.list_student_id === studentId) return reply(ctx, { ok: true, resumed: true });

  const student = await db
    .prepare(`SELECT s.id, s.name, s.student_code FROM list_students s WHERE s.id = ? AND ${IN_EXAM_LISTS} AND ${CURRENT}`)
    .bind(studentId, exam.id)
    .first<{ id: number; name: string; student_code: string | null }>();
  if (!student) throw new HttpError(404, "Name not found in this exam's list", "bad_name");

  if (mine) {
    throw new HttpError(409, "This device is already in another exam. Ask the proctor to reset it.", "device_busy");
  }
  // The same person can appear in two linked lists: block a second attempt by student ID.
  if (student.student_code) {
    const twice = await db
      .prepare("SELECT 1 FROM attempts WHERE exam_id = ? AND student_code = ? LIMIT 1")
      .bind(exam.id, student.student_code)
      .first();
    if (twice) throw new HttpError(409, "This student ID has already joined this exam. Ask the proctor if this is you.", "name_taken");
  }
  const busy = await db
    .prepare("SELECT 1 FROM attempts WHERE list_student_id = ? AND status = 'active' LIMIT 1")
    .bind(student.id)
    .first();
  if (busy) throw new HttpError(409, "This name is already taken. Ask the proctor if this is you.", "name_taken");

  const { results: qs } = await db
    .prepare("SELECT id, type, options FROM questions WHERE exam_id = ? ORDER BY position")
    .bind(exam.id)
    .all<{ id: number; type: string; options: string }>();
  if (!qs.length) throw new HttpError(409, "This exam has no questions yet", "no_questions");

  // Question bank: this student's own random set of N questions, in random order.
  const qOrder = shuffle(qs.map((q) => q.id)).slice(0, perStudent(exam, qs.length));
  const chosen = new Set(qOrder);
  const optOrders: Record<number, number[]> = {};
  for (const q of qs.filter((x) => chosen.has(x.id))) {
    const opts = JSON.parse(q.options) as string[];
    const idx = opts.map((_, i) => i);
    // Keep True/False, and options like "كل ما ذكر صحيح" or "1 و 2", in their written order.
    optOrders[q.id] = q.type === "tf" || keepOptionOrder(opts) ? idx : shuffle(idx);
  }

  try {
    const [res] = await db.batch(
      [
        db.prepare(
          // Inserted only if the student's list is still linked to the exam at this instant
          // (an admin may be unlinking it right now; both take the same per-exam lock).
          `INSERT INTO attempts (exam_id, list_student_id, student_name, student_code, group_name, device_hash, q_order, opt_orders, joined_at, last_seen)
           SELECT ?1::bigint, ?2::bigint, ?3::text, ?4::text, l.name, ?5::text, ?6::text, ?7::text, ?8::bigint, ?8::bigint
           FROM list_students s JOIN student_lists l ON l.id = s.list_id
           WHERE s.id = ?2::bigint AND ${CURRENT} AND ${IN_EXAM_LISTS.replace("?", "?1::bigint")}
           RETURNING id`
        ).bind(exam.id, student.id, student.name, student.student_code, ctx.deviceHash, JSON.stringify(qOrder), JSON.stringify(optOrders), Date.now()),
      ],
      { lock: `exam:${exam.id}` }
    );
    if (!res.meta.changes) throw new HttpError(404, "Name not found in this exam's list", "bad_name");
    await logEvent(db, exam.id, res.meta.last_row_id, "joined", "info", `👋 ${exam.title} – ${student.name} joined`);
  } catch (e: any) {
    if (isUniqueViolation(e)) throw new HttpError(409, "This name is already taken. Ask the proctor if this is you.", "name_taken");
    throw e;
  }
  return reply(ctx, { ok: true });
}

// GET /api/student/questions — shuffled questions WITHOUT correct answers
async function questions(ctx: Ctx) {
  const { a, exam } = await requireAttempt(ctx);
  assertAnswering(exam, a);
  const db = ctx.env.DB;
  const { results: qs } = await db
    .prepare("SELECT id, type, text, options FROM questions WHERE exam_id = ?")
    .bind(exam.id)
    .all<{ id: number; type: string; text: string; options: string }>();
  const { results: ans } = await db
    .prepare("SELECT question_id, choice FROM answers WHERE attempt_id = ?")
    .bind(a.id)
    .all<{ question_id: number; choice: number | null }>();
  const byId = new Map(qs.map((q) => [q.id, q]));
  const optOrders: Record<string, number[]> = JSON.parse(a.opt_orders);
  const saved = new Map(ans.map((r) => [r.question_id, r.choice]));
  const out = [];
  const answers: Record<number, number> = {};
  for (const qid of JSON.parse(a.q_order) as number[]) {
    const q = byId.get(qid);
    if (!q) continue;
    const opts = JSON.parse(q.options) as string[];
    const order = optOrders[qid] || opts.map((_, i) => i);
    out.push({ id: q.id, type: q.type, text: q.text, options: order.map((i) => opts[i]) });
    const c = saved.get(qid);
    if (c !== undefined && c !== null) answers[qid] = order.indexOf(c);
  }
  return reply(ctx, { questions: out, answers, remainingMs: Math.max(0, attemptRemaining(exam, a)) });
}

// POST /api/student/answer {questionId, choice|null}  (choice is the displayed option index)
async function answer(ctx: Ctx) {
  const body = await readJson(ctx.req);
  const { a, exam } = await requireAttempt(ctx);
  assertAnswering(exam, a);
  const qid = int(body.questionId, 1, 1e12, "questionId");
  const order: number[] | undefined = JSON.parse(a.opt_orders)[qid];
  if (!order) throw new HttpError(400, "Unknown question");
  let original: number | null = null;
  if (body.choice !== null && body.choice !== undefined) {
    const shown = int(body.choice, 0, order.length - 1, "choice");
    original = order[shown];
  }
  await ctx.env.DB
    .prepare(
      `INSERT INTO answers (attempt_id, question_id, choice, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(attempt_id, question_id) DO UPDATE SET choice = excluded.choice, updated_at = excluded.updated_at`
    )
    .bind(a.id, qid, original, Date.now())
    .run();
  return reply(ctx, { ok: true, remainingMs: Math.max(0, attemptRemaining(exam, a)) });
}

const INFO_EVENTS: Record<string, string> = {
  copy: "tried to copy",
  paste: "tried to paste",
  cut: "tried to cut",
  shortcut: "used a blocked shortcut",
  contextmenu: "opened the context menu",
  no_fullscreen: "device does not support fullscreen (monitoring tab/app switches only)",
  returned: "returned to the exam",
};

// POST /api/student/event {kind, detail?}
async function event(ctx: Ctx) {
  const db = ctx.env.DB;
  const body = await readJson(ctx.req);
  const kind = String(body.kind || "");
  const { a, exam } = await requireAttempt(ctx);

  if (VIOLATION_TEXT[kind]) {
    // Only count violations while the student is actually answering.
    if (exam.state !== "running" || a.locked) return reply(ctx, { ok: true, strikes: a.strikes, locked: !!a.locked });
    const row = await db
      .prepare("UPDATE attempts SET violations = violations + 1, strikes = strikes + 1 WHERE id = ? RETURNING violations, strikes")
      .bind(a.id)
      .first<{ violations: number; strikes: number }>();
    const v = row!.violations;
    await logEvent(db, exam.id, a.id, kind, "warn", violationMessage(exam.title, a.student_name, kind, v));
    let locked = false;
    if (row!.strikes >= MAX_STRIKES) {
      await db.prepare("UPDATE attempts SET locked = 1 WHERE id = ?").bind(a.id).run();
      await logEvent(db, exam.id, a.id, "locked", "alert", `🔒 ${exam.title} – ${a.student_name} was locked after ${MAX_STRIKES} violations`);
      locked = true;
    }
    return reply(ctx, { ok: true, strikes: row!.strikes, locked });
  }

  if (INFO_EVENTS[kind]) {
    const count = await db.prepare("SELECT COUNT(*) AS n FROM events WHERE attempt_id = ?").bind(a.id).first<{ n: number }>();
    if ((count?.n || 0) < 500)
      await logEvent(db, exam.id, a.id, kind, kind === "returned" || kind === "no_fullscreen" ? "info" : "warn", `${kind === "returned" || kind === "no_fullscreen" ? "ℹ️" : "✋"} ${exam.title} – ${a.student_name} ${INFO_EVENTS[kind]}`);
    return reply(ctx, { ok: true });
  }
  throw new HttpError(400, "Unknown event");
}

// POST /api/student/submit
async function submit(ctx: Ctx) {
  const { a, exam } = await requireAttempt(ctx);
  if (a.locked) throw new HttpError(423, "You are locked. Please call the proctor.", "locked");
  if (exam.state === "idle") throw new HttpError(409, "The exam has not started yet", "waiting");
  await finalizeAttempt(ctx.env.DB, exam, a, "student");
  return reply(ctx, { ok: true });
}

export async function handleStudent(req: Request, env: Env, path: string): Promise<Response> {
  const ctx = await deviceCtx(req, env);
  const m = req.method;
  if (m === "GET" && path === "state") return state(ctx);
  if (m === "POST" && path === "verify") return verify(ctx);
  if (m === "POST" && path === "join") return join(ctx);
  if (m === "GET" && path === "questions") return questions(ctx);
  if (m === "POST" && path === "answer") return answer(ctx);
  if (m === "POST" && path === "event") return event(ctx);
  if (m === "POST" && path === "submit") return submit(ctx);
  throw new HttpError(404, "Not found");
}
