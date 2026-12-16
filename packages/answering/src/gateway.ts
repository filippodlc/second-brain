import { loadModelRoutes, recordModelCall, recordShadowSample, withOrg, type Db } from "@sb/db";
import { createAdapters, loadModelConfig, ModelGateway, routeOverridesSchema, type RouteTable, type ShadowRecorder } from "@sb/models";
import { fakeAnsweringResponder, fakeDecider } from "./fake.ts";
import { structuralComparison } from "./trials.ts";

type Env = Record<string, string | undefined>;

/** Rotte personalizzate per organizzazione, con una cache breve per non interrogare il database a ogni chiamata. */
export function orgRoutesFromDb(db: Db, ttlMs = 60_000) {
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

/** Salva i campioni shadow, con il confronto già fatto quando non serve il giudice (decisioni, verdetti, errori). */
export function shadowRecorderFor(db: Db): ShadowRecorder {
  return async (s) => {
    const comparison = structuralComparison({
      task: s.task,
      kind: s.kind,
      request: s.request,
      primaryOutput: s.primary.output,
      candidateOutput: s.candidate.output,
      candidateError: s.candidate.error,
    });
    await recordShadowSample(db, s, comparison ?? undefined);
  };
}

/**
 * Gateway dei modelli per API e worker, dalle variabili d'ambiente: rotte, rotte per organizzazione dalla
 * tabella model_route, tracciamento in model_call, limite di concorrenza per organizzazione, campioni dell'esecuzione
 * shadow in model_shadow_sample (con il confronto già fatto quando non serve un giudice). Con MODELS_FAKE=1
 * il fornitore finto risponde a tutti i compiti (indicizzazione, risposte, fact checking, decisioni).
 */
export function createGateway(db: Db, env: Env = process.env): ModelGateway {
  const config = loadModelConfig(env);
  return new ModelGateway({
    adapters: createAdapters(config, env, { fakeResponder: fakeAnsweringResponder, fakeDecider }),
    routes: config.routes,
    embeddingDimensions: config.embeddingDimensions,
    orgRoutes: orgRoutesFromDb(db),
    recorder: (r) => recordModelCall(db, r),
    maxConcurrentPerOrg: Number(env.MODEL_MAX_CONCURRENT_PER_ORG ?? 8),
    shadowRecorder: shadowRecorderFor(db),
    maxShadowConcurrentPerOrg: Number(env.SHADOW_MAX_CONCURRENT_PER_ORG ?? 2),
  });
}
