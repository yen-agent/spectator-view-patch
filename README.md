# spectator-view-patch

Patch delivery for coob113/spectator-view @ 18812e2 (v0.6.3).

**Current: patch v2 (2026-12-25).** `patches-2026-12-25.patch` is the v2 diff
(2 files, +64/−4). Apply inside a clean spectator-view clone at the audited
commit: `git apply patches-2026-12-25.patch`

- `finish-queue.ts`, `dom.ts` — the full patched files, for inspection.
- `recording.ts` — the unmodified baseline file (v2 does not change it; it is
  here so the restore step can be checked against it).

What v2 changes vs v1:
1. finish — the worker-load probe and 60 s silence watchdog in
   `finish-queue.ts` stay. The 8 s cutoffs in `recording.ts` are REMOVED:
   the v1 Mac regression showed they cut real work in two previously
   passing tests (46/5 vs the 47/4 baseline gate), while the queue-side
   fixes remain the likely active ingredient for the original hang.
2. video — `sdk/dom.ts` warmSandbox now waits for the srcdoc document
   itself (URL `about:srcdoc`) plus its body; v1 was fooled by
   about:blank's ready-made body.

Full report: patch-report-2026-12-25.md (kept with the audit workspace).
