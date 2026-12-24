// window.ts: arma_window 툴 등록.
//
// 시험에 특정 해상도가 꼭 필요할 때만 게임 창을 정한 시간 동안 그 크기로 둔다. 시간이 되면 창 타일러가 칸으로 되돌린다.
// 세션이 스크립트로 창을 직접 옮기면 타일러와 서로 되돌리므로, 크기가 필요한 세션은 이 툴로 요청한다.
// 창을 옮기는 일과 시간 재기는 tiler/windowTiler.ts 가 한다. 여기서는 대상 창을 고르고 그 크기에 닿을 때까지 기다린다.

import { z } from 'zod';
import { withAbortSignals } from '../abort.js';
import { type Deps, type ToolHost, jsonContent } from '../deps.js';
import { STACK_INPUT, onStack } from '../stackDeps.js';
import { heldWindow, holdWindowSize, releaseWindowSize } from '../../tiler/tilerService.js';

const DEFAULT_SECONDS = 300;
const DEFAULT_WAIT_MS = 20_000;
const POLL_MS = 100;

const WINDOW_INPUT = {
  client: z.number().int().min(1).max(16).optional().describe('그 스택의 클라 순번(기본 1).'),
  pid: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('데몬 없이 직접 띄운 시험 게임의 pid. arma_status 의 windowTiler 에 나온다. 주면 stack 과 client 는 보지 않는다.'),
  width: z.number().int().min(640).max(7680).optional().describe('게임 화면(클라이언트 영역) 폭. height 와 함께 준다.'),
  height: z.number().int().min(480).max(4320).optional().describe('게임 화면(클라이언트 영역) 높이.'),
  seconds: z
    .number()
    .int()
    .min(5)
    .max(3600)
    .optional()
    .describe(`그 크기로 둘 시간(초). 그 크기에 닿은 때부터 센다. 기본 ${DEFAULT_SECONDS}. 시험이 먼저 끝나면 release 로 바로 끝낸다.`),
  release: z.boolean().optional().describe('true 면 정한 크기로 두기를 지금 끝내고 칸으로 되돌린다.'),
  waitMs: z
    .number()
    .int()
    .min(0)
    .max(180_000)
    .optional()
    .describe(`그 크기나 칸에 닿기를 기다리는 시간(ms). 기본 ${DEFAULT_WAIT_MS}. 로딩 중인 게임은 1분 넘게 걸리기도 한다.`),
};

export interface WindowToolArgs {
  client?: number;
  pid?: number;
  width?: number;
  height?: number;
  seconds?: number;
  release?: boolean;
  waitMs?: number;
}

/** 테스트 주입용. 비우면 돌고 있는 창 타일러를 쓴다. */
export interface WindowIo {
  hold: typeof holdWindowSize;
  release: typeof releaseWindowSize;
  held: typeof heldWindow;
  sleep(ms: number): Promise<void>;
  now(): number;
}

const REAL_IO: WindowIo = {
  hold: holdWindowSize,
  release: releaseWindowSize,
  held: heldWindow,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: Date.now,
};

async function pickPid(deps: Pick<Deps, 'procs' | 'stack'>, args: WindowToolArgs): Promise<{ pid: number } | { error: string }> {
  if (args.pid !== undefined) return { pid: args.pid };
  const index = args.client ?? 1;
  const procs = deps.procs ? await deps.procs.list(true) : null;
  const pick = procs?.find((p) => p.role === 'client' && p.index === index);
  if (pick) return { pid: pick.pid };
  return { error: `스택 ${deps.stack?.id ?? 'default'} 의 클라 ${index} 가 실행 중이 아니다. 직접 띄운 게임이면 pid 를 준다` };
}

/** arma_window 본문. */
export async function windowForTool(
  deps: Pick<Deps, 'procs' | 'stack'>,
  args: WindowToolArgs,
  signal?: AbortSignal,
  io: WindowIo = REAL_IO,
): Promise<Record<string, unknown>> {
  const sized = args.width !== undefined || args.height !== undefined;
  if (sized && (args.width === undefined || args.height === undefined)) return { ok: false, error: 'width 와 height 를 함께 준다' };
  if (sized && args.release) return { ok: false, error: '크기와 release 는 함께 주지 않는다' };
  if (args.seconds !== undefined && !sized) return { ok: false, error: 'seconds 는 width, height 와 함께 준다' };
  const picked = await pickPid(deps, args);
  if ('error' in picked) return { ok: false, error: picked.error };
  const { pid } = picked;

  if (sized || args.release) {
    const res = sized
      ? io.hold(pid, { width: args.width!, height: args.height! }, (args.seconds ?? DEFAULT_SECONDS) * 1000)
      : io.release(pid);
    if (!res.ok) return { ok: false, pid, error: res.error };
  }
  const deadline = io.now() + (sized || args.release ? (args.waitMs ?? DEFAULT_WAIT_MS) : 0);
  let w = io.held(pid);
  while (w && !w.settled && !w.manual && io.now() < deadline && !signal?.aborted) {
    await io.sleep(POLL_MS);
    w = io.held(pid);
  }
  if (!w) return { ok: false, pid, error: `pid ${pid} 는 창 4분할이 보는 게임 창이 아니다. arma_status 의 windowTiler 를 본다` };
  const out = {
    pid,
    label: w.label,
    client: w.client,
    hold: w.hold ? { width: w.hold.width, height: w.hold.height, until: new Date(w.hold.until).toISOString() } : null,
    ...(w.manual ? { manual: true } : {}),
  };
  if (!sized && !args.release) return { ok: true, ...out, settled: w.settled };
  if (w.settled) return { ok: true, ...out };
  const why = w.manual
    ? '그 사이 사람이 창을 옮겨 더 바꾸지 않는다'
    : w.busy
      ? '게임이 로딩 중이라 아직 안 바뀌었다. 로딩이 끝나면 바뀐다. 크기를 주지 않고 다시 부르면 지금 상태를 본다'
      : '아직 안 바뀌었다. 다른 스크립트가 같은 창을 옮기고 있는지 본다. 크기를 주지 않고 다시 부르면 지금 상태를 본다';
  return { ok: false, ...out, error: why };
}

export function registerWindowTool(server: ToolHost, shared: Deps, io?: WindowIo): void {
  server.registerTool(
    'arma_window',
    {
      title: '게임 창 크기 잠깐 바꾸기',
      description:
        '시험에 특정 해상도가 꼭 필요할 때만 게임 창을 정한 시간 동안 그 크기로 둔다. 시간이 되거나 release 를 주면 4분할 칸으로 돌아간다. ' +
        '화면 확인, 캡처, 기능 시험은 칸 크기 그대로 한다. 스크립트(SetWindowPos, MoveWindow)로 게임 창을 직접 옮기거나 키우지 않는다. ' +
        '데몬이 창을 칸으로 되돌려 크기가 계속 바뀐다. 크기를 주지 않으면 지금 크기와 남은 요청만 본다. ' +
        '바뀐 해상도는 arma_exec 의 getResolution 앞 두 값으로 확인한다.',
      inputSchema: { stack: STACK_INPUT, ...WINDOW_INPUT },
    },
    onStack(shared, {}, async (deps, args: WindowToolArgs & { stack?: string }, extra: { signal?: AbortSignal }) =>
      withAbortSignals([deps.session.abortController.signal, extra?.signal], async (signal) =>
        jsonContent(await windowForTool(deps, args, signal, io))),
    ),
  );
}
