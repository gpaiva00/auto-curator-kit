import { mkdir, writeFile } from "node:fs/promises";
import { KitError } from "@auto-curator/contracts";
import path from "node:path";
import type { ResolvedBrand } from "./brand.js";
import { h, svgToPng, toSvg, type Node } from "./engine.js";
import { BRICOLAGE, DM_SANS, loadBrutalistFonts } from "./fonts-brutalist.js";
import type { SatoriFont } from "./fonts.js";
import { writePdf } from "./pdf.js";
import { sanitizeText, truncateChars } from "./text.js";

export const CAROUSEL_W = 1080;
export const CAROUSEL_H = 1350;
/** Soft ceiling for one body slide; units are grouped, never split mid-sentence. */
export const BODY_TARGET_CHARS = 380;

const MARGIN = 64;
const BEIGE = "#f2ede6";
const CARD = "#ffffff";
const INK = "#111111";
const PINK = "#ff3eb5";
const YELLOW = "#ffd84d";
const MUTED = "#6b6560";
const CONTENT_W = CAROUSEL_W - MARGIN * 2;
const CARD_INNER_W = CONTENT_W - 88;
/** Body cards hug their text: 64px padding on each side and no forced full-height. */
const BODY_PAD = 64;
const BODY_INNER_W = CONTENT_W - BODY_PAD * 2;

export interface CarouselSlide {
  png: Buffer;
  path: string;
}

export interface CarouselInput {
  brand: ResolvedBrand;
  headline: string;
  body: string;
  hashtags?: string[];
  outDir: string;
  slides: number;
  /** Footer overrides; the brand still owns name/handle. */
  footer?: { handle?: string; source?: string };
  /** Short subject for the cover pill (max 28 chars, no ellipsis). Falls back to brand.name, never the headline. */
  subject?: string;
  /** Visual template. Only "brutalist" exists for now. */
  template?: "brutalist";
  /** Minimum total slides required by the pilot. Default 5. */
  minSlides?: number;
}

/** Raised before any file is written when the derivation cannot reach minSlides. */
export class CarouselTooShortError extends KitError {
  readonly total: number;
  readonly min: number;
  constructor(total: number, min: number) {
    super(`Carrossel derivado com ${total} slides; o mínimo é ${min}`, "CAROUSEL_TOO_SHORT");
    this.name = "CarouselTooShortError";
    this.total = total;
    this.min = min;
  }
}

export interface DerivedSlides {
  cover: string;
  body: string[];
  closing: string;
}

export interface FittedText {
  text: string;
  fontSize: number;
  lines: number;
  height: number;
  truncated: boolean;
}

// ---------------------------------------------------------------- derivation

const splitParagraphs = (s: string): string[] =>
  s.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);

/** Splits after . ! ? keeping the punctuation; falls back to the whole text. */
const splitSentences = (p: string): string[] => {
  const out: string[] = [];
  const re = /[^.!?]+[.!?]+(?:["'”’)]*)/g;
  let last = 0;
  for (const m of p.matchAll(re)) {
    const start = m.index ?? 0;
    if (start > last) {
      const gap = p.slice(last, start).trim();
      if (gap) out.push(gap);
    }
    out.push(m[0].trim());
    last = start + m[0].length;
  }
  const tail = p.slice(last).trim();
  if (tail) out.push(tail);
  return out.filter(Boolean);
};

const endsWithQuestion = (t: string): boolean => /\?\s*["'”’)]*$/.test(t.trim());

/** Splits a long unit after ":" or ";" so short bodies can still fill the requested slides. */
const splitClauses = (u: string): string[] =>
  u.split(/(?<=[:;])\s+/).map((p) => p.trim()).filter(Boolean);

/** Groups consecutive units into `target` groups, keeping whole units and aiming at BODY_TARGET_CHARS. */
function groupUnits(units: string[], target: number): string[] {
  if (target <= 0 || units.length === 0) return [];
  if (units.length <= target) return units.slice();
  const groups: string[] = [];
  let i = 0;
  for (let g = 0; g < target; g++) {
    const groupsLeft = target - g - 1;
    const maxTake = units.length - i - groupsLeft;
    let take = 1;
    let len = units[i]!.length;
    while (take < maxTake) {
      const next = units[i + take]!;
      if (len + 1 + next.length > BODY_TARGET_CHARS) break;
      len += 1 + next.length;
      take++;
    }
    groups.push(units.slice(i, i + take).join(" "));
    i += take;
  }
  return groups;
}

/**
 * Deterministic slide split:
 * cover = headline, body = grouped paragraphs (or sentences), closing = last question sentence,
 * else the last question paragraph, else the last paragraph. The closing text leaves the body.
 */
export function deriveCarouselSlides(headline: string, body: string, requested: number): DerivedSlides {
  const total = Math.max(5, Math.min(7, Math.round(requested)));
  const target = total - 2;
  const paragraphs = splitParagraphs(body);
  let closing = "";
  let remaining: string[] = paragraphs;

  // Closing: the last sentence ending in "?" (only that sentence leaves the body), else the last whole paragraph.
  const sentences = paragraphs.map(splitSentences);
  let found: { p: number; s: number } | undefined;
  for (let p = sentences.length - 1; p >= 0 && !found; p--) {
    for (let s = (sentences[p]?.length ?? 0) - 1; s >= 0; s--) {
      if (endsWithQuestion(sentences[p]![s]!)) {
        found = { p, s };
        break;
      }
    }
  }
  if (found) {
    closing = sentences[found.p]![found.s]!.trim();
    remaining = paragraphs.slice();
    const rest = sentences[found.p]!.filter((_, i) => i !== found.s);
    if (rest.length) remaining[found.p] = rest.join(" ");
    else remaining.splice(found.p, 1);
  } else if (paragraphs.length) {
    closing = paragraphs[paragraphs.length - 1]!;
    remaining = paragraphs.slice(0, -1);
  }

  let units = remaining;
  if (units.length < target) units = units.flatMap(splitSentences);
  if (units.length < target) units = units.flatMap(splitClauses);
  const bodySlides = units.length >= target ? groupUnits(units, target) : units.slice();
  return { cover: headline.trim(), body: bodySlides, closing: closing.trim() };
}

// ---------------------------------------------------------------- fit + parts

function svgHeight(svg: string): number {
  const m = /<svg[^>]*\sheight="([\d.]+)"/.exec(svg);
  return m ? Number(m[1]) : 0;
}

interface FitOptions {
  width: number;
  sizes: number[];
  maxLines: number;
  lineHeight: number;
  weight: 500 | 600 | 700 | 800;
  letterSpacing?: number;
  fontName: string;
  fonts: SatoriFont[];
}

/**
 * Fits text by shrinking the font, then truncating only on word boundaries.
 * Never breaks a word: the cut always happens between spaces.
 */
export async function fitBrutalistText(raw: string, o: FitOptions): Promise<FittedText> {
  const text0 = raw.trim();
  const measure = async (text: string, size: number) => {
    const node = h("div", {
      width: o.width, fontFamily: o.fontName, fontSize: size, fontWeight: o.weight,
      lineHeight: o.lineHeight, letterSpacing: o.letterSpacing ?? 0,
    }, text);
    const svg = await toSvg(node, o.width, undefined, o.fonts);
    const height = svgHeight(svg);
    return { height, lines: Math.max(1, Math.round(height / (size * o.lineHeight))) };
  };
  for (const size of o.sizes) {
    const m = await measure(text0, size);
    if (m.lines <= o.maxLines) return { text: text0, fontSize: size, ...m, truncated: false };
  }
  const size = o.sizes[o.sizes.length - 1]!;
  const words = text0.split(/\s+/);
  let lo = 1;
  let hi = Math.max(1, words.length - 1);
  let best = 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const cand = words.slice(0, mid).join(" ").replace(/[,;:\s]+$/, "") + "…";
    const m = await measure(cand, size);
    if (m.lines <= o.maxLines) {
      best = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  const text = words.slice(0, best).join(" ").replace(/[,;:\s]+$/, "") + "…";
  const m = await measure(text, size);
  return { text, fontSize: size, ...m, truncated: true };
}

/** True when the title carries a number (the pink highlight is only allowed then). */
export function titleHasNumber(title: string): boolean {
  return /\d/.test(title);
}

/** Cuts at a word boundary without ellipsis; keeps an over-long single word whole instead of splitting it. */
function cutAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const words = text.split(/\s+/);
  let out = "";
  for (const word of words) {
    if (!out) {
      if (word.length <= max) out = word;
      else return word;
    } else if (out.length + 1 + word.length <= max) out += " " + word;
    else break;
  }
  return out.replace(/[,;:\s]+$/, "");
}

const PLATFORM_SUBJECTS = new Set(["linkedin", "threads", "instagram", "x", "twitter", "tiktok", "facebook"]);

/** A platform name is never a subject (max 28 chars, whole words, no ellipsis). */
export function isPlatformSubject(subject: string | undefined): boolean {
  return PLATFORM_SUBJECTS.has((subject ?? "").trim().toLowerCase());
}

/** Cover pill: the subject, else the brand name. Never the headline, never a platform name. */
export function pillSubject(subject: string | undefined, brand: ResolvedBrand): string {
  const wanted = (subject ?? "").trim();
  const raw = sanitizeText((wanted && !isPlatformSubject(wanted) ? wanted : brand.name) || "");
  return cutAtWord(raw, 28);
}

/**
 * Footer parts. Cover/body: handle or source on the left, "i/n" on the right.
 * Closing: brand name on the left; right = handle (only when different from the name) plus "i/n".
 */
export function footerParts(
  index: number,
  total: number,
  brand: ResolvedBrand,
  footer?: CarouselInput["footer"],
  closing = false,
): { left: string; right: string } {
  const handle = (footer?.handle?.trim() || brand.handle || brand.name || "").trim();
  const source = footer?.source?.trim();
  const name = brand.name.trim();
  const counter = `${index}/${total}`;
  if (closing) {
    const shownHandle = handle && handle.toLowerCase() !== name.toLowerCase() ? handle : "";
    return { left: name, right: [shownHandle, counter].filter(Boolean).join(" · ") };
  }
  return { left: [handle, source].filter(Boolean).join(" · "), right: counter };
}

// ---------------------------------------------------------------- render

interface SlideText {
  kind: "cover" | "body" | "closing";
  text: string;
  index: number;
}

const baseFonts = () => loadBrutalistFonts();

function frame(children: Node[], fonts: SatoriFont[], brand: ResolvedBrand, i: number, total: number, footer?: CarouselInput["footer"], closing = false): Node {
  const { left, right } = footerParts(i, total, brand, footer, closing);
  return h("div", {
    width: CAROUSEL_W, height: CAROUSEL_H, backgroundColor: BEIGE, color: INK,
    flexDirection: "column", padding: MARGIN, position: "relative", fontFamily: DM_SANS,
  }, [
    ...children,
    h("div", {
      width: CONTENT_W, flexDirection: "row", justifyContent: "space-between", alignItems: "center",
      marginTop: 26, flexShrink: 0, fontSize: 19, fontWeight: 500, color: MUTED, fontFamily: DM_SANS,
    }, [
      h("div", { fontSize: 19, fontWeight: 500, color: MUTED, fontFamily: DM_SANS }, truncateChars(left, 64)),
      h("div", { fontSize: 19, fontWeight: 500, color: MUTED, fontFamily: DM_SANS }, right),
    ]),
  ]);
}

function whiteCard(children: unknown[], style: Record<string, unknown> = {}): Node {
  return h("div", {
    width: CONTENT_W, backgroundColor: CARD, border: `2.5px solid ${INK}`, borderRadius: 18,
    boxShadow: `8px 8px 0 ${INK}`, padding: 44, flexDirection: "column", ...style,
  }, children);
}

function yellowBalloon(children: unknown[]): Node {
  return h("div", {
    width: CONTENT_W, backgroundColor: YELLOW, border: `2.5px solid ${INK}`,
    borderRadius: "18px 18px 18px 4px", boxShadow: `8px 8px 0 ${INK}`,
    padding: 44, flexDirection: "column",
  }, children);
}

function titleNode(fit: FittedText, fonts: SatoriFont[]): Node {
  const size = fit.fontSize;
  const lineHeight = 1.08;
  const words = fit.text.split(/\s+/).filter(Boolean);
  const nodes = words.map((word, i) => {
    const highlight = titleHasNumber(word);
    return h("div", {
      fontFamily: BRICOLAGE, fontWeight: 800, fontSize: size, lineHeight, letterSpacing: -Math.round(size * 0.03),
      color: INK, marginRight: i === words.length - 1 ? 0 : Math.round(size * 0.24),
      ...(highlight ? { backgroundColor: PINK, paddingLeft: 6, paddingRight: 6 } : {}),
    }, word);
  });
  return h("div", { width: CARD_INNER_W, flexDirection: "row", flexWrap: "wrap", alignItems: "flex-start" }, nodes);
}

async function renderSlide(
  s: SlideText,
  total: number,
  brand: ResolvedBrand,
  footer: CarouselInput["footer"] | undefined,
  subject: string,
): Promise<Buffer> {
  const fonts = baseFonts();
  let root: Node;

  if (s.kind === "cover") {
    // The guide's ✦ is absent from both fonts; draw a small rotated diamond instead of a tofu glyph.
    const spark = h("div", {
      width: 12, height: 12, backgroundColor: INK, transform: "rotate(45deg)", marginRight: 10, flexShrink: 0,
    });
    const pill = h("div", {
      alignSelf: "flex-start", backgroundColor: YELLOW, border: `2px solid ${INK}`, borderRadius: 999,
      flexDirection: "row", alignItems: "center",
      paddingTop: 10, paddingBottom: 10, paddingLeft: 20, paddingRight: 20,
      fontFamily: BRICOLAGE, fontWeight: 700, fontSize: 20, letterSpacing: 0.5, color: INK,
    }, [spark, h("div", { fontFamily: BRICOLAGE, fontWeight: 700, fontSize: 20, letterSpacing: 0.5, color: INK }, subject)]);
    const title = sanitizeText(s.text) || " ";
    const fit = await fitBrutalistText(title, {
      width: CARD_INNER_W, sizes: [92, 84, 76, 68, 60, 52, 44, 40], maxLines: 4, lineHeight: 1.08,
      weight: 800, letterSpacing: -2, fontName: BRICOLAGE, fonts,
    });
    root = frame([
      pill,
      h("div", { flexGrow: 1 }),
      h("div", { flexShrink: 0 }, [whiteCard([titleNode(fit, fonts)])]),
      h("div", { flexGrow: 1 }),
    ], fonts, brand, s.index, total, footer);
  } else if (s.kind === "body") {
    const text = sanitizeText(s.text) || " ";
    const opts = { width: BODY_INNER_W, maxLines: 10, lineHeight: 1.32, weight: 500 as const, letterSpacing: 0, fontName: DM_SANS, fonts };
    let fit = await fitBrutalistText(text, { ...opts, sizes: [64, 60, 56, 52, 48, 44, 40] });
    if (fit.lines < 3) fit = await fitBrutalistText(text, { ...opts, sizes: [72, 68, 64] });
    const paragraph = h("div", {
      width: BODY_INNER_W, fontFamily: DM_SANS, fontWeight: 500, fontSize: fit.fontSize,
      lineHeight: 1.32, color: INK, letterSpacing: 0,
    }, fit.text);
    root = frame([
      h("div", { flexGrow: 1 }),
      whiteCard([paragraph], { padding: BODY_PAD, flexShrink: 0 }),
      h("div", { flexGrow: 1 }),
    ], fonts, brand, s.index, total, footer);
  } else {
    const label = h("div", {
      fontFamily: BRICOLAGE, fontWeight: 700, fontSize: 18, letterSpacing: 1, color: MUTED, marginBottom: 14,
    }, "VOCÊ");
    const text = sanitizeText(s.text) || " ";
    const fit = await fitBrutalistText(text, {
      width: CARD_INNER_W, sizes: [56, 52, 48, 44], maxLines: 5, lineHeight: 1.22,
      weight: 600, letterSpacing: 0, fontName: DM_SANS, fonts,
    });
    const question = h("div", {
      width: CARD_INNER_W, fontFamily: DM_SANS, fontWeight: 600, fontSize: fit.fontSize,
      lineHeight: 1.22, color: INK,
    }, fit.text);
    root = frame([
      h("div", { flexGrow: 1 }),
      label,
      yellowBalloon([question]),
      h("div", { flexGrow: 1 }),
    ], fonts, brand, s.index, total, footer, true);
  }

  const svg = await toSvg(root, CAROUSEL_W, CAROUSEL_H, fonts);
  return svgToPng(svg, BEIGE);
}

/**
 * Renders the neo-brutalist carousel: one PNG per slide (1080x1350) and carrossel.pdf (one page per slide).
 * Same PNGs serve LinkedIn and Threads.
 */
export async function renderCarousel(input: CarouselInput): Promise<{ slides: CarouselSlide[]; pdfPath: string }> {
  const derived = deriveCarouselSlides(input.headline, input.body, input.slides);
  const total = 1 + derived.body.length + (derived.closing ? 1 : 0);
  const min = input.minSlides ?? 5;
  if (total < min) throw new CarouselTooShortError(total, min);
  const outDir = path.resolve(input.outDir);
  await mkdir(outDir, { recursive: true });
  const items: SlideText[] = [
    { kind: "cover", text: derived.cover, index: 1 },
    ...derived.body.map((text, i) => ({ kind: "body" as const, text, index: i + 2 })),
    ...(derived.closing ? [{ kind: "closing" as const, text: derived.closing, index: total }] : []),
  ];

  const subject = pillSubject(input.subject, input.brand);
  const slides: CarouselSlide[] = [];
  for (const item of items) {
    const png = await renderSlide(item, total, input.brand, input.footer, subject);
    const file = path.join(outDir, `slide-${item.index}.png`);
    await writeFile(file, png);
    slides.push({ png, path: file });
  }
  const pdfPath = path.join(outDir, "carrossel.pdf");
  await writePdf(slides.map((s) => s.png), pdfPath);
  return { slides, pdfPath };
}
