// A job run nobody waits for does not keep its query running in the database
// (workspace rule "No query runs that nobody needs"). Each run's signal reaches
// the action in `system.signal`; it is aborted at the run's time limit, on a
// Stop, and at shutdown — and the proof is pg_stat_activity, not our promise.
//
// Needs JOBS_TEST_PG = '{"host":"localhost","port":5432,"user":"…","password":"…"}'.
// A scratch database is created and dropped.
var test = require('node:test');
var assert = require('node:assert/strict');
var path = require('node:path');
var Knex = require('knex');

var PG = process.env.JOBS_TEST_PG ? JSON.parse(process.env.JOBS_TEST_PG) : null;
var skip = PG ? false : 'set JOBS_TEST_PG to run against Postgres';

var jobs = require('..');
var executor = require('../lib/execute');
var DB = 'xeplr_jobs_stop_test_' + Date.now();
var conn, admin, work;

function wait(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }

async function until(fn, ms) {
  var end = Date.now() + ms;
  while (Date.now() < end) {
    var hit = await fn();
    if (hit) return hit;
    await wait(50);
  }
  return null;
}

// Statements still active in Postgres carrying this tag.
async function running(tag) {
  var r = await admin.raw(
    "select pid from pg_stat_activity where state = 'active' and query like ? and pid <> pg_backend_pid()",
    ['%' + tag + '%']);
  return r.rows.length;
}

async function occurrence(id) {
  var { JobOccurrence } = jobs.boundModels();
  return JobOccurrence.unscopedQuery().findById(id);
}

async function saveJob(row) {
  var { Job } = jobs.boundModels();
  return Job.query().insert(Object.assign({ id: 'j' + Math.random().toString(36).slice(2, 12), status: 'ready' }, row));
}

// Start a sleeping job and wait until its query is really in Postgres.
async function startSleeping(tag, jobRow) {
  var job = await saveJob(Object.assign({ name: tag, actionName: 'pg-sleep', inputs: { tag: tag } }, jobRow));
  var started = await jobs.trigger(job.id, {});
  assert.ok(await until(function() { return running(tag); }, 5000), 'the query should be running in Postgres');
  return started.occurrenceId;
}

test.before(async function() {
  if (skip) return;
  admin = Knex({ client: 'pg', connection: Object.assign({}, PG, { database: 'postgres' }), pool: { min: 0, max: 2 } });
  // The action does what a real driver does with the signal: it runs its
  // statement on a held connection and, when the signal aborts, cancels THAT
  // backend through knex (pg_cancel_backend).
  work = Knex({ client: 'pg', connection: Object.assign({}, PG, { database: 'postgres' }), pool: { min: 0, max: 4 } });
  jobs.registerAction({
    name: 'pg-sleep',
    inputSchema: [{ name: 'tag', type: 'string' }],
    execute: async function(ctx) {
      var signal = ctx.system.signal;
      assert.ok(signal, 'the run hands its action a signal');
      var c = await work.client.acquireConnection();
      var cancel = function() { work.client.cancelQuery(c).catch(function() {}); };
      signal.addEventListener('abort', cancel);
      try {
        await c.query("select pg_sleep(30) /* " + ctx.input.tag + " */");
        return { slept: true };
      } finally {
        signal.removeEventListener('abort', cancel);
        await work.client.releaseConnection(c);
      }
    }
  });
  conn = await jobs.init({
    database: DB,
    connection: PG,
    defaultActions: false,
    // 1.2 seconds — the limit for a job that sets none of its own.
    timeoutMinutes: 0.02
  });
  await conn.migrate.latest({ directory: path.join(__dirname, '..', 'migrations') });
});

test.after(async function() {
  if (skip) return;
  await conn.destroy();
  await work.destroy();
  await admin.raw('DROP DATABASE IF EXISTS "' + DB + '" WITH (FORCE)');
  await admin.destroy();
});

test('a run past its time limit is gone from pg_stat_activity and ends timedOut', { skip: skip }, async function() {
  var tag = 'jobs_limit_' + Date.now();
  var started = Date.now();
  var id = await startSleeping(tag);
  assert.ok(await until(async function() { return (await running(tag)) === 0; }, 5000),
    'the query is still running in Postgres after the time limit');
  assert.ok(Date.now() - started < 10000, 'stopped at the limit, not after pg_sleep(30)');
  var occ = await until(async function() { var o = await occurrence(id); return o.status !== 'running' && o; }, 5000);
  assert.equal(occ.status, 'timedOut');
  assert.equal(occ.error.name, 'TimedOut');
  assert.equal(occ.retryCount, 0);
});

test('a Stop cancels the query in Postgres and ends the run interrupted', { skip: skip }, async function() {
  var tag = 'jobs_stop_' + Date.now();
  var id = await startSleeping(tag, { timeoutMinutes: 5, retryLimit: 2 });
  assert.equal(jobs.stop(id), true);
  assert.equal(jobs.stop(id), false, 'a second Stop has nothing left to stop');
  assert.ok(await until(async function() { return (await running(tag)) === 0; }, 5000),
    'the query is still running in Postgres after Stop');
  var occ = await until(async function() { var o = await occurrence(id); return o.status !== 'running' && o; }, 5000);
  assert.equal(occ.status, 'interrupted');
  assert.equal(occ.error.name, 'Stopped');
  assert.equal(occ.retryCount, 0, 'a stopped run is not retried');
});

test('a Stop for a run this process does not have says so', { skip: skip }, function() {
  assert.equal(jobs.stop('no-such-occurrence'), false);
});

test('shutting down cancels in-flight queries in Postgres', { skip: skip }, async function() {
  var tag = 'jobs_shutdown_' + Date.now();
  var id = await startSleeping(tag, { timeoutMinutes: 5 });
  var r = await executor.shutdownInFlight(jobs.boundModels());
  assert.equal(r.closed, 1);
  assert.ok(await until(async function() { return (await running(tag)) === 0; }, 5000),
    'the query is still running in Postgres after shutdown');
  assert.equal((await occurrence(id)).status, 'interrupted');
});
