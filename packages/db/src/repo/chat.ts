import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { currentOrgId, type Tx } from "../client.ts";
import { chatMessage, conversation, effectiveRead } from "../schema.ts";

/**
 * Conversazioni in chat. Ogni conversazione appartiene a un utente: tutte le funzioni filtrano su user_id,
 * quindi un altro utente della stessa organizzazione non la vede (risponde come se non esistesse).
 */

export const REVOKED_ANSWER = "Risposta non più disponibile: cita documenti a cui non hai più accesso.";

export async function createConversation(tx: Tx, input: { userId: string; title?: string; spaceIds?: readonly string[] }) {
  const [row] = await tx
    .insert(conversation)
    .values({ orgId: await currentOrgId(tx), userId: input.userId, title: input.title?.trim() || "Nuova conversazione", spaceIds: [...(input.spaceIds ?? [])] })
    .returning();
  return row!;
}

export async function listConversations(tx: Tx, userId: string, options: { limit?: number } = {}) {
  return tx
    .select({ id: conversation.id, title: conversation.title, spaceIds: conversation.spaceIds, createdAt: conversation.createdAt, updatedAt: conversation.updatedAt })
    .from(conversation)
    .where(eq(conversation.userId, userId))
    .orderBy(desc(conversation.updatedAt))
    .limit(Math.min(options.limit ?? 50, 200));
}

export async function getOwnConversation(tx: Tx, userId: string, conversationId: string) {
  const [c] = await tx
    .select()
    .from(conversation)
    .where(and(eq(conversation.id, conversationId), eq(conversation.userId, userId)));
  return c ?? null;
}

export interface StoredCitation {
  documentId: string;
  [key: string]: unknown;
}

/**
 * Messaggi di una conversazione dell'utente. Le risposte che citano documenti che l'utente non può più
 * leggere (permessi cambiati dopo la risposta) non vengono mostrate: il testo deriva da quei documenti.
 */
export async function listMessages(tx: Tx, userId: string, conversationId: string) {
  const c = await getOwnConversation(tx, userId, conversationId);
  if (!c) return null;
  const rows = await tx.select().from(chatMessage).where(eq(chatMessage.conversationId, c.id)).orderBy(asc(chatMessage.createdAt), asc(chatMessage.role));
  const docIds = [...new Set(rows.flatMap((m) => (m.citations as StoredCitation[]).map((ci) => ci.documentId)))];
  const readable = new Set(
    docIds.length
      ? (
          await tx
            .select({ id: effectiveRead.documentId })
            .from(effectiveRead)
            .where(and(eq(effectiveRead.userId, userId), inArray(effectiveRead.documentId, docIds)))
        ).map((r) => r.id)
      : [],
  );
  return {
    conversation: c,
    messages: rows.map((m) => {
      const revoked = (m.citations as StoredCitation[]).some((ci) => !readable.has(ci.documentId));
      return revoked ? { ...m, content: REVOKED_ANSWER, citations: [], conceptIds: [], revoked: true } : { ...m, revoked: false };
    }),
  };
}

export async function renameConversation(tx: Tx, userId: string, conversationId: string, title: string) {
  const rows = await tx
    .update(conversation)
    .set({ title: title.trim() })
    .where(and(eq(conversation.id, conversationId), eq(conversation.userId, userId)))
    .returning({ id: conversation.id });
  return rows.length > 0;
}

export async function deleteConversation(tx: Tx, userId: string, conversationId: string) {
  const rows = await tx
    .delete(conversation)
    .where(and(eq(conversation.id, conversationId), eq(conversation.userId, userId)))
    .returning({ id: conversation.id });
  return rows.length > 0;
}

export interface NewChatMessage {
  role: "user" | "assistant";
  content: string;
  searchQuery?: string | null;
  found?: boolean | null;
  citations?: unknown[];
  conceptIds?: readonly string[];
  routing?: Record<string, unknown> | null;
  model?: string | null;
}

export async function addMessages(tx: Tx, conversationId: string, messages: readonly NewChatMessage[]) {
  const orgId = await currentOrgId(tx);
  // ordine stabile: le righe della stessa transazione hanno lo stesso now(), si separano di un millisecondo
  const base = Date.now();
  const rows = await tx
    .insert(chatMessage)
    .values(
      messages.map((m, i) => ({
        orgId,
        conversationId,
        role: m.role,
        content: m.content,
        searchQuery: m.searchQuery ?? null,
        found: m.found ?? null,
        citations: m.citations ?? [],
        conceptIds: [...(m.conceptIds ?? [])],
        routing: m.routing ?? null,
        model: m.model ?? null,
        createdAt: new Date(base + i),
      })),
    )
    .returning();
  await tx.update(conversation).set({ updatedAt: new Date() }).where(eq(conversation.id, conversationId));
  return rows;
}

/** Messaggio di una conversazione dell'utente, con la domanda che l'ha preceduto (per le risposte). */
export async function getOwnMessage(tx: Tx, userId: string, messageId: string) {
  const [m] = await tx
    .select({ message: chatMessage, conversationUserId: conversation.userId })
    .from(chatMessage)
    .innerJoin(conversation, eq(conversation.id, chatMessage.conversationId))
    .where(eq(chatMessage.id, messageId));
  if (!m || m.conversationUserId !== userId) return null;
  let question: string | null = null;
  if (m.message.role === "assistant") {
    const prev = await tx
      .select({ content: chatMessage.content, createdAt: chatMessage.createdAt })
      .from(chatMessage)
      .where(and(eq(chatMessage.conversationId, m.message.conversationId), eq(chatMessage.role, "user")))
      .orderBy(desc(chatMessage.createdAt));
    question = prev.find((p) => p.createdAt <= m.message.createdAt)?.content ?? null;
  }
  return { ...m.message, question };
}

export async function setMessageFeedback(tx: Tx, userId: string, messageId: string, feedback: "up" | "down" | null, note?: string | null) {
  const m = await getOwnMessage(tx, userId, messageId);
  if (!m || m.role !== "assistant") return false;
  await tx.update(chatMessage).set({ feedback, feedbackNote: note ?? null }).where(eq(chatMessage.id, messageId));
  return true;
}
