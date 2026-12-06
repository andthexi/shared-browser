import { mkdir, chmod, lstat, rm, readlink, readFile, readdir } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { dirname, resolve } from 'node:path';
import { request as httpRequest, type ClientRequest } from 'node:http';
import type { Browser } from 'playwright';

import type { BrowserConfig } from './config.js';

export interface ControlRequest {
  op: string;
  [key: string]: unknown;
}

export interface ControlResponse {
  ok: boolean;
  [key: string]: unknown;
}

export type RequestHandler = (request: ControlRequest) => Promise<ControlResponse>;

export async function prepareSocketPath(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await chmod(dirname(path), 0o700);
  try {
    await lstat(path);
    throw new Error(`control socket path is occupied: ${path}`);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
}

export class ControlServer {
  private readonly clients = new Set<import('node:net').Socket>();
  private readonly responseClients = new Set<import('node:net').Socket>();
  private ownedSocket: { dev: number; ino: number } | undefined;
  private server: Server | undefined;

  constructor(private readonly path: string, private readonly handler: RequestHandler, private readonly afterStopResponse?: (socket: import('node:net').Socket) => void) {}

  async start(): Promise<void> {
    await prepareSocketPath(this.path);
    this.server = createServer((socket) => {
      this.clients.add(socket);
      socket.once('close', () => {
        this.clients.delete(socket);
        this.responseClients.delete(socket);
      });
      let buffer = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        buffer += chunk;
        let newline = buffer.indexOf('\n');
        while (newline >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          void this.handleLine(socket, line);
          newline = buffer.indexOf('\n');
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      this.server?.once('error', reject);
      this.server?.listen(this.path, () => resolve());
    });
    try {
      await chmod(this.path, 0o600);
      const identity = await lstat(this.path);
      if (!identity.isSocket()) throw new Error('control socket path changed during startup');
      this.ownedSocket = { dev: identity.dev, ino: identity.ino };
    } catch (cause) {
      this.server?.close();
      this.server = undefined;
      throw cause;
    }
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    for (const client of this.clients) if (!this.responseClients.has(client)) client.destroy();
    if (server !== undefined) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    const identity = this.ownedSocket;
    this.ownedSocket = undefined;
    if (identity !== undefined) {
      const current = await lstat(this.path).catch(() => undefined);
      if (current?.isSocket() && current.dev === identity.dev && current.ino === identity.ino) await rm(this.path, { force: true });
    }
  }

  private async handleLine(socket: import('node:net').Socket, line: string): Promise<void> {
    let response: ControlResponse;
    let request: ControlRequest | undefined;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('request must be a JSON object');
      request = parsed as ControlRequest;
      response = await this.handler(request);
    } catch (error) {
      response = { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    const payload = `${JSON.stringify(response)}\n`;
    if (request?.op === 'stop' && response.ok && this.afterStopResponse !== undefined) {
      let completed = false;
      this.responseClients.add(socket);
      const stopAfterResponse = (): void => {
        if (completed) return;
        completed = true;
        this.afterStopResponse?.(socket);
      };
      socket.once('error', stopAfterResponse);
      socket.end(payload, stopAfterResponse);
      return;
    }
    socket.write(payload);
  }
}

export interface CdpDiscovery {
  browser: Browser;
  webSocketDebuggerUrl: string;
  pid: number;
}

function requestJson(url: URL, timeoutMs: number): Promise<unknown> {
  if (url.protocol !== 'http:') return Promise.reject(new Error('CDP discovery URL must use HTTP'));
  return new Promise((resolveResponse, reject) => {
    const clientRequest: ClientRequest = httpRequest(url, { headers: { accept: 'application/json' }, timeout: timeoutMs }, (incoming) => {
      let body = '';
      incoming.setEncoding('utf8');
      incoming.on('data', (chunk: string) => { body += chunk; });
      incoming.once('end', () => {
        if (incoming.statusCode !== 200) { reject(new Error(`CDP discovery returned HTTP ${incoming.statusCode ?? 'unknown'}`)); return; }
        try { resolveResponse(JSON.parse(body) as unknown); } catch { reject(new Error('CDP discovery returned invalid JSON')); }
      });
    });
    clientRequest.once('timeout', () => clientRequest.destroy(new Error('CDP discovery timed out')));
    clientRequest.once('error', reject);
    clientRequest.end();
  });
}

async function processIdentity(pid: number): Promise<{ executable: string; args: string[] } | undefined> {
  try {
    const [command, executable] = await Promise.all([
      readFile(`/proc/${pid}/cmdline`),
      readlink(`/proc/${pid}/exe`),
    ]);
    return { executable, args: command.toString('utf8').split('\0').filter((argument) => argument !== '') };
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && ['EACCES', 'ENOENT', 'EPERM'].includes(String(cause.code))) return undefined;
    throw cause;
  }
}

const browserIdentitySwitches = ['--user-data-dir', '--remote-debugging-port', '--remote-debugging-address'] as const;

type BrowserIdentitySwitch = typeof browserIdentitySwitches[number];

function argvSwitchValues(args: string[], name: string): { values: string[]; malformed: boolean } {
  const values: string[] = [];
  let malformed = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === name) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith('--')) malformed = true;
      else { values.push(value); index += 1; }
    } else if (argument.startsWith(`${name}=`)) values.push(argument.slice(name.length + 1));
  }
  return { values, malformed };
}

function flattenedSwitchValues(command: string, executable: string, name: string): { values: string[]; malformed: boolean; present: boolean } {
  if (!command.startsWith(`${executable} `) || /[\t\r\n\f\v"']/u.test(command) || / {2,}| $/u.test(command)) {
    return { values: [], malformed: true, present: false };
  }
  const values: string[] = [];
  let malformed = false;
  let present = false;
  const switches = /(?:^| )--([A-Za-z0-9][A-Za-z0-9-]*)(?==| |$)(?:=([^ ]*))?/gu;
  for (const match of command.slice(executable.length + 1).matchAll(switches)) {
    if (match[1] === 'type') present = true;
    if (`--${match[1]}` !== name) continue;
    if (match[0].endsWith(`--${match[1]}`) || match[2] === undefined) malformed = true;
    else values.push(match[2]);
  }
  return { values, malformed, present };
}

function browserProcessIdentity(value: { executable: string; args: string[] }, profileDir: string, port: number): boolean {
  const profile = resolve(profileDir);
  if (!/(?:^|\/)chrome(?:-headless-shell)?$/u.test(value.executable)) return false;
  let parsed: Record<BrowserIdentitySwitch, { values: string[]; malformed: boolean }>;
  let hasType = false;
  if (value.args.length === 1 && value.args[0]!.startsWith(`${value.executable} `)) {
    const command = value.args[0]!;
    if (/\s/u.test(profile) || /[\t\r\n\f\v"']/u.test(command) || / {2,}| $/u.test(command)) return false;
    const profileSwitch = flattenedSwitchValues(command, value.executable, '--user-data-dir');
    const portSwitch = flattenedSwitchValues(command, value.executable, '--remote-debugging-port');
    const addressSwitch = flattenedSwitchValues(command, value.executable, '--remote-debugging-address');
    hasType = profileSwitch.present || portSwitch.present || addressSwitch.present;
    parsed = {
      '--user-data-dir': profileSwitch,
      '--remote-debugging-port': portSwitch,
      '--remote-debugging-address': addressSwitch,
    };
  } else {
    parsed = Object.fromEntries(browserIdentitySwitches.map((name) => [name, argvSwitchValues(value.args, name)])) as Record<BrowserIdentitySwitch, { values: string[]; malformed: boolean }>;
    hasType = value.args.some((argument) => argument === '--type' || argument.startsWith('--type='));
  }
  return browserSwitchesMatch(parsed, profile, port, hasType);
}

function browserSwitchesMatch(parsed: Record<BrowserIdentitySwitch, { values: string[]; malformed: boolean }>, profile: string, port: number, hasType: boolean): boolean {
  return !hasType
    && browserIdentitySwitches.every((name) => !parsed[name].malformed && parsed[name].values.length === 1)
    && parsed['--user-data-dir'].values[0] === profile
    && parsed['--remote-debugging-port'].values[0] === String(port)
    && parsed['--remote-debugging-address'].values[0] === '127.0.0.1';
}

async function processDescendsFrom(pid: number, supervisorPid: number): Promise<boolean> {
  const seen = new Set<number>();
  let current = pid;
  for (let depth = 0; depth < 64 && current > 1; depth += 1) {
    if (current === supervisorPid) return true;
    if (seen.has(current)) return false;
    seen.add(current);
    let stat: string;
    try { stat = await readFile(`/proc/${current}/stat`, 'utf8'); }
    catch (cause) {
      if (cause instanceof Error && 'code' in cause && ['EACCES', 'ENOENT', 'EPERM'].includes(String(cause.code))) return false;
      throw cause;
    }
    const close = stat.lastIndexOf(')');
    if (close < 0) return false;
    const parent = Number(stat.slice(close + 2).trim().split(/\s+/u)[1]);
    if (!Number.isInteger(parent) || parent <= 0 || parent === current) return false;
    current = parent;
  }
  return false;
}

async function processOwnsListener(pid: number, port: number): Promise<boolean> {
  const rows = await Promise.all(['/proc/net/tcp', '/proc/net/tcp6'].map((path) => readFile(path, 'utf8').catch(() => '')));
  const expectedPort = port.toString(16).toUpperCase().padStart(4, '0');
  const inodes = new Set(rows.flatMap((table) => table.split('\n').slice(1)).flatMap((row) => {
    const columns = row.trim().split(/\s+/u);
    const localEndpoint = columns[1];
    if (columns[3] !== '0A' || !['0100007F', '00000000000000000000000001000000'].includes(localEndpoint?.split(':')[0] ?? '')
      || localEndpoint?.split(':').at(-1) !== expectedPort || columns[9] === undefined) return [];
    return [columns[9]];
  }));
  if (inodes.size === 0) return false;
  const descriptors = await readdir(`/proc/${pid}/fd`).catch(() => []);
  for (const descriptor of descriptors) {
    const target = await readlink(`/proc/${pid}/fd/${descriptor}`).catch(() => '');
    const match = /^socket:\[(\d+)\]$/u.exec(target);
    if (match !== null && inodes.has(match[1]!)) return true;
  }
  return false;
}

export async function discoverOwnedCdp(port: number, browser: Browser, profileDir: string, supervisorPid: number, timeoutMs = 1_000): Promise<CdpDiscovery> {
  const url = new URL(`http://127.0.0.1:${port}/json/version`);
  if (url.hostname !== '127.0.0.1' || url.protocol !== 'http:') throw new Error('CDP must use the loopback HTTP endpoint');
  const payload = await requestJson(url, timeoutMs);
  if (payload === null || typeof payload !== 'object') throw new Error('CDP discovery response is invalid');
  const webSocketDebuggerUrl = (payload as Record<string, unknown>).webSocketDebuggerUrl;
  if (typeof webSocketDebuggerUrl !== 'string') throw new Error('CDP discovery has no browser WebSocket URL');
  const websocket = new URL(webSocketDebuggerUrl);
  if (websocket.protocol !== 'ws:' || websocket.hostname !== '127.0.0.1' || websocket.port !== String(port)) {
    throw new Error('CDP browser WebSocket is not owned by the configured loopback endpoint');
  }
  const processEntries = await readdir('/proc').catch(() => []);
  let ownerPid: number | undefined;
  let matchingProcesses = 0;
  for (const entry of processEntries) {
    if (!/^\d+$/u.test(entry)) continue;
    const pid = Number(entry);
    if (!(await processDescendsFrom(pid, supervisorPid))) continue;
    const identity = await processIdentity(pid);
    if (identity === undefined) continue;
    const browserIdentity = browserProcessIdentity(identity, profileDir, port);
    if (browserIdentity === undefined) throw new Error('Chromium command line is ambiguous; refusing CDP process adoption');
    if (!browserIdentity) continue;
    matchingProcesses += 1;
    if (!(await processOwnsListener(pid, port))) continue;
    if (ownerPid !== undefined && ownerPid !== pid) throw new Error('CDP listener ownership is ambiguous for the configured browser profile');
    ownerPid = pid;
  }
  if (ownerPid === undefined || ownerPid === supervisorPid) throw new Error(`CDP listener could not be bound to its launched Chromium process (matching processes: ${matchingProcesses})`);
  if (!browser.isConnected() || browser.contexts().length === 0) throw new Error('launched Chromium context is not connected');
  return { browser, webSocketDebuggerUrl, pid: ownerPid };
}

export async function probeTcpPort(port: number, host = '127.0.0.1'): Promise<void> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', (error) => reject(new Error(`TCP port ${port} is unavailable: ${error.message}`)));
    server.listen(port, host, () => resolve());
  });
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

export function controlAddress(config: BrowserConfig): string {
  return config.socketPath;
}
