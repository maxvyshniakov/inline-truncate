import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { TextTruncate } from "./index";
import { resetMeasuredLayoutGlobals, stubMeasuredLayout } from "./__tests__/measured-layout";

afterEach(() => {
  cleanup();
  resetMeasuredLayoutGlobals();
  vi.restoreAllMocks();
});

// Frames run only when the test says, so the render between a prop change
// and the next measurement can be inspected.
const queuedFrames = (width: number) =>
  stubMeasuredLayout(width, { characterWidth: 1, queuedFrames: true, stubFonts: false }).flush;

const highlights = (root: Element) =>
  [...root.querySelectorAll('[data-truncate-visible] [data-slot="highlighted-match"]')].map((node) =>
    node.hasAttribute("data-truncate-marker") ? `{${node.textContent}}` : node.textContent);

describe("the frame between a text change and its measurement", () => {
  const before = "Quarterly-design-review.pdf";
  const after = "Quarterly-design-review-v2.pdf";

  it("does not match text that exists only where the shown ends join", () => {
    const flush = queuedFrames(10);
    const { container, rerender } = render(<TextTruncate mode="middle" text={before} query="a...." />);
    flush();
    expect(highlights(container)).toEqual([]);
    rerender(<TextTruncate mode="middle" text={after} query="a...." />);
    expect(highlights(container)).toEqual([]);
  });

  it("keeps the shown cut's highlighted marker", () => {
    const flush = queuedFrames(10);
    const { container, rerender } = render(<TextTruncate mode="middle" text={before} query="design" />);
    flush();
    expect(highlights(container)).toEqual(["{...}"]);
    rerender(<TextTruncate mode="middle" text={after} query="design" />);
    expect(highlights(container)).toEqual(["{...}"]);
    flush();
    expect(highlights(container)).toEqual(["{...}"]);
  });
});

// Highlighted Canvas text is verified in the DOM, and a DOM width can change
// with the device pixel ratio without a resize, as emoji widths do.
describe("the device pixel ratio", () => {
  function resolution() {
    let ratio = 1;
    vi.spyOn(window, "devicePixelRatio", "get").mockImplementation(() => ratio);
    const queries: { media: string; listeners: Set<() => void> }[] = [];
    const match = vi.spyOn(window, "matchMedia").mockImplementation((media) => {
      const query = { media, listeners: new Set<() => void>() };
      queries.push(query);
      return {
        media, matches: true,
        addEventListener: (_type: string, listener: () => void) => query.listeners.add(listener),
        removeEventListener: (_type: string, listener: () => void) => query.listeners.delete(listener),
      } as unknown as MediaQueryList;
    });
    const live = () => queries.filter((query) => query.listeners.size > 0);
    return { match, live, change: (next: number) => { ratio = next; act(() => { for (const query of live()) for (const listener of query.listeners) listener(); }); } };
  }

  it("remeasures highlighted plain text when it changes, and stops listening without a match", () => {
    const flush = queuedFrames(16);
    const reads = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return { width: this.textContent?.length ?? 0, height: 16 } as DOMRect;
    });
    const dpr = resolution();
    const text = "plain-spring-long-file-name.pdf";
    const { rerender } = render(<TextTruncate mode="middle" text={text} query="spring" />);
    flush();
    expect(dpr.live()).toHaveLength(1);
    reads.mockClear();
    dpr.change(2);
    flush();
    expect(reads).toHaveBeenCalled();
    expect(dpr.live().map((query) => query.media).join()).toContain("2dppx");
    rerender(<TextTruncate mode="middle" text={text} query="walnut" />);
    flush();
    expect(dpr.live()).toHaveLength(0);
  });

  it("starts listening when a new query or a new text brings a match", () => {
    const flush = queuedFrames(16);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return { width: this.textContent?.length ?? 0, height: 16 } as DOMRect;
    });
    const dpr = resolution();
    const { rerender } = render(<TextTruncate mode="middle" text="plain-long-file-name.pdf" query="spring" />);
    flush();
    expect(dpr.live()).toHaveLength(0);
    rerender(<TextTruncate mode="middle" text="plain-spring-long-file-name.pdf" query="spring" />);
    flush();
    expect(dpr.live()).toHaveLength(1);
    rerender(<TextTruncate mode="middle" text="plain-spring-long-file-name.pdf" query="walnut" />);
    flush();
    expect(dpr.live()).toHaveLength(0);
    rerender(<TextTruncate mode="middle" text="plain-spring-long-file-name.pdf" query="long" />);
    flush();
    expect(dpr.live()).toHaveLength(1);
  });

  it("remeasures plain text measured in the DOM (a style Canvas cannot express)", () => {
    const layout = stubMeasuredLayout(16, { characterWidth: 1, queuedFrames: true, stubFonts: false });
    const reads = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return { width: this.textContent?.length ?? 0, height: 16 } as DOMRect;
    });
    const dpr = resolution();
    const { container } = render(<TextTruncate mode="middle" text="plain-long-file-name.pdf" />);
    const root = container.querySelector<HTMLElement>("[data-truncate]")!;
    root.style.fontOpticalSizing = "none";
    layout.deliverResize(root);
    layout.flush();
    expect(dpr.live()).toHaveLength(1);
    reads.mockClear();
    dpr.change(2);
    layout.flush();
    expect(reads).toHaveBeenCalled();
  });

  it("shares one resolution listener and reuses cached matches across 50 highlighted instances", () => {
    const COUNT = 50;
    const PREFIX = "plain-spring-long-file-name-";
    const flush = queuedFrames(16);
    const dpr = resolution();
    const reads = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return { width: (this.textContent?.length ?? 0) * window.devicePixelRatio, height: 16 } as DOMRect;
    });
    const nativeToLowerCase = String.prototype.toLowerCase;
    let textLowercased = 0;
    vi.spyOn(String.prototype, "toLowerCase").mockImplementation(function (this: string) {
      if (String(this).startsWith(PREFIX)) textLowercased += 1;
      return nativeToLowerCase.call(this);
    });
    const items = Array.from({ length: COUNT }, (_, i) => `${PREFIX}${i}.pdf`);

    const { container, rerender, unmount } = render(
      <>
        {items.map((item) => (
          <TextTruncate key={item} mode="middle" text={item} query="spring" />
        ))}
      </>,
    );
    // On mount, each item scans once in HighlightedMatchText (50), once in
    // immediate Canvas measurement (50, cached on job.matchRanges), and once
    // in the immediate CutHighlightedText commit (50).
    expect(textLowercased).toBe(COUNT * 3);
    // All 50 matching instances share a single matchMedia query and a single listener.
    expect(dpr.match).toHaveBeenCalledTimes(1);
    expect(dpr.live()).toHaveLength(1);
    expect(dpr.live()[0].listeners.size).toBe(1);
    expect(dpr.live()[0].media).toContain("1dppx");

    textLowercased = 0;
    flush();
    // Batched DOM verification reuses cached matchRanges (0 measurement scans)
    // and only CutHighlightedText re-renders when verified flips true (50).
    expect(textLowercased).toBe(COUNT);

    const visibleLengths = () =>
      [...container.querySelectorAll("[data-truncate-visible]")].map((node) => node.textContent?.length ?? 0);
    const lengthsAt1x = visibleLengths();
    expect(lengthsAt1x).toHaveLength(COUNT);

    // DPR change notifies all 50 instances, rebinds once to 2dppx, shortens every
    // visible cut, and reuses cached match ranges during measurement (only
    // CutHighlightedText re-renders scan the updated cuts: 50 instead of 100).
    reads.mockClear();
    textLowercased = 0;
    dpr.change(2);
    flush();
    expect(reads.mock.calls.length).toBeGreaterThanOrEqual(COUNT);
    const lengthsAt2x = visibleLengths();
    expect(lengthsAt2x).toHaveLength(COUNT);
    for (let i = 0; i < COUNT; i++) {
      expect(lengthsAt2x[i]).toBeLessThan(lengthsAt1x[i]);
    }
    expect(dpr.match).toHaveBeenCalledTimes(2);
    expect(dpr.live()).toHaveLength(1);
    expect(dpr.live()[0].listeners.size).toBe(1);
    expect(dpr.live()[0].media).toContain("2dppx");
    expect(textLowercased).toBe(COUNT);

    // Unmounting 49 of 50 keeps the shared listener alive.
    rerender(<TextTruncate key={items[0]} mode="middle" text={items[0]} query="spring" />);
    expect(dpr.live()).toHaveLength(1);
    expect(dpr.live()[0].listeners.size).toBe(1);

    // Unmounting the last instance removes the shared listener cleanly (0 leaks).
    unmount();
    expect(dpr.live()).toHaveLength(0);
  });

  it("drops the resolution listener when an instance collapses to zero width", () => {
    let width = 16;
    globalThis.ResizeObserver = class { observe() {} disconnect() {} } as unknown as typeof ResizeObserver;
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => { frames.push(callback); return frames.length; });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => width);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      font: "", measureText: (value: string) => ({ width: value.length }),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return { width: this.hasAttribute("data-truncate") ? width : (this.textContent?.length ?? 0), height: 16 } as DOMRect;
    });
    const flush = () => act(() => { while (frames.length) frames.shift()!(0); });
    const dpr = resolution();
    const text = "plain-spring-long-file-name.pdf";

    const { rerender } = render(<TextTruncate mode="middle" text={text} query="spring" />);
    flush();
    expect(dpr.live()).toHaveLength(1);

    width = 0;
    rerender(<TextTruncate mode="middle" text={text} query="walnut" />);
    flush();
    expect(dpr.live()).toHaveLength(0);
  });

  it("routes resolution subscription and DPR reads through element.ownerDocument.defaultView", () => {
    const flush = queuedFrames(16);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return { width: this.textContent?.length ?? 0, height: 16 } as DOMRect;
    });
    const globalMatch = vi.spyOn(window, "matchMedia");
    const viewQueries: { media: string; listeners: Set<() => void> }[] = [];
    const viewMatch = vi.fn((media: string) => {
      const query = { media, listeners: new Set<() => void>() };
      viewQueries.push(query);
      return {
        media,
        matches: true,
        addEventListener: (_type: string, listener: () => void) => query.listeners.add(listener),
        removeEventListener: (_type: string, listener: () => void) => query.listeners.delete(listener),
      } as unknown as MediaQueryList;
    });
    const fakeView = Object.create(window, {
      devicePixelRatio: { get: () => 3 },
      matchMedia: { value: viewMatch },
    }) as Window & typeof globalThis;
    vi.spyOn(document, "defaultView", "get").mockReturnValue(fakeView);

    const { unmount } = render(<TextTruncate mode="middle" text="plain-spring-long-file-name.pdf" query="spring" />);
    flush();

    expect(globalMatch).not.toHaveBeenCalled();
    expect(viewMatch).toHaveBeenCalledTimes(1);
    expect(viewQueries[0].media).toBe("(resolution: 3dppx)");

    unmount();
    expect(viewQueries[0].listeners.size).toBe(0);
  });
});

describe("the truncated state", () => {
  for (const [name, measured, css] of [
    ["the CSS strategy", { strategy: "measure" as const, mode: "middle" as const }, { strategy: "css" as const, mode: "middle" as const }],
    ["mode under strategy auto", { mode: "middle" as const }, { mode: "end" as const }],
  ] as const) it(`drops a previous cut when ${name} took over in between`, () => {
    const flush = queuedFrames(40);
    const longer = "a-much-longer-file-name-than-fits-the-cell.pdf";
    const { container, rerender } = render(<TextTruncate {...measured} text={longer} />);
    flush();
    const root = container.querySelector<HTMLElement>("[data-truncate]")!;
    expect(root.dataset.truncateState).toBe("truncated");
    rerender(<TextTruncate {...css} text="short.pdf" />);
    flush();
    rerender(<TextTruncate {...measured} text="short.pdf" />);
    expect(root.dataset.truncateState).toBeUndefined();
    expect(root.querySelector("[data-truncate-full-text]")).toBeNull();
    expect(root.textContent).toBe("short.pdf");
  });

  it("keeps the held cut when resuming measurement for the same text (middle -> end -> middle)", () => {
    const flush = queuedFrames(20);
    const longer = "a-much-longer-file-name-than-fits-the-cell.pdf";
    const { container, rerender } = render(<TextTruncate mode="middle" text={longer} />);
    flush();
    const root = container.querySelector<HTMLElement>("[data-truncate]")!;
    const cutText = root.querySelector("[data-truncate-visible]")!.textContent;
    expect(root.dataset.truncateState).toBe("truncated");
    expect(cutText).toContain("...");

    // Switch to CSS end mode and back to measured middle mode with the same text.
    rerender(<TextTruncate mode="end" text={longer} />);
    expect(root.dataset.truncateStrategy).toBe("css");
    rerender(<TextTruncate mode="middle" text={longer} />);
    // Before the next measurement frame runs, the held cut stays up instead of
    // flashing clipped full text without an ellipsis.
    expect(root.dataset.truncateState).toBe("truncated");
    expect(root.querySelector("[data-truncate-visible]")!.textContent).toBe(cutText);
    flush();
    expect(root.dataset.truncateState).toBe("truncated");
    expect(root.querySelector("[data-truncate-visible]")!.textContent).toBe(cutText);
  });

  it("does not trigger an extra state update when query changes without changing the cut", () => {
    const flush = queuedFrames(20);
    const longer = "a-much-longer-file-name-than-fits-the-cell.pdf";
    let renders = 0;
    const { rerender } = render(
      <React.Profiler id="tt" onRender={() => { renders += 1; }}>
        <TextTruncate mode="middle" text={longer} query="zzz1" />
      </React.Profiler>,
    );
    flush();
    renders = 0;
    // Both queries have zero matches and produce the exact same Canvas-only cut.
    rerender(
      <React.Profiler id="tt" onRender={() => { renders += 1; }}>
        <TextTruncate mode="middle" text={longer} query="zzz2" />
      </React.Profiler>,
    );
    expect(renders).toBe(1);
    flush();
    // Same cut & verified state: setTruncation bails out with no extra render.
    expect(renders).toBe(1);
  });

  it("is not claimed for a result that fit while a new text waits for its measurement", () => {
    const flush = queuedFrames(40);
    const { container, rerender } = render(<TextTruncate mode="end" strategy="measure" text="short.pdf" />);
    flush();
    const root = container.querySelector<HTMLElement>("[data-truncate]")!;
    expect(root.dataset.truncateState).toBeUndefined();
    const longer = "a-much-longer-file-name-than-fits-the-cell.pdf";
    rerender(<TextTruncate mode="end" strategy="measure" text={longer} />);
    expect(root.dataset.truncateState).toBeUndefined();
    expect(root.querySelector("[data-truncate-full-text]")).toBeNull();
    expect(root.textContent).toBe(longer);
    flush();
    expect(root.dataset.truncateState).toBe("truncated");
  });

  it("is not claimed after switching from the CSS strategy to measuring a new text", () => {
    const flush = queuedFrames(40);
    const { container, rerender } = render(<TextTruncate mode="end" strategy="css" text="short.pdf" />);
    flush();
    const longer = "a-much-longer-file-name-than-fits-the-cell.pdf";
    rerender(<TextTruncate mode="end" strategy="measure" text={longer} />);
    const root = container.querySelector<HTMLElement>("[data-truncate]")!;
    expect(root.dataset.truncateState).toBeUndefined();
    expect(root.querySelector("[data-truncate-full-text]")).toBeNull();
    flush();
    expect(root.dataset.truncateState).toBe("truncated");
  });
});

describe("highlight spans of a cut", () => {
  it("are recreated when a same-length text keeps the cut and the visible string", () => {
    // A match starting inside the cut straddles into the suffix: the visible
    // string and the cut are the same, the suffix's highlight is not.
    const flush = queuedFrames(19);
    const { container, rerender } = render(<TextTruncate mode="middle" text="prefix--xxxxababab.pdf" query="abab" />);
    flush();
    const visible = () => container.querySelector("[data-truncate-visible]")!;
    const spans = () => [...visible().querySelectorAll('[data-slot="highlighted-match"]')];
    const before = { text: visible().textContent, spans: spans() };
    expect(before.text).toBe("prefix--...abab.pdf");
    rerender(<TextTruncate mode="middle" text="prefix--ababxxabab.pdf" query="abab" />);
    flush();
    expect(visible().textContent).toBe(before.text);
    expect(spans().length).toBeGreaterThan(0);
    for (const span of spans()) expect(before.spans).not.toContain(span);
  });

  // Positioned inline spans can keep stale shaping when React reuses them, so
  // a different cut or source recreates them even if the visible string is
  // the same.
  it("are recreated when a new text keeps the same visible string", () => {
    const flush = queuedFrames(10);
    const { container, rerender } = render(<TextTruncate mode="middle" text="Quarterly-design-review.pdf" query="design" />);
    flush();
    const shown = () => container.querySelector("[data-truncate-visible]")!.textContent;
    const marker = () => container.querySelector("[data-truncate-marker]");
    const before = { text: shown(), node: marker() };
    expect(before.node).not.toBeNull();
    rerender(<TextTruncate mode="middle" text="Quarterly-design-reviews.pdf" query="design" />);
    flush();
    expect(shown()).toBe(before.text);
    expect(marker()).not.toBeNull();
    expect(marker()).not.toBe(before.node);
  });
});

describe("first-paint truncation on mount in middle mode", () => {
  const fileName = "Quarterly-design-review.pdf";

  it("truncates before the first requestAnimationFrame when mounted into a sized container", () => {
    const layout = stubMeasuredLayout(100, { queuedFrames: true, stubRect: true, stubFonts: false });
    const { container } = render(<TextTruncate mode="middle" text={fileName} />);
    const root = container.querySelector<HTMLElement>("[data-truncate]")!;

    expect(root.dataset.truncateState).toBe("truncated");
    expect(root.querySelector("[data-truncate-visible]")?.textContent).toBe("Qua....pdf");
    expect(root.querySelector("[data-truncate-full-text]")?.textContent).toBe(fileName);
    expect(layout.requestAnimationFrame).not.toHaveBeenCalled();
  });

  it("commits a Canvas-selected middle cut before RAF for highlighted text, then verifies in DOM on RAF", () => {
    const layout = stubMeasuredLayout(100, { queuedFrames: true, stubRect: true, stubFonts: false });
    const reads = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
    reads.mockClear();

    const { container } = render(<TextTruncate mode="middle" text={fileName} query="design" />);
    const root = container.querySelector<HTMLElement>("[data-truncate]")!;

    // Already middle-truncated with highlighted marker before RAF, clipping flush
    // until batched DOM verification runs (zero DOM probe reads during mount).
    expect(root.dataset.truncateState).toBe("truncated");
    expect(root.querySelector("[data-truncate-visible]")?.textContent).toBe("Qua....pdf");
    expect(highlights(container)).toEqual(["{...}"]);
    expect(root.className).toContain("overflow-hidden");
    expect(root.className).not.toContain("overflow-visible");
    expect(reads).not.toHaveBeenCalled();
    expect(layout.requestAnimationFrame).toHaveBeenCalledTimes(1);

    // Batched RAF runs DOM verification and enables paint-clip.
    layout.flush();
    expect(reads).toHaveBeenCalled();
    expect(root.className).toContain("overflow-visible");
  });

  it("batches 30 freshly mounted middle-mode instances before RAF with shared Canvas caching", async () => {
    const layout = stubMeasuredLayout(100, { queuedFrames: true, stubRect: true, stubFonts: false });
    const measureText = vi.fn((value: string) => ({ width: value.length * 10 }));
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      font: "",
      measureText,
    } as unknown as CanvasRenderingContext2D);
    const reads = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
    reads.mockClear();

    // Measure 1 instance to establish the single-text Canvas call count, then
    // flush the microtask that clears the per-commit FlushContext.
    const single = render(<TextTruncate mode="middle" text={fileName} />);
    const singleCalls = measureText.mock.calls.length;
    expect(singleCalls).toBeGreaterThan(0);
    single.unmount();
    await Promise.resolve();
    measureText.mockClear();

    const { container } = render(
      <>
        {Array.from({ length: 30 }, (_, i) => (
          <TextTruncate key={i} mode="middle" text={fileName} />
        ))}
      </>,
    );

    const roots = [...container.querySelectorAll<HTMLElement>("[data-truncate]")];
    expect(roots).toHaveLength(30);
    for (const root of roots) {
      expect(root.dataset.truncateState).toBe("truncated");
      expect(root.querySelector("[data-truncate-visible]")?.textContent).toBe("Qua....pdf");
    }
    expect(measureText).toHaveBeenCalledTimes(singleCalls);
    expect(layout.requestAnimationFrame).not.toHaveBeenCalled();
    expect(reads).not.toHaveBeenCalled();
  });

  it("measures immediately when resuming middle mode without a held cut", () => {
    const layout = stubMeasuredLayout(400, { queuedFrames: true, stubRect: true, stubFonts: false });
    const { container, rerender } = render(<TextTruncate mode="middle" strategy="measure" text={fileName} />);
    const root = container.querySelector<HTMLElement>("[data-truncate]")!;
    expect(root.dataset.truncateState).toBeUndefined();

    // Switch to CSS, shrink the container, and resume measure: because the
    // previous measurement fit (cut === null), there is no held cut to show,
    // so resuming must truncate immediately before any RAF.
    rerender(<TextTruncate mode="middle" strategy="css" text={fileName} />);
    layout.setWidth(100);
    rerender(<TextTruncate mode="middle" strategy="measure" text={fileName} />);

    expect(root.dataset.truncateState).toBe("truncated");
    expect(root.querySelector("[data-truncate-visible]")?.textContent).toBe("Qua....pdf");
    expect(layout.requestAnimationFrame).not.toHaveBeenCalled();
  });

  it("measures immediately when text changes on a mounted middle-mode instance", () => {
    const layout = stubMeasuredLayout(100, { queuedFrames: true, stubRect: true, stubFonts: false });
    const { container, rerender } = render(<TextTruncate mode="middle" text="short.pdf" />);
    const root = container.querySelector<HTMLElement>("[data-truncate]")!;
    expect(root.dataset.truncateState).toBeUndefined();

    rerender(<TextTruncate mode="middle" text={fileName} />);
    expect(root.dataset.truncateState).toBe("truncated");
    expect(root.querySelector("[data-truncate-visible]")?.textContent).toBe("Qua....pdf");
    expect(layout.requestAnimationFrame).not.toHaveBeenCalled();
  });

  it("falls back to scheduled measurement when mounted at zero width and truncates once sized", () => {
    const layout = stubMeasuredLayout(0, { queuedFrames: true, stubFonts: false });
    const { container } = render(<TextTruncate mode="middle" text={fileName} />);
    const root = container.querySelector<HTMLElement>("[data-truncate]")!;

    expect(root.dataset.truncateState).toBeUndefined();
    expect(root.textContent).toBe(fileName);
    expect(layout.requestAnimationFrame).toHaveBeenCalledTimes(1);

    layout.setWidth(100);
    layout.flush();
    expect(root.dataset.truncateState).toBe("truncated");
    expect(root.querySelector("[data-truncate-visible]")?.textContent).toBe("Qua....pdf");
  });
});

describe("subpixel fit boundaries", () => {
  function mockComputedBox(
    root: HTMLElement,
    box: {
      width: string;
      boxSizing?: string;
      paddingLeft?: string;
      paddingRight?: string;
      borderLeftWidth?: string;
      borderRightWidth?: string;
    },
  ) {
    const nativeGetComputedStyle = window.getComputedStyle.bind(window);
    return vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
      const style = nativeGetComputedStyle(el, pseudo);
      if (el !== root) return style;
      return new Proxy(style, {
        get(target, prop, receiver) {
          if (prop === "width") return box.width;
          if (prop === "boxSizing" && box.boxSizing !== undefined) return box.boxSizing;
          if (prop === "paddingLeft" && box.paddingLeft !== undefined) return box.paddingLeft;
          if (prop === "paddingRight" && box.paddingRight !== undefined) return box.paddingRight;
          if (prop === "borderLeftWidth" && box.borderLeftWidth !== undefined) return box.borderLeftWidth;
          if (prop === "borderRightWidth" && box.borderRightWidth !== undefined) return box.borderRightWidth;
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    });
  }

  it("resolves exact subpixel width from computedStyle.width with no second commit after ResizeObserver delivery", () => {
    const layout = stubMeasuredLayout(43, { queuedFrames: true, stubFonts: false });
    const measureText = vi.fn((value: string) => ({ width: value === "Sofas" ? 42.96 : value.length * 8 }));
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      font: "",
      measureText,
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute("data-truncate")) return { width: 43, height: 24 } as DOMRect;
      return { width: this.textContent === "Sofas" ? 43.21875 : (this.textContent?.length ?? 0) * 8, height: 24 } as DOMRect;
    });

    let commits = 0;
    const { container } = render(
      <React.Profiler id="subpixel-ro" onRender={() => { commits += 1; }}>
        <TextTruncate mode="end" ellipsis="start" text="Sofas" query="of" />
      </React.Profiler>,
    );
    const root = container.querySelector<HTMLElement>("[data-truncate]")!;
    mockComputedBox(root, { width: "43.21875px" });

    layout.flush();
    expect(root.dataset.truncateState).toBeUndefined();
    expect(root.textContent).toBe("Sofas");
    expect(root.className).toContain("overflow-visible");

    const commitsAfterInitial = commits;
    const canvasCallsAfterInitial = measureText.mock.calls.length;

    // A follow-up ResizeObserver delivery at the same fractional width must
    // neither re-measure nor trigger a second React commit, and must not leave
    // an inline overflow:hidden clip behind.
    layout.deliverResize(root);
    layout.flush();

    expect(commits).toBe(commitsAfterInitial);
    expect(measureText).toHaveBeenCalledTimes(canvasCallsAfterInitial);
    expect(root.style.overflow).toBe("");
    expect(root.dataset.truncateState).toBeUndefined();
    expect(root.className).toContain("overflow-visible");
  });

  it("re-reads live computedStyle.width on end-mode query change in max-content without ResizeObserver", () => {
    const layout = stubMeasuredLayout(177, { queuedFrames: true, stubFonts: false });
    const full = "Lomboc boat bookcase";
    let boxWidth = 177.265625;
    let probeWidth = 177.265625;

    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      font: "",
      measureText: (value: string) => ({ width: value === full ? 177.4140625 : value.length * 8 }),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute("data-truncate")) return { width: boxWidth, height: 24 } as DOMRect;
      return { width: this.textContent === full ? probeWidth : (this.textContent?.length ?? 0) * 8, height: 24 } as DOMRect;
    });

    const { container, rerender } = render(<TextTruncate mode="end" text={full} query="as" />);
    const root = container.querySelector<HTMLElement>("[data-truncate]")!;
    const nativeGetComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
      const style = nativeGetComputedStyle(el, pseudo);
      if (el !== root) return style;
      return new Proxy(style, {
        get(target, prop, receiver) {
          if (prop === "width") return `${boxWidth}px`;
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    });

    layout.flush();
    expect(root.dataset.truncateState).toBeUndefined();
    expect(root.textContent).toBe(full);
    expect(root.className).toContain("overflow-visible");

    // Changing the query splits more kerning pairs, so the max-content cell and
    // highlighted DOM probe both widen to 177.45px while clientWidth stays 177.
    // No ResizeObserver event fires before the prop-update frame runs.
    boxWidth = 177.45;
    probeWidth = 177.45;
    rerender(<TextTruncate mode="end" text={full} query="o" />);
    layout.flush();

    expect(root.dataset.truncateState).toBeUndefined();
    expect(root.textContent).toBe(full);
    expect(root.className).toContain("overflow-visible");
  });

  it("holds full text unverified on middle-mode immediate mount close-call until frame DOM verification", () => {
    const layout = stubMeasuredLayout(177, { queuedFrames: true, stubFonts: false });
    const full = "Lomboc boat bookcase";
    const nativeGetComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
      const style = nativeGetComputedStyle(el, pseudo);
      if (!(el instanceof HTMLElement) || !el.hasAttribute("data-truncate")) return style;
      return new Proxy(style, {
        get(target, prop, receiver) {
          if (prop === "width") return "177.265625px";
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      font: "",
      measureText: (value: string) => ({ width: value === full ? 177.4140625 : value.length * 8 }),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute("data-truncate")) return { width: 177.265625, height: 24 } as DOMRect;
      return { width: this.textContent === full ? 177.265625 : (this.textContent?.length ?? 0) * 8, height: 24 } as DOMRect;
    });

    const { container } = render(<TextTruncate mode="middle" text={full} query="as" />);
    const root = container.querySelector<HTMLElement>("[data-truncate]")!;

    // Immediate mount pass must NOT commit an unverified Canvas cut inside the
    // close-call band (which would shrink a max-content box before RAF runs).
    expect(root.dataset.truncateState).toBeUndefined();
    expect(root.textContent).toBe(full);
    expect(root.className).toContain("overflow-hidden");
    expect(layout.requestAnimationFrame).toHaveBeenCalledTimes(1);

    // Frame pass verifies uncut text in the DOM and commits it verified.
    layout.flush();
    expect(root.dataset.truncateState).toBeUndefined();
    expect(root.textContent).toBe(full);
    expect(root.className).toContain("overflow-visible");
  });

  it("subtracts horizontal border and padding from computedStyle.width under box-sizing: border-box", () => {
    // Border-box width 61.21875px with 1px borders and 8px horizontal padding
    // => padding-box 59.21875px (clientWidth 59), content-box 43.21875px.
    const horizontalBox = 18;
    const layout = stubMeasuredLayout(59, { queuedFrames: true, stubFonts: false });
    let probeTextWidth = 43.21875;
    let canvasWidth = 42.96;

    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      font: "",
      measureText: (value: string) => ({ width: value === "Sofas" ? canvasWidth : value.length * 8 }),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute("data-truncate")) return { width: 61.21875, height: 24 } as DOMRect;
      return {
        width: (this.textContent === "Sofas" ? probeTextWidth : (this.textContent?.length ?? 0) * 8) + horizontalBox,
        height: 24,
      } as DOMRect;
    });

    const { container, rerender } = render(<TextTruncate mode="end" text="Sofas" query="of" />);
    const root = container.querySelector<HTMLElement>("[data-truncate]")!;
    mockComputedBox(root, {
      width: "61.21875px",
      boxSizing: "border-box",
      paddingLeft: "8px",
      paddingRight: "8px",
      borderLeftWidth: "1px",
      borderRightWidth: "1px",
    });

    // Fits exact content width 43.21875px (exceeds integer 59 - 16 = 43).
    layout.flush();
    expect(root.dataset.truncateState).toBeUndefined();
    expect(root.textContent).toBe("Sofas");
    expect(root.className).toContain("overflow-visible");

    // Exceeds exact content width 43.21875px (would falsely fit if 2px border
    // or 16px padding were not subtracted).
    canvasWidth = 44.5;
    probeTextWidth = 44.5;
    rerender(<TextTruncate mode="end" className="tracking-tight" text="Sofas" query="of" />);
    layout.flush();
    expect(root.dataset.truncateState).toBe("truncated");
  });

  it("ignores transformed getBoundingClientRect width and uses transform-free computedStyle.width", () => {
    const layout = stubMeasuredLayout(43, { queuedFrames: true, stubFonts: false });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      font: "",
      measureText: (value: string) => ({ width: value === "Sofas" ? 42.96 : value.length * 8 }),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      // Simulate an ancestor CSS transform scaling the root's bounding rect
      // down to 42.7px (still within 0.6px of clientWidth=43, which would
      // falsely truncate if getBoundingClientRect were used).
      if (this.hasAttribute("data-truncate")) return { width: 42.7, height: 24 } as DOMRect;
      return { width: this.textContent === "Sofas" ? 43.21875 : (this.textContent?.length ?? 0) * 8, height: 24 } as DOMRect;
    });

    const { container } = render(<TextTruncate mode="end" ellipsis="start" text="Sofas" query="of" />);
    const root = container.querySelector<HTMLElement>("[data-truncate]")!;
    mockComputedBox(root, { width: "43.21875px" });

    layout.flush();
    expect(root.dataset.truncateState).toBeUndefined();
    expect(root.textContent).toBe("Sofas");
    expect(root.className).toContain("overflow-visible");
  });
});
