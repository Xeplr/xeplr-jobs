// A JOB ANOTHER PART OF THE APP KEEPS, seen by Super Admin only.
//
// A Shopify or Meta Ads sync in BI's Move data keeps a job per kind of data
// (keepSchedule(..., { hidden: true })), in the company that made the sync.
// The people of that company change the sync, never its jobs: one time for
// every table, ticks that switch each job on and off. So the jobs are left
// off every Jobs list, run history and "running now" for everyone but Super
// Admin, and no route changes them (lib/jobRouter.js `hiddenGuard`).
//
// Unlike `system` (0012), a hidden job belongs to one company and runs in it.
exports.up = function (knex) {
  return knex.schema.alterTable('jobs', function (table) {
    table.boolean('hidden').notNullable().defaultTo(false);
  });
};

exports.down = function (knex) {
  return knex.schema.alterTable('jobs', function (table) {
    table.dropColumn('hidden');
  });
};
