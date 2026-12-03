// What the jobs router serves, by group — for the app that mounts it.
//
// The app mounts `router()` and this list together (@xeplr/base-apis 3.3:
// `routes: { '': { router: jobs.router(cfg), catalog: jobs.catalog } }`), and
// base-apis registers each route with the app's auth, with the app's prefix in
// front. Auth adds the rows it lacks, mapped to Super Admin only; the app
// grants these groups to its roles (its migrations-auth/, or the Access
// Matrix).
//
// Every route lib/jobRouter.js serves is here, and nothing else:
// test/catalog.test.js lists the real router and fails when they differ.
//
//   jobs:view    see jobs, their runs, the actions offered
//   jobs:create  add, edit, delete a job
//   jobs:run     run a job now
//   jobs:manage  pause or resume a schedule; edit or delete a run's record
module.exports = {
  source: '@xeplr/jobs',
  groups: ['jobs:view', 'jobs:create', 'jobs:run', 'jobs:manage'],
  routes: [
    { method: 'GET',  path: '/jobs',                    group: 'jobs:view' },
    { method: 'GET',  path: '/jobs/:id',                group: 'jobs:view' },
    { method: 'GET',  path: '/jobs/:id/occurrences',    group: 'jobs:view' },
    { method: 'GET',  path: '/jobs/active',             group: 'jobs:view' },
    { method: 'GET',  path: '/jobs/run-contract',       group: 'jobs:view' },
    { method: 'GET',  path: '/job-occurrences',         group: 'jobs:view' },
    { method: 'GET',  path: '/job-occurrences/:id',     group: 'jobs:view' },
    { method: 'GET',  path: '/actions',                 group: 'jobs:view' },
    { method: 'POST', path: '/jobs/save',               group: 'jobs:create' },
    { method: 'POST', path: '/jobs/delete',             group: 'jobs:create' },
    { method: 'POST', path: '/jobs/:id/trigger',        group: 'jobs:run' },
    { method: 'POST', path: '/jobs/run',                group: 'jobs:run' },
    { method: 'POST', path: '/jobs/:id/pause',          group: 'jobs:manage' },
    { method: 'POST', path: '/jobs/:id/resume',         group: 'jobs:manage' },
    // genericRoute's writes on run records: an admin's, never a Creator's.
    { method: 'POST', path: '/job-occurrences/save',    group: 'jobs:manage' },
    { method: 'POST', path: '/job-occurrences/delete',  group: 'jobs:manage' }
  ],
  menus: [
    { name: 'Jobs',     group: 'jobs:view' },
    { name: 'Job Runs', group: 'jobs:view' }
  ]
};
