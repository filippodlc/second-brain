import { API_URL, devSession } from "../../../../lib/session.ts";

/**
 * Proxy verso l'API: il browser parla solo con l'interfaccia, che aggiunge l'identità della sessione.
 * Gli stream (SSE delle notifiche) passano così come arrivano.
 */
async function forward(req: Request, ctx: { params: Promise<{ path: string[] }> }) {
  const session = await devSession();
  if (!session) return Response.json({ error: "non autenticato" }, { status: 401 });
  const { path } = await ctx.params;
  if (path[0] !== "v1") return Response.json({ error: "non trovato" }, { status: 404 });
  const url = new URL(req.url);
  const target = `${API_URL}/${path.map(encodeURIComponent).join("/")}${url.search}`;
  const headers = new Headers({ "x-sb-org": session.orgId, "x-sb-user": session.userId });
  const type = req.headers.get("content-type");
  if (type) headers.set("content-type", type);
  const accept = req.headers.get("accept");
  if (accept) headers.set("accept", accept);
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const res = await fetch(target, {
    method: req.method,
    headers,
    body: hasBody ? await req.arrayBuffer() : undefined,
    signal: req.signal,
    cache: "no-store",
  });
  const out = new Headers();
  for (const h of ["content-type", "cache-control"]) {
    const v = res.headers.get(h);
    if (v) out.set(h, v);
  }
  return new Response(res.body, { status: res.status, headers: out });
}

export const dynamic = "force-dynamic";
export { forward as GET, forward as POST, forward as PUT, forward as PATCH, forward as DELETE };
