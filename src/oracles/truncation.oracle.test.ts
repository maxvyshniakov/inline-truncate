import { differs, oracleProperty, pass, violation, type Observation } from "@tanstack/oracles";
import fc from "fast-check";

import { indexTextGraphemes } from "../graphemes.js";
import { truncatePrepared, type TruncationCut, type TruncationResult } from "../truncation.js";
import { graphemeBoundaries, textPieces, textWidth } from "./text-model.js";
import { cutText, MARKER, owedTruncation, type Owed, type Side, type TruncationPlan } from "./truncation-model.js";

interface History {
  pieces: string[];
  side: Side;
  kerned: boolean;
  /**
   * A width in pixels, or the exact width of one cut plus `nudge` quarter
   * pixels, so histories sit on the edge between fitting and not fitting.
   */
  width: number | { start: number; end: number; nudge: number };
}

function resolve({ pieces, side, kerned, width }: History): TruncationPlan {
  const text = pieces.join("");
  if (typeof width === "number") return { text, side, kerned, maxWidth: width };
  const boundaries = graphemeBoundaries(text);
  const count = boundaries.length - 1;
  const start = side === "start" ? 0 : Math.min(width.start, count);
  const end = side === "end" ? 0 : Math.min(width.end, count - start);
  const visible = start + end >= count ? text : cutText(text, boundaries, { start, end });
  return { text, side, kerned, maxWidth: textWidth(visible, kerned) + width.nudge / 4 };
}

// Mostly small, so that most generated widths cut the text.
const keptCount = fc.oneof({ weight: 4, arbitrary: fc.nat({ max: 4 }) }, { weight: 1, arbitrary: fc.nat({ max: 18 }) });

type Truncate = typeof truncatePrepared;

function drive(
  { text, side, maxWidth, kerned }: TruncationPlan,
  observe: (checkpoint: string, value: unknown) => void,
  truncate: Truncate = truncatePrepared,
) {
  const misdescribed: Array<{ value: string; cut: TruncationCut }> = [];
  const measureText = (value: string, cut?: TruncationCut) => {
    if (cut && text.slice(0, cut.prefixEnd) + MARKER + text.slice(cut.suffixStart) !== value) {
      misdescribed.push({ value, cut });
    }
    return textWidth(value, kerned);
  };
  observe("result", truncate({ text, maxWidth, mode: side, measureText }, () => indexTextGraphemes(text)));
  observe("misdescribed", misdescribed);
}

const resultOf = (trace: ReadonlyArray<Observation>) =>
  trace.find(({ checkpoint }) => checkpoint === "result")?.value as TruncationResult;

const withResult = (trace: ReadonlyArray<Observation>, result: TruncationResult) =>
  trace.map((entry) => (entry.checkpoint === "result" ? { ...entry, value: result } : entry));

const cutResult = (text: string, prefixEnd: number, suffixStart: number): TruncationResult => ({
  text: text.slice(0, prefixEnd) + MARKER + text.slice(suffixStart),
  truncated: true,
  cut: { prefixEnd, suffixStart },
});

oracleProperty<History, Owed, TruncationPlan>({
  id: "truncate-prepared",
  owns: ["src/truncation.ts#truncatePrepared"],
  law: {
    statement:
      "Text that fits is untouched. Otherwise the result fits, cuts on grapheme boundaries, and no cut that keeps more fits; middle mode keeps at least what fits half the room at each end. A box no wider than the marker shows the marker alone.",
    authority: "README.md (modes, grapheme clusters, nonpositive widths, marker wider than the box) and inline-truncate#14.",
    limits:
      "Assumes a font where keeping more text is never narrower. Middle mode may settle on any cut that cannot grow, not the one with the most graphemes overall. Says nothing about how many measurements the search makes.",
  },
  histories: {
    arbitrary: fc.record({
      pieces: fc.array(textPieces, { maxLength: 18 }),
      side: fc.constantFrom<Side>("end", "start", "middle"),
      kerned: fc.boolean(),
      width: fc.oneof(
        { weight: 1, arbitrary: fc.integer({ min: -1, max: 160 }) },
        {
          weight: 4,
          arbitrary: fc.record({
            start: keptCount,
            end: keptCount,
            nudge: fc.integer({ min: -1, max: 1 }),
          }),
        },
      ),
    }),
    states: ["untouched", "marker-only", "end-cut", "start-cut", "middle-cut", "middle-shrink", "cluster-at-cut", "nothing-kept"],
    runs: 400,
    fixedSeeds: [14, 2026],
    constructed: [
      {
        name: "exact full width",
        enters: ["untouched"],
        build: ({ pieces, side }) => ({
          pieces: [...pieces.slice(0, 3), "file"],
          side,
          kerned: false,
          width: { start: 18, end: 18, nudge: 0 },
        }),
      },
      {
        name: "one pixel wide",
        enters: ["marker-only"],
        build: ({ pieces, side }) => ({ pieces: [...pieces.slice(0, 3), "file"], side, kerned: false, width: 1 }),
      },
      {
        name: "end cut between clusters",
        enters: ["end-cut", "cluster-at-cut"],
        build: () => ({
          pieces: ["file", "👨‍👩‍👧", "é", "🇺🇦", "file"],
          side: "end",
          kerned: false,
          width: { start: 5, end: 0, nudge: 0 },
        }),
      },
      {
        name: "start cut between clusters",
        enters: ["start-cut", "cluster-at-cut"],
        build: () => ({
          pieces: ["file", "👨‍👩‍👧", "é", "🇺🇦", "file"],
          side: "start",
          kerned: true,
          width: { start: 0, end: 5, nudge: 0 },
        }),
      },
      {
        name: "middle cut of mixed scripts",
        enters: ["middle-cut", "cluster-at-cut"],
        build: ({ kerned }) => ({
          pieces: ["👍🏽", "ש", "م", "file", "漢", "क्षि", "file", "𠮷", "กำ", "👨‍👩‍👧"],
          side: "middle",
          kerned,
          width: { start: 3, end: 3, nudge: 0 },
        }),
      },
      {
        // Shaping at the marker makes the two half-room ends too wide together.
        name: "middle ends that shrink",
        enters: ["middle-cut", "middle-shrink"],
        build: () => ({
          pieces: [" ", "file", "ש", "file", "W"],
          side: "middle",
          kerned: true,
          width: { start: 2, end: 1, nudge: 0 },
        }),
      },
      {
        name: "only the marker fits",
        enters: ["nothing-kept"],
        build: ({ side }) => ({
          pieces: ["漢", "file", "漢"],
          side,
          kerned: false,
          width: { start: 0, end: 0, nudge: 1 },
        }),
      },
    ],
  },
  resolve,
  model: owedTruncation,
  reached: ({ text, side, maxWidth, kerned }, _trace, owed) => {
    if (owed.kind !== "cut") return [owed.kind];
    const states = [`${side}-cut`];
    if (owed.boundaries.some((offset, index) => offset - (owed.boundaries[index - 1] ?? 0) > 1)) {
      states.push("cluster-at-cut");
    }
    if (owed.fitting.length === 1) states.push("nothing-kept");
    if (side === "middle" && kerned) {
      // The ends fit half the room each, but not together with the marker.
      const room = (maxWidth - textWidth(MARKER, kerned)) / 2;
      const count = owed.boundaries.length - 1;
      const most = (width: (kept: number) => number) => {
        let kept = 0;
        while (kept + 1 < count && width(kept + 1) <= room) kept += 1;
        return kept;
      };
      const start = most((kept) => textWidth(text.slice(0, owed.boundaries[kept]), kerned));
      const end = most((kept) => textWidth(text.slice(owed.boundaries[count - kept]), kerned));
      if (!owed.fitting.some((cut) => cut.start === start && cut.end === end)) states.push("middle-shrink");
    }
    return states;
  },
  driver: (plan, observe) => drive(plan, observe),
  check: ({ text, side, maxWidth, kerned }, trace, owed) => {
    const result = resultOf(trace);
    const misdescribed = trace.find(({ checkpoint }) => checkpoint === "misdescribed")?.value;
    if (owed.kind === "untouched") {
      return differs("result", "untouched", result, { text, truncated: false, cut: null }) ?? pass;
    }
    if (owed.kind === "marker-only") {
      return differs("result", "marker only", result, cutResult(text, 0, text.length)) ?? pass;
    }
    if (!result.cut) return violation("result", "text wider than the box was not cut", "fits");
    const { prefixEnd, suffixStart } = result.cut;
    const count = owed.boundaries.length - 1;
    const start = owed.boundaries.indexOf(prefixEnd);
    const end = count - owed.boundaries.indexOf(suffixStart);
    if (start < 0 || end > count) {
      return violation("result", `cut ${prefixEnd}..${suffixStart} splits a grapheme`, "grapheme boundary");
    }
    const rendered = differs("result", "rendered cut", result, cutResult(text, prefixEnd, suffixStart));
    if (rendered) return rendered;
    if (textWidth(result.text, kerned) > maxWidth) {
      return violation("result", `${textWidth(result.text, kerned)}px in ${maxWidth}px`, "fits");
    }
    if (!owed.fitting.some((cut) => cut.start === start && cut.end === end)) {
      return violation("result", `${start}+${end} of ${count} is no ${side} cut`, "valid cut");
    }
    const longer = owed.fitting.find((cut) => cut.start >= start && cut.end >= end && cut.start + cut.end > start + end);
    if (longer) {
      return violation("result", `kept ${start}+${end}, but ${longer.start}+${longer.end} fits`, "longest");
    }
    if (start < owed.floor.start || end < owed.floor.end) {
      return violation("result", `kept ${start}+${end}, owed ${owed.floor.start}+${owed.floor.end}`, "both ends");
    }
    return differs("misdescribed", "measured cut", misdescribed, []) ?? pass;
  },
  calibrations: [
    {
      name: "cutting text that fits",
      law: "untouched",
      history: { constructed: "exact full width" },
      corrupt: (trace, { text }) => withResult(trace, cutResult(text, 0, text.length)),
    },
    {
      name: "full text in a box narrower than the marker",
      law: "marker only",
      history: { constructed: "one pixel wide" },
      corrupt: (trace, { text }) => withResult(trace, { text, truncated: false, cut: null }),
    },
    {
      name: "one grapheme too many",
      law: "fits",
      history: { constructed: "end cut between clusters" },
      corrupt: (trace, { text }) => {
        const boundaries = graphemeBoundaries(text);
        const kept = boundaries.indexOf(resultOf(trace).cut!.prefixEnd);
        return withResult(trace, cutResult(text, boundaries[kept + 1], text.length));
      },
    },
    {
      name: "one grapheme too few",
      law: "longest",
      history: { constructed: "start cut between clusters" },
      corrupt: (trace, { text }) => {
        const boundaries = graphemeBoundaries(text);
        const from = boundaries.indexOf(resultOf(trace).cut!.suffixStart);
        return withResult(trace, cutResult(text, 0, boundaries[from + 1]));
      },
    },
    {
      name: "a cut inside an emoji",
      law: "grapheme boundary",
      history: { constructed: "end cut between clusters" },
      corrupt: (trace, { text }) => withResult(trace, cutResult(text, resultOf(trace).cut!.prefixEnd - 1, text.length)),
    },
    {
      name: "text that disagrees with its cut",
      law: "rendered cut",
      history: { constructed: "middle cut of mixed scripts" },
      corrupt: (trace) => withResult(trace, { ...resultOf(trace), text: MARKER }),
    },
    {
      name: "an end cut in start mode",
      law: "valid cut",
      history: { constructed: "start cut between clusters" },
      corrupt: (trace, { text }) => withResult(trace, cutResult(text, 1, text.length)),
    },
    {
      name: "middle mode that spends all the room on the start",
      law: "both ends",
      history: { constructed: "middle cut of mixed scripts" },
      driver: (plan, observe) =>
        drive(plan, observe, (input, getIndexed) => truncatePrepared({ ...input, mode: "end" }, getIndexed)),
    },
    {
      name: "a measurer told another cut than it measures",
      law: "measured cut",
      history: { constructed: "end cut between clusters" },
      driver: (plan, observe) =>
        drive(plan, observe, (input, getIndexed) =>
          truncatePrepared(
            {
              ...input,
              measureText: (value, cut) =>
                input.measureText(value, cut && { ...cut, prefixEnd: cut.prefixEnd + 1 }),
            },
            getIndexed,
          )),
    },
  ],
});
