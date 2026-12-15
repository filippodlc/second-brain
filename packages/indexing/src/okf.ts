import { stringify } from "yaml";
import type { OkfFrontmatter, SbLocator } from "@sb/shared";
import type { ConceptExtraction } from "./prompts.ts";

export function slugify(s: string): string {
  const slug = s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
  return slug || "senza-titolo";
}

export function joinPath(...parts: Array<string | null | undefined>): string {
  return parts.filter((p): p is string => !!p).join("/");
}

export interface SourceDocument {
  id: string;
  name: string;
  lastModified: Date;
}

export interface ChunkRef {
  ordinal: number;
  locator: SbLocator;
  headingPath: readonly string[];
}

export interface BuiltConcept {
  path: string;
  frontmatter: OkfFrontmatter;
  body: string;
  sources: Array<{ sourceKey: string; documentId: string; locator: SbLocator }>;
}

const NOTE_REF = /[ \t]*\[\^([A-Za-z0-9_.-]+)\]/g;
const NOTE_DEF_LINE = /^\[\^[^\]]+\]:.*$/gm;

/** id della fonte OKF per un chunk: unico anche quando un concept citerà più documenti. */
export function sourceKeyFor(documentId: string, ordinal: number): string {
  return `${documentId.slice(0, 8)}-c${ordinal}`;
}

function describeLocator(doc: SourceDocument, c: ChunkRef): string {
  const where = [c.locator.page ? `p. ${c.locator.page}` : "", c.headingPath.length ? `«${c.headingPath.join(" > ")}»` : ""]
    .filter(Boolean)
    .join(", ");
  return where ? `${doc.name}, ${where}` : doc.name;
}

/**
 * Riscrive le note [^cN] del modello negli id delle fonti, elimina quelle che non puntano a un chunk
 * del documento e aggiunge le definizioni delle note. Restituisce null se non resta nessuna citazione.
 */
export function resolveCitations(
  text: string,
  doc: SourceDocument,
  chunks: ReadonlyMap<number, ChunkRef>,
): { body: string; cited: ChunkRef[] } | null {
  const cited = new Map<number, ChunkRef>();
  let body = text.replace(NOTE_DEF_LINE, "").replace(NOTE_REF, (_m, ref: string) => {
    const n = ref.match(/^c(\d+)$/);
    const chunk = n ? chunks.get(Number(n[1])) : undefined;
    if (!chunk) return "";
    cited.set(chunk.ordinal, chunk);
    return `[^${sourceKeyFor(doc.id, chunk.ordinal)}]`;
  });
  if (cited.size === 0) return null;
  const refs = [...cited.values()].sort((a, b) => a.ordinal - b.ordinal);
  body = body.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  body += "\n\n" + refs.map((c) => `[^${sourceKeyFor(doc.id, c.ordinal)}]: ${describeLocator(doc, c)}`).join("\n");
  return { body, cited: refs };
}

/**
 * Concept OKF dal risultato del reduce: frontmatter conforme (type, title, description, tags, sources,
 * generated, status), una fonte per ogni passaggio citato con x-sb-locator, percorso nella cartella del documento.
 * I concept senza citazioni valide vengono scartati.
 */
export function buildConcepts(input: {
  document: SourceDocument;
  chunks: readonly ChunkRef[];
  extraction: ConceptExtraction;
  folderPath: string;
  generator: string;
  generatedAt: Date;
  spaceSlug: string;
}): BuiltConcept[] {
  const byOrdinal = new Map(input.chunks.map((c) => [c.ordinal, c]));
  const used = new Set<string>();
  const out: BuiltConcept[] = [];
  for (const c of input.extraction.concepts) {
    const resolved = resolveCitations(c.body, input.document, byOrdinal);
    if (!resolved) continue;
    let slug = slugify(c.title);
    for (let i = 2; used.has(slug); i++) slug = `${slugify(c.title)}-${i}`;
    used.add(slug);

    const sources = resolved.cited.map((ch) => ({
      sourceKey: sourceKeyFor(input.document.id, ch.ordinal),
      documentId: input.document.id,
      locator: ch.locator,
    }));
    const tags = [...new Set(c.tags.map((t) => t.trim().toLowerCase()).filter(Boolean))].slice(0, 5);
    const frontmatter: OkfFrontmatter = {
      type: c.type,
      title: c.title.trim(),
      description: c.description.trim(),
      ...(tags.length ? { tags } : {}),
      sources: sources.map((s) => ({
        id: s.sourceKey,
        resource: `doc://${input.document.id}`,
        title: input.document.name,
        last_modified: input.document.lastModified.toISOString(),
        "x-sb-locator": s.locator,
      })),
      generated: { by: input.generator, at: input.generatedAt.toISOString() },
      status: "draft",
      "x-sb-space": input.spaceSlug,
    };
    out.push({ path: joinPath(input.folderPath, `${slug}.md`), frontmatter, body: resolved.body, sources });
  }
  return out;
}

/** File markdown OKF: frontmatter YAML e corpo. */
export function renderConceptFile(frontmatter: OkfFrontmatter, body: string): string {
  return `---\n${stringify(frontmatter, { lineWidth: 0 })}---\n\n${body.trim()}\n`;
}

export interface IndexEntry {
  /** Percorso relativo alla cartella dell'index.md. */
  href: string;
  title: string;
  description?: string;
}

/** index.md di una cartella: panoramica, concept, sottocartelle e documenti sorgente. */
export function renderIndexFile(input: {
  title: string;
  overview: string;
  concepts: readonly IndexEntry[];
  folders: readonly IndexEntry[];
  documents: ReadonlyArray<{ title: string; description?: string }>;
}): string {
  const line = (e: { title: string; description?: string; href?: string }) =>
    `- ${e.href ? `[${e.title}](${e.href})` : e.title}${e.description ? `: ${e.description}` : ""}`;
  const parts = [`# ${input.title}`, input.overview.trim()];
  if (input.folders.length) parts.push("## Cartelle", input.folders.map(line).join("\n"));
  if (input.concepts.length) parts.push("## Concept", input.concepts.map(line).join("\n"));
  if (input.documents.length) parts.push("## Documenti sorgente", input.documents.map(line).join("\n"));
  return parts.filter(Boolean).join("\n\n") + "\n";
}
