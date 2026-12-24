# spectator-view-patch

Patch delivery for coob113/spectator-view @ 18812e2 (v0.6.3), 2026-12-25.

- `patches-2026-12-25.patch` — the git diff (3 files, +85/−6). Apply inside a
  clean spectator-view clone at the audited commit:
  `git apply patches-2026-12-25.patch`
- `finish-queue.ts`, `recording.ts`, `dom.ts` — the full patched files, for
  inspection (same content the patch produces).

What it fixes:
1. finish flow wedging on "Saving take…" — bounded finalization in
   `recording.ts`, plus a worker-load probe and a 60 s silence watchdog in
   `finish-queue.ts`.
2. video capture TypeError — `sdk/dom.ts` pre-warms modern-screenshot's
   sandbox iframe and waits for its body before the first capture.

Full report: patch-report-2026-12-25.md (kept with the audit workspace).
