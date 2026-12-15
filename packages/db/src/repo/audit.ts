import { currentOrgId, type Tx } from "../client.ts";
import { auditLog } from "../schema.ts";

export async function audit(
  tx: Tx,
  entry: { actor: string; action: string; resourceType?: string; resourceId?: string; details?: Record<string, unknown> },
): Promise<void> {
  await tx.insert(auditLog).values({
    orgId: await currentOrgId(tx),
    ...entry,
  });
}
