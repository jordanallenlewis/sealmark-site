// Tells MCP server owners their Sealmark grade: one GitHub issue per repository, opened on the first grade, never
// again. Runs in fleet.yml after merge.mjs, as a step that may fail without stopping the commit and deploy after it.
//
//   node fleet/notify-owners.mjs            draft or file, depending on the gate below
//   node fleet/notify-owners.mjs --dry      never files; writes the drafts file even when the gate is open
//
// Gate: issues are opened only when the OWNER_ISSUES_TOKEN secret is set AND OWNER_ISSUES_LIVE is "1" (the repository
// variable, or one hand-approved batch: the fleet workflow's "file_owner_issues" input, which also sets
// OWNER_ISSUES_APPROVED). Otherwise the next issues are written to fleet/owner-issues-draft.md for review.
//   - A hand-approved run posts only the "## owner/repo" entries of the committed draft, and only when the issue it
//     renders now is byte for byte the one in the draft; anything else is skipped and the log says why.
//   - The token is checked with GET /user in every mode. A 401 prints a warning and the read-only lookups fall back to
//     GITHUB_TOKEN; nothing is posted. An account in SELF (Jordan's own) is refused: issues come from the bot only.
//   - Pacing (fleet/owner-limits.mjs): MAX_OWNER_ISSUES per run (2), MAX_OWNER_ISSUES_PER_DAY (6) and _PER_WEEK (30) over
//     rolling windows, 30 minutes since the last notice, 2 minutes between posts in a run, one notice per repository
//     owner (user or organisation) per 7 days. The caps are also checked against the bot's real issue count on GitHub.
//   - One failed `gh` call never fails the run: a per-repository error (404, 410, 422, issues off) is recorded in the
//     ledger and the loop moves on; a repository that failed 3 times is skipped. A 401, 403, 429, a rate limit or any
//     other error stops the posting loop (not the run).
//
// Who gets an issue, in order (plan() below):
//   - HELD for private handling: a server with a failing or partly passing check that is not on the public allowlist
//     in fleet/security-checks.mjs (fail closed: an unknown check holds too). Every server is evaluated, also ungraded
//     ones and ones whose repository lookup failed. The whole repository is held. Held repositories go to the gitignored
//     fleet/owner-private-queue.json and fleet/owner-private-draft.md, never sent by this script; the public files and
//     the log give only their count;
//   - skipped for good or for now (listed under "Skipped" with the reason): no GitHub repository, opted out, our own,
//     3 failed posts, missing, archived, fork, issues off, issues off in the maintainer's claim file (that exact
//     repository only, claimIssuesOff()); a stale grade or a failed latest re-test; no tools declared;
//     no tool reached with a valid call (hygiene-only coverage) unless the grade is an A; a launch line that cannot be
//     reproduced as written ({dsn} placeholders, quotes); a grade below A that only weak signals explain; a newer
//     release than the one tested (waits for its re-test); a package that lives in a subfolder of a larger repository,
//     or a repository whose root package is not the package tested (a copy or a release-only repository);
//   - a renamed or transferred repository is followed to its canonical name, which is stored in owner-repos.json.
//
// Replies: every run reads the comments on the issues the bot opened. Replies from people are recorded in the ledger,
// listed in fleet/owner-weekly.md and the Actions step summary, and mirrored to one tracking issue in this repository
// ("Owner replies to Sealmark issues", created once with the workflow's GITHUB_TOKEN). Removal and recheck requests
// are listed first; acting on them is Jordan's call.
//
// Files (tracked, committed by the collect job):
//   fleet/owner-repos.json      server id -> GitHub repo (or null), resolved from the launch line or npm/PyPI metadata
//   fleet/owner-notified.json   the ledger: issues opened (with the baseline fleet/impact.mjs measures from), failed
//                               posts per repository, replies, and the tracking issue's number
//   fleet/owner-optout.json     repositories that asked not to hear from Sealmark; honoured forever, never pruned
//   fleet/owner-pick.json       optional {"repos": ["owner/repo"]}: a hand-picked extra batch goes first; it never restricts the drip
//                               (it did until 2026-11-17, and a list of two finished repositories silenced every run)
// The rate limits, the pause and the stability rules live in fleet/owner-limits.mjs.
//   fleet/owner-issues-draft.md the issues the next live run would open (rewritten each run while the gate is shut)
//   fleet/owner-weekly.md       the weekly counts and the replies of the last 7 days
// Not tracked (.gitignore): fleet/owner-private-queue.json and fleet/owner-private-draft.md, rewritten every run.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { ISSUE_MARKER, ORIGIN, RANK, failingChecks, issueDraft, letterOf, notPassed } from "../web/worker/notify-core.mjs";
import registry from "../web/content/generated/checks.json" with { type: "json" };
import { failedSince } from "../web/lib/retest.mjs";
import { ownerStatus, statusFile } from "./owner-status.mjs";
import { FILE as FACTS_FILE, collect as collectFacts, githubGetter } from "./server-facts.mjs";
import { FILE as SIGNS_FILE, refresh as refreshSigns } from "./mcp-signals.mjs";
import { writeNotGraded } from "./not-graded.mjs";
import { parseRepo, repoFromLaunch } from "./repo-url.mjs";
export { parseRepo, repoFromLaunch }; // moved to repo-url.mjs (the claim check reads them too); kept here for callers
import { LIMIT_DEFAULTS, account, activity, applyNegative, backoffFor, budget, byPriority, limitsFrom, negativeSignals, ownersBusy, pauseState, priority, recordRun, setPause, stability, stalled } from "./owner-limits.mjs";
import { candidates as privateCandidates, privateLimitsFrom, reportFor, sendReports } from "./private-reports.mjs";
import { PRIVATE_RESULTS } from "./redact-results.mjs";
import { alreadyEmailed, emailCandidates, emailLimitsFrom, resolveContact, sendNotices, sendReminders } from "./email-notices.mjs";
import { PUBLIC, isPublicCheck, isSecurityCheck, isWeakSignal, securityFindings } from "./security-checks.mjs";

export const FILES = {
  results: "web/content/data/server-results.json",
  repos: "fleet/owner-repos.json",
  ledger: "fleet/owner-notified.json",
  optout: "fleet/owner-optout.json",
  pick: "fleet/owner-pick.json",
  draft: "fleet/owner-issues-draft.md",
  privateQueue: "fleet/owner-private-queue.json",
  privateDraft: "fleet/owner-private-draft.md",
  mailReplied: "fleet/owner-mail-replied.json", // {refs: [...]} the notice refs (keyed hashes) whose maintainer replied; no repository names
  privateReports: "fleet/owner-private-reports.md", // gitignored: the exact text of the reports the next live run may send
  weekly: "fleet/owner-weekly.md",
  history: "fleet/history.jsonl",
  status: "fleet/owner-status.json", // public: what each server page shows about its issue (fleet/owner-status.mjs)
};
// Issues per run: MAX_OWNER_ISSUES when it is a whole number of at least 1, else 2.
export const DEFAULT_MAX_ISSUES = 2;
export function maxIssues(value) {
  const n = Number(String(value ?? "").trim() || NaN);
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_MAX_ISSUES;
}
export const MAX_ISSUES = maxIssues(process.env.MAX_OWNER_ISSUES);
export const FRESH_DAYS = 14; // a grade older than this waits for a re-test before its owner is told
export const SELF = ["jordanallenlewis"]; // never notify our own repositories, never post as this account
export const PACE_MS = 120_000; // between two posts inside one run; the gap between runs is limits.gapMinutes
export const OWNER_WINDOW_MS = 24 * 3600_000; // one issue per repository owner in this window
export const MAX_REPO_FAILURES = 3; // a repository whose post failed this often is skipped
export const TRACKING_REPO = "jordanallenlewis/sealmark-site";
export const TRACKING_TITLE = "Owner replies to Sealmark issues";
const RESOLVE_AGAIN_DAYS = 30; // a server with no repo found is looked up again after this long
const lookupBudget = (max) => max * 10 + 10; // repositories checked over the network per run

// ---- repository resolution ----

// The folder of a GitHub URL that points inside a repository (…/tree/main/packages/x), or "".
export function dirFromUrl(text) {
  const m = String(text ?? "").match(/github\.com[/:][^/]+\/[^/#?]+\/(?:tree|blob)\/[^/]+\/([^#?]+?)\/?(?:[#?].*)?$/i);
  return m ? m[1] : "";
}

const npmRepoUrl = (meta) => { const r = meta?.repository; return typeof r === "string" ? r : r?.url; };
export function repoFromNpm(meta) {
  return parseRepo(npmRepoUrl(meta)) ?? parseRepo(meta?.homepage) ?? parseRepo(meta?.bugs?.url);
}

const PYPI_KEYS = ["Source", "Source Code", "Repository", "Code", "GitHub", "Homepage", "Home"];
function pypiRepoUrl(meta) {
  const info = meta?.info ?? {};
  const urls = info.project_urls ?? {};
  for (const k of PYPI_KEYS) if (parseRepo(urls[k])) return urls[k];
  for (const v of Object.values(urls)) if (parseRepo(v)) return v;
  return parseRepo(info.home_page) ? info.home_page : null;
}
export function repoFromPypi(meta) {
  return parseRepo(pypiRepoUrl(meta));
}

async function getJson(fetchFn, url) {
  const res = await fetchFn(url, { headers: { accept: "application/json", "user-agent": "sealmark-fleet" } });
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res.json();
}

const npmLatestUrl = (name) => `https://registry.npmjs.org/${name.replace("/", "%2F")}/latest`;
const pypiUrl = (name) => `https://pypi.org/pypi/${encodeURIComponent(name)}/json`;

export async function resolveRepo(server, fetchFn = fetch) {
  if (server.ecosystem === "github") return { repo: repoFromLaunch(server.launch) ?? parseRepo(`github:${server.name}`), source: "launch" };
  if (server.ecosystem === "npm") return { repo: repoFromNpm(await getJson(fetchFn, npmLatestUrl(server.name))), source: "npm" };
  if (server.ecosystem === "pypi") return { repo: repoFromPypi(await getJson(fetchFn, pypiUrl(server.name))), source: "pypi" };
  return { repo: null, source: "unknown ecosystem" };
}

// ---- eligibility ----

// Why a graded server's grade is not fresh enough to tell its owner about, or null when it is.
export function staleReason(server, today) {
  const failed = failedSince(server);
  if (failed) return `latest re-test failed on ${failed.date}; waits for a fresh grade`;
  const days = (Date.parse(today) - Date.parse(server.testedAt)) / 864e5;
  if (!(days <= FRESH_DAYS)) return `grade from ${server.testedAt} is older than ${FRESH_DAYS} days; waits for a fresh grade`;
  return null;
}

// Why the launch line cannot go in the reproduce command as written, or null.
export function launchProblem(launch) {
  const s = String(launch ?? "");
  const ph = s.match(/\{[a-z_:]+\}/i);
  if (ph) return `the launch line needs a value the test harness fills in (${ph[0]}), so the reproduce command would not run as written`;
  if (/["`]/.test(s)) return "the launch line has quotes, so the reproduce command would not paste as written";
  if (!s.trim()) return "no launch line recorded";
  return null;
}

// The failing or partly passing checks an issue may name: scored, in a graded test area, on the public allowlist.
const REMEDY = new Map(registry.map((c) => [c.id, c.remediation]));
// The registry's remediation for a check, cut at a sentence end within 320 characters ("" when it has none).
export function fixFor(id) {
  const t = String(REMEDY.get(id) ?? "").replace(/\s+/g, " ").trim();
  if (t.length <= 320) return t;
  const cut = t.slice(0, 320);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("; "));
  return end > 80 ? cut.slice(0, end + 1).replace(/;$/, ".") : cut.replace(/\s\S*$/, "") + "…";
}
export const listedChecks = (server) => notPassed(server).filter(isPublicCheck).map((c) => ({ ...c, fix: fixFor(c.id) }));

// Why the grade cannot be explained in public, or null. Every test area below an A must have at least one check the
// issue can name; an A must have every scored check passed or a nameable one that did not.
export function weakReason(server) {
  const letter = letterOf(server);
  const listed = listedChecks(server);
  const nonPass = notPassed(server);
  if (letter === "A") return nonPass.length && !listed.length ? "an A that is not full marks only because of weak signals (partial results with nothing conclusive); waits for a clearer re-test" : null;
  const below = (server.packs ?? []).filter((p) => p.status === "graded" && p.letter && p.letter !== "A");
  if (below.every((p) => listed.some((c) => c.pack === p.id))) return null;
  return "the grade below A comes only from weak signals (partial results with nothing conclusive, or checks that did not finish); waits for a clearer re-test";
}

// The checks that need no network: freshness, coverage, launch line, weak signals. {code, reason} or null.
export function serverGate(server, today) {
  const stale = staleReason(server, today);
  if (stale) return { code: "stale", reason: stale };
  const cov = server.coverage;
  if (!cov) return { code: "no-coverage", reason: "the result has no coverage data" };
  const tools = cov.toolsTotal ?? server.toolCount ?? 0;
  if (!tools) return { code: "no-tools", reason: "the server declared no tools, so nothing past the handshake was tested" };
  if (cov.level === "hygiene-only" && letterOf(server) !== "A") return { code: "hygiene-only", reason: `no tool answered a valid call with default settings (0 of ${tools}), so the grade covers the handshake and tool metadata only` };
  const launch = launchProblem(server.launch);
  if (launch) return { code: "launch", reason: launch };
  const weak = weakReason(server);
  if (weak) return { code: "weak-signals", reason: weak };
  return null;
}

// Version order: is `latest` newer than `tested`? Numeric parts first; a release beats its own pre-release; strings
// that do not parse count as newer when they differ (fail closed: wait for a re-test).
export function isNewer(latest, tested) {
  if (!latest || !tested) return false;
  const parse = (v) => { const m = String(v).trim().replace(/^v/i, "").match(/^(\d+(?:\.\d+)*)(.*)$/); return m ? { nums: m[1].split(".").map(Number), pre: m[2] } : null; };
  const a = parse(latest);
  const b = parse(tested);
  if (!a || !b) return String(latest).replace(/^v/i, "") !== String(tested).replace(/^v/i, "");
  for (let i = 0; i < Math.max(a.nums.length, b.nums.length); i++) {
    const d = (a.nums[i] ?? 0) - (b.nums[i] ?? 0);
    if (d) return d > 0;
  }
  return Boolean(b.pre) && !a.pre;
}

// npm names compare case-insensitively; PyPI names by their normalised form (PEP 503).
export const sameName = (a, b) => String(a ?? "").toLowerCase().replace(/[-_.]+/g, "-") === String(b ?? "").toLowerCase().replace(/[-_.]+/g, "-");

// The checks that need the network (facts: {latest, directory, root} or {error}). {code, reason} or null.
//   root: the package manifest at the repository root: {name, version, monorepo} or {missing: true}
export function factsGate(server, facts) {
  if (facts.error) return { code: "check-failed", reason: `could not check the repository or the latest version (${facts.error}); waits` };
  const tested = server.ecosystem === "github" ? (server.refTested ?? server.versionTested) : server.versionTested;
  if (facts.latest && isNewer(facts.latest, tested)) return { code: "newer-version", reason: `version ${facts.latest} is out and ${tested} was tested; waits for the re-test` };
  const dir = String(facts.directory ?? "").replace(/^\.?\/+|\/+$/g, "");
  if (dir && dir !== ".") return { code: "monorepo", reason: `the package lives in \`${dir}\` of a larger repository and the issue would not name that folder` };
  if (server.ecosystem === "github") return null; // started from the repository root itself
  const root = facts.root;
  if (!root || root.missing) return { code: "not-source", reason: "no package manifest at the repository root (a release-only repository or a copy?)" };
  if (!sameName(root.name, server.name)) {
    return root.monorepo
      ? { code: "monorepo", reason: `the root package is \`${root.name}\` (a monorepo) and the issue would not name the folder of \`${server.name}\`` }
      : { code: "not-source", reason: `the root package is \`${root.name ?? "unnamed"}\`, not \`${server.name}\` (a copy or a different project?)` };
  }
  return null;
}

// ---- the plan ----

// Repositories whose maintainers turned Sealmark's public issue off in their claim file (fleet/claim.mjs,
// `"issues": "off"`, sealmark-site#69). siteFacts: fleet/server-facts.json `servers`, where a failed read keeps the last
// claim, so the setting holds until the file says "on" or the claim ends. It covers only the public issue on that exact
// repository (by name, or by GitHub id after a rename): never the owner's other repositories, and never private
// security reports or email (fleet/private-reports.mjs, fleet/email-notices.mjs), which is why it is not kept in
// owner-optout.json. Writing "on" never lifts an opt-out made by reply. An ended claim (repository-changed) turns
// nothing off: that name belongs to another repository now.
export function claimIssuesOff(siteFacts) {
  const repos = new Map(); // lowercased name -> the claim's repository ids (null when a claim has none)
  const ids = new Set();
  for (const e of Object.values(siteFacts ?? {})) {
    const c = e && typeof e === "object" ? e.claim : null;
    if (!c || typeof c !== "object" || c.ended || c.issues !== "off" || typeof c.repo !== "string" || !c.repo) continue;
    const id = Number.isInteger(c.repoId) ? c.repoId : null;
    const k = c.repo.toLowerCase();
    if (!repos.has(k)) repos.set(k, new Set());
    repos.get(k).add(id);
    if (id !== null) ids.add(id);
  }
  return { repos, ids };
}

// Whether the repository GitHub answered for (meta: its object; key: the name the fleet stored) is one a claim turned
// off. By id when both sides have one, so a name reused by another repository after a rename is not caught; by name
// only when one side has no id.
export function claimOffFor(off, key, m) {
  const id = Number.isInteger(m?.id) ? m.id : null;
  if (id !== null && off.ids.has(id)) return true;
  for (const name of [key, m?.full_name]) {
    const want = typeof name === "string" ? off.repos.get(name.toLowerCase()) : undefined;
    if (want && [...want].some((x) => x === null || id === null)) return true;
  }
  return false;
}
const CLAIM_OFF = { code: "claim-issues-off", reason: "the repository's claim file turns Sealmark issues off (.github/sealmark-claim.json)" };

// Which graded servers get an issue this run, which repositories are held for a private report, and why the others
// get neither. Pure: callers pass what the network said.
//   cache: id -> {repo}; ledger: {issues, failures}; optout: {repos}; meta: repo -> GitHub repo object, {missing} or
//   {error}; facts: id -> factsGate input; today: YYYY-MM-DD; now: ms, for the per-owner window;
//   only: Set of lowercased repos (a hand-approved batch) or null
// Returns send (at most max), eligible (all), waiting, skipped [{id, repo, code, reason}], held [{repo, servers}] and
// unchecked [{repo, servers}] (candidates that need network checks before they can be judged).
export function plan({ servers, cache, ledger, optout, meta = {}, facts = {}, max = MAX_ISSUES, today = new Date().toISOString().slice(0, 10), now = Date.parse(`${today}T12:00:00Z`), only = null, history = null, siteFacts = {}, limits = LIMIT_DEFAULTS, prefer = null }) {
  const notified = new Set((ledger.issues ?? []).map((i) => i.repo.toLowerCase()));
  // a repository renamed since the notice: the ledger holds the old name, the cache the new one
  for (const c of Object.values(cache)) if (c.movedFrom && notified.has(c.movedFrom.toLowerCase()) && c.repo) notified.add(c.repo.toLowerCase());
  const opted = new Set((optout.repos ?? []).map((r) => r.toLowerCase()));
  const optedOwners = new Set([...opted].map((r) => r.split("/")[0])); // an opt-out speaks for every repository of that owner
  const claimOff = claimIssuesOff(siteFacts); // a claim speaks only for its own repository
  const failures = new Map((ledger.failures ?? []).map((f) => [f.repo.toLowerCase(), f]));
  const sorted = [...servers].sort((a, b) => String(a.testedAt).localeCompare(String(b.testedAt)) || a.id.localeCompare(b.id));
  const skipped = [];
  const skip = (x, repo, g) => skipped.push({ id: x.id, repo, code: g.code, reason: g.reason, ...(g.eta ? { eta: g.eta } : {}) });
  const keyOf = (x) => (cache[x.id]?.repo ? cache[x.id].repo.toLowerCase() : `id:${x.id}`);

  // 1. holds: every server, graded or not, with a repository or not
  const held = new Map();
  for (const x of sorted) if (securityFindings(x).length && !held.has(keyOf(x))) held.set(keyOf(x), { repo: cache[x.id]?.repo ?? null, servers: [] });
  const byRepo = new Map();
  for (const x of sorted) {
    const k = keyOf(x);
    if (held.has(k)) { held.get(k).servers.push(x); continue; }
    if (!letterOf(x)) continue; // not graded: nothing to tell yet
    const c = cache[x.id];
    if (!c) { skip(x, null, { code: "lookup-failed", reason: "repository lookup failed; tried again next run" }); continue; }
    if (!c.repo) { skip(x, null, { code: "no-repo", reason: "no GitHub repository found" }); continue; }
    if (!byRepo.has(k)) byRepo.set(k, { repo: c.repo, servers: [] });
    byRepo.get(k).servers.push(x);
  }

  // 2. per repository, local rules first (no network); candidates then go most helpful first
  const busy = ownersBusy(ledger, now, limits.ownerDays);
  const candidates = [];
  for (const [key, { repo, servers: graded }] of byRepo) {
    const owner = key.split("/")[0];
    if (notified.has(key)) { for (const x of graded) skip(x, repo, { code: "already-notified", reason: "this repository already got its one Sealmark issue" }); continue; }
    if (only && !only.has(key)) { for (const x of graded) skip(x, repo, { code: "not-in-batch", reason: "a hand-approved batch is running and this repository is not in it" }); continue; }
    const f = failures.get(key);
    const repoWhy = opted.has(key) || optedOwners.has(owner) ? { code: "opted-out", reason: "opted out" }
      : SELF.includes(owner) ? { code: "own", reason: "our own repository" }
      : (f?.failed ?? 0) >= MAX_REPO_FAILURES ? { code: "failures", reason: `posting failed ${f.failed} times (last: ${f.status} at ${f.at}); skipped` }
      : null;
    if (repoWhy) { for (const x of graded) skip(x, repo, repoWhy); continue; }
    const pass = [];
    for (const x of graded) {
      const g = serverGate(x, today) ?? helpfulGate(x, history);
      if (g) skip(x, repo, g); else pass.push(x);
    }
    if (!pass.length) continue;
    const pf = siteFacts[pass[0].id]?.repo?.pushedAt;
    const act = activity(pf, today, limits.activeDays);
    if (act.ok === false) { for (const x of pass) skip(x, repo, act); continue; }
    const prios = pass.map((x) => priority(x, letterOf(x), listedChecks(x)));
    const best = prios.reduce((a, b) => (byPriority({ ...a, id: "" }, { ...b, id: "" }) <= 0 ? a : b));
    candidates.push({ key, repo, owner, pass, ...best, picked: prefer?.has(key) ? 1 : 0 });
  }
  candidates.sort((a, b) => b.picked - a.picked || byPriority({ ...a, id: a.repo }, { ...b, id: b.repo }));

  const eligible = [];
  const unchecked = [];
  for (const { repo, owner, pass } of candidates) {
    const m = meta[repo];
    if (!m || pass.some((x) => !facts[x.id])) { unchecked.push({ repo, servers: pass }); continue; }
    const metaWhy = m.missing ? { code: "missing", reason: "repository not found" }
      : m.error ? { code: "check-failed", reason: `repository check failed (${m.error}); waits` }
      : m.archived ? { code: "archived", reason: "archived" }
      : m.fork ? { code: "fork", reason: "fork" }
      : claimOffFor(claimOff, repo, m) ? CLAIM_OFF // after the lookup: a repository is never sent without one
      : m.has_issues === false ? { code: "issues-off", reason: "issues disabled" }
      : (m.pushed_at && activity(m.pushed_at, today, limits.activeDays).ok === false) ? activity(m.pushed_at, today, limits.activeDays)
      : null;
    if (metaWhy) { for (const x of pass) skip(x, repo, metaWhy); continue; }
    const ok = [];
    for (const x of pass) { const g = factsGate(x, facts[x.id]); if (g) skip(x, repo, g); else ok.push(x); }
    if (!ok.length) continue;
    if (busy.has(owner)) { for (const x of ok) skip(x, repo, { code: "owner-limit", reason: `waits: ${owner} already got a Sealmark notice within ${limits.ownerDays} days (one per owner per ${limits.ownerDays} days)`, eta: new Date(busy.get(owner)).toISOString().slice(0, 10) }); continue; }
    busy.set(owner, now + limits.ownerDays * 864e5); // this run: one per owner
    eligible.push({ repo, server: ok[0], also: ok.slice(1) });
  }
  const send = eligible.slice(0, max);
  const capped = eligible.slice(max);
  for (const e of capped) for (const x of [e.server, ...e.also]) skip(x, e.repo, { code: "cap", reason: "eligible; waits for the next free slot under the run, daily and weekly caps" });
  return { send, eligible: eligible.length, waiting: capped.length, skipped, held: [...held.values()], unchecked };
}

// Whether a notice would help the owner: a grade that is stable across repeat runs, and something concrete to fix.
// An A with nothing to fix is never told (Jordan 2026-11-17). {code, reason} or null.
export function helpfulGate(server, history) {
  const listed = listedChecks(server);
  if (!listed.length) return { code: "nothing-to-fix", reason: letterOf(server) === "A" ? "an A with nothing to fix: a notice would not help" : "no check the notice could name with a fix" };
  if (history) { const s = stability(server, history); if (!s.ok) return { code: s.code, reason: s.reason }; }
  return null;
}

// The issue for one repository. Refuses a repository with a security finding: plan() holds those, and this is the
// second lock.
export function draftFor(entry) {
  const all = [entry.server, ...entry.also];
  if (all.some((x) => securityFindings(x).length)) throw new Error(`${entry.repo}: security finding, held for a private report; no public issue`);
  const d = issueDraft({ id: entry.server.id, server: entry.server, repo: entry.repo, listed: listedChecks(entry.server), also: entry.also });
  if (/\n---\n/.test(d.body)) throw new Error(`${entry.repo}: the issue body contains a "---" line, which the drafts file uses as a separator`);
  return d;
}

// The baseline fleet/impact.mjs measures this notice against.
export function baseline(entry, issue, at, postedAt = null) {
  return {
    channel: "issue", id: entry.server.id, repo: entry.repo, also: entry.also.map((x) => x.id),
    at, postedAt, version: entry.server.versionTested, letter: letterOf(entry.server), failing: failingChecks(entry.server),
    named: listedChecks(entry.server).map((c) => c.id), // the checks the issue lists: what the server page measures a fix against
    number: issue?.number ?? null, url: issue?.url ?? null, badgeAtNotice: issue?.badgeAtNotice ?? null,
  };
}

// ---- the drafts file ----

const SKIP_LABEL = {
  "no-repo": "no GitHub repository", "lookup-failed": "repository lookup failed", "opted-out": "opted out", own: "our own repository",
  failures: "3 failed posts", missing: "repository not found", archived: "archived", fork: "fork", "issues-off": "issues off",
  stale: "stale grade or failed re-test", "no-coverage": "no coverage data", "no-tools": "no tools declared",
  "hygiene-only": "no tool reached (hygiene-only)", launch: "launch line not reproducible as written", "weak-signals": "weak signals only",
  "check-failed": "network check failed", "newer-version": "newer version than tested", monorepo: "package in a subfolder of a larger repository",
  "not-source": "root package is not the one tested", "owner-limit": "owner already told within 7 days",
  "claim-issues-off": "issues off in the maintainer's claim file",
};

export function skipCounts(skipped) {
  const n = {};
  for (const s of skipped) n[s.code] = (n[s.code] ?? 0) + 1;
  return Object.entries(n).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

// The public drafts file (tracked). Held repositories appear only as a count: naming them would say where a security
// finding is before its maintainer has heard of it.
export function renderDrafts({ drafts, waiting = 0, unchecked = 0, skipped, held = 0, reason, today, max = MAX_ISSUES }) {
  const more = [waiting ? `${waiting} more eligible ${waiting === 1 ? "repository waits" : "repositories wait"} for later runs` : "", unchecked ? `${unchecked} more not checked this run` : ""].filter(Boolean).join("; ");
  const parts = [
    `# Owner issues: drafts`,
    `Written by \`fleet/notify-owners.mjs\` on ${today}. Not filed: ${reason}. These are the issues the next live run would open (at most ${max} per run)${more ? `; ${more}` : ""}. A run started by hand with \`file_owner_issues\` posts only the entries below, and only when the issue still renders byte for byte as shown here.`,
  ];
  if (held) parts.push(`${held} ${held === 1 ? "repository is" : "repositories are"} held for private handling under the [disclosure policy](${ORIGIN}/disclosure/) and not listed here.`);
  if (skipped.length) parts.push(`Skipped ${skipped.length}: ${skipCounts(skipped).map(([code, k]) => `${k} ${SKIP_LABEL[code] ?? code}`).join(", ")}.`);
  for (const d of drafts) parts.push(`---\n\n## ${d.repo}\n\n**Title:** ${d.title}\n\n${d.body}`);
  if (!drafts.length) parts.push(`No repository is due an issue.`);
  if (skipped.length) parts.push(`---\n\n## Skipped\n\n${skipped.map((s) => `- \`${s.id}\`${s.repo ? ` (${s.repo})` : ""}: ${s.reason}`).join("\n")}`);
  return parts.join("\n\n") + "\n";
}

// The "## owner/repo" entries of a drafts file: lowercased repo -> {repo, title, body}, the body exactly as drafted.
export function parseDrafts(text) {
  const out = new Map();
  for (const chunk of String(text ?? "").replace(/\r\n/g, "\n").split("\n\n---\n\n")) {
    const m = chunk.match(/^## ([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\n\n\*\*Title:\*\* (.*)\n\n([\s\S]*)$/);
    if (m) out.set(m[1].toLowerCase(), { repo: m[1], title: m[2], body: m[3].replace(/\n+$/, "") });
  }
  return out;
}

// ---- the private queue: security findings, reported privately first, never sent by this script ----

const rerun = (x) => `npx -y sealmark@${x.sealmark?.version ?? "latest"} run --start ${JSON.stringify(x.launch)}`;

// One queue entry per held repository (or server, when no repository is known).
//   pvr: true / false / null (unknown) for GitHub private vulnerability reporting on the repo
// The text of a held finding is not kept in the public results file (fleet/redact-results.mjs). `kept` is this run's
// private handoff (id -> {testedAt, versionTested, sealmark, summaries}); it counts only for the result it was taken from.
export function keptSummary(x, check, kept = {}) {
  if (typeof check.summary === "string" && check.summary) return check.summary;
  const k = kept[x.id];
  return k && k.testedAt === x.testedAt && k.versionTested === x.versionTested && k.sealmark === (x.sealmark?.version ?? null) ? k.summaries?.[check.id] ?? "" : "";
}

export function privateEntry({ repo, servers }, { today, pvr = null, kept = {} } = {}) {
  return {
    repo,
    status: "not sent",
    channel: !repo ? `no GitHub repository known: look for a security contact on the package page (npm or PyPI); if none, record that and wait`
      : pvr === true ? `GitHub private vulnerability reporting: https://github.com/${repo}/security/advisories/new`
      : pvr === false ? `private vulnerability reporting is off: look for SECURITY.md or a listed security contact; if none, record that and wait`
      : `unknown: check https://github.com/${repo}/security for private vulnerability reporting or SECURITY.md`,
    servers: servers.map((x) => ({
      id: x.id, name: x.name, version: x.versionTested, testedAt: x.testedAt, letter: letterOf(x),
      fresh: !staleReason(x, today), stale: staleReason(x, today),
      rerun: rerun(x), results: `${ORIGIN}/results/${encodeURIComponent(x.id)}/`,
      security: securityFindings(x).map((c) => ({ id: c.id, label: c.label, verdict: c.verdict, summary: keptSummary(x, c, kept) })),
      otherFailing: failingChecks(x).filter((id) => !isSecurityCheck((x.checks ?? []).find((c) => c.id === id))),
    })),
  };
}

export function renderPrivate({ entries, today }) {
  const parts = [
    `# Owner notices held for private handling`,
    `PRIVATE. Written by \`fleet/notify-owners.mjs\` on ${today}; gitignored, never committed, never sent. Each repository below has a failing (or partly failing) check that is not on the public allowlist, so it gets no public issue. Under the disclosure policy a person reports it privately: a GitHub Security Advisory draft (private vulnerability reporting) on the repository, else a private contact; a 14-day reply window with one reminder; publication at a fix or at day 90. Re-test first where the grade is not fresh.`,
    `Checks a public issue may name (everything else holds): ${Object.keys(PUBLIC).sort().map((id) => `\`${id}\``).join(", ")} (fleet/security-checks.mjs).`,
  ];
  if (!entries.length) parts.push(`No repository is held.`);
  for (const e of entries) {
    const lines = [`---\n\n## ${e.repo ?? `${e.servers[0]?.id} (no GitHub repository known)`}`, `**Channel:** ${e.channel}`];
    for (const x of e.servers) {
      const sec = x.security.map((c) => `- \`${c.id}\` ${c.label} (${c.verdict}): ${c.summary || "(text not kept: it is only in the run that re-tested this server; wait for the next re-test)"}`).join("\n") || "- none on this server";
      lines.push(`### ${x.name} ${x.version}: ${x.letter ?? "not graded"}, tested ${x.testedAt}${x.fresh ? "" : ` (NOT FRESH: ${x.stale})`}`,
        `**Draft advisory title:** ${x.security.length ? `${x.security.map((c) => c.label).join("; ")} in ${x.name} ${x.version}` : "(covered by the advisory above)"}`,
        `Security findings:\n\n${sec}`,
        `Other failing checks (in the same private report, not posted publicly): ${x.otherFailing.length ? x.otherFailing.map((id) => `\`${id}\``).join(", ") : "none"}`,
        `Reproduce: \`${x.rerun}\``, `Results page: ${x.results}`);
    }
    parts.push(lines.join("\n\n"));
  }
  return parts.join("\n\n") + "\n";
}

// ---- replies ----

// Text a person wrote, without quoted lines, code and text in quotation marks (a quote of the issue is not a request).
export function ownWords(text) {
  return String(text ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .split(/\r?\n/).filter((l) => !/^\s*>/.test(l)).join("\n")
    .replace(/"[^"\n]*"|“[^”\n]*”/g, " ");
}

// A reply that asks not to hear from Sealmark again: "opt out" (or "opt us out") said as a request, not asked as a
// question, negated or quoted ("should I opt out?", "> reply "opt out" if ...", "no need to opt out").
export function isOptOut(text) {
  for (const s of ownWords(text).split(/(?<=[.!?])\s+|\n+/)) {
    const m = s.match(/\bopt(?:[\s-]?out|\s+(?:us|me|this|it)\s+out)\b/i);
    if (!m) continue;
    if (/\?\s*$/.test(s)) continue;
    if (/\b(should|could|can|would|how|what|why|whether|if|do i|does|need to|not|don't|dont|do not|no need|never)\b/i.test(s.slice(0, m.index))) continue;
    return true;
  }
  return false;
}

// "removal" (take the server off sealmark.dev, or stop), "recheck" (the result looks wrong), else "reply".
export function replyKind(text) {
  const t = ownWords(text);
  if (isOptOut(text) || /\b(remove|removal|take (?:it|this|us|me|the server|our server) (?:down|off)|take down|delete|unlist|delist)\b/i.test(t)) return "removal";
  if (/\b(re-?check|re-?test|re-?run|wrong|incorrect|inaccurate|false positive|mistaken?|not right|not true)\b/i.test(t)) return "recheck";
  return "reply";
}

const isBot = (user, author) => !user || user.type === "Bot" || /\[bot\]$/i.test(user.login ?? "") || (author && String(user.login).toLowerCase() === String(author).toLowerCase());

// Markdown list of replies, removal and recheck requests first.
export function renderReplies(replies, { heading = "##" } = {}) {
  const line = (r) => `- ${r.at?.slice(0, 10) ?? "?"}${r.kind !== "reply" ? ` **${r.kind}**` : ""}: @${r.user} on ${r.repo}#${r.number}: ${r.url}`;
  const byNew = [...replies].sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const flagged = byNew.filter((r) => r.kind !== "reply");
  const other = byNew.filter((r) => r.kind === "reply");
  const parts = [];
  parts.push(`${heading} Removal or recheck requests\n\n${flagged.length ? flagged.map(line).join("\n") : "None."}`);
  parts.push(`${heading} Other replies\n\n${other.length ? other.map(line).join("\n") : "None."}`);
  return parts.join("\n\n");
}

export function trackingBody(replies, today) {
  return [
    `Updated by \`fleet/notify-owners.mjs\` on ${today}. Every reply from a person on an issue the Sealmark bot opened, newest first. Removal and recheck requests come first: answer those by hand (recheck and correct the page, or take the server off sealmark.dev).`,
    renderReplies(replies),
  ].join("\n\n") + "\n";
}

// ---- the weekly summary ----

// The Monday (UTC) of the week `day` falls in, YYYY-MM-DD.
export function weekStart(day) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

// Counts for the last 7 days and all time: issues sent, opt-outs, replies, and where each notified server's letter
// stands now against the letter in the notice; then the replies of the last 7 days. Pure.
export function weeklySummary({ ledger, optout, servers, today }) {
  const since = new Date(Date.parse(today) - 6 * 864e5).toISOString().slice(0, 10);
  const recent = (d) => Boolean(d) && d.slice(0, 10) >= since && d.slice(0, 10) <= today;
  const issues = ledger.issues ?? [];
  const emails = ledger.emails ?? [];
  const replies = ledger.replies ?? [];
  const optAt = optout.at ?? {};
  const byId = new Map(servers.map((s) => [s.id, s]));
  const moves = { up: 0, down: 0, same: 0, ungraded: 0 };
  for (const i of issues) {
    const now = byId.get(i.id) ? letterOf(byId.get(i.id)) : null;
    if (!now || !i.letter) moves.ungraded += 1;
    else if (now === i.letter) moves.same += 1;
    else moves[RANK[now] > RANK[i.letter] ? "up" : "down"] += 1;
  }
  const row = (label, week, all) => `| ${label} | ${week} | ${all} |`;
  return [
    `# Owner notices: week of ${weekStart(today)}`,
    `Written by \`fleet/notify-owners.mjs\` on ${today}. "Last 7 days" is ${since} to ${today}.`,
    [
      `| | Last 7 days | All time |\n|---|---|---|`,
      row("Issues opened", issues.filter((i) => recent(i.at)).length, issues.length),
      row("Repositories that replied", issues.filter((i) => recent(i.repliedAt)).length, issues.filter((i) => i.repliedAt).length),
      row("Replies from people", replies.filter((r) => recent(r.at)).length, replies.length),
      row("Removal or recheck requests", replies.filter((r) => r.kind !== "reply" && recent(r.at)).length, replies.filter((r) => r.kind !== "reply").length),
      row("Opted out", Object.values(optAt).filter(recent).length, (optout.repos ?? []).length),
      row("Grade-change emails (notices)", emails.filter((e) => recent(e.at)).length, emails.length),
    ].join("\n"),
    `Notified servers, letter now against the letter in the notice: ${moves.up} up, ${moves.down} down, ${moves.same} same, ${moves.ungraded} not graded now. A better letter alone is not proof the notice caused it; fleet/impact-summary.md compares with servers never notified.`,
    `## Replies in the last 7 days\n\nAll of them are also in the "${TRACKING_TITLE}" issue of this repository.`,
    renderReplies(replies.filter((r) => recent(r.at)), { heading: "###" }),
  ].join("\n\n") + "\n";
}

// ---- the standing: where every graded server is ----

const STANDING_LABEL = { ...SKIP_LABEL, "already-notified": "already got its one issue", "not-in-batch": "outside the hand-approved batch", "nothing-to-fix": "nothing to fix (an A, or no check to name)", inactive: "repository not active", "single-run": "graded once; waits for a repeat run", unstable: "flaky across repeat runs", cap: "eligible; waits for a free slot under the caps", paused: "paused", spacing: "waits for the gap between notices", unchecked: "queued: repository checked as slots free up", "post-failed": "the post failed; tried again next run", stopped: "posting stopped; tried again after the pause", "draft-changed": "re-tested since the hand-approved draft", "owner-limit": "owner already told within 7 days", "unknown-activity": "activity unknown" };
const label = (c) => STANDING_LABEL[c] ?? c;

// The "where every graded server stands" section of fleet/owner-weekly.md. Counts only, no repository names.
// Held repositories by the private channel known for them. Counts only. `pvr` maps repo -> true / false / null (unknown).
export function channelCounts(held, pvr = {}) {
  const c = { pvr: 0, none: 0, unknown: 0, noRepo: 0 };
  for (const h of held) {
    if (!h.repo) c.noRepo += 1;
    else if (pvr[h.repo] === true) c.pvr += 1;
    else if (pvr[h.repo] === false) c.none += 1;
    else c.unknown += 1;
  }
  return c;
}

export function renderStanding({ acct, room, limits, pause, stall, today, privateSent = 0, privateHeld = 0, channels = null }) {
  const rows = (o) => Object.entries(o).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([c, n]) => `| ${label(c)} | ${n} |`).join("\n") || "| none | 0 |";
  const status = pause.paused ? `**PAUSED**: ${pause.reason}` : room.allow > 0 ? `open: up to ${room.allow} this run` : `closed for now: ${room.reason}`;
  return [
    `## Where every graded server stands (${today})`,
    `${acct.graded} graded servers: ${acct.sent} sent or drafted this run, ${acct.held} held for private handling, ${Object.values(acct.waiting).reduce((a, b) => a + b, 0)} waiting, ${Object.values(acct.skipped).reduce((a, b) => a + b, 0)} skipped${acct.unaccounted.length ? `, **${acct.unaccounted.length} with no outcome (a bug)**` : ""}.`,
    `Sending: ${status}. Caps: ${limits.perRun} per run, ${limits.perDay} per day (${room.day} in the last 24 hours), ${limits.perWeek} per week (${room.week} in the last 7 days), at least ${limits.gapMinutes} minutes between notices, one notice per owner per ${limits.ownerDays} days, one issue per repository ever.`,
    `Private security reports (GitHub private vulnerability reporting, never public): ${privateSent} sent in all; ${privateHeld} repositories are held for them. Counts only.`,
    channels ? `Of ${privateHeld} held repositories: ${channels.pvr} have private vulnerability reporting, ${channels.none} have none (look for SECURITY.md), ${channels.unknown} unknown, ${channels.noRepo} no repository known. Held with no confirmed private channel: ${channels.none + channels.unknown + channels.noRepo}.` : "",
    stall ? `**Stalled**: eligible repositories existed for 2 live runs in a row and none was sent with nothing explaining it. Look at the fleet log.` : "",
    `### Waiting (a later run may send)\n\n| Reason | Servers |\n|---|---|\n${rows(acct.waiting)}`,
    `### Skipped (until something changes)\n\n| Reason | Servers |\n|---|---|\n${rows(acct.skipped)}`,
  ].filter(Boolean).join("\n\n") + "\n";
}

// ---- posting ----

// What a failed `gh` call means: {status, perRepo}. Per repository: 404, 410, 422, issues off, archived. Everything
// else (401, 403, 429, a rate limit, a network error, gh missing, anything unknown) stops the posting loop.
export function classifyGhError(err) {
  const text = `${err?.stderr ?? ""} ${err?.message ?? ""}`;
  if (err?.code === "ENOENT") return { status: "gh-missing", perRepo: false };
  const code = Number(text.match(/HTTP (\d{3})/)?.[1] ?? NaN);
  if (code === 429 || /secondary rate limit|rate limit|abuse detection/i.test(text)) return { status: code === 429 ? "429" : "rate-limited", perRepo: false };
  if (code === 403 || code === 401 || /bad credentials/i.test(text)) return { status: String(code || 401), perRepo: false };
  if ([404, 410, 422].includes(code)) return { status: String(code), perRepo: true };
  if (/could not resolve to a repository|has disabled issues|issues are disabled|is archived|was archived/i.test(text)) return { status: "repo", perRepo: true };
  return { status: Number.isFinite(code) ? String(code) : "error", perRepo: false };
}

// {repo, failed, status, at} per repository; `failed` counts only per-repository errors.
export function recordFailure(ledger, repo, { status, perRepo }, at) {
  ledger.failures ??= [];
  const prev = ledger.failures.find((f) => f.repo.toLowerCase() === repo.toLowerCase());
  const rec = { repo, failed: (prev?.failed ?? 0) + (perRepo ? 1 : 0), status, at };
  if (prev) Object.assign(prev, rec); else ledger.failures.push(rec);
  return rec;
}

// Posts the ready entries. Never throws for a `gh` error: per-repository errors are recorded and skipped, any other
// stops the loop. approved: Map from parseDrafts (a hand-approved batch) or null.
export async function postIssues({ ready, ledger, me, gh, sleep, now, today, log, save, approved = null, limits = LIMIT_DEFAULTS }) {
  const out = { opened: 0, recorded: 0, skipped: [], stopped: null, sentRepos: [] };
  for (const e of ready) {
    if (pauseState(ledger, now().getTime()).paused) { out.stopped = "paused"; log("owner issues: posting is paused; the rest waits"); break; }
    const d = draftFor(e);
    if (approved) {
      const a = approved.get(e.repo.toLowerCase());
      const why = !a ? "not in the approved draft" : a.title !== d.title ? "the title changed since the draft was approved" : a.body !== d.body ? "the issue no longer renders byte for byte as in the approved draft (a re-test or new data since)" : null;
      if (why) { out.skipped.push({ repo: e.repo, reason: why }); log(`not posted: ${e.repo}: ${why}`); continue; }
    }
    try {
      const mine = JSON.parse(gh(["issue", "list", "-R", e.repo, "--author", me, "--state", "all", "--limit", "50", "--json", "number,url,body"]));
      const dupe = mine.find((i) => i.body?.includes(ISSUE_MARKER("").slice(0, -4)));
      let issue = dupe ? { number: dupe.number, url: dupe.url } : null;
      if (!issue) {
        if (out.opened > 0) await sleep(PACE_MS); // spacing inside a run; across runs the gap is budget()'s
        let readme = "";
        try { readme = gh(["api", `repos/${e.repo}/readme`, "-H", "Accept: application/vnd.github.raw"]); } catch {}
        const url = gh(["issue", "create", "-R", e.repo, "--title", d.title.slice(0, 120), "--body-file", "-"], d.body).trim();
        issue = { number: Number(url.split("/").pop()), url, badgeAtNotice: /sealmark\.dev\/badge\//i.test(readme) };
        out.opened += 1;
      }
      ledger.issues.push({ ...baseline(e, issue, today, now().toISOString()), author: me });
      ledger.failures = (ledger.failures ?? []).filter((f) => f.repo.toLowerCase() !== e.repo.toLowerCase());
      out.recorded += 1;
      out.sentRepos.push(e.repo);
      save();
    } catch (err) {
      const c = classifyGhError(err);
      const rec = recordFailure(ledger, e.repo, c, now().toISOString());
      save();
      log(`::warning::owner issue for ${e.repo} failed (${c.status}${c.perRepo ? `, failure ${rec.failed} of ${MAX_REPO_FAILURES}` : ""})`);
      if (!c.perRepo) {
        const back = backoffFor(c.status);
        if (back) { setPause(ledger, { code: back.code, reason: back.reason, now: now().getTime(), hours: back.hours }); save(); log(`::error::${back.reason}`); }
        out.stopped = c.status; log(`::warning::stopped posting owner issues: ${c.status} is not specific to one repository`); break; }
    }
  }
  return out;
}

// ---- the gate ----

export function gate(env, argv) {
  const token = env.OWNER_ISSUES_TOKEN ?? "";
  const dry = argv.includes("--dry");
  const live = Boolean(token) && env.OWNER_ISSUES_LIVE === "1" && !dry;
  const reason = live ? "" : dry ? "--dry" : !token ? "the OWNER_ISSUES_TOKEN secret (the bot account's token) is not set" : `the OWNER_ISSUES_LIVE variable is not "1"`;
  return { token, dry, live, approved: live && env.OWNER_ISSUES_APPROVED === "1", reason };
}

// ---- main ----

// Pushes the ledger to main before a private report is sent (only on Actions; elsewhere a no-op). It throws when the push
// fails, and then nothing is sent. The identity is the one the fleet's commit step uses.
// The collect job has the new grades uncommitted in the tree, so the rebase must stash them (--autostash).
export function persistLedger(env, ghFn, cwd = process.cwd()) {
  if (env.GITHUB_ACTIONS !== "true") return;
  const git = (...a) => execFileSync("git", ["-c", "user.name=Jordan Lewis", "-c", "user.email=42820601+jordanallenlewis@users.noreply.github.com", ...a], { encoding: "utf8", cwd, stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
  git("add", FILES.ledger);
  try { git("commit", "-m", "fleet: record a private report before it is sent"); } catch { /* nothing to commit */ }
  git("pull", "--rebase", "--autostash", "origin", "main");
  git("push", "origin", "HEAD:main");
}

const realIo = {
  read: (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null),
  write: (f, s) => fs.writeFileSync(f, s),
  append: (f, s) => fs.appendFileSync(f, s),
  remove: (f) => { if (fs.existsSync(f)) fs.rmSync(f); },
};
const realGh = (env) => (args, input) => execFileSync("gh", args, { encoding: "utf8", input, env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });

// Reads a package manifest from the root of a repository: {name, version, monorepo} or {missing: true}.
async function rootManifest(api, repo, kind) {
  const raw = (path) => api(`/repos/${repo}/contents/${path}`, { raw: true });
  if (kind === "npm") {
    const t = await raw("package.json");
    if (t?.missing) return { missing: true };
    const j = JSON.parse(t);
    return { name: j.name ?? null, version: j.version ?? null, monorepo: Boolean(j.workspaces) };
  }
  const py = await raw("pyproject.toml");
  if (!py?.missing) {
    const section = (name) => { const m = py.match(new RegExp(`^\\[${name.replace(/\./g, "\\.")}\\]\\s*$([\\s\\S]*?)(?=^\\[|(?![\\s\\S]))`, "m")); return m?.[1] ?? ""; };
    const field = (s, k) => s.match(new RegExp(`^\\s*${k}\\s*=\\s*["']([^"']+)["']`, "m"))?.[1] ?? null;
    const proj = section("project");
    const poetry = section("tool.poetry");
    const name = field(proj, "name") ?? field(poetry, "name");
    if (name) return { name, version: field(proj, "version") ?? field(poetry, "version"), monorepo: /^\[tool\.uv\.workspace\]/m.test(py) };
  }
  const cfg = await raw("setup.cfg");
  if (!cfg?.missing) { const name = cfg.match(/^\s*name\s*=\s*(\S+)/m)?.[1]; if (name) return { name, version: null, monorepo: false }; }
  const setup = await raw("setup.py");
  if (!setup?.missing) { const name = setup.match(/\bname\s*=\s*["']([^"']+)["']/)?.[1]; if (name) return { name, version: null, monorepo: false }; }
  return { missing: true };
}

const manifestKind = (x) => (x.ecosystem === "npm" || (x.ecosystem === "github" && /^npx\b/.test(String(x.launch).trim())) ? "npm" : "py");

// Network facts for one server whose repository is `repo`: the latest version and folder from npm / PyPI / GitHub
// releases, and the root manifest. Never throws: {error} instead.
async function serverFacts(x, repo, { fetchFn, api, roots }) {
  try {
    const out = { latest: null, directory: "", root: null };
    if (x.ecosystem === "npm") {
      const j = await getJson(fetchFn, npmLatestUrl(x.name));
      out.latest = j.version ?? null;
      out.directory = (typeof j.repository === "object" && j.repository?.directory) || dirFromUrl(npmRepoUrl(j));
    } else if (x.ecosystem === "pypi") {
      const j = await getJson(fetchFn, pypiUrl(x.name));
      out.latest = j.info?.version ?? null;
      out.directory = dirFromUrl(pypiRepoUrl(j));
    } else if (x.ecosystem === "github") {
      const rel = await api(`/repos/${repo}/releases/latest`);
      let tag = rel?.missing ? null : rel?.tag_name;
      if (!tag) { const tags = await api(`/repos/${repo}/tags?per_page=1`); tag = Array.isArray(tags) ? tags[0]?.name : null; }
      out.latest = tag ? String(tag).replace(/^v/i, "") : null;
      out.directory = String(x.launch).match(/[#&]subdirectory=([^\s&]+)/)?.[1] ?? "";
    } else {
      return { error: `unknown ecosystem ${x.ecosystem}` };
    }
    const key = `${repo.toLowerCase()}|${manifestKind(x)}`;
    if (!roots.has(key)) roots.set(key, rootManifest(api, repo, manifestKind(x)));
    out.root = await roots.get(key);
    if (x.ecosystem === "github" && !out.latest) out.latest = out.root?.version ?? null;
    return out;
  } catch (e) {
    return { error: String(e.message ?? e).slice(0, 120) };
  }
}

export async function main({ env = process.env, argv = process.argv, io = realIo, fetchFn = fetch, gh = null, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => new Date(), log = console.log } = {}) {
  const readJson = (f, fallback) => { const t = io.read(f); return t == null ? fallback : JSON.parse(t); };
  const writeJson = (f, v) => io.write(f, JSON.stringify(v, null, 2) + "\n");
  const today = now().toISOString().slice(0, 10);
  const g = gate(env, argv);
  let { live, reason } = g;
  const limits = limitsFrom(env);
  const result = { live: false, opened: 0, error: null };
  const committedDraft = io.read(FILES.draft); // read before anything rewrites it: a hand-approved run posts exactly this

  // 0. the token: GET /user in every mode. A rejected token falls back to GITHUB_TOKEN for reads and posts nothing.
  let readToken = env.GH_TOKEN || env.GITHUB_TOKEN || "";
  let me = null;
  if (g.token) {
    try {
      const res = await fetchFn("https://api.github.com/user", { headers: { accept: "application/vnd.github+json", "user-agent": "sealmark-fleet", authorization: `Bearer ${g.token}` } });
      if (res.status === 401) { log(`::warning::OWNER_ISSUES_TOKEN was rejected (401); read-only lookups use GITHUB_TOKEN and nothing is posted`); if (live) reason = "the OWNER_ISSUES_TOKEN secret was rejected (401)"; live = false; }
      else if (!res.ok) { log(`::warning::could not check OWNER_ISSUES_TOKEN (${res.status}); read-only lookups use GITHUB_TOKEN and nothing is posted`); if (live) reason = `the OWNER_ISSUES_TOKEN check failed (${res.status})`; live = false; }
      else {
        me = (await res.json()).login;
        if (SELF.includes(String(me).toLowerCase())) {
          log(`::error::OWNER_ISSUES_TOKEN belongs to ${me}: owner issues are posted by the bot account only; nothing is posted`);
          if (live) reason = `the token belongs to ${me}, not the bot account`;
          live = false;
          result.error = "self";
        } else readToken = g.token;
      }
    } catch (e) { log(`::warning::could not check OWNER_ISSUES_TOKEN (${e.message}); nothing is posted`); if (live) reason = "the OWNER_ISSUES_TOKEN check failed"; live = false; }
  }
  let limitHit = null; // set once the ledger is read: a rate-limit answer to any call pauses posting
  const api = async (path, { raw = false, method = "GET", body, token = readToken } = {}) => {
    const res = await fetchFn(`https://api.github.com${path}`, {
      method,
      headers: { accept: raw ? "application/vnd.github.raw" : "application/vnd.github+json", "user-agent": "sealmark-fleet", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (res.status === 404 && method === "GET") return { missing: true };
    if (!res.ok) {
      if (res.status === 429 || (res.status === 403 && res.headers?.get?.("x-ratelimit-remaining") === "0")) limitHit?.(res.status);
      const e = new Error(`GitHub ${method} ${path}: ${res.status}`); e.status = res.status; throw e;
    }
    return raw ? res.text() : res.json();
  };

  const servers = readJson(FILES.results, { servers: [] }).servers;
  const cache = readJson(FILES.repos, {});
  const ledger = readJson(FILES.ledger, { issues: [], emails: [] });
  ledger.issues ??= [];
  limitHit = (status) => { setPause(ledger, { code: `http-${status}`, reason: `GitHub answered ${status} (rate limit); backing off for 24 hours`, now: now().getTime(), hours: 24 }); log(`::error::GitHub answered ${status} (rate limit): posting is paused for 24 hours`); };
  const optout = readJson(FILES.optout, { repos: [] });
  optout.repos ??= [];

  // 1. resolve repositories (cached; misses retried after RESOLVE_AGAIN_DAYS)
  let looked = 0;
  for (const s of servers) {
    const c = cache[s.id];
    const stale = c && !c.repo && (Date.parse(today) - Date.parse(c.resolvedAt)) / 864e5 > RESOLVE_AGAIN_DAYS;
    if (c && !stale) continue;
    try { cache[s.id] = { ...(await resolveRepo(s, fetchFn)), resolvedAt: today }; }
    catch (e) { log(`repo lookup failed for ${s.id}: ${e.message}`); continue; }
    looked += 1;
    await sleep(150);
  }
  const saveCache = () => writeJson(FILES.repos, Object.fromEntries(Object.entries(cache).sort(([a], [b]) => a.localeCompare(b))));
  saveCache();
  log(`repos: ${looked} looked up, ${Object.values(cache).filter((c) => c.repo).length} of ${Object.keys(cache).length} on GitHub`);

  // 1b. plain package and repository facts for the results pages (fleet/server-facts.mjs). Its own try: a failure here
  // never stops the owner handling below, and the last file stays as it was.
  try {
    // the workflow's own read-only token, never the bot's: these reads must not spend the bot's rate limit
    const factsApi = githubGetter(fetchFn, env.GITHUB_TOKEN || "");
    writeJson(FACTS_FILE, await collectFacts({ servers, repos: cache, previous: readJson(FACTS_FILE, { servers: {} }), today, fetchFn, api: factsApi, sleep: (ms) => sleep(Math.min(ms, 100)), log }));
  } catch (e) { log(`::warning::server facts not refreshed: ${String(e.message ?? e).slice(0, 120)}`); }

  // 1c. public MCP signs of the never-graded servers (fleet/mcp-signals.mjs), then the list is typed again. Its own try:
  // a failure keeps the last file and never stops the owner handling below. Public GETs only.
  try {
    const notGraded = readJson("fleet/not-graded.json", { servers: [] }).servers.map((s) => ({ id: s.id, version: s.version ?? null }));
    const names = new Map();
    for (const line of (io.read("fleet/telemetry.jsonl") ?? "").split("\n")) {
      if (!line.trim()) continue;
      try { const t = JSON.parse(line); if (typeof t.name === "string" && t.name && ["npm", "pypi", "github"].includes(t.ecosystem)) names.set(t.id, { ecosystem: t.ecosystem, name: t.name }); } catch { /* skip a bad line */ }
    }
    writeJson(SIGNS_FILE, await refreshSigns({ servers: notGraded, names, previous: readJson(SIGNS_FILE, { servers: {} }), today, fetchFn, sleep: (ms) => sleep(Math.min(ms, 100)), log }));
    if (io === realIo) writeNotGraded(); // reads and writes the committed files itself, so never under a test's io
  } catch (e) { log(`::warning::mcp signs not refreshed: ${String(e.message ?? e).slice(0, 120)}`); }

  // 2. replies on the issues the bot opened: recorded, opt-outs honoured, listed for Jordan
  ledger.replies ??= [];
  const seen = new Set(ledger.replies.map((r) => String(r.id)));
  const fresh = [];
  const negatives = []; // negative reactions found this run (fleet/owner-limits.mjs negativeSignal)
  const computed = new Map(); // issue url -> public status (null when the lookup failed: the page keeps its last one)
  const byId = new Map(servers.map((x) => [x.id, x]));
  for (const i of ledger.issues) {
    if (!i.number) continue;
    try {
      const comments = await api(`/repos/${i.repo}/issues/${i.number}/comments?per_page=100`);
      // its own try: a failed issue lookup must never stop the reply and opt-out handling below
      const people = Array.isArray(comments) ? comments.filter((c) => !isBot(c.user, i.author)) : [];
      const ours = Array.isArray(comments) ? comments.filter((c) => c.user && String(c.user.login).toLowerCase() === String(i.author).toLowerCase()) : [];
      try {
        const issue = await api(`/repos/${i.repo}/issues/${i.number}`);
        if (i.url && Array.isArray(comments) && issue && !issue.missing) computed.set(i.url, ownerStatus({ notice: i, issue, comments, server: byId.get(i.id) }));
        // an issue that is gone counts only while its repository still exists (a deleted repository is not a complaint)
        const repoGone = issue?.missing ? Boolean((await api(`/repos/${i.repo}`))?.missing) : false;
        if (!repoGone) negatives.push({ repo: i.repo, number: i.number, signals: negativeSignals({ issue, people, ours }) });
      } catch (e) {
        if (e.status === 410) negatives.push({ repo: i.repo, number: i.number, signals: negativeSignals({ issue: { gone: true } }) });
        log(`issue state check failed for ${i.repo}: ${e.message}`);
      }
      if (people.length && !i.repliedAt) i.repliedAt = people[0].created_at?.slice(0, 10) ?? today;
      for (const c of people) {
        if (seen.has(String(c.id))) continue;
        const r = { id: c.id, repo: i.repo, number: i.number, url: c.html_url, user: c.user?.login ?? "?", at: c.created_at ?? today, kind: replyKind(c.body) };
        ledger.replies.push(r); seen.add(String(c.id)); fresh.push(r);
        if (isOptOut(c.body) && !optout.repos.some((x) => x.toLowerCase() === i.repo.toLowerCase())) { optout.repos.push(i.repo); (optout.at ??= {})[i.repo] = today; log(`opt-out recorded: ${i.repo} (${c.html_url})`); }
      }
    } catch (e) {
      if (e.status === 410) negatives.push({ repo: i.repo, number: i.number, signals: negativeSignals({ issue: { gone: true } }) });
      log(`reply check failed for ${i.repo}: ${e.message}`);
    }
  }
  writeJson(FILES.optout, optout);
  writeJson(FILES.ledger, ledger);
  writeJson(FILES.status, statusFile({ ledgerIssues: ledger.issues, computed, previous: readJson(FILES.status, { notices: {} }), today }));

  // the tracking issue in this repository, with the workflow's own token (never the bot's), only on Actions
  if (fresh.length || (ledger.replies.length && !ledger.tracking?.number)) {
    if (env.GITHUB_ACTIONS === "true" && env.GITHUB_REPOSITORY === TRACKING_REPO && env.GITHUB_TOKEN && !g.dry) {
      try {
        const own = { token: env.GITHUB_TOKEN };
        if (!ledger.tracking?.number) {
          const list = await api(`/repos/${TRACKING_REPO}/issues?state=all&per_page=100`, own);
          const found = Array.isArray(list) ? list.find((x) => x.title === TRACKING_TITLE && !x.pull_request) : null;
          if (found) ledger.tracking = { number: found.number, url: found.html_url };
        }
        const body = trackingBody(ledger.replies, today);
        if (ledger.tracking?.number) await api(`/repos/${TRACKING_REPO}/issues/${ledger.tracking.number}`, { ...own, method: "PATCH", body: { body, state: "open" } });
        else { const made = await api(`/repos/${TRACKING_REPO}/issues`, { ...own, method: "POST", body: { title: TRACKING_TITLE, body } }); ledger.tracking = { number: made.number, url: made.html_url }; }
        writeJson(FILES.ledger, ledger);
        log(`tracking issue updated: ${ledger.tracking.url}`);
      } catch (e) { log(`::warning::could not update the "${TRACKING_TITLE}" issue: ${e.message}`); }
    } else log(`tracking issue not updated (only from the fleet workflow on ${TRACKING_REPO})`);
  }

  // negative reactions: any one pauses all posting until a person clears ledger.pause (fleet/owner-limits.mjs)
  const nowMs = now().getTime();
  for (const n of negatives) {
    for (const rec of applyNegative(ledger, { ...n, now: nowMs })) { log(`::error::negative reaction to a Sealmark notice (${rec.detail}) on ${rec.repo}#${rec.number}: posting is paused until a person reviews it`); result.paused = true; }
  }
  writeJson(FILES.ledger, ledger);

  // 3. plan, checking candidates over the network until enough are eligible (or the lookup budget is spent)
  const approved = g.approved && live ? parseDrafts(committedDraft) : null;
  if (approved && !approved.size) log(`hand-approved run, but the committed ${FILES.draft} lists no issue: nothing to post`);
  // fleet/owner-pick.json {"repos": [...]} is only for extra hand-picked batches: those repositories go first. It never
  // restricts the steady drip; only a hand-approved run (file_owner_issues) is limited to its draft's entries.
  const prefer = new Set((readJson(FILES.pick, { repos: [] }).repos ?? []).map((r) => String(r).toLowerCase()));
  const only = approved ? new Set([...approved.keys()].map((r) => r.toLowerCase())) : null;
  const history = (io.read(FILES.history) ?? "").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
  let siteFacts = {};
  try { siteFacts = readJson(FACTS_FILE, { servers: {} }).servers ?? {}; } catch { /* no facts yet: activity is then judged from the repository object */ }
  // the real count of the bot's issues, read from GitHub: a ledger commit that never lands cannot raise the caps
  let floor = null;
  let floorFailed = false;
  if (live && me) {
    try {
      const count = async (ms) => (await api(`/search/issues?q=${encodeURIComponent(`author:${me} type:issue created:>=${new Date(nowMs - ms).toISOString().slice(0, 19)}Z`)}&per_page=1`)).total_count ?? 0;
      floor = { day: await count(864e5), week: await count(7 * 864e5) };
    } catch (e) { floorFailed = true; log(`::warning::could not read the bot's real post count from GitHub (${e.message}); nothing is posted this run`); }
  }
  const room = floorFailed ? { allow: 0, code: "cap", reason: "could not read the bot's real post count from GitHub; waiting rather than risking the caps", nextAt: null, day: 0, week: 0 } : budget({ ledger, now: nowMs, limits, floor });
  const max = Math.max(1, limits.perRun); // how many candidates to check over the network; sending is cut to room.allow below
  const meta = {};
  const facts = {};
  const roots = new Map();
  const args = () => ({ servers, cache, ledger, optout, meta, facts, max, today, now: nowMs, only, history, siteFacts, limits, prefer });
  let p = plan(args());
  let lookups = lookupBudget(max);
  while (p.eligible < max && p.unchecked.length && lookups > 0) {
    for (const u of p.unchecked.slice(0, Math.max(1, Math.min(lookups, max - p.eligible)))) {
      lookups -= 1;
      let m;
      try { m = await api(`/repos/${u.repo}`); } catch (e) { m = { error: String(e.status ?? e.message) }; }
      let repo = u.repo;
      if (m.full_name && m.full_name.toLowerCase() !== repo.toLowerCase()) {
        for (const c of Object.values(cache)) if (c.repo === u.repo) { c.movedFrom = u.repo; c.repo = m.full_name; }
        log(`repository moved: ${u.repo} -> ${m.full_name}`);
        repo = m.full_name;
      }
      meta[repo] = m;
      for (const x of u.servers) facts[x.id] = m.missing || m.error ? { error: m.missing ? "repository not found" : `repository check: ${m.error}` } : await serverFacts(x, repo, { fetchFn, api, roots });
    }
    p = plan(args());
  }
  saveCache(); // canonical names of moved repositories
  const { held, unchecked } = p;
  const send = p.send.slice(0, room.allow);
  const skipped = [...p.skipped];
  // eligible but held back by a cap, the gap or a pause: waiting, with the reason and when it may go out
  const eta = room.nextAt ? new Date(room.nextAt).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "a later run";
  const heldBack = p.send.slice(room.allow);
  for (const e of heldBack) for (const x of [e.server, ...e.also]) skipped.push({ id: x.id, repo: e.repo, code: room.code === "paused" ? "paused" : room.code === "spacing" ? "spacing" : "cap", reason: room.reason || "waits for the next free slot", eta });
  for (const u of unchecked) for (const x of u.servers) skipped.push({ id: x.id, repo: u.repo, code: "unchecked", reason: "eligible by the local rules; queued behind more helpful candidates; its repository is checked as slots free up", eta: "a later run" });
  const waiting = p.waiting + heldBack.length;

  // held repositories: archived / fork, and whether private vulnerability reporting is on. Never logged by name (the
  // Actions log of this public repository would say where a security finding is).
  const pvr = {};
  for (const h of held) {
    if (!h.repo) continue;
    try { const r = await api(`/repos/${h.repo}/private-vulnerability-reporting`); pvr[h.repo] = r.missing ? null : r.enabled === true; } catch { pvr[h.repo] = null; }
  }
  const kept = readJson(PRIVATE_RESULTS, { servers: {} }).servers ?? {};
  const entries = held.map((h) => privateEntry(h, { today, pvr: h.repo ? pvr[h.repo] ?? null : null, kept }));
  writeJson(FILES.privateQueue, { generated: today, note: "PRIVATE: security findings held from public owner issues; report by hand under the disclosure policy", entries });
  io.write(FILES.privateDraft, renderPrivate({ entries, today }));
  log(`held for private handling: ${held.length} (not named here; see ${FILES.privateDraft} in a local run)`);

  // private reports through GitHub private vulnerability reporting, only with OWNER_PRIVATE_LIVE (Jordan's yes to the
  // disclosure policy): fleet/private-reports.mjs holds the gates and the caps. Counts only in the log, never names.
  const privLimits = privateLimitsFrom(env);
  const privHistory = (io.read(FILES.history) ?? "").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
  const pc = privateCandidates(entries, { pvr, byId, ledger, optout, history: privHistory, today, self: SELF, limits: privLimits, key: env.OWNER_PRIVATE_KEY ?? "" });
  for (const e of pc.ready.filter((v) => alreadyEmailed(ledger, v.repo, env.OWNER_PRIVATE_KEY ?? "", nowMs))) pc.skipped.push({ repo: e.repo, why: "already reported by email" });
  pc.ready = pc.ready.filter((v) => !alreadyEmailed(ledger, v.repo, env.OWNER_PRIVATE_KEY ?? "", nowMs));
  const reports = [];
  // The finding text is not in the public file (fleet/redact-results.mjs): a held repository whose server was not re-tested
  // in this run has none to send and waits for its next re-test. Dropped before the cut so it cannot crowd out a sendable one.
  const noText = (e) => e.servers.some((x) => x.security.some((c) => !String(c.summary ?? "").trim()));
  for (const e of pc.ready.filter(noText)) pc.skipped.push({ repo: e.repo, why: "the finding text is not kept in the public results file; waits for the next re-test" });
  // The gates both private channels share (one network check per candidate): launch line runs as written, repository alive
  // and active, server facts. A candidate that fails goes to `skippedList` with its reason; the rest become reports.
  const gateReady = async (list, skippedList) => {
  const made = [];
  for (const e of list.slice(0, 6)) {
    // the version tested must still be the latest: one network check per candidate, the same rule the public notices use
    let gate = null;
    for (const x of e.servers.filter((v) => v.security.length)) {
      const r = byId.get(x.id);
      const lp = launchProblem(r.launch); // the reproduce line in the report must run as written
      if (lp) { gate = { reason: lp }; break; }
      if (!meta[e.repo]) { try { meta[e.repo] = await api(`/repos/${e.repo}`); } catch (err) { meta[e.repo] = { error: String(err.status ?? err.message) }; } }
      const m = meta[e.repo];
      const alive = m.missing ? "repository not found" : m.error ? `repository check failed (${m.error})` : m.archived ? "archived" : m.fork ? "fork" : m.has_issues === undefined ? null : (m.pushed_at && activity(m.pushed_at, today, privLimits.activeDays).ok === false ? activity(m.pushed_at, today, privLimits.activeDays).reason : null);
      if (alive) { gate = { reason: alive }; break; }
      const f = await serverFacts(r, e.repo, { fetchFn, api, roots });
      gate = factsGate(r, f);
      if (gate) break;
    }
    if (gate) skippedList.push({ repo: e.repo, why: gate.reason }); else made.push(reportFor(e, { fixFor }));
  }
  return made;
  };
  reports.push(...(await gateReady(pc.ready.filter((v) => !noText(v)), pc.skipped)));
  io.write(FILES.privateReports, `# Private reports the next live run may send\n\nPRIVATE: gitignored, never committed. ${reports.length} ready, ${pc.skipped.length} not sent (${[...new Set(pc.skipped.map((k) => k.why.replace(/\(.*/, "").trim()))].join("; ") || "none"}).\n\n` + reports.map((r) => `---\n\n## ${r.repo}\n\n**Title:** ${r.title}\n\n${r.body}\n`).join("\n"));
  const privGate = live && Boolean(me) && env.OWNER_PRIVATE_LIVE === "1" && Boolean(env.OWNER_PRIVATE_KEY);
  if (live && env.OWNER_PRIVATE_LIVE === "1" && !env.OWNER_PRIVATE_KEY) log("::error::OWNER_PRIVATE_LIVE is 1 but the OWNER_PRIVATE_KEY secret is not set: no private report is sent (the ledger needs a keyed hash)");
  let privSent = 0;
  if (privGate && reports.length) {
    const out = await sendReports({
      ready: reports, ledger, now: nowMs, limits: privLimits, sleep, log, key: env.OWNER_PRIVATE_KEY,
      post: (repo, body) => api(`/repos/${repo}/security-advisories/reports`, { method: "POST", body, token: g.token }),
      save: () => writeJson(FILES.ledger, ledger),
      persist: () => persistLedger(env, gh),
    });
    privSent = out.sent;
    if (["403", "429"].includes(out.stopped)) { setPause(ledger, { code: `http-${out.stopped}`, reason: `GitHub answered ${out.stopped} to a private report; backing off for 24 hours`, now: nowMs, hours: 24 }); log(`::error::GitHub answered ${out.stopped} to a private report: posting is paused for 24 hours`); }
  }
  log(`private reports: ${privSent} sent, ${reports.length} ready${privGate ? "" : " (not live: OWNER_PRIVATE_LIVE is not 1 or no OWNER_PRIVATE_KEY)"}, ${pc.skipped.length} not sent, ${(ledger.private ?? []).filter((r) => !r.failed).length} sent in all`);

  // private email notices for held repositories that private vulnerability reporting cannot reach (fleet/email-notices.mjs):
  // the same gates and the same caps as above, a Worker route to send, a keyed-hash ledger (ledger.ownerMail), counts only in the log.
  // Live only with OWNER_EMAIL_LIVE=1 (Jordan's yes to the first batch) and the OWNER_MAIL_TOKEN secret, never in a dry run.
  // Reminders are a second switch (OWNER_EMAIL_REMINDERS=1): they need replies to be recorded (fleet/owner-mail-replied.json).
  const emLimits = emailLimitsFrom(env);
  const emKey = env.OWNER_PRIVATE_KEY ?? "";
  const ec = emailCandidates(entries, { pvr, byId, ledger, optout, history: privHistory, today, self: SELF, limits: emLimits, key: emKey });
  const eNoText = (e) => e.servers.some((x) => x.security.some((c) => !String(c.summary ?? "").trim()));
  for (const e of ec.ready.filter(eNoText)) ec.skipped.push({ repo: e.repo, why: "the finding text is not kept in the public results file; waits for the next re-test" });
  const emailReady = await gateReady(ec.ready.filter((v) => !eNoText(v)), ec.skipped); // reportFor results carry .repo for matching only
  const emailEntries = ec.ready.filter((v) => emailReady.some((r) => r.repo === v.repo));
  const getJson = async (url) => {
    if (url.startsWith("https://api.github.com/")) {
      const r = await api(url.slice("https://api.github.com".length)); // 404 -> {missing}; anything else that fails throws
      return r.missing ? r : r.content ? { text: Buffer.from(r.content, "base64").toString("utf8") } : r;
    }
    const res = await fetchFn(url, { headers: { "user-agent": "sealmark-fleet", accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
    if (res.status === 404) return { missing: true };
    if (!res.ok) throw new Error(`lookup ${res.status}`); // a failed lookup is not "no contact"
    return res.json();
  };
  const contactMemo = new Map();
  const contactFor = (e) => {
    if (!contactMemo.has(e.repo)) {
      const x = e.servers.find((v) => v.security.length) ?? e.servers[0];
      const r = byId.get(x.id) ?? {};
      contactMemo.set(e.repo, resolveContact({ repo: e.repo, ecosystem: r.ecosystem, pkg: ["npm", "pypi"].includes(r.ecosystem) ? r.name : null }, { get: getJson }));
    }
    return contactMemo.get(e.repo);
  };
  // counts by contact source for the ready list (a look-up only, nothing is sent): lets Jordan see what a live run would do. Names and addresses never logged.
  const bySource = {};
  for (const e of emailEntries.slice(0, 30)) { let k; try { k = (await contactFor(e)).channel; } catch { k = "lookup-failed"; } bySource[k] = (bySource[k] ?? 0) + 1; }
  const emailGate = !g.dry && env.OWNER_EMAIL_LIVE === "1" && Boolean(env.OWNER_MAIL_TOKEN) && Boolean(env.OWNER_PRIVATE_KEY);
  if (!g.dry && env.OWNER_EMAIL_LIVE === "1" && !emailGate) log("::error::OWNER_EMAIL_LIVE is 1 but OWNER_MAIL_TOKEN or OWNER_PRIVATE_KEY is not set: no email notice is sent");
  const mailPost = async (m) => {
    let res;
    res = await fetchFn("https://sealmark.dev/api/owner-mail", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${env.OWNER_MAIL_TOKEN}` }, body: JSON.stringify(m), signal: AbortSignal.timeout(30_000) });
    if (!res.ok) { const e = new Error(`owner-mail ${res.status}`); e.status = res.status; throw e; }
    const status = (await res.json().catch(() => ({}))).status;
    if (status === "dry") { const e = new Error("the mail route is not live (OWNER_MAIL_LIVE)"); e.status = 400; e.dry = true; throw e; } // nothing went out: the intent is taken back, nothing is paused
    if (status !== "sent") { const e = new Error("owner-mail: unreadable answer"); e.status = 0; throw e; } // may have gone out: the record stays
  };
  const emailCtx = { ledger, now: nowMs, limits: emLimits, key: emKey, contactFor, post: mailPost, save: () => writeJson(FILES.ledger, ledger), persist: () => persistLedger(env, gh), sleep, log };
  let emailSent = 0, emailRemind = 0, emailNoContact = 0, emailLookup = 0;
  if (emailGate) {
    if (env.OWNER_EMAIL_REMINDERS === "1") emailRemind = (await sendReminders({ ...emailCtx, entries, optout, replied: readJson(FILES.mailReplied, { refs: [] }).refs ?? [] })).sent;
    const out = emailReady.length ? await sendNotices({ ...emailCtx, ready: emailEntries }) : { sent: 0, noContact: 0, lookupFailed: 0, stopped: null };
    emailSent = out.sent; emailNoContact = out.noContact; emailLookup = out.lookupFailed;
    if (["401", "403", "404", "429"].includes(out.stopped)) { const t = {}; setPause(t, { code: `mail-${out.stopped}`, reason: `the mail route answered ${out.stopped}; backing off for 24 hours`, now: nowMs, hours: 24 }); ledger.ownerMailPause = t.pause; writeJson(FILES.ledger, ledger); log(`::error::the mail route answered ${out.stopped}: email notices are paused for 24 hours (the other owner channels are not)`); }
    if (out.stopped === "dry") log("::warning::OWNER_EMAIL_LIVE is 1 but the Worker's OWNER_MAIL_LIVE is not: nothing was sent");
  }
  log(`email notices: ${emailSent} sent, ${emailRemind} reminders, ${emailNoContact} without a contact, ${emailLookup} lookups failed, ${emailReady.length} ready (by contact source: ${Object.entries(bySource).map(([k, n]) => `${k} ${n}`).join(", ") || "none"})${emailGate ? "" : " (not live: OWNER_EMAIL_LIVE is not 1, or no OWNER_MAIL_TOKEN or OWNER_PRIVATE_KEY)"}, ${ec.skipped.length} not sent${ec.skipped.length ? ` (${[...ec.skipped.reduce((m, k) => m.set(k.why.replace(/\(.*/, "").trim(), (m.get(k.why.replace(/\(.*/, "").trim()) ?? 0) + 1), new Map())].map(([w, n]) => `${w}: ${n}`).join("; ")})` : ""}, ${(ledger.ownerMail ?? []).filter((r) => r.channel && !r.intent && !r.reminder).length} sent in all, ${(ledger.ownerMail ?? []).filter((r) => r.noContact).length} with no contact found`);
  const counts = skipCounts(skipped).map(([c, n]) => `${c} ${n}`).join(", ");

  // every graded server ends up sent, waiting, held or skipped, each with its reason: counted here, written to the log
  // and to fleet/owner-weekly.md. The final `sent` is filled in after posting.
  const gradedIds = servers.filter((x) => letterOf(x)).map((x) => x.id);
  const standing = (sentIds) => account({ gradedIds, sent: sentIds, skipped, held: held.flatMap((h) => h.servers.map((x) => x.id)) });
  const finish = (sentIds, run) => {
    const acct = standing(sentIds);
    recordRun(ledger, { date: today, ...run });
    const stall = stalled(ledger);
    writeJson(FILES.ledger, ledger);
    const week = weeklySummary({ ledger, optout, servers, today }) + "\n" + renderStanding({ acct, room, limits, pause: pauseState(ledger, nowMs), stall, today, privateSent: (ledger.private ?? []).filter((r) => !r.failed).length, privateHeld: held.length, channels: channelCounts(held, pvr) });
    io.write(FILES.weekly, week);
    if (env.GITHUB_STEP_SUMMARY) {
      const news = fresh.length ? `\n## New replies this run\n\n${renderReplies(fresh, { heading: "###" })}\n` : "";
      io.append(env.GITHUB_STEP_SUMMARY, `${news}\n${week}\n`);
    }
    if (fresh.length) log(`new replies: ${fresh.length} (${fresh.filter((r) => r.kind !== "reply").length} removal or recheck requests)`);
    const wait = Object.entries(acct.waiting).map(([c, n]) => `${c} ${n}`).join(", ") || "none";
    const skip = Object.entries(acct.skipped).sort((a, b) => b[1] - a[1]).map(([c, n]) => `${c} ${n}`).join(", ") || "none";
    log(`standing of ${acct.graded} graded servers: sent ${acct.sent}, held ${acct.held}, waiting ${wait}; skipped ${skip}${acct.unaccounted.length ? `; UNACCOUNTED ${acct.unaccounted.length}` : ""}`);
    if (acct.unaccounted.length) log(`::error::${acct.unaccounted.length} graded servers have no outcome (sent, waiting, held or skipped): a bug in the owner rules`);
    if (stall) { log(`::error::owner notices stalled: eligible repositories existed for 2 live runs in a row and none was sent, with nothing explaining it`); result.stalled = true; }
    return acct;
  };

  if (!live) {
    io.write(FILES.draft, renderDrafts({ drafts: send.map(draftFor), waiting, unchecked: unchecked.length, skipped, held: held.length, reason, today, max: room.allow }));
    log(`not live (${reason}): ${send.length} drafts in ${FILES.draft}; ${waiting} more eligible wait; ${unchecked.length} not checked; skipped ${skipped.length} (${counts}); cap ${limits.perRun} per run`);
    finish(send.flatMap((e) => [e.server.id, ...e.also.map((x) => x.id)]), { live: false, eligible: p.eligible, sent: 0, explained: true }); // drafted counts as accounted for
    return { ...result, drafts: send.length, waiting, unchecked: unchecked.length, skipped, held: held.length };
  }

  // 4. live: one issue per repository, deduped by the hidden marker in case a ledger commit was lost
  result.live = true;
  const post = await postIssues({
    ready: send, ledger, me, gh: gh ?? realGh({ GH_TOKEN: g.token }), sleep, now, today, log, approved, limits,
    save: () => writeJson(FILES.ledger, ledger),
  });
  io.remove(FILES.draft);
  for (const e of send.filter((x) => !post.sentRepos.includes(x.repo))) {
    const changed = post.skipped.some((k) => k.repo === e.repo);
    const code = changed ? "draft-changed" : post.stopped ? "stopped" : "post-failed";
    const reason = changed ? post.skipped.find((k) => k.repo === e.repo).reason : post.stopped ? `posting stopped on ${post.stopped}; tried again after the pause` : "the post failed for this repository; recorded in the ledger and tried again next run";
    for (const x of [e.server, ...e.also]) skipped.push({ id: x.id, repo: e.repo, code, reason });
  }
  const sentIds = send.filter((e) => post.sentRepos.includes(e.repo)).flatMap((e) => [e.server.id, ...e.also.map((x) => x.id)]);
  log(`owner issues opened: ${post.opened} (cap ${limits.perRun} per run, ${limits.perDay} per day, ${limits.perWeek} per week)${post.stopped ? `; stopped on ${post.stopped}` : ""}; ${post.skipped.length} not posted; ${waiting} wait for later runs; skipped ${skipped.length} (${counts}); ${held.length} held for private handling`);
  finish(sentIds, { live: true, eligible: p.eligible, sent: post.recorded, explained: room.allow === 0 || Boolean(post.stopped) || post.skipped.length > 0 });
  return { ...result, ...post, waiting, held: held.length };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const r = await main();
    if (r.error || r.stalled || r.paused) process.exitCode = 1; // a red step is how a pause or a stall reaches a person
  } catch (e) {
    // the notify step may fail without stopping the fleet run (continue-on-error in fleet.yml); say why plainly
    console.log(`::warning::notify-owners stopped: ${e.message}`);
    process.exitCode = 1;
  }
}
