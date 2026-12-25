import type React from "react";
import { createInlineMeasurementRoot } from "inline-measure";
import { findMatchRanges, type MatchRange } from "./highlight.js";
import {
  computeProbeBoxWidth,
  createCanvasMeasurerFromStyle,
  createMeasurementSession,
  createStyledProbe,
  needsDomMeasurement,
  populateProbe,
  readProbeWidth,
  type DomProbeConfig,
  type StyleSnapshot,
} from "./measurement.js";
import {
  indexTextGraphemes,
  prefixEndOffset,
  slicePrefix,
  sliceSuffix,
  suffixStartOffset,
  type IndexedText,
} from "./graphemes.js";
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
// subpixel padding-box width lies within 0.5px of `clientWidth` (plus a small
// LayoutUnit epsilon).
const SUBPIXEL_ROUNDING_SLOP = 0.6;
// getComputedStyle().width serializes to decimal px (e.g. Firefox's 6-digit
// %g: "175.85px" for float32 175.85000610351562), which can sit up to ~0.005px
// below DOMRect/Canvas widths for the exact same box. Stay below 1 LayoutUnit
// (1/64px ≈ 0.0156px) so real overflow is still caught.
const CSS_PX_EPSILON = 0.01;

function parsePx(value: string): number {
  return value && value !== "0px" ? Number.parseFloat(value) || 0 : 0;
}

/**
 * Available content width of `element` using the last measured horizontal
 * padding, avoiding an extra `getComputedStyle` read in ResizeObserver callbacks.
 */
export function estimateContentWidth(element: HTMLElement, horizontalPadding: number): number {
  const raw = element.clientWidth || element.getBoundingClientRect().width;
  return raw > 0 ? Math.max(0, raw - horizontalPadding) : 0;
}

/**
 * Resolves the exact, transform-free subpixel content width from
 * `computed.width` (which is already open in `readJobLayout` after layout is
 * clean). Falls back to `intContentWidth` when `computed.width` is not a
 * finite px value or disagrees with `clientWidth` beyond subpixel rounding
 * (e.g. a vertical scrollbar or independent test DOM mocks).
 */
function resolveExactContentWidth(
  clientWidth: number,
  computed: CSSStyleDeclaration,
  horizontalPadding: number,
  intContentWidth: number,
): number {
  if (clientWidth <= 0) return intContentWidth;
  const rawCssWidth = computed.width;
  if (!rawCssWidth || !rawCssWidth.endsWith("px")) return intContentWidth;
  const cssWidth = Number.parseFloat(rawCssWidth);
  if (!Number.isFinite(cssWidth) || cssWidth <= 0) return intContentWidth;
  const isBorderBox = computed.boxSizing === "border-box";
  const horizontalBorder = isBorderBox
    ? parsePx(computed.borderLeftWidth) + parsePx(computed.borderRightWidth)
    : 0;
  const paddingBox = isBorderBox ? cssWidth - horizontalBorder : cssWidth + horizontalPadding;
  if (Math.abs(paddingBox - clientWidth) > SUBPIXEL_ROUNDING_SLOP) return intContentWidth;
  return Math.max(0, paddingBox - horizontalPadding);
}

/**
 * Whether `job.element` is currently at least as wide as `job.renderedWidth`.
 * Uses `estimateContentWidth` on the fast path and only consults
 * `getComputedStyle` when `clientWidth` rounded down within the subpixel band.
 */
export function fitsRenderedWidth(job: MeasureJob): boolean {
  if (job.renderedWidth === undefined) return true;
  const est = estimateContentWidth(job.element, job.horizontalPadding);
  if (est >= job.renderedWidth) return true;
  if (job.renderedWidth - est > SUBPIXEL_ROUNDING_SLOP) return false;
  const clientWidth = job.element.clientWidth;
  if (clientWidth <= 0) return false;
  const computed = window.getComputedStyle(job.element);
  return resolveExactContentWidth(clientWidth, computed, job.horizontalPadding, est) >= job.renderedWidth;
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
      if (job.clipOverride && next.measured && fitsRenderedWidth(job)) {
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
    return { job, width: 0, computed: null, style: null };
  }

  const computed = window.getComputedStyle(element);
  const horizontalPadding = parsePx(computed.paddingLeft) + parsePx(computed.paddingRight);
  job.horizontalPadding = horizontalPadding;
  const intWidth = rawWidth - horizontalPadding;
  if (intWidth <= 0) {
    return { job, width: 0, computed: null, style: null };
  }
  const width = resolveExactContentWidth(clientWidth, computed, horizontalPadding, intWidth);
  if (width <= 0) {
    return { job, width: 0, computed: null, style: null };
  }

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
  return { job, width, computed, style };
}

function executeJobMeasurement(
  item: MeasureWorkItem,
  flush: FlushContext,
  deferDomVerify = false,
): boolean {
  const { job, width, computed, style } = item;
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

  // Immediate mount pass for jobs that need DOM measurement or verification
  // (needsDOM styles, highlighted matches, or emoji): select an initial cut via
  // Canvas with zero DOM probe mutations so sibling useLayoutEffects never
  // thrash layout, commit it unverified (overflow-hidden) to avoid a flash of
  // untruncated text, and let the caller schedule a batched RAF pass for DOM
  // measurement/verification.
  if (deferDomVerify && (needsDOM || job.emojiText || hasMatch)) {
    const canvasMeasure = sharedCanvasMeasure ?? createCanvasMeasurerFromStyle(computed, style);
    const localCanvasWidths = needsDOM ? new Map<string, number>() : undefined;
    const measureText = (value: string) => {
      if (localCanvasWidths) {
        const localHit = localCanvasWidths.get(value);
        if (localHit !== undefined) return localHit;
        const measured = canvasMeasure(value);
        localCanvasWidths.set(value, measured);
        return measured;
      }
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
    const next = truncatePrepared({ text: job.text, maxWidth: width, mode: side, measureText }, getIndexed);
    if (!needsDOM) {
      const verifyMargin = FIT_MARGIN + matchRanges.length;
      if (next.cut === null && !job.emojiText && measureText(job.text) <= width - verifyMargin) {
        commit(next, true);
        return true;
      }
      // Close call: Canvas can measure slightly wider than highlighted DOM
      // shaping. Hold the full text unverified for the frame pass instead of
      // committing an unverified cut that could shrink a `max-content` box
      // before DOM verification runs.
      if (next.cut !== null && !job.emojiText && measureText(job.text) <= width + verifyMargin) {
        setTruncation(job, fullTextState(job.text));
        return false;
      }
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

  const fitBudget = width + CSS_PX_EPSILON;
  try {
    if (!session.verifyText) {
      const next = truncatePrepared({ text: job.text, maxWidth: fitBudget, mode: side, measureText }, getIndexed);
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

    let next = select(fitBudget);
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
      if (fullActual !== undefined && fullActual > 0 && fullActual <= fitBudget) {
        commit(full, true);
        return true;
      }
    }
    let budget = width;
    let verified = false;
    for (let refinement = 0; ; refinement++) {
      const actual = verify(next);
      if (next.text === TRUNCATION_MARKER || actual === undefined || actual <= fitBudget) {
        verified = actual !== undefined && actual <= fitBudget;
        break;
      }
      if (refinement >= 2) {
        next = select(fitBudget, session.measureExact!);
        const exactActual = verify(next);
        verified = exactActual !== undefined && exactActual <= fitBudget;
        break;
      }
      budget = Math.min(budget, width - (actual - measureText(next.text, next.cut ?? undefined)));
      if (budget <= 0) {
        next = select(fitBudget, session.measureExact!);
        const exactActual = verify(next);
        verified = exactActual !== undefined && exactActual <= fitBudget;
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

interface PendingVerifyItem {
  item: MeasureWorkItem;
  side: TruncationSide;
  highlighted: boolean;
  fitBudget: number;
  budget: number;
  refinement: number;
  next: TruncationResult;
  closeCall: boolean;
  measureText: (value: string, cut?: TruncationCut) => number;
  select: (budget: number) => TruncationResult;
  commit: (result: TruncationResult, verified: boolean) => void;
  config: DomProbeConfig;
  probe: HTMLElement | null;
  fullProbe: HTMLElement | null;
  pendingFullKey: string | null;
  pendingNextKey: string | null;
}

const CACHE_MISS = Symbol("cache-miss");

interface PendingDomProbe {
  value: string;
  cut: TruncationCut | undefined;
  key: string;
}

interface PendingDomItem {
  item: MeasureWorkItem;
  side: TruncationSide;
  highlighted: boolean;
  fitBudget: number;
  config: DomProbeConfig;
  cache: BoundedWidthCache;
  localWidths: Map<string, number>;
  getIndexed: () => IndexedText;
  commit: (result: TruncationResult, verified: boolean) => void;
  missing: PendingDomProbe | null;
  probe: HTMLElement | null;
  useVerifiedCache: boolean;
}

function graphemeCountForOffset(indexed: IndexedText, offset: number): number {
  if (!indexed.offsets) return offset;
  let lo = 0;
  let hi = indexed.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (indexed.offsets[mid]! < offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function collectSpeculativeProbes(
  entry: PendingDomItem,
  canvasMeasure: (value: string) => number,
): PendingDomProbe[] {
  const { job } = entry.item;
  const probes: PendingDomProbe[] = [];
  const seen = new Set<string>();
  const add = (value: string, cut?: TruncationCut) => {
    const key = widthCacheKey(value, cut, entry.highlighted);
    if (seen.has(key) || entry.localWidths.has(key) || entry.cache.get(key) !== undefined) return;
    seen.add(key);
    probes.push({ value, cut, key });
  };

  add(job.text, undefined);
  if (job.text.length > 2048) {
    add(TRUNCATION_MARKER, { prefixEnd: 0, suffixStart: job.text.length });
    return probes;
  }

  const canvasLocal = new Map<string, number>();
  const measureCanvas = (value: string) => {
    const hit = canvasLocal.get(value);
    if (hit !== undefined) return hit;
    const w = canvasMeasure(value);
    canvasLocal.set(value, w);
    return w;
  };
  const guess = truncatePrepared(
    { text: job.text, maxWidth: entry.fitBudget, mode: entry.side, measureText: measureCanvas },
    entry.getIndexed,
  );
  if (guess.cut === null) {
    // Only pre-probe marker if Canvas was close to the box width.
    if (measureCanvas(job.text) >= entry.fitBudget * 0.75) {
      add(TRUNCATION_MARKER, { prefixEnd: 0, suffixStart: job.text.length });
    }
    return probes;
  }

  add(TRUNCATION_MARKER, { prefixEnd: 0, suffixStart: job.text.length });
  const indexed = entry.getIndexed();
  const maxEdge = indexed.length - 1;
  if (maxEdge <= 0) return probes;

  if (entry.side === "end" || entry.side === "start") {
    const fromEnd = entry.side === "start";
    const g = fromEnd
      ? indexed.length - graphemeCountForOffset(indexed, guess.cut.suffixStart)
      : graphemeCountForOffset(indexed, guess.cut.prefixEnd);
    for (let d = -2; d <= 2; d++) {
      const c = g + d;
      if (c < 1 || c > maxEdge) continue;
      if (fromEnd) {
        add(TRUNCATION_MARKER + sliceSuffix(indexed, c), {
          prefixEnd: 0,
          suffixStart: suffixStartOffset(indexed, c),
        });
      } else {
        add(slicePrefix(indexed, c) + TRUNCATION_MARKER, {
          prefixEnd: prefixEndOffset(indexed, c),
          suffixStart: job.text.length,
        });
      }
    }
    return probes;
  }

  // Middle mode: pre-probe prefix/suffix neighborhoods and combined candidates.
  const p = graphemeCountForOffset(indexed, guess.cut.prefixEnd);
  const s = indexed.length - graphemeCountForOffset(indexed, guess.cut.suffixStart);
  for (let d = -1; d <= 1; d++) {
    const pc = p + d;
    if (pc >= 1 && pc <= maxEdge) add(slicePrefix(indexed, pc), undefined);
    const sc = s + d;
    if (sc >= 1 && sc <= maxEdge) add(sliceSuffix(indexed, sc), undefined);
  }
  const pairs: Array<[number, number]> = [
    [p, s],
    [p + 1, s],
    [p, s + 1],
    [p - 1, s],
    [p, s - 1],
  ];
  for (let i = 0; i < pairs.length; i++) {
    const [pc, sc] = pairs[i]!;
    if (pc < 0 || sc < 0 || pc + sc >= indexed.length) continue;
    add(
      slicePrefix(indexed, pc) + TRUNCATION_MARKER + sliceSuffix(indexed, sc),
      { prefixEnd: prefixEndOffset(indexed, pc), suffixStart: suffixStartOffset(indexed, sc) },
    );
  }
  return probes;
}

function flushDomItems(items: MeasureWorkItem[], flush: FlushContext, useVerifiedCache: boolean): void {
  if (items.length === 0) return;

  const entries: PendingDomItem[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const { job, width, computed, style } = item;
    if (!job.active || width <= 0 || !computed || !style) continue;

    const matchRanges = (job.matchRanges ??= findMatchRanges(job.text, job.query));
    const hasMatch = matchRanges.length > 0;
    const needsDOM = !useVerifiedCache;
    if (!useVerifiedCache && (job.lastNeedsDOM !== needsDOM || job.lastHasMatch !== hasMatch)) {
      job.lastNeedsDOM = needsDOM;
      job.lastHasMatch = hasMatch;
      job.resolutionNeedChanged?.();
    }

    const side: TruncationSide = job.mode === "middle"
      ? "middle"
      : endModeSide(job.text, job.startEllipsis ? "rtl" : style.direction);
    const highlighted = !!job.query?.trim();
    const fitBudget = width + CSS_PX_EPSILON;
    const config: DomProbeConfig = {
      box: computeProbeBoxWidth(computed),
      element: job.element,
      computed,
      style,
      lang: style.lang,
      originalText: job.text,
      query: job.query,
      fullTextMatches: matchRanges,
      hasHighlights: hasMatch,
      isolate: (cut) => needsBdiIsolation({
        mode: job.mode,
        startEllipsis: job.startEllipsis,
        cut,
        sourceLength: job.text.length,
      }),
    };
    const commit = (result: TruncationResult, verified: boolean) => {
      job.completedWidth = width;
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
    entries.push({
      item,
      side,
      highlighted,
      fitBudget,
      config,
      cache: useVerifiedCache ? job.verifiedWidths : job.widths,
      localWidths: new Map(),
      getIndexed: () => (job.indexedText ??= indexTextGraphemes(job.text)),
      commit,
      missing: null,
      probe: null,
      useVerifiedCache,
    });
  }
  if (entries.length === 0) return;

  const roots = new Map<Document, HTMLElement>();
  const getRoot = (doc: Document) => {
    let root = roots.get(doc);
    if (!root) {
      root = createInlineMeasurementRoot(doc);
      roots.set(doc, root);
    }
    return root;
  };

  try {
    // Round 0: speculative Canvas-seeded multi-probe batch across all DOM items
    // in a single write-all / read-all layout pass.
    const round0Reads: Array<{ entry: PendingDomItem; probe: HTMLElement; spec: PendingDomProbe }> = [];
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      const { computed, style } = entry.item;
      let canvasMeasure: ((value: string) => number) | undefined;
      if (flush.canvasMeasurers) {
        const key = canvasStyleKey(style!);
        canvasMeasure = flush.canvasMeasurers.get(key);
        if (!canvasMeasure) {
          canvasMeasure = createCanvasMeasurerFromStyle(computed!, style!);
          flush.canvasMeasurers.set(key, canvasMeasure);
        }
      } else {
        canvasMeasure = createCanvasMeasurerFromStyle(computed!, style!);
      }
      const specs = collectSpeculativeProbes(entry, canvasMeasure);
      if (specs.length === 0) continue;
      const root = getRoot(entry.item.job.element.ownerDocument);
      for (let j = 0; j < specs.length; j++) {
        const spec = specs[j]!;
        const probe = createStyledProbe(entry.config);
        populateProbe(probe, entry.config, spec.value, spec.cut);
        root.append(probe);
        if (j === 0) entry.probe = probe;
        round0Reads.push({ entry, probe, spec });
      }
    }

    if (round0Reads.length > 0) {
      for (const [doc, root] of roots) {
        if (!root.isConnected) doc.body.append(root);
      }
      for (let i = 0; i < round0Reads.length; i++) {
        const { entry, probe, spec } = round0Reads[i]!;
        const measured = readProbeWidth(probe, entry.config.box, entry.config.hasHighlights);
        entry.localWidths.set(spec.key, measured);
        entry.cache.set(spec.key, measured, spec.value.length);
      }
    }

    // Subsequent lockstep rounds: run truncatePrepared against cached widths;
    // any stragglers that miss share one layout per round until all finish.
    let active = entries;
    while (active.length > 0) {
      const nextActive: PendingDomItem[] = [];
      for (let i = 0; i < active.length; i++) {
        const entry = active[i]!;
        entry.missing = null;
        const measureCached = (value: string, cut?: TruncationCut) => {
          const key = widthCacheKey(value, cut, entry.highlighted);
          const local = entry.localWidths.get(key);
          if (local !== undefined) return local;
          const cached = entry.cache.get(key);
          if (cached !== undefined) {
            entry.localWidths.set(key, cached);
            return cached;
          }
          entry.missing = { value, cut, key };
          throw CACHE_MISS;
        };
        try {
          const result = truncatePrepared(
            { text: entry.item.job.text, maxWidth: entry.fitBudget, mode: entry.side, measureText: measureCached },
            entry.getIndexed,
          );
          if (entry.useVerifiedCache) {
            const finalKey = widthCacheKey(result.text, result.cut ?? undefined, entry.highlighted);
            const finalActual = entry.localWidths.get(finalKey) ?? entry.cache.get(finalKey);
            if (finalActual === undefined) {
              entry.missing = { value: result.text, cut: result.cut ?? undefined, key: finalKey };
              nextActive.push(entry);
              continue;
            }
            entry.commit(result, finalActual <= entry.fitBudget);
          } else {
            entry.commit(result, true);
          }
        } catch (error) {
          if (error !== CACHE_MISS) throw error;
          nextActive.push(entry);
        }
      }

      if (nextActive.length === 0) break;

      // Write phase: populate one probe per straggler before any read.
      for (let i = 0; i < nextActive.length; i++) {
        const entry = nextActive[i]!;
        const missing = entry.missing!;
        const root = getRoot(entry.item.job.element.ownerDocument);
        if (!entry.probe) {
          entry.probe = createStyledProbe(entry.config);
          root.append(entry.probe);
        }
        populateProbe(entry.probe, entry.config, missing.value, missing.cut);
      }
      for (const [doc, root] of roots) {
        if (!root.isConnected) doc.body.append(root);
      }
      // Read phase: one single layout across all remaining stragglers.
      for (let i = 0; i < nextActive.length; i++) {
        const entry = nextActive[i]!;
        const missing = entry.missing!;
        const measured = readProbeWidth(entry.probe!, entry.config.box, entry.config.hasHighlights);
        entry.localWidths.set(missing.key, measured);
        entry.cache.set(missing.key, measured, missing.value.length);
      }
      active = nextActive;
    }
  } finally {
    for (const root of roots.values()) root.remove();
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
  if (work.length === 0) return;

  // Phase 2a: run zero-width, Canvas-only, and Canvas-selection passes with
  // zero DOM mutations; collect items needing DOM verification or exact DOM.
  const domItems: MeasureWorkItem[] = [];
  const pendingVerify: PendingVerifyItem[] = [];

  for (let i = 0; i < work.length; i++) {
    const item = work[i]!;
    const { job, width, computed, style } = item;
    if (!job.active) continue;
    if (width <= 0 || !computed || !style) {
      executeJobMeasurement(item, flush);
      continue;
    }

    const needsDOM = needsDomMeasurement(style);
    if (needsDOM) {
      domItems.push(item);
      continue;
    }

    const matchRanges = (job.matchRanges ??= findMatchRanges(job.text, job.query));
    const hasMatch = matchRanges.length > 0;
    if (!job.emojiText && !hasMatch) {
      executeJobMeasurement(item, flush);
      continue;
    }

    if (job.lastNeedsDOM !== false || job.lastHasMatch !== hasMatch) {
      job.lastNeedsDOM = false;
      job.lastHasMatch = hasMatch;
      job.resolutionNeedChanged?.();
    }

    let sharedCanvasMeasure: ((value: string) => number) | undefined;
    let flushWidthMap: Map<string, number> | undefined;
    if (flush.canvasMeasurers && flush.canvasWidths) {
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

    const side: TruncationSide = job.mode === "middle"
      ? "middle"
      : endModeSide(job.text, job.startEllipsis ? "rtl" : style.direction);
    const getIndexed = () => (job.indexedText ??= indexTextGraphemes(job.text));
    const select = (budget: number) =>
      truncatePrepared({ text: job.text, maxWidth: budget, mode: side, measureText }, getIndexed);
    const commit = (result: TruncationResult, verified: boolean) => {
      job.completedWidth = width;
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

    const fitBudget = width + CSS_PX_EPSILON;
    const next = select(fitBudget);
    const verifyMargin = FIT_MARGIN + matchRanges.length;
    if (next.cut === null && !job.emojiText && measureText(job.text) <= width - verifyMargin) {
      commit(next, true);
      continue;
    }

    const highlighted = !!job.query?.trim();
    const closeCall = next.cut !== null && !job.emojiText && measureText(job.text) <= width + verifyMargin;
    const config: DomProbeConfig = {
      box: computeProbeBoxWidth(computed),
      element: job.element,
      computed,
      style,
      lang: style.lang,
      originalText: job.text,
      query: job.query,
      fullTextMatches: matchRanges,
      hasHighlights: hasMatch,
      isolate: (cut) => needsBdiIsolation({
        mode: job.mode,
        startEllipsis: job.startEllipsis,
        cut,
        sourceLength: job.text.length,
      }),
    };

    pendingVerify.push({
      item,
      side,
      highlighted,
      fitBudget,
      budget: width,
      refinement: 0,
      next,
      closeCall,
      measureText,
      select,
      commit,
      config,
      probe: null,
      fullProbe: null,
      pendingFullKey: null,
      pendingNextKey: null,
    });
  }

  // Phase 2b: batched DOM verification across all pending Canvas-verify items
  // in lockstep write-all / read-all rounds behind one shared measurement root.
  if (pendingVerify.length > 0) {
    const roots = new Map<Document, HTMLElement>();
    const exactFallback: MeasureWorkItem[] = [];
    let active = pendingVerify;
    try {
      while (active.length > 0) {
        const needsRead: PendingVerifyItem[] = [];
        // Write pass: prepare all uncached probes before any geometry read.
        for (let i = 0; i < active.length; i++) {
          const entry = active[i]!;
          const { job } = entry.item;
          entry.pendingFullKey = null;
          entry.pendingNextKey = null;

          if (entry.closeCall) {
            const fullKey = widthCacheKey(job.text, undefined, entry.highlighted);
            const cachedFull = job.verifiedWidths.get(fullKey);
            if (cachedFull === undefined) {
              const doc = job.element.ownerDocument;
              let root = roots.get(doc);
              if (!root) {
                root = createInlineMeasurementRoot(doc);
                roots.set(doc, root);
              }
              if (!entry.fullProbe) {
                entry.fullProbe = createStyledProbe(entry.config);
                root.append(entry.fullProbe);
              }
              populateProbe(entry.fullProbe, entry.config, job.text, undefined);
              entry.pendingFullKey = fullKey;
            }
          }

          const nextKey = widthCacheKey(entry.next.text, entry.next.cut ?? undefined, entry.highlighted);
          const cachedNext = job.verifiedWidths.get(nextKey);
          if (cachedNext === undefined) {
            const doc = job.element.ownerDocument;
            let root = roots.get(doc);
            if (!root) {
              root = createInlineMeasurementRoot(doc);
              roots.set(doc, root);
            }
            if (!entry.probe) {
              entry.probe = createStyledProbe(entry.config);
              root.append(entry.probe);
            }
            populateProbe(entry.probe, entry.config, entry.next.text, entry.next.cut ?? undefined);
            entry.pendingNextKey = nextKey;
          }

          if (entry.pendingFullKey !== null || entry.pendingNextKey !== null) {
            needsRead.push(entry);
          }
        }

        if (needsRead.length > 0) {
          for (const [doc, root] of roots) {
            if (!root.isConnected) doc.body.append(root);
          }
          // Read pass: one single layout across all pending components.
          for (let i = 0; i < needsRead.length; i++) {
            const entry = needsRead[i]!;
            const { job } = entry.item;
            if (entry.pendingFullKey !== null && entry.fullProbe) {
              const fullActual = readProbeWidth(entry.fullProbe, entry.config.box, entry.config.hasHighlights);
              job.verifiedWidths.set(entry.pendingFullKey, fullActual, job.text.length);
            }
            if (entry.pendingNextKey !== null && entry.probe) {
              const actual = readProbeWidth(entry.probe, entry.config.box, entry.config.hasHighlights);
              job.verifiedWidths.set(entry.pendingNextKey, actual, entry.next.text.length);
            }
          }
        }

        // Advance pass: evaluate results and queue only stragglers for next round.
        const nextActive: PendingVerifyItem[] = [];
        for (let i = 0; i < active.length; i++) {
          const entry = active[i]!;
          const { job, width } = entry.item;
          if (entry.closeCall) {
            entry.closeCall = false;
            const fullKey = widthCacheKey(job.text, undefined, entry.highlighted);
            const fullActual = job.verifiedWidths.get(fullKey);
            if (fullActual !== undefined && fullActual > 0 && fullActual <= entry.fitBudget) {
              entry.commit({ text: job.text, cut: null, truncated: false }, true);
              continue;
            }
          }

          const nextKey = widthCacheKey(entry.next.text, entry.next.cut ?? undefined, entry.highlighted);
          const actual = job.verifiedWidths.get(nextKey);
          if (entry.next.text === TRUNCATION_MARKER || actual === undefined || actual <= entry.fitBudget) {
            entry.commit(entry.next, actual !== undefined && actual <= entry.fitBudget);
            continue;
          }
          if (entry.refinement >= 2) {
            exactFallback.push(entry.item);
            continue;
          }
          entry.budget = Math.min(entry.budget, width - (actual - entry.measureText(entry.next.text, entry.next.cut ?? undefined)));
          if (entry.budget <= 0) {
            exactFallback.push(entry.item);
            continue;
          }
          entry.next = entry.select(entry.budget);
          entry.refinement += 1;
          nextActive.push(entry);
        }
        active = nextActive;
      }
    } finally {
      for (const root of roots.values()) root.remove();
    }

    if (exactFallback.length > 0) {
      flushDomItems(exactFallback, flush, true);
    }
  }

  // Phase 2c: DOM-primary items batched across all pending components.
  if (domItems.length > 0) {
    flushDomItems(domItems, flush, false);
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
