import { cookies } from "next/headers";

/**
 * Sessione di sviluppo: organizzazione e utente scelti nella pagina di accesso, salvati in cookie e passati
 * all'API come header x-sb-org e x-sb-user (AUTH_MODE=dev-headers). In produzione li sostituirà il login SSO OIDC.
 */
export async function devSession(): Promise<{ orgId: string; userId: string } | null> {
  const jar = await cookies();
  const orgId = jar.get("sb_org")?.value;
  const userId = jar.get("sb_user")?.value;
  return orgId && userId ? { orgId, userId } : null;
}

export const API_URL = process.env.API_URL ?? "http://localhost:3001";
