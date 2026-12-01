import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { silentLogger } from "@auto-curator/contracts";
import { CAROUSEL_H, CAROUSEL_W, CarouselTooShortError, RenderPreparer, createPreparer, fitBrutalistText, renderCarousel, resolveBrand } from "../src/index.js";
import { DM_SANS, loadBrutalistFonts } from "../src/render/fonts-brutalist.js";
import { makeDraft, makeItem, makeProfile } from "./fixtures/make.js";
import { carouselSubject } from "../src/preparers/carousel.js";

const BODY = [
  "Primeiro parágrafo com uma ideia completa sobre o assunto.",
  "Segundo parágrafo com outra ideia que complementa a primeira.",
  "Terceiro parágrafo curto e direto.",
  "Quarto parágrafo com o fechamento do raciocínio.",
  "E a pergunta final que fecha o carrossel?",
].join("\n\n");

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function tmp(): Promise<string> {
  const d = await mkdtemp(path.join(os.tmpdir(), "media-carousel-"));
  dirs.push(d);
  return d;
}

describe("RenderPreparer.prepareCarousel", () => {
  it("devolve N slide 1080x1350 em Threads e o PDF em LinkedIn, com título e thumbnail", async () => {
    const dir = await tmp();
    const profile = makeProfile({ media: { strategy: "render", carousel: { enabled: true, slides: 6 } } });
    const draft = makeDraft({ body: BODY, headline: "  Título com espaços  " });
    const outDir = path.join(dir, "media", "item-1");
    const prepared = await new RenderPreparer({ logger: silentLogger }).prepareCarousel!(makeItem(), draft, { profile, profileDir: dir, outDir, logger: silentLogger });

    const slides = prepared.filter((m) => m.type === "image");
    const docs = prepared.filter((m) => m.type === "document");
    expect(slides).toHaveLength(6);
    expect(slides.every((m) => m.platform === "threads" && m.width === CAROUSEL_W && m.height === CAROUSEL_H)).toBe(true);
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({ platform: "linkedin", title: "Título com espaços", thumbnailPath: slides[0]!.localPath });
    expect(prepared.every((m) => existsSync(m.localPath))).toBe(true);
    expect(prepared.every((m) => m.localPath.startsWith(path.join(outDir, "carrossel")))).toBe(true);
  }, 120000);

  it("texto curto lança CarouselTooShortError com code CAROUSEL_TOO_SHORT e não escreve nada", async () => {
    const dir = await tmp();
    const profile = makeProfile({ media: { strategy: "render", carousel: { enabled: true, slides: 6 } } });
    const outDir = path.join(dir, "media", "item-1");
    const prep = new RenderPreparer({ logger: silentLogger }).prepareCarousel!(makeItem(), makeDraft({ body: "Curto." }), { profile, profileDir: dir, outDir, logger: silentLogger });
    await expect(prep).rejects.toMatchObject({ name: "CarouselTooShortError", code: "CAROUSEL_TOO_SHORT", total: 2, min: 5 });
    await expect(prep).rejects.toBeInstanceOf(CarouselTooShortError);
    expect(existsSync(path.join(outDir, "carrossel"))).toBe(false);
  }, 120000);
});

async function renderCarouselFrom(profile: ReturnType<typeof makeProfile>, dir: string, body: string, slides: number) {
  return renderCarousel({ brand: resolveBrand(profile, dir), headline: "Título do carrossel", body, outDir: path.join(dir, "out"), slides });
}

const BODY5 = [
  "Primeiro parágrafo com uma ideia completa sobre o assunto.",
  "Segundo parágrafo com outra ideia que complementa a primeira.",
  "Terceiro parágrafo curto e direto.",
  "E a pergunta final que fecha o carrossel?",
].join("\n\n");

describe("createPreparer: carrossel em qualquer strategy", () => {
  it.each(["original", "none"] as const)("%s ganha prepareCarousel com carousel.enabled", async (strategy) => {
    const dir = await tmp();
    const profile = makeProfile({ media: { strategy, carousel: { enabled: true, slides: 5 } } });
    const prep = createPreparer(profile, { logger: silentLogger });
    expect(typeof prep.prepareCarousel).toBe("function");
    const outDir = path.join(dir, "media", "item-1");
    const prepared = await prep.prepareCarousel!(makeItem(), makeDraft({ body: BODY5 }), { profile, profileDir: dir, outDir, logger: silentLogger });
    expect(prepared.filter((m) => m.type === "image")).toHaveLength(5);
    expect(prepared.filter((m) => m.type === "document")).toHaveLength(1);
    expect(prepared.every((m) => existsSync(m.localPath))).toBe(true);
  }, 120000);

  it("sem carousel.enabled não anexa prepareCarousel", () => {
    const prep = createPreparer(makeProfile({ media: { strategy: "original", carousel: { enabled: false } } }), { logger: silentLogger });
    expect(prep.prepareCarousel).toBeUndefined();
  });
});

describe("assunto da pílula", () => {
  it("categoryTag vence as hashtags", () => {
    expect(carouselSubject(makeDraft({ extra: { categoryTag: "Carreira" }, hashtags: ["#outra"] }))).toBe("Carreira");
  });
  it("sem categoryTag usa a primeira hashtag sem #", () => {
    expect(carouselSubject(makeDraft({ extra: {}, hashtags: ["#carreira", "#linkedin"] }))).toBe("carreira");
  });
  it("platform name é ignorado e cai para a hashtag ou para o brand.name", () => {
    expect(carouselSubject(makeDraft({ extra: { categoryTag: "LinkedIn" }, hashtags: ["#carreira"] }))).toBe("carreira");
    expect(carouselSubject(makeDraft({ extra: {}, hashtags: [] }))).toBeUndefined();
  });
});

describe("corpo com 380 caracteres e 10 linhas", () => {
  it("cabe sem reticências mantendo o total de slides pedido", async () => {
    const base = "Texto de teste com palavras suficientes para encher a linha. ";
    const text = base.repeat(20).slice(0, 380).trim();
    expect(text.length).toBeGreaterThan(370);
    const fit = await fitBrutalistText(text, {
      width: 824, sizes: [64, 60, 56, 52, 48, 44, 40], maxLines: 10, lineHeight: 1.32, weight: 500, letterSpacing: 0, fontName: DM_SANS, fonts: loadBrutalistFonts(),
    });
    expect(fit.truncated).toBe(false);
    expect(fit.text).toBe(text);
    expect(fit.text).not.toContain("…");

    const dir = await tmp();
    const profile = makeProfile({ media: { strategy: "render", carousel: { enabled: true, slides: 5 } } });
    const r = await renderCarouselFrom(profile, dir, BODY5, 5);
    expect(r.slides).toHaveLength(5);
  }, 120000);
});
