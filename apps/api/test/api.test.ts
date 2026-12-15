import { afterAll, beforeAll, describe, expect, it, inject } from "vitest";
import { createConcept, createDb, refreshEffectiveRead, schema, withOrg } from "@sb/db";
import { randomUUID } from "node:crypto";
import { createApp, devHeaderAuth } from "../src/app.ts";

const { db, pool } = createDb(inject("appUrl"));
afterAll(() => pool.end());
const app = createApp({ db, authenticate: devHeaderAuth });

const ids = { org: randomUUID(), otherOrg: randomUUID() } as Record<string, string>;

beforeAll(async () => {
  for (const [key, name] of [["org", "Api"], ["otherOrg", "Altra"]] as const) {
    await withOrg(db, ids[key]!, (tx) =>
      tx.insert(schema.organization).values({ id: ids[key]!, name, slug: `${name}-${ids[key]}` }),
    );
  }
  const orgId = ids.org!;
  await withOrg(db, orgId, async (tx) => {
    const user = async (name: string, active = true) =>
      (await tx.insert(schema.appUser).values({ orgId, email: `${name}@x.it`, displayName: name, active }).returning())[0]!.id;
    ids.reader = await user("lettore");
    ids.outsider = await user("esterno");
    ids.disabled = await user("disattivato", false);
    const [priv] = await tx.insert(schema.space).values({ orgId, name: "Riservato", slug: "riservato" }).returning();
    ids.space = priv!.id;
    const [doc] = await tx
      .insert(schema.document)
      .values({ orgId, spaceId: priv!.id, name: "piano.pdf", mimeType: "application/pdf", sizeBytes: 1, contentHash: "h1", storageKey: "k1" })
      .returning();
    ids.doc = doc!.id;
    await tx.insert(schema.aclEntry).values({
      orgId, principalType: "user", userId: ids.reader, resourceType: "space", spaceId: priv!.id, permission: "read",
    });
    const c = await createConcept(tx, {
      spaceId: priv!.id,
      path: "piano.md",
      frontmatter: { type: "Decisione", title: "Piano 2027", sources: [{ id: "p", resource: `doc://${doc!.id}` }] },
      body: "Il piano è approvato [^p].",
      generatedBy: "second-brain/0.1.0",
      sources: [{ sourceKey: "p", documentId: doc!.id }],
    });
    ids.concept = c.id;
    await refreshEffectiveRead(tx);
  });
});

const get = (path: string, user?: string, org = ids.org) =>
  app.request(path, { headers: user ? { "x-sb-org": org!, "x-sb-user": user } : {} });

describe("API", () => {
  it("health risponde", async () => {
    expect((await get("/health")).status).toBe(200);
  });

  it("senza autenticazione risponde 401", async () => {
    expect((await get("/v1/documents")).status).toBe(401);
  });

  it("un utente disattivato o di un'altra organizzazione riceve 401", async () => {
    expect((await get("/v1/documents", ids.disabled)).status).toBe(401);
    expect((await get("/v1/documents", ids.reader, ids.otherOrg)).status).toBe(401);
  });

  it("elenca solo i documenti leggibili", async () => {
    const reader = (await (await get("/v1/documents", ids.reader)).json()) as { documents: { name: string }[] };
    const outsider = (await (await get("/v1/documents", ids.outsider)).json()) as { documents: unknown[] };
    expect(reader.documents.map((d) => d.name)).toEqual(["piano.pdf"]);
    expect(outsider.documents).toEqual([]);
  });

  it("un concept non leggibile risponde 404 come uno inesistente", async () => {
    const ok = await get(`/v1/concepts/${ids.concept}`, ids.reader);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { concept: { title: string } }).concept.title).toBe("Piano 2027");
    expect((await get(`/v1/concepts/${ids.concept}`, ids.outsider)).status).toBe(404);
    expect((await get(`/v1/concepts/${randomUUID()}`, ids.reader)).status).toBe(404);
  });

  it("valida i parametri", async () => {
    expect((await get("/v1/documents?spaceId=abc", ids.reader)).status).toBe(400);
  });
});
