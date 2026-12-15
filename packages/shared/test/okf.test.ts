import { describe, expect, it } from "vitest";
import { okfFrontmatterSchema, permissionIncludes } from "../src/index.ts";

describe("okfFrontmatterSchema", () => {
  it("accetta un concept minimo con solo type", () => {
    expect(okfFrontmatterSchema.parse({ type: "Processo" })).toEqual({ type: "Processo" });
  });

  it("conserva le chiavi di estensione x-sb-", () => {
    const fm = okfFrontmatterSchema.parse({ type: "Cliente", "x-sb-space": "commerciale" });
    expect(fm["x-sb-space"]).toBe("commerciale");
  });

  it("valida fonti, generated e verified", () => {
    const fm = okfFrontmatterSchema.parse({
      type: "Processo",
      sources: [{ id: "s1", resource: "doc://abc", "x-sb-locator": { page: 3, quote: "testo" } }],
      generated: { by: "second-brain/0.1.0", at: "2026-12-15T10:00:00Z" },
      verified: [{ by: "process:factcheck", at: "2026-12-15T10:05:00Z" }],
    });
    expect(fm.sources?.[0]?.["x-sb-locator"]?.page).toBe(3);
  });

  it("rifiuta un frontmatter senza type", () => {
    expect(okfFrontmatterSchema.safeParse({ title: "x" }).success).toBe(false);
  });

  it("rifiuta id di fonte duplicati", () => {
    const r = okfFrontmatterSchema.safeParse({
      type: "Processo",
      sources: [
        { id: "s1", resource: "a" },
        { id: "s1", resource: "b" },
      ],
    });
    expect(r.success).toBe(false);
  });

  it("rifiuta attori non conformi", () => {
    const r = okfFrontmatterSchema.safeParse({
      type: "Processo",
      generated: { by: "qualcuno", at: "2026-12-15T10:00:00Z" },
    });
    expect(r.success).toBe(false);
  });
});

describe("permissionIncludes", () => {
  it("admin include write e read, read non include write", () => {
    expect(permissionIncludes("admin", "read")).toBe(true);
    expect(permissionIncludes("write", "write")).toBe(true);
    expect(permissionIncludes("read", "write")).toBe(false);
  });
});
