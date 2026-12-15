import { decodeText } from "./text.ts";
import { buildDocument, type ExtractInput, type ExtractedDocument, type RawBlock, type TextExtractor } from "./types.ts";

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  egrave: "è",
  eacute: "é",
  agrave: "à",
  ograve: "ò",
  ugrave: "ù",
  igrave: "ì",
  Egrave: "È",
  laquo: "«",
  raquo: "»",
  euro: "€",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e] ?? m;
  });
}

const BLOCK_TAGS = new Set(["p", "div", "section", "article", "blockquote", "li", "tr", "pre", "br", "ul", "ol", "table", "hr", "header", "footer", "main"]);

/**
 * Convertitore HTML minimale e tollerante: titoli h1-h6, paragrafi, elenchi, tabelle (una riga per tr,
 * celle separate da " | "), codice. Script, stili e commenti vengono scartati.
 */
export function parseHtml(html: string): { blocks: RawBlock[]; title?: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const body = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|template|head)\b[\s\S]*?<\/\1\s*>/gi, "");

  const blocks: RawBlock[] = [];
  let buf = "";
  let kind: RawBlock["kind"] = "paragraph";
  let level: number | undefined;
  const flush = () => {
    const text = decodeEntities(kind === "code" ? buf : buf.replace(/\s+/g, " ")).trim();
    if (text) blocks.push(level ? { kind, level, text } : { kind, text });
    buf = "";
    kind = "paragraph";
    level = undefined;
  };

  const tagRe = /<\/?([a-z][a-z0-9]*)\b[^>]*>/gi;
  let last = 0;
  let inPre = false;
  let listDepth = 0;
  let inTable = false;
  for (let m = tagRe.exec(body); m; m = tagRe.exec(body)) {
    buf += body.slice(last, m.index);
    last = tagRe.lastIndex;
    const tag = m[1]!.toLowerCase();
    const closing = m[0][1] === "/";
    const heading = tag.match(/^h([1-6])$/);
    if (heading) {
      flush();
      if (!closing) {
        kind = "heading";
        level = Number(heading[1]);
      }
      continue;
    }
    if (tag === "pre") {
      flush();
      inPre = !closing;
      if (inPre) kind = "code";
      continue;
    }
    if (inPre) continue;
    if (tag === "ul" || tag === "ol") listDepth += closing ? -1 : 1;
    if (tag === "table") inTable = !closing;
    if (tag === "td" || tag === "th") {
      if (!closing && buf.trim()) buf += " | ";
      continue;
    }
    if (BLOCK_TAGS.has(tag)) {
      flush();
      if (!closing && tag === "li") {
        kind = "list";
        buf = "- ";
      } else if (!closing && tag === "tr") {
        kind = "table";
      } else if (listDepth > 0) kind = "list";
      else if (inTable) kind = "table";
    }
  }
  buf += body.slice(last);
  flush();

  // righe di tabella ed elementi di elenco consecutivi diventano un solo blocco
  const merged: RawBlock[] = [];
  for (const b of blocks) {
    const prev = merged[merged.length - 1];
    if (prev && (b.kind === "table" || b.kind === "list") && prev.kind === b.kind) prev.text += `\n${b.text}`;
    else merged.push({ ...b });
  }
  const title = titleMatch ? decodeEntities(titleMatch[1]!.replace(/\s+/g, " ")).trim() || undefined : undefined;
  return { blocks: merged, title };
}

export class HtmlExtractor implements TextExtractor {
  readonly name = "html";

  supports(mimeType: string, name: string): boolean {
    return mimeType === "text/html" || mimeType === "application/xhtml+xml" || /\.x?html?$/i.test(name);
  }

  async extract(input: ExtractInput): Promise<ExtractedDocument> {
    const { blocks, title } = parseHtml(decodeText(input.bytes));
    return buildDocument(blocks, { title });
  }
}
