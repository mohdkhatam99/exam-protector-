import { Env, HttpError, json } from "./lib/util";
import { handleStudent } from "./routes/student";
import { handleAdmin } from "./routes/admin";
import { handleBoard } from "./routes/board";
import { serveStatic } from "./static";

/** Handles one request: site files, or the JSON API under /api/. */
export async function handle(req: Request, env: Env): Promise<Response> {
  {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/api/")) return serveStatic(req, url);

    try {
      // CSRF defence: state-changing requests must come from our own origin.
      if (req.method !== "GET" && req.method !== "HEAD") {
        const origin = req.headers.get("origin");
        if (origin && origin !== url.origin) throw new HttpError(403, "Cross-origin request blocked");
      }
      const [, , area, ...rest] = url.pathname.split("/");
      const path = rest.join("/");
      if (area === "student") return await handleStudent(req, env, path);
      if (area === "admin") return await handleAdmin(req, env, path, url);
      if (area === "board") return await handleBoard(req, env, path, url);
      throw new HttpError(404, "Not found");
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message, code: err.code }, err.status);
      console.error(err);
      return json({ error: "Server error. Please try again.", code: "server_error" }, 500);
    }
  }
}
