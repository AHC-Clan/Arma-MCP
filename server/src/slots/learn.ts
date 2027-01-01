// learn.ts: 모드 묶음마다 게임 하나가 쓰는 양을 배우고, 다음에 띄울 게임이 쓸 양을 어림한다.
//
// 모드 묶음은 폴더 이름들로 가린다. 시험용으로 경로만 바꾼 묶음도 이름이 비슷하면 같은 값을 쓴다.
// 처음 보는 묶음은 배운 것 가운데 가장 비슷한 것, 그것도 없으면 기본값을 쓴다.

import path from 'node:path';
import { TEST_MOD_DIR_NAME } from '../stack/stackContext.js';
import { ZERO_USAGE, type GameRole, type LearnedUsage, type Usage } from './types.js';

/** 이보다 짧게 뜬 게임은 아직 로딩 중일 수 있다. */
export const LEARN_MIN_MS = 150_000;

/** 배운 것이 없을 때의 값. 모드가 없는 게임과 모드를 실은 게임, 전용 서버다. */
const DEFAULTS: Record<'plain' | 'modded' | 'server', Usage> = {
  plain: { vram: 3000, ram: 5000, commit: 6500, cores: 2.5 },
  modded: { vram: 5500, ram: 10_000, commit: 13_000, cores: 3 },
  server: { vram: 0, ram: 4000, commit: 5000, cores: 1.5 },
};
const SIMILAR = 0.5;
const KEEP = 40;
/** 앞서 배운 것보다 적게 썼으면 이만큼만 내린다. 짧게 뜬 게임 하나가 값을 확 낮추지 않게 한다. */
const FALL = 0.2;

/** 모드 경로들을 견줄 이름으로 바꾼다. 데몬이 만든 시험 애드온 폴더는 뺀다. */
export function modNames(mods: readonly string[]): string[] {
  const names = mods
    .map((m) => path.win32.basename(m.trim().replace(/[\\/]+$/, '')).toLowerCase())
    .filter((n) => n && n !== TEST_MOD_DIR_NAME.toLowerCase());
  return [...new Set(names)].sort();
}

function similarity(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 && b.length === 0) return 1;
  const other = new Set(b);
  const both = a.filter((n) => other.has(n)).length;
  return both / (a.length + b.length - both);
}

function closest(learned: readonly LearnedUsage[], mods: readonly string[], role: GameRole): Usage | null {
  let best: { usage: Usage; score: number } | null = null;
  for (const l of learned) {
    const usage = l[role];
    if (!usage) continue;
    const score = similarity(l.mods, mods);
    if (score >= SIMILAR && (!best || score > best.score)) best = { usage, score };
  }
  return best?.usage ?? null;
}

function latest(learned: readonly LearnedUsage[], role: GameRole): Usage | null {
  return learned.filter((l) => l[role]).sort((a, b) => b.at - a.at)[0]?.[role] ?? null;
}

/** 이 모드 묶음의 게임 하나가 쓸 양. mods 가 null 이면 무엇을 실을지 모르는 것이라 가장 최근에 배운 값을 쓴다. */
export function estimateOne(learned: readonly LearnedUsage[], mods: readonly string[] | null, role: GameRole): Usage {
  const { vram, ram, commit, cores } =
    (mods === null ? latest(learned, role) : closest(learned, mods, role)) ??
    (role === 'server' ? DEFAULTS.server : mods?.length === 0 ? DEFAULTS.plain : DEFAULTS.modded);
  return { vram, ram, commit, cores };
}

export function addUsage(a: Usage, b: Usage, times = 1): Usage {
  return {
    vram: a.vram + b.vram * times,
    ram: a.ram + b.ram * times,
    commit: a.commit + b.commit * times,
    cores: a.cores + b.cores * times,
  };
}

export function maxUsage(a: Usage, b: Usage): Usage {
  return {
    vram: Math.max(a.vram, b.vram),
    ram: Math.max(a.ram, b.ram),
    commit: Math.max(a.commit, b.commit),
    cores: Math.max(a.cores, b.cores),
  };
}

/** 자리 하나가 쓸 양. */
export function estimate(
  learned: readonly LearnedUsage[],
  mods: readonly string[] | null,
  clients: number,
  servers: number,
): Usage {
  const withClients = addUsage(ZERO_USAGE, estimateOne(learned, mods, 'client'), clients);
  return addUsage(withClients, estimateOne(learned, mods, 'server'), servers);
}

/** 다 돌고 난 게임 하나의 최댓값을 배운다. 늘면 바로 올리고 줄면 천천히 내린다. */
export function learn(
  learned: readonly LearnedUsage[],
  mods: readonly string[],
  role: GameRole,
  peak: Usage,
  now: number,
): LearnedUsage[] {
  const key = mods.join('|');
  const rest = learned.filter((l) => l.mods.join('|') !== key);
  const had = learned.find((l) => l.mods.join('|') === key) ?? { mods: [...mods], client: null, server: null, at: 0 };
  const prev = had[role];
  const blend = (old: number, seen: number): number =>
    Math.round((seen >= old ? seen : old * (1 - FALL) + seen * FALL) * 10) / 10;
  const next = prev
    ? {
        vram: blend(prev.vram, peak.vram),
        ram: blend(prev.ram, peak.ram),
        commit: blend(prev.commit, peak.commit),
        cores: blend(prev.cores, peak.cores),
        runs: prev.runs + 1,
      }
    : { ...peak, runs: 1 };
  return [{ ...had, [role]: next, at: now }, ...rest].slice(0, KEEP);
}
