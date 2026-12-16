import { sql } from "drizzle-orm";
import type { Tx } from "../client.ts";

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

/**
 * Misure operative dell'organizzazione, per seguire la crescita su migliaia di documenti reali:
 * volumi, stato e tempi dell'indicizzazione, costo dei modelli per compito, cartelle oltre la soglia di
 * divisione, dimensione degli index.md, permessi materializzati, code di revisione.
 */
export async function scaleMetrics(tx: Tx, options: { days: number; folderSplitThreshold?: number }) {
  const days = options.days;
  const [volumes] = (
    await tx.execute<Record<string, string | number>>(sql`
      select
        (select count(*) from space)::int as spaces,
        (select count(*) from folder)::int as folders,
        (select count(*) from folder where origin = 'auto_split')::int as auto_folders,
        (select count(*) from document)::int as documents,
        (select coalesce(sum(size_bytes), 0) from document)::bigint as document_bytes,
        (select count(*) from chunk)::int as chunks,
        (select count(*) from concept where status <> 'deprecated')::int as concepts,
        (select count(*) from concept_version)::int as concept_versions,
        (select count(*) from summary_node)::int as index_files,
        (select count(*) from app_user where active)::int as users,
        (select count(*) from effective_read)::int as effective_read_rows`)
  ).rows;

  const status = await tx.execute<{ status: string; n: number }>(sql`
    select status::text as status, count(*)::int as n from document group by 1 order by 1`);

  const [indexing] = (
    await tx.execute<{ indexed: number; p50: number | null; p95: number | null; max: number | null; per_day: string | null }>(sql`
      select count(*)::int as indexed,
        percentile_cont(0.5) within group (order by indexing_ms) as p50,
        percentile_cont(0.95) within group (order by indexing_ms) as p95,
        max(indexing_ms) as max,
        (count(*)::float / greatest(${days}, 1))::text as per_day
      from document
      where indexing_ms is not null and indexed_at > now() - make_interval(days => ${days})`)
  ).rows;

  const costs = await tx.execute<{ task: string; calls: number; failed: number; cost: string; avg_ms: number }>(sql`
    select task, count(*)::int as calls, count(*) filter (where not ok)::int as failed,
      coalesce(sum(cost_usd), 0)::text as cost, coalesce(avg(duration_ms), 0)::float as avg_ms
    from model_call where created_at > now() - make_interval(days => ${days})
    group by task order by sum(cost_usd) desc nulls last`);

  // costo dell'indicizzazione per documento: chiamate con soggetto document:<id>
  const [perDocument] = (
    await tx.execute<{ documents: number; cost: string | null }>(sql`
      select count(distinct subject)::int as documents, (sum(cost_usd) / nullif(count(distinct subject), 0))::text as cost
      from model_call where subject like 'document:%' and created_at > now() - make_interval(days => ${days})`)
  ).rows;

  const threshold = options.folderSplitThreshold ?? 0;
  const largest = await tx.execute<{ space_id: string; folder_id: string | null; name: string; documents: number; folders: number }>(sql`
    with children as (
      select space_id, folder_id, count(*)::int as documents, 0 as folders from document group by space_id, folder_id
      union all
      select space_id, parent_id, 0, count(*)::int from folder group by space_id, parent_id
    )
    select c.space_id, c.folder_id, coalesce(f.name, s.name) as name,
      sum(c.documents)::int as documents, sum(c.folders)::int as folders
    from children c
    join space s on s.id = c.space_id
    left join folder f on f.id = c.folder_id
    group by c.space_id, c.folder_id, f.name, s.name
    order by sum(c.documents) + sum(c.folders) desc
    limit 10`);

  const [indexFiles] = (
    await tx.execute<{ max_chars: number | null; p95_chars: number | null }>(sql`
      select max(length(body)) as max_chars, percentile_cont(0.95) within group (order by length(body)) as p95_chars
      from summary_node`)
  ).rows;

  const [queues] = (
    await tx.execute<{ claims_in_review: number; corrections_in_review: number; proposals_pending: number; stale_concepts: number }>(sql`
      select
        (select count(*) from claim_check where outcome = 'in_review')::int as claims_in_review,
        (select count(*) from concept_correction where status = 'in_review')::int as corrections_in_review,
        (select count(*) from concept_proposal where status = 'pending')::int as proposals_pending,
        (select count(*) from concept where stale_since is not null and status <> 'deprecated')::int as stale_concepts`)
  ).rows;

  return {
    days,
    volumes: Object.fromEntries(Object.entries(volumes ?? {}).map(([k, v]) => [k, Number(v)])),
    documentsByStatus: Object.fromEntries(status.rows.map((r) => [r.status, r.n])),
    indexing: {
      indexed: indexing?.indexed ?? 0,
      perDay: Math.round((num(indexing?.per_day) ?? 0) * 10) / 10,
      p50Ms: num(indexing?.p50) === null ? null : Math.round(num(indexing?.p50)!),
      p95Ms: num(indexing?.p95) === null ? null : Math.round(num(indexing?.p95)!),
      maxMs: num(indexing?.max),
      costPerDocumentUsd: num(perDocument?.cost) === null ? null : Number(num(perDocument?.cost)!.toFixed(6)),
    },
    models: costs.rows.map((r) => ({ task: r.task, calls: r.calls, failed: r.failed, costUsd: Number(Number(r.cost).toFixed(6)), avgMs: Math.round(r.avg_ms) })),
    totalModelCostUsd: Number(costs.rows.reduce((n, r) => n + Number(r.cost), 0).toFixed(6)),
    largestFolders: largest.rows.map((r) => ({
      spaceId: r.space_id,
      folderId: r.folder_id,
      name: r.name,
      documents: r.documents,
      folders: r.folders,
      overSplitThreshold: threshold > 0 && r.documents + r.folders > threshold,
    })),
    indexFiles: { maxChars: num(indexFiles?.max_chars), p95Chars: num(indexFiles?.p95_chars) === null ? null : Math.round(num(indexFiles?.p95_chars)!) },
    reviewQueues: queues,
  };
}
