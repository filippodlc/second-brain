import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  listVisibleConcepts,
  listVisibleSummaries,
  recordModelCall,
  schema,
  updateConcept,
  upsertDocumentVersion,
  withOrg,
  type Db,
} from "@sb/db";
import { defaultExtractors, fakeIndexingResponder, type ExtractInput, type TextExtractor } from "@sb/indexing";
import { FakeAdapter, loadModelConfig, ModelGateway, type FakeJsonResponder } from "@sb/models";
import { okfFrontmatterSchema } from "@sb/shared";
import { contentHash, documentStorageKey, MemoryStorage } from "@sb/storage";
import { createGateway } from "../src/deps.ts";
import { handleIndexDocument, handleSummarizeFolder, PIPELINE_VERSION, type IndexingDeps } from "../src/indexing.ts";
import type { IndexDocumentJob, JobQueue, SummarizeFolderJob, VerifyConceptJob } from "@sb/queue";
import { addFolder, addSpace, addUser, appDb, createOrg, TEST_EMBEDDING_DIMENSIONS } from "../../../packages/db/test/helpers.ts";

const { db, pool } = appDb();
afterAll(() => pool.end());

class RecordingQueue implements JobQueue {
  indexed: IndexDocumentJob[] = [];
  folders: SummarizeFolderJob[] = [];
  verified: VerifyConceptJob[] = [];
  async verifyConcept(job: VerifyConceptJob) {
    this.verified.push(job);
  }
  async indexDocument(job: IndexDocumentJob) {
    this.indexed.push(job);
  }
  async summarizeFolder(job: SummarizeFolderJob) {
    this.folders.push(job);
  }
}

let override: FakeJsonResponder | null = null;
const fake = new FakeAdapter({ respond: (task, req) => override?.(task, req) ?? fakeIndexingResponder(task, req) });

function makeDeps(extractor: TextExtractor = defaultExtractors()) {
  const queue = new RecordingQueue();
  const storage = new MemoryStorage();
  const gateway = new ModelGateway({
    adapters: [fake],
    routes: loadModelConfig({ MODELS_FAKE: "1" }).routes,
    embeddingDimensions: TEST_EMBEDDING_DIMENSIONS,
    recorder: (r) => recordModelCall(db, r),
  });
  const deps: IndexingDeps = {
    db,
    storage,
    gateway,
    extractor,
    queue,
    options: { conceptTypes: ["Processo", "Glossario"], concurrency: 3, chunk: { maxChars: 400, minChars: 50 } },
  };
  return { deps, queue, storage };
}

let orgId: string;
let spaceId: string;
let folderId: string;
let subFolderId: string;
let admin: string;
let member: string;
let outsider: string;

beforeAll(async () => {
  orgId = await createOrg(db, "Indicizzazione");
  await withOrg(db, orgId, async (tx) => {
    admin = (await addUser(tx, orgId, "admin", "admin")).id;
    member = (await addUser(tx, orgId, "membro")).id;
    outsider = (await addUser(tx, orgId, "esterno")).id;
    spaceId = (await addSpace(tx, orgId, "commerciale")).id;
    folderId = (await addFolder(tx, orgId, spaceId, "Contratti")).id;
    subFolderId = (await addFolder(tx, orgId, spaceId, "Archivio", folderId)).id;
    await tx.insert(schema.aclEntry).values({
      orgId,
      principalType: "user",
      userId: member,
      resourceType: "space",
      spaceId,
      permission: "write",
    });
  });
});

beforeEach(() => {
  override = null;
  fake.calls.length = 0;
});

async function upload(
  deps: IndexingDeps,
  input: { name: string; text: string; folderId?: string | null; mimeType?: string },
) {
  const bytes = new TextEncoder().encode(input.text);
  const hash = contentHash(bytes);
  const folder = input.folderId === undefined ? folderId : input.folderId;
  return withOrg(db, orgId, async (tx) => {
    const [existing] = await tx
      .select({ id: schema.document.id })
      .from(schema.document)
      .where(and(eq(schema.document.spaceId, spaceId), eq(schema.document.name, input.name)));
    const id = existing?.id ?? randomUUID();
    const storageKey = documentStorageKey(orgId, spaceId, id, hash);
    await deps.storage.put(storageKey, bytes, "text/markdown");
    return upsertDocumentVersion(tx, {
      id,
      spaceId,
      folderId: folder,
      name: input.name,
      mimeType: input.mimeType ?? "text/markdown",
      sizeBytes: bytes.length,
      contentHash: hash,
      storageKey,
      userId: member,
    });
  });
}

const CONTRATTO = [
  "# Durata",
  "Il contratto dura 24 mesi dalla firma. Il rinnovo è tacito salvo disdetta.",
  "# Recesso",
  "Il recesso va comunicato con 60 giorni di preavviso tramite PEC.",
  "# Fatturazione",
  "Le fatture si emettono a fine mese e si pagano a 30 giorni.",
].join("\n\n");

describe("job document.index", () => {
  it("indicizza: chunk con embedding e riassunto, riassunto del documento, concept OKF con fonti e index.md accodato", async () => {
    const { deps, queue } = makeDeps();
    const { document: d, outcome } = await upload(deps, { name: "fornitura.md", text: CONTRATTO });
    expect(outcome).toBe("created");

    const res = await handleIndexDocument(deps, { orgId, documentId: d.id });
    expect(res).toMatchObject({ status: "indexed", chunks: 3, reusedSummaries: 0, reusedEmbeddings: 0, concepts: { created: 1 } });

    const state = await withOrg(db, orgId, async (tx) => {
      const [doc] = await tx.select().from(schema.document).where(eq(schema.document.id, d.id));
      const chunks = await tx.select().from(schema.chunk).where(eq(schema.chunk.documentId, d.id)).orderBy(schema.chunk.ordinal);
      const concepts = await listVisibleConcepts(tx, member, { spaceId });
      const calls = await tx.select().from(schema.modelCall);
      return { doc: doc!, chunks, concepts, calls };
    });
    expect(state.doc).toMatchObject({ status: "ready", indexedHash: d.contentHash, pipelineVersion: PIPELINE_VERSION });
    expect(state.doc.summary).toMatch(/Il contratto dura 24 mesi dalla firma\.\[\^[0-9a-f]{8}-c0\]/);
    expect(state.chunks.map((c) => c.headingPath)).toEqual([["Durata"], ["Recesso"], ["Fatturazione"]]);
    for (const c of state.chunks) {
      expect(c.embedding).toHaveLength(TEST_EMBEDDING_DIMENSIONS);
      expect(c.embeddingModel).toBe("fake:fake-embedding");
      expect(c.summary).toBeTruthy();
    }
    expect(state.concepts).toHaveLength(1);
    expect(state.concepts[0]).toMatchObject({ path: "contratti/fornitura.md", type: "Processo", status: "draft" });

    // il concept è leggibile e il frontmatter è OKF valido, con una fonte per passaggio citato
    const [version] = await withOrg(db, orgId, (tx) =>
      tx.select().from(schema.conceptVersion).where(eq(schema.conceptVersion.conceptId, state.concepts[0]!.id)),
    );
    const fm = okfFrontmatterSchema.parse(version!.frontmatter);
    expect(fm.sources).toHaveLength(3);
    expect(fm.sources![0]!["x-sb-locator"]).toMatchObject({ start: expect.any(Number), end: expect.any(Number) });
    expect(fm.generated?.by).toBe("second-brain/0.2.0");

    // ogni chiamata ai modelli è tracciata
    expect(new Set(state.calls.map((c) => c.task))).toEqual(new Set(["embedding", "chunk_summary", "concept_extraction"]));
    expect(state.calls.every((c) => c.subject === `document:${d.id}`)).toBe(true);
    expect(queue.folders).toEqual([{ orgId, spaceId, folderId }]);
  });

  it("un documento invariato si ferma al controllo dell'hash", async () => {
    const { deps } = makeDeps();
    const { document: d } = await upload(deps, { name: "invariato.md", text: "# A\n\nTesto." });
    await handleIndexDocument(deps, { orgId, documentId: d.id });
    const again = await upload(deps, { name: "invariato.md", text: "# A\n\nTesto." });
    expect(again.outcome).toBe("unchanged");
    fake.calls.length = 0;
    expect(await handleIndexDocument(deps, { orgId, documentId: d.id })).toEqual({ status: "skipped", reason: "up_to_date" });
    expect(fake.calls).toHaveLength(0);
  });

  it("aggiornamento incrementale: riusa riassunti ed embedding dei chunk invariati e aggiorna il concept", async () => {
    const { deps } = makeDeps();
    const { document: d } = await upload(deps, { name: "incrementale.md", text: CONTRATTO });
    await handleIndexDocument(deps, { orgId, documentId: d.id });

    const changed = CONTRATTO.replace("60 giorni", "90 giorni");
    const up = await upload(deps, { name: "incrementale.md", text: changed });
    expect(up.outcome).toBe("updated");
    expect(up.document.revision).toBe(2);
    fake.calls.length = 0;
    const res = await handleIndexDocument(deps, { orgId, documentId: d.id });
    expect(res).toMatchObject({ status: "indexed", chunks: 3, reusedSummaries: 2, reusedEmbeddings: 2, concepts: { updated: 1 } });
    expect(fake.calls.filter((c) => c.task === "chunk_summary")).toHaveLength(1);
  });

  it("un concept corretto a mano non viene sovrascritto: la rigenerazione crea una proposta", async () => {
    const { deps } = makeDeps();
    const { document: d } = await upload(deps, { name: "manuale.md", text: CONTRATTO });
    await handleIndexDocument(deps, { orgId, documentId: d.id });
    const concept = (await withOrg(db, orgId, (tx) => listVisibleConcepts(tx, member, { spaceId }))).find(
      (x) => x.path === "contratti/manuale.md",
    )!;
    expect(concept).toBeDefined();

    // correzione umana: stesse fonti, corpo diverso
    await withOrg(db, orgId, async (tx) => {
      const [v] = await tx
        .select()
        .from(schema.conceptVersion)
        .where(and(eq(schema.conceptVersion.conceptId, concept.id), eq(schema.conceptVersion.version, 1)));
      const sources = await tx.select().from(schema.conceptSource).where(eq(schema.conceptSource.conceptId, concept.id));
      await updateConcept(tx, concept.id, 1, {
        frontmatter: v!.frontmatter,
        body: `${v!.body}\n\nNota del revisore.`,
        generatedBy: `human:${member}`,
        sources: sources.map((s) => ({ sourceKey: s.sourceKey, documentId: s.documentId!, locator: s.locator })),
      });
    });

    await upload(deps, { name: "manuale.md", text: CONTRATTO.replace("30 giorni", "45 giorni") });
    const res = await handleIndexDocument(deps, { orgId, documentId: d.id });
    expect(res).toMatchObject({ status: "indexed", concepts: { proposed: 1, updated: 0 } });
    const state = await withOrg(db, orgId, async (tx) => ({
      concept: (await tx.select().from(schema.concept).where(eq(schema.concept.id, concept.id)))[0]!,
      proposals: await tx.select().from(schema.conceptProposal).where(eq(schema.conceptProposal.conceptId, concept.id)),
    }));
    expect(state.concept.currentVersion).toBe(2);
    expect(state.proposals).toHaveLength(1);
    expect(state.proposals[0]).toMatchObject({ baseVersion: 2, reason: "human_edited", status: "pending", documentId: d.id });
    expect(state.proposals[0]!.body).toContain("45 giorni");
  });

  it("un concept che il documento non produce più passa a deprecated", async () => {
    const { deps } = makeDeps();
    const { document: d } = await upload(deps, { name: "glossario.md", text: "# Termini\n\nSLA: livello di servizio garantito." });
    await handleIndexDocument(deps, { orgId, documentId: d.id });

    override = (task, req) => {
      if (task !== "concept_extraction") return null;
      const base = fakeIndexingResponder(task, req) as { summary: string; concepts: Array<{ title: string }> };
      return { ...base, concepts: base.concepts.map((c) => ({ ...c, title: "Livelli di servizio" })) };
    };
    await upload(deps, { name: "glossario.md", text: "# Termini\n\nSLA: livello di servizio garantito al 99,9%." });
    const res = await handleIndexDocument(deps, { orgId, documentId: d.id });
    expect(res).toMatchObject({ concepts: { created: 1, deprecated: 1 } });
    const rows = await withOrg(db, orgId, (tx) =>
      tx.select({ path: schema.concept.path, status: schema.concept.status }).from(schema.concept).where(eq(schema.concept.spaceId, spaceId)),
    );
    expect(rows).toEqual(
      expect.arrayContaining([
        { path: "contratti/glossario.md", status: "deprecated" },
        { path: "contratti/livelli-di-servizio.md", status: "draft" },
      ]),
    );
  });

  it("scarta il risultato se nel frattempo è arrivata una nuova versione", async () => {
    let deps!: IndexingDeps;
    const inner = defaultExtractors();
    const racing: TextExtractor = {
      name: "racing",
      supports: () => true,
      async extract(input: ExtractInput) {
        await upload(deps, { name: "concorrente.md", text: "# B\n\nVersione nuova." });
        return inner.extract(input);
      },
    };
    deps = makeDeps(racing).deps;
    const { document: d } = await upload(deps, { name: "concorrente.md", text: "# A\n\nVersione vecchia." });
    expect(await handleIndexDocument(deps, { orgId, documentId: d.id })).toEqual({ status: "superseded" });
    const [doc] = await withOrg(db, orgId, (tx) => tx.select().from(schema.document).where(eq(schema.document.id, d.id)));
    expect(doc!.indexedHash).toBeNull();
  });

  it("segna il documento come fallito se l'estrazione non riesce", async () => {
    const { deps } = makeDeps();
    const { document: d } = await upload(deps, { name: "foto.png", text: "x", mimeType: "image/png" });
    await expect(handleIndexDocument(deps, { orgId, documentId: d.id })).rejects.toThrow(/formato non supportato/);
    const [doc] = await withOrg(db, orgId, (tx) => tx.select().from(schema.document).where(eq(schema.document.id, d.id)));
    expect(doc).toMatchObject({ status: "failed", error: expect.stringMatching(/formato non supportato/) });
  });

  it("i riassunti dei chunk partono in parallelo, entro il limite configurato", async () => {
    let active = 0;
    let peak = 0;
    const slow = new FakeAdapter({
      respond: (task, req) => fakeIndexingResponder(task, req),
    });
    const original = slow.generateJson.bind(slow);
    slow.generateJson = (async (...args: Parameters<typeof original>) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 10));
      active--;
      return original(...args);
    }) as typeof slow.generateJson;
    const { deps } = makeDeps();
    deps.gateway = new ModelGateway({ adapters: [slow], routes: loadModelConfig({ MODELS_FAKE: "1" }).routes, embeddingDimensions: TEST_EMBEDDING_DIMENSIONS });
    const text = Array.from({ length: 8 }, (_, i) => `# Sezione ${i}\n\nContenuto della sezione numero ${i}, abbastanza lungo da restare da solo.`).join("\n\n");
    const { document: d } = await upload(deps, { name: "parallelo.md", text });
    await handleIndexDocument(deps, { orgId, documentId: d.id });
    expect(peak).toBe(3);
  });
});

describe("job folder.summarize", () => {
  it("un index.md per pubblico: un documento riservato ha un riassunto separato, visibile solo a chi lo legge", async () => {
    const { deps, queue } = makeDeps();
    const pub = await upload(deps, { name: "listino.md", text: "# Prezzi\n\nIl listino 2027 aumenta del 3%.", folderId: subFolderId });
    const secret = await upload(deps, { name: "margini.md", text: "# Margini\n\nIl margine sul cliente Alfa è del 40%.", folderId: subFolderId });
    // margini.md: negato al membro, quindi pubblico diverso
    await withOrg(db, orgId, async (tx) => {
      await tx.insert(schema.aclEntry).values({
        orgId,
        principalType: "user",
        userId: member,
        resourceType: "document",
        documentId: secret.document.id,
        permission: "read",
        effect: "deny",
      });
      const { refreshEffectiveRead } = await import("@sb/db");
      await refreshEffectiveRead(tx);
    });
    await handleIndexDocument(deps, { orgId, documentId: pub.document.id });
    await handleIndexDocument(deps, { orgId, documentId: secret.document.id });

    const res = await handleSummarizeFolder(deps, { orgId, spaceId, folderId: subFolderId });
    expect(res).toMatchObject({ status: "done", written: 2, removed: 0 });
    // risale alla cartella padre
    expect(queue.folders.at(-1)).toEqual({ orgId, spaceId, folderId });

    const memberView = await withOrg(db, orgId, (tx) => listVisibleSummaries(tx, member, { spaceId, folderId: subFolderId }));
    const adminView = await withOrg(db, orgId, (tx) => listVisibleSummaries(tx, admin, { spaceId, folderId: subFolderId }));
    const outsiderView = await withOrg(db, orgId, (tx) => listVisibleSummaries(tx, outsider, { spaceId, folderId: subFolderId }));
    expect(memberView).toHaveLength(1);
    expect(memberView[0]!.body).toContain("listino.md");
    expect(memberView[0]!.body).not.toContain("margini");
    expect(memberView[0]!.body).toMatch(/^# Archivio\n/);
    expect(memberView[0]!.body).toContain("[listino](listino.md)");
    expect(adminView).toHaveLength(2);
    expect(outsiderView).toHaveLength(0);

    // senza cambiamenti non rigenera e non risale
    const before = queue.folders.length;
    fake.calls.length = 0;
    expect(await handleSummarizeFolder(deps, { orgId, spaceId, folderId: subFolderId })).toMatchObject({ written: 0, unchanged: 2 });
    expect(fake.calls).toHaveLength(0);
    expect(queue.folders.length).toBe(before);

    // la cartella padre include la sottocartella, sempre separata per pubblico
    await handleSummarizeFolder(deps, { orgId, spaceId, folderId });
    const parent = await withOrg(db, orgId, (tx) => listVisibleSummaries(tx, member, { spaceId, folderId }));
    expect(parent.some((n) => n.body.includes("[Archivio](archivio/index.md)"))).toBe(true);
    expect(parent.every((n) => !n.body.includes("margini"))).toBe(true);
  });

  it("una cartella inesistente non fa nulla", async () => {
    const { deps } = makeDeps();
    expect(await handleSummarizeFolder(deps, { orgId, spaceId, folderId: randomUUID() })).toEqual({ status: "missing" });
  });
});

describe("configurazione del worker", () => {
  it("con MODELS_FAKE il gateway usa le dimensioni configurate e registra le chiamate", async () => {
    const gw = createGateway(db as Db, { MODELS_FAKE: "1", EMBEDDING_DIMENSIONS: String(TEST_EMBEDDING_DIMENSIONS) });
    expect(gw.embeddingDimensions).toBe(TEST_EMBEDDING_DIMENSIONS);
    await gw.embed({ orgId, subject: "test:config" }, ["ciao"]);
    const calls = await withOrg(db, orgId, (tx) => tx.select().from(schema.modelCall).where(eq(schema.modelCall.subject, "test:config")));
    expect(calls).toHaveLength(1);
  });

  it("usa la rotta personalizzata dell'organizzazione salvata nel database", async () => {
    const { setModelRoute } = await import("@sb/db");
    await withOrg(db, orgId, (tx) => setModelRoute(tx, "chat_answer", { provider: "fake", model: "modello-org" }));
    const gw = createGateway(db as Db, { MODELS_FAKE: "1" });
    expect(await gw.modelKey(orgId, "chat_answer")).toBe("fake:modello-org");
    await withOrg(db, orgId, (tx) => setModelRoute(tx, "chat_answer", null));
  });
});
