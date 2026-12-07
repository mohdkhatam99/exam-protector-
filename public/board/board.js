(() => {
  const { esc, api, poller } = EP;
  const KEY = "ep_screen_name";
  const FRESH_MS = 30_000;
  const MIN_ROWS = 15; // every column shows at least this many names at once (longer lists auto-scroll)
  const MAX_ROW_PX = 64; // don't let names get huge when the screen is very tall
  const MIN_ROW_PX = 18; // never smaller than this; longer names are cut with "…" instead
  const $board = document.getElementById("board");
  let name = null;
  try { name = localStorage.getItem(KEY); } catch {}
  let feed = null; // last response
  let clockOffset = 0; // serverNow - Date.now()
  let lastSig = "";
  let rotateIdx = 0;
  let rotateTimer = null;
  let rotateSec = 0;

  // ---------- registration ----------
  function showReg() {
    poll.stop();
    document.getElementById("board").classList.add("hidden");
    document.getElementById("foot").classList.add("hidden");
    document.getElementById("reg").classList.remove("hidden");
    const q = document.getElementById("quick");
    q.innerHTML = ["A", "B", "C", "D"].map((l) => `<button type="button" data-n="Screen ${l}">Screen ${l}</button>`).join("");
    q.querySelectorAll("button").forEach((b) => (b.onclick = () => register(b.dataset.n)));
    document.getElementById("reg-name").focus();
  }
  async function register(n) {
    try {
      const r = await api("POST", "/api/board/register", { name: n });
      name = r.name;
      try { localStorage.setItem(KEY, name); } catch {}
      start();
    } catch (e) {
      document.getElementById("reg-err").textContent = e.message;
    }
  }
  document.getElementById("reg-form").onsubmit = (e) => {
    e.preventDefault();
    register(document.getElementById("reg-name").value.trim());
  };
  document.getElementById("rename").onclick = () => {
    try { localStorage.removeItem(KEY); } catch {}
    name = null;
    showReg();
  };
  document.getElementById("fs").onclick = () => document.documentElement.requestFullscreen?.().catch(() => {});
  document.addEventListener("dblclick", () => {
    if (!document.fullscreenElement) document.documentElement.requestFullscreen?.().catch(() => {});
  });

  function start() {
    document.getElementById("reg").classList.add("hidden");
    document.getElementById("board").classList.remove("hidden");
    document.getElementById("foot").classList.remove("hidden");
    document.getElementById("foot-name").textContent = name;
    lastSig = "";
    poll.start();
  }

  // ---------- polling ----------
  const poll = poller(async () => {
    try {
      const d = await api("GET", `/api/board/feed?screen=${encodeURIComponent(name)}`);
      document.getElementById("foot-net").textContent = "live";
      clockOffset = d.now - Date.now();
      feed = d;
      render();
    } catch (e) {
      if (e.code === "unknown_screen") {
        // Admin removed the screen: register again with the same name.
        try { await api("POST", "/api/board/register", { name }); } catch {}
        return;
      }
      document.getElementById("foot-net").textContent = "offline – retrying";
    }
  }, 3000);

  // ---------- rendering ----------
  const serverNow = () => Date.now() + clockOffset;

  function render() {
    const { screen, exams } = feed;
    const now = serverNow();
    // Re-render only when something visible changes (keeps auto-scroll smooth).
    const sig = JSON.stringify([screen, exams.map((e) => [e.id, e.title, e.group, e.results.map((r) => [r.key, r.name, r.score, r.at > now - FRESH_MS])]), rotateIdx]);
    if (sig === lastSig) return;
    lastSig = sig;

    setupRotation(screen);
    if (screen.mode === "blank") {
      return paint(1, `<div class="center"><div><h1>Results coming soon</h1><p>Please check back shortly</p></div></div>`);
    }
    if (!exams.length) {
      return paint(1, screen.auto
        ? `<div class="center"><div><h1>Results coming soon</h1><p>Please check back shortly</p></div></div>`
        : `<div class="center"><div><h1>Waiting for results…</h1></div></div>`);
    }
    // Rotate pages: one exam per page; split by group, that exam's groups side by side (up to 4).
    const pages = [];
    if (screen.mode === "rotate") {
      for (const e of exams) {
        const last = pages[pages.length - 1];
        const examId = String(e.id).split(":")[0];
        if (screen.splitBy === "group" && last && last.examId === examId && last.cols.length < 4) last.cols.push(e);
        else pages.push({ examId, cols: [e] });
      }
    }
    const page = pages.length ? rotateIdx % pages.length : 0;
    let shown;
    if (screen.mode === "split") shown = exams.slice(0, 4);
    else if (screen.mode === "rotate") shown = pages[page].cols;
    else shown = [exams[0]];

    const n = shown.length;
    // narrower columns get smaller titles (each column's header names its exam)
    const titleSize = n === 1 ? "5.5vh" : n === 2 ? "4.6vh" : n === 3 ? "3.8vh" : "3.2vh";
    $board.style.setProperty("--title", titleSize);

    paint(n, shown.map((e) => `
      <section class="col" data-exam="${esc(e.id)}">
        <div class="col-head"><h1 dir="auto">${esc(e.title)}</h1>
          ${e.group ? `<span class="group" dir="auto">${esc(e.group)}</span>` : ""}
          ${pages.length > 1 ? `<span class="dots">${pages.map((_, i) => `<i class="${i === page ? "on" : ""}"></i>`).join("")}</span>` : ""}
          <span class="count">${e.results.length} submitted</span></div>
        ${e.results.length ? `<div class="list">${e.results.map((r) => `
          <div class="r ${r.at > now - FRESH_MS ? "fresh" : ""}">
            <span class="n" dir="auto"><span class="t">${esc(r.name)}</span></span>
            <span class="sep">–</span><span class="m">${r.score}/${r.max}</span>
          </div>`).join("")}</div>` : `<div class="waiting">Waiting for results…</div>`}
      </section>`).join(""));
  }

  function paint(cols, html) {
    // (scroll positions carry across re-renders: see scrollLoop)
    $board.className = `board cols-${Math.min(cols, 4)}`;
    $board.innerHTML = html;
    fitRows();
    $board.querySelectorAll(".col").forEach((c) => {
      const l = c.querySelector(".list");
      const st = scrollState.get(c.dataset.exam);
      // no blank frame at the top before the next scroll step (unless scrollLoop will start this column over)
      if (l && st && performance.now() - st.seenAt <= 1000) { st.el = l; l.scrollTop = st.pos; }
    });
  }

  // Size the name rows so that
  //  1. MIN_ROWS rows fit in the shortest column (a row is font-size × 1.6 + 1px, see .r in board.css), and
  //  2. the longest name fits on its line, where the columns are narrow (names that still don't fit at
  //     MIN_ROW_PX are cut with "…").
  // Measuring every row is fine: this runs only when the list changes or the window is resized.
  function fitRows() {
    sizeRows();
    slideLong();
  }

  // A name still too long for its column slides across quickly to show its end, then back to its start
  // (an Arabic name moves left to right). board.css runs the slide; --shift is how far it moves.
  function slideLong() {
    for (const n of $board.querySelectorAll(".r .n")) {
      n.classList.remove("long");
      const over = n.scrollWidth - n.clientWidth;
      if (over <= 1) continue;
      n.style.setProperty("--shift", (getComputedStyle(n).direction === "rtl" ? over : -over) + "px");
      n.classList.add("long");
    }
  }

  function sizeRows() {
    const cols = [...$board.querySelectorAll(".col")];
    if (!cols.length) return;
    // list height = column height − header height (the header doesn't depend on --row)
    const avail = Math.min(...cols.map((c) => c.clientHeight - (c.querySelector(".col-head")?.offsetHeight || 0)));
    if (avail <= 0) return;
    const fitHeight = Math.max(MIN_ROW_PX, Math.min(MAX_ROW_PX, Math.floor((avail / MIN_ROWS - 1) / 1.6)));
    const names = [...$board.querySelectorAll(".r .n")];
    const fits = (px) => {
      $board.style.setProperty("--row", px + "px");
      return names.every((n) => n.scrollWidth <= n.clientWidth + 1);
    };
    if (fits(fitHeight)) return;
    // largest size between MIN_ROW_PX and fitHeight where every name fits (binary search)
    let lo = MIN_ROW_PX, hi = fitHeight - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (fits(mid)) lo = mid;
      else hi = mid - 1;
    }
    $board.style.setProperty("--row", lo + "px");
  }
  window.addEventListener("resize", () => {
    fitRows();
  });

  function setupRotation(screen) {
    const want = screen.mode === "rotate" ? screen.rotateSec : 0;
    if (want === rotateSec) return;
    rotateSec = want;
    clearInterval(rotateTimer);
    if (want) {
      rotateTimer = setInterval(() => {
        rotateIdx++;
        lastSig = "";
        if (feed) render();
      }, want * 1000);
    }
  }

  // ---------- slow auto-scroll for long lists ----------
  // The board redraws its lists whenever a result comes in (or a name stops being "fresh"), so the
  // scroll state is kept per exam, not per list element: a redraw carries on scrolling from the same
  // place instead of pausing. A column not on screen for a while (rotate mode) starts again from the top.
  const scrollState = new Map(); // exam id -> { el, pos, pauseUntil, atEnd, seenAt }
  function scrollLoop(t) {
    $board.querySelectorAll(".col").forEach((c) => {
      const l = c.querySelector(".list");
      if (!l) return;
      const max = l.scrollHeight - l.clientHeight;
      let s = scrollState.get(c.dataset.exam);
      if (!s || t - s.seenAt > 1000) {
        s = { el: l, pos: 0, pauseUntil: t + 4000, atEnd: false, seenAt: t };
        l.scrollTop = 0;
        scrollState.set(c.dataset.exam, s);
      }
      s.seenAt = t;
      if (s.el !== l) {
        // redrawn: put the new list where the old one was and keep going
        s.el = l;
        l.scrollTop = s.pos;
      }
      if (max <= 2) return;
      if (s.atEnd && s.pos < max - 2) {
        // new names came in at the bottom while resting there: scroll on to them now
        s.atEnd = false;
        s.pauseUntil = t;
      }
      if (t < s.pauseUntil) return;
      if (s.atEnd) {
        // jump back to the top (oldest) after pausing at the bottom, where the newest names are
        s.atEnd = false;
        s.pos = 0;
        l.scrollTop = 0;
        s.pauseUntil = t + 4000;
        return;
      }
      s.pos = Math.min(s.pos + 0.5, max); // ≈30 px/s at 60 fps
      if (s.pos >= max) {
        s.pauseUntil = t + 3000;
        s.atEnd = true;
      }
      l.scrollTop = s.pos;
    });
    requestAnimationFrame(scrollLoop);
  }
  requestAnimationFrame(scrollLoop);

  // fresh-highlight expiry even without new data
  setInterval(() => {
    if (feed) render();
  }, 5000);

  if (name) start();
  else showReg();
})();

// Installable app (PWA): register the service worker (needs HTTPS, or localhost while developing).
if ("serviceWorker" in navigator && window.isSecureContext) {
  window.addEventListener("load", () => navigator.serviceWorker.register("/sw.js").catch(() => {}));
}
