export type BlockKind = "heading" | "paragraph" | "list" | "table" | "code";

/** Blocco di testo estratto, con la posizione nel documento originale. */
export interface Block {
  kind: BlockKind;
  text: string;
  /** Livello del titolo, da 1 a 6. */
  level?: number;
  /** Pagina (da 1) per i formati impaginati. */
  page?: number;
  /** Offset nel testo estratto (ExtractedDocument.text), utili come locator delle citazioni. */
  start: number;
  end: number;
}

export interface ExtractedDocument {
  /** Testo completo: i blocchi uniti da una riga vuota. */
  text: string;
  blocks: Block[];
  pageCount?: number;
  title?: string;
}

export interface ExtractInput {
  bytes: Uint8Array;
  mimeType: string;
  name: string;
}

/**
 * Estrazione del testo dietro un'interfaccia: oggi librerie Node, domani un servizio gestito
 * (Textract, Document AI) o un container Python, senza toccare il resto della pipeline.
 */
export interface TextExtractor {
  readonly name: string;
  supports(mimeType: string, name: string): boolean;
  extract(input: ExtractInput): Promise<ExtractedDocument>;
}

export class UnsupportedFormatError extends Error {
  constructor(
    readonly mimeType: string,
    readonly fileName: string,
  ) {
    super(`formato non supportato: ${mimeType} (${fileName})`);
    this.name = "UnsupportedFormatError";
  }
}

export type RawBlock = Omit<Block, "start" | "end">;

const normalize = (s: string) =>
  s
    .replace(/\r\n?/g, "\n")
    .replace(/[\t\f\v ]+/g, " ")
    .replace(/[ ]{2,}/g, " ")
    .replace(/ *\n */g, "\n")
    .trim();

/** Costruisce il documento estratto calcolando gli offset; scarta i blocchi vuoti. */
export function buildDocument(raw: readonly RawBlock[], extra: { pageCount?: number; title?: string } = {}): ExtractedDocument {
  const blocks: Block[] = [];
  let text = "";
  for (const b of raw) {
    const t = b.kind === "code" ? b.text.replace(/\r\n?/g, "\n").replace(/^\n+|\s+$/g, "") : normalize(b.text);
    if (!t) continue;
    if (text) text += "\n\n";
    const start = text.length;
    text += t;
    blocks.push({ ...b, text: t, start, end: text.length });
  }
  const title = extra.title ?? blocks.find((b) => b.kind === "heading")?.text;
  return { text, blocks, pageCount: extra.pageCount, title };
}
