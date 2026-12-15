import { verifyConcept, type FactcheckDeps, type VerifyConceptResult } from "@sb/answering";
import { verifyConceptSchema } from "@sb/queue";

/**
 * Job concept.verify: fact checking della versione corrente di un concept. Se nel frattempo è nata una
 * nuova versione il risultato si scarta: la nuova versione ha il suo job.
 */
export async function handleVerifyConcept(deps: FactcheckDeps, data: unknown): Promise<VerifyConceptResult> {
  const job = verifyConceptSchema.parse(data);
  return verifyConcept(deps, job);
}
