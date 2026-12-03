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
 * Cuts to at most `max` UTF-16 units, always on a grapheme boundary (or code point without Segmenter),
 * ending in "…" only when it cut. The result is well-formed, has no trailing whitespace and .length <= max.
 */
export function safeTruncate(text: string, max: number): string {
  const clean = toWellFormedText(text).trimEnd();
  if (clean.length <= max) return clean;
  if (max <= 0) return "";
  const budget = max - 1; // the ellipsis takes one UTF-16 unit
  let head = "";
  for (const unit of units(clean)) {
    if (head.length + unit.length > budget) break;
    head += unit;
  }
  return `${head.trimEnd()}…`;
}
