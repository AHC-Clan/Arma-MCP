// measure.ts: arma_measure 툴 등록. 떠 있는 게임에서 동작을 녹화하며 값을 적거나, 고치기 전과 뒤의 비용을 견준다.
//
// 시험 묶음과 같은 길로 돈다(batch/runner.ts). 게임을 띄우거나 끄지 않는 것만 다르다.

import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { comparePerf, perfSqf } from '../../batch/perf.js';
import { RECORD_INPUT, readCode, sqfProblem, type BatchPlan } from '../../batch/spec.js';
import { resolveCaptureDir } from '../../config.js';
import { withAbortSignals } from '../abort.js';
import { type Deps, type ToolHost, jsonContent } from '../deps.js';
import { STACK_INPUT, onStack } from '../stackDeps.js';

const CODE_OR_FILE = z.object({ code: z.string().optional(), file: z.string().optional() });

const MEASURE_INPUT = {
  action: z
    .enum(['frames', 'perf'])
    .describe("'frames' 코드를 돌리며 게임 창을 녹화하고 프레임마다 값을 적는다 | 'perf' before 와 after 의 실행 시간을 번갈아 재서 견준다"),
  code: z.string().optional().describe('frames 전용. 돌릴 SQF. 스케줄드로 돌아 sleep 을 쓸 수 있다. 끝나면 녹화도 끝난다.'),
  file: z.string().optional().describe('frames 전용. code 대신 줄 SQF 파일의 절대경로.'),
  record: RECORD_INPUT.describe('frames 전용. 기본 true. values 에 프레임마다 적을 값을 준다.'),
  fps: z.number().int().min(5).max(120).optional().describe('frames 전용. 화면을 초당 이 장수로 늦춰 잰다. 느린 PC 에서만 떨리는 동작을 볼 때 쓴다.'),
  timeoutSec: z.number().min(1).max(600).optional().describe('시간 제한(기본 60).'),
  before: CODE_OR_FILE.optional().describe('perf 전용. 고치기 전 코드. 같은 일을 하는 코드여야 한다.'),
  after: CODE_OR_FILE.optional().describe('perf 전용. 고친 뒤 코드.'),
  rounds: z.number().int().min(2).max(60).optional().describe('perf 전용. 이전, 새것, 새것, 이전을 되풀이할 횟수(기본 10).'),
  cycles: z.number().int().min(1).max(10_000).optional().describe('perf 전용. 한 번 잴 때 돌리는 횟수(기본 200).'),
  out: z.string().optional().describe('결과 폴더의 절대경로. 기본은 캡처 폴더 아래다.'),
};

export type MeasureToolArgs = z.infer<z.ZodObject<typeof MEASURE_INPUT>>;

function codeOf(v: { code?: string; file?: string } | undefined, what: string): string {
  if (!v || (v.code === undefined) === (v.file === undefined)) throw new Error(`${what} 에는 code 와 file 가운데 하나를 준다`);
  const code = readCode(v);
  const problem = sqfProblem(code, what);
  if (problem) throw new Error(problem);
  return code;
}

export async function measureForTool(deps: Deps, args: MeasureToolArgs, signal: AbortSignal): Promise<Record<string, unknown>> {
  if (!deps.batches) return { ok: false, error: '재기는 데몬에서만 쓴다' };
  if (!deps.gateway.isConnected()) return { ok: false, error: 'game not connected' };
  if (args.out !== undefined && !path.isAbsolute(args.out)) return { ok: false, error: `out 은 절대경로로 준다: ${args.out}` };
  const out = args.out ?? path.join(resolveCaptureDir(deps.cfg), `measure-${Date.now().toString(36)}`);
  const perf = args.action === 'perf';
  const code = perf
    ? perfSqf({ before: codeOf(args.before, 'before'), after: codeOf(args.after, 'after'), rounds: args.rounds ?? 10, cycles: args.cycles ?? 200 })
    : codeOf(args, 'frames');
  const plan: BatchPlan = {
    tests: [{ name: args.action, code, timeoutSec: args.timeoutSec ?? 60, ...(perf ? {} : { record: args.record ?? true, ...(args.fps ? { fps: [args.fps] } : {}) }) }],
    setup: [],
    collect: [],
    ignoreErrors: [],
    cleanProfile: false,
    keepOpen: true,
  };
  const others = async (): Promise<number | null> => {
    const sample = (await deps.slots?.tick(true).catch(() => null))?.state.sample;
    const mine = (await deps.procs?.list(true)) ?? [];
    return sample ? sample.games.filter((g) => !mine.some((p) => p.pid === g.pid)).length : null;
  };
  const before = perf ? await others() : null;
  const outcome = await deps.batches.measure(deps, plan, out, signal);
  const t = outcome.tests[0];
  if (!t) return { ok: false, error: outcome.error ?? '재지 못했다', out };
  // 시험은 끝났어도 그 뒤에 게임이 죽었으면 맞은 것이 아니다.
  const error = outcome.error ?? t.why;
  if (!perf) return { ok: outcome.ok, ...(error ? { error } : {}), out, seconds: t.seconds, value: t.value, logs: t.logs, videos: t.videos, frames: t.frames, fps: t.fps, errors: t.errors, notes: t.notes };
  await fsp.writeFile(path.join(out, 'perf.json'), JSON.stringify(t.logs, null, 2), 'utf8');
  const result = comparePerf(t.logs.find((l) => l.label === 'perf')?.value);
  if (!outcome.ok || !result) return { ok: false, error: error ?? '잰 값이 모자란다. 코드가 오류 없이 도는지 본다', errors: t.errors, out };
  return { ok: true, ...result, otherGames: { before, after: await others() }, out };
}

export function registerMeasureTool(server: ToolHost, shared: Deps): void {
  server.registerTool(
    'arma_measure',
    {
      title: '동작과 비용 재기',
      description:
        '떠 있는 게임에서 잰다. frames 는 코드를 돌리는 동안 게임 창을 녹화하고 프레임마다 값(손과 물건의 거리, 화면 안에 있는지, 기운 각)을 적어 ' +
        '영상, 그림판, CSV, 가장 크게 튄 때를 같은 시각으로 답한다. ' +
        'perf 는 고치기 전과 뒤의 코드를 한 게임에서 이전, 새것, 새것, 이전 차례로 재서 견주고, 그때 떠 있던 다른 게임 수를 적는다.',
      inputSchema: { stack: STACK_INPUT, ...MEASURE_INPUT },
    },
    onStack(shared, {}, async (deps, args: MeasureToolArgs & { stack?: string }, extra: { signal?: AbortSignal }) =>
      withAbortSignals([deps.session.abortController.signal, extra?.signal], async (signal) => {
        try {
          return jsonContent(await measureForTool(deps, args, signal ?? new AbortController().signal));
        } catch (error) {
          return jsonContent({ ok: false, error: (error as Error).message });
        }
      }),
    ),
  );
}
