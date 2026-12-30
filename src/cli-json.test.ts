import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const CLI = fileURLToPath(new URL('./cli.ts', import.meta.url));
const servers: Server[] = [];
const dirs: string[] = [];

function runCli(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', CLI, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function serve(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
}

function outputBase(): string {
  const parent = join(process.cwd(), '.tmp-test');
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, 'cli-json-'));
  dirs.push(dir);
  return relative(process.cwd(), dir);
}

// Studio's CLI client passes --defer-reference; it must keep parsing.
const FAST = ['--route-limit', 'all', '--defer-reference', '--no-learn-fluid', '--device-mode', 'reflow-only', '--no-template-clusters'];

afterAll(() => {
  for (const server of servers) { server.closeAllConnections(); server.close(); }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

// Two real CLI captures (~30-60 seconds): one site, one with a failing entrypoint.
describe.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS))('data-liberation <url> --json', () => {
  it('writes one JSON result to stdout and NDJSON progress to stderr', async () => {
    const url = await serve((request, response) => {
      const pages: Record<string, string> = {
        '/': '<h1>Home</h1><p>Welcome to the fixture.</p><a href="/about">About</a>',
        '/about': '<h1>About</h1><p>About the fixture.</p><a href="/">Home</a>',
      };
      const body = pages[request.url ?? ''];
      if (!body) { response.statusCode = 404; response.end('Not found'); return; }
      response.setHeader('Content-Type', 'text/html');
      response.end(`<!doctype html><html><head><title>Fixture</title></head><body>${body}</body></html>`);
    });
    const base = outputBase();
    const result = await runCli([url, '--json', '--progress=json', '--output', base, '--trusted-origin', url, ...FAST]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout.trim().split('\n')).toHaveLength(1);
    const output = JSON.parse(result.stdout);
    const outputDir = join(process.cwd(), base, new URL(url).hostname);
    expect(output).toMatchObject({
      outputDir,
      websiteDir: join(output.outputDir, 'website'),
      receipt: join(output.outputDir, 'capture-receipt.json'),
      complete: true,
      entrypointCaptured: true,
      missingRoutes: [],
      missingRoutesTotal: 0,
      routesCaptured: 2,
      routesSkipped: 0,
      routesFailed: 0,
      routesOmitted: 0,
    });
    expect(output.routesDiscovered).toBeGreaterThanOrEqual(2);
    expect(existsSync(join(outputDir, 'website', 'index.html'))).toBe(true);
    expect(JSON.parse(readFileSync(output.receipt, 'utf8')).reports).toContain('capture-receipt.json');

    const events = result.stderr.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) expect(Object.keys(event).every((key) => ['phase', 'current', 'total', 'url', 'unit', 'urls'].includes(key))).toBe(true);
    expect(events).toContainEqual(expect.objectContaining({ phase: 'capturing', current: 0, urls: [url, new URL('/about', url).href] }));
    expect(events.map((event) => event.phase)).toEqual(expect.arrayContaining(['discovering', 'capturing', 'complete']));
    expect(events).toContainEqual(expect.objectContaining({ phase: 'capturing', total: 2, url: expect.any(String) }));
  }, 240_000);

  it('exits non-zero with the JSON error shape and empty stdout when the entrypoint is not captured', async () => {
    const url = await serve((_request, response) => { response.statusCode = 401; response.setHeader('Content-Type', 'text/html'); response.end('<h1>Login required</h1>'); });
    const result = await runCli([url, '--json', '--output', outputBase(), '--trusted-origin', url, ...FAST]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    const error = JSON.parse(result.stderr.trim().split('\n').at(-1)!);
    expect(error).toMatchObject({ error: expect.stringContaining('HTTP 401'), code: 'entrypoint_not_captured', evidence: { sourceUrl: url, cause: 'login_required' } });
  }, 240_000);

  it('rejects --json with --serve or --checkpoint before any request', async () => {
    for (const flag of ['--serve', '--checkpoint']) {
      const result = await runCli(['https://example.invalid/', '--json', flag]);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe('');
      expect(JSON.parse(result.stderr.trimEnd().split('\n').at(-1)!)).toEqual({ error: expect.stringContaining(`--json cannot be combined with ${flag}`) });
    }
  }, 60_000);
});
