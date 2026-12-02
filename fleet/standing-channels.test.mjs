import { test } from "node:test";
import assert from "node:assert/strict";
import { channelCounts, renderStanding } from "./notify-owners.mjs";

const held = [{ repo: "a/x" }, { repo: "b/y" }, { repo: "c/z" }, { repo: "d/w" }, { repo: null }, { repo: "e/v" }];
const pvr = { "a/x": true, "b/y": false, "c/z": null, "e/v": false };

test("channelCounts splits held repositories by private channel", () => {
  assert.deepEqual(channelCounts(held, pvr), { pvr: 1, none: 2, unknown: 2, noRepo: 1 });
  assert.deepEqual(channelCounts([], {}), { pvr: 0, none: 0, unknown: 0, noRepo: 0 });
});

test("renderStanding prints the counts and names no repository", () => {
  const out = renderStanding({
    acct: { graded: 3, sent: 0, held: 6, waiting: {}, skipped: {}, unaccounted: [] },
    room: { allow: 0, reason: "x", day: 0, week: 0 },
    limits: { perRun: 1, perDay: 1, perWeek: 1, gapMinutes: 1, ownerDays: 1 },
    pause: { paused: false }, stall: false, today: "2026-12-02", privateSent: 2, privateHeld: 6,
    channels: channelCounts(held, pvr),
  });
  assert.match(out, /Of 6 held repositories: 1 have private vulnerability reporting, 2 have none \(look for SECURITY\.md\), 2 unknown, 1 no repository known\. Held with no confirmed private channel: 5\./);
  assert.doesNotMatch(out, /a\/x|b\/y|c\/z|e\/v/);
});
