(() => {
  const { esc, api, poller } = EP;
  const KEY = "ep_screen_name";
  const FRESH_MS = 30_000;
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
    const sig = JSON.stringify([screen, exams.map((e) => [e.id, e.title, e.results.map((r) => [r.key, r.name, r.score, r.at > now - FRESH_MS])]), rotateIdx]);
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
    const multi = exams.length > 1;
    let shown;
    if (screen.mode === "split") shown = exams.slice(0, 4);
    else if (screen.mode === "rotate") shown = [exams[rotateIdx % exams.length]];
    else shown = [exams[0]];

    const n = shown.length;
    const rowSize = n === 1 ? "4.6vh" : n === 2 ? "3.9vh" : "3.1vh";
    const titleSize = n === 1 ? "6.5vh" : n === 2 ? "5vh" : "3.8vh";
    $board.style.setProperty("--row", rowSize);
    $board.style.setProperty("--title", titleSize);

    paint(n, shown.map((e) => `
      <section class="col" data-exam="${e.id}">
        <div class="col-head"><h1 dir="auto">${esc(e.title)}</h1>
          ${screen.mode === "rotate" && exams.length > 1 ? `<span class="dots">${exams.map((_, i) => `<i class="${i === rotateIdx % exams.length ? "on" : ""}"></i>`).join("")}</span>` : ""}
          <span class="count">${e.results.length} submitted</span></div>
        ${e.results.length ? `<div class="list">${e.results.map((r) => `
          <div class="r ${r.at > now - FRESH_MS ? "fresh" : ""}">
            <span class="n" dir="auto"><bdi>${esc(r.name)}</bdi></span>
            ${multi ? `<span class="tag" dir="auto">${esc(e.title)}</span>` : ""}
            <span class="sep">–</span><span class="m">${r.score}/${r.max}</span>
          </div>`).join("")}</div>` : `<div class="waiting">Waiting for results…</div>`}
      </section>`).join(""));
  }

  function paint(cols, html) {
    // keep scroll positions across re-renders
    const pos = {};
    $board.querySelectorAll(".col").forEach((c) => (pos[c.dataset.exam] = c.querySelector(".list")?.scrollTop || 0));
    $board.className = `board cols-${Math.min(cols, 4)}`;
    $board.innerHTML = html;
    $board.querySelectorAll(".col").forEach((c) => {
      const l = c.querySelector(".list");
      if (l && pos[c.dataset.exam]) l.scrollTop = pos[c.dataset.exam];
    });
  }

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
  const scrollState = new WeakMap();
  function scrollLoop(t) {
    $board.querySelectorAll(".list").forEach((l) => {
      const max = l.scrollHeight - l.clientHeight;
      if (max <= 2) return;
      let s = scrollState.get(l);
      if (!s) {
        s = { pauseUntil: t + 4000, pos: l.scrollTop };
        scrollState.set(l, s);
      }
      if (t < s.pauseUntil) return;
      if (s.atEnd) {
        // jump back to the top (newest) after pausing at the bottom
        s.atEnd = false;
        s.pos = 0;
        l.scrollTop = 0;
        s.pauseUntil = t + 4000;
        return;
      }
      s.pos += 0.5; // ≈30 px/s at 60 fps
      if (s.pos >= max) {
        s.pos = max;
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
