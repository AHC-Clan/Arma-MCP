// protocol.ts: 게임 안의 시험 스크립트와 데몬이 주고받는 약속.
//
// 게임은 RPT 에 "[AMT] <번호> <조각>/<전체> <글>" 줄을 쓰고, 데몬은 그 RPT 를 따라 읽는다.
// arma_exec 의 답은 500자에서 잘리지만 이 길은 길이에 매이지 않는다. diag_log 는 한 줄을 약 1000바이트에서 자르므로
// 긴 글은 나눠 쓴다. 글은 str 로 찍은 [시험 이름표, 종류, 내용] 배열이다.
//
// 이름표는 그 기록이 어느 시험의 것인지 가린다. 시험이 끝난 뒤에도 그 시험이 띄운 스크립트가 늦게 적을 수 있다.
// 그래서 시험 코드를 보낼 때 AMT_log 같은 이름을 그 시험의 이름표가 박힌 함수로 바꾼다(ownNames).
// setup 이 만든 도우미 함수는 바꾸지 않는다. 그 안의 기록은 지금 도는 시험의 것이 된다.
//
// 시험 스크립트가 쓰는 함수
//   ["이름", 값] call AMT_log          값을 적는다. 길이 제한이 없다
//   ["이름", 참거짓, 자세히] call AMT_check   맞았는지 적고 그 참거짓을 돌려준다
//   ["이름"] call AMT_shot             그 순간의 화면을 찍는다. 찍힐 때까지 그 스크립트만 기다린다
//   "까닭" call AMT_abort              앞 조건이 안 맞아 이 시험을 그만둔다고 적는다. 뒤에 exitWith 로 나간다

import { sanitizeSqf } from '../exec/sanitize.js';
import { sqfString } from '../mcp/sqfLiteral.js';
import { parseSqfArray } from '../launch/autoSlot.js';

export const LINE_TAG = '[AMT]';
/** 한 줄에 싣는 글자 수. 4바이트 글자만 있어도 1000바이트를 넘지 않는다. */
const CHUNK = 240;
const LINE_RE = /\[AMT\] (\d+) (\d+)\/(\d+) (.*)$/;
/** 한 메시지의 조각 수 상한. 240자 조각으로 4 MB 가 넘는다. */
const PARTS_MAX = 20_000;
const API = ['log', 'check', 'shot', 'abort'] as const;

/** 게임 안 함수들. arma_exec 와 같은 길로 보내므로 주석을 넣지 않는다. */
export const PRELUDE_SQF = [
  'AMT_now = ""; AMT_handles = []; AMT_ends = createHashMap;',
  'AMT_clean = { params ["_v"]; if (isNil "_v") exitWith {"<nil>"}; ' +
    'if (_v isEqualType 0) exitWith { if (finite _v) then {_v} else {str _v} }; ' +
    'if (_v isEqualType true || {_v isEqualType ""}) exitWith {_v}; ' +
    'if (_v isEqualType []) exitWith { private _o = []; for "_i" from 0 to (count _v - 1) do { private _e = _v select _i; _o pushBack (if (isNil "_e") then {"<nil>"} else {[_e] call AMT_clean}) }; _o }; ' +
    'str _v };',
  // isNil 안은 한 번에 돈다. 스크립트 여럿이 함께 적어도 번호가 겹치지 않는다.
  'AMT_send = { params ["_id", "_kind", "_data"]; private _s = str [_id, _kind, [_data] call AMT_clean]; private _seq = 0; ' +
    'isNil { AMT_seq = (missionNamespace getVariable ["AMT_seq", 0]) + 1; _seq = AMT_seq; }; ' +
    // 문자열의 count 와 select 는 바이트로 세어 한글을 중간에서 자른다. 글자 번호의 배열로 바꿔 자른다.
    `private _a = toArray _s; private _n = 1 max ceil ((count _a) / ${CHUNK}); ` +
    `for "_i" from 0 to (_n - 1) do { diag_log text format ["${LINE_TAG} %1 %2/%3 %4", _seq, _i + 1, _n, toString (_a select [_i * ${CHUNK}, ${CHUNK}])]; }; true };`,
  'AMT_do_log = { params ["_id", "_args"]; _args params [["_label", ""], "_value"]; [_id, "log", [_label, if (isNil "_value") then {"<nil>"} else {_value}]] call AMT_send };',
  'AMT_do_check = { params ["_id", "_args"]; _args params [["_label", ""], ["_ok", false], ["_detail", ""]]; private _yes = _ok isEqualTo true; [_id, "check", [_label, _yes, _detail]] call AMT_send; _yes };',
  'AMT_do_abort = { params ["_id", "_args"]; [_id, "abort", if (_args isEqualType []) then {_args param [0, ""]} else {_args}] call AMT_send };',
  'AMT_do_shot = { params ["_id", "_args"]; if !(_args isEqualType []) then { _args = [_args] }; _args params [["_label", "shot"]]; private _n = 0; ' +
    'isNil { AMT_shots = (missionNamespace getVariable ["AMT_shots", 0]) + 1; _n = AMT_shots; }; ' +
    '[_id, "shot", [_n, _label]] call AMT_send; ' +
    'if (canSuspend) then { private _end = diag_tickTime + 15; waitUntil { (missionNamespace getVariable ["AMT_shotDone", 0]) >= _n || {diag_tickTime > _end} }; }; true };',
  ...API.map((f) => `AMT_${f} = { [AMT_now, _this] call AMT_do_${f} };`),
  'true',
].join(' ');

export function shotDoneSqf(n: number): string {
  return `AMT_shotDone = ${n}; true`;
}

/** 게임에 글로 넘길 코드를 정리한다. 글 안의 주석은 exec 가 지우지 못하고, compile 은 주석을 만나면 조용히 망가진다. */
function plain(code: string): string {
  return sanitizeSqf(code).code;
}

/** 시험 코드 안의 AMT_log 같은 이름을 이 시험의 것으로 바꾼다. 따옴표 안의 글은 그대로 둔다. */
function ownNames(code: string, id: string): string {
  return code.replace(/"(?:[^"]|"")*"|'(?:[^']|'')*'|\bAMT_(log|check|shot|abort)\b/g, (all, name?: string) => (name ? `AMT_${name}_${id}` : all));
}

/**
 * 시험 하나가 시작할 때 모든 기계에 보낸다. 앞 시험이 남긴 스크립트를 멈추고 이 시험의 이름표를 건다.
 * begin 을 적게 해, 그 기계의 RPT 를 제대로 읽고 있는지와 앞 시험의 줄이 모두 지나갔는지를 안다.
 */
export function beginTestSqf(id: string): string {
  const own = API.map((f) => `AMT_${f}_${id} = { ["${id}", _this] call AMT_do_${f} };`).join(' ');
  return `{ terminate _x } forEach AMT_handles; AMT_handles = []; ${CLEAR_SLOW} AMT_now = "${id}"; ${own} ["${id}", "begin", 0] call AMT_send`;
}

/**
 * 스크립트 하나를 띄운다. 코드는 글로 넘겨 게임이 따로 컴파일한다. 문법이 틀려도 이 틀은 돈다.
 * until 을 주면 코드가 끝난 뒤 그 식이 참이 될 때까지 기다린다. 코드가 오류로 죽으면 died 를 적는다.
 * key 는 이 스크립트의 이름이다. 시험 하나가 여러 스크립트를 띄울 수 있다. own 이 false 면 이름을 바꾸지 않는다(setup).
 */
export function testSqf(id: string, key: string, code: string, opts: { until?: string; own?: boolean } = {}): string {
  const mine = (text: string): string => (opts.own === false ? plain(text) : ownNames(plain(text), id));
  const wait = opts.until
    ? `private _u = compile ${sqfString(mine(opts.until))}; waitUntil { sleep 0.05; private _d = call _u; !isNil "_d" && {_d isEqualTo true} }; `
    : '';
  return (
    `AMT_ends deleteAt "${key}"; private _h = [] spawn { private _c = compile ${sqfString(mine(code))}; private _r = [] call _c; ${wait}` +
    `AMT_ends set ["${key}", true]; ["${id}", "end", ["${key}", if (isNil "_r") then {"<nil>"} else {_r}]] call AMT_send; }; ` +
    `AMT_handles pushBack _h; [_h] spawn { params ["_h"]; waitUntil { sleep 0.05; scriptDone _h }; if !("${key}" in AMT_ends) then { ["${id}", "died", "${key}"] call AMT_send; }; }; true`
  );
}

/** 돌던 시험의 스크립트를 모두 멈춘다. */
export const STOP_TEST_SQF = 'if (!isNil "AMT_handles") then { { terminate _x } forEach AMT_handles; AMT_handles = []; }; true';

/**
 * 화면을 초당 fps 장으로 늦춘다. 게임 안에서 정하는 명령이 없어, 프레임마다 남은 시간을 채운다.
 * seconds 가 지나면 스스로 그만둔다. 데몬과 끊겨도 게임이 느린 채로 남지 않는다.
 * 게임이 그보다 느리면 그대로다. 그래서 실제로 나온 장수를 함께 센다. 화면이 없는 서버에서는 아무것도 하지 않는다.
 */
export function slowFramesSqf(fps: number, seconds: number): string {
  return (
    `if (hasInterface) then { ${CLEAR_SLOW} AMT_capGap = ${(1 / fps).toFixed(6)}; AMT_capLast = diag_tickTime; AMT_capStart = diag_tickTime; AMT_capFrames = 0; AMT_capEnd = diag_tickTime + ${seconds}; ` +
    'AMT_capEh = addMissionEventHandler ["EachFrame", { if (diag_tickTime > AMT_capEnd) exitWith { removeMissionEventHandler ["EachFrame", _thisEventHandler]; }; private _until = AMT_capLast + AMT_capGap; ' +
    'for "_i" from 0 to 1e7 do { if (diag_tickTime >= _until) exitWith {} }; ' +
    'AMT_capLast = diag_tickTime; AMT_capFrames = AMT_capFrames + 1; }]; }; true'
  );
}

const CLEAR_SLOW = 'if (!isNil "AMT_capEh") then { removeMissionEventHandler ["EachFrame", AMT_capEh]; AMT_capEh = nil; };';

/** 늦추기를 그만두고, 그동안 나온 장 수와 시간을 적게 한다. */
export function endSlowFramesSqf(id: string): string {
  return `if (!isNil "AMT_capEh") then { private _r = [AMT_capFrames, AMT_capLast - AMT_capStart]; ${CLEAR_SLOW} ["${id}", "fps", _r] call AMT_send; }; true`;
}

export interface FrameLogSpec {
  /** 이름과 SQF 식. 프레임마다 값을 읽는다. */
  values: Record<string, string>;
  seconds: number;
}

/**
 * 프레임마다 값을 모은다. 그림 앞에서 도는 Draw3D 가 아니라 EachFrame 을 쓴다. 헤드리스와 서버에서도 돈다.
 * 다 모은 뒤 한 번에 적는다. 도는 동안 RPT 에 쓰면 프레임 시간이 흔들린다.
 */
export function frameLogSqf(id: string, spec: FrameLogSpec): string {
  const names = Object.keys(spec.values);
  const code = '[' + names.map((n) => `(call {${plain(spec.values[n]!)}})`).join(', ') + ']';
  return (
    `if (!isNil "AMT_frameEh") then { removeMissionEventHandler ["EachFrame", AMT_frameEh]; }; ` +
    `AMT_rows = []; AMT_frameCode = compile ${sqfString(code)}; AMT_frameStart = diag_tickTime; AMT_frameEnd = diag_tickTime + ${spec.seconds}; ` +
    `AMT_frameEh = addMissionEventHandler ["EachFrame", { ` +
    `if (diag_tickTime > AMT_frameEnd) exitWith { removeMissionEventHandler ["EachFrame", _thisEventHandler]; AMT_frameEh = nil; [AMT_rows] spawn AMT_flushFrames; }; ` +
    `private _v = call AMT_frameCode; AMT_rows pushBack [diag_tickTime - AMT_frameStart, if (isNil "_v") then {[]} else {_v}]; }]; ` +
    `AMT_flushFrames = { params ["_all"]; private _n = count _all; for "_i" from 0 to (_n - 1) step 40 do { ["${id}", "frames", _all select [_i, 40]] call AMT_send; }; ["${id}", "framesEnd", _n] call AMT_send; }; ` +
    `["${id}", "framesStart", [[${names.map((n) => sqfString(n)).join(', ')}], systemTimeUTC]] call AMT_send; true`
  );
}

export const STOP_FRAMES_SQF = 'if (!isNil "AMT_frameEh") then { AMT_frameEnd = 0; }; true';

type Body =
  | { kind: 'begin' }
  | { kind: 'log'; label: string; value: unknown }
  | { kind: 'check'; label: string; ok: boolean; detail: unknown }
  | { kind: 'shot'; n: number; label: string }
  | { kind: 'abort'; why: string }
  | { kind: 'end'; key: string; value: unknown }
  | { kind: 'died'; key: string }
  | { kind: 'framesStart'; names: string[]; at: number }
  | { kind: 'frames'; rows: [number, unknown[]][] }
  | { kind: 'framesEnd'; count: number }
  | { kind: 'fps'; frames: number; seconds: number };
export type GameMessage = Body & { id: string };

const text = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v) ?? '');

/** systemTimeUTC [년, 월, 일, 시, 분, 초, ms] 를 epoch ms 로. */
function utcMs(v: unknown): number {
  if (!Array.isArray(v) || v.length < 7) return 0;
  const [y, mo, d, h, mi, s, ms] = v.map(Number) as [number, number, number, number, number, number, number];
  return Date.UTC(y, mo - 1, d, h, mi, s, ms);
}

function toBody(kind: unknown, data: unknown): Body | null {
  const list = Array.isArray(data) ? data : [];
  switch (kind) {
    case 'begin':
      return { kind };
    case 'log':
      return { kind, label: text(list[0]), value: list[1] };
    case 'check':
      return { kind, label: text(list[0]), ok: list[1] === true, detail: list[2] ?? '' };
    case 'shot':
      return { kind, n: Number(list[0]), label: text(list[1]) };
    case 'abort':
      return { kind, why: text(data) };
    case 'end':
      return { kind, key: text(list[0]), value: list[1] };
    case 'died':
      return { kind, key: text(data) };
    case 'framesStart':
      return { kind, names: Array.isArray(list[0]) ? list[0].map(text) : [], at: utcMs(list[1]) };
    case 'frames':
      return { kind, rows: list.filter((r): r is [number, unknown[]] => Array.isArray(r) && typeof r[0] === 'number' && Array.isArray(r[1])) };
    case 'framesEnd':
      return { kind, count: Number(data) };
    case 'fps':
      return { kind, frames: Number(list[0]), seconds: Number(list[1]) };
    default:
      return null;
  }
}

/**
 * 한 기계의 RPT 줄에서 메시지를 되살린다. 조각이 다 모이면 돌려준다.
 * 못 되살린 것은 세어 둔다. 틀렸다는 기록이 사라진 것을 맞은 것으로 답하지 않으려는 것이다.
 */
export class MessageReader {
  private readonly open = new Map<number, { total: number; got: number; parts: string[] }>();
  /** 마지막 begin 의 번호. 사라진 것은 이 뒤의 번호에서만 센다. 앞 시험의 늦은 줄이 셈에 섞이지 않는다. */
  private base = 0;
  private max = 0;
  private whole = 0;

  /** 우리 줄이 아니거나 아직 덜 모였으면 null 이다. */
  read(line: string): GameMessage | null {
    const m = LINE_RE.exec(line);
    if (!m) return null;
    const [seq, part, total] = [Number(m[1]), Number(m[2]), Number(m[3])];
    this.max = Math.max(this.max, seq);
    if (part < 1 || part > total || total > PARTS_MAX) return null;
    const entry = this.open.get(seq) ?? { total, got: 0, parts: [] };
    if (entry.parts[part - 1] === undefined) entry.got += 1;
    entry.parts[part - 1] = m[4]!;
    if (entry.got < entry.total) {
      this.open.set(seq, entry);
      return null;
    }
    this.open.delete(seq);
    const parsed = parseSqfArray(entry.parts.join(''));
    const body = parsed ? toBody(parsed[1], parsed[2]) : null;
    if (!body) return null;
    if (body.kind === 'begin') {
      this.base = seq;
      this.max = Math.max(this.max, seq);
      this.whole = 0;
      for (const old of this.open.keys()) if (old < seq) this.open.delete(old);
    } else if (seq > this.base) this.whole += 1;
    return { ...body, id: text(parsed![0]) };
  }

  /** 마지막 begin 뒤로 사라지거나 깨진 메시지 수. */
  lost(): number {
    return Math.max(0, this.max - this.base - this.whole);
  }
}
