import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { TextTruncate, truncateText } from "../../src/index";
import { createCanvasTextMeasurer } from "inline-measure";

const fixture = document.querySelector<HTMLDivElement>("#fixture")!;
const root = createRoot(fixture);
const resizeNotifications = new Set<() => void>();
const NativeResizeObserver = window.ResizeObserver;
window.ResizeObserver = class extends NativeResizeObserver {
  readonly notify: () => void;
  constructor(callback: ResizeObserverCallback) {
    super(callback);
    this.notify=()=>callback([],this);
    resizeNotifications.add(this.notify);
  }
  override disconnect() {resizeNotifications.delete(this.notify);super.disconnect();}
};
let calls = 0;
let units = 0;
let domReads = 0;
let styleReads = 0;
let reactCommits = 0;
let profileCommits = false;
const nativeRect = Element.prototype.getBoundingClientRect;
const nativeRangeRect = Range.prototype.getBoundingClientRect;
const clientWidthDescriptor = Object.getOwnPropertyDescriptor(Element.prototype,"clientWidth")!;
const nativeMeasure = CanvasRenderingContext2D.prototype.measureText;
const nativeComputedStyle = window.getComputedStyle;
function instrument(enabled: boolean) {
  window.getComputedStyle = enabled ? function (...args) { styleReads += 1; return nativeComputedStyle.apply(window,args); } : nativeComputedStyle;
  Range.prototype.getBoundingClientRect = enabled ? function (this: Range) { domReads += 1; return nativeRangeRect.call(this); } : nativeRangeRect;
  Element.prototype.getBoundingClientRect = enabled ? function (this: Element) { domReads += 1; return nativeRect.call(this); } : nativeRect;
  Object.defineProperty(Element.prototype,"clientWidth",enabled ? {...clientWidthDescriptor,get(){domReads += 1;return clientWidthDescriptor.get!.call(this);}} : clientWidthDescriptor);
  CanvasRenderingContext2D.prototype.measureText = enabled ? function (this: CanvasRenderingContext2D, text) {
    calls += 1; units += text.length;
    return nativeMeasure.call(this, text);
  } : nativeMeasure;
}
const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
const settle = async () => { await frame(); await frame(); await frame(); };
const text = (index: number, long = false) => long
  ? `collections/${"final-production-materials/".repeat(30)}${index}-approved.glb`
  : `Halden walnut lounge chair / collection-2026 / revision-${index}-final.glb`;
interface Scenario {id:string;kind:string;count:number;mode:string;long?:boolean;repeat?:boolean;query?:string;emoji?:boolean;short?:boolean}
const cases: Scenario[] = [
  ...[50, 200].flatMap(count => ["middle", "end"].map(mode => ({ id: `algorithm.${mode}.${count}`, kind: "algorithm", count, mode }))),
  { id: "algorithm.repeated-labels.middle.200", kind:"algorithm",count:200,mode:"middle",repeat:true },
  { id: "algorithm.middle.long.50", kind: "algorithm", count: 50, mode: "middle", long: true },
  ...["middle", "measured-end", "css-end", "css-start"].map(mode => ({ id: `components.mount.${mode}.cold.200`, kind: "mount", count: 200, mode })),
  { id:"components.mount.middle.cold.50",kind:"mount",count:50,mode:"middle" },
  { id:"components.mount.highlight-middle.cold.50",kind:"mount",count:50,mode:"middle",query:"walnut" },
  // End mode under "auto": CSS without a match; with one it measures, so the
  // marker can take the highlight of a match the cut hides (inline-truncate#8).
  { id:"components.mount.auto-end.cold.50",kind:"mount",count:50,mode:"auto-end" },
  { id:"components.mount.highlight-auto-end.cold.50",kind:"mount",count:50,mode:"auto-end",query:"walnut" },
  // Short matching text that fits: Canvas settles it without a DOM verification.
  { id:"components.mount.highlight-auto-end-fit.cold.50",kind:"mount",count:50,mode:"auto-end",query:"walnut",short:true },
  { id:"components.mount.emoji-middle.cold.50",kind:"mount",count:50,mode:"middle",emoji:true },
  { id:"components.notifications.middle.warm.200",kind:"notifications",count:200,mode:"middle" },
  ...[false,true].map(emoji=>({id:`notifications.same-width.${emoji ? "emoji-" : ""}middle.cpu.200`,kind:"same-width",count:200,mode:"middle",emoji})),
  { id: "components.resize.middle.warm.200", kind: "resize", count: 200, mode: "middle" },
  { id: "components.change-text.middle.50", kind: "change", count: 50, mode: "middle" },
  { id: "components.change-style.middle.50", kind: "style", count: 50, mode: "middle" },
];
function render(count: number, mode: string, revision = 0, className = "",query = "",emoji = false,short = false) {
  const content = <>{Array.from({ length: count }, (_, i) => <TextTruncate key={i} className={className} query={query} mode={mode === "middle" ? "middle" : "end"} strategy={mode.startsWith("css") ? "css" : mode.startsWith("auto") ? "auto" : "measure"} ellipsis={mode === "css-start" ? "start" : "end"} text={`${revision ? "Updated " : ""}${emoji ? `catalog/collections/🧑🏽‍🎨/final-${i}-approved-materials.pdf` : short ? `Walnut chair ${i}` : text(i)}`} />)}</>;
  flushSync(() => root.render(profileCommits
    ? <React.Profiler id="truncate-fixture" onRender={()=>{reactCommits += 1;}}>{content}</React.Profiler>
    : content));
}
// How many components measure: CSS cases none, "auto" end mode those whose query matches (every text holds it).
function measuredCount(scenario: Scenario) {
  if (scenario.mode.startsWith("css")) return 0;
  if (scenario.mode.startsWith("auto")) return scenario.query ? scenario.count : 0;
  return scenario.count;
}
function componentFits(expected: number, total = expected) {
  if (fixture.querySelectorAll("[data-truncate]").length !== total) return false;
  for (const element of fixture.querySelectorAll<HTMLElement>('[data-truncate-strategy="css"]')) {
    const computed = getComputedStyle(element);
    if (computed.textOverflow !== "ellipsis" || computed.whiteSpace !== "nowrap") return false;
    if (element.dataset.truncateOverflowTarget && (!element.querySelector("bdi") || computed.direction !== "rtl")) return false;
  }
  const nodes = [...fixture.querySelectorAll<HTMLElement>('[data-truncate-strategy="measure"]')];
  return nodes.length === expected && nodes.every(el => {
    // Measure what a user sees: the visible string. A cut root also holds the
    // full text for assistive technology, clipped to a 1px box; a range over
    // the root would add that copy's unclipped text run to the width.
    const visible = el.querySelector<HTMLElement>(":scope > [data-truncate-visible]") ?? el;
    const range = document.createRange(); range.selectNodeContents(visible);
    const style=getComputedStyle(el);
    const contentWidth=el.clientWidth-(parseFloat(style.paddingLeft)||0)-(parseFloat(style.paddingRight)||0);
    if (range.getBoundingClientRect().width > contentWidth + 0.5) return false;
    // The copy must take no room: its box stays inside the root's.
    const copy = el.querySelector<HTMLElement>(":scope > [data-truncate-full-text]");
    if (!copy) return true;
    const box = copy.getBoundingClientRect(), outer = el.getBoundingClientRect();
    return box.width <= 1 && box.height <= 1 && box.left >= outer.left - 1 && box.right <= outer.right + 0.5
      && box.top >= outer.top - 1 && box.bottom <= outer.bottom + 0.5;
  });
}
function domFits(value: string, maxWidth: number, font?: string) {
  const probe = document.createElement("span");
  probe.style.cssText = "position:absolute;white-space:pre;width:max-content";
  if (font) probe.style.font = font;
  probe.textContent = value; fixture.append(probe);
  const fits = probe.getBoundingClientRect().width <= maxWidth + 0.5;
  probe.remove(); return fits;
}
async function sample(scenario: typeof cases[number], countWork = false) {
  instrument(false); profileCommits = countWork;
  flushSync(() => root.render(null)); fixture.style.width = "240px"; fixture.className = "";
  if (scenario.kind !== "algorithm" && scenario.kind !== "mount") { render(scenario.count, scenario.mode,0,"",scenario.query,scenario.emoji); await settle(); }
  const outputs: string[] = [];
  let intermediateCorrect = true;
  calls = 0; units = 0; domReads = 0; styleReads = 0; reactCommits = 0; instrument(countWork);
  const start = performance.now();
  if (scenario.kind === "algorithm") {
    const measure = createCanvasTextMeasurer(getComputedStyle(fixture));
    for (let i = 0; i < scenario.count; i += 1) {
      outputs.push(truncateText({text: text(scenario.repeat ? 0 : i, scenario.long), maxWidth: 180, mode: scenario.mode as "middle" | "end", measureText: measure}).text);
    }
  } else if (scenario.kind === "mount") {
    render(scenario.count, scenario.mode,0,"",scenario.query,scenario.emoji,scenario.short); await settle();
  } else if (scenario.kind === "same-width") {
    // CPU throughput, not frame latency: deliver the existing RO callbacks and
    // synchronously drain their actual RAF work against live native geometry.
    const raf=window.requestAnimationFrame, cancel=window.cancelAnimationFrame;
    const pending=new Map<number,FrameRequestCallback>();let nextId=0;
    window.requestAnimationFrame=callback=>{pending.set(++nextId,callback);return nextId;};
    window.cancelAnimationFrame=id=>{pending.delete(id);};
    try {
      for(let repeat=0;repeat<20;repeat++) {
        for(const notify of resizeNotifications)notify();
        const callbacks=[...pending.values()];pending.clear();
        for(const callback of callbacks)callback(performance.now());
      }
    } finally {window.requestAnimationFrame=raf;window.cancelAnimationFrame=cancel;}
  } else if (scenario.kind === "notifications") {
    for (let repeat=0;repeat<5;repeat++) {
      for (const notify of resizeNotifications) notify();
      await settle();
      if (countWork) {instrument(false);intermediateCorrect &&= componentFits(scenario.count);instrument(true);}
    }
  } else if (scenario.kind === "resize") {
    for (const width of [160, 320, 120, 280, 200]) {
      fixture.style.width = `${width}px`; await settle();
      if (countWork) { instrument(false); intermediateCorrect &&= componentFits(scenario.count); instrument(true); }
    }
  } else {
    render(scenario.count, scenario.mode, scenario.kind === "change" ? 1 : 0, scenario.kind === "style" ? "large" : ""); await settle();
  }
  const ms = performance.now() - start;
  const counters = {calls, units,domReads,styleReads,reactCommits}; instrument(false); profileCommits = false;
  const correct = scenario.kind === "algorithm"
    ? outputs.length === scenario.count && outputs.every(value => domFits(value,180))
    : intermediateCorrect && componentFits(measuredCount(scenario),scenario.count);
  return {ms, ...counters, correct};
}
async function correctness() {
  const failures: string[] = [];
  for (const font of ["16px Arial", "italic 16px Georgia", "16px sans-serif"]) {
    const measureText = createCanvasTextMeasurer(font);
    for (const value of ["office affine AVATAR file-final.pdf", "a👍🏽bc👨‍👩‍👧‍👦.glb", "Матеріали/колекція/затверджено.pdf", "مرحبا بالعالم ملف نهائي طويل.pdf", "1 234 567,89 € / approved"]) {
      for (const mode of ["middle", "end"] as const) for (const maxWidth of [30, 80, 120, 180]) {
        const result = truncateText({text:value,maxWidth,mode,measureText});
        if (!domFits(result.text, maxWidth, font)) failures.push(`${font}/${mode}/${maxWidth}/${value}`);
      }
    }
  }
  const inter = new FontFace("TruncateHarnessInter", 'url("/scripts/perf/fonts/InterVariable.woff2")');
  document.fonts.add(inter); await inter.load();
  for (const variant of ["tabular-nums", "normal"]) {
    fixture.style.cssText = "width:120px;font:16px TruncateHarnessInter";
    fixture.style.fontVariantNumeric = variant;
    flushSync(() => root.render(<>{Array.from({length:10}, (_,i)=><TextTruncate key={i} mode="middle" text={`${i}1111 / 23456789 / approved.pdf`} />)}</>));
    await settle();
    if (!componentFits(10)) failures.push(`Inter/${variant}`);
  }
  for (const mode of ["middle", "end"] as const) for (const width of [160, 220]) {
    fixture.style.cssText = `width:${width}px;font:32px TruncateHarnessInter;font-optical-sizing:none`;
    flushSync(() => root.render(<TextTruncate key={`${mode}-${width}`} mode={mode} strategy="measure" text="In progress / approved / final-materials.pdf" />));
    await settle();
    if (!componentFits(1)) failures.push(`optical-none/${mode}/${width}`);
  }
  for (const width of [...Array.from({length:61},(_,i)=>120+i*4),289,295,315,332]) {
  fixture.style.cssText = `width:${width}px;font:14px/20px TruncateHarnessInter`;
  flushSync(() => root.render(<TextTruncate mode="middle" query="oak" text="oak-collection-🧑🏽‍🎨-spring-lookbook-2026-final-print-oak.pdf" />));
  await settle();
  if (!componentFits(1)) failures.push(`highlighted-emoji/${width}`);
  }
  // Matches found in the full text: "lookbook" sits in the cut part, so the
  // marker is highlighted; "spring" straddles the cut at some widths.
  for (const query of ["lookbook", "spring"]) for (const width of [...Array.from({length:61},(_,i)=>120+i*4),295]) {
    fixture.style.cssText = `width:${width}px;font:14px/20px TruncateHarnessInter`;
    flushSync(() => root.render(<TextTruncate mode="middle" query={query} text="oak-collection-🧑🏽‍🎨-spring-lookbook-2026-final-print-oak.pdf" />));
    await settle();
    if (!componentFits(1)) failures.push(`highlighted-cut/${query}/${width}`);
  }
  // Plain text on the Canvas path: a highlight span can paint wider than Canvas
  // measured (WebKit). The listed widths clipped by 0.5-1.4px before the final
  // string was verified in the DOM.
  const clipped = [106,133,176,191,197,217,236,244,249,253,261,265,268,273,285,293,296,311,314,316,320,328,333,339,349,364,377];
  // The ellipsis first: the end kept, the text in a bdi in a right-to-left line.
  for (const [mode, ellipsis] of [["middle", "end"], ["end", "end"], ["end", "start"]] as const) for (const query of ["oak", "lookbook", "spring"]) {
    for (const width of [...Array.from({length:31},(_,i)=>120+i*8),...clipped]) {
      fixture.style.cssText = `width:${width}px;font:14px/20px TruncateHarnessInter`;
      flushSync(() => root.render(<TextTruncate key={`plain-${mode}-${ellipsis}-${query}-${width}`} mode={mode} ellipsis={ellipsis} strategy="measure" query={query} text="oak-collection-spring-lookbook-2026-final-print-oak.pdf" />));
      await settle();
      if (!componentFits(1)) failures.push(`highlighted-plain/${mode}/${ellipsis}/${query}/${width}`);
    }
  }
  // Right-to-left text, both ellipses: the cut keeps the end CSS keeps.
  for (const ellipsis of ["end", "start"] as const) for (const width of [60, 90, 120, 160]) {
    fixture.style.cssText = `width:${width}px;font:16px Arial`;
    flushSync(() => root.render(<TextTruncate key={`arabic-${ellipsis}-${width}`} mode="end" ellipsis={ellipsis} query="ملف" text="مرحبا بالعالم ملف نهائي طويل" />));
    await settle();
    if (!componentFits(1)) failures.push(`arabic/${ellipsis}/${width}`);
  }
  // A query change where the cut is measured in the DOM (a style canvas cannot
  // express): the new query's highlight must be measured, not the old one's.
  for (const width of [...Array.from({length:61},(_,i)=>120+i*4),295]) {
    fixture.style.cssText = `width:${width}px;font:14px/20px TruncateHarnessInter;font-optical-sizing:none`;
    flushSync(() => root.render(<TextTruncate key={`dom-query-${width}`} mode="middle" query="walnut" text="oak-collection-spring-lookbook-2026-final-print-oak.pdf" />));
    await settle();
    flushSync(() => root.render(<TextTruncate key={`dom-query-${width}`} mode="middle" query="spring" text="oak-collection-spring-lookbook-2026-final-print-oak.pdf" />));
    await settle();
    if (!componentFits(1)) failures.push(`dom-query-change/${width}`);
  }
  fixture.style.cssText = "width:295px;font:14px/20px TruncateHarnessInter";
  flushSync(() => root.render(<TextTruncate mode="middle" query="final" text="oak-collection-🧑🏽‍🎨-spring-lookbook-2026-final-print-oak.pdf" />));
  await settle();
  if (!componentFits(1)) failures.push("highlight-query-change");
  fixture.style.cssText = "width:240px";
  document.fonts.delete(inter);
  render(10,"middle"); await settle();
  for (const width of [320,120,240]) {
    fixture.style.width = `${width}px`; await settle();
    if (!componentFits(10)) failures.push(`resize/${width}`);
  }
  render(10,"middle",0,"large"); await settle();
  if (!componentFits(10)) failures.push("style-only-change");
  render(10,"middle",0,"large late"); await settle();
  const face = new FontFace("TruncateHarnessLate", 'url("/scripts/perf/fonts/InterVariable.woff2?late=1")');
  document.fonts.add(face);
  await document.fonts.load('20px "TruncateHarnessLate"',text(0));
  await document.fonts.ready; await settle();
  if (!componentFits(10)) failures.push("late-font-load");
  fixture.style.cssText="width:240px;font:14px TruncateHarnessInter";
  render(1,"middle",0,"","",true);await settle();
  const stable=fixture.textContent;
  for(const notify of resizeNotifications)notify();await settle();
  if(fixture.textContent !== stable)failures.push("same-width-output");
  fixture.style.width="0px";await settle();
  fixture.style.width="240px";await settle();
  if(fixture.textContent !== stable || !componentFits(1))failures.push("hidden-restore");
  fixture.style.fontSize="24px";
  for(const notify of resizeNotifications)notify();await settle();
  if(!componentFits(1))failures.push("same-width-live-font-style");
  const padded=fixture.querySelector<HTMLElement>("[data-truncate]")!;
  padded.style.boxSizing="border-box";padded.style.paddingLeft="40px";
  for(const notify of resizeNotifications)notify();await settle();
  if(!componentFits(1))failures.push("same-width-padding");

  // Layout-count guard: mounting 40 mixed highlighted + tabular-nums cells
  // together must batch DOM probes instead of forcing a layout per cell/probe.
  flushSync(() => root.render(null));
  await settle();
  fixture.style.cssText = "width:180px;font:14px/20px TruncateHarnessInter";
  let dirty = false;
  let forcedLayouts = 0;
  const origAppendChild = Node.prototype.appendChild;
  const origAppend = Element.prototype.append;
  const origReplaceChildren = Element.prototype.replaceChildren;
  const origRemove = Element.prototype.remove;
  const textContentDesc = Object.getOwnPropertyDescriptor(Node.prototype, "textContent")!;
  const markWrite = () => { dirty = true; };
  const markRead = () => { if (dirty) { forcedLayouts += 1; dirty = false; } };
  Node.prototype.appendChild = function <T extends Node>(node: T): T { markWrite(); return origAppendChild.call(this, node) as T; };
  Element.prototype.append = function (...nodes) { markWrite(); return origAppend.apply(this, nodes); };
  Element.prototype.replaceChildren = function (...nodes) { markWrite(); return origReplaceChildren.apply(this, nodes); };
  Element.prototype.remove = function () { markWrite(); return origRemove.call(this); };
  Object.defineProperty(Node.prototype, "textContent", { ...textContentDesc, set(value) { markWrite(); textContentDesc.set!.call(this, value); } });
  Element.prototype.getBoundingClientRect = function () { markRead(); return nativeRect.call(this); };
  Range.prototype.getBoundingClientRect = function () { markRead(); return nativeRangeRect.call(this); };
  Object.defineProperty(Element.prototype, "clientWidth", { ...clientWidthDescriptor, get() { markRead(); return clientWidthDescriptor.get!.call(this); } });
  try {
    flushSync(() => root.render(
      <>
        {Array.from({ length: 40 }, (_, i) => (
          <TextTruncate
            key={`layout-guard-${i}`}
            mode={i % 2 === 0 ? "middle" : "end"}
            strategy={i < 20 ? "auto" : "measure"}
            query={i < 20 ? "oak" : undefined}
            className={i < 20 ? undefined : "tabular-nums"}
            text={i < 20
              ? `oak-collection-spring-lookbook-2026-item-${i}-final.pdf`
              : `1,${100 + i * 7}.50 € / invoice-${202600 + i}-approved.csv`}
          />
        ))}
      </>,
    ));
    await settle();
  } finally {
    Node.prototype.appendChild = origAppendChild;
    Element.prototype.append = origAppend;
    Element.prototype.replaceChildren = origReplaceChildren;
    Element.prototype.remove = origRemove;
    Object.defineProperty(Node.prototype, "textContent", textContentDesc);
    Element.prototype.getBoundingClientRect = nativeRect;
    Range.prototype.getBoundingClientRect = nativeRangeRect;
    Object.defineProperty(Element.prototype, "clientWidth", clientWidthDescriptor);
  }
  if (!componentFits(40)) failures.push("layout-guard-fit");
  if (forcedLayouts > 30) failures.push(`layout-guard-count:${forcedLayouts}>30`);

  // Frame-flicker guard (W1): middle-mode tabular-nums and highlighted cells
  // must settle before the first paint (no text change and no overflow after
  // frame 0), including across consecutive per-frame text updates.
  flushSync(() => root.render(null));
  await settle();
  fixture.style.cssText = "width:180px;font:14px/20px TruncateHarnessInter";
  const snapshotVisible = () =>
    [...fixture.querySelectorAll<HTMLElement>('[data-truncate-strategy="measure"]')].map((el) => {
      const visible = el.querySelector<HTMLElement>(":scope > [data-truncate-visible]") ?? el;
      const range = document.createRange();
      range.selectNodeContents(visible);
      const style = getComputedStyle(el);
      const contentWidth = el.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
      return {
        text: visible.textContent ?? "",
        overflow: range.getBoundingClientRect().width > contentWidth + 0.5,
      };
    });
  root.render(
    <>
      {Array.from({ length: 18 }, (_, i) => (
        <TextTruncate
          key={`flicker-tab-${i}`}
          mode="middle"
          className="tabular-nums"
          text={`1,${100 + i * 7}.50 € / invoice-${202600 + i}-approved.csv`}
        />
      ))}
      {Array.from({ length: 12 }, (_, i) => (
        <TextTruncate
          key={`flicker-hl-${i}`}
          mode="middle"
          query="oak"
          text={`oak-collection-spring-lookbook-2026-item-${i}-final.pdf`}
        />
      ))}
    </>,
  );
  await frame();
  const frame0 = snapshotVisible();
  if (frame0.length !== 30) failures.push(`flicker-mount-count:${frame0.length}`);
  if (frame0.some((c) => c.overflow)) failures.push("flicker-mount-overflow-frame0");
  for (let f = 1; f <= 3; f += 1) {
    await frame();
    const snap = snapshotVisible();
    if (snap.some((c) => c.overflow)) failures.push(`flicker-mount-overflow-frame${f}`);
    const changed = snap.filter((c, idx) => c.text !== frame0[idx]?.text).length;
    if (changed > 0) failures.push(`flicker-mount-changed-frame${f}:${changed}`);
  }
  for (let rev = 1; rev <= 5; rev += 1) {
    root.render(
      <TextTruncate
        key="flicker-stream"
        mode="middle"
        className="tabular-nums"
        text={`${rev}9,876.54 € / quarterly-statement-revision-${rev * 111}-approved.csv`}
      />,
    );
    await frame();
    const snap = snapshotVisible();
    if (snap.length !== 1 || snap[0]!.overflow) failures.push(`flicker-update-overflow-rev${rev}`);
  }

  // Synchronous-read guard: right after flushSync, on mount and on update, the
  // cells already show the cut of the current text that they settle on.
  flushSync(() => root.render(null));
  await settle();
  for (const rev of [1, 2]) {
    flushSync(() => root.render(
      <>
        {Array.from({ length: 30 }, (_, i) => (
          <TextTruncate
            key={`sync-${i}`}
            mode="middle"
            className={i % 3 === 0 ? "tabular-nums" : undefined}
            query={i % 3 === 1 ? "oak" : undefined}
            text={`${rev}${i}${i % 3 === 2 ? " 🧑🏽‍🎨" : ""}-oak-collection-spring-lookbook-2026-final.pdf`}
          />
        ))}
      </>,
    ));
    const step = rev === 1 ? "mount" : "update";
    const now = snapshotVisible();
    if (now.some((c) => c.overflow)) failures.push(`sync-${step}-overflow`);
    if (now.some((c, i) => !c.text.includes("...") || !c.text.startsWith(`${rev}${i}`))) failures.push(`sync-${step}-text`);
    await settle();
    const changed = snapshotVisible().filter((c, i) => c.text !== now[i]!.text).length;
    if (changed > 0) failures.push(`sync-${step}-changed:${changed}`);
  }

  return {pass: !failures.length, failures};
}
const benchmarkFont = new FontFace("TruncateHarnessInter",'url("/scripts/perf/fonts/InterVariable.woff2")');
document.fonts.add(benchmarkFont);
const ready = benchmarkFont.load().then(()=>document.fonts.ready);
Object.assign(window, {truncatePerf: { cases, sample, correctness, ready }});
