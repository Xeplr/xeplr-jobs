# @xeplr/jobs — map

Cron + manual runner: a `jobs` row names an `@xeplr/actions` action and its inputs; the scheduler
picks due rows and runs them, one `jobOccurrences` row per run. Embedded by BI (and by the workflow
engine's host for schedules); also runs standalone (`bin/server.js`). It is NOT the workflow engine —
it knows nothing about steps; it only reports each finished run (`onFinish` / callbackUrl).

## Where things are
- `index.js` — public API: `init()`, `start()`, `router()`, `startScheduler()`/`stopScheduler()`, `trigger()`, `keepSchedule()`, `boundModels`, `registerDefaultActions()` (deny list `NEVER_OFFER`: spawnProgram, dbMove), `stop(occurrenceId)` (this process only), `finishHandedOff(occurrenceId, result)`, `requiredEnv` (`DB_JOBS`), re-exports `registerAction`/`runAction`
- `lib/db.js` — `connectJobsDb()` (secondary connection, `bind:false`, creates the DB if missing, refuses without `DB_JOBS`), `conn()`, `boundModels()`
- `lib/scheduler.js` — `startScheduler()` (the one `setInterval` tick, default 5 s), `reapTimedOut()` (stuck `running` → `timedOut`, `onTimeout`), `registerShutdownHandlers()` (SIGTERM closes in-flight)
- `lib/execute.js` — `executeJob()` → `executeJobScoped()` (lock, occurrence, retries, release + next `nextRunAt`), `mergeInputs()`, `buildWindow()` (period: `from` = coveredTo, else `historyFrom`; with `pieceSize` cut to one piece via `pieceEnd()` and marked `piece`, taken off before the action sees it; a piece that succeeds → `catchingUp` → a scheduled job's `nextRunAt` = now in the release), `resolveInputs()` (`*ConnectionInfoId` → credentials via host `resolveConnection`), `runFacts()` (which run: ids, startedAt, triggeredBy, dueAt — read by `system` AND the `{run.*}` bindings), `buildActionCall()` (`system.dueAt`, `onProgress`, `signal`; `system.handOff` is added in `executeJobScoped`: occurrence → `waiting` + `handOff`, job kept locked (`keepLocked`), cron's next slot set at once), `finishHandedOff()` (a handed-off run's report: closes it, `advanceCoverage()` on success, releases, `reportFinished`; a timed-out one gets `lateFinish`), `nextRunFor()`, `stopRun(id, why)` (aborts a run's AbortController: `timedOut` | `stopped` | `shutdown`), `shutdownInFlight()` (aborts first)
- `lib/trigger.js` — `triggerJob()`, `allowedInputsFor()`, `refusedInputs()` — the one rule for what a trigger may override (`window` + job's `acceptsInputs`)
- `lib/keep.js` — `keepSchedule(id, spec, {system})` (`spec.timeoutMinutes` = the job's run limit, left out unchanged; `spec.incremental` `'period'`|null → `incrementalMode`, left out = unchanged): create/update/remove a job another product owns; keeps pause and a due `nextRunAt` (unless `spec.active` says on/off); `spec.hidden` = a hidden job (migrations/0013); system jobs stored with mtIds `'*'`
- `lib/cron.js` — `computeNextRun(cron, from, timezone)`, `isValidCron()` (cron-parser, `tz` = job's `timezone`, server zone when blank)
- `lib/runContract.js` — `CONTRACT` (`window.*`, `previous.given.*`, `previous.used.*`, `run.*` = this run: dueAt (slot, else start), startedAt, jobId, jobName, occurrenceId, triggeredBy), `bindRunValues()` replaces `{window.from}`-style bindings in inputs; `usesWindowBinding()` = a PERIOD binding only (`{run.*}` alone still gets `window`)
- `lib/notify.js` — `setOnFinish()`, `reportFinished()`, `notifyCallback()` (POST to callbackUrl, timeout + retries, timers unref'd), `outcomeOf()`
- `lib/catalog.js` — every route `jobRouter` serves with its group (`jobs:view|create|run|manage`) + menus; exported as `catalog`, registered with the host's auth by base-apis `createApp` routes `{ router, catalog }` (`start()` does it)
- `lib/jobRouter.js` — `createJobRouter()`: all routes; `refuseSystem()` guards system jobs; hidden jobs: `seesHidden(req)` (roles include `Super Admin`), `visibleJobs()` / `visibleOccurrences()` (every list/read, registered before the generic mount), `hiddenGuard()` (404 for others, 403 to change, Run now for Super Admin); `DEFAULT_OVERRIDABLE_INPUTS`
- `lib/migrate.js` — `migrateUp()`; `bin/migrate.js` (CLI `xeplr-jobs-migrate`, env only), `bin/server.js` (`JOBS_CONFIG`, `JOBS_MTS`, `JOBS_PORT`)
- `models/Job.js` (recomputes `nextRunAt` on insert/update from `schedule` + `timezone`), `models/JobOccurrence.js`
- `migrations/` — knex JS, jobs' own DB; `migrations-auth/` — `apis`/role rows for the routes

## Flow
- Cron: `startScheduler()` tick → `reapTimedOut()` → `Job.unscopedQuery()` where ready, not running, `nextRunAt <= now`, `startAt <= now` → `executeJob(models, job, {type:'cron'})` → re-enters the job's own tenant (`mtOf`) → lock `running=true` → `actions.runAction(buildActionCall())` → occurrence final status → release + `computeNextRun()` → `reportFinished()` (onFinish + callbackUrl).
- Manual: `POST /jobs/:id/trigger` or `index.trigger()` → `trigger.triggerJob()` (input rule) → `executeJob()` with `{inputs, callbackUrl, chain}` → returns `occurrenceId` at once.
- Owned schedule: workflow host calls `keepSchedule(id, {name, actionName, inputs, cron, timezone})` on save; the job then runs like any other.

## Routes (`lib/jobRouter.js`)
`GET /jobs/:id/occurrences` (newest first, ≤500), `GET /jobs/active`, `GET /jobs/run-contract`, `POST /jobs/save|delete` (system refused), generic CRUD `/jobs`, `/job-occurrences`, `GET /actions`, `POST /jobs/:id/trigger`, `POST /jobs/run`, `POST /jobs/:id/pause|resume`. Specific routes are registered BEFORE the generic `/jobs` mount, or `/:id` swallows them.

## To change X, edit Y
- Add/refuse a default action → `index.js` → `NEVER_OFFER` / `registerDefaultActions()`
- What a run's inputs look like to the action → `lib/execute.js` → `buildActionCall()`
- What a trigger may override → `lib/trigger.js` → `allowedInputsFor()`
- New binding like `{window.from}` → `lib/runContract.js` → `CONTRACT`, `valueOf()`
- Next-run / time zone math → `lib/cron.js` → `computeNextRun()`
- History in pieces (start, sizes, catch-up) → `lib/execute.js` → `buildWindow()`, `pieceEnd()`, `catchingUp` in `executeJobScoped()`; columns `historyFrom`/`pieceSize` (migrations/0014)
- Stuck-run handling → `lib/scheduler.js` → `reapTimedOut()` (also `waiting` = handed off, never reported)
- A run handed to a workflow → `lib/execute.js` → `call.system.handOff` in `executeJobScoped()`, `finishHandedOff()`; column `handOff` (migrations/0015)
- Finished-run envelope → `lib/notify.js` → `outcomeOf()`
- Owned/system schedule rules → `lib/keep.js` → `keepSchedule()`
- New route → `lib/jobRouter.js` + its line in `lib/catalog.js` (`test/catalog.test.js` fails otherwise); the host's grants are by group, so a route in an existing group needs no migration
- New column → new `migrations/00NN_*.js` + `models/Job.js` jsonSchema

## Rules and traps
- Always use `boundModels()` (after `await init()`), never `models` — the raw classes have no knex; jobs never binds Objection globally (`lib/db.js`).
- Picker and reaper are unscoped (a timer has no tenant; scoped query = `where 1 = 0`); each job runs inside its own tenant context. A worker process must pass `mts` to `init()` or every tenant's jobs are shared — `warnIfUnscoped()` logs it.
- Every run has an AbortController in `_state.inFlight`; `system.signal` is aborted at the time limit (job `timeoutMinutes` → `init`/`startScheduler` `timeoutMinutes` → 30, a `.unref()`ed timer), by the reaper, by `stop()` and at shutdown. A run whose signal aborted is not retried and ends `timedOut`/`interrupted`. `stop()` reaches only runs in THIS process — no route yet; a Stop across processes needs a shared run registry.
- `resolveConnection` is set in `init()`, not `startScheduler()`, because manual runs happen in processes with no scheduler.
- `init({migrate:true})` only in the process that serves the API; a second scheduler process must not race it.
- A refusal ("target busy") and a failure are reported through `reportFinished()` exactly like success — a waiting workflow step depends on it.
- `models/Job.js $beforeInsert(queryContext)`: a request save (`queryContext.user`) stamps `recordCreatedBy` = that user, overriding the body — hosts run a job AS its maker. Patches never change it (`@xeplr/db` `NEVER_PATCHED`). Pass hook args to `super` (keeps db's `unscopedQuery()` escape for system jobs).
- System jobs: `refuseSystem()` blocks save/delete/pause/resume; Run now is allowed.
- Hidden jobs (BI syncs' per-table jobs): any new route that reads jobs or occurrences must go through `visibleJobs`/`visibleOccurrences` or `hiddenGuard`, or it shows them to everyone. `test/triggerInputs.test.js` stubs the model: its stub must offer every query step the router uses.
- `nextRunAt` is recomputed on every save/run; never store a start date in it (that is `startAt`).
- Workspace rules: no DB-name default (`DB_JOBS` required); every route gets its `migrations-auth` row; README per change (see /CLAUDE.md of the workspace).

## Test
- `npm test` (`node --test test/*.test.js`). `test/triggerInputs.test.js` and `test/catalog.test.js` (catalog == real router, via devDep `@xeplr/auth` `catalogCheck`) run without a DB.
- `JOBS_TEST_PG='{"host":"localhost","port":5432,"user":"vikasbhandari","password":""}' npm test` — `test/keepSchedule.test.js` (keepSchedule, system jobs, timezone, `migrate:true`, a schedule moved mid-run keeps its new next run) `test/chains.test.js` (onFinish envelope, trigger input rule, callbackUrl) and `test/jobMaker.test.js` (body maker/company ignored on save + patch) and `test/hiddenJobs.test.js` (hidden jobs through the router, as a company admin and as Super Admin) and `test/handOff.test.js` (handed off → waiting + locked; reported success/failure; reported before the action returns; time limit; cron next slot; keepSchedule incremental) and `test/historyPieces.test.js` (window maths without a DB; with one: a scheduled job loads 4 days piece after piece then waits for its schedule, a failed piece repeated, no start refused) and `test/stop.test.js` (pg_sleep action: gone from `pg_stat_activity` after time limit / `stop()` / shutdown) create and drop scratch databases; skipped without `JOBS_TEST_PG`.
