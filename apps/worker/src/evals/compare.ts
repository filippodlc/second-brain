import { z } from "zod";
import type { Metrics } from "./run.ts";

export const gatesSchema = z.object({
  description: z.string().optional(),
  /** Limiti che valgono sempre, anche senza baseline: es. permissions.leaks max 0. */
  absolute: z.record(z.string(), z.object({ max: z.number().optional(), min: z.number().optional() })).default({}),
  /**
   * Confronto con la baseline: direction dice se è meglio un valore più alto o più basso, tolerance quanto
   * può peggiorare (in unità della metrica) prima di bloccare il cambio.
   */
  relative: z.record(z.string(), z.object({ direction: z.enum(["higher", "lower"]), tolerance: z.number().nonnegative() })).default({}),
});
export type Gates = z.infer<typeof gatesSchema>;

export interface GateResult {
  metric: string;
  ok: boolean;
  candidate: number | undefined;
  baseline?: number;
  rule: string;
}

function metric(m: Metrics, path: string): number | undefined {
  const [set, name] = path.split(".", 2);
  return set && name ? m[set]?.[name] : undefined;
}

/**
 * Soglie del cambio modello: zero contenuti trapelati, citazioni false accettate non superiori all'attuale,
 * nessun'altra metrica peggiorata oltre la tolleranza decisa per quel compito. Una metrica che manca nel
 * candidato (set non eseguito) blocca il cambio.
 */
export function compareRuns(candidate: Metrics, baseline: Metrics | null, gates: Gates): { passed: boolean; results: GateResult[] } {
  const results: GateResult[] = [];
  for (const [path, rule] of Object.entries(gates.absolute)) {
    const v = metric(candidate, path);
    const ok = v !== undefined && (rule.max === undefined || v <= rule.max) && (rule.min === undefined || v >= rule.min);
    results.push({ metric: path, ok, candidate: v, rule: [rule.min !== undefined ? `>= ${rule.min}` : "", rule.max !== undefined ? `<= ${rule.max}` : ""].filter(Boolean).join(" e ") });
  }
  if (baseline) {
    for (const [path, rule] of Object.entries(gates.relative)) {
      const v = metric(candidate, path);
      const b = metric(baseline, path);
      if (b === undefined) continue;
      const limit = rule.direction === "higher" ? b - rule.tolerance : b + rule.tolerance;
      const ok = v !== undefined && (rule.direction === "higher" ? v >= limit - 1e-9 : v <= limit + 1e-9);
      results.push({
        metric: path,
        ok,
        candidate: v,
        baseline: b,
        rule: rule.direction === "higher" ? `>= ${Number(limit.toFixed(4))}` : `<= ${Number(limit.toFixed(4))}`,
      });
    }
  }
  return { passed: results.every((r) => r.ok), results };
}

export function formatComparison(results: readonly GateResult[]): string {
  return results
    .map((r) => `${r.ok ? "ok  " : "NO  "} ${r.metric.padEnd(34)} ${String(r.candidate ?? "-").padStart(8)}${r.baseline !== undefined ? `  (baseline ${r.baseline})` : ""}  richiesto ${r.rule}`)
    .join("\n");
}
