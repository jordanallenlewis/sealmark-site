// Unit tests for fleet/claim-counts.mjs (the claim counts in the fleet run log, sealmark-site#69 section 7).
// Run from the repository root: node --test fleet/claim-counts.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { claimCount, servedRequests, snapshot } from "./claim-counts.mjs";

const today = "2026-12-02";
const claim = (o = {}) => ({ repo: "o/r", repoId: 7, checkedAt: "2026-12-01", issues: "on", ...o });
const facts = (c, o = {}) => ({ checkedAt: "2026-12-01", repo: { name: "o/r" }, claimable: true, ...(c ? { claim: c } : {}), ...o });
const notHeld = () => false;

test("claims: counts the servers whose page shows a claim", () => {
  const servers = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];
  const byId = { a: facts(claim()), b: facts(claim()), c: facts(null), d: facts(claim({ ended: "2026-11-30" })) };
  assert.equal(claimCount(servers, byId, { today, isHeld: notHeld }), 2, "an unclaimed or ended claim does not count");
});

test("claims: a held server's claim is left out, and so is a stale one", () => {
  const servers = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const byId = { a: facts(claim()), b: facts(claim()), c: facts(claim({ checkedAt: "2026-10-01" })) };
  assert.equal(claimCount(servers, byId, { today, isHeld: (s) => s.id === "a" }), 1);
});

test("claims: a server listed twice counts once; no facts counts nothing", () => {
  assert.equal(claimCount([{ id: "a" }, { id: "a" }], { a: facts(claim()) }, { today, isHeld: notHeld }), 1);
  assert.equal(claimCount([{ id: "a" }], undefined, { today, isHeld: notHeld }), 0);
  assert.equal(claimCount([{ id: "a" }, null, {}], { a: facts(claim()) }, { today, isHeld: notHeld }), 1);
});

test("served: a request that stood before the merge and is answered after it", () => {
  const byId = { a: facts(claim({ retest: "2026-12-01" })), b: facts(claim({ retest: "2026-12-01" })) };
  const before = snapshot([{ id: "a", testedAt: "2026-11-20" }, { id: "b", testedAt: "2026-11-20" }]);
  // a was re-tested this run; b was not
  const after = [{ id: "a", testedAt: "2026-12-02T08:00:00Z" }, { id: "b", testedAt: "2026-11-20" }];
  assert.equal(servedRequests(before, after, byId, { today, isHeld: notHeld }), 1);
});

test("served: a failed attempt answers a request too", () => {
  const byId = { a: facts(claim({ retest: "2026-12-01" })) };
  const before = snapshot([{ id: "a", testedAt: "2026-11-20" }]);
  const after = [{ id: "a", testedAt: "2026-11-20", lastAttempt: { date: today, status: "failed", kind: "timeout" } }];
  assert.equal(servedRequests(before, after, byId, { today, isHeld: notHeld }), 1);
});

test("served: the snapshot is a copy, so changing an entry in place after it still counts", () => {
  const list = [{ id: "a", testedAt: "2026-11-20" }];
  const byId = { a: facts(claim({ retest: "2026-12-01" })) };
  const before = snapshot(list);
  list[0].testedAt = "2026-12-02T08:00:00Z"; // merge.mjs updates entries in place
  assert.equal(servedRequests(before, list, byId, { today, isHeld: notHeld }), 1);
});

test("served: a server that moved from discovered.json to the results counts once", () => {
  const byId = { a: facts(claim({ retest: "2026-12-01" })) };
  const before = snapshot([], [{ id: "a", name: "a" }]); // a discovered server never graded (merge marks attempts on results only)
  const after = [{ id: "a", testedAt: "2026-12-02T08:00:00Z" }];
  assert.equal(servedRequests(before, after, byId, { today, isHeld: notHeld }), 1);
  // listed in both after the merge (results first): still one
  assert.equal(servedRequests(before, [...after, { id: "a", lastAttempt: { date: today } }], byId, { today, isHeld: notHeld }), 1);
});

test("served: no request before, an already-served one, or a held server: nothing", () => {
  const before = snapshot([{ id: "a", testedAt: "2026-11-20" }, { id: "b", testedAt: "2026-12-01" }, { id: "c", testedAt: "2026-11-20" }]);
  const after = [{ id: "a", testedAt: "2026-12-02" }, { id: "b", testedAt: "2026-12-02" }, { id: "c", testedAt: "2026-12-02" }];
  const byId = { a: facts(claim()), b: facts(claim({ retest: "2026-12-01" })), c: facts(claim({ retest: "2026-12-01" })) };
  assert.equal(servedRequests(before, after, byId, { today, isHeld: (s) => s.id === "c" }), 0, "a: no retest date; b: served before this run; c: held");
});

test("served: a server that has gone from the lists is not counted", () => {
  const byId = { a: facts(claim({ retest: "2026-12-01" })) };
  assert.equal(servedRequests(snapshot([{ id: "a", testedAt: "2026-11-20" }]), [], byId, { today, isHeld: notHeld }), 0);
  assert.equal(servedRequests(snapshot([{ id: "a", testedAt: "2026-11-20" }]), [{ id: "a", testedAt: "2026-12-02" }], undefined, { today, isHeld: notHeld }), 0);
});
