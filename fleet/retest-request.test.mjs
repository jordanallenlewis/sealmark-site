// Unit tests for fleet/retest-request.mjs (a maintainer's re-test request from the claim file, sealmark-site#69).
// Run from the repository root: node --test fleet/retest-request.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { retestRequest, pickRequests, MAX_REQUESTS, REQUEST_DAYS } from "./retest-request.mjs";

const today = "2026-12-02";
const server = (o = {}) => ({ id: "a", testedAt: "2026-11-28", ...o });
const facts = (claim, o = {}) => ({ checkedAt: "2026-12-01", claim, ...o });
const claim = (retest, o = {}) => ({ repo: "o/r", repoId: 7, checkedAt: "2026-12-01", issues: "on", ...(retest ? { retest } : {}), ...o });

test("a request dated after the last test, within the window, counts", () => {
  assert.equal(retestRequest(server(), facts(claim("2026-12-01")), { today }), "requested");
  assert.equal(retestRequest(server(), facts(claim(today)), { today }), "requested", "today counts");
});

test("a request on or before the last test or the last attempt does nothing", () => {
  assert.equal(retestRequest(server({ testedAt: "2026-12-01" }), facts(claim("2026-12-01")), { today }), "served", "same day as the test");
  assert.equal(retestRequest(server({ testedAt: "2026-12-01T05:00:00Z" }), facts(claim("2026-12-01")), { today }), "served", "a full timestamp compares by day");
  assert.equal(retestRequest(server({ testedAt: "2026-12-01" }), facts(claim("2026-11-30")), { today }), "served");
  const tried = server({ lastAttempt: { date: "2026-12-01", status: "failed", kind: "start-fail" } });
  assert.equal(retestRequest(tried, facts(claim("2026-12-01")), { today }), "served", "same day as a failed attempt");
  assert.equal(retestRequest(tried, facts(claim(today)), { today }), "requested", "a later day than the attempt");
});

test("a never-tested server counts a request (it is due anyway)", () => {
  assert.equal(retestRequest(server({ testedAt: undefined }), facts(claim("2026-12-01")), { today }), "requested");
});

test("a request older than the window or in the future does nothing", () => {
  const old = new Date(Date.parse(today) - (REQUEST_DAYS + 1) * 864e5).toISOString().slice(0, 10);
  const edge = new Date(Date.parse(today) - REQUEST_DAYS * 864e5).toISOString().slice(0, 10);
  assert.equal(retestRequest(server({ testedAt: "2026-11-01" }), facts(claim(old)), { today }), "too-old");
  assert.equal(retestRequest(server({ testedAt: "2026-11-01" }), facts(claim(edge)), { today }), "requested", `${REQUEST_DAYS} days old still counts`);
  assert.equal(retestRequest(server(), facts(claim("2026-12-03")), { today }), "future");
});

test("no claim, an ended claim, a stale claim or a malformed date: no request", () => {
  assert.equal(retestRequest(server(), undefined, { today }), null);
  assert.equal(retestRequest(server(), facts(undefined), { today }), null);
  assert.equal(retestRequest(server(), facts(claim(null)), { today }), null, "a claim with no retest date");
  assert.equal(retestRequest(server(), facts({ ended: "repository-changed", repoId: 7, checkedAt: "2026-12-01", retest: "2026-12-01" }), { today }), null);
  assert.equal(retestRequest(server(), facts(claim("2026-12-01", { checkedAt: "2026-10-01" })), { today }), null, "claim not confirmed in 30 days");
  assert.equal(retestRequest(server(), facts(claim("2026-12-01"), { checkedAt: "2026-10-01" }), { today }), null, "facts entry not refreshed in 30 days");
  assert.equal(retestRequest(server(), facts(claim("2026-02-30")), { today }), null, "not a real date");
  assert.equal(retestRequest(server(), facts(claim("tomorrow")), { today }), null);
  assert.equal(retestRequest(server(), facts(claim(20261201)), { today }), null);
});

test("a server with a held security finding is never served a request", () => {
  assert.equal(retestRequest(server(), facts(claim("2026-12-01")), { today, held: true }), "held");
});

test("pickRequests: oldest test first, capped, and only servers not already due", () => {
  const servers = [];
  const factsById = {};
  for (let i = 0; i < MAX_REQUESTS + 3; i++) {
    const id = `s${String(i).padStart(2, "0")}`;
    servers.push({ id, testedAt: `2026-11-${String(10 + i).padStart(2, "0")}` });
    factsById[id] = facts(claim(today));
  }
  servers.push({ id: "due", testedAt: "2026-11-01" });
  factsById.due = facts(claim(today));
  servers.push({ id: "held", testedAt: "2026-11-02" });
  factsById.held = facts(claim(today));
  servers.push({ id: "none", testedAt: "2026-11-03" });
  const r = pickRequests(servers, factsById, { today, isDue: (s) => s.id === "due", isHeld: (s) => s.id === "held" });
  assert.equal(r.ids.size, MAX_REQUESTS);
  assert.deepEqual([...r.ids], servers.slice(0, MAX_REQUESTS).map((s) => s.id), "oldest testedAt first");
  assert.equal(r.ids.has("due"), false, "already due: the request adds nothing");
  assert.equal(r.ids.has("held"), false);
  assert.deepEqual(r.counts, { requested: MAX_REQUESTS + 4, served: MAX_REQUESTS, overCap: 3, alreadyDue: 1 }, "an already-due request counts as asked; held servers are left out");
});

test("pickRequests: the cap can be lowered, never raised past MAX_REQUESTS", () => {
  const servers = [server({ id: "a" }), server({ id: "b", testedAt: "2026-11-27" })];
  const f = { a: facts(claim(today)), b: facts(claim(today)) };
  assert.deepEqual([...pickRequests(servers, f, { today, max: 1 }).ids], ["b"]);
  assert.equal(pickRequests(servers, f, { today, max: 0 }).ids.size, 0);
  const many = Array.from({ length: MAX_REQUESTS + 2 }, (_, i) => server({ id: `m${i}` }));
  const mf = Object.fromEntries(many.map((x) => [x.id, facts(claim(today))]));
  assert.equal(pickRequests(many, mf, { today, max: 999 }).ids.size, MAX_REQUESTS);
});

test("pickRequests: equal test dates fall back to the id, so the pick does not depend on file order", () => {
  const f = { b: facts(claim(today)), a: facts(claim(today)) };
  const one = pickRequests([server({ id: "b" }), server({ id: "a" })], f, { today, max: 1 });
  assert.deepEqual([...one.ids], ["a"]);
});

test("a date that matches the pattern but does not exist is no request, never a throw (merge.mjs must not stop)", () => {
  assert.equal(retestRequest(server(), facts(claim("2026-13-01")), { today }), null);
  assert.equal(retestRequest(server(), facts(claim("2026-12-01", { checkedAt: "2026-99-01" })), { today }), null);
  assert.equal(retestRequest(server(), facts(claim("2026-12-01"), { checkedAt: "2026-12-45" }), { today }), null);
  assert.equal(retestRequest(server({ testedAt: "2026-14-01" }), facts(claim("2026-12-01")), { today }), "requested", "an unreadable test date reads as no test");
});
