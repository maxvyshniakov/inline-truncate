import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPortal, flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { TextTruncate } from "./index.js";
import { stubCanvas } from "./__tests__/measured-layout";

const OLD = "oak-collection-spring-lookbook.pdf";
const NEW = "walnut-collection-autumn-pricelist.pdf";
let host: HTMLElement;
let root: Root;

// Real React scheduling: no act(), and frames never run, so whatever the DOM
// shows right after flushSync came from the caller's own flushSync.
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
  vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(20);
  stubCanvas();
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return { width: this.textContent!.length, height: 16 } as DOMRect;
  });
  host = document.createElement("div");
  host.style.wordSpacing = "1px"; // needs the DOM: Canvas cannot measure it
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const shown = (container: ParentNode = host) =>
  [...container.querySelectorAll("[data-truncate]")].map(
    (el) => (el.querySelector("[data-truncate-visible]") ?? el).textContent,
  );
const cells = (text: string, ids = [0, 1, 2]) =>
  ids.map((id) => <TextTruncate key={id} mode="middle" text={`${id}-${text}`} />);
const cutOf = (id: number, text: string) => {
  const full = `${id}-${text}`;
  return expect.toSatisfy((value: string) => {
    const [start, end] = value.split("...");
    return value.length === 20 && full.startsWith(start!) && full.endsWith(end!);
  });
};

it("shows the cut of the current text right after flushSync, on mount and on update", () => {
  flushSync(() => root.render(cells(OLD)));
  expect(shown()).toEqual([0, 1, 2].map((id) => cutOf(id, OLD)));
  flushSync(() => root.render(cells(NEW)));
  expect(shown()).toEqual([0, 1, 2].map((id) => cutOf(id, NEW)));
});

it("verifies a highlighted cut inside flushSync", () => {
  host.style.wordSpacing = "";
  flushSync(() => root.render(<TextTruncate mode="middle" query="oak" text={OLD} />));
  expect(host.querySelector("[data-truncate]")!.className).toContain("overflow-visible");
});

it("still settles inside flushSync when the first waiting cell unmounts in the same commit", () => {
  function DropFirst() {
    const [ids, setIds] = React.useState([0, 1, 2]);
    React.useLayoutEffect(() => setIds([1, 2]), []);
    return cells(OLD, ids);
  }
  flushSync(() => root.render(<DropFirst />));
  expect(shown()).toEqual([1, 2].map((id) => cutOf(id, OLD)));
});

it("settles inside flushSync under StrictMode, whose second effect run replaces every job", () => {
  flushSync(() => root.render(<React.StrictMode>{cells(OLD)}</React.StrictMode>));
  expect(shown()).toEqual([0, 1, 2].map((id) => cutOf(id, OLD)));
});

const MIDDLE_CUT = expect.stringContaining("...");

it.each([
  { name: "DOM-measured", wordSpacing: "1px", query: undefined, showsOverflow: false, foreignText: OLD },
  // No width was read there, but Canvas can measure these: its cut shows, unverified.
  { name: "highlighted", wordSpacing: "", query: "oak", showsOverflow: true, foreignText: MIDDLE_CUT },
])("a document without a body fails alone and does not unmount the tree: $name cells", async ({ wordSpacing, query, showsOverflow, foreignText }) => {
  const errors: unknown[] = [];
  let signalReported!: () => void;
  const reported = new Promise<void>((resolve) => { signalReported = resolve; });
  const report = (error: unknown) => {
    errors.push(error);
    signalReported();
  };
  const onError = (event: ErrorEvent) => {
    event.preventDefault();
    report(event.error);
  };
  window.addEventListener("error", onError);
  const nodeErrors = process.listeners("uncaughtException");
  process.removeAllListeners("uncaughtException");
  process.on("uncaughtException", report);
  try {
    host.style.wordSpacing = wordSpacing;
    const foreign = document.implementation.createHTMLDocument("");
    const container = foreign.createElement("div");
    container.style.wordSpacing = wordSpacing;
    foreign.documentElement.append(container);
    foreign.body.remove();
    const cell = (text: string) => <TextTruncate mode="middle" query={query} text={text} />;
    flushSync(() => root.render(<>{createPortal(cell(OLD), container)}{cell(OLD)}{cell(NEW)}</>));
    expect(shown()).toEqual([MIDDLE_CUT, MIDDLE_CUT]);
    expect(host.querySelector("[data-truncate]")!.classList.contains("overflow-visible")).toBe(showsOverflow);
    expect(shown(container)).toEqual([foreignText]);
    expect(container.querySelector("[data-truncate]")!.className).not.toContain("overflow-visible");
    // The scheduler rethrows in a microtask; any second error is queued ahead of this continuation.
    await reported;
    expect(errors).toHaveLength(1);
    expect(shown()).toHaveLength(2);
  } finally {
    window.removeEventListener("error", onError);
    process.removeAllListeners("uncaughtException");
    for (const listener of nodeErrors) process.on("uncaughtException", listener);
  }
});
