import { describe, expect, it } from 'vitest';

import { chromiumLaunchArgs } from '../src/browser.js';

describe('Chromium launch options', () => {
  it('keeps Chromium on the configured loopback CDP endpoint', () => {
    expect(chromiumLaunchArgs(9333)).toContain('--disable-blink-features=AutomationControlled');
    expect(chromiumLaunchArgs(9333)).toContain('--remote-debugging-address=127.0.0.1');
    expect(chromiumLaunchArgs(9333)).toContain('--remote-debugging-port=9333');
    expect(chromiumLaunchArgs()).toContain('--remote-debugging-port=9222');
  });
});
