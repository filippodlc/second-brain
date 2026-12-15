import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  checkPermission,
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
  queue?: Pick<JobQueue, "indexDocument">;
  /** Dimensione massima di un file caricato, in byte. */
  maxUploadBytes?: number;
}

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

  app.route("/v1", v1);

  app.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
    console.error(err);
    return c.json({ error: "errore interno" }, 500);
  });

  return app;
}
