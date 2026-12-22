import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

function probe(mode: string) {
  return spawnSync(process.execPath, [fileURLToPath(new URL('./phala-log-probe.ts', import.meta.url)), mode], {
    // Do not pass real ambient credentials into a logging regression fixture.
    env: { PATH: process.env.PATH ?? '', DEBUG: mode === 'before-import' || mode === 'unsafe-control' ? 'phala::*' : '' },
    encoding: 'utf8', timeout: 15_000, maxBuffer: 1_000_000,
  });
}

test('logging probe detects the pinned SDK default leak without exposing captured output', () => {
  const child = probe('unsafe-control');
  // Only booleans/status codes enter assertion diagnostics. In particular, do
  // not compare captured streams with assert.equal or attach them as messages.
  assert.equal(child.status, 0, 'synthetic SDK control did not complete');
  assert.equal(child.stderr.includes('SYNTHETIC_PRIVATE_PHALA_CREDENTIAL'), true);
  assert.equal(child.stderr.includes('SYNTHETIC_PRIVATE_PHALA_REQUEST_BODY'), true);
  assert.equal(child.stderr.includes('SYNTHETIC_PRIVATE_PHALA_RESPONSE_BODY'), true);
});

for (const mode of ['before-import', 'after-import', 'during-response', 'during-error']) {
  test(`Phala adapters suppress SDK request/response logging with DEBUG enabled ${mode}`, () => {
    const child = probe(mode);
    const captured = child.stdout + child.stderr;
    assert.equal(captured.includes('SYNTHETIC_PRIVATE_PHALA_'), false, 'synthetic confidential data reached subprocess output');
    assert.equal(child.status, 0, 'synthetic adapter contract probe did not complete');
    assert.equal(child.stdout === 'OK\n' && child.stderr === '', true, 'adapter unexpectedly wrote diagnostics');
  });
}
