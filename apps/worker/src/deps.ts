import { loadModelRoutes, recordModelCall, withOrg, type Db } from "@sb/db";
import { DEFAULT_CONCEPT_TYPES, defaultExtractors, fakeIndexingResponder } from "@sb/indexing";
import { createAdapters, loadModelConfig, ModelGateway, routeOverridesSchema, type RouteTable } from "@sb/models";
import { createStorageFromEnv } from "@sb/storage";
import type { IndexingDeps } from "./indexing.ts";
import type { JobQueue } from "@sb/queue";

type Env = Record<string, string | undefined>;

/** Rotte personalizzate per organizzazione, con una cache breve per non interrogare il database a ogni chiamata. */
function orgRoutesFromDb(db: Db, ttlMs = 60_000) {
  const cache = new Map<string, { at: number; routes: Partial<RouteTable> }>();
  return async (orgId: string): Promise<Partial<RouteTable>> => {
    const hit = cache.get(orgId);
    if (hit && Date.now() - hit.at < ttlMs) return hit.routes;
    const raw = await withOrg(db, orgId, (tx) => loadModelRoutes(tx));
    const routes = routeOverridesSchema.parse(raw) as Partial<RouteTable>;
    cache.set(orgId, { at: Date.now(), routes });
    return routes;
  };
}

export function createGateway(db: Db, env: Env = process.env): ModelGateway {
  const config = loadModelConfig(env);
  return new ModelGateway({
    adapters: createAdapters(config, env, { fakeResponder: fakeIndexingResponder }),
    routes: config.routes,
    embeddingDimensions: config.embeddingDimensions,
    orgRoutes: orgRoutesFromDb(db),
    recorder: (r) => recordModelCall(db, r),
    maxConcurrentPerOrg: Number(env.MODEL_MAX_CONCURRENT_PER_ORG ?? 8),
  });
}

export function createIndexingDeps(db: Db, queue: JobQueue, env: Env = process.env): IndexingDeps {
  const conceptTypes = env.INDEXING_CONCEPT_TYPES
    ? env.INDEXING_CONCEPT_TYPES.split(",").map((t) => t.trim()).filter(Boolean)
    : [...DEFAULT_CONCEPT_TYPES];
  return {
    db,
    storage: createStorageFromEnv(env),
    gateway: createGateway(db, env),
    extractor: defaultExtractors(),
    queue,
    options: {
      conceptTypes,
      concurrency: Number(env.INDEXING_CONCURRENCY ?? 4),
      chunk: env.INDEXING_CHUNK_MAX_CHARS ? { maxChars: Number(env.INDEXING_CHUNK_MAX_CHARS) } : undefined,
    },
  };
}
