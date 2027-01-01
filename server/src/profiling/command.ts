import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { inspectFile } from './inspect.js';
import { nativeProbe } from './probe.js';
import { profileFolder, writeProfile } from './output.js';

export async function profileCli(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      out: { type: 'string' },
      audit: { type: 'string' },
      filter: { type: 'string' },
      help: { type: 'boolean' },
      probe: { type: 'boolean' },
      frames: { type: 'string' },
      radius: { type: 'string' },
      'slow-ms': { type: 'string' },
    },
  });
  const help =
    'node server/bundle/index.mjs profile INPUT [--audit audit.json] [--filter PREFIX] [--out NEW_DIRECTORY]\n' +
    'node server/bundle/index.mjs profile --probe [--frames 3] [--radius 30] [--slow-ms 50]';
  if (values.help) {
    process.stdout.write(help + '\n');
    return;
  }
  if (values.probe) {
    if (positionals.length || values.out || values.audit || values.filter) throw Error(help);
    const sqf = nativeProbe(
      randomBytes(10).toString('hex'),
      Number(values.frames ?? 3),
      Number(values.radius ?? 30),
      Number(values['slow-ms'] ?? 0),
    );
    process.stdout.write(sqf + '\n');
    return;
  }
  if (positionals.length !== 1 || values.frames || values.radius || values['slow-ms']) throw Error(help);
  const data = await inspectFile(
    path.resolve(positionals[0]!),
    values.audit ? path.resolve(values.audit) : undefined,
  );
  const folder = await profileFolder(values.out ? path.resolve(values.out) : undefined);
  const result = await writeProfile(folder, data, values.filter);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (!result.complete || !result.ok) process.exitCode = 2;
}
