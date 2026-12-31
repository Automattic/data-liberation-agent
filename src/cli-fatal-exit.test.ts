import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const CLI = fileURLToPath(new URL('./cli.ts', import.meta.url));
// Preloaded handles that are never closed stand in for the sockets, timers and
// browsers a failed run leaves open.
const HOLD_OPEN = `data:text/javascript,${encodeURIComponent(
  "import { createServer } from 'node:net'; setInterval(() => {}, 1000); createServer().listen(0, '127.0.0.1');",
)}`;
const EXIT_LIMIT_MS = 10_000;

function runCli(args: string[], env = process.env) {
  return new Promise<{ code: number | null; signal: string | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', HOLD_OPEN, '--import', 'tsx', CLI, 'https://example.invalid/', ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      // A hung CLI is killed, so it reports a signal instead of an exit code.
      timeout: EXIT_LIMIT_MS,
      killSignal: 'SIGKILL',
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

it('exits 1 promptly after a fatal error while handles stay open, with the whole JSON error on piped stderr', async () => {
  // The error echoes the option, so the failure line outgrows a 64 KB pipe buffer.
  const option = `--${'x'.repeat(100_000)}`;
  const result = await runCli(['--json', option]);

  expect({ code: result.code, signal: result.signal }).toEqual({ code: 1, signal: null });
  expect(result.stdout).toBe('');
  expect(result.stderr.endsWith('\n')).toBe(true);
  const lines = result.stderr.trimEnd().split('\n');
  expect(JSON.parse(lines.at(-1)!)).toEqual({ error: expect.stringContaining(`Unknown option '${option}'`) });
  expect(lines.slice(0, -1).join('\n')).toMatch(/\n\s+at /);
}, EXIT_LIMIT_MS + 5_000);

it('prints only the message for a plain CLI usage error', async () => {
  const result = await runCli(['--not-an-option']);

  expect({ code: result.code, signal: result.signal }).toEqual({ code: 1, signal: null });
  expect(result.stdout).toBe('');
  expect(result.stderr).toMatch(/^Unknown option '--not-an-option'[^\n]*\n$/);
}, EXIT_LIMIT_MS + 5_000);

it.each(['throw error', 'void Promise.reject(error)'])('reports a timer crash (%s) on the final stderr line', async (crash) => {
  mkdirSync('.tmp-test', { recursive: true });
  const dir = mkdtempSync('.tmp-test/cli-crash-');
  try {
    const platform = join(dir, 'crash.mjs');
    // Stay in platform initialization so no capture or network request starts.
    writeFileSync(platform, `export default async () => {
      // A platform's existing handler may deliberately tolerate an exception.
      await new Promise((resolve) => {
        process.once('uncaughtException', () => resolve());
        setTimeout(() => { throw new Error('handled by the platform'); }, 0);
      });
      setTimeout(function crashFromTimer() {
        const error = new Error('timer callback failed');
        ${crash};
      }, 0);
      await new Promise(() => {});
    };`);
    const result = await runCli(['--json'], { ...process.env, DATA_LIBERATION_PLATFORMS: `./${platform}` });
    expect({ code: result.code, signal: result.signal }).toEqual({ code: 1, signal: null });
    expect(result.stdout).toBe('');
    const lines = result.stderr.trimEnd().split('\n');
    expect(lines.filter((line) => line.startsWith('{'))).toHaveLength(1);
    expect(JSON.parse(lines.at(-1)!)).toEqual({ error: 'timer callback failed' });
    expect(lines.slice(0, -1).join('\n')).toMatch(/\bat .*crashFromTimer.*crash\.mjs:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, EXIT_LIMIT_MS + 5_000);
