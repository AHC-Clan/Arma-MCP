// batch.test.ts: 시험 묶음. 게임 대신, 받은 코드에 맞춰 RPT 줄을 쓰는 가짜를 쓴다.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { comparePerf, perfSqf } from '../src/batch/perf.js';
import { LINE_TAG, MessageReader, PRELUDE_SQF, beginTestSqf, endSlowFramesSqf, frameLogSqf, slowFramesSqf, testSqf } from '../src/batch/protocol.js';
import { BatchRunner, safeName, type BatchIo } from '../src/batch/runner.js';
import { bracketProblem, expandFps, planProblems, type BatchPlan } from '../src/batch/spec.js';
import { modDifferences, sameAsProblem } from '../src/launch/modCompare.js';
import { findFfmpeg, run } from '../src/media/ffmpeg.js';
import { framesCsv, summarizeFrames } from '../src/media/frames.js';
import { H, W, findOddFrames, readGray, scanVideo, type GrayFrame } from '../src/media/inspect.js';
import { compareVideos, makeClip, makeSheet } from '../src/media/sheet.js';
import { videoForTool } from '../src/mcp/tools/video.js';
import { killExact, sampleComputer } from '../src/slots/sample.js';

const root = mkdtempSync(path.join(tmpdir(), 'arma-mcp-batch-'));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;

const plan = (over: Partial<BatchPlan>): BatchPlan => ({ tests: [], setup: [], collect: [], ignoreErrors: [], cleanProfile: false, keepOpen: false, ...over });

/** SQF str 처럼 찍는다. */
const sqf = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(sqf).join(',')}]` : typeof v === 'string' ? `"${v.replace(/"/g, '""')}"` : String(v);

/** 시험 코드마다 할 일을 정해 두는 가짜 게임. */
class FakeGame {
  readonly dir = path.join(root, `g${++n}`);
  readonly out = path.join(this.dir, 'out');
  readonly rpts = new Map<string, string>();
  sent: { on: string; code: string }[] = [];
  shots: string[] = [];
  dead: string | null = null;
  private seq = 0;

  constructor(readonly mode: 'sp' | 'mp' = 'sp', readonly clients = 1) {
    mkdirSync(this.dir, { recursive: true });
    const machines = [...Array.from({ length: clients }, (_, i) => `client${i + 1}`), ...(mode === 'mp' ? ['server'] : [])];
    for (const m of machines) {
      const file = path.join(this.dir, `${m}.rpt`);
      writeFileSync(file, '== start\n');
      this.rpts.set(m, file);
    }
  }

  line(on: string, text: string): void {
    appendFileSync(this.rpts.get(on)!, `19:00:00 ${text}\r\n`);
  }

  /** 지금 도는 시험의 이름표. */
  id = '';

  say(on: string, kind: string, data: unknown, id = this.id): void {
    const text = sqf([id, kind, data]);
    const seq = ++this.seq;
    const parts = Math.max(1, Math.ceil(text.length / 280));
    for (let i = 0; i < parts; i++) this.line(on, `${LINE_TAG} ${seq} ${i + 1}/${parts} ${text.slice(i * 280, (i + 1) * 280)}`);
  }

  /** 코드에 든 이름표로 할 일을 고른다. */
  script: Record<string, (on: string, end: (value?: unknown) => void, key: string) => void> = {};
  /** 시킨 장 사이 시간과, 이 게임이 낼 수 있는 가장 짧은 시간(초). */
  gap = 0;
  slowest = 0.02;
  slowest2 = 0.05;
  /** 시작 표시를 안 적는 기계. */
  mute: string[] = [];

  io(): BatchIo {
    return {
      mode: this.mode,
      clients: Array.from({ length: this.clients }, (_, i) => i + 1),
      ffmpeg: null,
      gone: () => this.dead,
      rpt: (on) => this.rpts.get(on) ?? null,
      shoot: async (_client, out) => {
        this.shots.push(path.basename(out));
        return null;
      },
      record: async () => {
        throw new Error('녹화 없음');
      },
      exec: async (on, code) => {
        this.sent.push({ on, code });
        const begin = /AMT_now = "(\w+)"/.exec(code);
        if (begin) {
          this.id = begin[1]!;
          for (const m of this.rpts.keys()) if (!this.mute.includes(m)) this.say(m, 'begin', 0);
        }
        const gap = /AMT_capGap = ([\d.]+)/.exec(code);
        if (gap) this.gap = Number(gap[1]);
        if (code.includes('"fps", _r')) for (const m of this.rpts.keys()) if (m !== 'server') this.say(m, 'fps', [Math.round(2 / Math.max(this.gap, m === 'client2' ? this.slowest2 : this.slowest)), 2]);
        const m = /\["(\w+)", "end", \["(s\d+)"/.exec(code);
        if (m) {
          const [, id, key] = m;
          const name = Object.keys(this.script).find((k) => code.includes(k));
          for (const where of on === 'all' ? this.rpts.keys() : [on]) {
            if (name) this.script[name]!(where, (value = '<nil>') => this.say(where, 'end', [key, value], id), key!);
          }
        }
        return { ok: true };
      },
    };
  }

  runner(p: Partial<BatchPlan>, signal = new AbortController().signal): BatchRunner {
    return new BatchRunner(plan(p), this.io(), this.out, signal);
  }
}

test('시험을 차례로 돌려 값, 맞음, 사진, 고른 줄을 모으고 RPT 를 남긴다', async () => {
  const g = new FakeGame();
  const long = '가'.repeat(900);
  g.script = {
    first: (on, end) => {
      g.say(on, 'log', ['긴 값', long]);
      g.say(on, 'check', ['거리', true, '']);
      g.say(on, 'shot', [1, '펼친 화면']);
      g.line(on, '[T33] 손 0.12');
      g.line(on, '[T9] 다른 것');
      setTimeout(() => end([1, 'a"b', true]), 50);
    },
    second: (on, end) => {
      g.say(on, 'check', ['기운 각', false, '3.2도']);
      end();
    },
  };
  const o = await g.runner({ tests: [{ name: '펴기', code: 'first' }, { name: '넣기', code: 'second' }], collect: ['\\[T33\\]'] }).run();
  assert.equal(o.ok, false);
  const [a, b] = o.tests;
  assert.equal(a!.ok, true, a!.why);
  assert.equal(a!.logs[0]!.value, long, '긴 값이 잘렸다');
  assert.deepEqual(a!.value, [1, 'a"b', true]);
  assert.deepEqual(a!.lines.map((l) => l.replace(/^\S+ /, '')), ['[T33] 손 0.12']);
  assert.deepEqual(g.shots, ['01-펴기-사진1-펼친-화면.jpg']);
  assert.ok(g.sent.some((s) => s.code.startsWith('AMT_shotDone = 1')), '찍었다고 게임에 알리지 않았다');
  assert.ok(g.sent[0]!.code.startsWith(PRELUDE_SQF + '; '));
  assert.match(g.sent[0]!.code, /AMT_now = "\w+t0"/);
  assert.equal(g.sent.filter(s => s.code.includes(PRELUDE_SQF)).length, 1);
  assert.equal(b!.ok, false);
  assert.match(b!.why!, /기운 각/);
  assert.deepEqual(b!.checks, [{ label: '기운 각', ok: false, detail: '3.2도' }]);
  assert.ok(existsSync(path.join(g.out, 'client1.rpt')));
});

test('시험 중에 난 새 오류는 틀린 것으로 세고, 전부터 나던 오류와 무시하라는 오류는 세지 않는다', async () => {
  const g = new FakeGame();
  const error = (what: string): void => {
    g.line('client1', `Error in expression <${what}>`);
    g.line('client1', `  Error position: <${what}>`);
    g.line('client1', '  Error Undefined variable in expression: x');
  };
  error('old_mod 12');
  g.script = {
    quiet: (_on, end) => {
      error('old_mod 57');
      error('known_noise');
      end();
    },
    broken: (_on, end) => {
      error('my_code');
      error('my_code');
      end();
    },
  };
  const o = await g.runner({ tests: [{ name: 'a', code: 'quiet' }, { name: 'b', code: 'broken' }], ignoreErrors: ['known_noise'] }).run();
  assert.equal(o.tests[0]!.ok, true, o.tests[0]!.why);
  assert.equal(o.tests[1]!.ok, false);
  assert.equal(o.tests[1]!.errors.length, 1, '같은 오류를 두 번 셌다');
  assert.equal(o.knownErrors, 1);
});

test('시간 초과, 오류로 죽은 스크립트, 앞 조건이 안 맞는 시험을 가린다', async () => {
  const g = new FakeGame();
  g.script = {
    hang: () => {},
    crash: (on, _end, key) => g.say(on, 'died', key),
    skip: (on) => g.say(on, 'abort', '휴대폰이 거치대에 없다'),
    fine: (_on, end) => end(),
  };
  const o = await g.runner({
    tests: [
      { name: 'h', code: 'hang', timeoutSec: 1 },
      { name: 'c', code: 'crash' },
      { name: 's', code: 'skip' },
      { name: 'f', code: 'fine' },
    ],
  }).run();
  assert.deepEqual(o.tests.map((t) => t.why ?? 'ok'), ['1초 안에 끝나지 않았다', '스크립트가 오류로 멈췄다', '앞 조건이 안 맞는다: 휴대폰이 거치대에 없다', 'ok']);
  assert.ok(g.sent.some((s) => s.code.startsWith('if (!isNil "AMT_handles") then { { terminate _x }')), '멈춘 시험을 두고 다음으로 갔다');
});

test('게임이 죽으면 기다리지 않고 끝내고, 돌리지 못한 시험을 적는다', async () => {
  const g = new FakeGame();
  g.script = { die: () => (g.dead = '크래시') };
  const began = Date.now();
  const o = await g.runner({ tests: [{ name: 'a', code: 'die', timeoutSec: 60 }, { name: 'b', code: 'x' }] }).run();
  assert.ok(Date.now() - began < 5000);
  assert.match(o.error!, /게임이 끝났다: 크래시/);
  assert.deepEqual(o.skipped, ['b']);
});

test('꼭 맞아야 하는 시험이나 setup 이 틀리면 나머지를 돌리지 않는다', async () => {
  const g = new FakeGame();
  g.script = { bad: (on, end) => (g.say(on, 'check', ['x', false, '']), end()), good: (_on, end) => end() };
  const o = await g.runner({ tests: [{ name: 'a', code: 'bad', required: true }, { name: 'b', code: 'good' }] }).run();
  assert.deepEqual(o.skipped, ['b']);
  const s = new FakeGame();
  s.script = { bad: (on, end) => (s.say(on, 'check', ['x', false, '']), end()) };
  const p = await s.runner({ setup: [{ code: 'bad' }], tests: [{ name: 'b', code: 'good' }] }).run();
  assert.match(p.error!, /setup 1/);
  assert.equal(p.tests.length, 0);
});

test('접속자 둘: 같은 때에 다른 곳에서 돌리고 모두 끝나야 끝난다', async () => {
  const g = new FakeGame('mp', 2);
  const order: string[] = [];
  g.script = {
    alpha: (_on, end) => end('A'),
    bravo: (on, end) =>
      setTimeout(() => {
        order.push(on);
        g.say(on, 'check', ['옆 사람 화면', true, '']);
        end('B');
      }, 300),
  };
  const o = await g.runner({ tests: [{ name: 'both', code: 'alpha', on: 'client1', also: [{ code: 'bravo', on: 'client2' }] }] }).run();
  assert.deepEqual(order, ['client2']);
  assert.equal(o.tests[0]!.value, 'A');
  assert.equal(o.tests[0]!.checks.length, 1);
  assert.deepEqual([...new Set(g.sent.map((s) => s.on))].sort(), ['all', 'client1', 'client2']);
  assert.ok(g.sent[0]!.code.startsWith(PRELUDE_SQF + '; '));
  assert.match(g.sent[0]!.code, /"begin", 0/);
});

test('모든 기계에서 돌린 시험은 가장 늦은 기계까지 기다린다', async () => {
  const g = new FakeGame('mp', 2);
  g.script = {
    everywhere: (on, end) =>
      setTimeout(() => {
        if (on === 'client2') g.say(on, 'check', ['느린 쪽', false, '']);
        end(on);
      }, on === 'client2' ? 600 : 0),
  };
  const o = await g.runner({ tests: [{ name: 'a', code: 'everywhere', on: 'all' }] }).run();
  assert.equal(o.tests[0]!.ok, false, '빠른 쪽이 끝나자 맞았다고 했다');
  assert.match(o.tests[0]!.why!, /느린 쪽/);
});

test('끝난 시험이 늦게 적은 기록은 다음 시험의 것이 되지 않는다', async () => {
  const g = new FakeGame();
  g.script = {
    late: () => {
      const id = g.id;
      setTimeout(() => {
        g.say('client1', 'check', ['늦은 검사', false, ''], id);
        g.say('client1', 'abort', '늦은 포기', id);
        g.say('client1', 'end', ['s0', 1], id);
      }, 1700);
    },
    next: (_on, end) => setTimeout(end, 1500),
  };
  const o = await g.runner({ tests: [{ name: 'a', code: 'late', timeoutSec: 1 }, { name: 'b', code: 'next' }] }).run();
  assert.equal(o.tests[1]!.ok, true, o.tests[1]!.why);
  assert.deepEqual(o.tests[1]!.checks, []);
  assert.ok(o.tests[0]!.notes!.some((x) => x.includes('늦게')), '늦은 기록을 알리지 않았다');
});

test('되살리지 못한 기록이 있으면 맞았다고 하지 않는다', async () => {
  const g = new FakeGame();
  g.script = {
    torn: (on, end) => {
      g.line(on, `${LINE_TAG} 900 1/2 ["${g.id}","check",["긴 검사",false,"`);
      end();
    },
  };
  const o = await g.runner({ tests: [{ name: 'a', code: 'torn' }] }).run();
  assert.equal(o.tests[0]!.ok, false);
  assert.match(o.tests[0]!.why!, /되살리지 못해/);
});

test('이름에 붙은 숫자가 다른 오류는 새 오류다', async () => {
  const g = new FakeGame();
  const error = (name: string): void => {
    g.line('client1', `Error in expression <x = ${name}>`);
    g.line('client1', '  Error position: <x>');
    g.line('client1', `  Error Undefined variable in expression: ${name}`);
  };
  error('_target1');
  g.script = { two: (_on, end) => (error('_target2'), end()) };
  const o = await g.runner({ tests: [{ name: 'a', code: 'two' }] }).run();
  assert.equal(o.tests[0]!.errors.length, 1);
});

test('RPT 가 없는 기계가 있거나 시작 표시가 안 나오면 돌리지 않는다', async () => {
  const g = new FakeGame('mp', 2);
  g.rpts.delete('server');
  const o = await g.runner({ tests: [{ name: 'a', code: 'x' }] }).run();
  assert.match(o.error!, /server 의 RPT 를 찾지 못해/);
  assert.equal(g.sent.length, 0);
});

test('같은 이름으로 두 번 찍어도 두 장이 남는다', async () => {
  const g = new FakeGame();
  g.script = { twice: (on, end) => (g.say(on, 'shot', [1, 'sheet']), g.say(on, 'shot', [2, 'sheet']), setTimeout(end, 50)) };
  const o = await g.runner({ tests: [{ name: 'a', code: 'twice' }] }).run();
  assert.deepEqual(new Set(g.shots).size, 2);
  assert.equal(o.tests[0]!.shots.length, 2);
});

test('녹화 뒤에 무엇이 틀어져도 모든 녹화를 멈추고, 다 멈춘 뒤에 영상을 살핀다', async () => {
  const g = new FakeGame('mp', 2);
  g.script = { x: (_on, end) => end() };
  const stopped: string[] = [];
  const io: BatchIo = {
    ...g.io(),
    record: async (_client, out) => ({ startedAt: Date.now(), stop: async () => (stopped.push(path.basename(out)), out) }) as never,
    shoot: async () => {
      throw new Error('캡처 실패');
    },
  };
  const o = await new BatchRunner(plan({ tests: [{ name: 'a', code: 'x', record: { others: true }, shot: true }] }), io, g.out, new AbortController().signal).run();
  assert.deepEqual(stopped.sort(), ['01-a-client2.mp4', '01-a.mp4']);
  assert.ok(o.tests[0]!.notes!.some((x) => x.includes('캡처 실패')));
});

test('같은 시험을 초당 장수마다 되풀이하고, 그만큼 안 나온 것을 알린다', async () => {
  const g = new FakeGame();
  g.script = { x: (_on, end) => end() };
  const tests = expandFps([{ name: '시선', code: 'x', fps: [25, 60, 25] }, { name: '그냥', code: 'x' }]);
  assert.deepEqual(tests.map((t) => t.name), ['시선 초당 25장', '시선 초당 60장', '그냥']);
  const o = await g.runner({ tests }).run();
  assert.deepEqual(o.tests.map((t) => t.ok), [true, true, true]);
  assert.deepEqual(o.tests.map((t) => t.fps), [{ asked: 25, got: 25 }, { asked: 60, got: 50 }, undefined]);
  assert.match(o.tests[1]!.notes![0]!, /60장을 시켰는데 50장/);
  assert.equal(o.tests[0]!.notes, undefined);
  // 시험 코드가 도는 접속자의 값을 적는다.
  const mp = new FakeGame('mp', 2);
  mp.script = { x: (_on, end) => end() };
  const two = await mp.runner({ tests: expandFps([{ name: 'a', code: 'x', on: 'client2', fps: [45] }, { name: 'b', code: 'x', on: 'client1', fps: [45] }]) }).run();
  assert.deepEqual(two.tests.map((t) => t.fps!.got), [20, 45]);
});

test('접속자 하나가 꺼져도 남은 게임의 늦추기를 풀라고 보낸다', async () => {
  const g = new FakeGame('mp', 2);
  g.script = { die: () => (g.dead = '시험하던 게임이 꺼졌다') };
  await g.runner({ tests: expandFps([{ name: 'a', code: 'die', fps: [30] }]) }).run();
  assert.ok(g.sent.some((s) => s.code.includes('"fps", _r')));
});

test('그만두라고 하면 돌던 시험을 멈춘다', async () => {
  const g = new FakeGame();
  g.script = { hang: () => {} };
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 200);
  const o = await g.runner({ tests: [{ name: 'a', code: 'hang' }, { name: 'b', code: 'hang' }] }, abort.signal).run();
  assert.match(o.error!, /그만두라고/);
  assert.equal(o.tests.length, 1);
});

test('메시지: 조각이 섞여 와도 되살리고, 우리 줄이 아니면 지나간다', () => {
  const r = new MessageReader();
  assert.equal(r.read('19:00:00 "[ArmaMCP] [EXEC] hi"'), null);
  assert.equal(r.read(`1:02:03 ${LINE_TAG} 7 2/2 ",3]]`), null);
  assert.equal(r.read(`1:02:03 ${LINE_TAG} 8 1/1 ["t0","abort","까닭"]`)?.kind, 'abort');
  assert.deepEqual(r.read(`1:02:03 ${LINE_TAG} 7 1/2 ["t0","log",["a""b`), { id: 't0', kind: 'log', label: 'a"b', value: 3 });
  // 사라진 것은 시험이 시작한 뒤의 번호에서만 센다.
  assert.equal(r.read(`${LINE_TAG} 9 1/2 ["t0","check",["앞 시험의 늦은 줄",`), null);
  assert.equal(r.read(`${LINE_TAG} 10 1/1 ["t1","begin",0]`)?.kind, 'begin');
  assert.equal(r.lost(), 0);
  r.read(`${LINE_TAG} 9 2/2 true,""]]`);
  assert.equal(r.read(`${LINE_TAG} 12 1/1 ["t1","end",["s0",1]]`)?.kind, 'end');
  assert.equal(r.lost(), 1, '앞 시험의 늦은 조각이 이번에 사라진 기록을 메웠다');
  assert.equal(r.read(`${LINE_TAG} 13 1/1 깨진 글`), null);
  assert.equal(r.lost(), 2);
});

test('게임에 보내는 코드에는 주석이 없고 괄호의 짝이 맞는다', () => {
  for (const code of [
    PRELUDE_SQF,
    beginTestSqf('abcdt0'),
    slowFramesSqf(45, 120),
    endSlowFramesSqf('abcdt0'),
    testSqf('abcdt0', 's0', 'hint "a ""b"" // c"; // 끝\n/* 여러\n줄 */ [1] call AMT_check;', { until: '!isNil "T_done" // 끝' }),
    frameLogSqf('abcdt0', { values: { 거리: '(getPos player) distance [0,0,0] // m', '이름 "x"': 'name player' }, seconds: 5 }),
    perfSqf({ before: 'a = 1; // 앞', after: 'b = "x" /* 뒤 */', rounds: 3, cycles: 10 }),
  ]) {
    assert.equal(bracketProblem(code), null);
    assert.equal(/\/\*|끝|\/\/ m|앞|뒤/.test(code), false, `주석이 남았다: ${code}`);
  }
});

test('이름표는 함수 이름에만 붙고 따옴표 안의 글은 그대로다', () => {
  const code = testSqf('abcdt0', 's0', `["AMT_log", 'AMT_check' == "a""AMT_shot"] call AMT_check`);
  assert.ok(code.includes('[""AMT_log"", \'AMT_check\' == ""a""""AMT_shot""] call AMT_check_abcdt0'), code);
});

test('띄우기 전에 SQF 의 짝과 빠진 것을 찾는다', () => {
  assert.equal(bracketProblem('if (a) then { hint "}" };'), null);
  assert.equal(bracketProblem("x = 'it''s'; // {\n/* ( */ y = [1,2]"), null);
  assert.match(bracketProblem('a = {\n b = [1;\n}')!, /2번째 줄의 \[ 를 3번째 줄의 \}/);
  assert.match(bracketProblem('a = "b')!, /1번째 줄에서 연 따옴표/);
  assert.match(bracketProblem('a)')!, /짝이 없다/);
  const file = path.join(root, 'macro.sqf');
  writeFileSync(file, '\ufeff#include "x.hpp"\nhint "a"');
  const sp = { mode: 'sp' as const, clients: 1 };
  const bad = planProblems(
    plan({
      tests: [
        { name: 'a', code: 'x' },
        { name: 'a', file: path.join(root, '없음.sqf') },
        { name: 'c', file },
        { name: 'd', code: 'x', on: 'client2' },
        { name: 'e' },
        { name: 'f', code: 'x = [1;' },
        { name: 'g', code: '#define A 1\nx = A;' },
        { name: 'h', code: 'x', needs: ['뒤에 있는 것'], covers: ['src/a.sqf'] },
      ],
      collect: ['('],
    }),
    sp,
  );
  assert.equal(bad.length, 10, bad.join('\n'));
  assert.deepEqual(planProblems(plan({ tests: [{ name: 'a', code: '/*\n#define UNUSED 1\n*/ x = 1;' }] }), sp), []);
  assert.deepEqual(planProblems(plan({ tests: [{ name: 'ok', code: 'x', on: 'client2', also: [{ code: 'y', on: 'server' }] }] }), { mode: 'mp', clients: 2 }), []);
});

test('파일 이름에 쓸 수 없는 글자를 바꾼다', () => {
  assert.equal(safeName('펴기: 1인칭 / 밤?'), '펴기-1인칭-밤');
  assert.equal(safeName('???'), 'test');
});

test('시험 모드를 배포본과 견준다: 하드링크는 같고, 일부러 바꾼 것은 뺀다', async () => {
  const live = path.join(root, 'live');
  const mine = path.join(root, 'mine');
  for (const d of [live, mine]) mkdirSync(path.join(d, 'addons'), { recursive: true });
  const put = (d: string, f: string, text: string): void => writeFileSync(path.join(d, f), text);
  put(live, 'addons/same.pbo', 'A');
  linkSync(path.join(live, 'addons/same.pbo'), path.join(mine, 'addons/same.pbo'));
  put(live, 'addons/old.pbo', 'NEW!');
  put(mine, 'addons/old.pbo', 'OLD!');
  put(live, 'ext_x64.dll', 'D1');
  put(mine, 'ext_x64.dll', 'D22');
  put(live, 'addons/gone.pbo', 'G');
  put(live, 'addons/ahc_atak_main.pbo', '1');
  put(mine, 'addons/ahc_atak_main.pbo', '2');
  put(mine, 'addons/ahc_atak_new.pbo', '3');
  const diff = await modDifferences([{ mod: mine, as: live, except: ['ahc_atak_*'] }]);
  assert.deepEqual(diff.map((d) => d.split(' ').slice(0, 2).join(' ')).sort(), ['다름 addons/old.pbo', '다름 ext_x64.dll', '없음 addons/gone.pbo']);
  assert.match((await sameAsProblem([{ mod: mine, as: live }]))!, /배포본과 달라 띄우지 않았다/);
  assert.match((await modDifferences([{ mod: mine, as: path.join(root, '없는폴더') }]))[0]!, /PBO 나 DLL 이 없다/);
  assert.equal(await sameAsProblem([{ mod: live, as: live }]), null);
  assert.equal(await sameAsProblem(undefined), null);
});

test('프레임 값: 가장 크게 튄 때와 바뀐 때를 짚는다', () => {
  const rows: [number, unknown[]][] = Array.from({ length: 60 }, (_, i) => [i / 60, [i === 30 ? 0.5 : 0.1, i >= 40, [i * 0.01, 0, 0]]]);
  const s = summarizeFrames({ names: ['거리', '보임', '자리'], rows });
  assert.deepEqual(s.values[0]!.jump, { by: 0.4, at: 0.5 });
  assert.equal(s.values[0]!.max, 0.5);
  assert.deepEqual(s.values[1]!.changes, [{ at: 0.667, to: true }]);
  assert.equal(s.values[2]!.jump!.by, 0.01);
  const csv = framesCsv({ names: ['a,b', 'c'], rows: [[0, [1, [1, 2]]]] }, 0.25);
  assert.equal(csv, '\ufeff초,"a,b",c\n0.25,1,"[1,2]"\n');
});

test('전후 비용: 흔들림보다 작은 차이는 말하지 않는다', () => {
  const rows = (a: number[], b: number[]): number[][] => [...a.map((v) => [0, v, 100]), ...b.map((v) => [1, v, 100]), [2, 0.01, 100], [2, 0.012, 100]];
  assert.match(comparePerf(rows([0.1, 0.13, 0.12], [0.11, 0.12, 0.125]))!.verdict, /흔들림/);
  const slow = comparePerf(rows([0.1, 0.101, 0.102], [0.2, 0.201, 0.203]))!;
  assert.match(slow.verdict, /0\.1 ms 느려졌다/);
  assert.equal(slow.shake, 1.1);
  assert.match(comparePerf(rows([0.2, 0.201, 0.203], [0.1, 0.101, 0.102]))!.verdict, /빨라졌다/);
  assert.equal(comparePerf([]), null);
});

test('이상한 장 찾기: 도는 화면과 밤 화면을 잘못 짚지 않는다', () => {
  const frame = (t: number, at: (x: number, y: number) => number): GrayFrame => {
    const px = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) px[y * W + x] = at(x, y);
    return { t, px };
  };
  const pan = (i: number) => (x: number, y: number): number => 120 + 60 * Math.sin((x + i * 1.5) / 9) + 20 * Math.sin(y / 7);
  const base = Array.from({ length: 60 }, (_, i) => frame(i / 60, pan(i)));
  assert.deepEqual(findOddFrames(base), []);
  const night = Array.from({ length: 30 }, (_, i) => frame(i / 60, () => 5));
  assert.deepEqual(findOddFrames(night), []);
  const bad = base.map((f, i) => (i === 20 ? frame(f.t, () => 0) : i === 35 ? frame(f.t, (x, y) => (x < W / 2 ? 0 : pan(35)(x, y))) : f));
  assert.deepEqual(findOddFrames(bad).map((f) => [f.kind, f.at, f.frames]), [['black', 0.333, 1], ['partial', 0.583, 1]]);
  const late = [...base.slice(0, 30), ...base.slice(30).map((f) => ({ ...f, t: f.t + 0.4 }))];
  assert.deepEqual(findOddFrames(late).map((f) => f.kind), ['stall']);
});

const ff = findFfmpeg();
test('ffmpeg 로 그림판, 나란히 놓기, 자르기를 만들고 그 시각의 진짜 장을 넣는다', { skip: ff ? false : 'ffmpeg 가 없는 PC' }, async () => {
  const dir = path.join(root, 'video 한글');
  mkdirSync(dir);
  const file = path.join(dir, "it's.mp4");
  await run(ff!.ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=60:d=2,hue=s=0', '-vf', "drawbox=0:0:iw:ih:black:fill:enable='eq(n,61)'", '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file]);
  const frames = await readGray(ff!, file, 0, 10);
  assert.equal(frames.length, 120);
  const odd = findOddFrames(frames);
  assert.deepEqual(odd.map((o) => o.kind), ['black']);
  const from = await readGray(ff!, file, 1, 0.5);
  assert.ok(Math.abs(from[0]!.t - 1) < 0.02, `시작 시각이 어긋났다: ${from[0]!.t}`);
  const sheet = await makeSheet(ff!, { file, out: path.join(dir, 's.jpg'), from: 0.9, to: 1.2, also: [odd[0]!.at] });
  assert.equal(sheet.cells, 7);
  assert.ok(readFileSync(sheet.file).length > 5000);
  const cmp = await compareVideos(ff!, { before: file, after: file, beforeFrom: 0.2, afterFrom: 0.5, seconds: 0.3, slow: 2, out: path.join(dir, 'c') });
  assert.ok(existsSync(cmp.video) && existsSync(cmp.sheet));
  const clip = await makeClip(ff!, { file, from: 0.5, to: 1, slow: 3, out: path.join(dir, 'clip.mp4') });
  assert.equal(clip.seconds, 2);
  await assert.rejects(makeSheet(ff!, { file, out: path.join(dir, 'x.jpg'), from: 1, to: 0.5 }), /구간이 비었다/);
});

test('영상 도구는 원본을 덮지 않고, 영상 밖의 구간을 맞았다고 하지 않는다', { skip: ff ? false : 'ffmpeg 가 없는 PC' }, async () => {
  const dir = path.join(root, 'video-tool');
  mkdirSync(dir);
  const file = path.join(dir, 'A.MP4');
  await run(ff!.ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30:d=1,hue=s=0', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file]);
  const deps = { cfg: { media: {}, capture: {} } } as never;
  const ask = (args: object) => videoForTool(deps, args as never).then((r) => JSON.parse((r as { content: { text: string }[] }).content.at(-1)!.text) as Record<string, unknown>);
  const size = readFileSync(file).length;
  assert.match(String((await ask({ action: 'compare', file, after: file, out: path.join(dir, 'a.jpg') })).error), /원본 영상과 같은 파일/);
  linkSync(file, path.join(dir, 'link.mp4'));
  assert.match(String((await ask({ action: 'clip', file, out: path.join(dir, 'link.mp4') })).error), /원본 영상과 같은 파일/);
  assert.equal(readFileSync(file).length, size);
  const past = await ask({ action: 'check', file, from: 20, to: 30 });
  assert.equal(past.ok, false, JSON.stringify(past));
  const over = await ask({ action: 'check', file, from: 0.5, to: 30 });
  assert.equal(over.to, 1, '영상보다 긴 구간을 다 봤다고 했다');

  // 나눠 읽어도 같은 것을 한 번씩만 찾는다. 나눈 자리(120장째, 180장째)와 그 앞뒤에 흠을 둔다.
  const long = path.join(dir, 'long.mp4');
  const bad = [40, 90, 119, 120, 150, 180, 240].map((k) => `eq(n,${k})`).join('+');
  await run(ff!.ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=60:d=5,hue=s=0', '-vf', `drawbox=0:0:iw:ih:black:fill:enable='${bad}'`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', long]);
  const whole = await scanVideo(ff!, long, 0, 60);
  const parts = await scanVideo(ff!, long, 0, 60, undefined, 120);
  assert.equal(whole.frames, 300);
  assert.equal(parts.frames, 300);
  assert.deepEqual(parts.found.map((f) => f.finding.at), whole.found.map((f) => f.finding.at));
  assert.equal(whole.found.length, 6);
  // 나눈 자리에 걸친 까만 구간은 이어서 센다.
  const dark = path.join(dir, 'dark.mp4');
  await run(ff!.ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=60:d=5,hue=s=0', '-vf', "drawbox=0:0:iw:ih:black:fill:enable='between(n,85,130)'", '-c:v', 'libx264', '-pix_fmt', 'yuv420p', dark]);
  const one = (await scanVideo(ff!, dark, 0, 60)).found.map((f) => f.finding);
  const two = (await scanVideo(ff!, dark, 0, 60, undefined, 120)).found.map((f) => f.finding);
  assert.equal(one[0]!.frames, 46);
  assert.deepEqual(two, one);
});

test('종료 헬퍼는 시작 시각이 다른 프로세스를 끄지 않고, 같으면 끈다', { skip: process.platform !== 'win32' }, async () => {
  const child = spawn('ping', ['-n', '60', '127.0.0.1'], { stdio: 'ignore', windowsHide: true });
  try {
    const { alive } = await sampleComputer([child.pid!]);
    const start = alive[0]!.start;
    assert.ok(start > 0);
    const other = await killExact([{ pid: child.pid!, start: start - 5000 }]);
    assert.match(other.detail, /OTHER/);
    assert.equal(child.exitCode, null);
    const gone = new Promise((resolve) => child.on('exit', resolve));
    // 이 프로그램은 앞 창이 아니므로 사람을 살피는 길에서도 꺼진다.
    const killed = await killExact([{ pid: child.pid!, start }], true);
    assert.equal(killed.ok, true);
    assert.match(killed.detail, /KILLED/);
    await gone;
  } finally {
    child.kill();
  }
});
