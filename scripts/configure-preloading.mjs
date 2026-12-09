import { chmod, link, lstat, mkdir, open, readFile, readdir, rename, stat, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

function objectValue(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Chromium Preferences must contain a JSON object');
  return value;
}

async function rejectSymlinkPath(path, includeMissing = false) {
  const absolute = resolve(path);
  const pieces = absolute.split(sep).filter(Boolean);
  let current = sep;
  for (const piece of pieces) {
    current = join(current, piece);
    try {
      const details = await lstat(current);
      if (details.isSymbolicLink()) throw new Error(`refusing symlink path: ${current}`);
      if (!details.isDirectory() && current !== absolute) throw new Error(`profile path ancestor is not a directory: ${current}`);
    } catch (cause) {
      if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') {
        if (includeMissing) continue;
        throw new Error(`path does not exist: ${current}`);
      }
      throw cause;
    }
  }
}

async function runningChromium(profileDir, procRoot) {
  let entries;
  try { entries = await readdir(procRoot); }
  catch (cause) { throw new Error(`cannot inspect process table ${procRoot}: ${cause instanceof Error ? cause.message : String(cause)}`); }
  for (const entry of entries) {
    if (!/^\d+$/u.test(entry)) continue;
    const base = join(procRoot, entry);
    try {
      const [comm, cmdline] = await Promise.all([readFile(join(base, 'comm'), 'utf8'), readFile(join(base, 'cmdline'))]);
      const rawCommand = cmdline.toString('utf8');
      const argv = rawCommand.split('\0').filter(Boolean);
      const firstArg = argv[0] ?? comm.trim();
      const flattened = argv.length === 1 && firstArg.includes(' ');
      const malformedFlattened = argv.length > 1 && firstArg.includes(' ');
      const command = flattened ? /^([^ ]+) (.*)$/u.exec(firstArg) : null;
      const executable = flattened ? command?.[1] : malformedFlattened ? firstArg.split(' ', 1)[0] : argv[0];
      const image = basename(executable ?? comm.trim()).toLowerCase();
      if (!/(?:chrom(?:e|ium)|chrome-headless-shell)(?:-browser)?(?:\.exe)?$/u.test(image)) continue;
      if (malformedFlattened) {
        if (rawCommand.includes('--user-data-dir')) throw new Error(`cannot safely determine Chromium profile for process ${entry}; refusing profile change`);
        continue;
      }
      if (flattened) {
        if (command === null || /[\t\r\n\f\v"']/u.test(rawCommand) || / {2,}| $/u.test(rawCommand)) {
          if (rawCommand.includes('--user-data-dir')) throw new Error(`cannot safely determine Chromium profile for process ${entry}; refusing profile change`);
          continue;
        }
        const values = [];
        let malformed = false;
        const switches = /(?:^| )--([A-Za-z0-9][A-Za-z0-9-]*)(?==| |$)(?:=([^ ]*))?/gu;
        for (const match of command[2].matchAll(switches)) {
          if (match[1] !== 'user-data-dir') continue;
          if (match[0].endsWith('--user-data-dir') || match[2] === undefined || match[2] === '') malformed = true;
          else values.push(match[2]);
        }
        if (values.some((candidate) => resolve(candidate) === profileDir)) return true;
        if (malformed) throw new Error(`cannot safely determine Chromium profile for process ${entry}; refusing profile change`);
      } else {
        for (let index = 1; index < argv.length; index += 1) {
          const arg = argv[index];
          const candidate = arg?.startsWith('--user-data-dir=') ? arg.slice('--user-data-dir='.length)
            : arg === '--user-data-dir' ? argv[index + 1] : undefined;
          if (candidate !== undefined && resolve(candidate) === profileDir) return true;
          if (arg === '--user-data-dir' && candidate === undefined) throw new Error(`cannot safely determine Chromium profile for process ${entry}; refusing profile change`);
        }
      }
    } catch (cause) {
      if (cause instanceof Error && 'code' in cause && ['ENOENT', 'ESRCH'].includes(String(cause.code))) continue;
      if (cause instanceof Error && 'code' in cause && ['EACCES', 'EPERM'].includes(String(cause.code))) {
        throw new Error(`cannot inspect process ${entry} while checking profile ownership`);
      }
      throw cause;
    }
  }
  return false;
}

async function snapshot(path) {
  try {
    const link = await lstat(path);
    if (link.isSymbolicLink()) throw new Error(`refusing symlink Preferences: ${path}`);
    if (!link.isFile()) throw new Error(`Preferences is not a regular file: ${path}`);
    const bytes = await readFile(path);
    const details = await stat(path);
    return { bytes, mode: details.mode & 0o777, dev: details.dev, ino: details.ino, mtimeMs: details.mtimeMs };
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return undefined;
    throw cause;
  }
}

function unchanged(before, after) {
  if (before === undefined || after === undefined) return before === after;
  return before.dev === after.dev && before.ino === after.ino && before.mtimeMs === after.mtimeMs && before.bytes.equals(after.bytes);
}

export async function configureProfile(profilePath, options = {}) {
  if (!isAbsolute(profilePath) || profilePath === sep) throw new Error('--profile-dir must be an absolute non-root profile path');
  const profileDir = resolve(profilePath);
  const procRoot = options.procRoot ?? '/proc';
  if (await runningChromium(profileDir, procRoot)) throw new Error(`refusing to change preferences while Chromium is running with profile ${profileDir}`);
  await rejectSymlinkPath(profileDir, true);
  let profileExists = true;
  try { await lstat(profileDir); } catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') profileExists = false;
    else throw cause;
  }
  if (!profileExists) await mkdir(profileDir, { recursive: true, mode: 0o700 });
  const defaultDir = join(profileDir, 'Default');
  await rejectSymlinkPath(defaultDir, true);
  let defaultExists = true;
  try { await lstat(defaultDir); } catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') defaultExists = false;
    else throw cause;
  }
  if (!defaultExists) await mkdir(defaultDir, { mode: 0o700 });
  const dirInfo = await lstat(defaultDir);
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) throw new Error(`refusing unsafe profile directory: ${defaultDir}`);
  const preferences = join(defaultDir, 'Preferences');
  const prior = await snapshot(preferences);
  let parsed = {};
  if (prior !== undefined) parsed = objectValue(JSON.parse(prior.bytes.toString('utf8')));
  const net = parsed.net === undefined ? {} : objectValue(parsed.net);
  if (net.network_prediction_options === 2) return { profileDir, changed: false, value: 2 };
  net.network_prediction_options = 2;
  parsed.net = net;
  const contents = `${JSON.stringify(parsed, null, 2)}\n`;
  const tempFile = join(defaultDir, `.Preferences-${randomUUID()}`);
  try {
    const mode = prior?.mode ?? 0o600;
    const handle = await open(tempFile, 'wx', mode);
    try {
      await handle.writeFile(contents);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(tempFile, mode);
    await rejectSymlinkPath(profileDir);
    const current = await snapshot(preferences);
    if (!unchanged(prior, current)) throw new Error('Chromium Preferences changed concurrently; refusing to overwrite');
    if (await runningChromium(profileDir, procRoot)) throw new Error(`refusing to change preferences while Chromium is running with profile ${profileDir}`);
    if (prior === undefined) {
      try { await link(tempFile, preferences); }
      catch (cause) {
        if (cause instanceof Error && 'code' in cause && cause.code === 'EEXIST') throw new Error('Chromium Preferences appeared concurrently; refusing to overwrite');
        throw cause;
      }
      await unlink(tempFile);
    } else {
      await rename(tempFile, preferences);
    }
    const directoryHandle = await open(dirname(preferences), 'r');
    try { await directoryHandle.sync(); }
    finally { await directoryHandle.close(); }
    return { profileDir, changed: true, value: 2 };
  } finally {
    await unlink(tempFile).catch((cause) => {
      if (!(cause instanceof Error && 'code' in cause && cause.code === 'ENOENT')) throw cause;
    });
  }
}

async function main(args) {
  if (args.length !== 2 || args[0] !== '--profile-dir' || args[1] === undefined || !isAbsolute(args[1])) {
    process.stderr.write('Usage: node scripts/configure-preloading.mjs --profile-dir /absolute/path/to/profile\n');
    process.exitCode = 2;
    return;
  }
  const result = await configureProfile(args[1]);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((cause) => {
    process.stderr.write(`${cause instanceof Error ? cause.message : String(cause)}\n`);
    process.exitCode = 1;
  });
}
