// Claim counts for the fleet run log (sealmark-site#69, design section 7): how many servers with a results page carry a claim, and
// how many maintainers' re-test requests this run answered. Counts only: no id, repository or date reaches the log.
// A held server (its results page holds a security finding back) is left out of both, as its page shows no
// maintainer section. merge.mjs writes them into fleet/runs.jsonl; /status/ shows them.
// Pure; covered by fleet/claim-counts.test.mjs.

import { claimedCount } from "../web/lib/server-facts.mjs";
import { retestRequest } from "./retest-request.mjs";

const own = (o, k) => Boolean(o) && Object.prototype.hasOwnProperty.call(o, k);

/** Graded servers whose results page shows "claimed": the site's own count (web/lib/server-facts.mjs claimedCount). */
export const claimCount = claimedCount;

/**
 * A copy of every listed server as it stands before the merge (merge.mjs changes entries in place). The results come
 * first: a server listed in both keeps its results entry.
 * @param {object[]} results  server-results.json `servers`
 * @param {object[]} [discovered]  fleet/discovered.json
 * @returns {Map<string, object>}
 */
export function snapshot(results, discovered = []) {
  const out = new Map();
  for (const s of [...(results ?? []), ...(discovered ?? [])]) if (s?.id && !out.has(s.id)) out.set(s.id, structuredClone(s));
  return out;
}

/**
 * Re-test requests this run answered: the request stood before the merge ("requested") and is answered after it
 * ("served": a new test or a failed attempt on or after its date), whether the request or the usual schedule brought
 * the server into the run. Each server once. Judged on merge's UTC day: a request that was 7 days old when the plan
 * picked it just before midnight reads as too old here and is not counted (an undercount, never an overcount).
 * @param {Map<string, object>} before  snapshot() taken before the merge
 * @param {object[]} after  every listed server after the merge (results first, then discovered)
 * @param {Record<string, object>|undefined} factsById
 * @param {{today: string, isHeld: (s: object) => boolean}} o
 */
export function servedRequests(before, after, factsById, { today, isHeld }) {
  const seen = new Set();
  let n = 0;
  for (const s of after ?? []) {
    if (!s?.id || seen.has(s.id)) continue;
    seen.add(s.id);
    const was = before?.get(s.id);
    if (!was || !own(factsById, s.id)) continue;
    const f = factsById[s.id];
    if (retestRequest(was, f, { today, held: isHeld(was) }) !== "requested") continue;
    if (retestRequest(s, f, { today, held: isHeld(s) }) === "served") n += 1;
  }
  return n;
}
