// focusGuard.test.ts: 앞에 없는 게임 창에 비활성 알림을 보내는 판단. 헬퍼의 관찰을 손으로 만들어 넣고 명령만 본다.
//
// 실제 게임은 docs/testing.md 의 포커스 가드 시나리오가 확인한다.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { FOCUS_SETTLE_MS, FocusGuard, type FocusCommand, type FocusTarget } from '../src/tiler/focusGuard.js';
import { WindowTiler, type AgentProc, type AgentSnapshot, type AgentWindow, type MoveCommand } from '../src/tiler/windowTiler.js';

const ROOT = path.resolve('C:\\Users\\me\\.arma-mcp\\stacks');
const AREA: [number, number, number, number] = [0, 0, 2560, 1392];
const TERMINAL_PID = 18040;

function harness() {
  let now = 1_000_000;
  const sent: FocusCommand[] = [];
  const logs: string[] = [];
  const warnings: string[] = [];
  const guard = new FocusGuard({
    send: (c) => sent.push(c),
    log: (m) => logs.push(m),
    warn: (m) => warnings.push(m),
    now: () => now,
  });
  return {
    guard,
    sent,
    logs,
    warnings,
    advance(ms: number) {
      now += ms;
    },
  };
}

function gameWin(h: number, extra: Partial<AgentWindow> = {}): AgentWindow {
  return { h, cls: 'Arma 3', r: [0, 0, 1280, 696], cap: true, min: false, max: false, mv: false, rsp: 10, ...extra };
}

function target(pid: number, win: AgentWindow | undefined, label = `game${pid}`): FocusTarget {
  return { key: `${pid}:1`, pid, label, win };
}

function snap(fgPid: number | undefined, btn = false): AgentSnapshot {
  return { area: AREA, human: -1, fg: 1, fgPid, btn, procs: [] };
}

test('FocusGuard: 뒤에서 응답하는 창에는 한 번만 알린다', () => {
  const h = harness();
  const t = [target(100, gameWin(5000))];
  h.guard.onSnapshot(snap(TERMINAL_PID), t);
  h.advance(FOCUS_SETTLE_MS - 1);
  h.guard.onSnapshot(snap(TERMINAL_PID), t);
  assert.deepEqual(h.sent, []);
  h.advance(1);
  h.guard.onSnapshot(snap(TERMINAL_PID), t);
  assert.deepEqual(h.sent, [{ hwnd: 5000, pid: 100 }]);
  h.guard.onResult(5000, true, null);
  for (let i = 0; i < 100; i++) {
    h.advance(1000);
    h.guard.onSnapshot(snap(TERMINAL_PID), t);
  }
  assert.equal(h.sent.length, 1);
  assert.equal(h.logs.length, 1);
});

test('FocusGuard: 앞에 왔다가 뒤로 간 창은 다시 응답을 확인한다', () => {
  const h = harness();
  const t = [target(100, gameWin(5000))];
  for (let i = 0; i < 2; i++) {
    h.guard.onSnapshot(snap(100), t);
    h.advance(FOCUS_SETTLE_MS * 2);
    h.guard.onSnapshot(snap(100), t);
    h.guard.onSnapshot(snap(TERMINAL_PID), t);
    assert.equal(h.sent.length, i);
    h.advance(FOCUS_SETTLE_MS);
    h.guard.onSnapshot(snap(TERMINAL_PID), t);
    assert.equal(h.sent.length, i + 1);
    h.guard.onResult(5000, true, null);
  }
});

test('FocusGuard: 알릴 수 없는 동안은 대기 시간에 넣지 않는다', () => {
  const h = harness();
  const t = [target(100, gameWin(5000))];
  h.guard.onSnapshot(snap(TERMINAL_PID), t);
  for (const block of [snap(undefined), snap(0), snap(TERMINAL_PID, true)]) {
    h.advance(FOCUS_SETTLE_MS);
    h.guard.onSnapshot(block, t);
    h.guard.onSnapshot(snap(TERMINAL_PID), t);
  }
  for (const win of [
    undefined, gameWin(5000, { cap: false }), gameWin(5000, { min: true }), gameWin(5000, { mv: true }),
    gameWin(5000, { cls: '#32770' }), gameWin(5000, { rsp: undefined }), gameWin(5000, { rsp: -1 }), gameWin(5000, { rsp: 100 }),
  ]) {
    h.advance(FOCUS_SETTLE_MS);
    h.guard.onSnapshot(snap(TERMINAL_PID), [target(100, win)]);
    h.guard.onSnapshot(snap(TERMINAL_PID), t);
  }
  assert.deepEqual(h.sent, []);
  h.advance(FOCUS_SETTLE_MS);
  h.guard.onSnapshot(snap(TERMINAL_PID), t);
  assert.deepEqual(h.sent, [{ hwnd: 5000, pid: 100 }]);
});

test('FocusGuard: 전송 직전에 건너뛴 경우에만 같은 창을 다시 확인한다', () => {
  const h = harness();
  const t = [target(100, gameWin(5000))];
  for (const why of ['button', 'foreground', 'owner']) {
    h.guard.onSnapshot(snap(TERMINAL_PID), t);
    h.advance(FOCUS_SETTLE_MS);
    h.guard.onSnapshot(snap(TERMINAL_PID), t);
    h.guard.onResult(5000, false, why);
  }
  assert.equal(h.sent.length, 3);
  assert.deepEqual(h.warnings, []);
});

test('FocusGuard: 첫 창이 끝났다고 답하기 전에는 둘째 창에도 보내지 않는다', () => {
  const h = harness();
  const t = [target(100, gameWin(5000)), target(200, gameWin(6000))];
  h.guard.onSnapshot(snap(TERMINAL_PID), t);
  h.advance(FOCUS_SETTLE_MS);
  h.guard.onSnapshot(snap(TERMINAL_PID), t);
  h.guard.onResult(6000, true, null);
  h.advance(60_000);
  h.guard.onSnapshot(snap(TERMINAL_PID), t);
  assert.deepEqual(h.sent, [{ hwnd: 5000, pid: 100 }]);
  h.guard.onResult(5000, true, null);
  h.guard.onSnapshot(snap(TERMINAL_PID), t);
  assert.deepEqual(h.sent[1], { hwnd: 6000, pid: 200 });
});

test('FocusGuard: 시간 초과나 전송 실패 뒤에는 해당 프로세스가 사라질 때까지 멈춘다', () => {
  for (const why of ['timeout', 'send 0', 'send 5']) {
    const h = harness();
    const t = [target(100, gameWin(5000)), target(200, gameWin(6000))];
    h.guard.onSnapshot(snap(TERMINAL_PID), t);
    h.advance(FOCUS_SETTLE_MS);
    h.guard.onSnapshot(snap(TERMINAL_PID), t);
    h.guard.onResult(5000, false, why);
    h.guard.onSnapshot(snap(100), t);
    h.guard.onSnapshot(snap(TERMINAL_PID), [target(100, undefined), t[1]!]);
    h.guard.onSnapshot(snap(TERMINAL_PID), t);
    h.advance(60_000);
    h.guard.onSnapshot(snap(TERMINAL_PID), t);
    assert.equal(h.sent.length, 1);
    assert.equal(h.warnings.length, 1);
    h.guard.onSnapshot(snap(TERMINAL_PID), t.slice(1));
    assert.deepEqual(h.sent[1], { hwnd: 6000, pid: 200 });
  }
});

function stackProc(pid: number, start: number, stack: string, w: AgentWindow): AgentProc {
  const cmd = `arma3_x64.exe -profiles="${path.join(ROOT, stack, 'client1')}" -name=${stack}_c1 -window`;
  return { pid, start, cmd, wins: [w] };
}

test('WindowTiler.focusTargets: 대상 스택 게임만 내고 tile=false 면 창을 옮기지 않는다', () => {
  const moves: MoveCommand[] = [];
  const tiler = new WindowTiler({ stacksRoot: ROOT, stacks: ['llm*'], tile: false, move: (m) => moves.push(m), now: () => 1 });
  const procs = [
    stackProc(100, 1, 'llm2', gameWin(5000, { r: [10, 10, 1290, 706] })),
    stackProc(200, 2, 'llm3', gameWin(6000, { r: [50, 50, 1330, 746] })),
    stackProc(300, 3, 'fov', gameWin(7000)),
    { pid: 400, start: 4, cmd: 'arma3_x64.exe -mod=@CBA_A3', wins: [gameWin(8000)] },
  ];
  const s: AgentSnapshot = { area: AREA, human: -1, fg: 1, fgPid: TERMINAL_PID, btn: false, procs };
  tiler.onSnapshot(s);
  const targets = tiler.focusTargets(s);
  assert.deepEqual(
    targets.map((t) => [t.key, t.label, t.win?.h]),
    [
      ['100:1', 'llm2_c1', 5000],
      ['200:2', 'llm3_c1', 6000],
    ],
  );
  assert.deepEqual(moves, []);
  // 옮기지 않아도 상태 조회에는 지금 창 모드인지가 나오고 칸은 없다.
  assert.deepEqual(
    tiler.windows().map((w) => [w.label, w.slot, w.windowed]),
    [
      ['llm2_c1', null, true],
      ['llm3_c1', null, true],
    ],
  );
});

test('FocusGuard: once 게임은 창마다 한 번만, 브리지 DLL 이 없을 때만 보내게 한다', () => {
  const h = harness();
  const once = (pid: number, w: AgentWindow): FocusTarget => ({ ...target(pid, w), once: true });
  const step = (fgPid: number, t: FocusTarget[]) => {
    h.guard.onSnapshot(snap(fgPid), t);
    h.advance(FOCUS_SETTLE_MS);
    h.guard.onSnapshot(snap(fgPid), t);
  };
  const a = [once(100, gameWin(5000))];
  step(TERMINAL_PID, a);
  assert.deepEqual(h.sent, [{ hwnd: 5000, pid: 100, noBridge: true }]);
  h.guard.onResult(5000, true, null);
  // 앞으로 왔다가 뒤로 가도 다시 보내지 않는다. Windows 가 비활성 알림을 보낸다.
  step(100, a);
  step(TERMINAL_PID, a);
  assert.equal(h.sent.length, 1);
  // 빠르게 응답하면서 앞에 있던 게임은 처음부터 보내지 않는다.
  const b = [once(200, gameWin(6000))];
  step(200, b);
  step(TERMINAL_PID, b);
  assert.equal(h.sent.length, 1);
  // 로딩 중(느린 응답)에 앞에 있던 게임은 보낸다.
  const slow = [once(300, gameWin(7000, { rsp: 900 }))];
  step(300, slow);
  const c = [once(300, gameWin(7000))];
  step(TERMINAL_PID, c);
  assert.equal(h.sent.length, 2);
  h.guard.onResult(7000, false, 'bridge');
  step(TERMINAL_PID, c);
  assert.equal(h.sent.length, 2);
  assert.deepEqual(h.warnings, []);
});

test('FocusGuard: 모듈 목록을 못 읽은 once 게임은 다섯 번까지만 다시 묻는다', () => {
  const h = harness();
  const t: FocusTarget[] = [{ ...target(100, gameWin(5000)), once: true }];
  for (let i = 0; i < 20; i++) {
    const before = h.sent.length;
    h.guard.onSnapshot(snap(TERMINAL_PID), t);
    h.advance(FOCUS_SETTLE_MS);
    h.guard.onSnapshot(snap(TERMINAL_PID), t);
    if (h.sent.length > before) h.guard.onResult(5000, false, 'modules');
  }
  assert.equal(h.sent.length, 5);
  assert.deepEqual(h.warnings, []);
});

test('WindowTilerService: 직접 띄운 게임, 프로파일링 exe, 서버를 헬퍼에 알리고 브리지 없는 클라에만 비활성 알림을 묻는다', async (t) => {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { WindowTilerService } = await import('../src/tiler/tilerService.js');
  const dir = mkdtempSync(path.join(tmpdir(), 'startupfocus-'));
  const temp = path.resolve('C:\\Temp\\games');
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const written: string[] = [];
  stdin.on('data', (b: Buffer) => written.push(...b.toString('utf8').split('\n').filter(Boolean)));
  const child = Object.assign(new EventEmitter(), { stdin, stdout, pid: 4242, exitCode: null, kill: () => true });
  const service = new WindowTilerService({
    stacksRoot: ROOT,
    stacks: [],
    tile: false,
    returnFocus: true,
    releaseKeys: true,
    testRoots: [temp],
    stateFile: path.join(dir, 'window-tiler.json'),
    spawnAgent: async () => child as never,
  });
  try {
    service.start();
    await new Promise((r) => setImmediate(r));
    const p = (pid: number, cmd: string, extra: object = {}) => ({ pid, start: now - pid, image: 'arma3_x64.exe', cmd, wins: [gameWin(pid * 10)], ...extra });
    const s = {
      t: 'snap', area: AREA, human: -1, fg: 1, fgPid: TERMINAL_PID, btn: false,
      procs: [
        p(1, `arma3_x64.exe -window -profiles=${temp}\\c1`),
        p(2, 'arma3_x64.exe -window'),
        p(3, `arma3server_x64.exe -profiles=${temp}\\srv`, { srv: true }),
      ],
      aux: [p(4, `arma3profiling_x64.exe -window -profiles=${temp}\\c2`)],
    };
    const observe = () => stdout.write(JSON.stringify(s) + '\n');
    observe();
    assert.deepEqual(written.splice(0), ['quiet 1 999999', 'quiet 3 999997', 'quiet 4 999996']);
    now += FOCUS_SETTLE_MS;
    observe();
    // 한 번에 한 게임에만 묻는다.
    assert.deepEqual(written.splice(0), ['deact 10 1 nobridge']);
    stdout.write(JSON.stringify({ t: 'focus', op: 'deact', h: 10, ok: false, why: 'bridge' }) + '\n');
    observe();
    assert.deepEqual(written.splice(0), ['deact 40 4 nobridge']);
  } finally {
    stdin.on('finish', () => child.emit('exit', 0));
    await service.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WindowTilerService: 직접 켠 경우만 비활성 알림을 보내고 시간 초과 뒤 멈춘다', async (t) => {
  const { log } = await import('../src/log.js');
  const warn = t.mock.method(log, 'warn', () => {});
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { WindowTilerService } = await import('../src/tiler/tilerService.js');
  for (const focusGuard of [undefined, false, true]) {
    const dir = mkdtempSync(path.join(tmpdir(), 'focusguard-'));
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const written: string[] = [];
    stdin.on('data', (b: Buffer) => written.push(...b.toString('utf8').split('\n').filter(Boolean)));
    const child = Object.assign(new EventEmitter(), { stdin, stdout, pid: 4242, exitCode: null, kill: () => true });
    const service = new WindowTilerService({
      stacksRoot: ROOT,
      stacks: [],
      focusGuard,
      tile: false,
      stateFile: path.join(dir, 'window-tiler.json'),
      spawnAgent: async () => child as never,
    });
    try {
      service.start();
      await new Promise((r) => setImmediate(r));
      const s = { t: 'snap', area: AREA, human: -1, fg: 1, fgPid: TERMINAL_PID, btn: false, procs: [stackProc(100, 1, 'llm4', gameWin(5000))] };
      const observe = () => stdout.write(JSON.stringify(s) + '\n');
      observe();
      now += FOCUS_SETTLE_MS;
      observe();
      assert.deepEqual(written, focusGuard ? ['deact 5000 100'] : []);
      if (focusGuard) {
        stdout.write(JSON.stringify({ t: 'focus', op: 'deact', h: 5000, ok: false, why: 'timeout' }) + '\n');
        s.procs.push(stackProc(200, 2, 'llm2', gameWin(6000)));
        observe();
        now += 60_000;
        observe();
        assert.deepEqual(written, ['deact 5000 100']);
        assert.equal(warn.mock.callCount(), 1);
      }
    } finally {
      stdin.on('finish', () => child.emit('exit', 0));
      await service.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
