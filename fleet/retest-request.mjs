// A maintainer's re-test request: the optional `retest` date in a server's claim file (fleet/claim.mjs), read once a
// day by the facts lookup into fleet/server-facts.json. The planner (fleet/plan.mjs) makes a requested server due on
// the next run. A request is a scheduling hint only: it changes no grade, it does not skip the backoff for a server that
// keeps failing to start, and at most MAX_REQUESTS are served per run, oldest test first, in the MAX_JOBS room the due
// servers leave.
//
// A request counts when the claim holds (not ended, confirmed within STALE_DAYS) and its date is a real date, not in
// the future, at most REQUEST_DAYS old, and on a later day than both the last test (`testedAt`) and the last failed
// attempt (`lastAttempt.date`). A request dated the same day as the last test or attempt has been served.
// A server whose results page holds a security finding back (private disclosure; the caller decides with the site's own
// rule) is never served (its page shows no maintainer section; the fleet re-tests it on its usual schedule), and it is
// left out of the counts, which reach a public run log.
// Design: sealmark-site#69. Pure; covered by fleet/retest-request.test.mjs.

export const MAX_REQUESTS = 10;
export const REQUEST_DAYS = 7;
const STALE_DAYS = 30; // same as web/lib/server-facts.mjs: a claim not confirmed for this long is not shown, nor served

const DATE = /^\d{4}-\d{2}-\d{2}$/;
// Date.parse first: a string that matches the pattern but names no day ("2026-13-01") would make toISOString throw.
const realDate = (s) => typeof s === "string" && DATE.test(s) && Number.isFinite(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
const day = (s) => (typeof s === "string" && realDate(s.slice(0, 10)) ? s.slice(0, 10) : null);
const daysBetween = (a, b) => (Date.parse(b) - Date.parse(a)) / 864e5;

/**
 * Where a server's re-test request stands today.
 * @param {{testedAt?: string, lastAttempt?: {date?: string}|null}} server  an entry of server-results.json or discovered.json
 * @param {{checkedAt?: string, claim?: {checkedAt?: string, ended?: string, retest?: string}}|undefined} facts  its server-facts.json entry
 * @param {{today: string, held?: boolean}} o
 * @returns {null|"requested"|"served"|"too-old"|"future"|"held"} null when there is no usable request at all
 */
export function retestRequest(server, facts, { today, held = false }) {
  const c = facts?.claim;
  if (!c || typeof c !== "object" || c.ended || !realDate(c.retest)) return null;
  const checked = day(facts.checkedAt);
  const confirmed = day(c.checkedAt);
  if (!checked || !confirmed || daysBetween(checked, today) > STALE_DAYS || daysBetween(confirmed, today) > STALE_DAYS) return null;
  if (held) return "held";
  if (c.retest > today) return "future";
  if (daysBetween(c.retest, today) > REQUEST_DAYS) return "too-old";
  const tested = day(server?.testedAt);
  const tried = day(server?.lastAttempt?.date);
  if ((tested && c.retest <= tested) || (tried && c.retest <= tried)) return "served";
  return "requested";
}

/**
 * The servers this run re-tests because their maintainers asked: oldest test first (then id), at most `max`
 * (never more than MAX_REQUESTS), and only servers the planner would not test anyway.
 * @param {Array<{id: string, testedAt?: string}>} servers
 * @param {Record<string, object>} factsById  server-facts.json `servers`
 * @param {{today: string, isDue?: (s: object) => boolean, isHeld?: (s: object) => boolean, max?: number}} o
 * @returns {{ids: Set<string>, counts: {requested: number, served: number, overCap: number, alreadyDue: number}}}
 */
export function pickRequests(servers, factsById, { today, isDue = () => false, isHeld = () => false, max = MAX_REQUESTS }) {
  const cap = Math.max(0, Math.min(MAX_REQUESTS, Number.isFinite(max) ? max : MAX_REQUESTS));
  const asked = [];
  let alreadyDue = 0;
  for (const s of servers) {
    if (!s?.id) continue;
    if (retestRequest(s, factsById?.[s.id], { today, held: isHeld(s) }) !== "requested") continue;
    if (isDue(s)) { alreadyDue += 1; continue; }
    asked.push(s);
  }
  const key = (s) => day(s.testedAt) ?? "";
  asked.sort((a, b) => key(a).localeCompare(key(b)) || a.id.localeCompare(b.id));
  const ids = new Set(asked.slice(0, cap).map((s) => s.id));
  return { ids, counts: { requested: asked.length + alreadyDue, served: ids.size, overCap: asked.length - ids.size, alreadyDue } };
}
