// Reference text tools for the oracles. Nothing here imports production code.
import fc from "fast-check";

// Captured before any driver hides Intl.Segmenter.
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Every grapheme boundary of `text` as UTF-16 offsets, both ends included. */
export function graphemeBoundaries(text: string): number[] {
  return [...Array.from(segmenter.segment(text), ({ index }) => index), text.length].filter(
    (offset, index, all) => index === 0 || offset !== all[index - 1],
  );
}

/** Every code point boundary of `text`, the documented fallback without Intl.Segmenter. */
export function codePointBoundaries(text: string): number[] {
  const offsets = [0];
  for (const point of text) offsets.push(offsets[offsets.length - 1] + point.length);
  return offsets;
}

const ZERO_WIDTH = /^[\p{M}\p{Cf}\p{Cc}]$/u;
const advances = new Map<string, number>();

function advance(point: string): number {
  let width = advances.get(point);
  if (width === undefined) {
    width = ZERO_WIDTH.test(point) ? 0 : 4 + ((point.codePointAt(0)! * 7) % 29) / 4;
    advances.set(point, width);
  }
  return width;
}

/**
 * A deterministic font. Advances are quarter pixels, so sums are exact, and at
 * least 4px unless zero. `kerned` adds -1, 0 or 1px between neighbouring
 * visible characters, the marker's dots included. Three such joins change when
 * a character is added beside the marker, so a longer cut is never narrower.
 */
export function textWidth(text: string, kerned: boolean): number {
  let width = 0;
  let previous = 0;
  for (const point of text) {
    const own = advance(point);
    if (own === 0) continue;
    const code = point.codePointAt(0)!;
    if (kerned && previous) width += ((previous * 3 + code) % 3) - 1;
    width += own;
    previous = code;
  }
  return width;
}

/**
 * Text fragments, joined without separators so neighbours can also merge: lone
 * regional indicators, jamo, joiners, marks and surrogate halves.
 */
export const textPieces = fc.constantFrom(
  "a", "i", "W", "7", " ", ".", "...", "file", "\r\n", "\r", "\n", "\t",
  "é", "é", "ậ", "́", "‍", "️",
  "👍", "👍🏽", "👨‍👩‍👧", "❤️", "🏳️‍🌈", "🇺🇦", "🇺", "1️⃣",
  "ש", "שָׁ", "م", "مُ", "؀", "ก", "กำ", "क्षि", "நி",
  "ᄀ", "ᅡ", "ᆨ", "한", "漢", "𠮷", "\ud83d", "\udc4d",
);
