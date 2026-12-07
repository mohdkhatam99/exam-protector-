import { Env, HttpError, json, readJson, shortName, str } from "../lib/util";
import { ExamRow, sweepExam } from "../lib/exam";

// POST /api/board/register {name} → registers (or re-uses) a named screen
async function register(req: Request, env: Env) {
  const name = str((await readJson(req)).name, 60, "Screen name");
  await env.DB.prepare("INSERT INTO screens (name, mode, created_at, last_seen) VALUES (?, 'auto', ?, ?) ON CONFLICT (name) DO NOTHING")
    .bind(name, Date.now(), Date.now()).run();
  return json({ ok: true, name });
}

function display(mode: string, name: string, code: string | null): string {
  if (mode === "id") return code || shortName(name);
  if (mode === "short") return shortName(name);
  return name;
}

const AUTO_KEEP_MS = 12 * 60 * 60 * 1000; // automatic screens keep finished exams for 12 hours

// GET /api/board/feed?screen=Screen%20A
async function feed(env: Env, url: URL) {
  const name = url.searchParams.get("screen") || "";
  const screen = await env.DB.prepare("SELECT * FROM screens WHERE name = ?").bind(name).first<any>();
  if (!screen) throw new HttpError(404, "Screen not registered", "unknown_screen");
  const now = Date.now();
  if (!screen.last_seen || now - screen.last_seen > 10_000)
    await env.DB.prepare("UPDATE screens SET last_seen = ? WHERE id = ?").bind(now, screen.id).run();

  let ids: number[] = JSON.parse(screen.exam_ids);
  let mode: string = screen.mode;
  const group: string | null = screen.group_name || null;
  // With a group set, only that group's students are listed (a student's group is the list they joined from).
  const groupSql = group
    ? ` AND list_student_id IN (SELECT ls.id FROM list_students ls JOIN student_lists sl ON sl.id = ls.list_id WHERE sl.name = ?)`
    : "";
  if (mode === "auto") {
    // Exams shown on the scoreboard that are in progress, plus finished ones with results that are
    // still switched on or ended in the last 12 hours (switching an exam off after it ends keeps
    // its results on screen for the day; a reopened exam keeps showing its marks).
    const { results } = await env.DB.prepare(
      `SELECT id FROM exams e WHERE board_visible = 1 AND (
         state IN ('running','paused')
         OR ((enabled = 1 OR ended_at > ?) AND EXISTS (SELECT 1 FROM attempts a WHERE a.exam_id = e.id AND a.status = 'submitted'))
       )${group ? ` AND EXISTS (SELECT 1 FROM exam_lists el JOIN student_lists sl ON sl.id = el.list_id WHERE el.exam_id = e.id AND sl.name = ?)` : ""}
       ORDER BY started_at DESC NULLS LAST, id DESC LIMIT 12`
    ).bind(...(group ? [now - AUTO_KEEP_MS, group] : [now - AUTO_KEEP_MS])).all<{ id: number }>();
    ids = results.map((r) => r.id);
    mode = ids.length > 4 ? "rotate" : "split";
  }
  const exams = [];
  if (mode !== "blank" && ids.length) {
    const { results } = await env.DB.prepare(
      `SELECT * FROM exams WHERE id IN (${ids.map(() => "?").join(",")}) AND board_visible = 1`
    ).bind(...ids).all<ExamRow>();
    const byId = new Map(results.map((e) => [e.id, e]));
    for (const id of ids) {
      let e = byId.get(id);
      if (!e) continue;
      e = await sweepExam(env.DB, e, now);
      const { results: subs } = await env.DB.prepare(
        `SELECT id, student_name, student_code, score, max_score, submitted_at FROM attempts
         WHERE exam_id = ? AND status = 'submitted'${groupSql} ORDER BY submitted_at DESC, id DESC LIMIT 1000`
      ).bind(...(group ? [e.id, group] : [e.id])).all<any>();
      // The query takes the newest 1000; the board lists them oldest first, so each new name joins at
      // the bottom and the names already on screen don't move down.
      subs.reverse();
      exams.push({
        id: e.id,
        title: e.title,
        state: e.state,
        results: subs.map((s) => ({
          key: s.id,
          name: display(e!.board_name_mode, s.student_name, s.student_code),
          score: s.score,
          max: s.max_score,
          at: s.submitted_at,
        })),
      });
    }
  }
  return json({ screen: { name: screen.name, mode, group, auto: screen.mode === "auto", rotateSec: screen.rotate_sec }, exams, now });
}

export async function handleBoard(req: Request, env: Env, path: string, url: URL): Promise<Response> {
  if (req.method === "POST" && path === "register") return register(req, env);
  if (req.method === "GET" && path === "feed") return feed(env, url);
  throw new HttpError(404, "Not found");
}
