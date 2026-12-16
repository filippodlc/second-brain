"use client";

import { useEffect, useState } from "react";
import { api } from "../lib/api.ts";
import { Diff, type DiffLine } from "./Diff.tsx";

interface Proposal {
  id: string;
  conceptId: string;
  summary: string;
  diff: DiffLine[];
  conflicts: Array<{ sentence: string; sourceKeys: string[] }>;
  publishPath: "direct" | "review";
  reviewers: number;
}

type SourceType = "note" | "document" | "superseded";

/**
 * Correzione dalla chat: l'utente dice cosa non va e da dove viene la correzione; il modello prepara una
 * proposta, mostrata come differenza. Nulla si pubblica senza la conferma esplicita.
 */
export function CorrectionPanel(props: {
  messageId: string;
  conceptIds: string[];
  citedDocuments: Array<{ documentId: string; documentName: string }>;
  onClose: () => void;
}) {
  const [concepts, setConcepts] = useState<Array<{ id: string; title: string | null; path: string }>>([]);
  const [documents, setDocuments] = useState<Array<{ id: string; name: string; status: string }>>([]);
  const [conceptId, setConceptId] = useState(props.conceptIds[0] ?? "");
  const [comment, setComment] = useState("");
  const [sourceType, setSourceType] = useState<SourceType>("note");
  const [documentId, setDocumentId] = useState("");
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    Promise.all(props.conceptIds.map((id) => api<{ concept: { id: string; title: string | null; path: string } }>(`/concepts/${id}`).then((r) => r.concept).catch(() => null)))
      .then((list) => setConcepts(list.filter((c): c is NonNullable<typeof c> => c !== null)))
      .catch(() => undefined);
    api<{ documents: Array<{ id: string; name: string; status: string }> }>("/documents")
      .then((r) => setDocuments(r.documents))
      .catch(() => undefined);
  }, [props.conceptIds]);

  const cited = [...new Map(props.citedDocuments.map((d) => [d.documentId, d.documentName])).entries()];

  const propose = async () => {
    setBusy(true);
    setError(null);
    try {
      const source = sourceType === "note" ? { type: "note" } : { type: sourceType, documentId };
      const r = await api<{ correction: Proposal }>("/corrections", { body: { messageId: props.messageId, conceptId, comment, source } });
      setProposal(r.correction);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const submit = async () => {
    if (!proposal) return;
    setBusy(true);
    try {
      const r = await api<{ status: string; version?: number }>(`/corrections/${proposal.id}/submit`, { body: {} });
      setResult(r.status === "published" ? `Pubblicata come versione ${r.version}. Il fact checking la verificherà a breve.` : "Inviata ai responsabili dello space per la revisione.");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const discard = async () => {
    if (proposal) await api(`/corrections/${proposal.id}/decision`, { body: { decision: "reject" } }).catch(() => undefined);
    props.onClose();
  };

  if (result) {
    return (
      <div className="card" style={{ marginTop: "0.75rem" }}>
        <p>{result}</p>
        <button className="secondary" onClick={props.onClose}>
          Chiudi
        </button>
      </div>
    );
  }

  if (proposal) {
    return (
      <div className="card stack" style={{ marginTop: "0.75rem" }}>
        <strong>Modifica proposta</strong>
        <p className="small">{proposal.summary}</p>
        <Diff lines={proposal.diff} />
        {proposal.conflicts.length > 0 && (
          <div className="small">
            <span className="badge warn">contraddice documenti ancora validi</span>
            <ul>
              {proposal.conflicts.map((c, i) => (
                <li key={i}>{c.sentence}</li>
              ))}
            </ul>
          </div>
        )}
        <p className="small muted">
          {proposal.publishPath === "direct"
            ? "Hai il permesso di modifica: confermando, la nuova versione si pubblica e passa dal fact checking."
            : `Confermando, la proposta va in revisione ai responsabili dello space (${proposal.reviewers}), con le due versioni affiancate.`}
        </p>
        {error && <p className="error">{error}</p>}
        <div className="row">
          <button onClick={submit} disabled={busy}>
            {proposal.publishPath === "direct" ? "Conferma e pubblica" : "Invia in revisione"}
          </button>
          <button className="secondary" onClick={discard} disabled={busy}>
            Annulla
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="card stack" style={{ marginTop: "0.75rem" }}>
      <strong>Correggi la knowledge base</strong>
      {concepts.length > 1 && (
        <label>
          Concept da correggere
          <select value={conceptId} onChange={(e) => setConceptId(e.target.value)}>
            {concepts.map((c) => (
              <option key={c.id} value={c.id}>
                {c.title ?? c.path}
              </option>
            ))}
          </select>
        </label>
      )}
      <label>
        Cosa non è corretto
        <textarea value={comment} onChange={(e) => setComment(e.target.value)} placeholder="Per esempio: la procedura è cambiata a marzo, ora serve..." />
      </label>
      <label>
        Da dove viene la correzione
        <select value={sourceType} onChange={(e) => (setSourceType(e.target.value as SourceType), setDocumentId(""))}>
          <option value="note">Lo so per esperienza diretta (nota firmata da me)</option>
          <option value="document">Da un documento più recente già caricato</option>
          <option value="superseded">Il documento citato è superato</option>
        </select>
      </label>
      {sourceType === "document" && (
        <label>
          Documento
          <select value={documentId} onChange={(e) => setDocumentId(e.target.value)}>
            <option value="">Scegli...</option>
            {documents
              .filter((d) => d.status === "ready")
              .map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
          </select>
        </label>
      )}
      {sourceType === "superseded" && (
        <label>
          Documento superato
          <select value={documentId} onChange={(e) => setDocumentId(e.target.value)}>
            <option value="">Scegli...</option>
            {cited.map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
      )}
      {sourceType !== "document" && (
        <p className="small muted">Una nota è una dichiarazione, non un documento: resta segnalata finché un revisore non la conferma.</p>
      )}
      {error && <p className="error">{error}</p>}
      <div className="row">
        <button onClick={propose} disabled={busy || comment.trim().length < 5 || !conceptId || (sourceType !== "note" && !documentId)}>
          {busy ? "Preparo la proposta..." : "Prepara la proposta"}
        </button>
        <button className="secondary" onClick={props.onClose}>
          Annulla
        </button>
      </div>
    </div>
  );
}
