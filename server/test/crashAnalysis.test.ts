// crashAnalysis.test.ts: 덤프와 RPT 로 크래시를 푸는 것.
// 덤프와 실행 파일은 여기서 작게 만든다. 실제 Arma 덤프로 푼 결과는 docs/testing.md 의 크래시 시나리오에 있다.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyzeCrash, analyzeDump, findCrashFiles, modDirs, rptBeside } from '../src/crash/crashAnalysis.js';
import { CrashReports, REPORTS_MAX, type GameCrash } from '../src/crash/crashReports.js';
import { parseCrashRpt } from '../src/crash/crashRpt.js';

const IMAGE_SIZE = 0x4000;
const TIMESTAMP = 0x1234;

/**
 * 함수 셋이 든 작은 PE32+.
 *   0x1000 Alpha(내보냄): push rbx, sub rsp 0x20
 *   0x1100: push rbp, lea rbp [rsp+0x10] 로 틀 레지스터를 쓰고 sub rsp 0x100
 *   0x1200: 표에 없는 끝 함수
 * 0x1080 과 0x1180 앞에는 call 명령이 있다.
 */
function peFile(): Buffer {
  const b = Buffer.alloc(0x400 + 0x1000 * 2);
  b.writeUInt32LE(0x80, 0x3c);
  b.write('PE\0\0', 0x80, 'latin1');
  b.writeUInt16LE(2, 0x86);
  b.writeUInt32LE(TIMESTAMP, 0x88);
  b.writeUInt16LE(240, 0x94);
  const opt = 0x98;
  b.writeUInt16LE(0x20b, opt);
  b.writeUInt32LE(IMAGE_SIZE, opt + 56);
  const dir = (i: number, rva: number, size: number): void => {
    b.writeUInt32LE(rva, opt + 112 + i * 8);
    b.writeUInt32LE(size, opt + 116 + i * 8);
  };
  dir(0, 0x2100, 0x80);
  dir(3, 0x2000, 24);
  const section = (i: number, rva: number, raw: number, flags: number): void => {
    const at = opt + 240 + i * 40;
    b.writeUInt32LE(0x1000, at + 8);
    b.writeUInt32LE(rva, at + 12);
    b.writeUInt32LE(0x1000, at + 16);
    b.writeUInt32LE(raw, at + 20);
    b.writeUInt32LE(flags, at + 36);
  };
  section(0, 0x1000, 0x400, 0x60000020);
  section(1, 0x2000, 0x1400, 0x40000040);
  b[0x400 + 0x80 - 5] = 0xe8;
  b[0x400 + 0x180 - 5] = 0xe8;
  const rdata = (rva: number): number => rva - 0x2000 + 0x1400;
  const fn = (i: number, begin: number, end: number, unwind: number): void => {
    [begin, end, unwind].forEach((v, k) => b.writeUInt32LE(v, rdata(0x2000) + i * 12 + k * 4));
  };
  fn(0, 0x1000, 0x1100, 0x2040);
  fn(1, 0x1100, 0x1200, 0x2060);
  // Alpha: 5 에서 sub rsp 0x20, 1 에서 push rbx.
  Buffer.from([1, 5, 2, 0, 5, 0x32, 1, 0x30]).copy(b, rdata(0x2040));
  // 틀 레지스터 rbp, 오프셋 0x10. 0x10 에서 sub rsp 0x100(칸 둘), 8 에서 틀 정하기, 1 에서 push rbp.
  Buffer.from([1, 0x10, 4, 0x15, 0x10, 0x01, 0x20, 0, 8, 0x03, 1, 0x50]).copy(b, rdata(0x2060));
  const ex = rdata(0x2100);
  b.writeUInt32LE(1, ex + 24);
  b.writeUInt32LE(0x2140, ex + 28);
  b.writeUInt32LE(0x2144, ex + 32);
  b.writeUInt32LE(0x2148, ex + 36);
  b.writeUInt32LE(0x1000, rdata(0x2140));
  b.writeUInt32LE(0x2150, rdata(0x2144));
  b.write('Alpha\0', rdata(0x2150), 'latin1');
  return b;
}

interface FakeModule {
  path: string;
  base: bigint;
}

const STACK_BASE = 0x7000_0000n;

interface FakeDump {
  modules: FakeModule[];
  rip: bigint;
  /** 스택 안의 rsp 위치. */
  rsp: number;
  rbp?: bigint;
  code?: number;
  address?: bigint;
  params?: bigint[];
  /** 스택 위치마다 놓을 값. */
  stack: Record<number, bigint>;
}

function dumpFile(d: FakeDump): Buffer {
  const parts: Buffer[] = [];
  let size = 32 + 12 * 7;
  const put = (b: Buffer): number => {
    const at = size;
    parts.push(b);
    size += b.length;
    return at;
  };
  const str = (s: string): number => {
    const text = Buffer.from(s, 'utf16le');
    const head = Buffer.alloc(4);
    head.writeUInt32LE(text.length, 0);
    return put(Buffer.concat([head, text]));
  };
  const streams: [number, number, number][] = [];
  const stream = (type: number, b: Buffer): void => {
    streams.push([type, b.length, put(b)]);
  };

  const system = Buffer.alloc(56);
  system.writeUInt16LE(9, 0);
  stream(7, system);
  const misc = Buffer.alloc(24);
  misc.writeUInt32LE(2, 4);
  misc.writeUInt32LE(1_000_000, 12);
  stream(15, misc);

  const modules = Buffer.alloc(4 + d.modules.length * 108);
  modules.writeUInt32LE(d.modules.length, 0);
  d.modules.forEach((m, i) => {
    const at = 4 + i * 108;
    modules.writeBigUInt64LE(m.base, at);
    modules.writeUInt32LE(IMAGE_SIZE, at + 8);
    modules.writeUInt32LE(TIMESTAMP, at + 16);
    modules.writeUInt32LE(str(m.path), at + 20);
    modules.writeUInt32LE(0xfeef04bd, at + 24);
    modules.writeUInt32LE((2 << 16) | 22, at + 32);
    modules.writeUInt32LE((3 << 16) | 4, at + 36);
  });
  stream(4, modules);

  const memory = Buffer.alloc(0x1000);
  for (const [at, v] of Object.entries(d.stack)) memory.writeBigUInt64LE(v, Number(at));
  const list = Buffer.alloc(4 + 16);
  list.writeUInt32LE(1, 0);
  list.writeBigUInt64LE(STACK_BASE, 4);
  list.writeUInt32LE(memory.length, 12);
  list.writeUInt32LE(put(memory), 16);
  stream(5, list);

  // Arma 의 덤프처럼 스레드 표의 스택 위치는 0 이다.
  const threads = Buffer.alloc(4 + 48 * 2);
  threads.writeUInt32LE(2, 0);
  [11, 22].forEach((id, i) => {
    const at = 4 + i * 48;
    threads.writeUInt32LE(id, at);
    threads.writeBigUInt64LE(STACK_BASE, at + 24);
    threads.writeUInt32LE(memory.length, at + 32);
  });
  stream(3, threads);
  const names = Buffer.alloc(4 + 12);
  names.writeUInt32LE(1, 0);
  names.writeUInt32LE(22, 4);
  names.writeBigUInt64LE(BigInt(str('worker')), 8);
  stream(24, names);

  const context = Buffer.alloc(1232);
  context.writeBigUInt64LE(d.rip, 0xf8);
  context.writeBigUInt64LE(STACK_BASE + BigInt(d.rsp), 0x98);
  context.writeBigUInt64LE(d.rbp ?? 0n, 0xa0);
  const ex = Buffer.alloc(168);
  ex.writeUInt32LE(22, 0);
  ex.writeUInt32LE(d.code ?? 0xc0000005, 8);
  ex.writeBigUInt64LE(d.address ?? d.rip, 24);
  const params = d.params ?? [1n, 0x10n];
  ex.writeUInt32LE(params.length, 32);
  params.forEach((v, i) => ex.writeBigUInt64LE(v, 40 + i * 8));
  ex.writeUInt32LE(context.length, 160);
  ex.writeUInt32LE(put(context), 164);
  stream(6, ex);

  const head = Buffer.alloc(32 + 12 * 7);
  head.write('MDMP', 0, 'latin1');
  head.writeUInt32LE(streams.length, 8);
  head.writeUInt32LE(32, 12);
  head.writeUInt32LE(1_000_090, 20);
  streams.forEach((s, i) => s.forEach((v, k) => head.writeUInt32LE(v, 32 + i * 12 + k * 4)));
  return Buffer.concat([head, ...parts]);
}

function workspace() {
  const dir = mkdtempSync(path.join(tmpdir(), 'crash-analysis-'));
  const game = path.join(dir, 'Arma 3');
  const mod = path.join(dir, 'mods', '@demo');
  mkdirSync(game);
  mkdirSync(mod, { recursive: true });
  const exe: FakeModule = { path: path.join(game, 'Arma3_x64.exe'), base: 0x1_4000_0000n };
  const dll: FakeModule = { path: path.join(mod, 'demo_x64.dll'), base: 0x1_8000_0000n };
  writeFileSync(exe.path, peFile());
  writeFileSync(dll.path, peFile());
  return { dir, game, mod, exe, dll, cmd: `"${exe.path}" -window -mod="${mod}"`, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** demo_x64.dll 의 Alpha 에서 멈췄고, 게임의 틀 레지스터 함수가 그것을, 게임의 Alpha 가 다시 그 함수를 불렀다. */
function modCrash(w: ReturnType<typeof workspace>): FakeDump {
  return {
    modules: [w.exe, w.dll],
    rip: w.dll.base + 0x1050n,
    rsp: 0x100,
    // 첫 함수: 0x20 과 rbx 를 되돌리면 0x128 에 돌아갈 주소가 있다.
    // 둘째 함수: rbp-0x10 이 0x240 이다. rbp 를 꺼내고 0x248 에 돌아갈 주소가 있다.
    rbp: STACK_BASE + 0x250n,
    stack: { 0x120: 0x5555n, 0x128: w.exe.base + 0x1180n, 0x240: 0x7777n, 0x248: w.exe.base + 0x1080n, 0x270: 0n, 0x278: 0n },
  };
}

test('analyzeDump: 모드 DLL 에서 난 예외의 모듈, 오프셋, 호출 스택, 스레드를 읽는다', async () => {
  const w = workspace();
  try {
    const file = path.join(w.dir, 'a.mdmp');
    writeFileSync(file, dumpFile(modCrash(w)));
    const d = await analyzeDump(file, w.cmd);
    assert.deepEqual(d.exception, { code: '0xc0000005', name: 'ACCESS_VIOLATION', at: 'demo_x64.dll+0x1050', kind: 'mod', access: '0x10 쓰기' });
    assert.deepEqual(d.stack, [
      { at: 'demo_x64.dll+0x1050', kind: 'mod', symbol: 'Alpha+0x50' },
      { at: 'Arma3_x64.exe+0x1180', kind: 'game' },
      { at: 'Arma3_x64.exe+0x1080', kind: 'game', symbol: 'Alpha+0x80' },
    ]);
    assert.deepEqual(d.thread, { id: 22, name: 'worker', main: false });
    assert.equal(d.uptimeSec, 90);
    assert.deepEqual(d.modules, [{ name: 'demo_x64.dll', path: w.dll.path, kind: 'mod', version: '2.22.3.4' }]);
    assert.equal(d.registers!.rip, '0x180001050');
  } finally {
    w.done();
  }
});

test('analyzeDump: 디스크의 파일이 바뀌었으면 스택에서 call 뒤 주소를 찾아 추정으로 적는다', async () => {
  const w = workspace();
  try {
    const file = path.join(w.dir, 'a.mdmp');
    writeFileSync(file, dumpFile(modCrash(w)));
    const other = peFile();
    other.writeUInt32LE(TIMESTAMP + 1, 0x88);
    writeFileSync(w.dll.path, other);
    const d = await analyzeDump(file, w.cmd);
    assert.deepEqual(d.stack, [
      { at: 'demo_x64.dll+0x1050', kind: 'mod' },
      { at: 'Arma3_x64.exe+0x1180', kind: 'game', guessed: true },
      { at: 'Arma3_x64.exe+0x1080', kind: 'game', symbol: 'Alpha+0x80', guessed: true },
    ]);
  } finally {
    w.done();
  }
});

test('analyzeDump: 덤프에 적힌 네트워크 경로의 파일은 열지 않는다', async () => {
  const w = workspace();
  try {
    const file = path.join(w.dir, 'a.mdmp');
    // 이 기계의 같은 파일을 가리키는 네트워크 경로다. 열었다면 이름(Alpha)까지 나온다.
    const unc = `\\\\localhost\\${w.dll.path.replace(':', '$')}`;
    writeFileSync(file, dumpFile(modCrash({ ...w, dll: { ...w.dll, path: unc } })));
    const d = await analyzeDump(file, w.cmd);
    assert.deepEqual(d.stack[0], { at: 'demo_x64.dll+0x1050', kind: 'mod' });
    assert.ok(d.stack.slice(1).every((f) => f.guessed));
  } finally {
    w.done();
  }
});

test('analyzeDump: 잘못된 함수 주소를 부른 크래시는 부른 쪽부터 푼다', async () => {
  const w = workspace();
  try {
    const file = path.join(w.dir, 'a.mdmp');
    writeFileSync(file, dumpFile({ modules: [w.exe], rip: 0x10n, rsp: 0x100, params: [8n, 0x10n], stack: { 0x100: w.exe.base + 0x1080n, 0x128: 0n, 0x130: 0n } }));
    const a = await analyzeCrash({ mdmp: file, cmd: w.cmd });
    assert.equal(a.summary, 'ACCESS_VIOLATION(0xc0000005): 0x10 에서 0x10 실행');
    assert.deepEqual(a.dump!.stack.map((f) => f.at), ['0x10', 'Arma3_x64.exe+0x1080']);
    assert.ok(a.findings.includes('크래시한 스레드의 호출 스택에 모드 DLL 이 없다'));
    assert.ok(a.findings.some((f) => /어느 모듈에도 없다/.test(f)));
  } finally {
    w.done();
  }
});

test('analyzeCrash: 덤프가 아니거나 잘렸으면 까닭을 적고 RPT 로 요약한다', async () => {
  const w = workspace();
  try {
    const rpt = path.join(w.dir, 'a.rpt');
    writeFileSync(rpt, RPT.join('\r\n'));
    const good = dumpFile(modCrash(w));
    const cases: [string, Buffer][] = [
      ['hello.mdmp', Buffer.from('x'.repeat(200))],
      ['short.mdmp', good.subarray(0, 200)],
      ['empty.mdmp', Buffer.alloc(0)],
    ];
    for (const [name, data] of cases) {
      const file = path.join(w.dir, name);
      writeFileSync(file, data);
      const a = await analyzeCrash({ mdmp: file, rpt, cmd: null });
      assert.equal(a.dump, null, name);
      assert.equal(a.problems.length, 1, name);
      assert.match(a.problems[0]!, /덤프를 읽지 못했다/);
      assert.match(a.summary, /스스로 멈춤: Include file x\.hpp not found$/);
    }
    const none = await analyzeCrash({});
    assert.equal(none.summary, '예외를 못 읽음');
    assert.equal(none.problems.length, 2);
  } finally {
    w.done();
  }
});

const RPT = [
  '== C:\\Arma 3\\Arma3_x64.exe',
  '== "C:\\Arma 3\\Arma3_x64.exe" -window -mod="C:\\mods\\@a"',
  '12:00:40 loading',
  '12:00:41 "[ArmaMCP] [EXEC] mode=server target= reqId=1 label=cli sum=a code=""x"" callExtension ""1"""',
  '12:00:41 "[ArmaMCP] [EXEC] result <- server (reqId=1): STRING: ""ok"""',
  '12:00:42 Error in expression <foo bar>',
  '12:00:42   Error position: <bar>',
  '12:00:42   Error Missing ;',
  '12:00:43 same',
  '12:00:44 same',
  '12:00:45 same',
  '12:00:46 ErrorMessage: Include file x.hpp not found.',
  '12:00:46 Application terminated intentionally',
  '12:00:46  ➥ Context: Preprocessing file: z\\a\\fnc_b.sqf at 4',
  'ErrorMessage: Include file x.hpp not found.',
  '=======================================================',
  '-------------------------------------------------------',
  'Exception code: 0000DEAD  at 028C56CA',
  'cpu:  X',
  'Version 2.22.154258',
  'Mods: @a;A3',
  'Fault address:  028C56CA 01:000C46CAll C:\\Windows\\System32\\KERNELBASE.dll',
  'file:     demo',
  'world:    VR',
  '=======================================================',
  'note: Minidump has been generated',
];

test('parseCrashRpt: 엔진이 적은 까닭과 하던 일, 직전 exec, 마지막 줄을 뽑는다', () => {
  const r = parseCrashRpt(RPT.join('\r\n'));
  assert.equal(r.exception, '0000DEAD  at 028C56CA');
  assert.equal(r.errorMessage, 'Include file x.hpp not found.');
  assert.equal(r.errorContext, 'Preprocessing file: z\\a\\fnc_b.sqf at 4');
  assert.match(r.lastExec!, /callExtension/);
  assert.deepEqual([r.mission, r.world, r.gameVersion, r.mods], ['demo', 'VR', '2.22.154258', '@a;A3']);
  assert.ok(r.lastLines.includes('12:00:43 same (3번)'));
  assert.equal(r.lastLines.at(-1), 'ErrorMessage: Include file x.hpp not found.');
  // 크래시 묶음이 없으면 끝까지가 마지막 줄이다.
  const plain = parseCrashRpt('a\nb\n');
  assert.deepEqual(plain, { scriptErrors: [], lastLines: ['a', 'b'] });
});

test('analyzeCrash: 엔진이 스스로 멈춘 크래시는 RPT 의 까닭을 요약으로 쓰고, 명령줄을 모르면 RPT 머리에서 읽는다', async () => {
  const w = workspace();
  try {
    const mdmp = path.join(w.dir, 'arma3_x64_2026-12-30_12-00-00.mdmp');
    const rpt = path.join(w.dir, 'arma3_x64_2026-12-30_12-00-00.rpt');
    // 모드 폴더 이름이 @ 로 시작하지 않아 명령줄이 있어야 모드로 안다.
    const plainDir = path.join(w.dir, 'plain');
    mkdirSync(plainDir);
    const dll = { path: path.join(plainDir, 'p_x64.dll'), base: w.dll.base };
    writeFileSync(dll.path, peFile());
    writeFileSync(mdmp, dumpFile({ ...modCrash({ ...w, dll }), code: 0xdead, params: [] }));
    writeFileSync(rpt, RPT.join('\r\n').replaceAll('C:\\mods\\@a', plainDir));
    assert.equal(await rptBeside(mdmp), rpt);
    const a = await analyzeCrash({ mdmp, rpt });
    assert.equal(a.summary, '게임 엔진이 치명 오류로 스스로 멈춤: Include file x.hpp not found');
    assert.equal(a.dump!.exception!.kind, 'mod');
    assert.equal(a.findings[0], '그 오류를 내며 하던 일: Preprocessing file: z\\a\\fnc_b.sqf at 4');
    assert.ok(a.findings.some((f) => f.startsWith('크래시 전 마지막 SQF 오류: 12:00:42') && f.endsWith('Error Missing ;')));
    assert.deepEqual(a.problems, []);
  } finally {
    w.done();
  }
});

test('modDirs: -mod 와 -serverMod 의 폴더를 게임 폴더 기준으로 푼다', () => {
  assert.deepEqual(modDirs('"C:\\A3\\arma3_x64.exe" -mod="D:\\m\\@a;@b" -serverMod=@c;', 'C:\\A3'), ['D:\\m\\@a', 'C:\\A3\\@b', 'C:\\A3\\@c']);
  assert.deepEqual(modDirs(null, 'C:\\A3'), []);
});

test('findCrashFiles: 크래시 시각의 덤프와 같은 실행의 RPT 를 찾고, 멈춤 덤프와 오래된 덤프는 뺀다', async () => {
  const w = workspace();
  try {
    const at = Date.now();
    const put = (name: string, ms: number): void => {
      writeFileSync(path.join(w.dir, name), 'x');
      utimesSync(path.join(w.dir, name), ms / 1000, ms / 1000);
    };
    put('arma3server_x64_2026-12-30_10-00-00.rpt', at);
    put('arma3server_x64_2026-12-30_10-00-00.mdmp', at - 3_600_000);
    put('arma3server_x64_2026-12-30_10-00-001.mdmp', at - 500);
    put('arma3server_x64_2026-12-30_10-00-00FROZEN0.mdmp', at);
    assert.deepEqual(await findCrashFiles(w.dir, at), {
      mdmp: path.join(w.dir, 'arma3server_x64_2026-12-30_10-00-001.mdmp'),
      rpt: path.join(w.dir, 'arma3server_x64_2026-12-30_10-00-00.rpt'),
    });
    assert.deepEqual(await findCrashFiles(w.dir, at + 3 * 3_600_000), {});
    assert.deepEqual(await findCrashFiles(path.join(w.dir, 'none'), at), {});
  } finally {
    w.done();
  }
});

const RECORD: Omit<GameCrash, 'id'> = {
  stack: 'llm', label: 'llm_c1', role: 'client', pid: 100, crashedAt: new Date(2026, 11, 30, 9, 5, 7).getTime(), window: 'open',
};

test('CrashReports: 푼 결과를 파일로 남겨 원본이 지워지고 데몬이 다시 떠도 읽는다', async () => {
  const w = workspace();
  const dir = path.join(w.dir, 'crashes');
  try {
    const mdmp = path.join(w.dir, 'a.mdmp');
    writeFileSync(mdmp, dumpFile(modCrash(w)));
    const warns: string[] = [];
    const reports = new CrashReports({ dir, warn: (m) => warns.push(m) });
    const rec = reports.add(RECORD);
    assert.equal(rec.id, '20261230-090507-llm_c1');
    // 같은 때 난 같은 이름의 크래시도 id 가 다르다.
    assert.equal(reports.add({ ...RECORD, pid: 101 }).id, '20261230-090507-llm_c1-2');
    reports.analyze(rec.id, { cmd: w.cmd, dir: null, mdmp });
    await reports.settled(rec.id, 5000);
    assert.match(reports.get(rec.id)!.crash.summary!, /demo_x64\.dll\+0x1050/);
    assert.equal(warns.length, 3);
    rmSync(mdmp);
    // 이미 푼 덤프를 다시 풀지 않는다.
    reports.analyze(rec.id, { cmd: w.cmd, dir: null, mdmp });
    await reports.settled(rec.id, 5000);
    assert.ok(reports.get(rec.id)!.analysis!.dump);

    const again = new CrashReports({ dir });
    const loaded = again.get(rec.id)!;
    assert.equal(loaded.crash.window, 'closed');
    assert.equal(loaded.crash.mdmp, mdmp);
    assert.equal(loaded.analysis!.dump!.stack.length, 3);
    // 풀지 못한 크래시는 파일이 없다.
    assert.deepEqual(again.list({ stack: 'llm' }).map((c) => c.id), [rec.id]);
    assert.deepEqual(again.list({ since: RECORD.crashedAt + 1 }), []);
    // 창이 열린 채 데몬이 다시 떠 같은 Crash Reporter 를 또 보면 앞의 기록을 이어 쓴다.
    const same = again.add(RECORD);
    assert.equal(same.id, rec.id);
    assert.equal(same.window, 'open');
    assert.match(same.summary!, /demo_x64\.dll/);
    assert.equal(again.list().length, 1);
  } finally {
    w.done();
  }
});

test('CrashReports: 최근 것만 남기고, 깨진 파일과 다른 파일은 건너뛴다', async () => {
  const w = workspace();
  const dir = path.join(w.dir, 'crashes');
  try {
    mkdirSync(dir);
    writeFileSync(path.join(dir, '20260101-000000-bad.json'), '{');
    writeFileSync(path.join(dir, 'notes.json'), '{}');
    const reports = new CrashReports({ dir });
    assert.deepEqual(reports.list(), []);
    for (let i = 0; i < REPORTS_MAX + 5; i++) {
      const rec = reports.add({ ...RECORD, crashedAt: RECORD.crashedAt + i * 1000 });
      reports.analyze(rec.id, { cmd: null, dir: null });
      await reports.settled(rec.id, 5000);
    }
    reports.add({ ...RECORD, crashedAt: RECORD.crashedAt + 999_000 });
    assert.equal(reports.list().length, REPORTS_MAX);
    const files = readdirSync(dir);
    assert.ok(files.includes('notes.json'));
    assert.equal(files.filter((f) => f !== 'notes.json').length, REPORTS_MAX);
    assert.ok(!files.includes('20260101-000000-bad.json'));
  } finally {
    w.done();
  }
});
