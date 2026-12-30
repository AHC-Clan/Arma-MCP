// slot.ts: arma-mcp slot. 시험 자리의 현황을 보고, 줄을 서고, 차례를 기다린다.
//
// 기다리는 명령은 세션을 쥐고 있지 않는다. 몇 초마다 짧은 세션으로 한 번씩 묻는다.
// 여러 세션이 한 시간씩 기다려도 데몬의 cli 자리(mcp.maxCliSessions)를 채우지 않고, 데몬이 업데이트로 바뀌어도 이어 기다린다.

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { slotsPage } from '../../slots/page.js';
import type { SlotsView } from '../../slots/describe.js';
import { flagOption, normalizePathFlag, parseCommandArgs, parseDuration, stringOption, type OptionValues } from '../args.js';
import type { CliCommand, CliContext } from '../context.js';
import { CliError, EXIT, usageError } from '../errors.js';
import { formatDuration, isRecord, jsonLine, num, readToolResult, str, type ToolPayload } from '../render.js';

const POLL_MS = 4000;
/** 데몬이 바뀌는 동안 기다려 주는 시간. */
const LOST_MS = 90_000;
export const SLOT_WAIT_DEFAULT_MS = 50 * 60_000;

const USAGE = `arma-mcp slot [status|take|wait|watch|done|cancel|keep|extend|front|back|pause|resume|quiet|page] [옵션]

이 PC 의 여러 세션이 시험 게임을 차례대로 띄우게 하는 자리를 보고 옮긴다.
arma-mcp play 와 arma_play 는 스스로 자리를 받는다. 게임을 직접 띄우는 스크립트만 take 를 쓴다.

  slot                   도는 시험, 기다리는 시험과 까닭, 컴퓨터 상태를 본다
  slot take              게임을 직접 띄울 자리를 청한다. 받으면 0, 못 받으면 6 으로 끝난다
    --clients N          띄울 게임 수(기본 1)
    --servers N          띄울 전용 서버 수(기본 0)
    --profiles DIR       띄울 게임의 -profiles 가 놓일 폴더. 주면 그 아래에서 뜬 게임만 이 자리의 것으로 본다
    --wait 50m           차례가 올 때까지 기다린다. 없으면 줄에 세우고 바로 끝난다
  slot wait ID           차례가 오면 0 으로 끝난다. 시간이 다 되면 5, 자리가 끝났으면 1
    --timeout 50m        기다릴 시간(기본 50m)
  slot watch ID          알릴 일이 생기면 끝난다: 노는 게임이라 곧 끔, 말한 시간이 지남, 자리가 끝남
  slot done ID           시험이 끝나 자리를 비운다. 게임을 끄면 저절로 비므로 보통은 필요 없다
  slot cancel ID         줄에서 빠진다
  slot keep ID 10m       쉬는 게임을 그동안 끄지 않게 한다(최대 30m)
  slot extend ID 5m      시험 시간을 늘린다
  slot front|back|pause|resume ID   순서를 옮긴다. 사람이 정할 때만 쓴다
  slot pause all         새 게임을 하나도 띄우지 않는다. 떠 있는 게임과 줄은 그대로다. --who 와 --title 로 까닭을 적는다
    --close              데몬들이 띄운 시험 게임도 모두 끈다. 직접 띄운 게임은 끄지 않는다
  slot resume all        다시 차례대로 띄운다
  slot quiet 60s         그동안 새 게임을 띄우지 않게 한다. 키와 마우스 입력을 시험할 때 쓴다(0s 는 풀기)
  slot page FILE         현황 화면을 HTML 파일로 쓴다

take 와 play 에 함께 쓰는 것
  --who NAME             누구의 시험인지
  --title TEXT           무엇을 보는 시험인지
  --minutes 15           게임을 띄워 둘 시간(분)
  --priority P           urgent, high, normal, low
  --blocking             다른 일이 이 시험의 결과를 기다린다
  --exclusive            성능을 잴 때. 다른 시험 없이 혼자 돈다

  --json                 도구 JSON 을 한 줄로 찍는다`;

export const SLOT_OPTIONS = {
  who: { type: 'string' },
  title: { type: 'string' },
  minutes: { type: 'string' },
  priority: { type: 'string' },
  blocking: { type: 'boolean' },
  exclusive: { type: 'boolean' },
} as const;

/** take 와 play 가 함께 쓰는 자리 옵션. 준 것만 담는다. */
export function slotFields(values: OptionValues): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ['who', 'title'] as const) {
    const text = stringOption(values, key);
    if (text !== undefined) out[key] = text;
  }
  const minutes = stringOption(values, 'minutes');
  if (minutes !== undefined) {
    const n = Number(minutes.replace(/m$/i, ''));
    if (!(n >= 1 && n <= 240)) throw usageError(`--minutes 는 1 에서 240 사이다: ${minutes}`);
    out.minutes = n;
  }
  const priority = stringOption(values, 'priority');
  if (priority !== undefined) {
    if (!['urgent', 'high', 'normal', 'low'].includes(priority)) {
      throw usageError(`--priority 는 urgent, high, normal, low 가운데 하나다: ${priority}`);
    }
    out.priority = priority;
  }
  if (flagOption(values, 'blocking')) out.blocking = true;
  if (flagOption(values, 'exclusive')) out.exclusive = true;
  return out;
}

/** 도구를 한 번 부른다. 자리와 묶음은 스택과 상관없어 --stack 을 얹지 않는다. */
export async function ask(ctx: CliContext, tool: string, args: Record<string, unknown>): Promise<{ payload: ToolPayload; json: Record<string, unknown> }> {
  const stack = ctx.stack;
  ctx.stack = undefined;
  try {
    return await ctx.withSession(async (session) => {
      const payload = readToolResult(await session.call(tool, args));
      if (payload.isError || !isRecord(payload.json)) throw new CliError(EXIT.failure, `${tool} 실패: ${payload.text}`);
      return { payload, json: payload.json };
    });
  } finally {
    ctx.stack = stack;
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/**
 * 짧은 세션으로 되풀이해 묻는다. until 이 값을 돌려주면 끝난다. 시간이 다 되면 null 이다.
 * 데몬이 잠깐 없는 것은 업데이트로 보고 LOST_MS 까지 이어 묻는다.
 */
export async function poll<T>(
  ctx: CliContext,
  tool: string,
  args: Record<string, unknown>,
  ms: number,
  until: (json: Record<string, unknown>) => T | null,
  pollMs = POLL_MS,
): Promise<T | null> {
  const deadline = Date.now() + ms;
  let lostAt = 0;
  for (;;) {
    try {
      const found = until((await ask(ctx, tool, args)).json);
      lostAt = 0;
      if (found !== null) return found;
    } catch (error) {
      const lost = error instanceof CliError && error.exitCode === EXIT.connection;
      if (!lost || ctx.io.interrupt?.aborted) throw error;
      lostAt ||= Date.now();
      if (Date.now() - lostAt > LOST_MS) throw error;
    }
    const left = deadline - Date.now();
    if (left <= 0) return null;
    await sleep(Math.min(pollMs, left), ctx.io.interrupt);
    if (ctx.io.interrupt?.aborted) throw new CliError(EXIT.interrupted, '중단했다.');
  }
}

/** 차례를 기다린다. 받으면 0, 시간이 다 되면 5, 자리가 끝났으면 1. */
/** 이 자리만 쓰는 포트를 알린다. 디버깅 포트나 제 데몬의 포트로 쓴다. */
function tellPorts(ctx: CliContext, json: Record<string, unknown>): void {
  if (Array.isArray(json.ports)) ctx.err(`이 자리만 쓰는 포트: ${json.ports.join('~')}`);
}

export async function waitForSlot(ctx: CliContext, id: string, ms: number, onGranted?: (json: Record<string, unknown>) => void): Promise<number> {
  let last = '';
  const code = await poll<number>(
    ctx,
    'arma_slot',
    { action: 'wait', id, waitMs: 0 },
    ms,
    (json) => {
      if (json.granted === true) {
        onGranted?.(json);
        return EXIT.ok;
      }
      if (json.ok !== true) {
        ctx.err(str(json.error) || `자리 ${id} 를 기다리지 못했다.`);
        return EXIT.failure;
      }
      const line = waitText(json);
      if (line !== last) ctx.err(line);
      last = line;
      return null;
    },
  );
  if (code !== null) return code;
  ctx.err(`차례가 ${formatDuration(ms)} 안에 오지 않았다. 줄에는 그대로 있다. arma-mcp slot wait ${id} 로 이어 기다린다.`);
  return EXIT.timeout;
}

function waitText(json: Record<string, unknown>): string {
  const eta = json.startsInMin === null || json.startsInMin === undefined ? '' : `, 약 ${num(json.startsInMin)}분 뒤`;
  return `${num(json.rank)}번째로 기다린다${eta}. ${str(json.why)}`;
}

/** 현황을 사람이 읽는 줄들로. */
export function renderSlots(v: SlotsView): string[] {
  const lines: string[] = [];
  const c = v.computer;
  if (c) {
    const gpu = c.vram ? `그래픽 메모리 ${c.vram.usedGB}/${c.vram.totalGB} GB, ` : '';
    lines.push(`PC       ${gpu}램 ${c.ram.usedGB}/${c.ram.totalGB} GB, CPU ${c.cpuPercent}%`);
  }
  if (v.running.length === 0) lines.push('도는 시험 없음');
  for (const r of v.running) {
    const state =
      r.state === 'granted' ? '차례를 받음' : r.state === 'starting' ? '띄우는 중' : r.state === 'closing' ? '끄는 중'
      : r.leftMin < 0 ? `${-r.leftMin}분 지남` : `${r.leftMin}분 남음`;
    const soon = r.closesInMin !== undefined && r.leftMin <= 0 ? ', 곧 끔' : '';
    const idle = soon || r.editing ? ', 켠 채 고치는 중' : r.asked ? `, ${r.idleMin}분째 놀아 곧 끔` : r.idleMin >= 3 ? `, ${r.idleMin}분째 놂` : '';
    lines.push(`도는 중  ${r.id} ${r.who} "${r.title}" ${r.games}, ${state}${idle}`);
  }
  for (const w of v.waiting) {
    const eta = w.startsInMin === null ? '' : `, 약 ${w.startsInMin}분 뒤`;
    lines.push(`기다림 ${w.rank} ${w.id} ${w.who} "${w.title}" ${w.games} ${w.minutes}분${eta}. ${w.why}`);
  }
  if (v.hold) lines.push(`멈춤     ${v.hold.who} 이 모든 시험을 멈춤${v.hold.reason ? ` "${v.hold.reason}"` : ''}, ${v.hold.sinceMin}분째. arma-mcp slot resume all 로 다시 돌린다`);
  if (v.quiet) lines.push(`미룸     ${v.quiet.who} 의 입력 시험으로 ${v.quiet.leftMin}분`);
  const count = (kind: string): number => v.others.filter((o) => o.kind === kind).length;
  const others = [
    [count('person'), '사람이 하는 게임'],
    [count('test'), '자리 없이 뜬 시험 게임'],
    [count('server'), '그 밖의 서버'],
  ].filter(([n]) => n);
  if (others.length > 0) lines.push(`그 밖에  ${others.map(([n, what]) => `${what} ${n}개`).join(', ')}`);
  return lines;
}

const WITH_ID = new Set(['wait', 'watch', 'done', 'cancel', 'keep', 'extend', 'front', 'back', 'pause', 'resume']);

async function run(argv: string[], ctx: CliContext): Promise<number> {
  const { values, positionals } = parseCommandArgs('slot', argv, {
    ...SLOT_OPTIONS,
    clients: { type: 'string' },
    servers: { type: 'string' },
    close: { type: 'boolean' },
    profiles: { type: 'string' },
    wait: { type: 'string' },
    timeout: { type: 'string' },
    json: { type: 'boolean' },
  });
  if (flagOption(values, 'help')) {
    ctx.out(USAGE);
    return EXIT.ok;
  }
  const [action = 'status', ...rest] = positionals;
  const asJson = flagOption(values, 'json');

  if (WITH_ID.has(action)) {
    const [id, amount, ...extra] = rest;
    if (!id) throw usageError(`slot ${action} 에는 자리 번호가 필요하다. arma-mcp slot 으로 본다.`);
    if (extra.length > 0) throw usageError(`slot ${action} 의 인자가 너무 많다: ${extra.join(' ')}`);
    const timeoutText = stringOption(values, 'timeout');
    const timeoutMs = timeoutText === undefined ? SLOT_WAIT_DEFAULT_MS : parseDuration(timeoutText, '--timeout');
    if (action === 'wait') return waitForSlot(ctx, id, timeoutMs, (granted) => tellPorts(ctx, granted));
    if (action === 'watch') return watchSlot(ctx, id, timeoutMs);
    const args: Record<string, unknown> = { action, id, ...(id === 'all' ? slotFields(values) : {}) };
    if (flagOption(values, 'close')) args.close = true;
    if (action === 'keep' || action === 'extend') {
      if (!amount) throw usageError(`slot ${action} 에는 시간이 필요하다. 예: slot ${action} ${id} 10m`);
      args.minutes = Math.max(1, Math.round(parseDuration(amount, action) / 60_000));
    } else if (amount) throw usageError(`slot ${action} 은 자리 번호 하나만 받는다.`);
    const { payload, json } = await ask(ctx, 'arma_slot', args);
    if (asJson) ctx.out(jsonLine(payload));
    else if (json.ok === true) ctx.out(`${id} ${action}`);
    if (json.ok !== true) ctx.err(str(json.error));
    return json.ok === true ? EXIT.ok : EXIT.failure;
  }

  if (action === 'quiet') {
    if (rest.length !== 1) throw usageError('slot quiet 에는 시간 하나를 준다. 예: slot quiet 60s');
    const seconds = Math.round(parseDuration(rest[0]!, 'quiet') / 1000);
    const { json } = await ask(ctx, 'arma_slot', { action, seconds, ...slotFields(values) });
    if (json.ok !== true) ctx.err(str(json.error));
    return json.ok === true ? EXIT.ok : EXIT.failure;
  }

  if (action === 'take') {
    if (rest.length > 0) throw usageError(`slot take 는 옵션만 받는다: ${rest.join(' ')}`);
    const args: Record<string, unknown> = { action, ...slotFields(values) };
    for (const key of ['clients', 'servers'] as const) {
      const text = stringOption(values, key);
      if (text === undefined) continue;
      const n = Number(text);
      if (!Number.isInteger(n) || n < 0 || n > 16) throw usageError(`--${key} 는 0 에서 16 사이 정수다: ${text}`);
      args[key] = n;
    }
    const profiles = stringOption(values, 'profiles');
    if (profiles !== undefined) args.profiles = normalizePathFlag(profiles, '--profiles', ctx.paths);
    const waitText = stringOption(values, 'wait');
    const waitMs = waitText === undefined ? 0 : parseDuration(waitText, '--wait');
    const { payload, json } = await ask(ctx, 'arma_slot', args);
    const id = str(json.id);
    if (json.ok !== true) {
      ctx.err(str(json.error));
      return EXIT.failure;
    }
    if (json.granted !== true && waitMs > 0) {
      // 받았다고 판단한 그 답을 찍는다. 다시 물으면 그사이 달라졌을 수 있다.
      return waitForSlot(ctx, id, waitMs, (granted) => {
        ctx.out(asJson ? JSON.stringify(granted) : id);
        tellPorts(ctx, granted);
      });
    }
    ctx.out(asJson ? jsonLine(payload) : id);
    if (json.granted === true) {
      tellPorts(ctx, json);
      return EXIT.ok;
    }
    ctx.err(`${num(json.rank)}번째로 줄을 섰다. ${str(json.why)}. arma-mcp slot wait ${id} 로 기다린다.`);
    return EXIT.queued;
  }

  if (action === 'status' || action === 'page') {
    const { payload, json } = await ask(ctx, 'arma_slot', { action: 'status' });
    if (json.ok !== true) {
      ctx.err(str(json.error));
      return EXIT.failure;
    }
    const view = json as unknown as SlotsView;
    if (action === 'page') {
      if (rest.length !== 1) throw usageError('slot page 에는 쓸 파일 하나를 준다.');
      const file = normalizePathFlag(rest[0]!, 'slot page', ctx.paths);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, slotsPage(view, false), 'utf8');
      ctx.out(file);
      return EXIT.ok;
    }
    if (rest.length > 0) throw usageError(`slot status 는 인자를 받지 않는다: ${rest.join(' ')}`);
    if (asJson) ctx.out(jsonLine(payload));
    else for (const line of renderSlots(view)) ctx.out(line);
    return EXIT.ok;
  }
  throw usageError(`모르는 동작이다: slot ${action}. arma-mcp help slot 으로 본다.`);
}

/** 자리의 주인이 알아야 할 일이 생기면 끝난다. */
async function watchSlot(ctx: CliContext, id: string, ms: number): Promise<number> {
  const said = await poll<string>(ctx, 'arma_slot', { action: 'status' }, ms, (json) => {
    const view = json as unknown as SlotsView;
    const r = Array.isArray(view.running) ? view.running.find((x) => x.id === id) : undefined;
    if (r) {
      if (r.asked) return `${id}: ${r.idleMin}분 동안 아무것도 안 시켜 곧 끈다. 더 볼 것이 있으면 arma-mcp slot keep ${id} 10m`;
      if (r.closesInMin !== undefined && r.leftMin <= 1) return `${id}: 말한 시간이 ${r.leftMin > 0 ? '곧 끝난다' : '지났다'}. ${r.closesInMin}분 뒤에 끈다. 더 필요하면 arma-mcp slot extend ${id} 5m`;
      if (r.leftMin < 0 && view.waiting.length > 0) return `${id}: 말한 시간에서 ${-r.leftMin}분이 지났고 ${view.waiting.length}개가 기다린다`;
      return null;
    }
    return view.waiting?.some((w) => w.id === id) ? null : `${id}: 자리가 끝났다`;
  }, 15_000);
  if (said === null) return EXIT.timeout;
  ctx.out(said);
  return EXIT.ok;
}

export const slotCommand: CliCommand = {
  name: 'slot',
  summary: '시험 자리의 현황을 보고, 줄을 서고, 차례를 기다린다(arma_slot)',
  usage: USAGE,
  run,
};
