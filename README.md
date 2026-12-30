# @xeplr/jobs

**Scheduled and manual runs of [`@xeplr/actions`](https://www.npmjs.com/package/@xeplr/actions).** A job is a row naming a registered action, its inputs and an optional cron schedule. A scheduler loop picks due jobs, runs each one inside its own tenant's context, and records every run as an occurrence row — with retries, timeouts, live progress, incremental windows and an optional callback when the run ends.

Use it when an app needs "run this action every hour", "run it now", or "run it for last March, and tell this URL when it is done" — with a history of what ran, with which inputs, and how it ended.

| what | where |
|---|---|
| Job definitions (action, inputs, schedule, retry, timeout) | `jobs` table |
| One row per run: status, input, output, error, progress | `jobOccurrences` table |
| What a job may run | the `@xeplr/actions` registry — safe built-ins by default, plus the host's own |
| HTTP: CRUD, run now, pause, what is running | `router()` |
| Picking due jobs and reaping dead runs | `startScheduler()` |

## Install

```sh
npm i @xeplr/jobs express
```

Peer: `express` (4 or 5). Dependencies: `@xeplr/actions`, `@xeplr/base-apis` (≥ 3.2: a body never sets tenant or maker), `@xeplr/db` (≥ 1.2: a write never chooses its tenant), `@xeplr/schema-handler`, `@xeplr/utils`, `cron-parser`. Postgres (the connection is opened by `@xeplr/db` with the `pg` client). `@xeplr/logs` is used for logging when it can be resolved; otherwise the console.

## Quick start

Embedded in an Express app:

```js
var jobs = require('@xeplr/jobs')

await jobs.init({
  database: process.env.DB_JOBS,            // required (or set DB_JOBS)
  connection: appConnection,                // encrypted blob (needs ENCRYPTION_KEY) or { host, port, user, password }
  mts: appMtConfig,                         // the registerMTs() config — omit if this process already registered it
  resolveConnection: async function (connectionInfoId, { field, inputs }) {
    return { dbType: 'postgres', connection: { host, port, user, password, database } }
  }
})

jobs.registerAction({
  name: 'say-hello',
  inputSchema: [{ name: 'who', type: 'string', required: true }],
  execute: async function ({ input, system }) { return { said: 'hello ' + input.who } }
})

// With @xeplr/base-apis' createApp: the router and its catalog together, so
// every route is registered with your auth (see "Every route is registered").
createApp(port, 'my-app', { routes: { '/api': { router: jobs.router(), catalog: jobs.catalog } } })
jobs.startScheduler()                       // leave out in a process that only serves the UI
```

Once, before the first start:

```sh
DB_JOBS=myapp_jobs JOBS_CONNECTION=<encrypted blob> ENCRYPTION_KEY=… npx xeplr-jobs-migrate up
```

Standalone (API + scheduler in one process):

```sh
DB_JOBS=myapp_jobs JOBS_CONFIG='{"connection":{"host":"localhost","port":5432,"user":"postgres","password":"…"}}' \
AUTH_URL=http://localhost:19141 npx xeplr-jobs-server
```

## API

| export | what |
|---|---|
| `init(config)` | Register tenancy (`mts`), set up the executor, register the default actions, connect to the jobs database (created if missing). Resolves to the knex connection. Call once, first. |
| `router(options?)` | Express router with the [routes](#routes). `options.auth`: one middleware, or `{ list, getById, save, delete }`. |
| `catalog` | what `router()` serves, by group — mount the two together (see [Every route is registered](#every-route-is-registered)) |
| `keepSchedule(id, spec, options?)` | Keep a schedule **another product owns** as an ordinary job — see [Schedules other products own](#schedules-other-products-own). `spec`: `{ name, description?, actionName, inputs?, cron, timezone?, hidden?, timeoutMinutes?, active?, incremental? }`, or `null` to remove it (`hidden`: a [hidden job](#hidden-jobs); `active`: switch it on or off; `incremental`: `'period'` = each run gets the window since the last successful run, `null` = none, left out = unchanged). `options.system: true` for a [system job](#system-jobs). Resolves to the job (or `null`). |
| `trigger(jobId, { inputs?, callbackUrl?, chain? }, options?)` | Start one run in-process, under the same input rule as `POST /jobs/:id/trigger`. Resolves at once to `{ occurrenceId, jobId, status: 'running' }`; throws with `err.code` `NOT_FOUND`, `BUSY` or `INPUTS_REFUSED`. Call it inside the job's tenant context. `options`: `overridableInputs`, `triggerType`. |
| `stop(occurrenceId)` | Stop a run **this process** is working on: aborts its `system.signal`, so the action's query is cancelled in the database, and the occurrence ends `interrupted` (`error.name: 'Stopped'`, no retry). Returns `false` when the run is not in this process (finished, or another process runs it). |
| `startScheduler(config?)` | Start the picker/reaper loop. Warns if tenancy is not registered. Returns `{ stop }`. Throws if already started. |
| `finishHandedOff(occurrenceId, result)` | Close a run its action [handed off](#runs-handed-to-a-workflow) — `result`: `{ status: 'success' \| 'failed', output?, error? }`. Success moves `coveredTo`; the lock is released and the run reported (onFinish, callbackUrl). Resolves to `{ closed, status }`; a run no longer waiting is left as it is (`closed: false`). |
| `stopScheduler()` | Stop the loop and remove its SIGTERM/SIGINT handlers. |
| `start(config?)` | `init()`, then an Express server from `@xeplr/base-apis` with `router()` at `/`, then `startScheduler()` unless `startScheduler: false`. Resolves to the app. |
| `models` | `{ Job, JobOccurrence }` — **unbound** Objection classes (no connection attached). |
| `boundModels()` | `{ Job, JobOccurrence }` bound to the jobs connection. Use these to query jobs yourself, after `init()` resolved. |
| `registerDefaultActions(logger?)` | Register the safe built-ins from `@xeplr/actions` (see [Actions](#which-actions-a-job-can-run)). `init()` calls it unless `defaultActions: false`. Returns the names registered. |
| `warnIfUnscoped(logger?)` | Logs a warning and returns `false` when multi-tenancy is not registered in this process. |
| `requiredEnv` | `['DB_JOBS']` — spread into your app's required-env list. |
| `registerAction`, `listActions`, `runAction` | Re-exports of `@xeplr/actions` `register`, `list`, `runAction`. |
| `ActionNotRegisteredError`, `TransientError` | Re-exports from `@xeplr/actions`. |

`require('@xeplr/jobs/bin/server')` is also exported; requiring it **starts** the standalone server.

### `init(config)`

| option | meaning |
|---|---|
| `database` | Jobs database name. Falls back to `DB_JOBS`. Missing both **throws**. |
| `connection` (or `db`) | Server login: an encrypted string (decrypted with `ENCRYPTION_KEY` by `@xeplr/db`) or `{ host, port, user, password }`. Required — no environment fallback. |
| `connectionName` | Name the connection is registered under. Default `'jobs'`. |
| `mts` | Passed to `registerMTs()` from `@xeplr/db`. |
| `resolveConnection` | `async (id, { field, inputs }) => login` or `{ dbType, connection }`. See [saved connections](#saved-connections-never-credentials-in-a-job). |
| `maxConcurrent` | Executor concurrency cap. Default 20. |
| `timeoutMinutes` | A run's time limit when the job sets none (minutes, default 30). The run's `system.signal` is aborted at it. `startScheduler`'s `timeoutMinutes` sets the same value. |
| `logger` | Object with `info`, `important`, `error`, `critical`. Default: `@xeplr/logs` `createLogger('jobs')`, else console. |
| `defaultActions` | `false` to skip `registerDefaultActions()`. |
| `migrate` | `true`: bring the jobs tables up to date before connecting (the same migrations as `xeplr-jobs-migrate up`, plus `XEPLR_JOBS_MIGRATIONS`). **Off by default** — pass it in the one process that serves the API, not in a second scheduler process, so two processes never run one migration ledger at a deploy. `migrations` overrides `XEPLR_JOBS_MIGRATIONS`. |
| `onFinish` | `async ({ status, error, output, occurrence }) => …`, called for **every** run that ends (success, failure, `skipped`, `timedOut`, `interrupted`), cron runs included, inside the run's tenant context. The same envelope a [callback](#callbacks) gets. This is how a host's workflow engine follows one job with the next. Errors are logged and never affect the run. |

### `startScheduler(config)`

| option | default | meaning |
|---|---|---|
| `intervalMs` | 5000 | Tick interval. |
| `maxConcurrent` | 20 | Cap on runs in flight; a tick picks at most the free capacity. |
| `timeoutMinutes` | 30 | How long an occurrence may stay `running` before it is reaped. A job's own `timeoutMinutes` wins. |
| `onTimeout` | — | `async ({ job, occurrence, toleranceMinutes, ranForMinutes })`, called after a run is marked `timedOut` and its lock released, inside the job's tenant context. Errors are logged, never stop the reaper. |
| `logger` | as `init` | |

`start(config)` accepts everything `init()` and `startScheduler()` take, plus `port` (default `JOBS_PORT`, then 19003), `auth`, `corsOptions`, `middleware` (passed to `@xeplr/base-apis` `createApp`), `routerOptions`, and `startScheduler: false`.

## Jobs and occurrences

`jobs` columns you set:

| column | meaning |
|---|---|
| `name`, `description` | Labels. |
| `actionName` | A registered action. |
| `inputs` | JSON handed to the action (validated against its `inputSchema` by `@xeplr/actions`). |
| `schedule` | Cron expression (`cron-parser`). `NULL` = manual only — the scheduler never picks it. |
| `timezone` | The time zone `schedule` is read in, an IANA name (`Asia/Kolkata`). `NULL` = the server's own. "0 9 * * 1" in `Asia/Kolkata` is Mondays at 9:00 in Kolkata wherever the server runs. |
| `status` | `ready` (default) or `pause`. Only `ready` jobs are picked. |
| `startAt` | Not picked before this time. `NULL` = as soon as the schedule says. |
| `retryLimit` | Extra attempts after a failed one. Default 0. |
| `timeoutMinutes` | Reaper tolerance for this job. `NULL` = the scheduler's default. |
| `incrementalMode` | **Which rows each run takes — the job's decision, not the action's.** `NULL`: not incremental, the job runs on its own inputs. `period`: since the last successful run (`{ from: coveredTo, to: now }`). `watermark`: continue from what the target already holds; the window says `{ start: 'highest', reloadDays }` and the action resolves it. |
| `reloadDays` | `watermark` only: re-read the last N days as well (a row edited after it was loaded). `NULL` = none. |
| `historyFrom` | `period` only: where the history starts. The first run's `from` while nothing is covered yet (once something is, `coveredTo` wins). `NULL` = a first run with no lower edge, everything up to now. |
| `pieceSize` | `period` only: **load the history in pieces** — `hour`, `day`, `week` or `month`. Each run covers one piece (`from` → `from` + piece, never past now). Needs `historyFrom`. See [Loading a big history in pieces](#loading-a-big-history-in-pieces). `NULL` = one run up to now. |
| `acceptsInputs` | Input names a trigger may fill on this job, on top of `window`: what a chain may pass in, e.g. `["region"]`. A name containing `connection` is refused on save and at trigger time. `NULL` = only `window`. |

Maintained by the package: `running` (the per-job lock), `nextRunAt` (computed from `schedule` in its `timezone` on insert when not given, on a save that sends a `schedule`, and after every cron run), `system` (a [system job](#system-jobs) — set only by `keepSchedule(..., { system: true })`), `hidden` (a [hidden job](#hidden-jobs) — set only by `keepSchedule`, migration 0013), `coveredTo` (end of the last successfully covered window), plus `id`, `isActive`, `mtId1–4` and the audit columns.

A job is picked when `status = 'ready' AND running = false AND schedule IS NOT NULL AND (nextRunAt IS NULL OR nextRunAt <= now) AND (startAt IS NULL OR startAt <= now)`.

`jobOccurrences.status`:

| status | written by | means |
|---|---|---|
| `running` | executor | In flight. `progress` may hold `{ rowsRead, batches, at }`. |
| `waiting` | executor | [Handed off](#runs-handed-to-a-workflow) to a workflow, which has not reported yet. `handOff` = `{ by, at, advances, piece }`, `output` = what the action returned (which workflow run). The job stays locked. |
| `success` | executor | The action returned. `output` holds its return value. |
| `failed` | executor | The action (or the framework before it) reported an error. `error` holds `{ name, message, stack? }`. |
| `skipped` | executor | A manual trigger found the job locked (`error.message = 'target busy'`). Cron ticks that lose the lock record nothing. |
| `timedOut` | executor / reaper | Executor: the run passed its time limit, its signal was aborted and the action stopped (`error.name: 'TimedOut'`). Reaper: still `running` (or `waiting`) past the tolerance — the worker, or the workflow it was handed to, never reported. If it later finishes, `lateFinish` records `{ status, durationMs, ranForMinutes, finishedAt, note }` and the status stays `timedOut`. |
| `interrupted` | shutdown handler / `stop()` | The process received SIGTERM/SIGINT while the run was in flight, or someone called `stop(occurrenceId)` (`error.name: 'Stopped'`). Either way the run's signal is aborted first, so its query does not keep running in the database. |

Also on each occurrence: `input` (the merged, **unresolved** inputs the run used), `retryCount`, `triggeredBy` (`{ type: 'cron' | 'manual' | … }`), `durationMs`, `startedAt`, `endedAt`, `callbackUrl`, `chain` (what the trigger handed in to travel with the run, returned untouched when it ends), `handOff` (a run [handed off](#runs-handed-to-a-workflow), migration 0015).

### What every run receives: the window

A run covers a period, its **window**: `{ from, to }`, half-open. It comes from the job's own schedule (`incrementalMode: 'period'`: from where the last successful run stopped, to now) or from whoever triggered it, above all the job before it in a chain, which hands over the period it ran for. Either can be absent.

A run started by the job before it also receives **that job's two ranges**, from what every job reports when it ends: `previous.given` (the range it was given) and `previous.used` (the range its action reports it actually covered). The workflow engine passes them in the trigger's `chain.previous`.

That shape is a fixed contract (`lib/runContract.js`, `GET /jobs/run-contract`: `[{ key, group, label, description }]`), so **any input can bind to it**: `{window.from}`, `{window.to}`, `{previous.given.from}`, `{previous.given.to}`, `{previous.used.from}`, `{previous.used.to}` and this run's own `{run.*}` (below) are replaced with the run's values just before the action runs. A string that is only the binding gets the value itself (`null` with no window); one inside text gets it as text. Nothing else binds. A procedure's dates, for example:

```json
{ "params": [ { "name": "startDate", "value": "{window.from}" },
              { "name": "endDate",   "value": "{window.to}" },
              { "name": "region",    "value": "north" } ] }
```

#### This job's run: `{run.*}`

Every run can also pass **itself** into its inputs: which job, which run, and when.

| Binding | Value |
|---|---|
| `{run.dueAt}` | The time slot a scheduled run is for (`09:00` even when it was picked a few seconds late, or after the process was down). A run started by hand or by a trigger is for "now", so it gets the time it started. Never empty. |
| `{run.startedAt}` | When this run actually started. |
| `{run.jobId}` / `{run.jobName}` | The job being run. |
| `{run.occurrenceId}` | This run's id, as listed in the job's runs. |
| `{run.triggeredBy}` | What started it: `cron` (its schedule), `manual` (Run now), or another trigger's type. |

They are the same facts the action gets in `system` (`runFacts()` in `lib/execute.js`), so an input and an action's code never disagree about which run this is. A stock snapshot stamped with the slot it is for:

```json
{ "params": [ { "name": "snapshotAt", "value": "{run.dueAt}" },
              { "name": "jobRun",     "value": "{run.occurrenceId}" } ] }
```

A job whose inputs bind the window (`{window.*}` or `{previous.*}`) is not also handed it as its action's `window` input (unless its author set one), so a procedure that refuses a window it has no parameter names for runs normally. Binding only `{run.*}` places no period, so such a job still gets its `window`. A window passed in by a trigger fills the dates of the job's **own** `window` input when it has one, keeping the rest of what its author set (`fromParam`, `column`…) rather than replacing it.

### Loading a big history in pieces

A `period` job's first run covers everything up to now in one run. On a big source that run outlives its time limit and is stopped; coverage only moves on success, so the next run tries the same everything again, and never gets anywhere.

Give the job a start and a piece size:

```js
{ incrementalMode: 'period', historyFrom: '2023-01-01T00:00:00Z', pieceSize: 'day', schedule: '0 * * * *' }
```

- Each run covers one piece: 1 Jan → 2 Jan, then 2 Jan → 3 Jan, … never past now. The action gets an ordinary window (`{ from, to }` and the job's own window fields), and never knows it is a piece.
- After a piece succeeds, a **scheduled** job is due again at once (the scheduler picks it at its next tick), so the history loads back to back. Each piece is its own run, with its own time limit, retries and row in the history.
- Caught up, the run goes to now and the job is due on its schedule again. After a long outage it catches up in pieces the same way.
- A failed piece is never skipped: `coveredTo` stays, and the same piece is tried at the next slot.
- A job with **no schedule** moves one piece per Run now.
- Pieces are cut in UTC from `historyFrom` (a month is a calendar month). `watermark` runs are not cut: they start from what the target holds, which only the action can see.

A piece is one run, so what a stopped piece leaves behind is the action's business, as for any run: an upsert or a staged write repeats it cleanly; a plain unstaged append writes the rows it got to again.

### Runs handed to a workflow

A job whose action **starts** something that finishes later — a workflow "since the last successful run" (`@xeplr/workflow-engine` 5.13+) — must not count its window as loaded when the action returns: the workflow has only started. So the action hands the run off:

```js
execute: async function({ input, system }) {
  await system.handOff({ by: 'workflow' })      // BEFORE starting it
  var run = await startTheWorkflow(input.window, system.occurrenceId)
  return { runId: run.id }
}
// …later, when the workflow ends (the engine does this through its host's finishJob):
await jobs.finishHandedOff(occurrenceId, { status: 'success', output: { runId } })
```

- The run is `waiting` and the job **stays locked**: the next slot does not load the same period beside it (a manual trigger is refused as busy). A cron run's next slot is set when it is handed off, so the job is not due the moment it is released.
- `finishHandedOff` with `success` moves `coveredTo` to the end of the run's window (when the run used the window jobs computed), releases the lock and reports the run like any other. A piece of history makes a scheduled job due again at once. `failed` leaves `coveredTo` where it was, so the next run loads the same period again.
- **No report within the job's time limit** (`timeoutMinutes`, else the host's, else 30): the reaper writes it off as `timedOut` and releases the lock; its window is not counted. A report that comes after that changes nothing but `lateFinish`.
- Hand off **before** starting the work, so work that ends at once finds the run already waiting. An action that hands off and then fails started nothing: its run is closed as failed at once.

### What the action receives

```js
execute({
  input,        // job.inputs, + the computed window, + the trigger's overrides, with *ConnectionInfoId resolved
  system: { jobId, occurrenceId, startedAt, triggeredBy: { type }, dueAt, onProgress, signal, handOff }   // same object on every retry
})
```

`system.dueAt` is the slot a **cron** run was picked for (its `nextRunAt`), as an ISO instant — not `startedAt`. A run picked a few seconds late, or after the process was down, is still the 09:00 run, so an action that works out "the month before" from it gets the same answer either way. `null` for a run started by hand or by a trigger.

`system.signal` is an `AbortSignal`, one per run, aborted when the run passes its time limit (job `timeoutMinutes`, else the host's, else 30), when the reaper writes it off, on `stop(occurrenceId)` and at shutdown. **Pass it to the driver** (`@xeplr/actions` actions do: `src.fetchStream({ signal })`) so the cancel reaches the database — workspace rule "No query runs that nobody needs". A stopped run is never retried, and its status says why it ended (`timedOut` / `interrupted`), not the driver's cancel error.

`system.handOff({ by })` hands the run to work that finishes later — see [Runs handed to a workflow](#runs-handed-to-a-workflow).

`system.onProgress({ rowsRead, batches })` writes the occurrence's `progress`, at most once every 2 seconds, only while it is `running`.

## Routes

Relative to where `router()` is mounted. Responses use xeplr's `{ code, message, error, dataArray }`.

| route | does |
|---|---|
| `GET /jobs` | List jobs (`@xeplr/base-apis` `genericRoute`, paginated `?page=&limit=`). |
| `GET /jobs/:id` | One job. |
| `POST /jobs/save` | Save a changeset (`genericRoute`). |
| `POST /jobs/delete` | Soft-delete by ids (`genericRoute`). |
| `GET /jobs/:id/occurrences?limit=` | This job's runs, newest first. Default 50, max 500. |
| `GET /jobs/active` | Occurrences with `status = 'running'`, oldest first: `{ id, jobId, jobName, status, startedAt, retryCount, progress }`. For polling. |
| `POST /jobs/:id/trigger` | Run now. Body `{ inputs?, callbackUrl?, chain? }` — `inputs` may only replace the keys in `overridableInputs` (default `window`) plus the job's own `acceptsInputs`; any other key answers **400**, naming it. Answers at once with `{ occurrenceId, jobId, status: 'running' }`; **409 `busy`** if the job is already running; 404 if not found. |
| `POST /jobs/run` | Run several now. Body `{ jobIds: [...], inputs?: { <jobId>: {...} } }`, each checked like `trigger`'s. Returns `{ triggered, missing }`; 400 without `jobIds` or with a key that may not be overridden. |
| `POST /jobs/:id/pause` | `status = 'pause'`. |
| `POST /jobs/:id/resume` | `status = 'ready'`. |

`POST /jobs/save`, `POST /jobs/delete`, `/pause` and `/resume` answer **403** with the reason in words when they would touch a [system job](#system-jobs), or when a save tries to make one — for every caller. Run now (`/trigger`, `/jobs/run`) is allowed on it.

A [hidden job](#hidden-jobs) is on no list and in no run history except Super Admin's (`GET /jobs`, `/jobs/:id`, `/jobs/:id/occurrences`, `/jobs/active`, `/job-occurrences`, `/job-occurrences/:id`). For anyone else every route asked about one answers **404**, as if it were not there, and `/jobs/run` counts it missing; a save cannot make one (403). Super Admin may run it now; save, delete, pause and resume answer 403 for Super Admin too, saying what keeps it.
| `GET /job-occurrences` | List occurrences (`genericRoute`). |
| `GET /job-occurrences/:id` | One occurrence. |
| `POST /job-occurrences/save`, `POST /job-occurrences/delete` | `genericRoute` save / soft delete. |
| `GET /actions` | The action registry: `[{ name, description, inputSchema, outputSchema, requires }]`. |
| `GET /jobs/run-contract` | What every run receives, as names an input binds to: `[{ key: 'window.from', group, label, description }, …]` — this run's window, the job before's given and used ranges, and this run itself (`run.*`). For a form's dropdowns. |

**Auth on the router.** `genericRoute` paths get `options.auth` as given (one middleware, or per operation). Every other route above — including the `GET`s — is gated by the single middleware, or by `auth.save` when an object is passed; an object without `save` leaves them ungated.

Queries go through the tenant-scoped models, so a caller sees and triggers only its own tenant's jobs.

### Every route is registered

`jobs.catalog` lists every route `router()` serves, with its group. Mount the two together with `@xeplr/base-apis` 3.3 and each route is registered with **your** auth at startup, with your prefix in front (`/api/jobs/:id/trigger`), mapped to Super Admin only. Nothing to copy and no path rows to write: the same package under `/api` in one app and `/ops` in another gets the right rows in each. `start()` does this for the standalone server.

| group | routes |
|---|---|
| `jobs:view` | `GET /jobs`, `/jobs/:id`, `/jobs/:id/occurrences`, `/jobs/active`, `/jobs/run-contract`, `/job-occurrences`, `/job-occurrences/:id`, `/actions` |
| `jobs:create` | `POST /jobs/save`, `/jobs/delete` |
| `jobs:run` | `POST /jobs/:id/trigger`, `/jobs/run` |
| `jobs:manage` | `POST /jobs/:id/pause`, `/jobs/:id/resume`, `/job-occurrences/save`, `/job-occurrences/delete` |

**Your app grants the groups to its roles**, in its own `migrations-auth/` (by group name) or on the Access Matrix; until then only Super Admin may use them. `test/catalog.test.js` lists the real router and fails when a route is missing from the catalog, or the catalog names one that does not exist.

### Permissions (`migrations-auth/`)

SQL for the **consuming app's auth database** — jobs never runs it. Add the folder to `XEPLR_AUTH_MIGRATIONS` (comma-separated) and run the auth migrations:

```sh
XEPLR_AUTH_MIGRATIONS=node_modules/@xeplr/jobs/migrations-auth npx xeplr-auth-migrate up
```

Idempotent inserts into `roles`, `menus`, `apis`, `apisRolesMapping`, `menuRolesMapping` (Postgres; uses `gen_random_bytes`):

| api group | apis | granted to |
|---|---|---|
| `jobs:view` | List jobs, Get job, List job occurrences, Get job occurrence, List actions, List active job runs, Get job run contract | Super Admin, CompanyAdmin, Creator, Viewer |
| `jobs:create` | Save job, Delete job | Super Admin, CompanyAdmin, Creator |
| `jobs:run` | Trigger job, Batch trigger jobs | Super Admin, CompanyAdmin, Creator |
| `jobs:manage` | Pause job, Resume job | Super Admin, CompanyAdmin |

Menus: `Jobs`, `Job Runs` (`jobs:view`). `0003` adds "Get job run contract" the same way. `0002` grants "List active job runs" to every role that already holds a `jobs:view` api. The router itself does not check these names — enforcing them is the auth gate's job.

## Callbacks

Pass `callbackUrl` to `POST /jobs/:id/trigger` (or `trigger()`) and the outcome is POSTed there when the run ends in **any** terminal state — success, failure, `skipped` (the lock was taken between the busy check and the run), timeout (from the reaper, even if the worker died) or interruption. A 409 `busy` answer is the refusal itself; no callback follows it.

```json
{
  "status": "success | failed",
  "error": null,
  "output": { "status": "success", "jobId": "…", "occurrenceId": "…", "startedAt": "…", "endedAt": "…", "durationMs": 1234,
              "output": {}, "error": null, "window": { "from": "…", "to": "…" }, "chain": null }
}
```

`output.window` is the period the run was given (its computed incremental window, or the trigger's), read from the run's own inputs, so every action reports it. `output.chain` is what the trigger passed as `chain`. The host's `onFinish` hook receives the same envelope for every run, with or without a `callbackUrl`.

Top-level `status` is `success` only when the occurrence status is `success`; otherwise `failed`, with the occurrence's `error` or `{ name: 'JobNotCompleted' }`. Up to 3 attempts, 10 s timeout each, waiting 2 s then 4 s. A 4xx answer is not retried. Final failure is logged at error level.

## Environment variables

| name | required? | meaning |
|---|---|---|
| `DB_JOBS` | yes, unless `database` is passed | Jobs database name. Read by `init()`, `xeplr-jobs-server` and `xeplr-jobs-migrate`. Listed in `requiredEnv`. |
| `JOBS_CONNECTION` | for `xeplr-jobs-migrate` | Server login as an encrypted connection string, read by `@xeplr/db` `resolveConfig('jobs')`. With `--connection-name X` the variable is `X_CONNECTION`. |
| `ENCRYPTION_KEY` | when a connection is an encrypted string | Read by `@xeplr/db` to decrypt it. |
| `XEPLR_JOBS_MIGRATIONS` | no | Extra migration directories (comma-separated) run after the package's own by `xeplr-jobs-migrate`. |
| `JOBS_CONFIG` | no | `xeplr-jobs-server`: JSON passed to `start()`. The server reads no connection variable — put `connection` here. |
| `JOBS_PORT` | no | `xeplr-jobs-server` / `start()` port. Default 19003. |
| `JOBS_MTS` | no | `xeplr-jobs-server`: JSON for `registerMTs()`, used when `JOBS_CONFIG` has no `mts`. |
| `AUTH_URL` | for `start()` / `xeplr-jobs-server` unless `auth` is given | Read by `@xeplr/base-apis` `createApp`: with `auth` omitted every route requires a token validated there, and boot fails without it. |

Not read here: functions (`resolveConnection`, `onTimeout`, `logger`) cannot be passed through `JOBS_CONFIG`, so the standalone server cannot resolve saved connections.

## Database and migrations

Knex migrations in `migrations/`, run against the jobs database:

| file | does |
|---|---|
| `0001_jobs` | `jobs` table, picker index. |
| `0002_jobOccurrences` | `jobOccurrences` table. |
| `0003_jobs_mt` | `mtId1–4` on both tables; existing rows set to `'*'` (visible to every tenant, as before); tenant-leading picker index. |
| `0004_jobs_start_retry_timeout` | `startAt`, `retryLimit` (default 0), `timeoutMinutes`; indexes for picker and reaper. |
| `0005_late_finish` | `jobOccurrences.lateFinish`. |
| `0006_jobs_covered_to` | `coveredTo`, `incrementalMode`. |
| `0007_occurrence_progress` | `jobOccurrences.progress`. |
| `0008_occurrence_callback` | `jobOccurrences.callbackUrl`. |
| `0009_job_chains` | `jobs.acceptsInputs`, `jobOccurrences.chain`. |
| `0010_jobs_reload_days` | `reloadDays`. |
| `0011_jobs_timezone` | `timezone` (nullable: the server's zone). |
| `0012_jobs_system` | `system` (default `false`). |
| `0013_jobs_hidden` | `hidden` (default `false`). |
| `0014_jobs_history_pieces` | `historyFrom`, `pieceSize`. |
| `0015_occurrence_hand_off` | `jobOccurrences.handOff` — a run [handed to a workflow](#runs-handed-to-a-workflow). |

An app that embeds jobs passes `init({ migrate: true })` in the process that serves its API, and these run on start.

### `xeplr-jobs-migrate`

```sh
npx xeplr-jobs-migrate up        [--db <name>] [--ext-dir <dirs>] [--connection-name <name>]
npx xeplr-jobs-migrate rollback  [--db <name>]
npx xeplr-jobs-migrate status    [--db <name>]
```

Options are space-separated (`--db myapp_jobs`, not `--db=myapp_jobs`). Reads only `process.env` — load your `.env` yourself. Exits 1 when no database is named. `up` creates the database first if it does not exist. Package migrations run first, then `XEPLR_JOBS_MIGRATIONS` / `--ext-dir`.

### `xeplr-jobs-server`

```sh
npx xeplr-jobs-server
```

Reads `JOBS_CONFIG`, `JOBS_PORT`, `DB_JOBS`, `JOBS_MTS`; calls `start()`. Exits 1 on invalid JSON or a failed start. When run as a child process it sends `{ status: 'ready', port }` once the server is up.

## Schedules other products own

A product with its own idea of "run this on a schedule" does not run a clock of its own: it keeps a job. `@xeplr/workflow-engine` does this for every workflow whose trigger is "On a schedule" — its host passes `jobs.keepSchedule` to the engine, and saving the workflow keeps the job.

```js
await jobs.keepSchedule(workflowId, {
  name: 'Workflow: Month-end recon',
  actionName: 'workflow-scheduled',        // registered by the host
  inputs: { workflowId },
  cron: '30 7 1 * *',
  timezone: 'Asia/Kolkata'
})
await jobs.keepSchedule(workflowId, null)    // removed: unpublished, switched off, deleted
```

- **By id**: keeping it twice is keeping it once. The owner picks an id it can find again.
- **A time limit of its own:** `timeoutMinutes` (whole minutes) sets the job's run limit, for an owner whose run is long by nature (a sync running its tables a few at a time); `null` goes back to the host's, left out keeps it.
- **A paused job stays paused.** Keeping it again changes the name, action, inputs, cron and zone, never `status`: somebody who paused it on the Jobs screen paused it.
- **`incremental: 'period'`** makes it a `period` job: each run is handed the window since the last successful run. The workflow engine sets it for a schedule "since the last successful run", and hands each run off, so the window counts only when the workflow succeeds.
- **A due run stays due.** `nextRunAt` is worked out again only when the cron or the zone changed.
- **In the caller's tenant**, like `trigger()`. An id another company's job already has is refused. A job soft-deleted on the Jobs screen is made again on the next keep.
- A cron or zone it cannot read, or a missing name or action, is refused with `err.code = 'SCHEDULE_INVALID'`.

### System jobs

`keepSchedule(id, spec, { system: true })` keeps a job of the **install itself** — the workflow engine's "due work" (`workflow-due`, every minute). It is written with `mtId1–4 = '*'`, so every company's Jobs screen lists it and its runs, and with `system = true`, so **nobody can change it from a screen — Super Admin included**: save, delete, pause and resume answer 403, saying why. Pausing it would stop that work for every company. Only code changes it, through `keepSchedule(..., { system: true })`. Run now stays allowed; it only does what is already due, once. An action run by a system job must answer in counts only, because its runs are listed to every company.

### Hidden jobs

`keepSchedule(id, { …, hidden: true, active })` keeps a job **for another part of the app**, in the caller's company — BI's Shopify and Meta Ads syncs keep one per kind of data, so the tables run in parallel. The people of that company change the sync, never its jobs: one time rewrites every job (`cron`), and its ticks switch each one on or off (`active: true` → `ready`, `false` → paused; left out, the status stays as it is). So a hidden job is on **Super Admin's lists only**, and no route changes it — Super Admin may run it now. Who counts as Super Admin: `req.user.roles` includes `Super Admin` (what `@xeplr/auth`'s gate sets). Unlike a system job, a hidden job belongs to one company and runs in it.

## Which actions a job can run

`init()` registers every built-in from `@xeplr/actions` that has a `name` and an `execute` function, **except** `spawnProgram` and `dbMove`. Placeholders with no implementation are skipped and named in one startup log line. With the current `@xeplr/actions` that registers `email-send`, `db-fetch`, `db-push`, `db-procedure`, `db-list-tables`, `db-list-views`, `db-list-procedures`, `db-list-columns`, `file-upload`, `email-read`, `email-move`, `email-delete`, `email-download-email`, `email-download-attachments`. Add your own with `registerAction()`.

**Files are per tenant** (`@xeplr/actions` 2): a job runs inside its own tenant's context, so the files its action reads or writes are in that tenant's folder under `XEPLR_DATA_DIR`. Spread `@xeplr/actions`' `requiredEnv` into your app's list too, and call `@xeplr/db`'s `registerApplication()` at boot. A job saved with tenant `*` gets the `_all` folder; one with no tenant cannot touch files.

## Rules the code enforces, and why

| rule | why |
|---|---|
| **No default database.** No `DB_JOBS` and no `database` → `init()` throws; the CLI exits. | A guessed name would create tables and run jobs in a database nobody chose, which then looks empty from the app meant to own them. |
| Jobs' models are bound to their **own** connection (`bind: false`), never the process-global Objection binding. | Embedded in a host app, a global bind would re-point the host's models at the jobs database. |
| **Tenancy must be registered in the process that runs jobs** (`mts`); `startScheduler()` warns if it is not. | `registerMTs()` is process-local. Without it the tenant filter is a no-op and every tenant's jobs are visible to every other — with no error. |
| **A job's maker (`recordCreatedBy`) is the signed-in user who saved it**, never the body; a save never changes it, and a job's company is the request's. | A host runs a job **as its maker** (BI: with that person's access and data rules). A maker taken from the body let anyone make a job run as a company admin; a company taken from the body planted it in another company. Code with no request (`keepSchedule`, a host's own jobs) keeps what it sets. Needs `@xeplr/db` ≥ 1.2 and `@xeplr/base-apis` ≥ 3.2. |
| The picker and reaper query **unscoped**; each run executes inside **the job's own** `mtId1–4` context (`runWithMt`). | A timer has no request context, and a scoped query would find nothing (`where 1 = 0`). Running in the job's context scopes the occurrence rows and everything the action reads or writes. |
| `spawnProgram` and `dbMove` are never offered by default. | `spawnProgram` runs arbitrary executables — on a cron that is a remote shell. `dbMove` needs connection objects, a column mapping and a window that no generic form can collect; register a host action that takes a saved move id instead. |
| **Saved connections, never credentials, in a job** — see below. | Job inputs reach the browser and are copied into every occurrence row. |
| **A request may override only `overridableInputs`** (`router({ overridableInputs })`, default `['window']`) **plus the job's own `acceptsInputs`**. `sql`, `where`, `table`, `procedure`, connections and the rest stay as the job was saved. The router and `trigger()` share one function (`lib/trigger.js`). | A job's inputs include its SQL and its connection. Letting any caller of `/trigger` replace them turns "run this job" into "run this SQL there". Only the job's author can widen the list, and never to a connection. Server code calling `executeJob` is not limited. |
| **Jobs never start each other.** A run reports how it ended (`onFinish`, `callbackUrl`) and carries `chain` untouched; deciding what runs next is the workflow engine's job. | One place connects jobs, screens and everything else, so there is one rule for hand-offs, not one per package. |
| One lock per job (`running`). A manual trigger on a running job answers **409 busy** — it is a refusal, not a queue. A race lost after that check is recorded as `skipped` and reported to the callback. | A caller told "triggered" would carry on as if a second run had started. |
| **Retries are opt-in** (`retryLimit`, default 0), and only a *returned* failure is retried, not a thrown framework error. All attempts share one occurrence row and one `system` object. | Silently re-running something that moves data is worse than leaving it failed and visible; a retry is the same due slot, not a new run. |
| **`timedOut` is not `failed`.** The reaper marks runs still `running` past `timeoutMinutes` (job, then scheduler, then 30), releases the lock and moves `nextRunAt` on. No heartbeat. | `running` is a lock with no expiry: a SIGKILLed or OOM-killed worker would leave the job locked forever. `failed` means the process reported an error; `timedOut` means nobody came back. The user knows how long their job takes; the system does not. |
| A finish that arrives after a timeout does not overwrite `timedOut`; it adds `lateFinish`. Every terminal write is conditional on `status = 'running'`. | The lock was already handed back, so "success" would be a claim nothing checked — and `lateFinish.ranForMinutes` is exactly the number to raise the tolerance to. |
| **A schedule is read in its job's `timezone`** (blank: the server's), everywhere the next run is worked out. | "2 in the morning" means where the business is; a server in UTC fired it hours off. |
| **A system job is changed by no one from a screen.** | It is the one clock for every company; a pause by one company's admin would stop everyone's due work. |
| **A hidden job is seen by Super Admin only, and changed by what keeps it.** | A sync keeps one job per table with one time for all of them; a job edited on its own would drift from the sync, and thirty rows of plumbing on the Jobs screen would bury the jobs people made. |
| **Only cron runs move `nextRunAt`.** `startAt` is a separate column. | A manual run crossing a slot used to eat that slot. `nextRunAt` is rewritten from the cron expression, so a start date stored there would be overwritten. |
| **Incremental windows** (`incrementalMode: 'period'`): the action's `inputs.window` gets `from = coveredTo`, `to = now` (half-open, `from <= x < to`), keeping the job's other window fields. `coveredTo` advances **only on success**, only if the reaper had not already written the run off, and **not** when the trigger supplied its own `window`. | A failed 10:00 run leaves coverage at 09:00 so the 11:00 run covers 09:00–11:00 by itself. No +1 second: on a half-open window it would open a gap. A caller's window is a backfill whose `to` is in the past. |
| **Continue from what is loaded** (`incrementalMode: 'watermark'`): the window is `{ start: 'highest', reloadDays }` with the job's other window fields, and no dates. The action reads its own target's highest value. `coveredTo` is never moved. An unknown `incrementalMode` fails the run with a message. | Only the action can see its target. An action that does not know `start: 'highest'` must refuse it: running it with no dates would move everything. |
| **History in pieces** (`period` with `pieceSize`): while `from` + one piece is before now, the run covers that piece alone; when it succeeds, a scheduled job is due again **at once**, so the history loads piece after piece, each its own run. Caught up, the window goes to now and the job is due on its schedule as usual. A failed piece leaves `coveredTo` where it was and is tried again at the next slot. No `historyFrom` and nothing covered: the run fails, saying so. | One run over 100 million rows outlives its time limit, is stopped, and — coverage moving only on success — the next run tries the same everything again, for ever. A piece small enough to finish always makes progress. |
| **A run handed off counts only when it reports** (`system.handOff`, `finishHandedOff`): the run waits and the job stays locked until the workflow it started reports; success moves `coveredTo`, failure or silence past the time limit does not. | A job that starts a workflow used to end when the workflow STARTED, so its window counted as loaded before any row moved, and a workflow that then failed left that period skipped for good. |
| **A range from outside always wins.** A trigger's `window` with `from` or `to` replaces the job's `start`/`reloadDays`, so a workflow asking for 1–15 October gets exactly that. | A range somebody asked for that is silently replaced by the job's own start is the worst way to be wrong. |
| **Trigger overrides are shallow**: each top-level key in `inputs` replaces the job's key; `undefined` is ignored, `null` is kept. The job row is not changed. | Half-merging a `window` or a column mapping produces a shape nobody authored. |
| `POST /jobs/run` takes overrides **per job id**. | The jobs share nothing; one shared object would land a window meant for one job on another with a same-named field. |
| Progress writes are throttled to one per 2 s, fire-and-forget, and only while `running`. | A long move reports thousands of batches; a reaped run must not look alive. |
| **Every terminal state is reported** to `callbackUrl`, which is stored on the occurrence. Status goes in the body; the HTTP code only says whether delivery worked. | A waiting workflow step must learn about failures, refusals, timeouts and shutdowns too — and after a SIGKILL only the reaper, in another process, can tell it. |
| On SIGTERM/SIGINT the scheduler stops picking, marks this process's runs `interrupted`, releases their locks and fires their callbacks. It never calls `process.exit()`; if it is the only listener it re-sends the signal to itself. | A deploy should not look like a crash, the embedding host decides when to exit, and attaching a listener otherwise disables Node's default exit. |
| A scheduler tick that throws is logged at `critical`. | A broken tick means no job is picked or reaped anywhere — the one failure worth an email. |
| The standalone server passes `auth` through unchanged, so omitted means `@xeplr/base-apis`' gate (`AUTH_URL`). Pass `auth: false` to open it deliberately. | It exposes "run this action now"; unauthenticated, anyone could execute registered actions. |

### Saved connections, never credentials in a job

The rule itself (the field names, the refusals) is [`@xeplr/actions`' `resolveConnections`](https://www.npmjs.com/package/@xeplr/actions), shared with `@xeplr/workflow-engine`, so a job and a workflow step treat a saved connection the same way.

A job stores ids; the executor swaps them for credentials just before calling the action, **after** the occurrence row (with the unresolved inputs) is written:

| input key | becomes |
|---|---|
| `connectionInfoId` | `connection` (and `dbType` when the resolver returns `{ dbType, connection }`) |
| `<x>ConnectionInfoId` | `<x>Connection` (and `<x>ConnectionDbType`) |

The resolver gets the id and `{ field, inputs }`, so it can read companion ids such as `dbInfoId`. The `*ConnectionInfoId` key is removed from what the action receives. A job naming a connection with no `resolveConnection` configured, or an id the resolver returns nothing for, **fails** — a literal `connection` in inputs is used only when no id was given, so a deleted or foreign connection never silently falls back to a different one.

## Tests

```sh
npm test
JOBS_TEST_PG='{"host":"localhost","port":5432,"user":"postgres","password":"…"}' npm test
```

`test/catalog.test.js` (no database): the catalog is exactly the routes the real router serves, each with a declared group. `test/triggerInputs.test.js` checks the input rule through the router. `test/keepSchedule.test.js` (real Postgres, two tenancy levels) checks keepSchedule — company, pause kept, due run kept, removal, another company's id refused — a system job (every company's, run by the scheduler with its `dueAt`, refused by every change route, Run now allowed), the time zone, a screen save moving `nextRunAt`, and `init({ migrate: true })`. `test/chains.test.js` runs on a real Postgres (a scratch database, created and dropped) and is skipped without `JOBS_TEST_PG`: every way a run ends reaches `onFinish` with its window and chain, cron runs included; a trigger fills only `window` and accepted inputs; a job cannot accept a connection; a callback URL receives the same envelope; `{run.*}` binds a run by hand (due = started, `manual`, its ids and name, window still handed over) and a cron run (the slot it is for, `cron`). `test/jobMaker.test.js` (real Postgres, through the router): a body naming another maker or `mtId1: '*'` is ignored on save and on patch; a job made by code keeps its given maker. `test/hiddenJobs.test.js` (real Postgres, through the router): keepSchedule makes a hidden job and switches it on and off; for a company admin every list, history and route leaves it out (404); Super Admin sees it and runs it; no route changes it. `test/handOff.test.js` (real Postgres): a handed-off run waits with the job locked and a reported success moves `coveredTo`; a reported failure leaves it and the next run gets the same start; work that reports before the action returns is closed once; hand off then fail is closed at once; no report within the time limit is timed out and a late report only annotates it; a cron run gets its next slot when handed off, and a piece makes it due again; `keepSchedule`'s `incremental`. `test/stop.test.js` (real Postgres, skipped without `JOBS_TEST_PG`): a job sleeping in Postgres is gone from `pg_stat_activity` after its time limit (`timedOut`), after `stop()` (`interrupted`, not retried) and after `shutdownInFlight()`.

## License

MIT
