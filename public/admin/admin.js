(() => {
  const { esc, api, toast, fmtTime, poller } = EP;
  const $view = document.getElementById("view");
  const LETTERS = "ABCDEF";
  let activePoll = null;
  let lists = [];
  let ME = { username: "", role: "admin" }; // the signed-in account
  // The group this device watches (e.g. the hall examiner's group); "" = all groups. Kept on the device.
  const loadGroup = () => { try { return localStorage.getItem("ep_watch_group") || ""; } catch { return ""; } };
  const saveGroup = (g) => { try { localStorage.setItem("ep_watch_group", g); } catch {} };
  const isExaminer = () => ME.role === "examiner";
  // Pages an examiner may open; everything else sends them to the overview.
  const EXAMINER_PAGES = ["overview", "monitor", "results", "settings"];

  // ---------- boot / auth ----------
  async function boot() {
    try {
      ME = await api("GET", "/api/admin/me");
      showShell();
    } catch {
      showLogin();
    }
  }
  // Examiners see only Overview and Settings in the menu, and their role next to Sign out.
  function applyRole() {
    document.querySelectorAll("#nav a").forEach((a) => (a.hidden = isExaminer() && !EXAMINER_PAGES.includes(a.dataset.nav)));
    const who = document.getElementById("who");
    who.innerHTML = isExaminer()
      ? `<b dir="auto">${esc(ME.username)}</b> · Examiner`
      : `<b dir="auto">${esc(ME.username)}</b>`;
  }
  function showLogin() {
    stopPoll();
    document.getElementById("shell").classList.add("hidden");
    document.getElementById("login").classList.remove("hidden");
    document.getElementById("u").focus();
  }
  function showShell() {
    document.getElementById("login").classList.add("hidden");
    document.getElementById("shell").classList.remove("hidden");
    applyRole();
    route();
  }
  document.getElementById("login-form").onsubmit = async (e) => {
    e.preventDefault();
    const err = document.getElementById("login-err");
    err.textContent = "";
    try {
      await api("POST", "/api/admin/login", { username: document.getElementById("u").value, password: document.getElementById("p").value });
      document.getElementById("p").value = "";
      ME = await api("GET", "/api/admin/me");
      showShell();
    } catch (x) {
      err.textContent = x.message;
    }
  };
  document.getElementById("logout").onclick = async () => {
    await api("POST", "/api/admin/logout").catch(() => {});
    showLogin();
  };

  // All API calls from views go through here so an expired session returns to login.
  async function call(method, path, body) {
    try {
      return await api(method, path, body);
    } catch (e) {
      if (e.status === 401) showLogin();
      throw e;
    }
  }
  async function act(fn, okMsg) {
    try {
      const r = await fn();
      if (okMsg) toast(okMsg);
      return r;
    } catch (e) {
      toast(e.message, 4000);
      return null;
    }
  }

  // ---------- router ----------
  function stopPoll() {
    if (activePoll) activePoll.stop();
    activePoll = null;
  }
  function route() {
    stopPoll();
    closeDlg();
    let [, page = "overview", id] = location.hash.split("/");
    if (isExaminer() && !EXAMINER_PAGES.includes(page)) page = "overview";
    document.querySelectorAll("#nav a").forEach((a) =>
      a.classList.toggle("active", a.dataset.nav === page || (page === "exam" && a.dataset.nav === "exams") || ((page === "monitor" || page === "results") && a.dataset.nav === "overview"))
    );
    const views = { overview, exams, exam: examEdit, monitor, results, version: versionView, versions: versionsView, lists: listsView, screens, settings };
    (views[page] || overview)(Number(id));
    window.scrollTo(0, 0);
  }
  window.addEventListener("hashchange", route);

  // ---------- dialog ----------
  const dlg = document.getElementById("dlg");
  function openDlg(html) {
    document.getElementById("dlg-body").innerHTML = html;
    if (!dlg.open) dlg.showModal();
    return document.getElementById("dlg-body");
  }
  function closeDlg() {
    if (dlg.open) dlg.close();
  }
  dlg.addEventListener("click", (e) => e.target === dlg && closeDlg());

  const stateBadge = (s) =>
    `<span class="badge ${{ running: "ok", paused: "warn", ended: "", idle: "primary" }[s]}">${{ idle: "Not started", running: "Running", paused: "Paused", ended: "Ended" }[s]}</span>`;

  async function loadLists() {
    lists = (await call("GET", "/api/admin/lists")).lists;
    return lists;
  }

  // ---------- overview ----------
  function overview() {
    $view.innerHTML = `<div class="page-head"><h1>Overview</h1><span class="spacer"></span>
      <button class="btn primary" id="startall">▶ Start all</button></div>
      <div class="row" style="align-items:center;margin-bottom:12px"><label for="fgrp"><b>My group</b></label>
        <select id="fgrp" aria-label="Show one group" style="width:auto;min-width:220px"><option value="">All groups</option></select>
        <span class="muted small" id="fgrpnote"></span></div>
      <p class="muted">Enabled and running exams. Click a card to open its live monitor.</p>
      <div class="cards" id="cards"><div class="empty">Loading…</div></div>
      <section class="card" id="flagbox" style="margin-top:16px" hidden>
        <div class="row" style="align-items:center;margin-bottom:10px"><h2 style="margin:0">⚠ Flagged students</h2></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Student</th><th>Group</th><th>Exam</th><th>Warnings</th><th>Status</th><th></th></tr></thead>
          <tbody id="frows"></tbody></table></div>
      </section>`;
    document.getElementById("startall").onclick = startAll;
    if (isExaminer()) document.getElementById("startall").remove();
    let group = loadGroup(); // "" = all groups; remembered on this device
    let last = null;
    const drawFlagged = () => {
      const rows = document.getElementById("frows");
      if (!rows || !last) return;
      const list = group ? last.flagged.filter((f) => f.group === group) : last.flagged;
      rows.innerHTML = list.length ? list.map((f) => `<tr>
          <td><b dir="auto">${esc(f.name)}</b>${f.code ? `<div class="muted small" dir="ltr">${esc(f.code)}</div>` : ""}</td>
          <td class="small" dir="auto">${esc(f.group || "–")}</td>
          <td class="small" dir="auto">${esc(f.exam)}</td>
          <td class="num"><span class="badge warn">${f.violations}</span></td>
          <td>${f.locked ? `<span class="badge danger">🔒 Locked</span>` : `<span class="badge warn">⚠ Flagged</span>`}</td>
          <td><a class="btn sm" href="#/monitor/${f.examId}">Open</a></td></tr>`).join("")
        : `<tr><td colspan="6" class="empty">${group ? "No flagged students in this group." : "No flagged students."}</td></tr>`;
    };
    document.getElementById("fgrp").onchange = (ev) => { group = ev.target.value; saveGroup(group); drawCards(); drawFlagged(); };
    const draw = async () => {
      const d = await call("GET", "/api/admin/overview");
      const { exams } = d;
      const el = document.getElementById("cards");
      if (!el) return;
      last = d;
      const box = document.getElementById("flagbox");
      box.hidden = !exams.length;
      const sel = document.getElementById("fgrp");
      // The remembered group no longer exists (deleted or renamed): forget it and show all groups.
      if (group && d.allGroups && !d.allGroups.includes(group)) {
        group = "";
        saveGroup("");
        sel.dataset.groups = "";
      }
      if (sel.dataset.groups !== JSON.stringify(d.groups)) {
        sel.dataset.groups = JSON.stringify(d.groups);
        // A remembered group with no open exam right now stays chosen, so the device keeps its group.
        const opts = group && !d.groups.includes(group) ? [...d.groups, group] : d.groups;
        sel.innerHTML = `<option value="">All groups</option>` + opts.map((g) => `<option value="${esc(g)}">${esc(g)}</option>`).join("");
        sel.value = group;
      }
      drawFlagged();
      drawCards();
    };
    // Exam cards; with a group chosen, only exams of that group, showing that group's numbers.
    const drawCards = () => {
      const el = document.getElementById("cards");
      if (!el || !last) return;
      const exams = last.exams
        .map((e) => {
          if (!group) return e;
          const g = (e.groups || []).find((x) => x.group === group);
          return g ? { ...e, total: g.total, joined: g.joined, submitted: g.submitted, flagged: g.flagged } : null;
        })
        .filter(Boolean);
      document.getElementById("fgrpnote").textContent = group ? `Showing only ${group}: its exams, students and alerts.` : "";
      if (!exams.length) {
        el.innerHTML = last.exams.length
          ? `<div class="card empty" style="grid-column:1/-1">No open exam for this group right now.</div>`
          : `<div class="card empty" style="grid-column:1/-1">No enabled exams.${isExaminer() ? "" : ` Go to <a href="#/exams">Exams</a> to create one and switch it on.`}</div>`;
        return;
      }
      el.innerHTML = exams.map((e) => `
        <button class="card exam-tile" data-id="${e.id}">
          <div class="row"><span class="t" dir="auto">${esc(e.title)}</span><span class="spacer"></span>${stateBadge(e.state)}</div>
          <div class="row"><span class="clock" data-ms="${e.state === "running" ? e.remainingMs : ""}">${fmtTime(e.remainingMs)}</span><span class="muted small">left</span>
            <span class="spacer"></span><span class="muted small">PIN <b dir="ltr">${esc(e.pin)}</b></span></div>
          <div class="stats">
            <div class="stat"><b>${e.joined}<small class="muted">/${e.total}</small></b><span>joined</span></div>
            <div class="stat"><b>${e.submitted}</b><span>submitted</span></div>
            <div class="stat ${e.flagged ? "warn" : ""}"><b>${e.flagged}</b><span>flagged</span></div>
          </div>
        </button>`).join("");
      el.querySelectorAll(".exam-tile").forEach((b) => (b.onclick = () => (location.hash = `#/monitor/${b.dataset.id}`)));
      startClocks();
    };
    activePoll = poller(draw, 3000);
    activePoll.start();
  }

  // live countdown between polls
  let clockTimer;
  function startClocks() {
    const t0 = performance.now();
    clearInterval(clockTimer);
    clockTimer = setInterval(() => {
      document.querySelectorAll(".clock[data-ms]").forEach((c) => {
        if (c.dataset.ms === "") return;
        c.textContent = fmtTime(Number(c.dataset.ms) - (performance.now() - t0));
      });
    }, 500);
  }

  async function startAll() {
    if (!confirm("Start every enabled exam that has not started yet (and resume paused ones)?")) return;
    const r = await act(() => call("POST", "/api/admin/start-all"));
    if (!r) return;
    toast(r.started.length ? `Started: ${r.started.join(", ")}` : "Nothing to start", 4000);
    if (r.skipped.length) alert("Not started:\n" + r.skipped.join("\n"));
    activePoll?.now();
  }

  // ---------- exams list ----------
  async function exams() {
    $view.innerHTML = `<div class="page-head"><h1>Exams</h1><span class="spacer"></span>
      <a class="btn" href="#/versions">🗂 Saved results</a>
      <button class="btn" id="startall">▶ Start all</button>
      <button class="btn primary" id="new">+ New exam</button></div>
      <div id="list"><div class="empty">Loading…</div></div>`;
    document.getElementById("startall").onclick = startAll;
    document.getElementById("new").onclick = newExam;
    const [{ exams }] = await Promise.all([call("GET", "/api/admin/exams"), loadLists()]);
    const el = document.getElementById("list");
    if (!exams.length) {
      el.innerHTML = `<div class="card empty">No exams yet. Click <b>+ New exam</b>.</div>`;
      return;
    }
    el.innerHTML = `<div class="table-wrap"><table>
      <thead><tr><th>Exam</th><th>Status</th><th>Visible to students</th><th>PIN</th><th>Questions <span title="per student of bank">(per student)</span></th><th>Student lists</th><th>Time</th><th></th></tr></thead>
      <tbody>${exams.map((e) => `<tr>
        <td><a href="#/exam/${e.id}" dir="auto"><b>${esc(e.title)}</b></a></td>
        <td>${stateBadge(e.state)}</td>
        <td><label class="switch"><input type="checkbox" data-enable="${e.id}" ${e.enabled ? "checked" : ""}> <span class="small">${e.enabled ? "On" : "Off"}</span></label></td>
        <td class="num" dir="ltr">${esc(e.pin)}</td>
        <td class="num">${e.questionCount ? `${e.perStudent} of ${e.bankSize}` : e.bankSize}</td>
        <td dir="auto" class="small">${e.listNames ? esc(e.listNames) : `<span class="badge warn">none</span>`}</td>
        <td class="num">${e.durationMin} min</td>
        <td><div class="row"><a class="btn sm" href="#/exam/${e.id}">Edit</a><a class="btn sm" href="#/monitor/${e.id}">Monitor</a><a class="btn sm" href="#/results/${e.id}">Results</a></div></td>
      </tr>`).join("")}</tbody></table></div>`;
    el.querySelectorAll("[data-enable]").forEach((cb) =>
      cb.addEventListener("change", async () => {
        const ok = await act(() => call("PUT", `/api/admin/exams/${cb.dataset.enable}`, { enabled: cb.checked }), cb.checked ? "Exam is now visible to students" : "Exam hidden from students");
        if (!ok) cb.checked = !cb.checked;
        cb.nextElementSibling.textContent = cb.checked ? "On" : "Off";
      })
    );
  }

  // Checkbox picker: an exam can take one or more student lists (e.g. every group of a grade).
  function listChecks(selected, disabled = false) {
    if (!lists.length) return `<p class="muted small">No student lists yet. Upload them under <a href="#/lists">Student lists</a>.</p>`;
    return `<input type="search" class="list-filter" placeholder="Filter lists…" dir="auto" style="margin-bottom:8px">
      <div class="checks list-checks">${lists.slice().sort((x, y) => x.name.localeCompare(y.name, undefined, { numeric: true })).map((l) => `<label data-name="${esc(l.name.toLowerCase())}"><input type="checkbox" value="${l.id}" ${selected.includes(l.id) ? "checked" : ""} ${disabled ? "disabled" : ""}>
        <span dir="auto">${esc(l.name)}</span> <span class="muted small">(${l.count})</span></label>`).join("")}</div>`;
  }
  function wireListChecks(root) {
    const f = root.querySelector(".list-filter");
    if (f) f.onkeydown = (e) => e.key === "Enter" && e.preventDefault(); // don't submit the form
    if (f) f.oninput = () => root.querySelectorAll(".list-checks label").forEach((l) => l.classList.toggle("hidden", !l.dataset.name.includes(f.value.trim().toLowerCase())));
  }
  const checkedLists = (root) => [...root.querySelectorAll(".list-checks input:checked")].map((c) => Number(c.value));

  async function newExam() {
    await loadLists();
    const b = openDlg(`<h2>New exam</h2>
      <form id="f">
        <div class="field"><label for="t">Title</label><input id="t" required maxlength="200" dir="auto" placeholder="e.g. Physics – Midterm"></div>
        <div class="field"><label for="d">Time limit (minutes)</label><input id="d" type="number" min="1" max="600" value="30" required></div>
        <div class="field"><label>Student lists (tick every group that sits this exam)</label>${listChecks([])}</div>
        <p class="muted small">A 6-digit PIN is generated automatically.</p>
        <div class="row"><span class="spacer"></span><button type="button" class="btn" id="c">Cancel</button><button class="btn primary">Create</button></div>
      </form>`);
    b.querySelector("#c").onclick = closeDlg;
    wireListChecks(b);
    b.querySelector("#f").onsubmit = async (e) => {
      e.preventDefault();
      const r = await act(() => call("POST", "/api/admin/exams", { title: b.querySelector("#t").value, durationMin: Number(b.querySelector("#d").value), listIds: checkedLists(b) }));
      if (r) {
        closeDlg();
        location.hash = `#/exam/${r.id}`;
      }
    };
  }

  // ---------- exam editor ----------
  async function examEdit(id) {
    $view.innerHTML = `<div class="empty">Loading…</div>`;
    let data;
    try {
      [data] = await Promise.all([call("GET", `/api/admin/exams/${id}`), loadLists()]);
    } catch (e) {
      $view.innerHTML = `<div class="card empty">${esc(e.message)}</div>`;
      return;
    }
    const e = data.exam;
    let qs = data.questions.map((q) => ({ ...q, options: q.options.slice() }));
    let dirty = false;

    $view.innerHTML = `
      <div class="page-head"><a class="crumb" href="#/exams">‹ Exams</a><h1 dir="auto">${esc(e.title)}</h1>${stateBadge(e.state)}<span class="spacer"></span>
        <a class="btn" href="#/monitor/${id}">Live monitor</a><a class="btn" href="#/results/${id}">Results</a></div>
      <div class="grid2 exam-grid">
        <div class="stack">
          <section class="card">
            <div class="row"><h2 style="margin:0">Question bank <span class="muted" id="qcount"></span></h2><span class="spacer"></span>
              <button class="btn sm" id="add-mcq">+ Multiple choice</button><button class="btn sm" id="add-tf">+ True / False</button></div>
            ${data.locked ? `<p class="badge warn" style="margin-top:10px">Students have joined: questions are locked. Reset the exam to edit them.</p>` : ""}
            <div class="row" style="margin:12px 0">
              <label class="btn sm" style="margin:0">⬆ Import CSV / Excel<input type="file" id="imp" accept=".csv,.xlsx,.xls" hidden></label>
              <a class="btn sm" href="/templates/questions_template.csv" download>⬇ CSV template</a>
              <button class="btn sm" id="xtpl">⬇ Excel template</button>
            </div>
            <p class="muted small" style="margin:-4px 0 12px">Columns: <b>question</b>, <b>type</b> (M or T/F), <b>Answer</b> (M1–M6, or True/False), <b>M1</b>…<b>M6</b>. Options such as “كل ما ذكر صحيح” or “1 و 2 صحيحتان” are never shuffled.</p>
            <div id="qs"></div>
            <div class="row" style="position:sticky;bottom:0;background:var(--surface);padding-top:10px">
              <span class="muted small" id="dirty"></span><span class="spacer"></span>
              <button class="btn primary" id="saveq" ${data.locked ? "disabled" : ""}>Save questions</button></div>
          </section>
        </div>
        <div class="stack">
          <section class="card">
            <h2>Exam control</h2>
            <div class="row" id="ctl"></div>
            <p class="muted small" style="margin-top:10px">The timer runs on the server. Pausing stops every student's clock.</p>
          </section>
          <section class="card">
            <h2>PIN</h2>
            <div class="row"><span class="pin" id="pin">${esc(e.pin)}</span><span class="spacer"></span><button class="btn sm" id="regen">↻ Regenerate</button></div>
            <p class="muted small">Only this exam accepts this PIN. Students already inside are not affected by a new PIN.</p>
          </section>
          <section class="card">
            <h2>Settings</h2>
            <form id="sf">
              <div class="field"><label class="switch"><input type="checkbox" id="en" ${e.enabled ? "checked" : ""}> Visible on student site</label></div>
              <div class="field"><label for="t">Title</label><input id="t" value="${esc(e.title)}" maxlength="200" dir="auto" required></div>
              <div class="field"><label for="d">Time limit (minutes)</label><input id="d" type="number" min="1" max="600" value="${e.durationMin}" ${e.state !== "idle" ? "disabled" : ""}></div>
              <div class="field"><label for="qn">Questions per student</label>
                <input id="qn" type="number" min="1" max="500" placeholder="All questions" value="${e.questionCount ?? ""}" ${data.locked ? "disabled" : ""}>
                <p class="muted small" id="qn-help"></p></div>
              <div class="field"><label>Student lists</label>${listChecks(e.listIds)}
                ${data.locked ? `<p class="muted small">Students have joined: you can add lists, but not remove a list whose students already joined.</p>` : ""}</div>
              <div class="field"><label class="switch"><input type="checkbox" id="bv" ${e.boardVisible ? "checked" : ""}> Show on scoreboard</label></div>
              <div class="field"><label for="nm">Name on scoreboard</label>
                <select id="nm">
                  <option value="full" ${e.boardNameMode === "full" ? "selected" : ""}>Full name (Ali Hassan)</option>
                  <option value="short" ${e.boardNameMode === "short" ? "selected" : ""}>Short name (Ali H.)</option>
                  <option value="id" ${e.boardNameMode === "id" ? "selected" : ""}>Student ID only</option>
                </select></div>
              <button class="btn primary block">Save settings</button>
            </form>
          </section>
          <section class="card danger-zone">
            <h2>Danger zone</h2>
            <div class="row"><button class="btn" id="dup">Duplicate exam</button><button class="btn danger" id="reset">Reset exam</button><button class="btn danger" id="del">Delete exam</button></div>
            <p class="muted small"><b>Duplicate</b> makes a new exam with the same questions, lists and settings and a new PIN (for a repeat sitting; results stay separate). <b>Reset</b> clears all attempts, answers and alerts and returns the exam to “not started”.</p>
          </section>
        </div>
      </div>`;

    // controls
    const ctl = document.getElementById("ctl");
    const ctlBtn = (a, label, cls = "") => `<button class="btn ${cls}" data-a="${a}">${label}</button>`;
    ctl.innerHTML =
      e.state === "idle" ? ctlBtn("start", "▶ Start", "primary")
      : e.state === "running" ? ctlBtn("pause", "⏸ Pause") + ctlBtn("end", "⏹ End", "danger")
      : e.state === "paused" ? ctlBtn("resume", "▶ Resume", "primary") + ctlBtn("end", "⏹ End", "danger")
      : ctlBtn("reopen", "🔁 Reopen", "primary") + `<span class="muted small">Ended. Reopen lets students who have not sat it join (marks are kept), or Duplicate it for a full repeat.</span>`;
    ctl.querySelectorAll("[data-a]").forEach((b) => (b.onclick = () => controlExam(id, b.dataset.a, () => examEdit(id))));

    document.getElementById("regen").onclick = async () => {
      if (!confirm("Generate a new PIN? The old PIN stops working immediately.")) return;
      const r = await act(() => call("POST", `/api/admin/exams/${id}/pin`), "New PIN generated");
      if (r) document.getElementById("pin").textContent = r.pin;
    };
    wireListChecks(document.getElementById("sf"));
    document.getElementById("qn").oninput = updateBankHelp;
    document.getElementById("sf").onsubmit = async (ev) => {
      ev.preventDefault();
      const body = {
        title: document.getElementById("t").value,
        enabled: document.getElementById("en").checked,
        boardVisible: document.getElementById("bv").checked,
        boardNameMode: document.getElementById("nm").value,
      };
      if (e.state === "idle") body.durationMin = Number(document.getElementById("d").value);
      if (!data.locked) body.questionCount = Number(document.getElementById("qn").value) || null;
      body.listIds = checkedLists(document.getElementById("sf"));
      if (await act(() => call("PUT", `/api/admin/exams/${id}`, body), "Settings saved")) examEdit(id);
    };
    document.getElementById("reset").onclick = () => controlExam(id, "reset", () => examEdit(id));
    document.getElementById("dup").onclick = async () => {
      if (!confirm("Make a copy of this exam with the same questions, lists and settings, and a new PIN?")) return;
      try {
        const r = await call("POST", `/api/admin/exams/${id}/duplicate`);
        toast(`Created “${r.title}”. Switch it on when you need it.`);
        location.hash = `#/exam/${r.id}`;
      } catch (err) { toast(err.message, 4000); }
    };
    document.getElementById("del").onclick = async () => {
      if (!confirm(`Delete “${e.title}” with all its questions, attempts and results? This cannot be undone.`)) return;
      if (await act(() => call("DELETE", `/api/admin/exams/${id}`), "Exam deleted")) location.hash = "#/exams";
    };

    // question editor
    const $qs = document.getElementById("qs");
    const markDirty = () => {
      dirty = true;
      document.getElementById("dirty").textContent = "Unsaved changes";
    };
    // The question list is the exam's bank; each student gets "Questions per student" of them at random.
    function updateBankHelp() {
      const qn = document.getElementById("qn");
      const help = document.getElementById("qn-help");
      if (!qn || !help) return;
      const n = Number(qn.value) || 0;
      help.textContent = !n
        ? `Every student gets all ${qs.length} questions (shuffled).`
        : n > qs.length
          ? `⚠ The bank has only ${qs.length} questions. Add more or lower this number.`
          : `Each student gets ${n} random questions from the bank of ${qs.length}, a different set per student. Marks are out of ${n}.`;
      help.style.color = n > qs.length ? "var(--danger)" : "";
    }
    function drawQs() {
      document.getElementById("qcount").textContent = `(${qs.length})`;
      updateBankHelp();
      if (!qs.length) {
        $qs.innerHTML = `<div class="empty">No questions yet. Add them above or import a CSV/Excel file.</div>`;
        return;
      }
      const ro = data.locked ? "disabled" : "";
      $qs.innerHTML = qs.map((q, i) => `
        <div class="q-edit" data-i="${i}">
          <div class="q-head"><b>${i + 1}.</b><span class="badge ${q.type === "tf" ? "primary" : ""}">${q.type === "tf" ? "True / False" : "Multiple choice"}</span><span class="spacer"></span>
            <button class="btn sm" data-up ${ro || (i === 0 ? "disabled" : "")} title="Move up">↑</button>
            <button class="btn sm" data-down ${ro || (i === qs.length - 1 ? "disabled" : "")} title="Move down">↓</button>
            <button class="btn sm danger" data-del ${ro} title="Delete">✕</button></div>
          <textarea data-text dir="auto" placeholder="Question text" ${ro}>${esc(q.text)}</textarea>
          ${q.options.map((o, j) => `<div class="opt-row">
            <input type="radio" name="c${i}" data-correct="${j}" ${q.correct === j ? "checked" : ""} ${ro} title="Correct answer">
            <span class="l">${q.type === "tf" ? "" : LETTERS[j]}</span>
            ${q.type === "tf" ? `<span>${esc(o)}</span>` : `<input data-opt="${j}" value="${esc(o)}" dir="auto" placeholder="Option ${LETTERS[j]}" ${ro}>
            <button class="btn sm" data-rmopt="${j}" ${ro || (q.options.length <= 2 ? "disabled" : "")} title="Remove option">−</button>`}
          </div>`).join("")}
          ${q.type === "mcq" && q.options.length < 6 && !data.locked ? `<button class="btn sm" data-addopt style="margin-top:8px">+ Option</button>` : ""}
          <p class="muted small" style="margin:6px 0 0">● marks the correct answer.</p>
        </div>`).join("");
      $qs.querySelectorAll(".q-edit").forEach((box) => {
        const i = Number(box.dataset.i);
        const q = qs[i];
        box.querySelector("[data-text]").oninput = (ev) => { q.text = ev.target.value; markDirty(); };
        box.querySelectorAll("[data-opt]").forEach((inp) => (inp.oninput = () => { q.options[Number(inp.dataset.opt)] = inp.value; markDirty(); }));
        box.querySelectorAll("[data-correct]").forEach((r) => (r.onchange = () => { q.correct = Number(r.dataset.correct); markDirty(); }));
        box.querySelectorAll("[data-rmopt]").forEach((b) => (b.onclick = () => {
          const j = Number(b.dataset.rmopt);
          q.options.splice(j, 1);
          if (q.correct === j) q.correct = 0;
          else if (q.correct > j) q.correct--;
          markDirty(); drawQs();
        }));
        const on = (sel, fn) => box.querySelector(sel) && (box.querySelector(sel).onclick = () => { fn(); markDirty(); drawQs(); });
        on("[data-addopt]", () => q.options.push(""));
        on("[data-del]", () => qs.splice(i, 1));
        on("[data-up]", () => ([qs[i - 1], qs[i]] = [qs[i], qs[i - 1]]));
        on("[data-down]", () => ([qs[i + 1], qs[i]] = [qs[i], qs[i + 1]]));
      });
    }
    drawQs();
    document.getElementById("add-mcq").onclick = () => {
      if (data.locked) return toast("Questions are locked while students are in this exam.");
      qs.push({ type: "mcq", text: "", options: ["", "", "", ""], correct: 0 }); markDirty(); drawQs();
    };
    document.getElementById("add-tf").onclick = () => {
      if (data.locked) return toast("Questions are locked while students are in this exam.");
      qs.push({ type: "tf", text: "", options: ["True", "False"], correct: 0 }); markDirty(); drawQs();
    };
    document.getElementById("saveq").onclick = async () => {
      const r = await act(() => call("PUT", `/api/admin/exams/${id}/questions`, { questions: qs }), "Questions saved");
      if (r) { dirty = false; document.getElementById("dirty").textContent = ""; }
    };
    document.getElementById("xtpl").onclick = () => {
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(QUESTION_TEMPLATE), "Questions");
      XLSX.writeFile(wb, "questions_template.xlsx");
    };
    document.getElementById("imp").onchange = async (ev) => {
      const file = ev.target.files[0];
      ev.target.value = "";
      if (!file || data.locked) return;
      try {
        const rows = await readSheet(file);
        const imported = parseQuestions(rows);
        if (!imported.length) return toast("No questions found in the file.");
        const replace = qs.length ? confirm(`Found ${imported.length} question(s).\n\nOK = replace the current ${qs.length} question(s)\nCancel = add them after the current ones`) : true;
        qs = replace ? imported : qs.concat(imported);
        markDirty();
        drawQs();
        toast(`Imported ${imported.length} question(s). Click “Save questions” to keep them.`, 4500);
      } catch (x) {
        alert("Import failed:\n" + x.message);
      }
    };
    window.onbeforeunload = () => (dirty ? true : undefined);
    window.addEventListener("hashchange", () => (window.onbeforeunload = null), { once: true });
  }

  async function controlExam(id, action, after) {
    const msgs = {
      end: "End this exam now? Everyone still answering is submitted automatically.",
      reset: "Reset this exam? ALL attempts, answers, scores and alerts are deleted and every name is freed.",
      reopen: "Reopen this exam?\n\nIt goes back to the waiting room. Students who have not sat it (e.g. absent) can join; press Start when they are ready and they get the full time.\n\nSubmitted marks are kept, and those students cannot rejoin. To let one of them retake, use Reset on that student in the Live monitor.",
      pause: null, start: null, resume: null,
    };
    if (msgs[action] && !confirm(msgs[action])) return;
    if (await act(() => call("POST", `/api/admin/exams/${id}/control`, { action }), { start: "Exam started", pause: "Exam paused", resume: "Exam resumed", end: "Exam ended", reset: "Exam reset", reopen: "Exam reopened – students can join" }[action])) after?.();
  }

  // ---------- import helpers ----------
  const QUESTION_TEMPLATE = [
    ["question", "type", "Answer", "M1", "M2", "M3", "M4"],
    ["ما هي عاصمة الأردن؟", "M", "M2", "إربد", "عمّان", "الزرقاء", "العقبة"],
    ["الماء يغلي عند 100 درجة مئوية عند مستوى سطح البحر.", "T/F", "True", "", "", "", ""],
    ["من صفات المؤمن:", "M", "M4", "الصدق", "الأمانة", "حسن الخلق", "كل ما ذكر صحيح"],
    ["What is the SI unit of force?", "M", "M1", "Newton", "Joule", "Watt", "Pascal"],
  ];

  async function readSheet(file) {
    let wb;
    if (/\.csv$/i.test(file.name)) {
      const text = await file.text(); // UTF-8 (Arabic safe)
      wb = XLSX.read(text.replace(/^﻿/, ""), { type: "string", raw: true });
    } else {
      wb = XLSX.read(new Uint8Array(await file.arrayBuffer()), { type: "array" });
    }
    const ws = wb.Sheets[wb.SheetNames[0]];
    return XLSX.utils.sheet_to_json(ws, { header: 1, defval: "", raw: false, blankrows: false })
      .map((r) => r.map((c) => String(c ?? "").trim()))
      .filter((r) => r.some(Boolean));
  }

  const norm = (s) => s.toLowerCase().replace(/[\s_\-()/]+/g, "");

  function parseQuestions(rows) {
    if (!rows.length) return [];
    const head = rows[0].map(norm);
    const find = (...names) => head.findIndex((h) => names.includes(h));
    let col = {
      q: find("question", "questiontext", "text", "السؤال", "نصالسؤال"),
      type: find("type", "questiontype", "النوع"),
      opts: ["a", "b", "c", "d", "e", "f"].map((l, i) => find(`option${l}`, l, `choice${l}`, `opt${l}`, `m${i + 1}`, `option${i + 1}`, `choice${i + 1}`, `الخيار${"أبجدهو"[i]}`, `خيار${"أبجدهو"[i]}`, `الخيار${i + 1}`)),
      correct: find("correct", "correctanswer", "answer", "الاجابة", "الإجابة", "الإجابةالصحيحة", "الاجابةالصحيحة"),
    };
    let body = rows.slice(1);
    if (col.q < 0) {
      // No header row. Current template: question, type, Answer, M1…M6.
      // Older template: question, type, option_a…option_f, correct.
      const answerFirst = rows.some((r) => /^(m[1-6]|true|false|صح|خطأ|خطا)$/i.test((r[2] || "").trim()));
      col = answerFirst ? { q: 0, type: 1, opts: [3, 4, 5, 6, 7, 8], correct: 2 } : { q: 0, type: 1, opts: [2, 3, 4, 5, 6, 7], correct: 8 };
      body = rows;
    }
    const out = [];
    body.forEach((r, k) => {
      const line = k + (body === rows ? 1 : 2);
      const text = r[col.q] || "";
      if (!text) return;
      const rawType = norm(col.type >= 0 ? r[col.type] || "" : "");
      const cells = col.opts.map((c) => (c >= 0 ? r[c] || "" : ""));
      while (cells.length && !cells[cells.length - 1]) cells.pop();
      const opts = cells;
      let type = ["tf", "t", "truefalse", "boolean", "صحخطأ", "صحأوخطأ", "صحيحخطأ", "صوابخطأ"].includes(rawType) ? "tf"
        : ["mcq", "m", "mc", "multiplechoice", "multiple", "choice", "اختيارمتعدد", "اختيارمنمتعدد", "اختيار"].includes(rawType) ? "mcq"
        : !rawType ? (opts.length ? "mcq" : "tf") : null;
      if (!type) throw new Error(`Row ${line}: unknown type “${r[col.type]}” (use M or T/F)`);
      const c = (r[col.correct] || "").trim();
      const cn = norm(c);
      let correct;
      if (type === "tf") {
        if (["true", "t", "a", "1", "m1", "yes", "صح", "صحيح", "صواب", "نعم", "أ", "ا"].includes(cn)) correct = 0;
        else if (["false", "f", "b", "2", "m2", "0", "no", "خطأ", "خطا", "غلط", "لا", "ب"].includes(cn)) correct = 1;
        else throw new Error(`Row ${line}: correct answer for true/false must be true or false`);
        out.push({ type, text, options: ["True", "False"], correct });
        return;
      }
      if (opts.length < 2 || opts.length > 6) throw new Error(`Row ${line}: multiple choice needs 2–6 options`);
      if (opts.some((o) => !o)) throw new Error(`Row ${line}: an option column is empty between other options`);
      const AR = ["أ", "ب", "ج", "د", "ه", "و"];
      const arIdx = AR.indexOf(c.replace(/^[اإآ]$/, "أ").replace(/^هـ$/, "ه"));
      if (/^[a-f]$/i.test(c)) correct = LETTERS.indexOf(c.toUpperCase());
      else if (arIdx >= 0) correct = arIdx;
      else if (/^[1-6]$/.test(c)) correct = Number(c) - 1;
      else if (/^(m|option|choice)\s*[1-6]$/i.test(c)) correct = Number(c.slice(-1)) - 1; // "M4" = 4th option
      else correct = opts.findIndex((o) => o.toLowerCase() === c.toLowerCase());
      if (correct < 0 || correct >= opts.length) throw new Error(`Row ${line}: correct answer “${c}” does not match an option (use M1–M6, A–F or أ–و)`);
      out.push({ type, text, options: opts, correct });
    });
    return out;
  }

  function parseStudents(rows) {
    if (!rows.length) return [];
    const head = rows[0].map(norm);
    let nameCol = head.findIndex((h) => ["name", "studentname", "fullname", "الاسم", "اسمالطالب"].includes(h));
    let idCol = head.findIndex((h) => ["id", "studentid", "code", "studentcode", "number", "الرقم", "رقمالطالب", "الرقمالجامعي"].includes(h));
    let body = rows.slice(1);
    if (nameCol < 0) {
      nameCol = 0;
      idCol = rows[0].length > 1 ? 1 : -1;
      body = rows;
    }
    return body.map((r) => ({ name: r[nameCol] || "", code: idCol >= 0 ? r[idCol] || "" : "" })).filter((s) => s.name);
  }

  // ---------- live monitor ----------
  async function monitor(id) {
    let lastEventId = 0;
    let events = [];
    let firstLoad = true;
    let group = loadGroup(); // the group this device watches; "" = all groups
    let lastD = null;
    $view.innerHTML = `<div class="page-head"><a class="crumb" href="#/overview">‹ Overview</a><h1 id="mt" dir="auto">Live monitor</h1><span id="mst"></span>
        <span class="spacer"></span><span class="clock" id="mclock" data-ms="">--:--</span></div>
      <div class="row" id="mctl" style="margin-bottom:14px"></div>
      <div class="stats" id="mcounts" style="grid-template-columns:repeat(4,1fr);max-width:640px;margin-bottom:16px"></div>
      <div class="row" style="align-items:center;margin-bottom:12px"><label for="mgrp" class="muted small">Group</label>
        <select id="mgrp" aria-label="Show one group" style="width:auto;min-width:200px"><option value="">All groups</option></select></div>
      <div class="grid2 monitor-grid">
        <div class="table-wrap"><table>
          <thead><tr><th>Student</th><th>Group</th><th>Status</th><th>Answered</th><th>Warnings</th><th>Time left</th><th>Actions</th></tr></thead>
          <tbody id="mrows"><tr><td colspan="7" class="empty">Loading…</td></tr></tbody></table></div>
        <section class="card alerts"><h2>Alerts</h2><div class="feed" id="feed"><p class="muted">No alerts yet.</p></div></section>
      </div>`;

    const statusBadge = (s) => ({
      not_joined: `<span class="badge">Not joined</span>`,
      waiting: `<span class="badge primary">Waiting</span>`,
      answering: `<span class="badge ok">Answering</span>`,
      flagged: `<span class="badge warn">⚠ Flagged</span>`,
      locked: `<span class="badge danger">🔒 Locked</span>`,
      submitted: `<span class="badge ok">✅ Submitted</span>`,
    })[s];

    let lastState = null;
    const draw = async () => {
      const d = await call("GET", `/api/admin/exams/${id}/monitor?since=${lastEventId}`);
      if (!document.getElementById("mrows")) return;
      const e = d.exam;
      document.getElementById("mt").textContent = e.title;
      document.getElementById("mst").innerHTML = stateBadge(e.state) + ` <span class="muted small">PIN <b dir="ltr">${esc(e.pin)}</b></span>`;
      const clock = document.getElementById("mclock");
      clock.dataset.ms = e.state === "running" ? e.remainingMs : "";
      clock.textContent = fmtTime(e.remainingMs);
      startClocks();
      if (lastState !== e.state) {
        lastState = e.state;
        const b = (a, l, c = "") => `<button class="btn ${c}" data-a="${a}">${l}</button>`;
        const el = document.getElementById("mctl");
        if (isExaminer()) el.innerHTML = `<span class="spacer"></span><a class="btn" href="#/results/${id}">Results</a>`;
        else el.innerHTML = (e.state === "idle" ? b("start", "▶ Start exam", "primary")
          : e.state === "running" ? b("pause", "⏸ Pause") + b("end", "⏹ End exam", "danger")
          : e.state === "paused" ? b("resume", "▶ Resume", "primary") + b("end", "⏹ End exam", "danger")
          : b("reopen", "🔁 Reopen", "primary") + `<span class="muted small">Exam ended.</span>`) + `<span class="spacer"></span><a class="btn" href="#/results/${id}">Results</a><a class="btn" href="#/exam/${id}">Edit</a>`;
        el.querySelectorAll("[data-a]").forEach((x) => (x.onclick = () => controlExam(id, x.dataset.a, () => { lastState = null; activePoll.now(); })));
      }
      const c = d.counts;
      document.getElementById("mcounts").innerHTML = `
        <div class="stat"><b>${c.joined}<small class="muted">/${c.total}</small></b><span>joined</span></div>
        <div class="stat"><b>${c.active}</b><span>in progress</span></div>
        <div class="stat"><b>${c.submitted}</b><span>submitted</span></div>
        <div class="stat ${c.flagged ? "warn" : ""}"><b>${c.flagged}</b><span>flagged</span></div>`;

      // Group drop-down: one option per group linked to this exam.
      const groups = [...new Set(d.students.map((s) => s.group).filter(Boolean))].sort();
      const sel = document.getElementById("mgrp");
      if (sel.dataset.groups !== JSON.stringify(groups)) {
        sel.dataset.groups = JSON.stringify(groups);
        if (group && !groups.includes(group)) group = ""; // this exam doesn't have the device's group: show all
        sel.innerHTML = `<option value="">All groups</option>` + groups.map((g) => `<option value="${esc(g)}">${esc(g)}</option>`).join("");
        sel.value = group;
      }
      lastD = d;
      drawRows();

      if (d.events.length) {
        const fresh = d.events.slice().reverse();
        lastEventId = Math.max(lastEventId, ...fresh.map((x) => x.id));
        events = fresh.reverse().map((x) => ({ ...x, isNew: !firstLoad })).concat(events.map((x) => ({ ...x, isNew: false }))).slice(0, 300);
        drawFeed();
      }
      firstLoad = false;
    };

    // Students of the chosen group (all when none is chosen).
    function drawRows() {
      const d = lastD, e = d.exam;
      const rowsEl = document.getElementById("mrows");
      if (!rowsEl) return;
      const list = group ? d.students.filter((s) => s.group === group) : d.students;
      rowsEl.innerHTML = list.length ? list.map((s) => {
        const a = s.attemptId;
        const acts = !a ? "" : [
          s.status === "submitted" ? "" : s.status === "locked" ? `<button class="btn sm" data-x="unlock" data-id="${a}">🔓 Unlock</button>` : `<button class="btn sm" data-x="lock" data-id="${a}">🔒 Lock</button>`,
          s.status === "submitted" || e.state === "ended" ? "" : `<button class="btn sm" data-x="extra" data-id="${a}" data-name="${esc(s.name)}">+ Time</button>`,
          isExaminer() ? "" : `<button class="btn sm danger" data-x="reset" data-id="${a}" data-name="${esc(s.name)}">Reset</button>`,
        ].join("");
        return `<tr>
          <td><b dir="auto">${esc(s.name)}</b>${s.code ? `<div class="muted small" dir="ltr">${esc(s.code)}</div>` : ""}</td>
          <td class="small" dir="auto">${esc(s.group)}</td>
          <td>${statusBadge(s.status)}${s.status === "submitted" && s.score !== null ? ` <span class="small num">${s.score}/${s.maxScore}</span>` : ""}</td>
          <td class="num">${a ? `${s.answered}/${d.questionCount}` : "–"}</td>
          <td class="num">${s.violations ? `<span class="badge warn">${s.violations}</span>` : "0"}</td>
          <td class="num" dir="ltr">${s.remainingMs !== null && e.state !== "idle" ? fmtTime(s.remainingMs) : "–"}${s.extraMin ? ` <span class="muted small">(+${s.extraMin})</span>` : ""}</td>
          <td><div class="row">${acts}</div></td></tr>`;
      }).join("") : `<tr><td colspan="7" class="empty">${d.students.length ? "No students in this group." : "No student list linked to this exam."}</td></tr>`;
      document.querySelectorAll("#mrows [data-x]").forEach((b) => (b.onclick = () => studentAction(b.dataset.x, b.dataset.id, b.dataset.name)));
    }

    // Alerts of the chosen group; exam-wide alerts (started, paused…) show under every group.
    function drawFeed() {
      const feed = document.getElementById("feed");
      if (!feed) return;
      const shown = group ? events.filter((x) => !x.grp || x.grp === group) : events;
      feed.innerHTML = shown.length
        ? shown.map((x) => `<div class="ev ${x.level} ${x.isNew ? "new" : ""}" dir="auto">${esc(x.message)}${x.grp ? ` <span class="badge" dir="auto">${esc(x.grp)}</span>` : ""}<time>${new Date(x.created_at).toLocaleTimeString()}</time></div>`).join("")
        : `<p class="muted">${events.length ? "No alerts for this group." : "No alerts yet."}</p>`;
    }
    document.getElementById("mgrp").onchange = (ev) => { group = ev.target.value; saveGroup(group); if (lastD) drawRows(); drawFeed(); };

    async function studentAction(x, attemptId, name) {
      if (x === "reset" && !confirm(`Reset ${name}? Their attempt and answers are deleted and the name becomes free to pick again.`)) return;
      let body;
      if (x === "extra") {
        const m = prompt(`Extra minutes for ${name}:`, "5");
        if (!m) return;
        body = { minutes: Number(m) };
      }
      await act(() => call("POST", `/api/admin/attempts/${attemptId}/${x}`, body), { lock: "Locked", unlock: "Unlocked", extra: "Extra time added", reset: "Student reset" }[x]);
      activePoll.now();
    }

    activePoll = poller(draw, 2500);
    activePoll.start();
  }

  // ---------- results ----------
  async function results(id) {
    $view.innerHTML = `<div class="empty">Loading…</div>`;
    let d;
    try {
      d = await call("GET", `/api/admin/exams/${id}/results`);
    } catch (e) {
      $view.innerHTML = `<div class="card empty">${esc(e.message)}</div>`;
      return;
    }
    const back = isExaminer() ? `<a class="crumb" href="#/monitor/${id}">‹ Live monitor</a>` : `<a class="crumb" href="#/exams">‹ Exams</a>`;
    renderResults(d, back, `Results · ${d.exam.title}`, stateBadge(d.exam.state));
    if (isExaminer()) return;
    // Saved copies of these results (admins only).
    const box = document.createElement("section");
    box.className = "card";
    box.style.marginTop = "16px";
    box.innerHTML = `<div class="row" style="align-items:center"><h2 style="margin:0">🗂 Saved copies</h2><span class="spacer"></span>
        <button class="btn" id="savever">Save a copy now</button></div>
      <p class="muted small">A copy of the marks is saved automatically before the exam is reset or deleted, and before a student is reset.</p>
      <div id="vers"><div class="empty">Loading…</div></div>`;
    $view.appendChild(box);
    const loadVers = async () => {
      const { versions } = await call("GET", `/api/admin/exams/${id}/versions`);
      const el = document.getElementById("vers");
      if (el) el.innerHTML = versionsTable(versions, false);
    };
    document.getElementById("savever").onclick = async () => {
      if (await act(() => call("POST", `/api/admin/exams/${id}/versions`), "Copy saved")) loadVers();
    };
    loadVers();
  }

  const VERSION_REASON = { exam_reset: "Before exam reset", exam_deleted: "Before exam was deleted", student_reset: "Before student reset", manual: "Saved by hand" };
  function versionsTable(versions, withExam) {
    if (!versions.length) return `<div class="empty">No saved copies yet.</div>`;
    return `<div class="table-wrap"><table>
      <thead><tr><th>Saved</th>${withExam ? "<th>Exam</th>" : ""}<th>Why</th><th>By</th><th>Students</th><th>Submitted</th><th></th></tr></thead>
      <tbody>${versions.map((v) => `<tr>
        <td class="small">${esc(new Date(v.createdAt).toLocaleString())}</td>
        ${withExam ? `<td dir="auto"><b>${esc(v.examTitle)}</b>${v.examExists ? "" : ` <span class="badge">deleted</span>`}</td>` : ""}
        <td class="small">${esc(VERSION_REASON[v.reason] || v.reason)}${v.note ? ` · <span dir="auto">${esc(v.note)}</span>` : ""}</td>
        <td class="small" dir="auto">${esc(v.savedBy || "")}</td>
        <td class="num">${v.students}</td><td class="num">${v.submitted}</td>
        <td><a class="btn sm" href="#/version/${v.id}">Open</a></td></tr>`).join("")}</tbody></table></div>`;
  }

  // Every saved copy, including those of deleted exams.
  async function versionsView() {
    $view.innerHTML = `<div class="page-head"><a class="crumb" href="#/exams">‹ Exams</a><h1>Saved results</h1></div>
      <p class="muted">Copies of exam marks, saved before a reset or delete, or by hand. Open one to see it or download it.</p>
      <div id="vers"><div class="empty">Loading…</div></div>`;
    try {
      const { versions } = await call("GET", "/api/admin/versions");
      document.getElementById("vers").innerHTML = versionsTable(versions, true);
    } catch (e) {
      document.getElementById("vers").innerHTML = `<div class="card empty">${esc(e.message)}</div>`;
    }
  }

  async function versionView(id) {
    $view.innerHTML = `<div class="empty">Loading…</div>`;
    let d;
    try {
      d = await call("GET", `/api/admin/versions/${id}`);
    } catch (e) {
      $view.innerHTML = `<div class="card empty">${esc(e.message)}</div>`;
      return;
    }
    const v = d.version;
    renderResults(d, `<a class="crumb" href="#/versions">‹ Saved results</a>`, `Saved copy · ${v.examTitle}`,
      `<span class="badge">${esc(new Date(v.createdAt).toLocaleString())}</span>`,
      `${esc(VERSION_REASON[v.reason] || v.reason)}${v.note ? ` (${esc(v.note)})` : ""}${v.savedBy ? ` · by ${esc(v.savedBy)}` : ""} · `,
      `_saved_${new Date(v.createdAt).toISOString().slice(0, 16).replace(/[:T]/g, "-")}`);
  }

  // A student's answers against the key. answers[i] is the letter chosen for bank question i,
  // "" = given but not answered, "-" = not in this student's set.
  function answerCheck(d, r) {
    const wrong = [], blank = [], right = [];
    d.questions.forEach((q, i) => {
      const a = r.answers[i];
      if (a === "-" || a === undefined) return;
      (a === "" ? blank : a === q.correct ? right : wrong).push({ q, a });
    });
    return { wrong, blank, right };
  }

  // One student's answers, for a student who asks about their mark: wrong and unanswered questions
  // with their answer and the correct one (or every question they were given).
  function showAnswers(d, r) {
    const { wrong, blank, right } = answerCheck(d, r);
    const opt = (q, letter) => {
      const t = q.options?.["ABCDEF".indexOf(letter)];
      return `<b dir="ltr">${esc(letter)}</b>${t !== undefined ? ` <span dir="auto">${esc(t)}</span>` : ""}`;
    };
    const item = ({ q, a }) => `<div class="ans ${a === "" ? "blank" : a === q.correct ? "right" : "wrong"}">
        <div class="ans-q"><span class="muted small">Q${q.n}</span> <span dir="auto">${esc(q.text)}</span></div>
        <div class="ans-a">${a === "" ? `<span class="badge">Not answered</span>` : `<span class="ans-mine">${a === q.correct ? "✓" : "✗"} Student: ${opt(q, a)}</span>`}
          ${a === q.correct ? "" : `<span class="ans-key">✓ Correct: ${opt(q, q.correct)}</span>`}</div></div>`;
    const all = [...wrong, ...blank, ...right].sort((x, y) => x.q.n - y.q.n);
    const misses = [...wrong, ...blank].sort((x, y) => x.q.n - y.q.n);
    const b = openDlg(`<h2 dir="auto" style="margin-bottom:4px">${esc(r.name)}</h2>
      <p class="muted small" style="margin-top:0">${r.score !== null ? `Score ${r.score}/${r.maxScore} · ` : ""}${right.length} right · ${wrong.length} wrong · ${blank.length} not answered
        · question numbers are the exam's own order (each student saw them shuffled)</p>
      <label class="switch small"><input type="checkbox" id="ans-all"> Show all questions</label>
      <div id="ans-list" class="ans-list"></div>
      <div class="row" style="margin-top:12px"><span class="spacer"></span><button class="btn" id="dlg-close">Close</button></div>`);
    const list = b.querySelector("#ans-list");
    const paint = () => {
      const items = b.querySelector("#ans-all").checked ? all : misses;
      list.innerHTML = items.length ? items.map(item).join("") : `<div class="empty">No wrong or unanswered questions.</div>`;
    };
    b.querySelector("#ans-all").onchange = paint;
    b.querySelector("#dlg-close").onclick = closeDlg;
    paint();
  }

  // Results table with Excel / CSV download; used for live results and for saved copies.
  function renderResults(d, back, heading, badge, notePrefix = "", fileSuffix = "") {
    const e = d.exam;
    const fmtDate = (t) => (t ? new Date(t).toLocaleString() : "");
    const done = d.rows.filter((r) => r.status === "submitted");
    const avg = done.length ? done.reduce((s, r) => s + r.score / (r.maxScore || 1), 0) / done.length : 0;
    $view.innerHTML = `<div class="page-head">${back}<h1 dir="auto">${esc(heading)}</h1>${badge}
        <span class="spacer"></span><button class="btn" id="xlsx">⬇ Excel</button><button class="btn" id="csv">⬇ CSV</button></div>
      <p class="muted">${notePrefix}${done.length} submitted of ${d.rows.length} students · average ${(avg * 100).toFixed(1)}%</p>
      <div class="table-wrap"><table>
        <thead><tr><th>#</th><th>Name</th><th>Student ID</th><th>Group</th><th>Status</th><th>Score</th><th>%</th><th>Wrong</th><th></th><th>Warnings</th><th>Submitted</th><th>How</th></tr></thead>
        <tbody>${d.rows.map((r, i) => `<tr>
          <td class="num">${i + 1}</td><td dir="auto"><b>${esc(r.name)}</b></td><td dir="ltr">${esc(r.code || "")}</td><td class="small" dir="auto">${esc(r.group)}</td>
          <td>${r.status === "submitted" ? `<span class="badge ok">submitted</span>` : r.status === "absent" ? `<span class="badge">absent</span>` : `<span class="badge primary">in progress</span>`}</td>
          <td class="num">${r.score !== null ? `${r.score}/${r.maxScore}` : ""}</td>
          <td class="num">${r.score !== null ? ((r.score / (r.maxScore || 1)) * 100).toFixed(0) + "%" : ""}</td>
          <td class="num">${r.status === "absent" ? "" : answerCheck(d, r).wrong.length}</td>
          <td>${r.status === "absent" ? "" : `<button class="btn sm" data-ans="${i}">Answers</button>`}</td>
          <td class="num">${r.violations || ""}</td><td class="small">${fmtDate(r.submittedAt)}</td>
          <td class="small">${{ student: "by student", time: "time up", exam_ended: "exam ended" }[r.submitReason] || ""}</td></tr>`).join("")}</tbody></table></div>`;

    $view.querySelectorAll("[data-ans]").forEach((b) => (b.onclick = () => showAnswers(d, d.rows[Number(b.dataset.ans)])));

    const sheet = () => {
      const header = ["Name", "Student ID", "Group", "Status", "Score", "Max", "Percent", "Warnings", "Extra min", "Joined", "Submitted", "Submitted how", ...d.questions.map((q) => `Q${q.n}`)];
      const key = ["", "", "", "ANSWER KEY", "", "", "", "", "", "", "", "", ...d.questions.map((q) => q.correct)];
      const rows = d.rows.map((r) => [
        r.name, r.code || "", r.group, r.status, r.score ?? "", r.maxScore ?? "",
        r.score !== null ? Math.round((r.score / (r.maxScore || 1)) * 1000) / 10 : "",
        r.violations, r.extraMin, fmtDate(r.joinedAt), fmtDate(r.submittedAt), r.submitReason || "", ...r.answers,
      ]);
      return [header, ...rows, [], key];
    };
    const fname = `${e.title.replace(/[^\p{L}\p{N}]+/gu, "_")}_results${fileSuffix}`;
    document.getElementById("xlsx").onclick = () => {
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(sheet()), "Results");
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["#", "Question", "Correct"], ...d.questions.map((q) => [q.n, q.text, q.correct])]), "Questions");
      XLSX.writeFile(wb, `${fname}.xlsx`);
    };
    document.getElementById("csv").onclick = () => {
      const csv = sheet().map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(",")).join("\r\n");
      const blob = new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8" });
      const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: `${fname}.csv` });
      a.click();
      URL.revokeObjectURL(a.href);
    };
  }

  // ---------- student lists ----------
  async function listsView() {
    $view.innerHTML = `<div class="page-head"><h1>Student lists</h1><span class="spacer"></span>
        <a class="btn" href="/templates/students_template.csv" download>⬇ CSV template</a>
        <label class="btn primary" style="margin:0">⬆ Upload list<input type="file" id="up" accept=".csv,.xlsx,.xls" hidden></label></div>
      <p class="muted">Upload a CSV or Excel file with a <b>name</b> column and an optional <b>student_id</b> column. Lists are reusable: attach one to each exam.</p>
      <div id="ll"><div class="empty">Loading…</div></div>`;
    document.getElementById("up").onchange = async (ev) => {
      const file = ev.target.files[0];
      ev.target.value = "";
      if (!file) return;
      try {
        const students = parseStudents(await readSheet(file));
        if (!students.length) return toast("No names found in the file.");
        previewList(file.name.replace(/\.[^.]+$/, ""), students);
      } catch (x) {
        alert("Could not read file:\n" + x.message);
      }
    };
    await loadLists();
    const el = document.getElementById("ll");
    if (!lists.length) {
      el.innerHTML = `<div class="card empty">No lists yet. Upload one to get started.</div>`;
      return;
    }
    el.innerHTML = `<div class="table-wrap"><table><thead><tr><th>List</th><th>Students</th><th>Used by</th><th></th></tr></thead><tbody>
      ${lists.map((l) => `<tr><td dir="auto"><b>${esc(l.name)}</b></td><td class="num">${l.count}</td><td dir="auto" class="small">${esc(l.used_by || "–")}</td>
        <td><div class="row"><button class="btn sm" data-view="${l.id}">Edit</button><button class="btn sm danger" data-del="${l.id}">Delete</button></div></td></tr>`).join("")}
      </tbody></table></div>`;
    el.querySelectorAll("[data-view]").forEach((b) => (b.onclick = () => editList(Number(b.dataset.view))));
    el.querySelectorAll("[data-del]").forEach((b) => (b.onclick = async () => {
      if (!confirm("Delete this list?")) return;
      if (await act(() => call("DELETE", `/api/admin/lists/${b.dataset.del}`), "List deleted")) listsView();
    }));
  }

  // Edit a list: rename it, change names and IDs, add students (one by one or pasted), remove students.
  // Exams that already happened keep their students as they were, so editing is always safe.
  async function editList(id) {
    let d;
    try {
      d = await call("GET", `/api/admin/lists/${id}`);
    } catch (e) {
      return toast(e.message);
    }
    const rows = d.students.map((st) => ({ id: st.id, name: st.name, code: st.code || "", sat: st.sat }));
    const b = openDlg(`<h2>Edit student list</h2>
      <div class="field"><label for="ln">List name</label><input id="ln" value="${esc(d.list.name)}" dir="auto" maxlength="200"></div>
      <p class="muted small">Changes apply to exams from now on. Exams that already happened keep their students, names and results as they were.</p>
      <p class="muted small" id="lcount"></p>
      <div class="table-wrap" style="max-height:42vh;overflow:auto"><table><thead><tr><th>#</th><th>Name</th><th>ID</th><th></th></tr></thead>
        <tbody id="lrows"></tbody></table></div>
      <div class="row" style="margin-top:8px"><button class="btn sm" id="ladd">+ Add student</button></div>
      <details style="margin-top:8px"><summary class="small">Add several at once</summary>
        <p class="muted small">One student per line. An ID can follow the name after a comma or a tab (e.g. pasted from Excel).</p>
        <textarea id="lpaste" rows="4" dir="auto" style="width:100%"></textarea>
        <button class="btn sm" id="lpasteadd" style="margin-top:6px">Add these</button></details>
      <div class="row" style="margin-top:12px"><span class="spacer"></span><button class="btn" id="c">Cancel</button><button class="btn primary" id="s">Save list</button></div>`);
    const $rows = b.querySelector("#lrows");
    const paint = (focusLast) => {
      $rows.innerHTML = rows.map((r, i) => `<tr>
        <td class="num">${i + 1}</td>
        <td><input data-i="${i}" data-k="name" value="${esc(r.name)}" dir="auto" maxlength="200" placeholder="Name"></td>
        <td><input data-i="${i}" data-k="code" value="${esc(r.code)}" dir="ltr" maxlength="64" style="max-width:140px"></td>
        <td><button class="btn sm danger" data-rm="${i}" title="Remove">✕</button></td></tr>`).join("");
      b.querySelector("#lcount").textContent = `${rows.length} student(s)` + (rows.length !== d.students.length || rows.some((r) => !r.id) ? " · not saved yet" : "");
      if (focusLast) $rows.querySelector(`tr:last-child input[data-k="name"]`)?.focus();
    };
    $rows.addEventListener("input", (e) => {
      const t = e.target;
      if (t.dataset.i !== undefined) rows[Number(t.dataset.i)][t.dataset.k] = t.value;
    });
    $rows.addEventListener("click", (e) => {
      const t = e.target.closest("[data-rm]");
      if (!t) return;
      rows.splice(Number(t.dataset.rm), 1);
      paint();
    });
    b.querySelector("#ladd").onclick = () => {
      rows.push({ id: null, name: "", code: "", sat: false });
      paint(true);
    };
    b.querySelector("#lpasteadd").onclick = () => {
      const ta = b.querySelector("#lpaste");
      const added = ta.value.split(/\r?\n/).map((line) => line.split(/\t|,/)).filter((p) => p[0].trim())
        .map((p) => ({ id: null, name: p[0].trim(), code: (p[1] || "").trim(), sat: false }));
      rows.push(...added);
      ta.value = "";
      paint();
      toast(`${added.length} added. Save the list to keep them.`);
    };
    b.querySelector("#c").onclick = closeDlg;
    b.querySelector("#s").onclick = async () => {
      const students = rows.filter((r) => r.name.trim() || r.id).map((r) => ({ id: r.id, name: r.name.trim(), code: r.code.trim() }));
      const removed = d.students.length - students.filter((r) => r.id).length;
      if (removed && !confirm(`Remove ${removed} student(s) from this list? Their results in past exams stay.`)) return;
      if (await act(() => call("PUT", `/api/admin/lists/${id}`, { name: b.querySelector("#ln").value, students }), "List saved")) {
        closeDlg();
        listsView();
      }
    };
    paint();
  }

  function previewList(name, students) {
    const b = openDlg(`<h2>New student list</h2>
      <div class="field"><label for="ln">List name</label><input id="ln" value="${esc(name)}" dir="auto" maxlength="200"></div>
      <p class="muted">${students.length} student(s) found. Check the names below.</p>
      <div class="table-wrap" style="max-height:45vh;overflow:auto"><table><thead><tr><th>#</th><th>Name</th><th>ID</th></tr></thead><tbody>
        ${students.map((s, i) => `<tr><td>${i + 1}</td><td dir="auto">${esc(s.name)}</td><td dir="ltr">${esc(s.code)}</td></tr>`).join("")}</tbody></table></div>
      <div class="row" style="margin-top:12px"><span class="spacer"></span><button class="btn" id="c">Cancel</button><button class="btn primary" id="s">Save list</button></div>`);
    b.querySelector("#c").onclick = closeDlg;
    b.querySelector("#s").onclick = async () => {
      if (await act(() => call("POST", "/api/admin/lists", { name: b.querySelector("#ln").value, students }), "List saved")) {
        closeDlg();
        listsView();
      }
    };
  }

  // ---------- scoreboard screens ----------
  async function screens() {
    $view.innerHTML = `<div class="page-head"><h1>Scoreboard</h1><span class="spacer"></span><a class="btn" href="/board" target="_blank" rel="noopener">Open /board ↗</a></div>
      <p class="muted">Open <b>/board</b> on each monitor and give it a name (e.g. “Screen A”). It then appears here, and changes reach the screen within a few seconds. A new screen starts on <b>Automatic</b>: it shows every exam with “Show” ticked below that is in progress. When none is in progress, it shows finished exams with results that are still switched on. Otherwise it waits.</p>
      <div class="grid2"><div class="stack" id="scr"><div class="empty">Loading…</div></div>
        <section class="card"><h2>Exams on the scoreboard</h2><p class="muted small">Show/hide switch and name style per exam.</p><div id="ex"></div></section></div>`;
    const [{ screens, groups }, { exams }] = await Promise.all([call("GET", "/api/admin/screens"), call("GET", "/api/admin/exams")]);

    document.getElementById("ex").innerHTML = exams.length ? exams.map((e) => `<div style="padding:10px 0;border-bottom:1px solid var(--border)">
      <div class="row"><b dir="auto">${esc(e.title)}</b><span class="spacer"></span><label class="switch"><input type="checkbox" data-bv="${e.id}" ${e.boardVisible ? "checked" : ""}> Show</label></div>
      <select data-nm="${e.id}" style="margin-top:6px">
        <option value="full" ${e.boardNameMode === "full" ? "selected" : ""}>Full name</option>
        <option value="short" ${e.boardNameMode === "short" ? "selected" : ""}>Short name (Ali H.)</option>
        <option value="id" ${e.boardNameMode === "id" ? "selected" : ""}>Student ID only</option></select></div>`).join("") : `<p class="muted">No exams yet.</p>`;
    document.querySelectorAll("[data-bv]").forEach((cb) => (cb.onchange = async () => {
      if (!(await act(() => call("PUT", `/api/admin/exams/${cb.dataset.bv}`, { boardVisible: cb.checked }), cb.checked ? "Shown on scoreboard" : "Hidden from scoreboard"))) cb.checked = !cb.checked;
    }));
    document.querySelectorAll("[data-nm]").forEach((s) => (s.onchange = () => act(() => call("PUT", `/api/admin/exams/${s.dataset.nm}`, { boardNameMode: s.value }), "Name style saved")));

    const el = document.getElementById("scr");
    if (!screens.length) {
      el.innerHTML = `<div class="card empty">No screens registered yet. Open <a href="/board" target="_blank">/board</a> on a monitor.</div>`;
      return;
    }
    el.innerHTML = screens.map((s) => `<section class="card screen-card" data-sid="${s.id}">
      <h3><span class="dot ${s.online ? "on" : ""}" title="${s.online ? "online" : "offline"}"></span><span dir="auto">${esc(s.name)}</span><span class="spacer"></span>
        <button class="btn sm danger" data-rm>Remove</button></h3>
      <div class="field"><label>Layout</label><select data-mode>
        <option value="auto" ${s.mode === "auto" ? "selected" : ""}>Automatic – every started exam (ticked exams ignored)</option>
        <option value="blank" ${s.mode === "blank" ? "selected" : ""}>Blank – “Results coming soon”</option>
        <option value="single" ${s.mode === "single" ? "selected" : ""}>One exam, full screen</option>
        <option value="split" ${s.mode === "split" ? "selected" : ""}>Split – 2 to 4 exams side by side</option>
        <option value="rotate" ${s.mode === "rotate" ? "selected" : ""}>Rotate between exams</option></select></div>
      <div class="field"><label>Group</label><select data-group dir="auto">
        <option value="">All groups</option>
        ${(s.group_name && !groups.includes(s.group_name) ? [s.group_name, ...groups] : groups).map((g) => `<option value="${esc(g)}" ${g === s.group_name ? "selected" : ""}>${esc(g)}</option>`).join("")}</select>
        <p class="muted small">Only this group's students are listed. On Automatic, only the exams linked to this group are shown.</p></div>
      <div class="field"><label>Columns</label><select data-split>
        <option value="group" ${s.split_by !== "exam" ? "selected" : ""}>One per exam and group</option>
        <option value="exam" ${s.split_by === "exam" ? "selected" : ""}>One per exam (all groups together)</option></select>
        <p class="muted small">“One per exam and group” (the default) gives each group linked to the exam its own column, only that exam's groups. More than 4 columns rotate.</p></div>
      <div class="field"><label>Exams</label><div class="checks">${exams.map((e) => `<label><input type="checkbox" value="${e.id}" ${s.exam_ids.includes(e.id) ? "checked" : ""}><span dir="auto">${esc(e.title)}</span></label>`).join("") || `<span class="muted">No exams</span>`}</div></div>
      <div class="field" data-rot><label>Rotate every (seconds)</label><input type="number" min="5" max="600" value="${s.rotate_sec}" data-sec style="max-width:140px"></div>
      <button class="btn primary" data-save>Apply to screen</button></section>`).join("");
    el.querySelectorAll(".screen-card").forEach((card) => {
      const sid = card.dataset.sid;
      const modeSel = card.querySelector("[data-mode]");
      const syncRot = () => {
        card.querySelector("[data-rot]").classList.toggle("hidden", !["rotate", "auto"].includes(modeSel.value));
        card.querySelector(".checks").closest(".field").classList.toggle("hidden", ["auto", "blank"].includes(modeSel.value));
      };
      modeSel.onchange = syncRot;
      syncRot();
      card.querySelector("[data-save]").onclick = () => {
        const examIds = [...card.querySelectorAll(".checks input:checked")].map((c) => Number(c.value));
        act(() => call("PUT", `/api/admin/screens/${sid}`, { mode: modeSel.value, examIds, rotateSec: Number(card.querySelector("[data-sec]").value), group: card.querySelector("[data-group]").value, splitBy: card.querySelector("[data-split]").value }), "Screen updated");
      };
      card.querySelector("[data-rm]").onclick = async () => {
        if (confirm("Remove this screen? The monitor will ask for a name again.") && (await act(() => call("DELETE", `/api/admin/screens/${sid}`), "Removed"))) screens();
      };
    });
  }

  // ---------- settings ----------
  function settings() {
    $view.innerHTML = `<div class="page-head"><h1>Settings</h1></div>
      <div class="settings-grid">
      <section class="card"><h2>Change password</h2>
        <form id="pf">
          <div class="field"><label for="cur">Current password</label><input id="cur" type="password" autocomplete="current-password" required></div>
          <div class="field"><label for="n1">New password (min. 8 characters)</label><input id="n1" type="password" minlength="8" autocomplete="new-password" required></div>
          <div class="field"><label for="n2">Repeat new password</label><input id="n2" type="password" minlength="8" autocomplete="new-password" required></div>
          <p class="error" id="perr"></p>
          <button class="btn primary">Change password</button></form>
        <p class="muted small" style="margin-top:12px">Other signed-in admin sessions are signed out.</p></section>
      ${isExaminer() ? "" : `<section class="card"><h2>Users</h2>
        <p class="muted small"><b>Admin</b>: can do everything, including managing users.
          <b>Examiner</b>: can only watch exams (overview, live monitor, results) and lock, unlock or give extra time.
          They choose the group they watch on the Overview.</p>
        <div class="table-wrap"><table>
          <thead><tr><th>Username</th><th>Role</th><th>Status</th><th>Actions</th></tr></thead>
          <tbody id="arows"><tr><td colspan="4" class="empty">Loading…</td></tr></tbody></table></div>
        <h3 style="margin-top:16px">Add user</h3>
        <form id="af" autocomplete="off">
          <div class="field"><label for="au">Username</label><input id="au" required minlength="3" maxlength="40" autocomplete="off"></div>
          <div class="field"><label for="ap">Password (min. 8 characters)</label><input id="ap" type="password" minlength="8" autocomplete="new-password" required></div>
          ${roleFields("a")}
          <p class="error" id="aerr"></p>
          <button class="btn primary">Add user</button></form></section>`}
      </div>`;
    if (isExaminer()) {
      wirePasswordForm();
      return;
    }
    loadAdmins();
    document.getElementById("af").onsubmit = async (e) => {
      e.preventDefault();
      const err = document.getElementById("aerr");
      try {
        await call("POST", "/api/admin/admins", { username: document.getElementById("au").value.trim(), password: document.getElementById("ap").value, ...readRole("a") });
        e.target.reset();
        err.textContent = "";
        toast("User added");
        loadAdmins();
      } catch (x) {
        err.textContent = x.message;
      }
    };
    wirePasswordForm();
  }

  // Role picker, used by "Add user" (prefix "a") and the role dialog (prefix "d").
  function roleFields(p) {
    return `<div class="field"><label for="${p}role">Role</label>
        <select id="${p}role"><option value="admin">Admin</option><option value="examiner">Examiner</option></select></div>`;
  }
  const readRole = (p) => ({ role: document.getElementById(`${p}role`).value });

  function wirePasswordForm() {
    document.getElementById("pf").onsubmit = async (e) => {
      e.preventDefault();
      const err = document.getElementById("perr");
      const n1 = document.getElementById("n1").value;
      if (n1 !== document.getElementById("n2").value) return (err.textContent = "The new passwords do not match.");
      try {
        await call("POST", "/api/admin/password", { current: document.getElementById("cur").value, next: n1 });
        e.target.reset();
        err.textContent = "";
        toast("Password changed");
      } catch (x) {
        err.textContent = x.message;
      }
    };
  }

  async function loadAdmins() {
    const rows = document.getElementById("arows");
    if (!rows) return;
    let admins;
    try {
      admins = await call("GET", "/api/admin/admins");
    } catch (x) {
      rows.innerHTML = `<tr><td colspan="4" class="empty">${esc(x.message)}</td></tr>`;
      return;
    }
    rows.innerHTML = admins.map((a) => `<tr>
        <td dir="auto"><b>${esc(a.username)}</b>${a.you ? ` <span class="badge primary">You</span>` : ""}</td>
        <td>${a.role === "examiner" ? `<span class="badge warn">Examiner</span>` : `<span class="badge primary">Admin</span>`}</td>
        <td>${a.signedIn ? `<span class="badge ok">Signed in</span>` : `<span class="badge">Signed out</span>`}</td>
        <td>${a.you ? `<span class="muted small">Use “Change password”</span>` : `<div class="row">
          <button class="btn sm" data-acc="${a.id}">Role</button>
          <button class="btn sm" data-pw="${a.id}" data-name="${esc(a.username)}">Set password</button>
          <button class="btn sm danger" data-del="${a.id}" data-name="${esc(a.username)}">Remove</button></div>`}</td>
      </tr>`).join("");
    rows.querySelectorAll("[data-acc]").forEach((b) => (b.onclick = () => {
      const a = admins.find((x) => String(x.id) === b.dataset.acc);
      const body = openDlg(`<h2>Role · <span dir="auto">${esc(a.username)}</span></h2>
        <form id="accf">${roleFields("d")}<p class="error" id="derr"></p>
          <div class="row"><button class="btn primary">Save</button><button class="btn" type="button" id="dcancel">Cancel</button></div></form>`);
      document.getElementById("drole").value = a.role;
      document.getElementById("dcancel").onclick = closeDlg;
      body.querySelector("#accf").onsubmit = async (ev) => {
        ev.preventDefault();
        try {
          await call("PUT", `/api/admin/admins/${a.id}/access`, readRole("d"));
          closeDlg();
          toast("Role saved");
          loadAdmins();
        } catch (x) {
          document.getElementById("derr").textContent = x.message;
        }
      };
    }));
    rows.querySelectorAll("[data-pw]").forEach((b) => (b.onclick = async () => {
      const pw = prompt(`New password for ${b.dataset.name} (min. 8 characters). They will be signed out.`);
      if (pw === null) return;
      if (await act(() => call("POST", `/api/admin/admins/${b.dataset.pw}/password`, { password: pw }), "Password set")) loadAdmins();
    }));
    rows.querySelectorAll("[data-del]").forEach((b) => (b.onclick = async () => {
      if (!confirm(`Remove user “${b.dataset.name}”? They will be signed out and can't log in again.`)) return;
      if (await act(() => call("DELETE", `/api/admin/admins/${b.dataset.del}`), "User removed")) loadAdmins();
    }));
  }

  boot();
})();
