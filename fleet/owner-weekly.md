# Owner notices: week of 2026-12-21

Written by `fleet/notify-owners.mjs` on 2026-12-21. "Last 7 days" is 2026-12-15 to 2026-12-21.

| | Last 7 days | All time |
|---|---|---|
| Issues opened | 2 | 12 |
| Repositories that replied | 3 | 4 |
| Replies from people | 5 | 6 |
| Removal or recheck requests | 2 | 2 |
| Opted out | 0 | 0 |
| Grade-change emails (notices) | 0 | 0 |

Notified servers, letter now against the letter in the notice: 3 up, 0 down, 9 same, 0 not graded now. A better letter alone is not proof the notice caused it; fleet/impact-summary.md compares with servers never notified.

## Replies in the last 7 days

All of them are also in the "Owner replies to Sealmark issues" issue of this repository.

### Removal or recheck requests

- 2026-12-16 **recheck**: @Abhiindigloo on Abhiindigloo/EvalHarness#15: https://github.com/Abhiindigloo/EvalHarness/issues/15#issuecomment-7786508687
- 2026-12-15 **recheck**: @INK-Q on INK-Q/agy-fast#206: https://github.com/INK-Q/agy-fast/issues/206#issuecomment-7725617596

### Other replies

- 2026-12-19: @JCorners68 on VoxellInc/forge-mcp#2: https://github.com/VoxellInc/forge-mcp/issues/2#issuecomment-7862715207
- 2026-12-18: @INK-Q on INK-Q/agy-fast#206: https://github.com/INK-Q/agy-fast/issues/206#issuecomment-7828821849
- 2026-12-16: @Abhiindigloo on Abhiindigloo/EvalHarness#15: https://github.com/Abhiindigloo/EvalHarness/issues/15#issuecomment-7777462021

## Where every graded server stands (2026-12-21)

340 graded servers: 0 sent or drafted this run, 31 held for private handling, 30 waiting, 279 skipped.

Sending: open: up to 2 this run. Caps: 2 per run, 6 per day (0 in the last 24 hours), 30 per week (2 in the last 7 days), at least 30 minutes between notices, one notice per owner per 7 days, one issue per repository ever.

Private security reports (GitHub private vulnerability reporting, never public): 2 sent in all; 24 repositories are held for them. Counts only.

Of 24 held repositories: 4 have private vulnerability reporting, 12 have none (look for SECURITY.md), 2 unknown, 6 no repository known. Held with no confirmed private channel: 20.

### Waiting (a later run may send)

| Reason | Servers |
|---|---|
| weak signals only | 24 |
| stale grade or failed re-test | 4 |
| graded once; waits for a repeat run | 1 |
| flaky across repeat runs | 1 |

### Skipped (until something changes)

| Reason | Servers |
|---|---|
| nothing to fix (an A, or no check to name) | 159 |
| no tool reached (hygiene-only) | 44 |
| no GitHub repository | 44 |
| already got its one issue | 12 |
| repository not found | 8 |
| package in a subfolder of a larger repository | 4 |
| archived | 2 |
| launch line not reproducible as written | 2 |
| root package is not the one tested | 2 |
| no tools declared | 1 |
| our own repository | 1 |
