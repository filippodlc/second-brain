import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { audit, listShadowSamples, modelReport, scaleMetrics, schema, setModelRoute, withOrg, type Db, type Tx } from "@sb/db";
import { DISABLED_PROVIDER, MODEL_TASKS, modelRouteSchema, type ModelGateway, type ModelRoute, type ModelTask } from "@sb/models";
import type { JobQueue } from "@sb/queue";
import type { Principal } from "./app.ts";

export interface AdminDeps {
  db: Db;
  gateway?: ModelGateway;
  queue?: Partial<Pick<JobQueue, "splitFolder">>;
  /** Soglia di divisione delle cartelle (FOLDER_SPLIT_MAX_CHILDREN), per segnalare quelle oltre il limite. */
  folderSplitThreshold?: number;
}

type Env = { Variables: { principal: Principal } };

async function isAdmin(tx: Tx, userId: string): Promise<boolean> {
  const [u] = await tx.select({ role: schema.appUser.role }).from(schema.appUser).where(eq(schema.appUser.id, userId));
  return u?.role === "owner" || u?.role === "admin";
}

const daysOf = (raw: string | undefined) => Math.min(365, Math.max(1, Number(raw ?? 30) || 30));

/**
 * Amministrazione della scala e delle prove di modelli, solo per owner e admin dell'organizzazione:
 * misure operative, confronto dei modelli sul traffico reale, campioni shadow, rotte per organizzazione
 * (rilascio graduale e shadow dei candidati) e divisione manuale di una cartella.
 */
export function registerAdminRoutes(v1: Hono<Env>, deps: AdminDeps) {
  const { db } = deps;

  const asAdmin = async <T>(orgId: string, userId: string, fn: (tx: Tx) => Promise<T>): Promise<T> => {
    const out = await withOrg(db, orgId, async (tx) => ((await isAdmin(tx, userId)) ? { ok: true as const, value: await fn(tx) } : { ok: false as const }));
    if (!out.ok) throw new HTTPException(403, { message: "solo owner e admin" });
    return out.value;
  };

  /** Volumi, indicizzazione (tempi e costo per documento), costi per compito, cartelle più grandi, code di revisione. */
  v1.get("/admin/metrics", async (c) => {
    const { orgId, userId } = c.get("principal");
    const days = daysOf(c.req.query("days"));
    return c.json(await asAdmin(orgId, userId, (tx) => scaleMetrics(tx, { days, folderSplitThreshold: deps.folderSplitThreshold })));
  });

  /** Modelli per compito e ruolo (principale, riserva, candidato, shadow): chiamate, errori, latenza, costo, giudizi in chat, accordo shadow. */
  v1.get("/admin/models", async (c) => {
    const { orgId, userId } = c.get("principal");
    const days = daysOf(c.req.query("days"));
    return c.json(await asAdmin(orgId, userId, (tx) => modelReport(tx, days)));
  });

  /** Campioni dell'esecuzione shadow, per leggere le differenze tra principale e candidato. */
  v1.get("/admin/models/shadow", async (c) => {
    const { orgId, userId } = c.get("principal");
    const task = c.req.query("task");
    if (task && !(MODEL_TASKS as readonly string[]).includes(task)) throw new HTTPException(400, { message: "compito sconosciuto" });
    const samples = await asAdmin(orgId, userId, (tx) =>
      listShadowSamples(tx, { task, candidateModel: c.req.query("candidateModel"), limit: Math.min(200, Number(c.req.query("limit") ?? 50) || 50) }),
    );
    return c.json({ samples });
  });

  /** Rotte effettive per compito: configurazione del servizio o rotta personalizzata dell'organizzazione. */
  v1.get("/admin/model-routes", async (c) => {
    const { orgId, userId } = c.get("principal");
    if (!deps.gateway) throw new HTTPException(503, { message: "modelli non configurati" });
    const gw = deps.gateway;
    const custom = await asAdmin(orgId, userId, async (tx) => new Set((await tx.select({ task: schema.modelRoute.task }).from(schema.modelRoute)).map((r) => r.task)));
    const routes: Record<string, ModelRoute & { custom: boolean }> = {};
    for (const t of MODEL_TASKS) routes[t] = { ...(await gw.route(orgId, t)), custom: custom.has(t) };
    return c.json({ routes });
  });

  /**
   * Rotta personalizzata di un compito per l'organizzazione (null per tornare alla configurazione): così si
   * attiva un candidato in shadow (`shadow: { provider, model, rate }`) o in rilascio graduale
   * (`candidate: { provider, model, percent }`), e tornare indietro è un'altra chiamata. Vale entro un minuto.
   */
  v1.put("/admin/model-routes/:task", async (c) => {
    const { orgId, userId } = c.get("principal");
    const task = c.req.param("task") as ModelTask;
    if (!(MODEL_TASKS as readonly string[]).includes(task)) throw new HTTPException(404, { message: "compito sconosciuto" });
    const body = (await c.req.json().catch(() => undefined)) as { route?: unknown } | undefined;
    if (!body || !("route" in body)) throw new HTTPException(400, { message: "atteso { route: ModelRoute | null }" });
    let route: ModelRoute | null = null;
    if (body.route !== null) {
      const parsed = modelRouteSchema.safeParse(body.route);
      if (!parsed.success) throw new HTTPException(400, { message: `rotta non valida: ${parsed.error.issues[0]?.message ?? ""}` });
      route = parsed.data;
      const providers = [route, route.fallback, route.candidate, route.shadow].flatMap((t) => (t ? [t.provider] : []));
      const unknown = providers.filter((p) => deps.gateway && !deps.gateway.hasProvider(p));
      if (unknown.length) throw new HTTPException(400, { message: `fornitori non registrati: ${unknown.join(", ")} (vedi MODEL_PROVIDERS)` });
      if (task === "embedding" && (route.candidate || route.shadow)) {
        throw new HTTPException(400, { message: "embedding: niente candidati né shadow, il cambio richiede una reindicizzazione" });
      }
      if (route.provider === DISABLED_PROVIDER && task !== "query_routing" && task !== "citation_prefilter") {
        throw new HTTPException(400, { message: "solo i compiti decisionali si possono disattivare" });
      }
    }
    await asAdmin(orgId, userId, async (tx) => {
      await setModelRoute(tx, task, route as Record<string, unknown> | null);
      await audit(tx, { actor: `human:${userId}`, action: "model_route.set", resourceType: "model_route", details: { task, route } });
    });
    return c.json({ task, route });
  });

  /** Divisione per argomento di una cartella (o della radice dello space) adesso, senza aspettare la soglia. */
  v1.post("/admin/folders/split", async (c) => {
    const { orgId, userId } = c.get("principal");
    if (!deps.queue?.splitFolder) throw new HTTPException(503, { message: "coda non configurata" });
    const body = z.object({ spaceId: z.uuid(), folderId: z.uuid().nullable().default(null) }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) throw new HTTPException(400, { message: "atteso { spaceId, folderId? }" });
    const exists = await asAdmin(orgId, userId, async (tx) => {
      const [s] = await tx.select({ id: schema.space.id }).from(schema.space).where(eq(schema.space.id, body.data.spaceId));
      if (!s) return false;
      if (!body.data.folderId) return true;
      const [f] = await tx.select({ spaceId: schema.folder.spaceId }).from(schema.folder).where(eq(schema.folder.id, body.data.folderId));
      return f?.spaceId === body.data.spaceId;
    });
    if (!exists) throw new HTTPException(404, { message: "space o cartella non trovati" });
    await deps.queue.splitFolder({ orgId, spaceId: body.data.spaceId, folderId: body.data.folderId, force: true });
    return c.json({ queued: true }, 202);
  });
}
