import type { ReactNode } from "react";

/**
 * Markdown essenziale dei concept OKF (titoli, elenchi, paragrafi, grassetto, note a piè di pagina [^id])
 * reso come elementi React, senza HTML grezzo. `noteKinds` distingue le note firmate da un utente.
 */
export function Markdown({ text, noteKinds = {} }: { text: string; noteKinds?: Record<string, "document" | "note"> }) {
  const defs: Array<{ id: string; text: string }> = [];
  const blocks: ReactNode[] = [];
  let para: string[] = [];
  let list: string[] = [];
  const flush = () => {
    if (para.length) blocks.push(<p key={blocks.length}>{inline(para.join(" "), noteKinds)}</p>);
    if (list.length) blocks.push(<ul key={blocks.length}>{list.map((l, i) => <li key={i}>{inline(l, noteKinds)}</li>)}</ul>);
    para = [];
    list = [];
  };
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const def = line.match(/^\[\^([^\]]+)\]:\s*(.*)$/);
    if (def) {
      defs.push({ id: def[1]!, text: def[2]! });
      continue;
    }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (!line) flush();
    else if (h) {
      flush();
      blocks.push(h[1]!.length <= 2 ? <h3 key={blocks.length}>{h[2]}</h3> : <h4 key={blocks.length}>{h[2]}</h4>);
    } else if (/^[-*+]\s+/.test(line)) {
      if (para.length) flush();
      list.push(line.replace(/^[-*+]\s+/, ""));
    } else {
      if (list.length) flush();
      para.push(line);
    }
  }
  flush();
  return (
    <div className="md">
      {blocks}
      {defs.length > 0 && (
        <ol className="notes">
          {defs.map((d) => (
            <li key={d.id} className={noteKinds[d.id] === "note" ? "note-human" : undefined}>
              <code>{d.id}</code> {d.text}
              {noteKinds[d.id] === "note" && <span className="badge warn">dichiarazione, non documento</span>}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function inline(s: string, noteKinds: Record<string, string>): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /\[\^([^\]]+)\]|\*\*([^*]+)\*\*/g;
  let last = 0;
  for (const m of s.matchAll(re)) {
    if (m.index! > last) out.push(s.slice(last, m.index));
    if (m[1]) out.push(<sup key={m.index} className={noteKinds[m[1]] === "note" ? "ref ref-note" : "ref"}>{m[1]}</sup>);
    else out.push(<strong key={m.index}>{m[2]}</strong>);
    last = m.index! + m[0].length;
  }
  if (last < s.length) out.push(s.slice(last));
  return out;
}
