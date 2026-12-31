// key.ts: arma_key 툴 등록. 데몬이 띄운 시험 게임 안에서만 키를 누른다.
//
// 창을 앞으로 가져오지 않고 사람의 키보드도 쓰지 않는다. 누르는 일은 시험 DLL 이 한다(extension/testkey).

import { existsSync } from 'node:fs';
import { z } from 'zod';
import { keyModDir, placeKeyDll } from '../../keys/keyMod.js';
import { DEFAULT_CHORD_GAP_MS, DEFAULT_GAP_MS, DEFAULT_HOLD_MS, MAX_KEYS_MS, planKeys, type KeyPress } from '../../keys/keySteps.js';
import { withAbortSignals } from '../abort.js';
import { execOnClient } from '../clientExec.js';
import { type Deps, type ToolHost, jsonContent } from '../deps.js';
import { sqfString } from '../sqfLiteral.js';
import { STACK_INPUT, onStack } from '../stackDeps.js';

const POLL_MS = 150;
/** 창에 알리고 게임이 마지막 키를 읽을 때까지의 여유. */
const EXTRA_MS = 12_000;

const KEY_TEXT = z.string().min(1).max(80);
const KEY_INPUT = {
  keys: z
    .array(
      z.union([
        KEY_TEXT,
        z.object({
          key: KEY_TEXT,
          ms: z.number().int().min(20).max(MAX_KEYS_MS).optional().describe(`누르고 있을 시간(ms, 기본 ${DEFAULT_HOLD_MS}).`),
          times: z.number().int().min(1).max(100).optional().describe('되풀이할 횟수(기본 1).'),
          gapMs: z.number().int().min(0).max(MAX_KEYS_MS).optional().describe(`뗀 뒤 다음까지 쉴 시간(ms, 기본 ${DEFAULT_GAP_MS}, 조합 키는 ${DEFAULT_CHORD_GAP_MS}).`),
        }),
      ]),
    )
    .min(1)
    .max(100)
    .describe('차례로 누를 키. "H", "Ctrl+Shift+F", {"key":"W+A","ms":2000}. 이름 대신 DIK 번호(35, "0x23")도 받는다. 숫자 하나("2")는 숫자 키다.'),
  client: z.number().int().min(1).max(16).optional().describe('클라 순번(기본 1).'),
};

export interface KeyToolArgs {
  keys: (string | KeyPress)[];
  client?: number;
}

export async function keyForTool(deps: Deps, args: KeyToolArgs, signal: AbortSignal): Promise<Record<string, unknown>> {
  const client = args.client ?? 1;
  const plan = planKeys(args.keys);
  if (!deps.gateway.isConnected()) return { ok: false, error: '게임이 연결되지 않았다. 미션에 들어간 뒤에 부른다' };
  const game = (await deps.procs?.list(true))?.find((p) => p.role === 'client' && p.index === client);
  const dir = keyModDir(deps.stack, client);
  if (!game || !dir || !existsSync(dir)) return { ok: false, error: `데몬이 띄운 클라 ${client} 가 없다. 사람이 직접 켠 게임에는 키를 넣지 않는다. arma_play 로 띄운다` };
  const ext = sqfString(placeKeyDll(dir));
  const run = (code: string, sig?: AbortSignal) => execOnClient(deps, client, code, { label: 'arma_key', signal: sig });

  const begun = await run(`[${ext} callExtension ${sqfString(`play ${plan.steps}`)}, userInputDisabled]`, signal);
  if (!begun.ok) return { ok: false, error: begun.error };
  const [said, blocked] = Array.isArray(begun.value) ? begun.value : [];
  if (said !== 'ok') {
    const why =
      said === 'busy'
        ? '앞의 키를 아직 누르는 중이다'
        : said === '' || said === 'not a test game'
          ? '이 게임은 키 입력을 받게 뜨지 않았다. arma_kill 뒤에 arma_play 로 다시 띄운다'
          : `키 입력을 시작하지 못했다: ${String(said)}`;
    return { ok: false, error: why };
  }
  const until = Date.now() + plan.ms + EXTRA_MS;
  let state: unknown[] = [];
  let stopped = false;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, state.length === 0 ? Math.min(plan.ms + 300, 1000) : POLL_MS));
    if ((signal.aborted || Date.now() > until) && !stopped) {
      stopped = true;
      await run(`${ext} callExtension "stop"`, new AbortController().signal);
    }
    const res = await run(`parseSimpleArray (${ext} callExtension "status")`, new AbortController().signal);
    if (!res.ok) return { ok: false, error: `누르는 동안 게임이 답하지 않았다: ${res.error}` };
    state = Array.isArray(res.value) ? res.value : [0, 0, 0, 0, '상태를 읽지 못했다'];
    if (state[0] === 0 || Date.now() > until + EXTRA_MS) break;
  }
  const [running, posted, read, , error] = state;
  const problem = signal.aborted
    ? '취소해서 멈추고 키를 모두 뗐다'
    : running !== 0 || stopped
      ? '시간 안에 끝나지 않아 멈췄다'
      : error
        ? String(error)
        : read !== posted
          ? '게임이 키를 다 읽지 않았다. 창이 멈췄는지 본다'
          : null;
  return {
    ok: problem === null,
    ...(problem ? { error: problem } : {}),
    pressed: plan.events / 2,
    ms: plan.ms,
    posted,
    read,
    // 게임은 읽지만 조작 키로는 쓰지 않는다. KeyDown 이벤트도 오지 않는다.
    ...(blocked === true ? { warning: '미션이 disableUserInput true 라 게임이 키를 버린다. 누르는 동안 disableUserInput false 로 둔다' } : {}),
  };
}

export function registerKeyTool(server: ToolHost, shared: Deps): void {
  server.registerTool(
    'arma_key',
    {
      title: '시험 게임에 키 입력',
      description:
        '데몬이 띄운 시험 게임 안에서만 키를 누른다. 창을 앞으로 가져오지 않고 사람의 키보드와 마우스를 건드리지 않는다. ' +
        '게임에는 진짜 키로 보여 KeyDown, CBA 키 설정, 이동과 운전이 모두 움직인다. 키를 다 누르고 뗀 뒤에 돌아온다. ' +
        'ok 는 게임이 키를 읽었다는 뜻이다. 무엇이 일어났는지는 arma_exec 나 arma_capture 로 본다. 미션 안에서만 된다.',
      inputSchema: { stack: STACK_INPUT, ...KEY_INPUT },
    },
    onStack(shared, {}, async (deps, args: KeyToolArgs & { stack?: string }, extra: { signal?: AbortSignal }) =>
      withAbortSignals([deps.session.abortController.signal, extra?.signal], async (signal) => {
        try {
          return jsonContent(await keyForTool(deps, args, signal ?? new AbortController().signal));
        } catch (error) {
          return jsonContent({ ok: false, error: (error as Error).message });
        }
      }),
    ),
  );
}
