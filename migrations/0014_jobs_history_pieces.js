// LOAD HISTORY IN PIECES — for a 'period' job over a big source.
//
// A first run covers everything up to now in ONE run; on a source of 100
// million rows that run outlives its time limit, is stopped, and — because
// coveredTo only moves on success — the next run tries the same everything
// again, for ever.
//
//   historyFrom  where the history starts (an instant). The first run's
//                `from` when nothing is covered yet; without it a first run
//                has no lower edge and cannot be cut.
//   pieceSize    'hour' | 'day' | 'week' | 'month'. A run's window is cut to
//                one piece (from → from + piece, never past now); after a
//                piece succeeds a scheduled job is due again at once, so the
//                history is loaded piece after piece, each its own run with
//                its own time limit, and then the job carries on as usual.
//
// Both null = as before. 'period' only: a 'watermark' run starts from the
// target, which this layer cannot cut.
exports.up = function (knex) {
  return knex.schema.alterTable('jobs', function (table) {
    table.string('historyFrom', 40);
    table.string('pieceSize', 10);
  });
};

exports.down = function (knex) {
  return knex.schema.alterTable('jobs', function (table) {
    table.dropColumn('historyFrom');
    table.dropColumn('pieceSize');
  });
};
