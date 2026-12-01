import path from "node:path";
import type { Draft, PreparedMedia, ProfileConfig } from "@auto-curator/contracts";
import { resolveBrand } from "../render/brand.js";
import { isPlatformSubject } from "../render/carousel.js";
import { CAROUSEL_H, CAROUSEL_W, renderCarousel } from "../render/index.js";

/** Assunto da pílula: categoryTag, senão a primeira hashtag sem "#"; platform names are ignored. */
export function carouselSubject(draft: Draft): string | undefined {
  const tag = typeof draft.extra?.categoryTag === "string" ? draft.extra.categoryTag.trim() : "";
  if (tag && !isPlatformSubject(tag)) return tag;
  for (const raw of Array.isArray(draft.hashtags) ? draft.hashtags : []) {
    const clean = String(raw).replace(/^#+/, "").trim();
    if (clean && !isPlatformSubject(clean)) return clean;
  }
  return undefined;
}

/**
 * 🧩 Carrossel a partir do rascunho: N slides 1080x1350 em Threads + PDF em LinkedIn.
 * Independente de media.strategy; lança CarouselTooShortError abaixo do mínimo.
 */
export async function renderCarouselMedia(profile: ProfileConfig, profileDir: string, outDir: string, draft: Draft): Promise<PreparedMedia[]> {
  const brand = resolveBrand(profile, profileDir);
  const rendered = await renderCarousel({
    brand,
    headline: draft.headline,
    body: draft.body,
    subject: carouselSubject(draft),
    footer: { handle: brand.handle, source: draft.sourceCredit },
    outDir: path.join(outDir, "carrossel"),
    slides: profile.media.carousel.slides,
  });
  const slides: PreparedMedia[] = rendered.slides.map((s) => ({
    type: "image", localPath: s.path, platform: "threads", width: CAROUSEL_W, height: CAROUSEL_H, thirdParty: false,
  }));
  return [
    ...slides,
    { type: "document", localPath: rendered.pdfPath, platform: "linkedin", title: draft.headline.trim(), thumbnailPath: rendered.slides[0]!.path, thirdParty: false },
  ];
}
