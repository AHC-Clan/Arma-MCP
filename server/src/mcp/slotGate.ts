// slotGate.ts: 게임을 띄우는 도구 앞의 문. 자리를 받아야 띄운다.
//
// 자리가 바로 나면 부른 쪽은 아무것도 느끼지 않는다. 안 나면 띄우지 않고 줄에 세운 뒤 queued 로 답한다.
// 부른 쪽은 하던 구현을 이어 하고, 차례가 오면 같은 도구를 다시 부른다. 같은 스택이면 받은 차례를 쓴다.
//
// 관제가 답하지 못하면(잠금, 파일, 상태 읽기 실패) 띄우고, 관제 없이 띄웠다고 결과에 적는다.

import { z } from 'zod';
import type { SlotControl } from '../slots/control.js';
import { gamesText, minutesLeft, noticeFor, reasonText } from '../slots/describe.js';
import type { SlotPriority, SlotTicket } from '../slots/types.js';
import { DEFAULT_STACK_ID } from '../stack/stackContext.js';
import { log } from '../log.js';
import type { LaunchResult } from '../launch/launcher.js';
import type { MpLaunchResult } from '../launch/mpLauncher.js';
import { combineAbortSignals } from './abort.js';
import { operationBusy } from './operationOwner.js';
import { type Deps, jsonContent } from './deps.js';

const DEFAULT_WAIT_MS = 15_000;
export const SLOT_WAIT_MAX_MS = 55 * 60_000;

const TICKET_FIELDS = {
  who: z.string().trim().min(1).max(60).optional().describe('누구의 시험인지. 사람이 현황에서 알아볼 이름.'),
  title: z.string().trim().min(1).max(80).optional().describe('무엇을 보는 시험인지 짧게.'),
  minutes: z.number().min(1).max(240).optional().describe('게임을 띄워 둘 시간(분). 짧게 적을수록 먼저 들어가기 쉽다.'),
  priority: z
    .enum(['urgent', 'high', 'normal', 'low'])
    .optional()
    .describe("급한 정도(기본 'normal'). 'urgent' 는 사람이 급하다고 할 때만 쓴다. 사람이 게임하는 중에도 띄운다."),
  blocking: z.boolean().optional().describe('다른 일이 이 시험의 결과를 기다리면 true.'),
  exclusive: z.boolean().optional().describe('성능을 잴 때 true. 다른 시험과 겹치지 않는다. 본게임과는 함께 돌 수 있다.'),
};

export const SLOT_INPUT = z
  .object({
    ...TICKET_FIELDS,
    waitMs: z
      .number()
      .int()
      .min(0)
      .max(SLOT_WAIT_MAX_MS)
      .optional()
      .describe(`자리를 이 호출에서 기다릴 시간(ms, 기본 ${DEFAULT_WAIT_MS}). 넘으면 queued 로 답하고 줄에는 남는다.`),
    force: z.boolean().optional().describe('사람이 지금 바로 띄우라고 했을 때만 true. 자리를 기다리지 않는다.'),
  })
  .optional()
  .describe(
    '시험 자리. 이 PC 의 여러 세션이 그래픽 메모리와 램을 나눠 쓰므로 자리가 나야 띄운다. ' +
      '자리가 없으면 queued:true 로 답한다. 그때는 구현을 이어 하고 차례가 오면 같은 도구를 다시 부른다.',
  );

export const TICKET_INPUT = TICKET_FIELDS;

export interface SlotArgs {
  who?: string;
  title?: string;
  minutes?: number;
  priority?: SlotPriority;
  blocking?: boolean;
  exclusive?: boolean;
  waitMs?: number;
  force?: boolean;
}

export interface SlotNeed {
  clients: number;
  servers: number;
  /** 실을 모드 경로들. 모르면 null. */
  mods: readonly string[] | null;
  title: string;
  killRunning: boolean;
  /** killRunning 이 없을 때 실행기가 거절하는 것. 싱글은 떠 있는 클라만 보고, 멀티는 서버도 본다. */
  refusedBy: 'client' | 'any';
}

type Json = Record<string, unknown>;
type ToolResult = ReturnType<typeof jsonContent>;

export function whoOf(deps: Pick<Deps, 'session'>, who: string | undefined): string {
  return who ?? `세션 ${deps.session.shortId}`;
}

function rootsOf(deps: Deps): string[] {
  const ctx = deps.stack;
  return ctx ? [...new Set([ctx.root, ctx.serverProfilesDir])] : [];
}

/** 줄에 선 답. ok 는 false 다. 게임이 안 떴기 때문이다. */
function queued(control: SlotControl, t: SlotTicket, now: number): Json {
  const seen = control.seen();
  const w = seen?.plan.waits.get(t.id);
  const ahead = seen ? seen.plan.order.findIndex((x) => x.id === t.id) : -1;
  return {
    ok: false,
    queued: true,
    error: '시험 자리가 아직 없어 게임을 띄우지 않고 줄에 세웠다',
    slot: {
      id: t.id,
      rank: ahead + 1,
      ...(w ? { why: reasonText(w.reason, seen!.state, now) } : {}),
      startsInMin: w?.at ? minutesLeft(w.at, now) : null,
    },
    nextSteps:
      '게임 없이 할 수 있는 일을 이어 한다. ' +
      `셸에서 arma-mcp slot wait ${t.id} 를 뒤에서 돌려 두면 차례가 왔을 때 끝난다. 그때 같은 도구를 같은 stack 으로 다시 부른다. ` +
      `그만두려면 arma_slot {"action":"cancel","id":"${t.id}"} 을 부른다.`,
  };
}

/** 결과 JSON 에 slot 을 붙인다. */
function withSlot<R>(result: R, slot: Json): R {
  const content = (result as { content?: unknown[] } | null)?.content;
  const block = Array.isArray(content) ? (content.at(-1) as { text?: unknown } | undefined) : undefined;
  if (typeof block?.text !== 'string') return result;
  try {
    const json = JSON.parse(block.text) as Json;
    return { ...result, content: [...content!.slice(0, -1), { ...block, text: JSON.stringify({ ...json, slot }) }] };
  } catch {
    return result;
  }
}

/** 그 스택에 게임이나 서버가 떠 있는가. 조회에 실패하면 fallback 이다. */
export async function stackHasGame(deps: Deps, fallback: boolean): Promise<boolean> {
  const list = await deps.procs?.list(true);
  return list ? list.length > 0 : fallback;
}

/** 실행기가 이번에 프로세스를 하나라도 띄웠는가. 떠 있는 게임을 보지 않고 실행기의 답만 본다. */
export function spawnedAny(launch: LaunchResult | MpLaunchResult | undefined): boolean {
  if (!launch) return false;
  if ('server' in launch) return launch.server.launched || (launch.clients ?? (launch.client ? [launch.client] : [])).some((c) => c.launched);
  return launch.launched;
}

/**
 * 고치면 도는 게임에 바로 들어가는 미션 폴더. 켠 채 고치는 중인지 볼 때 쓴다.
 * 싱글은 그 미션 폴더를 읽는다. 전용 서버는 MPMissions 를 읽으므로, 거기 있거나 정션으로 이은 것만 해당한다.
 * 사본으로 옮긴 미션은 원본을 고쳐도 안 들어간다.
 */
export function editedMission(
  deps: Deps,
  launch: LaunchResult | MpLaunchResult | undefined,
  mission: string | undefined,
): { missionDir?: string } {
  if (launch && 'server' in launch) {
    const { deployMethod, deployedPath } = launch.mission;
    return deployedPath && (deployMethod === 'in-place' || deployMethod === 'junction') ? { missionDir: deployedPath } : {};
  }
  const dir = mission ? deps.launcher.resolveMissionPath?.(mission) : null;
  return dir ? { missionDir: dir } : {};
}

export interface LaunchOutcome<R> {
  result: R;
  /** 이번 호출이 프로세스를 하나라도 띄웠다. 앞서 떠 있던 게임은 세지 않는다. */
  launched: boolean;
  /** 인게임까지 확인했다. */
  ready: boolean;
  missionDir?: string;
}

/**
 * 자리를 받아 launch 를 부른다. 못 받으면 queued 결과를 돌려준다.
 * launch 는 게임을 띄우고 떴는지 알려 준다. 안 떴으면 자리를 바로 비운다.
 */
export async function inSlot<R>(
  deps: Deps,
  need: SlotNeed,
  args: SlotArgs | undefined,
  requestSignal: AbortSignal | undefined,
  launch: () => Promise<LaunchOutcome<R>>,
  /** 앞서 줄을 서서 받아 둔 자리. 빈 글이면 그 스택의 남은 줄을 이어 쓰지 않고 새로 선다. */
  held?: string,
): Promise<R | ToolResult> {
  const control = deps.slots;
  if (!control) return (await launch()).result;
  const stack = deps.stack?.id ?? DEFAULT_STACK_ID;
  const bypass = async (why: string): Promise<R> => withSlot((await launch()).result, { bypassed: true, why });
  // 모두 멈춘 것은 사람이 정한 것이다. 자리를 거치지 않는 길도 막는다. 상태를 못 읽으면 막지 않는다.
  const held0 = await control.heldBy().catch(() => null);
  const stopped = (): ToolResult =>
    jsonContent({ ok: false, held: true, error: `${held0}. 게임을 띄우지 않았다. 사람이 arma-mcp slot resume all 로 풀 때까지 기다린다` });
  if (args?.force && held0) return stopped();
  if (args?.force) return bypass('부른 쪽이 자리를 기다리지 않고 띄우라고 했다');

  const most = deps.cfg.testSlots.maxGames;
  if (most > 0 && need.clients + need.servers > most) {
    return jsonContent({ ok: false, error: `게임과 서버 ${need.clients + need.servers}개는 함께 띄울 수 있는 ${most}개(testSlots.maxGames)를 넘는다` });
  }
  // 이미 떠 있는데 끄라는 말이 없으면 실행 도구가 거절한다. 같은 스택의 다른 실행이 진행 중이면 여기서 거절한다. 줄에 세우지 않는다.
  const running = (await deps.procs?.list(true)) ?? [];
  // 실행기가 끄거나 거절하는 것은 싱글이면 클라뿐이고 멀티면 서버까지다.
  const inTheWay = running.filter((p) => need.refusedBy === 'any' || p.role === 'client');
  if (!need.killRunning && inTheWay.length > 0) return held0 ? stopped() : (await launch()).result;
  const busy = deps.operationCoordinator.snapshot();
  if (busy) return operationBusy(deps, busy);

  // 세션이 끊겨도 요청이 취소돼도 그만둔다. 사라진 호출이 나중에 차례를 받아 게임을 띄우거나 끄지 않게 한다.
  const signals = combineAbortSignals(deps.session.abortController.signal, requestSignal);
  const { signal } = signals;
  let ticket: SlotTicket | undefined;
  const gone = async (): Promise<ToolResult> => {
    if (ticket) await control.cancel(ticket.id).catch(() => false);
    return jsonContent({ ok: false, aborted: true, error: '부른 쪽이 그만두어 게임을 띄우지 않았다' });
  };
  try {
    ticket = (
      await control.request({
        who: whoOf(deps, args?.who),
        title: args?.title ?? need.title,
        clients: need.clients,
        servers: need.servers,
        minutes: args?.minutes ?? deps.cfg.testSlots.defaultMinutes,
        priority: args?.priority ?? 'normal',
        blocking: args?.blocking ?? false,
        exclusive: args?.exclusive ?? false,
        mods: need.mods,
        launch: 'daemon',
        kills: need.killRunning ? inTheWay.map((p) => p.pid) : [],
        stack,
        roots: rootsOf(deps),
        session: deps.session.shortId,
        ...(held !== undefined ? { ticket: held } : {}),
      })
    ).ticket;
    const mine = ticket;
    if (args && mine.state === 'waiting') await control.change(mine.id, (t) => adjust(t, args));
    if (signal.aborted) return await gone();
    const until = Date.now() + (args?.waitMs ?? DEFAULT_WAIT_MS);
    let claimed = false;
    for (;;) {
      if (ticket.state === 'waiting') ticket = await control.wait(ticket.id, Math.max(0, until - Date.now()), signal);
      if (signal.aborted) return await gone();
      if (ticket.state === 'waiting') return jsonContent(queued(control, ticket, Date.now()));
      claimed = await control.claim(ticket.id);
      if (claimed || ticket.state === 'ended') break;
      // 차례를 받은 사이 모두 멈췄거나 차례를 놓쳤으면 줄로 돌아가 있다. 같은 자리에서 이어 기다린다.
      const now: SlotTicket | undefined = (await control.store.read()).tickets.find((t) => t.id === mine.id);
      if (now?.state !== 'waiting') break;
      ticket = now;
    }
    if (claimed && signal.aborted) {
      // 잠금을 기다리는 사이 그만두었다. 차례는 썼지만 아직 아무것도 안 띄웠다.
      await control.release(ticket.id, 'cancelled');
      return await gone();
    }
    if (!claimed) {
      return jsonContent({
        ok: false,
        error:
          ticket.state === 'ended'
            ? `자리 ${ticket.id} 가 끝났다. 같은 도구를 다시 부르면 줄에 다시 선다`
            : `자리 ${ticket.id} 의 차례를 그사이 놓쳤다. 같은 도구를 다시 부르면 이어 기다린다`,
      });
    }
  } catch (error) {
    const why = (error as Error).message;
    log.warn(`[slots] 관제가 답하지 못해 자리 없이 띄운다: ${why}`);
    // 줄에 남은 자리가 나중에 차례를 받아 남을 막지 않게 치운다. 이것도 안 되면 차례를 세 번 놓친 뒤 빠진다.
    if (ticket) await control.cancel(ticket.id).catch(() => false);
    if (signal.aborted) return jsonContent({ ok: false, aborted: true, error: '부른 쪽이 그만두어 게임을 띄우지 않았다' });
    return bypass(`시험 관제가 답하지 못해 자리 없이 띄웠다: ${why}`);
  } finally {
    signals.dispose();
    if (ticket) control.leave(ticket.id);
  }

  const { id, minutes, clients, servers } = ticket;
  let outcome: LaunchOutcome<R> | undefined;
  try {
    outcome = await launch();
  } finally {
    const settle = outcome?.launched
      ? control.launched(id, { ready: outcome.ready, missionDir: outcome.missionDir })
      : control.release(id, 'failed');
    await settle.catch((error: Error) => log.warn(`[slots] 자리를 갱신하지 못했다(${id}): ${error.message}`));
  }
  return withSlot(outcome.result, {
    id,
    minutes,
    games: gamesText(clients, servers),
    ...(outcome.launched
      ? {
          next:
            '볼 것을 다 봤으면 바로 arma_kill 로 끄고 구현한다. PBO 를 다시 빌드해야 하면 끈다. ' +
            '미션 파일이나 arma_recompile 로 켠 채 바로 고쳐 볼 수 있으면 그대로 둔다.',
        }
      : {}),
  });
}

export function adjust(t: SlotTicket, args: SlotArgs): void {
  if (args.who) t.who = args.who;
  if (args.title) t.title = args.title;
  if (args.minutes) t.minutes = args.minutes;
  if (args.priority) t.priority = args.priority;
  if (args.blocking !== undefined) t.blocking = args.blocking;
  if (args.exclusive !== undefined) t.exclusive = args.exclusive;
}

/** 게임을 껐다. 그 스택의 자리를 비운다. */
export async function leaveSlot(deps: Deps, reason: string): Promise<void> {
  try {
    await deps.slots?.releaseStack(deps.stack?.id ?? DEFAULT_STACK_ID, reason);
  } catch (error) {
    log.warn(`[slots] 자리를 비우지 못했다: ${(error as Error).message}`);
  }
}

/** 도구 결과에 그 스택 자리의 알림을 붙인다. 알릴 것이 없으면 받은 그대로다. */
export function withSlotNotice<R>(deps: Deps, stack: string, result: R): R {
  const control = deps.slots;
  const seen = control?.seen();
  if (!control || !seen) return result;
  const t = control.pending(seen.state, stack) ?? control.holder(seen.state, stack) ?? control.takenBy(seen.state, deps.session.shortId);
  const text = t ? noticeFor(t, seen.plan, Date.now(), deps.cfg.testSlots.graceMinutes * 60_000) : null;
  if (!text) return result;
  const content = (result as { content?: unknown[] } | null)?.content;
  const block = Array.isArray(content) ? (content.at(-1) as { text?: unknown } | undefined) : undefined;
  if (typeof block?.text !== 'string') return result;
  try {
    const json = JSON.parse(block.text) as unknown;
    if (typeof json !== 'object' || json === null || Array.isArray(json)) return result;
    const body = JSON.stringify({ ...json, slotNotice: text }, null, block.text.includes('\n') ? 2 : undefined);
    return { ...result, content: [...content!.slice(0, -1), { ...block, text: body }] };
  } catch {
    return result;
  }
}
