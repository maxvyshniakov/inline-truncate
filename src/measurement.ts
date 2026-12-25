import {
  createCanvasTextMeasurer,
  parseCssPixelValue,
} from "inline-measure";
import { NON_ASCII } from "./graphemes.js";
import {
  createHighlightNodes,
  cutHighlightRuns,
  highlightedTextParts,
  type MatchRange,
} from "./highlight.js";
import type { TruncationCut } from "./truncation.js";

const EMOJI_PATTERN = /[\p{Extended_Pictographic}\p{Regional_Indicator}\uFE0F\u20E3]/u;

export function hasEmoji(value: string) {
  return NON_ASCII.test(value) && EMOJI_PATTERN.test(value);
}

function nonDefault(value: string, defaultValue = "normal") {
  return !!value && value !== defaultValue;
}

export interface StyleSnapshot {
  font: string;
  fontFamily: string;
  fontSize: string;
  fontWeight: string;
  fontStyle: string;
  fontKerning: string;
  fontStretch: string;
  fontVariantCaps: string;
  letterSpacing: string;
  fontFeatureSettings: string;
  fontVariationSettings: string;
  fontVariantNumeric: string;
  fontOpticalSizing: string;
  wordSpacing: string;
  textTransform: string;
  direction: string;
  lang: string;
  dpr: number;
}

export function needsDomMeasurement(style: Pick<
  StyleSnapshot,
  | "fontVariantNumeric"
  | "fontFeatureSettings"
  | "fontVariationSettings"
  | "fontOpticalSizing"
  | "wordSpacing"
  | "textTransform"
>): boolean {
  return nonDefault(style.fontVariantNumeric)
    || nonDefault(style.fontFeatureSettings)
    || nonDefault(style.fontVariationSettings)
    || nonDefault(style.fontOpticalSizing, "auto")
    || (nonDefault(style.wordSpacing) && style.wordSpacing !== "0px")
    || nonDefault(style.textTransform, "none");
}

export function createCanvasMeasurerFromStyle(
  computed: CSSStyleDeclaration,
  style?: Pick<
    StyleSnapshot,
    | "font"
    | "fontStyle"
    | "fontWeight"
    | "fontStretch"
    | "fontSize"
    | "fontFamily"
    | "fontKerning"
    | "fontVariantCaps"
    | "letterSpacing"
  >,
): (value: string) => number {
  const font = style ? style.font : computed.font;
  const fontKerning = style ? style.fontKerning : computed.fontKerning;
  const fontStretch = style ? style.fontStretch : computed.fontStretch;
  const fontVariantCaps = style ? style.fontVariantCaps : computed.fontVariantCaps;
  const letterSpacing = style ? style.letterSpacing : computed.letterSpacing;

  // Passing a font string directly when extra Canvas text properties are at
  // their defaults avoids per-call live CSSStyleDeclaration reads in Inline Measure.
  if (
    font
    && (!fontKerning || fontKerning === "auto")
    && (!fontStretch || fontStretch === "normal" || fontStretch === "100%")
    && (!fontVariantCaps || fontVariantCaps === "normal")
    && (!letterSpacing || letterSpacing === "normal" || letterSpacing === "0px")
  ) {
    return createCanvasTextMeasurer(font);
  }

  if (style) {
    return createCanvasTextMeasurer({
      font,
      fontStyle: style.fontStyle,
      fontVariant: computed.fontVariant,
      fontWeight: style.fontWeight,
      fontStretch,
      fontSize: style.fontSize,
      fontFamily: style.fontFamily,
      fontKerning,
      fontVariantCaps,
      letterSpacing,
    } as CSSStyleDeclaration);
  }

  return createCanvasTextMeasurer(computed);
}

const PROBE_STYLE_PROPERTIES = [
  "font",
  "fontFamily",
  "fontFeatureSettings",
  "fontKerning",
  "fontOpticalSizing",
  "fontSize",
  "fontStretch",
  "fontStyle",
  "fontVariant",
  "fontVariantCaps",
  "fontVariantNumeric",
  "fontVariationSettings",
  "fontWeight",
  "lineHeight",
  "letterSpacing",
  "wordSpacing",
  "textTransform",
  "paddingLeft",
  "paddingRight",
  "borderLeftWidth",
  "borderRightWidth",
  "borderLeftStyle",
  "borderRightStyle",
  "borderLeftColor",
  "borderRightColor",
  "columnGap",
  "gap",
] as const satisfies ReadonlyArray<keyof CSSStyleDeclaration>;

export interface DomProbeConfig {
  box: number;
  element: HTMLElement;
  computed: CSSStyleDeclaration;
  style?: StyleSnapshot;
  lang: string;
  originalText: string;
  query?: string;
  fullTextMatches: readonly MatchRange[];
  hasHighlights: boolean;
  isolate?: (cut?: TruncationCut) => boolean;
}

export function computeProbeBoxWidth(computed: CSSStyleDeclaration): number {
  return parseCssPixelValue(computed.paddingLeft)
    + parseCssPixelValue(computed.paddingRight)
    + parseCssPixelValue(computed.borderLeftWidth)
    + parseCssPixelValue(computed.borderRightWidth);
}

/**
 * Creates a styled measurement span from an already-read `CSSStyleDeclaration`
 * so batched DOM measurement never re-triggers `getComputedStyle`.
 */
export function createStyledProbe(config: Pick<DomProbeConfig, "element" | "computed" | "style" | "lang">): HTMLElement {
  const { element, computed, style: snap, lang } = config;
  const probe = element.ownerDocument.createElement("span");
  const target = probe.style;
  target.width = "max-content";
  target.minWidth = "0";
  target.maxWidth = "none";
  target.display = "inline-block";
  target.boxSizing = "border-box";
  target.whiteSpace = "pre";
  for (let i = 0; i < PROBE_STYLE_PROPERTIES.length; i += 1) {
    const prop = PROBE_STYLE_PROPERTIES[i]!;
    target[prop as never] = computed[prop] as never;
  }
  if (snap) {
    target.wordSpacing = snap.wordSpacing;
    target.fontOpticalSizing = snap.fontOpticalSizing;
    target.direction = snap.direction;
  } else {
    target.wordSpacing = computed.wordSpacing;
    target.fontOpticalSizing = computed.fontOpticalSizing;
    target.direction = computed.direction;
  }
  probe.lang = lang;
  return probe;
}

/** Populates `probe` with the exact DOM nodes the component renders for `(value, cut)`. */
export function populateProbe(
  probe: HTMLElement,
  config: Pick<DomProbeConfig, "element" | "originalText" | "query" | "fullTextMatches" | "hasHighlights" | "isolate">,
  value: string,
  cut?: TruncationCut,
): void {
  const doc = config.element.ownerDocument;
  let target: HTMLElement = probe;
  if (config.isolate?.(cut)) {
    target = doc.createElement("bdi");
    probe.replaceChildren(target);
  }
  if (!config.hasHighlights) {
    target.textContent = value;
  } else {
    const parts = cut
      ? cutHighlightRuns(config.originalText, config.query, cut, config.fullTextMatches)
      : highlightedTextParts(value, config.query, value === config.originalText ? config.fullTextMatches : undefined);
    target.replaceChildren(...createHighlightNodes(doc, parts));
  }
}

/** Reads the measured content width of a populated, attached `probe`. */
export function readProbeWidth(probe: HTMLElement, box: number, hasHighlights: boolean): number {
  const contentWidth = Math.max(0, probe.getBoundingClientRect().width - box);
  if (!hasHighlights) return contentWidth;
  // Inline positioned spans can extend the text range beyond the intrinsic
  // advance width of its containing box. Match the painted range oracle.
  const range = probe.ownerDocument.createRange();
  range.selectNodeContents(probe);
  return Math.max(contentWidth, range.getBoundingClientRect().width);
}
