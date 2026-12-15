import { describe, expect, it } from "vitest";
import { okfFrontmatterSchema } from "@sb/shared";
import { FakeAdapter, loadModelConfig, ModelGateway } from "@sb/models";
import {
  audienceKey,
  buildConcepts,
  DEFAULT_CONCEPT_TYPES,
  fakeIndexingResponder,
  reduceDocument,
  renderConceptFile,
  renderIndexFile,
  resolveCitations,
  slugify,
  sourceKeyFor,
  summarizeChunk,
  summarizeFolder,
} from "../src/index.ts";

const ORG = "00000000-0000-0000-0000-000000000001";
const DOC = { id: "3f2a9c1b-0000-4000-8000-000000000000", name: "contratto.pdf", lastModified: new Date("2026-12-01T10:00:00Z") };

function gateway() {
  const fake = new FakeAdapter({ respond: fakeIndexingResponder });
  const gw = new ModelGateway({ adapters: [fake], routes: loadModelConfig({ MODELS_FAKE: "1" }).routes, embeddingDimensions: 16 });
  return { gw, fake };
}

describe("riassunti gerarchici", () => {
  it("map: riassume un chunk", async () => {
    const { gw } = gateway();
    const s = await summarizeChunk(gw, { orgId: ORG }, { documentName: "a", headingPath: ["X"], content: "Prima frase. Seconda." });
    expect(s).toBe("Prima frase.");
  });

  it("reduce: con molti chunk riduce a gruppi prima della chiamata finale, conservando le citazioni", async () => {
    const { gw, fake } = gateway();
    const chunks = Array.from({ length: 30 }, (_, i) => ({ ordinal: i, headingPath: ["S"], summary: `Fatto numero ${i} del contratto.` }));
    const out = await reduceDocument(gw, { orgId: ORG }, { documentName: "contratto.pdf", chunks }, {
      maxInputChars: 600,
      conceptTypes: DEFAULT_CONCEPT_TYPES,
    });
    const tasks = fake.calls.map((c) => c.task);
    expect(tasks.filter((t) => t === "section_summary").length).toBeGreaterThan(1);
    expect(tasks[tasks.length - 1]).toBe("concept_extraction");
    // ogni chunk resta citato dopo le riduzioni
    for (let i = 0; i < 30; i++) expect(out.summary).toContain(`[^c${i}]`);
    expect(out.concepts[0]?.type).toBe("Processo");
  });

  it("reduce: un documento senza contenuti utili non chiama il modello", async () => {
    const { gw, fake } = gateway();
    const out = await reduceDocument(gw, { orgId: ORG }, { documentName: "x", chunks: [{ ordinal: 0, headingPath: [], summary: "" }] }, { conceptTypes: ["Processo"] });
    expect(out).toEqual({ summary: "", concepts: [] });
    expect(fake.calls).toHaveLength(0);
  });

  it("cartella: una descrizione per elemento", async () => {
    const { gw } = gateway();
    const out = await summarizeFolder(gw, { orgId: ORG }, {
      title: "Contratti",
      items: [
        { ref: "doc:1", kind: "document", name: "a.pdf", summary: "Contratto di fornitura. Altro." },
        { ref: "folder:2", kind: "folder", name: "Archivio", summary: "Contratti scaduti." },
      ],
    });
    expect(out.items).toEqual([
      { ref: "doc:1", description: "Contratto di fornitura." },
      { ref: "folder:2", description: "Contratti scaduti." },
    ]);
  });
});

describe("concept OKF", () => {
  const chunks = [
    { ordinal: 0, headingPath: ["Durata"], locator: { page: 2, start: 10, end: 90 } },
    { ordinal: 1, headingPath: [], locator: { start: 90, end: 200 } },
  ];

  it("riscrive le note, scarta quelle inventate e aggiunge le definizioni", () => {
    const r = resolveCitations("Dura 24 mesi [^c0]. Inventato [^c9].\n\n[^c0]: definizione del modello", DOC, new Map(chunks.map((c) => [c.ordinal, c])));
    const k = sourceKeyFor(DOC.id, 0);
    expect(r?.body).toBe(`Dura 24 mesi[^${k}]. Inventato.\n\n[^${k}]: contratto.pdf, p. 2, «Durata»`);
    expect(r?.cited.map((c) => c.ordinal)).toEqual([0]);
    expect(resolveCitations("nessuna fonte", DOC, new Map())).toBeNull();
  });

  it("costruisce frontmatter OKF valido con una fonte per passaggio citato", () => {
    const built = buildConcepts({
      document: DOC,
      chunks,
      folderPath: "contratti",
      generator: "second-brain/0.2.0",
      generatedAt: new Date("2026-12-15T12:00:00Z"),
      spaceSlug: "commerciale",
      extraction: {
        summary: "",
        concepts: [
          { type: "Processo", title: "Rinnovo del contratto", description: "Come si rinnova.", tags: ["Contratti", "contratti"], body: "Dura 24 mesi [^c0][^c1]." },
          { type: "Processo", title: "Rinnovo del contratto", description: "Doppione.", tags: [], body: "Altro [^c1]." },
          { type: "Glossario", title: "Senza fonti", description: "x", tags: [], body: "Niente note." },
        ],
      },
    });
    expect(built.map((c) => c.path)).toEqual(["contratti/rinnovo-del-contratto.md", "contratti/rinnovo-del-contratto-2.md"]);
    const fm = okfFrontmatterSchema.parse(built[0]!.frontmatter);
    expect(fm.tags).toEqual(["contratti"]);
    expect(fm.sources?.map((s) => s.id)).toEqual([sourceKeyFor(DOC.id, 0), sourceKeyFor(DOC.id, 1)]);
    expect(fm.sources?.[0]).toMatchObject({ resource: `doc://${DOC.id}`, "x-sb-locator": { page: 2, start: 10, end: 90 } });
    expect(fm.generated).toEqual({ by: "second-brain/0.2.0", at: "2026-12-15T12:00:00.000Z" });
    expect(built[0]!.sources.map((s) => s.sourceKey)).toEqual(fm.sources?.map((s) => s.id));
    const file = renderConceptFile(built[0]!.frontmatter, built[0]!.body);
    expect(file).toMatch(/^---\ntype: Processo\ntitle: Rinnovo del contratto\n/);
  });

  it("slug e index.md", () => {
    expect(slugify("Più qualità: è l'obiettivo!")).toBe("piu-qualita-e-l-obiettivo");
    expect(slugify("???")).toBe("senza-titolo");
    const md = renderIndexFile({
      title: "Contratti",
      overview: "Tutti i contratti.",
      folders: [{ href: "archivio/index.md", title: "Archivio", description: "Scaduti." }],
      concepts: [{ href: "rinnovo.md", title: "Rinnovo" }],
      documents: [{ title: "contratto.pdf", description: "Fornitura." }],
    });
    expect(md).toBe(
      "# Contratti\n\nTutti i contratti.\n\n## Cartelle\n\n- [Archivio](archivio/index.md): Scaduti.\n\n## Concept\n\n- [Rinnovo](rinnovo.md)\n\n## Documenti sorgente\n\n- contratto.pdf: Fornitura.\n",
    );
  });

  it("la chiave del pubblico non dipende dall'ordine né dai duplicati", () => {
    expect(audienceKey(["b", "a", "a"])).toBe(audienceKey(["a", "b"]));
    expect(audienceKey(["a"])).not.toBe(audienceKey(["a", "b"]));
  });
});
