import { differs, oracleProperty, pass, violation, type Observation } from "@tanstack/oracles";
import fc from "fast-check";

import { indexTextGraphemes } from "../graphemes.js";
import {
  BoundedWidthCache,
  truncatePrepared,
  truncateText,
  type TruncationResult,
} from "../truncation.js";
import { textPieces, textWidth } from "./text-model.js";
import type { Side } from "./truncation-model.js";

// The documented bounds, stated here so that a changed constant fails.
const MAX_ENTRIES = 256;
const MAX_CODE_UNITS = 32_768;

/** Looks up `count` texts of `units` code units, storing each one it misses. */
interface Batch {
  first: number;
  count: number;
  units: number;
  /** Keys carry a prefix that is not charged, as the scheduler's per-cut keys do. */
  prefixed: boolean;
  clearFirst: boolean;
}

interface Retained {
  hits: number;
  entries: number;
  units: number;
}

interface BatchRecord extends Retained {
  peakEntries: number;
  peakUnits: number;
  wrongWidths: number;
}

type Cache = Pick<BoundedWidthCache, "get" | "set" | "clear">;

const keyOf = ({ units, prefixed }: Batch, id: number) => {
  const value = String(id).padEnd(units, "x");
  return prefixed ? `0:${value}` : value;
};

const widthOf = ({ units, prefixed }: Batch, id: number) => id * 4 + units + (prefixed ? 0.5 : 0);

function driveBatches(batches: Batch[], observe: (checkpoint: string, value: unknown) => void, cache: Cache) {
  const stored = new Map<string, { width: number; units: number }>();
  // What the cache still returns. An evicted key cannot come back unasked, so
  // checking the last survivors and the new key sees every retained entry.
  let live: string[] = [];
  const census = () => {
    live = live.filter((key) => cache.get(key) !== undefined);
    return { entries: live.length, units: live.reduce((sum, key) => sum + stored.get(key)!.units, 0) };
  };
  for (const batch of batches) {
    if (batch.clearFirst) cache.clear();
    const record: BatchRecord = { hits: 0, ...census(), peakEntries: 0, peakUnits: 0, wrongWidths: 0 };
    for (let id = batch.first; id < batch.first + batch.count; id += 1) {
      const key = keyOf(batch, id);
      const width = widthOf(batch, id);
      const cached = cache.get(key);
      if (cached !== undefined) {
        record.hits += 1;
        if (cached !== width) record.wrongWidths += 1;
        continue;
      }
      const units = Math.max(batch.units, String(id).length);
      cache.set(key, width, units);
      stored.set(key, { width, units });
      live.push(key);
      const { entries, units: retained } = census();
      record.peakEntries = Math.max(record.peakEntries, entries);
      record.peakUnits = Math.max(record.peakUnits, retained);
      Object.assign(record, { entries, units: retained });
    }
    for (const key of live) if (cache.get(key) !== stored.get(key)!.width) record.wrongWidths += 1;
    observe("batch", record);
  }
}

/** A set that empties when one more text would pass either bound, and never holds a text over the bound. */
function owedRetention(batches: Batch[]): Retained[] {
  let held: Array<{ key: string; units: number }> = [];
  const total = () => held.reduce((sum, { units }) => sum + units, 0);
  return batches.map((batch) => {
    if (batch.clearFirst) held = [];
    let hits = 0;
    for (let id = batch.first; id < batch.first + batch.count; id += 1) {
      const key = keyOf(batch, id);
      if (held.some((entry) => entry.key === key)) {
        hits += 1;
        continue;
      }
      const units = Math.max(batch.units, String(id).length);
      if (held.length + 1 > MAX_ENTRIES || total() + units > MAX_CODE_UNITS) held = [];
      if (units <= MAX_CODE_UNITS) held.push({ key, units });
    }
    return { hits, entries: held.length, units: total() };
  });
}

const recordsOf = (trace: ReadonlyArray<Observation>) => trace.map(({ value }) => value as BatchRecord);

const batches = (count: fc.Arbitrary<number>, units: fc.Arbitrary<number>): fc.Arbitrary<Batch> =>
  fc.record({
    first: fc.nat({ max: 40 }),
    count,
    units,
    prefixed: fc.boolean(),
    clearFirst: fc.constantFrom(false, false, false, true),
  });

const batch = (count: number, units: number, first = 0): Batch => ({
  first,
  count,
  units,
  prefixed: false,
  clearFirst: false,
});

oracleProperty<{ batches: Batch[] }, Retained[]>({
  id: "width-cache-bounds",
  owns: ["src/truncation.ts#BoundedWidthCache.get", "src/truncation.ts#BoundedWidthCache.set", "src/truncation.ts#BoundedWidthCache.clear"],
  law: {
    statement:
      "A read-through BoundedWidthCache never holds more than 256 entries or 32,768 charged code units, empties only when the next text would pass a bound, and returns the width stored for a key or nothing.",
    authority: "BoundedWidthCache's doc comment and inline-truncate#14.",
    limits: "Callers look a key up before they store it, as production does; storing over a held key is not covered.",
  },
  histories: {
    arbitrary: fc.record({
      batches: fc.array(
        fc.oneof(
          batches(fc.oneof(fc.integer({ min: 1, max: 60 }), fc.integer({ min: 200, max: 270 })), fc.constantFrom(4, 8)),
          batches(fc.integer({ min: 1, max: 270 }), fc.integer({ min: 1, max: 200 })),
          batches(fc.integer({ min: 1, max: 20 }), fc.oneof(fc.constant(2048), fc.integer({ min: 1000, max: 9000 }))),
          batches(fc.integer({ min: 1, max: 3 }), fc.integer({ min: MAX_CODE_UNITS - 1, max: MAX_CODE_UNITS + 1 })),
        ),
        { minLength: 1, maxLength: 5 },
      ),
    }),
    states: ["full-entries", "entry-eviction", "full-units", "unit-eviction", "oversized", "hit"],
    runs: 40,
    fixedSeeds: [14],
    constructed: [
      { name: "256 entries", enters: ["full-entries"], build: () => ({ batches: [batch(256, 4)] }) },
      {
        name: "257 entries",
        enters: ["entry-eviction"],
        build: () => ({ batches: [batch(257, 4)] }),
      },
      {
        name: "every code unit, read again",
        enters: ["full-units", "hit"],
        build: () => ({ batches: [batch(16, 2048), batch(16, 2048)] }),
      },
      {
        name: "one code unit too many",
        enters: ["unit-eviction"],
        build: () => ({ batches: [batch(16, 2048), batch(1, 1, 5)] }),
      },
      {
        name: "a text over the bound",
        enters: ["oversized"],
        build: () => ({ batches: [batch(3, 8), batch(1, MAX_CODE_UNITS + 1), batch(3, 8)] }),
      },
    ],
  },
  model: ({ batches }) => owedRetention(batches),
  reached: ({ batches }, _trace, owed) => {
    const states = new Set<string>();
    owed.forEach(({ hits, entries, units }, index) => {
      const { count, units: each, clearFirst } = batches[index];
      const before = clearFirst ? undefined : owed[index - 1];
      if (hits > 0) states.add("hit");
      if (entries === MAX_ENTRIES) states.add("full-entries");
      if (units === MAX_CODE_UNITS) states.add("full-units");
      if (each > MAX_CODE_UNITS) states.add("oversized");
      else if (entries < (before?.entries ?? 0) + count - hits) {
        states.add((before?.units ?? 0) + (count - hits) * Math.max(each, 3) > MAX_CODE_UNITS ? "unit-eviction" : "entry-eviction");
      }
    });
    return states;
  },
  driver: ({ batches }, observe) => driveBatches(batches, observe, new BoundedWidthCache()),
  check: (_plan, trace, owed) => {
    const records = recordsOf(trace);
    const over = records.find(({ peakEntries, peakUnits }) => peakEntries > MAX_ENTRIES || peakUnits > MAX_CODE_UNITS);
    if (over) return violation("batch", `held ${over.peakEntries} entries, ${over.peakUnits} code units`, "bounds");
    if (records.some(({ wrongWidths }) => wrongWidths > 0)) {
      return violation("batch", "returned a width that was not stored for the key", "stored width");
    }
    return (
      differs("batch", "retention", records.map(({ hits, entries, units }) => ({ hits, entries, units })), owed) ?? pass
    );
  },
  calibrations: [
    {
      name: "a cache without an entry bound",
      law: "bounds",
      history: { constructed: "257 entries" },
      driver: ({ batches }, observe) => driveBatches(batches, observe, new Map<string, number>()),
    },
    {
      name: "a cache without a code unit bound",
      law: "bounds",
      history: { constructed: "one code unit too many" },
      driver: ({ batches }, observe) => driveBatches(batches, observe, new Map<string, number>()),
    },
    {
      name: "a cache that stores nothing",
      law: "retention",
      history: { constructed: "256 entries" },
      driver: ({ batches }, observe) =>
        driveBatches(batches, observe, { get: () => undefined, set: () => {}, clear: () => {} }),
    },
    {
      name: "a cache that mixes up keys of one length",
      law: "stored width",
      history: { constructed: "256 entries" },
      driver: ({ batches }, observe) => {
        const widths = new Map<number, number>();
        driveBatches(batches, observe, {
          get: (key) => widths.get(key.length),
          set: (key, width) => void widths.set(key.length, width),
          clear: () => widths.clear(),
        });
      },
    },
  ],
});

interface SharedHistory {
  pieces: string[];
  repeat: number;
  /** Other texts already in the cache, so the entry bound is met mid-search. */
  prefill: number;
  /** Searches through one cache. `share` is the box's width in hundredths of the text's. */
  searches: Array<{ side: Side; share: number }>;
}

function driveShared(
  { pieces, repeat, prefill, searches }: SharedHistory,
  observe: (checkpoint: string, value: unknown) => void,
  cache: Cache = new BoundedWidthCache(),
) {
  const text = pieces.join("").repeat(repeat);
  const measure = (value: string) => textWidth(value, true);
  for (let id = 0; id < prefill; id += 1) cache.set(`other ${id}`, id);
  let hits = 0;
  let evicted = false;
  const cachedMeasure = (value: string) => {
    const cached = cache.get(value);
    if (cached !== undefined) {
      hits += 1;
      return cached;
    }
    const width = measure(value);
    cache.set(value, width, value.length);
    if (prefill > 0 && cache.get("other 0") === undefined) evicted = true;
    return width;
  };
  const getIndexed = () => indexTextGraphemes(text);
  for (const { side, share } of searches) {
    const maxWidth = (measure(text) * share) / 100;
    observe("uncached", truncatePrepared({ text, maxWidth, mode: side, measureText: measure }, getIndexed));
    observe("cached", truncatePrepared({ text, maxWidth, mode: side, measureText: cachedMeasure }, getIndexed));
    observe("truncateText", side === "start" ? null : truncateText({ text, maxWidth, mode: side, measureText: measure }));
  }
  if (hits > 0) observe("reach", "hit");
  if (evicted) observe("reach", "evicted-mid-search");
}

oracleProperty<SharedHistory, null>({
  id: "width-cache-transparency",
  owns: ["src/truncation.ts#truncateText"],
  law: {
    statement: "A search that measures through a shared BoundedWidthCache, evictions included, returns what the uncached search returns.",
    authority: "inline-truncate#14.",
    limits: "Compares two runs of the same search; the truncate-prepared oracle judges the answer itself.",
  },
  histories: {
    arbitrary: fc.record({
      pieces: fc.array(textPieces, { minLength: 1, maxLength: 8 }),
      repeat: fc.oneof({ weight: 9, arbitrary: fc.integer({ min: 1, max: 200 }) }, { weight: 1, arbitrary: fc.constant(900) }),
      prefill: fc.oneof(fc.constantFrom(0, 1), fc.integer({ min: 230, max: 256 })),
      searches: fc.array(
        fc.record({ side: fc.constantFrom<Side>("end", "start", "middle"), share: fc.integer({ min: 0, max: 105 }) }),
        { minLength: 1, maxLength: 4 },
      ),
    }),
    states: ["hit", "evicted-mid-search"],
    runs: 60,
    fixedSeeds: [14],
    constructed: [
      {
        name: "full cache, evicted by entries",
        enters: ["hit", "evicted-mid-search"],
        build: () => ({
          pieces: ["file", "👍🏽", "漢"],
          repeat: 6,
          prefill: 255,
          searches: [{ side: "middle", share: 60 }, { side: "middle", share: 60 }, { side: "end", share: 40 }],
        }),
      },
      {
        name: "long text, evicted by code units",
        enters: ["hit", "evicted-mid-search"],
        build: () => ({
          pieces: ["file", "é", "𠮷", "W"],
          repeat: 900,
          prefill: 1,
          searches: [{ side: "end", share: 90 }, { side: "start", share: 90 }, { side: "middle", share: 90 }],
        }),
      },
    ],
  },
  model: () => null,
  driver: (plan, observe) => driveShared(plan, observe),
  check: (_plan, trace) => {
    const at = (checkpoint: string) =>
      trace.filter((entry) => entry.checkpoint === checkpoint).map(({ value }) => value as TruncationResult | null);
    const uncached = at("uncached");
    return (
      differs("cached", "same answer through the cache", at("cached"), uncached)
      ?? differs(
        "truncateText",
        "same answer from truncateText",
        at("truncateText"),
        uncached.map((result, index) =>
          at("truncateText")[index] === null ? null : { text: result!.text, truncated: result!.truncated }),
      )
      ?? pass
    );
  },
  calibrations: [
    {
      name: "a cache that answers for another text of the same length",
      law: "same answer through the cache",
      history: { constructed: "full cache, evicted by entries" },
      driver: (plan, observe) => {
        const widths = new Map<number, number>();
        driveShared(plan, observe, {
          get: (key) => widths.get(key.length),
          set: (key, width) => void (widths.has(key.length) || widths.set(key.length, width * 2)),
          clear: () => widths.clear(),
        });
      },
    },
    {
      name: "truncateText that keeps the full text",
      law: "same answer from truncateText",
      history: { constructed: "full cache, evicted by entries" },
      corrupt: (trace, { pieces, repeat }) =>
        trace.map((entry) =>
          entry.checkpoint === "truncateText" && entry.value
            ? { ...entry, value: { text: pieces.join("").repeat(repeat), truncated: false } }
            : entry),
    },
  ],
});
