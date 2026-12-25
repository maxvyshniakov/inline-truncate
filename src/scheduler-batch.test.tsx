import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { TextTruncate } from "./index.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function setupBatchHarness(width: number) {
  const frames: FrameRequestCallback[] = [];
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    frames.push(cb);
    return frames.length;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {
    frames.length = 0;
  });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(width);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    font: "",
    measureText: (value: string) => ({ width: value.length }),
  } as unknown as CanvasRenderingContext2D);
  const flush = () => act(() => {
    while (frames.length > 0) frames.shift()!(0);
  });
  return { flush };
}

function visible(container: HTMLElement, index = 0): HTMLElement {
  const roots = container.querySelectorAll<HTMLElement>("[data-truncate]");
  const root = roots[index]!;
  return root.querySelector<HTMLElement>(":scope > [data-truncate-visible]") ?? root;
}

describe("batched DOM probe fidelity (mutant-killing tests)", () => {
  const TEXT = "oak-collection-spring-lookbook.pdf";

  it("preserves bdi isolation on DOM-primary probes (end mode with start ellipsis)", () => {
    const { flush } = setupBatchHarness(20);
    let sawBdi = false;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.querySelector("bdi")) sawBdi = true;
      // Add extra width when isolated in bdi so dropping bdi changes the cut.
      return { width: (this.textContent?.length ?? 0) + (this.querySelector("bdi") ? 4 : 0), height: 16 } as DOMRect;
    });
    const { container } = render(
      <TextTruncate mode="end" ellipsis="start" strategy="measure" text={TEXT} />,
    );
    container.querySelector<HTMLElement>("[data-truncate]")!.style.fontOpticalSizing = "none";
    flush();
    expect(sawBdi).toBe(true);
    expect(visible(container).textContent!.length + 4).toBeLessThanOrEqual(20);
  });

  const styleCases: Array<{
    name: string;
    setup: (el: HTMLElement) => void;
    check: (probe: HTMLElement) => boolean;
  }> = [
    {
      name: "lang attribute from ancestor",
      setup: (el) => { el.parentElement!.setAttribute("lang", "uk"); el.style.fontOpticalSizing = "none"; },
      check: (probe) => probe.lang === "uk",
    },
    {
      name: "direction",
      setup: (el) => { el.style.direction = "rtl"; el.style.fontOpticalSizing = "none"; },
      check: (probe) => probe.style.direction === "rtl",
    },
    {
      name: "word-spacing",
      setup: (el) => { el.style.wordSpacing = "6px"; },
      check: (probe) => probe.style.wordSpacing === "6px",
    },
    {
      name: "text-transform uppercase",
      setup: (el) => { el.style.textTransform = "uppercase"; },
      check: (probe) => probe.style.textTransform === "uppercase",
    },
    {
      name: "letter-spacing",
      setup: (el) => { el.style.letterSpacing = "2px"; el.style.fontOpticalSizing = "none"; },
      check: (probe) => probe.style.letterSpacing === "2px",
    },
    {
      name: "font-feature-settings",
      setup: (el) => { el.style.fontFeatureSettings = '"tnum" 1'; },
      check: (probe) => probe.style.fontFeatureSettings.includes("tnum"),
    },
    {
      name: "font-variation-settings",
      setup: (el) => { el.style.fontVariationSettings = '"wght" 600'; },
      check: (probe) => probe.style.fontVariationSettings.includes("wght"),
    },
  ];

  for (const { name, setup, check } of styleCases) {
    it(`copies ${name} onto the DOM probe and reflects it in the cut`, () => {
      const { flush } = setupBatchHarness(20);
      let matchedStyle = false;
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        const hit = check(this);
        if (hit) matchedStyle = true;
        return { width: (this.textContent?.length ?? 0) * (hit ? 2 : 1), height: 16 } as DOMRect;
      });
      const { container } = render(
        <div>
          <TextTruncate mode="end" strategy="measure" text={TEXT} />
        </div>,
      );
      setup(container.querySelector<HTMLElement>("[data-truncate]")!);
      flush();
      expect(matchedStyle).toBe(true);
      expect(visible(container).textContent!.length * 2).toBeLessThanOrEqual(20);
    });
  }

  it("does not mark unverified or overflowing commits as paint-clipped (verified !== always true)", () => {
    // When even the marker alone exceeds the box, verified must be false and
    // the root must keep overflow-hidden instead of overflow-visible.
    const { flush } = setupBatchHarness(2);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return { width: (this.textContent?.length ?? 0) * 5, height: 16 } as DOMRect;
    });
    const { container } = render(
      <TextTruncate mode="middle" strategy="measure" query="oak" text={TEXT} />,
    );
    flush();
    const root = container.querySelector<HTMLElement>("[data-truncate]")!;
    expect(root.className).toContain("overflow-hidden");
    expect(root.className).not.toContain("overflow-visible");
  });

  it("uses Range painted highlight width when it exceeds the probe box width", () => {
    const { flush } = setupBatchHarness(20);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return { width: this.textContent?.length ?? 0, height: 16 } as DOMRect;
    });
    // Painted range extends 6px beyond the box width for highlighted spans.
    vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(function (this: Range) {
      const el = this.commonAncestorContainer as Element;
      const marks = el.querySelectorAll?.('[data-slot="highlighted-match"]').length ?? 0;
      return { width: (el.textContent?.length ?? 0) + marks * 6, height: 16 } as DOMRect;
    });
    const { container } = render(
      <TextTruncate mode="middle" strategy="measure" query="oak" text={TEXT} />,
    );
    flush();
    const shown = visible(container).textContent!;
    expect(shown.length + 6).toBeLessThanOrEqual(20);
  });

  it("notifies resolution listener when batched highlight verification detects a match", () => {
    const { flush } = setupBatchHarness(20);
    const listeners = new Set<() => void>();
    vi.spyOn(window, "matchMedia").mockImplementation(() => ({
      matches: true,
      media: "",
      onchange: null,
      addEventListener: (_type: string, cb: () => void) => { listeners.add(cb); },
      removeEventListener: (_type: string, cb: () => void) => { listeners.delete(cb); },
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return { width: this.textContent?.length ?? 0, height: 16 } as DOMRect;
    });
    const { rerender } = render(
      <>
        <TextTruncate mode="end" strategy="measure" text={TEXT} query="oak" />
        <TextTruncate mode="end" strategy="measure" text={TEXT} query="spring" />
      </>,
    );
    flush();
    expect(listeners.size).toBe(1);
    rerender(
      <>
        <TextTruncate mode="end" strategy="measure" text={TEXT} query="" />
        <TextTruncate mode="end" strategy="measure" text={TEXT} query="" />
      </>,
    );
    flush();
    expect(listeners.size).toBe(0);
  });

  it("measures remaining cells and removes measurement roots when one cell throws mid-batch", () => {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      frames.push(cb);
      return frames.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {
      frames.length = 0;
    });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(20);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      font: "",
      measureText: (value: string) => ({ width: value.length }),
    } as unknown as CanvasRenderingContext2D);
    const rootsBefore = document.body.children.length;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.textContent?.includes("BOOM")) {
        throw new Error("simulated probe failure");
      }
      return { width: this.textContent?.length ?? 0, height: 16 } as DOMRect;
    });
    const { container } = render(
      <>
        <TextTruncate mode="end" strategy="measure" query="oak" text="oak-first-long-filename-for-batch.pdf" />
        <TextTruncate mode="end" strategy="measure" query="BOOM" text="BOOM-throwing-long-filename-batch.pdf" />
        <TextTruncate mode="end" strategy="measure" query="oak" text="oak-third-long-filename-for-batch.pdf" />
      </>,
    );
    let caught: unknown;
    act(() => {
      try {
        while (frames.length > 0) frames.shift()!(0);
      } catch (err) {
        caught = err;
      }
    });
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("simulated probe failure");
    // Sibling cells #0 and #2 must still have been measured and truncated.
    expect(visible(container, 0).textContent).toContain("...");
    expect(visible(container, 2).textContent).toContain("...");
    // No measurement root left behind in document.body.
    expect(document.body.children.length).toBe(rootsBefore + 1);
  });
});
