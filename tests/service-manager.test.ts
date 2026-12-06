import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, describe, expect, it } from 'vitest';
import { fixtureUnitPattern } from '../src/service-manager.js';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const installerPath = join(repositoryRoot, 'scripts', 'install-service.mjs');
const fixtures = new Set<string>();
const installedUnits = new Map<string, { directory: string; unitPath: string; managerLink: string; managerWantsLink: string }>();
const fixtureRoot = resolve(tmpdir());

function dirname(path: string): string { return path.slice(0, path.lastIndexOf('/')); }

function run(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveResult, reject) => {
    const child = spawn(file, args, { cwd: repositoryRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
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

function parseProperties(text: string): Map<string, string> {
  return new Map(text.trim().split(/\r?\n/u).map((line) => {
    const separator = line.indexOf('=');
    return separator < 0 ? [line, ''] : [line.slice(0, separator), line.slice(separator + 1)];
  }));
}

async function systemctl(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return run('systemctl', ['--user', ...args], env);
}

async function managerProperties(unit: string): Promise<Map<string, string>> {
  const output = await systemctl(['show', '--property=LoadState', '--property=UnitFileState', '--property=ActiveState', '--property=MainPID', '--property=FragmentPath', '--property=ExecStart', '--property=Restart', '--property=KillMode', unit]);
  expect(output.code, `${output.stdout}\n${output.stderr}`).toBe(0);
  return parseProperties(output.stdout);
}

async function makeFixture(): Promise<{ directory: string; unit: string; home: string; configHome: string; unitPath: string; managerLink: string; managerWantsLink: string; env: NodeJS.ProcessEnv }> {
  const directory = await mkdtemp(join(fixtureRoot, 'sbinst-'));
  fixtures.add(directory);
  await chmod(directory, 0o700);
  const unit = `shared-browser-cdp-test-${randomUUID().replaceAll('-', '')}.service`;
  const home = join(directory, 'home');
  const configHome = join(directory, 'config');
  await mkdir(home, { recursive: true, mode: 0o700 });
  await mkdir(configHome, { recursive: true, mode: 0o700 });
  await mkdir(join(home, '.config', 'systemd', 'user'), { recursive: true, mode: 0o700 });
  const unitPath = join(configHome, 'systemd', 'user', unit);
  const managerLink = join(homedir(), '.config', 'systemd', 'user', unit);
  const managerWantsLink = join(homedir(), '.config', 'systemd', 'user', 'default.target.wants', unit);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: home,
    XDG_CONFIG_HOME: configHome,
    TMPDIR: fixtureRoot,
    DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
  };
  return { directory, unit, home, configHome, unitPath, managerLink, managerWantsLink, env };
}

function registerFixtureCleanup(fixture: Awaited<ReturnType<typeof makeFixture>>): void {
  if (!fixtureUnitPattern.test(fixture.unit) || !resolve(fixture.unitPath).startsWith(`${resolve(fixture.directory)}/`)
    || dirname(fixture.managerLink) !== join(homedir(), '.config', 'systemd', 'user')
    || dirname(fixture.managerWantsLink) !== join(homedir(), '.config', 'systemd', 'user', 'default.target.wants')
    || fixture.managerLink === fixture.managerWantsLink) {
    throw new Error('refusing cleanup registration for a non-fixture service path');
  }
  installedUnits.set(fixture.unit, {
    directory: fixture.directory,
    unitPath: fixture.unitPath,
    managerLink: fixture.managerLink,
    managerWantsLink: fixture.managerWantsLink,
  });
}

async function removeOwnedLink(path: string, unit: string, expectedTarget: string): Promise<void> {
  if (!fixtureUnitPattern.test(unit) || path.slice(path.lastIndexOf('/') + 1) !== unit) throw new Error(`refusing cleanup for an unexpected manager link name: ${path}`);
  let entry;
  try { entry = await lstat(path); }
  catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return;
    throw cause;
  }
  if (!entry.isSymbolicLink()) throw new Error(`refusing to remove a non-symlink manager entry: ${path}`);
  const target = await readlink(path);
  if (target !== expectedTarget) throw new Error(`refusing to remove a manager link with a foreign target: ${path}`);
  await unlink(path);
}

async function assertMissing(path: string): Promise<void> {
  try {
    await lstat(path);
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return;
    throw cause;
  }
  throw new Error(`expected fixture path to be absent: ${path}`);
}

async function cleanFixture(unit: string, paths: { directory: string; unitPath: string; managerLink: string; managerWantsLink: string }): Promise<void> {
  if (!fixtureUnitPattern.test(unit) || !resolve(paths.unitPath).startsWith(`${resolve(paths.directory)}/`)
    || dirname(paths.managerLink) !== join(homedir(), '.config', 'systemd', 'user')
    || dirname(paths.managerWantsLink) !== join(homedir(), '.config', 'systemd', 'user', 'default.target.wants')) {
    throw new Error(`refusing cleanup outside the registered isolated fixture: ${unit}`);
  }
  const before = await systemctl(['show', '--property=LoadState', '--property=ActiveState', '--property=MainPID', unit]);
  if (before.code !== 0) throw new Error(`unable to verify fixture service before cleanup ${unit}: ${before.stdout}\n${before.stderr}`);
  const beforeProperties = parseProperties(before.stdout);
  const beforeState = beforeProperties.get('LoadState');
  if (beforeState === 'loaded') {
    if (beforeProperties.get('ActiveState') !== 'inactive' || beforeProperties.get('MainPID') !== '0') {
      throw new Error(`preserving fixture because ${unit} is not verified inactive with MainPID=0`);
    }
  } else if (beforeState !== 'not-found') {
    throw new Error(`preserving fixture because ${unit} has an uncertain load state: ${beforeState ?? 'missing'}`);
  }
  await removeOwnedLink(paths.managerWantsLink, unit, paths.unitPath);
  await removeOwnedLink(paths.managerLink, unit, paths.unitPath);
  const reload = await systemctl(['daemon-reload']);
  if (reload.code !== 0) throw new Error(`unable to reload systemd after fixture cleanup ${unit}: ${reload.stdout}\n${reload.stderr}`);
  const after = await systemctl(['show', '--property=LoadState', unit]);
  if (after.code !== 0 || parseProperties(after.stdout).get('LoadState') !== 'not-found') {
    throw new Error(`preserving fixture because ${unit} remains loaded after cleanup: ${after.stdout}\n${after.stderr}`);
  }
  await assertMissing(paths.managerWantsLink);
  await assertMissing(paths.managerLink);
  await rm(paths.directory, { recursive: true, force: false });
  fixtures.delete(paths.directory);
  installedUnits.delete(unit);
}

async function runInstaller(fixture: Awaited<ReturnType<typeof makeFixture>>, unit = fixture.unit): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return run(process.execPath, [installerPath, unit], fixture.env);
}

async function parsedResult(outcome: { stdout: string }): Promise<Record<string, unknown>> {
  return JSON.parse(outcome.stdout.trim()) as Record<string, unknown>;
}

interface InstallerSyscallResult { code: number; stdout: string; stderr: string }
interface InstallerSyscall { (args: string[], env?: NodeJS.ProcessEnv): Promise<InstallerSyscallResult> }
interface InstallerModule {
  installService(args: string[], dependencies: {
    syscall: InstallerSyscall;
    resolveHome(env: NodeJS.ProcessEnv): Promise<{ home: string; configHome: string }>;
    nodePath: string;
    checkoutPath: string;
  }): Promise<InstallerSyscallResult>;
  resolveHome(env: NodeJS.ProcessEnv): Promise<{ home: string; configHome: string }>;
}

function restoreEnvironment(name: 'HOME' | 'XDG_CONFIG_HOME', value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

describe('explicit user-service installer', () => {
  it('renders, installs, loads, enables, and reads back the exact isolated unit without starting it', async () => {
    const fixture = await makeFixture();
    registerFixtureCleanup(fixture);
    expect(await lstat(fixture.managerLink).catch((cause: unknown) => cause)).toMatchObject({ code: 'ENOENT' });
    const install = await runInstaller(fixture);
    expect(install.code, `${install.stdout}\n${install.stderr}`).toBe(0);
    const response = await parsedResult(install);
    expect(response).toMatchObject({ ok: true, command: 'install-service', unit: fixture.unit, path: fixture.unitPath, state: 'enabled' });

    const bytes = await readFile(fixture.unitPath);
    const targetIdentity = await lstat(fixture.unitPath);
    expect(targetIdentity.mode & 0o777).toBe(0o600);
    const managerLink = await readlink(fixture.managerLink);
    expect(managerLink).toBe(fixture.unitPath);
    expect(await readlink(fixture.managerWantsLink)).toBe(fixture.unitPath);
    expect((await realpath(fixture.managerLink))).toBe(await realpath(fixture.unitPath));
    const text = bytes.toString('utf8');
    expect(text).toContain(`WorkingDirectory=${repositoryRoot}`);
    expect(text).toContain(`ExecStart="${process.execPath}" "${join(repositoryRoot, 'dist', 'cli.js')}" start --supervisor`);
    expect(text).toContain('After=basic.target');
    expect(text).toContain('Restart=on-failure');
    expect(text).toContain('KillMode=control-group');
    expect(text).toContain('WantedBy=default.target');
    expect(text).not.toContain('@ROOT@');
    const verified = await run('systemd-analyze', ['verify', fixture.unitPath], fixture.env);
    expect(verified.code, `${verified.stdout}\n${verified.stderr}`).toBe(0);

    const properties = await managerProperties(fixture.unit);
    expect(properties.get('LoadState')).toBe('loaded');
    expect(properties.get('UnitFileState')).toBe('enabled');
    expect(properties.get('ActiveState')).toBe('inactive');
    expect(properties.get('MainPID')).toBe('0');
    expect(properties.get('FragmentPath')).toBe(fixture.managerLink);
    expect(properties.get('ExecStart')).toContain(`argv[]=${process.execPath} ${join(repositoryRoot, 'dist', 'cli.js')} start --supervisor`);
    expect(properties.get('Restart')).toBe('on-failure');
    expect(properties.get('KillMode')).toBe('control-group');
    expect(await readFile(fixture.unitPath)).toEqual(bytes);

    const repeated = await runInstaller(fixture);
    expect(repeated.code).toBe(1);
    expect(await parsedResult(repeated)).toMatchObject({ ok: false });
    expect(await readFile(fixture.unitPath)).toEqual(bytes);
    const afterRepeat = await managerProperties(fixture.unit);
    expect(afterRepeat.get('UnitFileState')).toBe('enabled');
    expect(afterRepeat.get('ActiveState')).toBe('inactive');
    expect(afterRepeat.get('MainPID')).toBe('0');
    expect(afterRepeat.get('FragmentPath')).toBe(fixture.managerLink);
  }, 30_000);

  it('rejects a loaded foreign unit and preserves the foreign target and manager identity', async () => {
    const fixture = await makeFixture();
    registerFixtureCleanup(fixture);
    await mkdir(dirname(fixture.unitPath), { recursive: true, mode: 0o700 });
    const foreign = '[Unit]\nDescription=Foreign isolated fixture\nAfter=basic.target\n[Service]\nType=oneshot\nExecStart=/usr/bin/true\n[Install]\nWantedBy=default.target\n';
    await writeFile(fixture.unitPath, foreign, { mode: 0o600, flag: 'wx' });
    await symlink(fixture.unitPath, fixture.managerLink);
    const reload = await systemctl(['daemon-reload']);
    expect(reload.code, `${reload.stdout}\n${reload.stderr}`).toBe(0);
    const before = await managerProperties(fixture.unit);
    expect(before.get('LoadState')).toBe('loaded');
    expect(before.get('FragmentPath')).toBe(fixture.managerLink);
    const refused = await runInstaller(fixture);
    expect(refused.code).toBe(1);
    expect(await parsedResult(refused)).toMatchObject({ ok: false });
    expect(await readFile(fixture.unitPath, 'utf8')).toBe(foreign);
    expect(await readlink(fixture.managerLink)).toBe(fixture.unitPath);
    const after = await managerProperties(fixture.unit);
    expect(after.get('LoadState')).toBe('loaded');
    expect(after.get('FragmentPath')).toBe(fixture.managerLink);
    expect(after.get('ExecStart')).toContain('argv[]=/usr/bin/true');
  }, 30_000);

  it('refuses pre-existing files, symlinks, and directories without changing them', async () => {
    for (const kind of ['file', 'symlink', 'directory'] as const) {
      const fixture = await makeFixture();
      registerFixtureCleanup(fixture);
      await mkdir(dirname(fixture.unitPath), { recursive: true, mode: 0o700 });
      if (kind === 'file') await writeFile(fixture.unitPath, 'foreign-bytes\n', { mode: 0o600, flag: 'wx' });
      if (kind === 'directory') await mkdir(fixture.unitPath, { mode: 0o700 });
      if (kind === 'symlink') {
        const foreignPath = join(fixture.directory, 'foreign.unit');
        await writeFile(foreignPath, 'foreign-symlink-target\n', { mode: 0o600, flag: 'wx' });
        await symlink(foreignPath, fixture.unitPath);
      }
      const before = await lstat(fixture.unitPath);
      const symlinkBefore = kind === 'symlink' ? await readlink(fixture.unitPath) : undefined;
      const contentsBefore = kind === 'file' ? await readFile(fixture.unitPath) : undefined;
      const refused = await runInstaller(fixture);
      expect(refused.code).toBe(1);
      expect(await parsedResult(refused)).toMatchObject({ ok: false });
      const after = await lstat(fixture.unitPath);
      expect(after.isFile()).toBe(before.isFile());
      expect(after.isDirectory()).toBe(before.isDirectory());
      expect(after.isSymbolicLink()).toBe(before.isSymbolicLink());
      if (symlinkBefore !== undefined) expect(await readlink(fixture.unitPath)).toBe(symlinkBefore);
      if (contentsBefore !== undefined) expect(await readFile(fixture.unitPath)).toEqual(contentsBefore);
      expect(await lstat(fixture.managerLink).catch((cause: unknown) => cause)).toMatchObject({ code: 'ENOENT' });
    }
  }, 30_000);

  it('refuses a dangling final target symlink without touching its target or the manager entry', async () => {
    const fixture = await makeFixture();
    registerFixtureCleanup(fixture);
    await mkdir(dirname(fixture.unitPath), { recursive: true, mode: 0o700 });
    const foreignPath = join(fixture.directory, 'dangling-target');
    await symlink(foreignPath, fixture.unitPath);
    const before = await lstat(fixture.unitPath);
    const refused = await runInstaller(fixture);
    expect(refused.code).toBe(1);
    expect(await parsedResult(refused)).toMatchObject({ ok: false });
    const after = await lstat(fixture.unitPath);
    expect(after.isSymbolicLink()).toBe(true);
    expect(after.dev).toBe(before.dev);
    expect(after.ino).toBe(before.ino);
    expect(await readlink(fixture.unitPath)).toBe(foreignPath);
    await expect(lstat(fixture.managerLink)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 30_000);

  it('refuses a relative XDG config path before creating the unit or manager entries', async () => {
    const fixture = await makeFixture();
    registerFixtureCleanup(fixture);
    fixture.env.XDG_CONFIG_HOME = 'relative-config';
    const refused = await runInstaller(fixture);
    expect(refused.code).toBe(1);
    expect(await parsedResult(refused)).toMatchObject({ ok: false, error: expect.stringContaining('XDG_CONFIG_HOME must be an absolute directory') });
    await expect(lstat(fixture.unitPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(fixture.managerLink)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 30_000);

  it('preserves a foreign inode replacing the published target during installer rollback', async () => {
    const fixture = await makeFixture();
    registerFixtureCleanup(fixture);
    const foreign = Buffer.from('[Unit]\nDescription=foreign replacement\n');
    let replaced = false;
    let originalIdentity: { dev: number; ino: number } | undefined;
    let foreignIdentity: { dev: number; ino: number } | undefined;
    const installer = await import(installerPath) as InstallerModule;
    const oldHome = process.env.HOME;
    const oldConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.HOME = fixture.home;
    process.env.XDG_CONFIG_HOME = fixture.configHome;
    let outcome: InstallerSyscallResult;
    try {
      outcome = await installer.installService([fixture.unit], {
        resolveHome: installer.resolveHome,
        nodePath: process.execPath,
        checkoutPath: repositoryRoot,
        syscall: async (args, env) => {
          const answer = await systemctl(args, env ?? process.env);
          const code = answer.code ?? 1;
          if (args[0] === 'daemon-reload' && !replaced && code === 0) {
            const before = await lstat(fixture.unitPath);
            originalIdentity = { dev: before.dev, ino: before.ino };
            const replacement = join(dirname(fixture.unitPath), `.${fixture.unit}.foreign`);
            await writeFile(replacement, foreign, { mode: 0o600, flag: 'wx' });
            await rename(replacement, fixture.unitPath);
            const after = await lstat(fixture.unitPath);
            foreignIdentity = { dev: after.dev, ino: after.ino };
            replaced = true;
            return { code: 1, stdout: answer.stdout, stderr: 'injected post-reload syscall failure' };
          }
          return { ...answer, code };
        },
      });
    } finally {
      restoreEnvironment('HOME', oldHome);
      restoreEnvironment('XDG_CONFIG_HOME', oldConfigHome);
    }
    expect(outcome.code).toBe(1);
    expect(replaced).toBe(true);
    expect(originalIdentity).toBeDefined();
    expect(foreignIdentity).toBeDefined();
    expect(foreignIdentity).not.toEqual(originalIdentity);
    expect(await parsedResult(outcome)).toMatchObject({ ok: false, error: expect.stringContaining('injected post-reload syscall failure') });
    expect(await readFile(fixture.unitPath)).toEqual(foreign);
    await expect(lstat(fixture.managerLink)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(fixture.managerWantsLink)).rejects.toMatchObject({ code: 'ENOENT' });
    const after = await systemctl(['show', '--property=LoadState', fixture.unit]);
    expect(after.code, `${after.stdout}\n${after.stderr}`).toBe(0);
    expect(parseProperties(after.stdout).get('LoadState')).toBe('not-found');
  }, 30_000);

  it('offers static installer help without user homes, manager calls, or install files', async () => {
    const directory = await mkdtemp(join(fixtureRoot, 'sbinst-help-'));
    fixtures.add(directory);
    const outcome = await run(process.execPath, [installerPath, '--help'], {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: join(directory, 'missing-home'),
      XDG_CONFIG_HOME: join(directory, 'missing-config'),
      TMPDIR: fixtureRoot,
    });
    expect(outcome.code).toBe(0);
    expect(outcome.stdout).toBe('usage: node scripts/install-service.mjs [unit-name]\n');
    expect(outcome.stderr).toBe('');
    await expect(lstat(join(directory, 'missing-home'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(join(directory, 'missing-config'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

afterAll(async () => {
  const cleanupErrors: string[] = [];
  for (const [unit, paths] of [...installedUnits]) {
    try { await cleanFixture(unit, paths); }
    catch (cause) { cleanupErrors.push(`${unit}: ${cause instanceof Error ? cause.message : String(cause)}`); }
  }
  for (const directory of [...fixtures]) {
    if ([...installedUnits.values()].some((paths) => paths.directory === directory)) continue;
    await rm(directory, { recursive: true, force: false });
    fixtures.delete(directory);
  }
  if (cleanupErrors.length > 0) throw new Error(`fixture cleanup was incomplete; preserving uncertain fixtures:\n${cleanupErrors.join('\n')}`);
});
