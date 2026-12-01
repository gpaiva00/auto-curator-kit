import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import {
  BODY_TARGET_CHARS,
  CAROUSEL_H,
  CAROUSEL_W,
  CarouselTooShortError,
  deriveCarouselSlides,
  fitBrutalistText,
  footerParts,
  pillSubject,
  renderCarousel,
  sanitizeText,
  titleHasNumber,
  type ResolvedBrand,
} from "../src/index.js";
import { BRICOLAGE, loadBrutalistFonts } from "../src/render/fonts-brutalist.js";

const brand: ResolvedBrand = {
  name: "Perfil Teste",
  handle: "@perfilteste",
  colors: { primary: "#4A22E8", accent: "#E5173F", background: "#FFFFFF", text: "#111111" },
  fontFamily: "Inter",
};

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "carousel-"));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

const bodyWith = (n: number): string =>
  Array.from({ length: n }, (_, i) => `Parágrafo número ${i + 1} com uma frase.`).join("\n\n");

async function dims(png: Buffer): Promise<[number | undefined, number | undefined, string | undefined]> {
  const m = await sharp(png).metadata();
  return [m.width, m.height, m.format];
}

async function hasPink(png: Buffer): Promise<boolean> {
  const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  for (let i = 0; i < data.length; i += info.channels) {
    if (Math.abs(data[i]! - 255) < 12 && Math.abs(data[i + 1]! - 62) < 20 && Math.abs(data[i + 2]! - 181) < 20) return true;
  }
  return false;
}

describe("carousel derivation", () => {
  it("closing question leaves the body and does not repeat", () => {
    const body = "Primeiro parágrafo. Ele tem duas frases.\n\nSegundo parágrafo com contexto.\n\nTerceiro fecha com uma pergunta?";
    const d = deriveCarouselSlides("Título", body, 5);
    expect(d.closing).toBe("Terceiro fecha com uma pergunta?");
    expect(d.body.join(" ")).not.toContain("pergunta?");
    expect(d.body).toHaveLength(3);
  });

  it("without a question the last paragraph is the closing", () => {
    const body = "A primeira. A segunda.\n\nB primeira. B segunda.\n\nC final.";
    const d = deriveCarouselSlides("Título", body, 5);
    expect(d.closing).toBe("C final.");
    expect(d.body).toHaveLength(3);
    expect(d.body.join(" ")).not.toContain("C final.");
  });

  it("few paragraphs are split by sentence before grouping", () => {
    const d = deriveCarouselSlides("Título", "Frase um. Frase dois. Frase três.\n\nParágrafo final.", 5);
    expect(d.closing).toBe("Parágrafo final.");
    expect(d.body).toEqual(["Frase um.", "Frase dois.", "Frase três."]);
  });

  it("groups consecutive paragraphs without cutting mid-sentence", () => {
    const body = Array.from({ length: 6 }, (_, i) => `Parágrafo ${i + 1} ` + "com texto suficiente para agrupar. ".repeat(4).trim()).join("\n\n") + "\n\nFecho final.";
    const d = deriveCarouselSlides("Título", body, 5);
    expect(d.body).toHaveLength(3);
    const original = new Set(body.split(/\s+/));
    for (const slide of d.body) {
      expect(slide.length).toBeLessThan(1e5);
      expect(slide).toMatch(/[.!?]$/);
      for (const word of slide.split(/\s+/)) expect(original.has(word)).toBe(true);
    }
    const longest = Math.max(...d.body.map((s) => s.length));
    expect(longest).toBeGreaterThan(BODY_TARGET_CHARS * 0.4);
  });

  it("respects 5, 6 and 7 slides when there is enough text", () => {
    for (const n of [5, 6, 7]) {
      const d = deriveCarouselSlides("Título", bodyWith(14), n);
      expect(1 + d.body.length + 1).toBe(n);
    }
  });

  it("single paragraph ending in a question derives 4 slides; rendering rejects below the default minimum", async () => {
    const body = "Uma frase anterior com contexto. Outra frase de apoio. E a pergunta final?";
    const d = deriveCarouselSlides("Título", body, 5);
    expect(d.closing).toBe("E a pergunta final?");
    expect(d.body.length).toBe(2);
    expect(1 + d.body.length + 1).toBe(4);
    expect(d.body.join(" ")).toContain("Uma frase anterior com contexto.");
    expect(d.body.join(" ")).toContain("Outra frase de apoio.");
    await expect(renderCarousel({ brand, headline: "Título", body, outDir: path.join(dir, "q4"), slides: 5 }))
      .rejects.toMatchObject({ name: "CarouselTooShortError", total: 4, min: 5 });
  });

  it("fills 6 slides by splitting clauses when sentences are not enough", () => {
    const body = "Contexto inicial: ponto um; ponto dois; ponto tres. Fecho final?";
    const d = deriveCarouselSlides("Título", body, 6);
    expect(d.closing).toBe("Fecho final?");
    expect(1 + d.body.length + 1).toBe(6);
  });
});

describe("brutalist pieces", () => {
  it("highlight only exists when the title carries a number", () => {
    expect(titleHasNumber("40% mais curto")).toBe(true);
    expect(titleHasNumber("O texto mudou")).toBe(false);
  });

  it("pill subject uses the subject cut at a word boundary, never the headline", () => {
    expect(pillSubject("Assunto muito comprido que passa do limite", brand)).toBe("Assunto muito comprido que");
    expect(pillSubject("Posts que vendem", brand)).toBe("Posts que vendem");
    expect(pillSubject(undefined, brand)).toBe(brand.name);
    expect(pillSubject("", brand)).toBe(brand.name);
    expect(pillSubject(undefined, brand)).not.toBe("Título qualquer");
  });

  it("pill subject ignores platform names, in any case", () => {
    for (const p of ["LinkedIn", "linkedin", "Threads", "Instagram", "X", "Twitter", "TikTok", "Facebook"]) {
      expect(pillSubject(p, brand)).toBe(brand.name);
    }
  });

  it("footer shows handle and counter; closing puts the name on the left and handle plus counter on the right", () => {
    const open = footerParts(2, 5, brand, { handle: "@marca" });
    expect(open.left).toContain("@marca");
    expect(open.right).toBe("2/5");
    const close = footerParts(6, 6, { ...brand, name: "Gabriel Paiva" }, { handle: "gpaiva" }, true);
    expect(close).toEqual({ left: "Gabriel Paiva", right: "gpaiva · 6/6" });
  });

  it("closing does not repeat the name and omits an empty handle", () => {
    expect(footerParts(5, 5, brand, { handle: brand.name }, true)).toEqual({ left: brand.name, right: "5/5" });
    expect(footerParts(5, 5, { ...brand, handle: "" }, undefined, true)).toEqual({ left: brand.name, right: "5/5" });
  });

  it("cover fits a 160-character title in 4 lines without ellipsis", async () => {
    const fonts = loadBrutalistFonts();
    const title = sanitizeText(
      "Criador de conteúdo paulistano revela bastidores da maior campanha publicitária do ano e confirma parceria com marcas internacionais para os próximos lançamentos",
    ).slice(0, 160);
    expect(title).toHaveLength(160);
    const fit = await fitBrutalistText(title, {
      width: 864, sizes: [92, 84, 76, 68, 60, 52, 44, 40], maxLines: 4, lineHeight: 1.08,
      weight: 800, letterSpacing: -2, fontName: BRICOLAGE, fonts,
    });
    expect(fit.lines).toBeLessThanOrEqual(4);
    expect(fit.truncated).toBe(false);
    expect(fit.text).toBe(title);
    expect(fit.text).not.toContain("…");
  });

  it("long title and paragraph truncate only on word boundaries", async () => {
    const fonts = loadBrutalistFonts();
    const title = "Uma frase bastante longa ".repeat(24).trim();
    const fitTitle = await fitBrutalistText(title, {
      width: 864, sizes: [92, 76], maxLines: 3, lineHeight: 1.08, weight: 800, fontName: BRICOLAGE, fonts,
    });
    expect(fitTitle.lines).toBeLessThanOrEqual(3);
    const titleWords = new Set(title.split(/\s+/));
    for (const word of fitTitle.text.replace(/…$/, "").split(/\s+/)) expect(titleWords.has(word)).toBe(true);

    const para = "Texto de parágrafo longo ".repeat(40).trim();
    const fitBody = await fitBrutalistText(para, {
      width: 864, sizes: [48, 40], maxLines: 8, lineHeight: 1.32, weight: 500, fontName: "DM Sans", fonts,
    });
    expect(fitBody.lines).toBeLessThanOrEqual(8);
    const bodyWords = new Set(para.split(/\s+/));
    for (const word of fitBody.text.replace(/…$/, "").split(/\s+/)) expect(bodyWords.has(word)).toBe(true);
  });
});

describe("carousel render", () => {
  it("5 slides: 5 PNGs 1080x1350 and a 5-page PDF", async () => {
    const out = path.join(dir, "five");
    const result = await renderCarousel({
      brand, headline: "Título do carrossel", body: bodyWith(10), outDir: out, slides: 5,
      footer: { handle: "@marca" },
    });
    expect(result.slides).toHaveLength(5);
    for (const slide of result.slides) {
      expect(await dims(slide.png)).toEqual([CAROUSEL_W, CAROUSEL_H, "png"]);
      const onDisk = await readFile(slide.path);
      expect(onDisk.length).toBe(slide.png.length);
    }
    const info = await stat(result.pdfPath);
    expect(info.size).toBeGreaterThan(0);
    const pdf = await PDFDocument.load(await readFile(result.pdfPath));
    expect(pdf.getPageCount()).toBe(5);
    expect(pdf.getPages()[0]!.getSize()).toEqual({ width: CAROUSEL_W, height: CAROUSEL_H });
  }, 60_000);

  it("one paragraph without a question throws CarouselTooShortError and writes nothing", async () => {
    const out = path.join(dir, "too-short-paragraph");
    await expect(renderCarousel({ brand, headline: "Título", body: "Só um parágrafo sem pergunta.", outDir: out, slides: 5 }))
      .rejects.toBeInstanceOf(CarouselTooShortError);
    await expect(stat(out)).rejects.toThrow();
  });

  it("explicit minSlides allows the short case and writes a 2-page PDF", async () => {
    const out = path.join(dir, "allowed-short");
    const result = await renderCarousel({ brand, headline: "Título", body: "Só um parágrafo sem pergunta.", outDir: out, slides: 5, minSlides: 2 });
    expect(result.slides).toHaveLength(2);
    const pdf = await PDFDocument.load(await readFile(result.pdfPath));
    expect(pdf.getPageCount()).toBe(2);
  });

  it("enough text renders 5, 6 and 7 slides with matching PDF pages", async () => {
    for (const n of [5, 6, 7]) {
      const result = await renderCarousel({
        brand, headline: "Título do carrossel", body: bodyWith(14), outDir: path.join(dir, `n${n}`), slides: n,
      });
      expect(result.slides).toHaveLength(n);
      const pdf = await PDFDocument.load(await readFile(result.pdfPath));
      expect(pdf.getPageCount()).toBe(n);
    }
  }, 120_000);

  it("pink highlight on the cover only when the headline has a number", async () => {
    const withNumber = await renderCarousel({
      brand, headline: "40% mais curto", body: bodyWith(8), outDir: path.join(dir, "with"), slides: 5,
    });
    expect(await hasPink(withNumber.slides[0]!.png)).toBe(true);

    const withoutNumber = await renderCarousel({
      brand, headline: "O texto mudou", body: bodyWith(8), outDir: path.join(dir, "without"), slides: 5,
    });
    expect(await hasPink(withoutNumber.slides[0]!.png)).toBe(false);
  }, 120_000);
});
