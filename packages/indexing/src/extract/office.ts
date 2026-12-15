import mammoth from "mammoth";
import { extractText, getDocumentProxy } from "unpdf";
import { parseHtml } from "./html.ts";
import { paragraphs } from "./text.ts";
import { buildDocument, type ExtractInput, type ExtractedDocument, type RawBlock, type TextExtractor } from "./types.ts";

const PDF_MIME = "application/pdf";
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/** Titoli numerati tipici dei documenti aziendali: "1. Ambito", "2.3 Rinnovi", "Art. 4 - Recesso". */
const NUMBERED_HEADING = /^((\d+(\.\d+)*\.?)|(art(icolo)?\.?\s*\d+[a-z]?\s*[-–.:]?))\s+\S.{0,90}$/i;

/**
 * pdf.js restituisce una riga per riga visiva, senza righe vuote tra i paragrafi: le righe tra due titoli
 * formano un blocco, che il chunking divide per frasi se è troppo lungo.
 */
function pdfPageBlocks(text: string, page: number): RawBlock[] {
  const out: RawBlock[] = [];
  for (const para of paragraphs(text, page)) {
    let buf: string[] = [];
    const flush = () => {
      if (buf.length) out.push({ kind: "paragraph", text: buf.join("\n"), page });
      buf = [];
    };
    for (const raw of para.text.split("\n")) {
      const t = raw.trim();
      if (t && !/[.;:,]$/.test(t) && NUMBERED_HEADING.test(t)) {
        flush();
        const depth = t.match(/^\d+(\.\d+)*/)?.[0].split(".").filter(Boolean).length ?? 1;
        out.push({ kind: "heading", level: Math.min(depth, 6), text: t, page });
      } else buf.push(raw);
    }
    flush();
  }
  return out;
}

/**
 * PDF con testo (pdf.js tramite unpdf), pagina per pagina: la pagina finisce nel locator delle citazioni.
 * I PDF scansionati non hanno testo e richiedono OCR (servizio gestito, non incluso).
 */
export class PdfExtractor implements TextExtractor {
  readonly name = "pdf";

  supports(mimeType: string, name: string): boolean {
    return mimeType === PDF_MIME || /\.pdf$/i.test(name);
  }

  async extract(input: ExtractInput): Promise<ExtractedDocument> {
    const pdf = await getDocumentProxy(new Uint8Array(input.bytes));
    try {
      const { totalPages, text } = await extractText(pdf, { mergePages: false });
      const blocks = text.flatMap((pageText, i) => pdfPageBlocks(pageText, i + 1));
      const doc = buildDocument(blocks, { pageCount: totalPages });
      if (!doc.text) throw new Error(`il PDF ${input.name} non contiene testo: serve l'OCR`);
      return doc;
    } finally {
      await pdf.loadingTask.destroy();
    }
  }
}

/** Word .docx tramite mammoth: titoli, paragrafi, elenchi e tabelle dagli stili del documento. */
export class DocxExtractor implements TextExtractor {
  readonly name = "docx";

  supports(mimeType: string, name: string): boolean {
    return mimeType === DOCX_MIME || /\.docx$/i.test(name);
  }

  async extract(input: ExtractInput): Promise<ExtractedDocument> {
    const { value } = await mammoth.convertToHtml({ buffer: Buffer.from(input.bytes) });
    return buildDocument(parseHtml(value).blocks);
  }
}
