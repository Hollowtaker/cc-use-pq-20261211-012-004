import type { Batch } from "./replay.js";
import type { Result } from "../dispatch/witness.js";
import { materialShares } from "./inspection.js";

export interface Pending {
  batch: number;
  missing: ("recipe" | "steps" | "inspection" | "close")[];
  blockingMessages: string[];
  earliestGap?: number;
}
/**
 * One material share of a furnace batch. Sub-batches may share the same set of
 * original records, so `share` identifies which stages and quantity are meant.
 */
export interface Share {
  batch: number;
  family: number;
  share: [number, number];
  amount: number;
  state: "accepted" | "held";
  reasons: string[];
  originals: { label: string; digest: string }[];
}
export interface Shift {
  accepted: { batch: number; family: number; amount: number; share?: [number, number] }[];
  pending: Pending[];
  held: { batch: number; share: [number, number]; amount: number; reasons: string[] }[];
  shares: Share[];
  amountByFamily: { family: number; units: number }[];
  unavailable: string[];
}

function collectMissing(batch: Batch, reasons: string[], covered: number[]): Pending {
  const { steps, recipe, close } = batch;
  const pending: Pending = { batch: batch.number, missing: [], blockingMessages: [...new Set(reasons)] };
  if (!recipe) pending.missing.push("recipe");
  if (!close) pending.missing.push("close");
  const gap = batch.observed.find(row => row.status !== "applied");
  if (gap || recipe && steps.length % recipe.value.phases.length !== 0 || !steps.length) {
    pending.missing.push("steps");
    pending.earliestGap = gap ? Math.min(steps.length + 1, gap.sequence) : steps.length + 1;
  }
  if (covered.length !== steps.length || reasons.some(reason => reason.includes("inspection"))) {
    pending.missing.push("inspection");
  }
  return pending;
}

function digestOf(result: Result, label: string): string {
  return result.capsules.find(row => row.label === label)?.digest ?? "";
}

function originals(result: Result, evidence: { label: string }[]): { label: string; digest: string }[] {
  const seen = new Set<string>();
  const rows: { label: string; digest: string }[] = [];
  for (const row of evidence) {
    if (seen.has(row.label)) continue;
    seen.add(row.label);
    rows.push({ label: row.label, digest: digestOf(result, row.label) });
  }
  return rows.sort((a, b) => a.label.localeCompare(b.label));
}

export function shift(result: Result): Shift {
  const accepted: Shift["accepted"] = [];
  const pending: Pending[] = [];
  const held: Shift["held"] = [];
  const shares: Share[] = [];
  const amounts = new Map<number, number>();
  for (const batch of result.batches) {
    const trace = batch.trace;
    const family = trace.recipe?.value.family ?? 0;
    // Adjacent inspections that do not overlap still mark separate material shares,
    // so each group keeps its own confirmed quantity and cited originals.
    const parts = materialShares(trace);
    for (const part of parts) {
      const reasons = [...new Set(part.reasons)];
      shares.push({
        batch: trace.number, family, share: [part.first, part.last], amount: part.amount,
        state: part.state, reasons,
        originals: part.state === "accepted" ? originals(result, part.evidence) : [],
      });
      if (part.state !== "accepted") {
        held.push({ batch: trace.number, share: [part.first, part.last], amount: part.amount, reasons });
        continue;
      }
      accepted.push({
        batch: trace.number, family, amount: part.amount,
        ...(parts.length > 1 ? { share: [part.first, part.last] as [number, number] } : {}),
      });
      amounts.set(family, (amounts.get(family) ?? 0) + part.amount);
    }
    if (batch.decision.state === "held") {
      pending.push(collectMissing(trace, batch.decision.reasons, batch.decision.covered));
    }
  }
  const amountByFamily = [...amounts.entries()].sort(([a], [b]) => a - b)
    .map(([family, units]) => ({ family, units }));
  return {
    accepted, pending, held, shares, amountByFamily,
    unavailable: result.capsules.filter(row => !row.closed || row.problem || row.rejected.length).map(row => row.label),
  };
}
