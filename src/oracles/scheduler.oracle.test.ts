// @vitest-environment happy-dom
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import fc from "fast-check";
import { hasEmoji } from "../measurement.js";
import {
  cancelJob,
  fitsRenderedWidth,
  flushPrePaint,
  fullTextState,
  invalidateMeasurements,
  liftClip,
  measureJobImmediate,
  scheduleJob,
  type MeasureJob,
  type TruncationState,
} from "../scheduler.js";
import { BoundedWidthCache, type TextTruncateMode } from "../truncation.js";
import {
  brokenLaw,
  CHARACTER,
  DOM_STYLE,
  followsResolution,
  framesAllowed,
  ISOLATION,
  owesClip,
  settlesAtOnce,
  type Broken,
  type Cell,
  type Painted,
  type Shown,
  type Wait,
} from "./scheduler-model.js";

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
  /** The document's fonts change: every cell clips and measures again in the next frame. */
  | { type: "fonts" }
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

/** A cell the browser paints, or one that left: the inline overflow of its root, and does it owe the temporary clip? */
interface Clip {
  id: number;
  owed: boolean;
  overflow: string;
}

/** A settled cell, and whether it listens for device pixel ratio changes. */
interface Listening {
  cell: Cell;
  listens: boolean;
}

/** What an immediate measurement told its caller, and the box the cell was already cut for. */
interface Answer {
  cell: Cell;
  measuredFor: number | undefined;
  answer: unknown;
}

/** The frames pending after a commit, and the cells that wait for one. */
interface Frames {
  waits: Wait[];
  pending: number;
}

/** What asking for the cut of a cell that left did. */
interface Late {
  id: number;
  rendered: boolean;
  /** Frames and microtasks it queued. */
  queued: number;
}

interface Run {
  shown: Shown[];
  answers: Answer[];
  frames: Frames[];
  late: Late[];
  /** What the scheduler threw; the history stops there. */
  errors: string[];
  settled: Settled[];
  clips: Clip[];
  listening: Listening[];
  /** Overflow writes that neither put nor lifted a clip. */
  idleWrites: number;
  /** `resolutionNeedChanged` calls with the need unchanged. */
  idleNotices: number;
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
// 0px is a hidden box.
const WIDTHS = [0, 20, 40, 100, 120, 160, 220, 338, 339, 400] as const;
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
  pendingFrames: () => number;
  pendingMicrotasks: () => number;
  setElWidth: (el: HTMLElement, w: number) => void;
}

function withStubbedEnvironment<T>(glow: number, fn: (environment: Environment) => T): T {
  const widths = new WeakMap<HTMLElement, number>();
  const frames = new Map<number, FrameRequestCallback>();
  let lastFrame = 0;
  const microtasks: Array<() => void> = [];
  const origRaf = window.requestAnimationFrame;
  const origCancel = window.cancelAnimationFrame;
  const origClientWidth = Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth");
  const origRect = Element.prototype.getBoundingClientRect;
  const origRangeRect = Range.prototype.getBoundingClientRect;
  const origGetContext = HTMLCanvasElement.prototype.getContext;
  const origQueueMicrotask = globalThis.queueMicrotask;

  window.requestAnimationFrame = (cb) => {
    lastFrame += 1;
    frames.set(lastFrame, cb);
    return lastFrame;
  };
  window.cancelAnimationFrame = (id) => {
    frames.delete(id);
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
    while (frames.size > 0 && guard < 10) {
      guard += 1;
      const [id, cb] = frames.entries().next().value!;
      frames.delete(id);
      cb(0);
    }
  };

  const drainMicrotasks = () => {
    while (microtasks.length > 0) microtasks.shift()!();
  };

  try {
    return fn({
      flushRaf,
      drainMicrotasks,
      pendingFrames: () => frames.size,
      pendingMicrotasks: () => microtasks.length,
      setElWidth: (el, w) => widths.set(el, w),
    });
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

interface LiveCell {
  spec: CellSpec;
  job: MeasureJob;
  el: HTMLElement;
  getState: () => TruncationState;
  /** The component's layout effect after a render. */
  layoutEffect: () => void;
  clip: () => void;
  /** The root's inline overflow: "hidden" is the clip, "" is none. */
  overflow: () => string;
  /** Subscribes or unsubscribes, as the component does when the need may have changed. */
  syncResolutionNeed: () => void;
  listens: () => boolean;
}

interface Hooks {
  setElWidth: (el: HTMLElement, w: number) => void;
  onStateChange: (cell: LiveCell) => void;
  onIdleWrite: () => void;
  onIdleNotice: () => void;
}

function createCell(spec: CellSpec, host: HTMLElement, hooks: Hooks): LiveCell {
  const el = document.createElement("span");
  applyKindStyle(el, spec.kind);
  host.appendChild(el);
  hooks.setElWidth(el, spec.width);
  const style = el.style;
  Object.defineProperty(el, "style", {
    value: new Proxy(style, {
      get: (target, key) => Reflect.get(target, key, target),
      set: (target, key, value) => {
        if (key === "overflow" && target.overflow === value) hooks.onIdleWrite();
        return Reflect.set(target, key, value, target);
      },
    }),
  });
  let state = fullTextState(spec.text);
  let listens = false;
  let known = "";
  const need = () => `${job.lastNeedsDOM}:${job.lastHasMatch}`;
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
      if (next !== state) hooks.onStateChange(cell);
      state = next;
    },
    resolutionNeedChanged: () => {
      if (need() === known) hooks.onIdleNotice();
      cell.syncResolutionNeed();
    },
  };
  const cell: LiveCell = {
    spec: { ...spec },
    job,
    el,
    getState: () => state,
    layoutEffect: () => {
      job.renderedWidth = state.measured ? state.measuredWidth : undefined;
      if (job.clipOverride && state.measured && fitsRenderedWidth(job)) liftClip(job);
      flushPrePaint(job);
    },
    clip: () => {
      if (job.clipOverride) return;
      el.style.overflow = "hidden";
      job.clipOverride = true;
    },
    overflow: () => style.overflow,
    syncResolutionNeed: () => {
      known = need();
      listens = job.emojiText || job.lastNeedsDOM || job.lastHasMatch;
    },
    listens: () => listens,
  };
  cell.syncResolutionNeed();
  return cell;
}

function toCell({ kind, ...rest }: CellSpec): Cell {
  return { ...rest, dom: kind === "dom" || kind === "dom-highlight" };
}

function runHistory({ ops, glow }: SchedulerHistory): Run {
  return withStubbedEnvironment(glow, ({ flushRaf, drainMicrotasks, pendingFrames, pendingMicrotasks, setElWidth }) => {
    const host = document.createElement("div");
    host.id = "oracle-host";
    document.body.appendChild(host);
    const live = new Map<number, LiveCell>();
    const states = new Set<string>();
    const settled: Settled[] = [];
    const clips: Clip[] = [];
    const listening: Listening[] = [];
    const answers: Answer[] = [];
    const frames: Frames[] = [];
    const late: Late[] = [];
    const errors: string[] = [];
    let idleWrites = 0;
    let idleNotices = 0;
    const rendering = new Set<LiveCell>();
    // Middle-mode cells that mounted or changed: they owe their cut at the next commit.
    const owing = new Set<number>();
    // What each cell has on screen, where the operations alone tell it.
    const painted = new Map<number, Painted>();
    // The box each cell's present inputs were last cut for.
    const measuredFor = new Map<number, number>();
    const waits = new Map<number, Wait>();
    // Cells that joined the batch of the next commit, which also takes them off the frame.
    const queued = new Set<number>();
    const hooks: Hooks = {
      setElWidth,
      onStateChange: (cell) => rendering.add(cell),
      onIdleWrite: () => (idleWrites += 1),
      onIdleNotice: () => (idleNotices += 1),
    };
    const showing = (id: number): Shown => {
      const { text, cut, verified } = live.get(id)!.getState();
      return { id, text, cut, verified };
    };
    // A cell that owes its cut now waits for the frame instead: whether the
    // next commit already shows a cut for this box is not promised.
    const defer = (id: number) => {
      if (owing.delete(id)) painted.delete(id);
    };
    const settle = (id: number) => {
      const cell = live.get(id)!;
      if (cell.spec.width > 0) {
        painted.set(id, { fitted: cell.spec.width, stale: false });
        measuredFor.set(id, cell.spec.width);
        clips.push({ id, owed: false, overflow: cell.overflow() });
      } else {
        // Hidden: it paints nothing, so whether a clip stays until it is shown is not promised.
        painted.delete(id);
        measuredFor.delete(id);
        settled.push({ cell: toCell(cell.spec), shown: showing(id) });
        if (cell.getState().text === cell.spec.text) states.add("hidden-whole");
      }
      listening.push({ cell: toCell(cell.spec), listens: cell.listens() });
      states.add(cell.listens() ? "follows-resolution" : "ignores-resolution");
    };
    const release = (cell: LiveCell) => {
      cell.job.active = false;
      if (cell.overflow() === "hidden") states.add("left-while-clipped");
      liftClip(cell.job);
      clips.push({ id: cell.spec.id, owed: false, overflow: cell.overflow() });
      cancelJob(cell.job);
      cell.el.remove();
      for (const map of [owing, painted, measuredFor, waits, queued, live]) map.delete(cell.spec.id);
      const before = { state: cell.getState(), queued: pendingFrames() + pendingMicrotasks() };
      // Its answer is free: a caller that hears false calls scheduleJob, which must do nothing either.
      measureJobImmediate(cell.job);
      scheduleJob(cell.job);
      late.push({
        id: cell.spec.id,
        rendered: cell.getState() !== before.state,
        queued: pendingFrames() + pendingMicrotasks() - before.queued,
      });
    };
    const commit = () => {
      while (rendering.size > 0) {
        const cells = [...rendering];
        rendering.clear();
        for (const cell of cells) if (cell.job.active) cell.layoutEffect();
      }
      drainMicrotasks();
      for (const id of owing) {
        settled.push({ cell: toCell(live.get(id)!.spec), shown: showing(id) });
        settle(id);
      }
      if (owing.size > 1) states.add("settled-together");
      for (const id of queued) if (owing.has(id)) waits.delete(id);
      queued.clear();
      owing.clear();
      frames.push({ waits: [...waits.values()], pending: pendingFrames() });
      states.add(pendingFrames() > 0 ? "frame-pending" : "no-frame-pending");
      for (const [id, screen] of painted) {
        const cell = live.get(id)!;
        if (!owesClip(screen, cell.spec.width)) continue;
        clips.push({ id, owed: true, overflow: cell.overflow() });
        if (cell.overflow() === "hidden") states.add(screen.stale ? "clipped-for-fonts" : "clipped-for-width");
      }
    };
    const frame = () => {
      commit();
      flushRaf();
      // The frame measured every cell at its present width, so the commit after it owes no clip.
      painted.clear();
      waits.clear();
      commit();
      for (const id of live.keys()) settle(id);
    };
    // React commits a cell's own render before the cell's next one.
    const commitPendingRender = (cell: LiveCell) => {
      if (rendering.has(cell)) commit();
    };
    const measure = ({ job, spec }: LiveCell) => {
      if (spec.mode !== "middle") {
        defer(spec.id);
        scheduleJob(job);
        waits.set(spec.id, queued.has(spec.id) ? "maybe" : "owed");
        return;
      }
      const { id } = spec;
      const cell = toCell(spec);
      const before = measuredFor.get(id);
      const answer: unknown = measureJobImmediate(job);
      answers.push({ cell, measuredFor: before, answer });
      if (answer === true) settled.push({ cell, shown: showing(id) });
      if (!answer) scheduleJob(job);
      if (cell.width <= 0) {
        defer(id);
        waits.set(id, "owed");
        return;
      }
      owing.add(id);
      if (settlesAtOnce(cell, before)) {
        // An earlier request for a frame may stand.
        if (waits.has(id)) waits.set(id, "maybe");
        measuredFor.set(id, cell.width);
        if (answer === true) states.add(before === cell.width ? "already-measured" : "settled-at-once");
      } else {
        queued.add(id);
        if (answer === false) states.add("left-to-the-batch");
      }
    };

    try {
      try {
        for (const op of ops) {
          if (op.type === "mount") {
            const existing = live.get(op.spec.id);
            if (existing) release(existing);
            live.set(op.spec.id, createCell(op.spec, host, hooks));
            if (live.size >= 2) states.add("batched");
            if (op.spec.kind === "dom" || op.spec.kind === "dom-highlight") states.add("dom-measured");
            if (op.spec.query) states.add("highlighted");
            measure(live.get(op.spec.id)!);
          } else if (op.type === "update") {
            const entry = live.get(op.id);
            if (!entry) continue;
            commitPendingRender(entry);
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
            if (
              prev.text !== op.text || prev.mode !== op.mode || prev.startEllipsis !== op.startEllipsis
              || prev.kind !== op.kind || prev.query !== op.query
            ) measuredFor.delete(op.id);
            entry.spec = { ...prev, text: op.text, query: op.query, mode: op.mode, startEllipsis: op.startEllipsis, kind: op.kind };
            if (prev.text !== op.text || (prev.query !== op.query && !op.query)) entry.syncResolutionNeed();
            measure(entry);
          } else if (op.type === "requery") {
            const entry = live.get(op.id);
            if (!entry || entry.spec.query === op.query) continue;
            commitPendingRender(entry);
            states.add("requeried");
            entry.spec = { ...entry.spec, query: op.query };
            measuredFor.delete(op.id);
            entry.job.query = op.query;
            if (!op.query) entry.job.lastHasMatch = false;
            invalidateMeasurements(entry.job, "query");
            if (!op.query) entry.syncResolutionNeed();
            measure(entry);
          } else if (op.type === "resize") {
            const entry = live.get(op.id);
            if (!entry) continue;
            states.add("resized");
            // The resize observer reports after React committed, and settles the new width in the next frame.
            commit();
            entry.spec.width = op.width;
            setElWidth(entry.el, op.width);
            if (op.width < (entry.job.renderedWidth ?? entry.job.completedWidth ?? 0)) entry.clip();
            scheduleJob(entry.job);
            waits.set(op.id, "owed");
          } else if (op.type === "unmount") {
            const entry = live.get(op.id);
            if (!entry) continue;
            states.add("unmounted");
            release(entry);
          } else if (op.type === "fonts") {
            // The browser reports loaded fonts in a task of its own, after React committed.
            commit();
            measuredFor.clear();
            for (const [id, entry] of live) {
              entry.clip();
              invalidateMeasurements(entry.job, "style");
              scheduleJob(entry.job, true);
              waits.set(id, "owed");
              const screen = painted.get(id);
              if (screen) screen.stale = true;
            }
          } else if (op.type === "flush") {
            frame();
          } else {
            commit();
          }
        }
        frame();
      } catch (err) {
        errors.push(String(err));
      }

      const strayProbes = [...document.body.children].filter((el) => el !== host).length;
      const ids = [...live.keys()].sort((a, b) => a - b);
      const shown = ids.map(showing);
      ids.forEach((id, index) => settled.push({ cell: toCell(live.get(id)!.spec), shown: shown[index]! }));

      return { shown, answers, frames, late, errors, settled, clips, listening, idleWrites, idleNotices, strayProbes, states: [...states] };
    } finally {
      // The scheduler's queues are module state: leave none of it to the next history.
      for (const entry of live.values()) {
        entry.job.active = false;
        cancelJob(entry.job);
      }
      while (pendingMicrotasks() > 0) {
        try {
          drainMicrotasks();
        } catch {
          // An error is already in the run, or the history threw.
        }
      }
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

function measureEachAlone(specs: CellSpec[], glow: number): { alone: Shown[]; errors: string[] } {
  const runs = specs.map((spec) => runHistory({ ops: [{ type: "mount", spec }], glow }));
  return {
    alone: runs.map(({ shown }) => shown[0]!),
    errors: runs.flatMap(({ errors }, index) => errors.map((error) => `cell ${specs[index]!.id} measured alone: ${error}`)),
  };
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
  fc.record({ type: fc.constant("fonts" as const) }),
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

type Result = Run & { alone: Shown[] };

const flip = <T,>(items: T[], picked: (item: T) => boolean, change: (item: T) => T): T[] => {
  const at = items.findIndex(picked);
  return items.map((item, index) => (index === at ? change(item) : item));
};

const SHORT_CELL = { id: 0, text: "short", query: undefined, mode: "middle", startEllipsis: false } as const;
const restyleShort = (kind: CellKind): Op => ({ type: "update", ...SHORT_CELL, kind });

/** Operations that reach a cell whose own render is pending: React commits that render first. */
const PENDING_RENDER_HISTORIES: Array<{ name: string; enters: string[]; build: () => SchedulerHistory }> = [
  {
    name: "a box widens and its cell updates before the first render commits",
    enters: ["resized", "updated", "clipped-for-width"],
    build: () => ({
      glow: 1,
      ops: [
        { type: "mount", spec: { ...SHORT_CELL, width: 100, kind: "plain" } },
        { type: "resize", id: 0, width: 400 },
        restyleShort("plain"),
        { type: "commit" },
        { type: "resize", id: 0, width: 160 },
        { type: "commit" },
      ],
    }),
  },
  {
    name: "a box narrows and its cell updates before the first render commits",
    enters: ["resized", "updated"],
    build: () => ({
      glow: 1,
      ops: [
        { type: "mount", spec: { ...SHORT_CELL, width: 400, kind: "plain" } },
        { type: "resize", id: 0, width: 100 },
        restyleShort("plain"),
        { type: "commit" },
        { type: "resize", id: 0, width: 100 },
        { type: "flush" },
      ],
    }),
  },
  {
    name: "a cell updates twice before its render commits",
    enters: ["resized", "updated"],
    build: () => ({
      glow: 1,
      ops: [
        { type: "mount", spec: { ...SHORT_CELL, width: 400, kind: "plain" } },
        { type: "resize", id: 0, width: 100 },
        restyleShort("dom"),
        restyleShort("plain"),
        { type: "commit" },
        { type: "resize", id: 0, width: 100 },
      ],
    }),
  },
];

/** What an immediate measurement settles, and which frame stays pending after it. */
const SETTLING_HISTORIES: typeof PENDING_RENDER_HISTORIES = [
  {
    name: "hidden boxes are shown and hidden again",
    enters: ["resized", "updated", "hidden-whole", "left-to-the-batch", "settled-at-once", "frame-pending"],
    build: () => {
      const cells = (["plain", "dom"] as const).map((kind, id) => ({ id, text: TEXTS[0]!, query: undefined, mode: "middle" as const, startEllipsis: false, kind }));
      const resize = (width: number) => cells.map(({ id }): Op => ({ type: "resize", id, width }));
      const change = (text: string) => cells.map((cell): Op => ({ type: "update", ...cell, text }));
      const flush: Op = { type: "flush" };
      return {
        glow: 1,
        ops: [
          ...cells.map((cell): Op => ({ type: "mount", spec: { ...cell, width: 0 } })),
          flush, ...resize(160), flush, ...change(TEXTS[1]!), { type: "commit" }, ...resize(0), ...change(TEXTS[0]!), flush, ...resize(160),
        ],
      };
    },
  },
  {
    name: "an update changes nothing",
    enters: ["updated", "already-measured", "no-frame-pending"],
    build: () => ({
      glow: 1,
      ops: (["plain", "dom"] as const).flatMap((kind, id): Op[] => {
        const cell = { id, text: TEXTS[0]!, query: undefined, mode: "middle" as const, startEllipsis: false, kind };
        return [{ type: "mount", spec: { ...cell, width: 160 } }, { type: "commit" }, { type: "update", ...cell }, { type: "commit" }];
      }),
    }),
  },
  {
    // Cells 0 and 1 wait for a frame, cell 2 settles in its commit: only the last waiting cell takes the frame along.
    name: "cells come and go while a frame is pending",
    enters: ["batched", "unmounted", "dom-measured", "frame-pending", "no-frame-pending"],
    build: () => {
      const mount = (id: number, mode: TextTruncateMode, kind: CellKind): Op => ({
        type: "mount",
        spec: { id, text: TEXTS[0]!, query: undefined, mode, startEllipsis: false, width: 160, kind },
      });
      const commit: Op = { type: "commit" };
      return {
        glow: 1,
        ops: [
          mount(0, "end", "plain"), mount(1, "end", "plain"), mount(2, "middle", "dom"), commit,
          { type: "unmount", id: 0 }, commit, { type: "unmount", id: 1 }, commit,
          mount(0, "end", "plain"), commit, { type: "fonts" }, commit,
        ],
      };
    },
  },
];

/** A wrong answer that a law must reject, with the history that shows it. */
interface Fault {
  name: string;
  law: string;
  history: string;
  corrupt: (result: Result) => Partial<Run>;
}

/** For each law of the clip and of the resolution need. */
const CLIP_AND_NEED_FAULTS: Fault[] = [
  {
    name: "a scheduler that lifts the clip of a narrowed box before it measured",
    law: "clipped until measured",
    history: "boxes narrow and fonts change",
    corrupt: ({ clips }) => ({ clips: flip(clips, ({ owed }) => owed, (clip) => ({ ...clip, overflow: "" })) }),
  },
  {
    name: "a scheduler that leaves the clip on a settled cell",
    law: "clip lifted",
    history: "boxes narrow and fonts change",
    corrupt: ({ clips }) => ({ clips: flip(clips, ({ owed }) => !owed, (clip) => ({ ...clip, overflow: "hidden" })) }),
  },
  {
    name: "a scheduler that lifts the clip by writing another overflow",
    law: "clip lifted",
    history: "boxes narrow and fonts change",
    corrupt: ({ clips }) => ({ clips: flip(clips, ({ owed }) => !owed, (clip) => ({ ...clip, overflow: "visible" })) }),
  },
  {
    name: "a scheduler that lifts a clip that is not there",
    law: "no idle overflow write",
    history: "boxes narrow and fonts change",
    corrupt: () => ({ idleWrites: 1 }),
  },
  ...[true, false].map((listens) => ({
    name: listens ? "a scheduler that never reports that the DOM is needed" : "a scheduler that never reports that the DOM is not needed",
    law: "listens when the DOM measures",
    history: "the DOM is needed, then not",
    corrupt: ({ listening }: Result) => ({ listening: flip(listening, (at) => at.listens === listens, (at) => ({ ...at, listens: !listens })) }),
  })),
  {
    name: "a scheduler that reports an unchanged need",
    law: "told only of a changed need",
    history: "the DOM is needed, then not",
    corrupt: () => ({ idleNotices: 1 }),
  },
];

/** For each law of the immediate measurement and of the pending frame. */
const SETTLING_FAULTS: Fault[] = [
  ...[true, false].map((answer): Fault => ({
    name: answer ? "a scheduler that says a settled cell still waits" : "a scheduler that says a waiting cell settled",
    law: "says whether it settled",
    history: "hidden boxes are shown and hidden again",
    corrupt: ({ answers }) => ({ answers: flip(answers, (at) => at.answer === answer, (at) => ({ ...at, answer: !answer })) }),
  })),
  {
    name: "a scheduler that says the DOM verified a hidden cell",
    law: "whole text",
    history: "hidden boxes are shown and hidden again",
    corrupt: ({ settled }) => ({ settled: flip(settled, ({ cell }) => cell.width <= 0, (at) => ({ ...at, shown: { ...at.shown, verified: true } })) }),
  },
  {
    name: "a scheduler that keeps a hidden cell listening for its style",
    law: "listens when the DOM measures",
    history: "hidden boxes are shown and hidden again",
    corrupt: ({ listening }) => ({ listening: flip(listening, ({ cell }) => cell.width <= 0 && cell.dom, (at) => ({ ...at, listens: true })) }),
  },
  {
    name: "a scheduler that throws",
    law: "never throws",
    history: "an update changes nothing",
    corrupt: () => ({ errors: ["TypeError"] }),
  },
  {
    name: "a scheduler that cancels the frame a cell waits for",
    law: "one frame while a cell waits",
    history: "cells come and go while a frame is pending",
    corrupt: ({ frames }) => ({ frames: flip(frames, ({ waits }) => waits.includes("owed"), (at) => ({ ...at, pending: 0 })) }),
  },
  {
    name: "a scheduler that leaves a frame nobody waits for",
    law: "one frame while a cell waits",
    history: "cells come and go while a frame is pending",
    corrupt: ({ frames }) => ({ frames: flip(frames, ({ waits }) => waits.length === 0, (at) => ({ ...at, pending: 1 })) }),
  },
  {
    name: "a scheduler that asks for a second frame",
    law: "one frame while a cell waits",
    history: "cells come and go while a frame is pending",
    corrupt: ({ frames }) => ({ frames: flip(frames, ({ waits }) => waits.includes("owed"), (at) => ({ ...at, pending: 2 })) }),
  },
  ...([{ rendered: true }, { queued: 1 }] satisfies Array<Partial<Late>>).map((change): Fault => ({
    name: `a scheduler that works for a cell that left: ${Object.keys(change)[0]}`,
    law: "leaves a cell that left alone",
    history: "cells come and go while a frame is pending",
    corrupt: ({ late }) => ({ late: flip(late, () => true, (at) => ({ ...at, ...change })) }),
  })),
];

const resultOf = (trace: ReadonlyArray<{ checkpoint: string; value: unknown }>) =>
  trace.find(({ checkpoint }) => checkpoint === "result")!.value as Result;

oracleProperty<SchedulerHistory, CellSpec[]>({
  id: "scheduler-batch-equivalence",
  owns: [
    "src/scheduler.ts#scheduleJob",
    "src/scheduler.ts#cancelJob",
    "src/scheduler.ts#cancelIdleFrame",
    "src/scheduler.ts#measureJobImmediate",
    "src/scheduler.ts#flushPrePaint",
    "src/scheduler.ts#invalidateMeasurements",
    "src/scheduler.ts#liftClip",
    "src/scheduler.ts#setResolutionNeed",
  ],
  law: {
    statement:
      "After any order of mount, update, query change, resize, font change and unmount, every surviving cell shows the whole text when it fits and otherwise a cut that fits, misses no longer one that surely fits, and says truthfully whether the DOM verified it. A middle-mode cell that mounted or changed shows it at the next commit, before any frame. The cuts are those of measuring each cell alone, and no probe root is left in the document. A cell whose string was cut for a wider box, or before the fonts changed, is clipped at every commit until it is measured again; a settled cell and one that left are not, and nothing else writes its overflow. A settled cell listens for device pixel ratio changes exactly when its widths come from the DOM (emoji, a style Canvas cannot measure, or a match), and is told of a changed need only when it changed. A hidden cell (no width) shows its whole text, unverified, until a frame finds it shown. An immediate measurement never throws and, for a mounted cell, answers true exactly when the cell has its cut at once: Canvas measures it, or it was already cut for this box. After every commit one frame is pending while a cell waits for it, and none when no cell does. A cell that left renders nothing and queues nothing.",
    authority: "README.md (modes, highlights, first paint, truncation after a zero-width interval), the batched DOM measurement invariant, and the contracts of `liftClip`, `commitZeroWidth`, `measureJobImmediate` and `MeasureJob.resolutionNeedChanged` in src/scheduler.ts.",
    limits:
      "Uses a fake font in happy-dom; browser shaping is checked by verify:browser. Where a highlight makes a longer cut narrower, the search may stop at a shorter one. The driver commits a cell's pending render before the cell's next update, and every pending render before a resize or a font change, as React does. The driver replicates the component's clip and subscribe effects (the shrink and font clip, the lift after a render, following the resolution need), so a fault in src/text-truncate.tsx itself does not show here. When a cell settles another way after it asked for a frame, whether that frame stays pending is not judged. Cancelling assumes the browser has `cancelAnimationFrame`.",
  },
  histories: {
    arbitrary: fc.record({
      ops: fc.array(opArb, { minLength: 1, maxLength: 16 }),
      glow: fc.constantFrom(-0.5, 1, 14),
    }),
    states: ["batched", "dom-measured", "highlighted", "updated", "requeried", "resized", "unmounted", "settled-together", "clipped-for-width", "clipped-for-fonts", "left-while-clipped", "follows-resolution", "ignores-resolution", "hidden-whole", "settled-at-once", "already-measured", "left-to-the-batch", "frame-pending", "no-frame-pending"],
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
      {
        // Cell 0 narrows twice, so a clip lifted only on paper is missing the second time. Cell 1 goes back
        // to its width before the frame. Cell 2 leaves clipped.
        name: "boxes narrow and fonts change",
        enters: ["resized", "unmounted", "clipped-for-width", "clipped-for-fonts", "left-while-clipped"],
        build: () => ({
          glow: 1,
          ops: [
            ...[0, 1, 2].map((id): Op => ({ type: "mount", spec: { id, text: TEXTS[0]!, query: undefined, mode: id === 1 ? "end" : "middle", startEllipsis: false, width: 220, kind: "plain" } })),
            { type: "flush" },
            { type: "resize", id: 0, width: 160 },
            { type: "resize", id: 1, width: 100 },
            { type: "resize", id: 2, width: 100 },
            { type: "commit" },
            { type: "resize", id: 1, width: 220 },
            { type: "unmount", id: 2 },
            { type: "flush" },
            { type: "resize", id: 0, width: 100 },
            { type: "commit" },
            { type: "flush" },
            { type: "fonts" },
            { type: "commit" },
          ],
        }),
      },
      ...PENDING_RENDER_HISTORIES,
      ...SETTLING_HISTORIES,
      {
        // The match comes and goes, then the style, each alone, in both modes.
        name: "the DOM is needed, then not",
        enters: ["highlighted", "dom-measured", "requeried", "updated", "follows-resolution", "ignores-resolution"],
        build: () => {
          const cells = (["middle", "end"] as const).map((mode, id) => ({ id, text: TEXTS[0]!, query: undefined, mode, startEllipsis: false }));
          const restyle = (kind: CellKind) => cells.map((cell): Op => ({ type: "update", ...cell, kind }));
          const requery = (query: string | undefined) => cells.map(({ id }): Op => ({ type: "requery", id, query }));
          const flush: Op = { type: "flush" };
          return {
            glow: 1,
            ops: [
              ...cells.map((cell): Op => ({ type: "mount", spec: { ...cell, width: 160, kind: "plain" } })),
              flush, ...requery("oak"), flush, ...requery("missing"), flush, ...restyle("dom"), flush, ...restyle("plain"), flush,
              { type: "mount", spec: { id: 2, text: TEXTS[0]!, query: "oak", mode: "middle", startEllipsis: false, width: 160, kind: "dom-highlight" } },
            ],
          };
        },
      },
    ],
  },
  model: ({ ops }) => finalSpecsFromOps(ops),
  reached: (_history, trace) => resultOf(trace).states,
  driver: (history, observe) => {
    const { alone, errors } = measureEachAlone(finalSpecsFromOps(history.ops), history.glow);
    const run = runHistory(history);
    observe("result", { ...run, errors: [...run.errors, ...errors], alone });
  },
  check: ({ glow }, trace, owed) => {
    const { shown, answers, frames, late, errors, settled, clips, listening, idleWrites, idleNotices, strayProbes, alone } = resultOf(trace);
    if (errors.length > 0) return violation("result", errors[0]!, "never throws");
    if (strayProbes > 0) return violation("result", `left ${strayProbes} probe roots in document.body`, "no probe root left");
    const missing = differs("result", "surviving cells", shown.map(({ id }) => id), owed.map(({ id }) => id));
    if (missing) return missing;
    for (const { cell, shown: at } of settled) {
      const broken = brokenLaw(cell, at, glow);
      if (broken) return violation("result", broken.detail, broken.law);
    }
    for (const { id, owed: owedClip, overflow } of clips) {
      if (owedClip && overflow !== "hidden") return violation("result", `cell ${id} paints a string it has no room for, unclipped`, "clipped until measured");
      if (!owedClip && overflow !== "") return violation("result", `cell ${id} settled or left with overflow "${overflow}"`, "clip lifted");
    }
    if (idleWrites > 0) return violation("result", `${idleWrites} overflow writes that changed nothing`, "no idle overflow write");
    for (const { cell, listens } of listening) {
      if (listens !== followsResolution(cell)) return violation("result", `cell ${JSON.stringify(cell)}: listens is ${listens}`, "listens when the DOM measures");
    }
    for (const { cell, measuredFor, answer } of answers) {
      const owedAnswer = settlesAtOnce(cell, measuredFor);
      if (answer !== owedAnswer) return violation("result", `cell ${JSON.stringify(cell)}, measured for ${measuredFor}: answered ${answer}, owed ${owedAnswer}`, "says whether it settled");
    }
    for (const { waits, pending } of frames) {
      if (!framesAllowed(waits).includes(pending)) return violation("result", `${pending} frames pending for cells that wait: [${waits}]`, "one frame while a cell waits");
    }
    for (const { id, rendered, queued } of late) {
      if (rendered || queued !== 0) return violation("result", `cell ${id} left, then: rendered ${rendered}, queued ${queued}`, "leaves a cell that left alone");
    }
    if (idleNotices > 0) return violation("result", `${idleNotices} notices of an unchanged need`, "told only of a changed need");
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
    ...[...CLIP_AND_NEED_FAULTS, ...SETTLING_FAULTS].map(({ name, law, history, corrupt }) => ({
      name,
      law,
      history: { constructed: history },
      corrupt: (trace: ReadonlyArray<{ checkpoint: string; value: unknown }>) => {
        const result = resultOf(trace);
        return trace.map((o) => ({ ...o, value: { ...result, ...corrupt(result) } }));
      },
    })),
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
