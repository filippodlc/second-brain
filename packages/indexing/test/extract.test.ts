import { describe, expect, it } from "vitest";
import { defaultExtractors, parseHtml, UnsupportedFormatError } from "../src/index.ts";
import { enc, makeDocx, makePdf } from "./fixtures.ts";

const extractors = defaultExtractors();

describe("estrazione del testo", () => {
  it("markdown: titoli, elenchi, codice e offset coerenti con il testo", async () => {
    const md = [
      "---",
      "titolo: ignorato",
      "---",
      "# Contratti",
      "",
      "Il rinnovo è annuale.",
      "",
      "## Rinnovi",
      "- primo punto",
      "- secondo punto",
      "",
      "```",
      "codice  con  spazi",
      "```",
      "Titolo setext",
      "=============",
      "Testo finale.",
    ].join("\n");
    const doc = await extractors.extract({ bytes: enc(md), mimeType: "text/markdown", name: "a.md" });
    expect(doc.blocks.map((b) => [b.kind, b.level ?? null, b.text])).toEqual([
      ["heading", 1, "Contratti"],
      ["paragraph", null, "Il rinnovo è annuale."],
      ["heading", 2, "Rinnovi"],
      ["list", null, "- primo punto\n- secondo punto"],
      ["code", null, "codice  con  spazi"],
      ["heading", 1, "Titolo setext"],
      ["paragraph", null, "Testo finale."],
    ]);
    for (const b of doc.blocks) expect(doc.text.slice(b.start, b.end)).toBe(b.text);
    expect(doc.title).toBe("Contratti");
  });

  it("html: scarta script e stili, decodifica le entità, unisce righe di tabella", () => {
    const { blocks, title } = parseHtml(
      `<html><head><title>Guida &amp; note</title><style>p{}</style></head><body>
        <h1>Ferie</h1><p>Si chiedono con 10&nbsp;giorni d&#39;anticipo.</p><script>alert(1)</script>
        <ul><li>uno</li><li>due</li></ul>
        <table><tr><th>Ruolo</th><th>Giorni</th></tr><tr><td>Impiegato</td><td>26</td></tr></table>
        <!-- commento --></body></html>`,
    );
    expect(title).toBe("Guida & note");
    expect(blocks).toEqual([
      { kind: "heading", level: 1, text: "Ferie" },
      { kind: "paragraph", text: "Si chiedono con 10 giorni d'anticipo." },
      { kind: "list", text: "- uno\n- due" },
      { kind: "table", text: "Ruolo | Giorni\nImpiegato | 26" },
    ]);
  });

  it("pdf: una pagina per blocco nel locator, titoli numerati riconosciuti", async () => {
    const bytes = await makePdf([
      ["1. Ambito", "", "Il contratto riguarda la fornitura di servizi."],
      ["2. Durata", "", "La durata è di 24 mesi dalla firma."],
    ]);
    const doc = await extractors.extract({ bytes, mimeType: "application/pdf", name: "contratto.pdf" });
    expect(doc.pageCount).toBe(2);
    const durata = doc.blocks.find((b) => b.text.includes("24 mesi"));
    expect(durata?.page).toBe(2);
    expect(doc.blocks.filter((b) => b.kind === "heading").map((b) => b.text)).toEqual(["1. Ambito", "2. Durata"]);
  });

  it("docx: titoli dagli stili del documento", async () => {
    const bytes = await makeDocx([
      { text: "Onboarding", style: "Heading1" },
      { text: "Il primo giorno si consegna il badge." },
      { text: "Accessi", style: "Heading2" },
      { text: "Le credenziali arrivano via email." },
    ]);
    const doc = await extractors.extract({
      bytes,
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      name: "onboarding.docx",
    });
    expect(doc.blocks.map((b) => [b.kind, b.level ?? null, b.text])).toEqual([
      ["heading", 1, "Onboarding"],
      ["paragraph", null, "Il primo giorno si consegna il badge."],
      ["heading", 2, "Accessi"],
      ["paragraph", null, "Le credenziali arrivano via email."],
    ]);
  });

  it("rifiuta i formati non supportati", async () => {
    await expect(
      extractors.extract({ bytes: enc("x"), mimeType: "image/png", name: "foto.png" }),
    ).rejects.toBeInstanceOf(UnsupportedFormatError);
  });
});
