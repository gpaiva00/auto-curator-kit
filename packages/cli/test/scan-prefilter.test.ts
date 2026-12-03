import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { RawItem } from "@auto-curator/contracts";
import { makeBundle } from "@auto-curator/engine/testing";
import { explainPrefilter } from "../src/commands/scan.js";

const raw = (over: Partial<RawItem> = {}): RawItem => ({
  dedupeKey: "x:1",
  origin: "feed",
  source: "x-feed",
  author: "a",
  text: "Texto do post com detalhes suficientes para a triagem.",
  media: [],
  engagement: {},
  extra: {},
  ...over,
});

const bundle = () => ({ profile: makeBundle(mkdtempSync(join(tmpdir(), "scan-prefilter-"))).profile });
const store = { hasHash: () => false };

describe("scan: explainPrefilter com skipReason", () => {
  it("item descartado pela fonte aparece com o motivo e não passa no pré-filtro", () => {
    const why = explainPrefilter(raw({ skipReason: "x: anúncio" }), bundle(), store, Date.now());
    expect(why).toBe("descartado pela fonte (x: anúncio)");
    expect(Boolean(why)).toBe(true); // scanCommand só conta em "passam" quando why é undefined
  });

  it("skipReason vence as outras regras (inclusive repetido)", () => {
    const why = explainPrefilter(raw({ skipReason: "x: curto (<120 caracteres)" }), bundle(), { hasHash: () => true }, Date.now());
    expect(why).toBe("descartado pela fonte (x: curto (<120 caracteres))");
  });

  it("sem skipReason o comportamento normal continua", () => {
    expect(explainPrefilter(raw(), bundle(), store, Date.now())).toBeUndefined();
  });
});
