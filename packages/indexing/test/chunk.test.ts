import { describe, expect, it } from "vitest";
import { buildDocument, chunkDocument, embeddingText, parseMarkdown } from "../src/index.ts";

const md = (s: string) => buildDocument(parseMarkdown(s));

describe("chunking strutturale", () => {
  it("divide per sezioni e conserva il percorso dei titoli", () => {
    const doc = md(
      [
        "# Contratti",
        "Introduzione ai contratti. ".repeat(10),
        "## Rinnovi",
        "Il rinnovo è annuale e tacito. ".repeat(10),
        "## Recesso",
        "Il recesso va comunicato con 60 giorni di preavviso. ".repeat(10),
        "# Fatture",
        "Le fatture si emettono a fine mese. ".repeat(10),
      ].join("\n\n"),
    );
    const chunks = chunkDocument(doc, { maxChars: 1000, minChars: 100 });
    expect(chunks.map((c) => c.headingPath)).toEqual([
      ["Contratti"],
      ["Contratti", "Rinnovi"],
      ["Contratti", "Recesso"],
      ["Fatture"],
    ]);
    expect(chunks.map((c) => c.ordinal)).toEqual([0, 1, 2, 3]);
    for (const c of chunks) {
      expect(doc.text.slice(c.locator.start!, c.locator.end!)).toBe(c.content);
    }
  });

  it("spezza le sezioni lunghe senza superare il limite e unisce quelle brevi", () => {
    const long = Array.from({ length: 40 }, (_, i) => `Frase numero ${i} della procedura.`).join(" ");
    const doc = md(["# A", "breve.", "# B", "anche breve.", "# C", long].join("\n\n"));
    const chunks = chunkDocument(doc, { maxChars: 300, minChars: 50 });
    expect(chunks[0]!.content).toBe("breve.\n\nanche breve.");
    // titoli diversi: resta il prefisso comune (nessuno)
    expect(chunks[0]!.headingPath).toEqual([]);
    const rest = chunks.slice(1);
    expect(rest.length).toBeGreaterThan(3);
    for (const c of rest) {
      expect(c.content.length).toBeLessThanOrEqual(300);
      expect(c.headingPath).toEqual(["C"]);
    }
    expect(rest.map((c) => c.content).join(" ")).toBe(long);
  });

  it("l'hash dipende da contenuto e titoli, così i chunk invariati si riconoscono", () => {
    const a = chunkDocument(md("# T\n\nuguale"));
    const b = chunkDocument(md("# T\n\nuguale"));
    const c = chunkDocument(md("# Altro\n\nuguale"));
    expect(a[0]!.contentHash).toBe(b[0]!.contentHash);
    expect(a[0]!.contentHash).not.toBe(c[0]!.contentHash);
    expect(embeddingText(a[0]!)).toBe("T\n\nuguale");
  });

  it("riporta la pagina di inizio per i documenti impaginati", () => {
    const doc = buildDocument([
      { kind: "heading", level: 1, text: "Uno", page: 1 },
      { kind: "paragraph", text: "testo pagina due", page: 2 },
    ]);
    expect(chunkDocument(doc)[0]!.locator).toMatchObject({ page: 2 });
  });
});
