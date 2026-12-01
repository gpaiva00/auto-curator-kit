import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { SatoriFont } from "./fonts.js";

/**
 * Neo-brutalist template fonts. satori accepts ttf/otf/woff, never woff2.
 * Files are versioned in packages/media/assets/fonts/brutalist (Google Fonts static TTF + OFL).
 */
const DIR = fileURLToPath(new URL("../../assets/fonts/brutalist/", import.meta.url));

export const BRICOLAGE = "Bricolage Grotesque";
export const DM_SANS = "DM Sans";

let cache: SatoriFont[] | undefined;

export function loadBrutalistFonts(): SatoriFont[] {
  if (cache) return cache;
  const read = (file: string): Buffer => readFileSync(DIR + file);
  cache = [
    { name: BRICOLAGE, data: read("BricolageGrotesque-700.ttf"), weight: 700, style: "normal" },
    { name: BRICOLAGE, data: read("BricolageGrotesque-800.ttf"), weight: 800, style: "normal" },
    { name: DM_SANS, data: read("DMSans-500.ttf"), weight: 500, style: "normal" },
    { name: DM_SANS, data: read("DMSans-600.ttf"), weight: 600, style: "normal" },
  ];
  return cache;
}
