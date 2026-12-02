// plan.mjs serves a maintainer's re-test request (fleet/retest-request.mjs, sealmark-site#69): a claimed server that is
// not due is planned when its claim file asks, inside the backoff and the cap, never for a held server.
// Runs plan.mjs in a scratch folder with the network stubbed out (every npm lookup answers version 1.0.0).
// Run from the repository root: node --test fleet/plan-retest.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const plan = path.join(here, "plan.mjs");
const day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const today = day(0);

// A server graded yesterday at the latest version with the latest Sealmark: not due on its own.
const server = (id, o = {}) => ({ id, name: id, ecosystem: "npm", launch: `npx -y ${id}`, versionTested: "1.0.0", sealmark: { version: "1.0.0" }, testedAt: day(1), ...o });
const claimed = (retest, o = {}) => ({ checkedAt: today, claim: { repo: "o/r", repoId: 7, checkedAt: today, issues: "on", retest, ...o } });

function run({ servers, facts = {}, history = [] }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-retest-"));
  try {
    fs.mkdirSync(path.join(dir, "web/content/data"), { recursive: true });
    fs.mkdirSync(path.join(dir, "fleet"));
    fs.writeFileSync(
      path.join(dir, "preload.mjs"),
      'globalThis.fetch = async (u) => String(u).startsWith("https://registry.npmjs.org/") ? { ok: true, json: async () => ({ version: "1.0.0" }) } : { ok: false, json: async () => ({}) };\n',
    );
    fs.writeFileSync(path.join(dir, "web/content/data/server-results.json"), JSON.stringify({ servers }));
    fs.writeFileSync(path.join(dir, "fleet/server-facts.json"), JSON.stringify({ servers: facts }));
    fs.writeFileSync(path.join(dir, "fleet/history.jsonl"), history.map((h) => JSON.stringify(h)).join("\n") + "\n");
    const out = execFileSync(process.execPath, ["--import", path.join(dir, "preload.mjs"), plan], {
      cwd: dir,
      env: { PATH: process.env.PATH, MAX_NEW: "0", TARGET_TOTAL: "0" },
      stdio: "pipe",
    }).toString();
    const jobs = JSON.parse(fs.readFileSync(path.join(dir, "fleet-plan.json"), "utf8")).jobs;
    return { ids: jobs.map((j) => j.id).sort(), jobs, log: out };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("a request dated after the last test plans a server that is not due; without one it waits", () => {
  const r = run({ servers: [server("asked"), server("quiet"), server("unclaimed")], facts: { asked: claimed(today), quiet: claimed(undefined) } });
  assert.deepEqual(r.ids, ["asked"]);
  const job = r.jobs[0];
  assert.equal(job.launch, "npx -y asked@1.0.0", "the same pinned launch a due re-test gets");
  assert.equal(job.isNew, false);
  assert.match(r.log, /re-test requests: 1 asked, 1 served by request, 0 already due or waiting out a backoff, 0 wait for a later run/);
});

test("a request dated the same day as the last test was served already", () => {
  assert.deepEqual(run({ servers: [server("a", { testedAt: day(1) })], facts: { a: claimed(day(1)) } }).ids, []);
});

test("a request waits out the backoff of a server that keeps failing at this version", () => {
  const history = [
    { id: "a", version: "1.0.0", status: "failed", testedAt: day(1) },
    { id: "a", version: "1.0.0", status: "failed", testedAt: day(2) },
  ];
  const r = run({ servers: [server("a", { testedAt: day(3) })], facts: { a: claimed(today) }, history });
  assert.deepEqual(r.ids, []);
  assert.match(r.log, /re-test requests: 1 asked, 0 served by request, 1 already due or waiting out a backoff/);
});

test("a held server is never served and never counted", () => {
  const held = server("h", { checks: [{ id: "secret-echo", verdict: "fail", pack: "core" }] });
  const r = run({ servers: [held], facts: { h: claimed(today) } });
  assert.deepEqual(r.ids, []);
  assert.match(r.log, /re-test requests: 0 asked, 0 served/);
  assert.equal(r.log.includes("h "), false, "the held server's id is not in the job list");
});

test("at most 10 requests a run, oldest test first", () => {
  const servers = Array.from({ length: 12 }, (_, i) => server(`s${String(i).padStart(2, "0")}`, { testedAt: day(1 + (i % 4)) }));
  const facts = Object.fromEntries(servers.map((s) => [s.id, claimed(today)]));
  const r = run({ servers, facts });
  assert.equal(r.ids.length, 10);
  const oldest = [...servers].sort((a, b) => a.testedAt.localeCompare(b.testedAt) || a.id.localeCompare(b.id)).slice(0, 10).map((s) => s.id).sort();
  assert.deepEqual(r.ids, oldest);
  assert.match(r.log, /re-test requests: 12 asked, 10 served by request, 0 already due or waiting out a backoff, 2 wait for a later run/);
});
