// What a measured cell owes under the fake font of the scheduler oracle.
// Nothing here imports production code.
import { graphemeBoundaries } from "./text-model.js";

export interface Cell {
  id: number;
  text: string;
  query: string | undefined;
  mode: "middle" | "end";
  startEllipsis: boolean;
  width: number;
  /** The style needs the DOM: Canvas cannot measure it. */
  dom: boolean;
}

export interface Shown {
  id: number;
  text: string;
  cut: { prefixEnd: number; suffixStart: number } | null;
  verified: boolean;
}

/** The fake font. `glow` is what a highlight adds to a character, in the DOM only. */
export const CHARACTER = 10;
export const DOM_STYLE = 2;
export const ISOLATION = 1;
const MARKER = "...";
const EMOJI = /\p{Extended_Pictographic}/u;

/** Each character of the text: is it inside a match of the query? */
function matched(text: string, query: string | undefined): boolean[] {
  const marks = Array.from({ length: text.length }, () => false);
  if (!query) return marks;
  for (let at = text.indexOf(query); at >= 0; at = text.indexOf(query, at + query.length)) marks.fill(true, at, at + query.length);
  return marks;
}

function matchCount(text: string, query: string | undefined): number {
  return query ? text.split(query).length - 1 : 0;
}

/** Drawn width of the text, or of a cut of it; the marker takes the highlight of a match it hides. */
export function drawnWidth(cell: Cell, cut: Shown["cut"], glow: number): number {
  const { text, query, mode, startEllipsis, dom } = cell;
  const marks = matched(text, query);
  const kept = cut ? [...marks.slice(0, cut.prefixEnd), ...marks.slice(cut.suffixStart)] : marks;
  const markerLit = cut !== null && marks.slice(cut.prefixEnd, cut.suffixStart).includes(true);
  const length = kept.length + (cut ? MARKER.length : 0);
  const lit = kept.filter(Boolean).length + (markerLit ? MARKER.length : 0);
  const isolated = startEllipsis || (mode === "end" && cut !== null && cut.prefixEnd === 0 && cut.suffixStart < text.length);
  return length * (CHARACTER + (dom ? DOM_STYLE : 0)) + lit * glow + (isolated ? ISOLATION : 0);
}

/** What is on screen: the box width the string was cut for, and whether the fonts changed since. */
export interface Painted {
  fitted: number;
  stale: boolean;
}

/** A string cut for a wider box, or in fonts that are gone, may paint past its box: it owes a clip. */
export function owesClip({ fitted, stale }: Painted, width: number): boolean {
  return stale || width < fitted;
}

/** Emoji, a style Canvas cannot measure, or a match: the widths come from the DOM. */
function readsDom({ text, query, dom }: Cell): boolean {
  return EMOJI.test(text) || dom || matchCount(text, query) > 0;
}

/** Widths read from the DOM follow the device pixel ratio. A hidden box is not measured, so only its emoji, known from the text, count. */
export function followsResolution(cell: Cell): boolean {
  return cell.width > 0 ? readsDom(cell) : EMOJI.test(cell.text);
}

/**
 * Does a middle-mode cell that asks for its cut have it at once? Canvas answers
 * at once, and so does a cut already made for this box (`measuredFor`). DOM widths
 * wait for the batch, and a hidden box for a frame that finds it shown.
 */
export function settlesAtOnce(cell: Cell, measuredFor: number | undefined): boolean {
  return cell.width > 0 && (measuredFor === cell.width || !readsDom(cell));
}

/** Whether a cell waits for the next frame; "maybe" when it settled another way since it asked. */
export type Wait = "owed" | "maybe";

/** How many frames may be pending: one is enough for every cell, and a frame nobody waits for is waste. */
export function framesAllowed(waits: readonly Wait[]): readonly number[] {
  if (waits.includes("owed")) return [1];
  return waits.length > 0 ? [0, 1] : [0];
}

export interface Broken {
  law: "whole text" | "a real cut" | "fits" | "longest" | "verified";
  detail: string;
}

/** The first thing wrong with what `cell` shows, or null. */
export function brokenLaw(cell: Cell, shown: Shown, glow: number): Broken | null {
  const { text, query, mode, startEllipsis, width, dom } = cell;
  const { cut } = shown;
  const matches = matchCount(text, query);
  const plain = !dom && matches === 0 && !EMOJI.test(text);
  const canvas = (length: number) => length * CHARACTER;
  // README: a highlighted text that Canvas fits by 2px and 1px a match is not checked in the DOM.
  const clearFit = !dom && !EMOJI.test(text) && canvas(text.length) <= width - 2 - matches;
  const drawn = (at: Shown["cut"]) => (plain ? canvas(at ? at.prefixEnd + MARKER.length + text.length - at.suffixStart : text.length) : drawnWidth(cell, at, glow));
  const broken = (law: Broken["law"], detail: string): Broken => ({ law, detail: `cell ${cell.id} ${JSON.stringify(shown)} in ${width}px: ${detail}` });

  // `commitZeroWidth` in src/scheduler.ts: a box without width gets its whole text, unmeasured and so unverified.
  if (width <= 0) return cut === null && shown.text === text && !shown.verified ? null : broken("whole text", "cut or verified, though hidden");

  const wholeFits = clearFit || drawn(null) <= width;
  if (wholeFits !== (cut === null)) return broken("whole text", wholeFits ? "cut, though the whole text fits" : `whole, but ${drawn(null)}px wide`);
  const verified = !plain && (dom || clearFit || drawn(cut) <= width);
  if (cut === null) {
    if (shown.text !== text) return broken("a real cut", "neither whole nor cut");
    return shown.verified === verified ? null : broken("verified", `owed ${verified}`);
  }

  const boundaries = graphemeBoundaries(text);
  const { prefixEnd, suffixStart } = cut;
  const side = mode === "middle" ? "middle" : startEllipsis ? "start" : "end";
  if (
    !boundaries.includes(prefixEnd) || !boundaries.includes(suffixStart) || prefixEnd >= suffixStart
    || (side === "end" && suffixStart !== text.length) || (side === "start" && prefixEnd !== 0)
    || shown.text !== text.slice(0, prefixEnd) + MARKER + text.slice(suffixStart)
  ) return broken("a real cut", `no ${side} cut of the text`);
  if (shown.text !== MARKER && drawn(cut) > width) return broken("fits", `${drawn(cut)}px wide`);

  // Highlights make a longer cut narrower at times, so the search need not find
  // the longest one: it may not miss one that fits with the most highlight any
  // cut can carry.
  const marks = matched(text, query).filter(Boolean).length;
  const extra = plain ? 0 : Math.max(0, glow) * (marks ? marks + MARKER.length : 0) + ISOLATION;
  const each = CHARACTER + (dom ? DOM_STYLE : 0);
  for (const start of boundaries) {
    for (const end of boundaries) {
      if (start < prefixEnd || end > suffixStart || start >= end || (start === prefixEnd && end === suffixStart)) continue;
      if ((side === "end" && end !== text.length) || (side === "start" && start !== 0)) continue;
      const least = (start + MARKER.length + text.length - end) * each + extra;
      if (least <= width) return broken("longest", `${start}..${end} fits`);
    }
  }
  return shown.verified === verified ? null : broken("verified", `owed ${verified}`);
}
