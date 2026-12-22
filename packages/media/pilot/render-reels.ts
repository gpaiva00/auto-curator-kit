/**
 * Gera o piloto de 3 Reels (etapa A, sem Telegram). Uso: npx tsx packages/media/pilot/render-reels.ts <pasta-de-saida>
 * Para cada pauta: checa o gancho, desenha o quadro e a mídia, monta o MP4 e grava a legenda e um quadro PNG.
 * Nada é publicado nem enviado.
 */
import { statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { checarAcrescenta, checarGancho } from "../src/reel/hook-check.js";
import { renderReelFrame, renderReelMedia } from "../src/reel/frame.js";
import { montarReel } from "../src/reel/video.js";
import { extractFrame } from "../src/render/ffmpeg.js";
import { PAUTAS } from "./pautas.js";

const saida = path.resolve(process.argv[2] ?? "reels-piloto");
await mkdir(saida, { recursive: true });

const resultados: unknown[] = [];
let falhas = 0;

for (const p of PAUTAS) {
  const checagem = checarGancho({ gancho: p.gancho, manchete: p.manchete.texto, fonte: p.fonte, trechos: p.trechos });
  const contribuicao = checarAcrescenta({ acrescenta: p.acrescenta, fonte: p.fonte });
  const problemas = [...checagem.problemas, ...contribuicao.problemas];
  if (problemas.length > 0) {
    falhas++;
    resultados.push({ id: p.id, status: "barrado_na_checagem", acao: "voltar_para_reescrita", problemas });
    continue;
  }

  const t0 = Date.now();
  const quadro = await renderReelFrame({
    gancho: p.gancho,
    manchete: p.manchete,
    rotuloMidia: p.rotuloMidia,
    creditoFonte: `Fonte: publicação de ${p.autor} no X`,
    autor: "Gabriel Paiva",
  });
  const midia = await renderReelMedia(p.midia);
  const quadroPng = path.join(saida, `quadro-${p.id}.png`);
  const midiaPng = path.join(saida, `midia-${p.id}.png`);
  await writeFile(quadroPng, quadro);
  await writeFile(midiaPng, midia);

  const mp4 = path.join(saida, `${p.id}.mp4`);
  const video = await montarReel({ quadro: quadroPng, midia: midiaPng, saida: mp4 });
  const tRender = Date.now() - t0;

  const framePng = path.join(saida, `frame-${p.id}.png`);
  await extractFrame(mp4, framePng, 3);

  const legenda = path.join(saida, `legenda-${p.id}.txt`);
  await writeFile(legenda, `${p.legenda}\n\nO que este Reel acrescenta: ${p.acrescenta}\n`);

  const size = statSync(mp4).size;
  resultados.push({
    id: p.id,
    status: "ok",
    mp4,
    frame: framePng,
    legenda,
    largura: video.largura,
    altura: video.altura,
    duracaoSeg: Number(video.duracaoSeg.toFixed(2)),
    temAudio: video.temAudio,
    tamanhoMB: Number((size / 1024 / 1024).toFixed(2)),
    tempoRenderSeg: Number((tRender / 1000).toFixed(1)),
  });
}

console.log(JSON.stringify({ saida, falhas, resultados }, null, 2));
if (falhas > 0) process.exitCode = 1;
