import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { type Deps, type ToolHost, jsonContent } from '../deps.js';
import { withAbortSignals } from '../abort.js';
import { STACK_INPUT, onStack } from '../stackDeps.js';
import { inspectFile, inspectSources } from '../../profiling/inspect.js';
import { profileFolder, writeProfile } from '../../profiling/output.js';
import { nativeProbe } from '../../profiling/probe.js';

const PROFILE_INPUT = {
  stack: STACK_INPUT,
  action: z.enum(['inspect', 'sample', 'capture']),
  input: z
    .string()
    .optional()
    .describe('inspect에서 읽을 RPT, captureFrame 로그, trace 또는 시험 result.json의 절대 경로'),
  audit: z.string().optional().describe('경로를 연결할 arma_addon_audit 결과 audit.json의 절대 경로'),
  filter: z.string().max(96).optional().describe('함수 이름의 일부. 전체 결과 파일은 유지한다'),
  frames: z.number().int().min(1).max(6).optional().describe('capture에서 기계마다 캡처할 프레임 수. 기본 3개'),
  radius: z.number().int().min(1).max(200).optional().describe('주변 객체를 찾을 반경(m). 기본 30'),
  out: z.string().optional().describe('보고서를 저장할 새 폴더의 절대 경로'),
};
type Args = z.infer<z.ZodObject<typeof PROFILE_INPUT>>;

export async function profileForTool(deps: Deps, args: Args, signal: AbortSignal) {
  if ([args.input, args.out, args.audit].some((f) => f !== undefined && !path.isAbsolute(f)))
    throw Error('파일과 폴더는 절대 경로로 지정하세요.');
  if (args.action === 'inspect') {
    if (!args.input || args.frames !== undefined || args.radius !== undefined)
      throw Error('inspect에는 저장된 파일을 input으로 지정하세요.');
    const report = await inspectFile(args.input, args.audit, signal);
    return writeProfile(await profileFolder(args.out), report, args.filter);
  }
  if (args.input !== undefined || (args.action === 'sample' && args.frames !== undefined))
    throw Error('실행 중인 게임을 조회할 때는 input을 생략하세요. frames는 capture에만 씁니다.');
  if (!deps.stack || deps.stack.id === 'default') throw Error('실행 중인 시험 스택 이름을 지정하세요.');
  if (!deps.batches || !deps.gateway.isConnected()) throw Error('미션이 연결된 시험 스택이 필요합니다.');
  const processes = await deps.procs?.list(true);
  const clients = processes?.filter((p) => p.role === 'client') ?? [];
  if (clients.length !== 1 || clients[0]!.index !== 1)
    throw Error('클라이언트 한 대가 있는 시험 스택에서 실행하세요.');
  const token = randomBytes(10).toString('hex');
  const code = nativeProbe(token, args.action === 'capture' ? (args.frames ?? 3) : 0, args.radius);
  const out = await profileFolder(args.out);
  const outcome = await deps.batches.measure(
    deps,
    {
      tests: [{ name: 'profile', on: 'all', code, timeoutSec: 45 }],
      setup: [],
      collect: [],
      ignoreErrors: [],
      cleanProfile: false,
      keepOpen: true,
    },
    out,
    signal,
  );
  const test = outcome.tests[0];
  if (!test || !outcome.ok)
    return { ok: false, out, error: outcome.error ?? test?.why ?? '프로파일링 시험 실패', errors: test?.errors };
  const sources = outcome.rpt.map((rpt, i) => ({
    role: i === 0 ? 'client' : 'server',
    rpt,
    dir: path.dirname(rpt),
    token,
  }));
  const data = await inspectSources(sources, test.logs, args.audit, signal);
  return writeProfile(out, data, args.filter);
}

export function registerProfileTool(host: ToolHost, shared: Deps) {
  host.registerTool(
    'arma_profile',
    {
      title: 'Arma 엔진 프로파일링',
      description:
        'inspect는 저장된 엔진 캡처를 읽는다. sample은 실행 중인 시험 미션에서 FPS, 활성 SQF와 주변 객체 경로를 확인한다. ' +
        'capture는 분석용 실행 파일에서 프레임도 기록한다. 게임을 켜거나 끄지 않는다. 클라이언트와 전용 서버를 분리해 HTML, JSON, CSV를 만든다.',
      inputSchema: PROFILE_INPUT,
    },
    onStack(shared, {}, async (deps, args: Args, extra: { signal?: AbortSignal }) =>
      withAbortSignals([shared.session.abortController.signal, extra?.signal], async (signal) => {
        try {
          return jsonContent(await profileForTool(deps, args, signal ?? new AbortController().signal));
        } catch (e) {
          return jsonContent({ ok: false, error: (e as Error).message });
        }
      }),
    ),
  );
}
