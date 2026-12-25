var { generateId } = require('@xeplr/utils/lib/helpers');
var { runAction, resolveConnections } = require('@xeplr/actions');
var { runWithMt } = require('@xeplr/db');
var { computeNextRun } = require('./cron');
var { reportFinished } = require('./notify');
var { bindRunValues, usesWindowBinding } = require('./runContract');

/**
 * The tenant a job belongs to, as a context object.
 *
 * Copied off the row rather than derived, and all four levels regardless of
 * how many the app registered — a level the app does not enforce is simply
 * never read, and hardcoding a count here would break every consumer who
 * chose a different one.
 */
function mtOf(job) {
  var ctx = {};
  for (var n = 1; n <= 4; n++) {
    var key = 'mtId' + n;
    if (job && job[key]) ctx[key] = job[key];
  }
  return ctx;
}

// In-memory runtime state for this worker process.
// WHAT THIS PROCESS IS RUNNING RIGHT NOW.
//
// A count was enough for the concurrency cap, but not for shutdown: to close
// out in-flight work on the way down we have to know WHICH occurrences are
// ours. Nothing else can work it out — an occurrence row says 'running' but
// not which process is running it, and in a multi-instance deployment the
// others' rows look identical.
var _state = {
  concurrent: 0,
  maxConcurrent: 20,
  // A WORKING LOGGER BEFORE ANYBODY CONFIGURES ONE.
  //
  // This was null until initExecutorState ran, and initExecutorState only ran
  // from startScheduler — so with JOBS_SCHEDULER=false (the documented way to
  // serve the UI from one process and run jobs from another) a manually
  // triggered job reached `log.error(...)` on a null and threw a TypeError
  // INSIDE the catch block whose job was to record the failure. The occurrence
  // would have been left saying 'running' forever, by the error handler.
  logger: normalizeLogger(null),
  inFlight: new Map(),
  // Host-supplied: (connectionInfoId) → credentials. See resolveInputs.
  resolveConnection: null
};

function initExecutorState(opts) {
  _state.maxConcurrent = (opts && opts.maxConcurrent) || 20;
  _state.logger = normalizeLogger(opts && opts.logger);
  if (opts && opts.resolveConnection !== undefined) {
    _state.resolveConnection = opts.resolveConnection;
  }
  if (opts && opts.timeoutMinutes) _state.timeoutMinutes = opts.timeoutMinutes;
}

// ─────────────────────────────────────────────────────────────────────────
// A RUN NOBODY WAITS FOR DOES NOT KEEP RUNNING
//
// Workspace rule "No query runs that nobody needs". Every run gets its own
// AbortController, and its `signal` goes to the action in `system.signal` —
// the way @xeplr/actions' actions receive it and hand it to the driver, so
// stopping reaches the database (pg_cancel_backend), not only our promise.
//
// Aborted when:
//   - the run passes its time limit — job.timeoutMinutes, else the host's
//     timeoutMinutes, else 30: the SAME tolerance the reaper uses, so the
//     work is stopped at the moment it would be written off;
//   - the reaper writes it off (it was in this process after all);
//   - someone stops it (stopRun / index.stop);
//   - the process is shutting down (shutdownInFlight).
// ─────────────────────────────────────────────────────────────────────────
var DEFAULT_TIMEOUT_MINUTES = 30;

function timeLimitMs(job) {
  return ((job && job.timeoutMinutes) || _state.timeoutMinutes || DEFAULT_TIMEOUT_MINUTES) * 60 * 1000;
}

function stopError(status, name, message) {
  var e = new Error(message);
  e.name = name;
  e.status = status;
  return e;
}

/**
 * Stop a run this process is working on. `why` is 'stopped' (a person, or
 * the host), 'timedOut' or 'shutdown'. Returns false when the run is not in
 * this process — it finished, or another process runs it.
 */
function stopRun(occurrenceId, why) {
  var entry = _state.inFlight.get(occurrenceId);
  if (!entry || !entry.controller || entry.controller.signal.aborted) return false;
  var reason = why === 'timedOut'
    ? stopError('timedOut', 'TimedOut', 'Stopped at its time limit of ' + Math.round(entry.limitMs / 60000 * 100) / 100 + ' minutes.')
    : why === 'shutdown'
      ? stopError('interrupted', 'Interrupted', 'The process running this job was asked to stop (restart or deploy) before the job finished.')
      : stopError('interrupted', 'Stopped', 'Stopped before it finished.');
  entry.controller.abort(reason);
  return true;
}

// ─────────────────────────────────────────────────────────────────────────
// CONNECTION IDS BECOME CONNECTIONS HERE, AND NOWHERE ELSE
//
// An action like db-fetch takes `connection: { host, port, user, password,
// database }`. A job cannot store that, and a person cannot type it:
//
//   - The browser must never see it. ConnectionInfo seals credentials with
//     ENCRYPTION_KEY and decrypts "only at point-of-use, never in responses",
//     so /connectioninfo hands back labels and ids and nothing else.
//   - job.inputs must never hold it. That column is snapshotted into
//     jobOccurrences.input on EVERY run for auditability, so one password in
//     a job row becomes one password in a hundred occurrence rows.
//
// So the job stores `connectionInfoId` — an id, safe everywhere — and the id
// is exchanged for real credentials HERE, on the server, moments before the
// action is called, and only in the object handed to that call.
//
// ONE HOOK, not one per action. The host says once how an id becomes a
// connection; every action taking a connection benefits, including ones
// written later that this file has never heard of.
//
// The convention is the field NAME:
//
//   connectionInfoId        → connection
//   sourceConnectionInfoId  → sourceConnection
//   targetConnectionInfoId  → targetConnection
//
// so an action with two connections needs no configuration to get both.
// ─────────────────────────────────────────────────────────────────────────

/**
 * Swap every *ConnectionInfoId in `inputs` for the credentials it names,
 * in a NEW object, so the occurrence snapshot keeps only the id. The rule
 * (and its refusals) is @xeplr/actions' resolveConnections, shared with the
 * workflow engine.
 *
 * Runs inside the job's tenant context (see executeJob's runWithMt), because
 * ConnectionInfo is a BaseModel: resolving from a scheduler tick with no
 * context produces `where 1 = 0` and finds nothing.
 */
async function resolveInputs(inputs) {
  return resolveConnections(inputs, _state.resolveConnection, 'This job');
}


// ─────────────────────────────────────────────────────────────────────────
// LIVE PROGRESS, WITHOUT ONE UPDATE PER BATCH
//
// The uploader calls onProgress every batch — 8000 times for a 40M-row move
// at the default batch size. Writing each one would cost more than the
// movement it is reporting on, and nobody can read 8000 updates anyway.
//
// So: COALESCE, don't queue. Every call overwrites the pending numbers, and a
// write goes out at most once every PROGRESS_MIN_MS. Intermediate values are
// dropped on purpose — progress is a gauge, not a log, and the only value
// worth writing is the newest one.
//
// No timer, deliberately. The next batch is what triggers the next write, so
// there is nothing to unref and nothing left running if the process goes
// down mid-move. The consequence is that the final numbers may go unwritten
// if batches stop arriving — which does not matter, because the terminal
// patch overwrites status/output a moment later anyway.
//
// FIRE AND FORGET, and never allowed to throw. A movement must not fail
// because a progress update did — the whole point of this column is that it
// is disposable. `inFlight` also keeps a slow write from stacking up behind
// itself when the database is the thing that is busy.
//
// Guarded on `status = 'running'`: an occurrence the reaper has already given
// up on must not gain fresh progress, or a timedOut row starts looking alive.
// ─────────────────────────────────────────────────────────────────────────

var PROGRESS_MIN_MS = 2000;

function makeProgressReporter(JobOccurrence, occurrenceId) {
  var lastWriteAt = 0;
  var inFlight = false;

  return function onProgress(p) {
    if (!p || inFlight) return;
    var now = Date.now();
    if (now - lastWriteAt < PROGRESS_MIN_MS) return;
    lastWriteAt = now;
    inFlight = true;

    JobOccurrence.query()
      .patch({
        progress: {
          rowsRead: p.rowsRead != null ? p.rowsRead : null,
          batches:  p.batches  != null ? p.batches  : null,
          // So a reader can tell "still going" from "stopped reporting nine
          // minutes ago", which is the difference between a slow job and a
          // dead one and is not visible from the numbers alone.
          at: new Date(now).toISOString()
        }
      })
      .where({ id: occurrenceId, status: 'running' })
      .then(function() { inFlight = false; })
      .catch(function() { inFlight = false; });
  };
}

function currentConcurrency() { return _state.concurrent; }
function maxConcurrency() { return _state.maxConcurrent; }

/**
 * Execute a single occurrence of a Job. Fire-and-forget from the caller.
 * Never throws — all failures are recorded on the occurrence row.
 *
 * triggerCtx: { type: 'cron' | 'manual' }
 *
 * INSIDE THE JOB'S OWN TENANT CONTEXT, always — whether it arrived from a
 * scheduler tick (no context at all) or from an HTTP trigger (the caller's
 * context, which is the same one, because the router found the job through a
 * tenant-filtered query to begin with).
 *
 * Always the JOB's rather than the caller's, so there is one rule instead of
 * two. It is what every write below depends on: the occurrence rows pick their
 * mtIds up from $beforeInsert without being told, and — the part that matters
 * more — the ACTION runs inside it too, so anything it reads or writes through
 * a BaseModel is scoped to the tenant whose job it is. Without this an action
 * on a cron would run with no context and see nothing, or worse, run with
 * whichever context happened to be on the stack.
 */
function executeJob(models, job, triggerCtx, opts) {
  return runWithMt(mtOf(job), function() {
    return executeJobScoped(models, job, triggerCtx, opts || {});
  });
}

// ─────────────────────────────────────────────────────────────────────────
// INPUTS THIS ONE RUN USES: the job's own, with the caller's on top.
//
// SHALLOW, one level, and that is the decision rather than an omission. A
// caller sending `{ window: { from: '2026-08-01' } }` means THIS window, not
// last run's window with one field edited — and half-merging a `window`, a
// `columns` mapping or a connection object produces a shape nobody authored
// and nobody can read back off the occurrence row. Replacing per top-level
// key is also why there is no second "replace" flag: sending a key already
// replaces it outright, and sending none leaves the job exactly as saved.
//
// Undefined values are dropped, so `{ table: undefined }` cannot blank a
// field the job depends on by accident. Null is NOT dropped — clearing a key
// is a thing a caller may legitimately mean, and it is visible in the
// occurrence's `input` snapshot when they did.
// ─────────────────────────────────────────────────────────────────────────
function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function mergeInputs(jobInputs, overrides) {
  var base = jobInputs || {};
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) return base;
  var out = Object.assign({}, base);
  Object.keys(overrides).forEach(function(k) {
    if (overrides[k] !== undefined) out[k] = overrides[k];
  });
  return out;
}

/**
 * The period THIS run covers, or null if the job is not incremental.
 *
 *   from = coveredTo   where the last successful run stopped. Null on a job
 *                      that has never run — an unbounded lower edge, which is
 *                      what a first incremental load means.
 *   to   = now         pinned once, here, and reused everywhere afterwards.
 *
 * `to` is passed down rather than each consumer asking for the time itself,
 * and that is the point of computing it in one place: a chain where every
 * step reads its own clock has each step covering a slightly wider period
 * than the one that fed it, so a deletion or an aggregation keyed to "the
 * period" no longer describes the same rows the movement brought in.
 *
 * The job's own `window` is kept and only its edges are filled — `column`,
 * `fromParam`, `columns` and anything else the author configured survive.
 */
function buildWindow(job, nowIso) {
  var mode = job && job.incrementalMode;
  if (!mode) return null;

  if (mode === 'watermark') {
    // CONTINUE FROM WHAT IS ALREADY LOADED. Where that is means a SELECT max
    // against the action's own target, which this layer cannot do, so the
    // window SAYS so instead of giving dates: `start: 'highest'`, and the
    // action resolves it (BI's move-run). An action that does not know the
    // word refuses it rather than moving everything. reloadDays: re-read the
    // last N days as well (migrations/0010).
    var authoredW = Object.assign({}, (job.inputs && job.inputs.window) || {});
    delete authoredW.from;
    delete authoredW.to;
    return Object.assign(authoredW, { start: 'highest', reloadDays: job.reloadDays || null });
  }
  if (mode !== 'period') {
    throw new Error('Job ' + job.id + ' has an unknown incrementalMode "' + mode + '" ' +
      '(expected "period", "watermark", or empty).');
  }

  var authored = (job.inputs && job.inputs.window) || {};
  // NO +1 SECOND. The window is half-open (from <= x < to), so starting at
  // exactly the previous `to` is exact coverage; adding a second opens a
  // hole nothing ever fills. See migrations/0006.
  //
  // Nothing covered yet: the history's own start, when the job names one.
  // (Postgres hands coveredTo back as a Date; the window carries text.)
  var covered = job.coveredTo instanceof Date ? job.coveredTo.toISOString() : job.coveredTo;
  var from = covered || job.historyFrom || null;
  var to = nowIso;
  // IN PIECES (migrations/0014): one piece per run, never past now. A job
  // still catching up gets `piece: true` on its window (taken off again
  // before the action sees it), so the run is due again as soon as it
  // succeeds (executeJobScoped).
  if (job.pieceSize) {
    if (!from) {
      throw new Error('Job ' + job.id + ' loads its history in pieces but has no start: ' +
        'give it "Load history from" (historyFrom).');
    }
    var end = pieceEnd(from, job.pieceSize, job.id);
    if (end < nowIso) return Object.assign({}, authored, { from: from, to: end, piece: true });
  }
  return Object.assign({}, authored, { from: from, to: to });
}

/**
 * The end of the piece that starts at `fromIso`: an hour, a day, a week or a
 * calendar month later (UTC), as an ISO instant. Pieces follow on from each
 * other exactly, because each starts at the last one's end.
 */
function pieceEnd(fromIso, size, jobId) {
  var d = new Date(fromIso);
  if (isNaN(d.getTime())) throw new Error('Job ' + jobId + ' has a start that is not a date: "' + fromIso + '".');
  if (size === 'hour') d.setUTCHours(d.getUTCHours() + 1);
  else if (size === 'day') d.setUTCDate(d.getUTCDate() + 1);
  else if (size === 'week') d.setUTCDate(d.getUTCDate() + 7);
  else if (size === 'month') d.setUTCMonth(d.getUTCMonth() + 1);
  else throw new Error('Job ' + jobId + ' has an unknown pieceSize "' + size + '" (expected hour, day, week or month).');
  return d.toISOString();
}

// opts:
//   inputs        per-trigger overrides — see mergeInputs
//   callbackUrl   where to POST this occurrence's outcome when it reaches a
//                 terminal state — see notifyCallback
//   chain         carried with the run and handed back when it ends — see
//                 migrations/0009
//   occurrenceId  chosen by the CALLER so it can be returned from an HTTP
//                 trigger before the work starts. A caller that hands one in
//                 has a handle to poll from the moment it gets its response,
//                 rather than having to search the history for a row that may
//                 not exist yet.
async function executeJobScoped(models, job, triggerCtx, opts) {
  opts = opts || {};
  var overrides = opts.inputs || null;
  var log = _state.logger;
  var Job = models.Job;
  var JobOccurrence = models.JobOccurrence;
  triggerCtx = triggerCtx || { type: 'manual' };

  var occurrenceId = opts.occurrenceId || generateId();
  var limitTimer = null;

  // 1. Acquire the per-job lock atomically.
  var locked = await Job.query()
    .patch({ running: true })
    .where({ id: job.id, running: false });
  if (locked === 0) {
    if (triggerCtx.type !== 'cron') {
      // The SAME id the caller was handed, so the row it was told to watch is
      // the row that exists. Previously this minted a fresh one, which left an
      // HTTP caller holding an id that would never appear.
      var skipped = await recordSkipped(JobOccurrence, job.id, triggerCtx, 'target busy',
        occurrenceId, opts.callbackUrl, opts.chain);
      // A REFUSAL IS AN OUTCOME, and it has to be reported like any other. A
      // workflow step that started this job is parked waiting; told nothing,
      // it waits forever on a run that never began.
      await reportFinished(skipped, log);
    }
    return { occurrenceId: occurrenceId, status: 'skipped' };
  }

  _state.concurrent++;
  var startedAt = new Date().toISOString();
  var inserted = false;
  // AFTER the lock, before the occurrence row — the row records this set.
  //
  // THREE LAYERS, in this order, each beating the one before it:
  //
  //   job.inputs        what was saved on the job
  //   + the period      this run's window, when the job is incremental
  //   + overrides       what this particular trigger asked for
  //
  // The trigger wins last, deliberately: that is what makes a backfill
  // possible. "Run this movement for last March" is a triggered run with an
  // explicit window, and it must beat the computed one rather than being
  // quietly widened to now.
  var inputs = null;
  var advances = false;

  // WHETHER THIS RUN IS ALLOWED TO MOVE coveredTo FORWARD.
  //
  // Only when it used the window this layer computed. A trigger that supplied
  // its own window is a backfill or a replay of a window that failed, and its
  // `to` is usually in the PAST — advancing to it would drag the watermark
  // backwards and re-move everything since, and refusing to advance at all is
  // the only reading of "run this for last March" that does not also mean
  // "and forget everything you have done since".
  var advances = Boolean(periodWindow) && !(overrides && overrides.window !== undefined);
  // True once a piece of history succeeded and more remain (see buildWindow).
  var catchingUp = false;
  // True once the action handed this run to something that finishes later
  // (system.handOff, migrations/0015); keepLocked when it is still out there.
  var handed = false;
  var keepLocked = false;

  try {
    // INSIDE the try, so a misconfigured incrementalMode is recorded as a
    // failed occurrence and releases the lock through the same catch/finally
    // as any other failure — rather than throwing past them and stranding
    // `running = true` forever, which is the hole migrations/0004 exists to
    // close.
    var periodWindow = buildWindow(job, startedAt);
    // A piece of history is the job's own bookkeeping, not the action's.
    var isPiece = Boolean(periodWindow && periodWindow.piece);
    if (isPiece) delete periodWindow.piece;
    var base = periodWindow
      ? Object.assign({}, job.inputs || {}, { window: periodWindow })
      : job.inputs;
    inputs = mergeInputs(base, overrides);

    // A WINDOW FROM OUTSIDE IS A PERIOD, not a new configuration: its dates
    // go into the job's own window, which keeps what its author set there
    // (fromParam/toParam, a column). Replacing it whole lost those, and a
    // procedure handed the previous job's period then refused to run.
    if (overrides && isPlainObject(overrides.window) && isPlainObject(base && base.window)) {
      inputs.window = Object.assign({}, base.window, overrides.window);
      // A RANGE FROM OUTSIDE BEATS "continue from what is loaded": a workflow
      // asking for 1–15 October means those dates, not the job's own start.
      if (overrides.window.from != null || overrides.window.to != null) {
        delete inputs.window.start;
        delete inputs.window.reloadDays;
      }
    }

    // `{window.from}` / `{window.to}` (and the job before's ranges) in any
    // input get this run's values — the fixed contract every run receives
    // (lib/runContract.js).
    //
    // A job whose own inputs BIND the window has said where its dates go, so
    // the window is not also handed over as the action's `window` input —
    // unless its author configured one. A procedure handed a window it has no
    // parameter names for refuses (rightly: ignoring it would re-read its
    // whole history), and it would refuse a job that had already placed the
    // dates in its parameters.
    var bindsWindow = usesWindowBinding(job.inputs);
    // The job before's two ranges come in the chain it handed over (see
    // lib/runContract.js): what it was given, and what it actually covered.
    // `{run.*}`: this run itself — the same facts the action gets in `system`.
    var facts = runFacts(job, occurrenceId, startedAt, triggerCtx);
    inputs = bindRunValues(inputs, {
      window: inputs.window || null,
      previous: (opts.chain && opts.chain.previous) || null,
      run: {
        dueAt: facts.dueAt || facts.startedAt,
        startedAt: facts.startedAt,
        jobId: facts.jobId,
        jobName: job.name || null,
        occurrenceId: facts.occurrenceId,
        triggeredBy: facts.triggeredBy.type
      }
    });
    if (bindsWindow && !isPlainObject(job.inputs && job.inputs.window)) delete inputs.window;

    // WHETHER THIS RUN MAY MOVE coveredTo FORWARD. Only when it used the
    // window this layer computed. A trigger that supplied its own window is a
    // backfill or a replay, and its `to` is usually in the PAST — advancing to
    // it would drag the watermark backwards and re-move everything since.
    // "Run this for last March" cannot also mean "and forget everything you
    // have done since".
    // Only a 'period' window has a `to` to advance to: a 'watermark' run
    // starts from the target, not from coveredTo.
    advances = Boolean(periodWindow) && job.incrementalMode === 'period' && !(overrides && overrides.window !== undefined);

    // 2. Insert the running occurrence — visible in the UI while it runs.
    await JobOccurrence.query().insert({
      id: occurrenceId,
      jobId: job.id,
      status: 'running',
      startedAt: startedAt,
      retryCount: 0,
      triggeredBy: { type: triggerCtx.type },
      // ON THE ROW, so the REAPER can find it. A worker that is SIGKILLed
      // never reports; a different process marks this timedOut and has to be
      // able to tell whoever is waiting. A callback held only in this
      // worker's memory dies with the worker — which is exactly the case it
      // exists to cover. See migrations/0008.
      callbackUrl: opts.callbackUrl || null,
      // Handed back untouched in the finish report — see migrations/0009.
      chain: opts.chain || null,
      // THE MERGED SET, not job.inputs — this column is the record of what
      // this occurrence actually ran with, and a triggered run that used a
      // caller's window would otherwise be indistinguishable from a scheduled
      // one that used the job's. Still UNRESOLVED: see resolveInputs below.
      input: inputs
    });
    inserted = true;
    // Registered only AFTER the row exists — there is nothing to close out
    // before that, and a shutdown in between would find an id with no row.
    var controller = new AbortController();
    var limitMs = timeLimitMs(job);
    _state.inFlight.set(occurrenceId, { jobId: job.id, startedAt: startedAt, controller: controller, limitMs: limitMs });
    limitTimer = setTimeout(function() { stopRun(occurrenceId, 'timedOut'); }, limitMs);
    limitTimer.unref();

    // 3. Hand off to @xeplr/actions — retrying a FAILURE up to retryLimit.
    //
    // ONE OCCURRENCE ROW, however many attempts. A retry is not a second run
    // of the job: it is the same due slot being attempted again, and giving it
    // its own row would double-count every flaky job in the history and make
    // "how often does this fail" unanswerable. retryCount says how many times
    // it was tried; the final status says how it ended up.
    //
    // Default 0 — an action that failed once will usually fail again, and
    // silently re-running something that MOVES DATA is worse than leaving it
    // failed and visible. A job opts in.
    //
    // Only a returned failure is retried, not a throw: a throw here is the
    // framework breaking (a DB insert, a missing action), which retrying
    // cannot fix and would only multiply.
    var retryLimit = Math.max(0, Number(job.retryLimit) || 0);
    var attempt = 0;
    var result;

    // AFTER the occurrence row exists, and its `input` column already holds
    // the UNRESOLVED inputs. That ordering is the whole safeguard: the
    // snapshot keeps the id, the action gets the credentials, and the two
    // never meet. Resolving before the insert would write the password into
    // every occurrence row this job ever produces.
    var resolvedInputs = await resolveInputs(inputs);
    var call = buildActionCall(job, occurrenceId, startedAt, triggerCtx, resolvedInputs,
      makeProgressReporter(JobOccurrence, occurrenceId), controller.signal);

    // HANDED OFF (migrations/0015). An action that starts work which finishes
    // later — a workflow — calls this BEFORE starting it, so a workflow that
    // ends at once finds the run already waiting for it. From then on the run
    // is closed by finishHandedOff(), not by the action returning: coveredTo
    // moves only when that work reports success. The job stays locked until
    // then, so the next slot does not load the same period beside it; a cron
    // run's next slot is set now, so the job is not due again the moment it
    // is released.
    call.system.handOff = async function(info) {
      if (handed) return;
      var marked = await JobOccurrence.query().patch({
        status: 'waiting',
        handOff: {
          by: String((info && info.by) || 'action').slice(0, 40),
          at: new Date().toISOString(),
          advances: advances,
          piece: isPiece
        }
      }).where({ id: occurrenceId, status: 'running' });
      if (!marked) throw new Error('This run has already ended, so it cannot be handed off.');
      handed = true;
      if (job.schedule && triggerCtx.type === 'cron') {
        var nextAt = await nextRunFor(Job, job, log);
        if (nextAt) await Job.query().patch({ nextRunAt: nextAt }).where({ id: job.id });
      }
    };

    while (true) {
      result = await runAction(call);
      // A stopped run is not retried, and says why it ended — not the
      // driver's "query cancelled", which reads like a fault.
      if (controller.signal.aborted) {
        var why = controller.signal.reason || {};
        result = {
          status: why.status || 'interrupted',
          durationMs: result.durationMs,
          error: { name: why.name || 'Stopped', message: why.message || 'Stopped before it finished.' }
        };
        break;
      }
      if (result.status === 'success' || attempt >= retryLimit) break;

      attempt++;
      // A failed ATTEMPT is not a failed job — there are more to come, and
      // the run may still succeed. Only the final outcome is an error.
      log.important('Job ' + job.id + ' attempt ' + attempt + ' of ' + (retryLimit + 1) +
        ' failed: ' + ((result.error && result.error.message) || 'unknown') + ' — retrying.');
      // Recorded as it happens, so a run that is still retrying says so rather
      // than looking like one long first attempt.
      await JobOccurrence.query().patch({ retryCount: attempt })
        .where({ id: occurrenceId })
        .catch(function() {});
    }

    // HANDED OFF AND STARTED: the run waits for the report (finishHandedOff).
    // The action's own return (which workflow run) is kept on the row now.
    // An action that handed off and then failed started nothing, so its run
    // is closed below like any other failure.
    if (handed && result.status === 'success') {
      keepLocked = true;
      await JobOccurrence.query().patch({ output: result.output || null, retryCount: attempt })
        .where({ id: occurrenceId, status: 'waiting' })
        .catch(function() {});
      return { occurrenceId: occurrenceId, status: 'waiting' };
    }

    // 4. Persist the outcome. retryCount is already current — it was written
    // as each retry happened, not reconstructed here.
    var endedAt = new Date().toISOString();
    var patch = {
      status: result.status,
      endedAt: endedAt,
      durationMs: result.durationMs,
      retryCount: attempt
    };
    if (result.status === 'success') patch.output = result.output;
    else patch.error = result.error;

    // CONDITIONAL ON STILL BEING 'running' — and what happens when it is not
    // is the whole point.
    //
    // If the reaper gave up on this occurrence while the work was still going,
    // the row now says 'timedOut'. Writing 'success' over it unconditionally
    // (which is what this used to do) would erase the ONE piece of evidence
    // that the tolerance is set too low: the run would end up looking like
    // every other successful run, and the only symptom left would be the
    // occasional duplicate execution nobody could explain.
    //
    // So a late finish does not overwrite the verdict — it ANNOTATES it. The
    // occurrence stays timedOut, and gains the fact that the worker did come
    // back, and how long it actually needed. That is the signal to raise
    // "give up after", and it is now a thing you can see and query for.
    var updated = await JobOccurrence.query().patch(patch)
      .where({ id: occurrenceId, status: handed ? 'waiting' : 'running' });

    // COVERAGE ADVANCES HERE, AND ONLY HERE.
    //
    // Conditional on `updated` as well as on success, and that matters: if the
    // reaper already declared this occurrence timedOut, its lock was handed
    // back and something else may have run in the meantime. Moving the
    // watermark on the strength of a run that was written off would skip
    // whatever that other run did not cover.
    //
    // A FAILURE LEAVES IT WHERE IT WAS — that is the whole design. The 10:00
    // run fails, nextRunAt still goes to 11:00, coveredTo stays at 09:00, and
    // the 11:00 run covers 09:00 -> 11:00 by itself. Nothing is lost and
    // nobody reschedules anything.
    if (advances && updated && result.status === 'success') {
      // A PIECE OF HISTORY LOADED, more to come: due again at once (the
      // release below), so the history is loaded piece after piece rather
      // than one piece per scheduled slot. Only a scheduled job is picked by
      // the scheduler; a job run only by hand moves one piece per Run now.
      if (isPiece) catchingUp = true;
      await advanceCoverage(Job.query(), job.id, inputs.window.to, log);
    }

    if (!updated) {
      var reallyTook = Math.round((result.durationMs || 0) / 60000);
      // NOT error level. Nothing is broken: the work completed, and what this
      // says is that a setting is too tight. The error screen is for things
      // that need fixing now, and a warning that lands there is noise that
      // makes the real failures harder to see.
      log.important('Job ' + job.id + ' occurrence ' + occurrenceId + ' finished (' +
        result.status + ') AFTER it had already been timed out — it ran for ' +
        reallyTook + ' minutes. Raise this job\'s "give up after" above that.');

      await JobOccurrence.query()
        .patch({
          // Deliberately NOT the real status. The run was already declared
          // dead and its lock handed back, so something else may have started
          // in the meantime; calling this a clean success would be a claim
          // nothing checked.
          lateFinish: {
            status: result.status,
            durationMs: result.durationMs,
            ranForMinutes: reallyTook,
            finishedAt: endedAt,
            note: 'Completed after being timed out — the tolerance is lower than this job needs.'
          }
        })
        .where({ id: occurrenceId })
        .catch(function() {});
    }

    // 5. Tell whoever is waiting. AFTER the row is written, never before —
    // the receiver's first move is usually to read the occurrence back, and a
    // callback that outruns its own record shows a run that has not finished.
    //
    // NOT AWAITED INTO THE RESULT: the caller of executeJob is a scheduler
    // tick or a fire-and-forget HTTP handler, and neither should be held open
    // for a receiver's retry backoff. Awaited HERE though, inside the try, so
    // the `finally` below still releases the lock afterwards.
    // EVERY run is reported, not only one with a callbackUrl: the host's
    // onFinish hook hears about cron runs too (see lib/notify.js).
    //
    // ONCE. Only when THIS write set the final status: a run the reaper timed
    // out, or a shutdown marked interrupted, was already reported by whoever
    // wrote that — and a second report of a late finish would start whatever
    // follows this job a second time.
    if (updated) {
      var finished = await JobOccurrence.query().findById(occurrenceId);
      await reportFinished(finished, log);
    }

    return { occurrenceId: occurrenceId, status: result.status };

  } catch (err) {
    // runAction never throws, but this catches anything upstream (DB insert etc.)
    var errEndedAt = new Date().toISOString();
    var errPayload = { name: err.name || 'Error', message: err.message };
    if (err.stack) errPayload.stack = err.stack;
    var errRow = {
      id: occurrenceId,
      jobId: job.id,
      status: 'failed',
      startedAt: startedAt,
      endedAt: errEndedAt,
      error: errPayload,
      retryCount: 0,
      triggeredBy: { type: triggerCtx.type },
      callbackUrl: opts.callbackUrl || null,
      chain: opts.chain || null,
      // Null when the failure was working out the inputs themselves (a bad
      // incrementalMode), which is the honest record of a run that never had
      // a set to use.
      input: inputs
    };
    if (inserted) {
      await JobOccurrence.query().patch({ status: 'failed', endedAt: errEndedAt, error: errPayload })
        .where({ id: occurrenceId });
    } else {
      await JobOccurrence.query().insert(errRow);
    }
    log.error('Job ' + job.id + ' occurrence ' + occurrenceId + ' failed: ' + err.message);

    // A FAILURE IS REPORTED EXACTLY LIKE A SUCCESS. A chain that only advances
    // when nothing goes wrong is a chain that hangs the first time something
    // does — silently, with the step still showing "waiting".
    // Read back rather than rebuilt, so the report carries the row's tenant,
    // input and chain like every other one does.
    var failedRow = await JobOccurrence.query().findById(occurrenceId).catch(function() { return null; });
    await reportFinished(failedRow || Object.assign({}, errRow, mtOf(job)), log);

    return { occurrenceId: occurrenceId, status: 'failed' };

  } finally {
    // Release the lock, and bump nextRunAt for CRON RUNS ONLY.
    //
    // A manual trigger must not move the schedule. It used to: this ran for
    // every trigger type and recomputed from `now`, so a manual run that
    // CROSSED a slot ate it — triggered at 09:59, finished at 10:00:02,
    // nextRunAt jumped to 11:00 and the 10:00 scheduled run simply never
    // happened, with nothing recording that it had been skipped.
    //
    // The schedule is set by the schedule. Running a job by hand is a
    // statement about right now, not about when it fires next.
    //
    // From the schedule the job has NOW, not the one this run started with:
    // a schedule changed while the run was going (a workflow saved with a new
    // cron, an edit on the Jobs screen) already set its own nextRunAt, and
    // working it out from the old cron here put the old slot back.
    //
    // A run handed off and still out there keeps the lock: finishHandedOff()
    // (or the reaper) releases it. Its next slot was set when it was handed.
    if (!keepLocked) {
      var releasePatch = { running: false };
      if (job.schedule && triggerCtx.type === 'cron') {
        var nextAt = await nextRunFor(Job, job, log);
        if (nextAt) releasePatch.nextRunAt = nextAt;
      }
      if (catchingUp && job.schedule) releasePatch.nextRunAt = new Date().toISOString();
      try { await Job.query().patch(releasePatch).where({ id: job.id }); }
      catch (e) { log.error('Failed to release lock on job ' + job.id + ':', e); }
    }
    if (limitTimer) clearTimeout(limitTimer);
    _state.inFlight.delete(occurrenceId);
    _state.concurrent--;
  }
}

/**
 * The job's next slot from the schedule it has NOW, as an ISO instant, or null.
 * Not the one the run started with: a schedule changed while the run was going
 * (a workflow saved with a new cron, an edit on the Jobs screen) already set
 * its own nextRunAt, and working it out from the old cron put the old slot back.
 */
async function nextRunFor(Job, job, log) {
  var current = await Job.query().findById(job.id).catch(function() { return null; });
  var schedule = current ? current.schedule : job.schedule;
  var timezone = current ? current.timezone : job.timezone;
  if (!schedule) return null;
  try { return computeNextRun(schedule, null, timezone).toISOString(); }
  catch (e) { log.error('Invalid cron on job ' + job.id + ': ' + schedule); return null; }
}

/**
 * Move coveredTo forward to `to`. The one place it moves: a run that succeeded
 * (executeJobScoped) or work handed off that reported success (finishHandedOff).
 */
async function advanceCoverage(query, jobId, to, log) {
  await query.patch({ coveredTo: to }).where({ id: jobId }).catch(function(e) {
    // Loud, because the consequence is silent: the next run recomputes
    // `from` off a stale coveredTo and moves the same window again.
    // Duplicates under append, invisible under upsert.
    log.error('Job ' + jobId + ' ran successfully but its coveredTo could not be ' +
      'advanced to ' + to + ' — the next run will repeat this window: ' + e.message);
  });
}

/**
 * CLOSE A RUN THAT WAS HANDED OFF (migrations/0015): what it was handed to —
 * a workflow — reports how it ended.
 *
 *   result   { status: 'success' | 'failed', output?, error? }
 *
 * Success moves coveredTo to the end of the run's window (when the run was
 * allowed to: it used the window this layer computed), and a piece of history
 * makes a scheduled job due again at once — exactly what a run that finished
 * by itself does. Either way the lock is released and the run is reported
 * (onFinish, callbackUrl) like any other.
 *
 * A report for a run that is no longer waiting changes nothing: one the reaper
 * timed out gains `lateFinish` (how long the work really took), as a late
 * worker does. Read across tenants by id, then run in the run's own tenant.
 * Returns { closed, status }.
 */
async function finishHandedOff(models, occurrenceId, result) {
  var log = _state.logger || normalizeLogger();
  result = result || {};
  var occ = await models.JobOccurrence.unscopedQuery().findById(occurrenceId);
  if (!occ) return { closed: false, status: null };
  return runWithMt(mtOf(occ), async function() {
    var ok = result.status === 'success';
    var hand = occ.handOff || {};
    var now = new Date();
    var took = Math.max(0, now.getTime() - new Date(occ.startedAt).getTime());
    if (occ.status !== 'waiting') {
      if (occ.status === 'timedOut' && occ.handOff) {
        await models.JobOccurrence.unscopedQuery().patch({
          lateFinish: {
            status: ok ? 'success' : 'failed',
            durationMs: took,
            ranForMinutes: Math.round(took / 60000),
            finishedAt: now.toISOString(),
            note: 'Reported back after being timed out — the job\'s time limit is lower than the ' +
              (hand.by || 'work') + ' it starts needs.'
          }
        }).where({ id: occ.id }).catch(function() {});
      }
      return { closed: false, status: occ.status };
    }

    var patch = {
      status: ok ? 'success' : 'failed',
      endedAt: now.toISOString(),
      durationMs: took,
      output: Object.assign({}, occ.output || {}, { finished: result.output || null })
    };
    if (!ok) {
      patch.error = result.error || { name: 'HandOffFailed', message: 'Handed to a ' + (hand.by || 'step') +
        ', which did not finish successfully.' };
    }
    var updated = await models.JobOccurrence.unscopedQuery().patch(patch).where({ id: occ.id, status: 'waiting' });
    if (!updated) return { closed: false, status: 'closed elsewhere' };

    var window = occ.input && occ.input.window;
    if (ok && hand.advances && window && window.to) {
      await advanceCoverage(models.Job.unscopedQuery(), occ.jobId, window.to, log);
    }
    var job = await models.Job.unscopedQuery().findById(occ.jobId).catch(function() { return null; });
    var release = { running: false };
    if (ok && hand.advances && hand.piece && job && job.schedule) release.nextRunAt = now.toISOString();
    try { await models.Job.unscopedQuery().patch(release).where({ id: occ.jobId }); }
    catch (e) { log.error('Failed to release lock on job ' + occ.jobId + ':', e); }

    var finished = await models.JobOccurrence.unscopedQuery().findById(occ.id);
    await reportFinished(finished, log);
    return { closed: true, status: patch.status };
  });
}

async function recordSkipped(JobOccurrence, jobId, triggerCtx, reason, occurrenceId, callbackUrl, chain) {
  var now = new Date().toISOString();
  return JobOccurrence.query().insert({
    id: occurrenceId || generateId(),
    jobId: jobId,
    callbackUrl: callbackUrl || null,
    chain: chain || null,
    status: 'skipped',
    startedAt: now,
    endedAt: now,
    error: { message: reason },
    retryCount: 0,
    triggeredBy: { type: triggerCtx.type }
  });
}

// PREFER @xeplr/logs OVER console, because the difference is not cosmetic.
//
// console.error writes a line and stops. @xeplr/logs calls its host's
// `onError` sink for anything at error level or above, and that sink is what
// turns a failure into a ROW on the universal error screen — something you can
// list newest-first, count, and mark as dealt with. A job that times out, is
// interrupted or fails is exactly what that screen exists to show, so falling
// back to console means the one destination that matters never hears about it.
//
// Resolved lazily and optionally: @xeplr/logs is not a dependency of this
// package (it stays dependency-light), so an install without it still works —
// it just falls back to console, as before.
function normalizeLogger(logger) {
  if (logger && typeof logger.error === 'function') return logger;
  try {
    return require('@xeplr/logs').createLogger('jobs');
  } catch (e) {
    return {
      info:      function() { console.log.apply(console, arguments); },
      // 'important' is a real level in @xeplr/logs (3) and sits BELOW the
      // error sink's threshold — which is the whole point of using it for
      // warnings. The console fallback has no such notion, so it maps to
      // console.log rather than console.error.
      important: function() { console.log.apply(console, arguments); },
      error:     function() { console.error.apply(console, arguments); },
      critical:  function() { console.error.apply(console, arguments); }
    };
  }
}

// mtOf is exported for the scheduler's reaper, which has to re-establish a
// job's tenant context before handing it to a host callback — the same
// obligation executeJob discharges before running an action. One definition,
// because two would drift the moment a fifth level is added.
/**
 * Close out whatever this process is running, on the way down.
 *
 * BEST EFFORT, and that is the honest description. SIGTERM is catchable, so a
 * planned restart — a deploy, a scale-down, Ctrl-C — can say what happened
 * instead of leaving rows that look exactly like a crash. SIGKILL and an OOM
 * kill cannot be caught at all, and neither can the machine losing power. Those
 * still fall to the reaper, which is why this replaces nothing.
 *
 * Marks 'interrupted' rather than 'failed' or 'timedOut', because we know
 * precisely what happened and the other two would each be a lie: `failed` says
 * the action reported an error (it did not), `timedOut` says nobody came back
 * (somebody did — us, to say we were stopping).
 *
 * The lock is released too, so the job is runnable the moment the process
 * comes back up rather than waiting out a tolerance for a worker that
 * deliberately went away.
 */
async function shutdownInFlight(models, options) {
  options = options || {};
  var log = _state.logger || normalizeLogger(null);
  var entries = Array.from(_state.inFlight.entries());
  if (!entries.length) return { closed: 0 };

  // A deploy is a planned stop, not a fault — nothing here needs fixing, so
  // it must not reach the error screen. Logged at 'important' so it is still
  // findable when working out why a job did not finish last night.
  log.important('xeplr-jobs: shutting down with ' + entries.length + ' job(s) in flight — marking interrupted.');
  // Stop the work itself first: a query left running in the database outlives
  // this process and holds its CPU and connection for nobody.
  entries.forEach(function(e) { stopRun(e[0], 'shutdown'); });
  var endedAt = new Date().toISOString();
  var closed = 0;

  for (var i = 0; i < entries.length; i++) {
    var occurrenceId = entries[i][0];
    var info = entries[i][1];
    try {
      // Conditional, same as the normal finish path: if the reaper already
      // called this one timedOut, that verdict stands.
      var n = await models.JobOccurrence.unscopedQuery()
        .patch({
          status: 'interrupted',
          endedAt: endedAt,
          durationMs: Date.now() - new Date(info.startedAt).getTime(),
          error: {
            name: 'Interrupted',
            message: 'The process running this job was asked to stop (restart or deploy) before the job finished.'
          }
        })
        .where({ id: occurrenceId, status: 'running' });
      if (n) closed++;

      await models.Job.unscopedQuery().patch({ running: false }).where({ id: info.jobId });

      // The third terminal path, and it must report like the other two. A
      // deploy during a twenty-minute movement is the COMMONEST way a waiting
      // step gets stranded — far commoner than a SIGKILL — and it is the one
      // case where the process still has a moment to say so.
      //
      // Best-effort by nature: this runs inside the shutdown window, so a slow
      // receiver may not be answered before the process goes. The reaper is
      // the backstop — the occurrence is already written either way.
      if (n) {
        var stopped = await models.JobOccurrence.unscopedQuery().findById(occurrenceId);
        if (stopped) await reportFinished(stopped, log);
      }
    } catch (err) {
      log.error('xeplr-jobs: could not mark occurrence ' + occurrenceId + ' interrupted:', err);
    }
  }

  _state.inFlight.clear();
  return { closed: closed };
}

// mergeInputs is exported for its own sake: it is pure — two objects in, one
// out — so the override rule can be tested, and read, without a database.
module.exports = { executeJob, finishHandedOff, initExecutorState, currentConcurrency, maxConcurrency, mtOf, shutdownInFlight, mergeInputs, stopRun, buildWindow, pieceEnd, DEFAULT_TIMEOUT_MINUTES };

/**
 * The call handed to @xeplr/actions, built once and reused for every attempt.
 *
 * `system` is deliberately the same on a retry as on the first try — the
 * occurrenceId in particular. An action that writes progress against it (see
 * moveRunAction) should be appending to the same run, not opening a second
 * one, because from the outside this is still one due slot being worked.
 */
/**
 * WHICH RUN THIS IS — job, occurrence, when it started, what started it, and
 * the slot a cron run is for. One place, read by the action's `system` and by
 * the `{run.*}` bindings (lib/runContract.js), so the two never disagree.
 */
function runFacts(job, occurrenceId, startedAt, triggerCtx) {
  return {
    jobId: job.id,
    occurrenceId: occurrenceId,
    startedAt: startedAt,
    triggeredBy: { type: triggerCtx.type },
    // THE SLOT A CRON RUN IS FOR — the nextRunAt it was picked at, as an
    // instant. Not startedAt: a run picked a few seconds late, or after the
    // process was down, is still the 09:00 run, and an action working out
    // "the month before" from it must get the same answer either way. Null
    // for a run started by hand or by a trigger, which is for "now".
    dueAt: triggerCtx.type === 'cron' && job.nextRunAt ? new Date(job.nextRunAt).toISOString() : null
  };
}

function buildActionCall(job, occurrenceId, startedAt, triggerCtx, resolvedInputs, onProgress, signal) {
  var facts = runFacts(job, occurrenceId, startedAt, triggerCtx);
  return {
    name: job.actionName,
    // RESOLVED inputs — the job's own merged with this trigger's overrides
    // (see mergeInputs), then connection ids exchanged for credentials by
    // resolveInputs. NO fallback to job.inputs: resolveInputs always returns
    // an object, and a fallback that fired would silently run the job's saved
    // window instead of the one the caller asked for — the failure mode where
    // a movement looks like it worked and moved the wrong rows.
    input: resolvedInputs || {},
    system: {
      jobId: facts.jobId,
      occurrenceId: facts.occurrenceId,
      startedAt: facts.startedAt,
      triggeredBy: facts.triggeredBy,
      dueAt: facts.dueAt,
      // OPTIONAL FOR THE ACTION, always present from here. db-move forwards
      // this straight to the uploader's own onProgress and every other action
      // is free to ignore it — an action that never calls it simply reports
      // nothing, exactly as before.
      //
      // Shared across retries along with the rest of `system`: a retry is the
      // same due slot being attempted again, so its progress belongs on the
      // same occurrence rather than opening a second set of numbers.
      onProgress: onProgress || null,
      // THE STOP SIGNAL. Aborted at the run's time limit, on a Stop and at
      // shutdown; an action passes it to its driver so the cancel reaches
      // the database (@xeplr/actions: `src.fetchStream({ signal })`).
      signal: signal || null
    }
  };
}
