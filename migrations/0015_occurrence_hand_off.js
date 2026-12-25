// A RUN HANDED TO SOMETHING THAT FINISHES LATER — a workflow, most of all.
//
// A job whose action starts a workflow used to end the moment the workflow
// STARTED, so its window counted as covered before any row was moved, and a
// workflow that then failed left that period skipped for good.
//
// Now the action may hand the run off (`system.handOff()`): the occurrence
// waits (status 'waiting'), the job stays locked, and the run is closed when
// whatever it was handed to reports back (`finishHandedOff()`): coveredTo moves
// only then, and only on success. No report within the job's time limit: the
// reaper times it out, like a run whose worker died.
//
//   handOff   { by, at, advances, piece } — who has it, since when, and what
//             finishing it may do to the job (move coveredTo; a piece of
//             history makes the job due again at once). Null for every
//             other run.
exports.up = function (knex) {
  return knex.schema.alterTable('jobOccurrences', function (table) {
    table.jsonb('handOff');
  });
};

exports.down = function (knex) {
  return knex.schema.alterTable('jobOccurrences', function (table) {
    table.dropColumn('handOff');
  });
};
