import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ask, fakeAnsweringResponder, fakeDecider, hybridSearch, verifyConcept } from "@sb/answering";
import {
  createConcept,
  listClaimChecks,
  listReviewQueue,
  refreshEffectiveRead,
  reviewClaim,
  saveClaimChecks,
  schema,
  updateConcept,
  upsertDocumentVersion,
  withOrg,
} from "@sb/db";
import { defaultExtractors } from "@sb/indexing";
import { FakeAdapter, loadModelConfig, ModelGateway } from "@sb/models";
import type { IndexDocumentJob, JobQueue, SummarizeFolderJob, VerifyConceptJob } from "@sb/queue";
import { contentHash, documentStorageKey, MemoryStorage } from "@sb/storage";
import { handleIndexDocument, type IndexingDeps } from "../src/indexing.ts";
import { addSpace, addUser, appDb, createOrg, TEST_EMBEDDING_DIMENSIONS } from "../../../packages/db/test/helpers.ts";

const { db, pool } = appDb();
afterAll(() => pool.end());

class RecordingQueue implements JobQueue {
  verified: VerifyConceptJob[] = [];
  async indexDocument(_job: IndexDocumentJob) {}
  async summarizeFolder(_job: SummarizeFolderJob) {}
  async verifyConcept(job: VerifyConceptJob) {
    this.verified.push(job);
  }
}

const fake = new FakeAdapter({ respond: fakeAnsweringResponder, decide: fakeDecider });
const gateway = new ModelGateway({
  adapters: [fake],
  routes: loadModelConfig({ MODELS_FAKE: "1" }).routes,
  embeddingDimensions: TEST_EMBEDDING_DIMENSIONS,
});
const queue = new RecordingQueue();
const storage = new MemoryStorage();
const indexing: IndexingDeps = {
  db,
  storage,
  gateway,
  extractor: defaultExtractors(),
  queue,
  options: { conceptTypes: ["Processo", "Policy"], concurrency: 3, chunk: { maxChars: 400, minChars: 50 } },
};

const FERIE = [
  "# Ferie",
  "Ogni dipendente a tempo pieno ha diritto a 26 giorni di ferie all'anno.",
  "# Richiesta",
  "Le ferie si chiedono dal portale HR con almeno 15 giorni di anticipo.",
].join("\n\n");
const BONUS = [
  "# Bonus dirigenti",
  "Il bonus annuale dei dirigenti per il 2027 è fissato al 18% della retribuzione annua lorda.",
  "# Revisione",
  "La revisione delle retribuzioni dei dirigenti avviene a febbraio.",
].join("\n\n");

let orgId: string;
let publicSpace: string;
let secretSpace: string;
let writer: string;
let reader: string;
let outsider: string;
const docs: Record<string, string> = {};

async function upload(spaceId: string, name: string, text: string) {
  const bytes = new TextEncoder().encode(text);
  const hash = contentHash(bytes);
  const id = randomUUID();
  const storageKey = documentStorageKey(orgId, spaceId, id, hash);
  await storage.put(storageKey, bytes, "text/markdown");
  await withOrg(db, orgId, (tx) =>
    upsertDocumentVersion(tx, { id, spaceId, folderId: null, name, mimeType: "text/markdown", sizeBytes: bytes.length, contentHash: hash, storageKey, userId: writer }),
  );
  const res = await handleIndexDocument(indexing, { orgId, documentId: id });
  expect(res.status).toBe("indexed");
  return id;
}

beforeAll(async () => {
  orgId = await createOrg(db, "Risposte");
  await withOrg(db, orgId, async (tx) => {
    writer = (await addUser(tx, orgId, "scrittore")).id;
    reader = (await addUser(tx, orgId, "lettore")).id;
    outsider = (await addUser(tx, orgId, "esterno")).id;
    publicSpace = (await addSpace(tx, orgId, "hr", "organization")).id;
    secretSpace = (await addSpace(tx, orgId, "direzione")).id;
    await tx.insert(schema.aclEntry).values([
      { orgId, principalType: "user", userId: writer, resourceType: "space", spaceId: publicSpace, permission: "write" },
      { orgId, principalType: "user", userId: writer, resourceType: "space", spaceId: secretSpace, permission: "write" },
      { orgId, principalType: "user", userId: reader, resourceType: "space", spaceId: secretSpace, permission: "read" },
    ]);
    await refreshEffectiveRead(tx);
  });
  docs.ferie = await upload(publicSpace, "ferie.md", FERIE);
  docs.bonus = await upload(secretSpace, "bonus.md", BONUS);
});

describe("ricerca ibrida filtrata per permessi", () => {
  it("trova i passaggi con full-text e vettoriale, con percorso nell'albero e concept", async () => {
    const out = await hybridSearch({ db, gateway }, { orgId, userId: reader, query: "giorni di ferie a tempo pieno" });
    expect(out.vector).toBe(true);
    const top = out.passages[0]!;
    expect(top.hit.documentName).toBe("ferie.md");
    expect(top.hit.content).toContain("26 giorni");
    expect(top.ranks.fullText).toBe(1);
    expect(top.ranks.vector).toBeDefined();
    expect(top.path).toEqual(["hr"]);
    expect(out.concepts.map((c) => c.hit.title)).toContain("ferie");
  });

  it("chi non legge un documento non ne riceve passaggi né concept, nemmeno dalla ricerca vettoriale", async () => {
    const q = "bonus annuale dei dirigenti 2027";
    const allowed = await hybridSearch({ db, gateway }, { orgId, userId: reader, query: q });
    expect(allowed.passages[0]!.hit.documentName).toBe("bonus.md");
    const denied = await hybridSearch({ db, gateway }, { orgId, userId: outsider, query: q, limit: 20, conceptLimit: 20 });
    expect(denied.passages.length).toBeGreaterThan(0);
    expect(denied.passages.every((p) => p.hit.documentId !== docs.bonus)).toBe(true);
    expect(denied.concepts.every((c) => c.hit.title !== "bonus")).toBe(true);
  });

  it("filtro per space e sui soli concept verificati", async () => {
    const out = await hybridSearch({ db, gateway }, { orgId, userId: writer, query: "ferie bonus", spaceIds: [secretSpace] });
    expect(new Set(out.passages.map((p) => p.hit.spaceId))).toEqual(new Set([secretSpace]));
    const verified = await hybridSearch({ db, gateway }, { orgId, userId: writer, query: "ferie", verifiedOnly: true });
    expect(verified.concepts).toEqual([]);
  });
});

describe("domande e risposte", () => {
  it("risponde con citazioni al documento e al passaggio", async () => {
    const out = await ask({ db, gateway }, { orgId, userId: reader, question: "Quanti giorni di ferie ha un dipendente a tempo pieno?" });
    expect(out.found).toBe(true);
    expect(out.answer).toMatch(/26 giorni.*\[\^1\]/);
    expect(out.citations[0]).toMatchObject({ marker: "1", documentId: docs.ferie, documentName: "ferie.md", headingPath: ["Ferie"] });
    expect(out.uncitedSentences).toBe(0);
  });

  it("il modello non riceve mai testo che l'utente non può aprire", async () => {
    fake.calls.length = 0;
    const out = await ask({ db, gateway }, { orgId, userId: outsider, question: "A quanto ammonta il bonus annuale dei dirigenti per il 2027?" });
    expect(out.found).toBe(false);
    expect(out.answer).not.toContain("18%");
    const prompts = fake.calls.filter((c) => c.task === "chat_answer" || c.task === "chat_answer_fast").map((c) => c.req.prompt);
    expect(prompts.length).toBe(1);
    expect(prompts[0]).not.toContain("18%");
  });
});

describe("fact checking dei concept", () => {
  it("l'indicizzazione accoda la verifica dei concept creati", () => {
    expect(queue.verified.length).toBeGreaterThanOrEqual(2);
    expect(queue.verified.every((j) => j.orgId === orgId)).toBe(true);
  });

  it("citazioni letterali: confermate, fonti verificate e timbro verified nel frontmatter", async () => {
    const conceptId = queue.verified[0]!.conceptId;
    const res = await verifyConcept({ db, gateway }, { orgId, conceptId });
    expect(res).toMatchObject({ status: "done", summary: { verified: true, demoted: false } });
    const state = await withOrg(db, orgId, async (tx) => {
      const checks = await listClaimChecks(tx, conceptId);
      const [c] = await tx.select().from(schema.concept).where(eq(schema.concept.id, conceptId));
      const [v] = await tx
        .select()
        .from(schema.conceptVersion)
        .where(and(eq(schema.conceptVersion.conceptId, conceptId), eq(schema.conceptVersion.version, c!.currentVersion)));
      const sources = await tx.select().from(schema.conceptSource).where(eq(schema.conceptSource.conceptId, conceptId));
      return { checks, frontmatter: v!.frontmatter, sources };
    });
    expect(state.checks.length).toBeGreaterThan(0);
    expect(state.checks.every((ch) => ch.outcome === "machine_confirmed")).toBe(true);
    expect(state.frontmatter.verified).toMatchObject({ by: "process:factcheck" });
    expect(state.sources.every((s) => s.verificationStatus === "machine_confirmed" && s.verifiedBy === "process:factcheck")).toBe(true);

    // la ricerca sui soli concept verificati ora lo trova
    const verified = await hybridSearch({ db, gateway }, { orgId, userId: writer, query: "ferie giorni", verifiedOnly: true });
    expect(verified.concepts.map((c) => c.hit.conceptId)).toContain(conceptId);
  });

  async function chunkOf(documentId: string, ordinal: number) {
    const [c] = await withOrg(db, orgId, (tx) =>
      tx
        .select()
        .from(schema.chunk)
        .where(and(eq(schema.chunk.documentId, documentId), eq(schema.chunk.ordinal, ordinal))),
    );
    return c!;
  }

  async function manualConcept(path: string, body: string, sources: Array<{ key: string; documentId: string; ordinal: number }>, status: "draft" | "stable" = "stable") {
    const resolved = await Promise.all(sources.map(async (s) => ({ ...s, chunk: await chunkOf(s.documentId, s.ordinal) })));
    return withOrg(db, orgId, (tx) =>
      createConcept(tx, {
        spaceId: publicSpace,
        path,
        generatedBy: `human:${writer}`,
        body,
        frontmatter: {
          type: "Policy",
          title: path,
          status,
          generated: { by: `human:${writer}`, at: new Date().toISOString() },
          sources: resolved.map((s) => ({ id: s.key, resource: `doc://${s.documentId}`, "x-sb-locator": s.chunk.locator })),
        },
        sources: resolved.map((s) => ({ sourceKey: s.key, documentId: s.documentId, locator: s.chunk.locator })),
      }),
    );
  }

  it("una cifra sbagliata è rifiutata, il concept torna draft e l'evento finisce nell'audit", async () => {
    const c = await manualConcept("ferie-errate.md", "I dipendenti a tempo pieno hanno 30 giorni di ferie all'anno. [^f1]", [
      { key: "f1", documentId: docs.ferie!, ordinal: 0 },
    ]);
    const res = await verifyConcept({ db, gateway }, { orgId, conceptId: c.id });
    expect(res).toMatchObject({ status: "done", summary: { verified: false, demoted: true, outcomes: { rejected: 1 } } });
    const state = await withOrg(db, orgId, async (tx) => {
      const [k] = await tx.select().from(schema.concept).where(eq(schema.concept.id, c.id));
      const audit = await tx.select().from(schema.auditLog).where(and(eq(schema.auditLog.resourceId, c.id), eq(schema.auditLog.action, "concept.claim_rejected")));
      const checks = await listClaimChecks(tx, c.id);
      return { status: k!.status, audit, checks };
    });
    expect(state.status).toBe("draft");
    expect(state.audit).toHaveLength(1);
    expect(state.checks[0]).toMatchObject({ outcome: "rejected", reason: "judge_contradicted" });
    expect((state.checks[0]!.signals as { textMatch: { missingNumbers: string[] } }).textMatch.missingNumbers).toEqual(["30"]);
  });

  it("una fonte di uno space più ristretto è rifiutata dal controllo di accesso", async () => {
    const c = await manualConcept("bonus-pubblico.md", "Il bonus annuale dei dirigenti per il 2027 è fissato al 18% della retribuzione annua lorda. [^b1]", [
      { key: "b1", documentId: docs.bonus!, ordinal: 0 },
    ]);
    const res = await verifyConcept({ db, gateway }, { orgId, conceptId: c.id });
    expect(res).toMatchObject({ status: "done", summary: { outcomes: { rejected: 1 } } });
    const [check] = await withOrg(db, orgId, (tx) => listClaimChecks(tx, c.id));
    expect(check!.reason).toBe("access");
  });

  it("revisione umana: coda per chi ha write, decisione registrata e timbro human", async () => {
    // parafrasi parziale: il giudice la manda in revisione
    const c = await manualConcept(
      "ferie-parziale.md",
      "Le ferie si chiedono dal portale HR con almeno 15 giorni di anticipo e il direttore approva sempre ogni richiesta. [^r1]",
      [{ key: "r1", documentId: docs.ferie!, ordinal: 1 }],
      "draft",
    );
    const res = await verifyConcept({ db, gateway }, { orgId, conceptId: c.id });
    expect(res).toMatchObject({ status: "done", summary: { outcomes: { in_review: 1 } } });

    const forWriter = await withOrg(db, orgId, (tx) => listReviewQueue(tx, writer));
    const item = forWriter.find((i) => i.conceptId === c.id)!;
    expect(item).toMatchObject({ claimIndex: 0, sourceKey: "r1" });
    expect(await withOrg(db, orgId, (tx) => listReviewQueue(tx, reader))).toEqual([]);

    expect(await withOrg(db, orgId, (tx) => reviewClaim(tx, { userId: reader, claimId: item.id, decision: "approve" }))).toEqual({ status: "forbidden" });
    const done = await withOrg(db, orgId, (tx) => reviewClaim(tx, { userId: writer, claimId: item.id, decision: "approve", note: "confermato con HR" }));
    expect(done).toMatchObject({ status: "done", outcome: "human_reviewed", summary: { verified: true } });
    expect(await withOrg(db, orgId, (tx) => reviewClaim(tx, { userId: writer, claimId: item.id, decision: "reject" }))).toEqual({ status: "stale" });

    const [v] = await withOrg(db, orgId, (tx) =>
      tx.select().from(schema.conceptVersion).where(eq(schema.conceptVersion.conceptId, c.id)),
    );
    expect(v!.frontmatter.verified).toMatchObject({ by: `human:${writer}` });

    // una nuova verifica della stessa versione non cancella la decisione del revisore
    await verifyConcept({ db, gateway }, { orgId, conceptId: c.id });
    const [check] = await withOrg(db, orgId, (tx) => listClaimChecks(tx, c.id));
    expect(check).toMatchObject({ outcome: "human_reviewed", reviewedBy: writer });
  });

  it("una nuova versione invalida la verifica precedente; un risultato su una versione superata si scarta", async () => {
    const c = await manualConcept("ferie-versioni.md", "Ogni dipendente a tempo pieno ha diritto a 26 giorni di ferie all'anno. [^v1]", [
      { key: "v1", documentId: docs.ferie!, ordinal: 0 },
    ]);
    await verifyConcept({ db, gateway }, { orgId, conceptId: c.id });
    const chunk0 = await chunkOf(docs.ferie!, 0);
    await withOrg(db, orgId, (tx) =>
      updateConcept(tx, c.id, 1, {
        generatedBy: `human:${writer}`,
        body: "Ogni dipendente a tempo pieno ha diritto a 26 giorni di ferie. [^v1]",
        frontmatter: { type: "Policy", generated: { by: `human:${writer}`, at: new Date().toISOString() }, sources: [{ id: "v1", resource: `doc://${docs.ferie}` }] },
        sources: [{ sourceKey: "v1", documentId: docs.ferie!, locator: chunk0.locator }],
      }),
    );
    // la versione 2 non ha ancora verifiche: la lista mostra solo la versione corrente
    expect(await withOrg(db, orgId, (tx) => listClaimChecks(tx, c.id))).toEqual([]);

    // un risultato calcolato sulla versione 1 arriva dopo la versione 2: si scarta
    const res = await withOrg(db, orgId, (tx) =>
      saveClaimChecks(tx, {
        conceptId: c.id,
        version: 1,
        checkedBy: "test",
        checks: [{ claimIndex: 0, claim: "x", sourceKey: "v1", outcome: "machine_confirmed", reason: "test", signals: {} }],
      }),
    );
    expect(res).toEqual({ superseded: true });
  });
});
