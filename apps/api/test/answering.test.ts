import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { fakeAnsweringResponder, fakeDecider } from "@sb/answering";
import { createConcept, createDb, refreshEffectiveRead, schema, withOrg } from "@sb/db";
import { FakeAdapter, hashedEmbedding, loadModelConfig, ModelGateway } from "@sb/models";
import { createApp, devHeaderAuth } from "../src/app.ts";

const { db, pool } = createDb(inject("appUrl"));
afterAll(() => pool.end());

const DIMS = 16;
const gateway = new ModelGateway({
  adapters: [new FakeAdapter({ respond: fakeAnsweringResponder, decide: fakeDecider })],
  routes: loadModelConfig({ MODELS_FAKE: "1" }).routes,
  embeddingDimensions: DIMS,
});
const app = createApp({ db, authenticate: devHeaderAuth, gateway });
const noModels = createApp({ db, authenticate: devHeaderAuth });

const ids: Record<string, string> = { org: randomUUID() };
const RECESSO = "Il recesso dal contratto va comunicato con 60 giorni di preavviso tramite PEC.";

beforeAll(async () => {
  const orgId = ids.org!;
  await withOrg(db, orgId, async (tx) => {
    await tx.insert(schema.organization).values({ id: orgId, name: "Ricerca", slug: `ricerca-${orgId}` });
    const user = async (name: string) =>
      (await tx.insert(schema.appUser).values({ orgId, email: `${name}@x.it`, displayName: name }).returning())[0]!.id;
    ids.writer = await user("autore");
    ids.reader = await user("lettore");
    ids.outsider = await user("esterno");
    const [s] = await tx.insert(schema.space).values({ orgId, name: "Legale", slug: "legale" }).returning();
    ids.space = s!.id;
    await tx.insert(schema.aclEntry).values([
      { orgId, principalType: "user", userId: ids.writer, resourceType: "space", spaceId: s!.id, permission: "write" },
      { orgId, principalType: "user", userId: ids.reader, resourceType: "space", spaceId: s!.id, permission: "read" },
    ]);
    const [d] = await tx
      .insert(schema.document)
      .values({ orgId, spaceId: s!.id, name: "contratto.md", mimeType: "text/markdown", sizeBytes: 10, contentHash: "sha256:a", storageKey: "k", status: "ready" })
      .returning();
    ids.doc = d!.id;
    const [c] = await tx
      .insert(schema.chunk)
      .values({
        orgId,
        documentId: d!.id,
        ordinal: 0,
        headingPath: ["Recesso"],
        content: RECESSO,
        locator: { start: 0, end: RECESSO.length },
        contentHash: "h",
        embedding: hashedEmbedding(RECESSO, DIMS),
        embeddingModel: "fake:fake-embedding",
      })
      .returning();
    await refreshEffectiveRead(tx);
    const concept = await createConcept(tx, {
      spaceId: s!.id,
      path: "recesso.md",
      generatedBy: "second-brain/0.2.0",
      body: "Il recesso dal contratto richiede 90 giorni di preavviso. [^r1]",
      frontmatter: { type: "Processo", title: "Recesso", sources: [{ id: "r1", resource: `doc://${d!.id}` }] },
      sources: [{ sourceKey: "r1", documentId: d!.id, locator: c!.locator }],
    });
    ids.concept = concept.id;
    // una citazione in revisione da decidere
    await tx.insert(schema.claimCheck).values({
      orgId,
      conceptId: concept.id,
      conceptVersion: 1,
      claimIndex: 0,
      claim: "Il recesso dal contratto richiede 90 giorni di preavviso.",
      sourceKey: "r1",
      outcome: "in_review",
      reason: "discordant",
      checkedBy: "test",
    });
  });
});

const as = (user: string, path: string, init: RequestInit = {}, target = app) =>
  target.request(path, { ...init, headers: { "x-sb-org": ids.org!, "x-sb-user": user, "content-type": "application/json", ...init.headers } });

describe("API ricerca e risposte", () => {
  it("GET /v1/search: passaggi e concept filtrati per permessi", async () => {
    const res = await as(ids.reader!, "/v1/search?q=preavviso%20recesso");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { passages: Array<{ documentName: string; path: string[] }>; concepts: Array<{ id: string; verified: boolean }> };
    expect(body.passages[0]).toMatchObject({ documentName: "contratto.md", path: ["Legale"] });
    expect(body.concepts[0]).toMatchObject({ id: ids.concept, verified: false });

    const denied = (await (await as(ids.outsider!, "/v1/search?q=preavviso%20recesso")).json()) as { passages: unknown[]; concepts: unknown[] };
    expect(denied).toMatchObject({ passages: [], concepts: [] });
    expect((await as(ids.reader!, "/v1/search?q=x")).status).toBe(400);
  });

  it("POST /v1/ask: risposta con citazioni; senza accesso, nessuna risposta", async () => {
    const res = await as(ids.reader!, "/v1/ask", { method: "POST", body: JSON.stringify({ question: "Con quanti giorni di preavviso va comunicato il recesso dal contratto?" }) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { found: boolean; answer: string; citations: Array<{ documentId: string }>; routing: { tier: string } };
    expect(body.found).toBe(true);
    expect(body.answer).toContain("60 giorni");
    expect(body.citations[0]!.documentId).toBe(ids.doc);
    expect(body.routing.tier).toBe("fast");

    const denied = (await (await as(ids.outsider!, "/v1/ask", { method: "POST", body: JSON.stringify({ question: "Con quanti giorni di preavviso va comunicato il recesso?" }) })).json()) as { found: boolean };
    expect(denied.found).toBe(false);
    expect((await as(ids.reader!, "/v1/ask", { method: "POST", body: JSON.stringify({ q: 1 }) })).status).toBe(400);
  });

  it("senza modelli configurati ricerca e risposte rispondono 503", async () => {
    expect((await as(ids.reader!, "/v1/search?q=recesso", {}, noModels)).status).toBe(503);
  });
});

describe("API revisione", () => {
  it("coda e decisione solo per chi ha write; esiti visibili sul concept", async () => {
    const queue = (await (await as(ids.writer!, "/v1/reviews")).json()) as { items: Array<{ id: string; conceptId: string }> };
    expect(queue.items).toHaveLength(1);
    expect(((await (await as(ids.reader!, "/v1/reviews")).json()) as { items: unknown[] }).items).toEqual([]);

    const claimId = queue.items[0]!.id;
    expect((await as(ids.reader!, `/v1/reviews/${claimId}`, { method: "POST", body: JSON.stringify({ decision: "approve" }) })).status).toBe(403);
    expect((await as(ids.outsider!, `/v1/reviews/${claimId}`, { method: "POST", body: JSON.stringify({ decision: "approve" }) })).status).toBe(404);
    const ok = await as(ids.writer!, `/v1/reviews/${claimId}`, { method: "POST", body: JSON.stringify({ decision: "reject", note: "il contratto dice 60" }) });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ outcome: "rejected", concept: { verified: false } });
    expect((await as(ids.writer!, `/v1/reviews/${claimId}`, { method: "POST", body: JSON.stringify({ decision: "approve" }) })).status).toBe(409);

    const checks = (await (await as(ids.reader!, `/v1/concepts/${ids.concept}/checks`)).json()) as { checks: Array<{ outcome: string; reviewedBy: string }> };
    expect(checks.checks).toEqual([expect.objectContaining({ outcome: "rejected", reviewedBy: ids.writer })]);
    expect((await as(ids.outsider!, `/v1/concepts/${ids.concept}/checks`)).status).toBe(404);
  });
});
