"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "../lib/api.ts";

interface Space {
  id: string;
  name: string;
  canWrite: boolean;
  following: boolean;
}
interface LogEntry {
  id: number;
  conceptId: string | null;
  conceptPath: string | null;
  action: string;
  actor: string;
  summary: string;
  createdAt: string;
}

/** Space leggibili: seguirli per ricevere le notifiche, e il loro log.md. */
export function Spaces() {
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [log, setLog] = useState<LogEntry[]>([]);

  const load = useCallback(async () => setSpaces((await api<{ spaces: Space[] }>("/spaces")).spaces), []);
  useEffect(() => void load(), [load]);
  useEffect(() => {
    if (selected) void api<{ entries: LogEntry[] }>(`/spaces/${selected}/log?limit=100`).then((r) => setLog(r.entries));
  }, [selected]);

  const toggle = async (s: Space) => {
    await api(`/spaces/${s.id}/follow`, { method: s.following ? "DELETE" : "PUT" });
    await load();
  };

  return (
    <section>
      <h1>Space</h1>
      {spaces.map((s) => (
        <div key={s.id} className="card row between">
          <div>
            <strong>{s.name}</strong>
            {s.canWrite && <span className="badge">puoi modificare</span>}
          </div>
          <div className="row">
            <button className="link" onClick={() => setSelected(s.id)}>
              log.md
            </button>
            <button className={s.following ? "secondary" : ""} onClick={() => toggle(s)}>
              {s.following ? "Smetti di seguire" : "Segui"}
            </button>
          </div>
        </div>
      ))}
      {selected && (
        <>
          <h2>Modifiche recenti</h2>
          {log.length === 0 && <p className="muted">Nessuna modifica.</p>}
          <ul>
            {log.map((e) => (
              <li key={e.id} className="small">
                {fmtDate(e.createdAt)} · <strong>{e.action}</strong>{" "}
                {e.conceptId && e.conceptPath && <Link href={`/concetti/${e.conceptId}`}>{e.conceptPath}</Link>}: {e.summary}{" "}
                <span className="muted">({e.actor})</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
