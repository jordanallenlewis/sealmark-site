// Merges a fleet run's Sealmark JSON reports into the website's results file
// and appends grade history.
// Usage: node fleet/merge.mjs <reportsDir>

import fs from "node:fs";
import path from "node:path";
import { recordFailedAttempt } from "../web/lib/retest.mjs";
import { writeNotGraded } from "./not-graded.mjs";
import { recordArgs } from "./registry-args.mjs";
import { cleanError } from "./clean-error.mjs";
import { checkTools, schemasBefore, serverTools, toolSchemas } from "./check-tools.mjs";
import { checkEvidence, mergeEvidence } from "./evidence.mjs";
import { PRIVATE_RESULTS, redactResults } from "./redact-results.mjs";
import { updateStore } from "./private-store.mjs";
import { RUNS, appendRun, runRecord } from "./runs.mjs";
import { claimCount, servedRequests, snapshot } from "./claim-counts.mjs";
import { redactedChecks } from "../web/lib/disclosure.mjs";

/** `{ [key]: value }`, or nothing when the value is undefined (keeps entries without the data unchanged). */
const withKey = (key, value) => (value === undefined ? {} : { [key]: value });

const RESULTS = path.join("web", "content", "data", "server-results.json");
const DISCLOSURE = path.join("web", "content", "data", "disclosure.json");
const DISCOVERED = path.join("fleet", "discovered.json");
const HISTORY = path.join("fleet", "history.jsonl");
// What each public check observed, per server (the evidence viewer, fleet/evidence.mjs).
const EVIDENCE = path.join("fleet", "evidence.json");

const reportsDir = process.argv[2];
if (!reportsDir) {
  console.error("usage: node fleet/merge.mjs <reportsDir>");
  process.exit(1);
}

const today = new Date().toISOString().slice(0, 10);

function readJson(file) {
  try {
    const text = fs.readFileSync(file, "utf8");
    return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return null;
  }
}

const results = readJson(RESULTS) ?? { servers: [] };
if (!Array.isArray(results.servers)) results.servers = [];
let discovered = readJson(DISCOVERED);
if (!Array.isArray(discovered)) discovered = [];
// Every server as it stood before this run, for the count of re-test requests it answered (fleet/claim-counts.mjs).
const beforeRun = snapshot(results.servers, discovered);
// An existing file that cannot be read is left alone (and not rewritten), so one bad write never wipes every record.
const evidenceFile = fs.existsSync(EVIDENCE) ? readJson(EVIDENCE) : { servers: {} };
/** @type {[string, object | undefined][]} each graded server's new evidence record, or undefined to drop the old one */
const evidenceUpdates = [];

// History is an append-only JSONL log; create it and its folder if needed.
fs.mkdirSync(path.dirname(HISTORY), { recursive: true });
if (!fs.existsSync(HISTORY)) fs.writeFileSync(HISTORY, "");

function appendHistory(rec) {
  fs.appendFileSync(HISTORY, JSON.stringify(rec) + "\n");
}

const subfolders = fs
  .readdirSync(reportsDir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

const TELEMETRY = path.join("fleet", "telemetry.jsonl");
if (!fs.existsSync(TELEMETRY)) fs.writeFileSync(TELEMETRY, "");
// One structured record per server per run. Error text is scrubbed and cut: no secrets, paths or tool output.
function scrub(text) {
  return String(text ?? "")
    .replace(/\/(home|Users|runner)\/[^\s:)"']+/g, "<path>")
    .replace(/\b(gh[pousr]_|sk-|xox[bap]-|AKIA)[A-Za-z0-9_-]{8,}/g, "<secret>")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "<token>")
    .replace(/\d{4}-\d\d-\d\dT[\d_:.Z-]+/g, "<ts>")
    .slice(0, 240);
}
// startFail = the server never started (not Sealmark's fault); crash = Sealmark itself threw; timeout; other.
function failClass(error) {
  const e = String(error ?? "");
  if (/Connection closed|connect-timeout|did not answer initialize|Not signed in|ENOTCACHED|ETARGET|E404|fetch failed|ENOENT|No such file|No matching/i.test(e)) return "start-fail";
  if (/TypeError|ReferenceError|RangeError|Unhandled|at .*\.(js|ts):\d+|internal error|assertion/i.test(e)) return "sealmark-crash";
  if (/timed? ?out|timeout/i.test(e)) return "timeout";
  return "other";
}
// The CLI's typed start failure (cli/src/start-failure.ts). Only the fixed kind is kept: the advice and any server text stay out.
const START_KINDS = new Set(["dependency-resolution", "needs-credentials", "missing-runtime", "bad-launch", "initialize-timeout", "unknown"]);
const startKindOf = (report) => (typeof report?.startFailure?.kind === "string" && START_KINDS.has(report.startFailure.kind) ? report.startFailure.kind : undefined);
function appendTelemetry(rec) {
  fs.appendFileSync(TELEMETRY, JSON.stringify(rec) + "\n");
}
const LETTERS = "FDCBA"; // ascending, F is the worst letter
let merged = 0;
let failed = 0;
let added = 0;

for (const name of subfolders) {
  const dir = path.join(reportsDir, name);
  const meta = readJson(path.join(dir, "meta.json"));
  if (!meta || !meta.id) continue;
  const report = readJson(path.join(dir, "sealmark.json"));
  const run = readJson(path.join(dir, "run.json"));
  if (!report || report.status === "failed") {
    const errorText = cleanError(report?.error) || report?.error;
    const kind = report ? failClass(errorText) : "no-report";
    // Keep the last grade, but say on it that this re-test failed (web/lib/retest.mjs); a new server gets no entry.
    recordFailedAttempt(results.servers, meta.id, today, kind, startKindOf(report));
    appendHistory({
      id: meta.id,
      version: meta.version,
      // The registry arguments this try was started with: plan.mjs tries a server again at the same version only with
      // different arguments (fleet/registry-args.mjs failedKey).
      ...recordArgs(meta),
      testedAt: today,
      status: "failed",
      error: errorText ?? "no report",
    });
    appendTelemetry({
      id: meta.id, ecosystem: meta.ecosystem, serverVersion: meta.version ?? null, testedAt: today,
      sealmark: report?.sealmark?.version ?? "unknown", status: "failed",
      failClass: kind, errorSig: scrub(errorText ?? "no report"), startKind: startKindOf(report),
      // The launch line and package name this try used (public registry or repo data), to tell a bare `npx` start from a real one.
      name: typeof meta.name === "string" ? scrub(meta.name) : undefined, launch: typeof meta.launch === "string" ? scrub(meta.launch) : undefined,
      durationS: run?.durationS ?? null, exitCode: run?.exitCode ?? null,
    });
    failed += 1;
    continue;
  }
  const r = report;
  const entry = {
    id: meta.id,
    name: meta.name,
    ecosystem: meta.ecosystem,
    round: "fleet",
    refTested: meta.ecosystem === "github" ? (meta.version ?? null) : undefined,
    versionTested: r.server?.resolved?.package?.version ?? meta.version ?? r.server?.version ?? null,
    serverInfoName: r.server?.name ?? null,
    testedAt: (r.startedAt ?? today).slice(0, 10),
    sealmark: r.sealmark,
    standard: r.config?.standard ?? null,
    configHash: (r.config?.hash ?? "").slice(0, 19),
    launch: meta.launch,
    transport: r.server?.transport ?? null,
    toolCount: (r.server?.tools ?? []).length,
    // The tool names the server declared in this run (the per-tool table's rows).
    ...withKey("tools", serverTools(r.server, r.checks ?? [])),
    // Each tool's input schema as a short hash, and the hashes of the last graded run on an earlier day (tool drift on
    // the results page, site#54). Hashes only; nothing for a server with a security finding (fleet/check-tools.mjs).
    ...withKey("toolSchemas", toolSchemas(r.server, r.checks ?? [])),
    packs: Object.entries(r.packs ?? {}).map(([id, p]) => ({
      id: id,
      status: p.status,
      letter: p.grade?.letter ?? null,
      points: p.grade?.points ?? null,
      scored: p.grade?.scored ?? null,
      pct: p.grade?.pct ?? null,
      provisional: !!p.grade?.provisional,
      capped: !!p.grade?.capped,
      criticalFails: p.grade?.criticalFails ?? [],
      reason: p.reason ?? null,
    })),
    checks: (r.checks ?? []).map((c) => ({
      id: c.id,
      pack: c.pack,
      label: c.label,
      critical: !!c.critical,
      advisory: !!c.advisory,
      verdict: c.verdict,
      summary: c.summary,
      // The tools this check called, for per-tool verdicts; public checks only (fleet/check-tools.mjs).
      ...withKey("tools", checkTools(c, { checks: r.checks })),
    })),
    coverage: r.coverage ?? null,
    badge: r.badge ?? null,
    notCovered: r.notCovered ?? [],
    warnings: r.warnings ?? [],
    automated: true,
  };
  const idx = results.servers.findIndex((s) => s.id === meta.id);
  if (entry.toolSchemas) {
    const before = schemasBefore(idx >= 0 ? results.servers[idx] : undefined, entry.testedAt);
    if (before) entry.toolSchemasBefore = before;
  }
  if (idx >= 0) results.servers[idx] = entry;
  else results.servers.push(entry);
  evidenceUpdates.push([meta.id, checkEvidence(r)]);
  merged += 1;
  if (meta.isNew && !discovered.some((d) => d.id === meta.id)) {
    discovered.push({ id: meta.id, name: meta.name, ecosystem: meta.ecosystem, launch: meta.launch });
    added += 1;
  }
  let worst = null;
  const graded = {};
  for (const p of entry.packs) {
    if (p.status !== "graded" || p.letter == null) continue;
    graded[p.id] = p.letter;
    if (worst === null || LETTERS.indexOf(p.letter) < LETTERS.indexOf(worst)) worst = p.letter;
  }
  appendTelemetry({
    id: meta.id, ecosystem: meta.ecosystem, serverVersion: entry.versionTested, testedAt: entry.testedAt,
    sealmark: entry.sealmark?.version ?? null, status: "ok", worst,
    packs: graded,
    // rule hits: every check that did not pass, by id, with its verdict and whether it capped the grade
    ruleHits: entry.checks.filter((c) => c.verdict !== "pass" && c.verdict !== "na").map((c) => [c.id, c.verdict, c.critical ? 1 : 0, c.advisory ? 1 : 0]),
    checkCount: entry.checks.length,
    notCovered: entry.notCovered.length, warnings: entry.warnings.length,
    toolCount: entry.toolCount, durationS: run?.durationS ?? null, exitCode: run?.exitCode ?? null,
  });
  appendHistory({
    id: meta.id,
    version: entry.versionTested,
    sealmark: entry.sealmark?.version ?? null,
    testedAt: entry.testedAt,
    status: "ok",
    worst,
    packs: graded,
  });
}

// server-results.json is public: the text of a held security finding is taken out of it here, where it is written, and
// handed to this run's private reports through a gitignored file (fleet/redact-results.mjs). An unreadable disclosure
// file counts as no entries, so every finding is held (fail closed).
const disclosureEntries = readJson(DISCLOSURE)?.findings ?? {};
// Claim counts for the run log (sealmark-site#69): counts only, held servers left out (the page's own rule), read
// before the held text is taken out. An unreadable facts file counts nothing. Counting must never cost a run its
// grades: on any error the run's line simply carries no counts.
let claimCounts = {};
try {
  const isHeld = (x) => redactedChecks(x, disclosureEntries, today).size > 0;
  const claimFacts = readJson(path.join("fleet", "server-facts.json"))?.servers ?? {};
  claimCounts = {
    claims: claimCount(results.servers, claimFacts, { today, isHeld }),
    retestServed: servedRequests(beforeRun, [...results.servers, ...discovered], claimFacts, { today, isHeld }),
  };
} catch (err) {
  console.error(`claim counts skipped: ${err?.name ?? "error"}`);
}
const removed = redactResults(results, disclosureEntries, today);
// With FLEET_STORE_KEY the text of every still-held server is kept between runs, encrypted (fleet/private-store.mjs).
const handoff = updateStore({ secret: process.env.FLEET_STORE_KEY, removed, results, entries: disclosureEntries, today, log: console.error });
fs.writeFileSync(PRIVATE_RESULTS, JSON.stringify({ note: "PRIVATE: gitignored, never committed.", servers: handoff }) + "\n");
fs.writeFileSync(RESULTS, JSON.stringify(results, null, 2) + "\n");
fs.writeFileSync(DISCOVERED, JSON.stringify(discovered, null, 2) + "\n");
// A failed re-test keeps the server's last record, as server-results.json keeps its last result.
if (!evidenceFile) console.error(`${EVIDENCE} is unreadable: left as it is, no evidence written this run`);
else {
  const evidenceServers = mergeEvidence(evidenceFile.servers, evidenceUpdates, new Set(results.servers.map((x) => x.id)));
  // One server per line, so a run's diff shows which servers changed.
  const evidenceLines = Object.entries(evidenceServers).map(([id, rec]) => `${JSON.stringify(id)}:${JSON.stringify(rec)}`);
  fs.writeFileSync(EVIDENCE, `{"note":"Written by fleet/merge.mjs from the CLI reports; public checks only (fleet/evidence.mjs).","servers":{\n${evidenceLines.join(",\n")}\n}}\n`);
}
// The "Not graded yet" list on /results/ (fleet/not-graded.mjs), from the history and results just written.
const notGraded = writeNotGraded();
// The run log behind the real cadence on /status/ (fleet/runs.mjs); a run that merged no reports adds nothing.
appendRun(RUNS, runRecord(new Date().toISOString(), { graded: merged, failed, added }, process.env.GITHUB_EVENT_NAME, claimCounts));
console.log(`merged ${merged} report(s), ${failed} failed, ${added} new, ${notGraded.count} not graded yet`);
if (claimCounts.claims !== undefined) console.log(`claims: ${claimCounts.claims} server(s) with a results page claimed, ${claimCounts.retestServed} re-test request(s) answered`);
