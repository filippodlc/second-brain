import { createHash } from "node:crypto";

/**
 * Chiave del pubblico di un riassunto: l'insieme esatto degli utenti che possono leggere i documenti
 * coperti. Un index.md riassume solo contenuti con lo stesso pubblico, così non fa trapelare nulla.
 */
export function audienceKey(readers: Iterable<string>): string {
  const sorted = [...new Set(readers)].sort();
  return `sha256:${createHash("sha256").update(sorted.join(",")).digest("hex")}`;
}

/** Raggruppa gli elementi per pubblico, mantenendo l'ordine di prima comparsa. */
export function groupByAudience<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const k = keyOf(item);
    const g = groups.get(k);
    if (g) g.push(item);
    else groups.set(k, [item]);
  }
  return groups;
}
