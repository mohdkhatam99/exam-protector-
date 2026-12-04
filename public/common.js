// Shared helpers for all three sites.
window.EP = (() => {
  const esc = (v) =>
    String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  class ApiError extends Error {
    constructor(status, message, code) {
      super(message);
      this.status = status;
      this.code = code;
    }
  }

  async function api(method, path, body) {
    const opts = { method, headers: {}, credentials: "same-origin", cache: "no-store" };
    if (body !== undefined) {
      opts.headers["content-type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetch(path, opts);
    } catch {
      throw new ApiError(0, "No connection. Retrying…", "offline");
    }
    let data = {};
    try {
      data = await res.json();
    } catch {}
    if (!res.ok) throw new ApiError(res.status, data.error || `Request failed (${res.status})`, data.code);
    return data;
  }

  let toastTimer;
  function toast(msg, ms = 2600) {
    let el = document.querySelector(".toast");
    if (!el) {
      el = document.createElement("div");
      el.className = "toast";
      el.setAttribute("role", "status");
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), ms);
  }

  function fmtTime(ms) {
    ms = Math.max(0, Math.ceil(ms / 1000));
    const h = Math.floor(ms / 3600);
    const m = Math.floor((ms % 3600) / 60);
    const s = ms % 60;
    const mm = String(m).padStart(h ? 2 : 1, "0");
    return (h ? h + ":" : "") + mm + ":" + String(s).padStart(2, "0");
  }

  /** Repeating poller that waits for each call to finish; interval may change between runs. */
  function poller(fn, getInterval) {
    let timer = null;
    let stopped = false;
    let running = false; // a tick is in flight
    let again = false; // now() was called during that tick
    async function tick() {
      if (stopped) return;
      if (running) { again = true; return; } // never start a second loop
      clearTimeout(timer);
      running = true;
      try {
        await fn();
      } catch (e) {
        console.warn(e);
      }
      running = false;
      if (stopped) return;
      if (again) { again = false; return tick(); }
      timer = setTimeout(tick, typeof getInterval === "function" ? getInterval() : getInterval);
    }
    return {
      start() { stopped = false; tick(); },
      stop() { stopped = true; clearTimeout(timer); },
      now() { tick(); },
    };
  }

  return { esc, api, ApiError, toast, fmtTime, poller };
})();

// Installable app (PWA): register the service worker (needs HTTPS, or localhost while developing).
if ("serviceWorker" in navigator && window.isSecureContext) {
  window.addEventListener("load", () => navigator.serviceWorker.register("/sw.js").catch(() => {}));
}
