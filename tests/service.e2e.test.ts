import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { access, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { chromium } from 'playwright';
import { discoverOwnedCdp } from '../src/socket.js';

const repositoryRoot = process.cwd();
const cliPath = resolve(repositoryRoot, 'dist', 'cli.js');
const testHome = process.env.HOME ?? homedir();
const userUnitDirectory = join(testHome, '.config', 'systemd', 'user');
const fixtures = new Set<string>();
const linkedUnits = new Map<string, string>();
const fixtureScratchRoot = resolve(tmpdir());

function run(file: string, args: string[], env: NodeJS.ProcessEnv = process.env, expectedCode = 0): Promise<string> {
  return new Promise((resolveOutput, reject) => {
    const child = spawn(file, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === expectedCode) resolveOutput(stdout);
      else reject(new Error(`${file} ${args.join(' ')} exited code=${code ?? 'null'} signal=${signal ?? 'null'}: ${stdout.trim()} ${stderr.trim()}`));
    });
  });
}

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
    const paths = [`/tmp/.X11-unix/X${number}`, `/tmp/.X${number}-lock`];
    const available = await Promise.all(paths.map(async (path) => {
      try { await lstat(path); return false; }
      catch (cause) {
        if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return true;
        throw cause;
      }
    }));
    if (available.every(Boolean)) return `:${number}`;
  }
  throw new Error('unable to select an unused X11 display');
}

async function waitForDisplay(display: string, env: NodeJS.ProcessEnv, xvfb: ReturnType<typeof spawn>, xvfbPid: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  let lastProbe = 'xdpyinfo has not run';
  const exitError = (): Error => new Error(`fixture Xvfb exited before display ${display} became ready; PID=${xvfbPid} exitCode=${xvfb.exitCode ?? 'null'} signalCode=${xvfb.signalCode ?? 'null'}; ${lastProbe}`);
  while (Date.now() < deadline) {
    if (xvfb.exitCode !== null || xvfb.signalCode !== null) throw exitError();
    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((resolveProbe, rejectProbe) => {
      const probe = spawn('xdpyinfo', ['-display', display], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      probe.stdout.setEncoding('utf8');
      probe.stderr.setEncoding('utf8');
      probe.stdout.on('data', (chunk: string) => { stdout += chunk; });
      probe.stderr.on('data', (chunk: string) => { stderr += chunk; });
      probe.once('error', rejectProbe);
      probe.once('close', (code, signal) => resolveProbe({ code, signal, stdout, stderr }));
    });
    if (result.code === 0) return;
    lastProbe = `xdpyinfo exited code=${result.code ?? 'null'} signal=${result.signal ?? 'null'}: ${result.stdout.trim()} ${result.stderr.trim()}`;
    if (xvfb.exitCode !== null || xvfb.signalCode !== null) throw exitError();
    await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, Math.min(50, Math.max(0, deadline - Date.now()))));
  }
  throw new Error(`timed out waiting for display ${display} readiness after 5000ms; Xvfb PID=${xvfbPid} exitCode=${xvfb.exitCode ?? 'null'} signalCode=${xvfb.signalCode ?? 'null'}; ${lastProbe}`);
}

function parseProperties(text: string): Map<string, string> {
  return new Map(text.trim().split(/\r?\n/u).map((line) => {
    const separator = line.indexOf('=');
    return separator < 0 ? [line, ''] : [line.slice(0, separator), line.slice(separator + 1)];
  }));
}

async function cgroupProcesses(group: string): Promise<number[]> {
  const collect = async (path: string): Promise<number[]> => {
    const contents = await readFile(join(path, 'cgroup.procs'), 'utf8');
    const direct = contents.trim() === '' ? [] : contents.trim().split(/\s+/u).map(Number);
    const children = await readdir(path, { withFileTypes: true });
    for (const child of children) if (child.isDirectory()) direct.push(...await collect(join(path, child.name)));
    return direct;
  };
  return collect(`/sys/fs/cgroup${group}`);
}

async function assertPortReleased(port: number): Promise<void> {
  const server = createServer();
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolveListen());
  });
  await new Promise<void>((resolveClose, reject) => server.close((cause) => cause ? reject(cause) : resolveClose()));
}

async function readUnit(unit: string): Promise<Map<string, string>> {
  const output = await run('systemctl', ['--user', 'show', unit, '--property=LoadState', '--property=ActiveState', '--property=MainPID', '--property=FragmentPath', '--property=ExecStart', '--property=Restart', '--property=KillMode', '--property=ControlGroup', '--property=InvocationID', '--property=NRestarts', '--property=Result', '--property=ExecMainCode', '--property=ExecMainStatus']);
  return parseProperties(output);
}

async function ownedProcessIdentity(pid: number): Promise<{ executable: string; parent: number; startTime: string; cgroup: string }> {
  const [stat, executable, cgroup] = await Promise.all([readFile(`/proc/${pid}/stat`, 'utf8'), readlink(`/proc/${pid}/exe`), readFile(`/proc/${pid}/cgroup`, 'utf8')]);
  const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/u);
  expect(Number(stat.slice(0, stat.indexOf(' ')))).toBe(pid);
  expect(fields[0]).not.toBe('Z');
  return { executable, parent: Number(fields[1]), startTime: fields[19]!, cgroup: cgroup.trim() };
}

async function directOwnedServiceProcess(supervisorPid: number, cgroup: string, name: 'Xvfb' | 'x11vnc', expectedArgs: string[]): Promise<{ pid: number; identity: Awaited<ReturnType<typeof ownedProcessIdentity>> }> {
  const matches: Array<{ pid: number; identity: Awaited<ReturnType<typeof ownedProcessIdentity>> }> = [];
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/u.test(entry)) continue;
    const pid = Number(entry);
    if (pid === supervisorPid) continue;
    try {
      const identity = await ownedProcessIdentity(pid);
      if (identity.parent !== supervisorPid || identity.cgroup.split(':').at(-1) !== cgroup) continue;
      if (!new RegExp(`(?:^|/)${name}$`, 'u').test(identity.executable)) continue;
      const command = await readFile(`/proc/${pid}/cmdline`);
      const args = command.toString('utf8').split('\0').filter((argument) => argument !== '');
      expect(command.at(-1)).toBe(0);
      expect(args[0]).toBe(name);
      expect(args.slice(1)).toEqual(expectedArgs);
      matches.push({ pid, identity });
    } catch (cause) {
      if (!(cause instanceof Error && 'code' in cause && ['EACCES', 'ENOENT', 'EPERM'].includes(String(cause.code)))) throw cause;
    }
  }
  expect(matches).toHaveLength(1);
  return matches[0]!;
}

async function cgroupProcessIdentities(group: string): Promise<Array<{ pid: number; identity: Awaited<ReturnType<typeof ownedProcessIdentity>> }>> {
  const identities: Array<{ pid: number; identity: Awaited<ReturnType<typeof ownedProcessIdentity>> }> = [];
  for (const pid of await cgroupProcesses(group)) {
    try { identities.push({ pid, identity: await ownedProcessIdentity(pid) }); }
    catch (cause) {
      if (!(cause instanceof Error && 'code' in cause && ['ENOENT', 'ESRCH'].includes(String(cause.code)))) throw cause;
    }
  }
  return identities;
}

async function expectProcessIncarnationsGone(processes: Array<{ pid: number; identity: Awaited<ReturnType<typeof ownedProcessIdentity>> }>): Promise<void> {
  for (const { pid, identity } of processes) {
    const current = await ownedProcessIdentity(pid).catch((cause: unknown) => {
      if (cause instanceof Error && 'code' in cause && ['ENOENT', 'ESRCH'].includes(String(cause.code))) return undefined;
      throw cause;
    });
    expect(current === undefined || current.startTime !== identity.startTime).toBe(true);
  }
}

async function ownedFixtureProcesses(profileDir: string, mainPid: number): Promise<number[]> {
  const found: number[] = [];
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/u.test(entry)) continue;
    const pid = Number(entry);
    if (pid === mainPid) continue;
    try {
      const [command, executable] = await Promise.all([readFile(`/proc/${pid}/cmdline`), readlink(`/proc/${pid}/exe`)]);
      const rawCommand = command.toString('utf8');
      const args = rawCommand.split('\0').filter((argument) => argument !== '');
      const flattenedProfile = rawCommand.includes(` --user-data-dir=${profileDir} `)
        || rawCommand.startsWith(`--user-data-dir=${profileDir} `);
      if (/(?:^|\/)chrome(?:-headless-shell)?$/u.test(executable)
        && (args.includes(`--user-data-dir=${profileDir}`) || flattenedProfile)) found.push(pid);
    } catch (cause) {
      if (!(cause instanceof Error && 'code' in cause && ['EACCES', 'ENOENT', 'EPERM'].includes(String(cause.code)))) throw cause;
    }
  }
  return found;
}

async function assertOwnedBrowserIdentity(pid: number, supervisorPid: number, executable: string, profileDir: string, port: number): Promise<void> {
  const [command, actualExecutable] = await Promise.all([
    readFile(`/proc/${pid}/cmdline`),
    readlink(`/proc/${pid}/exe`),
  ]);
  const args = command.toString('utf8').split('\0').filter((argument) => argument !== '');
  const flattened = args.length === 1 && args[0]!.startsWith(`${executable} `);
  expect(command.at(-1)).toBe(0);
  expect(actualExecutable).toBe(executable);
  expect(args.length > 1 || flattened).toBe(true);
  if (flattened) expect(args[0]!.startsWith(`${executable} `)).toBe(true);
  else expect(args[0]).toBe(executable);
  const exactSwitchCount = (name: string, value: string): number => {
    if (!flattened) {
      let count = 0;
      for (let index = 0; index < args.length; index += 1) {
        if (args[index] === `${name}=${value}`) count += 1;
        else if (args[index] === name) {
          if (args[index + 1] === value) count += 1;
          index += 1;
        }
      }
      return count;
    }
    const commandLine = args[0]!;
    const literal = `${name}=${value}`;
    let count = 0;
    let offset = 0;
    while ((offset = commandLine.indexOf(literal, offset)) >= 0) {
      const before = offset === 0 ? '' : commandLine[offset - 1]!;
      const after = commandLine[offset + literal.length] ?? '';
      if ((before === ' ' || before === '') && (after === ' ' || after === '')) count += 1;
      offset += literal.length;
    }
    return count;
  };
  expect(exactSwitchCount('--user-data-dir', profileDir)).toBe(1);
  expect(exactSwitchCount('--remote-debugging-port', String(port))).toBe(1);
  expect(exactSwitchCount('--remote-debugging-address', '127.0.0.1')).toBe(1);
  const hasType = flattened
    ? /(?:^| )--type(?:=| |$)/u.test(args[0]!)
    : args.some((argument) => argument === '--type' || argument.startsWith('--type='));
  expect(hasType).toBe(false);
  const busTarget = await lstat('/dev/null', { bigint: true });
  expect(busTarget.isCharacterDevice()).toBe(true);
  expect(busTarget.isSocket()).toBe(false);
  expect(busTarget.uid).toBe(0n);
  expect(busTarget.mode & 0o777n).toBe(0o666n);
  expect(busTarget.rdev).toBe(259n);
  let current = pid;
  const seen = new Set<number>();
  for (let depth = 0; depth < 64 && current > 1; depth += 1) {
    if (current === supervisorPid) return;
    expect(seen.has(current)).toBe(false);
    seen.add(current);
    const stat = await readFile(`/proc/${current}/stat`, 'utf8');
    expect(Number(stat.slice(0, stat.indexOf(' ')))).toBe(current);
    const close = stat.lastIndexOf(')');
    expect(close).toBeGreaterThan(0);
    const parent = Number(stat.slice(close + 2).trim().split(/\s+/u)[1]);
    expect(Number.isInteger(parent) && parent > 0 && parent !== current).toBe(true);
    current = parent;
  }
  expect(current).toBe(supervisorPid);
}

describe('managed CLI service lifecycle', () => {
  it.each(['Chromium', 'Xvfb', 'x11vnc'] as const)('restarts after an actual owned %s crash and keeps the unit stopped', async (criticalRole) => {
    await mkdir(fixtureScratchRoot, { recursive: true, mode: 0o700 });
    const fixture = await mkdtemp(join(fixtureScratchRoot, 'sbe2e-'));
    fixtures.add(fixture);
    const unit = `shared-browser-cdp-test-${randomUUID().replaceAll('-', '')}.service`;
    const unitFile = join(fixture, unit);
    const managerLink = join(userUnitDirectory, unit);
    const display = await freeDisplay();
    const socketPath = join(fixture, 'c.sock');
    expect(Buffer.byteLength(socketPath)).toBeLessThan(108);
    const cdpPort = await freePort();
    const vncPort = await freePort();
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: join(fixture, 'home'),
      HERMES_HOME: join(fixture, 'hermes'),
      TMPDIR: process.env.TMPDIR ?? fixtureScratchRoot,
      PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), '.cache', 'ms-playwright'),
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
      DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
      DISPLAY: display,
      VNC_PORT: String(vncPort),
      BROWSER_CDP_PORT: String(cdpPort),
      BROWSER_PROFILE_DIR: join(fixture, 'profile'),
      BROWSER_CONTROL_SOCKET: socketPath,
      LOG_FILE: join(fixture, 'runtime', 'service.log'),
      PID_FILE: join(fixture, 'runtime', 'service.pid'),
      SHARED_BROWSER_TEST_UNIT: unit,
      SHARED_BROWSER_TEST_UNIT_PATH: unitFile,
      SHARED_BROWSER_LOCAL: '0',
    };
    const envFile = join(fixture, 'service.env');
    const serviceEnv = Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)
      .map(([key, value]) => `${key}=${value}`).join('\n');
    const node = process.execPath;
    const unitContents = [
      '[Unit]',
      'Description=Isolated Shared Browser CDP lifecycle test',
      'StartLimitIntervalSec=300',
      'StartLimitBurst=5',
      '',
      '[Service]',
      'Type=simple',
      `WorkingDirectory=${repositoryRoot}`,
      `EnvironmentFile=${envFile}`,
      `ExecStart=${node} ${cliPath} start --supervisor`,
      'Restart=on-failure',
      'RestartSec=2s',
      'KillMode=control-group',
      'TimeoutStopSec=20s',
      'UMask=0077',
      '',
    ].join('\n');
    let linked = false;
    try {
      await mkdir(join(fixture, 'home'), { recursive: true });
      await mkdir(join(fixture, 'hermes'), { recursive: true });
      await mkdir(userUnitDirectory, { recursive: true });
      await expect(lstat(managerLink)).rejects.toMatchObject({ code: 'ENOENT' });
      await writeFile(envFile, `${serviceEnv}\n`, { mode: 0o600 });
      await writeFile(unitFile, unitContents, { mode: 0o600 });
      await run('systemctl', ['--user', 'link', unitFile]);
      linked = true;
      linkedUnits.set(unit, unitFile);
      await run('systemctl', ['--user', 'daemon-reload']);
      const linkedReadback = await readUnit(unit);
      expect(linkedReadback.get('LoadState')).toBe('loaded');
      expect(await realpath(linkedReadback.get('FragmentPath')!)).toBe(await realpath(unitFile));

      const started = JSON.parse(await run(node, [cliPath, 'start'], env)) as Record<string, unknown>;
      expect(started).toMatchObject({ ok: true, state: 'running', service: 'managed', systemd: 'active', mode: 'vnc', chromium: 'running', cdp: 'ready', xvfb: 'running', x11vnc: 'running' });
      const status = JSON.parse(await run(node, [cliPath, 'status'], env)) as Record<string, unknown>;
      expect(status).toMatchObject({ ok: true, state: 'running', service: 'managed', systemd: 'active', mode: 'vnc', chromium: 'running', cdp: 'ready' });
      let properties = await readUnit(unit);
      let mainPid = Number(properties.get('MainPID'));
      const originalMainPid = mainPid;
      let managedStopResult: Record<string, unknown> | undefined;
      expect(properties.get('LoadState')).toBe('loaded');
      expect(properties.get('ActiveState')).toBe('active');
      expect(properties.get('Restart')).toBe('on-failure');
      expect(properties.get('KillMode')).toBe('control-group');
      expect(await realpath(properties.get('FragmentPath')!)).toBe(await realpath(unitFile));
      expect(properties.get('ExecStart')).toContain(`argv[]=${node} ${cliPath} start --supervisor`);
      expect(status.supervisorPid).toBe(mainPid);
      expect(started.supervisorPid).toBe(mainPid);
      const pidRecord = JSON.parse(await readFile(env.PID_FILE!, 'utf8')) as { pid?: unknown; executable?: unknown; args?: unknown[]; profileDir?: unknown; socketPath?: unknown };
      expect(pidRecord).toMatchObject({ pid: mainPid, executable: node, args: [node, cliPath, 'start', '--supervisor'], profileDir: env.BROWSER_PROFILE_DIR, socketPath });
      const fixtureBrowser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
      try {
        const rejected = await discoverOwnedCdp(cdpPort + 1, fixtureBrowser, env.BROWSER_PROFILE_DIR!, mainPid, 100)
          .then(() => false, () => true);
        expect(rejected).toBe(true);
        const wrongProfile = await discoverOwnedCdp(cdpPort, fixtureBrowser, join(fixture, 'wrong-profile'), mainPid, 100)
          .then(() => false, () => true);
        expect(wrongProfile).toBe(true);
        const wrongSupervisor = await discoverOwnedCdp(cdpPort, fixtureBrowser, env.BROWSER_PROFILE_DIR!, 1, 100)
          .then(() => false, () => true);
        expect(wrongSupervisor).toBe(true);
        const matchingProfile = await discoverOwnedCdp(cdpPort, fixtureBrowser, env.BROWSER_PROFILE_DIR!, mainPid, 100);
        expect(matchingProfile.pid).toBeGreaterThan(1);
        expect(matchingProfile.pid).not.toBe(mainPid);
        const chromiumExecutable = await readlink(`/proc/${matchingProfile.pid}/exe`);
        expect(/(?:^|\/)chrome(?:-headless-shell)?$/u.test(chromiumExecutable)).toBe(true);
        await assertOwnedBrowserIdentity(matchingProfile.pid, mainPid, chromiumExecutable, env.BROWSER_PROFILE_DIR!, cdpPort);

        const firstDiscoveryResponse = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
        expect(firstDiscoveryResponse.status).toBe(200);
        const firstDiscovery = await firstDiscoveryResponse.json() as { webSocketDebuggerUrl?: unknown };
        expect(typeof firstDiscovery.webSocketDebuggerUrl).toBe('string');
        const managedLocalConflict = JSON.parse(await run(node, [cliPath, 'start', '--local'], env, 1)) as Record<string, unknown>;
        expect(managedLocalConflict).toMatchObject({ ok: false, error: expect.stringContaining('stop it before switching modes') });
        expect(Number((await readUnit(unit)).get('MainPID'))).toBe(mainPid);
        const idempotentStart = JSON.parse(await run(node, [cliPath, 'start'], env)) as Record<string, unknown>;
        expect(idempotentStart.supervisorPid).toBe(mainPid);
        expect(Number((await readUnit(unit)).get('MainPID'))).toBe(mainPid);
        const controlGroup = properties.get('ControlGroup')!;
        const originalOwnedProcesses = await cgroupProcessIdentities(controlGroup);
        expect(originalOwnedProcesses.some(({ pid }) => pid === mainPid)).toBe(true);
        const browserIdentity = await ownedProcessIdentity(matchingProfile.pid);
        expect(browserIdentity.parent).toBeGreaterThan(1);
        if (browserIdentity.cgroup.split(':').at(-1) !== controlGroup) throw new Error(`fixture Chromium cgroup mismatch: ${JSON.stringify({ pid: matchingProfile.pid, actual: browserIdentity.cgroup, expected: controlGroup })}`);
        const parentIdentity = await ownedProcessIdentity(browserIdentity.parent);
        if (parentIdentity.executable !== node || parentIdentity.cgroup !== browserIdentity.cgroup) throw new Error(`fixture Chromium parent mismatch: ${JSON.stringify({ pid: matchingProfile.pid, parent: browserIdentity.parent, parentExecutable: parentIdentity.executable, expectedExecutable: node, browserCgroup: browserIdentity.cgroup, parentCgroup: parentIdentity.cgroup })}`);
        const expectedArgs = criticalRole === 'Xvfb'
          ? [display, '-screen', '0', '1680x945x24', '-nolisten', 'tcp']
          : ['-display', display, '-rfbport', String(vncPort), '-localhost', '-nopw', '-forever', '-shared', '-noxrecord', '-ncache', '10', '-ncache_cr'];
        const crashedProcess = criticalRole === 'Chromium'
          ? { pid: matchingProfile.pid, identity: browserIdentity }
          : await directOwnedServiceProcess(mainPid, controlGroup, criticalRole, expectedArgs);
        expect(originalOwnedProcesses.some(({ pid, identity }) => pid === crashedProcess.pid && identity.startTime === crashedProcess.identity.startTime)).toBe(true);
        await fixtureBrowser.close();
        const identityBeforeSignal = await ownedProcessIdentity(crashedProcess.pid);
        expect(identityBeforeSignal).toEqual(crashedProcess.identity);
        if (criticalRole === 'Chromium') {
          expect(identityBeforeSignal.parent).toBe(mainPid);
          await assertOwnedBrowserIdentity(matchingProfile.pid, mainPid, chromiumExecutable, env.BROWSER_PROFILE_DIR!, cdpPort);
        } else {
          const sameOwnedProcess = await directOwnedServiceProcess(mainPid, controlGroup, criticalRole, expectedArgs);
          expect(sameOwnedProcess).toEqual(crashedProcess);
        }
        const finalIdentity = await ownedProcessIdentity(crashedProcess.pid);
        expect(finalIdentity).toEqual(crashedProcess.identity);
        if (finalIdentity.cgroup.split(':').at(-1) !== controlGroup) throw new Error(`fixture ${criticalRole} cgroup changed before signal`);
        process.kill(crashedProcess.pid, 'SIGKILL');

        const restartDeadline = Date.now() + 25_000;
        let restarted: Map<string, string> | undefined;
        let restartedStatus: Record<string, unknown> | undefined;
        let restartDiscovery: { webSocketDebuggerUrl?: unknown } | undefined;
        let observedExitCode = false;
        while (Date.now() < restartDeadline) {
          const current = await readUnit(unit);
          observedExitCode ||= current.get('Result') === 'exit-code' && current.get('ExecMainCode') === 'exited' && current.get('ExecMainStatus') === '1';
          if (current.get('ActiveState') === 'active' && Number(current.get('MainPID')) > 1
            && Number(current.get('MainPID')) !== originalMainPid
            && Number(current.get('NRestarts')) > Number(properties.get('NRestarts'))
            && current.get('InvocationID') !== properties.get('InvocationID')) {
            const status = await run(node, [cliPath, 'status'], env).then((text) => JSON.parse(text) as Record<string, unknown>, () => undefined);
            if (status?.state === 'running' && status.cdp === 'ready' && status.chromium === 'running'
              && status.xvfb === 'running' && status.x11vnc === 'running'
              && status.supervisorPid === Number(current.get('MainPID'))) {
              const response = await fetch(`http://127.0.0.1:${cdpPort}/json/version`, { signal: AbortSignal.timeout(1_000) }).catch(() => undefined);
              if (response?.status === 200) {
                const discovery = await response.json() as { webSocketDebuggerUrl?: unknown };
                if (typeof discovery.webSocketDebuggerUrl === 'string'
                  && discovery.webSocketDebuggerUrl.startsWith(`ws://127.0.0.1:${cdpPort}/devtools/browser/`)) {
                  restarted = current;
                  restartedStatus = status;
                  restartDiscovery = discovery;
                  break;
                }
              }
            }
          }
          await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
        }
        expect(restarted).toBeDefined();
        expect(restartedStatus).toMatchObject({ state: 'running', cdp: 'ready', chromium: 'running', mode: 'vnc' });
        expect(restartDiscovery?.webSocketDebuggerUrl).not.toBe(firstDiscovery.webSocketDebuggerUrl);
        expect(Number(restarted!.get('NRestarts'))).toBe(Number(properties.get('NRestarts')) + 1);
        expect(restarted!.get('InvocationID')).not.toBe(properties.get('InvocationID'));
        const currentOwnedProcesses = await cgroupProcessIdentities(controlGroup);
        await expectProcessIncarnationsGone(originalOwnedProcesses);
        expect(currentOwnedProcesses.some(({ pid, identity }) => originalOwnedProcesses.some((old) => old.pid === pid && old.identity.startTime === identity.startTime))).toBe(false);
        await expectProcessIncarnationsGone(originalOwnedProcesses);
        const crashJournal = await run('journalctl', ['--user', '-u', unit, '-n', '80', '--no-pager']);
        expect(observedExitCode || crashJournal.includes("Failed with result 'exit-code'")).toBe(true);
        expect(crashJournal).toMatch(/Main process exited, code=exited, status=1\/FAILURE/u);
        properties = restarted!;
        mainPid = Number(properties.get('MainPID'));
        expect(properties.get('ControlGroup')).toBe(controlGroup);

        if (criticalRole === 'Chromium') {
          const cookieName = 'managed-stop-persistence';
          const cookieValue = 'synthetic-persistent-cookie';
          const persistenceBrowser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
          const persistenceContext = persistenceBrowser.contexts()[0];
          if (persistenceContext === undefined) throw new Error('managed persistent default context is unavailable');
          await persistenceContext.addCookies([{ name: cookieName, value: cookieValue, url: 'https://persistence.test/', expires: Math.floor(Date.now() / 1000) + 3_600 }]);
          expect(await persistenceContext.cookies('https://persistence.test/')).toEqual(expect.arrayContaining([
            expect.objectContaining({ name: cookieName, value: cookieValue, expires: expect.any(Number) }),
          ]));
          await persistenceBrowser.close();

          const persistentProcesses = await cgroupProcessIdentities(controlGroup);
          expect(persistentProcesses.some(({ pid }) => pid === mainPid)).toBe(true);
          const restartsBeforeStop = properties.get('NRestarts');
          const gracefulStop = JSON.parse(await run(node, [cliPath, 'stop'], env)) as Record<string, unknown>;
          expect(gracefulStop).toMatchObject({ ok: true, command: 'stop', state: 'stopped', service: 'managed' });
          let gracefullyStopped = await readUnit(unit);
          expect(gracefullyStopped.get('ActiveState')).toBe('inactive');
          expect(gracefullyStopped.get('MainPID')).toBe('0');
          expect(gracefullyStopped.get('NRestarts')).toBeDefined();
          expect(Number(gracefullyStopped.get('NRestarts'))).toBeLessThanOrEqual(Number(restartsBeforeStop));
          const stoppedRestarts = gracefullyStopped.get('NRestarts');
          await new Promise((resolveDelay) => setTimeout(resolveDelay, 2_500));
          gracefullyStopped = await readUnit(unit);
          expect(gracefullyStopped.get('ActiveState')).toBe('inactive');
          expect(gracefullyStopped.get('MainPID')).toBe('0');
          expect(gracefullyStopped.get('NRestarts')).toBe(stoppedRestarts);
          try { expect(await cgroupProcesses(controlGroup)).toEqual([]); }
          catch (cause) {
            if (!(cause instanceof Error && 'code' in cause && cause.code === 'ENOENT')) throw cause;
            await expect(access(`/sys/fs/cgroup${controlGroup}`)).rejects.toMatchObject({ code: 'ENOENT' });
          }
          await expectProcessIncarnationsGone(persistentProcesses);
          await expect(access(socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
          await expect(access(env.PID_FILE!)).rejects.toMatchObject({ code: 'ENOENT' });
          await assertPortReleased(cdpPort);
          await assertPortReleased(vncPort);
          expect(await ownedFixtureProcesses(env.BROWSER_PROFILE_DIR!, mainPid)).toEqual([]);

          const restartedByCli = JSON.parse(await run(node, [cliPath, 'start'], env)) as Record<string, unknown>;
          expect(restartedByCli).toMatchObject({ ok: true, state: 'running', service: 'managed', systemd: 'active', mode: 'vnc', chromium: 'running', cdp: 'ready', xvfb: 'running', x11vnc: 'running' });
          const afterExplicitRestart = await readUnit(unit);
          expect(afterExplicitRestart.get('ActiveState')).toBe('active');
          expect(Number(afterExplicitRestart.get('MainPID'))).toBeGreaterThan(1);
          expect(Number(afterExplicitRestart.get('MainPID'))).not.toBe(mainPid);
          expect(restartedByCli.supervisorPid).toBe(Number(afterExplicitRestart.get('MainPID')));
          const newDiscoveryResponse = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
          expect(newDiscoveryResponse.status).toBe(200);
          const newDiscovery = await newDiscoveryResponse.json() as { webSocketDebuggerUrl?: unknown };
          expect(typeof newDiscovery.webSocketDebuggerUrl).toBe('string');
          expect(newDiscovery.webSocketDebuggerUrl).not.toBe(restartDiscovery?.webSocketDebuggerUrl);
          const verificationBrowser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
          try {
            const verificationContext = verificationBrowser.contexts()[0];
            if (verificationContext === undefined) throw new Error('restarted managed persistent default context is unavailable');
            expect(await verificationContext.cookies('https://persistence.test/')).toEqual(expect.arrayContaining([
              expect.objectContaining({ name: cookieName, value: cookieValue, expires: expect.any(Number) }),
            ]));
          } finally { await verificationBrowser.close(); }

          const readyStatus = JSON.parse(await run(node, [cliPath, 'status'], env)) as Record<string, unknown>;
          expect(readyStatus).toMatchObject({ ok: true, service: 'managed', state: 'running', systemd: 'active', supervisorPid: Number(afterExplicitRestart.get('MainPID')) });
          properties = afterExplicitRestart;
          mainPid = Number(afterExplicitRestart.get('MainPID'));
          const socketIdentity = await lstat(socketPath);
          expect(socketIdentity.isSocket()).toBe(true);
          expect(process.getuid?.()).toBeDefined();
          expect(socketIdentity.uid).toBe(process.getuid?.());
          expect(resolve(socketPath).startsWith(`${resolve(fixture)}/`)).toBe(true);
          const fallbackCookieName = cookieName;
          const fallbackBrowser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
          const fallbackContext = fallbackBrowser.contexts()[0];
          if (fallbackContext === undefined) throw new Error('managed missing-socket default context is unavailable');
          const fallbackSeedCookies = await fallbackContext.cookies('https://persistence.test/');
          const fallbackPersistenceCookie = fallbackSeedCookies.find(({ name }) => name === fallbackCookieName);
          expect(fallbackPersistenceCookie).toEqual(expect.objectContaining({ name: fallbackCookieName, value: cookieValue, expires: expect.any(Number) }));
          await fallbackBrowser.close();
          const fallbackProcesses = await cgroupProcessIdentities(controlGroup);
          const fallbackRestarts = afterExplicitRestart.get('NRestarts');
          const beforeMissingSocketStop = await readUnit(unit);
          expect(beforeMissingSocketStop.get('ActiveState')).toBe('active');
          expect(beforeMissingSocketStop.get('MainPID')).toBe(String(mainPid));
          await unlink(socketPath);
          await expect(access(socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
          const unavailableStatus = JSON.parse(await run(node, [cliPath, 'status'], env)) as Record<string, unknown>;
          expect(unavailableStatus).toMatchObject({ ok: false, error: 'browser service is not running', service: 'managed', systemd: 'active' });
          managedStopResult = JSON.parse(await run(node, [cliPath, 'stop'], env)) as Record<string, unknown>;
          expect(managedStopResult).toMatchObject({ ok: true, command: 'stop', state: 'stopped', service: 'managed' });
          const missingSocketStopped = await readUnit(unit);
          expect(missingSocketStopped.get('ActiveState')).toBe('inactive');
          expect(missingSocketStopped.get('MainPID')).toBe('0');
          expect(Number(missingSocketStopped.get('NRestarts'))).toBeLessThanOrEqual(Number(fallbackRestarts));
          await new Promise((resolveDelay) => setTimeout(resolveDelay, 2_500));
          const remainsStopped = await readUnit(unit);
          expect(remainsStopped.get('ActiveState')).toBe('inactive');
          expect(remainsStopped.get('MainPID')).toBe('0');
          expect(remainsStopped.get('NRestarts')).toBe(missingSocketStopped.get('NRestarts'));
          try { expect(await cgroupProcesses(controlGroup)).toEqual([]); }
          catch (cause) {
            if (!(cause instanceof Error && 'code' in cause && cause.code === 'ENOENT')) throw cause;
            await expect(access(`/sys/fs/cgroup${controlGroup}`)).rejects.toMatchObject({ code: 'ENOENT' });
          }
          await expectProcessIncarnationsGone(fallbackProcesses);
          await expect(access(socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
          await expect(access(env.PID_FILE!)).rejects.toMatchObject({ code: 'ENOENT' });
          await assertPortReleased(cdpPort);
          await assertPortReleased(vncPort);
          expect(await ownedFixtureProcesses(env.BROWSER_PROFILE_DIR!, mainPid)).toEqual([]);

          const restartedAfterMissingSocket = JSON.parse(await run(node, [cliPath, 'start'], env)) as Record<string, unknown>;
          expect(restartedAfterMissingSocket).toMatchObject({ ok: true, state: 'running', service: 'managed', systemd: 'active', mode: 'vnc', chromium: 'running', cdp: 'ready', xvfb: 'running', x11vnc: 'running' });
          const afterMissingSocketRestart = await readUnit(unit);
          expect(afterMissingSocketRestart.get('ActiveState')).toBe('active');
          expect(Number(afterMissingSocketRestart.get('MainPID'))).toBeGreaterThan(1);
          expect(Number(afterMissingSocketRestart.get('MainPID'))).not.toBe(mainPid);
          expect(restartedAfterMissingSocket.supervisorPid).toBe(Number(afterMissingSocketRestart.get('MainPID')));
          const fallbackDiscoveryResponse = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
          expect(fallbackDiscoveryResponse.status).toBe(200);
          const fallbackDiscovery = await fallbackDiscoveryResponse.json() as { webSocketDebuggerUrl?: unknown };
          expect(typeof fallbackDiscovery.webSocketDebuggerUrl).toBe('string');
          expect(fallbackDiscovery.webSocketDebuggerUrl).not.toBe(newDiscovery.webSocketDebuggerUrl);
          const fallbackVerificationBrowser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
          try {
            const fallbackVerificationContext = fallbackVerificationBrowser.contexts()[0];
            if (fallbackVerificationContext === undefined) throw new Error('restarted managed missing-socket default context is unavailable');
            const fallbackReadbackCookies = await fallbackVerificationContext.cookies('https://persistence.test/');
            const fallbackReadbackCookie = fallbackReadbackCookies.find(({ name }) => name === fallbackCookieName);
            expect(fallbackReadbackCookie).toEqual(fallbackPersistenceCookie);
          } finally { await fallbackVerificationBrowser.close(); }
          properties = afterMissingSocketRestart;
          mainPid = Number(afterMissingSocketRestart.get('MainPID'));
          managedStopResult = undefined;
        }
      } finally { await fixtureBrowser.close(); }

      const stopped = managedStopResult ?? JSON.parse(await run(node, [cliPath, 'stop'], env)) as Record<string, unknown>;
      expect(stopped).toMatchObject({ ok: true, command: 'stop', state: 'stopped', service: 'managed' });
      const afterStop = await readUnit(unit);
      expect(afterStop.get('ActiveState')).toBe('inactive');
      expect(afterStop.get('LoadState')).toBe('loaded');
      const restartsAfterStop = afterStop.get('NRestarts');
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 2_500));
      const stillStopped = await readUnit(unit);
      expect(stillStopped.get('ActiveState')).toBe('inactive');
      expect(stillStopped.get('MainPID')).toBe('0');
      expect(stillStopped.get('NRestarts')).toBe(restartsAfterStop);
      const cgroupPath = `/sys/fs/cgroup${properties.get('ControlGroup')!}`;
      try { expect(await cgroupProcesses(properties.get('ControlGroup')!)).toEqual([]); }
      catch (cause) {
        if (!(cause instanceof Error && 'code' in cause && cause.code === 'ENOENT')) throw cause;
        await expect(access(cgroupPath)).rejects.toMatchObject({ code: 'ENOENT' });
      }
      await expect(access(`/proc/${mainPid}`)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(access(socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(access(env.PID_FILE!)).rejects.toMatchObject({ code: 'ENOENT' });
      await assertPortReleased(cdpPort);
      await assertPortReleased(vncPort);
      expect(await ownedFixtureProcesses(env.BROWSER_PROFILE_DIR!, mainPid)).toEqual([]);
    } catch (cause) {
      const journal = await run('journalctl', ['--user', '-u', unit, '-n', '80', '--no-pager']).catch((error: unknown) => String(error));
      const serviceLog = await readFile(env.LOG_FILE!, 'utf8').catch(() => '');
      throw new Error(`${cause instanceof Error ? cause.message : String(cause)}\n${journal}\n${serviceLog}`);
    } finally {
      if (linked) {
        const unitPath = join(userUnitDirectory, unit);
        await run('systemctl', ['--user', 'stop', unit]).catch(() => undefined);
        const target = await readlink(unitPath).catch(() => undefined);
        if (target !== undefined && resolve(userUnitDirectory, target) === resolve(linkedUnits.get(unit) ?? unitFile)) await unlink(unitPath);
        await run('systemctl', ['--user', 'daemon-reload']);
        linkedUnits.delete(unit);
      }
    }
  }, 90_000);
});

describe('managed headed local CLI lifecycle', () => {
  it('starts and idempotently accepts an active systemd-owned local supervisor from bare start', async () => {
    await mkdir(fixtureScratchRoot, { recursive: true, mode: 0o700 });
    const fixture = await mkdtemp(join(fixtureScratchRoot, 'sbmanaged-local-'));
    fixtures.add(fixture);
    const unit = `shared-browser-cdp-test-${randomUUID().replaceAll('-', '')}.service`;
    const unitFile = join(fixture, unit);
    const managerLink = join(userUnitDirectory, unit);
    let xvfb: ReturnType<typeof spawn> | undefined;
    let xvfbClosed: Promise<void> | undefined;
    let linked = false;
    let supervisorPid: number | undefined;
    try {
      const displayValue = await freeDisplay();
      const xvfbProcess = spawn('Xvfb', [displayValue, '-screen', '0', '1024x768x24', '-nolisten', 'tcp', '-noreset', '-ac'], { stdio: 'ignore' });
      xvfb = xvfbProcess;
      xvfbClosed = new Promise<void>((resolveExit) => xvfbProcess.once('close', () => resolveExit()));
      const xvfbPid = xvfbProcess.pid;
      if (xvfbPid === undefined) throw new Error('fixture Xvfb did not expose its PID');
      const socketPath = join(fixture, 'runtime', 'c.sock');
      expect(Buffer.byteLength(socketPath)).toBeLessThan(108);
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        HOME: join(fixture, 'home'),
        HERMES_HOME: join(fixture, 'hermes'),
        TMPDIR: fixtureScratchRoot,
        XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
        PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), '.cache', 'ms-playwright'),
        DISPLAY: displayValue,
        XAUTHORITY: join(fixture, 'missing-xauthority'),
        DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
        VNC_PORT: String(await freePort()),
        BROWSER_CDP_PORT: String(await freePort()),
        BROWSER_PROFILE_DIR: join(fixture, 'profile'),
        BROWSER_CONTROL_SOCKET: socketPath,
        LOG_FILE: join(fixture, 'runtime', 'service.log'),
        PID_FILE: join(fixture, 'runtime', 'service.pid'),
        SHARED_BROWSER_TEST_UNIT: unit,
        SHARED_BROWSER_TEST_UNIT_PATH: unitFile,
        SHARED_BROWSER_LOCAL: '1',
      };
      const envFile = join(fixture, 'service.env');
      const serviceEnv = Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)
        .map(([key, value]) => `${key}=${value}`).join(String.fromCharCode(10));
      const unitContents = [
        '[Unit]',
        'Description=Isolated Shared Browser local lifecycle test',
        'StartLimitIntervalSec=300',
        'StartLimitBurst=5',
        '',
        '[Service]',
        'Type=simple',
        `WorkingDirectory=${repositoryRoot}`,
        `EnvironmentFile=${envFile}`,
        `ExecStart=${process.execPath} ${cliPath} start --supervisor`,
        'Restart=on-failure',
        'RestartSec=2s',
        'KillMode=control-group',
        'TimeoutStopSec=20s',
        'UMask=0077',
        '',
      ].join(String.fromCharCode(10));
      await mkdir(join(fixture, 'home'), { recursive: true });
      await mkdir(join(fixture, 'hermes'), { recursive: true });
      await mkdir(userUnitDirectory, { recursive: true });
      await expect(lstat(managerLink)).rejects.toMatchObject({ code: 'ENOENT' });
      await writeFile(envFile, `${serviceEnv}${String.fromCharCode(10)}`, { mode: 0o600 });
      await writeFile(unitFile, unitContents, { mode: 0o600 });
      await run('systemctl', ['--user', 'link', unitFile]);
      linked = true;
      linkedUnits.set(unit, unitFile);
      await run('systemctl', ['--user', 'daemon-reload']);
      const linkedReadback = await readUnit(unit);
      expect(linkedReadback.get('LoadState')).toBe('loaded');
      expect(await realpath(linkedReadback.get('FragmentPath')!)).toBe(await realpath(unitFile));
      await waitForDisplay(displayValue, env, xvfbProcess, xvfbPid);

      const clientEnv = { ...env, SHARED_BROWSER_LOCAL: '0' };
      const started = JSON.parse(await run(process.execPath, [cliPath, 'start'], clientEnv)) as Record<string, unknown>;
      expect(started).toMatchObject({ ok: true, state: 'running', service: 'managed', systemd: 'active', mode: 'local', chromium: 'running', cdp: 'ready', xvfb: 'not-used', x11vnc: 'not-used' });
      supervisorPid = Number(started.supervisorPid);
      expect(supervisorPid).toBe(Number((await readUnit(unit)).get('MainPID')));
      const pidRecord = JSON.parse(await readFile(env.PID_FILE!, 'utf8')) as Record<string, unknown>;
      expect(pidRecord).toMatchObject({ pid: supervisorPid, profileDir: env.BROWSER_PROFILE_DIR, socketPath });

      const repeated = JSON.parse(await run(process.execPath, [cliPath, 'start'], clientEnv)) as Record<string, unknown>;
      expect(repeated).toMatchObject({ ok: true, state: 'running', service: 'managed', systemd: 'active', mode: 'local', supervisorPid, cdp: 'ready' });
      expect(Number((await readUnit(unit)).get('MainPID'))).toBe(supervisorPid);

      const explicitLocal = JSON.parse(await run(process.execPath, [cliPath, 'start', '--local'], clientEnv)) as Record<string, unknown>;
      expect(explicitLocal).toMatchObject({ ok: true, service: 'managed', mode: 'local', supervisorPid });
    } finally {
      if (linked) await run('systemctl', ['--user', 'stop', unit]).catch(() => undefined);
      if (linked) {
        const target = await readlink(managerLink).catch(() => undefined);
        if (target !== undefined && resolve(userUnitDirectory, target) === resolve(unitFile)) await unlink(managerLink);
        await run('systemctl', ['--user', 'daemon-reload']).catch(() => undefined);
        linkedUnits.delete(unit);
      }
      if (xvfb !== undefined && xvfb.exitCode === null && xvfb.signalCode === null) xvfb.kill('SIGTERM');
      if (xvfb !== undefined && xvfb.exitCode === null && xvfb.signalCode === null) await xvfbClosed;
      if (supervisorPid !== undefined) await access(`/proc/${supervisorPid}`).then(() => { throw new Error(`fixture supervisor ${supervisorPid} survived cleanup`); }, () => undefined);
      fixtures.delete(fixture);
      await rm(fixture, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('native local CLI lifecycle', () => {
  it('starts idempotently, refuses mode switches without stopping, and stops the exact local supervisor', async () => {
    await mkdir(fixtureScratchRoot, { recursive: true, mode: 0o700 });
    const fixture = await mkdtemp(join(fixtureScratchRoot, 'sblocal-'));
    fixtures.add(fixture);
    const display = await freeDisplay();
    const xvfb = spawn('Xvfb', [display, '-screen', '0', '1024x768x24', '-nolisten', 'tcp', '-noreset', '-ac'], { stdio: 'ignore' });
    const xvfbPid = xvfb.pid;
    if (xvfbPid === undefined) throw new Error('fixture Xvfb did not expose its PID');
    const xvfbClosed = new Promise<void>((resolveExit) => xvfb.once('close', () => resolveExit()));
    let supervisorPid: number | undefined;
    const unit = `shared-browser-cdp-test-${randomUUID().replaceAll('-', '')}.service`;
    const cdpPort = await freePort();
    const vncPort = await freePort();
    const socketPath = join(fixture, 'runtime', 'c.sock');
    expect(Buffer.byteLength(socketPath)).toBeLessThan(108);
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: join(fixture, 'home'),
      HERMES_HOME: join(fixture, 'hermes'),
      TMPDIR: fixtureScratchRoot,
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
      XDG_CONFIG_HOME: join(fixture, 'xdg-config'),
      PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), '.cache', 'ms-playwright'),
      DISPLAY: display,
      XAUTHORITY: join(fixture, 'missing-xauthority'),
      DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
      VNC_PORT: String(vncPort),
      BROWSER_CDP_PORT: String(cdpPort),
      BROWSER_PROFILE_DIR: join(fixture, 'profile'),
      BROWSER_CONTROL_SOCKET: socketPath,
      LOG_FILE: join(fixture, 'runtime', 'service.log'),
      PID_FILE: join(fixture, 'runtime', 'service.pid'),
      SHARED_BROWSER_TEST_UNIT: unit,
      SHARED_BROWSER_TEST_UNIT_PATH: join(fixture, unit),
      SHARED_BROWSER_LOCAL: '0',
    };
    const node = process.execPath;
    try {
      await waitForDisplay(display, env, xvfb, xvfbPid);
      const started = JSON.parse(await run(node, [cliPath, 'start', '--local'], env)) as Record<string, unknown>;
      expect(started).toMatchObject({ ok: true, state: 'running', service: 'local', mode: 'local', chromium: 'running', cdp: 'ready', xvfb: 'not-used', x11vnc: 'not-used' });
      const mainPid = Number(started.supervisorPid);
      supervisorPid = mainPid;
      expect(mainPid).toBeGreaterThan(1);
      const idempotent = JSON.parse(await run(node, [cliPath, 'start', '--local'], env)) as Record<string, unknown>;
      expect(idempotent).toMatchObject({ ok: true, state: 'running', service: 'local', mode: 'local', supervisorPid: mainPid });
      expect(await access(`/proc/${mainPid}`).then(() => true, () => false)).toBe(true);

      const switchToManaged = JSON.parse(await run(node, [cliPath, 'start'], env, 1)) as Record<string, unknown>;
      expect(switchToManaged).toMatchObject({ ok: false, error: expect.stringContaining('stop it before switching modes') });
      expect(await access(`/proc/${mainPid}`).then(() => true, () => false)).toBe(true);
      const switchToLocal = JSON.parse(await run(node, [cliPath, 'start', '--local'], { ...env, SHARED_BROWSER_LOCAL: '1' })) as Record<string, unknown>;
      expect(switchToLocal.supervisorPid).toBe(mainPid);

      const status = JSON.parse(await run(node, [cliPath, 'status'], { ...env, DISPLAY: undefined, XAUTHORITY: undefined })) as Record<string, unknown>;
      expect(status).toMatchObject({ ok: true, state: 'running', service: 'local', mode: 'local', supervisorPid: mainPid, cdp: 'ready' });
      const logs = JSON.parse(await run(node, [cliPath, 'logs'], { ...env, DISPLAY: undefined, XAUTHORITY: undefined })) as Record<string, unknown>;
      expect(logs).toMatchObject({ ok: true, command: 'logs', logFile: env.LOG_FILE });
      expect(Array.isArray(logs.lines)).toBe(true);
      const discoveryResponse = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
      expect(discoveryResponse.status).toBe(200);
      const discovery = await discoveryResponse.json() as { webSocketDebuggerUrl?: unknown };
      expect(typeof discovery.webSocketDebuggerUrl).toBe('string');

      const stopped = JSON.parse(await run(node, [cliPath, 'stop'], { ...env, DISPLAY: undefined, XAUTHORITY: undefined })) as Record<string, unknown>;
      expect(stopped).toMatchObject({ ok: true, command: 'stop', state: 'stopped', service: 'local' });
      await expect(access(`/proc/${mainPid}`)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(access(socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(access(env.PID_FILE!)).rejects.toMatchObject({ code: 'ENOENT' });
      await assertPortReleased(cdpPort);
      await assertPortReleased(vncPort);
      expect(await ownedFixtureProcesses(env.BROWSER_PROFILE_DIR!, mainPid)).toEqual([]);
      await expect(fetch(`http://127.0.0.1:${cdpPort}/json/version`, { signal: AbortSignal.timeout(250) })).rejects.toThrow();
      expect(await access(`/proc/${xvfb.pid}`).then(() => true, () => false)).toBe(true);
      await run('xdpyinfo', ['-display', display], env);
    } finally {
      if (supervisorPid !== undefined && await access(`/proc/${supervisorPid}`).then(() => true, () => false)) {
        await run(node, [cliPath, 'stop'], { ...env, DISPLAY: undefined, XAUTHORITY: undefined });
        await expect(access(`/proc/${supervisorPid}`)).rejects.toMatchObject({ code: 'ENOENT' });
      }
      if (xvfb.exitCode === null && xvfb.signalCode === null) xvfb.kill('SIGTERM');
      if (xvfb.exitCode === null && xvfb.signalCode === null) await xvfbClosed;
      await expect(access(`/proc/${xvfb.pid}`)).rejects.toMatchObject({ code: 'ENOENT' });
      fixtures.delete(fixture);
      await rm(fixture, { recursive: true, force: true });
    }
  }, 45_000);
});

afterAll(async () => {
  const remaining = [...linkedUnits.entries()];
  for (const [unit, unitFile] of remaining) {
    await run('systemctl', ['--user', 'stop', unit]).catch(() => undefined);
    const unitPath = join(userUnitDirectory, unit);
    const target = await readlink(unitPath).catch(() => undefined);
    if (target !== undefined && resolve(userUnitDirectory, target) === resolve(unitFile)) await unlink(unitPath);
    await run('systemctl', ['--user', 'daemon-reload']);
    linkedUnits.delete(unit);
  }
  for (const fixture of fixtures) {
    await rm(fixture, { recursive: true, force: true });
    fixtures.delete(fixture);
  }
});
