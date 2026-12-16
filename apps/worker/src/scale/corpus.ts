import { readdir, readFile, stat } from "node:fs/promises";
import { extname, join, relative } from "node:path";

/** Un documento del corpus di misura: space, cartella (percorso) e contenuto. */
export interface ScaleDocument {
  space: string;
  folder: string;
  name: string;
  mimeType: string;
  bytes: Uint8Array;
  /** Argomento del documento sintetico, per generare domande pertinenti. */
  topic?: string;
}

/** Generatore pseudo-casuale con seme: lo stesso corpus a ogni esecuzione. */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Argomenti del corpus sintetico: ognuno con il proprio lessico, così gli embedding si raggruppano per argomento. */
export const TOPICS = [
  { name: "Rimborsi spese", space: "amministrazione", words: ["trasferta", "rimborso", "nota spese", "ricevuta", "pernottamento", "chilometrico", "pasto", "anticipo"] },
  { name: "Fatturazione", space: "amministrazione", words: ["fattura", "scadenza", "pagamento", "IVA", "bonifico", "sollecito", "nota di credito", "fornitore"] },
  { name: "Acquisti", space: "amministrazione", words: ["ordine", "preventivo", "fornitore", "budget", "approvazione", "consegna", "listino", "gara"] },
  { name: "Ferie e permessi", space: "hr", words: ["ferie", "permesso", "malattia", "congedo", "straordinario", "turno", "portale HR", "responsabile"] },
  { name: "Formazione", space: "hr", words: ["corso", "attestato", "formazione", "docente", "ore", "aula", "piano formativo", "valutazione"] },
  { name: "Onboarding", space: "hr", words: ["assunzione", "badge", "portatile", "account", "buddy", "primo giorno", "contratto", "visita medica"] },
  { name: "Sicurezza informatica", space: "tecnico", words: ["password", "accesso", "VPN", "backup", "incidente", "phishing", "crittografia", "autenticazione"] },
  { name: "Rilasci software", space: "tecnico", words: ["rilascio", "merge request", "test", "produzione", "rollback", "pipeline", "revisione", "versione"] },
  { name: "Infrastruttura", space: "tecnico", words: ["server", "database", "monitoraggio", "disponibilità", "allarme", "capacità", "rete", "manutenzione"] },
  { name: "Contratti clienti", space: "commerciale", words: ["canone", "penale", "SLA", "rinnovo", "recesso", "cliente", "durata", "giornata uomo"] },
  { name: "Offerte commerciali", space: "commerciale", words: ["offerta", "sconto", "listino", "trattativa", "margine", "proposta", "cliente", "validità"] },
  { name: "Qualità", space: "tecnico", words: ["non conformità", "audit", "procedura", "indicatore", "azione correttiva", "certificazione", "verifica", "registro"] },
] as const;

const DEPARTMENTS = ["Amministrazione", "Risorse umane", "Sviluppo", "Vendite", "Operazioni", "Direzione", "Assistenza", "Qualità"];
const MONTHS = ["gennaio", "febbraio", "marzo", "aprile", "maggio", "giugno", "luglio", "agosto", "settembre", "ottobre", "novembre", "dicembre"];

function pick<T>(r: () => number, xs: readonly T[]): T {
  return xs[Math.floor(r() * xs.length)]!;
}

/**
 * Corpus sintetico e deterministico in italiano: `count` documenti markdown di circa `chars` caratteri,
 * con titoli, regole numeriche e date, distribuiti su 4 space. Una parte dei documenti finisce in una cartella
 * "Archivio" unica per space, che a migliaia di documenti supera la soglia di divisione automatica.
 */
export function syntheticCorpus(count: number, options: { chars?: number; seed?: number; archiveShare?: number } = {}): ScaleDocument[] {
  const r = rng(options.seed ?? 7);
  const target = options.chars ?? 4000;
  const archiveShare = options.archiveShare ?? 0.4;
  const docs: ScaleDocument[] = [];
  for (let i = 0; i < count; i++) {
    const topic = TOPICS[i % TOPICS.length]!;
    const dept = pick(r, DEPARTMENTS);
    const year = 2020 + Math.floor(r() * 7);
    const title = `${topic.name}: ${pick(r, topic.words)} ${dept.toLowerCase()} ${year}`;
    const parts = [`# ${title}`, ""];
    let section = 0;
    while (parts.join("\n").length < target) {
      section++;
      const w = () => pick(r, topic.words);
      parts.push(`## ${section}. ${w()[0]!.toUpperCase()}${w().slice(1)}`, "");
      for (let p = 0; p < 3; p++) {
        const n = 2 + Math.floor(r() * 58);
        const amount = (10 + Math.floor(r() * 990)) * 10;
        const day = 1 + Math.floor(r() * 28);
        parts.push(
          `Per ${w()} e ${w()} il reparto ${dept} applica la regola ${i}.${section}.${p}: il termine è di ${n} giorni lavorativi ` +
            `e l'importo massimo è di ${amount} euro. La regola vale dal ${day} ${pick(r, MONTHS)} ${year} e riguarda ${w()}, ${w()} e ${w()}. ` +
            `In caso di ${w()} si informa il responsabile ${pick(r, DEPARTMENTS).toLowerCase()} entro ${1 + Math.floor(r() * 9)} giorni.`,
          "",
        );
      }
    }
    const archive = r() < archiveShare;
    docs.push({
      space: topic.space,
      folder: archive ? "Archivio" : `${topic.name}/${year}`,
      name: `${String(i).padStart(5, "0")}-${title.replace(/[^\p{L}\p{N}]+/gu, "-").toLowerCase().slice(0, 80)}.md`,
      mimeType: "text/markdown",
      bytes: new TextEncoder().encode(parts.join("\n")),
      topic: topic.name,
    });
  }
  return docs;
}

const MIME: Record<string, string> = {
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".html": "text/html",
  ".htm": "text/html",
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

/**
 * Documenti reali da una cartella: la prima sottocartella è lo space, il resto del percorso diventa l'albero
 * delle cartelle. Si leggono solo i formati che la pipeline estrae.
 */
export async function corpusFromDirectory(root: string, limit = Infinity): Promise<ScaleDocument[]> {
  const out: ScaleDocument[] = [];
  async function walk(dir: string) {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (out.length >= limit) return;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      const mimeType = MIME[extname(entry.name).toLowerCase()];
      if (!mimeType || !(await stat(full)).isFile()) continue;
      const rel = relative(root, full).split(/[\\/]/);
      const space = rel.length > 1 ? rel[0]! : "documenti";
      const folder = rel.slice(rel.length > 1 ? 1 : 0, -1).join("/");
      out.push({ space, folder, name: rel[rel.length - 1]!, mimeType, bytes: new Uint8Array(await readFile(full)) });
    }
  }
  await walk(root);
  return out;
}

/** Domande per la prova di carico: dal lessico degli argomenti, o dai titoli dei documenti reali. */
export function scaleQueries(docs: readonly ScaleDocument[], count: number, seed = 11): string[] {
  const r = rng(seed);
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const d = docs[Math.floor(r() * docs.length)]!;
    const topic = TOPICS.find((t) => t.name === d.topic);
    if (topic) {
      out.push(pick(r, [`Entro quanti giorni si gestisce ${pick(r, topic.words)}?`, `Qual è l'importo massimo per ${pick(r, topic.words)}?`, `Chi va informato in caso di ${pick(r, topic.words)}?`]));
    } else {
      const words = d.name.replace(/\.[a-z0-9]+$/i, "").split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 3);
      out.push(`Cosa dice ${words.slice(0, 4).join(" ") || d.name}?`);
    }
  }
  return out;
}
