// The one-time re-try list (fleet/retry-once.mjs, sealmark-site#127) and its use in plan.mjs discovery.
// plan.mjs runs in a scratch folder with the registry stubbed. Run from the repository root: node --test fleet/retry-once.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseRetryList, retryIds } from "./retry-once.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const plan = path.join(here, "plan.mjs");
const D = "2026-12-02";
const fail = (id, testedAt) => JSON.stringify({ id, version: "1.0.0", testedAt, status: "failed", error: "Connection closed" });

test("a listed id is let through until an attempt dated on or after the file's date is recorded", () => {
  const list = parseRetryList(JSON.stringify({ date: D, ids: ["a", "b"] }));
  assert.deepEqual([...retryIds([fail("a", "2026-11-09"), fail("b", "2026-11-09")].join("\n"), list)].sort(), ["a", "b"]);
  assert.deepEqual([...retryIds([fail("a", "2026-11-09"), fail("b", "2026-12-03")].join("\n"), list)], ["a"]);
  assert.deepEqual([...retryIds(fail("a", D), list)], ["b"], "an attempt on the file's own date counts as the re-try");
});

test("an empty, missing or malformed file lets nobody through", () => {
  for (const text of [undefined, "", "not json", "{}", JSON.stringify({ date: D }), JSON.stringify({ ids: ["a"] }), JSON.stringify({ date: "soon", ids: ["a"] }), JSON.stringify({ date: D, ids: [] })]) {
    assert.equal(retryIds(fail("a", "2026-11-09"), parseRetryList(text)).size, 0, String(text));
  }
});

test("a bad history line is skipped", () => {
  const list = parseRetryList(JSON.stringify({ date: D, ids: ["a"] }));
  assert.deepEqual([...retryIds("{oops\n" + fail("a", "2026-11-09"), list)], ["a"]);
});

// ---- plan.mjs discovery -------------------------------------------------------------------------------------------
const entry = (name) => ({ server: { name: "io.test/" + name, packages: [{ registryType: "npm", identifier: name, version: "1.0.0", transport: { type: "stdio" } }] }, _meta: { "io.modelcontextprotocol.registry/official": { isLatest: true } } });
function run({ history, retry }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-retry-"));
  try {
    fs.mkdirSync(path.join(dir, "web/content/data"), { recursive: true });
    fs.mkdirSync(path.join(dir, "fleet"));
    const listing = { servers: ["listed", "unlisted", "fresh"].map(entry), metadata: {} };
    fs.writeFileSync(
      path.join(dir, "preload.mjs"),
      `const listing = ${JSON.stringify(listing)};
globalThis.fetch = async (u) => String(u).startsWith("https://registry.modelcontextprotocol.io/") ? { ok: true, json: async () => listing } : String(u).startsWith("https://registry.npmjs.org/") ? { ok: true, json: async () => ({ version: "1.0.0" }) } : { ok: false, json: async () => ({}) };\n`,
    );
    fs.writeFileSync(path.join(dir, "web/content/data/server-results.json"), JSON.stringify({ servers: [] }));
    fs.writeFileSync(path.join(dir, "fleet/history.jsonl"), history.join("\n") + "\n");
    if (retry !== undefined) fs.writeFileSync(path.join(dir, "fleet/retry-once.json"), retry);
    execFileSync(process.execPath, ["--import", path.join(dir, "preload.mjs"), plan], { cwd: dir, env: { PATH: process.env.PATH, MAX_NEW: "5", TARGET_TOTAL: "0" }, stdio: "pipe" });
    return JSON.parse(fs.readFileSync(path.join(dir, "fleet-plan.json"), "utf8")).jobs;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const prior = [fail("listed", "2026-11-09"), fail("unlisted", "2026-11-09")];
const list = JSON.stringify({ date: D, ids: ["listed"] });

test("discovery tries a listed failed id once, with a launch line, and still skips an unlisted failed id", () => {
  const jobs = run({ history: prior, retry: list });
  assert.deepEqual(jobs.map((j) => j.id).sort(), ["fresh", "listed"]);
  const job = jobs.find((j) => j.id === "listed");
  assert.equal(job.isNew, true);
  assert.equal(job.launch, "npx -y listed@1.0.0", "the job carries the launch line merge.mjs writes to telemetry");
});

test("once an attempt is recorded after the file's date, the listed id is skipped again", () => {
  const jobs = run({ history: [...prior, fail("listed", "2026-12-03")], retry: list });
  assert.deepEqual(jobs.map((j) => j.id), ["fresh"]);
});

test("with no file, or an empty one, discovery is unchanged", () => {
  assert.deepEqual(run({ history: prior }).map((j) => j.id), ["fresh"]);
  assert.deepEqual(run({ history: prior, retry: "" }).map((j) => j.id), ["fresh"]);
  assert.deepEqual(run({ history: prior, retry: JSON.stringify({ date: D, ids: [] }) }).map((j) => j.id), ["fresh"]);
});

test("the committed list is well formed and holds the ids once", () => {
  const d = JSON.parse(fs.readFileSync(path.join(here, "retry-once.json"), "utf8"));
  assert.match(d.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(new Set(d.ids).size, d.ids.length);
  assert.ok(d.ids.every((i) => /^[a-z0-9-]+$/.test(i)));
});
