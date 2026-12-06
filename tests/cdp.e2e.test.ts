import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer, connect as connectSocket, type Socket } from 'node:net';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { mkdtemp, mkdir, chmod, readFile, readdir, readlink, rm, access, lstat, rename, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { readPidFile } from '../src/process-identity.js';
import { afterAll, describe, expect, it } from 'vitest';

interface ExitResult {
  code: number | null;
  signal: NodeJS.Signals | null;
}

interface FixtureResources {
  children: Set<ChildProcess>;
  clients: Set<Browser>;
  server: HttpServer | undefined;
}

const fixtures = new Map<string, FixtureResources>();
const supervisors = new Set<ChildProcess>();
const supervisorCleanupAttempted = new Set<ChildProcess>();
const supervisorSockets = new Map<ChildProcess, string>();
const supervisorFixtures = new Map<ChildProcess, string>();
const supervisorCloseEvents = new Map<ChildProcess, Promise<ExitResult>>();
const cdpClients = new Set<Browser>();
const clientFixtures = new Map<Browser, string>();
const httpServers = new Set<HttpServer>();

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

async function freeDisplay(): Promise<string> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const number = 100 + Math.floor(Math.random() * 800);
    try {
      await access(`/tmp/.X11-unix/X${number}`);
    } catch {
      return `:${number}`;
    }
  }
  throw new Error('unable to select an unused X11 display');
}

async function control(socketPath: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolveResponse, reject) => {
    const socket = connectSocket(socketPath);
    let buffer = '';
    let settled = false;
    const finish = (cause?: unknown, response?: Record<string, unknown>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (cause !== undefined) reject(cause);
      else resolveResponse(response!);
    };
    const timer = setTimeout(() => finish(new Error('control request timed out')), 2_000);
    socket.setEncoding('utf8');
    socket.once('connect', () => socket.write(`${JSON.stringify(payload)}\n`));
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      try { finish(undefined, JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>); }
      catch (cause) { finish(cause); }
    });
    socket.once('error', (cause) => finish(cause));
  });
}

async function waitForStatus(
  socketPath: string,
  child: ChildProcess,
  output: () => string,
  lifecycleDeadline: number,
  logPath: string,
): Promise<Record<string, unknown>> {
  const deadline = Math.min(Date.now() + 30_000, lifecycleDeadline);
  let lastError: unknown;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      const log = await readFile(logPath, 'utf8').catch(() => '');
      throw new Error(`supervisor exited code=${child.exitCode ?? 'null'} signal=${child.signalCode ?? 'null'}: ${output()}\n${log}`);
    }
    try {
      const status = await control(socketPath, { op: 'status' });
      if (status.ok === true && status.state === 'running' && status.chromium === 'running' && status.cdp === 'ready') return status;
    } catch (cause) { lastError = cause; }
    const delay = Math.min(100, deadline - Date.now());
    if (delay > 0) await new Promise((resolveDelay) => setTimeout(resolveDelay, delay));
  }
      const log = await readFile(logPath, 'utf8').catch(() => '');
      throw new Error(`supervisor did not become CDP-ready: ${String(lastError)} ${output()}\n${log}`);
}

async function startSupervisor(
  env: NodeJS.ProcessEnv,
  socketPath: string,
  fixture: string,
): Promise<{ child: ChildProcess; output: () => string }> {
  const child = spawn(process.execPath, [resolve('dist/cli.js'), 'start', '--supervisor'], {
    cwd: process.cwd(),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closeEvent = new Promise<ExitResult>((resolveClose) => {
    child.once('close', (code, signal) => resolveClose({ code, signal }));
  });
  let captured = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => { captured += chunk; });
  child.stderr?.on('data', (chunk: string) => { captured += chunk; });
  const resources = fixtures.get(fixture);
  if (resources === undefined) {
    child.kill('SIGTERM');
    throw new Error('fixture resources were not registered before supervisor launch');
  }
  resources.children.add(child);
  supervisors.add(child);
  supervisorSockets.set(child, socketPath);
  supervisorFixtures.set(child, fixture);
  supervisorCloseEvents.set(child, closeEvent);
  return { child, output: () => captured };
}

async function waitForClose(child: ChildProcess, timeoutMs = 10_000): Promise<ExitResult> {
  const closeEvent = supervisorCloseEvents.get(child);
  if (closeEvent === undefined) throw new Error('supervisor close event was not tracked at spawn');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      closeEvent,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('supervisor did not physically close its process and streams')), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function releaseSupervisor(child: ChildProcess): void {
  supervisors.delete(child);
  supervisorCleanupAttempted.delete(child);
  const fixture = supervisorFixtures.get(child);
  if (fixture !== undefined) fixtures.get(fixture)?.children.delete(child);
  supervisorSockets.delete(child);
  supervisorFixtures.delete(child);
  supervisorCloseEvents.delete(child);
}

async function closeClient(browser: Browser): Promise<void> {
  await browser.close();
  cdpClients.delete(browser);
  const fixture = clientFixtures.get(browser);
  if (fixture !== undefined) fixtures.get(fixture)?.clients.delete(browser);
  clientFixtures.delete(browser);
}

function trackClient(fixture: string, browser: Browser): void {
  const resources = fixtures.get(fixture);
  if (resources === undefined) throw new Error('fixture resources were not registered before CDP attachment');
  resources.clients.add(browser);
  cdpClients.add(browser);
  clientFixtures.set(browser, fixture);
}

async function closeSupervisor(socketPath: string, child: ChildProcess): Promise<ExitResult> {
  if (child.exitCode === null && child.signalCode === null) {
    const response = await control(socketPath, { op: 'stop' });
    expect(response).toMatchObject({ ok: true, command: 'stop' });
  }
  const result = await waitForClose(child);
  releaseSupervisor(child);
  return result;
}

async function stopOwnedSupervisor(child: ChildProcess): Promise<boolean> {
  if (!supervisors.has(child) || supervisorCleanupAttempted.has(child)) return false;
  supervisorCleanupAttempted.add(child);
  const socketPath = supervisorSockets.get(child);
  if (child.exitCode === null && child.signalCode === null) {
    let stopAccepted = false;
    if (socketPath !== undefined) {
      try {
        const response = await control(socketPath, { op: 'stop' });
        stopAccepted = response.ok === true && response.command === 'stop';
      } catch { }
    }
    if (!stopAccepted && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  }
  try {
    await waitForClose(child);
  } catch {
    return false;
  }
  releaseSupervisor(child);
  return true;
}

async function closeFixtureServer(server: HttpServer, fixture: string): Promise<void> {
  if (server.listening) {
    await new Promise<void>((resolveClose, reject) => {
      server.close((cause) => cause ? reject(cause) : resolveClose());
    });
  }
  httpServers.delete(server);
  const resources = fixtures.get(fixture);
  if (resources?.server === server) resources.server = undefined;
}

async function clientPage(browser: Browser, baseUrl: string, fixtureId: string, pageId: string): Promise<Page> {
  const context = browser.contexts()[0];
  if (context === undefined) throw new Error('CDP client did not attach to a persistent context');
  const page = await context.newPage();
  await page.goto(`${baseUrl}/${pageId}?fixture=${fixtureId}`, { waitUntil: 'domcontentloaded', timeout: 5_000 });
  const state = page.locator('#state');
  expect(await state.getAttribute('data-fixture-id')).toBe(fixtureId);
  expect(await state.getAttribute('data-page-id')).toBe(pageId);
  return page;
}

async function findFixturePage(
  context: BrowserContext,
  baseUrl: string,
  fixtureId: string,
  pageId: string,
): Promise<Page> {
  const expectedUrl = `${baseUrl}/${pageId}?fixture=${fixtureId}`;
  const matching: Page[] = [];
  for (const page of context.pages()) {
    if (page.url() !== expectedUrl) continue;
    const state = page.locator('#state');
    if (await state.getAttribute('data-fixture-id') === fixtureId && await state.getAttribute('data-page-id') === pageId) {
      matching.push(page);
    }
  }
  expect(matching).toHaveLength(1);
  return matching[0]!;
}

async function fixtureProcessIdentity(pid: number): Promise<{ executable: string; parent: number; startTime: string; args: string[] }> {
  const [stat, command, executable] = await Promise.all([
    readFile(`/proc/${pid}/stat`, 'utf8'), readFile(`/proc/${pid}/cmdline`), readlink(`/proc/${pid}/exe`),
  ]);
  const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/u);
  return { executable, parent: Number(fields[1]), startTime: fields[19]!, args: command.toString('utf8').split('\0').filter((argument) => argument !== '') };
}

async function directFixtureChildren(parentPid: number): Promise<Array<{ pid: number; identity: Awaited<ReturnType<typeof fixtureProcessIdentity>> }>> {
  const children: Array<{ pid: number; identity: Awaited<ReturnType<typeof fixtureProcessIdentity>> }> = [];
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/u.test(entry)) continue;
    const pid = Number(entry);
    try {
      const identity = await fixtureProcessIdentity(pid);
      if (identity.parent === parentPid) children.push({ pid, identity });
    } catch (cause) {
      if (!(cause instanceof Error && 'code' in cause && ['EACCES', 'ENOENT', 'EPERM'].includes(String(cause.code)))) throw cause;
    }
  }
  return children;
}

async function ownedChromiumProcesses(profileDir: string): Promise<Array<{ pid: number; args: string[] }>> {
  const entries = await readdir('/proc').catch(() => []);
  const processes: Array<{ pid: number; args: string[] }> = [];
  for (const entry of entries) {
    if (!/^\d+$/u.test(entry)) continue;
    const pid = Number(entry);
    try {
      const [command, executable] = await Promise.all([readFile(`/proc/${pid}/cmdline`), readlink(`/proc/${pid}/exe`)]);
      const args = command.toString('utf8').split('\0').filter((argument) => argument !== '');
      if (/(?:^|\/)chrome(?:-headless-shell)?$/u.test(executable) && args.includes(`--user-data-dir=${profileDir}`)) {
        processes.push({ pid, args });
      }
    } catch (cause) {
      if (!(cause instanceof Error && 'code' in cause && ['EACCES', 'ENOENT', 'EPERM'].includes(String(cause.code)))) throw cause;
    }
  }
  return processes;
}

describe('foreground persistent Chromium CDP lifecycle', () => {
  it('shuts down successfully on SIGTERM after owned Xvfb starts but before readiness', async () => {
    await mkdir(process.env.TMPDIR ?? tmpdir(), { recursive: true, mode: 0o700 });
    const fixture = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 's2sig-'));
    fixtures.set(fixture, { children: new Set(), clients: new Set(), server: undefined });
    const socketPath = join(fixture, 'c.sock');
    const profileDir = join(fixture, 'profile');
    const display = await freeDisplay();
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: join(fixture, 'home'),
      HERMES_HOME: join(fixture, 'hermes'),
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), '.cache', 'ms-playwright'),
      DISPLAY: display,
      VNC_PORT: String(await freePort()),
      BROWSER_CDP_PORT: String(await freePort()),
      BROWSER_PROFILE_DIR: profileDir,
      BROWSER_CONTROL_SOCKET: socketPath,
      LOG_FILE: join(fixture, 'runtime', 'service.log'),
      PID_FILE: join(fixture, 'runtime', 'service.pid'),
      SHARED_BROWSER_LOCAL: '0',
    };
    let supervisor: ChildProcess | undefined;
    try {
      const run = await startSupervisor(env, socketPath, fixture);
      supervisor = run.child;
      const logPath = env.LOG_FILE!;
      const pidPath = env.PID_FILE!;
      const startupDeadline = Date.now() + 10_000;
      let pidRecord: Record<string, unknown> | undefined;
      let xvfb: { pid: number; identity: Awaited<ReturnType<typeof fixtureProcessIdentity>> } | undefined;
      while (Date.now() < startupDeadline && supervisor.exitCode === null && supervisor.signalCode === null) {
        const contents = await readFile(pidPath, 'utf8').catch(() => undefined);
        if (contents !== undefined) {
          const parsed = JSON.parse(contents) as Record<string, unknown>;
          expect(parsed.pid).toBe(supervisor.pid);
          pidRecord = parsed;
          const children = await directFixtureChildren(supervisor.pid!);
          const matches = children.filter(({ identity }) => /(?:^|\/)Xvfb$/u.test(identity.executable)
            && identity.args[0] === 'Xvfb' && identity.args[1] === display);
          if (matches.length === 1) { xvfb = matches[0]; break; }
        }
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
      }
      expect(pidRecord).toBeDefined();
      expect(xvfb).toBeDefined();
      expect(pidRecord).toMatchObject({ profileDir, socketPath });
      const browserBeforeSignal = await ownedChromiumProcesses(profileDir);
      expect(browserBeforeSignal).toEqual([]);
      const socketBeforeSignal = await access(socketPath).then(() => true, () => false);
      expect(socketBeforeSignal).toBe(false);
      process.kill(supervisor!.pid!, 'SIGTERM');
      const result = await waitForClose(supervisor!);
      const log = await readFile(logPath, 'utf8').catch((cause: unknown) => `service log unavailable: ${String(cause)}`);
      expect(result, `SIGTERM startup shutdown diagnostics\nsupervisor output:\n${run.output()}\nservice log:\n${log}`).toEqual({ code: 0, signal: null });
      releaseSupervisor(supervisor!);
      supervisor = undefined;
      expect(log).toContain('startup interrupted');
      expect(await ownedChromiumProcesses(profileDir)).toEqual([]);
      await expect(access(socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(access(pidPath)).rejects.toMatchObject({ code: 'ENOENT' });
      const childAfterSignal = await fixtureProcessIdentity(xvfb!.pid).catch((cause: unknown) => {
        if (cause instanceof Error && 'code' in cause && ['ENOENT', 'ESRCH'].includes(String(cause.code))) return undefined;
        throw cause;
      });
      expect(childAfterSignal === undefined || childAfterSignal.startTime !== xvfb!.identity.startTime).toBe(true);
      await expect(fetch(`http://127.0.0.1:${env.BROWSER_CDP_PORT}/json/version`, { signal: AbortSignal.timeout(250) })).rejects.toThrow();
      await expect(fetch(`http://127.0.0.1:${env.VNC_PORT}`, { signal: AbortSignal.timeout(250) })).rejects.toThrow();
    } finally {
      if (supervisor !== undefined && !(await stopOwnedSupervisor(supervisor))) throw new Error(`fixture supervisor did not close; preserving ${fixture}`);
    }
  }, 20_000);

  it('fails on a foreign control socket without adopting, unlinking, or disturbing it', async () => {
    await mkdir(process.env.TMPDIR ?? tmpdir(), { recursive: true, mode: 0o700 });
    const fixture = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 's2sock-'));
    fixtures.set(fixture, { children: new Set(), clients: new Set(), server: undefined });
    const socketPath = join(fixture, 'c.sock');
    const profileDir = join(fixture, 'profile');
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: join(fixture, 'home'), HERMES_HOME: join(fixture, 'hermes'),
      TMPDIR: process.env.TMPDIR ?? tmpdir(), PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), '.cache', 'ms-playwright'),
      DISPLAY: await freeDisplay(), VNC_PORT: String(await freePort()), BROWSER_CDP_PORT: String(await freePort()),
      BROWSER_PROFILE_DIR: profileDir, BROWSER_CONTROL_SOCKET: socketPath,
      LOG_FILE: join(fixture, 'runtime', 'service.log'), PID_FILE: join(fixture, 'runtime', 'service.pid'), SHARED_BROWSER_LOCAL: '0',
    };
    const foreignConnections = new Set<Socket>();
    const endpointClients = new Set<Socket>();
    const foreignServer = createServer((socket) => {
      foreignConnections.add(socket);
      socket.once('close', () => foreignConnections.delete(socket));
      socket.end('{"foreign":true}\n');
    });
    let supervisor: ChildProcess | undefined;
    let supervisorOutput = (): string => '';
    let pidRecord: Record<string, unknown> | undefined;
    let phase = 'listen on the foreign control socket';
    try {
      await new Promise<void>((resolveListen, reject) => { foreignServer.once('error', reject); foreignServer.listen(socketPath, resolveListen); });
      const pathBefore = await lstat(socketPath, { bigint: true });
      const foreignIdentity = { dev: pathBefore.dev, ino: pathBefore.ino, mode: pathBefore.mode };
      const readForeignEndpoint = (): Promise<string> => new Promise((resolveResponse, reject) => {
        const client = connectSocket(socketPath);
        endpointClients.add(client);
        let data = '';
        let settled = false;
        const timer = setTimeout(() => finish(new Error(`foreign endpoint did not close its reply within 5s; phase=${phase}`)), 5_000);
        const finish = (cause?: unknown, response?: string): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          endpointClients.delete(client);
          client.destroy();
          if (cause !== undefined) reject(cause);
          else resolveResponse(response!);
        };
        client.setEncoding('utf8');
        client.on('data', (chunk: string) => { data += chunk; });
        client.once('end', () => finish(undefined, data));
        client.once('error', (cause) => finish(cause));
      });
      phase = 'read foreign endpoint before supervisor startup';
      const foreignReplyBefore = await readForeignEndpoint();
      expect(foreignReplyBefore).toBe('{"foreign":true}\n');
      phase = 'start supervisor against occupied socket';
      const run = await startSupervisor(env, socketPath, fixture);
      supervisor = run.child;
      supervisorOutput = run.output;
      const observedChildren = new Map<string, { pid: number; identity: Awaited<ReturnType<typeof fixtureProcessIdentity>> }>();
      const startupDeadline = Date.now() + 15_000;
      phase = 'observe owned PID record and startup children';
      while (Date.now() < startupDeadline && supervisor.exitCode === null && supervisor.signalCode === null) {
        const contents = await readFile(env.PID_FILE!, 'utf8').catch(() => undefined);
        if (contents !== undefined) {
          const parsed = JSON.parse(contents) as Record<string, unknown>;
          expect(parsed.pid).toBe(supervisor.pid);
          pidRecord = parsed;
          for (const child of await directFixtureChildren(supervisor.pid!)) {
            observedChildren.set(`${child.pid}:${child.identity.startTime}`, child);
          }
        }
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
      }
      phase = 'assert startup reached owned Xvfb';
      expect(pidRecord).toBeDefined();
      expect([...observedChildren.values()].some(({ identity }) => /(?:^|\/)Xvfb$/u.test(identity.executable))).toBe(true);
      phase = 'await supervisor physical close';
      expect(await waitForClose(supervisor)).toEqual({ code: 1, signal: null });
      releaseSupervisor(supervisor);
      supervisor = undefined;
      phase = 'read supervisor failure log';
      const log = await readFile(env.LOG_FILE!, 'utf8');
      expect(log).toContain(`control socket path is occupied: ${socketPath}`);
      phase = 'assert foreign socket identity and mode preserved';
      const pathAfter = await lstat(socketPath, { bigint: true });
      expect({ dev: pathAfter.dev, ino: pathAfter.ino, mode: pathAfter.mode }).toEqual(foreignIdentity);
      phase = 'read foreign endpoint after startup failure';
      expect(await readForeignEndpoint()).toBe(foreignReplyBefore);
      phase = 'assert no PID publication or owned Chromium leak';
      await expect(access(env.PID_FILE!)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await ownedChromiumProcesses(profileDir)).toEqual([]);
      phase = 'assert every observed owned child exited';
      for (const { pid, identity } of observedChildren.values()) {
        const current = await fixtureProcessIdentity(pid).catch((cause: unknown) => {
          if (cause instanceof Error && 'code' in cause && ['ENOENT', 'ESRCH'].includes(String(cause.code))) return undefined;
          throw cause;
        });
        expect(current === undefined || current.startTime !== identity.startTime).toBe(true);
      }
    } catch (cause) {
      const pid = supervisor?.pid ?? pidRecord?.pid ?? 'not published';
      const log = await readFile(env.LOG_FILE!, 'utf8').catch((logCause: unknown) => `unavailable: ${String(logCause)}`);
      throw new Error(
        `foreign-socket fixture failed in phase=${phase}; supervisorPid=${pid}; foreignConnections=${foreignConnections.size}; endpointClients=${endpointClients.size}\nsupervisor output:\n${supervisorOutput()}\nservice log:\n${log}`,
        { cause },
      );
    } finally {
      if (supervisor !== undefined && !(await stopOwnedSupervisor(supervisor))) throw new Error(`fixture supervisor did not close; preserving ${fixture}`);
      for (const client of endpointClients) client.destroy();
      for (const connection of foreignConnections) connection.destroy();
      if (foreignServer.listening) await new Promise<void>((resolveClose, reject) => foreignServer.close((cause) => cause ? reject(cause) : resolveClose()));
      await rm(fixture, { recursive: true, force: true });
      fixtures.delete(fixture);
    }
  }, 30_000);

  it('refuses an occupied regular-file control path without overwriting its bytes', async () => {
    const fixture = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 's2file-'));
    fixtures.set(fixture, { children: new Set(), clients: new Set(), server: undefined });
    const socketPath = join(fixture, 'c.sock');
    const foreignBytes = Buffer.from('foreign-control-file\n');
    await writeFile(socketPath, foreignBytes, { mode: 0o600 });
    const before = await lstat(socketPath, { bigint: true });
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: join(fixture, 'home'), HERMES_HOME: join(fixture, 'hermes'),
      TMPDIR: process.env.TMPDIR ?? tmpdir(), PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), '.cache', 'ms-playwright'),
      DISPLAY: await freeDisplay(), VNC_PORT: String(await freePort()), BROWSER_CDP_PORT: String(await freePort()), BROWSER_PROFILE_DIR: join(fixture, 'profile'),
      BROWSER_CONTROL_SOCKET: socketPath, LOG_FILE: join(fixture, 'runtime', 'service.log'), PID_FILE: join(fixture, 'runtime', 'service.pid'),
      SHARED_BROWSER_LOCAL: '0',
    };
    try {
      const run = await startSupervisor(env, socketPath, fixture);
      const result = await waitForClose(run.child);
      releaseSupervisor(run.child);
      expect(result).toEqual({ code: 1, signal: null });
      expect(await readFile(socketPath)).toEqual(foreignBytes);
      const after = await lstat(socketPath, { bigint: true });
      expect({ dev: after.dev, ino: after.ino, mode: after.mode }).toEqual({ dev: before.dev, ino: before.ino, mode: before.mode });
      await expect(access(env.PID_FILE!)).rejects.toMatchObject({ code: 'ENOENT' });
      const log = await readFile(env.LOG_FILE!, 'utf8');
      expect(log).toContain(`control socket path is occupied: ${socketPath}`);
      expect(await ownedChromiumProcesses(env.BROWSER_PROFILE_DIR!)).toEqual([]);
    } finally { fixtures.delete(fixture); await rm(fixture, { recursive: true, force: true }); }
  }, 20_000);

  it('refuses an existing PID record without replacing it or leaking a publication temporary', async () => {
    const fixture = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 's2pid-collision-'));
    fixtures.set(fixture, { children: new Set(), clients: new Set(), server: undefined });
    const socketPath = join(fixture, 'c.sock');
    const runtimePath = join(fixture, 'runtime');
    const foreignBytes = Buffer.from('{"pid":987654,"foreign":true}\\n');
    await mkdir(runtimePath, { recursive: true, mode: 0o700 });
    const pidPath = join(runtimePath, 'service.pid');
    await writeFile(pidPath, foreignBytes, { mode: 0o600 });
    const before = await lstat(pidPath, { bigint: true });
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: join(fixture, 'home'), HERMES_HOME: join(fixture, 'hermes'),
      TMPDIR: process.env.TMPDIR ?? tmpdir(), PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), '.cache', 'ms-playwright'),
      DISPLAY: await freeDisplay(), VNC_PORT: String(await freePort()), BROWSER_CDP_PORT: String(await freePort()),
      BROWSER_PROFILE_DIR: join(fixture, 'profile'), BROWSER_CONTROL_SOCKET: socketPath,
      LOG_FILE: join(runtimePath, 'service.log'), PID_FILE: pidPath, SHARED_BROWSER_LOCAL: '0',
    };
    try {
      const run = await startSupervisor(env, socketPath, fixture);
      expect(await waitForClose(run.child)).toEqual({ code: 1, signal: null });
      releaseSupervisor(run.child);
      const after = await lstat(pidPath, { bigint: true });
      expect({ dev: after.dev, ino: after.ino, mode: after.mode }).toEqual({ dev: before.dev, ino: before.ino, mode: before.mode });
      expect(await readFile(pidPath)).toEqual(foreignBytes);
      expect((await readdir(runtimePath)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
      expect(await ownedChromiumProcesses(env.BROWSER_PROFILE_DIR!)).toEqual([]);
      expect(await directFixtureChildren(run.child.pid!)).toEqual([]);
    } finally {
      for (const child of [...(fixtures.get(fixture)?.children ?? [])]) {
        if (!(await stopOwnedSupervisor(child))) throw new Error(`fixture supervisor did not close; preserving ${fixture}`);
      }
      await rm(fixture, { recursive: true, force: true });
      fixtures.delete(fixture);
    }
  }, 15_000);

  it('uses effective UID at the public PID-reader boundary with a real-filesystem external UID seam', async () => {
    const fixture = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 's2pid-effective-'));
    const pidPath = join(fixture, 'service.pid');
    const syntheticRecord = {
      pid: 43210, startTime: 'synthetic-start', executable: '/synthetic/node',
      args: ['/synthetic/node', 'dist/cli.js', 'start', '--supervisor'],
      profileDir: join(fixture, 'profile'), socketPath: join(fixture, 'c.sock'),
    };
    const contents = Buffer.from(`${JSON.stringify(syntheticRecord)}\n`);
    const ownerEuid = process.geteuid?.();
    if (ownerEuid === undefined) throw new Error('effective UID is unavailable for the filesystem fixture');
    const differentUid = ownerEuid === 0 ? 1 : 0;
    try {
      await chmod(fixture, 0o700);
      await writeFile(pidPath, contents, { mode: 0o600 });
      const before = await lstat(pidPath, { bigint: true });
      expect(before.uid).toBe(BigInt(ownerEuid));
      expect(before.mode & 0o777n).toBe(0o600n);
      const moduleUrl = new URL('../dist/process-identity.js', import.meta.url).href;
      const readInChild = (seam: 'real' | 'effective') => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveClose, reject) => {
        const script = `const [moduleUrl, pidPath, seam, differentUid] = process.argv.slice(1); if (seam === 'real') process.getuid = () => Number(differentUid); else process.geteuid = () => Number(differentUid); const { readPidFile } = await import(moduleUrl); try { const result = await readPidFile(pidPath); process.stdout.write(JSON.stringify({ status: 'accepted', result })); } catch (error) { process.stdout.write(JSON.stringify({ status: 'rejected', error: String(error) })); }`;
        const child = spawn(process.execPath, ['--input-type=module', '-e', script, moduleUrl, pidPath, seam, String(differentUid)], { stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout?.setEncoding('utf8');
        child.stderr?.setEncoding('utf8');
        child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
        child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
        child.once('error', reject);
        child.once('close', (code) => resolveClose({ code, stdout, stderr }));
      });
      const realUidSpoof = await readInChild('real');
      expect(realUidSpoof.code, realUidSpoof.stderr).toBe(0);
      expect(JSON.parse(realUidSpoof.stdout)).toEqual({ status: 'accepted', result: syntheticRecord.pid });
      const effectiveUidSpoof = await readInChild('effective');
      expect(effectiveUidSpoof.code, effectiveUidSpoof.stderr).toBe(0);
      expect(JSON.parse(effectiveUidSpoof.stdout)).toMatchObject({ status: 'rejected' });
      expect(await readFile(pidPath)).toEqual(contents);
      const after = await lstat(pidPath, { bigint: true });
      expect({ dev: after.dev, ino: after.ino, mode: after.mode }).toEqual({ dev: before.dev, ino: before.ino, mode: before.mode });
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  });

  it('refuses unsafe PID directories without changing their existing entries', async () => {
    const fixture = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 's2pid-unsafe-'));
    fixtures.set(fixture, { children: new Set(), clients: new Set(), server: undefined });
    const runtimePath = join(fixture, 'runtime');
    const shared = join(fixture, 'shared');
    const symlinkTarget = join(fixture, 'private-target');
    const symlinkPath = join(fixture, 'through-link');
    const paths = [join(shared, 'service.pid'), join(symlinkPath, 'service.pid')];
    const foreignBytes = Buffer.from('preserve-foreign-pid\\n');
    const snapshots: Array<{ dev: bigint; ino: bigint; mode: bigint }> = [];
    const linkBefore = { dev: 0n, ino: 0n, mode: 0n };
    try {
      await mkdir(runtimePath, { mode: 0o700 });
      await mkdir(shared, { mode: 0o700 });
      await chmod(shared, 0o755);
      await mkdir(symlinkTarget, { mode: 0o700 });
      await symlink(symlinkTarget, symlinkPath);
      const linkInfo = await lstat(symlinkPath, { bigint: true });
      Object.assign(linkBefore, { dev: linkInfo.dev, ino: linkInfo.ino, mode: linkInfo.mode });
      for (const parent of [shared, symlinkTarget]) {
        const record = join(parent, 'service.pid');
        await writeFile(record, foreignBytes, { mode: 0o600 });
        const info = await lstat(record, { bigint: true });
        snapshots.push({ dev: info.dev, ino: info.ino, mode: info.mode });
      }
      for (const [index, path] of paths.entries()) {
        const socketPath = join(fixture, `c${index}.sock`);
        const profileDir = join(fixture, `profile-${index}`);
        const cdpPort = await freePort();
        const vncPort = await freePort();
        const env: NodeJS.ProcessEnv = {
          PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: join(fixture, `home-${index}`), HERMES_HOME: join(fixture, `hermes-${index}`),
          TMPDIR: process.env.TMPDIR ?? tmpdir(), PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), '.cache', 'ms-playwright'),
          DISPLAY: await freeDisplay(), VNC_PORT: String(vncPort), BROWSER_CDP_PORT: String(cdpPort),
          BROWSER_PROFILE_DIR: profileDir, BROWSER_CONTROL_SOCKET: socketPath,
          LOG_FILE: join(runtimePath, `service-${index}.log`), PID_FILE: path, SHARED_BROWSER_LOCAL: '0',
        };
        const run = await startSupervisor(env, socketPath, fixture);
        const supervisor = run.child;
        const supervisorPid = supervisor.pid!;
        expect(await waitForClose(supervisor, 15_000)).toEqual({ code: 1, signal: null });
        releaseSupervisor(supervisor);
        await expect(access(`/proc/${supervisorPid}`)).rejects.toMatchObject({ code: 'ENOENT' });
        expect(await directFixtureChildren(supervisorPid)).toEqual([]);
        const parent = index === 0 ? shared : symlinkTarget;
        const record = join(parent, 'service.pid');
        const info = await lstat(record, { bigint: true });
        expect({ dev: info.dev, ino: info.ino, mode: info.mode }).toEqual(snapshots[index]);
        expect(await readFile(record)).toEqual(foreignBytes);
        await expect(readPidFile(path)).rejects.toThrow(/refusing PID file/u);
        expect(await readFile(env.LOG_FILE!, 'utf8').catch((cause: unknown) => {
          if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return '';
          throw cause;
        })).toBe('');
        expect((await readdir(runtimePath)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
        if (index === 1) {
          const after = await lstat(symlinkPath, { bigint: true });
          expect({ dev: after.dev, ino: after.ino, mode: after.mode }).toEqual(linkBefore);
        }
        expect(await ownedChromiumProcesses(profileDir)).toEqual([]);
        await expect(access(socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(fetch(`http://127.0.0.1:${cdpPort}/json/version`, { signal: AbortSignal.timeout(250) })).rejects.toThrow();
        await expect(fetch(`http://127.0.0.1:${vncPort}`, { signal: AbortSignal.timeout(250) })).rejects.toThrow();
      }
      const unsafeMode = await lstat(shared, { bigint: true });
      expect(unsafeMode.mode & 0o777n).toBe(0o755n);
    } finally {
      if ((fixtures.get(fixture)?.children.size ?? 0) > 0) throw new Error(`fixture children remain; preserving ${fixture}`);
      await rm(fixture, { recursive: true, force: true });
      fixtures.delete(fixture);
    }
  }, 30_000);

  it('removes an owned PID record only when its original inode remains at the path', async () => {
    const fixture = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 's2pid-replaced-'));
    fixtures.set(fixture, { children: new Set(), clients: new Set(), server: undefined });
    const runtimePath = join(fixture, 'cache', 'runtime');
    const pidPath = join(runtimePath, 'service.pid');
    const socketPath = join(fixture, 'c.sock');
    const profileDir = join(fixture, 'profile');
    const originalContents = Buffer.from('replacement-by-another-actor\\n');
    const replacementPath = join(runtimePath, 'replacement.pid');
    let supervisor: ChildProcess | undefined;
    try {
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: join(fixture, 'home'), HERMES_HOME: join(fixture, 'hermes'),
        TMPDIR: process.env.TMPDIR ?? tmpdir(), PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), '.cache', 'ms-playwright'),
        DISPLAY: await freeDisplay(), VNC_PORT: String(await freePort()), BROWSER_CDP_PORT: String(await freePort()),
        BROWSER_PROFILE_DIR: profileDir, BROWSER_CONTROL_SOCKET: socketPath,
        LOG_FILE: join(runtimePath, 'service.log'), PID_FILE: pidPath, SHARED_BROWSER_LOCAL: '0',
      };
      const run = await startSupervisor(env, socketPath, fixture);
      supervisor = run.child;
      const status = await waitForStatus(socketPath, supervisor, run.output, Date.now() + 30_000, env.LOG_FILE!);
      expect(status.supervisorPid).toBe(supervisor.pid);
      const originalStat = await lstat(pidPath, { bigint: true });
      await writeFile(replacementPath, originalContents, { mode: 0o600 });
      await rename(replacementPath, pidPath);
      const replacementStat = await lstat(pidPath, { bigint: true });
      const replacementIdentity = { dev: replacementStat.dev, ino: replacementStat.ino, mode: replacementStat.mode };
      expect(replacementIdentity.ino).not.toBe(originalStat.ino);
      const replacementBytes = await readFile(pidPath);
      expect(replacementBytes).toEqual(originalContents);
      expect(await closeSupervisor(socketPath, supervisor)).toEqual({ code: 0, signal: null });
      supervisor = undefined;
      expect(await readFile(pidPath)).toEqual(replacementBytes);
      const afterShutdown = await lstat(pidPath, { bigint: true });
      expect({ dev: afterShutdown.dev, ino: afterShutdown.ino, mode: afterShutdown.mode }).toEqual(replacementIdentity);
      expect(await ownedChromiumProcesses(profileDir)).toEqual([]);
      expect(await readdir(runtimePath)).toEqual(['service.log', 'service.pid']);
    } finally {
      if (supervisor !== undefined && !(await stopOwnedSupervisor(supervisor))) throw new Error(`fixture supervisor did not close; preserving ${fixture}`);
      if ((fixtures.get(fixture)?.children.size ?? 0) > 0) throw new Error(`fixture children remain; preserving ${fixture}`);
      await rm(fixture, { recursive: true, force: true });
      fixtures.delete(fixture);
    }
  }, 40_000);

  it('publishes one PID record during concurrent built-CLI supervisor startup and preserves the winner', async () => {
    const fixture = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 's2pid-race-'));
    fixtures.set(fixture, { children: new Set(), clients: new Set(), server: undefined });
    const socketPath = join(fixture, 'c.sock');
    const runtimePath = join(fixture, 'runtime');
    const profileDir = join(fixture, 'profile');
    const pidPath = join(runtimePath, 'service.pid');
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: join(fixture, 'home'), HERMES_HOME: join(fixture, 'hermes'),
      TMPDIR: process.env.TMPDIR ?? tmpdir(), PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), '.cache', 'ms-playwright'),
      DISPLAY: await freeDisplay(), VNC_PORT: String(await freePort()), BROWSER_CDP_PORT: String(await freePort()),
      BROWSER_PROFILE_DIR: profileDir, BROWSER_CONTROL_SOCKET: socketPath,
      LOG_FILE: join(runtimePath, 'service.log'), PID_FILE: pidPath, SHARED_BROWSER_LOCAL: '0',
    };
    let first: ChildProcess | undefined;
    let second: ChildProcess | undefined;
    try {
      const firstRun = await startSupervisor(env, socketPath, fixture);
      first = firstRun.child;
      const secondRun = await startSupervisor(env, socketPath, fixture);
      second = secondRun.child;
      const startupDeadline = Date.now() + 30_000;
      let winnerStatus: Record<string, unknown> | undefined;
      while (Date.now() < startupDeadline) {
        const response = await control(socketPath, { op: 'status' }).catch(() => undefined);
        if (response?.ok === true && response.state === 'running' && response.cdp === 'ready') {
          winnerStatus = response;
          break;
        }
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
      }
      expect(winnerStatus).toBeDefined();
      const publisher = winnerStatus!.supervisorPid;
      expect([first.pid, second.pid]).toContain(publisher);
      const winner = first.pid === publisher ? first : second;
      const loser = winner === first ? second : first;
      expect(winner.exitCode).toBeNull();
      expect(winner.signalCode).toBeNull();
      expect(await waitForClose(loser)).toEqual({ code: 1, signal: null });
      releaseSupervisor(loser);
      const winnerIdentity = await fixtureProcessIdentity(winner.pid!);
      const contentsBeforeLoserExit = await readFile(pidPath, 'utf8');
      const parsed = JSON.parse(contentsBeforeLoserExit) as Record<string, unknown>;
      expect(parsed).toMatchObject({ pid: winner.pid, executable: process.execPath, profileDir, socketPath });
      const recordBefore = await lstat(pidPath, { bigint: true });
      const statusAfterLoserExit = await control(socketPath, { op: 'status' });
      expect(statusAfterLoserExit).toMatchObject({ ok: true, state: 'running', supervisorPid: winner.pid });
      expect(await fixtureProcessIdentity(winner.pid!)).toEqual(winnerIdentity);
      expect(await readFile(pidPath, 'utf8')).toBe(contentsBeforeLoserExit);
      const recordAfter = await lstat(pidPath, { bigint: true });
      expect({ dev: recordAfter.dev, ino: recordAfter.ino }).toEqual({ dev: recordBefore.dev, ino: recordBefore.ino });
      expect((await readdir(runtimePath)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
      expect(await closeSupervisor(socketPath, winner)).toEqual({ code: 0, signal: null });
      first = undefined;
      second = undefined;
      await expect(access(pidPath)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readdir(runtimePath)).toEqual(['service.log']);
    } finally {
      for (const child of [first, second]) {
        if (child !== undefined && supervisors.has(child) && !(await stopOwnedSupervisor(child))) throw new Error(`fixture supervisor did not close; preserving ${fixture}`);
      }
      if ((fixtures.get(fixture)?.children.size ?? 0) > 0) throw new Error(`fixture children remain; preserving ${fixture}`);
      await rm(fixture, { recursive: true, force: true });
      fixtures.delete(fixture);
    }
  }, 40_000);

  it('does not let a forged PID record make the built CLI stop a foreign fixture process', async () => {
    const fixture = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 's2pid-'));
    fixtures.set(fixture, { children: new Set(), clients: new Set(), server: undefined });
    const socketPath = join(fixture, 'c.sock');
    const runtimePath = join(fixture, 'runtime');
    const unit = `shared-browser-cdp-test-${randomUUID().replaceAll('-', '')}.service`;
    const unitPath = join(fixture, unit);
    const script = `const net = require("node:net"); const server = net.createServer(socket => { let data = ""; socket.on("data", chunk => { data += chunk; if (data.includes(String.fromCharCode(10))) socket.end(JSON.stringify({ ok: true, command: "status", state: "running", mode: "local", supervisorPid: process.pid }) + String.fromCharCode(10)); }); }); server.listen(process.argv[1]); setInterval(() => {}, 1000);`;
    let foreign: ChildProcess | undefined;
    let foreignStartTime: string | undefined;
    try {
      foreign = spawn(process.execPath, ['-e', script, socketPath], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, stdio: 'ignore' });
      if (foreign.pid === undefined) throw new Error('foreign fixture process did not start');
      const readyDeadline = Date.now() + 2_000;
      while (Date.now() < readyDeadline) {
        const present = await access(socketPath).then(() => true, () => false);
        if (present) break;
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
      }
      await expect(access(socketPath)).resolves.toBeUndefined();
      const identityBefore = await fixtureProcessIdentity(foreign.pid);
      expect(identityBefore.parent).toBe(process.pid);
      expect(identityBefore.args).toEqual([process.execPath, '-e', script, socketPath]);
      foreignStartTime = identityBefore.startTime;
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: join(fixture, 'home'), HERMES_HOME: join(fixture, 'hermes'),
        TMPDIR: process.env.TMPDIR ?? tmpdir(), PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), '.cache', 'ms-playwright'),
        VNC_PORT: String(await freePort()), BROWSER_CDP_PORT: String(await freePort()), BROWSER_PROFILE_DIR: join(fixture, 'profile'),
        BROWSER_CONTROL_SOCKET: socketPath, LOG_FILE: join(runtimePath, 'service.log'), PID_FILE: join(runtimePath, 'service.pid'),
        XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
        SHARED_BROWSER_TEST_UNIT: unit, SHARED_BROWSER_TEST_UNIT_PATH: unitPath,
        SHARED_BROWSER_LOCAL: '1',
      };
      const syntheticRecord = {
        pid: foreign.pid, startTime: 'forged-start-time', executable: process.execPath,
        args: [process.execPath, resolve('dist/cli.js'), 'start', '--supervisor'],
        profileDir: resolve(env.BROWSER_PROFILE_DIR!), socketPath: resolve(socketPath),
      };
      await mkdir(runtimePath, { recursive: true, mode: 0o700 });
      await writeFile(env.PID_FILE!, `${JSON.stringify(syntheticRecord)}\n`, { mode: 0o600 });
      const before = await lstat(env.PID_FILE!, { bigint: true });
      const cli = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveClose, reject) => {
        const child = spawn(process.execPath, [resolve('dist/cli.js'), 'stop'], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = ''; let stderr = '';
        child.stdout?.setEncoding('utf8'); child.stderr?.setEncoding('utf8');
        child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
        child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
        child.once('error', reject);
        child.once('close', (code) => resolveClose({ code, stdout, stderr }));
      });
      expect(cli.code).toBe(1);
      expect(JSON.parse(cli.stdout)).toMatchObject({ ok: false, error: 'refusing to stop a supervisor without exact process, profile, and PID-file identity' });
      for (const args of [['status'], ['start', '--local']]) {
        const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveClose, reject) => {
          const child = spawn(process.execPath, [resolve('dist/cli.js'), ...args], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] });
          let stdout = ''; let stderr = '';
          child.stdout?.setEncoding('utf8'); child.stderr?.setEncoding('utf8');
          child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
          child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
          child.once('error', reject);
          child.once('close', (code) => resolveClose({ code, stdout, stderr }));
        });
        expect(result.code).toBe(1);
        expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: 'local supervisor does not match PID-file process identity' });
      }
      const after = await lstat(env.PID_FILE!, { bigint: true });
      expect({ dev: after.dev, ino: after.ino, mode: after.mode }).toEqual({ dev: before.dev, ino: before.ino, mode: before.mode });
      expect(await readFile(env.PID_FILE!, 'utf8')).toBe(`${JSON.stringify(syntheticRecord)}\n`);
      expect(await fixtureProcessIdentity(foreign.pid)).toEqual(identityBefore);
    } finally {
      if (foreign !== undefined && foreign.exitCode === null && foreign.signalCode === null) {
        const current = await fixtureProcessIdentity(foreign.pid!).catch((cause: unknown) => {
          if (cause instanceof Error && 'code' in cause && ['ENOENT', 'ESRCH'].includes(String(cause.code))) return undefined;
          throw cause;
        });
        if (current !== undefined && current.startTime === foreignStartTime) foreign.kill('SIGTERM');
        await new Promise<void>((resolveClose) => foreign!.once('close', () => resolveClose()));
      }
      await rm(fixture, { recursive: true, force: true });
      fixtures.delete(fixture);
    }
  }, 15_000);

  it('rejects a colliding CDP port before launching owned processes', async () => {
    const fixture = await mkdtemp(join(tmpdir(), 'cdp-collision-'));
    const resources: FixtureResources = { children: new Set(), clients: new Set(), server: undefined };
    fixtures.set(fixture, resources);
    const server = createHttpServer();
    await new Promise<void>((resolveListen, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolveListen());
    });
    resources.server = server;
    httpServers.add(server);
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('collision fixture did not receive a TCP port');
    const socketPath = join(fixture, 'c.sock');
    const profileDir = join(fixture, 'profile');
    const logPath = join(fixture, 'runtime', 'service.log');
    const pidPath = join(fixture, 'runtime', 'service.pid');
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: join(fixture, 'home'),
      HERMES_HOME: join(fixture, 'hermes-home'),
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), '.cache', 'ms-playwright'),
      VNC_PORT: String(await freePort()),
      BROWSER_CDP_PORT: String(address.port),
      BROWSER_PROFILE_DIR: profileDir,
      BROWSER_CONTROL_SOCKET: socketPath,
      LOG_FILE: logPath,
      PID_FILE: pidPath,
      SHARED_BROWSER_LOCAL: '1',
    };
    const run = await startSupervisor(env, socketPath, fixture);
    const result = await waitForClose(run.child);
    releaseSupervisor(run.child);
    expect(result).toEqual({ code: 1, signal: null });
    const log = await readFile(logPath, 'utf8');
    expect(log).toContain(`TCP port ${address.port} is unavailable`);
    expect(log).not.toContain('Chromium started');
    await expect(access(pidPath)).rejects.toThrow();
    await expect(access(socketPath)).rejects.toThrow();
    expect(await ownedChromiumProcesses(profileDir)).toEqual([]);
  }, 15_000);

  it('exits nonzero and cleans startup state when an owned Xvfb spawn fails', async () => {
    const fixture = await mkdtemp(join(tmpdir(), 'cdp-spawn-failure-'));
    fixtures.set(fixture, { children: new Set(), clients: new Set(), server: undefined });
    const emptyPath = join(fixture, 'empty-path');
    await mkdir(emptyPath, { recursive: true });
    const socketPath = join(fixture, 'c.sock');
    const logPath = join(fixture, 'runtime', 'service.log');
    const pidPath = join(fixture, 'runtime', 'service.pid');
    const env: NodeJS.ProcessEnv = {
      PATH: emptyPath,
      HOME: join(fixture, 'home'),
      HERMES_HOME: join(fixture, 'hermes-home'),
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), '.cache', 'ms-playwright'),
      DISPLAY: await freeDisplay(),
      VNC_PORT: String(await freePort()),
      BROWSER_CDP_PORT: String(await freePort()),
      BROWSER_PROFILE_DIR: join(fixture, 'profile'),
      BROWSER_CONTROL_SOCKET: socketPath,
      LOG_FILE: logPath,
      PID_FILE: pidPath,
      SHARED_BROWSER_LOCAL: '0',
    };
    const run = await startSupervisor(env, socketPath, fixture);
    const result = await waitForClose(run.child);
    releaseSupervisor(run.child);
    expect(result).toEqual({ code: 1, signal: null });
    const log = await readFile(logPath, 'utf8');
    expect(log).toContain('Xvfb error: spawn Xvfb ENOENT');
    expect(log).not.toContain('Chromium started');
    await expect(access(pidPath)).rejects.toThrow();
  }, 15_000);

  it('shares one context across independent clients and persists cookies across restart', async () => {
    const fixture = await mkdtemp(join(tmpdir(), 'cdp-'));
    fixtures.set(fixture, { children: new Set(), clients: new Set(), server: undefined });
    const profileDir = join(fixture, 'profile');
    const socketPath = join(fixture, 'c.sock');
    const socketPathBytes = Buffer.byteLength(socketPath);
    expect(socketPathBytes).toBeLessThan(108);
    const fixtureId = randomUUID();
    const display = await freeDisplay();
    const vncPort = await freePort();
    const cdpPort = await freePort();
    const pagePort = await freePort();
    const syntheticHome = join(fixture, 'home');
    const syntheticHermesHome = join(fixture, 'hermes-home');
    await mkdir(syntheticHome, { recursive: true });
    await Promise.all([syntheticHermesHome, profileDir].map((path) => mkdir(path, { recursive: true })));
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: syntheticHome,
      HERMES_HOME: syntheticHermesHome,
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), '.cache', 'ms-playwright'),
      DISPLAY: display,
      VNC_PORT: String(vncPort),
      BROWSER_CDP_PORT: String(cdpPort),
      BROWSER_PROFILE_DIR: profileDir,
      BROWSER_CONTROL_SOCKET: socketPath,
      LOG_FILE: join(fixture, 'runtime', 'service.log'),
      PID_FILE: join(fixture, 'runtime', 'service.pid'),
      SCREEN_WIDTH: '1280',
      SCREEN_HEIGHT: '800',
      SCREEN_DEPTH: '24',
      SHARED_BROWSER_LOCAL: '0',
    };
    let web: HttpServer | undefined;
    let firstChild: ChildProcess | undefined;
    let secondChild: ChildProcess | undefined;
    let clientOne: Browser | undefined;
    let clientTwo: Browser | undefined;
    let clientAfterDetach: Browser | undefined;
    let clientAfterRestart: Browser | undefined;
    let testFailed = false;
    let testFailure: unknown;
    const logPath = env.LOG_FILE!;
    const lifecycleDeadline = Date.now() + 45_000;
    try {
      web = createHttpServer((request, response) => {
        const requestUrl = new URL(request.url ?? '/', 'http://127.0.0.1');
        const pageId = requestUrl.pathname.split('/').at(-1);
        if (requestUrl.searchParams.get('fixture') !== fixtureId || !['one', 'two', 'after-detach', 'after-restart'].includes(pageId ?? '')) {
          response.writeHead(404);
          response.end();
          return;
        }
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        response.end(`<!doctype html><title>CDP lifecycle fixture</title><main id="state" data-fixture-id="${fixtureId}" data-page-id="${pageId}">ready</main>`);
      });
      await new Promise<void>((resolveListen, reject) => {
        web!.once('error', reject);
        web!.listen(pagePort, '127.0.0.1', () => resolveListen());
      });
      httpServers.add(web);
      const resources = fixtures.get(fixture)!;
      resources.server = web;
      const baseUrl = `http://127.0.0.1:${pagePort}/fixture`;

      const firstRun = await startSupervisor(env, socketPath, fixture);
      firstChild = firstRun.child;
      const firstStatus = await waitForStatus(socketPath, firstChild, firstRun.output, lifecycleDeadline, logPath);
      const cdpUrl = `http://127.0.0.1:${cdpPort}`;
      expect(firstStatus).toEqual({
        ok: true,
        command: 'status',
        state: 'running',
        mode: 'vnc',
        xvfb: 'running',
        chromium: 'running',
        cdp: 'ready',
        cdpUrl,
        x11vnc: 'running',
        supervisorPid: firstChild.pid,
      });
      const firstDiscoveryResponse = await fetch(`${cdpUrl}/json/version`);
      expect(firstDiscoveryResponse.status).toBe(200);
      const firstDiscovery = await firstDiscoveryResponse.json() as { webSocketDebuggerUrl?: unknown };
      expect(typeof firstDiscovery.webSocketDebuggerUrl).toBe('string');
      expect((firstDiscovery.webSocketDebuggerUrl as string).startsWith(`ws://127.0.0.1:${cdpPort}/devtools/browser/`)).toBe(true);
      const firstWebSocketUrl = firstDiscovery.webSocketDebuggerUrl as string;
      const refusedPageOperation = await control(socketPath, { op: 'click', tabId: 'fixture-tab' });
      expect(refusedPageOperation).toEqual({ ok: false, error: 'unsupported operation: click' });

      clientOne = await chromium.connectOverCDP(cdpUrl);
      trackClient(fixture, clientOne);
      const contextOne = clientOne.contexts()[0];
      expect(contextOne).toBeDefined();
      await contextOne!.addCookies([{
        name: 's1_shared_cookie',
        value: 'before-client-mutation',
        domain: '127.0.0.1',
        path: '/',
        expires: Math.floor(Date.now() / 1000) + 3_600,
        httpOnly: false,
        secure: false,
        sameSite: 'Lax',
      }]);
      const pageOne = await clientPage(clientOne, baseUrl, fixtureId, 'one');
      await pageOne.locator('#state').evaluate((element) => { (element as HTMLElement).dataset.mutatedBy = 'client-one'; });

      clientTwo = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
      trackClient(fixture, clientTwo);
      const contextTwo = clientTwo.contexts()[0];
      expect(contextTwo).toBeDefined();
      const samePageOne = await findFixturePage(contextTwo!, baseUrl, fixtureId, 'one');
      expect(await samePageOne.locator('#state').getAttribute('data-mutated-by')).toBe('client-one');
      expect(await samePageOne.evaluate(() => document.cookie)).toContain('s1_shared_cookie=before-client-mutation');
      const pageTwo = await clientPage(clientTwo, baseUrl, fixtureId, 'two');
      await pageTwo.locator('#state').evaluate((element) => { (element as HTMLElement).dataset.mutatedBy = 'client-two'; });
      const samePageTwo = await findFixturePage(contextOne!, baseUrl, fixtureId, 'two');
      expect(await samePageTwo.locator('#state').getAttribute('data-mutated-by')).toBe('client-two');
      await samePageOne.locator('#state').evaluate((element) => { (element as HTMLElement).dataset.mutatedBy = 'mutated-by-client-two'; });
      await samePageOne.evaluate(() => { document.cookie = 's1_shared_cookie=after-client-mutation; Path=/; Max-Age=3600; SameSite=Lax'; });
      expect(await pageOne.locator('#state').getAttribute('data-mutated-by')).toBe('mutated-by-client-two');
      expect(await pageOne.evaluate(() => document.cookie)).toContain('s1_shared_cookie=after-client-mutation');

      await closeClient(clientTwo);
      clientTwo = undefined;
      expect(clientOne.isConnected()).toBe(true);
      expect(await (await findFixturePage(contextOne!, baseUrl, fixtureId, 'one')).locator('#state').getAttribute('data-mutated-by'))
        .toBe('mutated-by-client-two');
      expect(await (await findFixturePage(contextOne!, baseUrl, fixtureId, 'two')).locator('#state').getAttribute('data-mutated-by'))
        .toBe('client-two');
      expect(await pageOne.evaluate(() => document.cookie)).toContain('s1_shared_cookie=after-client-mutation');
      await closeClient(clientOne);
      clientOne = undefined;
      const stillRunning = await control(socketPath, { op: 'status' });
      expect(stillRunning).toMatchObject({ ok: true, state: 'running', chromium: 'running', cdp: 'ready' });

      clientAfterDetach = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
      trackClient(fixture, clientAfterDetach);
      const contextAfterDetach = clientAfterDetach.contexts()[0];
      expect(contextAfterDetach).toBeDefined();
      const retainedPageOne = await findFixturePage(contextAfterDetach!, baseUrl, fixtureId, 'one');
      const retainedPageTwo = await findFixturePage(contextAfterDetach!, baseUrl, fixtureId, 'two');
      expect(await retainedPageOne.locator('#state').getAttribute('data-mutated-by')).toBe('mutated-by-client-two');
      expect(await retainedPageTwo.locator('#state').getAttribute('data-mutated-by')).toBe('client-two');
      expect(await retainedPageOne.evaluate(() => document.cookie)).toContain('s1_shared_cookie=after-client-mutation');
      await closeClient(clientAfterDetach);
      clientAfterDetach = undefined;
      expect(await closeSupervisor(socketPath, firstChild)).toEqual({ code: 0, signal: null });
      firstChild = undefined;

      const secondRun = await startSupervisor(env, socketPath, fixture);
      secondChild = secondRun.child;
      const secondStatus = await waitForStatus(socketPath, secondChild, secondRun.output, lifecycleDeadline, logPath);
      expect(secondStatus.cdpUrl).toBe(cdpUrl);
      expect(secondStatus.cdp).toBe('ready');
      const secondDiscoveryResponse = await fetch(`${cdpUrl}/json/version`);
      expect(secondDiscoveryResponse.status).toBe(200);
      const secondDiscovery = await secondDiscoveryResponse.json() as { webSocketDebuggerUrl?: unknown };
      expect(typeof secondDiscovery.webSocketDebuggerUrl).toBe('string');
      expect((secondDiscovery.webSocketDebuggerUrl as string).startsWith(`ws://127.0.0.1:${cdpPort}/devtools/browser/`)).toBe(true);
      expect(secondDiscovery.webSocketDebuggerUrl).not.toBe(firstWebSocketUrl);
      clientAfterRestart = await chromium.connectOverCDP(cdpUrl);
      trackClient(fixture, clientAfterRestart);
      const pageAfterRestart = await clientPage(clientAfterRestart, baseUrl, fixtureId, 'after-restart');
      expect(await pageAfterRestart.evaluate(() => document.cookie)).toContain('s1_shared_cookie=after-client-mutation');
      expect(await findFixturePage(clientAfterRestart.contexts()[0]!, baseUrl, fixtureId, 'after-restart')).toBe(pageAfterRestart);
      await closeClient(clientAfterRestart);
      clientAfterRestart = undefined;
      expect(await closeSupervisor(socketPath, secondChild)).toEqual({ code: 0, signal: null });
      secondChild = undefined;
    } catch (cause) {
      testFailed = true;
      testFailure = cause;
      throw cause;
    } finally {
      const cleanupFailures: unknown[] = [];
      for (const browser of [clientAfterRestart, clientAfterDetach, clientTwo, clientOne]) {
        if (browser === undefined) continue;
        try { await closeClient(browser); }
        catch (cause) { cleanupFailures.push(cause); }
      }
      for (const child of [firstChild, secondChild]) {
        if (child !== undefined && !(await stopOwnedSupervisor(child))) {
          cleanupFailures.push(new Error(`fixture supervisor did not close; preserving ${fixture}`));
        }
      }
      if (web !== undefined) {
        try { await closeFixtureServer(web, fixture); }
        catch (cause) { cleanupFailures.push(cause); }
      }
      if (cleanupFailures.length > 0) {
        if (testFailed) throw new AggregateError([testFailure, ...cleanupFailures], `CDP lifecycle test failed and fixture cleanup was incomplete: ${fixture}`);
        throw new AggregateError(cleanupFailures, `CDP lifecycle fixture cleanup was incomplete: ${fixture}`);
      }
    }
  }, 60_000);
});

afterAll(async () => {
  const cleanupFailures: string[] = [];
  for (const browser of [...cdpClients]) {
    try { await closeClient(browser); }
    catch (cause) { cleanupFailures.push(`CDP client close failed: ${String(cause)}`); }
  }
  for (const child of [...supervisors]) {
    if (!(await stopOwnedSupervisor(child))) cleanupFailures.push(`supervisor failed to close; preserving ${supervisorFixtures.get(child) ?? 'unknown fixture'}`);
  }
  for (const [fixture, resources] of fixtures) {
    if (resources.server !== undefined) {
      try { await closeFixtureServer(resources.server, fixture); }
      catch (cause) { cleanupFailures.push(`HTTP fixture server close failed for ${fixture}: ${String(cause)}`); }
    }
    if (resources.clients.size > 0 || resources.children.size > 0) {
      cleanupFailures.push(`owned browser resources remain for ${fixture}; preserving fixture`);
      continue;
    }
    try {
      await rm(fixture, { recursive: true, force: true });
    } catch (cause) { cleanupFailures.push(`fixture removal failed for ${fixture}: ${String(cause)}`); }
    if (!cleanupFailures.some((message) => message.includes(fixture) && message.includes('preserving fixture'))) fixtures.delete(fixture);
  }
  if (cleanupFailures.length > 0) throw new AggregateError(cleanupFailures.map((message) => new Error(message)), cleanupFailures.join('\n'));
});
