import { spawn } from 'node:child_process';
import { cp, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, afterEach } from 'vitest';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = join(projectRoot, 'dist', 'cli.js');
const fixtures: string[] = [];

async function isolatedCli(): Promise<string> {
  const fixture = await mkdtemp(join(tmpdir(), 'shared-browser-cli-entry-'));
  fixtures.push(fixture);
  await cp(join(projectRoot, 'dist'), join(fixture, 'dist'), { recursive: true });
  await symlink(join(projectRoot, 'node_modules'), join(fixture, 'node_modules'), 'dir');
  return join(fixture, 'dist', 'cli.js');
}

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function runCli(args: string[], env: NodeJS.ProcessEnv, entrypoint = cliPath): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveResult, reject) => {
    const child = spawn(process.execPath, [entrypoint, ...args], { cwd: dirname(entrypoint), env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolveResult({ code, stdout, stderr }));
  });
}

async function fixtureEnv(): Promise<{ fixture: string; env: NodeJS.ProcessEnv }> {
  const fixture = await mkdtemp(join(tmpdir(), 'shared-browser-cli-'));
  fixtures.push(fixture);
  const home = join(fixture, 'home');
  await mkdir(home, { recursive: true });
  await writeFile(join(home, '.env'), 'BROWSER_CONTROL_SOCKET=/must/not/read.sock\n');
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    HERMES_HOME: join(fixture, 'hermes-home'),
    SHARED_BROWSER_LOCAL: '0',
    BROWSER_CONTROL_SOCKET: join(fixture, 'runtime', 'control.sock'),
    BROWSER_PROFILE_DIR: join(fixture, 'runtime', 'profile'),
    DISPLAY: ':98',
    LOG_FILE: join(fixture, 'runtime', 'service.log'),
    PID_FILE: join(fixture, 'runtime', 'service.pid'),
  };
  return { fixture, env };
}

describe('offline lifecycle guidance and removed operations', () => {
  it('prints canonical JSON help while stopped without reading env or writing runtime state', async () => {
    const entrypoint = await isolatedCli();
    const { fixture, env } = await fixtureEnv();
    const result = await runCli(['--help'], env, entrypoint);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    const response = JSON.parse(result.stdout) as { ok: boolean; command: string; text: string };
    expect(response).toMatchObject({ ok: true, command: 'help' });
    expect(response.text).toContain('http://127.0.0.1:9222');
    expect(response.text).toContain('stable');
    expect(response.text).toContain('HTTP discovery root');
    expect(response.text).toContain('may change after restart');
    expect(response.text).toContain('full control');
    expect(response.text).toContain('best-effort own-tab');
    expect(response.text).toContain('job-search workflow reserves final actions for Kevin');
    expect(response.text).toContain('browser.cdp_url');
    expect(response.text).toContain('browser.cloud_provider');
    expect(response.text).toContain('explicit null or falsy value');
    expect(response.text).toContain('does not bootstrap itself from plugin configuration');
    const normalizedText = response.text.replace(/\s+/gu, ' ');
    expect(normalizedText).toContain('Starts are idempotent for the current mode; stop before switching modes.');
    expect(normalizedText).toContain('Native headed mode skips Xvfb and VNC.');
    expect(normalizedText).toContain('private supervisor-identity checks. A PID record is published only in a private runtime directory');
    expect(normalizedText).toContain('This contract assumes cooperating instances and a trusted, validated private directory;');
    expect(normalizedText).toContain('uncooperative same-UID processes and privileged actors racing after validation are outside its guarantee.');
    expect(normalizedText).toContain('refuses collisions');
    expect(response.text).toContain('detected record or');
    expect(response.text).toContain('uncooperative same-UID processes');
    expect(response.text).toContain('not claimed to be atomic');
    expect(response.text).toContain('npm run build');
    expect(response.text).toContain('npm run install:service');
    expect(response.text).toContain('Installation enables the unit but does not start it');
    expect(response.text).toContain('Start it separately');
    expect(response.text).toContain('does not load .env or probe, start, or modify the service');
    expect(await readFile(join(fixture, 'home', '.env'), 'utf8')).toContain('/must/not/read.sock');
    expect(await import('node:fs/promises').then(({ readdir }) => readdir(fixture))).toEqual(['home']);
  });

  it('accepts the help command before config or socket setup', async () => {
    const entrypoint = await isolatedCli();
    const result = await runCli(['help'], { PATH: process.env.PATH ?? '/usr/bin:/bin' }, entrypoint);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, command: 'help' });
  });

  it('fails removed CLI page commands without touching runtime files', async () => {
    const { fixture, env } = await fixtureEnv();
    const result = await runCli(['click', 'tab'], env);
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stdout).error).toContain('usage: shared-browser');
    expect(await import('node:fs/promises').then(({ readdir }) => readdir(join(fixture, 'runtime')).catch(() => []))).toEqual([]);
  });

  it('rejects raw page operations sent directly to the private control socket', async () => {
    const { fixture } = await fixtureEnv();
    const { ControlServer } = await import('../src/socket.js');
    const server = new ControlServer(join(fixture, 'control.sock'), async (request) => {
      if (request.op === 'status' || request.op === 'stop') return { ok: true, command: request.op };
      return { ok: false, error: `unsupported operation: ${String(request.op)}` };
    });
    await server.start();
    try {
      const net = await import('node:net');
      const response = await new Promise<Record<string, unknown>>((resolveResponse, reject) => {
        const socket = net.createConnection(join(fixture, 'control.sock'));
        let data = '';
        socket.setEncoding('utf8');
        socket.once('connect', () => socket.write('{"op":"click","tabId":"tab"}\n'));
        socket.once('error', reject);
        socket.on('data', (chunk: string) => {
          data += chunk;
          const newline = data.indexOf('\n');
          if (newline >= 0) { socket.destroy(); resolveResponse(JSON.parse(data.slice(0, newline)) as Record<string, unknown>); }
        });
      });
      expect(response).toEqual({ ok: false, error: 'unsupported operation: click' });
    } finally {
      await server.stop();
    }
  });
});

function dirname(path: string): string { return path.slice(0, path.lastIndexOf('/')); }
