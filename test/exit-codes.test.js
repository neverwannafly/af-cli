const test = require('node:test');
const assert = require('node:assert/strict');
const { ERROR_EXIT_CODES, EXIT_CODES } = require('../lib/exit-codes');

test('every public error code has one documented exit code', () => {
  const expected = [
    'unauthorized', 'forbidden', 'not_found', 'already_exists', 'validation_failed',
    'precondition_not_met', 'invalid_state', 'quota_exceeded', 'account_not_activated',
    'analytics_range_not_allowed', 'build_failed', 'deployment_verification_failed', 'upstream_unavailable',
    'rate_limited', 'internal_error', 'timeout', 'canceled',
    'invalid_manifest', 'invalid_archive', 'not_supported_for_static_site', 'not_a_static_site',
    'static_site_size_limit', 'static_site_file_limit', 'name_taken_by_workload', 'version_in_progress',
    'version_not_ready', 'upload_incomplete', 'upload_expired', 'upload_failed',
  ];
  assert.deepEqual(Object.keys(ERROR_EXIT_CODES).sort(), expected.sort());
  assert.deepEqual(EXIT_CODES, { ok: 0, general: 1, auth: 2, not_found: 3, validation: 4, conflict: 5, quota: 6, verification_failed: 7, timeout: 8, canceled: 130 });
});
