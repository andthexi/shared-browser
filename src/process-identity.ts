import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { lstat, link, mkdir, open, readFile, readlink, realpath, unlink } from 'node:fs/promises';
import { dirname, join, parse, resolve, sep } from 'node:path';

const ownedPidFiles = new Map<string, { pid: number; startTime: string; contents: string; dev: bigint; ino: bigint; directory: PrivateDirectory }>();

interface ProcessRecord {
  pid: number;
  startTime: string;
  executable: string;
  args: string[];
  profileDir: string;
  socketPath: string;
}

interface PrivateDirectory {
  path: string;
  dev: bigint;
  ino: bigint;
}

async function privatePidDirectory(path: string, createMissing = false): Promise<PrivateDirectory | undefined> {
  const directory = resolve(dirname(path));
  const uid = process.geteuid?.();
  if (uid === undefined) throw new Error(`refusing PID file outside a private directory: ${directory}`);
  const absoluteRoot = parse(directory).root;
  const components = directory.slice(absoluteRoot.length).split(sep).filter(Boolean);
  if (components.length === 0) throw new Error(`refusing PID file outside a private directory: ${directory}`);
  let current = absoluteRoot;
  let trustedPrivateAncestor = false;
  let parentInfo = await lstat(current, { bigint: true });
  for (const component of components) {
    if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink() || (parentInfo.uid !== 0n && parentInfo.uid !== BigInt(uid))) {
      throw new Error(`refusing PID file through an unsafe ancestor: ${current}`);
    }
    const parentCanProtectChild = (parentInfo.mode & 0o1000n) !== 0n && (parentInfo.uid === 0n || parentInfo.uid === BigInt(uid));
    if (!trustedPrivateAncestor && (parentInfo.mode & 0o022n) !== 0n && !parentCanProtectChild) {
      throw new Error(`refusing PID file through an unsafe ancestor: ${current}`);
    }
    if (parentInfo.uid === BigInt(uid) && (parentInfo.mode & 0o777n) === 0o700n) trustedPrivateAncestor = true;
    current = join(current, component);
    let info;
    try { info = await lstat(current, { bigint: true }); }
    catch (cause) {
      if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT' && !createMissing) return undefined;
      if (!(cause instanceof Error && 'code' in cause && cause.code === 'ENOENT')) throw cause;
      try { await mkdir(current, { mode: 0o700 }); }
      catch (createCause) {
        if (!(createCause instanceof Error && 'code' in createCause && createCause.code === 'EEXIST')) throw createCause;
      }
      info = await lstat(current, { bigint: true });
    }
    if (!info.isDirectory() || info.isSymbolicLink() || (info.uid !== 0n && info.uid !== BigInt(uid))) {
      throw new Error(`refusing PID file through an unsafe ancestor: ${current}`);
    }
    const currentCanProtectChildren = (info.mode & 0o1000n) !== 0n && (info.uid === 0n || info.uid === BigInt(uid));
    if (!trustedPrivateAncestor && (info.mode & 0o022n) !== 0n && !currentCanProtectChildren) {
      throw new Error(`refusing PID file through an unsafe ancestor: ${current}`);
    }
    if (info.uid === BigInt(uid) && (info.mode & 0o777n) === 0o700n) trustedPrivateAncestor = true;
    parentInfo = info;
  }
  if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink() || parentInfo.uid !== BigInt(uid)
    || (parentInfo.mode & 0o777n) !== 0o700n || !trustedPrivateAncestor || await realpath(directory) !== directory) {
    throw new Error(`refusing PID file outside a private directory: ${directory}`);
  }
  return { path: directory, dev: parentInfo.dev, ino: parentInfo.ino };
}

async function assertPrivateDirectory(path: string, expected?: PrivateDirectory): Promise<PrivateDirectory> {
  const current = await privatePidDirectory(path);
  if (current === undefined) throw new Error(`refusing PID file outside a private directory: ${resolve(dirname(path))}`);
  if (expected !== undefined && (current.dev !== expected.dev || current.ino !== expected.ino)) {
    throw new Error(`refusing changed PID directory: ${current.path}`);
  }
  return current;
}

async function assertOwnedPidRecordFile(file: Awaited<ReturnType<typeof open>>): Promise<boolean> {
  const uid = process.geteuid?.();
  if (uid === undefined) return false;
  const info = await file.stat({ bigint: true });
  return info.isFile() && info.uid === BigInt(uid) && (info.mode & 0o0777n) === 0o600n;
}

function procStartTime(contents: string): string | undefined {
  const close = contents.lastIndexOf(')');
  if (close < 0) return undefined;
  return contents.slice(close + 2).trim().split(/\s+/u)[19];
}

async function processRecord(pid: number, config: { rootDir: string; profileDir: string; socketPath: string }): Promise<ProcessRecord | undefined> {
  try {
    const [command, executable, statContents] = await Promise.all([
      readFile(`/proc/${pid}/cmdline`), readlink(`/proc/${pid}/exe`), readFile(`/proc/${pid}/stat`, 'utf8'),
    ]);
    const args = command.toString('utf8').split('\0').filter((argument) => argument !== '');
    const startTime = procStartTime(statContents);
    if (startTime === undefined || args[0] !== executable
      || args.length !== 4 || args[1] !== resolve(config.rootDir, 'dist', 'cli.js')
      || args[2] !== 'start' || args[3] !== '--supervisor') return undefined;
    return { pid, startTime, executable, args, profileDir: resolve(config.profileDir), socketPath: resolve(config.socketPath) };
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && ['EACCES', 'ENOENT', 'EPERM'].includes(String(cause.code))) return undefined;
    throw cause;
  }
}

function validSupervisor(record: ProcessRecord, expected: { rootDir: string; profileDir: string; socketPath: string }): boolean {
  return record.executable.startsWith('/')
    && record.args.length === 4
    && record.args[0] === record.executable
    && record.args[1] === resolve(expected.rootDir, 'dist', 'cli.js')
    && record.args[2] === 'start'
    && record.args[3] === '--supervisor'
    && record.profileDir === resolve(expected.profileDir)
    && record.socketPath === resolve(expected.socketPath);
}

export async function writePidFile(path: string, pid: number, config: { profileDir: string; socketPath: string; rootDir?: string }): Promise<void> {
  const rootDir = config.rootDir ?? process.cwd();
  const record = await processRecord(pid, { rootDir, ...config });
  if (record === undefined || !validSupervisor(record, { rootDir, ...config })) throw new Error('unable to verify exact supervisor process identity');
  const directory = await privatePidDirectory(path, true);
  if (directory === undefined) throw new Error(`refusing PID file outside a private directory: ${resolve(dirname(path))}`);
  const contents = `${JSON.stringify(record)}\n`;
  const temporary = `${path}.${pid}.${randomUUID()}.tmp`;
  const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  let closed = false;
  try {
    await handle.writeFile(contents, 'utf8');
    await handle.sync();
    const info = await handle.stat({ bigint: true });
    if (info.uid !== BigInt(process.geteuid?.() ?? -1) || !info.isFile() || (info.mode & 0o0777n) !== 0o600n) {
      throw new Error(`refusing unexpected PID publication file: ${temporary}`);
    }
    await handle.close();
    closed = true;
    await assertPrivateDirectory(path, directory);
    await link(temporary, path);
    ownedPidFiles.set(resolve(path), { pid, startTime: record.startTime, contents, dev: info.dev, ino: info.ino, directory });
  } finally {
    if (!closed) await handle.close();
    await unlink(temporary).catch((cause: unknown) => {
      if (!(cause instanceof Error && 'code' in cause && cause.code === 'ENOENT')) throw cause;
    });
  }
}

async function readRecord(path: string): Promise<ProcessRecord | undefined> {
  const directory = await privatePidDirectory(path);
  if (directory === undefined) return undefined;
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (!(await assertOwnedPidRecordFile(file))) return undefined;
      await assertPrivateDirectory(path, directory);
      const value: unknown = JSON.parse(await file.readFile({ encoding: 'utf8' }));
      if (value === null || typeof value !== 'object') return undefined;
      const record = value as Partial<ProcessRecord>;
      if (!Number.isInteger(record.pid) || (record.pid ?? 0) <= 0 || typeof record.startTime !== 'string'
        || typeof record.executable !== 'string' || !Array.isArray(record.args) || !record.args.every((arg) => typeof arg === 'string')
        || typeof record.profileDir !== 'string' || typeof record.socketPath !== 'string') return undefined;
      return record as ProcessRecord;
    } finally { await file.close(); }
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return undefined;
    if (cause instanceof SyntaxError) return undefined;
    throw cause;
  }
}

export async function readPidFile(path: string): Promise<number | undefined> { return (await readRecord(path))?.pid; }

export async function verifyProcess(pid: number, pidFile: string, rootDir: string, config: { profileDir: string; socketPath: string }): Promise<boolean> {
  const record = await readRecord(pidFile);
  if (record === undefined || record.pid !== pid || !validSupervisor(record, { rootDir, ...config })) return false;
  const current = await processRecord(pid, { rootDir, ...config });
  return current !== undefined
    && current.startTime === record.startTime
    && current.executable === record.executable
    && current.args.length === record.args.length
    && current.args.every((argument, index) => argument === record.args[index])
    && current.profileDir === record.profileDir
    && current.socketPath === record.socketPath;
}

export async function removePidFile(path: string, pid?: number): Promise<void> {
  const owned = ownedPidFiles.get(resolve(path));
  if (owned === undefined || (pid !== undefined && owned.pid !== pid)) return;
  await assertPrivateDirectory(path, owned.directory);
  let current;
  try { current = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return;
    throw cause;
  }
  try {
    if (!(await assertOwnedPidRecordFile(current))) return;
    await assertPrivateDirectory(path, owned.directory);
    const info = await current.stat({ bigint: true });
    if (info.dev !== owned.dev || info.ino !== owned.ino || await current.readFile({ encoding: 'utf8' }) !== owned.contents) return;
    await assertPrivateDirectory(path, owned.directory);
    await unlink(path);
    ownedPidFiles.delete(resolve(path));
  } finally { await current.close(); }
}
