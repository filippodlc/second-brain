import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { chatTurn, diffLines, embeddingFor, proposeCorrection } from "@sb/answering";
import {
  confirmConceptFresh,
  countUnreadNotifications,
  createConversation,
  decideCorrection,
  deleteConversation,
  deprecateConcept,
  editConceptManually,
  followSpace,
  getConceptForUser,
  getConceptVersionForUser,
  getCorrectionForUser,
  listAnswerTestCases,
  listChangeLog,
  listConceptVersions,
  listConversations,
  listCorrections,
  listMessages,
  listNotifications,
  listSpacesForUser,
  listStaleConcepts,
  markNotificationsRead,
  renameConversation,
  renderLogFile,
  schema,
  setMessageFeedback,
  submitCorrection,
  unfollowSpace,
  withOrg,
  type CorrectionResult,
  type Db,
  type LifecycleResult,
} from "@sb/db";
import type { ModelGateway } from "@sb/models";
import type { JobQueue } from "@sb/queue";
import { eq } from "drizzle-orm";
import type { Principal } from "./app.ts";
import type { NotificationHub } from "./realtime.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface DailyDeps {
  db: Db;
  gateway?: ModelGateway;
  synthesisThreshold?: number;
  /** Fact checking delle nuove versioni (correzioni e modifiche manuali). */
  queue?: Partial<Pick<JobQueue, "verifyConcept">>;
  /** Aggiornamenti in tempo reale; senza, gli stream SSE interrogano il database a intervalli. */
  hub?: NotificationHub;
  /** Intervallo di polling degli stream SSE senza hub (o con l'hub disconnesso), in millisecondi. */
  ssePollMs?: number;
}

type Env = { Variables: { principal: Principal } };

const id = (raw: string | undefined, what = "non trovato") => {
  if (!raw || !UUID_RE.test(raw)) throw new HTTPException(404, { message: what });
  return raw;
};

async function body<S extends z.ZodType>(req: Request, s: S, hint: string): Promise<z.infer<S>> {
  const parsed = s.safeParse(await req.json().catch(() => null));
  if (!parsed.success) throw new HTTPException(400, { message: hint });
  return parsed.data;
}

const conversationSchema = z.object({ title: z.string().trim().max(200).optional(), spaceIds: z.array(z.uuid()).max(50).optional() });
const messageSchema = z.object({ content: z.string().trim().min(3).max(2000) });
const feedbackSchema = z.object({ rating: z.enum(["up", "down"]).nullable(), note: z.string().max(2000).optional() });
const correctionSchema = z.object({
  messageId: z.uuid().optional(),
  conceptId: z.uuid().optional(),
  comment: z.string().trim().min(5).max(4000),
  source: z.discriminatedUnion("type", [
    z.object({ type: z.literal("document"), documentId: z.uuid() }),
    z.object({ type: z.literal("note") }),
    z.object({ type: z.literal("superseded"), documentId: z.uuid() }),
  ]),
});
const decisionSchema = z.object({ decision: z.enum(["approve", "reject"]), note: z.string().max(2000).optional() });
const editSchema = z.object({
  expectedVersion: z.number().int().positive(),
  body: z.string().min(1).max(200_000),
  title: z.string().max(300).optional(),
  description: z.string().max(2000).optional(),
  changeNote: z.string().max(2000).optional(),
});
const confirmSchema = z.object({
  expectedVersion: z.number().int().positive(),
  /** Nuova scadenza (YYYY-MM-DD); di default tra `days` giorni. */
  staleAfter: z.iso.date().optional(),
  days: z.number().int().min(1).max(3650).optional(),
  note: z.string().max(2000).optional(),
});
const deprecateSchema = z.object({ expectedVersion: z.number().int().positive(), supersededBy: z.string().max(500).optional(), note: z.string().max(2000).optional() });
const readSchema = z.object({ ids: z.array(z.uuid()).max(500).optional() });

/** Esito di una correzione in risposta HTTP. */
function correctionResponse(res: CorrectionResult) {
  switch (res.status) {
    case "not_found":
      throw new HTTPException(404, { message: "non trovato" });
    case "forbidden":
      throw new HTTPException(403, { message: res.message });
    case "invalid_state":
      throw new HTTPException(409, { message: `correzione già ${res.current}` });
    case "conflict":
      throw new HTTPException(409, { message: `il concept è cambiato (versione ${res.currentVersion}): rifare la proposta sulla versione corrente` });
    default:
      return res;
  }
}

function lifecycleResponse(res: LifecycleResult | { status: "invalid"; message: string }) {
  switch (res.status) {
    case "not_found":
      throw new HTTPException(404, { message: "non trovato" });
    case "forbidden":
      throw new HTTPException(403, { message: "serve il permesso write sul concept" });
    case "conflict":
      throw new HTTPException(409, { message: `versione cambiata: la corrente è ${res.currentVersion}` });
    case "invalid":
      throw new HTTPException(400, { message: res.message });
    default:
      return res;
  }
}

/**
 * Uso quotidiano: conversazioni in chat, valutazioni, correzioni dalla chat e loro revisione, modifiche
 * manuali e versioni dei concept, revisione periodica dei concept scaduti, space seguiti, notifiche (anche
 * in tempo reale via SSE), log.md e casi di test nati dalle correzioni.
 */
export function registerDailyRoutes(v1: Hono<Env>, deps: DailyDeps) {
  const { db } = deps;
  const gatewayOr503 = () => {
    if (!deps.gateway) throw new HTTPException(503, { message: "modelli non configurati" });
    return deps.gateway;
  };
  const verify = async (orgId: string, conceptId: string) => {
    await deps.queue?.verifyConcept?.({ orgId, conceptId });
  };
  const embed = (orgId: string) => (deps.gateway ? embeddingFor(deps.gateway, orgId) : undefined);

  // ---------------------------------------------------------------- space, log.md
  v1.get("/spaces", async (c) => {
    const { orgId, userId } = c.get("principal");
    return c.json({ spaces: await withOrg(db, orgId, (tx) => listSpacesForUser(tx, userId)) });
  });
  v1.put("/spaces/:id/follow", async (c) => {
    const { orgId, userId } = c.get("principal");
    const spaceId = id(c.req.param("id"));
    if (!(await withOrg(db, orgId, (tx) => followSpace(tx, userId, spaceId)))) throw new HTTPException(404, { message: "non trovato" });
    return c.json({ following: true });
  });
  v1.delete("/spaces/:id/follow", async (c) => {
    const { orgId, userId } = c.get("principal");
    const spaceId = id(c.req.param("id"));
    await withOrg(db, orgId, (tx) => unfollowSpace(tx, userId, spaceId));
    return c.json({ following: false });
  });
  /** log.md dello space (JSON, o markdown con ?format=md), solo con le righe dei concept visibili. */
  v1.get("/spaces/:id/log", async (c) => {
    const { orgId, userId } = c.get("principal");
    const spaceId = id(c.req.param("id"));
    const limit = Math.min(1000, Math.max(1, Number(c.req.query("limit") ?? 200) || 200));
    const entries = await withOrg(db, orgId, (tx) => listChangeLog(tx, userId, spaceId, { limit }));
    if (!entries) throw new HTTPException(404, { message: "non trovato" });
    if (c.req.query("format") === "md") return c.text(renderLogFile(entries), 200, { "content-type": "text/markdown; charset=utf-8" });
    return c.json({ entries });
  });

  // ---------------------------------------------------------------- conversazioni
  v1.get("/conversations", async (c) => {
    const { orgId, userId } = c.get("principal");
    return c.json({ conversations: await withOrg(db, orgId, (tx) => listConversations(tx, userId)) });
  });
  v1.post("/conversations", async (c) => {
    const { orgId, userId } = c.get("principal");
    const b = await body(c.req.raw, conversationSchema, "atteso { title?, spaceIds? }");
    const conv = await withOrg(db, orgId, (tx) => createConversation(tx, { userId, ...b }));
    return c.json({ conversation: conv }, 201);
  });
  v1.get("/conversations/:id", async (c) => {
    const { orgId, userId } = c.get("principal");
    const conversationId = id(c.req.param("id"));
    const out = await withOrg(db, orgId, (tx) => listMessages(tx, userId, conversationId));
    if (!out) throw new HTTPException(404, { message: "non trovato" });
    return c.json({
      conversation: out.conversation,
      messages: out.messages.map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        found: m.found,
        citations: m.citations,
        conceptIds: m.conceptIds,
        routing: m.routing,
        feedback: m.feedback,
        revoked: m.revoked,
        createdAt: m.createdAt,
      })),
    });
  });
  v1.patch("/conversations/:id", async (c) => {
    const { orgId, userId } = c.get("principal");
    const conversationId = id(c.req.param("id"));
    const b = await body(c.req.raw, z.object({ title: z.string().trim().min(1).max(200) }), "atteso { title }");
    if (!(await withOrg(db, orgId, (tx) => renameConversation(tx, userId, conversationId, b.title)))) throw new HTTPException(404, { message: "non trovato" });
    return c.json({ ok: true });
  });
  v1.delete("/conversations/:id", async (c) => {
    const { orgId, userId } = c.get("principal");
    const conversationId = id(c.req.param("id"));
    if (!(await withOrg(db, orgId, (tx) => deleteConversation(tx, userId, conversationId)))) throw new HTTPException(404, { message: "non trovato" });
    return c.body(null, 204);
  });
  /** Nuova domanda nella conversazione: risposta citata, salvata con la domanda. */
  v1.post("/conversations/:id/messages", async (c) => {
    const { orgId, userId } = c.get("principal");
    const conversationId = id(c.req.param("id"));
    const b = await body(c.req.raw, messageSchema, "atteso { content } (3-2000 caratteri)");
    const out = await chatTurn({ db, gateway: gatewayOr503(), synthesisThreshold: deps.synthesisThreshold }, { orgId, userId, conversationId, content: b.content });
    if (!out) throw new HTTPException(404, { message: "non trovato" });
    return c.json(out, 201);
  });
  v1.post("/messages/:id/feedback", async (c) => {
    const { orgId, userId } = c.get("principal");
    const messageId = id(c.req.param("id"));
    const b = await body(c.req.raw, feedbackSchema, "atteso { rating: up | down | null, note? }");
    if (!(await withOrg(db, orgId, (tx) => setMessageFeedback(tx, userId, messageId, b.rating, b.note)))) throw new HTTPException(404, { message: "non trovato" });
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------- correzioni dalla chat
  /** Proposta di correzione: il modello prepara la nuova versione, nulla si pubblica senza conferma. */
  v1.post("/corrections", async (c) => {
    const { orgId, userId } = c.get("principal");
    const b = await body(c.req.raw, correctionSchema, "atteso { messageId? | conceptId?, comment, source: { type: document | note | superseded, documentId? } }");
    if (!b.messageId && !b.conceptId) throw new HTTPException(400, { message: "serve messageId o conceptId" });
    const res = await proposeCorrection({ db, gateway: gatewayOr503() }, { orgId, userId, ...b });
    if (res.status === "not_found") throw new HTTPException(404, { message: `${res.what === "message" ? "messaggio" : res.what === "document" ? "documento" : "concept"} non trovato` });
    if (res.status === "invalid") throw new HTTPException(409, { message: res.message });
    if (res.status === "unsupported") throw new HTTPException(422, { message: res.message });
    return c.json({ correction: res.correction }, 201);
  });
  v1.get("/corrections", async (c) => {
    const { orgId, userId } = c.get("principal");
    const scope = c.req.query("scope") === "review" ? "review" : "mine";
    return c.json({ corrections: await withOrg(db, orgId, (tx) => listCorrections(tx, userId, scope)) });
  });
  /** Correzione con versione di partenza, versione proposta e differenza, affiancate. */
  v1.get("/corrections/:id", async (c) => {
    const { orgId, userId } = c.get("principal");
    const correctionId = id(c.req.param("id"));
    const corr = await withOrg(db, orgId, (tx) => getCorrectionForUser(tx, userId, correctionId));
    if (!corr) throw new HTTPException(404, { message: "non trovato" });
    return c.json({
      correction: {
        id: corr.id,
        concept: corr.concept,
        baseVersion: corr.baseVersion,
        proposedBy: corr.proposedBy,
        comment: corr.comment,
        sourceType: corr.sourceType,
        sourceDocumentId: corr.sourceDocumentId,
        status: corr.status,
        conflicts: corr.conflicts,
        body: corr.body,
        frontmatter: corr.frontmatter,
        currentBody: corr.base?.body ?? null,
        diff: corr.base ? diffLines(corr.base.body, corr.body) : [],
        publishedVersion: corr.publishedVersion,
        decisionNote: corr.decisionNote,
        canDecide: corr.canDecide,
        createdAt: corr.createdAt,
      },
    });
  });
  /** Conferma di chi ha proposto: pubblica (write, nessun conflitto) o manda in revisione ai responsabili. */
  v1.post("/corrections/:id/submit", async (c) => {
    const { orgId, userId } = c.get("principal");
    const correctionId = id(c.req.param("id"));
    const res = correctionResponse(await withOrg(db, orgId, (tx) => submitCorrection(tx, { userId, correctionId, embeddingFor: embed(orgId) })));
    if (res.status === "published") await verify(orgId, res.conceptId);
    return c.json(res);
  });
  /** Decisione di un responsabile; chi ha proposto può ritirare la propria con reject. */
  v1.post("/corrections/:id/decision", async (c) => {
    const { orgId, userId } = c.get("principal");
    const correctionId = id(c.req.param("id"));
    const b = await body(c.req.raw, decisionSchema, "atteso { decision: approve | reject, note? }");
    const res = correctionResponse(await withOrg(db, orgId, (tx) => decideCorrection(tx, { userId, correctionId, ...b, embeddingFor: embed(orgId) })));
    if (res.status === "published") await verify(orgId, res.conceptId);
    return c.json(res);
  });

  // ---------------------------------------------------------------- concept: modifica, versioni, scadenze
  v1.put("/concepts/:id", async (c) => {
    const { orgId, userId } = c.get("principal");
    const conceptId = id(c.req.param("id"));
    const b = await body(c.req.raw, editSchema, "atteso { expectedVersion, body, title?, description?, changeNote? }");
    let embedding: { embedding: number[]; embeddingModel: string } | null = null;
    if (deps.gateway) {
      const current = await withOrg(db, orgId, (tx) => getConceptForUser(tx, userId, conceptId));
      if (current) embedding = await embeddingFor(deps.gateway, orgId)({ frontmatter: { ...current.frontmatter, title: b.title ?? current.frontmatter.title, description: b.description ?? current.frontmatter.description }, body: b.body });
    }
    const res = lifecycleResponse(await withOrg(db, orgId, (tx) => editConceptManually(tx, { userId, conceptId, ...b, embedding })));
    await verify(orgId, conceptId);
    return c.json(res);
  });
  v1.get("/concepts/:id/versions", async (c) => {
    const { orgId, userId } = c.get("principal");
    const conceptId = id(c.req.param("id"));
    const versions = await withOrg(db, orgId, (tx) => listConceptVersions(tx, userId, conceptId));
    if (!versions) throw new HTTPException(404, { message: "non trovato" });
    return c.json({ versions });
  });
  v1.get("/concepts/:id/versions/:version", async (c) => {
    const { orgId, userId } = c.get("principal");
    const conceptId = id(c.req.param("id"));
    const version = Number(c.req.param("version"));
    if (!Number.isInteger(version) || version < 1) throw new HTTPException(404, { message: "non trovato" });
    const v = await withOrg(db, orgId, (tx) => getConceptVersionForUser(tx, userId, conceptId, version));
    if (!v) throw new HTTPException(404, { message: "non trovato" });
    return c.json({ version: v });
  });
  /** Differenza tra due versioni (default: la precedente e la corrente). */
  v1.get("/concepts/:id/diff", async (c) => {
    const { orgId, userId } = c.get("principal");
    const conceptId = id(c.req.param("id"));
    const out = await withOrg(db, orgId, async (tx) => {
      const cur = await getConceptForUser(tx, userId, conceptId);
      if (!cur) return null;
      const to = Number(c.req.query("to") ?? cur.currentVersion);
      const from = Number(c.req.query("from") ?? to - 1);
      const a = from >= 1 ? await getConceptVersionForUser(tx, userId, conceptId, from) : null;
      const b = await getConceptVersionForUser(tx, userId, conceptId, to);
      if (!b || (from >= 1 && !a)) return null;
      return { from: a?.version ?? 0, to: b.version, diff: diffLines(a?.body ?? "", b.body) };
    });
    if (!out) throw new HTTPException(404, { message: "non trovato" });
    return c.json(out);
  });
  /** Coda della revisione periodica: concept scaduti che l'utente può riconfermare, correggere o deprecare. */
  v1.get("/stale", async (c) => {
    const { orgId, userId } = c.get("principal");
    return c.json({ concepts: await withOrg(db, orgId, (tx) => listStaleConcepts(tx, userId)) });
  });
  v1.post("/concepts/:id/confirm", async (c) => {
    const { orgId, userId } = c.get("principal");
    const conceptId = id(c.req.param("id"));
    const b = await body(c.req.raw, confirmSchema, "atteso { expectedVersion, staleAfter? (YYYY-MM-DD) | days?, note? }");
    const staleAfter = b.staleAfter ? new Date(`${b.staleAfter}T00:00:00Z`) : new Date(Date.now() + (b.days ?? 180) * 86_400_000);
    if (staleAfter.getTime() <= Date.now()) throw new HTTPException(400, { message: "la nuova scadenza deve essere nel futuro" });
    return c.json(lifecycleResponse(await withOrg(db, orgId, (tx) => confirmConceptFresh(tx, { userId, conceptId, expectedVersion: b.expectedVersion, staleAfter, note: b.note }))));
  });
  v1.post("/concepts/:id/deprecate", async (c) => {
    const { orgId, userId } = c.get("principal");
    const conceptId = id(c.req.param("id"));
    const b = await body(c.req.raw, deprecateSchema, "atteso { expectedVersion, supersededBy?, note? }");
    return c.json(lifecycleResponse(await withOrg(db, orgId, (tx) => deprecateConcept(tx, { userId, conceptId, ...b }))));
  });

  // ---------------------------------------------------------------- notifiche
  v1.get("/notifications", async (c) => {
    const { orgId, userId } = c.get("principal");
    const unreadOnly = c.req.query("unread") === "1";
    const limit = Number(c.req.query("limit") ?? 50) || 50;
    return c.json(
      await withOrg(db, orgId, async (tx) => ({
        notifications: await listNotifications(tx, userId, { unreadOnly, limit }),
        unread: await countUnreadNotifications(tx, userId),
      })),
    );
  });
  v1.post("/notifications/read", async (c) => {
    const { orgId, userId } = c.get("principal");
    const b = await body(c.req.raw, readSchema, "atteso { ids? }");
    return c.json({ marked: await withOrg(db, orgId, (tx) => markNotificationsRead(tx, userId, b.ids)) });
  });
  /**
   * Stream SSE delle notifiche: evento "unread" all'apertura, poi "notification" per ogni nuova notifica.
   * Si sveglia con LISTEN/NOTIFY (NotificationHub); senza hub controlla a intervalli.
   */
  v1.get("/events", (c) => {
    const { orgId, userId } = c.get("principal");
    return streamSSE(c, async (stream) => {
      let wake: (() => void) | null = null;
      // un avviso arrivato mentre lo stream non è in attesa non si perde: il prossimo giro non aspetta
      let pending = false;
      const unsubscribe = deps.hub?.subscribe(orgId, userId, () => (wake ? wake() : (pending = true)));
      stream.onAbort(() => {
        unsubscribe?.();
        wake?.();
      });
      // le notifiche già esistenti all'apertura non si rimandano; si confronta per id e non per data, perché
      // created_at è l'inizio della transazione e una notifica può comparire dopo una più recente
      const first = await withOrg(db, orgId, async (tx) => ({
        unread: await countUnreadNotifications(tx, userId),
        recent: await listNotifications(tx, userId, { limit: 100 }),
      }));
      const seen = new Set(first.recent.map((n) => n.id));
      await stream.writeSSE({ event: "unread", data: JSON.stringify({ unread: first.unread }) });
      let lastBeat = Date.now();
      while (!stream.aborted && !stream.closed) {
        const poll = deps.hub?.connected ? 25_000 : (deps.ssePollMs ?? 5_000);
        await new Promise<void>((resolve) => {
          if (pending) return resolve();
          const t = setTimeout(resolve, poll);
          wake = () => {
            clearTimeout(t);
            resolve();
          };
        });
        wake = null;
        pending = false;
        if (stream.aborted) break;
        const fresh = await withOrg(db, orgId, (tx) => listNotifications(tx, userId, { limit: 100 }));
        const news = fresh.filter((n) => !seen.has(n.id)).reverse();
        for (const n of news) {
          await stream.writeSSE({ event: "notification", id: n.id, data: JSON.stringify(n) });
          seen.add(n.id);
        }
        if (seen.size > 1000) for (const old of [...seen].slice(0, seen.size - 500)) seen.delete(old);
        if (!news.length && Date.now() - lastBeat >= 20_000) {
          await stream.writeSSE({ event: "ping", data: "" });
          lastBeat = Date.now();
        }
      }
      unsubscribe?.();
    });
  });

  // ---------------------------------------------------------------- casi di test dalle correzioni
  /**
   * Casi del set "Risposte" nati dalle correzioni confermate, nel formato di evals/suite.json. Solo owner e
   * admin: domanda e testo della correzione possono riguardare contenuti riservati.
   */
  v1.get("/eval-cases", async (c) => {
    const { orgId, userId } = c.get("principal");
    const out = await withOrg(db, orgId, async (tx) => {
      const [u] = await tx.select({ role: schema.appUser.role }).from(schema.appUser).where(eq(schema.appUser.id, userId));
      if (u?.role !== "owner" && u?.role !== "admin") return null;
      return listAnswerTestCases(tx);
    });
    if (!out) throw new HTTPException(403, { message: "solo owner e admin" });
    return c.json({
      answers: out.map((t) => ({ id: `correzione-${t.correctionId ?? t.id}`, question: t.question, reference: t.reference, conceptId: t.conceptId, createdAt: t.createdAt })),
    });
  });
}
