import { sql } from "drizzle-orm";
import {
  bigserial,
  boolean,
  check,
  customType,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import {
  ACL_EFFECTS,
  ORG_ROLES,
  OKF_STATUSES,
  PERMISSION_LEVELS,
  PRINCIPAL_TYPES,
  RESOURCE_TYPES,
  SPACE_VISIBILITIES,
  VERIFICATION_STATUSES,
  type OkfFrontmatter,
  type SbLocator,
} from "@sb/shared";

/**
 * Schema relazionale del second brain.
 *
 * Convenzioni:
 * - ogni tabella porta org_id e ha row-level security (vedi migrazione rls);
 * - le chiavi esterne includono org_id, così una riga non può puntare a una riga di un'altra organizzazione;
 * - gli embedding sono pgvector senza dimensioni fisse: le dimensioni dipendono dal modello configurato
 *   (EMBEDDING_DIMENSIONS) e l'indice HNSW si crea per quelle dimensioni (vedi embedding-index.ts).
 *   Cambiare modello o dimensioni richiede una reindicizzazione pianificata.
 */

const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });

/** vector senza dimensioni: ogni riga ha le dimensioni del modello che l'ha prodotta. */
const anyVector = customType<{ data: number[]; driverData: string }>({
  dataType: () => "vector",
  toDriver: (v) => `[${v.join(",")}]`,
  fromDriver: (v) => (typeof v === "string" ? (JSON.parse(v) as number[]) : (v as unknown as number[])),
});

const id = () => uuid("id").primaryKey().defaultRandom();
const orgId = () => uuid("org_id").notNull();
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());

export const orgRole = pgEnum("org_role", ORG_ROLES);
export const permissionLevel = pgEnum("permission_level", PERMISSION_LEVELS);
export const principalType = pgEnum("principal_type", PRINCIPAL_TYPES);
export const resourceType = pgEnum("resource_type", RESOURCE_TYPES);
export const aclEffect = pgEnum("acl_effect", ACL_EFFECTS);
export const spaceVisibility = pgEnum("space_visibility", SPACE_VISIBILITIES);
export const documentStatus = pgEnum("document_status", ["queued", "processing", "ready", "failed"]);
export const conceptStatus = pgEnum("concept_status", OKF_STATUSES);
export const verificationStatus = pgEnum("verification_status", VERIFICATION_STATUSES);
export const sourceKind = pgEnum("source_kind", ["document", "note"]);
export const proposalStatus = pgEnum("proposal_status", ["pending", "accepted", "rejected"]);
export const chatRole = pgEnum("chat_role", ["user", "assistant"]);
export const correctionSource = pgEnum("correction_source", ["document", "note", "superseded"]);
export const correctionStatus = pgEnum("correction_status", ["pending", "in_review", "published", "rejected", "superseded"]);
/** Chi ha creato una cartella: una persona, o la divisione automatica di una cartella troppo grande. */
export const folderOrigin = pgEnum("folder_origin", ["manual", "auto_split"]);

// ---------------------------------------------------------------------------
// Tenant, utenti, gruppi
// ---------------------------------------------------------------------------

export const organization = pgTable("organization", {
  id: id(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  plan: text("plan").notNull().default("free"),
  settings: jsonb("settings").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: createdAt(),
});

export const appUser = pgTable(
  "app_user",
  {
    id: id(),
    orgId: orgId().references(() => organization.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    displayName: text("display_name").notNull(),
    role: orgRole("role").notNull().default("member"),
    /** Identificativo nell'identity provider (OIDC subject o SCIM id). */
    externalId: text("external_id"),
    active: boolean("active").notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [
    unique("app_user_org_id_uq").on(t.orgId, t.id),
    uniqueIndex("app_user_org_email_uq").on(t.orgId, sql`lower(${t.email})`),
    uniqueIndex("app_user_org_external_uq").on(t.orgId, t.externalId),
  ],
);

export const userGroup = pgTable(
  "user_group",
  {
    id: id(),
    orgId: orgId().references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    externalId: text("external_id"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("user_group_org_id_uq").on(t.orgId, t.id),
    unique("user_group_org_name_uq").on(t.orgId, t.name),
    uniqueIndex("user_group_org_external_uq").on(t.orgId, t.externalId),
  ],
);

export const groupMember = pgTable(
  "group_member",
  {
    orgId: orgId(),
    groupId: uuid("group_id").notNull(),
    userId: uuid("user_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.groupId, t.userId] }),
    foreignKey({ columns: [t.orgId, t.groupId], foreignColumns: [userGroup.orgId, userGroup.id] }).onDelete(
      "cascade",
    ),
    foreignKey({ columns: [t.orgId, t.userId], foreignColumns: [appUser.orgId, appUser.id] }).onDelete("cascade"),
    index("group_member_user_idx").on(t.userId),
  ],
);

// ---------------------------------------------------------------------------
// Space, cartelle, documenti, chunk
// ---------------------------------------------------------------------------

export const space = pgTable(
  "space",
  {
    id: id(),
    orgId: orgId().references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    visibility: spaceVisibility("visibility").notNull().default("private"),
    createdAt: createdAt(),
  },
  (t) => [unique("space_org_id_uq").on(t.orgId, t.id), unique("space_org_slug_uq").on(t.orgId, t.slug)],
);

export const folder = pgTable(
  "folder",
  {
    id: id(),
    orgId: orgId(),
    spaceId: uuid("space_id").notNull(),
    parentId: uuid("parent_id"),
    name: text("name").notNull(),
    /**
     * auto_split: creata dalla divisione automatica della cartella padre. Un caricamento nella cartella padre
     * con il nome di un documento spostato qui resta un aggiornamento di quel documento.
     */
    origin: folderOrigin("origin").notNull().default("manual"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("folder_org_id_uq").on(t.orgId, t.id),
    unique("folder_org_space_id_uq").on(t.orgId, t.spaceId, t.id),
    unique("folder_sibling_name_uq").on(t.spaceId, t.parentId, t.name).nullsNotDistinct(),
    foreignKey({ columns: [t.orgId, t.spaceId], foreignColumns: [space.orgId, space.id] }).onDelete("cascade"),
    // la cartella padre deve stare nello stesso space
    foreignKey({
      name: "folder_parent_fk",
      columns: [t.orgId, t.spaceId, t.parentId],
      foreignColumns: [t.orgId, t.spaceId, t.id],
    }).onDelete("cascade"),
    check("folder_not_own_parent", sql`${t.parentId} is null or ${t.parentId} <> ${t.id}`),
    index("folder_parent_idx").on(t.parentId),
  ],
);

export const document = pgTable(
  "document",
  {
    id: id(),
    orgId: orgId(),
    spaceId: uuid("space_id").notNull(),
    folderId: uuid("folder_id"),
    name: text("name").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    /** sha256 del contenuto: se non cambia, l'ingest termina subito. */
    contentHash: text("content_hash").notNull(),
    /** Chiave in object storage: org/<org_id>/space/<space_id>/... */
    storageKey: text("storage_key").notNull(),
    status: documentStatus("status").notNull().default("queued"),
    error: text("error"),
    /** Numero di versione del contenuto: cresce a ogni aggiornamento con hash diverso. */
    revision: integer("revision").notNull().default(1),
    /** Hash e versione della pipeline dell'ultima indicizzazione riuscita: se coincidono, il job termina subito. */
    indexedHash: text("indexed_hash"),
    pipelineVersion: text("pipeline_version"),
    indexedAt: timestamp("indexed_at", { withTimezone: true }),
    /** Inizio dell'ultima indicizzazione e sua durata in millisecondi, per le misure di scala. */
    indexingStartedAt: timestamp("indexing_started_at", { withTimezone: true }),
    indexingMs: integer("indexing_ms"),
    /** Riassunto del documento (reduce per documento), con note [^id] verso i chunk. */
    summary: text("summary"),
    createdBy: uuid("created_by"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("document_org_id_uq").on(t.orgId, t.id),
    // un nome per cartella: un nuovo caricamento con lo stesso nome è un aggiornamento
    unique("document_name_uq").on(t.spaceId, t.folderId, t.name).nullsNotDistinct(),
    unique("document_org_space_id_uq").on(t.orgId, t.spaceId, t.id),
    foreignKey({ columns: [t.orgId, t.spaceId], foreignColumns: [space.orgId, space.id] }).onDelete("cascade"),
    foreignKey({
      name: "document_folder_fk",
      columns: [t.orgId, t.spaceId, t.folderId],
      foreignColumns: [folder.orgId, folder.spaceId, folder.id],
    }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.createdBy], foreignColumns: [appUser.orgId, appUser.id] }).onDelete(
      "set null (created_by)" as "set null",
    ),
    index("document_space_folder_idx").on(t.spaceId, t.folderId),
    index("document_status_idx").on(t.orgId, t.status),
  ],
);

export const chunk = pgTable(
  "chunk",
  {
    id: id(),
    orgId: orgId(),
    documentId: uuid("document_id").notNull(),
    ordinal: integer("ordinal").notNull(),
    /** Percorso di titoli della sezione, es. ["Contratti", "Rinnovi"]. */
    headingPath: text("heading_path").array().notNull().default(sql`'{}'::text[]`),
    content: text("content").notNull(),
    locator: jsonb("locator").$type<SbLocator>().notNull().default({}),
    tsv: tsvector("tsv")
      .notNull()
      .generatedAlwaysAs(sql`to_tsvector('italian', content)`),
    /** sha256 di titoli e contenuto: un chunk invariato riusa riassunto ed embedding. */
    contentHash: text("content_hash").notNull(),
    embedding: anyVector("embedding"),
    /** <fornitore>:<modello> che ha prodotto l'embedding. */
    embeddingModel: text("embedding_model"),
    /** Riassunto del chunk (map). */
    summary: text("summary"),
    /** Chiave di idempotenza del riassunto: hash di contenuto, versione del prompt e modello. */
    summaryKey: text("summary_key"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("chunk_document_ordinal_uq").on(t.documentId, t.ordinal),
    foreignKey({ columns: [t.orgId, t.documentId], foreignColumns: [document.orgId, document.id] }).onDelete(
      "cascade",
    ),
    index("chunk_tsv_idx").using("gin", t.tsv),
    index("chunk_content_hash_idx").on(t.documentId, t.contentHash),
  ],
);

// ---------------------------------------------------------------------------
// Concept OKF versionati
// ---------------------------------------------------------------------------

export const concept = pgTable(
  "concept",
  {
    id: id(),
    orgId: orgId(),
    spaceId: uuid("space_id").notNull(),
    folderId: uuid("folder_id"),
    /** Percorso del file nel bundle OKF dello space, es. "processi/onboarding.md". */
    path: text("path").notNull(),
    type: text("type").notNull(),
    title: text("title"),
    status: conceptStatus("status").notNull().default("draft"),
    /** Versione corrente, usata per il controllo ottimistico di concorrenza. */
    currentVersion: integer("current_version").notNull().default(1),
    /** true se un umano ha modificato il concept: le rigenerazioni propongono differenze invece di sovrascrivere. */
    humanEdited: boolean("human_edited").notNull().default(false),
    /** Da quando il concept è scaduto (stale_after superato) senza essere stato riconfermato; null se valido. */
    staleSince: timestamp("stale_since", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("concept_org_id_uq").on(t.orgId, t.id),
    unique("concept_space_path_uq").on(t.spaceId, t.path),
    foreignKey({ columns: [t.orgId, t.spaceId], foreignColumns: [space.orgId, space.id] }).onDelete("cascade"),
    foreignKey({
      name: "concept_folder_fk",
      columns: [t.orgId, t.spaceId, t.folderId],
      foreignColumns: [folder.orgId, folder.spaceId, folder.id],
    }).onDelete("cascade"),
    check("concept_path_md", sql`${t.path} like '%.md' and ${t.path} not like '/%'`),
  ],
);

export const conceptVersion = pgTable(
  "concept_version",
  {
    id: id(),
    orgId: orgId(),
    conceptId: uuid("concept_id").notNull(),
    version: integer("version").notNull(),
    frontmatter: jsonb("frontmatter").$type<OkfFrontmatter>().notNull(),
    body: text("body").notNull(),
    /** Attore OKF che ha scritto questa versione: <producer>/<version> o human:<id>. */
    generatedBy: text("generated_by").notNull(),
    generatedAt: timestamp("generated_at", { withTimezone: true }).notNull().defaultNow(),
    /** Versione dei prompt usata, per l'idempotenza delle rigenerazioni. */
    promptVersion: text("prompt_version"),
    changeNote: text("change_note"),
    /** Testo per la ricerca full-text: titolo, descrizione e corpo. */
    tsv: tsvector("tsv")
      .notNull()
      .generatedAlwaysAs(
        sql`to_tsvector('italian', coalesce(frontmatter->>'title', '') || ' ' || coalesce(frontmatter->>'description', '') || ' ' || body)`,
      ),
    /** Embedding di titolo, descrizione e corpo, per la ricerca vettoriale sui concept. */
    embedding: anyVector("embedding"),
    embeddingModel: text("embedding_model"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("concept_version_uq").on(t.conceptId, t.version),
    index("concept_version_tsv_idx").using("gin", t.tsv),
    unique("concept_version_org_uq").on(t.orgId, t.conceptId, t.version),
    foreignKey({ columns: [t.orgId, t.conceptId], foreignColumns: [concept.orgId, concept.id] }).onDelete(
      "cascade",
    ),
    check("concept_version_positive", sql`${t.version} > 0`),
  ],
);

export const conceptSource = pgTable(
  "concept_source",
  {
    id: id(),
    orgId: orgId(),
    conceptId: uuid("concept_id").notNull(),
    conceptVersion: integer("concept_version").notNull(),
    /** sources[].id nel frontmatter OKF. */
    sourceKey: text("source_key").notNull(),
    kind: sourceKind("kind").notNull().default("document"),
    documentId: uuid("document_id"),
    /** Hash del documento letto in generazione: se cambia, la citazione va riverificata. */
    documentHash: text("document_hash"),
    /** Per le fonti di tipo nota: testo e autore della dichiarazione. */
    noteText: text("note_text"),
    noteAuthorId: uuid("note_author_id"),
    locator: jsonb("locator").$type<SbLocator>().notNull().default({}),
    verificationStatus: verificationStatus("verification_status").notNull().default("unverified"),
    verifiedBy: text("verified_by"),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    unique("concept_source_key_uq").on(t.conceptId, t.conceptVersion, t.sourceKey),
    foreignKey({
      columns: [t.orgId, t.conceptId, t.conceptVersion],
      foreignColumns: [conceptVersion.orgId, conceptVersion.conceptId, conceptVersion.version],
    }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.documentId], foreignColumns: [document.orgId, document.id] }).onDelete(
      "restrict",
    ),
    foreignKey({ columns: [t.orgId, t.noteAuthorId], foreignColumns: [appUser.orgId, appUser.id] }),
    check(
      "concept_source_kind",
      sql`(${t.kind} = 'document' and ${t.documentId} is not null and ${t.documentHash} is not null)
        or (${t.kind} = 'note' and ${t.noteText} is not null and ${t.noteAuthorId} is not null)`,
    ),
    index("concept_source_document_idx").on(t.documentId),
  ],
);

/** Link markdown tra concept, indicizzati solo per riferimenti inversi e link rotti. */
export const conceptLink = pgTable(
  "concept_link",
  {
    orgId: orgId(),
    fromConceptId: uuid("from_concept_id").notNull(),
    /** Destinazione così come scritta nel markdown. */
    target: text("target").notNull(),
    /** Concept risolto, null se il link è rotto. */
    toConceptId: uuid("to_concept_id"),
  },
  (t) => [
    primaryKey({ columns: [t.fromConceptId, t.target] }),
    foreignKey({ columns: [t.orgId, t.fromConceptId], foreignColumns: [concept.orgId, concept.id] }).onDelete(
      "cascade",
    ),
    foreignKey({ columns: [t.orgId, t.toConceptId], foreignColumns: [concept.orgId, concept.id] }).onDelete(
      "set null (to_concept_id)" as "set null",
    ),
    index("concept_link_to_idx").on(t.toConceptId),
  ],
);

/**
 * Proposta di modifica di un concept corretto a mano (o condiviso con altri documenti): la rigenerazione
 * non lo sovrascrive, propone una differenza che un revisore accetta o rifiuta.
 */
export const conceptProposal = pgTable(
  "concept_proposal",
  {
    id: id(),
    orgId: orgId(),
    conceptId: uuid("concept_id").notNull(),
    /** Versione del concept su cui è calcolata la proposta. */
    baseVersion: integer("base_version").notNull(),
    frontmatter: jsonb("frontmatter").$type<OkfFrontmatter>().notNull(),
    body: text("body").notNull(),
    /** Fonti della proposta, nel formato di ConceptSourceInput. */
    sources: jsonb("sources").$type<Array<{ sourceKey: string; documentId: string; locator: SbLocator }>>().notNull(),
    generatedBy: text("generated_by").notNull(),
    promptVersion: text("prompt_version"),
    /** Documento la cui indicizzazione ha prodotto la proposta. */
    documentId: uuid("document_id"),
    reason: text("reason").notNull(),
    status: proposalStatus("status").notNull().default("pending"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.conceptId], foreignColumns: [concept.orgId, concept.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.documentId], foreignColumns: [document.orgId, document.id] }).onDelete(
      "set null (document_id)" as "set null",
    ),
    index("concept_proposal_concept_idx").on(t.conceptId, t.status),
  ],
);

/**
 * Riassunto gerarchico (index.md) di una cartella o della radice dello space (folder_id null).
 * Una cartella può averne più di uno: ognuno copre solo contenuti con lo stesso pubblico (audience_key),
 * così un riassunto non fa trapelare documenti riservati.
 */
export const summaryNode = pgTable(
  "summary_node",
  {
    id: id(),
    orgId: orgId(),
    spaceId: uuid("space_id").notNull(),
    folderId: uuid("folder_id"),
    /** Hash dell'insieme di utenti che possono leggere tutti i documenti coperti. */
    audienceKey: text("audience_key").notNull(),
    /** Panoramica generata. */
    overview: text("overview").notNull(),
    /** index.md completo, pronto per l'export del bundle. */
    body: text("body").notNull(),
    /** Hash degli input: se non cambia, la rigenerazione si salta. */
    inputHash: text("input_hash").notNull(),
    promptVersion: text("prompt_version").notNull(),
    generatedBy: text("generated_by").notNull(),
    generatedAt: timestamp("generated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("summary_node_org_id_uq").on(t.orgId, t.id),
    unique("summary_node_audience_uq").on(t.spaceId, t.folderId, t.audienceKey).nullsNotDistinct(),
    foreignKey({ columns: [t.orgId, t.spaceId], foreignColumns: [space.orgId, space.id] }).onDelete("cascade"),
    foreignKey({
      name: "summary_node_folder_fk",
      columns: [t.orgId, t.spaceId, t.folderId],
      foreignColumns: [folder.orgId, folder.spaceId, folder.id],
    }).onDelete("cascade"),
  ],
);

/** Documenti coperti da un riassunto, anche attraverso le sottocartelle: servono per il filtro dei permessi. */
export const summaryNodeDocument = pgTable(
  "summary_node_document",
  {
    orgId: orgId(),
    nodeId: uuid("node_id").notNull(),
    documentId: uuid("document_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.nodeId, t.documentId] }),
    foreignKey({ columns: [t.orgId, t.nodeId], foreignColumns: [summaryNode.orgId, summaryNode.id] }).onDelete(
      "cascade",
    ),
    foreignKey({ columns: [t.orgId, t.documentId], foreignColumns: [document.orgId, document.id] }).onDelete(
      "cascade",
    ),
    index("summary_node_document_doc_idx").on(t.documentId),
  ],
);

// ---------------------------------------------------------------------------
// Modelli: rotte per organizzazione e tracciamento delle chiamate
// ---------------------------------------------------------------------------

/** Rotta personalizzata di un compito per un'organizzazione; senza riga vale la configurazione. */
export const modelRoute = pgTable(
  "model_route",
  {
    orgId: orgId().references(() => organization.id, { onDelete: "cascade" }),
    task: text("task").notNull(),
    /** ModelRoute: provider, model, params, fallback, pricing. */
    route: jsonb("route").$type<Record<string, unknown>>().notNull(),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.task] })],
);

/** Una riga per chiamata a un modello: compito, fornitore, modello, token, costo. Solo inserimento e lettura. */
export const modelCall = pgTable(
  "model_call",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    orgId: orgId().references(() => organization.id, { onDelete: "cascade" }),
    task: text("task").notNull(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    inputTokens: integer("input_tokens").notNull(),
    outputTokens: integer("output_tokens").notNull(),
    costUsd: numeric("cost_usd", { precision: 14, scale: 8, mode: "number" }).notNull(),
    durationMs: integer("duration_ms").notNull(),
    ok: boolean("ok").notNull(),
    error: text("error"),
    subject: text("subject"),
    /** primary, fallback, candidate (rilascio graduale) o shadow. */
    variant: text("variant").notNull().default("primary"),
    createdAt: createdAt(),
  },
  (t) => [
    index("model_call_org_time_idx").on(t.orgId, t.createdAt),
    check("model_call_variant", sql`${t.variant} in ('primary', 'fallback', 'candidate', 'shadow')`),
  ],
);

/**
 * Esecuzione shadow: la stessa richiesta elaborata dal modello principale (risposta mostrata) e dal candidato
 * (mai mostrata), per confrontarli sul traffico reale. La richiesta contiene solo testo che l'utente poteva
 * leggere e resta nell'organizzazione; si cancella dopo SHADOW_RETENTION_DAYS.
 */
export const modelShadowSample = pgTable(
  "model_shadow_sample",
  {
    id: id(),
    orgId: orgId().references(() => organization.id, { onDelete: "cascade" }),
    task: text("task").notNull(),
    subject: text("subject"),
    /** text, json o decision. */
    kind: text("kind").notNull(),
    request: jsonb("request").$type<Record<string, unknown>>().notNull(),
    primaryProvider: text("primary_provider").notNull(),
    primaryModel: text("primary_model").notNull(),
    primaryOutput: jsonb("primary_output"),
    primaryMs: integer("primary_ms").notNull(),
    primaryCostUsd: numeric("primary_cost_usd", { precision: 14, scale: 8, mode: "number" }).notNull(),
    candidateProvider: text("candidate_provider").notNull(),
    candidateModel: text("candidate_model").notNull(),
    candidateOutput: jsonb("candidate_output"),
    candidateError: text("candidate_error"),
    candidateMs: integer("candidate_ms").notNull(),
    candidateCostUsd: numeric("candidate_cost_usd", { precision: 14, scale: 8, mode: "number" }).notNull(),
    /** Confronto: accordo calcolato (json e decisioni) o verdetto del giudice fisso (testo). */
    comparison: jsonb("comparison").$type<Record<string, unknown>>(),
    createdAt: createdAt(),
  },
  (t) => [
    index("model_shadow_sample_task_idx").on(t.orgId, t.task, t.candidateModel, t.createdAt),
    check("model_shadow_sample_kind", sql`${t.kind} in ('text', 'json', 'decision')`),
  ],
);

// ---------------------------------------------------------------------------
// Permessi
// ---------------------------------------------------------------------------

export const aclEntry = pgTable(
  "acl_entry",
  {
    id: id(),
    orgId: orgId(),
    principalType: principalType("principal_type").notNull(),
    userId: uuid("user_id"),
    groupId: uuid("group_id"),
    resourceType: resourceType("resource_type").notNull(),
    spaceId: uuid("space_id"),
    folderId: uuid("folder_id"),
    documentId: uuid("document_id"),
    permission: permissionLevel("permission").notNull(),
    effect: aclEffect("effect").notNull().default("allow"),
    createdBy: uuid("created_by"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.userId], foreignColumns: [appUser.orgId, appUser.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.groupId], foreignColumns: [userGroup.orgId, userGroup.id] }).onDelete(
      "cascade",
    ),
    foreignKey({ columns: [t.orgId, t.spaceId], foreignColumns: [space.orgId, space.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.folderId], foreignColumns: [folder.orgId, folder.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.documentId], foreignColumns: [document.orgId, document.id] }).onDelete(
      "cascade",
    ),
    check(
      "acl_entry_principal",
      sql`(${t.principalType} = 'user' and ${t.userId} is not null and ${t.groupId} is null)
        or (${t.principalType} = 'group' and ${t.groupId} is not null and ${t.userId} is null)`,
    ),
    check(
      "acl_entry_resource",
      sql`(${t.resourceType} = 'space' and ${t.spaceId} is not null and ${t.folderId} is null and ${t.documentId} is null)
        or (${t.resourceType} = 'folder' and ${t.folderId} is not null and ${t.spaceId} is null and ${t.documentId} is null)
        or (${t.resourceType} = 'document' and ${t.documentId} is not null and ${t.spaceId} is null and ${t.folderId} is null)`,
    ),
    unique("acl_entry_uq")
      .on(t.userId, t.groupId, t.spaceId, t.folderId, t.documentId, t.permission, t.effect)
      .nullsNotDistinct(),
    index("acl_entry_org_idx").on(t.orgId),
  ],
);

/**
 * Permessi di lettura effettivi, materializzati: la ricerca filtra con un join su questa tabella
 * prima di calcolare la similarità. Si aggiorna con refreshEffectiveRead quando cambiano ACL, gruppi o documenti.
 */
export const effectiveRead = pgTable(
  "effective_read",
  {
    orgId: orgId(),
    userId: uuid("user_id").notNull(),
    documentId: uuid("document_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.documentId] }),
    foreignKey({ columns: [t.orgId, t.userId], foreignColumns: [appUser.orgId, appUser.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.documentId], foreignColumns: [document.orgId, document.id] }).onDelete(
      "cascade",
    ),
    index("effective_read_document_idx").on(t.documentId),
  ],
);

/** Registro di accessi, modifiche di ACL e verifiche umane. Il ruolo applicativo può solo inserire e leggere. */
export const auditLog = pgTable(
  "audit_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    orgId: orgId().references(() => organization.id, { onDelete: "cascade" }),
    /** Attore OKF: human:<id>, process:<id>, ... */
    actor: text("actor").notNull(),
    action: text("action").notNull(),
    resourceType: text("resource_type"),
    resourceId: uuid("resource_id"),
    details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [index("audit_log_org_time_idx").on(t.orgId, t.createdAt)],
);

// ---------------------------------------------------------------------------
// Fact checking
// ---------------------------------------------------------------------------

/**
 * Verifica di una coppia affermazione-fonte di una versione di un concept: segnali raccolti (controlli
 * strutturali e di accesso, match testuale, pre-filtro, giudice LLM, secondo parere) ed esito del decision model.
 * Le righe in_review formano la coda di revisione umana.
 */
export const claimCheck = pgTable(
  "claim_check",
  {
    id: id(),
    orgId: orgId(),
    conceptId: uuid("concept_id").notNull(),
    conceptVersion: integer("concept_version").notNull(),
    /** Posizione della frase nel corpo del concept. */
    claimIndex: integer("claim_index").notNull(),
    claim: text("claim").notNull(),
    /** sources[].id citato dalla nota. */
    sourceKey: text("source_key").notNull(),
    outcome: verificationStatus("outcome").notNull(),
    /** Regola del decision model che ha deciso l'esito. */
    reason: text("reason").notNull(),
    signals: jsonb("signals").$type<Record<string, unknown>>().notNull().default({}),
    /** Frase della fonte che giustifica il verdetto, se il giudice l'ha indicata. */
    evidence: text("evidence"),
    checkedBy: text("checked_by").notNull(),
    reviewedBy: uuid("reviewed_by"),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    reviewNote: text("review_note"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("claim_check_org_id_uq").on(t.orgId, t.id),
    unique("claim_check_claim_uq").on(t.conceptId, t.conceptVersion, t.claimIndex, t.sourceKey),
    foreignKey({
      columns: [t.orgId, t.conceptId, t.conceptVersion],
      foreignColumns: [conceptVersion.orgId, conceptVersion.conceptId, conceptVersion.version],
    }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.reviewedBy], foreignColumns: [appUser.orgId, appUser.id] }),
    index("claim_check_outcome_idx").on(t.orgId, t.outcome),
  ],
);

// ---------------------------------------------------------------------------
// Uso quotidiano: chat, correzioni, notifiche, registro delle modifiche
// ---------------------------------------------------------------------------

/** Conversazione in chat di un utente: privata, la vede solo chi l'ha aperta. */
export const conversation = pgTable(
  "conversation",
  {
    id: id(),
    orgId: orgId(),
    userId: uuid("user_id").notNull(),
    title: text("title").notNull(),
    /** Space a cui limitare la ricerca; vuoto per tutti quelli leggibili. */
    spaceIds: uuid("space_ids").array().notNull().default(sql`'{}'::uuid[]`),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("conversation_org_id_uq").on(t.orgId, t.id),
    foreignKey({ columns: [t.orgId, t.userId], foreignColumns: [appUser.orgId, appUser.id] }).onDelete("cascade"),
    index("conversation_user_idx").on(t.userId, t.updatedAt),
  ],
);

/** Messaggio di una conversazione. Le risposte conservano citazioni, concept usati e smistamento. */
export const chatMessage = pgTable(
  "chat_message",
  {
    id: id(),
    orgId: orgId(),
    conversationId: uuid("conversation_id").notNull(),
    role: chatRole("role").notNull(),
    content: text("content").notNull(),
    /** Domanda autonoma usata per la ricerca (riscritta dal contesto della conversazione). */
    searchQuery: text("search_query"),
    found: boolean("found"),
    citations: jsonb("citations").$type<unknown[]>().notNull().default([]),
    /** Concept proposti come approfondimento, visibili all'utente al momento della risposta. */
    conceptIds: uuid("concept_ids").array().notNull().default(sql`'{}'::uuid[]`),
    routing: jsonb("routing").$type<Record<string, unknown>>(),
    model: text("model"),
    /** Valutazione dell'utente: up o down, con nota facoltativa. */
    feedback: text("feedback"),
    feedbackNote: text("feedback_note"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("chat_message_org_id_uq").on(t.orgId, t.id),
    foreignKey({ columns: [t.orgId, t.conversationId], foreignColumns: [conversation.orgId, conversation.id] }).onDelete(
      "cascade",
    ),
    check("chat_message_feedback", sql`${t.feedback} is null or ${t.feedback} in ('up', 'down')`),
    index("chat_message_conversation_idx").on(t.conversationId, t.createdAt),
  ],
);

/**
 * Correzione di un concept proposta dalla chat: nuova versione proposta, fonte della correzione e stato.
 * Il modello prepara la proposta, una persona con write la conferma; chi ha solo read la manda in revisione.
 */
export const conceptCorrection = pgTable(
  "concept_correction",
  {
    id: id(),
    orgId: orgId(),
    conceptId: uuid("concept_id").notNull(),
    /** Versione su cui è calcolata la proposta: alla pubblicazione vale il controllo ottimistico. */
    baseVersion: integer("base_version").notNull(),
    proposedBy: uuid("proposed_by").notNull(),
    /** Messaggio della chat da cui nasce la correzione, se c'è. */
    messageId: uuid("message_id"),
    /** Cosa ha scritto l'utente. */
    comment: text("comment").notNull(),
    sourceType: correctionSource("source_type").notNull(),
    /** Documento più recente indicato come fonte (source_type document) o documento superato (superseded). */
    sourceDocumentId: uuid("source_document_id"),
    frontmatter: jsonb("frontmatter").$type<OkfFrontmatter>().notNull(),
    body: text("body").notNull(),
    /** Fonti della versione proposta, nel formato di ConceptSourceInput. */
    sources: jsonb("sources").$type<unknown[]>().notNull(),
    /** Frasi della versione corrente sostenute da documenti ancora validi che la correzione cambia. */
    conflicts: jsonb("conflicts").$type<Array<{ sentence: string; sourceKeys: string[] }>>().notNull().default([]),
    status: correctionStatus("status").notNull().default("pending"),
    generatedBy: text("generated_by").notNull(),
    publishedVersion: integer("published_version"),
    decidedBy: uuid("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decisionNote: text("decision_note"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("concept_correction_org_id_uq").on(t.orgId, t.id),
    foreignKey({ columns: [t.orgId, t.conceptId], foreignColumns: [concept.orgId, concept.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.proposedBy], foreignColumns: [appUser.orgId, appUser.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.decidedBy], foreignColumns: [appUser.orgId, appUser.id] }),
    foreignKey({ columns: [t.orgId, t.messageId], foreignColumns: [chatMessage.orgId, chatMessage.id] }).onDelete(
      "set null (message_id)" as "set null",
    ),
    foreignKey({ columns: [t.orgId, t.sourceDocumentId], foreignColumns: [document.orgId, document.id] }).onDelete(
      "set null (source_document_id)" as "set null",
    ),
    index("concept_correction_concept_idx").on(t.conceptId, t.status),
    index("concept_correction_status_idx").on(t.orgId, t.status),
  ],
);

/** Utenti che seguono uno space: ricevono le notifiche delle modifiche. */
export const spaceFollow = pgTable(
  "space_follow",
  {
    orgId: orgId(),
    userId: uuid("user_id").notNull(),
    spaceId: uuid("space_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.spaceId] }),
    foreignKey({ columns: [t.orgId, t.userId], foreignColumns: [appUser.orgId, appUser.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.spaceId], foreignColumns: [space.orgId, space.id] }).onDelete("cascade"),
    index("space_follow_space_idx").on(t.spaceId),
  ],
);

/**
 * Notifica per un utente. Si crea solo per chi può vedere la risorsa citata, così titolo e testo
 * non fanno trapelare contenuti riservati. Un trigger avvisa le connessioni in ascolto (pg_notify).
 */
export const notification = pgTable(
  "notification",
  {
    id: id(),
    orgId: orgId(),
    userId: uuid("user_id").notNull(),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    body: text("body"),
    resourceType: text("resource_type"),
    resourceId: uuid("resource_id"),
    spaceId: uuid("space_id"),
    readAt: timestamp("read_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.userId], foreignColumns: [appUser.orgId, appUser.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.spaceId], foreignColumns: [space.orgId, space.id] }).onDelete("cascade"),
    index("notification_user_idx").on(t.userId, t.createdAt),
  ],
);

/** Righe del log.md di uno space: ingest, correzioni, verifiche, scadenze. Solo inserimento e lettura. */
export const changeLog = pgTable(
  "change_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    orgId: orgId(),
    spaceId: uuid("space_id").notNull(),
    /** Concept interessato: la riga è visibile solo a chi vede il concept. */
    conceptId: uuid("concept_id"),
    conceptPath: text("concept_path"),
    action: text("action").notNull(),
    actor: text("actor").notNull(),
    summary: text("summary").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.spaceId], foreignColumns: [space.orgId, space.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.conceptId], foreignColumns: [concept.orgId, concept.id] }).onDelete(
      "set null (concept_id)" as "set null",
    ),
    index("change_log_space_time_idx").on(t.spaceId, t.createdAt),
  ],
);

/**
 * Caso del set di test sulle risposte nato da una correzione confermata: la stessa domanda deve ricevere
 * la risposta corretta anche dopo un cambio di modello.
 */
export const answerTestCase = pgTable(
  "answer_test_case",
  {
    id: id(),
    orgId: orgId(),
    question: text("question").notNull(),
    /** Fatti che la risposta deve riportare: il testo della correzione. */
    reference: text("reference").notNull(),
    conceptId: uuid("concept_id"),
    correctionId: uuid("correction_id"),
    createdBy: uuid("created_by"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("answer_test_case_correction_uq").on(t.correctionId),
    foreignKey({ columns: [t.orgId, t.conceptId], foreignColumns: [concept.orgId, concept.id] }).onDelete(
      "set null (concept_id)" as "set null",
    ),
    foreignKey({ columns: [t.orgId, t.correctionId], foreignColumns: [conceptCorrection.orgId, conceptCorrection.id] }).onDelete(
      "set null (correction_id)" as "set null",
    ),
  ],
);

/** Tabelle con row-level security per org_id (organization usa la propria colonna id). */
export const TENANT_TABLES = [
  "app_user",
  "user_group",
  "group_member",
  "space",
  "folder",
  "document",
  "chunk",
  "concept",
  "concept_version",
  "concept_source",
  "concept_link",
  "acl_entry",
  "effective_read",
  "audit_log",
  "concept_proposal",
  "summary_node",
  "summary_node_document",
  "model_route",
  "model_call",
  "model_shadow_sample",
  "claim_check",
  "conversation",
  "chat_message",
  "concept_correction",
  "space_follow",
  "notification",
  "change_log",
  "answer_test_case",
] as const;
