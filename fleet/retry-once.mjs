// A one-time re-try list (sealmark-site#127). plan.mjs skips a new server that already failed at the same version and
// registry arguments (failedKey); a server listed in fleet/retry-once.json gets past that skip once, so its try writes
// a launch line and a fresh error. Nothing else changes: not the backoff of tracked servers, force_all, max_new,
// history.jsonl or an override.
//
// File: { "date": "YYYY-MM-DD", "ids": ["server-id", ...] }. An id is let through until history.jsonl holds any attempt
// at it dated on or after the file's date (the day the file was written); from then on it is skipped like any other.
// A missing, empty or unreadable file lets nobody through.
import { readFileSync } from "node:fs";

export const FILE = "fleet/retry-once.json";

/** The list as { date, ids: Set }; { date: null, ids: empty } for a missing, bad or empty file. */
export function parseRetryList(text) {
  const none = { date: null, ids: new Set() };
  try {
    const d = JSON.parse(String(text ?? ""));
    if (typeof d?.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(d.date) || !Array.isArray(d.ids)) return none;
    return { date: d.date, ids: new Set(d.ids.filter((i) => typeof i === "string" && i)) };
  } catch {
    return none;
  }
}

/** The ids that may skip the failed-at-this-version check now: listed, and not attempted since the file's date. */
export function retryIds(historyText, list) {
  const out = new Set(list.ids);
  if (!out.size) return out;
  for (const line of String(historyText ?? "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r?.id && out.has(r.id) && typeof r.testedAt === "string" && r.testedAt.slice(0, 10) >= list.date) out.delete(r.id);
    } catch {
      // skip a bad line
    }
  }
  return out;
}

/** retryIds from the committed files; empty when either is missing. */
export function readRetryIds() {
  let list;
  try {
    list = parseRetryList(readFileSync(FILE, "utf8"));
  } catch {
    return new Set();
  }
  let history = "";
  try {
    history = readFileSync("fleet/history.jsonl", "utf8");
  } catch {
    // no history: nothing was attempted since the file's date
  }
  return retryIds(history, list);
}
