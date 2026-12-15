import { buildDocument, type ExtractInput, type ExtractedDocument, type RawBlock, type TextExtractor } from "./types.ts";

export function decodeText(bytes: Uint8Array): string {
  // BOM UTF-8 e testo non valido gestiti dal decoder
  return new TextDecoder("utf-8").decode(bytes);
}

const ext = (name: string) => name.toLowerCase().split(".").pop() ?? "";

/** Testo semplice: paragrafi separati da righe vuote. */
export class PlainTextExtractor implements TextExtractor {
  readonly name = "plain-text";

  supports(mimeType: string, name: string): boolean {
    return mimeType === "text/plain" || (mimeType === "application/octet-stream" && ext(name) === "txt");
  }

  async extract(input: ExtractInput): Promise<ExtractedDocument> {
    return buildDocument(paragraphs(decodeText(input.bytes)));
  }
}

export function paragraphs(text: string, page?: number): RawBlock[] {
  return text
    .replace(/\r\n?/g, "\n")
    .split(/\n\s*\n/)
    .map((t) => ({ kind: "paragraph" as const, text: t, ...(page ? { page } : {}) }));
}

/**
 * Markdown: titoli ATX (#) e setext, blocchi di codice, elenchi e tabelle. Il frontmatter YAML
 * iniziale viene ignorato.
 */
export class MarkdownExtractor implements TextExtractor {
  readonly name = "markdown";

  supports(mimeType: string, name: string): boolean {
    return mimeType === "text/markdown" || mimeType === "text/x-markdown" || ["md", "markdown"].includes(ext(name));
  }

  async extract(input: ExtractInput): Promise<ExtractedDocument> {
    return buildDocument(parseMarkdown(decodeText(input.bytes)));
  }
}

export function parseMarkdown(source: string): RawBlock[] {
  let text = source.replace(/\r\n?/g, "\n");
  text = text.replace(/^﻿?---\n[\s\S]*?\n---\n/, "");
  const lines = text.split("\n");
  const blocks: RawBlock[] = [];
  let buf: string[] = [];
  let bufKind: "paragraph" | "list" | "table" = "paragraph";

  const flush = () => {
    if (buf.length) blocks.push({ kind: bufKind, text: buf.join("\n") });
    buf = [];
    bufKind = "paragraph";
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = line.match(/^\s*(```|~~~)/);
    if (fence) {
      flush();
      const code: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trimStart().startsWith(fence[1]!)) code.push(lines[i++]!);
      blocks.push({ kind: "code", text: code.join("\n") });
      continue;
    }
    const atx = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (atx) {
      flush();
      blocks.push({ kind: "heading", level: atx[1]!.length, text: atx[2]! });
      continue;
    }
    const next = lines[i + 1];
    if (line.trim() && next !== undefined && /^\s{0,3}(=+|-+)\s*$/.test(next) && buf.length === 0) {
      blocks.push({ kind: "heading", level: next.trim().startsWith("=") ? 1 : 2, text: line });
      i++;
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    const kind = /^\s*([-*+]|\d+[.)])\s+/.test(line) ? "list" : /^\s*\|/.test(line) ? "table" : "paragraph";
    if (buf.length && kind !== bufKind && !(bufKind === "list" && kind === "paragraph")) flush();
    if (!buf.length) bufKind = kind;
    buf.push(line);
  }
  flush();
  return blocks;
}
