import { mkdir, mkdtemp, realpath, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { analyze, summary } from './analyze.js';
import { writeReport } from './report.js';

export const inputShape = {
  input: z.string().min(1).describe('애드온 폴더 또는 PBO 파일의 절대 경로'),
  mode: z
    .enum(['auto', 'source', 'pbo'])
    .optional()
    .describe('auto는 PBO가 있으면 PBO만, 없으면 소스 파일만 검사한다'),
  match: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[^\\/]+$/)
    .optional()
    .describe('PBO 파일 이름의 앞부분. 대소문자를 구분하지 않는다'),
  top: z.number().int().min(1).max(50).optional().describe('순위별 반환 개수. 기본 8개'),
  out: z.string().min(1).optional().describe('보고서용 새 폴더의 절대 경로. 생략하면 임시 폴더를 만든다'),
};
const auditSchema = z.object(inputShape);
export type AuditOptions = z.infer<typeof auditSchema>;

function isWithinInput(base: string, target: string) {
  const rel = path.relative(base, target);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

export async function runAudit(args: AuditOptions, signal?: AbortSignal) {
  const { input, mode = 'auto', match, top = 8, out } = auditSchema.parse(args);
  if (!path.isAbsolute(input) || (out && !path.isAbsolute(out)))
    throw Error('입력과 출력에 절대 경로를 지정하세요.');
  const root = await realpath(input);
  const dir = (await stat(root)).isDirectory();
  const target = out ? path.resolve(out) : path.join(tmpdir(), 'arma-assets-');
  if (dir && isWithinInput(root, target)) throw Error('검사할 폴더 밖에 보고서를 저장하세요.');
  const r = await analyze({ input: root, mode, match, signal });
  signal?.throwIfAborted();
  await mkdir(path.dirname(target), { recursive: true });
  if (dir && isWithinInput(root, await realpath(path.dirname(target))))
    throw Error('출력 경로가 검사할 폴더 안에 있습니다.');
  const folder = out ? await mkdir(target).then(() => target) : await mkdtemp(target);
  await writeReport(r, folder);
  return {
    ok: true,
    complete: r.totals.issues === 0,
    out: folder,
    report: path.join(folder, 'index.html'),
    json: path.join(folder, 'audit.json'),
    ...summary(r, top),
  };
}

export async function auditCli(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      out: { type: 'string' },
      match: { type: 'string' },
      mode: { type: 'string' },
      top: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  const how =
    'node server/bundle/index.mjs audit INPUT [--mode auto|source|pbo] [--match PREFIX] [--top N] [--out NEW_DIRECTORY]';
  if (values.help) {
    process.stdout.write(how + '\n');
    return;
  }
  if (positionals.length !== 1 || !positionals[0]) throw Error(how);
  const opts = auditSchema.parse({
    ...values,
    input: path.resolve(positionals[0]),
    out: values.out ? path.resolve(values.out) : undefined,
    top: values.top ? Number(values.top) : undefined,
  });
  const result = await runAudit(opts);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (!result.complete) process.exitCode = 2;
}
