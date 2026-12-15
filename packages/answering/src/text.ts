/**
 * Funzioni di testo deterministiche, condivise da fact checking, smistamento e fornitore finto.
 * Lavorano su italiano senza dizionari: normalizzazione, parole significative con radice approssimata, numeri.
 */

const STOPWORDS = new Set(
  (
    "il lo la i gli le un uno una di a da in con su per tra fra e ed o od ma se che chi cui non più meno come qual " +
    "del dello della dei degli delle al allo alla ai agli alle dal dallo dalla dai dagli dalle nel nello nella nei " +
    "negli nelle sul sullo sulla sui sugli sulle col coi è sono era erano essere ha hanno avere viene vengono " +
    "questo questa questi queste quello quella quelli quelle suo sua suoi sue loro anche già solo ogni tutto tutti " +
    "tutte molto poi quando dove quale quali quanto cosa sia siano deve devono può possono stato stata"
  )
    .split(" ")
    .map((w) => w.normalize("NFKD").replace(/[\u0300-\u036f]/g, "")),
);

/** Minuscole, senza accenti, virgolette e apostrofi uniformati, spazi compattati, markdown essenziale rimosso. */
export function normalizeText(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[‘’`´]/g, "'")
    .replace(/[“”«»„]/g, '"')
    .replace(/[*_#>|]/g, " ")
    .replace(/(\d)[.  ](?=\d{3}\b)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** Radice approssimata: i primi 6 caratteri bastano a far coincidere singolare, plurale e coniugazioni vicine. */
const stem = (w: string) => (w.length > 6 ? w.slice(0, 6) : w);

/** Parole significative (senza stopword, almeno 3 caratteri), ridotte alla radice. */
export function contentTokens(s: string): string[] {
  const words = normalizeText(s).match(/[a-z][a-z0-9']*|\d+(?:[.,]\d+)*/g) ?? [];
  return words.map((w) => w.replace(/^[a-z]+'/, "")).filter((w) => w.length >= 3 && !STOPWORDS.has(w)).map(stem);
}

/** Quota delle parole significative di `claim` presenti in `passage` (0 se claim non ne ha). */
export function tokenCoverage(claim: string, passage: string): number {
  const c = [...new Set(contentTokens(claim))];
  if (!c.length) return 0;
  const p = new Set(contentTokens(passage));
  return c.filter((t) => p.has(t)).length / c.length;
}

const MONTHS = ["gennaio", "febbraio", "marzo", "aprile", "maggio", "giugno", "luglio", "agosto", "settembre", "ottobre", "novembre", "dicembre"];
const NUMBER_WORDS: Record<string, number> = {
  due: 2, tre: 3, quattro: 4, cinque: 5, sei: 6, sette: 7, otto: 8, nove: 9, dieci: 10, undici: 11, dodici: 12,
  quindici: 15, venti: 20, trenta: 30, quaranta: 40, cinquanta: 50, sessanta: 60, novanta: 90, cento: 100, mille: 1000,
};

/**
 * Numeri citati: cifre, importi, percentuali, date numeriche, mesi e numeri scritti in lettere (le trappole
 * tipiche: "1 maggio" invece di "1 marzo", "sei mesi" invece di "quattro settimane"). Normalizzati: separatori
 * delle migliaia rimossi, virgola decimale uniformata al punto, zeri iniziali tolti ("01/03" → "1/3"),
 * mesi come "mese:3", numeri in lettere come cifre.
 */
export function extractNumbers(s: string): string[] {
  const norm = normalizeText(s);
  const out = new Set<string>();
  for (const w of norm.match(/[a-z]+/g) ?? []) {
    const month = MONTHS.indexOf(w);
    if (month >= 0) out.add(`mese:${month + 1}`);
    else if (NUMBER_WORDS[w] !== undefined) out.add(String(NUMBER_WORDS[w]));
  }
  for (const m of norm.matchAll(/\d+(?:[.,/-]\d+)*/g)) {
    const raw = m[0];
    if (/[/-]/.test(raw)) {
      out.add(raw.split(/[/-]/).map((x) => String(Number(x))).join("/"));
    } else {
      out.add(String(Number(raw.replace(",", "."))));
    }
  }
  return [...out];
}

/** true se tutti i numeri dell'affermazione compaiono nel passaggio. */
export function numbersFoundIn(claim: string, passage: string): { numeric: boolean; found: boolean; missing: string[] } {
  const nums = extractNumbers(claim);
  if (!nums.length) return { numeric: false, found: true, missing: [] };
  const have = new Set(extractNumbers(passage));
  const missing = nums.filter((n) => !have.has(n));
  return { numeric: true, found: missing.length === 0, missing };
}

/** Citazioni letterali nell'affermazione: testo tra virgolette di almeno tre parole. */
export function quotedSpans(s: string): string[] {
  return [...normalizeText(s).matchAll(/"([^"]{8,})"/g)].map((m) => m[1]!.trim()).filter((q) => q.split(" ").length >= 3);
}

export function containsNormalized(haystack: string, needle: string): boolean {
  const n = normalizeText(needle).replace(/[.;:,]+$/, "");
  return n.length > 0 && normalizeText(haystack).includes(n);
}

/** Similarità coseno tra due vettori della stessa lunghezza. */
export function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** Frasi di un testo, con le note [^id] attaccate alla frase che le precede. */
export function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?](?:\s*\[\^[^\]]+\])*)\s+(?!\[\^)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function escapeAttr(s: string): string {
  return s.replace(/[&"<>]/g, (c) => ({ "&": "&amp;", '"': "&quot;", "<": "&lt;", ">": "&gt;" })[c]!);
}
