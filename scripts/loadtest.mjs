// Load test: N students sit one exam at the same time, while the admin monitor and a
// scoreboard poll. Reports latency per endpoint and any errors.
//
//   node scripts/loadtest.mjs [baseUrl] [students] [answerDelaySec]
//   e.g. node scripts/loadtest.mjs http://localhost:8080 200 2
//
// Needs the admin login (ADMIN_USER / ADMIN_PASS env, default admin/admin).
// It creates its own student list and exam ("Load test …"); delete them afterwards in the admin.
const BASE = (process.argv[2] || "http://localhost:8080").replace(/\/+$/, "");
const N = Number(process.argv[3] || 200);
const DELAY = Number(process.argv[4] || 2) * 1000; // average time between answers
const QUESTIONS = 20;
const ORIGIN = new URL(BASE).origin;

const stats = new Map(); // name -> [ms]
const errors = new Map(); // "name status" -> count
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (ms) => ms * (0.5 + Math.random());

class Client {
  cookies = new Map();
  async req(name, method, path, body) {
    const t = performance.now();
    let res;
    try {
      res = await fetch(BASE + path, {
        method,
        headers: {
          ...(body ? { "content-type": "application/json" } : {}),
          origin: ORIGIN,
          cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      errors.set(`${name} network`, (errors.get(`${name} network`) || 0) + 1);
      return null;
    }
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(";");
      const i = kv.indexOf("=");
      this.cookies.set(kv.slice(0, i), kv.slice(i + 1));
    }
    const data = await res.json().catch(() => null);
    const ms = performance.now() - t;
    if (!stats.has(name)) stats.set(name, []);
    stats.get(name).push(ms);
    if (!res.ok) errors.set(`${name} ${res.status}`, (errors.get(`${name} ${res.status}`) || 0) + 1);
    return res.ok ? data : null;
  }
}

function pct(a, p) {
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

async function main() {
  const admin = new Client();
  if (!(await admin.req("admin login", "POST", "/api/admin/login", { username: process.env.ADMIN_USER || "admin", password: process.env.ADMIN_PASS || "admin" })))
    throw new Error("admin login failed");
  const tag = new Date().toISOString().slice(11, 19);
  const students = Array.from({ length: N }, (_, i) => ({ name: `Load Student ${i + 1}`, code: `LT${i + 1}` }));
  const list = await admin.req("create list", "POST", "/api/admin/lists", { name: `Load test ${tag}`, students });
  const exam = await admin.req("create exam", "POST", "/api/admin/exams", { title: `Load test ${tag}`, durationMin: 60, listIds: [list.id] });
  const qs = Array.from({ length: QUESTIONS }, (_, i) => ({ type: "mcq", text: `Q${i + 1}`, options: ["A", "B", "C", "D"], correct: i % 4 }));
  await admin.req("save questions", "PUT", `/api/admin/exams/${exam.id}/questions`, { questions: qs });
  await admin.req("enable", "PUT", `/api/admin/exams/${exam.id}`, { enabled: true });
  const pin = (await admin.req("exam detail", "GET", `/api/admin/exams/${exam.id}`)).exam.pin;
  console.log(`exam ${exam.id}, ${N} students, ${QUESTIONS} questions, ~${DELAY / 1000}s per answer`);

  let running = true;
  const pollers = [
    (async () => { while (running) { await admin.req("admin monitor", "GET", `/api/admin/exams/${exam.id}/monitor`); await sleep(2500); } })(),
    (async () => {
      const b = new Client();
      await b.req("board register", "POST", "/api/board/register", { name: "Load test screen" });
      while (running) { await b.req("board feed", "GET", "/api/board/feed?screen=Load%20test%20screen"); await sleep(3000); }
    })(),
  ];

  // Join: everyone arrives within ~30 s.
  const t0 = Date.now();
  const clients = await Promise.all(students.map(async (s, i) => {
    await sleep(Math.random() * 30_000);
    const c = new Client();
    await c.req("state", "GET", "/api/student/state");
    const v = await c.req("verify pin", "POST", "/api/student/verify", { examId: exam.id, pin });
    const me = v?.students?.find((x) => x.name === s.name);
    if (!me) return null;
    return (await c.req("join", "POST", "/api/student/join", { examId: exam.id, pin, studentId: me.id })) ? c : null;
  }));
  const joined = clients.filter(Boolean);
  console.log(`joined ${joined.length}/${N} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  await admin.req("start", "POST", `/api/admin/exams/${exam.id}/control`, { action: "start" });
  const t1 = Date.now();
  await Promise.all(joined.map(async (c) => {
    let done = false;
    const poll = (async () => { while (!done) { await sleep(jitter(5000)); if (!done) await c.req("state (poll)", "GET", "/api/student/state"); } })();
    await sleep(Math.random() * 3000);
    const q = await c.req("questions", "GET", "/api/student/questions");
    for (const item of q?.questions || []) {
      await sleep(jitter(DELAY));
      await c.req("answer", "POST", "/api/student/answer", { questionId: item.id, choice: Math.floor(Math.random() * item.options.length) });
    }
    await c.req("submit", "POST", "/api/student/submit", {});
    done = true;
    await poll;
  }));
  const secs = (Date.now() - t1) / 1000;
  running = false;
  await Promise.all(pollers);
  await admin.req("end", "POST", `/api/admin/exams/${exam.id}/control`, { action: "end" });
  await admin.req("disable", "PUT", `/api/admin/exams/${exam.id}`, { enabled: false });

  const total = [...stats.values()].reduce((n, a) => n + a.length, 0);
  console.log(`\nexam phase ${secs.toFixed(1)}s, ${total} requests in total\n`);
  console.log("endpoint".padEnd(18), "count".padStart(6), "p50 ms".padStart(8), "p95 ms".padStart(8), "p99 ms".padStart(8), "max ms".padStart(8));
  for (const [name, a] of stats) {
    if (a.length < 2) continue;
    console.log(name.padEnd(18), String(a.length).padStart(6), ...[50, 95, 99, 100].map((p) => pct(a, p).toFixed(0).padStart(8)));
  }
  console.log(errors.size ? "\nerrors:" : "\nno errors");
  for (const [k, n] of errors) console.log(`  ${k}: ${n}`);
  process.exit(errors.size ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
