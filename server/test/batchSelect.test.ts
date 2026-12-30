// batchSelect.test.ts: 묶음에서 이번에 돌릴 시험을 고르는 규칙. 돌려야 할 시험을 건너뛰지 않는지를 본다.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { changedSince, remember, selectTests, type History, type SelectInput } from '../src/batch/select.js';
import type { BatchPlan, BatchTest } from '../src/batch/spec.js';

const root = mkdtempSync(path.join(tmpdir(), 'arma-mcp-select-'));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;

function put(file: string, text: string): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

/** 모두 맞은 뒤의 기록에서 시작한다. change 로 하나를 바꾸면 무엇이 도는지 돌려준다. */
async function afterChange(tests: BatchTest[], change: (x: { input: SelectInput; dir: string }) => void, over: Partial<SelectInput> = {}): Promise<string[]> {
  const dir = path.join(root, `d${++n}`);
  const plan: BatchPlan = { tests, setup: [], collect: [], ignoreErrors: [], cleanProfile: true, keepOpen: false };
  const input: SelectInput = { plan, play: {}, settings: { stack: '' }, mods: [], mission: null, exes: [put(path.join(dir, 'arma3_x64.exe'), 'exe')], ...over };
  const first = await selectTests(input, {}, false);
  assert.equal(first.run.length, tests.length);
  const history = remember({}, input.play, tests.map((t) => ({ test: t, ok: true, seconds: 5, at: 1000 })), first, await selectTests(input, {}, false), 'out');
  assert.equal((await selectTests(input, history, false)).run.length, 0, '바뀐 것이 없는데 돌린다');
  const next = { input: { ...input, plan: { ...plan, tests: tests.map((t) => ({ ...t })) } }, dir };
  change(next);
  return (await selectTests(next.input, history, false)).run.map((r) => r.test.name);
}

test('앞 시험이 바뀌면 그것에 기댄 시험도, 거기에 기댄 시험도 돈다', async () => {
  const tests: BatchTest[] = [
    { name: 'a', code: 'X = 1' },
    { name: 'b', code: 'X == 1', needs: ['a'] },
    { name: 'c', code: 'y', needs: ['b'] },
    { name: 'd', code: 'z' },
  ];
  assert.deepEqual(await afterChange(tests, (x) => (x.input.plan.tests[0]!.code = 'X = 0')), ['a', 'b', 'c']);
  // required 는 뒤의 모두가 기댄다.
  assert.deepEqual(await afterChange([{ ...tests[0]!, required: true }, tests[3]!], (x) => (x.input.plan.tests[0]!.code = 'X = 0')), ['a', 'd']);
});

test('오류를 가리는 조건, 모을 줄, 시간 제한, 설정, 실행 파일, 미션이 바뀌면 돈다', async () => {
  const one: BatchTest[] = [{ name: 'a', code: 'sleep 3', timeoutSec: 5 }];
  assert.deepEqual(await afterChange(one, (x) => (x.input.plan.ignoreErrors = ['x'])), ['a']);
  assert.deepEqual(await afterChange(one, (x) => (x.input.plan.collect = ['x'])), ['a']);
  assert.deepEqual(await afterChange(one, (x) => (x.input.plan.tests[0]!.timeoutSec = 1)), ['a']);
  assert.deepEqual(await afterChange(one, (x) => (x.input.settings = { stack: 'red' })), ['a']);
  assert.deepEqual(await afterChange(one, (x) => put(x.input.exes[0]!, 'exe2')), ['a']);
  const mission = path.join(root, 'm.VR');
  put(path.join(mission, 'init.sqf'), '1');
  assert.deepEqual(await afterChange(one, () => put(path.join(mission, 'init.sqf'), '2'), { mission }), ['a']);
});

test('이름이 같은 covers 와 모드가 서로를 덮지 않고, 모드 차례도 본다', async () => {
  const [a, b] = [put(path.join(root, 'a', 'config.cpp'), '1'), put(path.join(root, 'b', 'config.cpp'), '1')];
  assert.deepEqual(await afterChange([{ name: 'a', code: 'x', covers: [a, b] }], () => put(a, '2')), ['a']);
  const mods = ['one', 'two'].map((d) => path.join(root, d, 'build'));
  for (const m of mods) put(path.join(m, 'addons', 'x.pbo'), '1');
  assert.deepEqual(await afterChange([{ name: 'a', code: 'x' }], () => put(path.join(mods[0]!, 'addons', 'x.pbo'), '2'), { mods }), ['a']);
  assert.deepEqual(await afterChange([{ name: 'a', code: 'x' }], (x) => (x.input.mods = [...mods].reverse()), { mods }), ['a']);
});

test('크기와 고친 때를 그대로 두고 내용만 바꿔도 안다. 큰 파일은 끝의 체크섬으로 안다', async () => {
  const small = put(path.join(root, 'same.sqf'), 'aaaa');
  const swap = (file: string, text: string) => () => {
    const { atime, mtime } = statSync(file);
    writeFileSync(file, text);
    utimesSync(file, atime, mtime);
  };
  assert.deepEqual(await afterChange([{ name: 'a', code: 'x', covers: [small] }], swap(small, 'bbbb')), ['a']);
  const big = put(path.join(root, 'big.pbo'), 'x'.repeat(3_000_000) + 'SUM1');
  assert.deepEqual(await afterChange([{ name: 'a', code: 'x', covers: [big] }], swap(big, 'x'.repeat(3_000_000) + 'SUM2')), ['a']);
});

test('견줄 수 없으면 건너뛰지 않는다: 이어 쓰는 프로필, 따라갈 수 없는 모드 인자, 모르는 모드, 없는 파일', async () => {
  const one: BatchTest[] = [{ name: 'a', code: 'x' }];
  assert.deepEqual(await afterChange(one, (x) => (x.input.plan.cleanProfile = false)), ['a']);
  assert.deepEqual(await afterChange(one, (x) => (x.input.settings = { args: ['-serverMod=D:\\m'] })), ['a']);
  assert.deepEqual(await afterChange(one, (x) => (x.input.mods = null)), ['a']);
  const file = put(path.join(root, 'gone.sqf'), '1');
  assert.deepEqual(await afterChange([{ name: 'a', code: 'x', covers: [file] }], () => rmSync(file)), ['a']);
});

test('고를 때 읽은 코드를 그대로 돌리고, 걸릴 시간은 같은 코드의 기록만 쓴다', async () => {
  const file = put(path.join(root, 'run.sqf'), 'first');
  const input: SelectInput = {
    plan: { tests: [{ name: 'a', file, also: [{ file, on: 'client2' }] }], setup: [{ file }], collect: [], ignoreErrors: [], cleanProfile: true, keepOpen: false },
    play: {},
    settings: 0,
    mods: [],
    mission: null,
    exes: [],
  };
  const picked = await selectTests(input, {}, false);
  put(file, 'second');
  assert.deepEqual([picked.plan.tests[0]!.code, picked.plan.tests[0]!.also![0]!.code, picked.plan.setup[0]!.code], ['first', 'first', 'first']);
  const history = remember({}, {}, [{ test: input.plan.tests[0]!, ok: true, seconds: 1, at: 5 }], picked, picked, 'out');
  assert.equal((await selectTests(input, history, true)).seconds, 30, '다른 코드가 걸린 시간을 썼다');
  put(file, 'first');
  assert.equal((await selectTests(input, history, true)).seconds, 1);
});

test('더 나중에 끝난 결과를 앞선 결과로 덮지 않고, 건너뛴 사이 바뀐 시험을 찾는다', async () => {
  const src = put(path.join(root, 'late.sqf'), '1');
  const t: BatchTest = { name: 'a', code: 'x', covers: [src] };
  const input: SelectInput = { plan: { tests: [t], setup: [], collect: [], ignoreErrors: [], cleanProfile: true, keepOpen: false }, play: {}, settings: 0, mods: [], mission: null, exes: [] };
  const picked = await selectTests(input, {}, false);
  const failed: History = remember({}, {}, [{ test: t, ok: false, seconds: 1, at: 200 }], picked, picked, 'new');
  const kept = remember(failed, {}, [{ test: t, ok: true, seconds: 1, at: 100 }], picked, picked, 'old');
  assert.equal((await selectTests(input, kept, false)).run.length, 1, '나중에 틀린 것을 앞서 맞은 것으로 덮었다');
  const passed = remember({}, {}, [{ test: t, ok: true, seconds: 1, at: 100 }], picked, picked, 'o');
  const skip = await selectTests(input, passed, false);
  assert.deepEqual(changedSince(skip, skip), { skipped: [], ran: [] });
  put(src, '2');
  const moved = await selectTests(input, passed, false);
  assert.deepEqual(changedSince(skip, moved), { skipped: ['a'], ran: [] });
  assert.deepEqual(changedSince(picked, moved), { skipped: [], ran: ['a'] });
  // 같은 때에 끝났으면 틀린 쪽을 남긴다.
  const tie = remember(remember({}, {}, [{ test: t, ok: false, seconds: 1, at: 7 }], picked, picked, 'x'), {}, [{ test: t, ok: true, seconds: 1, at: 7 }], picked, picked, 'y');
  assert.equal(Object.values(tie)[0]!.ok, false);
  // 도는 동안 바뀌었다가 되돌아왔으면 무엇으로 맞았는지 모른다.
  put(src, '1');
  utimesSync(src, new Date(), new Date(Date.now() + 5000));
  const back = await selectTests(input, {}, false);
  assert.deepEqual(changedSince(picked, back).ran, []);
  assert.equal(Object.values(remember({}, {}, [{ test: t, ok: true, seconds: 1, at: 9 }], picked, back, 'z'))[0]!.passed, undefined);
});

test('앞 시험의 차례, 큰 파일의 가운데, 직접 정한 프로필이 바뀌거나 있으면 돈다', async () => {
  const chain: BatchTest[] = [{ name: 'a', code: 'X=1' }, { name: 'b', code: 'X=2' }, { name: 'c', code: 'X==2', needs: ['a', 'b'] }];
  assert.ok((await afterChange(chain, (x) => x.input.plan.tests.splice(0, 2, x.input.plan.tests[1]!, x.input.plan.tests[0]!))).includes('c'));
  const mid = (c: string): string => 'x'.repeat(1_500_000) + c + 'x'.repeat(1_500_000);
  const big = put(path.join(root, 'mission.sqm'), mid('1'));
  assert.deepEqual(await afterChange([{ name: 'a', code: 'x', covers: [big] }], () => put(big, mid('2'))), ['a']);
  assert.deepEqual(await afterChange([{ name: 'a', code: 'x' }], (x) => (x.input.play = { clientExtraArgs: ['-profiles=D:\\p'] } as never)), ['a']);
});

test('시험 파일 하나를 못 읽어도 나머지를 고르고, 이번에 틀린 것을 적는다', async () => {
  const file = put(path.join(root, 'lost.sqf'), '1');
  const tests: BatchTest[] = [{ name: 'a', file }, { name: 'b', code: 'x' }];
  const input: SelectInput = { plan: { tests, setup: [], collect: [], ignoreErrors: [], cleanProfile: true, keepOpen: false }, play: {}, settings: 0, mods: [], mission: null, exes: [] };
  const first = await selectTests(input, {}, false);
  const good = remember({}, {}, tests.map((t) => ({ test: t, ok: true, seconds: 1, at: 1 })), first, first, 'o');
  rmSync(file);
  const after = await selectTests(input, good, false);
  assert.deepEqual(after.run.map((r) => r.test.name), ['a']);
  const bad = remember(good, {}, [{ test: tests[1]!, ok: false, seconds: 1, at: 2 }], first, after, 'o');
  put(file, '1');
  assert.deepEqual((await selectTests(input, bad, false)).run.map((r) => r.test.name), ['b']);
});
