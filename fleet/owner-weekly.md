# Owner notices: week of 2026-12-14

Written by `fleet/notify-owners.mjs` on 2026-12-19. "Last 7 days" is 2026-12-13 to 2026-12-19.

| | Last 7 days | All time |
|---|---|---|
| Issues opened | 3 | 12 |
| Repositories that replied | 4 | 4 |
| Replies from people | 6 | 6 |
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
- 2026-12-14: @cyanheads on cyanheads/git-mcp-server#76: https://github.com/cyanheads/git-mcp-server/issues/76#issuecomment-7703706132

## Where every graded server stands (2026-12-19)

337 graded servers: 0 sent or drafted this run, 29 held for private handling, 31 waiting, 277 skipped.

Sending: open: up to 2 this run. Caps: 2 per run, 6 per day (0 in the last 24 hours), 30 per week (3 in the last 7 days), at least 30 minutes between notices, one notice per owner per 7 days, one issue per repository ever.

Private security reports (GitHub private vulnerability reporting, never public): 2 sent in all; 22 repositories are held for them. Counts only.

Of 22 held repositories: 4 have private vulnerability reporting, 10 have none (look for SECURITY.md), 2 unknown, 6 no repository known. Held with no confirmed private channel: 18.

### Waiting (a later run may send)

| Reason | Servers |
|---|---|
| weak signals only | 24 |
| stale grade or failed re-test | 4 |
| flaky across repeat runs | 2 |
| graded once; waits for a repeat run | 1 |

### Skipped (until something changes)

| Reason | Servers |
|---|---|
| nothing to fix (an A, or no check to name) | 160 |
| no GitHub repository | 44 |
| no tool reached (hygiene-only) | 42 |
| already got its one issue | 12 |
| repository not found | 8 |
| package in a subfolder of a larger repository | 4 |
| archived | 2 |
| launch line not reproducible as written | 2 |
| no tools declared | 1 |
| root package is not the one tested | 1 |
| our own repository | 1 |
