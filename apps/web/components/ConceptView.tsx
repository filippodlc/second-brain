"use client";

import { useCallback, useEffect, useState } from "react";
import { api, ApiError, fmtDate } from "../lib/api.ts";
import { Diff, type DiffLine } from "./Diff.tsx";
import { Markdown } from "./Markdown.tsx";

interface Concept {
  id: string;
  path: string;
  type: string;
  title: string | null;
  status: string;
  currentVersion: number;
  humanEdited: boolean;
  staleSince: string | null;
  body: string;
  frontmatter: { description?: string; verified?: unknown; stale_after?: string; generated?: { by: string; at: string } };
  sources: Array<{ sourceKey: string; kind: "document" | "note"; verificationStatus: string; documentId: string | null; noteText: string | null }>;
}
interface Version {
  version: number;
  generatedBy: string;
  generatedAt: string;
  changeNote: string | null;
}

const VERIFICATION: Record<string, [string, string]> = {
  machine_confirmed: ["confermata da macchina", "ok"],
  human_reviewed: ["revisionata da umano", "ok"],
  in_review: ["in revisione", "warn"],
  rejected: ["rifiutata", "bad"],
  unverified: ["non verificata", ""],
};

/** Concept OKF: corpo con note, fonti con esito della verifica, storico delle versioni e editor. */
export function ConceptView({ id }: { id: string }) {
  const [concept, setConcept] = useState<Concept | null>(null);
  const [versions, setVersions] = useState<Version[]>([]);
  const [diff, setDiff] = useState<{ from: number; to: number; diff: DiffLine[] } | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [note, setNote] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [c, v] = await Promise.all([api<{ concept: Concept }>(`/concepts/${id}`), api<{ versions: Version[] }>(`/concepts/${id}/versions`)]);
      setConcept(c.concept);
      setVersions(v.versions);
    } catch (e) {
      setError(e instanceof ApiError && e.status === 404 ? "Concept non trovato o non accessibile." : (e as Error).message);
    }
  }, [id]);
  useEffect(() => void load(), [load]);

  const showDiff = async (to: number) => setDiff(await api(`/concepts/${id}/diff?to=${to}`));

  const save = async () => {
    if (!concept) return;
    setError(null);
    try {
      const r = await api<{ version: number }>(`/concepts/${id}`, {
        method: "PUT",
        body: { expectedVersion: concept.currentVersion, body: draft, changeNote: note || undefined },
      });
      setEditing(false);
      setMessage(`Salvata la versione ${r.version}: il fact checking la verificherà a breve.`);
      await load();
    } catch (e) {
      // conflitto: qualcuno ha pubblicato una versione nel frattempo, la bozza resta
      setError(e instanceof ApiError && e.status === 409 ? `${e.message}. Ricarica il concept e riapplica la modifica.` : (e as Error).message);
    }
  };

  if (error && !concept) return <p className="error">{error}</p>;
  if (!concept) return <p className="muted">Carico...</p>;
  const noteKinds = Object.fromEntries(concept.sources.map((s) => [s.sourceKey, s.kind]));
  const verified = concept.frontmatter.verified !== undefined;

  return (
    <section>
      <h1>
        {concept.title ?? concept.path}
        <span className="badge">{concept.type}</span>
        <span className={`badge ${concept.status === "deprecated" ? "bad" : ""}`}>{concept.status}</span>
        {verified ? <span className="badge ok">verificato</span> : <span className="badge warn">non verificato</span>}
        {concept.humanEdited && <span className="badge">corretto a mano</span>}
        {concept.staleSince && <span className="badge warn">da riconfermare</span>}
      </h1>
      <p className="muted small">
        {concept.path} · versione {concept.currentVersion}
        {concept.frontmatter.generated && (
          <>
            {" "}
            · scritta da {concept.frontmatter.generated.by} il {fmtDate(concept.frontmatter.generated.at)}
          </>
        )}
        {concept.frontmatter.stale_after && <> · da rivedere entro il {concept.frontmatter.stale_after}</>}
      </p>
      {concept.frontmatter.description && <p>{concept.frontmatter.description}</p>}
      {message && <p className="small">{message}</p>}
      {error && <p className="error">{error}</p>}

      {editing ? (
        <div className="stack">
          <textarea value={draft} onChange={(e) => setDraft(e.target.value)} style={{ minHeight: "18rem", fontFamily: "ui-monospace, monospace" }} />
          <input placeholder="Cosa cambia (facoltativo)" value={note} onChange={(e) => setNote(e.target.value)} />
          <p className="small muted">Ogni frase deve citare una fonte esistente con [^id]. Salvando nasce una nuova versione, che torna non verificata finché il fact checking non la conferma.</p>
          <div className="row">
            <button onClick={save}>Salva nuova versione</button>
            <button className="secondary" onClick={() => setEditing(false)}>
              Annulla
            </button>
          </div>
        </div>
      ) : (
        <div className="card">
          <Markdown text={concept.body} noteKinds={noteKinds} />
          <button className="secondary" onClick={() => (setDraft(concept.body), setEditing(true), setMessage(null))}>
            Modifica
          </button>
        </div>
      )}

      <h2>Fonti</h2>
      <ul>
        {concept.sources.map((s) => {
          const [label, cls] = VERIFICATION[s.verificationStatus] ?? [s.verificationStatus, ""];
          return (
            <li key={s.sourceKey} className="small">
              <code>{s.sourceKey}</code> {s.kind === "note" ? <span className="badge warn">nota firmata</span> : <span className="badge">documento</span>}
              <span className={`badge ${cls}`}>{label}</span>
              {s.kind === "note" && s.noteText && <div className="muted">{s.noteText}</div>}
            </li>
          );
        })}
      </ul>

      <h2>Versioni</h2>
      <ul>
        {versions.map((v) => (
          <li key={v.version} className="small">
            v{v.version} · {v.generatedBy} · {fmtDate(v.generatedAt)}
            {v.changeNote && <> · {v.changeNote}</>}
            {v.version > 1 && (
              <button className="link" style={{ marginLeft: "0.5rem" }} onClick={() => showDiff(v.version)}>
                differenze
              </button>
            )}
          </li>
        ))}
      </ul>
      {diff && (
        <>
          <p className="small muted">
            Dalla versione {diff.from} alla {diff.to}
          </p>
          <Diff lines={diff.diff} />
        </>
      )}
    </section>
  );
}
