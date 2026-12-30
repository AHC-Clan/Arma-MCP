// crashTool.test.ts: 크래시를 에이전트에게 알리는 길. 도구 결과의 gameCrash, 일찍 끝나는 기다림, arma_crash.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describeCrash, withCrashNotice, type NoticeContext } from '../src/crash/crashNotice.js';
import { CrashReports, type GameCrash } from '../src/crash/crashReports.js';
import { clearCrashState, deadCrash, latestCrash, setCrashState, watchCrash, type CrashSourceState, type LiveGame } from '../src/crash/crashState.js';
import { jsonContent, type Deps, type ToolHost } from '../src/mcp/deps.js';
import { createSessionContext } from '../src/mcp/session.js';
import { onStack } from '../src/mcp/stackDeps.js';
import { runCrash } from '../src/mcp/tools/crash.js';
import { registerRptTools } from '../src/mcp/tools/rpt.js';

const CRASH: GameCrash = {
  id: '20261230-090507-llm_c1', stack: 'default', label: 'llm_c1', role: 'client', pid: 100, crashedAt: 5000, window: 'dismissed',
  summary: 'ACCESS_VIOLATION(0xc0000005): demo_x64.dll+0x10',
};

function context(over: Partial<NoticeContext> = {}): NoticeContext {
  return { told: new Set(), sessionStart: 1000, connected: true, latest: CRASH, dead: true, now: 6000, ...over };
}

type Result = { content: { type: string; text?: string }[] };
const json = (r: Result): Record<string, unknown> => JSON.parse(r.content.at(-1)!.text!) as Record<string, unknown>;

test('withCrashNotice: 떠 있는 세션에는 어느 도구든 다음 호출에 한 번 알린다', () => {
  const ctx = context();
  const first = json(withCrashNotice(jsonContent({ ok: true, a: 1 }), ctx));
  assert.equal(first.a, 1);
  assert.deepEqual(first.gameCrash, {
    id: CRASH.id,
    label: 'llm_c1',
    crashedAt: '1970-01-01T00:00:05.000Z',
    summary: CRASH.summary,
    next: `arma_crash {"id":"${CRASH.id}"} 로 호출 스택, 모드 DLL, 직전 RPT 를 본다`,
  });
  assert.equal('gameCrash' in json(withCrashNotice(jsonContent({ ok: true }), ctx)), false);
  // 세션이 열리기 전에 난 크래시는 묻지 않은 것이라 붙이지 않는다.
  assert.equal('gameCrash' in json(withCrashNotice(jsonContent({ ok: true }), context({ sessionStart: 5001 }))), false);
});

test('withCrashNotice: 게임이 죽어 실패한 호출에는 이미 알렸어도 붙인다', () => {
  const told = new Set([CRASH.id]);
  const dead = { told, connected: false, sessionStart: 9999 };
  for (const failed of [{ ok: false }, { error: 'game not connected' }, { found: false }, { met: false }]) {
    assert.ok('gameCrash' in json(withCrashNotice(jsonContent(failed), context(dead))), JSON.stringify(failed));
  }
  const without = (r: object, over: Partial<NoticeContext>): void =>
    assert.equal('gameCrash' in json(withCrashNotice(jsonContent(r), context({ ...dead, ...over }))), false);
  without({ ok: true, error: null }, {});
  // 게임을 다시 띄웠거나, 게임이 이어져 있거나, 오래된 크래시면 그 실패와 상관없다.
  without({ ok: false }, { dead: false });
  without({ ok: false }, { connected: true });
  without({ ok: false }, { now: 5000 + 31 * 60_000 });
  without({ ok: false }, { latest: null });
});

test('withCrashNotice: 결과가 이미 그 크래시를 실었으면 붙이지 않고 알린 것으로 친다. 그림과 다른 글은 그대로 둔다', () => {
  for (const body of [{ gameCrashes: [{ id: CRASH.id }] }, { crash: { id: CRASH.id } }]) {
    const ctx = context();
    assert.deepEqual(json(withCrashNotice(jsonContent(body), ctx)), body);
    assert.ok(ctx.told.has(CRASH.id));
  }
  const image = { content: [{ type: 'image', data: 'x' }, { type: 'text', text: '{"ok":true}' }] };
  const out = withCrashNotice(image, context());
  assert.deepEqual(out.content[0], image.content[0]);
  assert.ok('gameCrash' in json(out as Result));
  for (const text of ['그냥 글', '[1]']) assert.equal(withCrashNotice({ content: [{ type: 'text', text }] }, context()).content[0]!.text, text);
});

test('describeCrash: 게임, 요약, 볼 곳을 한 줄로 쓴다', () => {
  assert.equal(describeCrash(CRASH), `게임이 크래시함(llm_c1, pid 100): ${CRASH.summary}. 자세한 내용: arma_crash id=${CRASH.id}`);
  assert.match(describeCrash({ ...CRASH, summary: undefined, window: 'open' }), /덤프를 푸는 중\. Crash Reporter 창이 열려 있다/);
});

async function withState(fn: (s: { dir: string; reports: CrashReports; live: LiveGame[]; add(over?: Partial<GameCrash>): GameCrash }) => Promise<void>) {
  const dir = mkdtempSync(path.join(tmpdir(), 'crash-tool-'));
  const reports = new CrashReports({ dir: path.join(dir, 'crashes') });
  const live: LiveGame[] = [];
  const state: CrashSourceState = { reports, liveGames: () => live };
  setCrashState(state);
  const { id: _id, summary: _summary, ...base } = CRASH;
  try {
    await fn({ dir, reports, live, add: (over = {}) => reports.add({ ...base, crashedAt: Date.now(), ...over }) });
  } finally {
    clearCrashState(state);
    rmSync(dir, { recursive: true, force: true });
  }
}

test('deadCrash: 크래시 뒤에 떠 있는 게임이 없을 때만 돌려준다', async () => {
  assert.equal(deadCrash('default'), null);
  await withState(async ({ live, add }) => {
    assert.equal(deadCrash('default'), null);
    const c = add();
    assert.equal(deadCrash('default')!.id, c.id);
    assert.equal(deadCrash('other'), null);
    // 크래시한 게임은 몇 초 더 떠 있다.
    live.push({ pid: 100, start: c.crashedAt - 1000, server: false });
    assert.equal(deadCrash('default')!.id, c.id);
    // 같은 pid 를 다시 받은 새 게임이나 다른 게임이 떠 있으면 죽은 것이 아니다.
    live[0] = { pid: 100, start: c.crashedAt + 1, server: false };
    assert.equal(deadCrash('default'), null);
    live[0] = { pid: 101, start: 1, server: true };
    assert.equal(deadCrash('default'), null);
    // 서버가 죽었으면 클라가 남아 있어도 게임 연결이 없다.
    const server = add({ role: 'server', label: 'default 서버', pid: 101 });
    assert.match(server.id, /^\d{8}-\d{6}-default_server$/);
    live.push({ pid: 102, start: 1, server: false });
    assert.equal(deadCrash('default')!.id, server.id);
    live.push({ pid: 103, start: 1, server: true });
    assert.equal(deadCrash('default'), null);
  });
});

test('watchCrash: 크래시가 나면 신호를 끊고 그 크래시를 돌려준다', async () => {
  await withState(async ({ add }) => {
    const since = Date.now();
    const quiet = watchCrash(() => latestCrash('default', since), 5);
    const watch = watchCrash(() => latestCrash('default', since), 5);
    assert.equal(quiet.dispose(), null);
    const c = add();
    await new Promise<void>((resolve) => watch.signal.addEventListener('abort', () => resolve(), { once: true }));
    assert.match(String((watch.signal.reason as Error).message), /게임이 크래시함\(llm_c1/);
    assert.equal(watch.dispose()!.id, c.id);
    assert.equal(quiet.signal.aborted, false);
  });
});

function fakeDeps(connected = false): Deps {
  return { session: createSessionContext('relay', 's', 0), gateway: { isConnected: () => connected } } as unknown as Deps;
}

test('onStack: 모든 도구 결과가 크래시 알림을 거치고, 덤프를 다 푼 요약을 싣는다', async () => {
  await withState(async ({ dir, reports, add }) => {
    const deps = fakeDeps();
    const tool = onStack(deps, {}, async (_deps: Deps, _args: { stack?: string }) => jsonContent({ ok: false, error: 'game not connected' }));
    assert.equal('gameCrash' in json(await tool({}, undefined)), false);
    const c = add();
    const rpt = path.join(dir, 'a.rpt');
    writeFileSync(rpt, 'x\r\nException code: C0000005 ACCESS_VIOLATION at 1\r\n');
    reports.analyze(c.id, { cmd: null, dir: null, rpt });
    const out = json(await tool({}, undefined)).gameCrash as Record<string, unknown>;
    assert.equal(out.id, c.id);
    assert.equal(out.summary, '예외 C0000005 ACCESS_VIOLATION at 1');
  });
});

test('onStack: 연결이 막 끊긴 실패는 크래시가 기록되기를 잠깐 기다린다', async () => {
  await withState(async ({ add }) => {
    const deps = fakeDeps();
    const tool = onStack(deps, {}, async (_deps: Deps, _args: { stack?: string }) => jsonContent({ ok: false, error: 'game link dropped' }));
    const gateway = deps.gateway as unknown as { droppedAt: number };
    gateway.droppedAt = Date.now();
    setTimeout(() => add(), 300);
    assert.ok('gameCrash' in json(await tool({}, undefined)));
    // 끊긴 지 오래면 기다리지 않는다.
    gateway.droppedAt = Date.now() - 60_000;
    const t0 = Date.now();
    await tool({}, undefined);
    assert.ok(Date.now() - t0 < 1000);
  });
});

test('runCrash: 마지막 크래시, id, 지워진 파일, 모르는 id 를 답한다', async () => {
  assert.match(String((await runCrash('default', {})).error), /창 헬퍼가 돌지 않아/);
  await withState(async ({ dir, reports, add }) => {
    const none = await runCrash('default', {});
    assert.deepEqual([none.ok, none.crash], [true, null]);
    const rpt = path.join(dir, 'a.rpt');
    writeFileSync(rpt, 'last line\r\nException code: C0000005 at 1\r\nworld: VR\r\n');
    const c = add();
    reports.analyze(c.id, { cmd: null, dir: null, rpt, mdmp: path.join(dir, 'gone.mdmp') });
    const got = await runCrash('default', {});
    assert.equal((got.crash as GameCrash).id, c.id);
    assert.deepEqual((got.rpt as { lastLines: string[] }).lastLines, ['last line']);
    assert.deepEqual(got.deletedFiles, [path.join(dir, 'gone.mdmp')]);
    assert.equal((got.recent as unknown[]).length, 1);
    // id 를 주면 다른 스택에서도 찾는다.
    assert.equal(((await runCrash('other', { id: c.id })).crash as GameCrash).id, c.id);
    assert.equal((await runCrash('other', {})).crash, null);
    assert.equal((await runCrash('default', { id: 'nope' })).ok, false);
    for (const args of [{ mdmp: 'a.mdmp' }, { mdmp: rpt }, { mdmp: path.join(dir, 'no.mdmp') }, { id: 'a', mdmp: 'b' }]) {
      assert.equal((await runCrash('default', args)).ok, false, JSON.stringify(args));
    }
  });
});

test('arma_rpt_wait: RPT 를 쓰던 게임이 크래시하면 시간 제한 전에 까닭을 적고 끝낸다', async () => {
  await withState(async ({ dir, reports, add }) => {
    type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<Result>;
    const tools = new Map<string, Handler>();
    const host = { registerTool: (name: string, _spec: unknown, fn: Handler) => tools.set(name, fn) } as unknown as ToolHost;
    const deps = fakeDeps();
    const scope = { source: 'client', dir, re: /^arma3_x64_.*\.rpt$/i };
    Object.assign(deps, { rptSources: { resolve: () => scope } });
    registerRptTools(host, deps);
    const wait = tools.get('arma_rpt_wait')!;
    const rpt = path.join(dir, 'arma3_x64_2026-12-30_10-00-00.rpt');
    writeFileSync(rpt, 'boot\r\n');
    const c = add({ crashedAt: Date.now() - 5000 });
    reports.analyze(c.id, { cmd: null, dir: null, rpt });
    const t0 = Date.now();
    const out = json(await wait({ pattern: 'READY', timeoutMs: 20_000 }, undefined));
    assert.ok(Date.now() - t0 < 5000);
    assert.equal(out.found, false);
    assert.equal('aborted' in out, false);
    assert.match(String(out.error), /게임이 죽어 더 기다리지 않았다/);
    assert.equal((out.gameCrash as { id: string }).id, c.id);
    // 게임을 다시 띄워 새 RPT 가 생겼으면 그것을 기다린다.
    writeFileSync(path.join(dir, 'arma3_x64_2026-12-30_10-05-00.rpt'), 'boot\r\n');
    const again = json(await wait({ pattern: 'READY', timeoutMs: 900 }, undefined));
    assert.equal(again.error, undefined);
    assert.ok(Number(again.elapsedMs) >= 850);
  });
});
