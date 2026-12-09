#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConnection as connectSocket } from 'node:net';

import { nativeBrowserEnv, SharedBrowser } from './browser.js';
import { commandPayload, usage as commandUsage } from './commands.js';
import { guidance } from './guidance.js';
import { loadConfig } from './config.js';
import { RuntimeLogger } from './logger.js';
import { readPidFile } from './process-identity.js';
import { ServiceManager } from './service-manager.js';
import type { ControlResponse } from './socket.js';

const repositoryRoot = dirname(dirname(fileURLToPath(import.meta.url)));

function loadDotEnv(localMode = false): void {
  const path = resolve(repositoryRoot, '.env');
  if (!existsSync(path)) return;
  for (const rawLine of readFileSync(path, 'utf8').split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const separator = line.indexOf('=');
    if (separator < 1) continue;
    const key = line.slice(0, separator).trim();
    if (localMode && (key === 'DISPLAY' || key === 'XAUTHORITY' || key === 'DBUS_SESSION_BUS_ADDRESS')) continue;
    const value = line.slice(separator + 1).trim().replace(/^(['"])(.*)\1$/u, '$2');
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function print(response: ControlResponse): void {
  process.stdout.write(`${JSON.stringify(response)}\n`);
}

async function request(socketPath: string, payload: Record<string, unknown>): Promise<ControlResponse> {
  return new Promise((resolveResponse) => {
    const socket = connectSocket(socketPath);
    let buffer = '';
    let settled = false;
    const finish = (response: ControlResponse): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      resolveResponse(response);
    };
    const timeout = setTimeout(() => finish({ ok: false, error: 'browser control request timed out' }), 2_000);
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      try { finish(JSON.parse(buffer.slice(0, newline)) as ControlResponse); }
      catch { finish({ ok: false, error: 'invalid response from browser service' }); }
    });
    socket.once('error', () => finish({ ok: false, error: 'browser service is not running' }));
    socket.write(`${JSON.stringify(payload)}\n`);
  });
}

function sleep(ms: number): Promise<void> { return new Promise((resolveSleep) => setTimeout(resolveSleep, ms)); }

async function waitForStatus(socketPath: string, predicate: (response: ControlResponse) => boolean, timeoutMs: number): Promise<ControlResponse | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await request(socketPath, { op: 'status' });
    if (predicate(response)) return response;
    await sleep(100);
  }
  return undefined;
}

function usage(): ControlResponse { return { ok: false, error: commandUsage() }; }

async function runSupervisor(): Promise<void> {
  const localMode = process.env.SHARED_BROWSER_LOCAL === '1';
  const browser = new SharedBrowser(loadConfig(process.env, { localMode, rootDir: repositoryRoot }), localMode);
  await browser.start();
}

async function startBackground(localMode: boolean): Promise<void> {
  const config = loadConfig(process.env, { localMode, rootDir: repositoryRoot });
  const service = new ServiceManager({ env: process.env, rootDir: repositoryRoot, config });
  const current = await service.status();
  if (current.ok && current.state === 'running') {
    if (current.mode !== (localMode ? 'local' : 'vnc') && !(current.mode === 'local' && current.service === 'managed' && !localMode)) {
      print({ ok: false, error: `shared-browser is running in ${String(current.mode)} mode; stop it before switching modes` });
      process.exitCode = 1;
      return;
    }
    print(current);
    return;
  }
  if (!current.ok && current.error !== 'browser service is not running' && current.error !== `managed service ${service.unit} is not active`) {
    print(current);
    process.exitCode = 1;
    return;
  }

  if (localMode) {
    const pid = await readPidFile(config.pidFile);
    if (pid !== undefined) {
      print({ ok: false, error: `shared-browser supervisor ${pid} exists but is not ready` });
      process.exitCode = 1;
      return;
    }
    const child = spawn(process.execPath, [process.argv[1]!, 'start', '--supervisor'], {
      detached: true,
      stdio: 'ignore',
      cwd: repositoryRoot,
      env: { ...nativeBrowserEnv(process.env), SHARED_BROWSER_LOCAL: '1' },
    });
    child.unref();
    const ready = await waitForStatus(config.socketPath, (response) => response.ok && response.state === 'running'
      && response.chromium === 'running' && response.cdp === 'ready'
      && response.mode === 'local' && response.xvfb === 'not-used' && response.x11vnc === 'not-used', 15_000);
    if (ready !== undefined) { print({ ...ready, service: 'local' }); return; }
    const log = new RuntimeLogger(config.logFile);
    print({ ok: false, error: `shared-browser did not become ready within 15 seconds; inspect ${config.logFile}`, log: log.readTail(20) });
    process.exitCode = 1;
    return;
  }
  const pid = await readPidFile(config.pidFile);
  if (pid !== undefined) {
    print({ ok: false, error: `shared-browser supervisor ${pid} exists but is not ready` });
    process.exitCode = 1;
    return;
  }
  const started = await service.startManaged();
  print(started);
  if (!started.ok) process.exitCode = 1;
}

async function showLogs(payload: Record<string, unknown>): Promise<void> {
  const config = loadConfig(process.env, { localMode: true, rootDir: repositoryRoot });
  const tail = typeof payload.tail === 'number' ? payload.tail : undefined;
  const logger = new RuntimeLogger(config.logFile);
  if (payload.follow === true) {
    let offset = logger.readTail().length;
    process.stdout.write(logger.readTail().join('\n') + (offset > 0 ? '\n' : ''));
    while (true) {
      await sleep(250);
      const lines = logger.readTail();
      if (lines.length <= offset) continue;
      process.stdout.write(lines.slice(offset).join('\n') + '\n');
      offset = lines.length;
    }
  }
  print({ ok: true, command: 'logs', logFile: config.logFile, lines: logger.readTail(tail) });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0];
  const supervisor = command === 'start' && args[1] === '--supervisor';
  if (!supervisor && (command === '--help' || command === '-h' || command === 'help')) {
    if (args.length > 1) { print(usage()); process.exitCode = 2; return; }
    print({ ok: true, command: 'help', text: guidance });
    return;
  }
  if (supervisor) {
    if (args.length !== 2) { print(usage()); process.exitCode = 2; return; }
    loadDotEnv(process.env.SHARED_BROWSER_LOCAL === '1');
    try { await runSupervisor(); }
    catch { process.exitCode = 1; }
    return;
  }

  let payload: Record<string, unknown>;
  try { payload = commandPayload(args); }
  catch { print(usage()); process.exitCode = 2; return; }

  const localMode = command === 'start' && (payload.local === true || process.env.SHARED_BROWSER_LOCAL === '1');
  loadDotEnv(localMode);
  try {
    const config = loadConfig(process.env, { localMode: command === 'start' ? localMode : true, rootDir: repositoryRoot });
    const service = new ServiceManager({ env: process.env, rootDir: repositoryRoot, config });
    const current = command === 'status' ? await service.status() : undefined;
    if (current?.ok && current.state === 'running') {
      print(current);
      return;
    }
    if (current !== undefined && !current.ok && current.error !== 'browser service is not running' && current.error !== `managed service ${service.unit} is not active`) {
      print(current);
      process.exitCode = 1;
      return;
    }
    if (command === 'start') { await startBackground(localMode); return; }
    if (command === 'logs') { await showLogs(payload); return; }
    if (command === 'stop') {
      const stopped = await service.stop();
      print(stopped);
      if (!stopped.ok) process.exitCode = 1;
      return;
    }
    print(current ?? { ok: true, command: 'status', state: 'stopped' });
  } catch (cause) {
    print({ ok: false, error: cause instanceof Error ? cause.message : String(cause) });
    process.exitCode = 1;
  }
}

void main();
