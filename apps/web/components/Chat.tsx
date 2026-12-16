"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api.ts";
import { CorrectionPanel } from "./CorrectionPanel.tsx";
import { Markdown } from "./Markdown.tsx";

interface Citation {
  marker: string;
  documentId: string;
  documentName: string;
  headingPath: string[];
  path: string[];
  locator: { page?: number };
  snippet: string;
}
interface Message {
  id: string;
  role: "user" | "assistant";
  content: string;
  found: boolean | null;
  citations: Citation[];
  conceptIds: string[];
  feedback: "up" | "down" | null;
  revoked: boolean;
}
interface Conversation {
  id: string;
  title: string;
  updatedAt: string;
}

/** Chat con risposte citate: conversazioni salvate, citazioni ai passaggi, valutazione e correzioni. */
export function Chat() {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [correcting, setCorrecting] = useState<string | null>(null);

  const loadList = useCallback(async () => {
    const r = await api<{ conversations: Conversation[] }>("/conversations");
    setConversations(r.conversations);
    return r.conversations;
  }, []);

  const open = useCallback(async (id: string) => {
    setActive(id);
    setCorrecting(null);
    const r = await api<{ messages: Message[] }>(`/conversations/${id}`);
    setMessages(r.messages);
  }, []);

  useEffect(() => {
    loadList()
      .then((list) => (list[0] ? open(list[0].id) : undefined))
      .catch((e: Error) => setError(e.message));
  }, [loadList, open]);

  const newConversation = async () => {
    const r = await api<{ conversation: Conversation }>("/conversations", { body: {} });
    await loadList();
    setActive(r.conversation.id);
    setMessages([]);
  };

  const send = async () => {
    const content = draft.trim();
    if (content.length < 3 || busy) return;
    setBusy(true);
    setError(null);
    try {
      let id = active;
      if (!id) {
        id = (await api<{ conversation: Conversation }>("/conversations", { body: {} })).conversation.id;
        setActive(id);
      }
      setMessages((m) => [...m, { id: "pending", role: "user", content, found: null, citations: [], conceptIds: [], feedback: null, revoked: false }]);
      setDraft("");
      await api(`/conversations/${id}/messages`, { body: { content } });
      await open(id);
      await loadList();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const rate = async (m: Message, rating: "up" | "down") => {
    const next = m.feedback === rating ? null : rating;
    await api(`/messages/${m.id}/feedback`, { body: { rating: next } });
    setMessages((all) => all.map((x) => (x.id === m.id ? { ...x, feedback: next } : x)));
    if (next === "down") setCorrecting(m.id);
  };

  return (
    <div className="chat">
      <aside className="sidebar">
        <button onClick={newConversation} className="secondary" style={{ width: "100%", marginBottom: "0.75rem" }}>
          Nuova conversazione
        </button>
        {conversations.map((c) => (
          <a key={c.id} href="#" className={c.id === active ? "active" : ""} onClick={(e) => (e.preventDefault(), open(c.id))} title={c.title}>
            {c.title}
          </a>
        ))}
      </aside>
      <section>
        {messages.length === 0 && <p className="muted">Fai una domanda sui documenti a cui hai accesso. Ogni risposta cita i passaggi da cui viene.</p>}
        {messages.map((m) => (
          <div key={m.id} className={`msg ${m.role}`}>
            {m.role === "user" ? (
              <div className="bubble">{m.content}</div>
            ) : (
              <div className="bubble">
                <Markdown text={m.content} />
                {m.citations.length > 0 && (
                  <ol className="citations">
                    {m.citations.map((c) => (
                      <li key={c.marker}>
                        <strong>{c.documentName}</strong>
                        {c.headingPath.length > 0 && <> · {c.headingPath.join(" › ")}</>}
                        {c.locator.page && <> · p. {c.locator.page}</>}
                        <div className="muted">{c.snippet}</div>
                      </li>
                    ))}
                  </ol>
                )}
                {m.conceptIds.length > 0 && (
                  <div className="small" style={{ marginTop: "0.5rem" }}>
                    Approfondisci:{" "}
                    {m.conceptIds.map((id, i) => (
                      <Link key={id} href={`/concetti/${id}`} style={{ marginRight: "0.5rem" }}>
                        concept {i + 1}
                      </Link>
                    ))}
                  </div>
                )}
                {!m.revoked && (
                  <div className="row small" style={{ marginTop: "0.5rem" }}>
                    <button className={m.feedback === "up" ? "" : "secondary"} onClick={() => rate(m, "up")}>
                      Utile
                    </button>
                    <button className={m.feedback === "down" ? "" : "secondary"} onClick={() => rate(m, "down")}>
                      Non corretta
                    </button>
                    {m.conceptIds.length > 0 && (
                      <button className="link" onClick={() => setCorrecting(correcting === m.id ? null : m.id)}>
                        Correggi la knowledge base
                      </button>
                    )}
                  </div>
                )}
                {correcting === m.id && (
                  <CorrectionPanel messageId={m.id} conceptIds={m.conceptIds} citedDocuments={m.citations} onClose={() => setCorrecting(null)} />
                )}
              </div>
            )}
          </div>
        ))}
        {busy && <p className="muted">Cerco nei documenti...</p>}
        {error && <p className="error">{error}</p>}
        <div className="composer">
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="Scrivi una domanda"
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <button onClick={send} disabled={busy || draft.trim().length < 3}>
            Invia
          </button>
        </div>
      </section>
    </div>
  );
}
