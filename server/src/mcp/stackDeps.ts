// stackDeps.ts — 도구 입력의 stack 을 그 스택의 의존성 묶음으로 바꾼다.
//
// 도구 본문은 전처럼 deps.gateway, deps.exec, deps.rptSources 를 쓴다. 핸들러 첫머리에서
// 이 함수로 고른 스택의 묶음을 얹은 deps 를 받아 그대로 넘기면 된다. stack 이 없거나
// 'default' 면 받은 deps 를 그대로 돌려주므로 기존 동작과 테스트가 바뀌지 않는다.

import { z } from 'zod';
import { resultFailed, withCrashNotice } from '../crash/crashNotice.js';
import { crashAfterDrop, crashReports, deadCrash, latestCrash, settledCrash } from '../crash/crashState.js';
import type { RptCursor } from '../rpt/rptReader.js';
import { DEFAULT_STACK_ID, validateStackId } from '../stack/stackContext.js';
import type { StackBundle } from '../stack/stackRuntime.js';
import { type Deps, jsonContent } from './deps.js';
import type { SessionContext } from './session.js';
import { withSlotNotice } from './slotGate.js';

export const STACK_INPUT = z
  .string()
  .optional()
  .describe(
    "테스트 스택 이름(기본 'default'). 스택마다 서버, 클라, 포트, RPT, 게임 연결이 따로다. " +
      '다른 에이전트가 쓰는 게임과 겹치지 않게 하려면 자기 스택 이름을 준다.',
  );

/** 클라 추가 인자 설명 뒤에 붙이는 프로필 안내. 클라는 늘 데몬이 만든 에이전트 프로필로 뜬다. */
export const PROFILE_ARGS_NOTE = (what: string): string =>
  `${what} 클라는 사용자 프로필이 아니라 stacks.root\\<스택>\\client<i> 의 에이전트 프로필(-name=<스택>_c<i>)로 뜬다. ` +
  'default 스택에서만 -profiles 나 -name 을 주면 클라 1 이 그 프로필로 뜬다. 사람이 자기 프로필로 띄워 달라고 할 때만 준다.';

export const TEST_MODS_INPUT = z
  .array(z.string())
  .max(32)
  .optional()
  .describe(
    '새로 빌드한 PBO 파일, addons 가 있는 작은 모드 폴더, 또는 PBO 가 든 addons 폴더. ' +
      '스택 전용 @arma_mcp_test 로 복사해 -mod 맨 뒤에 붙이므로 게임이 원본 빌드 출력을 잠그지 않는다. ' +
      '기본 모드에 같은 PBO(같은 prefix 나 이름)가 있으면 그 모드를 스택 폴더에 하드링크로 다시 엮고 원본 PBO 를 뺀다. ' +
      '큰 기본 모드는 여기에 넣지 않고 mods 나 모드셋으로 그대로 싣는다.',
  );

export const GRAPHICS_INPUT = z
  .string()
  .min(1)
  .optional()
  .describe(
    "사용자의 Arma 3 프로필에서 그래픽 값(텍스처, 그림자, 시야 거리, 밝기)을 이번 실행에만 가져온다. 'user' 는 마지막으로 쓴 프로필, " +
      '아니면 프로필 이름이다. 사용자의 프로필은 읽기만 한다. 대표 그림이나 화질을 볼 때 쓴다. 기본은 가져오지 않는다.',
  );

export const CLIENTS_INPUT = z
  .number()
  .int()
  .min(1)
  .max(16)
  .optional()
  .describe(
    '로컬에서 띄워 서버에 붙일 클라 수(기본 1, 상한 stacks.maxClients). 클라마다 제 profiles, 이름, RPT 폴더를 받고 ' +
      '앞 클라가 서버에 붙은 뒤 다음 클라를 띄운다. 둘 이상이면 서버를 LAN 모드로 열어 이 PC 의 클라만 붙는다.',
  );

export type StackDepsResult =
  | { ok: true; deps: Deps; created: boolean }
  | { ok: false; result: ReturnType<typeof jsonContent> };

/**
 * stack 이름을 deps 로 푼다. create 면 없는 스택을 만든다(실행 계열 도구).
 * 아니면 모르는 스택에 오류로 답한다(exec, 조회 계열 도구).
 */
export async function resolveStackDeps(
  deps: Deps,
  rawStack: string | undefined,
  opts: { create?: boolean } = {},
): Promise<StackDepsResult> {
  const check = validateStackId(rawStack);
  if (!check.ok) return { ok: false, result: jsonContent({ ok: false, error: check.error }) };
  if (check.id === DEFAULT_STACK_ID) return { ok: true, deps, created: false };

  const registry = deps.stacks;
  if (!registry) {
    return {
      ok: false,
      result: jsonContent({ ok: false, error: '이 실행 모드에서는 default 가 아닌 스택을 쓸 수 없다' }),
    };
  }
  const known = registry.get(check.id);
  if (known) return { ok: true, deps: withStack(deps, known), created: false };
  // 쉬는 스택은 어느 도구가 불러도 다시 연다. 그 스택의 RPT 를 읽을 수 있어야 한다.
  if (!opts.create && !(await registry.isSaved?.(check.id))) {
    return {
      ok: false,
      result: jsonContent({
        ok: false,
        error: `모르는 스택: ${check.id}. 실행 도구(arma_play, arma_launch*)에 stack 을 주면 만들어진다`,
        stacks: registry.list().map((b) => b.ctx.id),
      }),
    };
  }
  const ensured = await registry.ensure(check.id);
  if (!ensured.ok) return { ok: false, result: jsonContent({ ok: false, error: ensured.error }) };
  return { ok: true, deps: withStack(deps, ensured.bundle), created: ensured.created };
}

/**
 * 도구 핸들러를 stack 입력으로 감싼다. 핸들러는 고른 스택의 deps 를 첫 인자로 받는다.
 * create 는 실행 계열 도구만 true 다. 스택을 못 고르면 핸들러를 부르지 않고 오류로 답한다.
 * passive 는 게임에 아무것도 안 시키는 도구다. 노는 게임인지 셀 때 쓴 것으로 치지 않는다.
 */
export function onStack<A extends { stack?: string }, E, R>(
  shared: Deps,
  opts: { create?: boolean; passive?: boolean },
  handler: (deps: Deps, args: A, extra: E) => Promise<R>,
): (args: A, extra: E) => Promise<R | ReturnType<typeof jsonContent>> {
  return async (args, extra) => {
    const picked = await resolveStackDeps(shared, args.stack, opts);
    if (!picked.ok) return picked.result;
    const stack = picked.deps.stack?.id ?? DEFAULT_STACK_ID;
    const done = opts.passive ? undefined : shared.slots?.beginCall(stack);
    const unpin = shared.stacks?.pin?.(stack);
    try {
      return withSlotNotice(shared, stack, await noticeCrash(shared, picked.deps, await handler(picked.deps, args, extra)));
    } finally {
      done?.();
      unpin?.();
    }
  };
}

/** 세션마다 이미 알린 크래시 id. 스택을 얹은 세션이 아니라 원래 세션으로 센다. */
const toldCrashes = new WeakMap<SessionContext, Set<string>>();

/** 그 스택의 게임이 크래시했으면 결과에 gameCrash 를 붙인다. 규칙은 crash/crashNotice.ts 에 있다. */
async function noticeCrash<R>(shared: Deps, deps: Deps, result: R): Promise<R> {
  // 창 헬퍼가 돌지 않으면 크래시를 모른다.
  if (!crashReports()) return result;
  const stack = deps.stack?.id ?? DEFAULT_STACK_ID;
  if (!deps.gateway.isConnected() && resultFailed(result)) await crashAfterDrop(stack, deps.gateway.droppedAt ?? 0);
  const seen = latestCrash(stack);
  if (!seen) return result;
  let told = toldCrashes.get(shared.session);
  if (!told) toldCrashes.set(shared.session, (told = new Set()));
  const latest = (await settledCrash(seen.id)) ?? seen;
  return withCrashNotice(result, {
    told,
    sessionStart: shared.session.connectedAt,
    connected: deps.gateway.isConnected(),
    latest,
    dead: deadCrash(stack)?.id === latest.id,
    now: Date.now(),
  });
}

/** 스택 묶음을 얹은 deps. 세션은 그 스택 전용 exec 커서를 보는 창으로 바꾼다. */
export function withStack(deps: Deps, bundle: StackBundle): Deps {
  if (bundle.ctx.isDefault) return deps;
  return {
    ...deps,
    cfg: bundle.cfg,
    stack: bundle.ctx,
    rptDir: bundle.rptDir,
    rptSources: bundle.rptSources,
    gateway: bundle.gateway,
    telemetry: bundle.telemetry,
    exec: bundle.exec,
    launcher: bundle.launcher,
    mpLauncher: bundle.mpLauncher,
    playOrchestrator: bundle.playOrchestrator,
    missionMarker: bundle.missionMarker,
    operationCoordinator: bundle.operationCoordinator,
    procs: bundle.procs,
    session: sessionForStack(deps.session, bundle.ctx.id),
  };
}

const stackCursors = new WeakMap<SessionContext, Map<string, RptCursor | null>>();

/**
 * 세션의 lastExecCursor 를 스택별로 나눈다. 스택 a 의 exec 커서가 스택 b 의
 * arma_rpt_errors(since:'lastExec') 에 쓰이지 않게 하기 위해서다. 나머지 필드는 원래 세션이다.
 */
function sessionForStack(session: SessionContext, id: string): SessionContext {
  let cursors = stackCursors.get(session);
  if (!cursors) {
    cursors = new Map();
    stackCursors.set(session, cursors);
  }
  const map = cursors;
  return new Proxy(session, {
    get(target, prop, receiver) {
      if (prop === 'lastExecCursor') return map.get(id) ?? null;
      return Reflect.get(target, prop, receiver);
    },
    set(target, prop, value, receiver) {
      if (prop === 'lastExecCursor') {
        map.set(id, (value as RptCursor | null) ?? null);
        return true;
      }
      return Reflect.set(target, prop, value, receiver);
    },
  });
}
