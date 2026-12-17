import { eq } from "drizzle-orm";
import { createDb, refreshEffectiveRead, schema, withOrg } from "@sb/db";

/**
 * Dati minimi per provare l'app in locale: un'organizzazione, un utente owner, un membro e uno space
 * "Generale" con permesso di scrittura per entrambi. Gli identificativi sono fissi, così la pagina /accesso
 * dell'interfaccia (AUTH_MODE=dev-headers) e gli script di prova li conoscono già. Rieseguirlo non fa nulla.
 */
export const DEV_ORG_ID = "00000000-0000-4000-8000-000000000001";
export const DEV_OWNER_ID = "00000000-0000-4000-8000-000000000011";
export const DEV_MEMBER_ID = "00000000-0000-4000-8000-000000000012";
export const DEV_SPACE_ID = "00000000-0000-4000-8000-000000000021";

const url = process.env.APP_DATABASE_URL ?? process.env.DATABASE_URL;
if (!url) throw new Error("APP_DATABASE_URL (o DATABASE_URL) non impostata");

const { db, pool } = createDb(url, { max: 1 });
try {
  const created = await withOrg(db, DEV_ORG_ID, async (tx) => {
    const existing = await tx.select().from(schema.organization).where(eq(schema.organization.id, DEV_ORG_ID));
    if (existing.length > 0) return false;
    await tx.insert(schema.organization).values({ id: DEV_ORG_ID, name: "Azienda di prova", slug: "dev" });
    await tx.insert(schema.appUser).values([
      { id: DEV_OWNER_ID, orgId: DEV_ORG_ID, email: "owner@dev.invalid", displayName: "Owner di prova", role: "owner" },
      { id: DEV_MEMBER_ID, orgId: DEV_ORG_ID, email: "membro@dev.invalid", displayName: "Membro di prova", role: "member" },
    ]);
    await tx.insert(schema.space).values({ id: DEV_SPACE_ID, orgId: DEV_ORG_ID, name: "Generale", slug: "generale", visibility: "private" });
    for (const userId of [DEV_OWNER_ID, DEV_MEMBER_ID]) {
      await tx.insert(schema.aclEntry).values({
        orgId: DEV_ORG_ID,
        principalType: "user",
        userId,
        resourceType: "space",
        spaceId: DEV_SPACE_ID,
        permission: "write",
      });
    }
    await refreshEffectiveRead(tx);
    return true;
  });
  console.log(created ? "dati di prova creati" : "dati di prova già presenti");
  console.log(`organizzazione ${DEV_ORG_ID}`);
  console.log(`owner          ${DEV_OWNER_ID}`);
  console.log(`membro         ${DEV_MEMBER_ID}`);
  console.log(`space Generale ${DEV_SPACE_ID}`);
} finally {
  await pool.end();
}
