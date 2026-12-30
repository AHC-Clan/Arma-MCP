// perf.ts: 고치기 전과 뒤의 코드를 한 게임에서 번갈아 재서 견준다.
//
// 따로 띄워 견주면 다른 게임 때문에 흔들린 값이 섞인다. 한 게임에서 이전, 새것, 새것, 이전 차례로 되풀이해 재고
// 가장 낮은 값과 가운데 값을 본다. 늘 같은 셈(기준)을 함께 재서 그동안 PC 가 얼마나 흔들렸는지도 적는다.

import { sanitizeSqf } from '../exec/sanitize.js';
import { sqfString } from '../mcp/sqfLiteral.js';

export interface PerfSpec {
  before: string;
  after: string;
  rounds: number;
  cycles: number;
}

const REFERENCE = '{ private _v = [1, 2, 3]; for "_j" from 1 to 50 do { _v = _v vectorAdd [1, 1, 1] } }';

/** 시험 코드 하나로 돈다. 한 차례의 넷은 한 프레임 안에서 잰다. */
export function perfSqf(s: PerfSpec): string {
  return (
    // 글 안의 주석은 exec 가 지우지 못한다. 넣기 전에 지운다.
    `private _f = [compile ${sqfString(sanitizeSqf(s.before).code)}, compile ${sqfString(sanitizeSqf(s.after).code)}]; private _rows = []; ` +
    `for "_i" from 1 to ${s.rounds} do { isNil { { private _r = diag_codePerformance [_f select _x, [], ${s.cycles}]; _rows pushBack [_x, _r select 0, _r select 1]; } forEach [0, 1, 1, 0]; ` +
    `private _r = diag_codePerformance [${REFERENCE}, [], 100]; _rows pushBack [2, _r select 0, _r select 1]; }; sleep 0.03; }; ` +
    `["perf", _rows] call AMT_log; true`
  );
}

export interface PerfSide {
  minMs: number;
  medianMs: number;
  samples: number;
}

export interface PerfResult {
  before: PerfSide;
  after: PerfSide;
  /** 뒤에서 앞을 뺀 값. 양수면 느려졌다. */
  diffMinMs: number;
  diffMedianMs: number;
  /** 같은 셈의 값이 재는 동안 얼마나 벌어졌나. 1 이면 안 흔들렸다. */
  shake: number;
  verdict: string;
}

const median = (v: number[]): number => {
  const s = [...v].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const round = (v: number): number => Number(v.toPrecision(4));

/** perf 로그의 [어느 것, ms, 돈 횟수] 줄들을 견준다. 줄이 모자라면 null. */
export function comparePerf(rows: unknown): PerfResult | null {
  if (!Array.isArray(rows)) return null;
  const of = (k: number): number[] =>
    rows.filter((r): r is number[] => Array.isArray(r) && r[0] === k && typeof r[1] === 'number' && Number(r[2]) > 0).map((r) => r[1]!);
  const [a, b, ref] = [of(0), of(1), of(2)];
  if (a.length < 2 || b.length < 2) return null;
  const side = (v: number[]): PerfSide => ({ minMs: round(Math.min(...v)), medianMs: round(median(v)), samples: v.length });
  const before = side(a);
  const after = side(b);
  const diffMin = after.minMs - before.minMs;
  const diffMedian = after.medianMs - before.medianMs;
  const shake = ref.length > 1 && Math.min(...ref) > 0 ? round(median(ref) / Math.min(...ref)) : 1;
  // 같은 코드끼리도 이만큼은 다르다. 그보다 작은 차이는 가리지 못한다.
  const noise = Math.max(before.medianMs - before.minMs, after.medianMs - after.minMs, before.minMs * 0.03);
  const verdict =
    Math.abs(diffMin) <= noise && Math.abs(diffMedian) <= noise
      ? `차이가 흔들림(${round(noise)} ms)보다 작아 늘었다고도 줄었다고도 말할 수 없다`
      : Math.sign(diffMin) !== Math.sign(diffMedian)
        ? '가장 낮은 값과 가운데 값이 서로 다른 쪽을 가리킨다. rounds 를 늘려 다시 잰다'
        : diffMin > 0
          ? `${round(diffMin)} ms 느려졌다`
          : `${round(-diffMin)} ms 빨라졌다`;
  return { before, after, diffMinMs: round(diffMin), diffMedianMs: round(diffMedian), shake, verdict };
}
