import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtemp, writeFile, readFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Deps } from '../src/mcp/deps.js';
import type { BatchPlan } from '../src/batch/spec.js';
import type { Audit } from '../src/assets/analyze.js';
import { frameFrom, scopeSummary } from '../src/profiling/frames.js';
import { inspectFile, readFrames, snapshot, linkAssets } from '../src/profiling/inspect.js';
import { nativeProbe } from '../src/profiling/probe.js';
import { profileForTool } from '../src/mcp/tools/profile.js';
import { writeProfile } from '../src/profiling/output.js';

async function scratch(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'arma-frame-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const event = (name: string, ts: number, dur: number, info = '', tid = 1) => ({
  ph: 'X',
  pid: 0,
  tid,
  name,
  ts,
  dur,
  args: { info },
});
const trace = JSON.stringify([
  { ph: 'M', name: 'thread_name', tid: 1, args: { name: 'Main Thread' } },
  event('total', 0, 30000),
  event('gsEva', 1000, 5000, 'call unit_fnc_onFrame'),
  event('gsEva', 3000, 2000, 'call unit_fnc_inner'),
  event('scrVM', 7000, 450, 'unit_fnc_wait:22'),
  event('scrVM', 7500, 130, '<spawn> private _s="hidden"'),
  event('gsEva', 0, 1000, 'call other_fnc_test', 2),
  event('shNew', 8000, 20, 'x/test/data/model.p3d'),
  event('fsARd', 9200, 5, '(P1) 1a00:80:addons/test.pbo/data/model.p3d'),
]).replace('<spawn> ', '<spawn>\t');
const log = '* Thread Main Thread\ntotal; 0; 30;""\n gsEva; 1; 5;"call unit_fnc_onFrame"\n';
const frameName = 'captureFrame-10-2026-12-24_11-00-00.12';
const saved = (ext: string) =>
  '10:00:00 -- Capture Frame saved to file C:\\test\\' + frameName + '.' + ext + ' --';
const state = {
  label: 'profileState',
  value: ['client', 'VR', 222, 123, 115, 53, 45, [1, 3, 0, 1], 2, 4, true, 1, 0, 30],
};
const signal = new AbortController().signal;

test('두 캡처 형식을 ms로 맞추고 중첩 구간을 스레드 안에서 한 번만 센다', () => {
  const a = frameFrom(trace, 'trace'),
    b = frameFrom(log, 'log');
  assert.equal(a.frameMs, b.frameMs);
  assert.equal(a.frameMs, 30);
  assert.equal(a.scopes.find((s) => s.name === 'gsEva' && s.thread === 'Main Thread')!.ms, 5);
  assert.equal(a.scopes.find((s) => s.kind === 'scheduled')!.ms, 0.45);
  assert.equal(a.scopes.filter((s) => s.name === 'gsEva').length, 2);
  assert.ok(!JSON.stringify(a).includes('hidden'));
  assert.equal(scopeSummary([a, b]).find((s) => s.name === 'unit_fnc_wait')!.seen, 1);
  assert.equal(scopeSummary([a, b]).find((s) => s.name === 'unit_fnc_onFrame')!.seen, 2);
});
test('RPT에 적힌 캡처만 읽고 두 형식이 서로 다르면 비교에서 제외한다', async (t) => {
  const dir = await scratch(t),
    rpt = path.join(dir, 'client1.rpt');
  await writeFile(rpt, [saved('trace'), saved('log'), saved('trace')].join('\n'));
  await writeFile(path.join(dir, frameName + '.trace'), trace);
  await writeFile(path.join(dir, frameName + '.log'), log);
  await writeFile(path.join(dir, 'captureFrame-other.log'), log);
  const a = await inspectFile(rpt);
  assert.equal(a.roles[0]!.frames.length, 1);
  assert.equal(a.roles[0]!.frames[0]!.pairDeltaMs, 0);
  await writeFile(path.join(dir, frameName + '.log'), log.replace('30;', '45;'));
  const b = await inspectFile(rpt);
  assert.equal(b.roles[0]!.frames.length, 0);
  assert.ok(b.warnings.some((x) => x.includes('달라')));
  await writeFile(path.join(dir, frameName + '.trace'), 'not a trace');
  const c = await inspectFile(rpt);
  assert.equal(c.roles[0]!.frames[0]!.format, 'log');
  assert.ok(c.warnings.length);
});
test('같은 게임에서 이전에 찍은 프레임과 끝난 뒤 찍은 프레임을 거른다', async (t) => {
  const dir = await scratch(t),
    rpt = path.join(dir, 'game.rpt');
  await writeFile(path.join(dir, frameName + '.log'), log);
  await writeFile(rpt, [saved('log'), '[A3P] abc123 start', '[A3P] abc123 end', saved('log')].join('\n'));
  assert.deepEqual(await readFrames({ dir, rpt, role: 'client', token: 'abc123' }, []), []);
});
test('모델과 관찰한 텍스처를 연결하고 같은 파일의 메모리를 한 번만 센다', () => {
  const snap = snapshot(
    [
      state,
      {
        label: 'profileObjects',
        value: ['client', [['X\\test\\data\\model.p3d', ['x/test/co.paa', '#(argb,1,1,1)'], []]]],
      },
      {
        label: 'profileScripts',
        value: [
          'client',
          [
            ['unit_fnc_test', 'fn_test.sqf', true, 42],
            ['<spawn> secret', '', false, 0],
          ],
        ],
      },
    ],
    'client',
  );
  assert.equal(snap!.scripts.length, 1);
  assert.equal(snap!.assets.length, 2);
  const audit = {
    files: [
      {
        id: 0,
        name: 'data/model.p3d',
        group: 'test.pbo',
        ext: 'p3d',
        virtual: 'x/test/data/model.p3d',
        textureIds: [1],
      },
      { id: 1, name: 'co.paa', group: 'test.pbo', ext: 'paa', virtual: 'x/test/co.paa', texture: { bytes: 512 } },
    ],
  } as unknown as Audit;
  const result = linkAssets([frameFrom(trace, 'trace')], snap, audit);
  assert.equal(result.observations.filter((a) => a.matchedPath).length, 4);
  assert.equal(result.estimatedBytes, 512);
  assert.equal(result.candidates.length, 1);
});
test('엔진 명령 사용 여부를 구분하고 입력 범위를 검사한다', () => {
  const simple = nativeProbe('abc123', 0);
  assert.ok(simple.includes('diag_activeSQFScripts'));
  assert.ok(!simple.includes('call compile'));
  const fixed = nativeProbe('abc123', 3);
  assert.match(fixed, /call compile "diag_captureFrameToFile 3"/);
  assert.ok(!fixed.includes('diag_captureSlowFrame'));
  const slow = nativeProbe('abc123', 2, 50, 75);
  assert.ok(slow.includes('["total", 0.075, 3, true, 2]'));
  assert.ok(!slow.includes('diag_captureFrameToFile'));
  assert.throws(() => nativeProbe('abc123', -1));
  assert.throws(() => nativeProbe('a";bad', 1));
});
test('게임을 직접 띄우지 않고 지정한 시험 스택에만 측정을 요청한다', async (t) => {
  const dir = await scratch(t),
    out = path.join(dir, 'report');
  const deps = {
    stack: { id: 'default' },
    gateway: { isConnected: () => true },
    procs: { list: () => [{ role: 'client', index: 1 }] },
    batches: {
      measure: async (_: unknown, plan: BatchPlan) => {
        const code = plan.tests[0]!.code!,
          token = /\[A3P\] (\w+) start/.exec(code)![1];
        const rpt = path.join(dir, 'test.rpt');
        await writeFile(path.join(dir, frameName + '.log'), log);
        await writeFile(rpt, ['[A3P] ' + token + ' start', saved('log'), '[A3P] ' + token + ' end'].join('\n'));
        return { ok: true, rpt: [rpt], tests: [{ ok: true, logs: [state] }] };
      },
    },
  };
  const args = { action: 'capture' as const, frames: 1, out, filter: 'unit' };
  await assert.rejects(profileForTool(deps as unknown as Deps, args, signal), /시험 스택/);
  deps.stack.id = 'bench';
  const result = await profileForTool(deps as unknown as Deps, args, signal);
  assert.ok('results' in result && result.results![0]!.verifiedPairs === 0);
  assert.equal(result.ok, true);
  assert.ok((await readFile(path.join(out, 'profile.json'), 'utf8')).includes('unit_fnc_onFrame'));
});
test('시험 결과에서 서버와 클라이언트를 분리하고 이전 세션 경로를 따라가지 않는다', async (t) => {
  const dir = await scratch(t);
  const file = path.join(dir, 'result.json');
  await writeFile(file, JSON.stringify({ ok: true, tests: [{ logs: [state] }], rpt: ['C:/other/unused.rpt'] }));
  for (const role of ['client1', 'server']) {
    await mkdir(path.join(dir, 'engine', role), { recursive: true });
    await writeFile(path.join(dir, role + '.rpt'), saved('log'));
    await writeFile(path.join(dir, 'engine', role, frameName + '.log'), log);
  }
  const r = await inspectFile(file);
  assert.deepEqual(
    r.roles.map((x) => x.role),
    ['client', 'server'],
  );
  assert.equal(r.roles[1]!.frames[0]!.frameMs, 30);
  const result = await writeProfile(dir, r, '</script><script>bad');
  assert.ok(!(await readFile(result.report, 'utf8')).includes('</script><script>bad'));
});
