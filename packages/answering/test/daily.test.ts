import { describe, expect, it } from "vitest";
import { conceptEmbeddingText, condensePrompt, correctionPrompt, diffLines, fakeAnsweringResponder, renderDiff } from "../src/index.ts";

describe("differenze tra versioni", () => {
  it("righe uguali, tolte e aggiunte", () => {
    const d = diffLines("a\nb\nc", "a\nB\nc\nd");
    expect(renderDiff(d)).toBe("  a\n- b\n+ B\n  c\n+ d");
  });
});

describe("fornitore finto per la chat e le correzioni", () => {
  it("una domanda corta eredita la domanda precedente; una lunga resta com'è", () => {
    const history = [{ role: "user" as const, content: "Quanti giorni di ferie spettano ai dipendenti?" }];
    const short = fakeAnsweringResponder("chat_condense", { system: "", prompt: condensePrompt(history, "E ai dirigenti?") }) as { question: string };
    expect(short.question).toContain("ferie");
    const long = "Quali documenti servono per chiedere il rimborso delle spese di trasferta?";
    expect((fakeAnsweringResponder("chat_condense", { system: "", prompt: condensePrompt(history, long) }) as { question: string }).question).toBe(long);
  });

  it("la correzione sostituisce la frase più vicina alla segnalazione e cita la nuova fonte", () => {
    const out = fakeAnsweringResponder("correction_proposal", {
      system: "",
      prompt: correctionPrompt({
        title: "Ferie",
        body: "Le ferie si chiedono con 15 giorni di anticipo. [^a]\nIl piano ferie si approva a maggio. [^b]",
        existingKeys: ["a", "b"],
        comment: "Le ferie ora si chiedono con 30 giorni di anticipo.",
        newSource: { kind: "nota", key: "nota-1", author: "Ada" },
      }),
    }) as { applicable: boolean; body: string };
    expect(out.applicable).toBe(true);
    expect(out.body).toBe("Le ferie ora si chiedono con 30 giorni di anticipo. [^nota-1]\nIl piano ferie si approva a maggio. [^b]");
  });

  it("testo per l'embedding senza note", () => {
    expect(conceptEmbeddingText({ frontmatter: { title: "T" }, body: "Frase. [^a]\n\n[^a]: fonte" })).toBe("T\n\nFrase.");
  });
});
