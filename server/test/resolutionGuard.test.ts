// resolutionGuard.test.ts: 로딩 중에 크기가 바뀐 게임 창에 WM_SIZE 를 다시 알리는 판단. 헬퍼의 관찰을 손으로 만들어 넣고 명령만 본다.
//
// 실제 게임은 docs/testing.md 의 창 4분할 시나리오가 확인한다.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FocusTarget } from '../src/tiler/focusGuard.js';
import {
  CONFIRM_MS,
  READY_MS,
  SEND_GRACE_MS,
  SEND_LIMIT,
  ResolutionGuard,
  type ResizeCommand,
} from '../src/tiler/resolutionGuard.js';
import type { AgentSnapshot, AgentWindow } from '../src/tiler/windowTiler.js';

const AREA: [number, number, number, number] = [0, 0, 2560, 1392];
const TICK = 250;
/** 로딩 중 응답(ms). */
const SLOW = 1200;
/** 인게임 응답(ms). */
const FAST = 5;

function harness() {
  let now = 1_000_000;
  const sent: ResizeCommand[] = [];
  const logs: string[] = [];
  const guard = new ResolutionGuard({ send: (c) => sent.push(c), log: (m) => logs.push(m), now: () => now });
  let btn = false;
  const step = (targets: FocusTarget[]) => {
    guard.onSnapshot(snap(btn), targets);
    now += TICK;
  };
  return {
    guard,
    sent,
    logs,
    setButton(down: boolean) {
      btn = down;
    },
    /** ms 동안 TICK 마다 같은 관찰을 넣는다. */
    run(ms: number, targets: FocusTarget[]) {
      for (let t = 0; t < ms; t += TICK) step(targets);
    },
    step,
  };
}

/** 클라이언트 영역이 width x height 인 창 모드 게임 창. */
function gameWin(width: number, height: number, rsp: number | undefined, extra: Partial<AgentWindow> = {}): AgentWindow {
  return {
    h: 5000,
    cls: 'Arma 3',
    r: [96, 0, 96 + width + 16, height + 39],
    c: [104, 31, 104 + width, 31 + height],
    cap: true,
    min: false,
    max: false,
    mv: false,
    ...(rsp === undefined ? {} : { rsp }),
    ...extra,
  };
}

function target(win: AgentWindow | undefined, pid = 100): FocusTarget[] {
  return [{ key: `${pid}:1`, pid, label: `game${pid}`, win }];
}

function snap(btn: boolean): AgentSnapshot {
  return { area: AREA, human: -1, fg: 1, fgPid: 1, btn, procs: [] };
}

test('ResolutionGuard: 로딩 중에 줄어든 창은 게임이 바로 답하게 되고 READY_MS 뒤 한 번 알린다', () => {
  const h = harness();
  h.run(2000, target(gameWin(1600, 900, SLOW)));
  h.run(2000, target(gameWin(1168, 657, SLOW)));
  assert.deepEqual(h.sent, []);
  assert.match(h.logs[0]!, /game100 창이 게임이 바쁠 때 1600x900 에서 1168x657 로 바뀜/);
  h.run(READY_MS - TICK, target(gameWin(1168, 657, FAST)));
  assert.deepEqual(h.sent, [], '준비되기 전에는 보내지 않는다');
  h.run(TICK * 2, target(gameWin(1168, 657, FAST)));
  assert.deepEqual(h.sent, [{ hwnd: 5000, pid: 100 }]);
  assert.match(h.logs.at(-1)!, /game100 에 지금 창 크기 1168x657 를 알림/);
  h.run(CONFIRM_MS * 2, target(gameWin(1168, 657, FAST)));
  assert.equal(h.sent.length, 1, '확인된 뒤에는 다시 보내지 않는다');
});

test('ResolutionGuard: 인게임에서 바뀐 크기는 게임이 스스로 맞추므로 알리지 않는다', () => {
  const h = harness();
  h.run(READY_MS * 2, target(gameWin(1600, 900, FAST)));
  h.run(READY_MS * 3, target(gameWin(1168, 657, FAST)));
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.logs, []);
});

test('ResolutionGuard: 처음 본 크기는 게임이 그 크기로 만든 것으로 보고 알리지 않는다', () => {
  const h = harness();
  h.run(2000, target(gameWin(1168, 657, SLOW)));
  h.run(READY_MS * 3, target(gameWin(1168, 657, FAST)));
  assert.deepEqual(h.sent, []);
});

test('ResolutionGuard: 응답 시간을 아직 못 잰 때 바뀐 크기도 맞출 일로 남긴다', () => {
  const h = harness();
  h.run(1000, target(gameWin(1600, 900, undefined)));
  h.run(1000, target(gameWin(1168, 657, undefined)));
  h.run(READY_MS + TICK, target(gameWin(1168, 657, FAST)));
  assert.equal(h.sent.length, 1);
});

test('ResolutionGuard: 응답 시간을 보내지 않는 이전 헬퍼면 보내지 않는다', () => {
  const h = harness();
  h.run(1000, target(gameWin(1600, 900, undefined)));
  h.run(READY_MS * 4, target(gameWin(1168, 657, undefined)));
  assert.deepEqual(h.sent, []);
});

test('ResolutionGuard: 알린 뒤 다시 바빠지면(로딩이 이어짐) 로딩이 끝난 뒤 한 번 더 알린다', () => {
  const h = harness();
  h.run(1000, target(gameWin(1600, 900, SLOW)));
  h.run(1000, target(gameWin(1168, 657, SLOW)));
  h.run(READY_MS + TICK, target(gameWin(1168, 657, FAST)));
  assert.equal(h.sent.length, 1);
  // 메인 화면에서 알린 뒤 미션 로딩이 이어진다.
  h.run(SEND_GRACE_MS + TICK, target(gameWin(1168, 657, FAST)));
  h.run(4000, target(gameWin(1168, 657, SLOW)));
  assert.match(h.logs.at(-1)!, /다시 바빠짐/);
  h.run(READY_MS + TICK, target(gameWin(1168, 657, FAST)));
  assert.equal(h.sent.length, 2);
});

test('ResolutionGuard: 알린 바로 뒤의 늦은 답은 화면을 다시 만드는 몫으로 보고 다시 남기지 않는다', () => {
  const h = harness();
  h.run(1000, target(gameWin(1600, 900, SLOW)));
  h.run(1000, target(gameWin(1168, 657, SLOW)));
  h.run(READY_MS + TICK, target(gameWin(1168, 657, FAST)));
  assert.equal(h.sent.length, 1);
  h.step(target(gameWin(1168, 657, 400)));
  h.run(CONFIRM_MS + READY_MS * 2, target(gameWin(1168, 657, FAST)));
  assert.equal(h.sent.length, 1);
});

test('ResolutionGuard: 마우스 단추가 눌려 있거나 창을 끄는 중이면 미룬다', () => {
  const h = harness();
  h.run(1000, target(gameWin(1600, 900, SLOW)));
  h.run(1000, target(gameWin(1168, 657, SLOW)));
  h.setButton(true);
  h.run(READY_MS * 2, target(gameWin(1168, 657, FAST)));
  assert.deepEqual(h.sent, []);
  h.setButton(false);
  h.run(TICK * 2, target(gameWin(1168, 657, FAST, { mv: true })));
  assert.deepEqual(h.sent, []);
  h.run(TICK, target(gameWin(1168, 657, FAST)));
  assert.equal(h.sent.length, 1);
});

test('ResolutionGuard: 전체 화면, 최소화, 다른 클래스의 창은 보지 않는다', () => {
  const h = harness();
  for (const extra of [{ cap: false }, { min: true }, { cls: '#32770' }] as Partial<AgentWindow>[]) {
    h.run(1000, target(gameWin(1600, 900, SLOW, extra)));
    h.run(1000, target(gameWin(1168, 657, SLOW, extra)));
    h.run(READY_MS * 2, target(gameWin(1168, 657, FAST, extra)));
  }
  assert.deepEqual(h.sent, []);
});

test('ResolutionGuard: 창 핸들이 바뀌면 새 창으로 보고 처음 크기부터 다시 잰다', () => {
  const h = harness();
  h.run(1000, target(gameWin(1600, 900, SLOW)));
  h.run(1000, target(gameWin(1168, 657, SLOW, { h: 6000 })));
  h.run(READY_MS * 2, target(gameWin(1168, 657, FAST, { h: 6000 })));
  assert.deepEqual(h.sent, []);
});

test('ResolutionGuard: 한 창에 SEND_LIMIT 번을 넘게 보내지 않는다', () => {
  const h = harness();
  let size = 0;
  for (let i = 0; i < SEND_LIMIT + 3; i++) {
    const w = 1168 + (size++ % 2);
    h.run(1000, target(gameWin(w, 657, SLOW)));
    h.run(1000, target(gameWin(w + 1, 657, SLOW)));
    h.run(READY_MS + TICK, target(gameWin(w + 1, 657, FAST)));
  }
  assert.equal(h.sent.length, SEND_LIMIT);
  assert.match(h.logs.at(-1)!, /번 보내 더 안 보낸다/);
});

test('ResolutionGuard: 사라진 게임의 상태는 지운다', () => {
  const h = harness();
  h.run(1000, target(gameWin(1600, 900, SLOW)));
  h.run(1000, target(gameWin(1168, 657, SLOW)));
  h.run(TICK, []);
  // 같은 키로 다시 나타난 창은 처음 본 창이다.
  h.run(READY_MS * 2, target(gameWin(1168, 657, FAST)));
  assert.deepEqual(h.sent, []);
});
