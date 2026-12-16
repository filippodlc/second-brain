import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { ask, hybridSearch } from "@sb/answering";
import type { ModelGateway } from "@sb/models";
import {
  checkPermission,
  listClaimChecks,
  listReviewQueue,
  reviewClaim,
  findDocumentByName,
  getConceptForUser,
  getDocumentForUser,
  listReadableDocuments,
  listVisibleConcepts,
  listVisibleSummaries,
  schema,
  upsertDocumentVersion,
  withOrg,
  type Db,
} from "@sb/db";
import type { JobQueue } from "@sb/queue";
import { contentHash, documentStorageKey, type BlobStorage } from "@sb/storage";
import { registerAdminRoutes } from "./admin.ts";
import { registerDailyRoutes } from "./daily.ts";
import { handleMcpRequest } from "./mcp.ts";
import type { NotificationHub } from "./realtime.ts";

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

export interface AppDeps {
  db: Db;
  authenticate: Authenticate;
  /** Necessari per il caricamento dei documenti; senza, l'endpoint risponde 503. */
  storage?: BlobStorage;
  queue?: Pick<JobQueue, "indexDocument"> & Partial<Pick<JobQueue, "verifyConcept" | "splitFolder">>;
  /** Dimensione massima di un file caricato, in byte. */
  maxUploadBytes?: number;
  /** Necessario per ricerca e risposte; senza, quegli endpoint rispondono 503. */
  gateway?: ModelGateway;
  /** Soglia del modello decisionale per mandare una domanda al modello capace (default 0,5). */
  synthesisThreshold?: number;
  /** Aggiornamenti in tempo reale delle notifiche (LISTEN/NOTIFY); senza, lo stream SSE interroga a intervalli. */
  hub?: NotificationHub;
  /** Intervallo di polling dello stream SSE senza hub, in millisecondi. */
  ssePollMs?: number;
  /** Soglia di divisione delle cartelle (FOLDER_SPLIT_MAX_CHILDREN), per le misure operative. */
  folderSplitThreshold?: number;
}

const askSchema = z.object({
  question: z.string().trim().min(3).max(2000),
  spaceIds: z.array(z.uuid()).max(50).optional(),
});

const reviewSchema = z.object({
  decision: z.enum(["approve", "reject"]),
  note: z.string().max(2000).optional(),
});

/** Nomi di file ammessi: niente percorsi, niente caratteri di controllo. */
const FILE_NAME_RE = /^[^\\/\u0000-\u001f]{1,255}$/;

export function createApp(deps: AppDeps) {
  const { db, authenticate } = deps;
  const maxUploadBytes = deps.maxUploadBytes ?? 50 * 1024 * 1024;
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

  /**
   * Inserimento o aggiornamento di un documento (multipart: file, spaceId, folderId facoltativo).
   * Un file con lo stesso nome nella stessa cartella è una nuova versione dello stesso documento.
   * Serve il permesso write sulla cartella (o sullo space, alla radice).
   */
  v1.post("/documents", async (c) => {
    const { orgId, userId } = c.get("principal");
    if (!deps.storage || !deps.queue) throw new HTTPException(503, { message: "caricamento non configurato" });
    const declared = Number(c.req.header("content-length") ?? 0);
    if (declared > maxUploadBytes + 64 * 1024) throw new HTTPException(413, { message: "file troppo grande" });
    const form = await c.req.formData().catch(() => null);
    if (!form) throw new HTTPException(400, { message: "atteso multipart/form-data" });
    const file = form.get("file");
    const spaceId = form.get("spaceId");
    const folderIdRaw = form.get("folderId");
    const folderId = typeof folderIdRaw === "string" && folderIdRaw !== "" ? folderIdRaw : null;
    if (!(file instanceof File)) throw new HTTPException(400, { message: "campo file mancante" });
    if (typeof spaceId !== "string" || !UUID_RE.test(spaceId)) throw new HTTPException(400, { message: "spaceId non valido" });
    if (folderId && !UUID_RE.test(folderId)) throw new HTTPException(400, { message: "folderId non valido" });
    const name = file.name.normalize("NFC").trim();
    if (!FILE_NAME_RE.test(name)) throw new HTTPException(400, { message: "nome del file non valido" });
    if (file.size > maxUploadBytes) throw new HTTPException(413, { message: "file troppo grande" });

    const resource = folderId ? { type: "folder" as const, id: folderId } : { type: "space" as const, id: spaceId };
    const target = await withOrg(db, orgId, async (tx) => {
      const decision = await checkPermission(tx, userId, resource, "write");
      if (!decision.allowed) return null;
      if (folderId) {
        const [f] = await tx
          .select({ id: schema.folder.id })
          .from(schema.folder)
          .where(and(eq(schema.folder.id, folderId), eq(schema.folder.spaceId, spaceId)));
        if (!f) return null;
      }
      return { existing: await findDocumentByName(tx, spaceId, folderId, name) };
    });
    // senza permesso o con una cartella di un altro space: stessa risposta di una risorsa inesistente
    if (!target) throw new HTTPException(404, { message: "space o cartella non trovati" });

    const bytes = new Uint8Array(await file.arrayBuffer());
    const hash = contentHash(bytes);
    const mimeType = file.type || "application/octet-stream";
    const id = target.existing?.id ?? randomUUID();
    const storageKey = documentStorageKey(orgId, spaceId, id, hash);
    if (target.existing?.contentHash !== hash) await deps.storage.put(storageKey, bytes, mimeType);

    const result = await withOrg(db, orgId, (tx) =>
      upsertDocumentVersion(tx, { id, spaceId, folderId, name, mimeType, sizeBytes: bytes.length, contentHash: hash, storageKey, userId }),
    ).catch((e: unknown) => {
      const code = (e as { cause?: { code?: string } }).cause?.code;
      // caricamento concorrente dello stesso nuovo file
      if (code === "23505") throw new HTTPException(409, { message: "caricamento concorrente, riprovare" });
      throw e;
    });
    if (result.outcome !== "unchanged") await deps.queue.indexDocument({ orgId, documentId: result.document.id });

    const d = result.document;
    return c.json(
      {
        outcome: result.outcome,
        document: { id: d.id, spaceId: d.spaceId, folderId: d.folderId, name: d.name, status: d.status, revision: d.revision },
      },
      result.outcome === "created" ? 201 : 200,
    );
  });

  v1.get("/documents/:id", async (c) => {
    const { orgId, userId } = c.get("principal");
    const id = c.req.param("id");
    if (!UUID_RE.test(id)) throw new HTTPException(404, { message: "non trovato" });
    const document = await withOrg(db, orgId, (tx) => getDocumentForUser(tx, userId, id));
    if (!document) throw new HTTPException(404, { message: "non trovato" });
    return c.json({ document });
  });

  /** index.md della radice dello space o di una cartella, filtrati per permessi. */
  v1.get("/spaces/:spaceId/index", async (c) => {
    const { orgId, userId } = c.get("principal");
    const spaceId = c.req.param("spaceId");
    const folderId = c.req.query("folderId") ?? null;
    if (!UUID_RE.test(spaceId) || (folderId && !UUID_RE.test(folderId))) {
      throw new HTTPException(400, { message: "identificativo non valido" });
    }
    const summaries = await withOrg(db, orgId, (tx) => listVisibleSummaries(tx, userId, { spaceId, folderId }));
    return c.json({ summaries });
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

  const gatewayOr503 = () => {
    if (!deps.gateway) throw new HTTPException(503, { message: "modelli non configurati" });
    return deps.gateway;
  };

  /**
   * Ricerca ibrida (full-text e vettoriale) su passaggi e concept, filtrata per permessi:
   * q, spaceId (ripetibile), limit (1-20), verified=1 per i soli concept verificati.
   */
  v1.get("/search", async (c) => {
    const { orgId, userId } = c.get("principal");
    const q = (c.req.query("q") ?? "").trim();
    if (q.length < 2 || q.length > 500) throw new HTTPException(400, { message: "q deve avere da 2 a 500 caratteri" });
    const spaceIds = c.req.queries("spaceId");
    if (spaceIds?.some((id) => !UUID_RE.test(id))) throw new HTTPException(400, { message: "spaceId non valido" });
    const limit = Math.min(20, Math.max(1, Number(c.req.query("limit") ?? 8) || 8));
    const out = await hybridSearch(
      { db, gateway: gatewayOr503() },
      { orgId, userId, query: q, spaceIds, limit, verifiedOnly: c.req.query("verified") === "1" },
    );
    return c.json({
      vector: out.vector,
      passages: out.passages.map((p) => ({ ...p.hit, score: p.score, ranks: p.ranks, path: p.path })),
      concepts: out.concepts.map((r) => ({
        id: r.hit.conceptId,
        path: r.hit.path,
        type: r.hit.type,
        title: r.hit.title,
        description: r.hit.description,
        status: r.hit.status,
        verified: r.hit.verified,
        score: r.score,
        ranks: r.ranks,
        treePath: r.path,
      })),
    });
  });

  /** Domanda in linguaggio naturale: risposta con citazioni ai passaggi dei documenti che l'utente può leggere. */
  v1.post("/ask", async (c) => {
    const { orgId, userId } = c.get("principal");
    const body = askSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) throw new HTTPException(400, { message: "atteso { question, spaceIds? }" });
    const out = await ask(
      { db, gateway: gatewayOr503(), synthesisThreshold: deps.synthesisThreshold },
      { orgId, userId, question: body.data.question, spaceIds: body.data.spaceIds },
    );
    return c.json({
      found: out.found,
      answer: out.answer,
      citations: out.citations,
      uncitedSentences: out.uncitedSentences,
      routing: { tier: out.routing.tier, by: out.routing.by, reason: out.routing.reason },
      concepts: out.search.concepts.map((r) => ({ id: r.hit.conceptId, title: r.hit.title, path: r.hit.path, verified: r.hit.verified })),
    });
  });

  /** Esiti del fact checking della versione corrente di un concept visibile. */
  v1.get("/concepts/:id/checks", async (c) => {
    const { orgId, userId } = c.get("principal");
    const id = c.req.param("id");
    if (!UUID_RE.test(id)) throw new HTTPException(404, { message: "non trovato" });
    const checks = await withOrg(db, orgId, async (tx) => {
      if (!(await getConceptForUser(tx, userId, id))) return null;
      return listClaimChecks(tx, id);
    });
    if (!checks) throw new HTTPException(404, { message: "non trovato" });
    return c.json({
      checks: checks.map((ch) => ({
        id: ch.id,
        claimIndex: ch.claimIndex,
        claim: ch.claim,
        sourceKey: ch.sourceKey,
        outcome: ch.outcome,
        reason: ch.reason,
        evidence: ch.evidence,
        reviewedBy: ch.reviewedBy,
        reviewedAt: ch.reviewedAt,
      })),
    });
  });

  /** Coda di revisione umana: citazioni in revisione sui concept che l'utente può modificare. */
  v1.get("/reviews", async (c) => {
    const { orgId, userId } = c.get("principal");
    const items = await withOrg(db, orgId, (tx) => listReviewQueue(tx, userId));
    return c.json({ items });
  });

  /** Decisione del revisore su una citazione in revisione: approve (human_reviewed) o reject. */
  v1.post("/reviews/:id", async (c) => {
    const { orgId, userId } = c.get("principal");
    const id = c.req.param("id");
    if (!UUID_RE.test(id)) throw new HTTPException(404, { message: "non trovato" });
    const body = reviewSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) throw new HTTPException(400, { message: "atteso { decision: approve | reject, note? }" });
    const res = await withOrg(db, orgId, (tx) => reviewClaim(tx, { userId, claimId: id, ...body.data }));
    if (res.status === "not_found") throw new HTTPException(404, { message: "non trovato" });
    if (res.status === "forbidden") throw new HTTPException(403, { message: "serve il permesso write sul concept" });
    if (res.status === "stale") throw new HTTPException(409, { message: "citazione già decisa o concept cambiato" });
    return c.json({ outcome: res.outcome, concept: res.summary });
  });

  registerDailyRoutes(v1, {
    db,
    gateway: deps.gateway,
    synthesisThreshold: deps.synthesisThreshold,
    queue: deps.queue,
    hub: deps.hub,
    ssePollMs: deps.ssePollMs,
  });

  registerAdminRoutes(v1, { db, gateway: deps.gateway, queue: deps.queue, folderSplitThreshold: deps.folderSplitThreshold });

  app.route("/v1", v1);

  /**
   * Server MCP (Streamable HTTP, senza sessione) per gli agenti: stessa autenticazione dell'API e permessi
   * dell'utente che chiama.
   */
  app.all("/mcp", async (c) => {
    const principal = await authenticate(c.req.raw);
    const active =
      principal &&
      (await withOrg(db, principal.orgId, (tx) =>
        tx
          .select({ id: schema.appUser.id })
          .from(schema.appUser)
          .where(and(eq(schema.appUser.id, principal.userId), eq(schema.appUser.active, true))),
      ));
    if (!principal || !active?.length) {
      return c.json({ jsonrpc: "2.0", error: { code: -32001, message: "non autenticato" }, id: null }, 401);
    }
    if (c.req.method !== "POST") return c.json({ jsonrpc: "2.0", error: { code: -32000, message: "metodo non consentito" }, id: null }, 405);
    return handleMcpRequest({ db, gateway: deps.gateway, synthesisThreshold: deps.synthesisThreshold }, principal, c.req.raw);
  });

  app.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
    console.error(err);
    return c.json({ error: "errore interno" }, 500);
  });

  return app;
}
