"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "../lib/api.ts";
import { Diff, type DiffLine } from "./Diff.tsx";
import { Markdown } from "./Markdown.tsx";

interface CorrectionItem {
  id: string;
  conceptId: string;
  path: string;
  title: string | null;
  proposerName: string;
  comment: string;
  sourceType: string;
  conflicts: Array<{ sentence: string }>;
  createdAt: string;
}
interface CorrectionDetail {
  id: string;
  currentBody: string | null;
  body: string;
  diff: DiffLine[];
  comment: string;
  sourceType: string;
  conflicts: Array<{ sentence: string; sourceKeys: string[] }>;
}
interface ClaimItem {
  id: string;
  conceptId: string;
  path: string;
  title: string | null;
  claim: string;
  sourceKey: string;
  reason: string;
  evidence: string | null;
}
interface StaleItem {
  id: string;
  path: string;
  title: string | null;
  staleSince: string;
  staleAfter: string | null;
  currentVersion: number;
}

const SOURCE_LABEL: Record<string, string> = {
  note: "nota dell'utente",
  document: "documento più recente",
  superseded: "documento indicato come superato",
};

/** Coda di revisione: correzioni dalla chat, citazioni incerte del fact checking, concept scaduti. */
export function Review() {
  const [tab, setTab] = useState<"corrections" | "claims" | "stale">("corrections");
  const [corrections, setCorrections] = useState<CorrectionItem[]>([]);
  const [claims, setClaims] = useState<ClaimItem[]>([]);
  const [stale, setStale] = useState<StaleItem[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [c, r, s] = await Promise.all([
        api<{ corrections: CorrectionItem[] }>("/corrections?scope=review"),
        api<{ items: ClaimItem[] }>("/reviews"),
        api<{ concepts: StaleItem[] }>("/stale"),
      ]);
      setCorrections(c.corrections);
      setClaims(r.items);
      setStale(s.concepts);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => void load(), [load]);

  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    }
    await load();
  };

  return (
    <section>
      <h1>Revisione</h1>
      <div className="tabs">
        <button className={tab === "corrections" ? "active" : ""} onClick={() => setTab("corrections")}>
          Correzioni ({corrections.length})
        </button>
        <button className={tab === "claims" ? "active" : ""} onClick={() => setTab("claims")}>
          Citazioni incerte ({claims.length})
        </button>
        <button className={tab === "stale" ? "active" : ""} onClick={() => setTab("stale")}>
          Concept scaduti ({stale.length})
        </button>
      </div>
      {error && <p className="error">{error}</p>}

      {tab === "corrections" && (
        <>
          {corrections.length === 0 && <p className="muted">Nessuna correzione da rivedere.</p>}
          {corrections.map((c) => (
            <CorrectionCard key={c.id} item={c} onDecide={(decision, note) => act(() => api(`/corrections/${c.id}/decision`, { body: { decision, note } }))} />
          ))}
        </>
      )}

      {tab === "claims" && (
        <>
          {claims.length === 0 && <p className="muted">Nessuna citazione da rivedere.</p>}
          {claims.map((c) => (
            <div key={c.id} className="card stack">
              <div>
                <Link href={`/concetti/${c.conceptId}`}>{c.title ?? c.path}</Link>
                <span className="badge warn">{c.reason}</span>
              </div>
              <div>{c.claim}</div>
              {c.evidence && <div className="small muted">Dalla fonte {c.sourceKey}: {c.evidence}</div>}
              <div className="row">
                <button onClick={() => act(() => api(`/reviews/${c.id}`, { body: { decision: "approve" } }))}>La fonte la sostiene</button>
                <button className="danger" onClick={() => act(() => api(`/reviews/${c.id}`, { body: { decision: "reject" } }))}>
                  Rifiuta
                </button>
              </div>
            </div>
          ))}
        </>
      )}

      {tab === "stale" && (
        <>
          {stale.length === 0 && <p className="muted">Nessun concept scaduto.</p>}
          {stale.map((s) => (
            <div key={s.id} className="card stack">
              <div>
                <Link href={`/concetti/${s.id}`}>{s.title ?? s.path}</Link>
                <span className="badge warn">scaduto dal {fmtDate(s.staleSince)}</span>
              </div>
              <div className="row">
                <button onClick={() => act(() => api(`/concepts/${s.id}/confirm`, { body: { expectedVersion: s.currentVersion, days: 180 } }))}>
                  Ancora valido (rivedi tra 6 mesi)
                </button>
                <Link href={`/concetti/${s.id}`}>Correggi</Link>
                <button className="danger" onClick={() => act(() => api(`/concepts/${s.id}/deprecate`, { body: { expectedVersion: s.currentVersion } }))}>
                  Depreca
                </button>
              </div>
            </div>
          ))}
        </>
      )}
    </section>
  );
}

function CorrectionCard({ item, onDecide }: { item: CorrectionItem; onDecide: (d: "approve" | "reject", note?: string) => Promise<void> }) {
  const [detail, setDetail] = useState<CorrectionDetail | null>(null);
  const [note, setNote] = useState("");
  useEffect(() => {
    api<{ correction: CorrectionDetail }>(`/corrections/${item.id}`)
      .then((r) => setDetail(r.correction))
      .catch(() => undefined);
  }, [item.id]);
  return (
    <div className="card stack">
      <div>
        <Link href={`/concetti/${item.conceptId}`}>{item.title ?? item.path}</Link>
        <span className="badge">{SOURCE_LABEL[item.sourceType] ?? item.sourceType}</span>
        {item.conflicts.length > 0 && <span className="badge warn">contraddice documenti validi</span>}
      </div>
      <div className="small">
        <strong>{item.proposerName}</strong>, {fmtDate(item.createdAt)}: {item.comment}
      </div>
      {detail && (
        <>
          <div className="side-by-side">
            <div>
              <div className="small muted">Versione attuale</div>
              {detail.currentBody !== null ? <Markdown text={detail.currentBody} /> : <p className="muted">non disponibile</p>}
            </div>
            <div>
              <div className="small muted">Versione proposta</div>
              <Markdown text={detail.body} />
            </div>
          </div>
          <details>
            <summary className="small">Differenza</summary>
            <Diff lines={detail.diff} />
          </details>
        </>
      )}
      <input placeholder="Nota per chi ha proposto (facoltativa)" value={note} onChange={(e) => setNote(e.target.value)} />
      <div className="row">
        <button onClick={() => onDecide("approve", note || undefined)}>Approva e pubblica</button>
        <button className="danger" onClick={() => onDecide("reject", note || undefined)}>
          Rifiuta
        </button>
      </div>
    </div>
  );
}
