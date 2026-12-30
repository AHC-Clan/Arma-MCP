// batch.ts: arma_batch 툴 등록. 볼 것을 한 번에 맡기면 차례가 왔을 때 띄우고, 돌리고, 결과를 모으고, 끈다.

import { z } from 'zod';
import { withAbortSignals } from '../abort.js';
import { type Deps, type ToolHost, jsonContent } from '../deps.js';
import { TICKET_INPUT, whoOf } from '../slotGate.js';
import { STACK_INPUT } from '../stackDeps.js';
import { PLAY_INPUT, type PlayToolArgs } from './play.js';
import { guessMinutes } from '../../batch/select.js';
import { BATCH_FIELDS, expandFps, type BatchPlan, type BatchStep, type BatchTest } from '../../batch/spec.js';
import { isOver, type BatchRecord, type BatchRequest, type TestResult } from '../../batch/manager.js';
import { findProfile, loadLaunchProfiles, mergeProfile, resolveLaunchProfilesFile, unknownProfileError } from '../../launch/launchProfiles.js';
import { sameAsProblem } from '../../launch/modCompare.js';
import { reasonText } from '../../slots/describe.js';
import { validateStackId } from '../../stack/stackContext.js';

const { stack: _s, slot: _l, then: _t, ready: _r, dryRun: _d, saveProfile: _p, killRunning: _k, ...LAUNCH_INPUT } = PLAY_INPUT;
const WAIT_MAX_MS = 600_000;
const LOG_SHOWN = 12;
const TEXT_SHOWN = 400;

const BATCH_INPUT = {
  action: z
    .enum(['run', 'plan', 'status', 'result', 'wait', 'cancel'])
    .optional()
    .describe("'run'(기본) 묶음을 맡긴다. 바로 돌아온다 | 'plan' 게임을 띄우지 않고 무엇을 돌리고 무엇을 건너뛸지와 걸릴 시간을 본다 | 'status' 맡은 묶음들 | 'result' 결과 | 'wait' 끝나기를 waitMs 동안 기다린다 | 'cancel' 그만둔다"),
  id: z.string().optional().describe('묶음 번호. result, wait, cancel 에 필요하다.'),
  waitMs: z.number().int().min(0).max(WAIT_MAX_MS).optional().describe('wait 가 기다릴 시간(ms, 기본 60000).'),
  ...TICKET_INPUT,
  play: z
    .object(LAUNCH_INPUT)
    .optional()
    .describe('게임을 띄우는 인자. arma_play 와 같다. sameAs 를 주면 배포본과 다른 모드로 시험하는 일을 막는다.'),
  all: z.boolean().optional().describe('true 면 바뀐 것이 없는 시험도 모두 돌린다. 안 주면 지난번에 맞았고 그 뒤로 바뀐 것이 없는 시험은 건너뛴다.'),
  stack: STACK_INPUT.describe('묶음을 돌릴 스택. 안 주면 묶음용 스택을 스스로 고른다.'),
  ...BATCH_FIELDS,
};

export interface BatchToolArgs {
  action?: 'run' | 'plan' | 'status' | 'result' | 'wait' | 'cancel';
  id?: string;
  waitMs?: number;
  who?: string;
  title?: string;
  minutes?: number;
  priority?: 'urgent' | 'high' | 'normal' | 'low';
  blocking?: boolean;
  exclusive?: boolean;
  play?: Partial<PlayToolArgs>;
  stack?: string;
  all?: boolean;
  tests?: BatchTest[];
  setup?: BatchStep[];
  collect?: string[];
  ignoreErrors?: string[];
  out?: string;
  cleanProfile?: boolean;
  keepOpen?: boolean;
}

function clip(v: unknown): unknown {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s !== undefined && s.length > TEXT_SHOWN ? `${s.slice(0, TEXT_SHOWN)} ...(전체는 result.json)` : v;
}

function testView(t: TestResult): Record<string, unknown> {
  return {
    name: t.name,
    ok: t.ok,
    ...(t.why ? { why: t.why } : {}),
    seconds: t.seconds,
    ...(t.value !== undefined && t.value !== '<nil>' ? { value: clip(t.value) } : {}),
    ...(t.checks.length > 0 ? { checks: `${t.checks.filter((c) => c.ok).length}/${t.checks.length}`, wrong: t.checks.filter((c) => !c.ok) } : {}),
    ...(t.logs.length > 0 ? { logs: t.logs.slice(0, LOG_SHOWN).map((l) => ({ label: l.label, value: clip(l.value) })) } : {}),
    ...(t.logs.length > LOG_SHOWN ? { moreLogs: t.logs.length - LOG_SHOWN } : {}),
    ...(t.shots.length > 0 ? { shots: t.shots.map((s) => s.file) } : {}),
    ...(t.videos ? { videos: t.videos } : {}),
    ...(t.frames ? { frames: t.frames } : {}),
    ...(t.fps ? { fps: t.fps } : {}),
    ...(t.errors.length > 0 ? { errors: t.errors.slice(0, 5).map((e) => clip(e)) } : {}),
    ...(t.lines.length > 0 ? { lines: t.lines.slice(0, 40).map((l) => clip(l)), lineCount: t.lines.length } : {}),
    ...(t.notes ? { notes: t.notes } : {}),
  };
}

export function batchView(r: BatchRecord, deps: Pick<Deps, 'slots'>, full: boolean): Record<string, unknown> {
  const o = r.summary;
  const seen = deps.slots?.seen();
  const w = r.state === 'waiting' && r.slotId ? seen?.plan.waits.get(r.slotId) : undefined;
  const now = Date.now();
  return {
    id: r.id,
    title: r.request.title,
    who: r.request.who,
    state: r.state,
    over: isOver(r.state),
    ...(isOver(r.state) ? { ok: r.state === 'done' && o?.ok === true } : {}),
    ...(r.why ? { why: r.why } : {}),
    ...(w ? { why: reasonText(w.reason, seen!.state, now), startsInMin: w.at ? Math.max(0, Math.ceil((w.at - now) / 60_000)) : null } : {}),
    ...(r.state === 'running' ? { test: `${Math.min(r.at + 1, r.total)}/${r.total}` } : {}),
    ...(r.unchanged.length > 0 ? { unchanged: r.unchanged.map((u) => ({ name: u.name, passedAt: new Date(u.passedAt).toISOString(), out: u.out })) } : {}),
    ...(r.error ? { error: r.error } : {}),
    ...(r.out ? { out: r.out } : {}),
    ...(o
      ? {
          passed: o.passed,
          failed: o.failed,
          testSeconds: o.seconds,
          ...(o.timeUp ? { timeUp: true, timeUpNote: `말한 ${r.request.minutes}분이 지나 남은 시험을 시작하지 않았다` } : {}),
          ...(o.skipped.length > 0 ? { skipped: o.skipped } : {}),
          ...(o.knownErrors > 0 ? { errorsBeforeTests: o.knownErrors } : {}),
          ...(full && r.outcome ? { tests: r.outcome.tests.map(testView) } : {}),
        }
      : {}),
    ...(r.warnings.length > 0 ? { warnings: r.warnings } : {}),
  };
}

export async function batchForTool(deps: Deps, args: BatchToolArgs, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const manager = deps.batches;
  if (!manager) return { ok: false, error: '시험 묶음은 데몬에서만 쓴다' };
  const action = args.action ?? 'run';
  if (action === 'status') return { ok: true, batches: (await manager.list()).slice(0, 20).map((r) => batchView(r, deps, false)) };
  if (action !== 'run' && action !== 'plan') {
    if (!args.id) return { ok: false, error: `${action} 에는 id 가 필요하다. status 로 본다` };
    if (action === 'cancel' && !(await manager.cancel(args.id))) return { ok: false, error: `묶음 ${args.id} 가 없거나 이미 끝났다` };
    const r = action === 'wait' ? await manager.wait(args.id, args.waitMs ?? 60_000, signal) : await manager.get(args.id);
    if (!r) return { ok: false, error: `묶음 ${args.id} 가 없다` };
    return { ok: true, ...batchView(r, deps, isOver(r.state)) };
  }

  if (!args.tests || args.tests.length === 0) return { ok: false, error: 'tests 에 돌릴 시험을 하나 이상 준다' };
  if (args.stack !== undefined) {
    const check = validateStackId(args.stack);
    if (!check.ok) return { ok: false, error: check.error };
  }
  let play: Partial<PlayToolArgs> = args.play ?? {};
  // 프로필은 지금 푼다. 클라 수와 모드를 알아야 자리를 청할 수 있다.
  if (play.profile !== undefined) {
    const data = await loadLaunchProfiles(resolveLaunchProfilesFile(deps.cfg));
    const profile = findProfile(data, play.profile);
    if (!profile) return { ok: false, error: unknownProfileError(play.profile, Object.keys(data.profiles).sort()) };
    const { profile: _name, ...rest } = play;
    const { ready: _ready, ...merged } = mergeProfile(rest, profile);
    play = merged;
    // 포트는 스택이 정한다.
    if (args.play?.port === undefined) delete play.port;
  }
  const plan: BatchPlan = {
    tests: expandFps(args.tests),
    setup: args.setup ?? [],
    collect: args.collect ?? [],
    ignoreErrors: args.ignoreErrors ?? [],
    ...(args.out !== undefined ? { out: args.out } : {}),
    cleanProfile: args.cleanProfile ?? args.stack === undefined,
    keepOpen: args.keepOpen === true,
    // 말한 시간은 지킨다. 어림한 시간으로는 끊지 않는다.
    ...(args.minutes !== undefined ? { limitMin: args.minutes } : {}),
  };
  const request: BatchRequest = {
    title: args.title ?? args.tests[0]!.name,
    who: whoOf(deps, args.who),
    minutes: args.minutes ?? 0,
    ...(args.all ? { all: true } : {}),
    priority: args.priority ?? 'normal',
    blocking: args.blocking ?? false,
    exclusive: args.exclusive ?? false,
    ...(args.stack !== undefined ? { stack: args.stack } : {}),
    play: play as BatchRequest['play'],
    plan,
  };
  const problems = manager.problems(request);
  const different = await sameAsProblem(play.sameAs);
  if (different) problems.push(different);
  if (problems.length > 0) return { ok: false, error: `맡기기 전에 고칠 것이 있다: ${problems.join('; ')}`, problems };
  const picked = await manager.select(request);
  request.minutes ||= guessMinutes(picked.seconds);
  if (action === 'plan') {
    return {
      ok: true,
      launches: picked.run.length > 0,
      minutes: picked.run.length > 0 ? guessMinutes(picked.seconds) : 0,
      run: picked.run.map((x) => ({ name: x.test.name, why: x.why })),
      unchanged: picked.unchanged.map((u) => ({ name: u.name, passedAt: new Date(u.passedAt).toISOString(), out: u.out })),
    };
  }
  const record = await manager.submit(request);
  // 자리가 비어 있으면 바로 시작한다. 첫 답에 그 모습이 담기게 잠깐 기다린다.
  await manager.wait(record.id, 1500, signal);
  const now = (await manager.get(record.id)) ?? record;
  return {
    ok: true,
    ...batchView(now, deps, isOver(now.state)),
    ...(isOver(now.state)
      ? {}
      : { nextSteps: `하던 구현을 이어 한다. 셸에서 arma-mcp batch wait ${record.id} 를 뒤에서 돌려 두면 끝났을 때 알 수 있다. 결과는 arma_batch {"action":"result","id":"${record.id}"} 다.` }),
  };
}

export function registerBatchTool(server: ToolHost, shared: Deps): void {
  server.registerTool(
    'arma_batch',
    {
      title: '시험 묶음 맡기기',
      description:
        '게임에서 볼 것을 스크립트로 모아 한 번에 맡긴다. 바로 돌아오고, 차례가 오면 데몬이 게임을 띄우고, 돌리고, 결과를 모으고, 끈다. ' +
        '그동안 구현을 이어 한다. 시험 코드는 스케줄드로 돌아 sleep 과 waitUntil 을 쓸 수 있다. 코드 안에서 쓰는 함수: ' +
        '["이름", 값] call AMT_log 값 적기(길이 제한 없음), ["이름", 참거짓, 자세히] call AMT_check 맞았는지 적기, ' +
        '["이름"] call AMT_shot 그 순간의 화면 찍기, "까닭" call AMT_abort 앞 조건이 안 맞아 그만두기(뒤에 exitWith). ' +
        '지난번에 맞았고 그 뒤로 바뀐 것이 없는 시험은 건너뛴다. 돌릴 것이 없으면 게임을 띄우지 않는다. covers 로 시험이 보는 파일을 말하면 그것이 바뀔 때만 돈다. ' +
        '코드가 끝나면 시험이 끝난다. 틀린 AMT_check, 시간 초과, 새 RPT 오류가 있으면 틀린 시험이다. ' +
        'record 를 주면 녹화, 0.05초 간격 그림판, 까만 장과 깜빡임 찾기, 프레임마다의 값 표가 나온다. 사람이 볼 것이 아니면 결과 폴더는 정리하지 않아도 된다.',
      inputSchema: BATCH_INPUT,
    },
    async (args: BatchToolArgs, extra: { signal?: AbortSignal }) =>
      withAbortSignals([shared.session.abortController.signal, extra?.signal], async (signal) => {
        try {
          return jsonContent(await batchForTool(shared, args, signal));
        } catch (error) {
          return jsonContent({ ok: false, error: (error as Error).message });
        }
      }),
  );
}
