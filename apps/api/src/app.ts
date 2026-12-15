import { and, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { getConceptForUser, listReadableDocuments, listVisibleConcepts, schema, withOrg, type Db } from "@sb/db";

export interface Principal {
  orgId: string;
  userId: string;
}

/**
 * Risolve l'utente della richiesta. In produzione arriverà da SSO OIDC (fase successiva);
 * per lo sviluppo esiste solo l'autenticazione via header, attivabile esplicitamente.
 */
export type Authenticate = (req: Request) => Promise<Principal | null>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Solo per sviluppo e test: legge x-sb-org e x-sb-user. Non usare in produzione. */
export const devHeaderAuth: Authenticate = async (req) => {
  const orgId = req.headers.get("x-sb-org");
  const userId = req.headers.get("x-sb-user");
  if (!orgId || !userId || !UUID_RE.test(orgId) || !UUID_RE.test(userId)) return null;
  return { orgId, userId };
};

type Env = { Variables: { principal: Principal } };

export function createApp(deps: { db: Db; authenticate: Authenticate }) {
  const { db, authenticate } = deps;
  const app = new Hono<Env>();

  app.get("/health", async (c) => {
    await db.execute(sql`select 1`);
    return c.json({ ok: true });
  });

  const v1 = new Hono<Env>();

  v1.use("*", async (c, next) => {
    const principal = await authenticate(c.req.raw);
    if (!principal) throw new HTTPException(401, { message: "non autenticato" });
    // l'utente deve esistere ed essere attivo nell'organizzazione indicata
    const [user] = await withOrg(db, principal.orgId, (tx) =>
      tx
        .select({ id: schema.appUser.id })
        .from(schema.appUser)
        .where(and(eq(schema.appUser.id, principal.userId), eq(schema.appUser.active, true))),
    );
    if (!user) throw new HTTPException(401, { message: "non autenticato" });
    c.set("principal", principal);
    await next();
  });

  v1.get("/documents", async (c) => {
    const { orgId, userId } = c.get("principal");
    const spaceId = c.req.query("spaceId");
    if (spaceId && !UUID_RE.test(spaceId)) throw new HTTPException(400, { message: "spaceId non valido" });
    const documents = await withOrg(db, orgId, (tx) => listReadableDocuments(tx, userId, { spaceId }));
    return c.json({ documents });
  });

  v1.get("/concepts", async (c) => {
    const { orgId, userId } = c.get("principal");
    const spaceId = c.req.query("spaceId");
    if (spaceId && !UUID_RE.test(spaceId)) throw new HTTPException(400, { message: "spaceId non valido" });
    const concepts = await withOrg(db, orgId, (tx) => listVisibleConcepts(tx, userId, { spaceId }));
    return c.json({ concepts });
  });

  v1.get("/concepts/:id", async (c) => {
    const { orgId, userId } = c.get("principal");
    const id = c.req.param("id");
    if (!UUID_RE.test(id)) throw new HTTPException(404, { message: "non trovato" });
    const concept = await withOrg(db, orgId, (tx) => getConceptForUser(tx, userId, id));
    // un concept non visibile e uno inesistente danno la stessa risposta
    if (!concept) throw new HTTPException(404, { message: "non trovato" });
    return c.json({ concept });
  });

  app.route("/v1", v1);

  app.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
    console.error(err);
    return c.json({ error: "errore interno" }, 500);
  });

  return app;
}
