#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { spawn } from 'node:child_process';
import { lstat, link, mkdir, open, readFile, readlink, realpath, stat, unlink } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expectedServiceCommand, fixtureUnitPattern, productionUnitName, renderServiceTemplate, unitFilePath, validateUnitName } from '../dist/service-manager.js';

export { fixtureUnitPattern } from '../dist/service-manager.js';

const usage = 'usage: node scripts/install-service.mjs [unit-name]';

function result(code, stdout = '', stderr = '') {
  return { code, stdout, stderr };
}

async function canonicalDestination(path) {
  const suffix = [];
  let current = path;
  while (true) {
    try {
      return resolve(await realpath(current), ...suffix);
    } catch (cause) {
      if (!(cause instanceof Error && 'code' in cause && cause.code === 'ENOENT')) throw cause;
      const parent = dirname(current);
      if (parent === current) throw cause;
      suffix.unshift(current.slice(parent.length + 1));
      current = parent;
    }
  }
}

async function systemctl(args, env = process.env) {
  return new Promise((resolveResult) => {
    const child = spawn('systemctl', ['--user', ...args], { stdio: ['ignore', 'pipe', 'pipe'], env });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', (cause) => resolveResult(result(127, stdout, cause.message)));
    child.once('close', (code) => resolveResult(result(code ?? 1, stdout, stderr)));
  });
}

export async function resolveHome(env) {
  const home = env.HOME;
  if (home === undefined || !home.startsWith('/')) throw new Error('HOME must be an absolute directory');
  const canonicalHome = await realpath(home);
  const configured = env.XDG_CONFIG_HOME;
  const configHome = configured === undefined || configured === '' ? resolve(canonicalHome, '.config') : configured;
  if (!configHome.startsWith('/')) throw new Error('XDG_CONFIG_HOME must be an absolute directory');
  const canonicalConfigHome = await canonicalDestination(configHome);
  return { home: canonicalHome, configHome: canonicalConfigHome };
}

async function managerSearchPath(syscall) {
  const answer = await syscall(['show', '--property=UnitPath']);
  if (answer.code !== 0) throw new Error(`unable to read systemd user manager search path: ${answer.stderr.trim()}`);
  const value = parseSystemdProperties(answer.stdout).get('UnitPath');
  const paths = value?.split(/\s+/u).filter(Boolean) ?? [];
  if (paths.length === 0 || paths.some((path) => !path.startsWith('/'))) throw new Error('systemd returned an invalid user manager search path');
  const accountHome = await realpath(userInfo().homedir);
  const candidate = resolve(accountHome, '.config', 'systemd', 'user');
  const canonicalCandidate = await canonicalDestination(candidate);
  if (!paths.some((path) => resolve(path) === canonicalCandidate)) {
    throw new Error(`native account user service directory is not in the systemd manager search path: ${canonicalCandidate}`);
  }
  const info = await stat(canonicalCandidate).catch(() => undefined);
  const uid = process.getuid?.();
  if (info === undefined || !info.isDirectory() || uid === undefined || info.uid !== uid) {
    throw new Error(`refusing systemd user manager directory missing or not owned by the running account: ${canonicalCandidate}`);
  }
  return { accountHome, directory: canonicalCandidate, env: { ...process.env, HOME: accountHome, XDG_CONFIG_HOME: resolve(accountHome, '.config') } };
}

function ownedIdentity(info) {
  return { dev: info.dev, ino: info.ino };
}

async function removeOwnedLink(path, identity, expectedTarget) {
  if (identity === undefined) return true;
  const current = await lstat(path).catch((cause) => {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return undefined;
    throw cause;
  });
  if (current === undefined) return true;
  if (!current.isSymbolicLink() || current.dev !== identity.dev || current.ino !== identity.ino) return false;
  const linkTarget = await readlink(path);
  if (expectedTarget !== undefined && linkTarget !== expectedTarget) return false;
  await unlink(path);
  return true;
}

async function removeOwnedFile(path, identity) {
  if (identity === undefined) return true;
  const current = await lstat(path).catch((cause) => {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return undefined;
    throw cause;
  });
  if (current === undefined) return true;
  if (!current.isFile() || current.isSymbolicLink() || current.dev !== identity.dev || current.ino !== identity.ino) return false;
  await unlink(path);
  return true;
}

export async function installService(args, dependencies) {
  let unitName;
  let target;
  let managerLink;
  let wantsLink;
  let publishedIdentity;
  let managerLinkIdentity;
  let wantsLinkIdentity;
  let wantsLinkExpected;
  let managerEnv = process.env;
  let managerChanged = false;
  let reloadRequired = false;
  let rendered = '';
  const cleanup = async () => {
    let complete = true;
    if (managerLink !== undefined && managerLinkIdentity !== undefined) {
      try { complete = await removeOwnedLink(managerLink, managerLinkIdentity, target) && complete; }
      catch { complete = false; }
      managerChanged = true;
    }
    if (wantsLink !== undefined && wantsLinkIdentity !== undefined) {
      try { complete = await removeOwnedLink(wantsLink, wantsLinkIdentity, wantsLinkExpected) && complete; }
      catch { complete = false; }
      managerChanged = true;
    }
    if (publishedIdentity !== undefined && target !== undefined) {
      try { complete = await removeOwnedFile(target, publishedIdentity) && complete; }
      catch { complete = false; }
    }
    if (managerChanged || reloadRequired) {
      try {
        const reload = await dependencies.syscall(['daemon-reload']);
        complete = reload.code === 0 && complete;
      } catch { complete = false; }
    }
    if (!complete) throw new Error('installation failed and rollback could not prove ownership of every created artifact');
  };
  try {
    unitName = validateUnitName(args[0] ?? productionUnitName);
    if (args.length > 1) throw new Error(usage);
    if (unitName !== productionUnitName && !fixtureUnitPattern.test(unitName)) throw new Error(`installer only targets ${productionUnitName} or a unique fixture unit`);
    const homeInfo = await dependencies.resolveHome(process.env);
    const manager = await managerSearchPath(dependencies.syscall);
    managerEnv = manager.env;
    target = unitFilePath(homeInfo.home, unitName, homeInfo.configHome);
    const targetDirectory = dirname(target);
    const managerDirectory = manager.directory;
    const templatePath = dependencies.templatePath ?? resolve(dependencies.checkoutPath, 'deploy', 'shared-browser.service.in');
    rendered = renderServiceTemplate(templatePath, dependencies.nodePath, dependencies.checkoutPath);
    managerLink = resolve(managerDirectory, unitName);
    const installAlias = target;
    const installLocation = installAlias;
    if (installAlias !== undefined) {
      const aliasEntry = await lstat(installAlias).catch((cause) => {
        if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return undefined;
        throw cause;
      });
      if (aliasEntry !== undefined) throw new Error(`refusing to overwrite existing service unit target: ${installAlias}`);
      const aliasDirectory = await lstat(dirname(installAlias)).catch((cause) => {
        if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return undefined;
        throw cause;
      });
      if (aliasDirectory !== undefined && !aliasDirectory.isDirectory()) throw new Error(`refusing non-directory service unit target parent: ${dirname(installAlias)}`);
    }
    if (managerLink !== target) {
      const managerEntry = await lstat(managerLink).catch((cause) => {
        if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return undefined;
        throw cause;
      });
      if (managerEntry !== undefined) throw new Error(`refusing existing systemd search-path entry: ${managerLink}`);
    }
    const expectedWantsLink = resolve(managerDirectory, 'default.target.wants', unitName);
    const existingWantsLink = await lstat(expectedWantsLink).catch((cause) => {
      if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return undefined;
      throw cause;
    });
    if (existingWantsLink !== undefined) throw new Error(`refusing existing systemd enablement entry: ${expectedWantsLink}`);
    const existing = await lstat(installLocation).catch((cause) => {
      if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return undefined;
      throw cause;
    });
    if (existing !== undefined) throw new Error(`refusing to overwrite existing service unit target: ${installLocation}`);
    const before = await dependencies.syscall(['show', '--property=LoadState', '--property=FragmentPath', unitName]);
    if (before.code === 0) {
      const properties = parseSystemdProperties(before.stdout);
      if (properties.get('LoadState') !== 'not-found') throw new Error(`refusing existing systemd unit ownership: ${unitName}`);
    } else if (!before.stderr.includes('not found') && !before.stderr.includes('not loaded')) {
      throw new Error(`unable to verify unit ownership: ${before.stderr.trim()}`);
    }
    await mkdir(targetDirectory, { recursive: true, mode: 0o700 });
    const temp = resolve(targetDirectory, `.${unitName}.${process.pid}.${randomUUID()}.tmp`);
    const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      await handle.writeFile(rendered, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await link(temp, target);
      publishedIdentity = ownedIdentity(await lstat(target));
    } finally {
      await unlink(temp).catch(() => undefined);
    }
    if (managerLink !== target) {
      const linkResult = await dependencies.syscall(['link', target], managerEnv);
      if (linkResult.code !== 0) throw new Error(`unable to link installed unit into the systemd user manager search path: ${linkResult.stderr.trim()}`);
      const managerEntryAfter = await lstat(managerLink);
      managerLinkIdentity = ownedIdentity(managerEntryAfter);
      if (!managerEntryAfter.isSymbolicLink() || await readlink(managerLink) !== target) throw new Error(`systemd manager link does not identify the installed unit: ${unitName}`);
      managerChanged = true;
      reloadRequired = true;
    }
    if (!(await readFile(target, 'utf8').then((contents) => contents === rendered))) throw new Error('service unit readback mismatch');
    const reload = await dependencies.syscall(['daemon-reload']);
    if (reload.code !== 0) throw new Error(`systemd daemon-reload failed: ${reload.stderr.trim()}`);
    const loaded = await dependencies.syscall(['show', '--property=LoadState', '--property=FragmentPath', unitName]);
    if (loaded.code !== 0) throw new Error(`unable to read installed systemd unit: ${loaded.stderr.trim()}`);
    const loadedProperties = parseSystemdProperties(loaded.stdout);
    const expectedFragment = await realpath(target);
    if (loadedProperties.get('LoadState') !== 'loaded' || ![managerLink, target].includes(loadedProperties.get('FragmentPath') ?? '')) {
      throw new Error('systemd loaded unit identity readback mismatch');
    }
    const fragmentRealpath = await realpath(loadedProperties.get('FragmentPath'));
    if (fragmentRealpath !== expectedFragment) throw new Error('systemd loaded unit canonical identity readback mismatch');
    const exact = await dependencies.syscall(['show', '--property=FragmentPath', '--property=ExecStart', '--property=Restart', '--property=KillMode', unitName]);
    if (exact.code !== 0) throw new Error(`unable to read installed service command: ${exact.stderr.trim()}`);
    const exactProperties = parseSystemdProperties(exact.stdout);
    const expectedCommand = expectedServiceCommand(dependencies.nodePath, dependencies.checkoutPath);
    const actualCommand = parseExecStart(exactProperties.get('ExecStart') ?? '');
    if (!arraysEqual(actualCommand, expectedCommand)
      || exactProperties.get('Restart') !== 'on-failure' || exactProperties.get('KillMode') !== 'control-group') {
      throw new Error('installed service ownership or command readback mismatch');
    }
    const current = await dependencies.syscall(['show', '--property=ActiveState', '--property=MainPID', unitName]);
    if (current.code !== 0) throw new Error(`unable to verify installed service is stopped: ${current.stderr.trim()}`);
    const currentProperties = parseSystemdProperties(current.stdout);
    if (currentProperties.get('ActiveState') !== 'inactive' || currentProperties.get('MainPID') !== '0') {
      throw new Error('refusing to install or enable an active service; stop it first');
    }
    const enabledState = await dependencies.syscall(['show', '--property=UnitFileState', unitName]);
    if (enabledState.code !== 0) throw new Error(`unable to read installed service enablement: ${enabledState.stderr.trim()}`);
    const stateBeforeEnable = parseSystemdProperties(enabledState.stdout).get('UnitFileState');
    if (stateBeforeEnable !== 'enabled') {
      if (stateBeforeEnable !== 'disabled' && stateBeforeEnable !== 'linked' && stateBeforeEnable !== 'linked-runtime') {
        throw new Error(`refusing unexpected service unit-file state: ${stateBeforeEnable ?? 'unknown'}`);
      }
      const enable = await dependencies.syscall(['enable', unitName], managerEnv);
      if (enable.code !== 0) throw new Error(`unable to enable installed service for boot: ${enable.stderr.trim()}`);
      wantsLink = resolve(managerDirectory, 'default.target.wants', unitName);
      wantsLinkExpected = target;
      await lstat(wantsLink).catch((cause) => {
        if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return undefined;
        throw cause;
      }).then((entry) => { if (entry === undefined) throw new Error('systemd enablement link is missing after enable'); });
      const enabledLink = await lstat(wantsLink);
      wantsLinkIdentity = ownedIdentity(enabledLink);
      managerChanged = true;
      reloadRequired = true;
      if (!enabledLink.isSymbolicLink() || await readlink(wantsLink) !== target) throw new Error('systemd enable link does not identify the installed unit');
    }
    const enabled = await dependencies.syscall(['show', '--property=UnitFileState', '--property=ActiveState', '--property=MainPID', unitName]);
    if (enabled.code !== 0) throw new Error(`unable to read installed service enablement: ${enabled.stderr.trim()}`);
    const enabledProperties = parseSystemdProperties(enabled.stdout);
    if (enabledProperties.get('UnitFileState') !== 'enabled' || enabledProperties.get('ActiveState') !== 'inactive' || enabledProperties.get('MainPID') !== '0') {
      throw new Error('installed service must be enabled but remain inactive with MainPID=0');
    }
    return result(0, JSON.stringify({ ok: true, command: 'install-service', unit: unitName, path: target, state: 'enabled' }));
  } catch (cause) {
    try { await cleanup(); }
    catch (rollbackCause) { return result(1, JSON.stringify({ ok: false, error: `${cause instanceof Error ? cause.message : String(cause)}; ${rollbackCause instanceof Error ? rollbackCause.message : String(rollbackCause)}` })); }
    return result(1, JSON.stringify({ ok: false, error: cause instanceof Error ? cause.message : String(cause) }));
  }
}

function parseSystemdProperties(text) {
  const properties = new Map();
  for (const line of text.split(/\r?\n/u)) {
    const separator = line.indexOf('=');
    if (separator > 0) properties.set(line.slice(0, separator), line.slice(separator + 1));
  }
  return properties;
}

function parseExecStart(text) {
  const match = /(?:^|; )argv\[\]=([^;]*)(?:;|$)/u.exec(text);
  if (match === null) return [];
  return match[1].trim().split(/\s+/u).map((argument) => argument.replaceAll('%%', '%').replaceAll('\\x20', ' ').replaceAll('\\x09', '\t').replaceAll('\\\\', '\\').replaceAll('\\"', '"'));
}

function arraysEqual(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

const scriptPath = process.argv[1];
if (scriptPath !== undefined && import.meta.url === new URL(`file://${resolve(scriptPath)}`).href) {
  const args = process.argv.slice(2);
  if (args.length === 1 && ['--help', '-h', 'help'].includes(args[0] ?? '')) {
    process.stdout.write(`${usage}\n`);
  } else {
    const scriptDir = dirname(fileURLToPath(import.meta.url));
    const checkoutPath = resolve(scriptDir, '..');
    const nodePath = process.execPath;
    void installService(args, {
      syscall: systemctl,
      resolveHome,
      nodePath,
      checkoutPath,
    }).then((outcome) => {
      if (outcome.stdout !== '') process.stdout.write(`${outcome.stdout}\n`);
      if (outcome.stderr !== '') process.stderr.write(`${outcome.stderr}\n`);
      process.exitCode = outcome.code;
    });
  }
}
