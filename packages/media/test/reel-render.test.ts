import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { REEL_H, REEL_W, REEL_WINDOW, renderReelFrame, renderReelMedia } from "../src/reel/frame.js";
import { montarReel, REEL_SEGUNDOS } from "../src/reel/video.js";
import { ffmpegAvailable, probe } from "../src/render/ffmpeg.js";
import { PAUTAS } from "../pilot/pautas.js";

const pauta = PAUTAS[1]!;
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "reel-test-"));
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("renderReelFrame e renderReelMedia", () => {
  it("quadro sai em 1080x1920", async () => {
    const png = await renderReelFrame({
      gancho: pauta.gancho,
      manchete: pauta.manchete,
      rotuloMidia: pauta.rotuloMidia,
      creditoFonte: `Fonte: publicação de ${pauta.autor} no X`,
      autor: "Gabriel Paiva",
    });
    const meta = await sharp(png).metadata();
    expect([meta.width, meta.height]).toEqual([REEL_W, REEL_H]);
  });

  it("mídia sai exatamente no tamanho da janela", async () => {
    const png = await renderReelMedia(pauta.midia);
    const meta = await sharp(png).metadata();
    expect([meta.width, meta.height]).toEqual([REEL_WINDOW.w, REEL_WINDOW.h]);
    expect(REEL_WINDOW.w % 2).toBe(0);
    expect(REEL_WINDOW.h % 2).toBe(0);
  });
});

describe("montarReel", () => {
  let temFfmpeg = false;
  beforeAll(async () => {
    temFfmpeg = await ffmpegAvailable();
  });

  it("monta MP4 1080x1920, h264, 10 s e sem áudio", async () => {
    if (!temFfmpeg) return;
    const quadro = path.join(dir, "quadro.png");
    const midia = path.join(dir, "midia.png");
    const saida = path.join(dir, "reel.mp4");
    await writeFile(quadro, await renderReelFrame({
      gancho: pauta.gancho,
      manchete: pauta.manchete,
      rotuloMidia: pauta.rotuloMidia,
      creditoFonte: `Fonte: publicação de ${pauta.autor} no X`,
      autor: "Gabriel Paiva",
    }));
    await writeFile(midia, await renderReelMedia(pauta.midia));

    const r = await montarReel({ quadro, midia, saida });
    expect(r.largura).toBe(REEL_W);
    expect(r.altura).toBe(REEL_H);
    expect(r.temAudio).toBe(false);
    expect(Math.abs(r.duracaoSeg - REEL_SEGUNDOS)).toBeLessThan(0.3);

    const info = await probe(saida);
    expect(info.hasVideo).toBe(true);
    expect(info.hasAudio).toBe(false);
    expect(info.width).toBe(REEL_W);
    expect(info.height).toBe(REEL_H);
  }, 120_000);
});
