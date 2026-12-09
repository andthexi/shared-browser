import { readFileSync, realpathSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import { createConnection } from 'node:net';

import type { BrowserConfig } from './config.js';
import { verifyProcess } from './process-identity.js';
import type { ControlResponse } from './socket.js';

type Systemctl = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

interface ServiceProperties {
  loadState: string;
  activeState: string;
  mainPid: number;
  controlGroup: string;
  fragmentPath: string;
  execStart: string;
  restart: string;
  killMode: string;
}

function failure(message: string): ControlResponse { return { ok: false, error: message }; }

async function pathExists(path: string): Promise<boolean> {
  try { await lstat(path); return true; }
  catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return false;
    throw cause;
  }
}

async function invokeSystemctl(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveResult) => {
    const child = spawn('systemctl', ['--user', ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    let stdout = ''; let stderr = '';
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', (cause) => resolveResult({ code: 127, stdout, stderr: cause.message }));
    child.once('close', (code) => resolveResult({ code: code ?? 1, stdout, stderr }));
  });
}

function parseProperties(text: string): ServiceProperties {
  const fields = new Map(text.split(/\r?\n/u).map((line) => { const i = line.indexOf('='); return i < 0 ? [line, ''] : [line.slice(0, i), line.slice(i + 1)]; }));
  const get = (key: string): string => { const value = fields.get(key); if (value === undefined) throw new Error(`systemd omitted ${key} readback`); return value; };
  return { loadState: get('LoadState'), activeState: get('ActiveState'), mainPid: Number(fields.get('MainPID')),
    controlGroup: get('ControlGroup'), fragmentPath: get('FragmentPath'), execStart: get('ExecStart'), restart: get('Restart'), killMode: get('KillMode') };
}

export const productionUnitName = 'shared-browser.service';
export const fixtureUnitPattern = /^shared-browser-cdp-test-[0-9a-f]{32}\.service$/u;
export const validUnitPattern = /^[A-Za-z0-9][A-Za-z0-9:_.@-]{0,125}\.service$/u;

function quote(value: string): string {
  if (value.includes('\0') || value.includes('\n') || value.includes('\r')) throw new Error('systemd paths cannot contain newlines or NUL bytes');
  return `"${value.replaceAll('%', '%%').replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

function pathValue(value: string): string {
  if (value.includes('\0') || value.includes('\n') || value.includes('\r')) throw new Error('systemd paths cannot contain newlines or NUL bytes');
  return value.replaceAll('%', '%%').replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll(' ', '\\x20').replaceAll('\t', '\\x09');
}

function serviceExecutable(path: string): string {
  const executable = realpathSync(path);
  if (!executable.startsWith('/') || /(?:^|\/)\.asdf\/shims\//u.test(executable)) throw new Error('service Node executable must be an absolute stable executable, not a version-manager shim');
  const info = statSync(executable);
  if (!info.isFile()) throw new Error('service Node executable is not a file');
  return executable;
}

function serviceProjectRoot(path: string): string {
  const root = realpathSync(path);
  if (!root.startsWith('/')) throw new Error('service checkout path must be absolute');
  return root;
}

export function renderServiceTemplate(templatePath: string, nodePath: string, checkoutPath: string): string {
  const template = readFileSync(templatePath, 'utf8');
  const executable = serviceExecutable(nodePath);
  const root = serviceProjectRoot(checkoutPath);
  const cliPath = resolve(root, 'dist', 'cli.js');
  const substitutions = new Map([
    ['@ROOT@', pathValue(root)],
    ['@PATH@', pathValue(`${dirname(executable)}:/usr/local/bin:/usr/bin:/bin`)],
    ['@NODE@', quote(executable)],
    ['@CLI@', quote(cliPath)],
  ]);
  let rendered = template;
  for (const [placeholder, value] of substitutions) rendered = rendered.replaceAll(placeholder, value);
  if (/@[A-Z]+@/u.test(rendered)) throw new Error('service template contains an unresolved placeholder');
  return rendered;
}

export function validateUnitName(name: string): string {
  if (!validUnitPattern.test(name) || name.includes('..')) throw new Error('invalid systemd service unit name');
  return name;
}

export function unitFilePath(home: string, name: string, xdgConfigHome?: string): string {
  validateUnitName(name);
  const configHome = xdgConfigHome === undefined || xdgConfigHome === '' ? resolve(home, '.config') : resolve(xdgConfigHome);
  return resolve(configHome, 'systemd', 'user', name);
}

export function expectedServiceCommand(nodePath: string, checkoutPath: string): string[] {
  const executable = serviceExecutable(nodePath);
  const root = serviceProjectRoot(checkoutPath);
  return [executable, resolve(root, 'dist', 'cli.js'), 'start', '--supervisor'];
}

function selectUnit(env: NodeJS.ProcessEnv): string {
  const candidate = env.SHARED_BROWSER_TEST_UNIT;
  if (candidate === undefined) return productionUnitName;
  if (!fixtureUnitPattern.test(candidate)) throw new Error('SHARED_BROWSER_TEST_UNIT must be a unique isolated fixture service unit name');
  return validateUnitName(candidate);
}

function expectedCommand(properties: ServiceProperties, root: string): boolean {
  const argv = /(?:^|; )argv\[\]=([^;]*)(?:;|$)/u.exec(properties.execStart)?.[1]?.trim();
  return argv === expectedServiceCommand(process.execPath, root).join(' ');
}

const publicStatusFields = ['command', 'state', 'mode', 'xvfb', 'chromium', 'cdp', 'cdpUrl', 'x11vnc', 'supervisorPid'] as const;

function publicStatus(response: ControlResponse): Record<string, unknown> {
  return Object.fromEntries(publicStatusFields.flatMap((key) => response[key] === undefined ? [] : [[key, response[key]]]));
}

function parseControl(text: string): ControlResponse {
  try { const value: unknown = JSON.parse(text); return value !== null && typeof value === 'object' && typeof (value as ControlResponse).ok === 'boolean' ? value as ControlResponse : failure('invalid response from browser service'); }
  catch { return failure('invalid response from browser service'); }
}

export class ServiceManager {
  readonly unit: string;
  private readonly systemctl: Systemctl;

  constructor(private readonly options: { env?: NodeJS.ProcessEnv; rootDir: string; config: BrowserConfig; home?: string; configHome?: string; systemctl?: Systemctl }) {
    this.unit = selectUnit(options.env ?? process.env);
    this.systemctl = options.systemctl ?? invokeSystemctl;
  }

  private async properties(): Promise<ServiceProperties | undefined> {
    const answer = await this.systemctl(['show', '--property=LoadState', '--property=ActiveState', '--property=MainPID', '--property=ControlGroup', '--property=FragmentPath', '--property=ExecStart', '--property=Restart', '--property=KillMode', this.unit]);
    if (answer.code !== 0) throw new Error(`unable to read systemd unit ${this.unit}: ${answer.stderr.trim()}`);
    if (/^LoadState=not-found$/mu.test(answer.stdout)) return undefined;
    const state = parseProperties(answer.stdout);
    if (state.restart !== 'on-failure' || state.killMode !== 'control-group' || !expectedCommand(state, this.options.rootDir)) throw new Error(`refusing unit with conflicting ownership or service contract: ${this.unit}`);
    const env = this.options.env ?? process.env;
    const expected = unitFilePath(this.options.home ?? env.HOME ?? homedir(), this.unit, this.options.configHome ?? env.XDG_CONFIG_HOME);
    const fragment = await realpath(state.fragmentPath).catch(() => state.fragmentPath);
    const fixturePath = env.SHARED_BROWSER_TEST_UNIT_PATH;
    let fixtureExpected: string | undefined;
    if (fixtureUnitPattern.test(this.unit)) {
      const fixtureRoot = await realpath(resolve(tmpdir()));
      if (fixturePath === undefined || !isAbsolute(fixturePath)) throw new Error('SHARED_BROWSER_TEST_UNIT_PATH must identify this fixture unit inside TMPDIR');
      const resolvedFixture = resolve(fixturePath);
      const fixtureParent = dirname(resolvedFixture);
      const fixtureRelative = relative(fixtureRoot, fixtureParent);
      if (basename(resolvedFixture) !== this.unit || fixtureRelative === '' || fixtureRelative.startsWith('..') || isAbsolute(fixtureRelative)) {
        throw new Error('SHARED_BROWSER_TEST_UNIT_PATH must identify this fixture unit inside a private TMPDIR directory');
      }
      const [canonicalParent, fileLink, fileInfo, directoryInfo] = await Promise.all([
        realpath(fixtureParent), lstat(resolvedFixture), stat(resolvedFixture), stat(fixtureParent),
      ]);
      const uid = process.getuid?.();
      if (canonicalParent !== fixtureParent || fileLink.isSymbolicLink() || !fileInfo.isFile()
        || uid === undefined || fileInfo.uid !== uid || directoryInfo.uid !== uid || (directoryInfo.mode & 0o077) !== 0) {
        throw new Error('SHARED_BROWSER_TEST_UNIT_PATH must be a canonical fixture file in a private directory owned by this user');
      }
      fixtureExpected = resolvedFixture;
    } else if (fixturePath !== undefined) {
      throw new Error('SHARED_BROWSER_TEST_UNIT_PATH is only valid with a unique fixture unit');
    }
    const fixtureExpectedPath = fixtureExpected ?? expected;
    if (resolve(fragment) !== resolve(fixtureExpectedPath)) throw new Error(`refusing unit with conflicting ownership: ${this.unit}`);
    const contents = await readFile(fixtureExpectedPath, 'utf8');
    if (!contents.includes('Restart=on-failure') || !contents.includes('KillMode=control-group') || !contents.includes(' start --supervisor')) throw new Error(`refusing unit with conflicting service contract: ${this.unit}`);
    return state;
  }

  private async isActive(): Promise<{ installed: boolean; active: boolean; state?: ServiceProperties }> {
    const state = await this.properties();
    return state === undefined ? { installed: false, active: false } : { installed: true, active: state.activeState === 'active', state };
  }

  async startManaged(): Promise<ControlResponse> {
    let state: Awaited<ReturnType<ServiceManager['isActive']>>;
    try { state = await this.isActive(); } catch (cause) { return failure(cause instanceof Error ? cause.message : String(cause)); }
    if (!state.installed) return failure(`managed service ${this.unit} is not installed; run the explicit installer first`);
    const existing = await this.controlStatus();
    if (existing.ok && existing.state === 'running') {
      if (state.state === undefined || !(await this.matchesSupervisor(state.state, existing))) return failure(`managed supervisor does not match systemd MainPID and PID-file identity: ${this.unit}`);
      if (existing.mode !== 'vnc' && existing.mode !== 'local') return failure('shared-browser is running in local mode; stop it before switching modes');
      const readyMode = existing.mode === 'local'
        ? existing.xvfb === 'not-used' && existing.x11vnc === 'not-used'
        : existing.xvfb === 'running' && existing.x11vnc === 'running';
      return state.active && existing.cdp === 'ready' && readyMode
        ? { ...publicStatus(existing), ok: true, service: 'managed', systemd: 'active' }
        : failure(`a ${existing.mode === 'local' ? 'local' : 'VNC'} supervisor already owns the shared socket but ${this.unit} is not ready; refusing adoption`);
    }
    if (state.active) return failure(`managed service ${this.unit} is active but browser readiness is unavailable`);
    if (state.state?.activeState !== 'inactive' && state.state?.activeState !== 'failed') return failure(`managed service ${this.unit} is ${state.state?.activeState ?? 'not ready'}; refusing a concurrent start`);
    const started = await this.systemctl(['start', this.unit]);
    if (started.code !== 0) return failure(`systemd failed to start ${this.unit}: ${started.stderr.trim()}`);
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const latest = await this.isActive();
      if (!latest.active) return failure(`managed service ${this.unit} exited before CDP readiness`);
      const current = await this.controlStatus();
      const localReady = current.mode === 'local' && current.xvfb === 'not-used' && current.x11vnc === 'not-used';
      const vncReady = current.mode === 'vnc' && current.xvfb === 'running' && current.x11vnc === 'running';
      if (current.ok && current.state === 'running' && current.chromium === 'running' && current.cdp === 'ready' && (localReady || vncReady)) {
        if (latest.state === undefined || !(await this.matchesSupervisor(latest.state, current))) return failure(`managed supervisor does not match systemd MainPID and PID-file identity: ${this.unit}`);
        return { ...publicStatus(current), ok: true, service: 'managed', systemd: 'active' };
      }
      await new Promise((done) => setTimeout(done, 100));
    }
    return failure(`managed service ${this.unit} did not become CDP-ready within 30 seconds`);
  }

  async stop(): Promise<ControlResponse> {
    let state: Awaited<ReturnType<ServiceManager['isActive']>>;
    try { state = await this.isActive(); } catch (cause) { return failure(cause instanceof Error ? cause.message : String(cause)); }
    if (state.installed && state.active && state.state !== undefined) {
      const ownerPid = state.state.mainPid;
      if (!(await this.ownsSupervisor(state.state))) return failure(`managed supervisor does not match systemd MainPID and PID-file identity: ${this.unit}`);

      const endpoint = await this.controlStatus();
      const endpointOwned = endpoint.ok && await this.matchesSupervisor(state.state, endpoint);
      if (endpoint.ok && !endpointOwned) return failure(`managed supervisor does not match systemd MainPID and PID-file identity: ${this.unit}`);

      const response = endpointOwned ? await this.controlRequest('stop') : failure('browser service is not ready for graceful stop');
      const graceful = response.ok && response.command === 'stop' && response.state === 'stopping';
      if (graceful && await this.waitManagedStopped(10_000)) {
        const stopped = await this.systemctl(['stop', this.unit]);
        if (stopped.code !== 0) return failure(`systemd failed to finalize stop for ${this.unit}: ${stopped.stderr.trim()}`);
        return await this.waitManagedStopped(10_000)
          ? { ok: true, command: 'stop', state: 'stopped', service: 'managed' }
          : failure(`managed service ${this.unit} did not remain inactive after graceful stop`);
      }

      const latest = await this.isActive();
      if (!latest.installed || !latest.active || latest.state === undefined
        || latest.state.mainPid !== ownerPid || !(await this.ownsSupervisor(latest.state))) {
        return failure(graceful
          ? `managed service ${this.unit} did not complete graceful stop and its supervisor identity changed`
          : `managed service ${this.unit} was not ready for graceful stop and its supervisor identity changed`);
      }
      if (!graceful) {
        const startTime = await this.localStartTime(ownerPid);
        if (startTime === undefined || !(await this.ownsSupervisor(latest.state))
          || await this.localStartTime(ownerPid) !== startTime) {
          return failure(`managed supervisor identity changed before graceful signal: ${this.unit}`);
        }
        try { process.kill(ownerPid, 'SIGTERM'); }
        catch (cause) { return failure(`unable to signal owned supervisor for graceful stop: ${cause instanceof Error ? cause.message : String(cause)}`); }
        if (await this.waitManagedStopped(10_000)) {
          const finalized = await this.systemctl(['stop', this.unit]);
          if (finalized.code !== 0) return failure(`systemd failed to finalize stop for ${this.unit}: ${finalized.stderr.trim()}`);
          return await this.waitManagedStopped(10_000)
            ? { ok: true, command: 'stop', state: 'stopped', service: 'managed' }
            : failure(`managed service ${this.unit} did not remain inactive after graceful stop`);
        }
      }
      const pending = await this.isActive();
      if (!pending.installed || !pending.active || pending.state === undefined
        || pending.state.mainPid !== ownerPid || !(await this.ownsSupervisor(pending.state))) {
        return failure(`managed service ${this.unit} did not complete graceful stop and its supervisor identity changed`);
      }
      const stopped = await this.systemctl(['stop', this.unit]);
      if (stopped.code !== 0) return failure(`systemd failed to stop ${this.unit}: ${stopped.stderr.trim()}`);
      await this.waitManagedStopped(10_000);
      return failure(`managed service ${this.unit} required systemd forced stop; browser profile persistence is not guaranteed`);
    }
    return this.stopLocal();
  }

  async status(): Promise<ControlResponse> {
    let state: Awaited<ReturnType<ServiceManager['isActive']>>;
    try { state = await this.isActive(); } catch (cause) { return failure(cause instanceof Error ? cause.message : String(cause)); }
    const endpoint = await this.controlStatus();
    if (state.active) {
      if (endpoint.ok && state.state !== undefined && !(await this.matchesSupervisor(state.state, endpoint))) return failure(`managed supervisor does not match systemd MainPID and PID-file identity: ${this.unit}`);
      return endpoint.ok ? { ...publicStatus(endpoint), ok: true, service: 'managed', systemd: 'active' } : { ...endpoint, service: 'managed', systemd: state.state?.activeState ?? 'unknown' };
    }
    if (!endpoint.ok) return state.installed && state.state?.activeState === 'failed' ? { ok: true, command: 'status', state: 'failed', service: 'managed', systemd: 'failed' } : { ok: true, command: 'status', state: 'stopped' };
    if (endpoint.mode !== 'local') return failure(`VNC supervisor is not owned by active systemd unit ${this.unit}`);
    if (typeof endpoint.supervisorPid !== 'number'
      || !(await verifyProcess(endpoint.supervisorPid, this.options.config.pidFile, this.options.rootDir, this.options.config))) {
      return failure('local supervisor does not match PID-file process identity');
    }
    return { ...endpoint, service: 'local' };
  }

  private async controlStatus(): Promise<ControlResponse> {
    return this.controlRequest('status');
  }

  private async controlRequest(op: 'status' | 'stop'): Promise<ControlResponse> {
    return new Promise((resolveResponse) => {
      const socket = createConnection(this.options.config.socketPath);
      let buffer = ''; let settled = false;
      const finish = (value: ControlResponse): void => { if (settled) return; settled = true; socket.destroy(); resolveResponse(value); };
      socket.setEncoding('utf8'); socket.setTimeout(2_000, () => finish(failure('browser control request timed out')));
      socket.once('connect', () => socket.write(`${JSON.stringify({ op })}\n`));
      socket.on('data', (chunk: string) => { buffer += chunk; const i = buffer.indexOf('\n'); if (i >= 0) finish(parseControl(buffer.slice(0, i))); });
      socket.once('error', () => finish(failure('browser service is not running')));
    });
  }

  private async ownsSupervisor(state: ServiceProperties): Promise<boolean> {
    return state.mainPid > 0
      && await verifyProcess(state.mainPid, this.options.config.pidFile, this.options.rootDir, this.options.config)
      && (await readFile(`/proc/${state.mainPid}/cgroup`, 'utf8')).split(/\r?\n/u)
        .some((line) => line.slice(line.lastIndexOf(':') + 1) === state.controlGroup);
  }

  private async waitManagedStopped(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const latest = await this.isActive();
      if (latest.installed && latest.state?.activeState === 'inactive' && latest.state.mainPid === 0
        && !(await pathExists(this.options.config.socketPath)) && !(await pathExists(this.options.config.pidFile))) return true;
      await new Promise((done) => setTimeout(done, 100));
    }
    return false;
  }

  private async matchesSupervisor(state: ServiceProperties, endpoint: ControlResponse): Promise<boolean> {
    return state.mainPid > 0 && endpoint.supervisorPid === state.mainPid
      && await verifyProcess(state.mainPid, this.options.config.pidFile, this.options.rootDir, this.options.config);
  }

  private async stopLocal(): Promise<ControlResponse> {
    const endpoint = await this.controlStatus();
    if (!endpoint.ok) return endpoint.error === 'browser service is not running' ? { ok: true, command: 'stop', state: 'stopped' } : endpoint;
    if (endpoint.mode !== 'local') return failure(`refusing to stop VNC supervisor without active systemd ownership: ${this.unit}`);
    const pid = typeof endpoint.supervisorPid === 'number' ? endpoint.supervisorPid : undefined;
    if (pid === undefined) return failure('refusing to stop a supervisor without exact process, profile, and PID-file identity');
    const startTime = await this.localStartTime(pid);
    if (startTime === undefined || !(await verifyProcess(pid, this.options.config.pidFile, this.options.rootDir, this.options.config))) {
      return failure('refusing to stop a supervisor without exact process, profile, and PID-file identity');
    }
    process.kill(pid, 'SIGTERM');
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const sameProcess = await this.localStartTime(pid) === startTime;
      const socketExists = await pathExists(this.options.config.socketPath);
      const pidFileExists = await pathExists(this.options.config.pidFile);
      if (!sameProcess && !socketExists && !pidFileExists) return { ok: true, command: 'stop', state: 'stopped', service: 'local' };
      await new Promise((done) => setTimeout(done, 100));
    }
    return failure('local browser supervisor did not stop within 10 seconds');
  }

  private async localStartTime(pid: number): Promise<string | undefined> {
    try {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
      const close = stat.lastIndexOf(')');
      if (close < 0) return undefined;
      return stat.slice(close + 2).trim().split(/\s+/u)[19];
    } catch (cause) {
      if (cause instanceof Error && 'code' in cause && ['EACCES', 'ENOENT', 'EPERM'].includes(String(cause.code))) return undefined;
      throw cause;
    }
  }
}
