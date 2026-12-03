import { FILES, HEADER_RULES } from "./static.gen";

function ruleMatches(pattern: string, path: string): boolean {
  if (pattern.endsWith("*")) return path.startsWith(pattern.slice(0, -1));
  return path === pattern;
}

/** Serve the site files bundled from public/ (index.html for folders, "/admin" → "/admin/"). */
export function serveStatic(req: Request, url: URL): Response {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  let path = url.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    return new Response("Not found", { status: 404 });
  }
  if (path.endsWith("/index.html")) return redirect(url, path.slice(0, -"index.html".length));
  if (!path.endsWith("/") && !FILES[path] && FILES[path + "/index.html"]) return redirect(url, path + "/");
  const file = FILES[path.endsWith("/") ? path + "index.html" : path];
  if (!file) return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain" } });

  const h = new Headers({
    "Content-Type": file.type,
    ETag: file.etag,
    "Cache-Control": "public, max-age=0, must-revalidate",
  });
  for (const r of HEADER_RULES) if (ruleMatches(r.pattern, url.pathname)) for (const [k, v] of Object.entries(r.headers)) h.set(k, v);

  if (req.headers.get("if-none-match") === file.etag) return new Response(null, { status: 304, headers: h });
  return new Response(req.method === "HEAD" ? null : file.body, { headers: h });
}

function redirect(url: URL, path: string): Response {
  return new Response(null, { status: 307, headers: { Location: path + url.search } });
}
