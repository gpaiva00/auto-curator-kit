import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { silentLogger } from "@auto-curator/contracts";
import { CAROUSEL_H, CAROUSEL_W, CarouselTooShortError, RenderPreparer } from "../src/index.js";
import { makeDraft, makeItem, makeProfile } from "./fixtures/make.js";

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
