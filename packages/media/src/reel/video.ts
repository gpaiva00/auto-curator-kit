import { probe, run } from "../render/ffmpeg.js";
import { REEL_WINDOW } from "./frame.js";

/**
 * Monta o MP4 do Reel: o quadro fixo, com a mídia dentro da janela e um zoom lento na mídia.
 * Sem áudio, H.264, 30 fps, yuv420p, faststart. Texto nunca passa pelo ffmpeg (sem drawtext neste ambiente).
 */

export const REEL_SEGUNDOS = 10;
/** Zoom de 4,5% em 10 s: dentro da faixa de 3 a 5% da proposta v2. */
const ZOOM_POR_QUADRO = 0.00015;
const ZOOM_MAX = 1.045;
const FPS = 30;

export interface MontarReelInput {
  /** PNG do quadro 1080x1920 (saída de renderReelFrame). */
  quadro: string;
  /** PNG da mídia, já no tamanho da janela (saída de renderReelMedia). */
  midia: string;
  saida: string;
  segundos?: number;
}

export interface ReelMontado {
  arquivo: string;
  largura: number;
  altura: number;
  duracaoSeg: number;
  temAudio: boolean;
}

export function filtroReel(): string {
  const { w, h, x, y } = REEL_WINDOW;
  // Escapar a vírgula dentro de min() é obrigatório na sintaxe do filtergraph.
  return [
    `[1:v]scale=${w}:${h},setsar=1,`,
    `zoompan=z='min(1+${ZOOM_POR_QUADRO}*on\\,${ZOOM_MAX})':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${w}x${h}:fps=${FPS}[m];`,
    `[0:v][m]overlay=${x}:${y}:shortest=1,format=yuv420p[v]`,
  ].join("");
}

export async function montarReel(input: MontarReelInput): Promise<ReelMontado> {
  const segundos = input.segundos ?? REEL_SEGUNDOS;
  const t = String(segundos);
  await run("ffmpeg", [
    "-y", "-v", "error",
    "-loop", "1", "-framerate", String(FPS), "-t", t, "-i", input.quadro,
    "-loop", "1", "-framerate", String(FPS), "-t", t, "-i", input.midia,
    "-filter_complex", filtroReel(),
    "-map", "[v]", "-an",
    "-c:v", "libx264", "-preset", "medium", "-crf", "20",
    "-pix_fmt", "yuv420p", "-r", String(FPS), "-movflags", "+faststart",
    input.saida,
  ], 600_000);
  const info = await probe(input.saida);
  return {
    arquivo: input.saida,
    largura: info.width ?? 0,
    altura: info.height ?? 0,
    duracaoSeg: info.durationSec,
    temAudio: info.hasAudio,
  };
}
