import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { ask, hybridSearch } from "@sb/answering";
import {
  getConceptForUser,
  listChangeLog,
  listSpacesForUser,
  listVisibleConcepts,
  listVisibleSummaries,
  renderLogFile,
  withOrg,
  type Db,
} from "@sb/db";
import { renderConceptFile } from "@sb/indexing";
import type { ModelGateway } from "@sb/models";

export interface McpDeps {
  db: Db;
  gateway?: ModelGateway;
  synthesisThreshold?: number;
}

export interface McpPrincipal {
  orgId: string;
  userId: string;
}

const text = (s: string) => ({ content: [{ type: "text" as const, text: s }] });
const json = (v: unknown) => text(JSON.stringify(v, null, 2));
const fail = (s: string) => ({ content: [{ type: "text" as const, text: s }], isError: true });

/**
 * Server MCP per gli agenti: ricerca, risposte citate e lettura di concept, index.md e log.md, sempre con i
 * permessi dell'utente che chiama (lo stesso filtro dell'API). Solo lettura: le modifiche passano dalla chat
 * e dalla revisione, dove serve la conferma di una persona.
 *
 * Trasporto Streamable HTTP senza sessione: ogni richiesta crea server e trasporto legati all'utente, così
 * nessuno stato di un utente sopravvive tra una richiesta e l'altra.
 */
export function buildMcpServer(deps: McpDeps, p: McpPrincipal): McpServer {
  const server = new McpServer(
    { name: "second-brain", version: "0.4.0" },
    {
      instructions:
        "Knowledge base aziendale in formato OKF. Parti da list_spaces e read_index (riassunti gerarchici), poi read_concept; " +
        "per domande puntuali usa search o ask. Ogni risposta di ask cita i passaggi dei documenti: riporta le citazioni.",
    },
  );
  const inOrg = <T>(fn: Parameters<typeof withOrg<T>>[2]) => withOrg(deps.db, p.orgId, fn);
  const readOnly = { readOnlyHint: true, openWorldHint: false };

  server.registerTool(
    "list_spaces",
    { title: "Space leggibili", description: "Space della knowledge base che l'utente può leggere.", inputSchema: {}, annotations: readOnly },
    async () => json(await inOrg((tx) => listSpacesForUser(tx, p.userId)).then((s) => s.map(({ id, name, slug, canWrite }) => ({ id, name, slug, canWrite })))),
  );

  server.registerTool(
    "read_index",
    {
      title: "Leggi index.md",
      description: "Riassunto gerarchico (index.md) della radice di uno space o di una cartella: punto di partenza per navigare.",
      inputSchema: { spaceId: z.uuid(), folderId: z.uuid().optional() },
      annotations: readOnly,
    },
    async ({ spaceId, folderId }) => {
      const summaries = await inOrg((tx) => listVisibleSummaries(tx, p.userId, { spaceId, folderId: folderId ?? null }));
      if (!summaries.length) return fail("nessun index.md visibile per questo space o cartella");
      return text(summaries.map((s) => s.body).join("\n\n---\n\n"));
    },
  );

  server.registerTool(
    "list_concepts",
    {
      title: "Elenca concept",
      description: "Concept visibili (percorso, tipo, titolo, stato), eventualmente di un solo space.",
      inputSchema: { spaceId: z.uuid().optional() },
      annotations: readOnly,
    },
    async ({ spaceId }) =>
      json(
        (await inOrg((tx) => listVisibleConcepts(tx, p.userId, { spaceId }))).map((c) => ({
          id: c.id,
          spaceId: c.spaceId,
          path: c.path,
          type: c.type,
          title: c.title,
          status: c.status,
          stale: c.staleSince !== null,
        })),
      ),
  );

  server.registerTool(
    "read_concept",
    {
      title: "Leggi concept",
      description: "Concept document OKF completo (frontmatter YAML e corpo con note a piè di pagina).",
      inputSchema: { conceptId: z.uuid() },
      annotations: readOnly,
    },
    async ({ conceptId }) => {
      const c = await inOrg((tx) => getConceptForUser(tx, p.userId, conceptId));
      if (!c) return fail("concept non trovato");
      return text(renderConceptFile(c.frontmatter, c.body));
    },
  );

  server.registerTool(
    "read_log",
    {
      title: "Leggi log.md",
      description: "Registro delle modifiche di uno space (log.md OKF), più recenti in cima.",
      inputSchema: { spaceId: z.uuid(), limit: z.number().int().min(1).max(500).optional() },
      annotations: readOnly,
    },
    async ({ spaceId, limit }) => {
      const entries = await inOrg((tx) => listChangeLog(tx, p.userId, spaceId, { limit }));
      if (!entries) return fail("space non trovato");
      return text(renderLogFile(entries));
    },
  );

  server.registerTool(
    "search",
    {
      title: "Cerca",
      description: "Ricerca ibrida (full-text e vettoriale) su passaggi dei documenti e concept, con il percorso nell'albero.",
      inputSchema: {
        query: z.string().min(2).max(500),
        spaceIds: z.array(z.uuid()).max(50).optional(),
        limit: z.number().int().min(1).max(20).optional(),
        verifiedOnly: z.boolean().optional(),
      },
      annotations: readOnly,
    },
    async ({ query, spaceIds, limit, verifiedOnly }) => {
      if (!deps.gateway) return fail("modelli non configurati");
      const out = await hybridSearch({ db: deps.db, gateway: deps.gateway }, { orgId: p.orgId, userId: p.userId, query, spaceIds, limit: limit ?? 8, verifiedOnly });
      return json({
        passages: out.passages.map((x) => ({
          documentId: x.hit.documentId,
          documentName: x.hit.documentName,
          path: x.path,
          section: x.hit.headingPath,
          locator: x.hit.locator,
          text: x.hit.content,
        })),
        concepts: out.concepts.map((x) => ({ id: x.hit.conceptId, path: x.hit.path, title: x.hit.title, description: x.hit.description, verified: x.hit.verified })),
      });
    },
  );

  server.registerTool(
    "ask",
    {
      title: "Chiedi",
      description: "Risposta in italiano con note [^n] che rimandano ai passaggi dei documenti citati; found=false se i documenti non la contengono.",
      inputSchema: { question: z.string().min(3).max(2000), spaceIds: z.array(z.uuid()).max(50).optional() },
      annotations: readOnly,
    },
    async ({ question, spaceIds }) => {
      if (!deps.gateway) return fail("modelli non configurati");
      const out = await ask({ db: deps.db, gateway: deps.gateway, synthesisThreshold: deps.synthesisThreshold }, { orgId: p.orgId, userId: p.userId, question, spaceIds });
      return json({
        found: out.found,
        answer: out.answer,
        citations: out.citations.map((c) => ({ marker: c.marker, documentId: c.documentId, documentName: c.documentName, path: c.path, section: c.headingPath, locator: c.locator, snippet: c.snippet })),
        concepts: out.search.concepts.map((r) => ({ id: r.hit.conceptId, title: r.hit.title, path: r.hit.path, verified: r.hit.verified })),
      });
    },
  );

  return server;
}

/** Gestisce una richiesta MCP (POST JSON-RPC) per l'utente autenticato. */
export async function handleMcpRequest(deps: McpDeps, p: McpPrincipal, req: Request): Promise<Response> {
  const server = buildMcpServer(deps, p);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    // senza sessione la risposta JSON è già completa: si chiude subito
    await server.close();
  }
}
