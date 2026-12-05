import { describe, expect, it } from "vitest";
import { makeBundle } from "@auto-curator/engine/testing";
import { uiConfig } from "../src/wire.js";
import { tmpDir } from "./helpers.js";

describe("uiConfig: janela do /pauta", () => {
  it("leva research.windowDays do perfil para o bot", () => {
    const bundle = makeBundle(tmpDir(), { research: { enabled: true, windowDays: 14 } } as never);
    expect(uiConfig(bundle).researchWindowDays).toBe(14);
  });
});
