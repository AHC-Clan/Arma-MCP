// startupFocus.test.ts: 켜지는 시험 게임을 고르고 헬퍼에 알리는 판단. 헬퍼의 관찰을 손으로 만들어 넣고 명령만 본다.
//
// 앞 창을 되돌리는 일과 사람이 고른 것인지 가르는 일은 C# 헬퍼가 한다. 실제 게임은 docs/testing.md 의 시나리오가 확인한다.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { STARTUP_MS, StartupFocus, type QuietCommand } from '../src/tiler/startupFocus.js';
import { TestGames, isTestGameCommand, type TestGame } from '../src/tiler/testGames.js';
import type { AgentProc, AgentSnapshot, AgentWindow } from '../src/tiler/windowTiler.js';

const TEMP = path.resolve('C:\\Users\\me\\AppData\\Local\\Temp');
const EXE = '"G:\\Arma 3\\arma3_x64.exe"';
const AREA: [number, number, number, number] = [0, 0, 2560, 1392];

function win(h: number, cls = 'Arma 3'): AgentWindow {
  return { h, cls, r: [0, 0, 1280, 696], cap: true, min: false, max: false, mv: false, rsp: 10 };
}

function proc(pid: number, cmd: string | undefined, extra: Partial<AgentProc> = {}): AgentProc {
  return { pid, start: 1000 + pid, image: 'arma3_x64.exe', ...(cmd === undefined ? {} : { cmd }), wins: [win(pid * 10)], ...extra };
}

function snap(procs: AgentProc[], aux?: AgentProc[]): AgentSnapshot {
  return { area: AREA, human: -1, fg: 1, fgPid: 18040, btn: false, procs, ...(aux ? { aux } : {}) };
}

test('isTestGameCommand: 임시 폴더 프로필의 창 모드 클라와 전용 서버만 고른다', () => {
  const temp = `-profiles=${TEMP}\\t\\c1`;
  assert.equal(isTestGameCommand(`${EXE} -window ${temp}`, false, [TEMP]), true);
  assert.equal(isTestGameCommand(`${EXE} -window "${temp}"`, false, [TEMP]), true);
  // 다른 데몬이 임시 폴더에 띄운 클라도 앞 창을 빼앗는다.
  assert.equal(isTestGameCommand(`${EXE} -window -profiles=${TEMP}\\iso\\llm\\client1 -name=llm_c1`, false, [TEMP]), true);
  assert.equal(isTestGameCommand(`${EXE} ${temp}`, false, [TEMP]), false);
  assert.equal(isTestGameCommand(`${EXE} -config=a.cfg ${temp}`, true, [TEMP]), true);
  // 사람이 켠 게임과 서버
  assert.equal(isTestGameCommand(`${EXE} -window`, false, [TEMP]), false);
  assert.equal(isTestGameCommand(`${EXE} -window -profiles=D:\\Arma\\me`, false, [TEMP]), false);
  assert.equal(isTestGameCommand(`${EXE} -config=a.cfg -profiles=D:\\srv`, true, [TEMP]), false);
  assert.equal(isTestGameCommand(`${EXE} -window ${temp}`, false, []), false);
});

test('TestGames: 타일러가 보는 게임, 직접 띄운 게임, 프로파일링 exe, 서버를 고르고 판정을 기억한다', () => {
  const games = new TestGames({ roots: [TEMP], known: (p) => (p.pid === 1 ? 'llm_c1' : null) });
  const procs = [
    proc(1, `${EXE} -window`),
    proc(2, `${EXE} -window -name=mg_c1 -profiles=${TEMP}\\c1`),
    proc(3, `${EXE} -window`),
    proc(4, `${EXE} -profiles=${TEMP}\\srv`, { srv: true, wins: [win(40, '#32770')] }),
  ];
  const aux = [proc(5, `${EXE} -window -name=adm -profiles=${TEMP}\\p`, { image: 'arma3profiling_x64.exe', wins: [win(50, '#32770')] })];
  const seen = (list: TestGame[]) => list.map((g) => [g.pid, g.label, g.server, g.win?.h ?? null]);
  const want = [[1, 'llm_c1', false, 10], [2, 'mg_c1', false, 20], [4, '서버', true, null], [5, 'adm', false, null]];
  assert.deepEqual(seen(games.list(snap(procs, aux))), want);
  // 헬퍼는 명령줄을 한 번만 보낸다.
  const later = procs.map((p) => ({ ...p, cmd: undefined }) as AgentProc);
  assert.deepEqual(seen(games.list(snap(later, aux))), want);
  // 같은 pid 가 다른 프로세스에 다시 쓰이면 새로 가른다. 이전 헬퍼는 aux 를 보내지 않는다.
  assert.deepEqual(seen(games.list(snap([proc(2, undefined, { start: 9999 })]))), []);
});

function harness(now = 10_000) {
  const h = { now, sent: [] as QuietCommand[], logs: [] as string[], warnings: [] as string[] };
  const focus = new StartupFocus({
    send: (c) => h.sent.push(c),
    log: (m) => h.logs.push(m),
    warn: (m) => h.warnings.push(m),
    now: () => h.now,
  });
  return Object.assign(h, { focus });
}

function game(pid: number, start: number): TestGame {
  return { key: `${pid}:${start}`, pid, start, label: `game${pid}`, server: false, win: undefined };
}

test('StartupFocus: 켜지는 게임은 한 번만 알리고 오래된 게임은 알리지 않는다', () => {
  const h = harness(STARTUP_MS + 5000);
  const games = [game(1, 5000), game(2, 5001), game(3, h.now), game(4, 0)];
  h.focus.onSnapshot(games);
  h.focus.onSnapshot(games);
  assert.deepEqual(h.sent, [{ pid: 2, start: 5001 }, { pid: 3, start: h.now }]);
  // 헬퍼가 다시 뜨면 켜지는 중인 게임을 다시 알린다.
  h.now += 10;
  h.focus.reset();
  h.focus.onSnapshot(games);
  assert.deepEqual(h.sent.slice(2), [{ pid: 3, start: h.now - 10 }]);
});

test('StartupFocus: 되돌린 것은 적고, 돌아갈 창이 없거나 사람이 옮긴 것은 경고하지 않는다', () => {
  const h = harness();
  h.focus.onSnapshot([game(1, 9000)]);
  h.focus.onRefocus(1, true, 12, null);
  h.focus.onRefocus(1, false, 0, 'none');
  h.focus.onRefocus(1, false, 3, 'moved');
  assert.equal(h.logs.length, 1);
  assert.match(h.logs[0]!, /game1 pid 1.*12 ms/);
  assert.deepEqual(h.warnings, []);
  h.focus.onRefocus(1, false, 120, 'denied');
  assert.equal(h.warnings.length, 1);
  h.focus.onPicked(1);
  assert.equal(h.logs.length, 2);
});
