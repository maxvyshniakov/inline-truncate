import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles";
import fc from "fast-check";

import {
  indexTextGraphemes,
  prefixEndOffset,
  slicePrefix,
  sliceSuffix,
  splitTextGraphemes,
  suffixStartOffset,
} from "../graphemes.js";
import { codePointBoundaries, graphemeBoundaries, textPieces } from "./text-model.js";

interface History {
  pieces: string[];
  /** Whether the runtime has Intl.Segmenter. */
  segmenter: boolean;
}

interface Edge {
  kept: number;
  prefix: string;
  rest: string;
  prefixEnd: number;
  restStart: number;
}

const valueAt = <T>(trace: ReadonlyArray<Observation>, checkpoint: string) =>
  trace.find((entry) => entry.checkpoint === checkpoint)?.value as T;

const replaceAt = <T>(trace: ReadonlyArray<Observation>, checkpoint: string, change: (value: T) => T) =>
  trace.map((entry) => (entry.checkpoint === checkpoint ? { checkpoint, value: change(entry.value as T) } : entry));

function withSegmenter(available: boolean, run: () => void) {
  const native = Intl.Segmenter;
  const runtime = Intl as { Segmenter: typeof Intl.Segmenter | undefined };
  if (!available) runtime.Segmenter = undefined;
  try {
    run();
  } finally {
    runtime.Segmenter = native;
  }
}

function drive(
  { pieces, segmenter }: History,
  observe: (checkpoint: string, value: unknown) => void,
  split: (text: string) => string[] = splitTextGraphemes,
) {
  const text = pieces.join("");
  withSegmenter(segmenter, () => {
    const indexed = indexTextGraphemes(text);
    const edges: Edge[] = [];
    // One count past each end: callers may ask for less than none or more than all.
    for (let kept = -1; kept <= indexed.length + 1; kept += 1) {
      edges.push({
        kept,
        prefix: slicePrefix(indexed, kept),
        rest: sliceSuffix(indexed, indexed.length - kept),
        prefixEnd: prefixEndOffset(indexed, kept),
        restStart: suffixStartOffset(indexed, indexed.length - kept),
      });
    }
    observe("split", split(text));
    observe("length", indexed.length);
    observe("edges", edges);
  });
}

oracleProperty<History, { split: string[]; edges: Edge[] }>({
  id: "grapheme-edges",
  owns: ["src/graphemes.ts"],
  law: {
    statement:
      "Text splits exactly at Intl.Segmenter's grapheme boundaries (code points without Intl.Segmenter), and any prefix plus the remaining suffix is the text.",
    authority: "README.md: measured truncation never splits a grapheme cluster; older runtimes fall back to code points. inline-truncate#14.",
    limits: "Says nothing about whether the runtime's Intl.Segmenter follows a given Unicode version.",
  },
  histories: {
    arbitrary: fc.record({
      pieces: fc.array(textPieces, { maxLength: 16 }),
      segmenter: fc.boolean(),
    }),
    states: ["empty", "ascii", "crlf", "cluster", "surrogate-pair", "no-segmenter"],
    runs: 200,
    fixedSeeds: [14, 2026],
    constructed: [
      { name: "empty text", enters: ["empty"], build: () => ({ pieces: [], segmenter: true }) },
      { name: "plain ascii", enters: ["ascii"], build: () => ({ pieces: ["file", ".", "a"], segmenter: true }) },
      {
        name: "CRLF between lone controls",
        enters: ["crlf", "cluster"],
        build: () => ({ pieces: ["a", "\n", "\r\n", "\r", "i"], segmenter: true }),
      },
      {
        name: "emoji sequences and marks",
        enters: ["cluster", "surrogate-pair"],
        build: ({ pieces }) => ({ pieces: [...pieces, "👨‍👩‍👧", "🇺🇦", "é", "שָׁ", "𠮷"], segmenter: true }),
      },
      {
        name: "no Intl.Segmenter",
        enters: ["no-segmenter", "surrogate-pair"],
        build: ({ pieces }) => ({ pieces: [...pieces, "👍🏽", "\r\n"], segmenter: false }),
      },
    ],
  },
  model: ({ pieces, segmenter }) => {
    const text = pieces.join("");
    const boundaries = segmenter ? graphemeBoundaries(text) : codePointBoundaries(text);
    const count = boundaries.length - 1;
    return {
      split: boundaries.slice(1).map((end, index) => text.slice(boundaries[index], end)),
      edges: Array.from({ length: count + 3 }, (_, index) => {
        const offset = boundaries[Math.max(0, Math.min(count, index - 1))];
        return {
          kept: index - 1,
          prefix: text.slice(0, offset),
          rest: text.slice(offset),
          prefixEnd: offset,
          restStart: offset,
        };
      }),
    };
  },
  reached: ({ pieces, segmenter }, _trace, { split }) => {
    const text = pieces.join("");
    const states: string[] = [];
    if (!text) states.push("empty");
    // oxlint-disable-next-line no-control-regex
    if (/^[\x00-\x7f]+$/.test(text)) states.push("ascii");
    if (segmenter && split.includes("\r\n")) states.push("crlf");
    if (segmenter && split.some((part) => part.length > 1)) states.push("cluster");
    if (/[\u{10000}-\u{10ffff}]/u.test(text)) states.push("surrogate-pair");
    if (!segmenter) states.push("no-segmenter");
    return states;
  },
  driver: (plan, observe) => drive(plan, observe),
  check: ({ pieces }, trace, expected) => {
    const text = pieces.join("");
    const edges = valueAt<Edge[]>(trace, "edges");
    const lossy = edges.find(({ prefix, rest }) => prefix + rest !== text);
    return (
      differs("split", "split boundaries", valueAt(trace, "split"), expected.split)
      ?? differs("length", "split boundaries", valueAt(trace, "length"), expected.split.length)
      ?? (lossy && differs("edges", "lossless reassembly", lossy.prefix + lossy.rest, text))
      ?? differs("edges", "edge offsets", edges, expected.edges)
      ?? pass
    );
  },
  calibrations: [
    {
      name: "splitting by code point breaks clusters",
      law: "split boundaries",
      history: { constructed: "emoji sequences and marks" },
      driver: (plan, observe) => drive(plan, observe, (text) => Array.from(text)),
    },
    {
      name: "splitting CRLF in the ASCII path",
      law: "split boundaries",
      history: { constructed: "CRLF between lone controls" },
      driver: (plan, observe) => drive(plan, observe, (text) => text.split("")),
    },
    {
      name: "a suffix that drops its first code unit",
      law: "lossless reassembly",
      history: { constructed: "emoji sequences and marks" },
      corrupt: (trace) =>
        replaceAt<Edge[]>(trace, "edges", (edges) => edges.map((edge) => ({ ...edge, rest: edge.rest.slice(1) }))),
    },
    {
      name: "an offset one unit past the slice",
      law: "edge offsets",
      history: { constructed: "plain ascii" },
      corrupt: (trace) =>
        replaceAt<Edge[]>(trace, "edges", (edges) => edges.map((edge) => ({ ...edge, prefixEnd: edge.prefixEnd + 1 }))),
    },
  ],
});
