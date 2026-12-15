import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { devSession } from "../../lib/session.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function login(form: FormData) {
  "use server";
  const orgId = String(form.get("orgId") ?? "").trim();
  const userId = String(form.get("userId") ?? "").trim();
  if (!UUID_RE.test(orgId) || !UUID_RE.test(userId)) redirect("/accesso?errore=1");
  const jar = await cookies();
  const opts = { httpOnly: true, sameSite: "lax" as const, path: "/" };
  jar.set("sb_org", orgId, opts);
  jar.set("sb_user", userId, opts);
  redirect("/");
}

/**
 * Accesso di sviluppo: si sceglie organizzazione e utente (l'API deve girare con AUTH_MODE=dev-headers).
 * In produzione questa pagina lascia il posto al login SSO OIDC.
 */
export default async function Accesso({ searchParams }: { searchParams: Promise<{ errore?: string }> }) {
  const session = await devSession();
  const { errore } = await searchParams;
  return (
    <section className="narrow">
      <h1>Accesso di sviluppo</h1>
      <p className="muted">
        Identificativi di organizzazione e utente, come negli header x-sb-org e x-sb-user dell&apos;API. Solo per
        sviluppo: in produzione l&apos;accesso passa dal login aziendale (SSO).
      </p>
      {errore && <p className="error">Identificativi non validi.</p>}
      <form action={login} className="stack">
        <label>
          Organizzazione
          <input name="orgId" defaultValue={session?.orgId} required />
        </label>
        <label>
          Utente
          <input name="userId" defaultValue={session?.userId} required />
        </label>
        <button type="submit">Entra</button>
      </form>
    </section>
  );
}
