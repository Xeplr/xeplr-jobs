var { CronExpressionParser } = require('cron-parser');

// Next scheduled run after `from` (default: now), read in `timezone` — a job's
// own (jobs.timezone, migrations/0011) — or the server's when it is blank.
// "0 9 * * 1" in Asia/Kolkata is 9:00 in Kolkata, wherever the server is.
// Throws on an invalid expression or an unknown zone. cron-parser 5
// (CronExpressionParser.parse; 4's parseExpression is gone — GHSA-r9w7-75q6-r884).
function computeNextRun(cronExpr, from, timezone) {
  var opts = {};
  if (from) opts.currentDate = from;
  if (timezone) opts.tz = timezone;
  var interval = CronExpressionParser.parse(cronExpr, opts);
  return interval.next().toDate();
}

// A misspelt zone parses, then fails at the first next(): checked here too,
// so it is refused when the job is saved, not when it is due.
function isValidCron(cronExpr, timezone) {
  try {
    if (timezone) new Intl.DateTimeFormat('en-GB', { timeZone: String(timezone) });
    CronExpressionParser.parse(cronExpr, timezone ? { tz: timezone } : undefined);
    return true;
  } catch (_) { return false; }
}

module.exports = { computeNextRun, isValidCron };
