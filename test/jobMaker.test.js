// WHO A JOB RUNS AS is its maker (recordCreatedBy), so the maker is the
// signed-in user who saved it — never what the body says — and the job's
// company is the request's. Real Postgres, the real jobs router behind
// @xeplr/db's mtMiddleware; checks read the table back with plain knex.
//
// Needs JOBS_TEST_PG = '{"host":"localhost","port":5432,"user":"…","password":"…"}'.
// A scratch database is created and dropped.
var test = require('node:test');
var assert = require('node:assert/strict');
var path = require('node:path');

var PG = process.env.JOBS_TEST_PG ? JSON.parse(process.env.JOBS_TEST_PG) : null;
var skip = PG ? false : 'set JOBS_TEST_PG to run against Postgres';

var jobs = require('..');
var DB = 'xeplr_jobs_maker_test_' + Date.now();
var conn, server, base;

function post(url, body, headers) {
  return fetch(base + url, {
    method: 'POST',
    headers: Object.assign({ 'content-type': 'application/json' }, headers),
    body: JSON.stringify(body)
  }).then(async function(r) { return { status: r.status, body: await r.json() }; });
}

var ALICE = { 'x-company-id': 'compA', 'x-test-user': 'alice' };

test.before(async function() {
  if (skip) return;
  jobs.registerAction({ name: 'maker-echo', execute: async function() { return {}; } });
  conn = await jobs.init({
    database: DB, connection: PG, defaultActions: false,
    mts: { l1: { name: 'companyId', header: 'x-company-id' } }
  });
  await conn.migrate.latest({ directory: path.join(__dirname, '..', 'migrations') });
  var express = require('express');
  var { mtMiddleware } = require('@xeplr/db');
  var app = express();
  app.use(express.json());
  app.use(function(req, res, next) { req.user = { id: req.headers['x-test-user'] }; next(); });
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

test('a saved job is its signed-in maker\'s, whatever the body names', { skip: skip }, async function() {
  var r = await post('/jobs/save', [{ name: 'Export', actionName: 'maker-echo', status: 'ready',
    recordCreatedBy: 'the-company-admin', mtId1: '*' }], ALICE);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  var id = r.body.updatedIds[0];
  var row = await conn('jobs').where({ id: id }).first();
  assert.equal(row.recordCreatedBy, 'alice');
  assert.equal(row.mtId1, 'compA');
});

test('a save cannot hand an existing job to someone else, or move it', { skip: skip }, async function() {
  var r = await post('/jobs/save', [{ name: 'Mine', actionName: 'maker-echo', status: 'ready' }], ALICE);
  var id = r.body.updatedIds[0];
  var p = await post('/jobs/save', [{ id: id, name: 'Still mine', recordCreatedBy: 'the-company-admin', mtId1: 'compB' }],
    { 'x-company-id': 'compA', 'x-test-user': 'bob' });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  var row = await conn('jobs').where({ id: id }).first();
  assert.equal(row.name, 'Still mine');
  assert.equal(row.recordCreatedBy, 'alice');
  assert.equal(row.mtId1, 'compA');
});

test('a job made by code with no request keeps the maker it was given', { skip: skip }, async function() {
  var { Job } = jobs.boundModels();
  var db = require('@xeplr/db');
  var made = await db.runWithMt({ mtId1: 'compA' }, async function() {
    return Job.query().insert({ id: 'jcode1', name: 'Owned', actionName: 'maker-echo', status: 'ready', recordCreatedBy: 'owner1' });
  });
  assert.equal(made.id, 'jcode1');
  var row = await conn('jobs').where({ id: 'jcode1' }).first();
  assert.equal(row.recordCreatedBy, 'owner1');
});
