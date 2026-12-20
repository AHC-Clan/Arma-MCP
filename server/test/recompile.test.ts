import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import type { ExecOptions, ExecOutcome } from '../src/exec/execManager.js';
import { sanitizeSqf } from '../src/exec/sanitize.js';
import { RECOMPILE_STAGE_MARKER } from '../src/launch/missionRecompile.js';
import {
  STAGE_DIR,
  buildCompileSqf,
  buildProbeSqf,
  compileErrorsIn,
  runRecompile,
  type RecompileEnv,
} from '../src/recompile/recompile.js';
import { planSources } from '../src/recompile/sources.js';

function put(file: string, text: string): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text, 'utf8');
  return file;
}

function outcome(value: string, type = 'ARRAY', machine = 'server'): ExecOutcome {
  return {
    ok: true,
    timedOut: false,
    durationMs: 1,
    reqId: 'r',
    results: [{ machine, result: `${type}: ${value}`, parsed: { kind: 'value', type, value } }],
    rptErrors: [],
    rptCursor: { file: 'fake.rpt', offset: 0 },
    sanitized: false,
  };
}

interface Fake {
  env: RecompileEnv;
  calls: ExecOptions[];
  stagedSeen: string[];
  root: string;
  missionDir: string;
  fn: string;
}

interface FakeOpts {
  allow?: number;
  multiplayer?: boolean;
  rpt?: string;
  clientMatched?: number;
  /** 결과 감사 줄을 RPT 에 쓰지 않는다. */
  noAudit?: boolean;
  verifyEmpty?: boolean;
  compileLost?: boolean;
  applyLost?: boolean;
  applyResult?: string;
  name?: (i: number) => string;
}

function fake(opts: FakeOpts = {}): Fake {
  const root = mkdtempSync(path.join(tmpdir(), 'arma-mcp-rc-'));
  const missionDir = path.join(root, 'stacks', 'a', 'missions', 'm.VR');
  put(path.join(missionDir, 'description.ext'), 'allowFunctionsRecompile = 1;\n');
  put(path.join(root, 'src', 'addons', 'main', '$PBOPREFIX$'), 'z\\x\\addons\\main\n');
  put(path.join(root, 'src', 'addons', 'main', 'script_component.hpp'), '#define V 2\n');
  const fn = put(path.join(root, 'src', 'addons', 'main', 'functions', 'fn_a.sqf'), '#include "..\\script_component.hpp"\nV\n');
  const cfgPath = put(path.join(root, 'cfg.json'), JSON.stringify({ stacks: { root: path.join(root, 'stacks') } }));
  const calls: ExecOptions[] = [];
  const stagedSeen: string[] = [];
  const env: RecompileEnv = {
    cfg: loadConfig(cfgPath),
    context: () => ({ sessionId: 's', sessionShortId: 's' }),
    serverDir: root,
    newId: () => 'testid',
    readRptSince: async () => (opts.rpt ?? '') + (opts.noAudit ? '' : '\n10:00:00 "[ArmaMCP] [EXEC] result <- server (reqId=r): ARRAY: []"\n'),
    run: async (o) => {
      calls.push(o);
      if (o.code.includes('getMissionPath')) {
        return outcome(`["${missionDir}\\",${opts.allow ?? 1},${opts.multiplayer ? 1 : 0},0,[]]`);
      }
      if (o.code.includes('compileScript')) {
        const rel = /private _rel = "([^"]+)"/.exec(o.code)![1]!;
        stagedSeen.push(rel);
        assert.ok(existsSync(path.join(missionDir, rel)), `복사본이 미션 폴더에 있다: ${rel}`);
        if (opts.compileLost) return { ...outcome('x'), ok: false, timedOut: true, results: [] };
        const i = stagedSeen.length - 1;
        return outcome(`["ok","${opts.name?.(i) ?? 'X_fnc_a'}","path","H1",0]`);
      }
      if (o.mode === 'all') {
        if (opts.verifyEmpty) return { ...outcome('x'), ok: false, timedOut: true, completedBy: 'timeout', results: [] };
        return {
          completedBy: 'expectN',
          ...outcome('1', 'SCALAR'),
          results: [
            { machine: 'server', result: 'SCALAR: 1', parsed: { kind: 'value', type: 'SCALAR', value: '1' } },
            {
              machine: 'c1',
              result: `SCALAR: ${opts.clientMatched ?? 1}`,
              parsed: { kind: 'value', type: 'SCALAR', value: String(opts.clientMatched ?? 1) },
            },
          ],
        };
      }
      if (o.code.includes(', true]; missionNamespace setVariable [_x select 1, nil]')) {
        if (opts.applyLost) return { ...outcome('x'), ok: false, timedOut: true, results: [] };
        return outcome(opts.applyResult ?? '1', 'SCALAR');
      }
      if (o.code.includes('count _p') && o.mode !== 'all') return outcome('1', 'SCALAR');
      return outcome('true', 'BOOL');
    },
  };
  return { env, calls, stagedSeen, root, missionDir, fn };
}

test('runRecompile: 복사, 컴파일, 바꿔 끼우기 뒤 복사본을 지운다', async () => {
  const f = fake();
  const r = await runRecompile({ files: [f.fn] }, f.env);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.applied, 1);
  assert.deepEqual(r.functions.map((x) => [x.function, x.how, x.status]), [['X_fnc_a', 'path', 'ok']]);
  assert.deepEqual(f.stagedSeen, [`${STAGE_DIR}\\testid\\functions\\fn_a.sqf`]);
  assert.equal(existsSync(path.join(f.missionDir, STAGE_DIR)), false);
  assert.equal(r.leftover, undefined);
  // SP 는 기계마다 확인하지 않는다.
  assert.equal(f.calls.some((c) => c.mode === 'all'), false);
  // 컴파일 실행만 RPT 를 훑는다.
  assert.deepEqual(f.calls.map((c) => c.checkRpt === true), [false, true, false]);
  // 표시 파일을 둔 복사본이었다.
  assert.ok(f.stagedSeen.length === 1);
});

test('runRecompile: RPT 에 복사본 경로 오류가 있으면 아무것도 바꾸지 않는다', async () => {
  const rpt = [
    '16:45:57 "[ArmaMCP] [EXEC] mode=server code=private _rel = ""arma_mcp_recompile\\testid\\functions\\fn_a.sqf"""',
    '16:45:57 Error in expression <\\functions\\fn_a.sqf"',
    '',
    'private _a = 1 +;',
    '>',
    '16:45:57   Error position: <;',
    '_a',
    '>',
    '16:45:57   Error ',
    `16:45:57 File C:\\m.VR\\${STAGE_DIR}\\testid\\functions\\fn_a.sqf..., line 2`,
  ].join('\r\n');
  const f = fake({ rpt });
  const r = await runRecompile({ files: [f.fn] }, f.env);
  assert.equal(r.ok, false);
  assert.equal(r.applied, 0);
  assert.equal(r.functions[0]!.status, 'compile-error');
  assert.deepEqual(r.functions[0]!.errors, [{ line: 2, text: 'Error position: <; _a>' }]);
  assert.equal(f.calls.some((c) => c.code.includes(', true]; missionNamespace')), false);
  // 임시 변수를 비운다.
  assert.ok(f.calls.some((c) => c.code.includes('forEach ["arma_mcp_rc_testid_0"]')));
});

test('runRecompile: allowFunctionsRecompile 없이 뜬 미션은 복사하지 않고 거절한다', async () => {
  const f = fake({ allow: 0 });
  const r = await runRecompile({ files: [f.fn] }, f.env);
  assert.equal(r.ok, false);
  assert.match(r.error!, /allowFunctionsRecompile/);
  assert.match(r.hint!, /다시 띄운/);
  assert.equal(existsSync(path.join(f.missionDir, STAGE_DIR)), false);
  assert.equal(f.calls.length, 1);
});

test('runRecompile: MP 는 기계마다 해시를 보고 모자라면 실패로 알린다', async () => {
  const good = fake({ multiplayer: true });
  const ok = await runRecompile({ files: [good.fn] }, good.env);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.deepEqual(ok.machines, [
    { machine: 'server', matched: 1 },
    { machine: 'c1', matched: 1 },
  ]);

  const short = fake({ multiplayer: true, clientMatched: 0 });
  const bad = await runRecompile({ files: [short.fn] }, short.env);
  assert.equal(bad.ok, false);
  assert.match(bad.error!, /c1 0\/1/);
});

test('buildCompileSqf: exec 경로가 지우는 주석이 없다', () => {
  const f = fake();
  const planned = planSources([f.fn]);
  assert.ok(planned.ok);
  if (!planned.ok) return;
  const code = buildCompileSqf(planned.plan.files[0]!, 'arma_mcp_recompile\\id\\functions\\fn_a.sqf', 'slot');
  assert.equal(sanitizeSqf(code).changed, false);
  assert.match(code, /compileScript \[_rel, false, _h\]/);
  assert.ok(code.includes('"z\\x\\addons\\main\\functions\\fn_a.sqf"'));
});

test('compileErrorsIn: include 한 헤더의 오류는 그 헤더 파일로 되돌린다', () => {
  const text = [
    '10:00:00 Error in expression <x',
    '10:00:00   Error Missing ;',
    `10:00:00 File mpmissions\\m.VR\\${STAGE_DIR}\\id\\script_component.hpp..., line 4`,
    `10:00:00 Include file mpmissions\\m.VR\\${STAGE_DIR}\\id\\inc\\x.hpp not found.`,
    '10:00:00 Error in expression <unrelated>',
    '10:00:00 File other\\fn.sqf..., line 1',
  ].join('\n');
  const errors = compileErrorsIn(text, `${STAGE_DIR}\\id\\`, 'E:\\src\\main');
  assert.deepEqual(errors, [
    { file: 'E:\\src\\main\\script_component.hpp', line: 4, text: 'Error Missing ;' },
    {
      file: 'E:\\src\\main\\inc\\x.hpp',
      text: `Include file mpmissions\\m.VR\\${STAGE_DIR}\\id\\inc\\x.hpp not found.`,
    },
  ]);
});

test('runRecompile: RPT 에서 이 실행의 결과 줄을 못 찾으면 바꾸지 않는다', async () => {
  const f = fake({ noAudit: true });
  const r = await runRecompile({ files: [f.fn] }, f.env);
  assert.equal(r.ok, false);
  assert.equal(r.functions[0]!.status, 'unchecked');
  assert.equal(f.calls.some((c) => c.code.includes(', true]; missionNamespace')), false);
});

test('runRecompile: MP 확인이 시간 초과면 성공으로 보지 않는다', async () => {
  const f = fake({ multiplayer: true, verifyEmpty: true });
  const r = await runRecompile({ files: [f.fn] }, f.env);
  assert.equal(r.ok, false);
  assert.match(r.error!, /기계마다 새 코드인지 확인하지 못했다/);
});

test('runRecompile: 적용 답을 놓치면 서버 해시로 다시 센다', async () => {
  const f = fake({ applyLost: true });
  const r = await runRecompile({ files: [f.fn] }, f.env);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.applied, 1);
});

test('runRecompile: 임시 코드가 사라졌으면(-1) 아무것도 바꾸지 않았다고 알린다', async () => {
  const f = fake({ applyResult: '-1' });
  const r = await runRecompile({ files: [f.fn] }, f.env);
  assert.equal(r.ok, false);
  assert.equal(r.applied, 0);
  assert.match(r.error!, /사라졌거나/);
});

test('runRecompile: 같은 함수를 두 파일이 바꾸면 거절한다', async () => {
  const f = fake();
  const other = put(path.join(path.dirname(f.fn), 'fn_b.sqf'), '2\n');
  const r = await runRecompile({ files: [f.fn, other] }, f.env);
  assert.equal(r.ok, false);
  assert.deepEqual(r.functions.map((x) => x.status), ['duplicate', 'duplicate']);
  assert.ok(f.calls.some((c) => c.code.includes('forEach ["arma_mcp_rc_testid_0","arma_mcp_rc_testid_1"]')));
});

test('runRecompile: 보낸 컴파일의 답이 없으면 복사본을 남긴다', async () => {
  const f = fake({ compileLost: true });
  const r = await runRecompile({ files: [f.fn] }, f.env);
  assert.equal(r.ok, false);
  assert.equal(r.leftover, path.join(f.missionDir, STAGE_DIR, 'testid'));
  assert.ok(existsSync(path.join(r.leftover!, RECOMPILE_STAGE_MARKER)));
});

test('compileErrorsIn: 시각 없는 RPT 에서도 사유와 File 줄을 읽는다', () => {
  const text = [
    'Error in expression <x',
    '  Error position: <;',
    '_a',
    '>',
    '  Error Missing ;',
    `File C:\\m.VR\\${STAGE_DIR}\\id\\functions\\fn_a.sqf..., line 4`,
  ].join('\n');
  assert.deepEqual(compileErrorsIn(text, `${STAGE_DIR}\\id\\`, 'E:\\src'), [
    { file: 'E:\\src\\functions\\fn_a.sqf', line: 4, text: 'Error Missing ; Error position: <; _a>' },
  ]);
});

test('buildProbeSqf: 게임 안 헤더의 include 를 따라가는 코드에 주석이 없다', () => {
  const code = buildProbeSqf(['\\z\\x\\addons\\main\\script_component.hpp']);
  assert.equal(sanitizeSqf(code).changed, false);
  assert.match(code, /loadFile _p/);
  assert.match(code, /fileExists _p/);
});
