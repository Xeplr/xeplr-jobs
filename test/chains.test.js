// What a chain needs from jobs, on a real Postgres: every run that ends is
// reported to the host's onFinish hook — cron runs, failures and refusals too —
// with the period it ran for and whatever was carried with it; and a trigger
// may fill only `window` plus the inputs the job itself accepts.
//
// Needs JOBS_TEST_PG = '{"host":"localhost","port":5432,"user":"…","password":"…"}'.
// A scratch database is created and dropped.
var test = require('node:test');
var assert = require('node:assert/strict');
var http = require('node:http');
var path = require('node:path');

var PG = process.env.JOBS_TEST_PG ? JSON.parse(process.env.JOBS_TEST_PG) : null;
var skip = PG ? false : 'set JOBS_TEST_PG to run against Postgres';

var jobs = require('..');
var DB = 'xeplr_jobs_test_' + Date.now();
var finished = [];
var conn;

function waitFor(predicate, ms) {
  var until = Date.now() + (ms || 5000);
  return new Promise(function(resolve, reject) {
    (function poll() {
      var hit = predicate();
      if (hit) return resolve(hit);
      if (Date.now() > until) return reject(new Error('timed out waiting'));
      setTimeout(poll, 25);
    })();
  });
}

function reportFor(occurrenceId) {
  return waitFor(function() {
    return finished.find(function(f) { return f.output.occurrenceId === occurrenceId; });
  });
}

async function saveJob(row) {
  var { Job } = jobs.boundModels();
  return Job.query().insert(Object.assign({ id: 'j' + Math.random().toString(36).slice(2, 12), status: 'ready' }, row));
}

test.before(async function() {
  if (skip) return;
  jobs.registerAction({
    name: 'chain-echo',
    inputSchema: [{ name: 'window', type: 'object' }, { name: 'region', type: 'string' }],
    execute: async function(ctx) { return { region: ctx.input.region || null }; }
  });
  jobs.registerAction({
    name: 'chain-fail',
    execute: async function() { throw new Error('the source table is gone'); }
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

test('a triggered run reports its window, its chain and its own output', { skip: skip }, async function() {
  var job = await saveJob({ name: 'Load', actionName: 'chain-echo', inputs: { region: 'north' }, acceptsInputs: ['region'] });
  var window = { from: '2026-09-01T00:00:00.000Z', to: '2026-10-01T00:00:00.000Z' };
  var started = await jobs.trigger(job.id, {
    inputs: { window: window, region: 'south' },
    chain: { carry: { batch: 7 }, path: ['jA'] }
  });
  assert.equal(started.status, 'running');

  var report = await reportFor(started.occurrenceId);
  assert.equal(report.status, 'success');
  assert.deepEqual(report.output.window, window);
  assert.deepEqual(report.output.chain, { carry: { batch: 7 }, path: ['jA'] });
  assert.deepEqual(report.output.output, { region: 'south' }, 'the accepted input reached the action');
  assert.equal(report.occurrence.jobId, job.id);
});

test('a trigger may fill only window and what the job accepts', { skip: skip }, async function() {
  var job = await saveJob({ name: 'Strict', actionName: 'chain-echo', inputs: {} });
  await assert.rejects(jobs.trigger(job.id, { inputs: { region: 'x' } }), function(err) {
    assert.equal(err.code, 'INPUTS_REFUSED');
    assert.match(err.message, /region — only window/);
    return true;
  });
  await assert.rejects(jobs.trigger('no-such-job', {}), { code: 'NOT_FOUND' });
});

test('a job cannot accept its connection from another job', { skip: skip }, async function() {
  await assert.rejects(
    saveJob({ name: 'Bad', actionName: 'chain-echo', acceptsInputs: ['region', 'sourceConnectionInfoId'] }),
    /"sourceConnectionInfoId" cannot be accepted from another job/);
  var job = await saveJob({ name: 'Sneaky', actionName: 'chain-echo', inputs: {} });
  // Written past the model's check, straight into the table: the trigger still refuses it.
  await conn('jobs').where({ id: job.id }).update({ acceptsInputs: JSON.stringify(['connectionInfoId']) });
  await assert.rejects(jobs.trigger(job.id, { inputs: { connectionInfoId: 'c2' } }), { code: 'INPUTS_REFUSED' });
});

test('a failed run is reported as failed, with its error and its chain', { skip: skip }, async function() {
  var job = await saveJob({ name: 'Breaks', actionName: 'chain-fail', inputs: {} });
  var started = await jobs.trigger(job.id, { chain: { carry: { k: 1 } } });
  var report = await reportFor(started.occurrenceId);
  assert.equal(report.status, 'failed');
  assert.match(report.error.message, /source table is gone/);
  assert.deepEqual(report.output.chain, { carry: { k: 1 } });
});

test('a busy job refuses at once', { skip: skip }, async function() {
  var job = await saveJob({ name: 'Busy', actionName: 'chain-echo', inputs: {}, running: true });
  await assert.rejects(jobs.trigger(job.id, {}), { code: 'BUSY' });
});

test('a cron run, with nobody waiting on it, still reaches onFinish', { skip: skip }, async function() {
  var job = await saveJob({
    name: 'Nightly', actionName: 'chain-echo', inputs: { window: { column: 'postedAt' } },
    schedule: '0 3 * * *', nextRunAt: new Date(Date.now() - 60000).toISOString(), incrementalMode: 'period'
  });
  jobs.startScheduler({ intervalMs: 100 });
  var report = await waitFor(function() {
    return finished.find(function(f) { return f.output.jobId === job.id; });
  });
  jobs.stopScheduler();
  assert.equal(report.status, 'success');
  assert.equal(report.occurrence.callbackUrl, null);
  assert.equal(report.output.window.column, 'postedAt', 'the authored window fields survive');
  assert.ok(report.output.window.to, 'the computed period is reported');
});

test('the callback URL receives the same window and chain', { skip: skip }, async function() {
  var received;
  var server = http.createServer(function(req, res) {
    var data = '';
    req.on('data', function(c) { data += c; });
    req.on('end', function() { received = JSON.parse(data); res.end('{}'); });
  });
  await new Promise(function(r) { server.listen(0, r); });
  try {
    var job = await saveJob({ name: 'Called back', actionName: 'chain-echo', inputs: {} });
    var window = { from: '2026-01-01T00:00:00.000Z', to: '2026-02-01T00:00:00.000Z' };
    await jobs.trigger(job.id, {
      inputs: { window: window },
      chain: { carry: { x: 'y' } },
      callbackUrl: 'http://127.0.0.1:' + server.address().port + '/done'
    });
    await waitFor(function() { return received; });
    assert.equal(received.status, 'success');
    assert.deepEqual(received.output.window, window);
    assert.deepEqual(received.output.chain, { carry: { x: 'y' } });
  } finally {
    await new Promise(function(r) { server.close(r); });
  }
});

test('a run that fails before its action (a bad incremental mode) is reported too', { skip: skip }, async function() {
  var job = await saveJob({ name: 'Misconfigured', actionName: 'chain-echo', inputs: {} });
  // Written past the model's enum, as a row from an older or newer version could be.
  await conn('jobs').where({ id: job.id }).update({ incrementalMode: 'sometimes' });
  var started = await jobs.trigger(job.id, { chain: { carry: { k: 2 } } });
  var report = await reportFor(started.occurrenceId);
  assert.equal(report.status, 'failed');
  assert.match(report.error.message, /unknown incrementalMode "sometimes"/);
  assert.deepEqual(report.output.chain, { carry: { k: 2 } });
});

test('watermark: the action is told to continue from what is loaded, with the re-read days', { skip: skip }, async function() {
  var job = await saveJob({ name: 'Continue', actionName: 'chain-echo', inputs: { window: { column: 'postedAt' } },
    incrementalMode: 'watermark', reloadDays: 7 });
  var report = await reportFor((await jobs.trigger(job.id, {})).occurrenceId);
  assert.equal(report.status, 'success');
  assert.deepEqual(report.output.window, { column: 'postedAt', start: 'highest', reloadDays: 7 });
  var after = await conn('jobs').where({ id: job.id }).first();
  assert.equal(after.coveredTo, null, 'a watermark run never moves coveredTo');
});

test('watermark: a range from outside wins, and is moved exactly', { skip: skip }, async function() {
  var job = await saveJob({ name: 'Asked', actionName: 'chain-echo', inputs: { window: { column: 'postedAt' } },
    incrementalMode: 'watermark', reloadDays: 3 });
  var range = { from: '2026-10-01T00:00:00.000Z', to: '2026-10-16T00:00:00.000Z' };
  var report = await reportFor((await jobs.trigger(job.id, { inputs: { window: range } })).occurrenceId);
  assert.deepEqual(report.output.window, Object.assign({ column: 'postedAt' }, range));
});

test('period: a successful run moves coveredTo to its end', { skip: skip }, async function() {
  var job = await saveJob({ name: 'Since last', actionName: 'chain-echo', inputs: {}, incrementalMode: 'period' });
  var report = await reportFor((await jobs.trigger(job.id, {})).occurrenceId);
  assert.equal(report.output.window.from, null, 'never run: from the start');
  var after = await conn('jobs').where({ id: job.id }).first();
  assert.equal(new Date(after.coveredTo).toISOString(), new Date(report.output.window.to).toISOString());
});

test('reloadDays must be a whole number of days, at least 1', { skip: skip }, async function() {
  await assert.rejects(saveJob({ name: 'Zero', actionName: 'chain-echo', incrementalMode: 'watermark', reloadDays: 0 }));
});

test('a run the reaper times out is reported, though its worker never came back', { skip: skip }, async function() {
  var { JobOccurrence } = jobs.boundModels();
  var job = await saveJob({ name: 'Vanished', actionName: 'chain-echo', inputs: {}, running: true, timeoutMinutes: 1 });
  var occ = await JobOccurrence.query().insert({
    id: 'o' + Math.random().toString(36).slice(2, 12), jobId: job.id, status: 'running', retryCount: 0,
    startedAt: new Date(Date.now() - 5 * 60000).toISOString(), triggeredBy: { type: 'manual' },
    input: { window: { from: 'a', to: 'b' } }, chain: { carry: { lost: true } }
  });
  jobs.startScheduler({ intervalMs: 100 });
  var report = await reportFor(occ.id);
  jobs.stopScheduler();
  assert.equal(report.status, 'failed');
  assert.equal(report.output.status, 'timedOut');
  assert.deepEqual(report.output.window, { from: 'a', to: 'b' });
  assert.deepEqual(report.output.chain, { carry: { lost: true } });
});

test('a run stopped by a shutdown is reported as interrupted', { skip: skip }, async function() {
  var release;
  jobs.registerAction({ name: 'chain-slow', execute: function() { return new Promise(function(r) { release = r; }); } });
  var job = await saveJob({ name: 'Slow', actionName: 'chain-slow', inputs: {} });
  var started = await jobs.trigger(job.id, { chain: { carry: { s: 1 } } });
  await waitFor(function() { return release; });
  await require('../lib/execute').shutdownInFlight(jobs.boundModels());
  var report = await reportFor(started.occurrenceId);
  assert.equal(report.status, 'failed');
  assert.equal(report.output.status, 'interrupted');
  assert.deepEqual(report.output.chain, { carry: { s: 1 } });

  // The worker comes back late: recorded as lateFinish, and NOT reported a
  // second time — a second report would start the next job twice.
  release({});
  var { Job, JobOccurrence } = jobs.boundModels();
  var until = Date.now() + 3000;
  var row;
  while (Date.now() < until) {
    row = await JobOccurrence.query().findById(started.occurrenceId);
    if (row.lateFinish) break;
    await new Promise(function(r) { setTimeout(r, 50); });
  }
  assert.ok(row.lateFinish, 'the late finish is recorded');
  assert.equal(row.status, 'interrupted');
  assert.equal(finished.filter(function(f) { return f.output.occurrenceId === started.occurrenceId; }).length, 1, 'reported once');
  assert.equal((await Job.query().findById(job.id)).running, false);
});

test('acceptsInputs is checked as a list of plain names', function() {
  var problems = require('../lib/trigger').acceptsInputsProblems;
  assert.deepEqual(problems(null), []);
  assert.deepEqual(problems(['region']), []);
  assert.match(problems('region')[0], /must be a list/);
  assert.match(problems(['', 3])[0], /blank or non-text/);
  assert.match(problems(['dbConnection'])[0], /cannot be accepted/);
});

test('{window.from} / {window.to} in any input get the run\'s dates', { skip: skip }, async function() {
  var seen;
  jobs.registerAction({ name: 'chain-params', inputSchema: [{ name: 'params', type: 'array' }, { name: 'window', type: 'object' }],
    execute: async function(ctx) { seen = ctx.input; return {}; } });
  var job = await saveJob({ name: 'Proc', actionName: 'chain-params', inputs: { params: [
    { name: 'startDate', value: '{window.from}' }, { name: 'endDate', value: '{window.to}' }, { name: 'note', value: 'up to {window.to}' }, { name: 'region', value: 'north' }
  ] } });
  var window = { from: '2026-09-01T00:00:00.000Z', to: '2026-10-01T00:00:00.000Z' };
  var started = await jobs.trigger(job.id, { inputs: { window: window } });
  await reportFor(started.occurrenceId);
  assert.deepEqual(seen.params, [
    { name: 'startDate', value: window.from }, { name: 'endDate', value: window.to },
    { name: 'note', value: 'up to ' + window.to }, { name: 'region', value: 'north' }
  ]);
  assert.equal(seen.window, undefined, 'a job that binds the window is not also handed it as its window input');
  var { JobOccurrence } = jobs.boundModels();
  var occ = await JobOccurrence.query().findById(started.occurrenceId);
  assert.equal(occ.input.params[0].value, window.from, 'the record shows the dates the run used');

  // No window at all: the bound parameters are passed empty, not as text.
  var bare = await jobs.trigger(job.id, {});
  await reportFor(bare.occurrenceId);
  assert.equal(seen.params[0].value, null);
  assert.equal(seen.params[2].value, 'up to ');
});

test('a window from outside fills the dates of the job\'s own window, keeping its setup', { skip: skip }, async function() {
  var seen;
  jobs.registerAction({ name: 'chain-proc-window', inputSchema: [{ name: 'window', type: 'object' }],
    execute: async function(ctx) { seen = ctx.input.window; return {}; } });
  var job = await saveJob({ name: 'Old-style proc', actionName: 'chain-proc-window', inputs: { window: { fromParam: 'startDate', toParam: 'endDate' } } });
  var started = await jobs.trigger(job.id, { inputs: { window: { from: 'a', to: 'b' } } });
  await reportFor(started.occurrenceId);
  assert.deepEqual(seen, { fromParam: 'startDate', toParam: 'endDate', from: 'a', to: 'b' });
});

test('the job before\'s given and used ranges bind too', { skip: skip }, async function() {
  var seen;
  jobs.registerAction({ name: 'chain-prev', inputSchema: [{ name: 'params', type: 'array' }],
    execute: async function(ctx) { seen = ctx.input.params; return {}; } });
  var job = await saveJob({ name: 'After a load', actionName: 'chain-prev', inputs: { params: [
    '{previous.given.from}', '{previous.given.to}', '{previous.used.from}', '{previous.used.to}', '{window.from}'
  ] } });
  var started = await jobs.trigger(job.id, {
    inputs: { window: { from: 'w1', to: 'w2' } },
    chain: { previous: { given: { from: 'g1', to: 'g2' }, used: { column: 'postedAt', from: 'u1', to: null } } }
  });
  await reportFor(started.occurrenceId);
  assert.deepEqual(seen, ['g1', 'g2', 'u1', null, 'w1']);
});

test('the run contract names this run\'s window and the job before\'s two ranges', function() {
  var c = require('../lib/runContract');
  assert.deepEqual(c.CONTRACT.map(function(f) { return f.key; }), ['window.from', 'window.to',
    'previous.given.from', 'previous.given.to', 'previous.used.from', 'previous.used.to',
    'run.dueAt', 'run.startedAt', 'run.jobId', 'run.jobName', 'run.occurrenceId', 'run.triggeredBy']);
  assert.ok(c.CONTRACT.every(function(f) { return f.group && f.label; }));
  assert.deepEqual(c.bindRunValues(['{window.from}', 7, null, '{window.other}'], { from: 1 }), [1, 7, null, '{window.other}']);
});

test('{run.*} binds which run this is; a period binding is still told apart', function() {
  var c = require('../lib/runContract');
  var run = { dueAt: '2026-12-25T03:30:00.000Z', startedAt: '2026-12-25T03:30:04.000Z', jobName: 'Nightly' };
  assert.deepEqual(c.bindRunValues(['{run.dueAt}', 'Run of {run.jobName}', '{run.jobId}'], { window: null, run: run }),
    ['2026-12-25T03:30:00.000Z', 'Run of Nightly', null]);
  assert.equal(c.usesWindowBinding({ params: ['{run.dueAt}'] }), false, 'a run binding places no period');
  assert.equal(c.usesWindowBinding({ params: ['{run.dueAt}', '{window.from}'] }), true);
  assert.equal(c.usesWindowBinding('{previous.used.to}'), true);
  assert.equal(c.usesWindowBinding('{window.other} {run.dueAt}'), false, 'only the contract\'s own names');
});

test('a run started by hand binds itself: due = started, manual, its ids and name', { skip: skip }, async function() {
  var seen;
  jobs.registerAction({ name: 'run-facts', inputSchema: [{ name: 'params', type: 'array' }, { name: 'window', type: 'object' }],
    execute: async function(ctx) { seen = { params: ctx.input.params, window: ctx.input.window, system: ctx.system }; return {}; } });
  var job = await saveJob({ name: 'Stock snapshot', actionName: 'run-facts', incrementalMode: 'period',
    inputs: { window: { column: 'at' }, params: ['{run.dueAt}', '{run.startedAt}', '{run.jobId}', '{run.jobName}',
      '{run.occurrenceId}', '{run.triggeredBy}', 'taken {run.dueAt}'] } });
  var started = await jobs.trigger(job.id, {});
  await reportFor(started.occurrenceId);
  var p = seen.params;
  assert.equal(p[0], p[1], 'a run started by hand is for the time it started');
  assert.equal(p[1], seen.system.startedAt, 'the same start the action gets in system');
  assert.deepEqual(p.slice(2, 6), [job.id, 'Stock snapshot', started.occurrenceId, 'manual']);
  assert.equal(p[6], 'taken ' + p[0]);
  assert.equal(seen.window.column, 'at', 'binding only {run.*} still hands over the window');
  assert.ok(seen.window.to);
});

test('a cron run binds the slot it is for, not the moment it was picked', { skip: skip }, async function() {
  var seen;
  jobs.registerAction({ name: 'run-slot', inputSchema: [{ name: 'params', type: 'array' }],
    execute: async function(ctx) { seen = { params: ctx.input.params, system: ctx.system }; return {}; } });
  var slot = new Date(Date.now() - 60000);
  slot.setUTCMilliseconds(0);
  var job = await saveJob({ name: 'Hourly', actionName: 'run-slot', schedule: '0 * * * *', nextRunAt: slot.toISOString(),
    inputs: { params: ['{run.dueAt}', '{run.startedAt}', '{run.triggeredBy}'] } });
  jobs.startScheduler({ intervalMs: 100 });
  await waitFor(function() { return finished.find(function(f) { return f.output.jobId === job.id; }); });
  jobs.stopScheduler();
  assert.equal(seen.params[0], slot.toISOString());
  assert.equal(seen.params[0], seen.system.dueAt);
  assert.notEqual(seen.params[1], seen.params[0], 'it started after its slot');
  assert.equal(seen.params[2], 'cron');
});
