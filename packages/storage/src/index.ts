import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";

/**
 * Archivio dei file originali. In produzione un bucket (GCS o S3) sotto org/<org_id>/space/<space_id>/;
 * in locale una cartella. Le chiavi sono percorsi relativi con "/" come separatore.
 */
export interface BlobStorage {
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  get(key: string): Promise<Uint8Array>;
}

export class BlobNotFoundError extends Error {
  constructor(readonly key: string) {
    super(`file non trovato: ${key}`);
    this.name = "BlobNotFoundError";
  }
}

const KEY_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

export function assertValidKey(key: string): void {
  if (!KEY_RE.test(key) || key.split("/").some((p) => p === "." || p === "..")) {
    throw new Error(`chiave di storage non valida: ${key}`);
  }
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Hash del contenuto nel formato salvato in document.content_hash. */
export function contentHash(bytes: Uint8Array): string {
  return `sha256:${sha256Hex(bytes)}`;
}

/** Chiave dei file originali: una versione per hash, così un aggiornamento non sovrascrive la precedente. */
export function documentStorageKey(orgId: string, spaceId: string, documentId: string, hash: string): string {
  const hex = hash.replace(/^sha256:/, "");
  return `org/${orgId}/space/${spaceId}/documents/${documentId}/${hex}`;
}

export class MemoryStorage implements BlobStorage {
  readonly #files = new Map<string, Uint8Array>();

  async put(key: string, bytes: Uint8Array, _contentType?: string): Promise<void> {
    assertValidKey(key);
    this.#files.set(key, new Uint8Array(bytes));
  }

  async get(key: string): Promise<Uint8Array> {
    assertValidKey(key);
    const f = this.#files.get(key);
    if (!f) throw new BlobNotFoundError(key);
    return new Uint8Array(f);
  }
}

export class LocalFsStorage implements BlobStorage {
  readonly #root: string;

  constructor(root: string) {
    this.#root = resolve(root);
  }

  #path(key: string): string {
    assertValidKey(key);
    const p = resolve(this.#root, ...key.split("/"));
    if (!p.startsWith(this.#root + sep)) throw new Error(`chiave fuori dalla radice: ${key}`);
    return p;
  }

  async put(key: string, bytes: Uint8Array, _contentType?: string): Promise<void> {
    const p = this.#path(key);
    await mkdir(dirname(p), { recursive: true });
    // scrittura atomica: un lettore non vede mai un file a metà
    const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, bytes);
    await rename(tmp, p);
  }

  async get(key: string): Promise<Uint8Array> {
    try {
      return new Uint8Array(await readFile(this.#path(key)));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new BlobNotFoundError(key);
      throw e;
    }
  }
}

/** Storage da variabili d'ambiente: STORAGE_DIR per la cartella locale. */
export function createStorageFromEnv(env: Record<string, string | undefined> = process.env): BlobStorage {
  if (env.STORAGE_DIR) return new LocalFsStorage(env.STORAGE_DIR);
  throw new Error("STORAGE_DIR non impostata (gli adattatori GCS e S3 arriveranno con il deploy in cloud)");
}
