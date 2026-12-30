import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SourceBlockedClientError } from './lib/source-request-governor.js';
import type { LiberateResult } from './ui/liberate.js';

const { liberateSite } = vi.hoisted(() => ({ liberateSite: vi.fn<() => Promise<LiberateResult>>() }));
vi.mock('./ui/liberate.js', () => ({ liberateSite }));

const argv = process.argv;
const exitCode = process.exitCode;

beforeEach(() => {
  vi.resetModules();
  liberateSite.mockReset();
  // These tests exercise CLI output in-process. The subprocess tests cover
  // the process-wide fallback handlers and the actual exit.
  vi.spyOn(process, 'prependListener').mockReturnValue(process);
});

afterEach(() => {
  process.argv = argv;
  process.exitCode = exitCode;
  vi.restoreAllMocks();
});

it('prints blocked-source evidence as one clean CLI error instead of uncaught bundle source', async () => {
  liberateSite.mockRejectedValue(new SourceBlockedClientError({ origin: 'https://source.test', requestsBeforeFirstRefusal: 12, firstRefusalAt: '2026-01-01T00:00:00Z' }));
  const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  process.argv = ['node', 'cli', 'https://source.test'];
  await import('./cli.js');
  expect(process.exitCode).toBe(1);
  expect(write).toHaveBeenCalledTimes(1);
  const output = String(write.mock.calls[0][0]);
  expect(output.split('\n')).toHaveLength(2);
  expect(JSON.parse(output)).toMatchObject({ code: 'source_blocked_client', evidence: { requestsBeforeFirstRefusal: 12 } });
  expect(output).not.toMatch(/bundle\.mjs|\bat .*:\d+:\d+|throw new/);
});

it.each([true, false])('bounds CLI missing routes when entrypointCaptured is %s', async (entrypointCaptured) => {
  const missingRoutes: LiberateResult['missingRoutes'] = Array.from({ length: 20_000 }, (_, i) => ({
    url: `https://source.test/page-${i}`,
    code: 'route_capture_skipped_budget',
    reason: 'Capture budget exhausted — page not attempted.',
  }));
  liberateSite.mockResolvedValue({
    outputDir: 'out', websiteDir: 'out/website', receipt: 'out/capture-receipt.json',
    entrypointCaptured, complete: false, missingRoutes, routesDiscovered: 20_001,
    routesCaptured: Number(entrypointCaptured), routesSkipped: 0, routesFailed: 20_000,
    routesOmitted: 0, usable: entrypointCaptured, unresolvedAnchors: [], server: null,
  });
  const write = vi.spyOn(entrypointCaptured ? process.stdout : process.stderr, 'write').mockReturnValue(true);
  // The CLI redirects these in JSON mode; restore them with the other spies.
  vi.spyOn(console, 'log');
  vi.spyOn(console, 'info');
  vi.spyOn(console, 'debug');
  process.argv = ['node', 'cli', 'https://source.test', '--json'];
  await import('./cli.js');

  expect(write).toHaveBeenCalledTimes(1);
  const output = String(write.mock.calls[0][0]);
  expect(Buffer.byteLength(output)).toBeLessThan(1_000_000);
  const parsed = JSON.parse(output);
  if (!entrypointCaptured) expect(parsed.code).toBe('entrypoint_not_captured');
  const sample = entrypointCaptured ? parsed : parsed.evidence;
  expect(sample.missingRoutesTotal).toBe(20_000);
  expect(sample.missingRoutes.length).toBeGreaterThan(0);
  expect(sample.missingRoutes).toEqual(missingRoutes.slice(0, sample.missingRoutes.length));
  expect(Buffer.byteLength(JSON.stringify(sample.missingRoutes))).toBeLessThanOrEqual(256 * 1024);
  expect(Buffer.byteLength(JSON.stringify(missingRoutes.slice(0, sample.missingRoutes.length + 1)))).toBeGreaterThan(256 * 1024);
  expect(missingRoutes).toHaveLength(20_000);
});
