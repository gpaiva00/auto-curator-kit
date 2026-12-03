import { describe, expect, it } from "vitest";
import { safeTruncate, toWellFormedText, trunc } from "../src/index.js";

const WELL_FORMED = (s: string) => toWellFormedText(s) === s;
const MATH_G = "\u{1D690}"; // 𝕘, surrogate pair

describe("safeTruncate", () => {
  it("never splits a surrogate pair and counts code points", () => {
    const s = `${"a".repeat(58)}${MATH_G}bbb`; // pair would straddle index 59 of the old slice
    const out = safeTruncate(s, 60);
    expect(WELL_FORMED(out)).toBe(true);
    expect(out.endsWith("…")).toBe(true);
    expect(Array.from(out)).toHaveLength(60);
    expect(out).toBe(`${"a".repeat(58)}${MATH_G}…`);

    const short = safeTruncate(MATH_G.repeat(5), 5);
    expect(short).toBe(MATH_G.repeat(5));
    expect(Array.from(safeTruncate(MATH_G.repeat(10), 5))).toHaveLength(5);
  });

  it("repairs lone surrogates instead of emitting them", () => {
    const out = safeTruncate(`x${"\uD835"}y`, 10);
    expect(WELL_FORMED(out)).toBe(true);
    expect(out).toContain("\uFFFD");
    expect(toWellFormedText("\uD835")).toBe("\uFFFD");
  });

  it("trims trailing space and only adds the ellipsis when it cut", () => {
    expect(safeTruncate("abc", 10)).toBe("abc");
    expect(safeTruncate("abc      ", 10)).toBe("abc");
    expect(safeTruncate("abcde", 4)).toBe("abc…");
  });

  it("trunc (messages) keeps the cut well-formed with the character at the limit", () => {
    const out = trunc(`${"a".repeat(58)}${MATH_G}bbb`, 60);
    expect(WELL_FORMED(out)).toBe(true);
    expect(out.endsWith("…")).toBe(true);
  });
});
