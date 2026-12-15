import { splitSentences } from "../text.ts";

export interface Claim {
  /** Posizione della frase nel corpo (0, 1, 2...). */
  index: number;
  /** Frase senza note né markdown. */
  text: string;
  /** sources[].id citati dalla frase, nell'ordine in cui compaiono. */
  sourceKeys: string[];
}

const NOTE_DEF_LINE = /^\[\^[^\]]+\]:.*$/;
const NOTE_REF = /\[\^([^\]]+)\]/g;

function stripMarkdown(s: string): string {
  return s
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")
    .replace(/[*_`]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Affermazioni di un concept: ogni frase del corpo con le note [^id] che la sostengono. Titoli, righe vuote
 * e definizioni delle note non sono affermazioni. Le frasi senza note restano fuori dal fact checking, ma
 * si contano in `uncited` perché ogni affermazione dovrebbe avere una fonte.
 */
export function extractClaims(body: string): { claims: Claim[]; uncited: string[] } {
  const claims: Claim[] = [];
  const uncited: string[] = [];
  let index = 0;
  for (const line of body.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#") || NOTE_DEF_LINE.test(t) || /^[-*_]{3,}$/.test(t)) continue;
    for (const sentence of splitSentences(t)) {
      const keys = [...new Set([...sentence.matchAll(NOTE_REF)].map((m) => m[1]!))];
      const text = stripMarkdown(sentence.replace(NOTE_REF, "")).replace(/\s+([.,;:!?])/g, "$1");
      if (text.replace(/[^\p{L}\p{N}]/gu, "").length < 3) continue;
      if (keys.length) claims.push({ index: index++, text, sourceKeys: keys });
      else uncited.push(text);
    }
  }
  return { claims, uncited };
}
