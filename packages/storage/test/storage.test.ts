import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BlobNotFoundError, contentHash, documentStorageKey, LocalFsStorage, MemoryStorage } from "../src/index.ts";

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

describe.each([
  ["memoria", async () => new MemoryStorage()],
  [
    "cartella locale",
    async () => {
      const d = await mkdtemp(join(tmpdir(), "sb-storage-"));
      dirs.push(d);
      return new LocalFsStorage(d);
    },
  ],
])("storage %s", (_name, make) => {
  it("salva e rilegge i byte", async () => {
    const s = await make();
    const bytes = new TextEncoder().encode("ciao");
    await s.put("org/a/space/b/x", bytes, "text/plain");
    expect(new TextDecoder().decode(await s.get("org/a/space/b/x"))).toBe("ciao");
  });

  it("segnala un file mancante e rifiuta chiavi che escono dalla radice", async () => {
    const s = await make();
    await expect(s.get("org/x")).rejects.toBeInstanceOf(BlobNotFoundError);
    await expect(s.put("../fuori", new Uint8Array(), "x")).rejects.toThrow(/non valida/);
    await expect(s.put("/assoluta", new Uint8Array(), "x")).rejects.toThrow(/non valida/);
  });
});

describe("chiavi e hash", () => {
  it("la chiave del documento include organizzazione, space e hash", () => {
    const h = contentHash(new TextEncoder().encode("a"));
    expect(h).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(documentStorageKey("o", "s", "d", h)).toBe(`org/o/space/s/documents/d/${h.slice(7)}`);
  });
});
