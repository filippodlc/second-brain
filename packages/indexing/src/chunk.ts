import { createHash } from "node:crypto";
import type { SbLocator } from "@sb/shared";
import type { Block, ExtractedDocument } from "./extract/types.ts";

export interface Chunk {
  ordinal: number;
  /** Percorso dei titoli della sezione, es. ["Contratti", "Rinnovi"]. */
  headingPath: string[];
  content: string;
  /** Pagina iniziale e offset nel testo estratto. */
  locator: SbLocator;
  /** sha256 del contenuto con il percorso dei titoli: se non cambia, riassunto ed embedding si riusano. */
  contentHash: string;
}

export interface ChunkOptions {
  /** Lunghezza massima di un chunk, in caratteri (circa 4 caratteri per token). */
  maxChars?: number;
  /** Le sezioni più corte vengono unite alla successiva, se il risultato resta sotto maxChars. */
  minChars?: number;
}

interface Section {
  headingPath: string[];
  blocks: Block[];
}

export function chunkHash(headingPath: readonly string[], content: string): string {
  return `sha256:${createHash("sha256").update(JSON.stringify([headingPath, content])).digest("hex")}`;
}

/** Spezza un testo troppo lungo su confini di frase, poi di parola. */
function splitLong(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const sentences = text.match(/[^.!?\n]+(?:[.!?]+|\n|$)\s*/g) ?? [text];
  const out: string[] = [];
  let cur = "";
  for (const s of sentences) {
    if (s.length > maxChars) {
      if (cur) out.push(cur.trim());
      cur = "";
      for (let i = 0; i < s.length; i += maxChars) {
        let end = Math.min(i + maxChars, s.length);
        const space = s.lastIndexOf(" ", end);
        if (end < s.length && space > i + maxChars / 2) end = space;
        out.push(s.slice(i, end).trim());
        i = end - maxChars;
      }
      continue;
    }
    if (cur.length + s.length > maxChars) {
      out.push(cur.trim());
      cur = "";
    }
    cur += s;
  }
  if (cur.trim()) out.push(cur.trim());
  return out.filter(Boolean);
}

function sections(doc: ExtractedDocument): Section[] {
  const out: Section[] = [];
  const stack: Array<{ level: number; text: string }> = [];
  let current: Section = { headingPath: [], blocks: [] };
  for (const b of doc.blocks) {
    if (b.kind === "heading") {
      if (current.blocks.length) out.push(current);
      const level = b.level ?? 1;
      while (stack.length && stack[stack.length - 1]!.level >= level) stack.pop();
      stack.push({ level, text: b.text });
      current = { headingPath: stack.map((h) => h.text), blocks: [] };
      continue;
    }
    current.blocks.push(b);
  }
  if (current.blocks.length) out.push(current);
  return out;
}

function commonPrefix(a: readonly string[], b: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < Math.min(a.length, b.length) && a[i] === b[i]; i++) out.push(a[i]!);
  return out;
}

/**
 * Chunking strutturale: il testo si divide per sezioni del documento (titoli), non per lunghezza fissa.
 * Una sezione lunga si divide tra blocchi, un blocco lungo tra frasi; le sezioni brevi e vicine si uniscono.
 */
export function chunkDocument(doc: ExtractedDocument, options: ChunkOptions = {}): Chunk[] {
  const maxChars = options.maxChars ?? 4000;
  const minChars = options.minChars ?? Math.min(400, Math.floor(maxChars / 4));

  interface Piece {
    headingPath: string[];
    parts: Array<{ text: string; block: Block }>;
  }
  const pieces: Piece[] = [];

  for (const s of sections(doc)) {
    let cur: Piece = { headingPath: s.headingPath, parts: [] };
    let len = 0;
    for (const b of s.blocks) {
      for (const text of splitLong(b.text, maxChars)) {
        if (len && len + 2 + text.length > maxChars) {
          pieces.push(cur);
          cur = { headingPath: s.headingPath, parts: [] };
          len = 0;
        }
        cur.parts.push({ text, block: b });
        len += (len ? 2 : 0) + text.length;
      }
    }
    if (cur.parts.length) pieces.push(cur);
  }

  // unione delle sezioni brevi con la successiva
  const merged: Piece[] = [];
  const size = (p: Piece) => p.parts.reduce((n, x) => n + x.text.length + 2, 0);
  for (const p of pieces) {
    const prev = merged[merged.length - 1];
    if (prev && size(prev) < minChars && size(prev) + size(p) <= maxChars) {
      prev.headingPath = commonPrefix(prev.headingPath, p.headingPath);
      prev.parts.push(...p.parts);
    } else merged.push({ headingPath: [...p.headingPath], parts: [...p.parts] });
  }

  return merged.map((p, ordinal) => {
    const content = p.parts.map((x) => x.text).join("\n\n");
    const first = p.parts[0]!.block;
    const last = p.parts[p.parts.length - 1]!.block;
    const locator: SbLocator = { start: first.start, end: last.end };
    if (first.page) locator.page = first.page;
    return { ordinal, headingPath: p.headingPath, content, locator, contentHash: chunkHash(p.headingPath, content) };
  });
}

/** Testo usato per l'embedding: il contesto dei titoli aiuta il recupero. */
export function embeddingText(chunk: Pick<Chunk, "headingPath" | "content">): string {
  return chunk.headingPath.length ? `${chunk.headingPath.join(" > ")}\n\n${chunk.content}` : chunk.content;
}
