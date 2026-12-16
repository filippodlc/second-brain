"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { api, fmtDate } from "../lib/api.ts";

interface Notification {
  id: string;
  kind: string;
  title: string;
  body: string | null;
  resourceType: string | null;
  resourceId: string | null;
  readAt: string | null;
  createdAt: string;
}

const href = (n: Notification) =>
  n.resourceType === "concept" && n.resourceId
    ? `/concetti/${n.resourceId}`
    : n.resourceType === "correction"
      ? "/revisione"
      : n.resourceType === "document"
        ? "/space"
        : "#";

/**
 * Campanella delle notifiche, aggiornata in tempo reale dallo stream SSE dell'API (EventSource si
 * riconnette da solo se la connessione cade).
 */
export function Notifications() {
  const [items, setItems] = useState<Notification[]>([]);
  const [unread, setUnread] = useState(0);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    api<{ notifications: Notification[]; unread: number }>("/notifications?limit=20")
      .then((r) => {
        setItems(r.notifications);
        setUnread(r.unread);
      })
      .catch(() => undefined);
    const es = new EventSource("/api/sb/v1/events");
    es.addEventListener("unread", (e) => setUnread((JSON.parse((e as MessageEvent).data) as { unread: number }).unread));
    es.addEventListener("notification", (e) => {
      const n = JSON.parse((e as MessageEvent).data) as Notification;
      setItems((prev) => (prev.some((p) => p.id === n.id) ? prev : [n, ...prev].slice(0, 50)));
      setUnread((u) => u + 1);
    });
    return () => es.close();
  }, []);

  const markAll = async () => {
    await api("/notifications/read", { body: {} });
    setUnread(0);
    setItems((prev) => prev.map((n) => ({ ...n, readAt: n.readAt ?? new Date().toISOString() })));
  };

  return (
    <div className="bell">
      <button className="link" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        Notifiche{unread > 0 && <span className="count">{unread}</span>}
      </button>
      {open && (
        <div className="dropdown">
          <div className="row between">
            <strong>Notifiche</strong>
            {unread > 0 && (
              <button className="link" onClick={markAll}>
                Segna tutte come lette
              </button>
            )}
          </div>
          {items.length === 0 && <p className="muted">Nessuna notifica.</p>}
          {items.map((n) => (
            <Link key={n.id} href={href(n)} className={`notif ${n.readAt ? "" : "unread"}`} onClick={() => setOpen(false)}>
              <div>{n.title}</div>
              {n.body && <div className="muted small">{n.body}</div>}
              <div className="muted small">{fmtDate(n.createdAt)}</div>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
