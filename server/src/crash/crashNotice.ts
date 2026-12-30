// crashNotice.ts: 크래시를 도구 결과로 알린다.
//
// 데몬은 에이전트를 먼저 부를 수 없다. 그래서 크래시 뒤에 온 도구 호출의 결과에 gameCrash 를 붙인다.
//   떠 있는 세션에는 그 스택의 크래시마다 한 번 붙인다. 어느 도구를 부르든 다음 호출에서 안다.
//   게임이 죽어 실패한 호출에는 매번 붙인다. 짧게 붙는 CLI 세션은 이것으로 안다.
// 기다리는 호출은 crashWatch 로 바로 끝낸다. 죽은 게임을 시간 제한까지 기다리지 않게 하려는 것이다.

import type { GameCrash } from './crashReports.js';

/** 게임이 죽어 실패한 호출에 붙일 크래시의 나이. */
const DEAD_RECENT_MS = 30 * 60_000;

export interface CrashNotice {
  id: string;
  label: string;
  crashedAt: string;
  summary: string;
  next: string;
}

export function crashNotice(c: GameCrash): CrashNotice {
  return {
    id: c.id,
    label: c.label,
    crashedAt: new Date(c.crashedAt).toISOString(),
    summary: c.summary ?? '덤프를 푸는 중',
    next: `arma_crash {"id":"${c.id}"} 로 호출 스택, 모드 DLL, 직전 RPT 를 본다`,
  };
}

/** 크래시 하나를 사람이 읽는 한 줄로. 실행 결과의 warnings 와 arma_status 의 hints 에 쓴다. */
export function describeCrash(c: GameCrash): string {
  const window = c.window === 'open' || c.window === 'failed' ? '. Crash Reporter 창이 열려 있다' : '';
  return `게임이 크래시함(${c.label}, pid ${c.pid}): ${c.summary ?? '덤프를 푸는 중'}${window}. 자세한 내용: arma_crash id=${c.id}`;
}

type Json = Record<string, unknown>;

function isRecord(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function failed(json: Json): boolean {
  return json.ok === false || json.found === false || json.met === false || (json.error !== undefined && json.error !== null && json.error !== '');
}

/** 결과가 이미 그 크래시를 싣고 있다(arma_status, arma_crash, 실행 도구). */
function mentions(json: Json, id: string): boolean {
  const list = Array.isArray(json.gameCrashes) ? json.gameCrashes : [];
  return [...list, json.crash].some((c) => isRecord(c) && c.id === id);
}

export interface NoticeContext {
  /** 세션 하나에 하나. 이미 알린 크래시 id 를 담는다. */
  told: Set<string>;
  sessionStart: number;
  /** 게임이 이어져 있다. */
  connected: boolean;
  /** 그 스택의 마지막 크래시. */
  latest: GameCrash | null;
  /** 그 크래시로 게임 연결을 맡던 쪽이 죽었고 다시 뜨지 않았다. */
  dead: boolean;
  now: number;
}

/** 도구 결과의 마지막 블록에 든 JSON 객체. 도구는 그림이 있으면 그 뒤에 JSON 을 싣는다. */
function lastJson(result: unknown): { content: unknown[]; block: Json & { text: string }; json: Json } | null {
  if (!isRecord(result) || !Array.isArray(result.content)) return null;
  const content = result.content as unknown[];
  const block = content.at(-1);
  if (!isRecord(block) || typeof block.text !== 'string') return null;
  try {
    const json: unknown = JSON.parse(block.text);
    return isRecord(json) ? { content, block: block as Json & { text: string }, json } : null;
  } catch {
    return null;
  }
}

/** 도구가 실패로 답했는가. */
export function resultFailed(result: unknown): boolean {
  const found = lastJson(result);
  return found !== null && failed(found.json);
}

/** 도구 결과의 마지막 text 블록(JSON)에 gameCrash 를 붙인다. 붙일 것이 없으면 받은 그대로다. */
export function withCrashNotice<R>(result: R, ctx: NoticeContext): R {
  const c = ctx.latest;
  const found = c ? lastJson(result) : null;
  if (!c || !found) return result;
  const { block, json } = found;
  const fresh = !ctx.told.has(c.id) && c.crashedAt >= ctx.sessionStart;
  if (mentions(json, c.id)) {
    ctx.told.add(c.id);
    return result;
  }
  const because = failed(json) && !ctx.connected && ctx.dead && ctx.now - c.crashedAt < DEAD_RECENT_MS;
  if (!fresh && !because) return result;
  ctx.told.add(c.id);
  const text = JSON.stringify({ ...json, gameCrash: crashNotice(c) }, null, block.text.includes('\n') ? 2 : undefined);
  return { ...result, content: [...found.content.slice(0, -1), { ...block, text }] };
}
