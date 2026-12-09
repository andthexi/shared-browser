import { spawn, type ChildProcess } from 'node:child_process';
import { lstat, mkdir } from 'node:fs/promises';
import { chromium, type Browser, type BrowserContext } from 'playwright';

import type { BrowserConfig } from './config.js';
import { displayNumber } from './config.js';
import { ControlServer, discoverOwnedCdp, probeTcpPort, type ControlRequest, type ControlResponse } from './socket.js';
import { RuntimeLogger } from './logger.js';
import { removePidFile, writePidFile } from './process-identity.js';

interface ManagedProcess {
  child: ChildProcess;
  name: string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  settled: boolean;
}

class StartupInterruptedError extends Error {
  constructor() { super('startup interrupted'); }
}

function success(command: string, data: Record<string, unknown> = {}): ControlResponse { return { ok: true, command, ...data }; }

export function nativeBrowserEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env };
}

export function chromiumLaunchArgs(cdpPort = 9222): string[] {
  return ['--no-first-run', '--no-default-browser-check', '--restore-last-session', '--disable-blink-features=AutomationControlled', '--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${cdpPort}`];
}

export class SharedBrowser {
  private xvfb: ManagedProcess | undefined;
  private vnc: ManagedProcess | undefined;
  private context: BrowserContext | undefined;
  private browser: Browser | undefined;
  private cdpDiscovery: string | undefined;
  private criticalFailure: Error | undefined;
  private failureHandled: Promise<void> = Promise.resolve();
  private cleanupTask: Promise<void> | undefined;
  private server: ControlServer | undefined;
  private stopping = false;
  private readonly logger: RuntimeLogger;
  private readonly display: string | null;

  constructor(private readonly config: BrowserConfig, private readonly localMode = false, displayOverride?: string) {
    this.display = displayOverride ?? config.display;
    this.logger = new RuntimeLogger(config.logFile);
  }

  async start(): Promise<void> {
    await this.logger.reset();
    this.stopping = false;
    await writePidFile(this.config.pidFile, process.pid, { profileDir: this.config.profileDir, socketPath: this.config.socketPath, rootDir: process.cwd() });
    this.logger.write(`supervisor starting pid=${process.pid}`);
    const shutdown = (): void => {
      if (this.resolveStop === undefined) this.stopping = true;
      else void this.stop();
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    try {
      await probeTcpPort(this.config.cdpPort);
      if (!this.localMode) await probeTcpPort(this.config.vncPort);
      await mkdir(this.config.profileDir, { recursive: true });
      if (this.stopping) throw new StartupInterruptedError();
      const display = this.display;
      if (!this.localMode) {
        if (display === null) throw new Error('remote mode requires DISPLAY');
        displayNumber(display);
        this.xvfb = this.spawnOwned('Xvfb', 'Xvfb', [display, '-screen', '0', `${this.config.screenWidth}x${this.config.screenHeight}x${this.config.screenDepth}`, '-nolisten', 'tcp']);
        await this.waitForOwned(this.xvfb, 300);
      }
      if (this.stopping) throw new StartupInterruptedError();
      const chromiumEnv = this.localMode
        ? nativeBrowserEnv(process.env)
        : { ...process.env, DISPLAY: display!, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/dev/null' };
      if (!this.localMode) {
        const unavailableBus = await lstat('/dev/null');
        if (!unavailableBus.isCharacterDevice() || unavailableBus.isSocket() || unavailableBus.uid !== 0
          || (unavailableBus.mode & 0o777) !== 0o666 || unavailableBus.rdev !== 259) {
          throw new Error('refusing unexpected D-Bus unavailable-address target');
        }
      }
      if (this.stopping) throw new StartupInterruptedError();
      const launchingContext = chromium.launchPersistentContext(this.config.profileDir, {
        headless: false,
        viewport: this.localMode ? null : { width: this.config.screenWidth, height: this.config.screenHeight },
        args: chromiumLaunchArgs(this.config.cdpPort),
        ignoreDefaultArgs: ['--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'],
        env: chromiumEnv,
        handleSIGINT: false,
        handleSIGTERM: false,
      });
      this.context = await launchingContext;
      if (this.stopping) throw new StartupInterruptedError();
      this.browser = this.context.browser() ?? undefined;
      if (this.browser === undefined) throw new Error('Chromium did not expose the launched browser connection');
      this.context.on('close', () => {
        this.logger.write('Chromium closed');
        if (!this.stopping) this.failOwnedChild(new Error('Chromium closed unexpectedly'));
      });
      this.browser.on('disconnected', () => {
        if (!this.stopping) this.failOwnedChild(new Error('Chromium disconnected unexpectedly'));
      });
      this.logger.write('Chromium started');
      this.cdpDiscovery = (await discoverOwnedCdp(this.config.cdpPort, this.browser, this.config.profileDir, process.pid)).webSocketDebuggerUrl;
      if (!this.browser.isConnected()) throw new Error('launched Chromium disconnected during CDP readiness');
      this.logger.write('CDP ready on configured loopback port');
      if (!this.localMode) {
        this.vnc = this.spawnOwned('x11vnc', 'x11vnc', ['-display', display!, '-rfbport', String(this.config.vncPort), '-localhost', '-nopw', '-forever', '-shared', '-noxrecord', '-ncache', '10', '-ncache_cr']);
        await this.waitForOwned(this.vnc, 300);
      }
      this.server = new ControlServer(this.config.socketPath, (request) => this.handle(request), () => { void this.stop(); });
      await this.server.start();
      this.logger.write(`supervisor ready mode=${this.localMode ? 'local' : 'vnc'} display=${display ?? 'native'}`);
      await new Promise<void>((resolve) => { this.resolveStop = resolve; });
      await this.failureHandled;
      if (this.criticalFailure !== undefined) throw this.criticalFailure;
    } catch (cause) {
      const interrupted = cause instanceof StartupInterruptedError && this.stopping && this.criticalFailure === undefined;
      this.stopping = true;
      this.logger.write(`${interrupted ? 'startup interrupted' : 'startup failed'}: ${cause instanceof Error ? cause.message : String(cause)}`);
      await this.ensureCleanup();
      await removePidFile(this.config.pidFile, process.pid);
      if (!interrupted) throw cause;
    } finally {
      process.off('SIGINT', shutdown);
      process.off('SIGTERM', shutdown);
    }
  }

  private resolveStop: (() => void) | undefined;

  private failOwnedChild(cause: Error): void {
    if (this.stopping || this.criticalFailure !== undefined) return;
    this.criticalFailure = cause;
    this.logger.write(`critical owned process failure: ${cause.message}`);
    this.failureHandled = this.stop().then(() => undefined);
  }

  async stop(): Promise<void> {
    if (!this.stopping) {
      this.stopping = true;
      await this.ensureCleanup();
      await removePidFile(this.config.pidFile, process.pid);
      const resolveStop = this.resolveStop;
      this.resolveStop = undefined;
      resolveStop?.();
      return;
    }
    if (this.resolveStop === undefined) {
      await this.ensureCleanup();
      await removePidFile(this.config.pidFile, process.pid);
      return;
    }
    await this.cleanupTask;
  }

  private async ensureCleanup(): Promise<void> {
    this.cleanupTask ??= this.cleanup();
    await this.cleanupTask;
  }

  private async cleanup(): Promise<void> {
    await this.server?.stop().catch(() => undefined);
    this.server = undefined;
    const context = this.context;
    this.context = undefined;
    await context?.close().catch(() => undefined);
    this.browser = undefined;
    await this.stopChildren();
  }

  private async stopChildren(): Promise<void> {
    for (const managed of [this.vnc, this.xvfb]) {
      if (managed === undefined || managed.settled) continue;
      const pid = managed.child.pid;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      if (managed.child.exitCode === null && managed.child.signalCode === null) {
        if (pid !== undefined && process.platform !== 'win32') {
          try { process.kill(-pid, 'SIGTERM'); } catch { managed.child.kill('SIGTERM'); }
        } else managed.child.kill('SIGTERM');
        timeout = setTimeout(() => {
          if (managed.child.exitCode === null && managed.child.signalCode === null) {
            if (pid !== undefined && process.platform !== 'win32') {
              try { process.kill(-pid, 'SIGKILL'); } catch { managed.child.kill('SIGKILL'); }
            } else managed.child.kill('SIGKILL');
          }
        }, 5_000);
        timeout.unref();
      }
      await managed.exited;
      if (timeout !== undefined) clearTimeout(timeout);
      managed.settled = true;
      await new Promise<void>((resolve) => {
        if (managed.child.stderr?.readableEnded ?? true) { resolve(); return; }
        managed.child.stderr?.once('end', () => resolve());
        managed.child.stderr?.once('close', () => resolve());
      });
    }
    this.vnc = undefined;
    this.xvfb = undefined;
  }

  async statusResponse(): Promise<ControlResponse> {
    return success('status', {
      state: this.stopping ? 'stopping' : this.server === undefined ? 'starting' : 'running',
      mode: this.localMode ? 'local' : 'vnc',
      supervisorPid: process.pid,
      xvfb: this.localMode ? 'not-used' : this.xvfb?.child.exitCode === null ? 'running' : 'stopped',
      chromium: this.context === undefined ? 'stopped' : this.context.browser()?.isConnected() === true ? 'running' : 'failed',
      cdp: this.cdpDiscovery === undefined ? 'unready' : 'ready',
      cdpUrl: `http://127.0.0.1:${this.config.cdpPort}`,
      x11vnc: this.localMode ? 'not-used' : this.vnc?.child.exitCode === null ? 'running' : 'stopped',
    });
  }

  private spawnOwned(name: string, command: string, args: string[]): ManagedProcess {
    const child = spawn(command, args, { detached: true, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, ...(this.display === null ? {} : { DISPLAY: this.display }) } });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once('close', (code, signal) => resolve({ code, signal }));
      child.once('error', (cause) => this.logger.write(`${name} error: ${cause.message}`));
    });
    this.logger.write(`${name} started pid=${child.pid ?? 'unknown'}`);
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      for (const line of chunk.split(/\r?\n/u).filter((entry) => entry !== '')) this.logger.write(`${name}: ${line}`);
    });
    void exited.then(({ code, signal }) => {
      if (!this.stopping) this.failOwnedChild(new Error(`${name} exited code=${code ?? 'null'} signal=${signal ?? 'null'}`));
    });
    return { child, name, exited, settled: false };
  }

  private async waitForOwned(managed: ManagedProcess, durationMs: number): Promise<void> {
    const exited = managed.exited.then((result) => { throw new Error(`${managed.name} exited code=${result.code ?? 'null'} signal=${result.signal ?? 'null'}`); });
    await Promise.race([this.wait(durationMs), exited]);
  }

  private async handle(request: ControlRequest): Promise<ControlResponse> {
    if (request.op === 'status') {
      if (Object.keys(request).some((key) => key !== 'op')) return { ok: false, error: 'invalid request' };
      return this.statusResponse();
    }
    if (request.op === 'stop') {
      if (Object.keys(request).some((key) => key !== 'op')) return { ok: false, error: 'invalid request' };
      return success('stop', { state: 'stopping' });
    }
    return { ok: false, error: `unsupported operation: ${String(request.op)}` };
  }

  private async wait(ms: number): Promise<void> { await new Promise((resolve) => setTimeout(resolve, ms)); }
}
