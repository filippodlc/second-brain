import { applyFolderSplit, folderChildCount, folderNamePath, loadSplitInputs, withOrg } from "@sb/db";
import { DEFAULT_SPLIT_OPTIONS, nameFolderGroups, planFolderSplit, slugify, type FolderSplitOptions } from "@sb/indexing";
import { splitFolderSchema } from "@sb/queue";
import type { IndexingDeps } from "./indexing.ts";

export type SplitFolderResult =
  | { status: "disabled" | "missing" | "under_threshold" | "nothing_to_move"; children?: number }
  | {
      status: "split";
      children: number;
      folders: Array<{ id: string; name: string; created: boolean; documents: number; concepts: number }>;
      movedDocuments: number;
      movedConcepts: number;
      remaining: number;
    };

/** Opzioni della divisione dalle variabili d'ambiente (FOLDER_SPLIT_*). maxChildren 0 la disattiva. */
export function splitOptionsFromEnv(env: Record<string, string | undefined> = process.env): FolderSplitOptions {
  const int = (key: string, fallback: number, min: number) => {
    const raw = env[key];
    if (raw === undefined || raw === "") return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min) throw new Error(`${key} deve essere un intero ≥ ${min}`);
    return n;
  };
  const maxChildren = int("FOLDER_SPLIT_MAX_CHILDREN", DEFAULT_SPLIT_OPTIONS.maxChildren, 0);
  const targetSize = int("FOLDER_SPLIT_TARGET_SIZE", DEFAULT_SPLIT_OPTIONS.targetSize, 2);
  if (maxChildren > 0 && targetSize >= maxChildren) throw new Error("FOLDER_SPLIT_TARGET_SIZE deve essere minore di FOLDER_SPLIT_MAX_CHILDREN");
  return { maxChildren, targetSize, minGroupSize: int("FOLDER_SPLIT_MIN_GROUP", DEFAULT_SPLIT_OPTIONS.minGroupSize, 1) };
}

/**
 * Job folder.split: una cartella con troppi figli diretti si divide per argomento. I documenti vanno nelle
 * sottocartelle automatiche esistenti o, alla prima divisione, in gruppi calcolati sugli embedding; un modello
 * dà il nome ai gruppi nuovi. I concept seguono i loro documenti, i permessi non cambiano, e gli index.md della
 * cartella e delle sottocartelle si rigenerano. Ogni index.md resta così abbastanza corto da leggerlo in un passaggio.
 */
export async function handleSplitFolder(deps: IndexingDeps, data: unknown): Promise<SplitFolderResult> {
  const job = splitFolderSchema.parse(data);
  const options = deps.options.split ?? DEFAULT_SPLIT_OPTIONS;
  if (!options.maxChildren && !job.force) return { status: "disabled" };
  const { db, gateway } = deps;

  const count = await withOrg(db, job.orgId, (tx) => folderChildCount(tx, job.spaceId, job.folderId));
  const children = count.documents + count.folders;
  if (!job.force && children <= options.maxChildren) return { status: "under_threshold", children };

  const inputs = await withOrg(db, job.orgId, (tx) => loadSplitInputs(tx, job.spaceId, job.folderId, gateway.embeddingDimensions));
  if (!inputs) return { status: "missing" };
  const plan = planFolderSplit(inputs, { ...options, maxChildren: options.maxChildren || DEFAULT_SPLIT_OPTIONS.maxChildren });
  if (!plan.groups.length) return { status: "nothing_to_move", children };

  const docs = new Map(inputs.documents.map((d) => [d.id, d]));
  const fresh = plan.groups.filter((g) => g.kind === "new");
  const names = fresh.length
    ? await nameFolderGroups(gateway, { orgId: job.orgId, subject: `folder:${job.spaceId}:${job.folderId ?? "root"}` }, {
        folderName: inputs.folderName ?? inputs.spaceName,
        existingNames: inputs.siblingNames,
        groups: fresh.map((g) => ({ documents: g.documentIds.map((id) => ({ name: docs.get(id)!.name, summary: docs.get(id)!.summary })) })),
      })
    : [];

  const res = await withOrg(db, job.orgId, async (tx) => {
    const folderPath = (await folderNamePath(tx, job.folderId)).map(slugify).join("/");
    let n = 0;
    return applyFolderSplit(tx, {
      spaceId: job.spaceId,
      folderId: job.folderId,
      folderPath,
      slug: slugify,
      actor: "process:folder-split",
      groups: plan.groups.map((g) =>
        g.kind === "existing" ? { folderId: g.folderId, documentIds: g.documentIds } : { name: names[n++]!, documentIds: g.documentIds },
      ),
    });
  });

  // index.md: le sottocartelle (che poi risalgono) e la cartella divisa
  for (const f of res.folders) await deps.queue.summarizeFolder({ orgId: job.orgId, spaceId: job.spaceId, folderId: f.id });
  await deps.queue.summarizeFolder({ orgId: job.orgId, spaceId: job.spaceId, folderId: job.folderId });
  return {
    status: "split",
    children,
    folders: res.folders,
    movedDocuments: res.movedDocuments,
    movedConcepts: res.movedConcepts,
    remaining: plan.remaining.length + res.skippedDocuments.length,
  };
}
