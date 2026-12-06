import { describe, expect, it } from 'vitest';

import { commandPayload, usage } from '../src/commands.js';

describe('lifecycle CLI command payloads', () => {
  it('accepts only lifecycle operations and the native local start mode', () => {
    expect(commandPayload(['start'])).toEqual({ op: 'start', local: false });
    expect(commandPayload(['start', '--local'])).toEqual({ op: 'start', local: true });
    expect(commandPayload(['stop'])).toEqual({ op: 'stop' });
    expect(commandPayload(['status'])).toEqual({ op: 'status' });
    expect(commandPayload(['logs'])).toEqual({ op: 'logs' });
    expect(commandPayload(['logs', '--tail', '20'])).toEqual({ op: 'logs', tail: 20 });
    expect(commandPayload(['logs', '--follow'])).toEqual({ op: 'logs', follow: true });
    expect(commandPayload(['logs', '--tail', '20', '--follow'])).toEqual({ op: 'logs', follow: true, tail: 20 });
  });

  it('rejects page-control commands and malformed lifecycle arguments', () => {
    for (const args of [
      ['list-tabs'], ['list-unbound-tabs'], ['open-url', 'tab', 'https://example.test'],
      ['inspect', 'tab'], ['click', 'tab'], ['fill', 'tab'], ['close-tab', 'tab'],
      ['rebind-tab', 'tab'], ['start', '--unknown'], ['status', 'extra'], ['logs', '--tail', '0'],
    ]) expect(() => commandPayload(args)).toThrow(usage());
  });
});
