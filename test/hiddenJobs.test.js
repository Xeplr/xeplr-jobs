// HIDDEN JOBS (migrations/0013) on a real Postgres, through the real router:
// keepSchedule makes one in the caller's company and switches it on and off
// (`active`); the scheduler runs it like any job; every list, run history,
// "running now" and route leaves it out for anyone but Super Admin, as if it
// were not there; Super Admin sees it and may run it now, and nobody changes
// it from a route — what keeps it does.
//
// The signed-in person is set the way the host's sign-in gate sets it
// (req.user with roles); tenancy by @xeplr/db's mtMiddleware, as in a host.
//
// Needs JOBS_TEST_PG = '{"host":"localhost","port":5432,"user":"…","password":"…"}'.
var test = require('node:test');
var assert = require('node:assert/strict');
var path = require('path');

var PG = process.env.JOBS_TEST_PG ? JSON.parse(process.env.JOBS_TEST_PG) : null;
var skip = PG ? false : 'set JOBS_TEST_PG to run against Postgres';

var { runWithMt } = require('@xeplr/db');
var jobs = require('..');
var DB = 'xeplr_jobs_hidden_test_' + Date.now();
var A = { mtId1: 'coH', mtId2: 'wsH' };
var conn, server, base;
var ran = [];

function as(roles) {
  return { 'content-type': 'application/json', 'x-company-id': A.mtId1, 'x-workspace-id': A.mtId2, 'x-test-roles': roles || '' };
}
var PERSON = as('CompanyAdmin');
var SUPER = as('Super Admin');

async function call(method, p, body, headers) {
  var r = await fetch(base + p, { method: method, headers: headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(function() { return {}; }) };
}
function ids(r) { return ((r.body && r.body.dataArray) || []).map(function(x) { return x.id; }); }

test.before(async function() {
  if (skip) return;
  jobs.registerAction({ name: 'hidden-echo', inputSchema: [{ name: 'kind', type: 'string' }], execute: async function(ctx) { ran.push(ctx.input); return { ok: true }; } });
  conn = await jobs.init({
    database: DB, connection: PG, defaultActions: false,
    mts: { l1: { name: 'companyId', header: 'x-company-id' }, l2: { name: 'workspaceId', header: 'x-workspace-id' } }
  });
  await conn.migrate.latest({ directory: path.join(__dirname, '..', 'migrations') });
  var express = require('express');
  var { mtMiddleware } = require('@xeplr/db');
  var app = express();
  app.use(express.json());
  app.use(function(req, res, next) {
    req.user = { id: 'u1', roles: String(req.headers['x-test-roles'] || '').split(',').filter(Boolean) };
    next();
  });
  app.use(mtMiddleware());
  app.use(jobs.router({ auth: function(req, res, next) { next(); } }));
  server = app.listen(0);
  base = 'http://127.0.0.1:' + server.address().port;
});

test.after(async function() {
  if (skip) return;
  jobs.stopScheduler();
  if (server) await new Promise(function(r) { server.close(r); });
  await conn.destroy();
  var admin = require('knex')({ client: 'pg', connection: Object.assign({ database: 'postgres' }, PG) });
  await admin.raw('DROP DATABASE IF EXISTS "' + DB + '" WITH (FORCE)');
  await admin.destroy();
});

test('keepSchedule: a hidden job in the caller\'s company, switched on and off by its owner', { skip: skip }, async function() {
  var job = await runWithMt(A, function() {
    return jobs.keepSchedule('syncSales', { name: 'Shopify sync · Sales', actionName: 'hidden-echo', inputs: { kind: 'sales' },
      cron: '0 6 * * *', timezone: 'Asia/Kolkata', hidden: true, active: false });
  });
  assert.equal(job.hidden, true);
  assert.equal(job.status, 'pause', 'made switched off');
  assert.equal(job.mtId1, 'coH');
  job = await runWithMt(A, function() {
    return jobs.keepSchedule('syncSales', { name: 'Shopify sync · Sales', actionName: 'hidden-echo', inputs: { kind: 'sales' },
      cron: '0 18 * * *', timezone: 'Asia/Kolkata', hidden: true, active: true });
  });
  assert.equal(job.status, 'ready', 'switched on');
  assert.equal(job.schedule, '0 18 * * *', 'the owner\'s one time, rewritten');
  job = await runWithMt(A, function() {
    return jobs.keepSchedule('syncSales', { name: 'Shopify sync · Sales', actionName: 'hidden-echo', inputs: { kind: 'sales' }, cron: '0 18 * * *', timezone: 'Asia/Kolkata' });
  });
  assert.equal(job.status, 'ready', 'no `active`: the status is left as it is');
  assert.equal(job.hidden, true, 'no `hidden`: still hidden');
  await runWithMt(A, function() { return jobs.keepSchedule('plain', { name: 'Plain', actionName: 'hidden-echo', cron: '0 7 * * *' }); });
});

test('everyone but Super Admin: not on any list, and a route about it answers "not found"', { skip: skip }, async function() {
  var mine = await call('GET', '/jobs?limit=100', undefined, PERSON);
  assert.deepEqual(ids(mine), ['plain']);
  assert.equal((await call('GET', '/jobs/syncSales', undefined, PERSON)).status, 404);
  assert.equal((await call('GET', '/jobs/syncSales/occurrences', undefined, PERSON)).status, 404);
  assert.equal((await call('POST', '/jobs/syncSales/trigger', {}, PERSON)).status, 404);
  assert.equal((await call('POST', '/jobs/syncSales/pause', {}, PERSON)).status, 404);
  assert.equal((await call('POST', '/jobs/delete', { ids: ['syncSales'] }, PERSON)).status, 404);
  var saved = await call('POST', '/jobs/save', [{ id: 'syncSales', name: 'mine now', actionName: 'hidden-echo' }], PERSON);
  assert.equal(saved.status, 404);
  var made = await call('POST', '/jobs/save', [{ name: 'Sneaky', actionName: 'hidden-echo', hidden: true }], PERSON);
  assert.equal(made.status, 403, 'no save makes a hidden job');
  assert.match(made.body.message, /kept by what made it/);
  var batch = await call('POST', '/jobs/run', { jobIds: ['syncSales'] }, PERSON);
  assert.deepEqual(batch.body.dataArray[0], { triggered: 0, missing: ['syncSales'] });
});

test('Super Admin: sees it and may run it now; nobody changes it from a route', { skip: skip }, async function() {
  assert.deepEqual(ids(await call('GET', '/jobs?limit=100', undefined, SUPER)).sort(), ['plain', 'syncSales']);
  assert.equal((await call('GET', '/jobs/syncSales', undefined, SUPER)).body.dataArray[0].hidden, true);
  var paused = await call('POST', '/jobs/syncSales/pause', {}, SUPER);
  assert.equal(paused.status, 403);
  assert.match(paused.body.message, /kept by what made it/);
  var run = await call('POST', '/jobs/syncSales/trigger', {}, SUPER);
  assert.equal(run.status, 200);
  var occ = run.body.dataArray[0].occurrenceId;
  var until = Date.now() + 8000;
  while (!ran.length && Date.now() < until) await new Promise(function(r) { setTimeout(r, 50); });
  assert.equal(ran[0].kind, 'sales', 'it ran like any job');
  // Its run: in Super Admin's history only.
  var superRuns = await call('GET', '/job-occurrences?limit=100', undefined, SUPER);
  assert.ok(ids(superRuns).indexOf(occ) !== -1);
  assert.equal(ids(await call('GET', '/job-occurrences?limit=100', undefined, PERSON)).indexOf(occ), -1);
  assert.equal((await call('GET', '/job-occurrences/' + occ, undefined, PERSON)).status, 404);
  assert.equal((await call('GET', '/jobs/syncSales/occurrences', undefined, SUPER)).body.dataArray.length, 1);
});
