import { z } from "zod";

/** Nomi delle code. */
export const QUEUES = {
  refreshPermissions: "permissions.refresh",
  indexDocument: "document.index",
  summarizeFolder: "folder.summarize",
  verifyConcept: "concept.verify",
  staleScan: "concepts.stale_scan",
  splitFolder: "folder.split",
  shadowCompare: "models.shadow_compare",
} as const;

export const indexDocumentSchema = z.object({
  orgId: z.uuid(),
  documentId: z.uuid(),
});
export type IndexDocumentJob = z.infer<typeof indexDocumentSchema>;

export const summarizeFolderSchema = z.object({
  orgId: z.uuid(),
  spaceId: z.uuid(),
  /** null per la radice dello space. */
  folderId: z.uuid().nullable(),
});
export type SummarizeFolderJob = z.infer<typeof summarizeFolderSchema>;

export const verifyConceptSchema = z.object({
  orgId: z.uuid(),
  conceptId: z.uuid(),
});
export type VerifyConceptJob = z.infer<typeof verifyConceptSchema>;

export const staleScanSchema = z.object({
  /** Se assente, il job accoda una scansione per ogni organizzazione. */
  orgId: z.uuid().optional(),
});
export type StaleScanJob = z.infer<typeof staleScanSchema>;

export const splitFolderSchema = summarizeFolderSchema.extend({
  /** Divisione chiesta da un amministratore: si fa anche sotto la soglia di figli diretti. */
  force: z.boolean().optional(),
});
export type SplitFolderJob = z.infer<typeof splitFolderSchema>;

export const shadowCompareSchema = z.object({
  /** Se assente, il job accoda un confronto per ogni organizzazione. */
  orgId: z.uuid().optional(),
});
export type ShadowCompareJob = z.infer<typeof shadowCompareSchema>;

/** Accodamento dei job, separato da pg-boss per poterlo sostituire nei test. */
export interface JobQueue {
  indexDocument(job: IndexDocumentJob): Promise<void>;
  /** Con debounce: più richieste ravvicinate per la stessa cartella producono una sola rigenerazione. */
  summarizeFolder(job: SummarizeFolderJob): Promise<void>;
  /** Fact checking della versione corrente di un concept. */
  verifyConcept(job: VerifyConceptJob): Promise<void>;
  /** Divisione per argomento di una cartella che ha superato la soglia di figli diretti. */
  splitFolder?(job: SplitFolderJob): Promise<void>;
}

export const folderKey = (job: SummarizeFolderJob) => `${job.orgId}:${job.spaceId}:${job.folderId ?? "root"}`;
