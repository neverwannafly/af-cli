const { ApiClient } = require('../lib/api-client');
const output = require('../lib/output');
const { AfError } = require('../lib/errors');
const { humanBytes } = require('../lib/storage-client');

const RANGES = ['1h', '24h', '7d', '30d'];
const STATUS_GROUPS = ['2xx', '3xx', '4xx', '5xx'];
const MAX_PATH_LENGTH = 200;

function analyticsQuery(options) {
  const invalid = (message) => new AfError(message, { code: 'validation_failed' });
  if (!RANGES.includes(options.range)) throw invalid(`--range must be one of ${RANGES.join(', ')}`);
  const status = options.status?.toLowerCase();
  if (status !== undefined && !STATUS_GROUPS.includes(status)) throw invalid(`--status must be one of ${STATUS_GROUPS.join(', ')}`);
  if (options.path !== undefined) {
    if (!options.path) throw invalid('--path cannot be empty');
    if (options.path.includes('?')) throw invalid('--path must not include a query string');
    if (options.path.length > MAX_PATH_LENGTH) throw invalid(`--path can be at most ${MAX_PATH_LENGTH} characters`);
  }
  return { range: options.range, path: options.path, status_group: status };
}

const missing = (value) => value === null || value === undefined;
const count = (value) => Number(value || 0).toLocaleString('en-US');
const millicores = (value) => (missing(value) ? '-' : `${Math.round(value)}m`);
const mebibytes = (value) => (missing(value) ? '-' : `${Math.round(value / 1_048_576)}Mi`);
const millis = (value) => (missing(value) ? '-' : `${Math.round(value)} ms`);
// Paths are chosen by whoever visited the app: never let one drive the terminal.
const printable = (value) => String(value).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '?');

function share(part, whole) {
  if (!whole) return '';
  const percent = (Number(part || 0) / whole) * 100;
  return ` (${percent > 0 && percent < 0.1 ? '<0.1' : percent.toFixed(1)}%)`;
}

function usageLine(label, average, peak, limit, format) {
  if (missing(average) && missing(peak)) return `  ${label}no data yet${limit ? ` (limit ${format(limit)})` : ''}`;
  const allotted = limit ? ` of ${format(limit)}${share(peak, limit)}` : '';
  return `  ${label}average ${format(average)}, peak ${format(peak)}${allotted}`;
}

function table(rows) {
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  return rows.map((row) => `  ${row.map((cell, column) => (column === 0 ? cell.padEnd(widths[0]) : cell.padStart(widths[column]))).join('  ')}`);
}

// The human view. `paths` is null when a path filter makes the list redundant.
function renderAnalytics(slug, query, analytics, paths) {
  const summary = analytics.summary || {};
  const limits = analytics.limits || {};
  const filters = [query.path && `path ${printable(query.path)}`, query.status_group && `status ${query.status_group}`].filter(Boolean);
  const lines = [`Analytics for ${slug}, last ${analytics.range || query.range}${filters.length ? ` (${filters.join(', ')})` : ''}`, '', 'Resources'];

  if (analytics.has_resources === false) lines.push('  Not available: a static site has no running container.');
  else if (query.path) lines.push('  Not shown with --path: they belong to the whole app.');
  else {
    lines.push(
      usageLine('CPU       ', summary.cpu_avg_millicores, summary.cpu_peak_millicores, limits.cpu_millicores, millicores),
      usageLine('Memory    ', summary.memory_avg_bytes, summary.memory_peak_bytes, limits.memory_bytes, mebibytes),
      `  Restarts  ${missing(summary.restarts) ? '-' : count(summary.restarts)}`,
    );
  }

  const byStatus = STATUS_GROUPS.map((group) =>
    `${group} ${count((analytics.points || []).reduce((sum, point) => sum + Number(point.status?.[group] || 0), 0))}`);
  lines.push(
    '', 'Traffic',
    `  Hits           ${count(summary.hits)}`,
    `  By status      ${byStatus.join(', ')}`,
    `  Errors         ${count(summary.errors)}${share(summary.errors, summary.hits)}, ${count(summary.server_errors)} from the server (5xx)`,
    `  Response time  p50 ${millis(summary.p50_ms)}, p95 ${millis(summary.p95_ms)}`,
    `  Bandwidth      ${humanBytes(summary.bytes)}`,
    '', `Visitors per day${filters.length ? ' (whole app, not filtered)' : ''}`,
  );
  const visitors = analytics.visitors || [];
  lines.push(...(visitors.length ? visitors.map((day) => `  ${day.date}  ${count(day.count)}`) : ['  No visitors yet.']));

  if (paths) {
    lines.push('', 'Top paths');
    if (paths.availability !== 'available') lines.push('  Could not be read this time. Try again in a few minutes.');
    else if (!paths.paths?.length) lines.push('  No hits yet.');
    else {
      lines.push(...table([
        ['PATH', 'HITS', 'ERRORS', 'P50', 'P95', 'BANDWIDTH'],
        ...paths.paths.map((row) => [printable(row.path), count(row.hits), count(row.errors), millis(row.p50_ms), millis(row.p95_ms), humanBytes(row.bytes)]),
      ]));
    }
  }
  return lines.join('\n');
}

function rangeError(error, slug, range) {
  if (error.code !== 'analytics_range_not_allowed') return error;
  const days = error.details?.retention_days;
  const shorter = range === '30d' ? '7d' : '24h';
  return new AfError(
    `The ${range} range is not available: your plan ${days ? `keeps ${days} days of analytics` : 'does not keep analytics that far back'}. Try --range ${shorter}, or upgrade for longer history.`,
    {
      code: error.code, details: error.details, cause: error,
      next: [{ command: `af-cli analytics ${slug} --range ${shorter}`, why: 'Use a range your plan includes.' }],
    },
  );
}

function analyticsCommand(program) {
  program.command('analytics <slug>')
    .description('Show CPU, memory, traffic, visitors and top paths for a deployment')
    .option('--range <range>', `Time range: ${RANGES.join(', ')}`, '24h')
    .option('--path <path>', 'Only this path, as listed under Top paths (ids appear as :id)')
    .option('--status <group>', `Only hits with this status: ${STATUS_GROUPS.join(', ')}`)
    .action(async (slug, options) => {
      const query = analyticsQuery(options);
      const client = new ApiClient();
      let analytics;
      let paths;
      try {
        [analytics, paths] = (await Promise.all([
          client.getAnalytics(slug, query),
          query.path ? null : client.getAnalyticsPaths(slug, { range: query.range, status_group: query.status_group }),
        ])).map((payload) => payload?.data ?? payload);
      } catch (error) {
        throw rangeError(error, slug, query.range);
      }
      if (analytics?.availability !== 'available') {
        throw new AfError('Analytics is temporarily unavailable. Your app is not affected. Try again in a few minutes.', {
          code: 'upstream_unavailable',
          details: { availability: 'unavailable', limits: analytics?.limits ?? null },
          next: [{ command: `af-cli status ${slug}`, why: 'Check the app itself.' }],
        });
      }
      if (output.currentFormat() === 'table') {
        output.rawLine(renderAnalytics(slug, query, analytics, paths));
        return;
      }
      if (paths && paths.availability !== 'available') output.warn('Top paths could not be read this time; paths is null.');
      output.emit({
        deployment: slug,
        filters: { path: query.path ?? null, status_group: query.status_group ?? null },
        ...analytics,
        paths: paths?.availability === 'available' ? paths.paths : null,
      });
    });
}

module.exports = { analyticsCommand, analyticsQuery, renderAnalytics };
