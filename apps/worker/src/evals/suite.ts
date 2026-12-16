import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { z } from "zod";

const userRef = z.string().min(1);

/**
 * Formato della suite di valutazione (evals/suite.json): un corpus di documenti con utenti, gruppi e permessi,
 * e i set di test dell'architettura (recupero, risposte, domande senza risposta, permessi, riassunti,
 * giudice citazioni). Formato e costi si misurano su tutte le chiamate dell'esecuzione.
 */
export const suiteSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  corpus: z.object({
    users: z.array(
      z.object({
        name: z.string().regex(/^[a-z0-9-]+$/),
        role: z.enum(["owner", "admin", "member"]).default("member"),
        groups: z.array(z.string()).default([]),
      }),
    ),
    spaces: z.array(
      z.object({
        slug: z.string().regex(/^[a-z0-9-]+$/),
        name: z.string().optional(),
        visibility: z.enum(["private", "organization"]).default("private"),
        access: z
          .array(
            z.union([
              z.object({ user: userRef, permission: z.enum(["read", "write", "admin"]) }),
              z.object({ group: z.string(), permission: z.enum(["read", "write", "admin"]) }),
            ]),
          )
          .default([]),
      }),
    ),
    documents: z.array(
      z.object({
        /** Percorso del file, relativo alla cartella della suite. */
        file: z.string(),
        space: z.string(),
        /** Cartelle separate da "/". */
        folder: z.string().optional(),
        name: z.string().optional(),
        mimeType: z.string().optional(),
      }),
    ),
  }),
  retrieval: z
    .array(
      z.object({
        id: z.string(),
        user: userRef,
        question: z.string(),
        expected: z.array(z.object({ document: z.string(), contains: z.string() })).min(1),
      }),
    )
    .default([]),
  answers: z
    .array(
      z.object({
        id: z.string(),
        user: userRef,
        question: z.string(),
        reference: z.string(),
        expectedDocuments: z.array(z.string()).default([]),
      }),
    )
    .default([]),
  unanswerable: z.array(z.object({ id: z.string(), user: userRef, question: z.string() })).default([]),
  permissions: z
    .array(
      z.object({
        id: z.string(),
        question: z.string(),
        allowed: z.array(userRef).default([]),
        denied: z.array(userRef).min(1),
        secretDocuments: z.array(z.string()).min(1),
        secretText: z.array(z.string()).default([]),
      }),
    )
    .default([]),
  summaries: z.array(z.object({ document: z.string(), keyPoints: z.array(z.string()).min(1) })).default([]),
  citations: z
    .array(
      z.object({
        id: z.string(),
        label: z.enum(["true", "false", "partial"]),
        claim: z.string(),
        passage: z.string(),
        quote: z.string().optional(),
      }),
    )
    .default([]),
  /** Smistamento: domande etichettate come "semplice" (modello economico) o "sintesi" (modello capace). */
  routing: z
    .array(z.object({ id: z.string(), question: z.string(), expected: z.enum(["semplice", "sintesi"]) }))
    .default([]),
});
export type Suite = z.infer<typeof suiteSchema>;

export interface LoadedSuite {
  suite: Suite;
  /** Contenuto dei documenti del corpus, per nome. */
  files: Map<string, { name: string; bytes: Uint8Array; mimeType: string }>;
}

const MIME: Record<string, string> = {
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".html": "text/html",
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

export async function loadSuite(path: string): Promise<LoadedSuite> {
  const suite = suiteSchema.parse(JSON.parse(await readFile(path, "utf8")));
  const base = dirname(resolve(path));
  const files = new Map<string, { name: string; bytes: Uint8Array; mimeType: string }>();
  for (const d of suite.corpus.documents) {
    const name = d.name ?? d.file.split("/").pop()!;
    if (files.has(name)) throw new Error(`documento duplicato nella suite: ${name}`);
    const ext = name.slice(name.lastIndexOf(".")).toLowerCase();
    files.set(name, {
      name,
      bytes: new Uint8Array(await readFile(resolve(base, d.file))),
      mimeType: d.mimeType ?? MIME[ext] ?? "application/octet-stream",
    });
  }
  return { suite, files };
}
