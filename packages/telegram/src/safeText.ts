/** Replaces lone UTF-16 surrogates with U+FFFD, using toWellFormed when the runtime has it. */
export function toWellFormedText(text: string): string {
  const unit = text as { toWellFormed?: () => string };
  if (typeof unit.toWellFormed === "function") return unit.toWellFormed();
  return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
}

const segmenter = typeof Intl !== "undefined" && "Segmenter" in Intl
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
  : null;

/** Grapheme clusters when Intl.Segmenter exists, code points otherwise. Never splits a surrogate pair. */
function units(text: string): string[] {
  return segmenter ? [...segmenter.segment(text)].map((s) => s.segment) : Array.from(text);
}

/**
 * Cuts to at most `max` units (graphemes, or code points without Segmenter), ending in "…" only when it cut.
 * The result is always well-formed and has no trailing whitespace.
 */
export function safeTruncate(text: string, max: number): string {
  const clean = toWellFormedText(text).trimEnd();
  const all = units(clean);
  if (all.length <= max) return clean;
  if (max <= 0) return "";
  const head = all.slice(0, max - 1).join("").trimEnd();
  return `${head}…`;
}
