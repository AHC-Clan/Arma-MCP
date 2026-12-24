// windowTool.test.ts: arma_window 의 대상 고르기, 기다리기, 거절 문구(게임 불필요).
//
// 창을 실제로 옮기는 판단은 windowTiler.test.ts 가 본다.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { windowForTool, type WindowIo } from '../src/mcp/tools/window.js';
import type { HeldWindow } from '../src/tiler/windowTiler.js';

type ToolDeps = Parameters<typeof windowForTool>[0];
const deps = (list: { pid: number; role: string; index: number }[] = []): ToolDeps =>
  ({ procs: { list: async () => list }, stack: { id: 'wave' } }) as unknown as ToolDeps;

/** 시간이 sleep 만큼만 흐르는 가짜 타일러. at 은 부른 시각의 창 상태를 준다. */
function fakeIo(at: (ms: number) => HeldWindow | null) {
  let now = 0;
  const calls: unknown[][] = [];
  const io: WindowIo = {
    hold: (...a) => (calls.push(['hold', ...a]), { ok: true }),
    release: (...a) => (calls.push(['release', ...a]), { ok: true }),
    held: () => at(now),
    sleep: async (ms) => {
      now += ms;
    },
    now: () => now,
  };
  return { io, calls, now: () => now };
}

const held = (extra: Partial<HeldWindow> = {}): HeldWindow => ({
  pid: 20, label: 'wave_c1', client: { width: 1168, height: 657 }, settled: true, busy: false, manual: false, hold: null, ...extra,
});

test('스택의 클라를 골라 크기를 요청하고 닿을 때까지 기다린다', async () => {
  const f = fakeIo((ms) =>
    ms < 500
      ? held({ settled: false, hold: { width: 1920, height: 1080, until: 60_000 } })
      : held({ client: { width: 1920, height: 1080 }, hold: { width: 1920, height: 1080, until: 60_500 } }));
  const out = await windowForTool(deps([{ pid: 10, role: 'server', index: 0 }, { pid: 20, role: 'client', index: 1 }]), { width: 1920, height: 1080, seconds: 60 }, undefined, f.io);
  assert.deepEqual(f.calls, [['hold', 20, { width: 1920, height: 1080 }, 60_000]]);
  assert.deepEqual(out, {
    ok: true, pid: 20, label: 'wave_c1', client: { width: 1920, height: 1080 },
    hold: { width: 1920, height: 1080, until: new Date(60_500).toISOString() },
  });
  assert.equal(f.now(), 500);
});

test('직접 띄운 게임은 pid 로 고르고, release 는 칸으로 되돌린다', async () => {
  const f = fakeIo(() => held({ pid: 77 }));
  const out = await windowForTool(deps(), { pid: 77, release: true }, undefined, f.io);
  assert.deepEqual(f.calls, [['release', 77]]);
  assert.equal(out.ok, true);
});

test('크기를 주지 않으면 바꾸지도 기다리지도 않고 지금 상태만 준다', async () => {
  const f = fakeIo(() => held({ settled: false }));
  const out = await windowForTool(deps(), { pid: 20 }, undefined, f.io);
  assert.deepEqual([f.calls.length, f.now(), out.ok, out.settled], [0, 0, true, false]);
});

test('기다려도 안 바뀌면 까닭을 적어 실패로 돌려준다', async () => {
  const busy = await windowForTool(deps(), { pid: 20, width: 1280, height: 720, waitMs: 300 }, undefined, fakeIo(() => held({ settled: false, busy: true })).io);
  assert.equal(busy.ok, false);
  assert.match(String(busy.error), /로딩 중/);
  const fought = await windowForTool(deps(), { pid: 20, width: 1280, height: 720, waitMs: 300 }, undefined, fakeIo(() => held({ settled: false })).io);
  assert.match(String(fought.error), /다른 스크립트/);
  const moved = await windowForTool(deps(), { pid: 20, width: 1280, height: 720 }, undefined, fakeIo(() => held({ settled: false, manual: true })).io);
  assert.match(String(moved.error), /사람이 창을 옮겨/);
});

test('빠진 값과 없는 클라, 타일러의 거절을 그대로 알린다', async () => {
  const f = fakeIo(() => held());
  for (const args of [{ pid: 20, width: 1280 }, { pid: 20, width: 1280, height: 720, release: true }, { pid: 20, seconds: 60 }]) {
    assert.equal((await windowForTool(deps(), args, undefined, f.io)).ok, false);
  }
  assert.equal(f.calls.length, 0);
  const none = await windowForTool(deps(), { client: 2 }, undefined, f.io);
  assert.match(String(none.error), /스택 wave 의 클라 2/);
  const refused = await windowForTool(deps(), { pid: 20, width: 1280, height: 720 }, undefined, { ...f.io, hold: () => ({ ok: false, error: '사람이 옮긴 창' }) });
  assert.deepEqual(refused, { ok: false, pid: 20, error: '사람이 옮긴 창' });
});
