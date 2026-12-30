// reconcile.ts: 방금 읽은 컴퓨터 상태에 자리들을 맞춘다. 상태를 그 자리에서 고치는 함수들이다.
//
// 게임을 자리에 묶는 규칙
//   데몬이 띄운 자리: 데몬이 띄우자마자 적은 pid 다. 적은 pid 가 없으면 -profiles 가 그 스택 폴더 아래이고
//   자리를 받은 뒤에 뜬 게임을 묶되, 같은 폴더를 쓰는 자리가 다른 데몬에도 있으면 묶지 않는다.
//   직접 띄우는 자리: 차례를 받은 뒤 새로 뜬, 다른 자리의 것이 아닌 시험 게임이다. 한 번에 하나씩만 띄우므로 섞이지 않는다.
// 관제가 끌 수 있는 것은 ours 가 true 인 게임뿐이다. 데몬이 적은 pid 이면서 스택 폴더의 프로필로 뜬 게임과,
// 직접 띄우는 자리에 헷갈릴 것 없이 묶인 게임이다. 뒤의 것은 시간을 지키기로 한 자리에서만 끈다(control.ts 의 killable).
// 폴더만 보고 묶은 게임은 자원을 세는 데만 쓴다.

import path from 'node:path';
import { splitCommandLine } from '../cmdline.js';
import { profilesArg } from '../stack/processIndex.js';
import { estimateOne, learn, maxUsage, modNames } from './learn.js';
import {
  holdsSlot,
  isLaunchOf,
  isLive,
  sameProcess,
  type OtherGame,
  type Sample,
  type SampledGame,
  type SlotGame,
  type SlotStateFile,
  type SlotTicket,
  type Usage,
} from './types.js';

const MIN = 60_000;
/** 자리를 받기 바로 앞에 뜬 게임까지 그 자리의 것으로 본다. 시계와 프로세스 시작 시각의 차이를 받아 준다. */
const START_SLACK_MS = 3000;
/** 게임이 모두 사라진 뒤 자리를 비우기까지. 다시 띄우는 사이의 틈을 받아 준다. */
export const GONE_MS = 20_000;
/** 마지막 게임이 뜨고 이만큼 지나면 로딩이 끝난 것으로 본다. */
const SETTLE_MS = 60_000;
/** 말한 수보다 적게 떴을 때 더 뜨기를 기다리는 시간. */
const SETTLE_SHORT_MS = 4 * MIN;
/** 다 떴다는데 게임이 한 번도 안 보이면 이만큼 뒤에 비운다. 첫 읽기 전에 죽은 게임이다. */
const EMPTY_MS = 60_000;
/** 거두기가 이보다 오래 걸리면 거두던 쪽이 실패한 것이다. */
const CLOSING_MAX_MS = MIN;
/** 띄우는 중인 채로 주인 데몬이 죽었을 때 기다리는 시간. */
const ORPHAN_MS = 60_000;
/** 띄우는 중이 이보다 길면 잊은 것으로 본다. 가장 긴 띄우기(23분)보다 길다. */
const STARTING_MAX_MS = 30 * MIN;
/** 아무 소식이 없는 기다림을 지우기까지. */
export const FORGOTTEN_MS = 60 * MIN;
export const MAX_MISSED = 3;
/** 이보다 짧게 뜬 게임에서는 쓰는 양을 배우지 않는다. 덜 뜬 값이다. */
const LEARN_MIN_MS = 150_000;
const KEEP_ENDED = 30;

/** 거두기를 그만두고 도는 자리로 되돌린다. */
export function reopen(t: SlotTicket, now: number): void {
  t.state = 'running';
  t.closingAt = 0;
  t.killing = false;
  t.askedAt = 0;
  t.usedAt = now;
}

/** 자리를 끝내고, 게임들이 쓴 양을 배운다. */
export function endTicket(state: SlotStateFile, t: SlotTicket, reason: string, now: number): void {
  if (t.state === 'ended') return;
  for (const g of t.games) state.learned = learnFrom(state, t, g, now);
  t.state = 'ended';
  t.endReason = reason;
  t.endedAt = now;
  t.askedAt = 0;
}

function under(child: string, parent: string): boolean {
  // 상대 경로는 게임의 작업 폴더에서 풀린다. 여기서는 알 수 없으므로 어디의 것도 아니다.
  if (!parent || !path.win32.isAbsolute(child)) return false;
  const c = path.win32.resolve(child).toLowerCase();
  const p = path.win32.resolve(parent).replace(/\\+$/, '').toLowerCase();
  return c === p || c.startsWith(p + '\\');
}

export function underAny(child: string, parents: readonly string[]): boolean {
  return parents.some((p) => under(child, p));
}

function modsOf(commandLine: string): string[] {
  for (const arg of splitCommandLine(commandLine)) {
    const m = /^-mod=(.*)$/i.exec(arg);
    if (m) return modNames(m[1]!.split(';'));
  }
  return [];
}

function usageOf(g: SampledGame, cores: number): Usage {
  return { vram: g.vramMB, ram: g.ramMB, commit: g.commitMB, cores };
}

export function markRunning(t: SlotTicket, now: number): void {
  t.state = 'running';
  t.startedAt = now;
  t.usedAt = now;
  t.settle = false;
}

/** 띄울 것이 다 뜨고 마지막 것이 잠시 지났는가. 덜 뜬 채로 오래 있으면 그만 기다린다. */
function settled(t: SlotTicket, now: number): boolean {
  const youngest = Math.max(...t.games.map((g) => g.start));
  return now - youngest >= (t.games.length >= t.clients + t.servers ? SETTLE_MS : SETTLE_SHORT_MS);
}

function bind(t: SlotTicket, g: SampledGame, ours: boolean): void {
  t.games.push({ pid: g.pid, start: g.start, role: g.role, ours, peak: usageOf(g, 0), firstCpuMs: g.cpuMs });
  t.mods ??= modsOf(g.commandLine);
}

/**
 * sample 을 상태에 얹는다. tempRoots 는 직접 띄운 시험 게임의 -profiles 가 놓이는 폴더들(임시 폴더)이다.
 * 명령줄은 여기서만 쓰고 파일에 남기지 않는다. 비밀번호가 들어 있을 수 있다.
 */
export function applySample(state: SlotStateFile, sample: Sample, tempRoots: readonly string[]): void {
  const now = sample.at;
  const live = state.tickets.filter(isLive);
  const alive = (g: { pid: number; start: number }): SampledGame | undefined => sample.games.find((s) => sameProcess(s, g));

  // 떠 있는 게임을 자리에 묶는다.
  for (const g of sample.games) {
    const profiles = profilesArg(g.commandLine) ?? '';
    const wrote = (t: SlotTicket): boolean => t.launched.some((l) => isLaunchOf(l, g));
    const writer = live.find((t) => holdsSlot(t) && wrote(t));
    const holder = live.find((t) => t.games.some((b) => sameProcess(b, g)));
    if (writer) {
      // 데몬이 적기 전에 다른 데몬이 먼저 읽어 폴더만 보고 묶었을 수 있다. 적은 쪽이 옳다.
      if (holder && holder !== writer) holder.games = holder.games.filter((b) => !sameProcess(b, g));
      const ours = profiles !== '' && underAny(profiles, writer.owner.roots);
      const bound = writer.games.find((b) => sameProcess(b, g));
      if (bound) bound.ours = ours;
      else bind(writer, g, ours);
      continue;
    }
    if (holder || !profiles) continue;
    const near = live.filter(
      (t) =>
        t.launch === 'daemon' &&
        (t.state === 'starting' || t.state === 'running') &&
        underAny(profiles, t.owner.roots.slice(0, 1)) &&
        g.start >= t.startingAt - START_SLACK_MS,
    );
    if (near.length > 0 && near.every((t) => t.owner.pipe === near[0]!.owner.pipe)) bind(near.at(-1)!, g, false);
  }
  const stackRoots = state.daemons.map((d) => d.stacksRoot);
  const isTest = (profiles: string): boolean => profiles !== '' && (underAny(profiles, tempRoots) || underAny(profiles, stackRoots));
  for (const t of live) {
    if (t.launch !== 'external' || (t.state !== 'granted' && t.state !== 'starting')) continue;
    // 차례를 받은 뒤에 뜬 것만 본다. 바로 앞에 뜬 것과 차례가 지난 뒤에 뜬 것은 남의 것이다.
    // 데몬이 띄웠다고 적은 것도 뺀다. 쓸 프로필 폴더를 말한 자리면 그 폴더의 것만 본다.
    const last = t.state === 'granted' ? t.grantedAt + t.limits.claimMs : Infinity;
    const fresh = sample.games
      .filter((g) => g.start > t.grantedAt && g.start <= last && !state.launches.some((l) => isLaunchOf(l, g)))
      .filter((g) => !live.some((o) => o.games.some((b) => sameProcess(b, g))))
      .filter((g) => {
        const profiles = profilesArg(g.commandLine) ?? '';
        if (!isTest(profiles) || live.some((o) => o.launch === 'daemon' && underAny(profiles, o.owner.roots))) return false;
        return t.owner.roots.length === 0 || underAny(profiles, t.owner.roots);
      })
      .sort((a, b) => a.start - b.start);
    const roles = (['client', 'server'] as const).map((role) => {
      const some = fresh.filter((g) => g.role === role);
      const room = Math.max(0, (role === 'client' ? t.clients : t.servers) - t.games.filter((b) => b.role === role).length);
      return { some, room };
    });
    // 말한 수보다 많이 떴으면 어느 것이 이 자리의 것인지 모른다. 앞서 묶은 것까지, 자원은 세지만 끌 수 있는 것으로 보지 않는다.
    if (roles.some(({ some, room }) => some.length > room)) t.mixed = true;
    for (const { some, room } of roles) for (const g of some.slice(0, room)) bind(t, g, true);
    if (t.mixed) for (const g of t.games) g.ours = false;
    if (t.state === 'granted' && t.games.length > 0) {
      t.state = 'starting';
      t.startingAt = now;
      t.settle = true;
    }
  }

  // 자리마다 쓴 양을 적고, 게임이 사라졌으면 비운다.
  for (const t of live) {
    let anyAlive = false;
    for (const b of t.games) {
      const s = alive(b);
      if (!s) continue;
      anyAlive = true;
      if (b.start === 0) b.start = s.start;
      const lived = now - b.start;
      const cores = lived > MIN ? (s.cpuMs - b.firstCpuMs) / lived : 0;
      b.peak = maxUsage(b.peak, usageOf(s, 0));
      b.peak.cores = Math.round(Math.max(0, cores) * 10) / 10;
    }
    t.goneAt = anyAlive || t.games.length === 0 ? 0 : t.goneAt || now;
    const ownerDead = !sample.alive.some((p) => sameProcess(p, t.owner));
    if (t.state === 'starting' && t.settle && anyAlive && settled(t, now)) markRunning(t, now);
    if (t.state === 'running' && t.goneAt > 0 && now - t.goneAt >= GONE_MS) endTicket(state, t, 'closed', now);
    else if (t.state === 'closing' && !anyAlive) endTicket(state, t, 'idle', now);
    else if (t.state === 'running' && t.games.length === 0 && now - t.startedAt > EMPTY_MS) endTicket(state, t, 'closed', now);
    else if (t.state === 'closing' && (ownerDead || now - t.closingAt > CLOSING_MAX_MS)) reopen(t, now);
    else if (t.state === 'starting' && t.settle && t.games.length === 0 && now - t.startingAt > EMPTY_MS * 1.5) endTicket(state, t, 'closed', now);
    else if (t.state === 'starting' && t.settle && t.goneAt > 0 && now - t.goneAt >= GONE_MS) endTicket(state, t, 'closed', now);
    else if (t.state === 'starting' && !(t.launch === 'external' && anyAlive) && (now - t.startingAt > STARTING_MAX_MS || (ownerDead && now - t.startingAt > ORPHAN_MS))) {
      if (anyAlive) markRunning(t, now);
      else endTicket(state, t, 'owner-gone', now);
    } else if (t.state === 'granted' && now - t.grantedAt > t.limits.claimMs) missTurn(state, t, now);
    else if (t.state === 'waiting' && !state.hold && now - t.polledAt > FORGOTTEN_MS) endTicket(state, t, 'forgotten', now);
  }

  // 자리 없이 떠 있는 게임. 명령줄을 못 읽은 게임은 사람의 것으로 본다.
  const others: OtherGame[] = [];
  let person = false;
  for (const g of sample.games) {
    if (state.tickets.some((t) => holdsSlot(t) && t.games.some((b) => sameProcess(b, g)))) continue;
    const profiles = profilesArg(g.commandLine) ?? '';
    const had = state.others.find((o) => sameProcess(o, g));
    const kind: OtherGame['kind'] = had?.kind ?? (isTest(profiles) ? 'test' : g.role === 'server' ? 'server' : 'person');
    const expected = estimateOne(state.learned, g.commandLine ? modsOf(g.commandLine) : null, g.role);
    // 다 뜰 시간이 지났으면 어림보다 실제로 쓰는 양을 믿는다.
    const loaded = now - g.start > LEARN_MIN_MS && (g.vramMB > 0 || g.role === 'server' || !sample.gpu);
    const usage = loaded ? usageOf(g, expected.cores) : maxUsage(usageOf(g, 0), expected);
    others.push({ pid: g.pid, start: g.start, kind, role: g.role, profiles, seenAt: had?.seenAt ?? now, usage });
    if (kind !== 'person') continue;
    person = true;
    if (!had || (sample.foregroundPid === g.pid && sample.inputIdleMs < MIN)) state.personAt = now;
  }
  if (!person) state.personAt = 0;
  state.others = others;

  // 떠 있는 것과, 읽은 뒤에 띄운 것만 남긴다.
  state.launches = state.launches.filter((l) => l.at >= now - START_SLACK_MS || sample.games.some((g) => isLaunchOf(l, g)));
  state.daemons = state.daemons.filter((d) => now - d.at < 30_000 || sample.alive.some((p) => sameProcess(p, d)));
  state.sample = { ...sample, games: sample.games.map((g) => ({ ...g, commandLine: '' })) };
  const ended = state.tickets.filter((t) => t.state === 'ended').sort((a, b) => b.endedAt - a.endedAt).slice(0, KEEP_ENDED);
  state.tickets = [...state.tickets.filter(isLive), ...ended];
}

function learnFrom(state: SlotStateFile, t: SlotTicket, g: SlotGame, now: number): SlotStateFile['learned'] {
  const lived = (t.goneAt || now) - g.start;
  if (g.start === 0 || lived < LEARN_MIN_MS || g.peak.ram <= 0) return state.learned;
  // 카운터를 못 읽은 게임에서 0 을 배우면 그래픽 메모리를 안 쓰는 것으로 어림한다.
  if (g.role === 'client' && state.sample?.gpu && g.peak.vram <= 0) return state.learned;
  return learn(state.learned, t.mods ?? [], g.role, g.peak, now);
}

/** 차례를 받고도 안 띄웠다. 다음 사람에게 넘기고 줄의 뒤에 둔다. 세 번이면 뺀다. */
export function missTurn(state: SlotStateFile, t: SlotTicket, now: number): void {
  t.missed += 1;
  if (t.missed >= MAX_MISSED) {
    endTicket(state, t, 'no-show', now);
    return;
  }
  t.state = 'waiting';
  t.swap = false;
  t.grantedAt = 0;
  t.waitingSince = now;
  t.headSince = 0;
  if (t.place === 'front') t.place = null;
}

