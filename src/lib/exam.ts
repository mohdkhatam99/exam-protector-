import type { Database } from "./db";
import { ordinal } from "./util";

export interface ExamRow {
  id: number;
  title: string;
  duration_min: number;
  pin: string;
  enabled: number;
  state: "idle" | "running" | "paused" | "ended";
  started_at: number | null;
  paused_at: number | null;
  paused_total_ms: number;
  ended_at: number | null;
  board_visible: number;
  board_name_mode: "full" | "short" | "id";
  question_count: number | null; // questions per student drawn from the bank; null = all
  created_at: number;
}

export interface AttemptRow {
  id: number;
  exam_id: number;
  list_student_id: number;
  student_name: string;
  student_code: string | null;
  device_hash: string;
  status: "active" | "submitted";
  locked: number;
  violations: number;
  strikes: number;
  extra_ms: number;
  q_order: string;
  opt_orders: string;
  score: number | null;
  max_score: number | null;
  joined_at: number;
  last_seen: number | null;
  submitted_at: number | null;
  submit_reason: string | null;
}

/** Answering grace: requests up to this late are still accepted (network latency). */
export const GRACE_MS = 3000;
export const MAX_STRIKES = 3;

/** Milliseconds of exam time used so far (excludes paused time). */
export function examElapsed(e: ExamRow, now = Date.now()): number {
  if (e.started_at == null) return 0;
  const end = e.state === "paused" ? e.paused_at ?? now : e.state === "ended" ? e.ended_at ?? now : now;
  return Math.max(0, end - e.started_at - (e.paused_total_ms || 0));
}

export function baseRemaining(e: ExamRow, now = Date.now()): number {
  if (e.state === "idle") return e.duration_min * 60_000;
  if (e.state === "ended") return 0;
  return e.duration_min * 60_000 - examElapsed(e, now);
}

export function attemptRemaining(e: ExamRow, a: Pick<AttemptRow, "extra_ms">, now = Date.now()): number {
  if (e.state === "idle") return e.duration_min * 60_000 + a.extra_ms;
  if (e.state === "ended") return 0;
  return e.duration_min * 60_000 + a.extra_ms - examElapsed(e, now);
}

export async function getExam(db: Database, id: number): Promise<ExamRow | null> {
  return db.prepare("SELECT * FROM exams WHERE id = ?").bind(id).first<ExamRow>();
}

export async function logEvent(
  db: Database,
  examId: number,
  attemptId: number | null,
  kind: string,
  level: "info" | "warn" | "alert",
  message: string
) {
  await db
    .prepare("INSERT INTO events (exam_id, attempt_id, kind, level, message, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(examId, attemptId, kind, level, message, Date.now())
    .run();
}

/** Grade an attempt from the server-side answer key, over the questions this student was given. */
export async function grade(db: Database, examId: number, attemptId: number): Promise<{ score: number; max: number }> {
  const { results } = await db
    .prepare(
      `SELECT q.correct, a.choice FROM attempts t
       CROSS JOIN LATERAL jsonb_array_elements_text(t.q_order::jsonb) AS j(value)
       JOIN questions q ON q.id = j.value::bigint AND q.exam_id = ?
       LEFT JOIN answers a ON a.question_id = q.id AND a.attempt_id = t.id
       WHERE t.id = ?`
    )
    .bind(examId, attemptId)
    .all<{ correct: number; choice: number | null }>();
  let score = 0;
  for (const r of results) if (r.choice !== null && r.choice === r.correct) score++;
  return { score, max: results.length };
}

/** Questions each student gets: the configured number, capped at the bank size. */
export function perStudent(e: Pick<ExamRow, "question_count">, bankSize: number): number {
  return e.question_count ? Math.min(e.question_count, bankSize) : bankSize;
}

/**
 * True when an option refers to other options by position or as a group
 * ("كل ما ذكر صحيح", "1 و 2 صحيحتان", "أ و ب", "all of the above"…).
 * Shuffling such a question would break its meaning, so its options keep their order.
 */
const OPTION_REFERENCE = [
  /(كل|جميع)\s*(ما|م)\s*(ذكر|سبق|تقدم)/,
  /(كلاهما|كلتاهما|لا\s*شيء\s*مما|ليس\s*مما|لا\s*شي\s*مما|ما\s*سبق)/,
  /(كل|جميع)\s*(ال)?(اجابات|إجابات|خيارات|بدائل|عبارات)/,
  /(الاجابات|الإجابات|الخيارات|العبارات)\s*(السابقة|أعلاه|اعلاه)/,
  /(^|[^\d٠-٩])[1-9١-٩]\s*(و|،|,|&|-|and)\s*[1-9١-٩]($|[^\d٠-٩])/i,
  /(^|\s)[أابجد]\s*و\s*[أابجد](\s|$|[.،])/,
  /\b(all|none|both)\s+(of\s+)?(the\s+)?(above|these|answers)\b/i,
  /^\s*both\b|\b[a-d]\s*(and|&)\s*[a-d]\b/i,
];
export function keepOptionOrder(options: string[]): boolean {
  // Ignore Arabic diacritics and tatweel so "ذُكر" matches "ذكر".
  return options.some((o) => {
    const t = o.replace(/[\u064B-\u0652\u0670\u0640]/g, "");
    return OPTION_REFERENCE.some((re) => re.test(t));
  });
}

/** Submit (grade + close) an attempt. Idempotent: does nothing if already submitted. */
export async function finalizeAttempt(
  db: Database,
  exam: ExamRow,
  attempt: Pick<AttemptRow, "id" | "student_name">,
  reason: "student" | "time" | "exam_ended"
): Promise<boolean> {
  const { score, max } = await grade(db, exam.id, attempt.id);
  const res = await db
    .prepare(
      `UPDATE attempts SET status = 'submitted', score = ?, max_score = ?, submitted_at = ?, submit_reason = ?
       WHERE id = ? AND status = 'active'`
    )
    .bind(score, max, Date.now(), reason, attempt.id)
    .run();
  if (!res.meta.changes) return false;
  const why = reason === "student" ? "submitted" : reason === "time" ? "was auto-submitted (time up)" : "was auto-submitted (exam ended)";
  await logEvent(db, exam.id, attempt.id, "submitted", "info", `✅ ${exam.title} – ${attempt.student_name} ${why}`);
  return true;
}

/**
 * Bring an exam up to date: auto-submit attempts whose time has run out and
 * end the exam once its time is up and nobody has extra time left.
 * Called lazily from polling endpoints (no cron needed).
 */
export async function sweepExam(db: Database, exam: ExamRow, now = Date.now()): Promise<ExamRow> {
  if (exam.state !== "running" && exam.state !== "ended") return exam;
  const { results: active } = await db
    .prepare("SELECT id, student_name, extra_ms FROM attempts WHERE exam_id = ? AND status = 'active'")
    .bind(exam.id)
    .all<{ id: number; student_name: string; extra_ms: number }>();

  if (exam.state === "ended") {
    for (const a of active) await finalizeAttempt(db, exam, a, "exam_ended");
    return exam;
  }

  let stillRunning = 0;
  for (const a of active) {
    if (attemptRemaining(exam, a, now) <= -GRACE_MS) await finalizeAttempt(db, exam, a, "time");
    else stillRunning++; // time left, or still inside the grace window
  }
  if (baseRemaining(exam, now) <= -GRACE_MS && stillRunning === 0) {
    const [res] = await db.batch([
      db.prepare("UPDATE exams SET state = 'ended', ended_at = ? WHERE id = ? AND state = 'running'").bind(now, exam.id),
      saveRoster(db, exam.id),
    ]);
    if (res.meta.changes) {
      await logEvent(db, exam.id, null, "exam_ended", "info", `⏹ ${exam.title} ended (time up)`);
      return { ...exam, state: "ended", ended_at: now };
    }
  }
  return exam;
}

export const VIOLATION_TEXT: Record<string, string> = {
  tab_hidden: "left the exam tab",
  window_blur: "switched to another window/app",
  fullscreen_exit: "exited fullscreen",
};

export function violationMessage(examTitle: string, name: string, kind: string, count: number): string {
  return `⚠️ ${examTitle} – ${name} ${VIOLATION_TEXT[kind] || kind} (${ordinal(count)} time)`;
}

/** Student lists linked to an exam (an exam can take several lists, e.g. one per group). */
export async function examListIds(db: Database, examId: number): Promise<number[]> {
  const { results } = await db.prepare("SELECT list_id FROM exam_lists WHERE exam_id = ? ORDER BY list_id").bind(examId).all<{ list_id: number }>();
  return results.map((r) => r.list_id);
}

/** SQL condition: list_students alias `s` belongs to one of the exam's lists (bind the exam id). */
export const IN_EXAM_LISTS = "s.list_id IN (SELECT list_id FROM exam_lists WHERE exam_id = ?)";

/** SQL condition: list_students alias `s` is on its list now (not removed). */
export const CURRENT = "s.removed_at IS NULL";

/** An exam's students as rows (sid, name, code, grp, list_id, pos), for `FROM (${roster(e)}) s`.
 *  An ended exam reads the copy saved when it ended (saveRoster), so editing a list afterwards doesn't
 *  change it. Otherwise: the students now on its lists, plus anyone removed since who already joined. */
export function roster(e: { id: number; state: string }): string {
  const id = Number(e.id);
  const live = `SELECT s.id AS sid, s.name, s.student_code AS code, l.name AS grp, s.list_id, s.position AS pos
    FROM list_students s JOIN student_lists l ON l.id = s.list_id
    WHERE s.list_id IN (SELECT list_id FROM exam_lists WHERE exam_id = ${id})
      AND (s.removed_at IS NULL OR EXISTS (SELECT 1 FROM attempts a WHERE a.list_student_id = s.id AND a.exam_id = ${id}))`;
  if (e.state !== "ended") return live;
  const saved = `SELECT r.list_student_id AS sid, r.name, r.code, r.group_name AS grp, r.list_id, r.position AS pos
    FROM exam_roster r WHERE r.exam_id = ${id}`;
  // (an exam that ended without a saved copy falls back to the lists as they are)
  return `${saved} UNION ALL ${live} AND NOT EXISTS (SELECT 1 FROM exam_roster WHERE exam_id = ${id})`;
}

/** Save an exam's students as they are now (see roster). Run with the statement that ends the exam;
 *  it only writes if the exam is ended. */
export function saveRoster(db: Database, examId: number) {
  return db.prepare(
    `INSERT INTO exam_roster (exam_id, list_student_id, name, code, group_name, list_id, position)
     SELECT ?1::bigint, s.id, s.name, s.student_code, l.name, s.list_id, s.position
     FROM list_students s JOIN student_lists l ON l.id = s.list_id
     WHERE s.list_id IN (SELECT list_id FROM exam_lists WHERE exam_id = ?1::bigint)
       AND (s.removed_at IS NULL OR EXISTS (SELECT 1 FROM attempts a WHERE a.list_student_id = s.id AND a.exam_id = ?1::bigint))
       AND EXISTS (SELECT 1 FROM exams WHERE id = ?1::bigint AND state = 'ended')
       AND NOT EXISTS (SELECT 1 FROM exam_roster WHERE exam_id = ?1::bigint) -- saved once, when it ends
     ON CONFLICT DO NOTHING`
  ).bind(examId);
}
