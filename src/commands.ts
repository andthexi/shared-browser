const usageMessage = 'usage: shared-browser <start [--local]|stop|status|logs [--tail N] [--follow]|help>';

function parseLogs(args: string[]): Record<string, unknown> {
  const payload: Record<string, unknown> = { op: 'logs' };
  for (let index = 1; index < args.length; index += 1) {
    if (args[index] === '--follow') payload.follow = true;
    else if (args[index] === '--tail') {
      const value = args[index + 1];
      if (value === undefined || !/^\d+$/u.test(value) || Number(value) < 1) throw new Error(usageMessage);
      payload.tail = Number(value);
      index += 1;
    } else throw new Error(usageMessage);
  }
  return payload;
}

export function commandPayload(args: string[]): Record<string, unknown> {
  const command = args[0];
  if (command === 'start') {
    if (args.length === 1) return { op: 'start', local: false };
    if (args.length === 2 && args[1] === '--local') return { op: 'start', local: true };
    throw new Error(usageMessage);
  }
  if (command === 'status' || command === 'stop') {
    if (args.length !== 1) throw new Error(usageMessage);
    return { op: command };
  }
  if (command === 'logs') return parseLogs(args);
  throw new Error(usageMessage);
}

export function usage(): string { return usageMessage; }
