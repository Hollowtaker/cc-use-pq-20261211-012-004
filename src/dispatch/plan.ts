import { shareDecision, type ShareDecision } from "../quality/inspection.js";
import type { Result } from "./witness.js";

export interface Destination {
  name: string;
  families: number[];
  capacity: number;
  perBatch: number;
}
export interface Order {
  batch: number;
  destination: string;
  priority: number;
  /** Optional contiguous stage range when one furnace batch carries several shares. */
  share?: [number, number];
}
export interface Assignment {
  batch: number;
  family: number | null;
  amount: number | null;
  destination: string;
  share?: [number, number];
  state: "ready" | "held" | "missing" | "unsupported" | "over-limit";
  reason: string;
}
export interface Plan {
  assignments: Assignment[];
  destinations: { name: string; assigned: number; left: number; batches: number[] }[];
}

function validId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 0xffffffff;
}

function validShare(value: unknown): value is [number, number] {
  return Array.isArray(value) && value.length === 2 &&
    Number.isInteger(value[0]) && Number.isInteger(value[1]) && value[0] >= 1 && value[0] <= value[1];
}

function readDestinations(raw: unknown): Destination[] {
  if (!Array.isArray(raw) || raw.length > 64) throw new Error("invalid destination list");
  const names = new Set<string>();
  return raw.map(row => {
    if (!row || typeof row.name !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(row.name) ||
        names.has(row.name) || !validId(row.capacity) || !validId(row.perBatch) || row.perBatch > row.capacity ||
        !Array.isArray(row.families) || row.families.length === 0 || row.families.length > 128 ||
        !row.families.every(validId) || new Set(row.families).size !== row.families.length) {
      throw new Error("invalid destination");
    }
    names.add(row.name);
    return { name: row.name, capacity: row.capacity, perBatch: row.perBatch, families: row.families };
  });
}

function readOrders(raw: unknown): Order[] {
  if (!Array.isArray(raw) || raw.length > 4096) throw new Error("invalid order list");
  const keys = new Set<string>();
  return raw.map(row => {
    if (!row || !validId(row.batch) || !validId(row.priority) || typeof row.destination !== "string" ||
        (row.share !== undefined && !validShare(row.share))) {
      throw new Error("invalid order");
    }
    const key = row.batch + ":" + (row.share ? row.share.join("-") : "all");
    if (keys.has(key)) throw new Error("invalid or repeated order");
    keys.add(key);
    return {
      batch: row.batch, priority: row.priority, destination: row.destination,
      ...(row.share ? { share: [row.share[0], row.share[1]] as [number, number] } : {}),
    };
  });
}

export function parsePlan(raw: unknown): { destinations: Destination[]; orders: Order[] } {
  if (!raw || typeof raw !== "object" || !("destinations" in raw) || !("orders" in raw)) {
    throw new Error("invalid plan");
  }
  return { destinations: readDestinations(raw.destinations), orders: readOrders(raw.orders) };
}

interface Candidate {
  family: number | null;
  amount: number | null;
  decision: Result["batches"][number]["decision"];
  share?: ShareDecision;
}

/** Resolve the exact material an order refers to, without guessing between groups. */
function resolved(order: Order, batch: Result["batches"][number] | undefined): Candidate | undefined {
  if (!batch) return undefined;
  const family = batch.trace.recipe?.value.family ?? null;
  if (order.share) {
    // An explicit share is judged on the inspection of its own stage range.
    const share = shareDecision(batch.trace, order.share[0], order.share[1]);
    return { family, amount: share.state === "accepted" ? share.amount : null, decision: batch.decision, share };
  }
  if (batch.shares.length === 0) {
    return { family, amount: batch.trace.amount, decision: batch.decision };
  }
  // A fully accepted batch is dispatched whole: its witness covers the furnace and
  // its quantity is the batch total, never a duplicated subset.
  if (batch.decision.state === "accepted") {
    return { family, amount: batch.trace.amount, decision: batch.decision, share: wholeShare(batch) };
  }
  const cleared = batch.shares.filter(row => row.state === "accepted");
  const deferred = batch.shares.filter(row => row.state !== "accepted");
  // Only one group of the furnace was inspected: send that group and defer the rest.
  if (cleared.length === 1 && deferred.length === 1) {
    return { family, amount: cleared[0].amount, decision: batch.decision, share: cleared[0] };
  }
  return { family, amount: batch.trace.amount, decision: batch.decision };
}

function wholeShare(batch: Result["batches"][number]): ShareDecision {
  return shareDecision(batch.trace, 1, batch.trace.steps.at(-1)!.step.sequence);
}

function assign(order: Order, candidate: Candidate | undefined, site: Destination | undefined,
  remaining: number): Assignment {
  const share = candidate?.share;
  const base = {
    batch: order.batch, destination: order.destination,
    family: candidate?.family ?? null,
    amount: share?.amount ?? candidate?.amount ?? null,
    ...(share ? { share: [share.first, share.last] as [number, number] } : order.share ? { share: order.share } : {}),
  };
  if (!candidate) return { ...base, state: "missing", reason: "no batch entry" };
  if (order.share && !share) {
    return { ...base, state: "held", reason: "requested material share is not independently inspected" };
  }
  if (share) {
    if (share.state !== "accepted") {
      return { ...base, state: "held", reason: share.reasons.join("; ") || "requested material share is not cleared" };
    }
    if (!site || !site.families.includes(candidate.family!)) {
      return { ...base, state: "unsupported", reason: "destination does not accept this material family" };
    }
    if (share.amount > site.perBatch || share.amount > remaining) {
      return { ...base, state: "over-limit", reason: "destination capacity exceeded" };
    }
    return { ...base, state: "ready", reason: "" };
  }
  if (candidate.decision.state !== "accepted") {
    return { ...base, state: "held", reason: candidate.decision.reasons.join("; ") };
  }
  if (!site || !site.families.includes(candidate.family!)) {
    return { ...base, state: "unsupported", reason: "destination does not accept this material family" };
  }
  if (candidate.amount === null || candidate.amount > site.perBatch || candidate.amount > remaining) {
    return { ...base, state: "over-limit", reason: "destination capacity exceeded" };
  }
  return { ...base, state: "ready", reason: "" };
}

export function plan(result: Result, input: ReturnType<typeof parsePlan>): Plan {
  const batches = new Map(result.batches.map(row => [row.trace.number, row]));
  const sites = new Map(input.destinations.map(row => [row.name, row]));
  const tracking = new Map(input.destinations.map(site => [site.name, {
    name: site.name, assigned: 0, left: site.capacity, batches: [] as number[],
  }]));
  const orders = [...input.orders].sort((a, b) => a.priority - b.priority || a.batch - b.batch ||
    (a.share?.[0] ?? 0) - (b.share?.[0] ?? 0));
  // Promised stage ranges per batch: overlapping ranges would count the same material twice.
  const promised = new Map<number, [number, number][]>();
  const overlaps = (batch: number, range: [number, number]) =>
    (promised.get(batch) ?? []).some(([from, to]) => range[0] <= to && from <= range[1]);
  const assignments = orders.map(order => {
    const tally = tracking.get(order.destination);
    const candidate = resolved(order, batches.get(order.batch));
    const share = candidate?.share;
    let assigned: Assignment;
    if (share && overlaps(share.batch, [share.first, share.last])) {
      assigned = {
        batch: order.batch, destination: order.destination,
        family: candidate.family, amount: candidate.amount,
        share: [share.first, share.last],
        state: "held", reason: "material already promised to another destination",
      };
    } else {
      assigned = assign(order, candidate, sites.get(order.destination), tally?.left ?? 0);
    }
    if (assigned.state === "ready") {
      if (share) {
        const list = promised.get(share.batch) ?? [];
        list.push([share.first, share.last]);
        promised.set(share.batch, list);
      }
      if (tally) {
        tally.assigned += assigned.amount!;
        tally.left -= assigned.amount!;
        if (!tally.batches.includes(order.batch)) tally.batches.push(order.batch);
      }
    }
    return assigned;
  });
  return { assignments, destinations: [...tracking.values()] };
}
