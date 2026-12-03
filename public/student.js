(() => {
  const { esc, api, toast, fmtTime, poller } = EP;
  const $app = document.getElementById("app");
  const LETTERS = "ABCDEF";
  const fsSupported = !!(document.fullscreenEnabled || document.webkitFullscreenEnabled);

  const S = {
    home: null, // last /state response
    view: "loading", // list | pin | names | waiting | gate | exam | submitted | empty
    exam: null, // exam chosen in the join flow {id,title}
    pin: "",
    students: [],
    pickedId: null,
    attemptId: null,
    questions: null,
    answers: {}, // questionId -> displayed option index
    cur: 0,
    showGrid: false,
    deadline: 0, // performance.now() based
    gatePassed: false,
    away: false, // inside a violation episode
    strikes: 0,
    maxStrikes: 3,
    lockedOverlay: false,
    timeUpAt: 0,
  };

  // ---------- persistence of unsent answers (survives refresh / battery death) ----------
  const pendKey = () => `ep_pending_${S.attemptId}`;
  function loadPending() {
    try { return JSON.parse(localStorage.getItem(pendKey()) || "{}"); } catch { return {}; }
  }
  function savePending(p) {
    try { localStorage.setItem(pendKey(), JSON.stringify(p)); } catch {}
  }
  function dismissed() {
    try { return JSON.parse(localStorage.getItem("ep_dismissed") || "[]"); } catch { return []; }
  }
  function dismiss(id) {
    try { localStorage.setItem("ep_dismissed", JSON.stringify([...dismissed(), id].slice(-20))); } catch {}
  }

  // ---------- polling ----------
  function pollInterval() {
    const st = S.home?.attempt?.status;
    if (st === "answering") return 8000;
    if (st === "waiting" || st === "paused" || st === "locked") return 3000;
    return 4000;
  }
  const poll = poller(refresh, pollInterval);

  function setNet(ok) {
    document.getElementById("net").classList.toggle("hidden", ok);
  }

  async function refresh() {
    let data;
    try {
      data = await api("GET", "/api/student/state");
      setNet(true);
    } catch (e) {
      setNet(false);
      return;
    }
    S.home = data;
    await flushPending();
    route();
  }

  function route() {
    const a = S.home?.attempt;
    if (a && a.status === "submitted" && !dismissed().includes(a.id)) {
      return go("submitted");
    }
    if (!a || a.status === "submitted") {
      if (S.attemptId && S.view !== "submitted") {
        // Our attempt vanished: the proctor reset it.
        toast("Your exam session was reset by the proctor.");
        leaveExamMode();
        S.attemptId = null;
        S.questions = null;
        S.view = "list";
      }
      if (["pin", "names"].includes(S.view)) {
        // Mid join flow: stay unless the exam was disabled.
        if (!S.home.exams.some((e) => e.id === S.exam?.id)) {
          toast("That exam is no longer available.");
          return go("list");
        }
        return;
      }
      return go(S.home.exams.length ? "list" : "empty");
    }

    // active attempt
    if (S.attemptId !== a.id) {
      S.attemptId = a.id;
      S.questions = null;
      S.gatePassed = false;
    }
    S.strikes = a.strikes;
    S.maxStrikes = a.maxStrikes;
    setDeadline(a.remainingMs);

    if (a.status === "waiting") return go("waiting");
    if (a.status === "locked") {
      if (S.view !== "exam" && S.view !== "gate") go("gate");
      return showLocked();
    }
    hideLockedIfAny();
    if (a.status === "paused") {
      if (S.view !== "exam" && S.view !== "gate") go("gate");
      return showOverlay("⏸️", "Exam paused", "The proctor has paused the exam. Your timer is stopped. Please wait.", null);
    }
    if (a.status === "answering") {
      if (!S.away) hideOverlay();
      if (!S.questions) return loadQuestions();
      if (!S.gatePassed) return go("gate");
      if (S.view !== "exam") go("exam");
    }
  }

  function go(view) {
    const changed = S.view !== view;
    S.view = view;
    if (view !== "exam") leaveExamMode();
    if (changed || view === "list" || view === "empty" || view === "waiting") render();
  }

  // ---------- views ----------
  function brand() {
    return `<div class="brand"><span class="brand-mark">✓</span> Exam Protector</div>`;
  }

  function render() {
    const v = S.view;
    if (v === "empty") {
      $app.innerHTML = `<div class="center-screen">
        <div class="big-icon">📝</div>
        <h1>No exam available</h1>
        <p class="muted">This page updates by itself when your exam opens. No need to refresh.</p></div>`;
    } else if (v === "list") {
      const exams = S.home.exams;
      $app.innerHTML = `${brand()}<h1>Choose your exam</h1><p class="muted">Tap your exam and enter the PIN your proctor gives you.</p>
        <div class="exam-list">${exams.map((e) => `
          <button class="exam-card" data-id="${e.id}" ${e.state === "ended" ? "disabled" : ""}>
            <div><div class="title" dir="auto">${esc(e.title)}</div>
            <div class="muted small">${e.duration_min} minutes · ${stateLabel(e.state)}</div></div>
            <span class="chev">›</span>
          </button>`).join("")}</div>`;
      $app.querySelectorAll(".exam-card").forEach((b) =>
        b.addEventListener("click", () => {
          const e = exams.find((x) => x.id === Number(b.dataset.id));
          S.exam = { id: e.id, title: e.title };
          S.pin = "";
          go("pin");
        })
      );
    } else if (v === "pin") {
      $app.innerHTML = `<div class="panel">
        <button class="back" id="back">‹ All exams</button>
        <h1 dir="auto">${esc(S.exam.title)}</h1>
        <form id="pinform" class="card" autocomplete="off">
          <label for="pin">Exam PIN</label>
          <input id="pin" class="pin-input" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code" placeholder="••••••" required>
          <p class="error" id="err"></p>
          <button class="btn primary block" id="go">Continue</button>
        </form></div>`;
      const $pin = document.getElementById("pin");
      $pin.focus();
      $pin.addEventListener("input", () => ($pin.value = $pin.value.replace(/\D/g, "").slice(0, 6)));
      document.getElementById("back").onclick = () => go(S.home.exams.length ? "list" : "empty");
      document.getElementById("pinform").onsubmit = async (ev) => {
        ev.preventDefault();
        const err = document.getElementById("err");
        if ($pin.value.length !== 6) return (err.textContent = "The PIN has 6 digits.");
        const btn = document.getElementById("go");
        btn.disabled = true;
        try {
          const r = await api("POST", "/api/student/verify", { examId: S.exam.id, pin: $pin.value });
          S.pin = $pin.value;
          S.students = r.students;
          S.pickedId = null;
          S.group = null;
          go("names");
        } catch (e) {
          err.textContent = e.message;
          btn.disabled = false;
        }
      };
    } else if (v === "names") {
      renderNames();
    } else if (v === "waiting") {
      const a = S.home.attempt;
      $app.innerHTML = `<div class="center-screen">
        <div class="big-icon">⏳</div>
        <h1>You're in the waiting room</h1>
        <p><bdi class="name">${esc(a.name)}</bdi> · <bdi>${esc(a.examTitle)}</bdi></p>
        <p class="muted">The exam starts when the proctor presses Start. Keep this page open.<br>You will need to switch to fullscreen when it starts.</p>
        <p class="muted small">Time allowed: ${a.durationMin} minutes</p></div>`;
    } else if (v === "gate") {
      const a = S.home.attempt;
      $app.innerHTML = `<div class="center-screen">
        <div class="big-icon">🛡️</div>
        <h1 dir="auto">${esc(a.examTitle)}</h1>
        <p><bdi class="name">${esc(a.name)}</bdi></p>
        <div class="card" style="text-align:start;max-width:440px">
          <p><b>Before you start:</b></p>
          <ul style="margin:0 0 .5em;padding-inline-start:1.2em">
            <li>The exam runs in ${fsSupported ? "<b>fullscreen</b>" : "this tab"}. Do not leave it.</li>
            <li>Switching apps, tabs or windows${fsSupported ? ", or leaving fullscreen," : ""} is reported to the proctor.</li>
            <li>After ${S.maxStrikes} warnings you are locked out until the proctor unlocks you.</li>
            <li>Your answers save automatically.</li>
          </ul>
        </div>
        <button class="btn primary" id="start" style="min-width:240px;margin-top:10px">${fsSupported ? "Enter fullscreen & start" : "Start exam"}</button>
        ${fsSupported ? "" : `<p class="muted small">Fullscreen is not supported on this device. Tab and app switches are still monitored.</p>`}
      </div>`;
      document.getElementById("start").onclick = startExamUI;
    } else if (v === "exam") {
      renderExam();
    } else if (v === "submitted") {
      leaveExamMode();
      const a = S.home.attempt;
      $app.innerHTML = `<div class="center-screen">
        <div class="big-icon">✅</div>
        <h1>Your exam has been submitted ✅</h1>
        <p class="muted"><bdi>${esc(a.examTitle)}</bdi> · <bdi class="name">${esc(a.name)}</bdi></p>
        <button class="btn" id="done" style="margin-top:16px">Done</button></div>`;
      document.getElementById("done").onclick = () => {
        dismiss(a.id);
        S.attemptId = null;
        S.questions = null;
        go(S.home.exams.length ? "list" : "empty");
      };
    }
  }

  function stateLabel(s) {
    return { idle: "Not started", running: "In progress", paused: "Paused", ended: "Ended" }[s] || s;
  }

  function renderNames() {
    $app.innerHTML = `<div class="panel" style="margin-top:4vh">
      <button class="back" id="back">‹ Back</button>
      <h1>Pick your name</h1>
      <p class="muted"><bdi>${esc(S.exam.title)}</bdi>. Your name will be locked to this device.</p>
      <input id="q" type="search" placeholder="Search your name or ID…" dir="auto" autocomplete="off">
      <div class="names" id="names" role="list"></div>
      <p class="error" id="err"></p>
      <button class="btn primary block" id="join" disabled>This is me – join</button></div>`;
    const $names = document.getElementById("names");
    // Group by list id (two lists may share a name); label with the list name.
    const groups = [...new Map(S.students.map((s) => [s.grpId, s.grp])).entries()].map(([id, name]) => ({ id, name }));
    const dupNames = new Set(groups.map((g) => g.name).filter((n, i, a) => a.indexOf(n) !== i));
    const label = (g) => (dupNames.has(g.name) ? `${g.name} (#${g.id})` : g.name);
    if (groups.length === 1) S.group = groups[0].id;
    const resetPick = () => { S.pickedId = null; document.getElementById("join").disabled = true; };
    const draw = () => {
      const q = document.getElementById("q").value.trim().toLowerCase();
      // Several groups (lists) on this exam: pick your group first, unless searching.
      if (!q && !S.group) {
        resetPick(); // a name picked from search results must not stay selected out of sight
        $names.innerHTML = `<p class="muted small" style="margin:0">Choose your group:</p>` +
          groups.map((g) => `<button class="name-btn group-btn" data-g="${g.id}"><span class="name" dir="auto">${esc(label(g))}</span>
            <span class="muted small">${S.students.filter((s) => s.grpId === g.id).length} students ›</span></button>`).join("");
        $names.querySelectorAll(".group-btn").forEach((b) => b.addEventListener("click", () => { S.group = Number(b.dataset.g); draw(); }));
        return;
      }
      const list = S.students.filter((s) => (q ? s.name.toLowerCase().includes(q) || (s.code || "").toLowerCase().includes(q) : s.grpId === S.group));
      if (S.pickedId && !list.some((s) => s.id === S.pickedId)) resetPick();
      const cur = groups.find((g) => g.id === S.group);
      const head = !q && groups.length > 1
        ? `<button class="back" id="chg" style="margin:0">‹ Group: <bdi>${esc(cur ? label(cur) : "")}</bdi> (change)</button>` : "";
      $names.innerHTML = head + (list.length
        ? list.map((s) => `<button class="name-btn" role="listitem" data-id="${s.id}" ${s.taken ? "disabled" : ""} aria-pressed="${S.pickedId === s.id}">
            <span class="name" dir="auto">${esc(s.name)}</span>
            ${s.code ? `<span class="muted small" dir="ltr">${esc(s.code)}</span>` : ""}
            ${q && groups.length > 1 ? `<span class="badge" dir="auto">${esc(s.grp)}</span>` : ""}
            ${s.taken ? `<span class="badge">taken</span>` : ""}</button>`).join("")
        : `<p class="muted">No matching names.</p>`);
      const chg = document.getElementById("chg");
      if (chg) chg.onclick = () => { S.group = null; resetPick(); draw(); };
      $names.querySelectorAll(".name-btn").forEach((b) =>
        b.addEventListener("click", () => {
          S.pickedId = Number(b.dataset.id);
          document.getElementById("join").disabled = false;
          draw();
        })
      );
    };
    draw();
    document.getElementById("q").addEventListener("input", draw);
    document.getElementById("back").onclick = () => go("pin");
    document.getElementById("join").onclick = async () => {
      const s = S.students.find((x) => x.id === S.pickedId);
      if (!s) return;
      if (!confirm(`Join as “${s.name}”?\n\nThis name will be locked to this device.`)) return;
      const btn = document.getElementById("join");
      btn.disabled = true;
      try {
        await api("POST", "/api/student/join", { examId: S.exam.id, pin: S.pin, studentId: s.id });
        S.pin = "";
        poll.now();
      } catch (e) {
        document.getElementById("err").textContent = e.message;
        btn.disabled = false;
        if (e.code === "name_taken") {
          s.taken = true;
          S.pickedId = null;
          draw();
        }
      }
    };
  }

  // ---------- exam ----------
  async function loadQuestions() {
    try {
      const r = await api("GET", "/api/student/questions");
      S.questions = r.questions;
      S.answers = {};
      for (const [k, v] of Object.entries(r.answers)) S.answers[k] = v;
      // re-apply any answers that never reached the server
      for (const [k, v] of Object.entries(loadPending())) S.answers[k] = v;
      setDeadline(r.remainingMs);
      if (S.cur >= S.questions.length) S.cur = 0;
      route();
    } catch (e) {
      if (["submitted", "no_attempt", "paused", "waiting", "locked"].includes(e.code)) return poll.now();
      toast(e.message);
    }
  }

  async function startExamUI() {
    if (fsSupported) {
      try {
        await requestFs();
      } catch {
        toast("Please allow fullscreen to start the exam.");
        return;
      }
    } else {
      report("no_fullscreen");
    }
    S.gatePassed = true;
    S.away = false;
    go("exam");
  }

  function requestFs() {
    const el = document.documentElement;
    if (el.requestFullscreen) return el.requestFullscreen({ navigationUI: "hide" });
    if (el.webkitRequestFullscreen) return Promise.resolve(el.webkitRequestFullscreen());
    return Promise.reject(new Error("unsupported"));
  }
  const isFs = () => !!(document.fullscreenElement || document.webkitFullscreenElement);

  function setDeadline(ms) {
    if (typeof ms === "number") S.deadline = performance.now() + ms;
  }
  const remaining = () => S.deadline - performance.now();

  function renderExam() {
    enterExamMode();
    const qs = S.questions;
    const q = qs[S.cur];
    const answered = qs.filter((x) => S.answers[x.id] !== undefined && S.answers[x.id] !== null).length;
    const a = S.home.attempt;
    $app.innerHTML = `
      <div class="exam-top">
        <div style="min-width:0"><div class="title" dir="auto">${esc(a.examTitle)}</div>
        <div class="muted small"><bdi>${esc(a.name)}</bdi> · ${answered}/${qs.length} answered</div></div>
        <div class="timer" id="timer" aria-label="Time left">--:--</div>
      </div>
      <div class="progress"><div style="width:${(answered / qs.length) * 100}%"></div></div>
      ${S.showGrid ? gridHtml() : questionHtml(q)}
      <div class="save-state" id="save"></div>`;
    tickTimer();
    wireExam();
  }

  // Arabic (or any RTL) question → whole card right-to-left, Arabic letters and صح / خطأ.
  const isRtl = (t) => {
    const m = String(t).match(/[A-Za-z\u00C0-\u024F\u0590-\u08FF\uFB1D-\uFEFC]/);
    return !!m && /[\u0590-\u08FF\uFB1D-\uFEFC]/.test(m[0]);
  };
  const AR_LETTERS = ["أ", "ب", "ج", "د", "هـ", "و"];

  function questionHtml(q) {
    const chosen = S.answers[q.id];
    const last = S.cur === S.questions.length - 1;
    const rtl = isRtl(q.text);
    const label = (o, i) =>
      q.type === "tf" ? (rtl ? (i === 0 ? "صح" : "خطأ") : o) : o;
    const letter = (i) =>
      q.type === "tf" ? (rtl ? (i === 0 ? "✓" : "✗") : i === 0 ? "T" : "F") : rtl ? AR_LETTERS[i] : LETTERS[i];
    return `<section class="card" aria-labelledby="qt" dir="${rtl ? "rtl" : "ltr"}" lang="${rtl ? "ar" : "en"}">
      <div class="qnum">${rtl ? `السؤال ${S.cur + 1} من ${S.questions.length}${q.type === "tf" ? " · صح / خطأ" : ""}` : `Question ${S.cur + 1} of ${S.questions.length}${q.type === "tf" ? " · True / False" : ""}`}</div>
      <div class="qtext" id="qt">${esc(q.text)}</div>
      <div class="options" role="radiogroup" aria-labelledby="qt">
        ${q.options.map((o, i) => `<button class="opt" role="radio" aria-checked="${chosen === i}" data-i="${i}">
          <span class="letter">${letter(i)}</span><span class="otext">${esc(label(o, i))}</span></button>`).join("")}
      </div></section>
      <div class="nav">
        <button class="btn" id="prev" ${S.cur === 0 ? "disabled" : ""}>‹ Previous</button>
        <button class="btn" id="grid">☰ All</button>
        ${last ? `<button class="btn ok" id="submit">Submit</button>` : `<button class="btn primary" id="next">Next ›</button>`}
      </div>`;
  }

  function gridHtml() {
    const unanswered = S.questions.filter((q) => S.answers[q.id] === undefined || S.answers[q.id] === null).length;
    return `<section class="card">
      <h2>All questions</h2>
      <div class="legend"><span>■ answered</span><span>□ not answered</span></div>
      <div class="grid">${S.questions.map((q, i) => `<button data-j="${i}" class="${S.answers[q.id] !== undefined && S.answers[q.id] !== null ? "answered" : ""} ${i === S.cur ? "current" : ""}">${i + 1}</button>`).join("")}</div>
      <p class="muted small">${unanswered ? `${unanswered} question(s) not answered yet.` : "All questions answered."}</p>
      <div class="nav"><button class="btn" id="back-q">‹ Back to question</button><button class="btn ok" id="submit">Submit exam</button></div>
    </section>`;
  }

  function wireExam() {
    $app.querySelectorAll(".opt").forEach((b) =>
      b.addEventListener("click", () => choose(S.questions[S.cur].id, Number(b.dataset.i)))
    );
    $app.querySelectorAll("[data-j]").forEach((b) =>
      b.addEventListener("click", () => {
        S.cur = Number(b.dataset.j);
        S.showGrid = false;
        renderExam();
      })
    );
    const on = (id, fn) => document.getElementById(id) && (document.getElementById(id).onclick = fn);
    on("prev", () => { S.cur--; renderExam(); });
    on("next", () => { S.cur++; renderExam(); });
    on("grid", () => { S.showGrid = true; renderExam(); });
    on("back-q", () => { S.showGrid = false; renderExam(); });
    on("submit", submitExam);
  }

  // ---------- autosave ----------
  let saving = false;
  function choose(qid, i) {
    S.answers[qid] = S.answers[qid] === i ? null : i; // tap again to clear
    const p = loadPending();
    p[qid] = S.answers[qid];
    savePending(p);
    renderExam();
    flushPending();
  }

  async function flushPending() {
    if (saving || !S.attemptId) return;
    const p = loadPending();
    const ids = Object.keys(p);
    if (!ids.length) return;
    saving = true;
    setSave("Saving…");
    try {
      for (const qid of ids) {
        const r = await api("POST", "/api/student/answer", { questionId: Number(qid), choice: p[qid] });
        setDeadline(r.remainingMs);
        const cur = loadPending();
        if (cur[qid] === p[qid]) delete cur[qid];
        savePending(cur);
      }
      setSave("All answers saved ✓");
      setNet(true);
    } catch (e) {
      if (e.status === 0) {
        setNet(false);
        setSave("Not saved yet – waiting for connection…");
      } else {
        setSave("");
        if (["submitted", "no_attempt", "locked", "paused", "waiting"].includes(e.code)) {
          if (e.code === "submitted" || e.code === "no_attempt") savePending({});
          poll.now();
        } else toast(e.message);
      }
    } finally {
      saving = false;
    }
    if (Object.keys(loadPending()).length) setTimeout(flushPending, 3000);
  }
  function setSave(t) {
    const el = document.getElementById("save");
    if (el) el.textContent = t;
  }

  async function submitExam() {
    const unanswered = S.questions.filter((q) => S.answers[q.id] === undefined || S.answers[q.id] === null).length;
    const msg = unanswered
      ? `You have ${unanswered} unanswered question(s).\n\nSubmit anyway? You cannot change answers after submitting.`
      : "Submit your exam? You cannot change answers after submitting.";
    S.suppress = true; // confirm() blurs the window on some browsers
    const ok = confirm(msg);
    setTimeout(() => (S.suppress = false), 500);
    if (!ok) return;
    await flushPending();
    if (Object.keys(loadPending()).length) return toast("Some answers are not saved yet. Check your connection and try again.");
    try {
      await api("POST", "/api/student/submit");
      leaveExamMode();
      poll.now();
    } catch (e) {
      if (e.code === "submitted") return poll.now();
      toast(e.message);
    }
  }

  // ---------- timer ----------
  function tickTimer() {
    const el = document.getElementById("timer");
    if (!el || !S.home?.attempt) return;
    const st = S.home.attempt.status;
    const ms = remaining();
    el.textContent = fmtTime(ms);
    el.classList.toggle("low", ms < 60_000);
    if (st === "answering" && ms <= 0 && !S.timeUpAt) {
      S.timeUpAt = Date.now();
      leaveExamMode();
      showOverlay("⏰", "Time is up", "Submitting your exam…", null);
      flushPending().finally(() => setTimeout(() => poll.now(), 3500));
    }
  }
  setInterval(() => {
    if (S.view === "exam" && S.home?.attempt?.status === "answering") tickTimer();
  }, 250);

  // ---------- anti-cheating ----------
  let monitoring = false;
  function enterExamMode() {
    if (monitoring) return;
    monitoring = true;
    S.timeUpAt = 0;
    document.body.classList.add("exam-mode");
  }
  function leaveExamMode() {
    monitoring = false;
    document.body.classList.remove("exam-mode");
    if (isFs() && S.view !== "exam") (document.exitFullscreen || document.webkitExitFullscreen || (() => {})).call(document);
  }
  const active = () => monitoring && S.view === "exam" && S.home?.attempt?.status === "answering" && !S.suppress;

  async function violation(kind) {
    if (!active() || S.away) return;
    S.away = true;
    showViolation(null);
    try {
      const r = await api("POST", "/api/student/event", { kind });
      S.strikes = r.strikes;
      if (r.locked) {
        S.home.attempt.status = "locked";
        showLocked();
      } else showViolation(r.strikes);
    } catch {
      showViolation(null);
    }
  }

  function showViolation(strikes) {
    const left = strikes == null ? "" : ` Warning ${strikes} of ${S.maxStrikes}. After ${S.maxStrikes} warnings you will be locked out.`;
    showOverlay("⚠️", "You left the exam", `This has been reported to the proctor.${left}`, fsSupported ? "Return to exam (fullscreen)" : "Return to exam", async () => {
      if (fsSupported && !isFs()) {
        try { await requestFs(); } catch { return toast("Fullscreen is required to continue."); }
      }
      S.away = false;
      hideOverlay();
      report("returned");
    });
  }

  function showLocked() {
    S.lockedOverlay = true;
    S.away = false;
    showOverlay("🔒", "You are locked", "Too many warnings. Raise your hand and call the proctor. Your answers so far are saved.", null);
  }
  function hideLockedIfAny() {
    if (S.lockedOverlay) {
      S.lockedOverlay = false;
      hideOverlay();
      S.gatePassed = false; // must re-enter fullscreen
      go("gate");
    }
  }

  const lastReport = {};
  function report(kind) {
    const now = Date.now();
    if (lastReport[kind] && now - lastReport[kind] < 5000) return;
    lastReport[kind] = now;
    api("POST", "/api/student/event", { kind }).catch(() => {});
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") violation("tab_hidden");
    else if (S.view !== "exam") poll.now();
  });
  window.addEventListener("blur", () => {
    setTimeout(() => {
      if (!document.hasFocus() && document.visibilityState === "visible") violation("window_blur");
    }, 300);
  });
  const onFsChange = () => {
    if (!isFs() && fsSupported) violation("fullscreen_exit");
  };
  document.addEventListener("fullscreenchange", onFsChange);
  document.addEventListener("webkitfullscreenchange", onFsChange);

  for (const ev of ["copy", "cut", "paste"]) {
    document.addEventListener(ev, (e) => {
      if (!monitoring) return;
      e.preventDefault();
      report(ev);
      toast(`${ev[0].toUpperCase() + ev.slice(1)} is disabled during the exam.`);
    });
  }
  document.addEventListener("contextmenu", (e) => {
    if (!monitoring) return;
    e.preventDefault();
    report("contextmenu");
  });
  document.addEventListener("dragstart", (e) => monitoring && e.preventDefault());
  document.addEventListener("selectstart", (e) => monitoring && e.target.tagName !== "INPUT" && e.preventDefault());
  document.addEventListener("keydown", (e) => {
    if (!monitoring) return;
    const k = e.key.toLowerCase();
    const mod = e.ctrlKey || e.metaKey;
    const blocked =
      (mod && ["c", "v", "x", "a", "p", "s", "u", "f", "g", "h", "j", "o", "r", "t", "n", "w"].includes(k)) ||
      (mod && e.shiftKey && ["i", "j", "c", "k"].includes(k)) ||
      ["f12", "printscreen", "f5", "f11"].includes(k) ||
      (e.altKey && ["tab", "arrowleft", "arrowright"].includes(k));
    if (blocked) {
      e.preventDefault();
      e.stopPropagation();
      report("shortcut");
    }
  }, true);
  window.addEventListener("beforeunload", (e) => {
    if (active()) {
      e.preventDefault();
      e.returnValue = "";
    }
  });

  // ---------- overlay ----------
  function showOverlay(icon, title, text, btnText, onBtn) {
    const o = document.getElementById("overlay");
    document.getElementById("overlay-icon").textContent = icon;
    document.getElementById("overlay-title").textContent = title;
    document.getElementById("overlay-text").textContent = text;
    const b = document.getElementById("overlay-btn");
    b.classList.toggle("hidden", !btnText);
    if (btnText) {
      b.textContent = btnText;
      b.onclick = onBtn;
    }
    o.classList.remove("hidden");
  }
  function hideOverlay() {
    document.getElementById("overlay").classList.add("hidden");
  }

  window.addEventListener("online", () => { setNet(true); flushPending(); poll.now(); });
  poll.start();
})();
