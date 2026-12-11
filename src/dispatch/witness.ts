import { hash } from "../capsule/layout.js";
import { receive, type Capsule, type Intake } from "../capsule/intake.js";
import { evaluate, materialShares, shareDecision, type Decision, type ShareDecision } from "../quality/inspection.js";
import { replay, type Batch } from "../quality/replay.js";

export interface Result {
  batches: { trace: Batch; decision: Decision; shares: ShareDecision[] }[];
  capsules: Intake["reports"];
}
export interface Witness {
  protocol: "coating-witness/1";
  facts: {
    batch: number;
    family: number;
    stages: number;
    amount: number;
    highest: number | null;
    evidence: Decision["evidence"];
    sources: { label: string; digest: string }[];
    share?: [number, number];
  };
  signature: string;
}

export function review(input: Capsule[]): Result {
  const intake = receive(input);
  const batches = [...intake.batches.entries()].sort(([a], [b]) => a - b).map(([number, items]) => {
    const trace = replay(number, items);
    return { trace, decision: evaluate(trace), shares: materialShares(trace) };
  });
  return { batches, capsules: intake.reports };
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)]));
  }
  return value;
}

export function signed(facts: Witness["facts"]): string {
  return hash(Buffer.from(JSON.stringify(stable(facts)))).toString("hex");
}

/**
 * Issue a witness for the whole batch, or for one material share of it. A share
 * witness only travels with the quantity its own stage range carries, so the
 * same furnace conclusion is never counted twice.
 */
export function issue(input: Capsule[], number: number, share?: readonly [number, number]): Witness {
  const result = review(input);
  const batch = result.batches.find(({ trace }) => trace.number === number);
  if (!batch) throw new Error("batch not cleared for dispatch");
  let amount = batch.trace.amount;
  let highest = batch.decision.measuredMaximum;
  let range: [number, number] | undefined;
  let evidence: Decision["evidence"];
  if (share) {
    const chosen = shareDecision(batch.trace, share[0], share[1]);
    if (chosen.state !== "accepted") throw new Error("share not cleared for dispatch");
    amount = chosen.amount;
    highest = chosen.measuredMaximum;
    range = [chosen.first, chosen.last];
    evidence = chosen.evidence;
  } else {
    if (batch.decision.state !== "accepted") throw new Error("batch not cleared for dispatch");
    evidence = batch.decision.evidence;
  }
  const sourcesUsed = new Set(evidence.map(x => x.label));
  const sources = result.capsules.filter(row => sourcesUsed.has(row.label))
    .map(row => ({ label: row.label, digest: row.digest! }));
  const facts: Witness["facts"] = {
    batch: number, family: batch.trace.recipe!.value.family, stages: batch.trace.steps.length,
    amount, highest, evidence, sources, ...(range ? { share: range } : {}),
  };
  if (Buffer.byteLength(JSON.stringify(facts)) > 192 * 1024) throw new Error("witness exceeds portable budget");
  return { protocol: "coating-witness/1", facts, signature: signed(facts) };
}

export function reopen(input: Capsule[], witness: Witness): { verified: boolean; reason?: string } {
  if (witness.protocol !== "coating-witness/1" || signed(witness.facts) !== witness.signature) {
    return { verified: false, reason: "witness digest differs" };
  }
  const sources = new Map(input.map(row => [row.label, row.bytes]));
  for (const source of witness.facts.sources) {
    const bytes = sources.get(source.label);
    if (!bytes || hash(bytes).toString("hex") !== source.digest) {
      return { verified: false, reason: "source missing or altered: " + source.label };
    }
  }
  try {
    const comparison = issue(input, witness.facts.batch, witness.facts.share);
    if (comparison.signature !== witness.signature) return { verified: false, reason: "evidence replay differs" };
    return { verified: true };
  } catch (error) {
    return { verified: false, reason: (error as Error).message };
  }
}
