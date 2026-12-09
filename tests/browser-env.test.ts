import { afterEach } from 'vitest';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { access, cp, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { nativeBrowserEnv } from '../src/browser.js';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixtures: string[] = [];

function dirname(path: string): string { return path.slice(0, path.lastIndexOf('/')); }

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('unable to allocate a local test port');
  await new Promise<void>((resolveClose, reject) => server.close((cause) => cause ? reject(cause) : resolveClose()));
  return address.port;
}

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe('local browser environment', () => {
  it('preserves the native desktop connection and session bus', () => {
    const env = { DISPLAY: ':99', XAUTHORITY: '/tmp/xauth', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus', PATH: '/bin' };
    expect(nativeBrowserEnv(env)).toEqual(env);
    expect(nativeBrowserEnv(env)).not.toBe(env);
  });

  it('keeps an absent inherited D-Bus address absent in the built local supervisor while dotenv supplies one', async () => {
    const fixture = await mkdtemp(join(tmpdir(), 'shared-browser-local-bus-'));
    fixtures.push(fixture);
    const isolatedRoot = join(fixture, 'checkout');
    await mkdir(isolatedRoot, { recursive: true });
    await cp(join(projectRoot, 'dist'), join(isolatedRoot, 'dist'), { recursive: true });
    await mkdir(join(isolatedRoot, 'node_modules', 'playwright'), { recursive: true });
    await writeFile(join(isolatedRoot, 'node_modules', 'playwright', 'package.json'), JSON.stringify({ type: 'module', exports: './index.js' }));
    await writeFile(join(isolatedRoot, 'node_modules', 'playwright', 'index.js'), [
      'import { writeFileSync } from "node:fs";',
      'export const chromium = { launchPersistentContext: async (profile, options) => {',
      '  writeFileSync(process.env.BUS_OBSERVATION_FILE, JSON.stringify({ profile, headless: options.headless, args: options.args, ignoreDefaultArgs: options.ignoreDefaultArgs, present: Object.hasOwn(options.env, "DBUS_SESSION_BUS_ADDRESS"), value: options.env.DBUS_SESSION_BUS_ADDRESS ?? null }));',
      '  throw new Error("fixture launch stop");',
      '} };',
    ].join(String.fromCharCode(10)));
    const observationPath = join(fixture, 'spawn-observation.json');
    const cdpPort = await freePort();
    await writeFile(join(isolatedRoot, '.env'), 'DBUS_SESSION_BUS_ADDRESS=unix:path=/forbidden-dotenv-bus' + String.fromCharCode(10));
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: join(fixture, 'home'),
      HERMES_HOME: join(fixture, 'hermes'),
      TMPDIR: fixture,
      SHARED_BROWSER_LOCAL: '1',
      BROWSER_CDP_PORT: String(cdpPort),
      BROWSER_CONTROL_SOCKET: join(fixture, 'runtime', 'service.sock'),
      BROWSER_PROFILE_DIR: join(fixture, 'runtime', 'profile'),
      LOG_FILE: join(fixture, 'runtime', 'service.log'),
      PID_FILE: join(fixture, 'runtime', 'service.pid'),
      DBUS_SESSION_BUS_ADDRESS: undefined,
      BUS_OBSERVATION_FILE: observationPath,
    };
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveResult, reject) => {
      const child = spawn(process.execPath, [join(isolatedRoot, 'dist', 'cli.js'), 'start', '--supervisor'], {
        cwd: isolatedRoot, env, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => { stdout += chunk; });
      child.stderr.on('data', (chunk: string) => { stderr += chunk; });
      child.once('error', reject);
      child.once('close', (code) => resolveResult({ code, stdout, stderr }));
    });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
    expect(JSON.parse(await readFile(observationPath, 'utf8'))).toEqual({
      profile: join(fixture, 'runtime', 'profile'),
      headless: false,
      args: ['--no-first-run', '--no-default-browser-check', '--restore-last-session', '--disable-blink-features=AutomationControlled', '--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${cdpPort}`],
      ignoreDefaultArgs: ['--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'],
      present: false,
      value: null,
    });
    expect(await readFile(join(isolatedRoot, '.env'), 'utf8')).toContain('unix:path=/forbidden-dotenv-bus');
    expect(await readdir(join(fixture, 'runtime'))).toEqual(['profile', 'service.log']);
    expect(await access(join(fixture, 'runtime', 'service.pid')).then(() => true, () => false)).toBe(false);
    expect(await access(join(fixture, 'runtime', 'service.sock')).then(() => true, () => false)).toBe(false);
    expect(await access(join(fixture, 'runtime', 'temp')).then(() => true, () => false)).toBe(false);
    expect(await readFile(join(fixture, 'runtime', 'service.log'), 'utf8')).not.toContain('/forbidden-dotenv-bus');
  });
});
