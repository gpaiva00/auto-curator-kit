import { h, svgToPng, toSvg, type Node } from "../render/engine.js";
import { BRICOLAGE, DM_SANS, loadBrutalistFonts } from "../render/fonts-brutalist.js";
import { sanitizeText } from "../render/text.js";

/**
 * Quadro de Reel 9:16 (1080x1920) no layout da proposta v2: pílula, manchete com grifo, cartão com janela de mídia,
 * rodapé com crédito. A janela sai vazia no quadro; o vídeo (video.ts) põe a mídia por cima.
 * Sombra dura é um bloco preto deslocado, porque satori não tem box-shadow.
 */

export const REEL_W = 1080;
export const REEL_H = 1920;
/** Janela da mídia dentro do quadro (x, y, largura, altura). Pares, para o H.264. */
export const REEL_WINDOW = { x: 79, y: 745, w: 818, h: 600 } as const;

const BEIGE = "#f2ede6";
const WHITE = "#ffffff";
const INK = "#111111";
const PINK = "#ff3eb5";
const YELLOW = "#ffd84d";
const GREEN = "#4ade80";
const MUTED = "#6b6560";

const MARGIN_X = 64;
const CONTENT_W = 856;
/** Cartão com sombra de 8 px: x + w + sombra tem de caber na margem direita (920). */
const CARD = { x: 64, y: 680, w: 848, h: 683 };
const SHADOW = 8;
const HEAD_SIZES = [92, 88, 84, 80, 76, 72, 68];
const HEAD_LH = 1.02;
const HEAD_MAX_LINES = 3;

export interface ManchetePartes {
  /** Manchete inteira, até 55 caracteres. */
  texto: string;
  /** Trecho que leva o grifo rosa. Precisa aparecer em `texto`. */
  grifo: string;
}

export interface ReelFrameInput {
  /** Gancho em caixa alta, 1 a 3 palavras, dentro da pílula amarela. */
  gancho: string;
  manchete: ManchetePartes;
  /** Rótulo do cartão em caixa alta: "CAPTURA DO POST", "IMAGEM ILUSTRATIVA" ou "DADO DA FONTE". */
  rotuloMidia: string;
  /** Crédito à esquerda do rodapé, sem arroba: "Fonte: publicação de nome no X". */
  creditoFonte: string;
  /** Nome à direita do rodapé. */
  autor: string;
}

export interface ReelMediaItem {
  /** Rótulo pequeno em caixa alta acima do texto (opcional). */
  rotulo?: string;
  texto: string;
  /** Quadrado verde com check marcado, para listas de fatos da fonte. */
  marca?: boolean;
}

export interface ReelMediaSpec {
  itens: ReelMediaItem[];
}

const sanitizeOrBlank = (s: string): string => sanitizeText(s) || " ";

/** Marca a palavra do grifo: devolve, para cada palavra, se ela leva fundo rosa. */
function marcarGrifo(palavras: string[], grifo: string): boolean[] {
  const alvo = sanitizeText(grifo).split(" ").filter(Boolean);
  const marcas = palavras.map(() => false);
  if (alvo.length === 0) return marcas;
  const norm = (s: string) => s.normalize("NFC").toLowerCase().replace(/[.,;:!?]+$/, "");
  for (let i = 0; i + alvo.length <= palavras.length; i++) {
    const ok = alvo.every((w, j) => norm(palavras[i + j]!) === norm(w));
    if (ok) {
      for (let j = 0; j < alvo.length; j++) marcas[i + j] = true;
      break;
    }
  }
  return marcas;
}

function manchetePalavras(m: ManchetePartes, size: number): Node {
  const palavras = sanitizeOrBlank(m.texto).split(" ");
  const marcas = marcarGrifo(palavras, m.grifo);
  const nodes = palavras.map((p, i) =>
    h("div", {
      fontFamily: BRICOLAGE, fontWeight: 800, fontSize: size, lineHeight: HEAD_LH,
      letterSpacing: -Math.round(size * 0.03), color: INK,
      marginRight: Math.round(size * 0.2), marginBottom: 0,
      ...(marcas[i] ? { backgroundColor: PINK, paddingLeft: 6, paddingRight: 6 } : {}),
    }, p),
  );
  return h("div", { width: CONTENT_W, flexDirection: "row", flexWrap: "wrap", alignItems: "flex-start" }, nodes);
}

/** Maior tamanho em que a manchete cabe em 3 linhas. Mede com o próprio satori. */
async function ajustarManchete(m: ManchetePartes, fonts: ReturnType<typeof loadBrutalistFonts>): Promise<number> {
  for (const size of HEAD_SIZES) {
    const svg = await toSvg(manchetePalavras(m, size), CONTENT_W, undefined, fonts);
    const hm = /<svg[^>]*\sheight="([\d.]+)"/.exec(svg);
    const height = hm ? Number(hm[1]) : 0;
    const linhas = Math.max(1, Math.round(height / (size * HEAD_LH)));
    if (linhas <= HEAD_MAX_LINES) return size;
  }
  throw new Error(`manchete não cabe em ${HEAD_MAX_LINES} linhas com o menor tamanho da lista`);
}

function sombraEBorda(x: number, y: number, w: number, hgt: number, radius: number, extra: Record<string, unknown> = {}): Node {
  return h("div", {
    position: "absolute", left: x, top: y, width: w, height: hgt,
    borderRadius: radius, backgroundColor: WHITE, border: `2.5px solid ${INK}`, ...extra,
  });
}

export async function renderReelFrame(input: ReelFrameInput): Promise<Buffer> {
  const fonts = loadBrutalistFonts();
  const size = await ajustarManchete(input.manchete, fonts);
  const gancho = sanitizeOrBlank(input.gancho).toUpperCase();

  const spark = h("div", { width: 14, height: 14, backgroundColor: INK, transform: "rotate(45deg)", marginRight: 12 });
  const pilula = h("div", {
    position: "absolute", left: MARGIN_X, top: 250,
    flexDirection: "row", alignItems: "center",
    backgroundColor: YELLOW, border: `2.5px solid ${INK}`, borderRadius: 999,
    paddingTop: 10, paddingBottom: 10, paddingLeft: 24, paddingRight: 26,
  }, [
    spark,
    h("div", { fontFamily: BRICOLAGE, fontWeight: 700, fontSize: 40, letterSpacing: 2, color: INK, lineHeight: 1.1 }, gancho),
  ]);

  const titulo = h("div", { position: "absolute", left: MARGIN_X, top: 350, width: CONTENT_W },
    manchetePalavras(input.manchete, size));

  const sombra = h("div", {
    position: "absolute", left: CARD.x + SHADOW, top: CARD.y + SHADOW, width: CARD.w, height: CARD.h,
    borderRadius: 18, backgroundColor: INK,
  });
  const cartao = sombraEBorda(CARD.x, CARD.y, CARD.w, CARD.h, 18);
  const rotulo = h("div", {
    position: "absolute", left: REEL_WINDOW.x, top: 698,
    fontFamily: BRICOLAGE, fontWeight: 700, fontSize: 28, letterSpacing: 1.5, color: INK, lineHeight: 1.2,
  }, sanitizeOrBlank(input.rotuloMidia).toUpperCase());
  const janela = h("div", {
    position: "absolute", left: REEL_WINDOW.x, top: REEL_WINDOW.y,
    width: REEL_WINDOW.w, height: REEL_WINDOW.h, backgroundColor: BEIGE,
  });

  const rodape = h("div", {
    position: "absolute", left: MARGIN_X, top: 1395, width: CONTENT_W,
    flexDirection: "row", justifyContent: "space-between", alignItems: "center",
  }, [
    h("div", { fontFamily: DM_SANS, fontWeight: 600, fontSize: 28, color: MUTED }, sanitizeOrBlank(input.creditoFonte)),
    h("div", { fontFamily: BRICOLAGE, fontWeight: 700, fontSize: 28, color: INK }, sanitizeOrBlank(input.autor)),
  ]);

  const raiz = h("div", {
    width: REEL_W, height: REEL_H, backgroundColor: BEIGE, position: "relative",
  }, [pilula, titulo, sombra, cartao, rotulo, janela, rodape]);

  const svg = await toSvg(raiz, REEL_W, REEL_H, fonts);
  return svgToPng(svg, BEIGE);
}

/** Conteúdo da janela de mídia: cartão com os fatos da fonte. Sai com o tamanho exato da janela. */
export async function renderReelMedia(spec: ReelMediaSpec): Promise<Buffer> {
  const fonts = loadBrutalistFonts();
  const linhas = spec.itens.map((item) => {
    const texto = h("div", {
      fontFamily: DM_SANS, fontWeight: 500, fontSize: 34, lineHeight: 1.3, color: INK,
    }, sanitizeOrBlank(item.texto));
    const marca = item.marca
      ? h("div", {
          width: 40, height: 40, flexShrink: 0, marginRight: 22, borderRadius: 8,
          backgroundColor: GREEN, border: `2.5px solid ${INK}`, alignItems: "center", justifyContent: "center",
        }, [h("div", {
          width: 12, height: 22, borderRight: `4px solid ${INK}`, borderBottom: `4px solid ${INK}`,
          transform: "rotate(45deg)", marginTop: -4,
        })])
      : null;
    const rotulo = item.rotulo
      ? h("div", {
          alignSelf: "flex-start", backgroundColor: YELLOW, border: `2px solid ${INK}`, borderRadius: 999,
          paddingTop: 4, paddingBottom: 4, paddingLeft: 16, paddingRight: 16, marginBottom: 12,
          fontFamily: BRICOLAGE, fontWeight: 700, fontSize: 24, letterSpacing: 1, color: INK,
        }, sanitizeOrBlank(item.rotulo).toUpperCase())
      : null;
    const corpo = h("div", { flex: 1, flexDirection: "column", justifyContent: "center" }, [rotulo, texto].filter(Boolean) as Node[]);
    return h("div", {
      flexDirection: "row", alignItems: "center", backgroundColor: WHITE, minHeight: 100,
      border: `2.5px solid ${INK}`, borderRadius: 16, padding: "18px 26px", marginBottom: 14,
    }, [marca, corpo].filter(Boolean) as Node[]);
  });
  const raiz = h("div", {
    width: REEL_WINDOW.w, height: REEL_WINDOW.h, backgroundColor: WHITE,
    flexDirection: "column", padding: 24, justifyContent: "center",
  }, linhas);
  const svg = await toSvg(raiz, REEL_WINDOW.w, REEL_WINDOW.h, fonts);
  return svgToPng(svg, WHITE);
}
