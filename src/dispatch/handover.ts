import type { Capsule } from "../capsule/intake.js";
import { hash } from "../capsule/layout.js";
import { groupShareKey } from "../quality/inspection.js";
import type { Plan } from "./plan.js";
import { issue, reopen, type Witness } from "./witness.js";

export interface Ticket {
  version: "coating-dispatch/2";
  site: string;
  issuedAt: number;
  batches: Witness[];
  units: number;
  digest: string;
}
/** A ticket on disk may still be a version 1 dispatch without any share field. */
type StoredTicket = Omit<Ticket, "version"> & { version: "coating-dispatch/1" | "coating-dispatch/2" };
/**
 * One dispatched material share of a furnace batch: a witness plus the stage range
 * and quantity it authorizes. Two shares of the same furnace never share a key, so
 * no quantity is counted for two destinations.
 */
export interface GroupLine {
  batch: number;
  share: [number, number];
  units: number;
  family: number;
  witness: string;
}
export interface Handover {
  site: string;
  accepted: number[];
  rejected: { batch: number; reason: string }[];
}
export interface Acknowledgment {
  version: "coating-ack/1";
  ticket: string;
  site: string;
  receivedAt: number;
  boxes: { batch: number; units: number; witness: string; share?: [number, number] }[];
}

export const ticketLimit = 96 * 1024;
export const ticketBatchLimit = 256;

function validShare(value: unknown): value is [number, number] {
  return Array.isArray(value) && value.length === 2 &&
    Number.isInteger(value[0]) && Number.isInteger(value[1]) &&
    value[0] >= 1 && value[0] <= value[1];
}

function shareOf(witness: Witness): [number, number] {
  return witness.facts.share ?? [1, witness.facts.stages];
}

function ticketDigest(ticket: Omit<StoredTicket, "digest">): string {
  const { version, site, issuedAt, batches, units } = ticket;
  if (version === "coating-dispatch/1") {
    return hash(Buffer.from(JSON.stringify({
      version, site, issuedAt, units,
      batches: batches.map(witness => [witness.facts.batch, witness.facts.amount, witness.signature]),
    }))).toString("hex");
  }
  return hash(Buffer.from(JSON.stringify({
    version, site, issuedAt, units,
    batches: batches.map(witness => [
      witness.facts.batch, witness.facts.amount, witness.signature, witness.facts.share ?? null,
    ]),
  }))).toString("hex");
}

function validateTicket(ticket: Ticket): boolean {
  const stored = ticket as StoredTicket;
  const { site, issuedAt, units, batches, version } = stored;
  // Version 1 tickets are still readable: a share field is simply absent.
  if ((version !== "coating-dispatch/1" && version !== "coating-dispatch/2") ||
      typeof site !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(site) ||
      !Number.isSafeInteger(issuedAt) || issuedAt < 0 || !Number.isSafeInteger(units) || units < 0 ||
      !Array.isArray(batches) || batches.length === 0 || batches.length > ticketBatchLimit) {
    return false;
  }
  const shares = new Set<string>();
  const whole = new Set<number>();
  let total = 0;
  for (const item of batches) {
    if (!item?.facts || !Number.isInteger(item.facts.batch) || item.facts.batch < 1 ||
        !Number.isSafeInteger(item.facts.amount) || item.facts.amount < 1 ||
        !Number.isSafeInteger(item.facts.stages) || item.facts.stages < 1 ||
        typeof item.signature !== "string" || !/^[a-f0-9]{64}$/.test(item.signature) ||
        (item.facts.share !== undefined &&
          (!validShare(item.facts.share) || item.facts.share[1] > item.facts.stages))) {
      return false;
    }
    const range = item.facts.share;
    if (!range) {
      if (whole.has(item.facts.batch)) return false;
      whole.add(item.facts.batch);
    }
    const key = groupShareKey(item.facts.batch, ...shareOf(item));
    if (shares.has(key)) return false;
    shares.add(key);
    total += item.facts.amount;
  }
  return total === units && ticket.digest === ticketDigest(stored);
}

export function handover(input: Capsule[], planned: Plan, site: string, issuedAt: number): Ticket {
  if (!Number.isSafeInteger(issuedAt) || issuedAt < 0) throw new Error("invalid dispatch time");
  const forSite = planned.destinations.find(d => d.name === site);
  const dispatched = planned.assignments.filter(row => row.destination === site && row.state === "ready");
  if (!forSite || !dispatched.length || dispatched.length > ticketBatchLimit) throw new Error("no eligible dispatch");
  if (dispatched.some(row => !row.share)) throw new Error("assignment lacks a material share");
  const keys = new Set(dispatched.map(row => groupShareKey(row.batch, ...row.share!)));
  if (keys.size !== dispatched.length) throw new Error("material share promised twice");
  const witnesses = dispatched.map(row => {
    const proof = issue(input, row.batch, row.share);
    if (proof.facts.family !== row.family || proof.facts.amount !== row.amount) {
      throw new Error("material differs from dispatch plan");
    }
    return proof;
  });
  const payload = {
    version: "coating-dispatch/2" as const, site, issuedAt, batches: witnesses,
    units: witnesses.reduce((total, row) => total + row.facts.amount, 0),
  };
  if (payload.units !== forSite.assigned) throw new Error("assignment total differs");
  if (Buffer.byteLength(JSON.stringify(payload)) > ticketLimit) throw new Error("dispatch exceeds ticket budget");
  return { ...payload, digest: ticketDigest(payload) };
}

export function checkHandover(ticket: Ticket, site: string, input: Capsule[]): Handover {
  const result: Handover = { site, accepted: [], rejected: [] };
  if (ticket.site !== site || !validateTicket(ticket)) throw new Error("ticket scope or digest differs");
  const seen = new Set<string>();
  for (const item of ticket.batches) {
    const key = groupShareKey(item.facts.batch, ...shareOf(item));
    if (seen.has(key)) {
      result.rejected.push({ batch: item.facts.batch, reason: "material share appears twice" });
      continue;
    }
    seen.add(key);
    const receipt = reopen(input, item);
    if (!receipt.verified) {
      result.rejected.push({ batch: item.facts.batch, reason: receipt.reason ?? "unknown" });
      continue;
    }
    if (!result.accepted.includes(item.facts.batch)) result.accepted.push(item.facts.batch);
  }
  return result;
}

export function acknowledge(ticket: Ticket, ack: Acknowledgment) {
  if (!validateTicket(ticket) || ack.version !== "coating-ack/1" || ack.ticket !== ticket.digest ||
      ack.site !== ticket.site || !Number.isSafeInteger(ack.receivedAt) || ack.receivedAt < ticket.issuedAt ||
      !Array.isArray(ack.boxes) || ack.boxes.length > 512) {
    throw new Error("acknowledgment does not match dispatch");
  }
  const remaining = new Map<string, { witness: Witness; units: number; claimed: boolean }>();
  const expected = ticket.batches.map(witness => {
    const share = shareOf(witness);
    const key = groupShareKey(witness.facts.batch, ...share);
    remaining.set(key, { witness, units: witness.facts.amount, claimed: false });
    return { key, batch: witness.facts.batch, share };
  });
  const unexpected = new Set<number>();
  const conflicting = new Set<number>();
  const confirmedShares: GroupLine[] = [];
  for (const line of ack.boxes) {
    if (!Number.isInteger(line.batch) || line.batch < 1 || !Number.isSafeInteger(line.units) ||
        line.units < 0 || typeof line.witness !== "string" || !/^[a-f0-9]{64}$/.test(line.witness) ||
        (line.share !== undefined && !validShare(line.share))) {
      throw new Error("malformed acknowledgment item");
    }
    const matches = expected.filter(row => row.batch === line.batch &&
      (!line.share || (row.share[0] === line.share[0] && row.share[1] === line.share[1])));
    if (!matches.length) {
      unexpected.add(line.batch);
      continue;
    }
    const chosen = matches.find(row => remaining.get(row.key)!.witness.signature === line.witness) ?? matches[0];
    const entry = remaining.get(chosen.key)!;
    if (entry.witness.signature !== line.witness || entry.units !== line.units) {
      conflicting.add(line.batch);
      continue;
    }
    if (entry.claimed) continue; // an exact repeat of a settled claim changes nothing
    entry.claimed = true;
    confirmedShares.push({
      batch: chosen.batch, share: [...chosen.share] as [number, number], units: entry.units,
      family: entry.witness.facts.family, witness: line.witness,
    });
  }
  const open = expected.filter(row => !remaining.get(row.key)!.claimed);
  const openBatches = new Set(open.map(row => row.batch));
  const settled = [...new Set(confirmedShares.map(row => row.batch))];
  // Only batches whose every share is confirmed, with no competing claim, count as confirmed.
  const confirmed = settled.filter(batch => !openBatches.has(batch) && !conflicting.has(batch)).sort((a, b) => a - b);
  // Competing or partial claims for a batch withhold its whole acknowledged quantity.
  const disputed = new Set([...conflicting, ...settled.filter(batch => openBatches.has(batch))]);
  const acknowledgedUnits = confirmedShares
    .filter(row => !disputed.has(row.batch))
    .reduce((total, row) => total + row.units, 0);
  const missing = [...openBatches].filter(batch => !conflicting.has(batch)).sort((a, b) => a - b);
  return {
    ticket: ticket.digest, site: ticket.site, confirmed, confirmedShares, missing,
    conflicting: [...conflicting].filter(batch => !unexpected.has(batch)).sort((a, b) => a - b),
    unexpected: [...unexpected].sort((a, b) => a - b),
    acknowledgedUnits,
    complete: !open.length && !conflicting.size && !unexpected.size,
  };
}

export function unresolvedOrders(plan: Plan): Plan["assignments"] {
  return plan.assignments.filter(row => row.state !== "ready");
}
