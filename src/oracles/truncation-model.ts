// Brute-force reference for truncatePrepared. Nothing here imports production code.
import { graphemeBoundaries, textWidth } from "./text-model.js";

export type Side = "end" | "start" | "middle";

/** Kept grapheme counts at each end. */
export interface Kept {
  start: number;
  end: number;
}

export interface TruncationPlan {
  text: string;
  side: Side;
  maxWidth: number;
  kerned: boolean;
}

export type Owed =
  | { kind: "untouched" }
  | { kind: "marker-only" }
  | {
      kind: "cut";
      boundaries: number[];
      /** Every cut that hides at least one grapheme and fits, for this side. */
      fitting: Kept[];
      /** The least each end keeps in middle mode: what fits half the room, when both fit together. */
      floor: Kept;
    };

export const MARKER = "...";

export function cutText(text: string, boundaries: number[], { start, end }: Kept): string {
  return text.slice(0, boundaries[start]) + MARKER + text.slice(boundaries[boundaries.length - 1 - end]);
}

export function owedTruncation({ text, side, maxWidth, kerned }: TruncationPlan): Owed {
  if (!text || maxWidth <= 0 || textWidth(text, kerned) <= maxWidth) return { kind: "untouched" };
  const room = maxWidth - textWidth(MARKER, kerned);
  if (room <= 0) return { kind: "marker-only" };

  const boundaries = graphemeBoundaries(text);
  const count = boundaries.length - 1;
  const fits = (kept: Kept) => textWidth(cutText(text, boundaries, kept), kerned) <= maxWidth;
  const fitting: Kept[] = [];
  for (let start = 0; start < count; start += 1) {
    for (let end = 0; start + end < count; end += 1) {
      if ((side === "end" && end > 0) || (side === "start" && start > 0)) continue;
      if (fits({ start, end })) fitting.push({ start, end });
    }
  }

  const half = { start: 0, end: 0 };
  for (let kept = 1; kept < count; kept += 1) {
    if (textWidth(text.slice(0, boundaries[kept]), kerned) <= room / 2) half.start = kept;
    if (textWidth(text.slice(boundaries[count - kept]), kerned) <= room / 2) half.end = kept;
  }
  const floor = side === "middle" && half.start + half.end < count && fits(half) ? half : { start: 0, end: 0 };
  return { kind: "cut", boundaries, fitting, floor };
}
