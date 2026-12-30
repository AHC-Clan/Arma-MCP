// crashState.ts: 도구와 실행 코드가 크래시 기록을 보는 창구.
//
// 기록은 창 헬퍼를 돌리는 서비스(tiler/tilerService.ts)가 만든다. 데몬 하나에 하나만 돌므로 그것을 여기에 걸어 두고
// 도구는 이 함수들로만 본다. 헬퍼가 돌지 않으면 크래시를 모르므로 null 이나 빈 값을 돌려준다.

import type { CrashReports, GameCrash } from './crashReports.js';
import { describeCrash } from './crashNotice.js';

/** 덤프를 푸는 데 보통 0.2초가 안 걸린다. 디스크가 바쁠 때를 넉넉히 둔다. */
const SETTLE_MS = 3000;
const WATCH_MS = 300;

export interface CrashSourceState {
  reports: CrashReports;
  /** 그 스택에서 떠 있거나 방금 띄운 게임들. 크래시한 게임도 끝나기 전에는 들어 있다. */
  liveGames(stack: string): LiveGame[];
}

export interface LiveGame {
  pid: number;
  start: number;
  server: boolean;
}

let active: CrashSourceState | null = null;

export function setCrashState(state: CrashSourceState | null): void {
  active = state;
}

export function clearCrashState(state: CrashSourceState): void {
  if (active === state) active = null;
}

export function crashReports(): CrashReports | null {
  return active?.reports ?? null;
}

/** 도구가 보이는 크래시 하나. 시각은 ISO 문자열이다. */
export type GameCrashInfo = Omit<GameCrash, 'crashedAt'> & { crashedAt: string };

export function crashInfo(c: GameCrash): GameCrashInfo {
  return { ...c, crashedAt: new Date(c.crashedAt).toISOString() };
}

/** 그 스택의 마지막 크래시. since 를 주면 그 뒤에 난 것만이다. */
export function latestCrash(stack: string, since?: number): GameCrash | null {
  return active?.reports.list({ stack, ...(since !== undefined ? { since } : {}) }).at(-1) ?? null;
}

/**
 * 그 스택의 게임 연결을 맡던 쪽이 마지막 크래시로 죽어 있으면 그 크래시. 다시 띄웠으면 null.
 * 연결은 전용 서버가 있으면 서버가 맡는다. 서버가 죽었으면 클라가 남아 있어도 죽은 것이고,
 * 클라가 죽었으면 서버나 다른 클라가 살아 있는 동안은 아니다.
 */
export function deadCrash(stack: string): GameCrash | null {
  if (!active) return null;
  const crashes = active.reports.list({ stack });
  const last = crashes.at(-1);
  if (!last) return null;
  const alive = active
    .liveGames(stack)
    .filter((g) => !crashes.some((c) => c.pid === g.pid && c.crashedAt >= g.start))
    .some((g) => last.role === 'client' || g.server);
  return alive ? null : last;
}

/** 덤프를 다 풀 때까지 잠깐 기다린 뒤의 기록. */
export async function settledCrash(id: string, ms = SETTLE_MS): Promise<GameCrash | null> {
  if (!active) return null;
  await active.reports.settled(id, ms);
  return active?.reports.get(id)?.crash ?? null;
}

/** 연결이 막 끊긴 호출이 기다려 볼 크래시의 나이와 기다릴 시간. */
const DROP_RECENT_MS = 3000;
const DROP_GRACE_MS = 1500;
const DROP_BEFORE_MS = 10_000;

/**
 * 게임 연결이 방금 끊겼으면 크래시가 기록되기를 잠깐 기다린다.
 * 크래시한 게임의 연결은 창 헬퍼가 Crash Reporter 를 보기 조금 전에 끊기기도 한다.
 */
export async function crashAfterDrop(stack: string, droppedAt: number): Promise<void> {
  if (!active || Date.now() - droppedAt > DROP_RECENT_MS) return;
  const until = Date.now() + DROP_GRACE_MS;
  while (active && !latestCrash(stack, droppedAt - DROP_BEFORE_MS) && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 100));
  }
}

export interface CrashWatch {
  signal: AbortSignal;
  /** 감시를 멈추고, 끊었으면 그 크래시를 돌려준다. */
  dispose(): GameCrash | null;
}

/** find 가 크래시를 돌려주면 덤프를 다 푼 뒤 signal 을 끊는다. 기다리는 호출이 죽은 게임을 시간 제한까지 기다리지 않게 한다. */
export function watchCrash(find: () => GameCrash | null | Promise<GameCrash | null>, intervalMs = WATCH_MS): CrashWatch {
  const ctrl = new AbortController();
  let found: GameCrash | null = null;
  let stopped = false;
  let busy = false;
  const timer = setInterval(() => {
    if (busy || !active) return;
    busy = true;
    void (async () => {
      const c = await find();
      if (c && !stopped) {
        const settled = (await settledCrash(c.id)) ?? c;
        if (!stopped) {
          found = settled;
          clearInterval(timer);
          ctrl.abort(new Error(describeCrash(settled)));
        }
      }
    })()
      .catch(() => {})
      .finally(() => (busy = false));
  }, intervalMs);
  timer.unref?.();
  return {
    signal: ctrl.signal,
    dispose: () => {
      stopped = true;
      clearInterval(timer);
      return found;
    },
  };
}
