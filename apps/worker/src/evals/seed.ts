import { randomUUID } from "node:crypto";
import { refreshEffectiveRead, schema, upsertDocumentVersion, withOrg, type Db } from "@sb/db";
import { defaultExtractors, DEFAULT_CONCEPT_TYPES } from "@sb/indexing";
import type { ModelGateway } from "@sb/models";
import type { IndexDocumentJob, JobQueue, SummarizeFolderJob, VerifyConceptJob } from "@sb/queue";
import { contentHash, documentStorageKey, MemoryStorage } from "@sb/storage";
import { handleIndexDocument, type IndexingDeps } from "../indexing.ts";
import type { LoadedSuite } from "./suite.ts";

export interface Sandbox {
  orgId: string;
  users: Map<string, string>;
  documents: Map<string, { id: string; spaceId: string }>;
  /** Concept creati dall'indicizzazione del corpus. */
  conceptIds: string[];
}

/** Coda che non accoda nulla: la suite indicizza in linea e non rigenera gli index.md. */
class CollectingQueue implements JobQueue {
  verify: VerifyConceptJob[] = [];
  async indexDocument(_job: IndexDocumentJob) {}
  async summarizeFolder(_job: SummarizeFolderJob) {}
  async verifyConcept(job: VerifyConceptJob) {
    this.verify.push(job);
  }
}

/**
 * Crea un'organizzazione di prova con utenti, gruppi, space, cartelle, permessi e documenti della suite, e
 * indicizza i documenti con la pipeline vera e i modelli configurati. Ogni esecuzione usa una nuova
 * organizzazione: i risultati non dipendono da esecuzioni precedenti, e la row-level security la isola dal resto.
 */
export async function seedSandbox(db: Db, gateway: ModelGateway, loaded: LoadedSuite, label: string): Promise<Sandbox> {
  const { suite, files } = loaded;
  const orgId = randomUUID();
  const users = new Map<string, string>();
  const groups = new Map<string, string>();
  const spaces = new Map<string, string>();
  const documents = new Map<string, { id: string; spaceId: string }>();
  const storage = new MemoryStorage();

  await withOrg(db, orgId, async (tx) => {
    await tx.insert(schema.organization).values({ id: orgId, name: `Valutazione ${label}`, slug: `eval-${orgId.slice(0, 8)}` });
    for (const u of suite.corpus.users) {
      const [row] = await tx
        .insert(schema.appUser)
        .values({ orgId, email: `${u.name}@eval.invalid`, displayName: u.name, role: u.role })
        .returning();
      users.set(u.name, row!.id);
      for (const g of u.groups) {
        if (!groups.has(g)) {
          const [grp] = await tx.insert(schema.userGroup).values({ orgId, name: g }).returning();
          groups.set(g, grp!.id);
        }
        await tx.insert(schema.groupMember).values({ orgId, groupId: groups.get(g)!, userId: row!.id });
      }
    }
    const userId = (name: string) => {
      const id = users.get(name);
      if (!id) throw new Error(`utente sconosciuto nella suite: ${name}`);
      return id;
    };
    for (const s of suite.corpus.spaces) {
      const [row] = await tx
        .insert(schema.space)
        .values({ orgId, name: s.name ?? s.slug, slug: s.slug, visibility: s.visibility })
        .returning();
      spaces.set(s.slug, row!.id);
      for (const a of s.access) {
        const principal =
          "user" in a
            ? { principalType: "user" as const, userId: userId(a.user) }
            : { principalType: "group" as const, groupId: groups.get(a.group) ?? missing(`gruppo ${a.group}`) };
        await tx.insert(schema.aclEntry).values({ orgId, ...principal, resourceType: "space", spaceId: row!.id, permission: a.permission });
      }
    }

    const folders = new Map<string, string>();
    const folderFor = async (spaceId: string, path: string | undefined) => {
      let parent: string | null = null;
      for (const [i, name] of (path ? path.split("/").filter(Boolean) : []).entries()) {
        const key = `${spaceId}:${path!.split("/").slice(0, i + 1).join("/")}`;
        if (!folders.has(key)) {
          const [f] = await tx.insert(schema.folder).values({ orgId, spaceId, name, parentId: parent }).returning();
          folders.set(key, f!.id);
        }
        parent = folders.get(key)!;
      }
      return parent;
    };

    const uploader = users.values().next().value as string;
    for (const d of suite.corpus.documents) {
      const name = d.name ?? d.file.split("/").pop()!;
      const file = files.get(name)!;
      const spaceId = spaces.get(d.space) ?? missing(`space ${d.space}`);
      const folderId = await folderFor(spaceId, d.folder);
      const id = randomUUID();
      const hash = contentHash(file.bytes);
      const storageKey = documentStorageKey(orgId, spaceId, id, hash);
      await storage.put(storageKey, file.bytes, file.mimeType);
      await upsertDocumentVersion(tx, {
        id,
        spaceId,
        folderId,
        name,
        mimeType: file.mimeType,
        sizeBytes: file.bytes.length,
        contentHash: hash,
        storageKey,
        userId: uploader,
      });
      documents.set(name, { id, spaceId });
    }
    await refreshEffectiveRead(tx);
  });

  const queue = new CollectingQueue();
  const deps: IndexingDeps = {
    db,
    storage,
    gateway,
    extractor: defaultExtractors(),
    queue,
    options: { conceptTypes: [...DEFAULT_CONCEPT_TYPES], concurrency: 4 },
  };
  for (const d of documents.values()) {
    const res = await handleIndexDocument(deps, { orgId, documentId: d.id });
    if (res.status !== "indexed") throw new Error(`indicizzazione del corpus non riuscita: ${JSON.stringify(res)}`);
  }
  return { orgId, users, documents, conceptIds: queue.verify.map((j) => j.conceptId) };
}

function missing(what: string): never {
  throw new Error(`riferimento sconosciuto nella suite: ${what}`);
}
