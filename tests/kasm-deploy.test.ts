import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';

const repository = resolve('.');
const fixtures: string[] = [];

async function makeFixture(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'shared-browser-kasm-'));
  fixtures.push(path);
  return path;
}

async function run(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveResult, reject) => {
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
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

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe('KasmVNC deployment templates', () => {
  it('renders the documented placeholders without machine-private paths', async () => {
    const fixture = await makeFixture();
    const paths = {
      package: join(fixture, 'package'),
      kasmRuntime: join(fixture, 'kasm-runtime'),
      sharedRuntime: join(fixture, 'shared-runtime'),
      playwright: join(fixture, 'playwright'),
      privateTmp: join(fixture, 'tmp'),
    };
    await Promise.all(Object.values(paths).map((path) => mkdir(path, { recursive: true, mode: 0o700 })));
    const values = {
      '@KASMVNC_PACKAGE_ROOT@': paths.package,
      '@KASMVNC_RUNTIME_ROOT@': paths.kasmRuntime,
      '@KASMVNC_SUPERVISOR@': join(repository, 'deploy/kasm/run-display.py'),
      '@SHARED_BROWSER_RUNTIME_ROOT@': paths.sharedRuntime,
      '@PLAYWRIGHT_BROWSERS_PATH@': paths.playwright,
      '@PRIVATE_TMPDIR@': paths.privateTmp,
    };
    const render = async (path: string): Promise<string> => {
      let result = await readFile(path, 'utf8');
      expect(result).not.toContain('/home/hermes');
      for (const [placeholder, value] of Object.entries(values)) result = result.replaceAll(placeholder, value);
      expect(result).not.toMatch(/@[A-Z_]+@/u);
      return result;
    };
    const displayUnit = await render(join(repository, 'deploy/kasm/shared-browser-kasm.service.in'));
    const browserOverride = await render(join(repository, 'deploy/kasm/shared-browser.service.d-override.conf.in'));
    const serviceUnitPath = join(fixture, 'shared-browser-kasm.service');
    const browserUnitPath = join(fixture, 'shared-browser.service');
    const browserDropInDir = join(fixture, 'shared-browser.service.d');
    await mkdir(browserDropInDir, { mode: 0o700 });
    await writeFile(serviceUnitPath, displayUnit);
    await writeFile(browserUnitPath, [
      '[Unit]',
      'Description=Fixture Shared Browser',
      '',
      '[Service]',
      'Type=simple',
      'ExecStart=/bin/true',
      'Restart=on-failure',
      'KillMode=control-group',
      '',
    ].join('\n'));
    await writeFile(join(browserDropInDir, 'override.conf'), browserOverride);
    const verification = await run('systemd-analyze', ['verify', serviceUnitPath, browserUnitPath], {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: process.env.HOME ?? '/home/hermes',
    });
    expect(verification.code, verification.stderr).toBe(0);
    expect(displayUnit).toContain(`ExecStart=/usr/bin/python3 ${values['@KASMVNC_SUPERVISOR@']}`);
    expect(displayUnit).toContain('Type=notify');
    expect(displayUnit).toContain('KillMode=control-group');
    expect(browserOverride).toContain('Requires=shared-browser-kasm.service');
    expect(browserOverride).toContain('After=shared-browser-kasm.service');
    expect(browserOverride).toContain('BindsTo=shared-browser-kasm.service');
    expect(browserOverride).toContain(`Environment=BROWSER_PROFILE_DIR=${values['@SHARED_BROWSER_RUNTIME_ROOT@']}/chromium-profile`);
    expect(browserOverride).toContain('Environment=DBUS_SESSION_BUS_ADDRESS=unix:path=/dev/null');
  });

  it('surfaces missing supervisor configuration without starting display or child processes', async () => {
    const fixture = await makeFixture();
    const result = await run('/usr/bin/python3', [join(repository, 'deploy/kasm/run-display.py')], {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: fixture,
      TMPDIR: fixture,
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('missing environment variable: KASMVNC_PACKAGE_ROOT');
    expect(result.stdout).toBe('');
    expect(await readFile(join(repository, 'deploy/kasm/shared-browser-kasm.service.in'), 'utf8')).toContain('ExecStart=/usr/bin/python3 @KASMVNC_SUPERVISOR@');
  });
});
