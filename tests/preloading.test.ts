import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';

const fixtures: string[] = [];

async function makeFixture(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'shared-browser-preload-'));
  fixtures.push(path);
  return path;
}

async function configureProfile(profileDir: string, procRoot?: string): Promise<{ profileDir: string; changed: boolean; value: number }> {
  const source = [
    'import { configureProfile } from "./scripts/configure-preloading.mjs";',
    'const result = await configureProfile(process.argv[1], process.argv[2] ? { procRoot: process.argv[2] } : {});',
    'console.log(JSON.stringify(result));',
  ].join('\n');
  const args = ['--input-type=module', '-e', source, profileDir];
  if (procRoot !== undefined) args.push(procRoot);
  const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveResult, reject) => {
    const child = spawn(process.execPath, args, { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolveResult({ code, stdout, stderr }));
  });
  if (result.code !== 0) {
    const message = result.stderr.trim().split('\n').find((line) => line.startsWith('Error: '));
    throw new Error(message?.slice('Error: '.length) ?? result.stderr.trim());
  }
  return JSON.parse(result.stdout) as { profileDir: string; changed: boolean; value: number };
}

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe('offline Chromium network preloading configuration', () => {
  it('creates a private fresh profile and only sets the targeted preference', async () => {
    const fixture = await makeFixture();
    const profile = join(fixture, 'new-profile');

    await expect(configureProfile(profile)).resolves.toEqual({ profileDir: profile, changed: true, value: 2 });

    const prefs = JSON.parse(await readFile(join(profile, 'Default', 'Preferences'), 'utf8')) as Record<string, unknown>;
    expect(prefs).toEqual({ net: { network_prediction_options: 2 } });
    expect((await lstat(profile)).mode & 0o777).toBe(0o700);
    expect((await lstat(join(profile, 'Default'))).mode & 0o777).toBe(0o700);
  });

  it('preserves existing preferences and file permissions and is idempotent', async () => {
    const fixture = await makeFixture();
    const profile = join(fixture, 'profile');
    const defaultDir = join(profile, 'Default');
    const preferences = join(defaultDir, 'Preferences');
    const original = { browser: { check_default_browser: false }, net: { other_setting: true }, profile: { exit_type: 'Normal' } };
    await mkdir(defaultDir, { recursive: true, mode: 0o700 });
    await chmod(profile, 0o700);
    await chmod(defaultDir, 0o700);
    await writeFile(preferences, `${JSON.stringify(original, null, 2)}\n`, { mode: 0o640 });

    await expect(configureProfile(profile)).resolves.toEqual({ profileDir: profile, changed: true, value: 2 });
    const updatedBytes = await readFile(preferences);
    const updated = JSON.parse(updatedBytes.toString('utf8')) as Record<string, unknown>;
    expect(updated).toEqual({ ...original, net: { other_setting: true, network_prediction_options: 2 } });
    expect((await lstat(preferences)).mode & 0o777).toBe(0o640);

    await expect(configureProfile(profile)).resolves.toEqual({ profileDir: profile, changed: false, value: 2 });
    expect(await readFile(preferences)).toEqual(updatedBytes);
  });

  it('refuses symlinked profile preferences without modifying their target', async () => {
    const fixture = await makeFixture();
    const profile = join(fixture, 'profile');
    const defaultDir = join(profile, 'Default');
    const target = join(fixture, 'outside-preferences');
    await mkdir(defaultDir, { recursive: true, mode: 0o700 });
    await writeFile(target, '{"keep":true}\n');
    await symlink(target, join(defaultDir, 'Preferences'));

    await expect(configureProfile(profile)).rejects.toThrow(/symlink/u);
    expect(await readFile(target, 'utf8')).toBe('{"keep":true}\n');
  });

  it('refuses a Chromium process using the exact profile before creating preferences', async () => {
    const fixture = await makeFixture();
    const profile = join(fixture, 'profile');
    const procRoot = join(fixture, 'proc');
    const processDir = join(procRoot, '4242');
    await mkdir(processDir, { recursive: true, mode: 0o700 });
    await writeFile(join(processDir, 'comm'), 'chromium\n');
    await writeFile(join(processDir, 'cmdline'), Buffer.from(['chromium', `--user-data-dir=${profile}`, '--type=browser', ''].join('\0')));

    await expect(configureProfile(profile, procRoot)).rejects.toThrow(/Chromium is running/u);
    await expect(lstat(join(profile, 'Default', 'Preferences'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a Chromium process with a flattened exact-profile command line', async () => {
    const fixture = await makeFixture();
    const profile = join(fixture, 'flattened-profile');
    const procRoot = join(fixture, 'proc');
    const processDir = join(procRoot, '4343');
    await mkdir(processDir, { recursive: true, mode: 0o700 });
    await writeFile(join(processDir, 'comm'), 'chromium\n');
    await writeFile(join(processDir, 'cmdline'), Buffer.from(`chromium --user-data-dir=${profile} --type=browser --remote-debugging-port=9222`));

    await expect(configureProfile(profile, procRoot)).rejects.toThrow(/Chromium is running/u);
    await expect(lstat(join(profile, 'Default', 'Preferences'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a flattened Chromium command with an ambiguous profile switch', async () => {
    const fixture = await makeFixture();
    const profile = join(fixture, 'ambiguous-profile');
    const procRoot = join(fixture, 'proc');
    const processDir = join(procRoot, '4444');
    await mkdir(processDir, { recursive: true, mode: 0o700 });
    await writeFile(join(processDir, 'comm'), 'chromium\n');
    await writeFile(join(processDir, 'cmdline'), Buffer.from(`chromium --user-data-dir=\"${profile}\" --type=browser`));

    await expect(configureProfile(profile, procRoot)).rejects.toThrow(/cannot safely determine Chromium profile/u);
    await expect(lstat(join(profile, 'Default', 'Preferences'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a flattened Chromium command with a trailing NUL and exact profile', async () => {
    const fixture = await makeFixture();
    const profile = join(fixture, 'flattened-nul-profile');
    const procRoot = join(fixture, 'proc');
    const processDir = join(procRoot, '4545');
    await mkdir(processDir, { recursive: true, mode: 0o700 });
    await writeFile(join(processDir, 'comm'), 'chromium\n');
    const cmdlinePath = join(processDir, 'cmdline');
    await writeFile(cmdlinePath, Buffer.from(`chromium --user-data-dir=${profile} --type=browser\0`));
    const cmdline = await readFile(cmdlinePath);
    expect(cmdline.at(-1)).toBe(0);

    await expect(configureProfile(profile, procRoot)).rejects.toThrow(/Chromium is running/u);
    await expect(lstat(join(profile, 'Default', 'Preferences'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('requires an explicit absolute profile directory in its command-line interface', async () => {
    const script = resolve('scripts/configure-preloading.mjs');
    const result = await new Promise<{ code: number | null; stderr: string }>((resolveResult, reject) => {
      const child = spawn(process.execPath, [script], { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => { stderr += chunk; });
      child.once('error', reject);
      child.once('close', (code) => resolveResult({ code, stderr }));
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('--profile-dir');
  });
});