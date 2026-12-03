import { describe, expect, it } from "vitest";
import { safeTruncate, toWellFormedText, trunc } from "../src/index.js";

const WELL_FORMED = (s: string) => toWellFormedText(s) === s;
const MATH_G = "\u{1D690}"; // 𝕘, surrogate pair

describe("safeTruncate", () => {
  it("never splits a surrogate pair and respects the UTF-16 budget", () => {
    const s = `${"a".repeat(58)}${MATH_G}bbb`; // the pair would straddle index 59 of the old slice
    const out = safeTruncate(s, 60);
    expect(WELL_FORMED(out)).toBe(true);
    expect(out.endsWith("…")).toBe(true);
    expect(out.length).toBeLessThanOrEqual(60);
    expect(out).toBe(`${"a".repeat(58)}…`);

    const fits = safeTruncate(MATH_G.repeat(5), 10);
    expect(fits).toBe(MATH_G.repeat(5)); // .length 10 fits exactly, no cut
    const cut = safeTruncate(MATH_G.repeat(10), 5);
    expect(cut).toBe(`${MATH_G.repeat(2)}…`); // 4 units + ellipsis
    expect(cut.length).toBe(5);
  });

  it("family emoji (one grapheme, many UTF-16 units) fit text and caption limits at grapheme boundaries", () => {
    const family = "👨‍👩‍👧‍👦";
    const text = safeTruncate(family.repeat(3000), 4096);
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(WELL_FORMED(text)).toBe(true);
    expect(text.endsWith("…")).toBe(true);
    const textBody = text.slice(0, -1);
    expect(textBody.split(family).join("")).toBe(""); // cut only between whole families

    const caption = safeTruncate(family.repeat(3000), 1024);
    expect(caption.length).toBeLessThanOrEqual(1024);
    expect(WELL_FORMED(caption)).toBe(true);
    expect(caption.endsWith("…")).toBe(true);
    expect(caption.slice(0, -1).split(family).join("")).toBe("");
  });

  it("text without emoji and within the limit is unchanged", () => {
    const plain = "a".repeat(4096);
    expect(safeTruncate(plain, 4096)).toBe(plain);
    expect(safeTruncate("texto simples", 4096)).toBe("texto simples");
  });

  it("repairs lone surrogates instead of emitting them", () => {
    const out = safeTruncate(`x${"\uD835"}y`, 10);
    expect(WELL_FORMED(out)).toBe(true);
    expect(out).toContain("\uFFFD");
    expect(toWellFormedText("\uD835")).toBe("\uFFFD");
  });

  it("only trims trailing space when it cuts; short text is returned identically", () => {
    expect(safeTruncate("abc", 10)).toBe("abc");
    expect(safeTruncate("abc   \n  ", 10)).toBe("abc   \n  ");
    expect(safeTruncate("abcde", 4)).toBe("abc…");
    expect(safeTruncate("abc   ", 4)).toBe("abc…");
  });

  it("trunc (messages) keeps the cut well-formed with the character at the limit", () => {
    const out = trunc(`${"a".repeat(58)}${MATH_G}bbb`, 60);
    expect(WELL_FORMED(out)).toBe(true);
    expect(out.endsWith("…")).toBe(true);
  });
});
