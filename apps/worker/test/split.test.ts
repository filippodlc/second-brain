import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findDocumentByName, recordModelCall, schema, upsertDocumentVersion, withOrg } from "@sb/db";
import { defaultExtractors, fakeIndexingResponder } from "@sb/indexing";
import { FakeAdapter, loadModelConfig, ModelGateway } from "@sb/models";
import type { IndexDocumentJob, JobQueue, SplitFolderJob, SummarizeFolderJob, VerifyConceptJob } from "@sb/queue";
import { contentHash, documentStorageKey, MemoryStorage } from "@sb/storage";
import { handleIndexDocument, handleSummarizeFolder, type IndexingDeps } from "../src/indexing.ts";
import { handleSplitFolder, splitOptionsFromEnv } from "../src/split.ts";
import { addFolder, addSpace, addUser, appDb, createOrg, TEST_EMBEDDING_DIMENSIONS } from "../../../packages/db/test/helpers.ts";

const { db, pool } = appDb();
afterAll(() => pool.end());

class RecordingQueue implements JobQueue {
  folders: SummarizeFolderJob[] = [];
  splits: SplitFolderJob[] = [];
  async verifyConcept(_job: VerifyConceptJob) {}
  async indexDocument(_job: IndexDocumentJob) {}
  async summarizeFolder(job: SummarizeFolderJob) {
    this.folders.push(job);
  }
  async splitFolder(job: SplitFolderJob) {
    this.splits.push(job);
  }
}

const queue = new RecordingQueue();
const storage = new MemoryStorage();
const deps: IndexingDeps = {
  db,
  storage,
  gateway: new ModelGateway({
    adapters: [new FakeAdapter({ respond: fakeIndexingResponder })],
    routes: loadModelConfig({ MODELS_FAKE: "1" }).routes,
    embeddingDimensions: TEST_EMBEDDING_DIMENSIONS,
    recorder: (r) => recordModelCall(db, r),
  }),
  extractor: defaultExtractors(),
  queue,
  options: { conceptTypes: ["Processo"], concurrency: 3, split: { maxChildren: 10, targetSize: 6, minGroupSize: 2 } },
};

const TOPICS: Record<string, string> = {
  rimborso: "rimborso trasferta nota spese ricevuta pernottamento chilometrico pasto anticipo",
  contratto: "contratto canone penale rinnovo recesso cliente durata fattura",
  password: "password accesso backup incidente phishing crittografia autenticazione VPN",
};

let orgId: string;
let spaceId: string;
let archiveId: string;
let writer: string;
let reader: string;
let outsider: string;

async function upload(name: string, text: string, folderId: string | null = archiveId) {
  const bytes = new TextEncoder().encode(text);
  const hash = contentHash(bytes);
  return withOrg(db, orgId, async (tx) => {
    const existing = await findDocumentByName(tx, spaceId, folderId, name);
    const id = existing?.id ?? randomUUID();
    const storageKey = documentStorageKey(orgId, spaceId, id, hash);
    await storage.put(storageKey, bytes, "text/markdown");
    return upsertDocumentVersion(tx, { id, spaceId, folderId, name, mimeType: "text/markdown", sizeBytes: bytes.length, contentHash: hash, storageKey, userId: writer });
  });
}

const docText = (topic: string, i: number, extra = "") => `# ${topic} ${i}\n\nRegola ${i}: ${TOPICS[topic]} ${TOPICS[topic]}. ${extra}`;

async function readersOf(documentIds: string[]) {
  const rows = await withOrg(db, orgId, (tx) =>
    tx.select().from(schema.effectiveRead).where(inArray(schema.effectiveRead.documentId, documentIds)),
  );
  return rows.map((r) => `${r.documentId}:${r.userId}`).sort();
}

beforeAll(async () => {
  orgId = await createOrg(db, "Divisione");
  await withOrg(db, orgId, async (tx) => {
    writer = (await addUser(tx, orgId, "scrittore")).id;
    reader = (await addUser(tx, orgId, "lettore")).id;
    outsider = (await addUser(tx, orgId, "esterno")).id;
    spaceId = (await addSpace(tx, orgId, "amministrazione")).id;
    archiveId = (await addFolder(tx, orgId, spaceId, "Archivio")).id;
    await tx.insert(schema.aclEntry).values([
      { orgId, principalType: "user", userId: writer, resourceType: "space", spaceId, permission: "write" },
      // il lettore legge solo l'archivio: dopo la divisione deve leggere esattamente gli stessi documenti
      { orgId, principalType: "user", userId: reader, resourceType: "folder", folderId: archiveId, permission: "read" },
    ]);
  });
  for (const topic of Object.keys(TOPICS)) {
    for (let i = 0; i < 5; i++) {
      const { document } = await upload(`${topic}-${i}.md`, docText(topic, i));
      await handleIndexDocument(deps, { orgId, documentId: document.id });
    }
  }
});

describe("divisione automatica delle cartelle grandi", () => {
  it("opzioni da ambiente, con soglia disattivabile", () => {
    expect(splitOptionsFromEnv({})).toEqual({ maxChildren: 200, targetSize: 40, minGroupSize: 5 });
    expect(splitOptionsFromEnv({ FOLDER_SPLIT_MAX_CHILDREN: "0" }).maxChildren).toBe(0);
    expect(() => splitOptionsFromEnv({ FOLDER_SPLIT_MAX_CHILDREN: "10", FOLDER_SPLIT_TARGET_SIZE: "20" })).toThrow();
  });

  it("oltre la soglia l'index.md chiede la divisione; la divisione sposta documenti e concept per argomento senza cambiare i permessi", async () => {
    const summarized = await handleSummarizeFolder(deps, { orgId, spaceId, folderId: archiveId });
    expect(summarized).toMatchObject({ status: "done", splitRequested: true });
    expect(queue.splits).toEqual([{ orgId, spaceId, folderId: archiveId }]);

    const docs = await withOrg(db, orgId, (tx) => tx.select().from(schema.document).where(eq(schema.document.folderId, archiveId)));
    const ids = docs.map((d) => d.id);
    const before = await readersOf(ids);
    expect(before.some((r) => r.endsWith(`:${reader}`))).toBe(true);
    // un documento in indicizzazione resta dov'è
    const busy = docs.find((d) => d.name === "password-4.md")!;
    await withOrg(db, orgId, (tx) => tx.update(schema.document).set({ status: "processing" }).where(eq(schema.document.id, busy.id)));

    queue.folders.length = 0;
    const res = await handleSplitFolder(deps, queue.splits[0]!);
    expect(res.status).toBe("split");
    if (res.status !== "split") return;
    expect(res.children).toBe(15);
    expect(res.movedDocuments).toBe(14);
    expect(res.remaining).toBe(1);
    expect(res.folders.map((f) => f.name).sort()).toEqual(["Contratto", "Password", "Rimborso"]);
    expect(res.folders.every((f) => f.created && f.documents >= 4)).toBe(true);
    expect(res.movedConcepts).toBe(14);

    const after = await withOrg(db, orgId, async (tx) => {
      const folders = await tx.select().from(schema.folder).where(eq(schema.folder.parentId, archiveId));
      const docs = await tx.select().from(schema.document).where(inArray(schema.document.id, ids));
      const concepts = await tx.select().from(schema.concept).where(eq(schema.concept.spaceId, spaceId));
      const audit = await tx.select().from(schema.auditLog).where(eq(schema.auditLog.action, "folder.split"));
      const log = await tx.select().from(schema.changeLog).where(eq(schema.changeLog.action, "spostato"));
      return { folders, docs, concepts, audit, log };
    });
    expect(after.folders.every((f) => f.origin === "auto_split")).toBe(true);
    const folderName = new Map(after.folders.map((f) => [f.id, f.name]));
    for (const d of after.docs) {
      const topic = d.name.split("-")[0]!;
      if (d.id === busy.id) expect(d.folderId).toBe(archiveId);
      else expect(folderName.get(d.folderId!)).toBe(topic[0]!.toUpperCase() + topic.slice(1));
    }
    // i concept seguono i documenti: cartella e percorso OKF
    const moved = after.concepts.filter((c) => c.folderId !== archiveId);
    expect(moved).toHaveLength(14);
    for (const c of moved) expect(c.path).toBe(`archivio/${folderName.get(c.folderId!)!.toLowerCase()}/${c.path.split("/").pop()}`);
    expect(after.concepts.find((c) => c.path === "archivio/password-4.md")?.folderId).toBe(archiveId);
    expect(after.audit).toHaveLength(1);
    expect(after.log).toHaveLength(14);

    // permessi identici: il lettore dell'archivio legge gli stessi documenti, l'esterno nessuno
    expect(await readersOf(ids)).toEqual(before);
    expect(before.some((r) => r.endsWith(`:${outsider}`))).toBe(false);
    // si rigenerano gli index.md delle sottocartelle e dell'archivio
    expect(queue.folders.map((j) => j.folderId).sort()).toEqual([...after.folders.map((f) => f.id), archiveId].sort());
  });

  it("un caricamento nella cartella divisa con lo stesso nome aggiorna il documento spostato e il suo concept", async () => {
    const up = await upload("rimborso-1.md", docText("rimborso", 1, "Il pasto è rimborsato fino a 30 euro."));
    expect(up.outcome).toBe("updated");
    expect(up.document.folderId).not.toBe(archiveId);
    const res = await handleIndexDocument(deps, { orgId, documentId: up.document.id });
    // stesso percorso calcolato dalla nuova cartella: il concept si aggiorna, non se ne crea uno nuovo
    expect(res).toMatchObject({ status: "indexed", concepts: { updated: 1, created: 0, deprecated: 0 } });
  });

  it("alla divisione successiva i nuovi documenti vanno nelle sottocartelle esistenti", async () => {
    await withOrg(db, orgId, (tx) => tx.update(schema.document).set({ status: "ready" }).where(and(eq(schema.document.folderId, archiveId), eq(schema.document.name, "password-4.md"))));
    for (let i = 5; i < 13; i++) {
      const topic = i % 2 ? "contratto" : "rimborso";
      const { document } = await upload(`${topic}-${i}.md`, docText(topic, i));
      await handleIndexDocument(deps, { orgId, documentId: document.id });
    }
    const res = await handleSplitFolder(deps, { orgId, spaceId, folderId: archiveId });
    expect(res.status).toBe("split");
    if (res.status !== "split") return;
    expect(res.folders.every((f) => !f.created)).toBe(true);
    expect(res.movedDocuments).toBe(9);
    const counts = await withOrg(db, orgId, (tx) =>
      tx.execute<{ name: string; n: number }>(sql`
        select f.name, count(d.id)::int as n from folder f left join document d on d.folder_id = f.id
        where f.parent_id = ${archiveId} group by f.name order by f.name`),
    );
    expect(counts.rows).toEqual([
      { name: "Contratto", n: 9 },
      { name: "Password", n: 5 },
      { name: "Rimborso", n: 9 },
    ]);
    // sotto la soglia non succede nulla; un amministratore può forzarla
    expect(await handleSplitFolder(deps, { orgId, spaceId, folderId: archiveId })).toMatchObject({ status: "under_threshold", children: 3 });
    expect(await handleSplitFolder(deps, { orgId, spaceId, folderId: archiveId, force: true })).toMatchObject({ status: "nothing_to_move" });
  });
});
