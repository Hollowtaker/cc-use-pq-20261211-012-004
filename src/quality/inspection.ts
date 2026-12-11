import type { Item, Locator } from "../capsule/intake.js";
import type { Check } from "../capsule/payload.js";
import type { Batch } from "./replay.js";

export interface Decision {
  batch: number;
  state: "accepted" | "held";
  covered: number[];
  measuredMaximum: number | null;
  reasons: string[];
  evidence: Locator[];
}

/** One contiguous stage range of a furnace batch carrying its own material share. */
export interface ShareDecision extends Decision {
  first: number;
  last: number;
  amount: number;
}

/** Stable identity of one material share, used to keep destinations from double counting. */
export function groupShareKey(batch: number, first: number, last: number): string {
  return batch + ":" + first + "-" + last;
}

type CheckOutcome =
  | { item: Item<Check>; status: "cleared" }
  | { item: Item<Check>; status: "beyond" | "failed"; message: string };

function inspectChecks(batch: Batch, last: number): {
  outcomes: CheckOutcome[];
  covered: Set<number>;
  maximum: number | null;
} {
  const { limit } = batch.recipe!.value;
  const outcomes: CheckOutcome[] = [];
  const covered = new Set<number>();
  let maximum: number | null = null;
  for (const check of batch.checks.filter(item => item.closedCapsule)) {
    const { first, last: end, measured, result: mark } = check.value;
    if (end > last) {
      outcomes.push({ item: check, status: "beyond", message: "inspection extends beyond completed stages" });
      continue;
    }
    if (mark === "hold" || measured > limit) {
      outcomes.push({ item: check, status: "failed", message: "inspection did not clear " + first + "–" + end });
      continue;
    }
    for (let n = first; n <= end; n++) covered.add(n);
    maximum = Math.max(maximum ?? 0, measured);
    outcomes.push({ item: check, status: "cleared" });
  }
  return { outcomes, covered, maximum };
}

function overlaps(first: number, last: number, from: number, to: number): boolean {
  return first <= to && from <= last;
}

export function evaluate(batch: Batch): Decision {
  const result: Decision = {
    batch: batch.number, state: "held", covered: [], measuredMaximum: null,
    reasons: [...batch.problems], evidence: [],
  };
  if (!batch.recipe || !batch.close || !batch.steps.length) return result;
  const last = batch.steps.at(-1)!.step.sequence;
  const inspected = inspectChecks(batch, last);
  for (const outcome of inspected.outcomes) {
    if (outcome.status !== "cleared") result.reasons.push(outcome.message);
  }
  result.covered = [...inspected.covered].sort((a, b) => a - b);
  result.measuredMaximum = inspected.maximum;
  if (result.covered.length !== batch.steps.length) result.reasons.push("inspection does not cover all stages");
  if (result.reasons.length) return result;
  result.evidence = [
    batch.recipe.from,
    ...batch.steps.map(row => row.source),
    ...inspected.outcomes.flatMap(outcome => outcome.status === "cleared" ? [outcome.item.from] : []),
    batch.close.from,
  ];
  result.state = "accepted";
  return result;
}

/**
 * Inspect only the material share carried by one contiguous stage range. Stages
 * outside the range, and inspections that only touch them, cannot authorize this
 * share, so a furnace-wide pass never leaks into an unconfirmed sub-batch.
 */
export function shareDecision(batch: Batch, first: number, last: number): ShareDecision {
  if (!Number.isInteger(first) || !Number.isInteger(last) || first < 1 || first > last) {
    throw new Error("invalid material share range");
  }
  const result: ShareDecision = {
    batch: batch.number, state: "held", covered: [], measuredMaximum: null,
    reasons: [...batch.problems], evidence: [], first, last, amount: 0,
  };
  if (!batch.recipe || !batch.close || !batch.steps.length) return result;
  const completed = batch.steps.at(-1)!.step.sequence;
  const shareSteps = batch.steps.filter(row => row.step.sequence >= first && row.step.sequence <= last);
  result.amount = shareSteps.reduce((total, row) => total + row.step.amount, 0);
  if (last > completed || shareSteps.length !== last - first + 1) {
    result.reasons.push("share does not match completed stages");
    return result;
  }
  const inspected = inspectChecks(batch, completed);
  for (const outcome of inspected.outcomes) {
    if (outcome.status === "cleared") continue;
    const check = outcome.item.value;
    if (!overlaps(check.first, check.last, first, last)) continue;
    result.reasons.push(outcome.message);
  }
  const covered: number[] = [];
  let maximum: number | null = null;
  for (let n = first; n <= last; n++) {
    if (inspected.covered.has(n)) covered.push(n);
  }
  for (const outcome of inspected.outcomes) {
    if (outcome.status !== "cleared") continue;
    if (!overlaps(outcome.item.value.first, outcome.item.value.last, first, last)) continue;
    maximum = Math.max(maximum ?? 0, outcome.item.value.measured);
  }
  result.covered = covered;
  result.measuredMaximum = maximum;
  if (covered.length !== last - first + 1) {
    result.reasons.push("inspection does not cover stages " + first + "–" + last);
  }
  if (result.reasons.length) return result;
  const cleared = inspected.outcomes
    .filter(outcome => outcome.status === "cleared" &&
      overlaps(outcome.item.value.first, outcome.item.value.last, first, last))
    .map(outcome => outcome.item.from);
  result.evidence = [batch.recipe.from, ...shareSteps.map(row => row.source), ...cleared, batch.close.from];
  result.state = "accepted";
  return result;
}

/**
 * Contiguous stage ranges whose material is independently inspected and below
 * the recipe threshold. Ranges that overlap share material and merge; adjacent
 * but disjoint inspections stay separate so each group keeps its own quantity.
 */
export function clearedIntervals(batch: Batch): [number, number][] {
  if (!batch.recipe || !batch.steps.length) return [];
  const last = batch.steps.at(-1)!.step.sequence;
  const inspected = inspectChecks(batch, last);
  const ranges: [number, number][] = [];
  for (const outcome of inspected.outcomes) {
    if (outcome.status !== "cleared") continue;
    const from = Math.max(1, outcome.item.value.first);
    const to = Math.min(last, outcome.item.value.last);
    if (from <= to) ranges.push([from, to]);
  }
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (previous && range[0] <= previous[1]) previous[1] = Math.max(previous[1], range[1]);
    else merged.push([range[0], range[1]]);
  }
  return merged;
}

/**
 * Partition a furnace batch into contiguous material shares. Each share is judged
 * on the records for its own stages, so a second group without its own inspection
 * stays deferred while the first group may travel.
 */
export function materialShares(batch: Batch): ShareDecision[] {
  const completed = batch.steps.at(-1)?.step.sequence ?? 0;
  if (!completed) return [];
  const intervals = clearedIntervals(batch);
  if (!intervals.length) return [shareDecision(batch, 1, completed)];
  const result: ShareDecision[] = [];
  let next = 1;
  for (const [first, last] of intervals) {
    if (first > next) result.push(shareDecision(batch, next, first - 1));
    result.push(shareDecision(batch, first, last));
    next = last + 1;
  }
  if (next <= completed) result.push(shareDecision(batch, next, completed));
  return result;
}
