import { mapConcurrent, type CallContext, type ModelGateway } from "@sb/models";
import {
  CHUNK_SUMMARY_SYSTEM,
  chunkSummaryPrompt,
  chunkSummarySchema,
  CONCEPT_EXTRACTION_SYSTEM,
  conceptExtractionSchema,
  FOLDER_INDEX_SYSTEM,
  folderIndexPrompt,
  folderIndexSchema,
  reducePrompt,
  SECTION_SUMMARY_SYSTEM,
  sectionSummarySchema,
  type ConceptExtraction,
  type FolderIndex,
} from "./prompts.ts";

export const marker = (ordinal: number) => `c${ordinal}`;

/** Map: riassunto di un chunk con il modello veloce. */
export async function summarizeChunk(
  gw: ModelGateway,
  ctx: CallContext,
  input: { documentName: string; headingPath: readonly string[]; content: string },
): Promise<string> {
  const out = await gw.generateJson(
    ctx,
    "chunk_summary",
    { system: CHUNK_SUMMARY_SYSTEM, prompt: chunkSummaryPrompt(input) },
    chunkSummarySchema,
  );
  return out.summary.trim();
}

export interface ReduceOptions {
  /** Oltre questa lunghezza, i riassunti si riducono a gruppi prima della chiamata finale. */
  maxInputChars?: number;
  concurrency?: number;
  conceptTypes: readonly string[];
}

interface ReduceItem {
  marker: string;
  text: string;
  headingPath?: readonly string[];
}

function groupBySize(items: readonly ReduceItem[], maxChars: number): ReduceItem[][] {
  const groups: ReduceItem[][] = [];
  let cur: ReduceItem[] = [];
  let len = 0;
  for (const i of items) {
    const n = i.text.length + 40;
    if (cur.length && len + n > maxChars) {
      groups.push(cur);
      cur = [];
      len = 0;
    }
    cur.push(i);
    len += n;
  }
  if (cur.length) groups.push(cur);
  return groups;
}

const totalChars = (items: readonly ReduceItem[]) => items.reduce((n, i) => n + i.text.length + 40, 0);

/**
 * Reduce per documento: se i riassunti dei chunk sono troppi, si riducono a gruppi in parallelo
 * (anche su più livelli), conservando i marcatori [^cN]; poi una chiamata finale produce il riassunto
 * del documento e i concept.
 */
export async function reduceDocument(
  gw: ModelGateway,
  ctx: CallContext,
  input: { documentName: string; chunks: ReadonlyArray<{ ordinal: number; headingPath: readonly string[]; summary: string }> },
  options: ReduceOptions,
): Promise<ConceptExtraction> {
  const maxChars = options.maxInputChars ?? 60_000;
  let items: ReduceItem[] = input.chunks
    .filter((c) => c.summary)
    .map((c) => ({ marker: marker(c.ordinal), text: c.summary, headingPath: c.headingPath }));
  if (items.length === 0) return { summary: "", concepts: [] };

  let level = 0;
  while (totalChars(items) > maxChars && items.length > 1) {
    if (++level > 8) throw new Error("riduzione dei riassunti non convergente");
    const groups = groupBySize(items, Math.floor(maxChars / 2));
    if (groups.length === items.length) {
      // ogni elemento è già grande quanto un gruppo: un livello in più non ridurrebbe nulla
      break;
    }
    items = await mapConcurrent(groups, options.concurrency ?? 4, async (g, i) => {
      if (g.length === 1) return g[0]!;
      const out = await gw.generateJson(
        ctx,
        "section_summary",
        { system: SECTION_SUMMARY_SYSTEM, prompt: reducePrompt({ documentName: input.documentName, items: g }) },
        sectionSummarySchema,
      );
      return { marker: `g${level}.${i}`, text: out.summary };
    });
  }

  return gw.generateJson(
    ctx,
    "concept_extraction",
    {
      system: `${CONCEPT_EXTRACTION_SYSTEM}\nVocabolario dei type: ${options.conceptTypes.join(", ")}.`,
      prompt: reducePrompt({ documentName: input.documentName, items }),
    },
    conceptExtractionSchema(options.conceptTypes),
  );
}

/** Reduce per cartella: panoramica e descrizioni per l'index.md. */
export async function summarizeFolder(
  gw: ModelGateway,
  ctx: CallContext,
  input: Parameters<typeof folderIndexPrompt>[0],
): Promise<FolderIndex> {
  if (input.items.length === 0) return { overview: "", items: [] };
  return gw.generateJson(
    ctx,
    "folder_index",
    { system: FOLDER_INDEX_SYSTEM, prompt: folderIndexPrompt(input) },
    folderIndexSchema,
  );
}
