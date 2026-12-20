// recompile.ts — 게임을 다시 켜지 않고 고친 SQF 함수를 실행 중인 미션에 바꿔 끼운다.
//
// 순서
//   1. 고친 파일과 상대 include 를 모은다(sources.ts). 이때 읽은 바이트를 그대로 복사한다.
//   2. 미션이 allowFunctionsRecompile = 1 로 떴는지 본다. 게임 안 경로 include 는 게임에서 그 헤더가
//      다시 include 하는 것까지 따라가 모두 있는지 본다. 없는 include 를 게임이 읽으면 게임이 꺼진다(0xDEAD).
//   3. 미션이 읽는 폴더(SP 는 그 미션 폴더, 데디 서버는 MPMissions 사본)의 arma_mcp_recompile\<id> 에 복사한다.
//   4. 파일마다 서버(SP 는 그 게임)에서 compileScript 로 컴파일해 임시 변수에 둔다.
//      컴파일 문법 오류는 반환값에 드러나지 않고 RPT 에만 남는다. 이 실행의 결과 줄까지 RPT 를 읽은 뒤 가른다.
//   5. 모두 통과하면 임시 변수가 그대로인지 본 뒤 함수 변수를 public 으로 바꾼다.
//      MP 클라는 받아 둔 미션 사본만 읽어 새 파일을 못 읽는다. 그래서 서버가 컴파일한 코드를 보내고
//      모든 기계에서 해시가 맞는지 본다.
//   6. 복사한 폴더를 지운다. 미션이 도는 동안 게임이 읽은 파일을 잠가 보통은 못 지운다.
//      그때는 결과의 leftover 에 남기고, 다음 실행(arma_play 등)이 띄우기 전에 지운다.
//      같은 경로를 다시 쓰지 못하므로 호출마다 새 폴더(<id>)를 쓴다.
//
// 하나라도 실패하면 아무 함수도 바꾸지 않는다. 함수끼리 서로 부르면 일부만 바뀐 상태가 더 헷갈리기 때문이다.

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import type { Config } from '../config.js';
import type { ExecOptions, ExecOutcome, ExecRequestContext } from '../exec/execManager.js';
import type { RptCursor } from '../rpt/rptReader.js';
import { sqfString, sqfStringArray } from '../mcp/sqfLiteral.js';
import { parseSqfArray } from '../launch/autoSlot.js';
import {
  RECOMPILE_STAGE_DIR,
  RECOMPILE_STAGE_MARKER,
  ensureTestMissionRecompile,
} from '../launch/missionRecompile.js';
import { planSources, type PlanFile } from './sources.js';

/** 미션 폴더 안에 복사본을 두는 폴더. */
export const STAGE_DIR = RECOMPILE_STAGE_DIR;
/** 끝난 호출의 복사본도 이만큼은 둔다. 시간 안에 안 끝난 실행이 나중에 그 파일을 읽을 수 있다. */
const STAGE_GRACE_MS = 10 * 60 * 1000;
const RPT_READ_MAX = 512 * 1024;
const RPT_SETTLE_TRIES = 6;
const RPT_SETTLE_MS = 300;
const INDEX_VAR = 'arma_mcp_recompile_index';
/** 게임 안에서 따라갈 헤더 수. 넘으면 다 확인하지 못한 것으로 본다. */
const MAX_VFS_HEADERS = 400;

// Arma 3 2.22 initFunctions.sqf 의 _headerNoDebug 와 _headerSystem. 함수 라이브러리와 같은 머리말을 단다.
const HEADER_DEFAULT =
  "private _fnc_scriptNameParent = if (isNil '_fnc_scriptName') then {'%1'} else {_fnc_scriptName}; " +
  "private _fnc_scriptName = '%1'; scriptName _fnc_scriptName;";
const HEADER_SYSTEM =
  "private _fnc_scriptNameParent = if (isNil '_fnc_scriptName') then {'%1'} else {_fnc_scriptName}; scriptName '%1';";

export interface RecompileInput {
  files: string[];
  functions?: string[];
  /** exec 한 번의 결과 대기(ms). */
  timeoutMs?: number;
}

export interface RecompileEnv {
  cfg: Config;
  run(opts: ExecOptions): Promise<ExecOutcome>;
  context(): ExecRequestContext;
  /** 호출이 취소돼도 보내는 정리용 컨텍스트. 없으면 context 를 쓴다. */
  cleanupContext?(): ExecRequestContext;
  /** 데디 서버의 작업 폴더. getMissionPath 가 "mpmissions\\x\\" 처럼 상대 경로면 여기 기준이다. */
  serverDir: string;
  readRptSince?(cursor: RptCursor): Promise<string>;
  newId?(): string;
  now?(): number;
}

export type FunctionStatus =
  | 'ok'
  | 'compile-error'
  | 'unchecked'
  | 'not-found'
  | 'ambiguous'
  | 'duplicate'
  | 'final'
  | 'no-file'
  | 'skipped';

export interface FunctionReport {
  file: string;
  function?: string;
  /** 이름을 정한 방법. given: 호출이 줌. path: 게임 안 경로가 같음. suffix: 경로 끝이 가장 많이 같음. */
  how?: 'given' | 'path' | 'suffix';
  status: FunctionStatus;
  /** 미션에 없던 함수를 새로 만든다. */
  created?: boolean;
  candidates?: string[];
  /** 컴파일 오류. file 은 오류가 include 한 다른 파일에 있을 때만 있다. */
  errors?: { file?: string; line?: number; text: string }[];
}

export interface RecompileResult {
  ok: boolean;
  error?: string;
  mission?: { path: string; multiplayer: boolean };
  functions: FunctionReport[];
  /** 바뀐 함수 수. appliedUnknown 이면 몇 개가 바뀌었는지 모른다. */
  applied: number;
  appliedUnknown?: boolean;
  /** MP 에서 기계마다 새 코드와 해시가 같은 함수 수. 확인할 때 미션에 있던 기계만이다. */
  machines?: { machine: string; matched: number }[];
  hint?: string;
  warning?: string;
  /** 게임이 잠가 지우지 못한 복사본 폴더. 다음 실행(arma_play 등)이 지운다. */
  leftover?: string;
  durationMs: number;
}

export async function runRecompile(input: RecompileInput, env: RecompileEnv): Promise<RecompileResult> {
  const now = env.now ?? Date.now;
  const startedAt = now();
  const done = (r: Omit<RecompileResult, 'durationMs'>): RecompileResult => ({ ...r, durationMs: now() - startedAt });
  const fail = (error: string, extra: Partial<RecompileResult> = {}): RecompileResult =>
    done({ ok: false, error, functions: [], applied: 0, ...extra });

  const planned = planSources(input.files, input.functions);
  if (!planned.ok) return fail(planned.error);
  const plan = planned.plan;
  const timeoutMs = input.timeoutMs ?? 5000;
  const exec = (code: string, extra: Partial<ExecOptions> = {}): Promise<ExecOutcome> =>
    env.run({ code, mode: 'server', timeoutMs, label: 'recompile', context: env.context(), ...extra });
  const cleanupExec = (code: string): Promise<ExecOutcome> =>
    env.run({ code, mode: 'server', timeoutMs, label: 'recompile', context: (env.cleanupContext ?? env.context)() });

  // 2. 미션 상태와 게임 안 경로 include.
  const probe = await exec(buildProbeSqf(plan.vfsIncludes));
  const probed = arrayOf(probe);
  if (!probed) return fail(execError(probe, '미션 상태를 읽지 못했다'));
  const missionPathRaw = String(probed[0] ?? '');
  const allow = Number(probed[1]);
  const multiplayer = Number(probed[2]) === 1;
  const missingCount = Number(probed[3]) || 0;
  const missing = Array.isArray(probed[4]) ? probed[4].map(String) : [];
  const unscanned = Number(probed[5]) === 1;
  if (missionPathRaw === '') return fail('게임이 미션 폴더를 알려 주지 않았다. 미션이 돌고 있는지 arma_mission_info 로 본다');
  const missionRoot = path.isAbsolute(missionPathRaw)
    ? path.resolve(missionPathRaw)
    : path.resolve(env.serverDir, missionPathRaw);
  const mission = { path: missionRoot, multiplayer };
  if (allow === 0) {
    let hint =
      '값은 미션을 불러올 때 읽힌다. description.ext 에 allowFunctionsRecompile = 1; 을 넣고 미션을 다시 띄운 뒤 다시 부른다';
    if (path.isAbsolute(missionPathRaw) && existsSync(missionRoot)) {
      const ensured = ensureTestMissionRecompile(env.cfg, missionRoot);
      if (ensured.state === 'added') {
        hint = '시험 미션 description.ext 에 allowFunctionsRecompile = 1; 을 넣어 두었다. 미션을 다시 띄운 뒤 다시 부른다';
      }
    }
    return fail('이 미션은 allowFunctionsRecompile 없이 시작해 함수가 final 이다', { mission, hint });
  }
  if (missingCount > 0) {
    return fail(
      `게임에 없는 include 가 ${missingCount}개 있다: ${missing.join(', ')}. ` +
        '없는 include 를 게임이 읽으면 게임이 꺼지므로 컴파일하지 않았다',
      { mission, hint: '그 헤더가 든 PBO 를 싣고 띄우거나, 헤더를 고친 파일 옆에 두고 상대 경로로 include 한다' },
    );
  }
  if (unscanned) {
    return fail(
      `게임 안 헤더가 ${MAX_VFS_HEADERS}개를 넘어 include 를 다 확인하지 못했다. 게임이 꺼질 수 있어 컴파일하지 않았다`,
      { mission },
    );
  }
  if (!existsSync(missionRoot) || !statSync(missionRoot).isDirectory()) {
    return fail(`게임이 읽는 미션 폴더를 이 PC 에서 찾지 못했다: ${missionRoot}`, { mission });
  }

  // 3. 미션 폴더에 복사한다. 검사한 바이트를 그대로 쓴다.
  const id = env.newId?.() ?? `${now().toString(36)}${randomBytes(3).toString('hex')}`;
  const stageBase = path.join(missionRoot, STAGE_DIR);
  const stageDir = path.join(stageBase, id);
  removeStale(stageBase, now());
  const markerText = JSON.stringify({ expires: now() + STAGE_GRACE_MS + plan.files.length * (timeoutMs + 3000) * 2 });
  try {
    mkdirSync(stageDir, { recursive: true });
    // 표시 파일이 있는 폴더만 데몬이 지운다. expires 전에는 다른 호출이 지우지 않는다.
    writeFileSync(path.join(stageDir, RECOMPILE_STAGE_MARKER), markerText, 'utf8');
    for (const c of plan.copies) {
      const to = path.join(stageDir, c.rel);
      mkdirSync(path.dirname(to), { recursive: true });
      writeFileSync(to, c.data);
    }
  } catch (e) {
    removeStage(stageBase, stageDir);
    return fail(`미션 폴더에 복사하지 못했다: ${(e as Error).message}`, { mission });
  }
  const stageRel = (rel: string): string => `${STAGE_DIR}\\${id}\\${rel}`;
  const slotOf = (i: number): string => `arma_mcp_rc_${id}_${i}`;
  // 보냈는데 끝난 것을 확인하지 못한 컴파일이 있으면 게임이 나중에 그 파일을 읽을 수 있어 복사본을 남긴다.
  let keepStage = false;
  // 게임 안 임시 변수 이름. 실패하면 모두 비운다.
  const attempted: string[] = [];

  const compileAndApply = async (): Promise<RecompileResult> => {
    // 4. 파일마다 컴파일해 임시 변수에 둔다.
    const reports: FunctionReport[] = [];
    const staged: { name: string; slot: string; hash: string }[] = [];
    for (let i = 0; i < plan.files.length; i++) {
      const f = plan.files[i]!;
      attempted.push(slotOf(i));
      const out = await exec(buildCompileSqf(f, stageRel(f.rel), slotOf(i)), { checkRpt: true });
      const res = arrayOf(out);
      if (!res) {
        if (out.reqId !== '') keepStage = true;
        reports.push({
          file: f.source,
          status: 'skipped',
          errors: [{ text: execError(out, '컴파일 결과를 받지 못했다') }, ...rptErrorTexts(out)],
        });
        break;
      }
      const report = reportOf(f, res);
      if (report.status === 'ok') {
        const checked = await rptAfterExec(out, env.readRptSince ?? readRptSince);
        if (!checked.ok) {
          report.status = 'unchecked';
          report.errors = [{ text: checked.error }];
        } else {
          const errors = compileErrorsIn(checked.text, `${STAGE_DIR}\\${id}\\`, plan.root);
          if (errors.length > 0) {
            report.status = 'compile-error';
            report.errors = errors.map((e) => ({
              ...(e.file.toLowerCase() !== f.source.toLowerCase() ? { file: e.file } : {}),
              ...(e.line !== undefined ? { line: e.line } : {}),
              text: e.text,
            }));
          } else {
            staged.push({ name: report.function!, slot: slotOf(i), hash: String(res[3]) });
          }
        }
      }
      reports.push(report);
    }
    for (let i = reports.length; i < plan.files.length; i++) {
      reports.push({ file: plan.files[i]!.source, status: 'skipped' });
    }

    // 한 함수를 두 파일이 바꾸면 뒤 파일이 이긴다. 그런 묶음은 바꾸지 않는다.
    const byName = new Map<string, FunctionReport[]>();
    for (const r of reports) {
      if (r.status !== 'ok' || !r.function) continue;
      const k = r.function.toLowerCase();
      byName.set(k, [...(byName.get(k) ?? []), r]);
    }
    for (const group of byName.values()) {
      if (group.length < 2) continue;
      for (const r of group) {
        r.status = 'duplicate';
        r.errors = [{ text: `같은 함수 ${r.function} 를 ${group.length}개 파일이 바꾸려 한다` }];
      }
    }

    const failed = reports.filter((r) => r.status !== 'ok');
    if (failed.length > 0) {
      return done({
        ok: false,
        error: `${failed.length}개 파일을 바꾸지 못해 아무 함수도 바꾸지 않았다`,
        mission,
        functions: reports,
        applied: 0,
        ...(failed.some((r) => r.status === 'final')
          ? { hint: 'final 인 함수는 CBA PREP(CBA_fnc_compileFunction)처럼 compileFinal 로 넣은 함수다. 이 도구로 바꿀 수 없어 PBO 를 다시 빌드하고 게임을 다시 띄운다' }
          : {}),
      });
    }

    // 5. 임시 변수가 그대로인지 보고 바꿔 끼운다.
    const applied = await exec(buildApplySqf(staged));
    const appliedRes = applied.results[0]?.parsed;
    let appliedCount = appliedRes?.kind === 'value' ? Number(appliedRes.value) : NaN;
    if (appliedCount === -1) {
      return done({
        ok: false,
        error: '컴파일한 임시 코드가 게임에서 사라졌거나 바뀌어 아무 함수도 바꾸지 않았다. 미션이 다시 시작됐을 수 있다',
        mission,
        functions: reports,
        applied: 0,
      });
    }
    if (!Number.isFinite(appliedCount)) {
      // 보낸 뒤 답만 못 받았을 수 있다. 서버의 함수 해시로 다시 센다.
      const recount = await cleanupExec(buildVerifySqf(staged));
      const p = recount.results[0]?.parsed;
      appliedCount = p?.kind === 'value' ? Number(p.value) : NaN;
      if (!Number.isFinite(appliedCount)) {
        return done({
          ok: false,
          error: execError(applied, '바꿔 끼운 결과를 받지 못했고 다시 세지도 못했다. 일부나 전부가 바뀌었을 수 있다'),
          mission,
          functions: reports,
          applied: 0,
          appliedUnknown: true,
        });
      }
      if (appliedCount !== staged.length) {
        return done({
          ok: false,
          error: `바꿔 끼운 결과를 받지 못했다. 다시 세어 보니 ${staged.length}개 중 ${appliedCount}개가 새 코드다`,
          mission,
          functions: reports,
          applied: appliedCount,
        });
      }
    }
    let machines: { machine: string; matched: number }[] | undefined;
    let verifyProblem: string | undefined;
    let warning: string | undefined;
    if (multiplayer) {
      const verify = await env.run({
        code: buildVerifySqf(staged),
        mode: 'all',
        timeoutMs: Math.max(timeoutMs, 3000),
        label: 'recompile-verify',
        context: env.context(),
      });
      machines = verify.results.map((r) => ({
        machine: r.machine,
        matched: r.parsed.kind === 'value' ? Number(r.parsed.value) : 0,
      }));
      if (verify.timedOut || verify.results.length === 0 || ['cancelled', 'disconnect'].includes(verify.completedBy ?? '')) {
        verifyProblem = execError(verify, '기계마다 새 코드인지 확인하지 못했다');
      } else if (verify.completedBy !== 'expectN') {
        warning = '기대한 기계 수를 몰라 답한 기계만 확인했다';
      }
    }
    const short = machines?.filter((m) => m.matched !== staged.length) ?? [];
    const problem =
      appliedCount !== staged.length
        ? `서버에서 ${staged.length}개 중 ${appliedCount}개만 바뀌었다`
        : verifyProblem ??
          (short.length > 0
            ? `새 코드가 닿지 않은 기계가 있다: ${short.map((m) => `${m.machine} ${m.matched}/${staged.length}`).join(', ')}`
            : undefined);
    return done({
      ok: problem === undefined,
      ...(problem ? { error: problem } : {}),
      mission,
      functions: reports,
      applied: appliedCount,
      ...(machines ? { machines } : {}),
      ...(warning ? { warning } : {}),
    });
  };

  let result: RecompileResult;
  let leftover: string | undefined;
  try {
    result = await compileAndApply();
  } finally {
    if (keepStage || !removeStage(stageBase, stageDir, markerText)) leftover = stageDir;
  }
  // 바꾸지 못했으면 임시 변수를 비운다. 취소된 호출에서도 보낸다.
  if (!result.ok && attempted.length > 0 && !result.appliedUnknown) await cleanupExec(buildClearSqf(attempted));
  return leftover ? { ...result, leftover } : result;
}

// ---- SQF ----

/**
 * 미션 상태와 게임 안 경로 include 확인. 헤더가 다시 include 하는 것도 따라간다(블록 주석은 가리지 않아
 * 주석 속 include 도 확인한다. 거절 쪽으로만 틀린다).
 * 결과: [미션 폴더, allowFunctionsRecompile, MP, 없는 수, 없는 것 앞 3개, 다 못 따라감]
 */
export function buildProbeSqf(vfsIncludes: readonly string[]): string {
  return [
    `private _todo = ${sqfStringArray(vfsIncludes)}; private _seen = createHashMap; private _miss = []; private _n = 0;`,
    `while {_todo isNotEqualTo [] && {_n < ${MAX_VFS_HEADERS}}} do {`,
    ' private _p = _todo deleteAt 0; private _k = toLower _p;',
    ' if !(_k in _seen) then { _seen set [_k, true]; _n = _n + 1;',
    '  if (fileExists _p) then {',
    '   private _dir = _p splitString "\\"; _dir deleteAt (count _dir - 1);',
    '   { private _t = (_x splitString (" " + toString [9, 13])) joinString "";',
    '     if ((_t select [0, 8]) == "#include") then {',
    '      private _f = ((_t select [8]) splitString """<>") param [0, ""]; _f = (_f splitString "/") joinString "\\";',
    '      if (_f != "") then {',
    '       if ((_f select [0, 1]) == "\\") then {_todo pushBack _f} else {',
    '        private _o = +_dir; { if (_x == "..") then {if (_o isNotEqualTo []) then {_o deleteAt (count _o - 1)}} else {if (_x != ".") then {_o pushBack _x}} } forEach (_f splitString "\\");',
    '        _todo pushBack ("\\" + (_o joinString "\\")); }; }; };',
    '   } forEach ((loadFile _p) splitString (toString [10]));',
    '  } else {_miss pushBack _p};',
    ' };',
    '};',
    '[getMissionPath "", getNumber (missionConfigFile >> "allowFunctionsRecompile"), [0,1] select isMultiplayer, count _miss, _miss select [0, 3], [0,1] select (_todo isNotEqualTo [])]',
  ].join(' ');
}

export function buildCompileSqf(f: PlanFile, rel: string, slot: string): string {
  return [
    `private _rel = ${sqfString(rel)};`,
    `private _name = ${sqfString(f.name ?? '')};`,
    `private _vfs = ${sqfString(f.vfsPath ?? '')};`,
    `private _tail = ${sqfStringArray(f.tail)};`,
    'private _out = []; private _how = "given"; private _hdr = 0;',
    'if (getNumber (missionConfigFile >> "allowFunctionsRecompile") == 0) then {_out = ["off"]};',
    'if (_out isEqualTo [] && {!fileExists _rel}) then {_out = ["nofile"]};',
    'if (_out isEqualTo []) then {',
    ' if (_name == "") then {',
    `  private _idx = missionNamespace getVariable "${INDEX_VAR}";`,
    '  if (isNil "_idx") then {',
    '   _idx = createHashMap;',
    '   private _add = { params ["_n", "_m"]; private _p = toLower (_m param [0, ""]);',
    '    while {(_p select [0, 1]) == "\\"} do {_p = _p select [1]};',
    '    if (_p != "") then { private _s = _p splitString "\\/"; reverse _s; private _k = _s param [0, ""];',
    '     if !(_k in _idx) then {_idx set [_k, []]}; (_idx get _k) pushBack [_n, _p, _s, _m param [2, 0]]; }; };',
    '   { private _m = uiNamespace getVariable (_x + "_meta"); if (!isNil "_m" && {_m isEqualType {}}) then {[_x, call _m] call _add}; } forEach (call (uiNamespace getVariable ["BIS_functions_list", {[]}]));',
    // 미션 함수 meta 는 함수 라이브러리가 compileFinal str [...] 로 넣은 값이다. 그 꼴만 부른다.
    '   { if ((_x find "_fnc_") > 0 && {(_x select [count _x - 5]) == "_meta"}) then { private _m = missionNamespace getVariable _x; private _b = _x select [0, count _x - 5];',
    '     if (_m isEqualType {} && {isFinal _m} && {!isNil _b} && {((str _m) select [0, 2]) == "{["}) then {[_b, call _m] call _add}; }; } forEach allVariables missionNamespace;',
    `   missionNamespace setVariable ["${INDEX_VAR}", _idx];`,
    '  };',
    '  private _c = _idx getOrDefault [_tail select 0, []]; private _hit = [];',
    '  if (_vfs != "") then { _how = "path"; _hit = _c select {(_x select 1) == _vfs}; } else {',
    '   _how = "suffix"; private _best = -1;',
    '   { private _s = _x select 2; private _k = 0;',
    '     while {_k < count _s && {_k < count _tail} && {(_s select _k) == (_tail select _k)}} do {_k = _k + 1};',
    '     if (_k > _best) then {_best = _k; _hit = [_x]} else {if (_k == _best) then {_hit pushBack _x}}; } forEach _c;',
    '   if (count _c > 1 && {_best < 2}) then {_hit = +_c};',
    '  };',
    '  if (count _hit == 1) then {_name = (_hit select 0) select 0; _hdr = (_hit select 0) select 3} else {',
    '   _out = if (_hit isEqualTo []) then {["notfound"]} else {["ambiguous", (_hit apply {_x select 0}) select [0, 4]]}; };',
    ' } else {',
    '  private _m = uiNamespace getVariable (_name + "_meta"); if (isNil "_m") then {_m = missionNamespace getVariable (_name + "_meta")};',
    '  if (!isNil "_m" && {_m isEqualType {}}) then {_hdr = (call _m) param [2, 0]};',
    ' };',
    '};',
    'if (_out isEqualTo [] && {isFinal _name}) then {_out = ["final", _name]};',
    'if (_out isEqualTo []) then {',
    ` private _h = switch (_hdr) do { case -1: {""}; case 1: {format [${sqfString(HEADER_SYSTEM)}, _name] + toString [13,10]}; default {format [${sqfString(HEADER_DEFAULT)}, _name] + toString [13,10]}; };`,
    ' private _code = compileScript [_rel, false, _h];',
    ` missionNamespace setVariable [${sqfString(slot)}, _code];`,
    ' _out = ["ok", _name, _how, hashValue str _code, [0,1] select (isNil _name)];',
    '};',
    '_out',
  ].join(' ');
}

/** 임시 변수가 모두 그대로일 때만 바꾼다. 아니면 -1 이고 아무것도 쓰지 않는다. */
export function buildApplySqf(staged: readonly { name: string; slot: string; hash: string }[]): string {
  const rows = '[' + staged.map((s) => `[${sqfString(s.name)},${sqfString(s.slot)},${sqfString(s.hash)}]`).join(',') + ']';
  return [
    `private _p = ${rows};`,
    'if ((_p findIf { private _c = missionNamespace getVariable (_x select 1); isNil "_c" || {!(_c isEqualType {})} || {(hashValue str _c) != (_x select 2)} || {isFinal (_x select 0)} }) >= 0) exitWith {-1};',
    '{ missionNamespace setVariable [_x select 0, missionNamespace getVariable (_x select 1), true]; missionNamespace setVariable [_x select 1, nil]; } forEach _p;',
    '{(hashValue str (missionNamespace getVariable [_x select 0, {}])) == (_x select 2)} count _p',
  ].join(' ');
}

export function buildVerifySqf(staged: readonly { name: string; hash: string }[]): string {
  const rows = '[' + staged.map((s) => `[${sqfString(s.name)},${sqfString(s.hash)}]`).join(',') + ']';
  return `private _p = ${rows}; {(hashValue str (missionNamespace getVariable [_x select 0, {}])) == (_x select 1)} count _p`;
}

export function buildClearSqf(slots: readonly string[]): string {
  return `{missionNamespace setVariable [_x, nil]} forEach ${sqfStringArray(slots)}; true`;
}

// ---- 결과 해석 ----

function arrayOf(out: ExecOutcome): unknown[] | null {
  const p = out.results[0]?.parsed;
  if (!out.ok || !p || p.kind !== 'value' || p.type !== 'ARRAY' || typeof p.value !== 'string') return null;
  return parseSqfArray(p.value);
}

function execError(out: ExecOutcome, what: string): string {
  if (out.error) return `${what}: ${out.error}`;
  if (out.timedOut) return `${what}: 시간 초과`;
  if (out.completedBy === 'cancelled') return `${what}: 취소됨`;
  const r = out.results[0]?.result;
  return r ? `${what}: ${r}` : what;
}

/** exec 가 붙인 RPT 오류 블록. 결과가 없거나 nil 일 때 원인이 여기 있다. */
function rptErrorTexts(out: ExecOutcome): { text: string }[] {
  return out.rptErrors.slice(0, 3).map((b) => ({ text: b.block.slice(0, 3).join(' ').slice(0, 300) }));
}

/**
 * 이 실행의 결과 감사 줄("... (reqId=<id>):")까지 RPT 를 읽었는지 확인하고 그 글을 준다.
 * 오류 줄은 결과 줄보다 먼저 찍히므로 결과 줄이 보이면 그 앞의 오류도 다 읽은 것이다.
 */
async function rptAfterExec(
  out: ExecOutcome,
  read: (cursor: RptCursor) => Promise<string>,
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  if (!out.rptCursor) return { ok: false, error: 'RPT 를 찾지 못해 컴파일 오류를 확인하지 못했다' };
  const marker = `reqId=${out.reqId})`;
  for (let i = 0; i < RPT_SETTLE_TRIES; i++) {
    let text: string;
    try {
      text = await read(out.rptCursor);
    } catch (e) {
      return { ok: false, error: `RPT 를 읽지 못했다: ${(e as Error).message}` };
    }
    const at = text.indexOf(marker);
    if (at >= 0) return { ok: true, text: text.slice(0, at) };
    await new Promise((r) => setTimeout(r, RPT_SETTLE_MS));
  }
  return {
    ok: false,
    error: 'RPT 에서 이 실행의 결과 줄을 찾지 못해 컴파일 오류를 확인하지 못했다(-noLogs 거나 RPT 가 늦게 써졌다)',
  };
}

function reportOf(f: PlanFile, res: unknown[]): FunctionReport {
  const base = { file: f.source, ...(f.name ? { function: f.name } : {}) };
  switch (res[0]) {
    case 'ok':
      return {
        ...base,
        function: String(res[1]),
        how: res[2] as FunctionReport['how'],
        status: 'ok',
        ...(res[4] === 1 ? { created: true } : {}),
      };
    case 'notfound':
      return { ...base, status: 'not-found' };
    case 'ambiguous':
      return { ...base, status: 'ambiguous', candidates: Array.isArray(res[1]) ? res[1].map(String) : [] };
    case 'final':
      return { ...base, function: String(res[1]), status: 'final' };
    case 'nofile':
      return { ...base, status: 'no-file', errors: [{ text: '게임이 복사한 파일을 보지 못했다' }] };
    case 'off':
      return { ...base, status: 'skipped', errors: [{ text: 'allowFunctionsRecompile 이 꺼져 있다' }] };
    default:
      return { ...base, status: 'skipped', errors: [{ text: `알 수 없는 결과: ${JSON.stringify(res)}` }] };
  }
}

/**
 * RPT 에서 복사본 경로가 든 오류 줄을 찾는다. file 은 root 기준으로 되돌린 원래 파일이다.
 * 컴파일 오류는 "Error in expression <...", "Error position: <...", "Error <사유>",
 * "File <경로>..., line N" 순서로 찍힌다. 데디 서버와 2.22 클라는 사유 글이 비어 "Error " 만 남기도 한다.
 * "Error position" 뒤 코드는 시각 없는 줄로 이어진다. 시각이 없는 RPT 에서도 사유와 File 줄은 블록 끝으로 본다.
 */
export function compileErrorsIn(
  text: string,
  token: string,
  root: string,
): { file: string; line?: number; text: string }[] {
  const lower = token.toLowerCase();
  const out: { file: string; line?: number; text: string }[] = [];
  const seen = new Set<string>();
  const stamp = /^\s*\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\s?/;
  const fileRe = /File\s+(.+?)\.\.\.,\s*line\s+(\d+)/i;
  let snippet = '';
  let reason = '';
  let position: string[] | null = null;
  let positionText = '';
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(stamp, '');
    const trimmed = line.trim();
    const boundary =
      stamp.test(rawLine) || /^Error\b/.test(trimmed) || fileRe.test(line) || line.toLowerCase().includes(lower);
    if (position && !boundary) {
      if (position.length < 3) position.push(trimmed);
      continue;
    }
    if (position) {
      positionText = position.join(' ').replace(/\s*>\s*$/, '').trim();
      position = null;
    }
    if (line.includes('[ArmaMCP]')) continue;
    if (trimmed.startsWith('Error in expression')) {
      snippet = trimmed;
      reason = '';
      positionText = '';
      continue;
    }
    if (trimmed.startsWith('Error position:')) {
      position = [trimmed.replace(/^Error position:\s*<?/, '')];
      continue;
    }
    if (/^Error\s+\S/.test(trimmed)) {
      reason = trimmed;
      continue;
    }
    const at = line.toLowerCase().indexOf(lower);
    if (at < 0) continue;
    const fileLine = fileRe.exec(line);
    const rest = fileLine ? fileLine[1]! : line.slice(at);
    const i = rest.toLowerCase().indexOf(lower);
    const rel = i >= 0 ? (/^[^\s"'<>]+/.exec(rest.slice(i + token.length))?.[0] ?? '') : '';
    const file = rel ? path.join(root, rel) : root;
    const where = positionText ? `Error position: <${positionText.slice(0, 120)}>` : '';
    const entry = fileLine
      ? { file, line: Number(fileLine[2]), text: [reason, where].filter((s) => s !== '').join(' ') || snippet || 'Error' }
      : { file, text: trimmed };
    const key = `${entry.file}|${entry.line ?? ''}|${entry.text}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(entry);
    }
    snippet = '';
    reason = '';
    positionText = '';
  }
  return out;
}

async function readRptSince(cursor: RptCursor): Promise<string> {
  const fh = await open(cursor.file, 'r');
  try {
    const size = (await fh.stat()).size;
    const start = Math.min(cursor.offset, size);
    const len = Math.min(size - start, RPT_READ_MAX);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, start);
    return buf.toString('utf8');
  } finally {
    await fh.close();
  }
}

function removeStage(stageBase: string, stageDir: string, marker?: string): boolean {
  try {
    rmSync(stageDir, { recursive: true, force: true });
  } catch {
    // 잠기지 않은 표시 파일은 먼저 지워졌을 수 있다. 다시 써야 다음 실행이 데몬 복사본으로 알고 지운다.
    if (marker !== undefined && existsSync(stageDir)) {
      try {
        writeFileSync(path.join(stageDir, RECOMPILE_STAGE_MARKER), marker, 'utf8');
      } catch {
        // 표시를 못 쓰면 폴더가 남는다. 결과의 leftover 로 알린다.
      }
    }
    return false;
  }
  try {
    if (existsSync(stageBase) && readdirSync(stageBase).length === 0) rmSync(stageBase, { recursive: true, force: true });
  } catch {
    // 빈 상위 폴더는 남아도 된다.
  }
  return true;
}

/** 표시 파일의 expires 가 지난 데몬 복사본만 지운다. 표시가 없는 폴더는 데몬 것이 아니라 두지 않는다. */
function removeStale(stageBase: string, now: number): void {
  if (!existsSync(stageBase)) return;
  for (const name of readdirSync(stageBase)) {
    const dir = path.join(stageBase, name);
    try {
      const marker = JSON.parse(readFileSync(path.join(dir, RECOMPILE_STAGE_MARKER), 'utf8')) as { expires?: unknown };
      if (typeof marker.expires === 'number' && marker.expires < now) rmSync(dir, { recursive: true, force: true });
    } catch {
      // 표시가 없거나 게임이 아직 잡고 있다.
    }
  }
}
