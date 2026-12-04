// dialogGuard.test.ts: 데몬이 띄운 게임에 뜬 Windows 메시지 창을 기록하고 누르는 판단.
// 헬퍼의 관찰을 손으로 만들어 넣고 누르기 명령과 기록만 본다.
//
// 헬퍼가 실제 메시지 창을 읽고 누르는 것과 실제 게임은 docs/testing.md 의 메시지 창 시나리오가 확인한다.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  DialogGuard,
  MAX_PRESSES,
  PER_GAME_LIMIT,
  RETRY_MS,
  TEXT_WAIT_MS,
  type DialogTarget,
  type DismissCommand,
} from '../src/tiler/dialogGuard.js';
import { DIALOG_CLASS, WindowTiler, type AgentDialog, type AgentWindow } from '../src/tiler/windowTiler.js';
import { attachGameDialogs, describeDialog, watchBlockingDialog, type GameDialogInfo } from '../src/tiler/tilerService.js';

const REQUIRES = "Addon 'ampv_c_lk' requires addon 'rhsusf_c_heavyweapons'";

function harness(opts: { dismiss?: boolean } = {}) {
  let now = 1_000_000;
  const sent: DismissCommand[] = [];
  const logs: string[] = [];
  const warns: string[] = [];
  const guard = new DialogGuard({
    ...opts,
    send: (c) => sent.push(c),
    log: (m) => logs.push(m),
    warn: (m) => warns.push(m),
    now: () => now,
  });
  return {
    guard,
    sent,
    logs,
    warns,
    advance(ms: number) {
      now += ms;
    },
    now: () => now,
  };
}

const OK_BOX: AgentDialog = { mb: true, title: 'Arma 3', text: REQUIRES, btns: [[2, '확인']] };
const YES_NO: AgentDialog = { mb: true, title: 'Arma 3', text: 'Continue?', btns: [[6, '예(&Y)'], [7, '아니요(&N)']] };
/** Arma 시작 화면 창. 대화 상자 클래스지만 제목 표시줄이 없고 글 없는 버튼 10개다(2.22 실측). */
const SPLASH: AgentDialog = { mb: false, title: 'Arma 3', text: '', btns: Array.from({ length: 10 }, (_, i) => [1000 + i, ''] as [number, string]) };

function dialogWin(h: number, dlg: AgentDialog | undefined): AgentWindow {
  return { h, cls: DIALOG_CLASS, r: [100, 100, 500, 260], cap: true, min: false, max: false, mv: false, ...(dlg ? { dlg } : {}) };
}

function gameWin(h: number): AgentWindow {
  return { h, cls: 'Arma 3', r: [0, 0, 1280, 696], cap: true, min: false, max: false, mv: false };
}

function target(wins: AgentWindow[], pid = 100, stack = 'default'): DialogTarget {
  return { key: `${pid}:1`, pid, stack, label: `${stack}_c1`, wins };
}

test('DialogGuard: 버튼 하나짜리 창은 본문을 읽은 첫 관찰에 그 버튼을 누른다', () => {
  const h = harness();
  h.guard.onSnapshot([target([gameWin(1), dialogWin(50, OK_BOX)])]);
  assert.deepEqual(h.sent, [{ hwnd: 50, pid: 100, button: 2 }]);
  const [d] = h.guard.list();
  assert.equal(d!.state, 'dismissing');
  assert.equal(d!.pressed, '확인');
  assert.equal(d!.missingAddon, 'rhsusf_c_heavyweapons');
  assert.match(h.logs[0]!, /메시지 창: default_c1\(스택 default, pid 100\) "Arma 3" Addon 'ampv_c_lk'/);
  // 창이 사라지면 데몬이 닫은 것으로 남는다.
  h.advance(250);
  h.guard.onSnapshot([target([gameWin(1)])]);
  const [after] = h.guard.list();
  assert.equal(after!.state, 'dismissed');
  assert.equal(after!.closedAt, h.now());
  assert.equal(h.guard.blocking('default'), null);
  assert.equal(h.sent.length, 1);
});

test('DialogGuard: 본문을 못 읽었으면 잠깐 기다렸다가 누르고, 늦게 읽은 본문을 채운다', () => {
  const h = harness();
  const blank: AgentDialog = { mb: true, title: 'Arma 3', text: '', btns: [[2, '']] };
  h.guard.onSnapshot([target([dialogWin(50, blank)])]);
  assert.equal(h.sent.length, 0);
  h.advance(TEXT_WAIT_MS - 1);
  h.guard.onSnapshot([target([dialogWin(50, blank)])]);
  assert.equal(h.sent.length, 0);
  h.advance(1);
  h.guard.onSnapshot([target([dialogWin(50, blank)])]);
  assert.equal(h.sent.length, 1);
  h.advance(100);
  h.guard.onSnapshot([target([dialogWin(50, OK_BOX)])]);
  assert.equal(h.guard.list()[0]!.text, REQUIRES);
});

test('DialogGuard: 안 닫히면 간격마다 다시 누르고, 한도를 넘기면 실패로 남겨 막힌 창으로 알린다', () => {
  const h = harness();
  const t = [target([dialogWin(50, OK_BOX)])];
  h.guard.onSnapshot(t);
  h.advance(RETRY_MS - 1);
  h.guard.onSnapshot(t);
  assert.equal(h.sent.length, 1);
  for (let i = 1; i < MAX_PRESSES; i++) {
    h.advance(RETRY_MS);
    h.guard.onSnapshot(t);
  }
  assert.equal(h.sent.length, MAX_PRESSES);
  assert.equal(h.guard.blocking('default'), null);
  h.advance(RETRY_MS);
  h.guard.onSnapshot(t);
  assert.equal(h.sent.length, MAX_PRESSES);
  assert.equal(h.guard.blocking('default')!.state, 'failed');
  assert.match(h.warns.at(-1)!, /번 눌러도 안 닫힘/);
  h.advance(RETRY_MS * 5);
  h.guard.onSnapshot(t);
  assert.equal(h.sent.length, MAX_PRESSES);
});

test('DialogGuard: 버튼이 여럿이면 누르지 않고 열린 채로 알린다. 사람이 닫으면 closed 다', () => {
  const h = harness();
  h.guard.onSnapshot([target([dialogWin(60, YES_NO)])]);
  h.advance(RETRY_MS * 3);
  h.guard.onSnapshot([target([dialogWin(60, YES_NO)])]);
  assert.deepEqual(h.sent, []);
  const b = h.guard.blocking('default');
  assert.equal(b!.state, 'open');
  assert.deepEqual(b!.buttons, ['예(Y)', '아니요(N)']);
  assert.equal(h.guard.blocking('other'), null);
  assert.equal(h.warns.length, 1);
  assert.match(h.warns[0]!, /버튼 2개라 고르는 일/);
  h.guard.onSnapshot([target([])]);
  assert.equal(h.guard.list()[0]!.state, 'closed');
  assert.equal(h.guard.blocking('default'), null);
});

test('DialogGuard: dismiss 가 false 면 누르지 않고 알리기만 한다', () => {
  const h = harness({ dismiss: false });
  h.guard.onSnapshot([target([dialogWin(50, OK_BOX)])]);
  assert.deepEqual(h.sent, []);
  assert.equal(h.guard.blocking('default')!.text, REQUIRES);
  assert.match(h.warns[0]!, /dismissDialogs 가 false/);
});

test('DialogGuard: 시작 화면처럼 메시지 창 모양이 아닌 대화 상자는 기록하지도 누르지도 않는다', () => {
  const h = harness();
  h.guard.onSnapshot([target([dialogWin(40, SPLASH), dialogWin(41, undefined)])]);
  h.advance(RETRY_MS * 3);
  h.guard.onSnapshot([target([dialogWin(40, SPLASH), dialogWin(41, undefined)])]);
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.guard.list(), []);
  assert.equal(h.guard.blocking('default'), null);
  assert.deepEqual(h.logs, []);
});

test('DialogGuard: 한 게임에서 한도를 넘게 누르면 그 뒤 창은 누르지 않는다', () => {
  const h = harness();
  for (let i = 0; i < PER_GAME_LIMIT; i++) {
    h.guard.onSnapshot([target([dialogWin(1000 + i, OK_BOX)])]);
    h.advance(100);
  }
  assert.equal(h.sent.length, PER_GAME_LIMIT);
  h.guard.onSnapshot([target([dialogWin(9999, OK_BOX)])]);
  assert.equal(h.sent.length, PER_GAME_LIMIT);
  assert.match(h.warns.at(-1)!, /넘게 누름/);
  // 다른 게임은 따로 센다.
  h.guard.onSnapshot([target([dialogWin(9999, OK_BOX)]), target([dialogWin(7000, OK_BOX)], 200, 'llm')]);
  assert.equal(h.sent.at(-1)!.pid, 200);
});

test('DialogGuard: list 는 스택과 시각으로 거르고 열린 창은 늘 넣는다. 오래된 기록은 50개까지만 남긴다', () => {
  const h = harness();
  h.guard.onSnapshot([target([dialogWin(60, YES_NO)], 100, 'a')]);
  h.advance(1000);
  const since = h.now();
  h.guard.onSnapshot([target([dialogWin(60, YES_NO)], 100, 'a'), target([dialogWin(70, OK_BOX)], 200, 'b')]);
  assert.equal(h.guard.list({ stack: 'b' }).length, 1);
  // a 의 창은 since 앞에 봤지만 아직 열려 있다.
  assert.equal(h.guard.list({ since }).length, 2);
  for (let i = 0; i < 60; i++) {
    h.advance(100);
    h.guard.onSnapshot([target([dialogWin(60, YES_NO)], 100, 'a'), target([dialogWin(5000 + i, OK_BOX)], 200, 'b')]);
  }
  const all = h.guard.list();
  // 50개 기록 밖으로 밀려난 열린 창도 들어간다.
  assert.ok(all.some((d) => d.stack === 'a' && d.closedAt === null));
  assert.ok(all.length <= 51);
});

test('DialogGuard: 누르기 실패는 남기고, 창이 이미 닫혀 주인이 다르면 넘어간다', () => {
  const h = harness();
  h.guard.onSnapshot([target([dialogWin(50, OK_BOX)])]);
  h.guard.onDismissResult(50, false, 'owner');
  assert.equal(h.warns.length, 0);
  h.guard.onDismissResult(50, false, 'post 5');
  assert.match(h.warns[0]!, /누르기 실패: default_c1 \(post 5\)/);
});

test('WindowTiler: 메시지 창은 게임 창으로 고르지 않는다. 시작 화면 대화 상자는 전처럼 고를 수 있다', () => {
  const root = path.resolve('C:\\Users\\me\\.arma-mcp\\stacks');
  const tiler = new WindowTiler({ stacksRoot: root, stacks: [], tile: false, move: () => {} });
  tiler.noteLaunched({ pid: 100, stack: 'default', label: 'c1' });
  const splash = dialogWin(1, SPLASH);
  splash.cap = false;
  const s = { area: [0, 0, 2560, 1392] as [number, number, number, number], human: -1, procs: [{ pid: 100, start: 0, wins: [splash] }] };
  tiler.onSnapshot(s);
  assert.equal(tiler.focusTargets(s)[0]!.win?.h, 1);
});

test('WindowTiler: 메시지 창은 게임 창으로 고르지 않고 dialogTargets 에는 모든 창이 들어간다', () => {
  const root = path.resolve('C:\\Users\\me\\.arma-mcp\\stacks');
  const tiler = new WindowTiler({ stacksRoot: root, stacks: [], tile: false, move: () => {} });
  tiler.noteLaunched({ pid: 100, stack: 'default', label: 'c1' });
  // 시작 화면 창보다 큰 메시지 창이 먼저 보여도 게임 창으로 고르지 않는다.
  const splash: AgentWindow = { h: 1, cls: 'Arma 3 Splash', r: [0, 0, 400, 200], cap: false, min: false, max: false, mv: false };
  const box = dialogWin(50, OK_BOX);
  box.r = [0, 0, 600, 300];
  const s = { area: [0, 0, 2560, 1392] as [number, number, number, number], human: -1, procs: [{ pid: 100, start: 0, wins: [box, splash] }] };
  tiler.onSnapshot(s);
  assert.equal(tiler.focusTargets(s)[0]!.win?.h, 1);
  const [t] = tiler.dialogTargets(s);
  assert.equal(t!.stack, 'default');
  assert.deepEqual(t!.wins.map((w) => w.h), [50, 1]);
});

test('WindowTiler: 전용 서버는 칸에 놓지 않고 메시지 창 대상에만 넣는다', () => {
  const root = path.resolve('C:\\Users\\me\\.arma-mcp\\stacks');
  const logs: string[] = [];
  const tiler = new WindowTiler({ stacksRoot: root, stacks: [], move: () => {}, log: (m) => logs.push(m) });
  // 데몬이 띄운 default 서버(-profiles 가 stacks.root 밖)와 이름 있는 스택 서버, 사람이 띄운 서버.
  tiler.noteLaunched({ pid: 300, stack: 'default', label: 'default 서버', role: 'server' });
  const consoleWin: AgentWindow = { h: 9, cls: 'ConsoleWindowClass', r: [0, 0, 1200, 800], cap: true, min: false, max: false, mv: false };
  const procs = [
    { pid: 300, start: 0, srv: true, cmd: 'arma3server_x64.exe -profiles="D:\\srv\\profiles"', wins: [consoleWin, dialogWin(51, OK_BOX)] },
    { pid: 301, start: 0, srv: true, cmd: `arma3server_x64.exe -profiles="${path.join(root, 'dlgt', 'server', 'profiles')}"`, wins: [] },
    { pid: 302, start: 0, srv: true, cmd: 'arma3server_x64.exe -profiles="D:\\prod\\profiles"', wins: [dialogWin(52, OK_BOX)] },
  ];
  const s = { area: [0, 0, 2560, 1392] as [number, number, number, number], human: -1, procs };
  tiler.onSnapshot(s);
  assert.deepEqual(tiler.windows(), []);
  const targets = tiler.dialogTargets(s);
  assert.deepEqual(targets.map((t) => [t.pid, t.stack, t.label]), [
    [300, 'default', 'default 서버'],
    [301, 'dlgt', 'dlgt 서버'],
  ]);
  assert.ok(logs.some((l) => /무시: pid 302/.test(l)));
  // 서버가 끝나면 대상에서 빠진다.
  const later = { ...s, procs: [procs[1]!] };
  tiler.onSnapshot(later);
  assert.deepEqual(tiler.dialogTargets(later).map((t) => t.pid), [301]);
});

test('watchBlockingDialog: 헬퍼가 돌지 않으면 끊지 않는다', async () => {
  const w = watchBlockingDialog('default', 10);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(w.signal.aborted, false);
  assert.equal(w.dispose(), null);
});

function info(over: Partial<GameDialogInfo>): GameDialogInfo {
  return {
    stack: 'default',
    label: 'default_c1',
    pid: 100,
    title: 'Arma 3',
    text: REQUIRES,
    buttons: ['확인'],
    state: 'dismissed',
    pressed: '확인',
    missingAddon: 'rhsusf_c_heavyweapons',
    seenAt: '2026-12-04T00:00:00.000Z',
    closedAt: '2026-12-04T00:00:00.300Z',
    ...over,
  };
}

test('describeDialog: 누른 버튼, 막힌 상태, 빠진 애드온을 한 줄로 쓴다', () => {
  assert.equal(
    describeDialog(info({})),
    "게임 메시지 창(default_c1, 데몬이 '확인' 버튼을 눌러 닫음): " + REQUIRES +
      '. 빠진 애드온: rhsusf_c_heavyweapons. 이 애드온이 든 모드를 모드 목록에 넣으면 이 창이 안 뜬다',
  );
  const open = describeDialog(info({ state: 'open', text: 'Continue?\r\nReally?', buttons: ['예(Y)', '아니요(N)'], missingAddon: undefined, pressed: undefined }));
  assert.equal(open, '게임 메시지 창(default_c1, 열려 있어 게임이 멈춤, 버튼: 예(Y), 아니요(N)): Continue? Really?');
});

test('attachGameDialogs: 헬퍼가 돌지 않으면 결과를 바꾸지 않는다', () => {
  const out = { ok: true, warnings: ['a'] };
  assert.deepEqual(attachGameDialogs(out, 'default', 0), { ok: true, warnings: ['a'] });
});
