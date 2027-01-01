// describe.ts: 자리와 줄을 사람이 읽는 말과 도구가 돌려주는 모양으로 바꾼다.

import type { SlotPlan, WaitReason } from './policy.js';
import { PORTS_EACH, holdsSlot, promisedEnd, type SlotPriority, type SlotStateFile, type SlotTicket } from './types.js';

const MIN = 60_000;

export const PRIORITY_TEXT: Record<SlotPriority, string> = { urgent: '급함', high: '높음', normal: '보통', low: '낮음' };

const END_TEXT: Record<string, string> = {
  closed: '게임이 꺼짐',
  killed: '게임을 끔',
  held: '모두 멈추면서 끔', overtime: '말한 시간이 지나 끔', idle: '놀고 있어 관제가 끔',
  failed: '띄우지 못함',
  done: '끝냄',
  cancelled: '줄에서 빠짐',
  replaced: '같은 스택에서 다시 띄움',
  'no-show': '차례를 세 번 놓침',
  forgotten: '한 시간 동안 소식이 없음',
  'owner-gone': '띄우던 데몬이 사라짐',
};

export function endText(reason: string): string {
  return END_TEXT[reason] ?? reason;
}

export function gamesText(clients: number, servers: number): string {
  if (servers === 0) return clients === 1 ? '싱글' : `게임 ${clients}개`;
  const server = servers === 1 ? '서버' : `서버 ${servers}개`;
  if (clients === 0) return `${server}만`;
  const count = ['', '하나', '둘', '셋', '넷'][clients] ?? `${clients}명`;
  return `접속자 ${count}, ${server}`;
}

function gb(mb: number): string {
  return (Math.max(0, mb) / 1024).toFixed(1);
}

function name(state: SlotStateFile, id: string): string {
  const t = state.tickets.find((x) => x.id === id);
  return t ? `${t.who} "${t.title}"` : `자리 ${id}`;
}

export function minutesLeft(at: number, now: number): number {
  return Math.max(0, Math.ceil((at - now) / MIN));
}

export function reasonText(r: WaitReason, state: SlotStateFile, now: number): string {
  switch (r.kind) {
    case 'vram':
      return `그래픽 메모리가 모자란다. ${gb(r.need)} GB 가 더 있어야 하고 ${gb(r.left)} GB 를 쓸 수 있다`;
    case 'ram':
      return `램이 모자란다. ${gb(r.need)} GB 가 더 있어야 하고 ${gb(r.left)} GB 를 쓸 수 있다`;
    case 'commit':
      return `가상 메모리가 모자란다. ${gb(r.need)} GB 가 더 있어야 하고 ${gb(r.left)} GB 를 쓸 수 있다`;
    case 'cores':
      return `CPU 가 모자란다. 코어 ${r.need.toFixed(1)}개가 더 있어야 하고 ${r.left.toFixed(1)}개를 쓸 수 있다`;
    case 'floor':
      return `남은 램이 ${gb(r.left)} GB 뿐이라 게임을 띄우면 PC 가 멈출 수 있다. 램을 많이 쓰는 프로그램을 닫는다`;
    case 'count':
      return `함께 띄울 수 있는 ${r.max}개가 다 찼다(testSlots.maxGames)`;
    case 'playingLimit':
      return `본게임 플레이 중에는 시험 클라이언트를 ${r.max}개까지 띄운다. 현재 ${r.used}개가 떠 있고 이번 시험에 ${r.requested}개가 필요하다`;
    case 'alone':
      return '성능을 재기 위해 다른 시험이 모두 끝나기를 기다린다';
    case 'measuring':
      return `혼자 돌아야 하는 시험이 돌고 있다: ${name(state, r.id)}`;
    case 'starting':
      return `다른 시험이 뜨는 중이다: ${name(state, r.id)}. 한 번에 하나씩 띄운다`;
    case 'quiet':
      return `입력 시험 중이라 ${minutesLeft(r.until, now)}분 동안 새 게임을 미룬다: ${r.who}${r.reason ? ` "${r.reason}"` : ''}`;
    case 'hold':
      return `모두 멈춰 두었다: ${r.who}${r.reason ? ` "${r.reason}"` : ''}. slot resume all 로 다시 돌린다`;
    case 'person':
      return '사람이 게임을 하고 있다. 5분 넘게 안 만지면 띄운다';
    case 'paused':
      return '멈춰 두었다. resume 으로 다시 줄에 세운다';
    case 'turn':
      return r.ahead > 0 ? `앞에 ${r.ahead}개가 있다` : '곧 차례다';
    case 'unknown':
      return '컴퓨터 상태를 아직 못 읽었다';
  }
}

export interface RunningView {
  id: string;
  who: string;
  title: string;
  games: string;
  state: 'granted' | 'starting' | 'running' | 'closing';
  minutes: number;
  elapsedMin: number;
  leftMin: number;
  /** 말한 시간을 넘기면 끄는 자리에서, 끄기까지 남은 시간. */
  closesInMin?: number;
  idleMin: number;
  editing: boolean;
  asked: boolean;
  external: boolean;
  /** 이 자리만 쓰는 포트의 처음과 끝. 직접 띄우는 자리에만 있다. */
  ports?: [number, number];
}

export interface WaitingView {
  id: string;
  who: string;
  title: string;
  games: string;
  rank: number;
  minutes: number;
  waitedMin: number;
  priority: SlotPriority;
  blocking: boolean;
  exclusive: boolean;
  why: string;
  startsInMin: number | null;
}

export interface SlotsView {
  at: number;
  computer: {
    vram: { name: string; usedGB: number; totalGB: number; gamesGB: number } | null;
    ram: { usedGB: number; totalGB: number; gamesGB: number };
    cpuPercent: number;
  } | null;
  running: RunningView[];
  waiting: WaitingView[];
  others: { pid: number; kind: 'test' | 'person' | 'server'; minutes: number }[];
  quiet: { who: string; reason: string; leftMin: number } | null;
  /** 모두 멈춘 사람과 까닭. */
  hold: { who: string; reason: string; sinceMin: number } | null;
  recent: { who: string; title: string; end: string; agoMin: number; ranMin: number }[];
}

const round1 = (mb: number): number => Math.round(mb / 102.4) / 10;

export function runningView(t: SlotTicket, now: number): RunningView {
  const began = t.startedAt || t.startingAt || t.grantedAt;
  const elapsed = Math.max(0, now - began);
  const end = began ? (t.until || began + t.minutes * MIN) : now + t.minutes * MIN;
  return {
    id: t.id,
    who: t.who,
    title: t.title,
    games: gamesText(t.clients, t.servers),
    state: t.state as RunningView['state'],
    minutes: t.minutes,
    elapsedMin: Math.floor(elapsed / MIN),
    leftMin: Math.ceil((end - now) / MIN),
    ...((t.limits.overtimeMs ?? null) !== null && t.state === 'running' ? { closesInMin: minutesLeft(end + t.limits.overtimeMs!, now) } : {}),
    idleMin: t.launch === 'daemon' && t.state === 'running' ? Math.floor(Math.max(0, now - t.usedAt) / MIN) : 0,
    editing: t.editingUntil > now,
    asked: t.askedAt > 0,
    external: t.launch === 'external',
    ...(t.ports ? { ports: [t.ports, t.ports + PORTS_EACH - 1] as [number, number] } : {}),
  };
}

export function slotsView(plan: SlotPlan, state: SlotStateFile, now: number): SlotsView {
  const s = state.sample;
  const games = s?.games ?? [];
  return {
    at: now,
    computer: s
      ? {
          vram: s.gpu
            ? {
                name: s.gpu.name,
                usedGB: round1(s.gpu.usedMB),
                totalGB: round1(s.gpu.totalMB),
                gamesGB: round1(games.reduce((n, g) => n + g.vramNowMB, 0)),
              }
            : null,
          ram: {
            usedGB: round1(s.ram.totalMB - s.ram.freeMB),
            totalGB: round1(s.ram.totalMB),
            gamesGB: round1(games.reduce((n, g) => n + g.ramMB, 0)),
          },
          cpuPercent: s.cpuPercent,
        }
      : null,
    running: state.tickets.filter(holdsSlot).sort((a, b) => a.grantedAt - b.grantedAt).map((t) => runningView(t, now)),
    waiting: plan.order.map((t, i) => {
      const w = plan.waits.get(t.id);
      return {
        id: t.id,
        who: t.who,
        title: t.title,
        games: gamesText(t.clients, t.servers),
        rank: i + 1,
        minutes: t.minutes,
        waitedMin: Math.floor((now - t.createdAt) / MIN),
        priority: t.priority,
        blocking: t.blocking,
        exclusive: t.exclusive,
        why: w ? reasonText(w.reason, state, now) : '곧 차례다',
        startsInMin: w?.at ? minutesLeft(w.at, now) : null,
      };
    }),
    others: state.others.map((o) => ({ pid: o.pid, kind: o.kind, minutes: Math.floor((now - o.start) / MIN) })),
    hold: state.hold ? { who: state.hold.who, reason: state.hold.reason, sinceMin: Math.floor((now - state.hold.at) / MIN) } : null,
    quiet: state.quiet && state.quiet.until > now
      ? { who: state.quiet.who, reason: state.quiet.reason, leftMin: minutesLeft(state.quiet.until, now) }
      : null,
    recent: state.tickets
      .filter((t) => t.state === 'ended')
      .sort((a, b) => b.endedAt - a.endedAt)
      .slice(0, 6)
      .map((t) => ({
        who: t.who,
        title: t.title,
        end: endText(t.endReason),
        agoMin: Math.floor((now - t.endedAt) / MIN),
        ranMin: t.startedAt ? Math.floor((t.endedAt - t.startedAt) / MIN) : 0,
      })),
  };
}

/** 자리의 주인에게 알릴 말. 알릴 것이 없으면 null. */
export function noticeFor(t: SlotTicket, plan: SlotPlan, now: number, graceMs: number): string | null {
  const waiting = plan.order.filter((w) => w.place !== 'paused').length;
  if (t.state === 'granted') return `차례가 왔다(${t.id}). ${minutesLeft(t.grantedAt + t.limits.claimMs, now)}분 안에 띄우지 않으면 다음 시험으로 넘어간다`;
  if (t.state !== 'running') return null;
  const end = promisedEnd(t);
  const extra = t.limits.overtimeMs ?? null;
  const idleAt = t.askedAt > 0 && t.launch === 'daemon' ? t.askedAt + graceMs : Infinity;
  // 노는 것과 시간이 지난 것이 겹치면 먼저 닥칠 쪽을 알린다. 미루는 방법이 서로 다르다.
  if (extra !== null && now >= end - MIN && end + extra <= idleAt) {
    return `말한 ${t.minutes}분이 ${now < end ? '곧 끝난다' : '지났다'}. ${minutesLeft(end + extra, now)}분 뒤에 게임을 끈다. 더 필요하면 arma_slot {"action":"extend","id":"${t.id}","minutes":5} 를 부른다`;
  }
  if (idleAt < Infinity) {
    return (
      `이 게임을 ${Math.floor((now - t.usedAt) / MIN)}분 동안 쓰지 않았다. 시험이 끝났으면 arma_kill 로 끈다. ` +
      `더 볼 것이 있으면 arma_slot {"action":"keep","id":"${t.id}","minutes":10} 을 부른다. 답이 없으면 ${minutesLeft(t.askedAt + graceMs, now)}분 뒤에 끈다`
    );
  }
  const over = Math.floor((now - end) / MIN);
  if (over >= 1 && waiting > 0) {
    return `말한 ${t.minutes}분에서 ${over}분이 지났고 ${waiting}개가 기다린다. 볼 것을 다 봤으면 arma_kill 로 끈다`;
  }
  return null;
}
