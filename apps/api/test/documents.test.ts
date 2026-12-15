import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createDb, refreshEffectiveRead, saveFolderSummaries, schema, withOrg } from "@sb/db";
import type { IndexDocumentJob } from "@sb/queue";
import { MemoryStorage } from "@sb/storage";
import { createApp, devHeaderAuth } from "../src/app.ts";

const { db, pool } = createDb(inject("appUrl"));
afterAll(() => pool.end());

const storage = new MemoryStorage();
const jobs: IndexDocumentJob[] = [];
const app = createApp({
  db,
  authenticate: devHeaderAuth,
  storage,
  queue: { indexDocument: async (j) => void jobs.push(j) },
  maxUploadBytes: 1000,
});

const ids: Record<string, string> = { org: randomUUID() };

beforeAll(async () => {
  const orgId = ids.org!;
  await withOrg(db, orgId, async (tx) => {
    await tx.insert(schema.organization).values({ id: orgId, name: "Upload", slug: `upload-${orgId}` });
    const user = async (name: string) =>
      (await tx.insert(schema.appUser).values({ orgId, email: `${name}@x.it`, displayName: name }).returning())[0]!.id;
    ids.writer = await user("autore");
    ids.reader = await user("lettore");
    const [s] = await tx.insert(schema.space).values({ orgId, name: "Tecnico", slug: "tecnico" }).returning();
    const [other] = await tx.insert(schema.space).values({ orgId, name: "Altro", slug: "altro" }).returning();
    ids.space = s!.id;
    ids.otherSpace = other!.id;
    ids.folder = (await tx.insert(schema.folder).values({ orgId, spaceId: s!.id, name: "Manuali" }).returning())[0]!.id;
    ids.otherFolder = (await tx.insert(schema.folder).values({ orgId, spaceId: other!.id, name: "X" }).returning())[0]!.id;
    await tx.insert(schema.aclEntry).values([
      { orgId, principalType: "user", userId: ids.writer, resourceType: "space", spaceId: s!.id, permission: "write" },
      { orgId, principalType: "user", userId: ids.writer, resourceType: "space", spaceId: other!.id, permission: "write" },
      { orgId, principalType: "user", userId: ids.reader, resourceType: "space", spaceId: s!.id, permission: "read" },
    ]);
    await refreshEffectiveRead(tx);
  });
});

function upload(user: string, fields: { text?: string; name?: string; spaceId?: string; folderId?: string; size?: number }) {
  const form = new FormData();
  if (fields.text !== undefined || fields.size !== undefined) {
    const body = fields.size !== undefined ? "x".repeat(fields.size) : fields.text!;
    form.set("file", new File([body], fields.name ?? "guida.md", { type: "text/markdown" }));
  }
  form.set("spaceId", fields.spaceId ?? ids.space!);
  if (fields.folderId) form.set("folderId", fields.folderId);
  return app.request("/v1/documents", {
    method: "POST",
    body: form,
    headers: { "x-sb-org": ids.org!, "x-sb-user": user },
  });
}

const get = (path: string, user: string) => app.request(path, { headers: { "x-sb-org": ids.org!, "x-sb-user": user } });

describe("caricamento dei documenti", () => {
  it("crea il documento, salva il file e accoda l'indicizzazione", async () => {
    const res = await upload(ids.writer!, { text: "# Guida\n\nTesto.", folderId: ids.folder });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { outcome: string; document: { id: string; status: string; revision: number } };
    expect(body).toMatchObject({ outcome: "created", document: { status: "queued", revision: 1 } });
    ids.doc = body.document.id;
    expect(jobs).toEqual([{ orgId: ids.org, documentId: ids.doc }]);

    // il lettore dello space vede subito il documento: i permessi effettivi sono già aggiornati
    const view = await get(`/v1/documents/${ids.doc}`, ids.reader!);
    expect(view.status).toBe(200);
    expect(await view.json()).toMatchObject({ document: { name: "guida.md", status: "queued" } });
  });

  it("lo stesso file di nuovo non cambia nulla; un contenuto diverso è una nuova versione", async () => {
    const same = await upload(ids.writer!, { text: "# Guida\n\nTesto.", folderId: ids.folder });
    expect(same.status).toBe(200);
    expect(await same.json()).toMatchObject({ outcome: "unchanged", document: { id: ids.doc } });
    expect(jobs).toHaveLength(1);

    const changed = await upload(ids.writer!, { text: "# Guida\n\nTesto aggiornato.", folderId: ids.folder });
    expect(changed.status).toBe(200);
    expect(await changed.json()).toMatchObject({ outcome: "updated", document: { id: ids.doc, revision: 2, status: "queued" } });
    expect(jobs).toHaveLength(2);
  });

  it("senza permesso write, o con una cartella di un altro space, risponde 404", async () => {
    expect((await upload(ids.reader!, { text: "x", name: "nuovo.md" })).status).toBe(404);
    expect((await upload(ids.writer!, { text: "x", name: "nuovo.md", folderId: ids.otherFolder })).status).toBe(404);
    expect(jobs).toHaveLength(2);
  });

  it("valida la richiesta: file mancante, nome non valido, file troppo grande", async () => {
    expect((await upload(ids.writer!, {})).status).toBe(400);
    expect((await upload(ids.writer!, { text: "x", name: "  " })).status).toBe(400);
    expect((await upload(ids.writer!, { size: 2000, name: "grande.md" })).status).toBe(413);
  });

  it("senza storage configurato il caricamento non è disponibile", async () => {
    const bare = createApp({ db, authenticate: devHeaderAuth });
    const form = new FormData();
    form.set("file", new File(["x"], "a.md"));
    form.set("spaceId", ids.space!);
    const res = await bare.request("/v1/documents", { method: "POST", body: form, headers: { "x-sb-org": ids.org!, "x-sb-user": ids.writer! } });
    expect(res.status).toBe(503);
  });
});

describe("index.md via API", () => {
  it("restituisce solo i riassunti di cui l'utente legge tutti i documenti", async () => {
    await withOrg(db, ids.org!, (tx) =>
      saveFolderSummaries(tx, {
        spaceId: ids.space!,
        folderId: ids.folder!,
        promptVersion: "v",
        generatedBy: "second-brain/0.2.0",
        unchanged: [],
        nodes: [{ audienceKey: "a", overview: "Manuali tecnici.", body: "# Manuali\n", inputHash: "h", documentIds: [ids.doc!] }],
      }),
    );
    const reader = await get(`/v1/spaces/${ids.space}/index?folderId=${ids.folder}`, ids.reader!);
    expect(reader.status).toBe(200);
    expect(((await reader.json()) as { summaries: unknown[] }).summaries).toHaveLength(1);

    const outsider = await withOrg(db, ids.org!, async (tx) =>
      (await tx.insert(schema.appUser).values({ orgId: ids.org!, email: "o@x.it", displayName: "o" }).returning())[0]!.id,
    );
    const res = await get(`/v1/spaces/${ids.space}/index?folderId=${ids.folder}`, outsider);
    expect(((await res.json()) as { summaries: unknown[] }).summaries).toHaveLength(0);
    expect((await get(`/v1/documents/${ids.doc}`, outsider)).status).toBe(404);
  });
});
