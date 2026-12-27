// Apply to both the primary and legacy listeners after resolving the controller.
export function guard(
  req: Request,
  path: string,
  port: number,
  password?: string,
): Response | null {
  const host = req.headers.get("host");
  const origin = req.headers.get("origin");
  const forbidden = () => new Response("Forbidden", { status: 403 });
  if (host !== "127.0.0.1:" + port && host !== "localhost:" + port) return forbidden();
  if (origin !== null && origin !== "http://" + host) return forbidden();
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return forbidden();
  if (password && req.headers.get("authorization") !== "Basic " + btoa("factory:" + password)) {
    return new Response("Local dashboard sign-in required", {
      status: 401,
      headers: { "WWW-Authenticate": 'Basic realm="Local telemetry"', "Cache-Control": "no-store" },
    });
  }
  if (req.method === "GET") return null;
  if (path !== "/api/sync" || req.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "GET" } });
  }
  if (!origin || req.headers.get("x-dashboard-sync") !== "1") return forbidden();
  return null;
}

// The dashboard has two renderers. Only HTML templates receive the encoded copy.
// Keep raw data for DOM textContent, lookups and controller requests.
export const renderHelpers = String.raw`
function htmlText(value) {
 return String(value).replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;").replaceAll("'","&#39;");
}
function safePr(value) {
 try {
   const url=new URL(value);
   return url.protocol==="https:" && !url.username && !url.password ? url.href : "";
 } catch { return ""; }
}
function htmlData(value) {
 if (typeof value==="string") return htmlText(value);
 if (Array.isArray(value)) return value.map(htmlData);
 if (!value || typeof value!=="object") return value;
 return Object.fromEntries(Object.entries(value).map(([key,item])=>[htmlText(key),key==="prUrl"?htmlText(safePr(item)):htmlData(item)]));
}
`;
