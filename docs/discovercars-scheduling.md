# DiscoverCars schedules

## Operation

- Primary trigger: the Cloudflare Worker in `rules-panel/worker/scheduler.mjs` dispatches `workflow_dispatch` with `schedule_slot` and `report_date` at 09:37 (day, 20 pickup dates) and 18:07 (night, 45 pickup dates) Europe/Warsaw.
- Fallback: GitHub cron at 09:42/10:02 and 18:12/18:32 Warsaw (summer/winter UTC counterparts are filtered). GitHub cron is best effort and often fires hours late; in practice the night fallback usually arrives while the dispatched night run is still verifying.
- Same production scraper, locations, durations 2, 3, 4, 5, 7, 8, 11, 14 (`SCHEDULE_DURATIONS`), Excel quality checks, Pages and Telegram secrets.
- A short, serialized gate checks and records the slot/date claim. Scraping and verification do not hold the shared Pages lock. Only the final publication job uses `discovercars-pages-site`, also used by manual report publication.
- Pushes run the separate `discovercars-ci.yml` regression workflow. They do not start a production scrape, replace reports, or send Telegram messages.
- Collection uses three independent runners with disjoint pickup dates and all requested locations/durations in each. Each runner allows four active pages (one chunk, two scenarios, two locations), twelve pages in total, as many as price verification opens at once. One-day manual scopes use one runner. The original global scope is checked again after merging.
- Collection artifacts retain successful chunk results and partial scenario checkpoints for a restart of the same Actions run. `Re-run failed jobs` retries failed collection shards after their checkpoint upload; rerunning all jobs restores the original immutable scope/plan first. Restoring requires matching scope, run ID, scraper code and fresh timestamps (at most two hours old). Incompatible or expired pieces are re-collected. A hard runner loss before artifact upload can still lose progress; this is not an external continuous backup.
- Verification uses 1-16 workload-sized shards on independent runners, with at most eight running at once (24 open DiscoverCars pages): up to eight shards in one wave, otherwise two full waves of eight, because a partly filled last wave only leaves machines idle. Groups are assigned by predicted location work, using valid bounded historical timings when available. Split-time assignments are immutable during merging. The target is 90 minutes per shard with a hard 150-minute evidence budget. More shards run in waves; the forecast reports the remaining wall time, not an assumption that all shards run at once.
- Only confirmed checks are resumable. Checkpoints bind the exact input, extractor version and a two-hour reuse limit. Current-run evidence has a separate twelve-hour validity window so queued verification waves do not invalidate an otherwise normal long run. A failed or missing shard blocks its unchecked recommendations, while checked results can still be exported with an explicit partial status.
- A fixed requested scope is saved before scraping. Missing dates, durations and locations cannot disappear from the coverage denominator. Midnight does not change the pickup date list halfway through a run.
- The publication guard compares source start timestamps. An older run cannot overwrite a fresher report or Excel. Its own results remain available in its Actions artifact. Failure to preserve a complete current bundle aborts deployment instead of silently deleting existing files. Both workbooks are required together; new manifests bind their SHA-256 digests to the same publication.

Each scheduled attempt has an explicit slot/date identity. A run blocks another attempt for the same key when it is unfinished (any status other than `completed`) and has an unexpired claim marker, or when it is completed with an unexpired publication marker. GitHub reports a whole run as `queued` while verification waves wait for `max-parallel` slots, so `queued` with a claim is an active run, not a free slot. A run still waiting before its gate has no claim and does not block a fallback. Consequence: a claimed run stuck in GitHub's queue blocks the fallbacks for its key, and a run that fails late (after the fallbacks already skipped) is not retried automatically; use `Re-run failed jobs` on that run (a failed Pages publication reruns only the publish job from the same bundle). A successful no-op has no publication marker and cannot suppress a retry. A completion marker is uploaded only after successful Pages deployment, Excel artifact upload and final quality checks. API errors fail closed rather than starting an unchecked duplicate. Schedule markers expire after seven days; duplicate checks only inspect the last three days. Collection and verification checkpoint artifacts expire after two days; their shorter data-freshness limits still apply.

The gate anchors scheduled dates to the original run creation time and the preceding nominal cron occurrence, not the eventual job start. A GitHub schedule delayed by more than a full day cannot be unambiguously dated from GitHub's event; external dispatch supplies an explicit report date. Obsolete dates are rejected.

## External trigger

External requests use `workflow_dispatch` with `schedule_slot=day` and `report_date=YYYY-MM-DD` on `main`. The production gate overrides manual smoke-test input defaults with all daily locations, rolling 20, durations from `SCHEDULE_DURATIONS`. Both cron fallback and external dispatch share the same deduplication key. A trigger request accepted by GitHub is not proof the scraper started.

## Verification

`node tests/run-schedule-tests.js`

`node tests/run-pipeline-tests.js`

`node tests/run-scrape-shard-tests.js`

`node tests/run-weighted-verification-tests.js`

`node tests/run-verification-resume-tests.js`

`node tests/run-scope-quality-tests.js`

Incident covered: the daytime success-with-skipped-scraper from September 28 must not block the three nighttime attempts on September 29. Also cover publication markers, failed/expired attempts, queued runs, summer/winter transitions, delayed jobs across midnight, invalid report dates and external dispatch.
