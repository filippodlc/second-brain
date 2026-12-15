import { z } from "zod";

/** Nomi delle code. */
export const QUEUES = {
  refreshPermissions: "permissions.refresh",
  indexDocument: "document.index",
  summarizeFolder: "folder.summarize",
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

/** Accodamento dei job, separato da pg-boss per poterlo sostituire nei test. */
export interface JobQueue {
  indexDocument(job: IndexDocumentJob): Promise<void>;
  /** Con debounce: più richieste ravvicinate per la stessa cartella producono una sola rigenerazione. */
  summarizeFolder(job: SummarizeFolderJob): Promise<void>;
}

export const folderKey = (job: SummarizeFolderJob) => `${job.orgId}:${job.spaceId}:${job.folderId ?? "root"}`;
