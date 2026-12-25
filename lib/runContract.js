// WHAT EVERY RUN OF A JOB RECEIVES — a fixed contract.
//
// A run covers a period: its WINDOW, a start and an end. It comes from the
// job's own schedule ("since the last successful run", incrementalMode
// 'period') or from whoever started it — above all the job before it in a
// chain, which hands over the period it ran for.
//
// A run started by the job before it also receives THAT job's two ranges,
// fixed by what every job reports when it ends:
//
//   previous.given  the range the job before was given (its own window)
//   previous.used   the range it actually covered, as its action reported it
//                   (an incremental movement that started from the copy's
//                   highest value is given none, and reports where it read)
//
// Any of these may be absent; then the values are simply empty.
//
// And every run receives ITSELF — which job, which run, and when:
//
//   run.dueAt        the slot a scheduled run is for (09:00 even when it was
//                    picked a few seconds late); a run started by hand or by a
//                    trigger is for "now", so its start time
//   run.startedAt    when this run actually started
//   run.jobId / run.jobName / run.occurrenceId / run.triggeredBy
//
// The same values the action gets in `system` (lib/execute.js runFacts), so an
// input and an action's code never disagree about which run this is.
//
// Because the shape is fixed, a job's inputs BIND to it instead of asking for
// JSON: a procedure parameter whose value is `{window.from}` gets the start of
// this run's window. The form offers exactly these as choices
// (GET /jobs/run-contract), so nobody types a binding by hand.
//
// Only these names bind, nothing else: an input is the job author's text, and
// a general template language over the run would be a way to reach things a
// job has no business reading.

var CONTRACT = [
  { key: 'window.from', group: 'This run', label: 'Start of the window',
    description: 'Where the period this run covers begins (included).' },
  { key: 'window.to', group: 'This run', label: 'End of the window',
    description: 'Where it ends (not included) — the next period starts exactly here.' },
  { key: 'previous.given.from', group: 'The job before', label: 'Given range: start',
    description: 'The start of the range the job before was given.' },
  { key: 'previous.given.to', group: 'The job before', label: 'Given range: end',
    description: 'The end of the range the job before was given.' },
  { key: 'previous.used.from', group: 'The job before', label: 'Used range: start',
    description: 'Where the job before actually started reading.' },
  { key: 'previous.used.to', group: 'The job before', label: 'Used range: end',
    description: 'Where it actually stopped (empty when it read to the end).' },
  { key: 'run.dueAt', group: 'This job\'s run', label: 'Time it is for',
    description: 'The time slot a scheduled run is for (09:00 even if it started a little late); for a run started by hand, when it started.' },
  { key: 'run.startedAt', group: 'This job\'s run', label: 'Time it started',
    description: 'When this run actually started.' },
  { key: 'run.jobId', group: 'This job\'s run', label: 'Job id',
    description: 'The id of the job being run.' },
  { key: 'run.jobName', group: 'This job\'s run', label: 'Job name',
    description: 'The name of the job being run.' },
  { key: 'run.occurrenceId', group: 'This job\'s run', label: 'Run id',
    description: 'The id of this run, as listed in the job\'s runs.' },
  { key: 'run.triggeredBy', group: 'This job\'s run', label: 'Started by',
    description: 'What started it: cron (its schedule), manual (Run now), or another trigger.' }
];

var KEYS = CONTRACT.map(function(c) { return c.key; });
var NAME = '(' + KEYS.map(function(k) { return k.replace(/\./g, '\\.'); }).join('|') + ')';
var TOKEN = new RegExp('\\{\\s*' + NAME + '\\s*\\}', 'g');
var WHOLE = new RegExp('^\\{\\s*' + NAME + '\\s*\\}$');
// The bindings that place a PERIOD. A job binding only `{run.*}` has not said
// where its window goes, so it still gets its `window` input (lib/execute.js).
var PERIOD_KEYS = KEYS.filter(function(k) { return !/^run\./.test(k); });
var PERIOD = new RegExp('\\{\\s*(' + PERIOD_KEYS.map(function(k) { return k.replace(/\./g, '\\.'); }).join('|') + ')\\s*\\}', 'g');

function valueOf(context, key) {
  var v = key.split('.').reduce(function(o, part) { return o == null ? undefined : o[part]; }, context);
  return v === undefined ? null : v;
}

function bindsWith(re, value) {
  re.lastIndex = 0; var hit = re.test(value); re.lastIndex = 0; return hit;
}

/** Whether a value places this run's period (a `{window.*}` or `{previous.*}` binding) anywhere. */
function usesWindowBinding(value) {
  if (typeof value === 'string') return bindsWith(PERIOD, value);
  if (Array.isArray(value)) return value.some(usesWindowBinding);
  if (value && typeof value === 'object') return Object.keys(value).some(function(k) { return k !== 'window' && usesWindowBinding(value[k]); });
  return false;
}

/**
 * The run's inputs with every contract binding filled in, against
 * `context` = { window, previous: { given, used }, run }.
 *
 * A string that is exactly one binding takes the value as it is (null when it
 * is absent, so the parameter is passed empty); one inside other text is
 * replaced as text. Objects and lists are walked; everything else is returned
 * unchanged. The `window` input itself is left as it is.
 *
 * `context` may also be a bare window, as it was before `previous` existed.
 */
function bindRunValues(value, context) {
  if (context && !('window' in context) && !('previous' in context) && !('run' in context)) context = { window: context };
  if (typeof value === 'string') {
    var whole = WHOLE.exec(value);
    if (whole) return valueOf(context, whole[1]);
    if (!bindsWith(TOKEN, value)) return value;
    return value.replace(TOKEN, function(_, key) {
      var v = valueOf(context, key);
      return v == null ? '' : String(v);
    });
  }
  if (Array.isArray(value)) return value.map(function(v) { return bindRunValues(v, context); });
  if (value && typeof value === 'object') {
    var out = {};
    Object.keys(value).forEach(function(k) { out[k] = k === 'window' ? value[k] : bindRunValues(value[k], context); });
    return out;
  }
  return value;
}

module.exports = { CONTRACT: CONTRACT, bindRunValues: bindRunValues, usesWindowBinding: usesWindowBinding };
