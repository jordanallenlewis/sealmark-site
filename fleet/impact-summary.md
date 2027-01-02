# Owner-notice impact

Written 2027-01-02 by `fleet/impact.mjs`. Internal: not published on sealmark.dev. Base-rate window: from the first notice (2026-11-14) to 2027-01-02.

| | Notified | Base rate (never notified) |
|---|---|---|
| Servers | 14 | 206 |
| Released a new version since | 5 (36%) | 91 (44%) |
| Improved after notice (better letter on a new version) | 3 (21%; 60% of releasers) | 8 (4%; 9% of releasers) |
| Regressed (worse letter on a new version) | 0 | 4 |
| Median days to first improvement | 9 | 34.5 |
| Acted on Sealmark (direct evidence) | 3 | not measured |
| Improved, with direct evidence | 3 | not measured |

"Improved after notice" is correlation: read it against the base rate. "Acted on Sealmark" needs direct evidence (our issue referenced by a commit or PR, a commit message naming Sealmark, a maintainer closing our issue with a fix, or the badge added after the notice). The grader changes too, so a letter can move without the server changing.

Notices by channel: issue 14.

## Checks fixed most often (failing at notice, passing on the latest new version)

None yet (or no per-check data for the versions involved; per-check data starts 2026-11-09).

## Notices with a new version or evidence

| Server | Notice | Since | Latest | Label | Evidence |
|---|---|---|---|---|---|
| `paraplex-mcp` | 2026-11-17 0.3.0 **B** | 1 version(s) | 0.4.2 **B** | new version, no better grade | none |
| `model-finder-mcp` | 2026-11-17 1.3.7 **B** | 1 version(s) | 1.4.0 **A** | acted on Sealmark | maintainerCommented, issueReferenced, commitMentionsSealmark, releaseMentionsSealmark |
| `voxell-forge-mcp` | 2026-12-10 0.2.1 **B** | 2 version(s) | 0.3.1 **A** | acted on Sealmark | closedByMaintainer, issueReferenced, releaseMentionsSealmark |
| `cyanheads-git` | 2026-12-11 3.0.1 **B** | 3 version(s) | 3.0.5 **B** | new version, no better grade | closedByMaintainer, maintainerCommented |
| `ink-q-agy-fast` | 2026-12-13 0.3.5 **B** | 2 version(s) | 0.4.1 **A** | acted on Sealmark | closedByMaintainer, maintainerCommented, issueReferenced, commitMentionsSealmark, releaseMentionsSealmark |
