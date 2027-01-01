// policy.ts: 누구에게 언제 자리를 줄지 정한다. 상태와 시각만 받는 순수 함수다.
//
// 차례: 급한 정도, 남의 일을 막고 있는지, 기다린 시간, 걸리는 시간으로 점수를 매긴다. 사람이 앞뒤로 옮긴 것이 먼저다.
// 자리: 떠 있는 게임과 새 게임이 쓸 양을 더해 그래픽 메모리, 램, 커밋, CPU 안에 들어가면 준다.
// 사이에 넣기: 맨 앞이 자원을 기다리는 동안, 맨 앞의 시작을 늦추지 않는 짧은 시험만 먼저 넣는다.
//   늦추는지는 도는 시험의 끝나는 때로 셈한다. 그 때가 어긋나 맨 앞이 오래 기다리면(drainMs) 더 넣지 않는다.
// 비어 있는 컴퓨터에서는 어림한 양이 커도 하나는 띄운다. 그래야 줄이 멈추지 않는다.

import { LEARN_MIN_MS, addUsage, maxUsage } from './learn.js';
import {
  ZERO_USAGE,
  holdsSlot,
  promisedEnd,
  sameProcess,
  type GameRole,
  type Sample,
  type SlotPriority,
  type SlotStateFile,
  type SlotTicket,
  type Usage,
} from './types.js';

const MIN = 60_000;

/** 한 게임이 다 뜨는 데 걸린다고 보는 시간. 차례 어림에만 쓴다. */
export const STARTUP_MS = 90_000;
/** 맨 앞이 이만큼 기다렸으면 사이에 넣기를 멈춘다. */
export const DRAIN_MS = 15 * MIN;
/** 사람이 하는 게임을 이만큼 안 만졌으면 쉬는 것으로 본다. */
export const PERSON_REST_MS = 5 * MIN;
/** 자리 없이 떠 있는 시험 게임이 끝난다고 보는 시간. */
const OTHER_MS = 15 * MIN;
const COMMIT_RESERVE_MB = 4096;
const CORE_SHARE = 0.85;
const HORIZON_MS = 12 * 60 * MIN;

const BASE_SCORE: Record<SlotPriority, number> = { urgent: 200, high: 60, normal: 30, low: 0 };

/** 지금 자원을 쥔 것 하나. */
export interface Run {
  id: string;
  kind: 'slot' | 'test' | 'person' | 'server';
  usage: Usage;
  games: number;
  /** 본게임과 전용 서버를 뺀 시험 클라이언트 수. */
  clients: number;
  playing?: boolean;
  endAt: number;
  exclusive: boolean;
  /** 자리 없이 뜬 게임의 pid. */
  pid?: number;
  /** 자리의 게임마다 지금 쓰는 양. */
  parts?: { pid: number; role: GameRole; usage: Usage }[];
}

/** 모든 Arma 가 함께 쓸 수 있는 양. */
export interface Room {
  vram: number | null;
  ram: number;
  commit: number;
  cores: number;
  /** 게임이 하나도 없을 때의 남은 램과, 그때 하나라도 띄우는 데 있어야 하는 램. */
  emptyRam: number;
  floorRam: number;
}

export type Shortage =
  | { kind: 'vram' | 'ram' | 'commit' | 'cores'; need: number; left: number }
  | { kind: 'count'; max: number }
  | { kind: 'person' }
  | { kind: 'playingLimit'; max: number; used: number; requested: number }
  | { kind: 'alone' }
  | { kind: 'measuring'; id: string }
  | { kind: 'floor'; left: number; need: number };

export type WaitReason =
  | Shortage
  | { kind: 'turn'; ahead: number }
  | { kind: 'starting'; id: string }
  | { kind: 'quiet'; until: number; who: string; reason: string }
  | { kind: 'hold'; who: string; reason: string }
  | { kind: 'paused' }
  | { kind: 'unknown' };

export function roomOf(sample: Sample): Room {
  const sum = (pick: (g: Sample['games'][number]) => number): number => sample.games.reduce((n, g) => n + pick(g), 0);
  const { totalMB, freeMB, commitFreeMB } = sample.ram;
  const reserve = Math.min(10_240, Math.max(3072, totalMB * 0.1));
  const emptyRam = freeMB + sum((g) => g.ramMB);
  return {
    vram: sample.gpu ? sample.gpu.totalMB : null,
    ram: emptyRam - reserve,
    commit: commitFreeMB + sum((g) => g.commitMB) - COMMIT_RESERVE_MB,
    cores: Math.max(1, sample.cpuCount * CORE_SHARE),
    emptyRam,
    floorRam: Math.min(4096, totalMB * 0.15),
  };
}

/** 게임이 아닌 것(바탕 화면, 브라우저)이 쓰는 그래픽 메모리. */
export function otherVram(sample: Sample): number {
  if (!sample.gpu) return 0;
  return Math.max(0, sample.gpu.usedMB - sample.games.reduce((n, g) => n + g.vramNowMB, 0));
}

/** 지금 자원을 쥔 것들. 아직 안 뜬 자리도 어림한 만큼 센다. */
export function runsOf(state: SlotStateFile, now: number): Run[] {
  const live = new Map((state.sample?.games ?? []).map((g) => [g.pid, g]));
  const runs: Run[] = [];
  for (const t of state.tickets) {
    if (!holdsSlot(t)) continue;
    // 다시 띄우는 중이면 앞 자리의 게임은 곧 꺼진다. 둘을 함께 세지 않는다.
    if (state.tickets.some((n) => n.replaces.includes(t.id) && (n.state === 'granted' || n.state === 'starting'))) continue;
    let used = ZERO_USAGE;
    let loaded = t.state === 'running';
    let peak = ZERO_USAGE;
    const parts: NonNullable<Run['parts']> = [];
    for (const g of t.games) {
      const s = live.get(g.pid);
      if (!s || !sameProcess(g, s)) continue;
      const missingVram = s.role === 'client' && state.sample?.gpu && s.vramMB <= 0;
      if (s.start <= 0 || now - s.start < LEARN_MIN_MS || s.ramMB <= 0 || s.commitMB <= 0 || missingVram) loaded = false;
      const usage = { vram: s.vramMB, ram: s.ramMB, commit: s.commitMB, cores: 0 };
      parts.push({ pid: g.pid, role: g.role, usage });
      used = addUsage(used, usage);
      peak = addUsage(peak, maxUsage(g.peak, usage));
    }
    // 전부 뜬 뒤에는 다른 미션에서 배운 큰 값 대신 이번 실행의 최대 메모리를 쓴다.
    const complete = parts.length === t.clients + t.servers && parts.filter((p) => p.role === 'client').length === t.clients;
    const end = t.startedAt || t.until ? promisedEnd(t) : now + STARTUP_MS + t.minutes * MIN;
    runs.push({
      id: t.id,
      kind: 'slot',
      usage: loaded && complete ? { ...peak, cores: t.estimate.cores } : maxUsage(used, t.estimate),
      games: t.clients + t.servers,
      clients: t.clients,
      endAt: Math.max(end, now + MIN),
      exclusive: t.exclusive,
      parts,
    });
  }
  for (const o of state.others) {
    runs.push({
      id: `${o.pid}:${o.start}`,
      kind: o.kind,
      usage: o.usage,
      games: 1,
      clients: o.kind === 'test' && o.role === 'client' ? 1 : 0,
      playing: o.kind === 'person' && state.personAt > 0 && now - state.personAt < PERSON_REST_MS,
      endAt: o.kind === 'test' ? Math.max(o.seenAt + OTHER_MS, now + 3 * MIN) : now + HORIZON_MS,
      exclusive: false,
      pid: o.pid,
    });
  }
  return runs;
}

/** 이 자리가 띄우면서 끄는 게임(같은 스택의 앞 게임)을 뺀 목록. */
function rivals(t: SlotTicket, runs: readonly Run[]): Run[] {
  return runs
    .filter((r) => r.id !== t.id && !t.replaces.includes(r.id) && !(r.pid && t.kills.includes(r.pid)))
    .map((r) => {
      // 서버는 두고 클라만 다시 띄우는 것처럼 앞 자리의 일부만 끄기도 한다. 꺼질 것만 뺀다.
      const closing = (r.parts ?? []).filter((p) => t.kills.includes(p.pid));
      if (closing.length === 0) return r;
      const usage = maxUsage(closing.reduce((u, p) => addUsage(u, p.usage, -1), r.usage), ZERO_USAGE);
      const clients = Math.max(0, r.clients - closing.filter((p) => p.role === 'client').length);
      return { ...r, usage, clients, games: Math.max(0, r.games - closing.length) };
    });
}

/** 본게임을 하는 동안에만 적용할 제한. 함께 띄우는 서버도 자원 계산에는 들어간다. */
function playingLimit(t: SlotTicket, runs: readonly Run[]): Shortage | null {
  if (!t.limits.waitWhilePlaying || t.swap || t.priority === 'urgent' || !runs.some((r) => r.playing)) return null;
  const max = t.limits.maxClientsWhilePlaying ?? 0;
  if (max === 0) return { kind: 'person' };
  if (!t.clients) return null;
  const used = runs.reduce((n, r) => n + r.clients, 0);
  return used + t.clients > max ? { kind: 'playingLimit', max, used, requested: t.clients } : null;
}

/** 이 자리를 지금 띄우면 모자란 것. 들어가면 null. */
export function shortage(t: SlotTicket, all: readonly Run[], room: Room, otherVramMB: number): Shortage | null {
  const { limits } = t;
  const runs = rivals(t, all);
  const measuring = runs.find((r) => r.exclusive);
  if (measuring) return { kind: 'measuring', id: measuring.id };
  const limit = playingLimit(t, runs);
  if (limit) return limit;
  if (t.exclusive && runs.some((r) => r.kind === 'slot' || r.kind === 'test')) return { kind: 'alone' };
  const games = runs.reduce((n, r) => n + r.games, 0);
  if (limits.maxGames > 0 && games + t.clients + t.servers > limits.maxGames) return { kind: 'count', max: limits.maxGames };
  // 비어 있으면 어림한 양을 보지 않는다. 램이 바닥났을 때만 멈춘다.
  if (runs.length === 0) {
    return room.emptyRam < room.floorRam ? { kind: 'floor', left: room.emptyRam, need: room.floorRam } : null;
  }
  const used = runs.reduce((u, r) => addUsage(u, r.usage), ZERO_USAGE);
  const vramRoom = room.vram === null ? null : room.vram * limits.vramOvercommit - otherVramMB;
  const checks: ['vram' | 'ram' | 'commit' | 'cores', number | null][] = [
    ['vram', vramRoom],
    ['ram', room.ram],
    ['commit', room.commit],
    ['cores', room.cores],
  ];
  for (const [kind, total] of checks) {
    if (total === null || t.estimate[kind] <= 0) continue;
    const left = total - used[kind];
    if (t.estimate[kind] > left) return { kind, need: t.estimate[kind], left: Math.max(0, left) };
  }
  return null;
}

export function score(t: SlotTicket, now: number): number {
  const waited = Math.max(0, now - t.waitingSince) / MIN;
  return BASE_SCORE[t.priority] + (t.blocking ? 15 : 0) + waited - Math.min(t.minutes, 30) / 3 - t.missed * 1000;
}

/** 기다리는 자리들. 앞이 먼저다. 멈춘 것은 맨 뒤에 둔다. */
export function waitingOrder(tickets: readonly SlotTicket[], now: number): SlotTicket[] {
  const group = (t: SlotTicket): number => (t.place === 'paused' ? 3 : t.swap ? -1 : t.place === 'front' ? 0 : t.place === 'back' ? 2 : 1);
  return tickets
    .filter((t) => t.state === 'waiting')
    .sort((a, b) => {
      if (group(a) !== group(b)) return group(a) - group(b);
      if (a.place === 'front') return b.placedAt - a.placedAt;
      if (a.place === 'back') return a.placedAt - b.placedAt;
      return score(b, now) - score(a, now) || a.createdAt - b.createdAt || a.id.localeCompare(b.id);
    });
}

interface Scene {
  room: Room;
  otherVram: number;
}

/** runs 가 차례로 끝날 때 t 가 처음 들어가는 때. */
function earliest(t: SlotTicket, runs: readonly Run[], scene: Scene, now: number): number {
  if (!shortage(t, runs, scene.room, scene.otherVram)) return now;
  const left = [...runs].sort((a, b) => a.endAt - b.endAt);
  while (left.length > 0) {
    const ended = left.shift()!;
    if (!shortage(t, left, scene.room, scene.otherVram)) return ended.endAt;
  }
  return now + HORIZON_MS;
}

function runFor(t: SlotTicket, now: number): Run {
  return {
    id: t.id,
    kind: 'slot',
    usage: t.estimate,
    games: t.clients + t.servers,
    clients: t.clients,
    // 앞 자리의 끝나는 때를 이어받았으면 그때까지만 쓴다.
    endAt: t.until > now ? t.until : now + STARTUP_MS + t.minutes * MIN,
    exclusive: t.exclusive,
  };
}

/** 지금 띄울 하나를 고른다. 없으면 null. */
function pick(
  order: readonly SlotTicket[],
  runs: readonly Run[],
  scene: Scene,
  now: number,
  drain: boolean,
): { ticket: SlotTicket; between: boolean } | null {
  // 본게임을 그만둬야 들어가는 큰 요청이 오래 기다려도 작은 시험까지 막지 않는다.
  const people = runs.filter((r) => r.kind === 'person');
  const eligible = people.length ? order.filter((t) => !shortage(t, people, scene.room, scene.otherVram)) : order;
  const head = eligible[0];
  if (!head) return null;
  if (!shortage(head, runs, scene.room, scene.otherVram)) return { ticket: head, between: false };
  if (drain && head === order[0]) return null;
  const start = earliest(head, runs, scene, now);
  for (const t of eligible.slice(1)) {
    // 약속한 시간을 넘겨 다시 띄우는 것은 사이에 넣지 않는다. 그 게임이 끝나야 맨 앞이 들어갈 수 있다.
    if (t.exclusive || t.replaces.length > 0 || shortage(t, runs, scene.room, scene.otherVram)) continue;
    const mine = runFor(t, now);
    // 맨 앞이 시작할 때까지 끝나거나, 그때 함께 떠 있어도 맨 앞이 들어가면 늦추지 않는다.
    if (mine.endAt <= start || earliest(head, [...runs, mine], scene, now) <= start) return { ticket: t, between: true };
  }
  return null;
}

export interface SlotPlan {
  order: SlotTicket[];
  grant: { ticket: SlotTicket; between: boolean } | null;
  /** 기다리는 자리마다의 까닭과 어림한 시작 시각. */
  waits: Map<string, { reason: WaitReason; at: number | null }>;
}

/** 새 게임을 아예 안 띄울 까닭. t 마다 다르다. */
function closedFor(t: SlotTicket, state: SlotStateFile, now: number): WaitReason | null {
  if (state.hold) return { kind: 'hold', who: state.hold.who, reason: state.hold.reason };
  const starting = state.tickets.find((o) => o.id !== t.id && !t.replaces.includes(o.id) && (o.state === 'starting' || o.state === 'granted' || o.state === 'closing'));
  if (starting) return { kind: 'starting', id: starting.id };
  if (state.quiet && state.quiet.until > now) return { kind: 'quiet', ...state.quiet };
  return null;
}

/** 상태를 보고 지금 줄 자리 하나와, 나머지가 기다리는 까닭을 정한다. 상태를 고치지 않는다. */
export function plan(state: SlotStateFile, now: number): SlotPlan {
  const order = waitingOrder(state.tickets, now);
  const ready = order.filter((t) => t.place !== 'paused');
  const waits: SlotPlan['waits'] = new Map();
  for (const t of order) if (t.place === 'paused') waits.set(t.id, { reason: { kind: 'paused' }, at: null });
  if (!state.sample) {
    for (const t of ready) waits.set(t.id, { reason: { kind: 'unknown' }, at: null });
    return { order, grant: null, waits };
  }
  const scene: Scene = { room: roomOf(state.sample), otherVram: otherVram(state.sample) };
  const runs = runsOf(state, now);

  const open = ready.filter((t) => closedFor(t, state, now) === null);
  const head = open[0];
  const grant = pick(open, runs, scene, now, head !== undefined && head.headSince > 0 && now - head.headSince > DRAIN_MS);

  // 모두 멈췄으면 언제 풀지 모른다. 시작 시각을 말하지 않는다.
  const starts = state.hold ? new Map<string, number>() : simulate(ready, runs, scene, state, now);
  ready.forEach((t, i) => {
    if (t.id === grant?.ticket.id) return;
    const reason: WaitReason =
      closedFor(t, state, now) ??
      shortage(t, runs, scene.room, scene.otherVram) ?? { kind: 'turn', ahead: i };
    waits.set(t.id, { reason, at: starts.get(t.id) ?? null });
  });
  return { order, grant, waits };
}

/** 지금 규칙대로 끝까지 돌려 본 시작 시각. 사람이 게임을 언제 그만둘지는 모르므로 셈에 안 넣는다. */
function simulate(ready: readonly SlotTicket[], now0: readonly Run[], scene: Scene, state: SlotStateFile, start: number): Map<string, number> {
  const out = new Map<string, number>();
  let waiting = [...ready];
  let runs = [...now0];
  let now = Math.max(start, state.quiet?.until ?? 0);
  if (state.tickets.some((t) => t.state === 'starting' || t.state === 'granted')) now += STARTUP_MS / 2;
  for (let i = 0; i < 400 && waiting.length > 0 && now < start + HORIZON_MS; i++) {
    runs = runs.filter((r) => r.endAt > now);
    const next = pick(waiting, runs, scene, now, false);
    if (next) {
      out.set(next.ticket.id, now);
      waiting = waiting.filter((t) => t.id !== next.ticket.id);
      runs = [...runs.filter((r) => !next.ticket.replaces.includes(r.id)), runFor(next.ticket, now)];
      now += STARTUP_MS;
      continue;
    }
    const ends = runs.map((r) => r.endAt).filter((t) => t > now);
    if (ends.length === 0) break;
    now = Math.min(...ends);
  }
  return out;
}
