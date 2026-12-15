import { z } from "zod";

/**
 * Attori OKF: `<producer>/<version>`, `human:<id>`, `process:<id>`, `team:<id>`.
 */
export const okfActorSchema = z
  .string()
  .regex(/^((human|process|team):[^\s]+|[^\s:/]+\/[^\s]+)$/, "attore OKF non valido");

export const okfStampSchema = z.object({
  by: okfActorSchema,
  at: z.iso.datetime({ offset: true }),
});
export type OkfStamp = z.infer<typeof okfStampSchema>;

/** Posizione di una citazione nel documento originale (chiave di estensione x-sb-locator). */
export const sbLocatorSchema = z.object({
  page: z.number().int().positive().optional(),
  start: z.number().int().nonnegative().optional(),
  end: z.number().int().nonnegative().optional(),
  quote: z.string().optional(),
});
export type SbLocator = z.infer<typeof sbLocatorSchema>;

export const okfSourceSchema = z.looseObject({
  id: z.string().min(1),
  resource: z.string().min(1),
  title: z.string().optional(),
  author: z.string().optional(),
  last_modified: z.string().optional(),
  "x-sb-locator": sbLocatorSchema.optional(),
});
export type OkfSource = z.infer<typeof okfSourceSchema>;

export const OKF_STATUSES = ["draft", "stable", "deprecated"] as const;

/**
 * Frontmatter di un concept document OKF. Solo `type` è obbligatorio;
 * le chiavi di estensione (prefisso x-) sono ammesse e conservate.
 */
export const okfFrontmatterSchema = z
  .looseObject({
    type: z.string().min(1),
    title: z.string().optional(),
    description: z.string().optional(),
    resource: z.string().optional(),
    tags: z.array(z.string()).optional(),
    sources: z.array(okfSourceSchema).optional(),
    generated: okfStampSchema.optional(),
    verified: z.union([okfStampSchema, z.array(okfStampSchema)]).optional(),
    status: z.enum(OKF_STATUSES).optional(),
    stale_after: z.string().optional(),
    superseded_by: z.string().optional(),
  })
  .superRefine((fm, ctx) => {
    const ids = (fm.sources ?? []).map((s) => s.id);
    const dup = ids.find((id, i) => ids.indexOf(id) !== i);
    if (dup) {
      ctx.addIssue({ code: "custom", path: ["sources"], message: `sources[].id duplicato: ${dup}` });
    }
  });
export type OkfFrontmatter = z.infer<typeof okfFrontmatterSchema>;

/** Esito della verifica di una citazione (fact checking). */
export const VERIFICATION_STATUSES = [
  "unverified",
  "machine_confirmed",
  "in_review",
  "rejected",
  "human_reviewed",
] as const;
export const verificationStatusSchema = z.enum(VERIFICATION_STATUSES);
export type VerificationStatus = z.infer<typeof verificationStatusSchema>;
