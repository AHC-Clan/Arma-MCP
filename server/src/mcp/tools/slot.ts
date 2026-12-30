// slot.ts: arma_slot 툴 등록. 시험 자리의 현황을 보고, 줄을 서고, 차례를 옮긴다.
//
// 보통은 부를 일이 없다. arma_play 와 arma_launch* 가 알아서 자리를 받는다.
// 게임을 직접 띄우는 스크립트는 take 로 차례를 받은 뒤 띄운다. 뜬 게임은 관제가 알아보고, 꺼지면 자리를 비운다.

import path from 'node:path';
import { z } from 'zod';
import { withAbortSignals } from '../abort.js';
import { type Deps, type ToolHost, jsonContent } from '../deps.js';
import { SLOT_WAIT_MAX_MS, TICKET_INPUT, adjust, whoOf, type SlotArgs } from '../slotGate.js';
import type { SlotControl, TickOutcome } from '../../slots/control.js';
import { endText, runningView, slotsView } from '../../slots/describe.js';
import { freePortBlocks } from '../../slots/ports.js';
import { PORTS_EACH, holdsSlot, isLive, type SlotTicket } from '../../slots/types.js';

const MIN = 60_000;
const KEEP_MINUTES = 10;
const ACTIONS = ['status', 'take', 'wait', 'done', 'cancel', 'keep', 'extend', 'front', 'back', 'pause', 'resume', 'quiet'] as const;
type SlotAction = (typeof ACTIONS)[number];

const SLOT_TOOL_INPUT = {
  action: z
    .enum(ACTIONS)
    .optional()
    .describe(
      "'status'(기본) 도는 시험, 기다리는 시험, 컴퓨터 상태 | 'take' 게임을 직접 띄울 자리를 청한다 | 'wait' 차례를 기다린다 | " +
        "'done' 시험이 끝나 자리를 비운다 | 'cancel' 줄에서 빠진다 | 'keep' 쉬는 게임을 minutes 동안(기본 10) 끄지 않게 한다 | " +
        "'extend' 시험 시간을 minutes 만큼 늘린다 | 'front', 'back', 'pause', 'resume' 순서를 옮긴다. 사람이 정할 때만 쓴다. pause 와 resume 의 id 에 'all' 을 주면 모든 시험을 멈추고 다시 돌린다 | " +
        "'quiet' seconds 동안 새 게임을 띄우지 않게 한다. 키와 마우스 입력을 시험할 때 쓴다",
    ),
  id: z.string().optional().describe('자리 번호. take, status, quiet 를 뺀 모든 동작에 필요하다.'),
  clients: z.number().int().min(0).max(16).optional().describe('take 전용. 띄울 게임 수(기본 1).'),
  servers: z.number().int().min(0).max(4).optional().describe('take 전용. 띄울 전용 서버 수(기본 0).'),
  ...TICKET_INPUT,
  profiles: z.string().optional().describe('take 전용. 띄울 게임의 -profiles 가 놓일 폴더의 절대경로. 주면 그 아래에서 뜬 게임만 이 자리의 것으로 본다.'),
  close: z.boolean().optional().describe("pause all 전용. true 면 데몬들이 띄운 시험 게임도 모두 끈다. 사람이 시킬 때만 쓴다."),
  seconds: z.number().int().min(0).max(300).optional().describe('quiet 전용. 0 이면 바로 푼다(기본 60).'),
  waitMs: z.number().int().min(0).max(SLOT_WAIT_MAX_MS).optional().describe('take, wait 가 차례를 기다릴 시간(ms). take 기본 0, wait 기본 60000.'),
};

export interface SlotToolArgs extends SlotArgs {
  action?: SlotAction;
  id?: string;
  clients?: number;
  servers?: number;
  close?: boolean;
  profiles?: string;
  seconds?: number;
}

function answer(t: SlotTicket, outcome: TickOutcome | null, now: number): Record<string, unknown> {
  if (t.state === 'ended') return { ok: false, granted: false, state: 'ended', id: t.id, error: `자리가 끝났다: ${endText(t.endReason)}` };
  if (holdsSlot(t)) return { ok: true, granted: true, ...runningView(t, now) };
  const view = outcome ? slotsView(outcome.plan, outcome.state, now).waiting.find((w) => w.id === t.id) : undefined;
  return { ok: true, granted: false, state: 'waiting', id: t.id, ...(view ? { rank: view.rank, why: view.why, startsInMin: view.startsInMin } : {}) };
}

/** 자리에 겹치지 않는 포트를 준다. 못 찾으면 0 이다. 그래도 자리는 쓴다. */
async function givePorts(deps: Pick<Deps, 'cfg'>, control: SlotControl, id: string): Promise<number> {
  // 이 데몬이 스택에 나눠 줄 포트는 비켜 간다. 아직 아무도 안 열었어도 곧 쓴다.
  const { mp, stacks } = deps.cfg;
  const last = mp ? mp.port + (stacks?.portStep ?? 0) * 65 : 0;
  const ours = (first: number): boolean => mp !== undefined && first <= last && first + PORTS_EACH > mp.port;
  for (let i = 0; i < 5; i++) {
    const used = (await control.store.read()).tickets.filter(isLive).map((t) => t.ports);
    const blocks = await freePortBlocks(new Set(used), 4, ours).catch(() => []);
    if (blocks.length === 0) return 0;
    let given = 0;
    const found = await control.change(id, (t, state) => {
      // 고르는 사이 다른 자리가 가져간 것은 뺀다. 다 가져갔으면 다시 찾는다.
      given = blocks.find((p) => !state.tickets.some((x) => isLive(x) && x.ports === p)) ?? 0;
      t.ports = given;
    });
    if (!found || given) return given;
  }
  return 0;
}

/** arma_slot 본문. */
export async function slotForTool(deps: Deps, args: SlotToolArgs, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const control: SlotControl | undefined = deps.slots;
  if (!control) return { ok: false, error: '시험 자리를 쓰지 않는다(testSlots.enabled 가 false 다)' };
  const action = args.action ?? 'status';
  if (action === 'status') {
    const { plan, state } = await control.tick();
    return { ok: true, ...slotsView(plan, state, Date.now()) };
  }
  if (action === 'quiet') {
    const seconds = args.seconds ?? 60;
    await control.setQuiet(Date.now() + seconds * 1000, whoOf(deps, args.who), args.title ?? '');
    return { ok: true, quietSeconds: seconds };
  }
  if (action === 'take') {
    const clients = args.clients ?? (args.servers ? 0 : 1);
    const servers = args.servers ?? 0;
    if (args.profiles !== undefined && !path.win32.isAbsolute(args.profiles)) return { ok: false, error: `profiles 는 절대경로로 준다: ${args.profiles}` };
    if (clients + servers === 0) return { ok: false, error: 'clients 나 servers 를 하나 이상 준다' };
    const { ticket: asked, outcome } = await control.request({
      who: whoOf(deps, args.who),
      title: args.title ?? '직접 띄우는 시험',
      clients,
      servers,
      minutes: args.minutes ?? deps.cfg.testSlots.defaultMinutes,
      priority: args.priority ?? 'normal',
      blocking: args.blocking ?? false,
      exclusive: args.exclusive ?? false,
      mods: null,
      launch: 'external',
      kills: [],
      stack: '',
      roots: args.profiles ? [args.profiles] : [],
      session: deps.session.shortId,
    });
    control.leave(asked.id);
    const ticket = { ...asked, ports: await givePorts(deps, control, asked.id) };
    const settled = ticket.state === 'waiting' && args.waitMs ? await control.wait(ticket.id, args.waitMs, signal) : ticket;
    return answer(settled, settled === ticket ? outcome : control.seen(), Date.now());
  }

  if (!args.id) return { ok: false, error: `${action} 에는 id 가 필요하다. status 로 본다` };
  const id = args.id;
  if (id === 'all') {
    if (action !== 'pause' && action !== 'resume') return { ok: false, error: `${action} 에는 자리 번호를 준다. all 은 pause 와 resume 에만 쓴다` };
    await control.setHold(action === 'pause', whoOf(deps, args.who), args.title ?? '', args.close === true);
    // 멈추거나 푼 것은 이미 적혔다. 현황을 못 읽어도 실패라고 하지 않는다.
    try {
      const { plan, state } = await control.tick(true);
      return { ok: true, ...slotsView(plan, state, Date.now()) };
    } catch (error) {
      return { ok: true, held: action === 'pause', warning: `${action === 'pause' ? '모두 멈췄다' : '다시 돌린다'}. 현황은 읽지 못했다: ${(error as Error).message}` };
    }
  }
  if (action === 'wait') return answer(await control.wait(id, args.waitMs ?? MIN, signal), control.seen(), Date.now());
  if (action === 'done' || action === 'cancel') {
    const t = (await control.store.read()).tickets.find((x) => x.id === id && isLive(x));
    if (!t) return { ok: false, error: `자리 ${id} 가 없거나 이미 끝났다` };
    if (action === 'cancel') {
      // 살펴보는 사이 차례를 받아 띄우기 시작했을 수 있다. 관제가 한 번에 확인하고 뺀다.
      return (await control.cancel(id)) ? { ok: true, id } : { ok: false, error: '이미 띄운 시험이다. arma_kill 이나 done 을 쓴다' };
    }
    await control.release(id, 'done');
    return { ok: true, id };
  }
  if (action === 'keep' || action === 'extend') {
    const minutes = args.minutes ?? KEEP_MINUTES;
    const kept = await control.keep(id, (t, now) => {
      if (action === 'keep') t.editingUntil = now + Math.min(minutes, 30) * MIN;
      else {
        t.minutes += minutes;
        if (t.until) t.until += minutes * MIN;
      }
    });
    if (!kept) return { ok: false, error: `자리 ${id} 가 없거나 이미 끄는 중이다` };
    const outcome = await control.tick();
    const t = outcome.state.tickets.find((x) => x.id === id);
    return t ? answer(t, outcome, Date.now()) : { ok: true, id };
  }
  const found = await control.change(id, (t, _state, now) => {
    t.polledAt = now;
    if (t.state === 'waiting') {
      t.place = action === 'pause' ? 'paused' : action === 'resume' ? null : (action as 'front' | 'back');
      t.placedAt = now;
      adjust(t, { priority: args.priority });
    }
  });
  if (!found) return { ok: false, error: `자리 ${id} 가 없거나 이미 끝났다` };
  const outcome = await control.tick(true);
  const t = outcome.state.tickets.find((x) => x.id === id);
  return t ? answer(t, outcome, Date.now()) : { ok: true, id };
}

export function registerSlotTool(server: ToolHost, shared: Deps): void {
  server.registerTool(
    'arma_slot',
    {
      title: '시험 자리',
      description:
        '이 PC 의 여러 세션이 시험 게임을 차례대로 띄우게 하는 자리를 보고 옮긴다. ' +
        '누가 무엇을 돌리고, 누가 왜 기다리고, 언제쯤 차례인지 답한다. ' +
        'arma_play 와 arma_launch* 는 스스로 자리를 받으므로 먼저 부를 필요가 없다. ' +
        '게임을 직접 띄우는 스크립트만 take 로 차례를 받는다. 그 게임이 모두 꺼지면 자리가 저절로 빈다. ' +
        '사람이 하는 게임과 직접 띄운 게임은 끄지 않는다.',
      inputSchema: SLOT_TOOL_INPUT,
    },
    async (args: SlotToolArgs, extra: { signal?: AbortSignal }) =>
      withAbortSignals([shared.session.abortController.signal, extra?.signal], async (signal) => {
        try {
          return jsonContent(await slotForTool(shared, args, signal));
        } catch (error) {
          return jsonContent({ ok: false, error: `시험 관제가 답하지 못했다: ${(error as Error).message}` });
        }
      }),
  );
}
