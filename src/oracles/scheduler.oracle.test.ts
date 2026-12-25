// @vitest-environment happy-dom
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import fc from "fast-check";
import { hasEmoji } from "../measurement.js";
import {
  cancelJob,
  flushPrePaint,
  fullTextState,
  invalidateMeasurements,
  measureJobImmediate,
  scheduleJob,
  type MeasureJob,
  type TruncationState,
} from "../scheduler.js";
import { BoundedWidthCache, type TextTruncateMode } from "../truncation.js";
import { brokenLaw, CHARACTER, DOM_STYLE, ISOLATION, type Broken, type Cell, type Shown } from "./scheduler-model.js";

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
  | { type: "requery"; id: number; query: string | undefined }
  | { type: "resize"; id: number; width: number }
  | { type: "unmount"; id: number }
  /** React commits: a component whose state changed renders and runs its layout effect. */
  | { type: "commit" }
  /** The next frame, after a commit. */
  | { type: "flush" };

interface SchedulerHistory {
  ops: Op[];
  /** What a highlight adds to a character's width, in the DOM only. */
  glow: number;
}

/** What a cell showed when it owed a settled cut. */
interface Settled {
  cell: Cell;
  shown: Shown;
}

interface Run {
  shown: Shown[];
  settled: Settled[];
  strayProbes: number;
  states: string[];
}

const TEXTS = [
  "oak-collection-spring-lookbook.pdf",
  "Halden-walnut-chair-final.glb",
  "catalog-🧑🏽‍🎨-spring-oak.pdf",
  "short",
  "0123456789-tabular-oak-final.csv",
];
// 338 and 339px put the first text (340px) where only the DOM can tell if it fits.
// 20px is narrower than the 30px marker, so even the shortest cut must report that it does not fit.
const WIDTHS = [20, 40, 100, 120, 160, 220, 338, 339, 400] as const;
const QUERIES = [undefined, "oak", "spring", "final", "lookbook", "missing"] as const;

function applyKindStyle(el: HTMLElement, kind: CellKind) {
  el.style.fontOpticalSizing = kind === "dom" || kind === "dom-highlight" ? "none" : "auto";
}

function drawnWidth(node: Element, glow: number): number {
  let lit = 0;
  for (const match of node.querySelectorAll('[data-slot="highlighted-match"]')) lit += match.textContent!.length;
  const each = CHARACTER + ((node as HTMLElement).style?.fontOpticalSizing === "none" ? DOM_STYLE : 0);
  return node.textContent!.length * each + lit * glow + (node.querySelector("bdi") ? ISOLATION : 0);
}

interface Environment {
  flushRaf: () => void;
  drainMicrotasks: () => void;
  setElWidth: (el: HTMLElement, w: number) => void;
}

function withStubbedEnvironment<T>(glow: number, fn: (environment: Environment) => T): T {
  const widths = new WeakMap<HTMLElement, number>();
  const frames: FrameRequestCallback[] = [];
  const microtasks: Array<() => void> = [];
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
  // A history runs in one task, so its commits drain the microtasks.
  globalThis.queueMicrotask = (task) => {
    microtasks.push(task);
  };
  Object.defineProperty(Element.prototype, "clientWidth", {
    configurable: true,
    get() {
      return widths.get(this as HTMLElement) ?? 0;
    },
  });
  Element.prototype.getBoundingClientRect = function () {
    const w = widths.has(this as HTMLElement) ? widths.get(this as HTMLElement)! : drawnWidth(this, glow);
    return { width: w, height: 16, top: 0, left: 0, right: w, bottom: 16, x: 0, y: 0, toJSON() {} } as DOMRect;
  };
  Range.prototype.getBoundingClientRect = function () {
    const container = this.commonAncestorContainer;
    const w = container instanceof Element ? drawnWidth(container, glow) : 0;
    return { width: w, height: 16, top: 0, left: 0, right: w, bottom: 16, x: 0, y: 0, toJSON() {} } as DOMRect;
  };
  HTMLCanvasElement.prototype.getContext = (() => ({
    font: "",
    measureText: (value: string) => ({ width: value.length * CHARACTER }),
  })) as unknown as typeof HTMLCanvasElement.prototype.getContext;

  const flushRaf = () => {
    let guard = 0;
    while (frames.length > 0 && guard < 10) {
      guard += 1;
      const cb = frames.shift()!;
      cb(0);
    }
  };

  const drainMicrotasks = () => {
    for (const task of microtasks.splice(0)) task();
  };

  try {
    return fn({ flushRaf, drainMicrotasks, setElWidth: (el, w) => widths.set(el, w) });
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
  onStateChange: () => void,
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
      const next = typeof updater === "function" ? updater(state) : updater;
      if (next !== state) onStateChange();
      state = next;
    },
  };
  return { job, el, getState: () => state };
}

function toCell({ kind, ...rest }: CellSpec): Cell {
  return { ...rest, dom: kind === "dom" || kind === "dom-highlight" };
}

function runHistory({ ops, glow }: SchedulerHistory): Run {
  return withStubbedEnvironment(glow, ({ flushRaf, drainMicrotasks, setElWidth }) => {
    const host = document.createElement("div");
    host.id = "oracle-host";
    document.body.appendChild(host);
    const live = new Map<number, { spec: CellSpec; job: MeasureJob; el: HTMLElement; getState: () => TruncationState }>();
    const states = new Set<string>();
    const settled: Settled[] = [];
    const rendering = new Set<MeasureJob>();
    // Middle-mode cells that mounted or changed: they owe their cut at the next commit.
    const owing = new Set<number>();
    const showing = (id: number): Shown => {
      const { text, cut, verified } = live.get(id)!.getState();
      return { id, text, cut, verified };
    };
    const commit = () => {
      while (rendering.size > 0) {
        const jobs = [...rendering];
        rendering.clear();
        for (const job of jobs) if (job.active) flushPrePaint(job);
      }
      drainMicrotasks();
      for (const id of owing) settled.push({ cell: toCell(live.get(id)!.spec), shown: showing(id) });
      if (owing.size > 1) states.add("settled-together");
      owing.clear();
    };
    const measure = ({ job, spec }: { job: MeasureJob; spec: CellSpec }) => {
      if (spec.mode !== "middle") {
        owing.delete(spec.id);
        scheduleJob(job);
        return;
      }
      owing.add(spec.id);
      if (!measureJobImmediate(job)) scheduleJob(job);
    };

    try {
      for (const op of ops) {
        if (op.type === "mount") {
          const existing = live.get(op.spec.id);
          if (existing) {
            existing.job.active = false;
            cancelJob(existing.job);
            existing.el.remove();
          }
          const created = createJobForSpec(op.spec, host, setElWidth, () => rendering.add(created.job));
          live.set(op.spec.id, { spec: { ...op.spec }, ...created });
          if (live.size >= 2) states.add("batched");
          if (op.spec.kind === "dom" || op.spec.kind === "dom-highlight") states.add("dom-measured");
          if (op.spec.query) states.add("highlighted");
          measure(live.get(op.spec.id)!);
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
            if (!op.query) entry.job.lastHasMatch = false;
            invalidateMeasurements(entry.job, "query");
          }
          entry.spec = { ...prev, text: op.text, query: op.query, mode: op.mode, startEllipsis: op.startEllipsis, kind: op.kind };
          measure(entry);
        } else if (op.type === "requery") {
          const entry = live.get(op.id);
          if (!entry || entry.spec.query === op.query) continue;
          states.add("requeried");
          entry.spec = { ...entry.spec, query: op.query };
          entry.job.query = op.query;
          if (!op.query) entry.job.lastHasMatch = false;
          invalidateMeasurements(entry.job, "query");
          measure(entry);
        } else if (op.type === "resize") {
          const entry = live.get(op.id);
          if (!entry) continue;
          states.add("resized");
          // The resize observer settles a new width in the next frame.
          owing.delete(op.id);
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
          owing.delete(op.id);
          live.delete(op.id);
        } else {
          commit();
          if (op.type === "flush") {
            flushRaf();
            commit();
          }
        }
      }
      commit();
      flushRaf();
      commit();

      const strayProbes = [...document.body.children].filter((el) => el !== host).length;
      const ids = [...live.keys()].sort((a, b) => a - b);
      const shown = ids.map(showing);
      ids.forEach((id, index) => settled.push({ cell: toCell(live.get(id)!.spec), shown: shown[index]! }));

      for (const entry of live.values()) {
        entry.job.active = false;
        cancelJob(entry.job);
      }
      return { shown, settled, strayProbes, states: [...states] };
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
    } else if (op.type === "requery") {
      const prev = live.get(op.id);
      if (prev) live.set(op.id, { ...prev, query: op.query });
    } else if (op.type === "resize") {
      const prev = live.get(op.id);
      if (prev) prev.width = op.width;
    } else if (op.type === "unmount") {
      live.delete(op.id);
    }
  }
  return [...live.values()].sort((a, b) => a.id - b.id);
}

function measureEachAlone(specs: CellSpec[], glow: number): Shown[] {
  return specs.map((spec) => runHistory({ ops: [{ type: "mount", spec }], glow }).shown[0]!);
}

const cellSpecArb: fc.Arbitrary<CellSpec> = fc.record({
  id: fc.integer({ min: 0, max: 5 }),
  text: fc.constantFrom(...TEXTS),
  query: fc.constantFrom(...QUERIES),
  mode: fc.constantFrom<TextTruncateMode>("middle", "end"),
  startEllipsis: fc.boolean(),
  width: fc.constantFrom(...WIDTHS),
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
    type: fc.constant("requery" as const),
    id: fc.integer({ min: 0, max: 5 }),
    query: fc.constantFrom(...QUERIES),
  }),
  fc.record({ type: fc.constant("commit" as const) }),
  fc.record({
    type: fc.constant("resize" as const),
    id: fc.integer({ min: 0, max: 5 }),
    width: fc.constantFrom(...WIDTHS),
  }),
  fc.record({
    type: fc.constant("unmount" as const),
    id: fc.integer({ min: 0, max: 5 }),
  }),
  fc.record({
    type: fc.constant("flush" as const),
  }),
);

const LAWS = {
  "whole text": (shown: Shown) => ({ ...shown, text: "...", cut: { prefixEnd: 0, suffixStart: 1 } }),
  "a real cut": (shown: Shown) => ({ ...shown, text: `${shown.text}.` }),
  fits: ({ id, cut }: Shown) => {
    const text = TEXTS[0]!;
    const suffixStart = cut!.prefixEnd + 1;
    return { id, text: `${text.slice(0, cut!.prefixEnd)}...${text.slice(suffixStart)}`, cut: { ...cut!, suffixStart }, verified: true };
  },
  longest: (shown: Shown) => ({ ...shown, text: "...", cut: { prefixEnd: 0, suffixStart: TEXTS[0]!.length } }),
  verified: (shown: Shown) => ({ ...shown, verified: !shown.verified }),
} satisfies Partial<Record<Broken["law"], (shown: Shown) => Shown>>;

const resultOf = (trace: ReadonlyArray<{ checkpoint: string; value: unknown }>) =>
  trace.find(({ checkpoint }) => checkpoint === "result")!.value as Run & { alone: Shown[] };

oracleProperty<SchedulerHistory, CellSpec[]>({
  id: "scheduler-batch-equivalence",
  owns: [
    "src/scheduler.ts#scheduleJob",
    "src/scheduler.ts#cancelJob",
    "src/scheduler.ts#measureJobImmediate",
    "src/scheduler.ts#flushPrePaint",
    "src/scheduler.ts#invalidateMeasurements",
  ],
  law: {
    statement:
      "After any order of mount, update, query change, resize and unmount, every surviving cell shows the whole text when it fits and otherwise a cut that fits, misses no longer one that surely fits, and says truthfully whether the DOM verified it. A middle-mode cell that mounted or changed shows it at the next commit, before any frame. The cuts are those of measuring each cell alone, and no probe root is left in the document.",
    authority: "README.md (modes, highlights, first paint) and the batched DOM measurement invariant.",
    limits:
      "Uses a fake font in happy-dom; browser shaping is checked by verify:browser. Where a highlight makes a longer cut narrower, the search may stop at a shorter one.",
  },
  histories: {
    arbitrary: fc.record({
      ops: fc.array(opArb, { minLength: 1, maxLength: 14 }),
      glow: fc.constantFrom(-0.5, 1, 14),
    }),
    states: ["batched", "dom-measured", "highlighted", "updated", "requeried", "resized", "unmounted", "settled-together"],
    runs: 40,
    fixedSeeds: [14],
    constructed: [
      {
        name: "mixed batch mount, update, resize, unmount",
        enters: ["batched", "dom-measured", "highlighted", "updated", "resized", "unmounted"],
        build: () => ({
          glow: 1,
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
      {
        // "lookbook" lights more characters of the same cut than "oak", so widths kept from "oak" overflow.
        name: "only the query changes",
        enters: ["highlighted", "dom-measured", "requeried", "settled-together"],
        build: () => ({
          glow: 14,
          ops: [
            { type: "mount", spec: { id: 0, text: TEXTS[0]!, query: "oak", mode: "middle", startEllipsis: false, width: 220, kind: "highlight" } },
            { type: "mount", spec: { id: 1, text: TEXTS[0]!, query: "oak", mode: "middle", startEllipsis: false, width: 220, kind: "dom-highlight" } },
            { type: "commit" },
            { type: "requery", id: 0, query: "missing" },
            { type: "requery", id: 1, query: "lookbook" },
            { type: "commit" },
            { type: "requery", id: 0, query: "lookbook" },
            { type: "requery", id: 1, query: undefined },
          ],
        }),
      },
      {
        name: "a highlighted marker wider than the box",
        enters: ["highlighted"],
        build: () => ({
          glow: 14,
          ops: [
            { type: "mount", spec: { id: 0, text: TEXTS[0]!, query: "oak", mode: "middle", startEllipsis: false, width: 40, kind: "highlight" } },
            { type: "mount", spec: { id: 1, text: TEXTS[0]!, query: "oak", mode: "middle", startEllipsis: false, width: 20, kind: "highlight" } },
          ],
        }),
      },
      {
        name: "only the DOM can tell that the whole text fits",
        enters: ["highlighted"],
        build: () => ({
          glow: -0.5,
          ops: [
            { type: "mount", spec: { id: 0, text: TEXTS[0]!, query: "oak", mode: "middle", startEllipsis: false, width: 339, kind: "highlight" } },
            { type: "mount", spec: { id: 1, text: TEXTS[0]!, query: "oak", mode: "middle", startEllipsis: false, width: 338, kind: "highlight" } },
          ],
        }),
      },
      {
        name: "the first waiting cell leaves before the batch runs",
        enters: ["dom-measured", "unmounted", "settled-together"],
        build: () => ({
          glow: 1,
          ops: [
            ...[0, 1, 2].map((id): Op => ({ type: "mount", spec: { id, text: TEXTS[id]!, query: undefined, mode: "middle", startEllipsis: false, width: 120, kind: "dom" } })),
            { type: "unmount", id: 0 },
            { type: "commit" },
          ],
        }),
      },
    ],
  },
  model: ({ ops }) => finalSpecsFromOps(ops),
  reached: (_history, trace) => resultOf(trace).states,
  driver: (history, observe) => {
    const alone = measureEachAlone(finalSpecsFromOps(history.ops), history.glow);
    observe("result", { ...runHistory(history), alone });
  },
  check: ({ glow }, trace, owed) => {
    const { shown, settled, strayProbes, alone } = resultOf(trace);
    if (strayProbes > 0) return violation("result", `left ${strayProbes} probe roots in document.body`, "no probe root left");
    const missing = differs("result", "surviving cells", shown.map(({ id }) => id), owed.map(({ id }) => id));
    if (missing) return missing;
    for (const { cell, shown: at } of settled) {
      const broken = brokenLaw(cell, at, glow);
      if (broken) return violation("result", broken.detail, broken.law);
    }
    return differs("result", "same cut as alone", shown, alone) ?? pass;
  },
  calibrations: [
    {
      name: "a scheduler that leaves a probe root in the document",
      law: "no probe root left",
      history: { constructed: "mixed batch mount, update, resize, unmount" },
      corrupt: (trace) => trace.map((o) => ({ ...o, value: { ...resultOf(trace), strayProbes: 1 } })),
    },
    {
      name: "a scheduler that drops a cut in a batch",
      law: "same cut as alone",
      history: { constructed: "mixed batch mount, update, resize, unmount" },
      corrupt: (trace) => {
        const result = resultOf(trace);
        return trace.map((o) => ({ ...o, value: { ...result, shown: result.shown.map((c, i) => (i === 0 ? { ...c, text: "corrupted" } : c)) } }));
      },
    },
    ...(Object.keys(LAWS) as Array<keyof typeof LAWS>).map((law) => ({
      name: `a first cell that breaks: ${law}`,
      law,
      history: { constructed: law === "whole text" ? "only the DOM can tell that the whole text fits" : "mixed batch mount, update, resize, unmount" },
      corrupt: (trace: ReadonlyArray<{ checkpoint: string; value: unknown }>) => {
        const result = resultOf(trace);
        const [first, ...rest] = result.settled;
        return trace.map((o) => ({ ...o, value: { ...result, settled: [{ ...first!, shown: LAWS[law](first!.shown) }, ...rest] } }));
      },
    })),
  ],
});
