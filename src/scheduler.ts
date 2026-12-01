import type React from "react";
import { findMatchRanges, type MatchRange } from "./highlight.js";
import {
  createCanvasMeasurerFromStyle,
  createMeasurementSession,
  needsDomMeasurement,
  type StyleSnapshot,
} from "./measurement.js";
import { indexTextGraphemes, type IndexedText } from "./graphemes.js";
import {
  BoundedWidthCache,
  MAX_CACHED_CODE_UNITS,
  TRUNCATION_MARKER,
  endModeSide,
  needsBdiIsolation,
  truncatePrepared,
  type TextTruncateMode,
  type TruncationSide,
  type TruncationCut,
  type TruncationResult,
} from "./truncation.js";

/** What the component renders: the visible string of `source` and where it was cut. */
export interface TruncationState {
  source: string;
  text: string;
  cut: TruncationCut | null;
  /** The search ran for `source` at the current width; false while it is pending. */
  measured: boolean;
  /** The committed string was verified against the DOM (or fit by a clear margin). */
  verified: boolean;
  /** The mode that produced `cut` (so a held cut keeps its own bdi isolation). */
  mode?: TextTruncateMode;
  /** Content width this result was measured for (not compared in `sameTruncation`). */
  measuredWidth?: number;
}

export function fullTextState(text: string): TruncationState {
  return { source: text, text, cut: null, measured: false, verified: false };
}

// clientWidth rounds the layout padding-box width to an integer, so the true
// subpixel content width lies within 0.5px of `clientWidth - padding` (plus a
// small LayoutUnit epsilon).
const SUBPIXEL_ROUNDING_SLOP = 0.6;

/**
 * Available content width of `element` using the last measured horizontal
 * padding, avoiding an extra `getComputedStyle` read in ResizeObserver callbacks.
 */
export function estimateContentWidth(
  element: HTMLElement,
  horizontalPadding: number,
  observedContentWidth?: number,
): number {
  const raw = element.clientWidth || element.getBoundingClientRect().width;
  if (raw <= 0) return 0;
  const intContentWidth = Math.max(0, raw - horizontalPadding);
  if (
    observedContentWidth !== undefined
    && observedContentWidth > 0
    && Math.abs(observedContentWidth - intContentWidth) <= SUBPIXEL_ROUNDING_SLOP
  ) {
    return observedContentWidth;
  }
  return intContentWidth;
}

function readExactContentWidth(
  element: HTMLElement,
  computed: CSSStyleDeclaration,
  horizontalPadding: number,
  intContentWidth: number,
): number {
  const clientWidth = element.clientWidth;
  if (clientWidth <= 0) return intContentWidth;
  const rectWidth = element.getBoundingClientRect().width;
  if (rectWidth <= 0) return intContentWidth;
  const borderL = computed.borderLeftWidth;
  const borderR = computed.borderRightWidth;
  const horizontalBorder = (borderL && borderL !== "0px" ? Number.parseFloat(borderL) || 0 : 0)
    + (borderR && borderR !== "0px" ? Number.parseFloat(borderR) || 0 : 0);
  const paddingBox = rectWidth - horizontalBorder;
  // Ignore when transformed or when a test DOM stubs getBoundingClientRect
  // independently from clientWidth.
  if (Math.abs(paddingBox - clientWidth) > SUBPIXEL_ROUNDING_SLOP) return intContentWidth;
  return Math.max(0, paddingBox - horizontalPadding);
}

// Keeps the previous state object when nothing changed, so React bails out of
// the render as it did when the state was the visible string alone.
function sameTruncation(a: TruncationState, b: TruncationState) {
  return a.source === b.source
    && a.measured === b.measured
    && a.verified === b.verified
    && a.text === b.text
    && a.cut?.prefixEnd === b.cut?.prefixEnd
    && a.cut?.suffixStart === b.cut?.suffixStart
    && (a.cut === null || a.mode === b.mode);
}

function setTruncation(job: MeasureJob, next: TruncationState) {
  job.setTruncation((previous) => {
    if (sameTruncation(previous, next)) {
      job.renderedWidth = next.measured ? next.measuredWidth : undefined;
      if (job.clipOverride && next.measured
        && (job.renderedWidth === undefined || estimateContentWidth(job.element, job.horizontalPadding, job.observedContentWidth) >= job.renderedWidth)) {
        job.element.style.overflow = "";
        job.clipOverride = false;
      }
      return previous;
    }
    return next;
  });
}

// --- Shared two-phase batched RAF scheduler ---
// Phase 1 reads all layout geometry and computed styles before any DOM probe
// mutations or React state updates run in Phase 2, preventing N-way layout
// thrashing and coalescing 200 component updates into a single animation frame.
interface FlushContext {
  dpr: number;
  docLang: string | undefined;
  langCache: Map<Element, string> | undefined;
  canvasMeasurers: Map<string, (value: string) => number> | undefined;
  canvasWidths: Map<string, Map<string, number>> | undefined;
}

interface MeasureWorkItem {
  job: MeasureJob;
  width: number;
  hasExactWidth: boolean;
  computed: CSSStyleDeclaration | null;
  style: StyleSnapshot | null;
}

export interface MeasureJob {
  active: boolean;
  initialized: boolean;
  clipOverride: boolean;
  element: HTMLElement;
  text: string;
  mode: TextTruncateMode;
  /**
   * End mode with the ellipsis first: the root runs right to left and the
   * text sits in a `bdi`, as under CSS.
   */
  startEllipsis: boolean;
  query: string | undefined;
  className: string | undefined;
  emojiText: boolean;
  indexedText: IndexedText | undefined;
  matchRanges: readonly MatchRange[] | undefined;
  lastStyle: StyleSnapshot | undefined;
  lastNeedsDOM: boolean;
  lastHasMatch: boolean;
  completedWidth: number | undefined;
  /** Content width of the string currently committed to the DOM. */
  renderedWidth: number | undefined;
  /** Last subpixel content-box inline size reported by ResizeObserver. */
  observedContentWidth: number | undefined;
  /** Last observed horizontal padding (paddingLeft + paddingRight) from Phase 1. */
  horizontalPadding: number;
  widths: BoundedWidthCache;
  verifiedWidths: BoundedWidthCache;
  setTruncation: React.Dispatch<React.SetStateAction<TruncationState>>;
  /** Called when whether the style or highlight needs the DOM changes. */
  resolutionNeedChanged?: () => void;
}

/**
 * The cache key of a candidate's width. With `byCut` (the width was drawn in
 * the DOM with a query's highlight, which depends on the cut), a cut
 * candidate and an uncut string live in disjoint namespaces, and two cuts that
 * make the same string get two keys. Otherwise the string alone is the key.
 */
export function widthCacheKey(value: string, cut: TruncationCut | undefined, byCut: boolean) {
  if (!byCut) return value;
  return cut ? `c${cut.prefixEnd}:${cut.suffixStart}:${value}` : `u${value}`;
}

// Pixels a Canvas width must stay below the box, plus one per highlighted
// match, for a fitting text to skip the DOM verification.
const FIT_MARGIN = 2;

/** An input whose change can make what a job measured stale. */
export type MeasurementChange = "text" | "style" | "query" | "mode";

/**
 * Drops what a changed input makes stale. The rules, in one place:
 * - text: every width and the grapheme index, all measured on the old text.
 * - style (class, computed typography, fonts, device pixel ratio): every
 *   width and the captured style.
 * - query: the DOM probe draws highlights and verifies any highlighted cut,
 *   so the cut is redone and DOM-drawn widths go: verified widths always,
 *   primary widths when the last measurement ran in the DOM. Canvas widths
 *   ignore markup and stay.
 * - mode: the cut only; a width does not depend on the mode.
 * The available width needs no rule: widths do not depend on it, and the cut
 * is redone whenever it differs from `completedWidth`.
 */
export function invalidateMeasurements(job: MeasureJob, change: MeasurementChange) {
  if (change === "mode") {
    job.completedWidth = undefined;
    return;
  }
  const dropsPrimary = change !== "query" || job.lastNeedsDOM;
  job.completedWidth = undefined;
  job.verifiedWidths.clear();
  if (dropsPrimary) {
    job.widths.clear();
  }
  if (change === "style") job.lastStyle = undefined;
  if (change === "text") job.indexedText = undefined;
  if (change === "text" || change === "query") job.matchRanges = undefined;
}

function resolveLang(element: Element, flush: FlushContext): string {
  const ownLang = element.getAttribute("lang");
  if (ownLang !== null) return ownLang;

  const parent = element.parentElement;
  if (!parent) {
    return (flush.docLang ??= element.ownerDocument.documentElement.lang);
  }

  const langCache = flush.langCache;
  if (langCache) {
    const parentCached = langCache.get(parent);
    if (parentCached !== undefined) return parentCached;
  }

  const chain: Element[] | null = langCache ? [parent] : null;
  let curr: Element | null = parent;
  let result: string | undefined;
  while (curr) {
    if (langCache) {
      const hit = langCache.get(curr);
      if (hit !== undefined) {
        result = hit;
        chain!.pop();
        break;
      }
    }
    const attr = curr.getAttribute("lang");
    if (attr !== null) {
      result = attr;
      break;
    }
    curr = curr.parentElement;
    if (curr && chain) chain.push(curr);
  }
  if (result === undefined) {
    result = (flush.docLang ??= element.ownerDocument.documentElement.lang);
  }
  if (langCache && chain) {
    for (let i = 0; i < chain.length; i++) {
      langCache.set(chain[i], result);
    }
  }
  return result;
}

function isSameStyle(prev: StyleSnapshot, computed: CSSStyleDeclaration, lang: string, dpr: number): boolean {
  return prev.dpr === dpr
    && prev.lang === lang
    && prev.fontSize === computed.fontSize
    && prev.fontFamily === computed.fontFamily
    && prev.fontWeight === computed.fontWeight
    && prev.fontStyle === computed.fontStyle
    && prev.fontKerning === computed.fontKerning
    && prev.fontStretch === computed.fontStretch
    && prev.fontVariantCaps === computed.fontVariantCaps
    && prev.letterSpacing === computed.letterSpacing
    && prev.fontFeatureSettings === computed.fontFeatureSettings
    && prev.fontVariationSettings === computed.fontVariationSettings
    && prev.fontVariantNumeric === computed.fontVariantNumeric
    && prev.fontOpticalSizing === computed.fontOpticalSizing
    && prev.wordSpacing === computed.wordSpacing
    && prev.textTransform === computed.textTransform
    && prev.direction === computed.direction
    // Avoid reading the expensive `font` shorthand serializer on every hit
    // when longhand font properties are already populated by the engine.
    && (prev.fontFamily !== "" || prev.font === computed.font);
}

function captureStyle(
  target: StyleSnapshot | undefined,
  computed: CSSStyleDeclaration,
  lang: string,
  dpr: number,
): StyleSnapshot {
  if (target) {
    target.font = computed.font;
    target.fontFamily = computed.fontFamily;
    target.fontSize = computed.fontSize;
    target.fontWeight = computed.fontWeight;
    target.fontStyle = computed.fontStyle;
    target.fontKerning = computed.fontKerning;
    target.fontStretch = computed.fontStretch;
    target.fontVariantCaps = computed.fontVariantCaps;
    target.letterSpacing = computed.letterSpacing;
    target.fontFeatureSettings = computed.fontFeatureSettings;
    target.fontVariationSettings = computed.fontVariationSettings;
    target.fontVariantNumeric = computed.fontVariantNumeric;
    target.fontOpticalSizing = computed.fontOpticalSizing;
    target.wordSpacing = computed.wordSpacing;
    target.textTransform = computed.textTransform;
    target.direction = computed.direction;
    target.lang = lang;
    target.dpr = dpr;
    return target;
  }
  return {
    font: computed.font,
    fontFamily: computed.fontFamily,
    fontSize: computed.fontSize,
    fontWeight: computed.fontWeight,
    fontStyle: computed.fontStyle,
    fontKerning: computed.fontKerning,
    fontStretch: computed.fontStretch,
    fontVariantCaps: computed.fontVariantCaps,
    letterSpacing: computed.letterSpacing,
    fontFeatureSettings: computed.fontFeatureSettings,
    fontVariationSettings: computed.fontVariationSettings,
    fontVariantNumeric: computed.fontVariantNumeric,
    fontOpticalSizing: computed.fontOpticalSizing,
    wordSpacing: computed.wordSpacing,
    textTransform: computed.textTransform,
    direction: computed.direction,
    lang,
    dpr,
  };
}

function canvasStyleKey(style: StyleSnapshot): string {
  return `${style.font}\u001f${style.fontFamily}\u001f${style.fontSize}\u001f${style.fontWeight}\u001f${style.fontStyle}\u001f${style.fontKerning}\u001f${style.fontStretch}\u001f${style.fontVariantCaps}\u001f${style.letterSpacing}\u001f${style.dpr}`;
}

const pendingJobs = new Set<MeasureJob>();
let batchScheduled = false;
let batchRafId = 0;
let scheduledRafFn: typeof window.requestAnimationFrame | null = null;
let scheduledCancelFn: typeof window.cancelAnimationFrame | null = null;

interface ImmediateFlushCache {
  flush: FlushContext;
  getContext: typeof HTMLCanvasElement.prototype.getContext;
}
let immediateFlushCache: ImmediateFlushCache | null = null;
let immediateFlushResetScheduled = false;

function getImmediateFlushContext(): FlushContext {
  const dpr = window.devicePixelRatio;
  const getContext = HTMLCanvasElement.prototype.getContext;
  if (
    !immediateFlushCache
    || immediateFlushCache.flush.dpr !== dpr
    || immediateFlushCache.getContext !== getContext
  ) {
    immediateFlushCache = {
      getContext,
      flush: {
        dpr,
        docLang: undefined,
        langCache: new Map(),
        canvasMeasurers: new Map(),
        canvasWidths: new Map(),
      },
    };
  }
  if (!immediateFlushResetScheduled) {
    immediateFlushResetScheduled = true;
    queueMicrotask(() => {
      immediateFlushCache = null;
      immediateFlushResetScheduled = false;
    });
  }
  return immediateFlushCache.flush;
}

function readJobLayout(job: MeasureJob, flush: FlushContext): MeasureWorkItem | null {
  if (!job.active) return null;
  const element = job.element;
  const clientWidth = element.clientWidth;
  const rawWidth = clientWidth || element.getBoundingClientRect().width;
  if (rawWidth <= 0) {
    return { job, width: 0, hasExactWidth: true, computed: null, style: null };
  }

  const computed = window.getComputedStyle(element);
  const padL = computed.paddingLeft;
  const padR = computed.paddingRight;
  const horizontalPadding = (padL && padL !== "0px" ? Number.parseFloat(padL) || 0 : 0)
    + (padR && padR !== "0px" ? Number.parseFloat(padR) || 0 : 0);
  job.horizontalPadding = horizontalPadding;
  const intWidth = rawWidth - horizontalPadding;
  if (intWidth <= 0) {
    return { job, width: 0, hasExactWidth: true, computed: null, style: null };
  }
  const observed = job.observedContentWidth;
  const useObserved = clientWidth > 0
    && observed !== undefined
    && observed > 0
    && Math.abs(observed - intWidth) <= SUBPIXEL_ROUNDING_SLOP;
  const width = useObserved ? observed : intWidth;
  const hasExactWidth = clientWidth <= 0 || useObserved;

  const lang = resolveLang(element, flush);
  const dpr = element.ownerDocument.defaultView?.devicePixelRatio ?? flush.dpr;
  let style: StyleSnapshot;
  if (!job.lastStyle || !isSameStyle(job.lastStyle, computed, lang, dpr)) {
    invalidateMeasurements(job, "style");
    style = captureStyle(job.lastStyle, computed, lang, dpr);
    job.lastStyle = style;
  } else {
    style = job.lastStyle;
  }

  // RO may report only height changes, including our own cut, or a shrink
  // that bounced back to completedWidth before this frame ran. Validate
  // live typography first; lift any temporary shrink clip if the rendered
  // string fits again.
  if (job.completedWidth === width) {
    if (job.clipOverride && (job.renderedWidth === undefined || width >= job.renderedWidth)) {
      element.style.overflow = "";
      job.clipOverride = false;
    }
    return null;
  }
  return { job, width, hasExactWidth, computed, style };
}

function executeJobMeasurement(
  item: MeasureWorkItem,
  flush: FlushContext,
  deferDomVerify = false,
): boolean {
  const { job, computed, style } = item;
  let width = item.width;
  let hasExactWidth = item.hasExactWidth;
  if (!job.active) return true;
  if (width <= 0 || !computed || !style) {
    job.completedWidth = undefined;
    if (job.lastNeedsDOM || job.lastHasMatch) {
      job.lastNeedsDOM = false;
      job.lastHasMatch = false;
      job.resolutionNeedChanged?.();
    }
    setTruncation(job, fullTextState(job.text));
    return true;
  }

  // When ResizeObserver has not yet reported a subpixel content-box width and
  // the candidate is within clientWidth's 0.5px rounding band, read the exact
  // subpixel content width so fitting text is not falsely truncated.
  const refineExactWidth = () => {
    if (hasExactWidth) return false;
    hasExactWidth = true;
    const exact = readExactContentWidth(job.element, computed, job.horizontalPadding, width);
    if (exact === width) return false;
    width = exact;
    job.observedContentWidth = exact;
    return true;
  };

  const needsDOM = needsDomMeasurement(style);

  let sharedCanvasMeasure: ((value: string) => number) | undefined;
  let flushWidthMap: Map<string, number> | undefined;
  if (!needsDOM && flush.canvasMeasurers && flush.canvasWidths) {
    const key = canvasStyleKey(style);
    sharedCanvasMeasure = flush.canvasMeasurers.get(key);
    if (!sharedCanvasMeasure) {
      sharedCanvasMeasure = createCanvasMeasurerFromStyle(computed, style);
      flush.canvasMeasurers.set(key, sharedCanvasMeasure);
    }
    flushWidthMap = flush.canvasWidths.get(key);
    if (!flushWidthMap) {
      flushWidthMap = new Map();
      flush.canvasWidths.set(key, flushWidthMap);
    }
  }

  // End mode hides what CSS text-overflow hides in this line (see endModeSide).
  // With the ellipsis first the line runs right to left by definition, not
  // only when the host compiled the root's [direction:rtl] class.
  const side: TruncationSide = job.mode === "middle"
    ? "middle"
    : endModeSide(job.text, job.startEllipsis ? "rtl" : style.direction);
  const matchRanges = (job.matchRanges ??= findMatchRanges(job.text, job.query));
  const hasMatch = matchRanges.length > 0;
  if (job.lastNeedsDOM !== needsDOM || job.lastHasMatch !== hasMatch) {
    job.lastNeedsDOM = needsDOM;
    job.lastHasMatch = hasMatch;
    job.resolutionNeedChanged?.();
  }

  const commit = (result: TruncationResult, verified: boolean, markCompleted = true) => {
    if (markCompleted) job.completedWidth = width;
    setTruncation(job, {
      source: job.text,
      text: result.text,
      cut: result.cut,
      measured: true,
      verified,
      mode: job.mode,
      measuredWidth: width,
    });
  };

  const getIndexed = () => (job.indexedText ??= indexTextGraphemes(job.text));

  // Immediate mount pass for Canvas-select + DOM-verify jobs (highlighted or
  // emoji): select the cut via Canvas with zero DOM probe mutations so sibling
  // useLayoutEffects never thrash layout, commit it unverified (overflow-hidden),
  // and let the caller schedule a batched RAF pass for DOM verification.
  if (deferDomVerify && !needsDOM && (job.emojiText || hasMatch)) {
    const canvasMeasure = sharedCanvasMeasure ?? createCanvasMeasurerFromStyle(computed, style);
    const measureText = (value: string) => {
      const cached = job.widths.get(value);
      if (cached !== undefined) return cached;
      if (flushWidthMap) {
        const flushHit = flushWidthMap.get(value);
        if (flushHit !== undefined) {
          job.widths.set(value, flushHit, value.length);
          return flushHit;
        }
      }
      const measured = canvasMeasure(value);
      if (flushWidthMap && value.length <= MAX_CACHED_CODE_UNITS) {
        flushWidthMap.set(value, measured);
      }
      job.widths.set(value, measured, value.length);
      return measured;
    };
    let next = truncatePrepared({ text: job.text, maxWidth: width, mode: side, measureText }, getIndexed);
    if (!hasExactWidth && next.cut !== null && measureText(job.text) <= width + SUBPIXEL_ROUNDING_SLOP && refineExactWidth()) {
      next = truncatePrepared({ text: job.text, maxWidth: width, mode: side, measureText }, getIndexed);
    }
    if (next.cut === null && !job.emojiText && measureText(job.text) <= width - FIT_MARGIN - matchRanges.length) {
      commit(next, true);
      return true;
    }
    commit(next, false, false);
    return false;
  }

  const session = createMeasurementSession(job.element, computed, job.query, {
    emojiText: job.emojiText,
    // The component isolates the text in a bdi with the ellipsis first, and
    // an end-mode cut that keeps the end; the probe draws the same structure.
    isolate: (cut) => needsBdiIsolation({
      mode: job.mode,
      startEllipsis: job.startEllipsis,
      cut,
      sourceLength: job.text.length,
    }),
    lang: style.lang,
    matchRanges,
    needsDOM,
    originalText: job.text,
    sharedCanvasMeasure,
    style,
  });

  // The DOM probe draws a query's highlight from the candidate's cut, so a
  // DOM width belongs to the cut. Canvas ignores markup: its widths stay
  // keyed by the string. Verified widths are always drawn in the DOM.
  const highlighted = !!job.query?.trim();
  const primaryByCut = highlighted && needsDOM;

  const measureText = (value: string, cut?: TruncationCut) => {
    const key = widthCacheKey(value, cut, primaryByCut);
    const cached = job.widths.get(key);
    if (cached !== undefined) return cached;
    if (flushWidthMap) {
      const flushHit = flushWidthMap.get(value);
      if (flushHit !== undefined) {
        job.widths.set(key, flushHit, value.length);
        return flushHit;
      }
    }
    const measured = session.measureText(value, cut);
    if (flushWidthMap && value.length <= MAX_CACHED_CODE_UNITS) {
      flushWidthMap.set(value, measured);
    }
    // Component-local, bounded by both entries and retained text size.
    // Evict between measurements; no global strings survive unmount.
    job.widths.set(key, measured, value.length);
    return measured;
  };

  try {
    if (!session.verifyText) {
      let next = truncatePrepared({ text: job.text, maxWidth: width, mode: side, measureText }, getIndexed);
      if (!hasExactWidth && next.cut !== null && measureText(job.text) <= width + SUBPIXEL_ROUNDING_SLOP && refineExactWidth()) {
        next = truncatePrepared({ text: job.text, maxWidth: width, mode: side, measureText }, getIndexed);
      }
      commit(next, needsDOM);
      return true;
    }

    const select = (budget: number, measure: (value: string, cut?: TruncationCut) => number = measureText) =>
      truncatePrepared({ text: job.text, maxWidth: budget, mode: side, measureText: measure }, getIndexed);
    const verify = ({ text: value, cut }: TruncationResult) => {
      const key = widthCacheKey(value, cut ?? undefined, highlighted);
      const cached = job.verifiedWidths.get(key);
      if (cached !== undefined) return cached;
      const actual = session.verifyText?.(value, cut ?? undefined);
      if (actual === undefined) return undefined;
      job.verifiedWidths.set(key, actual, value.length);
      return actual;
    };

    let next = select(width);
    if (!hasExactWidth && next.cut !== null && measureText(job.text) <= width + SUBPIXEL_ROUNDING_SLOP && refineExactWidth()) {
      next = select(width);
    }
    const verifyMargin = FIT_MARGIN + (session.matchCount ?? 0);
    // Text that fits by a clear margin needs no DOM verification: a
    // highlight span can paint up to about a pixel wider than Canvas measured
    // (WebKit), emoji widths can differ more.
    if (next.cut === null && !job.emojiText && measureText(job.text) <= width - verifyMargin) {
      commit(next, true);
      return true;
    }
    // Symmetric close call: Canvas can also measure slightly wider than the
    // DOM renders highlighted spans (e.g. WebKit kerning splits), so verify
    // whether the uncut text actually fits before accepting a Canvas cut.
    if (next.cut !== null && !job.emojiText && measureText(job.text) <= width + verifyMargin) {
      const full: TruncationResult = { text: job.text, cut: null, truncated: false };
      const fullActual = verify(full);
      if (fullActual !== undefined && fullActual > width && !hasExactWidth && fullActual <= width + SUBPIXEL_ROUNDING_SLOP) {
        refineExactWidth();
      }
      if (fullActual !== undefined && fullActual > 0 && fullActual <= width) {
        commit(full, true);
        return true;
      }
    }
    let budget = width;
    let verified = false;
    for (let refinement = 0; ; refinement++) {
      const actual = verify(next);
      if (actual !== undefined && actual > width && !hasExactWidth && actual <= width + SUBPIXEL_ROUNDING_SLOP && refineExactWidth()) {
        budget = Math.max(budget, width);
      }
      if (next.text === TRUNCATION_MARKER || actual === undefined || actual <= width) {
        verified = actual !== undefined && actual <= width;
        break;
      }
      if (refinement >= 2) {
        next = select(width, session.measureExact!);
        const exactActual = verify(next);
        verified = exactActual !== undefined && exactActual <= width;
        break;
      }
      budget = Math.min(budget, width - (actual - measureText(next.text, next.cut ?? undefined)));
      if (budget <= 0) {
        next = select(width, session.measureExact!);
        const exactActual = verify(next);
        verified = exactActual !== undefined && exactActual <= width;
        break;
      }
      next = select(budget);
    }
    commit(next, verified);
    return true;
  } finally {
    session.dispose();
  }
}

function flushJobs() {
  batchScheduled = false;
  batchRafId = 0;
  scheduledRafFn = null;
  scheduledCancelFn = null;
  if (pendingJobs.size === 0) return;

  const batch = Array.from(pendingJobs);
  pendingJobs.clear();

  const multi = batch.length > 1;
  const flush: FlushContext = {
    dpr: window.devicePixelRatio,
    docLang: undefined,
    langCache: multi ? new Map() : undefined,
    canvasMeasurers: multi ? new Map() : undefined,
    canvasWidths: multi ? new Map() : undefined,
  };

  // Phase 1: layout & computed-style reads only
  const work: MeasureWorkItem[] = [];
  for (let i = 0; i < batch.length; i++) {
    const item = readJobLayout(batch[i], flush);
    if (item) work.push(item);
  }

  // Phase 2: measure, verify, and commit React updates
  for (let i = 0; i < work.length; i++) {
    executeJobMeasurement(work[i], flush);
  }
}

/**
 * Measures a newly mounted job synchronously inside `useLayoutEffect` so that
 * modes without a CSS ellipsis fallback (`mode="middle"`) commit their cut
 * before first paint. Returns `true` when the job is fully settled, or `false`
 * when a follow-up RAF pass is still needed (zero-width box or deferred DOM
 * verification for highlighted/emoji text).
 */
export function measureJobImmediate(job: MeasureJob): boolean {
  if (!job.active) return true;
  const flush = getImmediateFlushContext();
  const item = readJobLayout(job, flush);
  if (!item) return true;
  if (item.width <= 0 || !item.computed || !item.style) {
    return false;
  }
  return executeJobMeasurement(item, flush, true);
}

export function scheduleJob(job: MeasureJob, forceReschedule = false) {
  if (!job.active) return;
  const alreadyPending = pendingJobs.has(job);
  pendingJobs.add(job);
  const currentRaf = window.requestAnimationFrame;
  if (!batchScheduled) {
    batchScheduled = true;
    scheduledRafFn = currentRaf;
    scheduledCancelFn = window.cancelAnimationFrame;
    batchRafId = window.requestAnimationFrame(flushJobs);
  } else if (scheduledRafFn !== currentRaf || (forceReschedule && alreadyPending)) {
    scheduledCancelFn?.call(window, batchRafId);
    scheduledRafFn = currentRaf;
    scheduledCancelFn = window.cancelAnimationFrame;
    batchRafId = window.requestAnimationFrame(flushJobs);
  }
}

export function cancelJob(job: MeasureJob) {
  pendingJobs.delete(job);
  if (pendingJobs.size === 0 && batchScheduled) {
    batchScheduled = false;
    scheduledCancelFn?.call(window, batchRafId);
    batchRafId = 0;
    scheduledRafFn = null;
    scheduledCancelFn = null;
  }
}
