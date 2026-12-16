import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { fakeAnsweringResponder, fakeDecider } from "@sb/answering";
import { createConcept, createDb, notify, refreshEffectiveRead, scanStaleConcepts, schema, withOrg } from "@sb/db";
import { FakeAdapter, hashedEmbedding, loadModelConfig, ModelGateway } from "@sb/models";
import { eq } from "drizzle-orm";
import { createApp, devHeaderAuth } from "../src/app.ts";
import { NotificationHub } from "../src/realtime.ts";

const { db, pool } = createDb(inject("appUrl"));
const hub = new NotificationHub(inject("appUrl"));
afterAll(async () => {
  await hub.close();
  await pool.end();
});

const DIMS = 16;
const gateway = new ModelGateway({
  adapters: [new FakeAdapter({ respond: fakeAnsweringResponder, decide: fakeDecider })],
  routes: loadModelConfig({ MODELS_FAKE: "1" }).routes,
  embeddingDimensions: DIMS,
});
const verified: string[] = [];
const queue = {
  indexDocument: async () => undefined,
  verifyConcept: async (job: { conceptId: string }) => {
    verified.push(job.conceptId);
  },
};
const app = createApp({ db, authenticate: devHeaderAuth, gateway, queue, hub, ssePollMs: 200 });

const ids: Record<string, string> = { org: randomUUID() };
let addNewDoc: () => Promise<void> = async () => undefined;
const RECESSO = "Il recesso dal contratto va comunicato con 60 giorni di preavviso tramite PEC.";
const RECESSO_2026 = "Dal 2026 il recesso dal contratto va comunicato con 30 giorni di preavviso tramite PEC.";
const SEGRETO = "Il compenso del direttore generale è di 300.000 euro annui.";

beforeAll(async () => {
  await hub.start();
  const orgId = ids.org!;
  await withOrg(db, orgId, async (tx) => {
    await tx.insert(schema.organization).values({ id: orgId, name: "Uso", slug: `uso-${orgId}` });
    const user = async (name: string, role: "member" | "admin" = "member") =>
      (await tx.insert(schema.appUser).values({ orgId, email: `${name}@x.it`, displayName: name, role }).returning())[0]!.id;
    ids.writer = await user("autrice");
    ids.writer2 = await user("responsabile");
    ids.reader = await user("lettore");
    ids.outsider = await user("esterno");
    ids.admin = await user("amministratrice", "admin");
    const [s] = await tx.insert(schema.space).values({ orgId, name: "Legale", slug: "legale" }).returning();
    ids.space = s!.id;
    await tx.insert(schema.aclEntry).values([
      { orgId, principalType: "user", userId: ids.writer, resourceType: "space", spaceId: s!.id, permission: "write" },
      { orgId, principalType: "user", userId: ids.writer2, resourceType: "space", spaceId: s!.id, permission: "write" },
      { orgId, principalType: "user", userId: ids.reader, resourceType: "space", spaceId: s!.id, permission: "read" },
    ]);
    const doc = async (name: string, content: string, heading: string) => {
      const [d] = await tx
        .insert(schema.document)
        .values({ orgId, spaceId: s!.id, name, mimeType: "text/markdown", sizeBytes: 10, contentHash: `sha256:${name}`, storageKey: name, status: "ready" })
        .returning();
      const [c] = await tx
        .insert(schema.chunk)
        .values({
          orgId,
          documentId: d!.id,
          ordinal: 0,
          headingPath: [heading],
          content,
          locator: { start: 0, end: content.length },
          contentHash: `h-${name}`,
          embedding: hashedEmbedding(content, DIMS),
          embeddingModel: "fake:fake-embedding",
        })
        .returning();
      return { d: d!, c: c! };
    };
    const contratto = await doc("contratto.md", RECESSO, "Recesso");
    const segreto = await doc("compensi.md", SEGRETO, "Compensi");
    ids.doc = contratto.d.id;
    // il documento più recente arriva più tardi, nel test delle correzioni
    addNewDoc = async () => {
      await withOrg(db, orgId, async (tx2) => {
        const [d] = await tx2
          .insert(schema.document)
          .values({ orgId, spaceId: s!.id, name: "contratto-2026.md", mimeType: "text/markdown", sizeBytes: 10, contentHash: "sha256:nuovo", storageKey: "nuovo", status: "ready" })
          .returning();
        await tx2.insert(schema.chunk).values({
          orgId,
          documentId: d!.id,
          ordinal: 0,
          headingPath: ["Recesso"],
          content: RECESSO_2026,
          locator: { start: 0, end: RECESSO_2026.length },
          contentHash: "h-nuovo",
          embedding: hashedEmbedding(RECESSO_2026, DIMS),
          embeddingModel: "fake:fake-embedding",
        });
        await refreshEffectiveRead(tx2);
        ids.newDoc = d!.id;
      });
    };
    ids.secretDoc = segreto.d.id;
    // il lettore non legge i compensi
    await tx.insert(schema.aclEntry).values({ orgId, principalType: "user", userId: ids.reader, resourceType: "document", documentId: segreto.d.id, permission: "read", effect: "deny" });
    await refreshEffectiveRead(tx);
    const concept = (path: string, title: string, body: string, d: { d: { id: string }; c: { locator: object } }, extra: object = {}) =>
      createConcept(tx, {
        spaceId: s!.id,
        path,
        generatedBy: "second-brain/0.2.0",
        body,
        frontmatter: { type: "Processo", title, sources: [{ id: "r1", resource: `doc://${d.d.id}` }], ...extra },
        sources: [{ sourceKey: "r1", documentId: d.d.id, locator: d.c.locator }],
      });
    ids.concept = (await concept("recesso.md", "Recesso", `${RECESSO} [^r1]\n\n[^r1]: contratto.md, «Recesso»`, contratto)).id;
    ids.secretConcept = (await concept("compensi.md", "Compensi dirigenti", `${SEGRETO} [^r1]\n\n[^r1]: compensi.md`, segreto)).id;
    ids.staleConcept = (await concept("rinnovo.md", "Rinnovo", `${RECESSO} [^r1]`, contratto, { stale_after: "2026-01-31" })).id;
  });
});

const as = (user: string, path: string, init: RequestInit = {}) =>
  app.request(path, { ...init, headers: { "x-sb-org": ids.org!, "x-sb-user": user, "content-type": "application/json", ...init.headers } });
const post = (user: string, path: string, body: unknown) => as(user, path, { method: "POST", body: JSON.stringify(body) });
const json = async <T = Record<string, unknown>>(res: Response | Promise<Response>) => (await (await res).json()) as T;
const notificationsOf = async (user: string) =>
  (await json<{ notifications: Array<{ kind: string; title: string; resourceId: string }>; unread: number }>(as(user, "/v1/notifications")));

describe("chat", () => {
  it("conversazione privata, risposta citata, domanda di seguito riscritta dal contesto, valutazione", async () => {
    const created = await json<{ conversation: { id: string } }>(post(ids.writer!, "/v1/conversations", {}));
    const convId = created.conversation.id;
    ids.conversation = convId;
    const turn = await post(ids.writer!, `/v1/conversations/${convId}/messages`, { content: "Con quanti giorni di preavviso va comunicato il recesso dal contratto?" });
    expect(turn.status).toBe(201);
    const t1 = await json<{ answer: { id: string; content: string; found: boolean; citations: Array<{ documentId: string }>; concepts: Array<{ id: string }> } }>(turn);
    expect(t1.answer.found).toBe(true);
    expect(t1.answer.content).toContain("60 giorni");
    expect(t1.answer.concepts.map((c) => c.id)).toContain(ids.concept);
    ids.answer = t1.answer.id;

    const t2 = await json<{ answer: { searchQuery: string } }>(post(ids.writer!, `/v1/conversations/${convId}/messages`, { content: "E con quale canale?" }));
    expect(t2.answer.searchQuery).toContain("recesso");

    const conv = await json<{ conversation: { title: string }; messages: Array<{ role: string }> }>(as(ids.writer!, `/v1/conversations/${convId}`));
    expect(conv.messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(conv.conversation.title).toContain("preavviso");
    expect((await as(ids.reader!, `/v1/conversations/${convId}`)).status).toBe(404);
    expect((await json<{ conversations: unknown[] }>(as(ids.reader!, "/v1/conversations"))).conversations).toEqual([]);

    expect((await post(ids.writer!, `/v1/messages/${ids.answer}/feedback`, { rating: "down", note: "è cambiato" })).status).toBe(200);
    expect((await post(ids.reader!, `/v1/messages/${ids.answer}/feedback`, { rating: "up" })).status).toBe(404);
  });

  it("una risposta che cita documenti non più leggibili non si mostra più", async () => {
    const conv = await json<{ conversation: { id: string } }>(post(ids.reader!, "/v1/conversations", {}));
    await post(ids.reader!, `/v1/conversations/${conv.conversation.id}/messages`, { content: "Con quanti giorni di preavviso va comunicato il recesso dal contratto?" });
    await withOrg(db, ids.org!, async (tx) => {
      await tx.insert(schema.aclEntry).values({ orgId: ids.org!, principalType: "user", userId: ids.reader!, resourceType: "document", documentId: ids.doc!, permission: "read", effect: "deny" });
      await refreshEffectiveRead(tx);
    });
    const after = await json<{ messages: Array<{ role: string; revoked: boolean; content: string; citations: unknown[] }> }>(as(ids.reader!, `/v1/conversations/${conv.conversation.id}`));
    const answer = after.messages.find((m) => m.role === "assistant")!;
    expect(answer).toMatchObject({ revoked: true, citations: [] });
    expect(answer.content).not.toContain("60");
    await withOrg(db, ids.org!, async (tx) => {
      await tx.delete(schema.aclEntry).where(eq(schema.aclEntry.documentId, ids.doc!));
      await refreshEffectiveRead(tx);
    });
  });
});

describe("space seguiti e notifiche", () => {
  it("si segue solo uno space leggibile", async () => {
    expect((await as(ids.reader!, `/v1/spaces/${ids.space}/follow`, { method: "PUT" })).status).toBe(200);
    expect((await as(ids.outsider!, `/v1/spaces/${ids.space}/follow`, { method: "PUT" })).status).toBe(404);
    const spaces = await json<{ spaces: Array<{ id: string; following: boolean; canWrite: boolean }> }>(as(ids.reader!, "/v1/spaces"));
    expect(spaces.spaces).toEqual([expect.objectContaining({ id: ids.space, following: true, canWrite: false })]);
    expect((await json<{ spaces: unknown[] }>(as(ids.outsider!, "/v1/spaces"))).spaces).toEqual([]);
  });

  it("le modifiche di un concept riservato non arrivano a chi non lo vede", async () => {
    const res = await as(ids.writer!, `/v1/concepts/${ids.secretConcept}`, {
      method: "PUT",
      body: JSON.stringify({ expectedVersion: 1, body: `${SEGRETO} [^r1]`, changeNote: "riformulato" }),
    });
    expect(res.status).toBe(200);
    const n = await notificationsOf(ids.reader!);
    expect(n.notifications.some((x) => x.resourceId === ids.secretConcept)).toBe(false);
    const log = await (await as(ids.reader!, `/v1/spaces/${ids.space}/log?format=md`)).text();
    expect(log).not.toContain("compensi.md");
    expect(await (await as(ids.writer!, `/v1/spaces/${ids.space}/log?format=md`)).text()).toContain("compensi.md");
  });
});

describe("correzioni dalla chat", () => {
  it("nota che contraddice un documento valido: revisione con le due versioni, approvazione di un altro responsabile", async () => {
    const res = await post(ids.writer!, "/v1/corrections", {
      messageId: ids.answer,
      comment: "Il recesso dal contratto ora va comunicato con 45 giorni di preavviso.",
      source: { type: "note" },
    });
    expect(res.status).toBe(201);
    const { correction } = await json<{ correction: { id: string; publishPath: string; conflicts: Array<{ sourceKeys: string[] }>; diff: Array<{ op: string; text: string }>; body: string } }>(res);
    expect(correction.publishPath).toBe("review");
    expect(correction.conflicts[0]!.sourceKeys).toEqual(["r1"]);
    expect(correction.diff.some((l) => l.op === "add" && l.text.includes("45 giorni"))).toBe(true);
    expect(correction.body).toMatch(/\[\^nota-\d{8}\]: Nota di autrice/);

    const submitted = await json<{ status: string; reviewers: number }>(post(ids.writer!, `/v1/corrections/${correction.id}/submit`, {}));
    expect(submitted).toMatchObject({ status: "in_review", reviewers: 2 });
    const queueFor = async (u: string) => (await json<{ corrections: Array<{ id: string }> }>(as(u, "/v1/corrections?scope=review"))).corrections.map((x) => x.id);
    expect(await queueFor(ids.writer2!)).toContain(correction.id);
    expect(await queueFor(ids.reader!)).toEqual([]);
    expect((await notificationsOf(ids.writer2!)).notifications.map((x) => x.kind)).toContain("correction.review_requested");

    const detail = await json<{ correction: { currentBody: string; body: string; canDecide: boolean } }>(as(ids.writer2!, `/v1/corrections/${correction.id}`));
    expect(detail.correction.currentBody).toContain("60 giorni");
    expect(detail.correction.body).toContain("45 giorni");
    expect((await as(ids.reader!, `/v1/corrections/${correction.id}`)).status).toBe(404);

    expect((await post(ids.writer!, `/v1/corrections/${correction.id}/decision`, { decision: "approve" })).status).toBe(403);
    expect((await post(ids.reader!, `/v1/corrections/${correction.id}/decision`, { decision: "approve" })).status).toBe(404);
    const approved = await json<{ status: string; version: number }>(post(ids.writer2!, `/v1/corrections/${correction.id}/decision`, { decision: "approve", note: "confermato con l'ufficio legale" }));
    expect(approved).toMatchObject({ status: "published", version: 2 });
    expect(verified).toContain(ids.concept);

    const concept = await json<{ concept: { currentVersion: number; humanEdited: boolean; body: string; sources: Array<{ kind: string }>; frontmatter: { generated: { by: string } } } }>(as(ids.reader!, `/v1/concepts/${ids.concept}`));
    expect(concept.concept).toMatchObject({ currentVersion: 2, humanEdited: true });
    expect(concept.concept.frontmatter.generated.by).toBe(`human:${ids.writer}`);
    expect(concept.concept.sources.map((s) => s.kind).sort()).toEqual(["document", "note"]);

    // chi segue lo space riceve la notifica; chi ha proposto riceve l'esito
    expect((await notificationsOf(ids.reader!)).notifications.map((x) => x.kind)).toContain("concept.corrected");
    expect((await notificationsOf(ids.writer!)).notifications.map((x) => x.kind)).toContain("correction.published");
    // la correzione diventa un caso di test sulle risposte
    expect((await as(ids.writer!, "/v1/eval-cases")).status).toBe(403);
    const cases = await json<{ answers: Array<{ question: string; reference: string }> }>(as(ids.admin!, "/v1/eval-cases"));
    expect(cases.answers[0]).toMatchObject({ question: "Con quanti giorni di preavviso va comunicato il recesso dal contratto?", reference: expect.stringContaining("45 giorni") });
    expect(await (await as(ids.reader!, `/v1/spaces/${ids.space}/log?format=md`)).text()).toContain("corretto [recesso.md]");
  });

  it("documento più recente come fonte: chi ha write pubblica subito; una seconda proposta sulla stessa versione va in conflitto", async () => {
    await addNewDoc();
    const propose = () =>
      json<{ correction: { id: string; publishPath: string; body: string } }>(
        post(ids.writer!, "/v1/corrections", {
          conceptId: ids.concept,
          comment: "Dal 2026 il preavviso per il recesso dal contratto è di 30 giorni.",
          source: { type: "document", documentId: ids.newDoc },
        }),
      );
    const a = await propose();
    const b = await propose();
    expect(a.correction.publishPath).toBe("direct");
    expect(a.correction.body).toContain("30 giorni");
    expect(a.correction.body).toMatch(/\[\^[0-9a-f]{8}-c0\]: contratto-2026\.md/);
    expect(await json(post(ids.writer!, `/v1/corrections/${a.correction.id}/submit`, {}))).toMatchObject({ status: "published", version: 3 });
    const conflict = await post(ids.writer!, `/v1/corrections/${b.correction.id}/submit`, {});
    expect(conflict.status).toBe(409);
    const mine = await json<{ corrections: Array<{ id: string; status: string }> }>(as(ids.writer!, "/v1/corrections"));
    expect(mine.corrections.find((x) => x.id === b.correction.id)!.status).toBe("superseded");
  });

  it("chi ha solo read manda la proposta in revisione e la può ritirare; fonti non leggibili o non pertinenti sono rifiutate", async () => {
    const r = await json<{ correction: { id: string; publishPath: string } }>(
      post(ids.reader!, "/v1/corrections", { conceptId: ids.concept, comment: "Il preavviso del recesso dal contratto è di 15 giorni.", source: { type: "note" } }),
    );
    expect(r.correction.publishPath).toBe("review");
    expect(await json(post(ids.reader!, `/v1/corrections/${r.correction.id}/submit`, {}))).toMatchObject({ status: "in_review" });
    expect(await json(post(ids.reader!, `/v1/corrections/${r.correction.id}/decision`, { decision: "reject" }))).toMatchObject({ status: "rejected" });

    const secret = await post(ids.reader!, "/v1/corrections", { conceptId: ids.concept, comment: "Il preavviso del recesso è cambiato.", source: { type: "document", documentId: ids.secretDoc } });
    expect(secret.status).toBe(404);
    const hidden = await post(ids.reader!, "/v1/corrections", { conceptId: ids.secretConcept, comment: "Il compenso è cambiato.", source: { type: "note" } });
    expect(hidden.status).toBe(404);
    const offTopic = await post(ids.writer!, "/v1/corrections", { conceptId: ids.concept, comment: "Le ferie estive durano tre settimane.", source: { type: "document", documentId: ids.newDoc } });
    expect(offTopic.status).toBe(422);
    const superseded = await post(ids.writer!, "/v1/corrections", { conceptId: ids.concept, comment: "Il preavviso del recesso è cambiato.", source: { type: "superseded", documentId: ids.secretDoc } });
    expect(superseded.status).toBe(409);
  });
});

describe("versioni e modifica manuale", () => {
  it("controllo ottimistico di versione, note solo verso fonti esistenti, storico e differenze", async () => {
    const stale = await as(ids.writer2!, `/v1/concepts/${ids.concept}`, { method: "PUT", body: JSON.stringify({ expectedVersion: 1, body: "Testo [^r1]" }) });
    expect(stale.status).toBe(409);
    expect((await as(ids.reader!, `/v1/concepts/${ids.concept}`, { method: "PUT", body: JSON.stringify({ expectedVersion: 3, body: "Testo [^r1]" }) })).status).toBe(403);
    expect((await as(ids.writer2!, `/v1/concepts/${ids.concept}`, { method: "PUT", body: JSON.stringify({ expectedVersion: 3, body: "Testo [^x9]" }) })).status).toBe(400);
    const current = await json<{ concept: { body: string } }>(as(ids.writer2!, `/v1/concepts/${ids.concept}`));
    const ok = await as(ids.writer2!, `/v1/concepts/${ids.concept}`, {
      method: "PUT",
      body: JSON.stringify({ expectedVersion: 3, body: `## Recesso\n\n${current.concept.body}`, changeNote: "titolo di sezione" }),
    });
    expect(await ok.json()).toMatchObject({ status: "done", version: 4 });

    const versions = await json<{ versions: Array<{ version: number; generatedBy: string }> }>(as(ids.reader!, `/v1/concepts/${ids.concept}/versions`));
    expect(versions.versions.map((v) => v.version)).toEqual([4, 3, 2, 1]);
    const diff = await json<{ from: number; to: number; diff: Array<{ op: string; text: string }> }>(as(ids.reader!, `/v1/concepts/${ids.concept}/diff`));
    expect(diff).toMatchObject({ from: 3, to: 4 });
    expect(diff.diff.filter((l) => l.op === "add").map((l) => l.text)).toContain("## Recesso");
    expect((await as(ids.outsider!, `/v1/concepts/${ids.concept}/versions`)).status).toBe(404);
  });
});

describe("revisione periodica dei concept scaduti", () => {
  it("la scansione avvisa i responsabili una volta; riconferma e deprecazione", async () => {
    const scan = await withOrg(db, ids.org!, (tx) => scanStaleConcepts(tx));
    expect(scan.marked.map((m) => m.id)).toEqual([ids.staleConcept]);
    expect((await withOrg(db, ids.org!, (tx) => scanStaleConcepts(tx))).marked).toEqual([]);
    expect((await notificationsOf(ids.writer!)).notifications.filter((n) => n.kind === "concept.stale")).toHaveLength(1);
    expect((await notificationsOf(ids.reader!)).notifications.some((n) => n.kind === "concept.stale")).toBe(false);

    const list = await json<{ concepts: Array<{ id: string; staleAfter: string }> }>(as(ids.writer!, "/v1/stale"));
    expect(list.concepts).toEqual([expect.objectContaining({ id: ids.staleConcept, staleAfter: "2026-01-31" })]);
    expect((await json<{ concepts: unknown[] }>(as(ids.reader!, "/v1/stale"))).concepts).toEqual([]);

    expect((await post(ids.reader!, `/v1/concepts/${ids.staleConcept}/confirm`, { expectedVersion: 1 })).status).toBe(403);
    expect(await json(post(ids.writer!, `/v1/concepts/${ids.staleConcept}/confirm`, { expectedVersion: 1, days: 90 }))).toMatchObject({ status: "done", version: 1 });
    expect((await json<{ concepts: unknown[] }>(as(ids.writer!, "/v1/stale"))).concepts).toEqual([]);
    const c = await json<{ concept: { frontmatter: { stale_after: string }; staleSince: null } }>(as(ids.writer!, `/v1/concepts/${ids.staleConcept}`));
    expect(Date.parse(c.concept.frontmatter.stale_after)).toBeGreaterThan(Date.now());

    expect(await json(post(ids.writer!, `/v1/concepts/${ids.staleConcept}/deprecate`, { expectedVersion: 1, supersededBy: "recesso.md" }))).toMatchObject({ status: "done" });
    expect((await notificationsOf(ids.reader!)).notifications.map((n) => n.kind)).toContain("concept.deprecated");
  });

  it("notifiche: non lette e lettura", async () => {
    const before = await notificationsOf(ids.reader!);
    expect(before.unread).toBeGreaterThan(0);
    await post(ids.reader!, "/v1/notifications/read", {});
    expect((await notificationsOf(ids.reader!)).unread).toBe(0);
  });
});

describe("tempo reale", () => {
  it("lo stream SSE riceve una nuova notifica appena creata", async () => {
    const res = await as(ids.reader!, "/v1/events");
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const readUntil = async (needle: string) => {
      const deadline = Date.now() + 5_000;
      while (!buf.includes(needle)) {
        if (Date.now() > deadline) throw new Error(`timeout in attesa di ${needle}: ${buf}`);
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value);
      }
    };
    await readUntil("event: unread");
    await withOrg(db, ids.org!, (tx) => notify(tx, [ids.reader!], { kind: "test", title: "ciao in tempo reale" }));
    await readUntil("ciao in tempo reale");
    expect(buf).toContain("event: notification");
    await reader.cancel();
  });
});

describe("server MCP", () => {
  const rpc = (user: string, method: string, params: unknown = {}) =>
    app.request("/mcp", {
      method: "POST",
      headers: { "x-sb-org": ids.org!, "x-sb-user": user, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });

  it("strumenti in sola lettura con i permessi di chi chiama", async () => {
    const init = await json<{ result: { serverInfo: { name: string } } }>(
      rpc(ids.reader!, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }),
    );
    expect(init.result.serverInfo.name).toBe("second-brain");
    const tools = await json<{ result: { tools: Array<{ name: string }> } }>(rpc(ids.reader!, "tools/list"));
    expect(tools.result.tools.map((t) => t.name).sort()).toEqual(["ask", "list_concepts", "list_spaces", "read_concept", "read_index", "read_log", "search"]);

    const call = (user: string, name: string, args: unknown) => json<{ result: { content: Array<{ text: string }>; isError?: boolean } }>(rpc(user, "tools/call", { name, arguments: args }));
    const concept = await call(ids.reader!, "read_concept", { conceptId: ids.concept });
    expect(concept.result.content[0]!.text).toMatch(/^---\ntype: Processo/);
    expect((await call(ids.reader!, "read_concept", { conceptId: ids.secretConcept })).result.isError).toBe(true);
    const list = await call(ids.reader!, "list_concepts", {});
    expect(list.result.content[0]!.text).not.toContain("compensi");
    const answer = JSON.parse((await call(ids.reader!, "ask", { question: "Con quanti giorni di preavviso va comunicato il recesso dal contratto?" })).result.content[0]!.text) as { found: boolean; citations: unknown[] };
    expect(answer.found).toBe(true);
    expect((await rpc(randomUUID(), "tools/list")).status).toBe(401);
  });
});
