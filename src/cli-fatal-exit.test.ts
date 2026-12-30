import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const CLI = fileURLToPath(new URL('./cli.ts', import.meta.url));
// Preloaded handles that are never closed stand in for the sockets, timers and
// browsers a failed run leaves open.
const HOLD_OPEN = `data:text/javascript,${encodeURIComponent(
  "import { createServer } from 'node:net'; setInterval(() => {}, 1000); createServer().listen(0, '127.0.0.1');",
)}`;
const EXIT_LIMIT_MS = 10_000;

// One CLI spawn, no browser: about a second.
it('exits 1 promptly after a fatal error while handles stay open, with the whole JSON error on piped stderr', async () => {
  // The error echoes the option, so the failure line outgrows a 64 KB pipe buffer.
  const option = `--${'x'.repeat(100_000)}`;
  const result = await new Promise<{ code: number | null; signal: string | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', HOLD_OPEN, '--import', 'tsx', CLI, 'https://example.invalid/', '--json', option], {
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

  expect({ code: result.code, signal: result.signal }).toEqual({ code: 1, signal: null });
  expect(result.stdout).toBe('');
  expect(result.stderr.endsWith('\n')).toBe(true);
  expect(JSON.parse(result.stderr)).toEqual({ error: expect.stringContaining(`Unknown option '${option}'`) });
}, EXIT_LIMIT_MS + 5_000);
