import type { Db } from "@sb/db";
import { createGateway, thresholdsFromEnv, type FactcheckDeps } from "@sb/answering";
import { DEFAULT_CONCEPT_TYPES, defaultExtractors } from "@sb/indexing";
import type { ModelGateway } from "@sb/models";
import { createStorageFromEnv } from "@sb/storage";
import type { IndexingDeps } from "./indexing.ts";
import { splitOptionsFromEnv } from "./split.ts";
import type { JobQueue } from "@sb/queue";

type Env = Record<string, string | undefined>;

export { createGateway };

export function createIndexingDeps(db: Db, queue: JobQueue, env: Env = process.env, gateway: ModelGateway = createGateway(db, env)): IndexingDeps {
  const conceptTypes = env.INDEXING_CONCEPT_TYPES
    ? env.INDEXING_CONCEPT_TYPES.split(",").map((t) => t.trim()).filter(Boolean)
    : [...DEFAULT_CONCEPT_TYPES];
  return {
    db,
    storage: createStorageFromEnv(env),
    gateway,
    extractor: defaultExtractors(),
    queue,
    options: {
      conceptTypes,
      concurrency: Number(env.INDEXING_CONCURRENCY ?? 4),
      chunk: env.INDEXING_CHUNK_MAX_CHARS ? { maxChars: Number(env.INDEXING_CHUNK_MAX_CHARS) } : undefined,
      split: splitOptionsFromEnv(env),
    },
  };
}

export function createFactcheckDeps(db: Db, gateway: ModelGateway, env: Env = process.env): FactcheckDeps {
  return {
    db,
    gateway,
    thresholds: thresholdsFromEnv(env),
    concurrency: Number(env.FACTCHECK_CONCURRENCY ?? 4),
  };
}
