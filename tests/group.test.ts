import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { issue, reopen, review } from "../src/dispatch/witness.js";
import { shift } from "../src/quality/shift.js";
import { handover, checkHandover, acknowledge, ticketLimit, type Acknowledgment } from "../src/dispatch/handover.js";
import { parsePlan, plan } from "../src/dispatch/plan.js";
import { openBundle, packTicket } from "../src/dispatch/compact.js";
import { sourceLookup } from "../src/dispatch/source.js";
import type { Payload } from "../src/capsule/payload.js";
import { batch, capsule, recipe } from "./case.js";

const furnace = 500;
const groupA: [number, number] = [1, 2];
const groupB: [number, number] = [3, 4];

/** One furnace run: four stages, only the first two carry an independent inspection. */
function twoGroups(): Payload[] {
  return [
    { slot: "recipe", revision: 9, family: 2, phases: [4, 6], limit: 90 },
    { slot: "step", phase: 4, sequence: 1, start: 10, finish: 12, area: 600, amount: 25 },
    { slot: "step", phase: 6, sequence: 2, start: 12, finish: 19, area: 800, amount: 35 },
    { slot: "step", phase: 4, sequence: 3, start: 19, finish: 24, area: 700, amount: 20 },
    { slot: "step", phase: 6, sequence: 4, start: 24, finish: 30, area: 650, amount: 40 },
    { slot: "check", first: 1, last: 2, result: "accept", measured: 81 },
    { slot: "close", count: 4, last: 4, amount: 120 },
  ];
}

function furnaceCapsule() {
  // Early shared records live in one equipment capsule; each group adds its own.
  return capsule("Furnace", 600n, twoGroups(), furnace);
}

function twoSites() {
  return parsePlan({
    destinations: [
      { name: "East", families: [2], capacity: 500, perBatch: 100 },
      { name: "West", families: [2], capacity: 500, perBatch: 100 },
    ],
    orders: [
      { batch: furnace, destination: "East", priority: 1, share: groupA },
      { batch: furnace, destination: "West", priority: 1, share: groupB },
    ],
  });
}

/** A fully cleared furnace run inspected in two adjacent groups. */
function splitAccepted(): Payload[] {
  return [
    { slot: "recipe", revision: 5, family: 2, phases: [4, 6], limit: 90 },
    { slot: "step", phase: 4, sequence: 1, start: 10, finish: 12, area: 600, amount: 25 },
    { slot: "step", phase: 6, sequence: 2, start: 12, finish: 19, area: 800, amount: 35 },
    { slot: "step", phase: 4, sequence: 3, start: 19, finish: 24, area: 700, amount: 20 },
    { slot: "step", phase: 6, sequence: 4, start: 24, finish: 30, area: 650, amount: 40 },
    { slot: "check", first: 1, last: 2, result: "accept", measured: 81 },
    { slot: "check", first: 3, last: 4, result: "accept", measured: 70 },
    { slot: "close", count: 4, last: 4, amount: 120 },
  ];
}

test("a furnace pass covers only the inspected group and defers the other", () => {
  const material = [furnaceCapsule()];
  const report = shift(review(material));
  assert.deepEqual(report.accepted, [
    { batch: furnace, family: 2, amount: 60, share: [1, 2] },
  ]);
  assert.equal(report.held.length, 1);
  assert.deepEqual(report.held[0].share, [3, 4]);
  assert.equal(report.held[0].amount, 60);
  assert.match(report.held[0].reasons.join(" "), /inspection does not cover stages 3–4/);
  // Confirmed quantity is not the furnace total, and the deferred share adds no units.
  assert.deepEqual(report.amountByFamily, [{ family: 2, units: 60 }]);
  // Each share lists the originals it actually used, and nothing outside its range.
  const [confirmed, deferred] = report.shares;
  assert.deepEqual(confirmed.originals.map(row => row.label), ["Furnace"]);
  assert.equal(confirmed.amount, 60);
  assert.equal(deferred.state, "held");
  assert.deepEqual(deferred.originals, []);
  assert.equal(report.pending.length, 1);
  assert.ok(report.pending[0].missing.includes("inspection"));
});

test("whole-furnace witness is refused while one group stays unconfirmed", () => {
  const material = [furnaceCapsule()];
  assert.throws(() => issue(material, furnace), /not cleared/);
  const whole = review(material).batches[0].decision;
  assert.equal(whole.state, "held");
  assert.deepEqual(whole.covered, [1, 2]);
});

test("each group carries its own confirmed quantity and witness", () => {
  const material = [furnaceCapsule()];
  const east = issue(material, furnace, groupA);
  assert.deepEqual(east.facts.share, [1, 2]);
  assert.equal(east.facts.amount, 60);
  assert.equal(east.facts.stages, 4);
  assert.deepEqual(reopen(material, east), { verified: true });
  assert.throws(() => issue(material, furnace, groupB), /not cleared/);
  const lookup = sourceLookup(material, east);
  assert.equal(lookup.failures.length, 0);
  // The deferred group's stages are not cited by the confirmed group's witness.
  assert.deepEqual(lookup.found.filter(row => row.value.slot === "step")
    .map(row => (row.value as Extract<Payload, { slot: "step" }>).sequence), [1, 2]);
});

test("planning refuses to count one material share for two destinations", () => {
  const material = [furnaceCapsule()];
  const planned = plan(review(material), twoSites());
  assert.deepEqual(planned.assignments.map(row => [row.destination, row.state, row.amount, row.share]), [
    ["East", "ready", 60, [1, 2]],
    ["West", "held", 60, [3, 4]],
  ]);
  assert.deepEqual(planned.destinations, [
    { name: "East", assigned: 60, left: 440, batches: [furnace] },
    { name: "West", assigned: 0, left: 500, batches: [] },
  ]);
  // Two orders on the same batch are ambiguous and never parsed.
  assert.throws(() => parsePlan({
    destinations: [
      { name: "East", families: [2], capacity: 500, perBatch: 100 },
      { name: "West", families: [2], capacity: 500, perBatch: 100 },
    ],
    orders: [
      { batch: furnace, destination: "East", priority: 1 },
      { batch: furnace, destination: "West", priority: 2 },
    ],
  }), /repeated order/);
  // Even inside one destination, the same inspected share cannot be booked twice.
  assert.throws(() => parsePlan({
    destinations: [{ name: "East", families: [2], capacity: 500, perBatch: 100 }],
    orders: [
      { batch: furnace, destination: "East", priority: 1, share: groupA },
      { batch: furnace, destination: "East", priority: 2, share: groupA },
    ],
  }), /repeated order/);
  // A plan assembled elsewhere still refuses to promise the same share twice.
  const handMade = {
    destinations: [
      { name: "East", families: [2], capacity: 500, perBatch: 100 },
      { name: "West", families: [2], capacity: 500, perBatch: 100 },
    ],
    orders: [
      { batch: furnace, destination: "East", priority: 1, share: groupA },
      { batch: furnace, destination: "West", priority: 2, share: groupA },
    ],
  };
  const contended = plan(review(material), handMade);
  assert.deepEqual(contended.assignments.map(row => [row.state, row.amount]), [
    ["ready", 60], ["held", 60],
  ]);
  assert.match(contended.assignments[1].reason, /another destination/);
  assert.equal(contended.destinations[1].assigned, 0);
});

test("a fully cleared furnace can still be split between two destinations", () => {
  const material = [capsule("Furnace", 620n, splitAccepted(), furnace)];
  const report = shift(review(material));
  assert.equal(report.held.length, 0);
  // Each adjacent group keeps its own confirmed quantity; the total is not doubled.
  assert.deepEqual(report.accepted.map(row => row.share), [groupA, groupB]);
  assert.deepEqual(report.amountByFamily, [{ family: 2, units: 120 }]);
  const planned = plan(review(material), twoSites());
  assert.deepEqual(planned.assignments.map(row => [row.destination, row.state, row.amount]), [
    ["East", "ready", 60],
    ["West", "ready", 60],
  ]);
  const east = handover(material, planned, "East", 300);
  const west = handover(material, planned, "West", 300);
  assert.equal(east.units, 60);
  assert.equal(west.units, 60);
  assert.deepEqual(east.batches[0].facts.share, groupA);
  assert.deepEqual(west.batches[0].facts.share, groupB);
  // The two destinations never receive the same share.
  assert.notEqual(east.batches[0].signature, west.batches[0].signature);
  // A whole-batch order still travels with the furnace total, once.
  const whole = plan(review(material), parsePlan({
    destinations: [{ name: "East", families: [2], capacity: 500, perBatch: 200 }],
    orders: [{ batch: furnace, destination: "East", priority: 1 }],
  }));
  assert.deepEqual(whole.assignments.map(row => [row.state, row.amount]), [["ready", 120]]);
  assert.equal(handover(material, whole, "East", 310).units, 120);
});

test("a handover ticket carries one group and reopens with only that quantity", () => {
  const material = [furnaceCapsule()];
  const planned = plan(review(material), twoSites());
  const ticket = handover(material, planned, "East", 200);
  assert.equal(ticket.units, 60);
  assert.deepEqual(ticket.batches.map(row => [row.facts.batch, row.facts.share, row.facts.amount]), [
    [furnace, [1, 2], 60],
  ]);
  assert.ok(Buffer.byteLength(JSON.stringify(ticket)) <= ticketLimit);
  assert.deepEqual(checkHandover(ticket, "East", material), { site: "East", accepted: [furnace], rejected: [] });
  // The unconfirmed group cannot be opened under the same ticket.
  assert.throws(() => handover(material, planned, "West", 210), /no eligible/);
  const bundle = packTicket(ticket, material, 64 * 1024);
  assert.deepEqual(openBundle(JSON.parse(JSON.stringify(bundle)), "East"), {
    ready: [furnace], unavailable: [], damaged: [], invalidBatches: [], ok: true,
  });
});

test("ten sub-batches sharing one set of small originals stay inside 96 KiB", () => {
  // One furnace run split into ten groups of two stages, each group inspected on
  // its own. All records come from the same small equipment capsule.
  const rows: Payload[] = [
    { slot: "recipe", revision: 3, family: 2, phases: [4, 6], limit: 90 },
  ];
  for (let index = 0; index < 10; index++) {
    const first = index * 2 + 1;
    rows.push({ slot: "step", phase: 4, sequence: first, start: first * 10, finish: first * 10 + 5, area: 400, amount: 5 });
    rows.push({ slot: "step", phase: 6, sequence: first + 1, start: first * 10 + 5, finish: first * 10 + 9, area: 410, amount: 5 });
  }
  for (let index = 0; index < 10; index++) {
    const first = index * 2 + 1;
    rows.push({ slot: "check", first, last: first + 1, result: "accept", measured: 70 });
  }
  rows.push({ slot: "close", count: 20, last: 20, amount: 100 });
  const sources = [capsule("Furnace", 700n, rows, furnace)];
  const report = shift(review(sources));
  assert.equal(report.shares.filter(row => row.state === "accepted").length, 10);
  assert.deepEqual(report.accepted.map(row => row.share), Array.from({ length: 10 }, (_, index) =>
    [index * 2 + 1, index * 2 + 2]));
  const staged = parsePlan({
    destinations: [{ name: "East", families: [2], capacity: 1000, perBatch: 100 }],
    orders: Array.from({ length: 10 }, (_, index) => ({
      batch: furnace, destination: "East", priority: index + 1,
      share: [index * 2 + 1, index * 2 + 2] as [number, number],
    })),
  });
  const planned = plan(review(sources), staged);
  assert.deepEqual(planned.assignments.map(row => [row.state, row.amount]), Array(10).fill(["ready", 10]));
  const ticket = handover(sources, planned, "East", 400);
  assert.equal(ticket.batches.length, 10);
  assert.equal(ticket.units, 100);
  assert.ok(Buffer.byteLength(JSON.stringify(ticket)) <= ticketLimit);
  assert.equal(new Set(ticket.batches.map(row => groupShareKeyOf(row.facts))).size, 10);
  // Every witness cites the same single equipment capsule.
  const cited = new Set(ticket.batches.flatMap(row => row.facts.sources.map(source => source.label)));
  assert.deepEqual([...cited], ["Furnace"]);
  assert.deepEqual(checkHandover(ticket, "East", sources).accepted, [furnace]);
  const ack: Acknowledgment = {
    version: "coating-ack/1", ticket: ticket.digest, site: "East", receivedAt: 410,
    boxes: ticket.batches.map(row => ({
      batch: row.facts.batch, units: row.facts.amount, witness: row.signature,
    })),
  };
  const receipt = acknowledge(ticket, ack);
  assert.equal(receipt.complete, true);
  assert.equal(receipt.acknowledgedUnits, 100);
  assert.equal(receipt.confirmedShares.length, 10);
});

function groupShareKeyOf(facts: { batch: number; share?: [number, number] }): string {
  return facts.batch + ":" + (facts.share ?? []).join("-");
}

test("ticket rejects a second claim on the same material share", () => {
  const material = [furnaceCapsule()];
  const planned = plan(review(material), twoSites());
  const ticket = handover(material, planned, "East", 200);
  const duplicated = {
    ...ticket,
    batches: [ticket.batches[0], ticket.batches[0]],
    units: ticket.units * 2,
  };
  // The digest binds the exact witness list, so a duplicated share is not a valid ticket.
  assert.throws(() => checkHandover(duplicated, "East", material), /scope or digest/);
  const receipt = acknowledge(ticket, {
    version: "coating-ack/1", ticket: ticket.digest, site: "East", receivedAt: 210,
    boxes: [{ batch: furnace, units: 60, witness: ticket.batches[0].signature }],
  });
  assert.deepEqual(receipt.confirmed, [furnace]);
  assert.equal(receipt.acknowledgedUnits, 60);
  const unknown = acknowledge(ticket, {
    version: "coating-ack/1", ticket: ticket.digest, site: "East", receivedAt: 210,
    boxes: [{ batch: furnace, units: 60, witness: "0".repeat(64) }],
  });
  assert.deepEqual(unknown.conflicting, [furnace]);
  assert.equal(unknown.acknowledgedUnits, 0);
});

test("legacy whole-batch tickets still reopen and acknowledge", () => {
  // A version 1 ticket from before grouping: one batch, no stage range.
  const material = [capsule("Furnace", 610n, recipe(), batch)];
  const witness = issue(material, batch);
  const facts = { ...witness.facts };
  const ticket = {
    version: "coating-dispatch/1" as unknown as "coating-dispatch/2",
    site: "East", issuedAt: 50, batches: [witness], units: witness.facts.amount,
    digest: "",
  };
  const digest = createHash("sha256").update(JSON.stringify({
    version: "coating-dispatch/1", site: "East", issuedAt: 50, units: witness.facts.amount,
    batches: [[facts.batch, facts.amount, witness.signature]],
  })).digest("hex");
  const stored = { ...ticket, digest };
  assert.deepEqual(checkHandover(stored, "East", material), { site: "East", accepted: [batch], rejected: [] });
  const receipt = acknowledge(stored, {
    version: "coating-ack/1", ticket: digest, site: "East", receivedAt: 60,
    boxes: [{ batch, units: facts.amount, witness: witness.signature }],
  });
  assert.equal(receipt.complete, true);
  assert.equal(receipt.acknowledgedUnits, 60);
});
