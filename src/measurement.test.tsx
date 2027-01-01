import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { createInlineMeasurementRoot } from "inline-measure";
import { CutHighlightedText, findMatchRanges } from "./highlight.js";
import {
  computeProbeBoxWidth,
  createStyledProbe,
  populateProbe,
  readProbeWidth,
  type DomProbeConfig,
} from "./measurement.js";
import { TRUNCATION_MARKER, type TruncationCut } from "./truncation.js";

afterEach(() => vi.restoreAllMocks());

function makeConfig(
  element: HTMLElement,
  originalText: string,
  query?: string,
  isolate?: (cut?: TruncationCut) => boolean,
): DomProbeConfig {
  const computed = getComputedStyle(element);
  const fullTextMatches = findMatchRanges(originalText, query);
  return {
    box: computeProbeBoxWidth(computed),
    element,
    computed,
    lang: element.closest("[lang]")?.getAttribute("lang") ?? element.ownerDocument.documentElement.lang,
    originalText,
    query,
    fullTextMatches,
    hasHighlights: fullTextMatches.length > 0,
    isolate,
  };
}

it("measures disabled optical sizing with a styled probe that preserves it", () => {
  const source = document.createElement("span");
  source.style.fontOpticalSizing = "none";
  document.body.append(source);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return { width: (this.textContent?.length ?? 0) * (this.style.fontOpticalSizing === "none" ? 2 : 1) } as DOMRect;
  });
  const root = createInlineMeasurementRoot(document);
  const config = makeConfig(source, "Draft");
  const probe = createStyledProbe(config);
  root.append(probe);
  document.body.append(root);
  try {
    populateProbe(probe, config, "Draft");
    expect(readProbeWidth(probe, config.box, config.hasHighlights)).toBe(10);
  } finally {
    root.remove();
    source.remove();
  }
});

it("avoids extra getComputedStyle reads when creating styled probes", () => {
  const source = document.createElement("span");
  document.body.append(source);
  const styleSpy = vi.spyOn(window, "getComputedStyle");
  const computed = window.getComputedStyle(source);
  const probe = createStyledProbe({ element: source, computed, lang: "" });
  // Only the read above: the spy sees reads, and the probe adds none.
  expect(styleSpy).toHaveBeenCalledTimes(1);
  expect(probe.tagName).toBe("SPAN");
  source.remove();
});

// Engines shape each text node apart (WebKit visibly), so the probe must hold
// the very nodes the component renders for a cut, or the cut it picks can
// paint wider than it measured.
describe("the DOM probe for a cut", () => {
  const text = "oak-collection-🧑🏽‍🎨-spring-lookbook-2026-final-print-oak.pdf";
  const shape = (parent: Node) => [...parent.childNodes].map((node) => node.nodeType === Node.TEXT_NODE
    ? `text:${node.textContent}`
    : `${(node as HTMLElement).dataset.slot}${(node as HTMLElement).hasAttribute("data-truncate-marker") ? "+marker" : ""}:${node.textContent}`);
  const cases: Array<[string, string, TruncationCut]> = [
    ["a match before the cut", "oak", { prefixEnd: text.indexOf("-spring"), suffixStart: text.indexOf("26-final") }],
    ["a match inside the cut", "lookbook", { prefixEnd: text.indexOf("ing-"), suffixStart: text.indexOf("26-final") }],
    ["a match across the cut", "spring", { prefixEnd: text.indexOf("ing-"), suffixStart: text.indexOf("26-final") }],
    ["no match at all", "walnut", { prefixEnd: text.indexOf("ing-"), suffixStart: text.indexOf("26-final") }],
  ];
  for (const [name, query, cut] of cases) it(`measures the rendered nodes with ${name}`, () => {
    const source = document.createElement("span");
    document.body.append(source);
    const measured: string[][] = [];
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.parentElement && !this.parentElement.closest("[data-rendered]")) measured.push(shape(this));
      return { width: this.textContent?.length ?? 0 } as DOMRect;
    });
    const rendered = document.createElement("span");
    rendered.dataset.rendered = "";
    document.body.append(rendered);
    const reactRoot = createRoot(rendered);
    flushSync(() => reactRoot.render(<CutHighlightedText text={text} cut={cut} query={query} />));
    const root = createInlineMeasurementRoot(document);
    const config = makeConfig(source, text, query);
    const probe = createStyledProbe(config);
    root.append(probe);
    document.body.append(root);
    try {
      populateProbe(probe, config, text.slice(0, cut.prefixEnd) + TRUNCATION_MARKER + text.slice(cut.suffixStart), cut);
      readProbeWidth(probe, config.box, config.hasHighlights);
      expect(measured.at(-1)).toEqual(shape(rendered));
      // Adjacent plain text is one node, as the probe has it without a cut.
      expect(shape(rendered).filter((part, index, all) => part.startsWith("text:") && all[index + 1]?.startsWith("text:"))).toEqual([]);
    } finally {
      root.remove();
      flushSync(() => reactRoot.unmount());
      rendered.remove();
      source.remove();
    }
  });
});

it("measures the uncut full text with the precomputed matches without re-lowercasing", () => {
  const text = "Quarterly-design-review.pdf";
  const source = document.createElement("span");
  document.body.append(source);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 10 } as DOMRect);
  const config = makeConfig(source, text, "design");
  const root = createInlineMeasurementRoot(document);
  const probe = createStyledProbe(config);
  root.append(probe);
  document.body.append(root);
  const native = String.prototype.toLowerCase;
  let textLowercased = 0;
  vi.spyOn(String.prototype, "toLowerCase").mockImplementation(function (this: string) {
    if (String(this) === text) textLowercased += 1;
    return native.call(this);
  });
  try {
    populateProbe(probe, config, text);
    readProbeWidth(probe, config.box, config.hasHighlights);
    expect(textLowercased).toBe(0);
  } finally {
    root.remove();
    source.remove();
  }
});

// Review F3: with the ellipsis first, or a cut that keeps the end, the
// component isolates the visible text in a bdi; the probe measures the same
// structure, so bidi reordering of the leading dots is measured as drawn.
describe("the DOM probe for an isolated cut", () => {
  const text = "Lomboc boat bookcase";
  const cut: TruncationCut = { prefixEnd: 0, suffixStart: 3 };
  const tree = (node: Node): string => node.nodeType === Node.TEXT_NODE
    ? `"${node.textContent}"`
    : `${(node as Element).tagName.toLowerCase()}(${[...node.childNodes].map(tree).join(",")})`;

  for (const [name, isolate] of [["isolated", true], ["not isolated", false]] as const) it(`draws the candidate ${name} as the component does`, () => {
    const source = document.createElement("span");
    document.body.append(source);
    const probes: string[] = [];
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      probes.push([...this.childNodes].map(tree).join(","));
      return { width: this.textContent?.length ?? 0 } as DOMRect;
    });
    const rendered = document.createElement("span");
    document.body.append(rendered);
    const reactRoot = createRoot(rendered);
    const content = <CutHighlightedText text={text} cut={cut} query="mb" />;
    flushSync(() => reactRoot.render(isolate ? <bdi>{content}</bdi> : content));
    const root = createInlineMeasurementRoot(document);
    const config = makeConfig(source, text, "mb", () => isolate);
    const probe = createStyledProbe(config);
    root.append(probe);
    document.body.append(root);
    try {
      populateProbe(probe, config, TRUNCATION_MARKER + text.slice(cut.suffixStart), cut);
      readProbeWidth(probe, config.box, config.hasHighlights);
      expect(probes.at(-1)).toBe([...rendered.childNodes].map(tree).join(","));
      expect(probes.at(-1)!.startsWith("bdi(")).toBe(isolate);
    } finally {
      root.remove();
      flushSync(() => reactRoot.unmount());
      rendered.remove();
      source.remove();
    }
  });
});
