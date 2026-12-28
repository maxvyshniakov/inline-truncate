import type React from "react";
import { createInlineMeasurementRoot } from "inline-measure";
import { findMatchRanges, type MatchRange } from "./highlight.js";
import {
  computeProbeBoxWidth,
  createCanvasMeasurerFromStyle,
  createStyledProbe,
  needsDomMeasurement,
  populateProbe,
  readProbeWidth,
  type DomProbeConfig,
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

/** Removes the temporary inline clip a shrink or a font change put on the root. */
export function liftClip(job: MeasureJob) {
  if (!job.clipOverride) return;
  job.element.style.overflow = "";
  job.clipOverride = false;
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
      if (job.clipOverride && next.measured && fitsRenderedWidth(job)) liftClip(job);
      return previous;
    }
    return next;
  });
}

// --- Shared two-phase batched scheduler ---
// Phase 1 reads all layout geometry and computed styles before any DOM probe
// mutations or React state updates run in Phase 2, preventing N-way layout
// thrashing and coalescing component updates into lockstep rounds.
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
  if (prev.dpr !== dpr) return false;
  if (prev.lang !== lang) return false;
  if (prev.fontSize !== computed.fontSize) return false;
  if (prev.fontFamily !== computed.fontFamily) return false;
  if (prev.fontWeight !== computed.fontWeight) return false;
  if (prev.fontStyle !== computed.fontStyle) return false;
  if (prev.fontKerning !== computed.fontKerning) return false;
  if (prev.fontStretch !== computed.fontStretch) return false;
  if (prev.fontVariantCaps !== computed.fontVariantCaps) return false;
  if (prev.letterSpacing !== computed.letterSpacing) return false;
  if (prev.fontFeatureSettings !== computed.fontFeatureSettings) return false;
  if (prev.fontVariationSettings !== computed.fontVariationSettings) return false;
  if (prev.fontVariantNumeric !== computed.fontVariantNumeric) return false;
  if (prev.fontOpticalSizing !== computed.fontOpticalSizing) return false;
  if (prev.wordSpacing !== computed.wordSpacing) return false;
  if (prev.textTransform !== computed.textTransform) return false;
  if (prev.direction !== computed.direction) return false;
  // Avoid reading the expensive `font` shorthand serializer on every hit
  // when longhand font properties are already populated by the engine.
  return prev.fontFamily !== "" || prev.font === computed.font;
}

function captureStyle(computed: CSSStyleDeclaration, lang: string, dpr: number): StyleSnapshot {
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
const prePaintJobs = new Set<MeasureJob>();
/** The waiting job whose own re-render runs the pre-paint batch. */
let prePaintLeader: MeasureJob | null = null;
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
  let style = job.lastStyle;
  if (!style || !isSameStyle(style, computed, lang, dpr)) {
    invalidateMeasurements(job, "style");
    style = captureStyle(computed, lang, dpr);
    job.lastStyle = style;
  }

  // RO may report only height changes, including our own cut, or a shrink
  // that bounced back to completedWidth before this frame ran. Validate
  // live typography first; lift any temporary shrink clip if the rendered
  // string fits again.
  if (job.completedWidth === width) {
    if (job.renderedWidth === undefined || width >= job.renderedWidth) liftClip(job);
    return null;
  }
  return { job, width, computed, style };
}

function getSharedCanvasMeasure(
  computed: CSSStyleDeclaration,
  style: StyleSnapshot,
  flush: FlushContext,
) {
  const { canvasMeasurers, canvasWidths } = flush;
  if (!canvasMeasurers || !canvasWidths) {
    return { canvasMeasure: createCanvasMeasurerFromStyle(computed, style), flushWidthMap: undefined };
  }
  const key = canvasStyleKey(style);
  let canvasMeasure = canvasMeasurers.get(key);
  if (!canvasMeasure) {
    canvasMeasure = createCanvasMeasurerFromStyle(computed, style);
    canvasMeasurers.set(key, canvasMeasure);
  }
  let flushWidthMap = canvasWidths.get(key);
  if (!flushWidthMap) {
    flushWidthMap = new Map();
    canvasWidths.set(key, flushWidthMap);
  }
  return { canvasMeasure, flushWidthMap };
}

function makeCanvasMeasurer(
  job: MeasureJob,
  canvasMeasure: (value: string) => number,
  flushWidthMap: Map<string, number> | undefined,
) {
  return (value: string) => {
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
}

function commitJobResult(
  job: MeasureJob,
  width: number,
  result: TruncationResult,
  verified: boolean,
  markCompleted = true,
) {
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
}

function setResolutionNeed(job: MeasureJob, needsDOM: boolean, hasMatch: boolean) {
  if (job.lastNeedsDOM === needsDOM && job.lastHasMatch === hasMatch) return;
  job.lastNeedsDOM = needsDOM;
  job.lastHasMatch = hasMatch;
  job.resolutionNeedChanged?.();
}

function jobMatchRanges(job: MeasureJob) {
  return (job.matchRanges ??= findMatchRanges(job.text, job.query));
}

function jobIndexer(job: MeasureJob) {
  return () => (job.indexedText ??= indexTextGraphemes(job.text));
}

function truncationSide(job: MeasureJob, style: StyleSnapshot): TruncationSide {
  return job.mode === "middle"
    ? "middle"
    : endModeSide(job.text, job.startEllipsis ? "rtl" : style.direction);
}

/** The search over Canvas widths for one job; the caller picks the width budget. */
function canvasSearch(job: MeasureJob, computed: CSSStyleDeclaration, style: StyleSnapshot, flush: FlushContext) {
  const { canvasMeasure, flushWidthMap } = getSharedCanvasMeasure(computed, style, flush);
  const measureText = makeCanvasMeasurer(job, canvasMeasure, flushWidthMap);
  const mode = truncationSide(job, style);
  const getIndexed = jobIndexer(job);
  const select = (maxWidth: number) => truncatePrepared({ text: job.text, maxWidth, mode, measureText }, getIndexed);
  return { measureText, select };
}

function commitZeroWidth(job: MeasureJob) {
  job.completedWidth = undefined;
  setResolutionNeed(job, false, false);
  setTruncation(job, fullTextState(job.text));
}

function createProbeConfig(
  job: MeasureJob,
  computed: CSSStyleDeclaration,
  style: StyleSnapshot,
  matchRanges: readonly MatchRange[],
): DomProbeConfig {
  return {
    box: computeProbeBoxWidth(computed),
    element: job.element,
    computed,
    style,
    lang: style.lang,
    originalText: job.text,
    query: job.query,
    fullTextMatches: matchRanges,
    hasHighlights: matchRanges.length > 0,
    isolate: (cut) => needsBdiIsolation({
      mode: job.mode,
      startEllipsis: job.startEllipsis,
      cut,
      sourceLength: job.text.length,
    }),
  };
}

interface PendingVerifyItem {
  item: MeasureWorkItem;
  highlighted: boolean;
  fitBudget: number;
  budget: number;
  refinement: number;
  next: TruncationResult;
  closeCall: boolean;
  measureText: (value: string, cut?: TruncationCut) => number;
  select: (budget: number) => TruncationResult;
  config: DomProbeConfig;
  probe: HTMLElement | null;
  fullProbe: HTMLElement | null;
  pendingFullKey: string | null;
  pendingNextKey: string | null;
}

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
  missing: PendingDomProbe | null;
  probe: HTMLElement | null;
  useVerifiedCache: boolean;
}

/**
 * Attaches each document's root on its own, so a document that takes none (it
 * has no body) fails only its own cells: the read pass skips detached probes.
 */
function attachRoots(roots: Map<Document, HTMLElement>, recordError: (err: unknown) => void) {
  for (const [doc, root] of roots) {
    if (root.isConnected) continue;
    try {
      doc.body.append(root);
    } catch (err) {
      recordError(err);
    }
  }
}

function rootFor(roots: Map<Document, HTMLElement>, doc: Document) {
  let root = roots.get(doc);
  if (!root) {
    root = createInlineMeasurementRoot(doc);
    roots.set(doc, root);
  }
  return root;
}

function flushDomItems(
  items: MeasureWorkItem[],
  useVerifiedCache: boolean,
  recordError: (err: unknown) => void,
): void {
  if (items.length === 0) return;

  const entries: PendingDomItem[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const { job, width, computed, style } = item;
    if (!job.active || width <= 0 || !computed || !style) continue;
    try {
      const matchRanges = jobMatchRanges(job);
      if (!useVerifiedCache) setResolutionNeed(job, true, matchRanges.length > 0);
      entries.push({
        item,
        side: truncationSide(job, style),
        highlighted: !!job.query?.trim(),
        fitBudget: width + CSS_PX_EPSILON,
        config: createProbeConfig(job, computed, style, matchRanges),
        cache: useVerifiedCache ? job.verifiedWidths : job.widths,
        localWidths: new Map(),
        getIndexed: jobIndexer(job),
        missing: null,
        probe: null,
        useVerifiedCache,
      });
    } catch (err) {
      recordError(err);
    }
  }
  if (entries.length === 0) return;

  const roots = new Map<Document, HTMLElement>();

  try {
    // Lockstep rounds: run truncatePrepared against cached widths; all items
    // that miss share one write-all / read-all layout pass per round.
    let active = entries;
    while (active.length > 0) {
      const nextActive: PendingDomItem[] = [];
      for (let i = 0; i < active.length; i++) {
        const entry = active[i]!;
        entry.missing = null;
        // An unknown width reads as infinite, which ends the search in a few
        // steps; its result is dropped and the search reruns with the width.
        // Throwing out of the search instead costs more than its layouts.
        const measureCached = (value: string, cut?: TruncationCut) => {
          if (entry.missing) return Infinity;
          const key = widthCacheKey(value, cut, entry.highlighted);
          const local = entry.localWidths.get(key);
          if (local !== undefined) return local;
          const cached = entry.cache.get(key);
          if (cached !== undefined) {
            entry.localWidths.set(key, cached);
            return cached;
          }
          entry.missing = { value, cut, key };
          return Infinity;
        };
        try {
          const result = truncatePrepared(
            { text: entry.item.job.text, maxWidth: entry.fitBudget, mode: entry.side, measureText: measureCached },
            entry.getIndexed,
          );
          // Set by measureCached, which control flow analysis does not see.
          if (entry.missing as PendingDomProbe | null) {
            nextActive.push(entry);
            continue;
          }
          if (entry.useVerifiedCache) {
            const finalKey = widthCacheKey(result.text, result.cut ?? undefined, entry.highlighted);
            const finalActual = entry.localWidths.get(finalKey) ?? entry.cache.get(finalKey);
            if (finalActual === undefined) {
              entry.missing = { value: result.text, cut: result.cut ?? undefined, key: finalKey };
              nextActive.push(entry);
              continue;
            }
            commitJobResult(entry.item.job, entry.item.width, result, finalActual <= entry.fitBudget);
          } else {
            commitJobResult(entry.item.job, entry.item.width, result, true);
          }
        } catch (err) {
          recordError(err);
        }
      }

      if (nextActive.length === 0) break;

      // Write phase: populate one reusable probe per straggler before any read.
      const toRead: PendingDomItem[] = [];
      for (let i = 0; i < nextActive.length; i++) {
        const entry = nextActive[i]!;
        try {
          const missing = entry.missing!;
          const root = rootFor(roots, entry.item.job.element.ownerDocument);
          if (!entry.probe) {
            entry.probe = createStyledProbe(entry.config);
            root.append(entry.probe);
          }
          populateProbe(entry.probe, entry.config, missing.value, missing.cut);
          toRead.push(entry);
        } catch (err) {
          recordError(err);
        }
      }

      attachRoots(roots, recordError);

      // Read phase: one single layout across all remaining stragglers.
      const surviving: PendingDomItem[] = [];
      for (let i = 0; i < toRead.length; i++) {
        const entry = toRead[i]!;
        if (!entry.probe!.isConnected) continue;
        try {
          const missing = entry.missing!;
          const measured = readProbeWidth(entry.probe!, entry.config.box, entry.config.hasHighlights);
          entry.localWidths.set(missing.key, measured);
          entry.cache.set(missing.key, measured, missing.value.length);
          surviving.push(entry);
        } catch (err) {
          recordError(err);
        }
      }
      active = surviving;
    }
  } finally {
    for (const root of roots.values()) root.remove();
  }
}

function flushBatch(batch: MeasureJob[]): void {
  if (batch.length === 0) return;

  let firstError: unknown;
  let hasError = false;
  const recordError = (err: unknown) => {
    if (!hasError) {
      hasError = true;
      firstError = err;
    }
  };

  const multi = batch.length > 1;
  const flush: FlushContext = {
    dpr: window.devicePixelRatio,
    docLang: undefined,
    langCache: multi ? new Map() : undefined,
    canvasMeasurers: multi ? new Map() : undefined,
    canvasWidths: multi ? new Map() : undefined,
  };

  // Phase 1: layout & computed-style reads only.
  const work: MeasureWorkItem[] = [];
  for (let i = 0; i < batch.length; i++) {
    try {
      const item = readJobLayout(batch[i]!, flush);
      if (item) work.push(item);
    } catch (err) {
      recordError(err);
    }
  }
  if (work.length === 0) {
    if (hasError) throw firstError;
    return;
  }

  // Phase 2a: zero-width, plain Canvas-only, and Canvas selection for verified
  // items (zero DOM writes). Collect items needing DOM verification or exact DOM.
  const domItems: MeasureWorkItem[] = [];
  const pendingVerify: PendingVerifyItem[] = [];

  for (let i = 0; i < work.length; i++) {
    const item = work[i]!;
    const { job, width, computed, style } = item;
    if (!job.active) continue;
    try {
      if (width <= 0 || !computed || !style) {
        commitZeroWidth(job);
        continue;
      }

      if (needsDomMeasurement(style)) {
        domItems.push(item);
        continue;
      }

      const matchRanges = jobMatchRanges(job);
      const hasMatch = matchRanges.length > 0;
      setResolutionNeed(job, false, hasMatch);

      const { measureText, select } = canvasSearch(job, computed, style, flush);
      const fitBudget = width + CSS_PX_EPSILON;
      const next = select(fitBudget);
      if (!job.emojiText && !hasMatch) {
        commitJobResult(job, width, next, false);
        continue;
      }

      const verifyMargin = FIT_MARGIN + matchRanges.length;
      if (next.cut === null && !job.emojiText && measureText(job.text) <= width - verifyMargin) {
        commitJobResult(job, width, next, true);
        continue;
      }

      const closeCall = next.cut !== null && !job.emojiText && measureText(job.text) <= width + verifyMargin;
      pendingVerify.push({
        item,
        highlighted: !!job.query?.trim(),
        fitBudget,
        budget: width,
        refinement: 0,
        next,
        closeCall,
        measureText,
        select,
        config: createProbeConfig(job, computed, style, matchRanges),
        probe: null,
        fullProbe: null,
        pendingFullKey: null,
        pendingNextKey: null,
      });
    } catch (err) {
      recordError(err);
    }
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
        const readyToAdvance: PendingVerifyItem[] = [];
        // Write pass: prepare all uncached probes before any geometry read.
        for (let i = 0; i < active.length; i++) {
          const entry = active[i]!;
          const { job } = entry.item;
          entry.pendingFullKey = null;
          entry.pendingNextKey = null;
          try {
            if (entry.closeCall) {
              const fullKey = widthCacheKey(job.text, undefined, entry.highlighted);
              if (job.verifiedWidths.get(fullKey) === undefined) {
                const root = rootFor(roots, job.element.ownerDocument);
                if (!entry.fullProbe) {
                  entry.fullProbe = createStyledProbe(entry.config);
                  root.append(entry.fullProbe);
                }
                populateProbe(entry.fullProbe, entry.config, job.text, undefined);
                entry.pendingFullKey = fullKey;
              }
            }

            const nextKey = widthCacheKey(entry.next.text, entry.next.cut ?? undefined, entry.highlighted);
            if (job.verifiedWidths.get(nextKey) === undefined) {
              const root = rootFor(roots, job.element.ownerDocument);
              if (!entry.probe) {
                entry.probe = createStyledProbe(entry.config);
                root.append(entry.probe);
              }
              populateProbe(entry.probe, entry.config, entry.next.text, entry.next.cut ?? undefined);
              entry.pendingNextKey = nextKey;
            }

            if (entry.pendingFullKey !== null || entry.pendingNextKey !== null) {
              needsRead.push(entry);
            } else {
              readyToAdvance.push(entry);
            }
          } catch (err) {
            recordError(err);
          }
        }

        if (needsRead.length > 0) {
          attachRoots(roots, recordError);
          // Read pass: one single layout across all pending components.
          for (let i = 0; i < needsRead.length; i++) {
            const entry = needsRead[i]!;
            const { job, width } = entry.item;
            if (!roots.get(job.element.ownerDocument)!.isConnected) {
              // Nothing to verify against: show the Canvas cut, clipped flush.
              commitJobResult(job, width, entry.next, false, false);
              continue;
            }
            try {
              if (entry.pendingFullKey !== null && entry.fullProbe) {
                const fullActual = readProbeWidth(entry.fullProbe, entry.config.box, entry.config.hasHighlights);
                job.verifiedWidths.set(entry.pendingFullKey, fullActual, job.text.length);
              }
              if (entry.pendingNextKey !== null && entry.probe) {
                const actual = readProbeWidth(entry.probe, entry.config.box, entry.config.hasHighlights);
                job.verifiedWidths.set(entry.pendingNextKey, actual, entry.next.text.length);
              }
              readyToAdvance.push(entry);
            } catch (err) {
              recordError(err);
            }
          }
        }

        // Advance pass: evaluate results and queue only stragglers for next round.
        const nextActive: PendingVerifyItem[] = [];
        for (let i = 0; i < readyToAdvance.length; i++) {
          const entry = readyToAdvance[i]!;
          const { job, width } = entry.item;
          try {
            if (entry.closeCall) {
              entry.closeCall = false;
              const fullKey = widthCacheKey(job.text, undefined, entry.highlighted);
              const fullActual = job.verifiedWidths.get(fullKey);
              if (fullActual !== undefined && fullActual > 0 && fullActual <= entry.fitBudget) {
                commitJobResult(job, width, { text: job.text, cut: null, truncated: false }, true);
                continue;
              }
            }

            const nextKey = widthCacheKey(entry.next.text, entry.next.cut ?? undefined, entry.highlighted);
            const actual = job.verifiedWidths.get(nextKey);
            if (entry.next.text === TRUNCATION_MARKER || actual === undefined || actual <= entry.fitBudget) {
              commitJobResult(job, width, entry.next, actual !== undefined && actual <= entry.fitBudget);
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
          } catch (err) {
            recordError(err);
          }
        }
        active = nextActive;
      }
    } finally {
      for (const root of roots.values()) root.remove();
    }

    if (exactFallback.length > 0) {
      flushDomItems(exactFallback, true, recordError);
    }
  }

  // Phase 2c: DOM-primary items batched across all pending components.
  if (domItems.length > 0) {
    flushDomItems(domItems, false, recordError);
  }

  if (hasError) throw firstError;
}

function leadPrePaint(job: MeasureJob) {
  prePaintLeader = job;
  // A new object re-renders the component although nothing it shows changed.
  job.setTruncation((previous) => ({ ...previous }));
}

/**
 * Adds a job to the batch that settles before the current update returns. The
 * first waiting job re-renders itself; React runs that render right after the
 * commit whose layout effects queue the jobs, inside the caller's `flushSync`
 * if there is one, so its layout effect sees every sibling queued.
 */
function schedulePrePaint(job: MeasureJob) {
  prePaintJobs.add(job);
  if (!prePaintLeader) leadPrePaint(job);
}

/** Runs the pre-paint batch when `job` leads it. Called from its layout effect. */
export function flushPrePaint(job: MeasureJob) {
  if (prePaintLeader !== job) return;
  prePaintLeader = null;
  const jobs = Array.from(prePaintJobs);
  prePaintJobs.clear();
  for (let i = 0; i < jobs.length; i++) pendingJobs.delete(jobs[i]!);
  cancelIdleFrame();
  try {
    flushBatch(jobs);
  } catch (err) {
    // Another cell's failure must not unmount the leader's tree.
    queueMicrotask(() => {
      throw err;
    });
  }
}

function clearScheduledFrame() {
  batchScheduled = false;
  batchRafId = 0;
  scheduledRafFn = null;
  scheduledCancelFn = null;
}

function cancelIdleFrame() {
  if (pendingJobs.size > 0 || !batchScheduled) return;
  scheduledCancelFn?.call(window, batchRafId);
  clearScheduledFrame();
}

function flushJobs() {
  clearScheduledFrame();
  if (pendingJobs.size === 0) return;

  const batch = Array.from(pendingJobs);
  pendingJobs.clear();
  flushBatch(batch);
}

/**
 * Measures a newly mounted or updated `mode="middle"` job inside
 * `useLayoutEffect` so truncation commits before first paint. Plain Canvas
 * jobs settle here; DOM-measured and DOM-verified jobs return false and settle
 * together in the pre-paint batch (see `schedulePrePaint`).
 */
export function measureJobImmediate(job: MeasureJob): boolean {
  if (!job.active) return true;
  const flush = getImmediateFlushContext();
  const item = readJobLayout(job, flush);
  if (!item) return true;
  const { width, computed, style } = item;
  if (width <= 0 || !computed || !style) {
    return false;
  }

  const needsDOM = needsDomMeasurement(style);
  const matchRanges = jobMatchRanges(job);
  const hasMatch = matchRanges.length > 0;
  setResolutionNeed(job, needsDOM, hasMatch);

  // The batch settles before anyone sees this commit, so a provisional Canvas
  // cut here would only cost a render and dirty the layout the batch reads.
  if (needsDOM || job.emojiText || hasMatch) {
    schedulePrePaint(job);
    return false;
  }

  const { select } = canvasSearch(job, computed, style, flush);
  commitJobResult(job, width, select(width + CSS_PX_EPSILON), false);
  return true;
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
  prePaintJobs.delete(job);
  cancelIdleFrame();
  if (prePaintLeader === job) {
    prePaintLeader = null;
    const [next] = prePaintJobs;
    if (next) leadPrePaint(next);
  }
}
