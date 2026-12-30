// crashGuard.test.ts: 시험 게임의 크래시를 가려 기록하고 Crash Reporter 창을 닫는 판단.
// 헬퍼의 관찰을 손으로 만들어 넣고 닫기 명령과 기록만 본다.
//
// 헬퍼가 실제 창을 읽고 닫는 것은 docs/testing.md 의 크래시 시나리오가 확인한다.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { CrashSource, GameCrash } from '../src/crash/crashReports.js';
import { CrashGuard, EXTERNAL_WAIT_MS, MAX_CLOSES, RETRY_MS, parseCrashReport, type CloseCommand } from '../src/tiler/crashGuard.js';
import { EXTERNAL_STACK, type AgentCrash, type KnownGame } from '../src/tiler/windowTiler.js';

const STACKS = path.resolve('C:\\Users\\me\\.arma-mcp\\stacks');
const TEMP = path.resolve('C:\\Users\\me\\AppData\\Local\\Temp');
const T0 = 1_000_000;

/** 2.22 의 창에서 읽은 보고서 글. 줄 끝은 CRLF 이고 파일 경로에 / 와 \ 가 섞여 있다. */
function report(opts: { dir: string; profiles?: string | null; name?: string; exe?: string; head?: string }): string {
  const files = opts.dir.replace(/\\/g, '/');
  const profiles = opts.profiles === undefined ? opts.dir : opts.profiles;
  return [
    ...(opts.head ? [opts.head] : []),
    'This report includes files that may contain personal information. For more information about how we process your personal data, please visit',
    ' https://www.bohemia.net/privacy-policy.',
    '',
    'Following files will be included in the report (if they exist):',
    `\t${opts.dir}/dxDiag.txt`,
    `\t${files}/Arma3_x64_2026-12-30_10-07-13.rpt`,
    `\t${files}/Arma3_x64_2026-12-30_10-07-13.rpt`,
    `\t${files}/Arma3_x64_2026-12-30_10-07-13.mdmp`,
    '',
    'In addition, following summary information will also be included in the report.',
    '',
    'User: PC\\me',
    'Mode: Client',
    'Version: 2.22.154258',
    `Command line: "D:\\Steam\\Arma 3\\${opts.exe ?? 'Arma3_x64.exe'}" -skipIntro` +
      `${profiles ? ` -profiles="${profiles}"` : ''}${opts.name ? ` -name=${opts.name}` : ''} -window -mod="D:\\mods\\@a;D:\\mods\\@b"`,
    '',
    'OS: Windows',
    'RAM: 0 MB',
    '',
    '',
    'Exception: SEH exception thrown. Exception code: 0xdead at 0x7ffc92e156ca',
    '',
  ].join('\r\n');
}

function harness(opts: { dismiss?: boolean; stacks?: string[]; roots?: string[] } = {}) {
  let now = T0;
  const sent: CloseCommand[] = [];
  const logs: string[] = [];
  const warns: string[] = [];
  const recs: GameCrash[] = [];
  const analyzed: [string, CrashSource][] = [];
  const guard = new CrashGuard({
    stacksRoot: STACKS,
    stacks: opts.stacks ?? [],
    roots: opts.roots ?? [TEMP],
    ...(opts.dismiss !== undefined ? { dismiss: opts.dismiss } : {}),
    send: (c) => sent.push(c),
    record: (c) => {
      const rec = { id: `r${recs.length + 1}`, ...c };
      recs.push(rec);
      return rec;
    },
    analyze: (id, src) => analyzed.push([id, src]),
    log: (m) => logs.push(m),
    warn: (m) => warns.push(m),
    now: () => now,
  });
  return {
    guard,
    sent,
    logs,
    warns,
    recs,
    analyzed,
    see: (crashes: AgentCrash[], games: KnownGame[] = []) => guard.onSnapshot(crashes, games),
    advance(ms: number) {
      now += ms;
    },
    now: () => now,
  };
}

/** 창이 뜬 Crash Reporter. 헬퍼는 글을 처음 읽은 관찰에만 싣는다. */
function crash(text?: string, over: Partial<AgentCrash> = {}): AgentCrash {
  return { pid: 900, start: T0, ppid: 100, h: 77, ...(text !== undefined ? { text } : {}), ...over };
}

/** 창이 아직 없거나 전용 서버가 띄운 Crash Reporter. */
function headless(over: Partial<AgentCrash> = {}): AgentCrash {
  return { pid: 900, start: T0, ppid: 100, ...over };
}

const STACK_DIR = path.join(STACKS, 'llm', 'client1');
const RPT = path.join(STACK_DIR, 'Arma3_x64_2026-12-30_10-07-13.rpt');
const MDMP = path.join(STACK_DIR, 'Arma3_x64_2026-12-30_10-07-13.mdmp');
const GAME: KnownGame = {
  pid: 100, start: T0 - 60_000, stack: 'llm', label: 'llm_c1', server: false, cmd: `Arma3_x64.exe -profiles="${STACK_DIR}"`,
};

test('parseCrashReport: 명령줄, 역할, RPT, mdmp 를 읽고 경로 구분자를 맞춘다', () => {
  const r = parseCrashReport(report({ dir: STACK_DIR, name: 'llm_c1' }));
  assert.match(r.cmd!, /^"D:\\Steam\\Arma 3\\Arma3_x64\.exe" .*-name=llm_c1/);
  assert.deepEqual([r.rpt, r.mdmp, r.server, r.forced], [RPT, MDMP, false, false]);
  assert.deepEqual(parseCrashReport('hello'), { cmd: null, server: false, forced: false });
});

test('CrashGuard: 데몬 게임은 창이 뜨기 전에 기록하고, 창이 뜨면 글을 읽은 관찰에 바로 닫는다', () => {
  const h = harness();
  h.see([], [GAME]);
  h.see([headless()], [GAME]);
  assert.deepEqual(h.recs, [{ id: 'r1', stack: 'llm', label: 'llm_c1', role: 'client', pid: 100, crashedAt: T0, window: 'none' }]);
  assert.deepEqual(h.analyzed, [['r1', { cmd: GAME.cmd, dir: STACK_DIR }]]);
  assert.deepEqual(h.sent, []);
  h.advance(5000);
  h.see([crash()]);
  assert.equal(h.recs[0]!.window, 'open');
  assert.deepEqual(h.sent, []);
  h.advance(250);
  h.see([crash(report({ dir: STACK_DIR, name: 'llm_c1' }))]);
  assert.deepEqual(h.sent, [{ hwnd: 77, pid: 900 }]);
  assert.equal(h.recs[0]!.window, 'dismissing');
  // 창의 글에는 정확한 경로가 있다. 같은 크래시를 또 기록하지는 않는다.
  assert.equal(h.recs.length, 1);
  assert.deepEqual(h.analyzed[1]![1], { cmd: parseCrashReport(report({ dir: STACK_DIR, name: 'llm_c1' })).cmd, dir: STACK_DIR, rpt: RPT, mdmp: MDMP });
  h.advance(250);
  h.see([crash()]);
  assert.equal(h.sent.length, 1);
  h.advance(250);
  h.see([]);
  assert.equal(h.recs[0]!.window, 'dismissed');
});

test('CrashGuard: 창만 먼저 사라지고 프로세스가 남아도 닫힌 것으로 본다', () => {
  const h = harness();
  h.see([crash(report({ dir: STACK_DIR }))], [GAME]);
  h.advance(250);
  h.see([headless()]);
  assert.equal(h.recs[0]!.window, 'dismissed');
  h.see([]);
  assert.equal(h.logs.filter((l) => /창 닫힘/.test(l)).length, 1);
});

test('CrashGuard: 전용 서버의 크래시는 창이 없어도 기록한다', () => {
  const h = harness();
  const dir = path.join(STACKS, 'llm', 'server', 'profiles');
  const server: KnownGame = { ...GAME, pid: 300, label: 'llm 서버', server: true, cmd: `arma3server_x64.exe -profiles="${dir}"` };
  h.see([headless({ ppid: 300 })], [server]);
  h.advance(3000);
  h.see([]);
  assert.equal(h.recs[0]!.role, 'server');
  assert.equal(h.recs[0]!.window, 'none');
  assert.equal(h.analyzed[0]![1].dir, dir);
  assert.deepEqual(h.sent, []);
});

test('CrashGuard: 보고서 글을 못 읽은 창은 닫지 않는다. 늦게 읽으면 그때 닫는다', () => {
  const h = harness();
  h.see([crash()], [GAME]);
  h.advance(EXTERNAL_WAIT_MS * 5);
  h.see([crash()]);
  assert.deepEqual(h.sent, []);
  h.see([crash(report({ dir: STACK_DIR }))]);
  assert.equal(h.sent.length, 1);
});

test('CrashGuard: 사람이 켠 게임과 다른 프로그램의 창은 그대로 둔다', () => {
  const h = harness();
  const mine = 'C:\\Users\\me\\AppData\\Local\\Arma 3';
  const texts = [
    // 프로필 폴더를 안 주면 RPT 는 사용자 폴더에 놓인다.
    report({ dir: mine, profiles: null }),
    report({ dir: 'D:\\play\\profile' }),
    // 상대 경로는 어디인지 모른다. RPT 가 놓인 폴더로 본다.
    report({ dir: mine, profiles: 'mine' }),
    // 임시 폴더 자체나 이름이 비슷한 폴더는 그 아래가 아니다.
    report({ dir: TEMP }),
    report({ dir: `${TEMP}2\\c1` }),
    report({ dir: path.join(TEMP, 'x'), exe: 'DayZ_x64.exe' }),
    'Something else crashed',
  ];
  const all = texts.map((t, i) => crash(t, { pid: 900 + i, h: 70 + i }));
  h.see(all);
  h.advance(EXTERNAL_WAIT_MS * 3);
  h.see(all);
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.recs, []);
  assert.deepEqual(h.warns, []);
  assert.match(h.logs[0]!, /그대로 둠: pid 900/);
});

test('CrashGuard: 임시 폴더의 시험 게임은 띄운 데몬이 먼저 보도록 기다렸다가 닫는다', () => {
  const h = harness();
  const dir = path.join(TEMP, 'iso', 'stacks', 'drive', 'client1');
  h.see([crash(report({ dir, name: 'drive_c1' }))]);
  h.advance(EXTERNAL_WAIT_MS - 1);
  h.see([crash()]);
  assert.deepEqual(h.sent, []);
  h.advance(1);
  h.see([crash()]);
  assert.deepEqual(h.sent, [{ hwnd: 77, pid: 900 }]);
  assert.equal(h.recs[0]!.stack, EXTERNAL_STACK);
  assert.equal(h.recs[0]!.label, 'drive_c1');

  // 기다리는 사이 그 데몬이 닫았으면 이 데몬이 닫은 것이 아니다.
  const other = harness();
  other.see([crash(report({ dir }))]);
  other.advance(500);
  other.see([]);
  assert.deepEqual(other.sent, []);
  assert.equal(other.recs[0]!.window, 'closed');
  assert.equal(other.recs[0]!.label, 'pid 100');

  // 격리 데몬은 임시 폴더를 보지 않는다. 다른 데몬의 게임이다.
  const isolated = harness({ roots: [] });
  isolated.see([crash(report({ dir }))]);
  isolated.advance(EXTERNAL_WAIT_MS);
  isolated.see([crash()]);
  assert.deepEqual(isolated.sent, []);
  assert.deepEqual(isolated.recs, []);
});

test('CrashGuard: 부모 pid 가 데몬이 보던 게임이면 프로필 폴더가 밖이어도 그 게임이다', () => {
  const game: KnownGame = { ...GAME, stack: 'default', label: 'default_c1', cmd: null };
  const text = report({ dir: 'D:\\own\\profiles', name: 'custom' });
  const h = harness();
  h.see([], [game]);
  h.advance(2000);
  h.see([crash(text, { start: h.now() })]);
  assert.equal(h.sent.length, 1);
  assert.equal(h.recs[0]!.label, 'default_c1');

  // 오래전에 꺼진 게임의 pid 를 사람이 켠 게임이 다시 받았다.
  const reused = harness();
  reused.see([], [game]);
  reused.advance(60_000);
  reused.see([crash(text, { start: reused.now() })]);
  assert.deepEqual(reused.sent, []);
  // Crash Reporter 보다 늦게 시작한 게임은 부모가 아니다.
  const later = harness();
  later.see([crash(text)], [{ ...game, start: T0 + 1 }]);
  assert.deepEqual(later.sent, []);
});

test('CrashGuard: windowTiler.stacks 패턴 밖 스택은 보지 않는다', () => {
  const h = harness({ stacks: ['zeus*'] });
  h.see([crash(report({ dir: STACK_DIR }))]);
  h.see([crash(report({ dir: path.join(STACKS, 'zeus1', 'client1') }), { pid: 901, h: 78 })]);
  assert.deepEqual(h.sent, [{ hwnd: 78, pid: 901 }]);
  assert.deepEqual(h.recs.map((c) => c.stack), ['zeus1']);
});

test('CrashGuard: dismiss 가 false 거나 취소해도 보내는 창이면 닫지 않고 기록만 한다', () => {
  const off = harness({ dismiss: false });
  const forced = harness();
  off.see([crash(report({ dir: STACK_DIR }))]);
  forced.see([crash(report({ dir: STACK_DIR, head: 'CRASH REPORTER IS IN FORCED MODE! REPORT WILL BE SENT EVEN IF CANCELED!' }))]);
  for (const h of [off, forced]) {
    h.advance(RETRY_MS * 3);
    h.see([crash()]);
    assert.deepEqual(h.sent, []);
    assert.equal(h.recs[0]!.window, 'open');
    assert.equal(h.warns.length, 1);
    h.see([]);
    assert.equal(h.recs[0]!.window, 'closed');
  }
  assert.match(off.warns[0]!, /dismissDialogs 가 false/);
  assert.match(forced.warns[0]!, /닫아도 보고서를 보내는 창/);
});

test('CrashGuard: 안 닫히면 간격마다 다시 닫고 한도를 넘기면 실패로 남긴다', () => {
  const h = harness();
  h.see([crash(report({ dir: STACK_DIR }))]);
  h.advance(RETRY_MS - 1);
  h.see([crash()]);
  assert.equal(h.sent.length, 1);
  for (let i = 0; i < MAX_CLOSES + 3; i++) {
    h.advance(RETRY_MS);
    h.see([crash()]);
  }
  assert.equal(h.sent.length, MAX_CLOSES);
  assert.equal(h.recs[0]!.window, 'failed');
  assert.match(h.warns.at(-1)!, /번 닫아도 안 닫힘/);
});

test('CrashGuard: 닫기 실패는 남기고, 창이 이미 닫혀 주인이 다르면 넘어간다', () => {
  const h = harness();
  h.see([crash(report({ dir: STACK_DIR, name: 'llm_c1' }))]);
  h.guard.onCloseResult(77, false, 'owner');
  assert.equal(h.warns.length, 0);
  h.guard.onCloseResult(77, false, 'post 5');
  assert.match(h.warns[0]!, /닫기 실패: llm_c1 \(post 5\)/);
});
