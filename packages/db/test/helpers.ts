import { randomUUID } from "node:crypto";
import { inject } from "vitest";
import { createDb, withOrg, type Db, type Tx } from "../src/client.ts";
import { appUser, document, folder, groupMember, organization, space, userGroup } from "../src/schema.ts";

/** Dimensioni degli embedding nei test: global-setup crea l'indice HNSW per queste. */
export const TEST_EMBEDDING_DIMENSIONS = 16;

/** Connessione con il ruolo applicativo, soggetta alla row-level security. */
export function appDb() {
  return createDb(inject("appUrl"));
}

export function ownerDb() {
  return createDb(inject("ownerUrl"));
}

export async function createOrg(db: Db, name = "Acme") {
  const id = randomUUID();
  await withOrg(db, id, (tx) =>
    tx.insert(organization).values({ id, name, slug: `${name.toLowerCase()}-${id.slice(0, 8)}` }),
  );
  return id;
}

let counter = 0;
export function hash() {
  return `sha256:${(++counter).toString(16).padStart(64, "0")}`;
}

export async function addUser(tx: Tx, orgId: string, name: string, role: "owner" | "admin" | "member" = "member") {
  const [u] = await tx
    .insert(appUser)
    .values({ orgId, email: `${name}@example.com`, displayName: name, role })
    .returning();
  return u!;
}

export async function addGroup(tx: Tx, orgId: string, name: string, userIds: string[]) {
  const [g] = await tx.insert(userGroup).values({ orgId, name }).returning();
  if (userIds.length) await tx.insert(groupMember).values(userIds.map((userId) => ({ orgId, groupId: g!.id, userId })));
  return g!;
}

export async function addSpace(tx: Tx, orgId: string, slug: string, visibility: "private" | "organization" = "private") {
  const [s] = await tx.insert(space).values({ orgId, name: slug, slug, visibility }).returning();
  return s!;
}

export async function addFolder(tx: Tx, orgId: string, spaceId: string, name: string, parentId: string | null = null) {
  const [f] = await tx.insert(folder).values({ orgId, spaceId, name, parentId }).returning();
  return f!;
}

export async function addDocument(
  tx: Tx,
  orgId: string,
  spaceId: string,
  name: string,
  folderId: string | null = null,
) {
  const [d] = await tx
    .insert(document)
    .values({
      orgId,
      spaceId,
      folderId,
      name,
      mimeType: "application/pdf",
      sizeBytes: 1000,
      contentHash: hash(),
      storageKey: `org/${orgId}/space/${spaceId}/${name}`,
    })
    .returning();
  return d!;
}

/** Messaggio dell'errore di PostgreSQL (drizzle lo incapsula in `cause`). */
export async function pgErrorOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    const err = e as Error & { cause?: Error };
    return `${err.message} ${err.cause?.message ?? ""}`;
  }
  throw new Error("la promessa non è fallita");
}
