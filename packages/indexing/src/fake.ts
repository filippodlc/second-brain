import type { FakeJsonResponder } from "@sb/models";

/**
 * Risposte deterministiche per il fornitore finto, coerenti con gli schemi dei compiti di indicizzazione.
 * Servono per sviluppo senza chiavi e per i test: estraggono testo e marcatori dal prompt.
 */
export const fakeIndexingResponder: FakeJsonResponder = (task, req) => {
  const inner = req.prompt.replace(/^<documento[^>]*>\n?|\n?<\/documento>$/g, "");
  const firstSentence = (s: string) => (s.match(/[^.!?\n]+[.!?]?/)?.[0] ?? "").trim();
  switch (task) {
    case "chunk_summary":
      return { summary: firstSentence(inner).slice(0, 300) };
    case "section_summary":
    case "concept_extraction": {
      const items = [...inner.matchAll(/^\[([^\]]+)\](?: \([^)]*\))? (.*)$/gm)].map((m) => ({ marker: m[1]!, text: m[2]! }));
      const cite = (i: { marker: string; text: string }) =>
        /^c\d+$/.test(i.marker) ? `${i.text.replace(/\s*$/, "")} [^${i.marker}]` : i.text;
      const summary = items.map(cite).join(" ");
      if (task === "section_summary") return { summary };
      const typeList = req.system.match(/Vocabolario dei type: ([^.]+)\./)?.[1]?.split(", ") ?? ["Processo"];
      const first = items[0];
      const title = req.prompt.match(/<documento nome="([^"]+)"/)?.[1]?.replace(/\.[a-z0-9]+$/i, "") ?? "Documento";
      return {
        summary,
        concepts: first
          ? [{ type: typeList[0], title, description: firstSentence(first.text), tags: ["generato"], body: summary }]
          : [],
      };
    }
    case "folder_index": {
      const refs = [...req.prompt.matchAll(/<elemento ref="([^"]+)"[^>]*nome="([^"]+)">\n([^\n]*)/g)];
      return {
        overview: `Contiene ${refs.length} elementi.`,
        items: refs.map((m) => ({ ref: m[1]!, description: firstSentence(m[3]!) || m[2]! })),
      };
    }
    case "folder_split": {
      // nome = parola più frequente nei nomi dei documenti del gruppo
      const groups = [...req.prompt.matchAll(/<gruppo id="([^"]+)"[^>]*>\n([\s\S]*?)\n<\/gruppo>/g)];
      return {
        groups: groups.map((g) => {
          const counts = new Map<string, number>();
          for (const line of g[2]!.split("\n")) {
            const name = line.replace(/^- /, "").split(":")[0]!.replace(/\.[a-z0-9]+$/i, "");
            for (const w of name.toLowerCase().match(/\p{L}{4,}/gu) ?? []) counts.set(w, (counts.get(w) ?? 0) + 1);
          }
          const top = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
          return { group: g[1]!, name: top ? top[0]!.toUpperCase() + top.slice(1) : `Gruppo ${g[1]}` };
        }),
      };
    }
    default:
      throw new Error(`fakeIndexingResponder: compito non gestito ${task}`);
  }
};
