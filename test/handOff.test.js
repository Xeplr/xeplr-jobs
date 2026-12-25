// A run handed off (migrations/0015): the action starts work that finishes
// later — a workflow — and calls system.handOff(); the run waits, the job
// stays locked, and finishHandedOff() closes it when that work reports. Only a
// reported success moves coveredTo. No report within the time limit: the
// reaper times it out. Needs JOBS_TEST_PG (a scratch database is created and
// dropped).
var test = require('node:test');
var assert = require('node:assert/strict');
var path = require('node:path');

var PG = process.env.JOBS_TEST_PG ? JSON.parse(process.env.JOBS_TEST_PG) : null;
var skip = PG ? false : 'set JOBS_TEST_PG to run against Postgres';

var jobs = require('..');
var DB = 'xeplr_jobs_handoff_' + Date.now();
var finished = [];
var conn;

// What the action does, per tag: 'later' hands off and returns; 'now' hands
// off and the work reports before the action returns (a workflow that ends at
// once); 'fail' hands off, then fails before starting anything.
var mode = {};
var windows = {};

function waitFor(predicate, ms) {
  var until = Date.now() + (ms || 15000);
  return new Promise(function(resolve, reject) {
    (async function poll() {
      var hit = await predicate();
      if (hit) return resolve(hit);
      if (Date.now() > until) return reject(new Error('timed out waiting'));
      setTimeout(poll, 25);
    })();
  });
}

function reportsFor(occurrenceId) {
  return finished.filter(function(f) { return f.output.occurrenceId === occurrenceId; });
}

async function saveJob(row) {
  var { Job } = jobs.boundModels();
  return Job.query().insert(Object.assign({
    id: 'j' + Math.random().toString(36).slice(2, 12), status: 'ready', actionName: 'hand-record'
  }, row));
}

async function occurrence(id) { return jobs.boundModels().JobOccurrence.query().findById(id); }
async function jobRow(id) { return jobs.boundModels().Job.query().findById(id); }

// A triggered run whose action handed off: back once the row says waiting.
async function handedRun(job) {
  var started = await jobs.trigger(job.id, {});
  await waitFor(async function() { var o = await occurrence(started.occurrenceId); return o && o.status === 'waiting' && o.output; });
  return started.occurrenceId;
}

test.before(async function() {
  if (skip) return;
  jobs.registerAction({
    name: 'hand-record',
    inputSchema: [{ name: 'window', type: 'object' }, { name: 'tag', type: 'string' }],
    execute: async function(ctx) {
      var tag = ctx.input.tag;
      (windows[tag] = windows[tag] || []).push(Object.assign({}, ctx.input.window));
      await ctx.system.handOff({ by: 'workflow' });
      await ctx.system.handOff({ by: 'workflow' }); // a second call changes nothing
      if (mode[tag] === 'fail') throw new Error('the workflow could not be started');
      if (mode[tag] === 'now') {
        await jobs.finishHandedOff(ctx.system.occurrenceId, { status: 'success', output: { runId: 'r-now' } });
      }
      return { runId: 'r-' + tag };
    }
  });
  conn = await jobs.init({
    database: DB,
    connection: PG,
    defaultActions: false,
    onFinish: async function(report) { finished.push(report); }
  });
  await conn.migrate.latest({ directory: path.join(__dirname, '..', 'migrations') });
});

test.after(async function() {
  if (skip) return;
  jobs.stopScheduler();
  await conn.destroy();
  var admin = require('knex')({ client: 'pg', connection: Object.assign({ database: 'postgres' }, PG) });
  await admin.raw('DROP DATABASE IF EXISTS "' + DB + '" WITH (FORCE)');
  await admin.destroy();
});

test('handed off: the run waits, the job stays locked, and a reported success moves coveredTo', { skip: skip }, async function() {
  mode.ok = 'later';
  var job = await saveJob({ name: 'Hand ok', inputs: { tag: 'ok' }, incrementalMode: 'period', historyFrom: '2026-01-01T00:00:00.000Z' });
  var occId = await handedRun(job);

  var waiting = await occurrence(occId);
  assert.equal(waiting.handOff.by, 'workflow');
  assert.equal(waiting.handOff.advances, true);
  assert.deepEqual(waiting.output, { runId: 'r-ok' }, 'which workflow run has it');
  var locked = await jobRow(job.id);
  assert.equal(locked.running, true, 'locked while the workflow runs');
  assert.equal(locked.coveredTo, null, 'nothing counted as loaded yet');
  assert.equal(reportsFor(occId).length, 0, 'not reported until it finishes');

  await assert.rejects(jobs.trigger(job.id, {}), { code: 'BUSY' }, 'the next run does not load the same period beside it');

  assert.deepEqual(await jobs.finishHandedOff(occId, { status: 'success', output: { rows: 12 } }), { closed: true, status: 'success' });
  var done = await occurrence(occId);
  assert.equal(done.status, 'success');
  assert.deepEqual(done.output, { runId: 'r-ok', finished: { rows: 12 } });
  var released = await jobRow(job.id);
  assert.equal(released.running, false);
  assert.equal(new Date(released.coveredTo).toISOString(), windows.ok[0].to);
  assert.equal(reportsFor(occId).length, 1, 'reported once');
  assert.equal(reportsFor(occId)[0].status, 'success');

  assert.deepEqual(await jobs.finishHandedOff(occId, { status: 'success' }), { closed: false, status: 'success' },
    'a second report changes nothing');
  assert.deepEqual(await jobs.finishHandedOff('nosuchrun', { status: 'success' }), { closed: false, status: null });
});

test('a reported failure leaves coveredTo where it was: the next run loads the same period again', { skip: skip }, async function() {
  mode.bad = 'later';
  var job = await saveJob({ name: 'Hand bad', inputs: { tag: 'bad' }, incrementalMode: 'period', historyFrom: '2026-02-01T00:00:00.000Z' });
  var occId = await handedRun(job);
  assert.deepEqual(await jobs.finishHandedOff(occId, { status: 'failed', error: { message: 'step 3 failed' } }), { closed: true, status: 'failed' });
  var done = await occurrence(occId);
  assert.equal(done.status, 'failed');
  assert.equal(done.error.message, 'step 3 failed');
  var after = await jobRow(job.id);
  assert.equal(after.running, false);
  assert.equal(after.coveredTo, null);
  assert.equal(reportsFor(occId)[0].status, 'failed');

  var occ2 = await handedRun(job);
  assert.equal(windows.bad[1].from, windows.bad[0].from, 'the same start again');
  await jobs.finishHandedOff(occ2, {});
  assert.equal((await occurrence(occ2)).error.name, 'HandOffFailed', 'a report without a status is not a success');
});

test('work that reports before the action returns: closed once, not overwritten', { skip: skip }, async function() {
  mode.now = 'now';
  var job = await saveJob({ name: 'Hand now', inputs: { tag: 'now' }, incrementalMode: 'period', historyFrom: '2026-03-01T00:00:00.000Z' });
  var started = await jobs.trigger(job.id, {});
  await waitFor(function() { return reportsFor(started.occurrenceId)[0]; });
  await waitFor(async function() { return !(await jobRow(job.id)).running; });
  var done = await occurrence(started.occurrenceId);
  assert.equal(done.status, 'success');
  assert.deepEqual(done.output.finished, { runId: 'r-now' });
  assert.equal(new Date((await jobRow(job.id)).coveredTo).toISOString(), windows.now[0].to);
  await new Promise(function(r) { setTimeout(r, 200); });
  assert.equal(reportsFor(started.occurrenceId).length, 1, 'one report');
  assert.equal((await occurrence(started.occurrenceId)).status, 'success');
});

test('handed off, then failed before starting anything: closed as a failure at once', { skip: skip }, async function() {
  mode.fail = 'fail';
  var job = await saveJob({ name: 'Hand fail', inputs: { tag: 'fail' }, incrementalMode: 'period', historyFrom: '2026-04-01T00:00:00.000Z' });
  var started = await jobs.trigger(job.id, {});
  var report = await waitFor(function() { return reportsFor(started.occurrenceId)[0]; });
  assert.equal(report.status, 'failed');
  await waitFor(async function() { return !(await jobRow(job.id)).running; });
  assert.equal((await jobRow(job.id)).coveredTo, null);
  assert.match((await occurrence(started.occurrenceId)).error.message, /could not be started/);
});

test('no report within the time limit: timed out, lock released; a late report only annotates it', { skip: skip }, async function() {
  mode.slow = 'later';
  var job = await saveJob({ name: 'Hand slow', inputs: { tag: 'slow' }, incrementalMode: 'period', historyFrom: '2026-05-01T00:00:00.000Z', timeoutMinutes: 1 });
  var occId = await handedRun(job);
  await jobs.boundModels().JobOccurrence.query().patch({ startedAt: new Date(Date.now() - 5 * 60000).toISOString() }).where({ id: occId });
  jobs.startScheduler({ intervalMs: 100 });
  try {
    await waitFor(async function() { return (await occurrence(occId)).status === 'timedOut'; });
  } finally { jobs.stopScheduler(); }
  var timedOut = await occurrence(occId);
  assert.match(timedOut.error.message, /Handed to a workflow that had not reported back/);
  await waitFor(async function() { return !(await jobRow(job.id)).running; });
  assert.equal(reportsFor(occId)[0].output.status, 'timedOut');

  assert.deepEqual(await jobs.finishHandedOff(occId, { status: 'success' }), { closed: false, status: 'timedOut' });
  var late = await occurrence(occId);
  assert.equal(late.status, 'timedOut', 'the verdict stands');
  assert.equal(late.lateFinish.status, 'success');
  assert.equal((await jobRow(job.id)).coveredTo, null, 'a written-off run moves nothing');
});

test('a scheduled run handed off gets its next slot at once; a piece of history makes it due again when it reports', { skip: skip }, async function() {
  mode.cron = 'later';
  var job = await saveJob({
    name: 'Hand cron', inputs: { tag: 'cron' }, schedule: '0 3 * * *', nextRunAt: new Date(Date.now() - 1000).toISOString(),
    incrementalMode: 'period', historyFrom: '2026-06-01T00:00:00.000Z', pieceSize: 'month'
  });
  jobs.startScheduler({ intervalMs: 100 });
  var occ;
  try {
    occ = await waitFor(async function() {
      return jobs.boundModels().JobOccurrence.query().where({ jobId: job.id, status: 'waiting' }).first();
    });
  } finally { jobs.stopScheduler(); }
  await waitFor(async function() { return (await occurrence(occ.id)).output; });
  var waiting = await jobRow(job.id);
  assert.ok(new Date(waiting.nextRunAt) > new Date(), 'its next 03:00, so it is not due the moment it is released');
  assert.equal(occ.handOff.piece, true);
  await jobs.finishHandedOff(occ.id, { status: 'success' });
  var after = await jobRow(job.id);
  assert.equal(new Date(after.coveredTo).toISOString(), '2026-07-01T00:00:00.000Z', 'one month covered');
  assert.ok(new Date(after.nextRunAt) <= new Date(), 'still catching up: due again at once');
});

test('keepSchedule: a kept job can be incremental "since the last successful run"', { skip: skip }, async function() {
  var spec = { name: 'Workflow: daily', actionName: 'hand-record', inputs: { tag: 'kept' }, cron: '0 4 * * *' };
  var made = await jobs.keepSchedule('kept-incremental', Object.assign({ incremental: 'period' }, spec));
  assert.equal(made.incrementalMode, 'period');
  var same = await jobs.keepSchedule('kept-incremental', spec);
  assert.equal(same.incrementalMode, 'period', 'left out: kept');
  var off = await jobs.keepSchedule('kept-incremental', Object.assign({ incremental: null }, spec));
  assert.equal(off.incrementalMode, null);
  await assert.rejects(jobs.keepSchedule('kept-incremental', Object.assign({ incremental: 'watermark' }, spec)), /"period" or not at all/);
  var plain = await jobs.keepSchedule('kept-plain', spec);
  assert.equal(plain.incrementalMode, null);
});
