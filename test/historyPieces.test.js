// Loading a big history in pieces (migrations/0014): a 'period' job with a
// start (historyFrom) and a piece size runs one piece at a time, each its own
// run, back to back, then carries on as usual. A failed piece is tried again,
// never skipped. The window maths runs without a database; the runs need
// JOBS_TEST_PG = '{"host":"localhost","port":5432,"user":"…","password":"…"}'
// (a scratch database is created and dropped).
var test = require('node:test');
var assert = require('node:assert/strict');
var path = require('node:path');

var { buildWindow, pieceEnd } = require('../lib/execute');

var PG = process.env.JOBS_TEST_PG ? JSON.parse(process.env.JOBS_TEST_PG) : null;
var skip = PG ? false : 'set JOBS_TEST_PG to run against Postgres';

test('a piece ends an hour, a day, a week or a calendar month later', function() {
  assert.equal(pieceEnd('2026-01-31T00:00:00.000Z', 'hour', 'j'), '2026-01-31T01:00:00.000Z');
  assert.equal(pieceEnd('2026-01-31T00:00:00.000Z', 'day', 'j'), '2026-02-01T00:00:00.000Z');
  assert.equal(pieceEnd('2026-01-01', 'week', 'j'), '2026-01-08T00:00:00.000Z');
  assert.equal(pieceEnd('2026-03-01T00:00:00.000Z', 'month', 'j'), '2026-04-01T00:00:00.000Z');
  assert.throws(function() { pieceEnd('2026-01-01', 'year', 'j'); }, /unknown pieceSize "year"/);
  assert.throws(function() { pieceEnd('soon', 'day', 'j'); }, /not a date/);
});

test('the window: from the history\'s start, one piece at a time, then up to now', function() {
  var now = '2026-12-25T10:00:00.000Z';
  var base = { id: 'j', incrementalMode: 'period', inputs: { window: { column: 'createdAt' } } };
  assert.deepEqual(buildWindow(Object.assign({}, base, { historyFrom: '2026-12-20T00:00:00.000Z', pieceSize: 'day' }), now),
    { column: 'createdAt', from: '2026-12-20T00:00:00.000Z', to: '2026-12-21T00:00:00.000Z', piece: true });
  assert.deepEqual(buildWindow(Object.assign({}, base, { historyFrom: '2026-12-20T00:00:00.000Z', coveredTo: '2026-12-25T00:00:00.000Z', pieceSize: 'day' }), now),
    { column: 'createdAt', from: '2026-12-25T00:00:00.000Z', to: now }, 'the last piece stops at now and is no piece');
  assert.deepEqual(buildWindow(Object.assign({}, base, { historyFrom: '2026-12-20T00:00:00.000Z' }), now),
    { column: 'createdAt', from: '2026-12-20T00:00:00.000Z', to: now }, 'a start without pieces: one run from the start');
  assert.deepEqual(buildWindow(Object.assign({}, base, { historyFrom: '2026-01-01T00:00:00.000Z', coveredTo: '2026-12-24T00:00:00.000Z' }), now).from,
    '2026-12-24T00:00:00.000Z', 'what is covered wins over the start');
  assert.throws(function() { buildWindow(Object.assign({}, base, { pieceSize: 'day' }), now); }, /no start/);
  assert.equal(buildWindow({ id: 'j', incrementalMode: 'watermark', historyFrom: '2026-01-01', pieceSize: 'day' }, now).start, 'highest',
    'a watermark run is not cut: it starts from the target');
});

var jobs = require('..');
var DB = 'xeplr_jobs_pieces_' + Date.now();
var finished = [];
var conn;

function waitFor(predicate, ms) {
  var until = Date.now() + (ms || 15000);
  return new Promise(function(resolve, reject) {
    (function poll() {
      var hit = predicate();
      if (hit) return resolve(hit);
      if (Date.now() > until) return reject(new Error('timed out waiting'));
      setTimeout(poll, 25);
    })();
  });
}

async function saveJob(row) {
  var { Job } = jobs.boundModels();
  return Job.query().insert(Object.assign({ id: 'j' + Math.random().toString(36).slice(2, 12), status: 'ready' }, row));
}

function daysAgo(n) {
  var d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString();
}

var windows = {};
var failOnce = {};

test.before(async function() {
  if (skip) return;
  jobs.registerAction({
    name: 'piece-record',
    inputSchema: [{ name: 'window', type: 'object' }, { name: 'tag', type: 'string' }],
    execute: async function(ctx) {
      var tag = ctx.input.tag;
      (windows[tag] = windows[tag] || []).push(Object.assign({}, ctx.input.window));
      if (failOnce[tag] && windows[tag].length === failOnce[tag]) throw new Error('the source went away');
      return {};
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

test('a scheduled job loads its history piece after piece, then is due on its schedule again', { skip: skip }, async function() {
  var job = await saveJob({
    name: 'History', actionName: 'piece-record', inputs: { tag: 'h', window: { column: 'createdAt' } },
    schedule: '0 3 * * *', nextRunAt: new Date(Date.now() - 1000).toISOString(),
    incrementalMode: 'period', historyFrom: daysAgo(4), pieceSize: 'day'
  });
  jobs.startScheduler({ intervalMs: 100 });
  try {
    await waitFor(function() { return finished.filter(function(f) { return f.output.jobId === job.id; }).length >= 5; });
  } finally { jobs.stopScheduler(); }
  var w = windows.h;
  assert.equal(w.length, 5, 'four whole days, then today up to now');
  for (var i = 0; i < 4; i++) {
    assert.deepEqual([w[i].from, w[i].to], [daysAgo(4 - i), daysAgo(3 - i)], 'piece ' + (i + 1));
  }
  assert.equal(w[4].from, daysAgo(0));
  assert.ok(w[4].to > daysAgo(0), 'the last run goes up to now');
  assert.ok(w.every(function(x) { return x.column === 'createdAt' && !('piece' in x); }), 'the action sees its own window, no bookkeeping');
  var { Job } = jobs.boundModels();
  // The finish report comes just BEFORE the lock is released and the next
  // run written: wait for the release, not for the report.
  var after;
  var until = Date.now() + 5000;
  do {
    after = await Job.query().findById(job.id);
    if (!after.running) break;
    await new Promise(function(r) { setTimeout(r, 25); });
  } while (Date.now() < until);
  assert.equal(after.running, false, 'released');
  assert.equal(new Date(after.coveredTo).toISOString(), w[4].to);
  assert.ok(new Date(after.nextRunAt) > new Date(), 'caught up: due at its next 03:00, not at once');
});

test('a failed piece is tried again, never skipped', { skip: skip }, async function() {
  failOnce.f = 2;
  var job = await saveJob({
    name: 'Flaky history', actionName: 'piece-record', inputs: { tag: 'f' },
    incrementalMode: 'period', historyFrom: daysAgo(3), pieceSize: 'day'
  });
  async function runNow() {
    var started = await jobs.trigger(job.id, {});
    return waitFor(function() { return finished.find(function(f) { return f.output.occurrenceId === started.occurrenceId; }); });
  }
  assert.equal((await runNow()).status, 'success');
  assert.equal((await runNow()).status, 'failed');
  assert.equal((await runNow()).status, 'success');
  var w = windows.f;
  assert.deepEqual([w[1].from, w[1].to], [daysAgo(2), daysAgo(1)], 'the piece that failed');
  assert.deepEqual([w[2].from, w[2].to], [w[1].from, w[1].to], 'the same piece again');
  var { Job } = jobs.boundModels();
  assert.equal((await Job.query().findById(job.id)).nextRunAt, null, 'a job with no schedule is never made due: one piece per Run now');
});

test('a job in pieces with no start fails, saying what is missing', { skip: skip }, async function() {
  var job = await saveJob({ name: 'No start', actionName: 'piece-record', inputs: { tag: 'n' }, incrementalMode: 'period', pieceSize: 'day' });
  var started = await jobs.trigger(job.id, {});
  var report = await waitFor(function() { return finished.find(function(f) { return f.output.occurrenceId === started.occurrenceId; }); });
  assert.equal(report.status, 'failed');
  assert.match(JSON.stringify(report.output.error || report.occurrence.error || {}), /Load history from/);
  assert.equal(windows.n, undefined, 'the action never ran');
});
