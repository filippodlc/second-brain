import { describe, expect, it } from "vitest";
import { FakeAdapter, hashedEmbedding, loadModelConfig, ModelGateway } from "@sb/models";
import { fakeIndexingResponder, kmeans, nameFolderGroups, planFolderSplit, type SplitCandidate } from "../src/index.ts";

const ORG = "00000000-0000-0000-0000-000000000001";
const DIMS = 32;

const TOPICS = {
  rimborsi: "rimborso trasferta nota spese ricevuta pernottamento",
  contratti: "contratto canone penale rinnovo recesso cliente",
  sicurezza: "password accesso backup incidente phishing crittografia",
};

function docs(perTopic: number): SplitCandidate[] {
  return Object.entries(TOPICS).flatMap(([topic, words]) =>
    Array.from({ length: perTopic }, (_, i) => ({
      id: `${topic}-${i}`,
      name: `${topic}-${i}.md`,
      summary: `Documento su ${words}.`,
      status: "ready",
      embedding: hashedEmbedding(`${words} ${topic} variante${i}`, DIMS),
    })),
  );
}

describe("divisione delle cartelle grandi", () => {
  it("k-means raggruppa per argomento ed è deterministico", () => {
    const d = docs(10);
    const a = kmeans(d.map((x) => x.embedding!), 3, { seed: 1 });
    expect(kmeans(d.map((x) => x.embedding!), 3, { seed: 1 })).toEqual(a);
    // i documenti dello stesso argomento finiscono nello stesso gruppo
    for (const topic of Object.keys(TOPICS)) {
      const groups = new Set(d.flatMap((x, i) => (x.id.startsWith(topic) ? [a[i]] : [])));
      expect(groups.size).toBe(1);
    }
    expect(new Set(a).size).toBe(3);
  });

  it("alla prima divisione crea gruppi nuovi; i documenti in indicizzazione o senza embedding restano", () => {
    const d = docs(10);
    d[0] = { ...d[0]!, status: "processing" };
    d[1] = { ...d[1]!, embedding: null };
    const plan = planFolderSplit({ documents: d, autoFolders: [] }, { maxChildren: 20, targetSize: 10, minGroupSize: 3 });
    expect(plan.remaining.sort()).toEqual([d[0]!.id, d[1]!.id].sort());
    expect(plan.groups.every((g) => g.kind === "new")).toBe(true);
    expect(plan.groups.flatMap((g) => g.documentIds)).toHaveLength(28);
    expect(plan.groups.length).toBeGreaterThanOrEqual(2);
  });

  it("i gruppi troppo piccoli si uniscono al più vicino", () => {
    const d = [...docs(10), { id: "solo", name: "solo.md", summary: null, status: "ready", embedding: hashedEmbedding("parole del tutto diverse xyz", DIMS) }];
    const plan = planFolderSplit({ documents: d, autoFolders: [] }, { maxChildren: 20, targetSize: 7, minGroupSize: 3 });
    expect(plan.groups.every((g) => g.documentIds.length >= 3)).toBe(true);
    expect(plan.groups.flatMap((g) => g.documentIds)).toContain("solo");
  });

  it("con sottocartelle automatiche esistenti i nuovi documenti vanno nella più vicina", () => {
    const d = docs(3);
    const centroid = (topic: keyof typeof TOPICS) => hashedEmbedding(`${TOPICS[topic]} ${topic}`, DIMS);
    const plan = planFolderSplit(
      { documents: d, autoFolders: [{ id: "f-r", name: "Rimborsi", centroid: centroid("rimborsi") }, { id: "f-c", name: "Contratti", centroid: centroid("contratti") }] },
      { maxChildren: 5, targetSize: 2, minGroupSize: 1 },
    );
    const byFolder = Object.fromEntries(plan.groups.map((g) => [g.kind === "existing" ? g.folderId : "?", g.documentIds]));
    expect(byFolder["f-r"]).toEqual(expect.arrayContaining(["rimborsi-0", "rimborsi-1", "rimborsi-2"]));
    expect(byFolder["f-c"]).toEqual(expect.arrayContaining(["contratti-0", "contratti-1", "contratti-2"]));
  });

  it("un solo gruppo non divide nulla", () => {
    const d = Array.from({ length: 12 }, (_, i) => ({ id: `x${i}`, name: `x${i}`, summary: null, status: "ready", embedding: hashedEmbedding("stesso testo", DIMS) }));
    expect(planFolderSplit({ documents: d, autoFolders: [] }, { maxChildren: 10, targetSize: 4, minGroupSize: 2 }).groups).toEqual([]);
  });

  it("i nomi dei gruppi sono distinti tra loro e da quelli esistenti", async () => {
    const fake = new FakeAdapter({ respond: () => ({ groups: [{ group: "g1", name: "Contratti" }, { group: "g2", name: "contratti" }, { group: "g3", name: " a/b " }] }) });
    const gw = new ModelGateway({ adapters: [fake], routes: loadModelConfig({ MODELS_FAKE: "1" }).routes, embeddingDimensions: DIMS });
    const names = await nameFolderGroups(gw, { orgId: ORG }, {
      folderName: "Archivio",
      existingNames: ["Contratti"],
      groups: [{ documents: [{ name: "a.md", summary: "x" }] }, { documents: [{ name: "b.md", summary: null }] }, { documents: [] }],
    });
    expect(names).toEqual(["Contratti (2)", "contratti (3)", "a b"]);
    expect(fake.calls[0]!.req.prompt).toContain('<gruppo id="g1" documenti="1">');
    expect(fake.calls[0]!.req.prompt).toContain("Nomi già usati nella cartella: Contratti");
  });

  it("il fornitore finto nomina i gruppi dalla parola più frequente", () => {
    const out = fakeIndexingResponder("folder_split", {
      system: "",
      prompt: '<documento nome="A">\n<gruppo id="g1" documenti="2">\n- contratto-alfa.md: x\n- contratto-beta.md\n</gruppo>\n</documento>',
    }) as { groups: Array<{ group: string; name: string }> };
    expect(out.groups).toEqual([{ group: "g1", name: "Contratto" }]);
  });
});
