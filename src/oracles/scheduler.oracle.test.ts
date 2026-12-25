// @vitest-environment happy-dom
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import fc from "fast-check";
import { hasEmoji } from "../measurement.js";
import {
  cancelJob,
  fullTextState,
  invalidateMeasurements,
  measureJobImmediate,
  scheduleJob,
  type MeasureJob,
  type TruncationState,
} from "../scheduler.js";
import { BoundedWidthCache, type TextTruncateMode } from "../truncation.js";

type CellKind = "plain" | "highlight" | "emoji" | "dom" | "dom-highlight";

interface CellSpec {
  id: number;
  text: string;
  query: string | undefined;
  mode: TextTruncateMode;
  startEllipsis: boolean;
  width: number;
  kind: CellKind;
}

type Op =
  | { type: "mount"; spec: CellSpec }
  | { type: "update"; id: number; text: string; query: string | undefined; mode: TextTruncateMode; startEllipsis: boolean; kind: CellKind }
  | { type: "resize"; id: number; width: number }
  | { type: "unmount"; id: number }
  | { type: "flush" };

interface SchedulerHistory {
  ops: Op[];
}

interface CellOutcome {
  id: number;
  text: string;
  cut: { prefixEnd: number; suffixStart: number } | null;
  verified: boolean;
}

const TEXTS = [
  "oak-collection-spring-lookbook.pdf",
  "Halden-walnut-chair-final.glb",
  "catalog-🧑🏽‍🎨-spring-oak.pdf",
  "short",
  "0123456789-tabular-oak-final.csv",
];
const QUERIES = [undefined, "oak", "spring", "final", "missing"] as const;

function applyKindStyle(el: HTMLElement, kind: CellKind) {
  el.style.fontOpticalSizing = kind === "dom" || kind === "dom-highlight" ? "none" : "auto";
}

function drawnWidth(node: Element): number {
  const base = node.textContent?.length ?? 0;
  const highlights = node.querySelectorAll('[data-slot="highlighted-match"]').length;
  const opticalExtra = (node as HTMLElement).style?.fontOpticalSizing === "none" ? 2 : 0;
  const bdiExtra = node.querySelector("bdi") ? 1 : 0;
  return base * 10 + highlights * 6 + opticalExtra * base + bdiExtra;
}

function withStubbedEnvironment<T>(fn: (flushRaf: () => void, setElWidth: (el: HTMLElement, w: number) => void) => T): T {
  const widths = new WeakMap<HTMLElement, number>();
  const frames: FrameRequestCallback[] = [];
  const origRaf = window.requestAnimationFrame;
  const origCancel = window.cancelAnimationFrame;
  const origClientWidth = Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth");
  const origRect = Element.prototype.getBoundingClientRect;
  const origRangeRect = Range.prototype.getBoundingClientRect;
  const origGetContext = HTMLCanvasElement.prototype.getContext;
  const origQueueMicrotask = globalThis.queueMicrotask;

  window.requestAnimationFrame = (cb) => {
    frames.push(cb);
    return frames.length;
  };
  window.cancelAnimationFrame = () => {
    frames.length = 0;
  };
  // Suppress async microtask drain during synchronous history execution so
  // explicit `flush` steps control when batches run.
  globalThis.queueMicrotask = () => {};
  Object.defineProperty(Element.prototype, "clientWidth", {
    configurable: true,
    get() {
      return widths.get(this as HTMLElement) ?? 0;
    },
  });
  Element.prototype.getBoundingClientRect = function () {
    const w = widths.has(this as HTMLElement) ? widths.get(this as HTMLElement)! : drawnWidth(this);
    return { width: w, height: 16, top: 0, left: 0, right: w, bottom: 16, x: 0, y: 0, toJSON() {} } as DOMRect;
  };
  Range.prototype.getBoundingClientRect = function () {
    const container = this.commonAncestorContainer;
    const w = container instanceof Element ? drawnWidth(container) : 0;
    return { width: w, height: 16, top: 0, left: 0, right: w, bottom: 16, x: 0, y: 0, toJSON() {} } as DOMRect;
  };
  HTMLCanvasElement.prototype.getContext = (() => ({
    font: "",
    measureText: (value: string) => ({ width: value.length * 10 }),
  })) as unknown as typeof HTMLCanvasElement.prototype.getContext;

  const flushRaf = () => {
    let guard = 0;
    while (frames.length > 0 && guard < 10) {
      guard += 1;
      const cb = frames.shift()!;
      cb(0);
    }
  };

  try {
    return fn(flushRaf, (el, w) => widths.set(el, w));
  } finally {
    window.requestAnimationFrame = origRaf;
    window.cancelAnimationFrame = origCancel;
    globalThis.queueMicrotask = origQueueMicrotask;
    if (origClientWidth) Object.defineProperty(Element.prototype, "clientWidth", origClientWidth);
    Element.prototype.getBoundingClientRect = origRect;
    Range.prototype.getBoundingClientRect = origRangeRect;
    HTMLCanvasElement.prototype.getContext = origGetContext;
  }
}

function createJobForSpec(
  spec: CellSpec,
  host: HTMLElement,
  setElWidth: (el: HTMLElement, w: number) => void,
  onState: (state: TruncationState) => void,
): { job: MeasureJob; el: HTMLElement; getState: () => TruncationState } {
  const el = document.createElement("span");
  applyKindStyle(el, spec.kind);
  host.appendChild(el);
  setElWidth(el, spec.width);
  let state = fullTextState(spec.text);
  const job: MeasureJob = {
    active: true,
    initialized: true,
    clipOverride: false,
    element: el,
    text: spec.text,
    mode: spec.mode,
    startEllipsis: spec.startEllipsis,
    query: spec.query,
    className: undefined,
    emojiText: hasEmoji(spec.text),
    indexedText: undefined,
    matchRanges: undefined,
    lastStyle: undefined,
    lastNeedsDOM: false,
    lastHasMatch: false,
    completedWidth: undefined,
    renderedWidth: undefined,
    horizontalPadding: 0,
    widths: new BoundedWidthCache(),
    verifiedWidths: new BoundedWidthCache(),
    setTruncation: (updater) => {
      state = typeof updater === "function" ? updater(state) : updater;
      onState(state);
    },
  };
  return { job, el, getState: () => state };
}

function runHistory(ops: Op[]): { outcomes: CellOutcome[]; strayProbes: number; states: Set<string> } {
  return withStubbedEnvironment((flushRaf, setElWidth) => {
    const host = document.createElement("div");
    host.id = "oracle-host";
    document.body.appendChild(host);
    const live = new Map<number, { spec: CellSpec; job: MeasureJob; el: HTMLElement; getState: () => TruncationState }>();
    const states = new Set<string>();

    try {
      for (const op of ops) {
        if (op.type === "mount") {
          const existing = live.get(op.spec.id);
          if (existing) {
            existing.job.active = false;
            cancelJob(existing.job);
            existing.el.remove();
          }
          const created = createJobForSpec(op.spec, host, setElWidth, () => {});
          live.set(op.spec.id, { spec: { ...op.spec }, ...created });
          if (live.size >= 2) states.add("batched");
          if (op.spec.kind === "dom" || op.spec.kind === "dom-highlight") states.add("dom-measured");
          if (op.spec.query) states.add("highlighted");
          if (op.spec.mode === "middle") {
            if (!measureJobImmediate(created.job)) scheduleJob(created.job);
          } else {
            scheduleJob(created.job);
          }
        } else if (op.type === "update") {
          const entry = live.get(op.id);
          if (!entry) continue;
          states.add("updated");
          const prev = entry.spec;
          if (prev.text !== op.text) {
            entry.job.text = op.text;
            entry.job.emojiText = hasEmoji(op.text);
            invalidateMeasurements(entry.job, "text");
          }
          if (prev.mode !== op.mode) {
            entry.job.mode = op.mode;
            invalidateMeasurements(entry.job, "mode");
          }
          if (prev.startEllipsis !== op.startEllipsis || prev.kind !== op.kind) {
            entry.job.startEllipsis = op.startEllipsis;
            applyKindStyle(entry.el, op.kind);
            invalidateMeasurements(entry.job, "style");
          }
          if (prev.query !== op.query) {
            entry.job.query = op.query;
            invalidateMeasurements(entry.job, "query");
          }
          entry.spec = { ...prev, text: op.text, query: op.query, mode: op.mode, startEllipsis: op.startEllipsis, kind: op.kind };
          if (op.mode === "middle") {
            if (!measureJobImmediate(entry.job)) scheduleJob(entry.job);
          } else {
            scheduleJob(entry.job);
          }
        } else if (op.type === "resize") {
          const entry = live.get(op.id);
          if (!entry) continue;
          states.add("resized");
          entry.spec.width = op.width;
          setElWidth(entry.el, op.width);
          scheduleJob(entry.job);
        } else if (op.type === "unmount") {
          const entry = live.get(op.id);
          if (!entry) continue;
          states.add("unmounted");
          entry.job.active = false;
          cancelJob(entry.job);
          entry.el.remove();
          live.delete(op.id);
        } else {
          flushRaf();
        }
      }
      // Final flush to settle all surviving cells.
      flushRaf();

      const strayProbes = [...document.body.children].filter((el) => el !== host).length;
      const outcomes: CellOutcome[] = [...live.entries()]
        .sort(([a], [b]) => a - b)
        .map(([id, entry]) => {
          const s = entry.getState();
          return { id, text: s.text, cut: s.cut, verified: s.verified };
        });

      for (const entry of live.values()) {
        entry.job.active = false;
        cancelJob(entry.job);
      }
      return { outcomes, strayProbes, states };
    } finally {
      host.remove();
    }
  });
}

function finalSpecsFromOps(ops: Op[]): CellSpec[] {
  const live = new Map<number, CellSpec>();
  for (const op of ops) {
    if (op.type === "mount") live.set(op.spec.id, { ...op.spec });
    else if (op.type === "update") {
      const prev = live.get(op.id);
      if (prev) live.set(op.id, { ...prev, text: op.text, query: op.query, mode: op.mode, startEllipsis: op.startEllipsis, kind: op.kind });
    } else if (op.type === "resize") {
      const prev = live.get(op.id);
      if (prev) prev.width = op.width;
    } else if (op.type === "unmount") {
      live.delete(op.id);
    }
  }
  return [...live.values()].sort((a, b) => a.id - b.id);
}

function measureEachAlone(specs: CellSpec[]): CellOutcome[] {
  return specs.map((spec) => runHistory([{ type: "mount", spec }, { type: "flush" }]).outcomes[0]!);
}

const cellSpecArb: fc.Arbitrary<CellSpec> = fc.record({
  id: fc.integer({ min: 0, max: 5 }),
  text: fc.constantFrom(...TEXTS),
  query: fc.constantFrom(...QUERIES),
  mode: fc.constantFrom<TextTruncateMode>("middle", "end"),
  startEllipsis: fc.boolean(),
  width: fc.constantFrom(40, 100, 120, 160, 220, 400),
  kind: fc.constantFrom<CellKind>("plain", "highlight", "emoji", "dom", "dom-highlight"),
});

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({
    type: fc.constant("mount" as const),
    spec: cellSpecArb,
  }),
  fc.record({
    type: fc.constant("update" as const),
    id: fc.integer({ min: 0, max: 5 }),
    text: fc.constantFrom(...TEXTS),
    query: fc.constantFrom(...QUERIES),
    mode: fc.constantFrom<TextTruncateMode>("middle", "end"),
    startEllipsis: fc.boolean(),
    kind: fc.constantFrom<CellKind>("plain", "highlight", "emoji", "dom", "dom-highlight"),
  }),
  fc.record({
    type: fc.constant("resize" as const),
    id: fc.integer({ min: 0, max: 5 }),
    width: fc.constantFrom(40, 100, 120, 160, 220, 400),
  }),
  fc.record({
    type: fc.constant("unmount" as const),
    id: fc.integer({ min: 0, max: 5 }),
  }),
  fc.record({
    type: fc.constant("flush" as const),
  }),
);

oracleProperty<SchedulerHistory, CellOutcome[]>({
  id: "scheduler-batch-equivalence",
  owns: [
    "src/scheduler.ts#scheduleJob",
    "src/scheduler.ts#cancelJob",
    "src/scheduler.ts#measureJobImmediate",
  ],
  law: {
    statement:
      "Any order of mount, update, resize, unmount, and flush across mixed cells ends in the same cuts as measuring each surviving cell alone, and leaves no probe root in the document.",
    authority: "Batched DOM measurement invariant.",
    limits: "Uses deterministic stubbed geometry in happy-dom; browser engine shaping is checked by verify:browser.",
  },
  histories: {
    arbitrary: fc.record({ ops: fc.array(opArb, { minLength: 1, maxLength: 14 }) }),
    states: ["batched", "dom-measured", "highlighted", "updated", "resized", "unmounted"],
    runs: 40,
    fixedSeeds: [14],
    constructed: [
      {
        name: "mixed batch mount, update, resize, unmount",
        enters: ["batched", "dom-measured", "highlighted", "updated", "resized", "unmounted"],
        build: () => ({
          ops: [
            { type: "mount", spec: { id: 0, text: TEXTS[0]!, query: "oak", mode: "middle", startEllipsis: false, width: 160, kind: "highlight" } },
            { type: "mount", spec: { id: 1, text: TEXTS[4]!, query: "oak", mode: "middle", startEllipsis: false, width: 160, kind: "dom-highlight" } },
            { type: "mount", spec: { id: 2, text: TEXTS[2]!, query: undefined, mode: "end", startEllipsis: true, width: 120, kind: "emoji" } },
            { type: "flush" },
            { type: "update", id: 1, text: TEXTS[1]!, query: "final", mode: "end", startEllipsis: false, kind: "dom" },
            { type: "resize", id: 0, width: 100 },
            { type: "unmount", id: 2 },
            { type: "flush" },
          ],
        }),
      },
    ],
  },
  model: ({ ops }) => measureEachAlone(finalSpecsFromOps(ops)),
  reached: ({ ops }, trace) => {
    const entry = trace.find((o) => o.checkpoint === "result")?.value as { states: string[] } | undefined;
    return new Set(entry?.states ?? (ops.length ? [] : []));
  },
  driver: ({ ops }, observe) => {
    const res = runHistory(ops);
    observe("result", { outcomes: res.outcomes, strayProbes: res.strayProbes, states: [...res.states] });
  },
  check: (_plan, trace, owed) => {
    const res = trace.find((o) => o.checkpoint === "result")?.value as { outcomes: CellOutcome[]; strayProbes: number };
    if (res.strayProbes > 0) return violation("result", `left ${res.strayProbes} probe roots in document.body`, "no probe root left");
    return differs("result", "same cut as alone", res.outcomes, owed) ?? pass;
  },
  calibrations: [
    {
      name: "a scheduler that leaves a probe root in the document",
      law: "no probe root left",
      history: { constructed: "mixed batch mount, update, resize, unmount" },
      corrupt: (trace) => trace.map((o) => o.checkpoint === "result"
        ? { ...o, value: { ...(o.value as object), strayProbes: 1 } }
        : o),
    },
    {
      name: "a scheduler that drops a cut in a batch",
      law: "same cut as alone",
      history: { constructed: "mixed batch mount, update, resize, unmount" },
      corrupt: (trace) => trace.map((o) => o.checkpoint === "result"
        ? {
            ...o,
            value: {
              ...(o.value as { outcomes: CellOutcome[]; strayProbes: number; states: string[] }),
              outcomes: (o.value as { outcomes: CellOutcome[] }).outcomes.map((c, i) =>
                i === 0 ? { ...c, text: "corrupted" } : c),
            },
          }
        : o),
    },
  ],
});
