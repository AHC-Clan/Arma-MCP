// frames.ts: 게임이 프레임마다 적은 값을 표와 요약으로 바꾼다.
//
// 요약은 눈이 먼저 갈 곳을 짚는다: 가장 큰 튐과 그 시각, 최솟값과 최댓값, 참거짓이 바뀐 때.

export interface FrameTable {
  names: string[];
  rows: [number, unknown[]][];
}

export interface ValueSummary {
  name: string;
  first: unknown;
  last: unknown;
  min?: number;
  max?: number;
  /** 한 프레임 사이에 가장 크게 변한 곳. */
  jump?: { by: number; at: number };
  /** 참거짓이나 글이 바뀐 때. */
  changes?: { at: number; to: unknown }[];
}

const isNumbers = (v: unknown): v is number[] => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'number');
const round = (v: number, d = 5): number => Number(v.toFixed(d));

function distance(a: number[], b: number[]): number {
  return Math.sqrt(a.reduce((n, x, i) => n + (x - (b[i] ?? 0)) ** 2, 0));
}

export function summarizeFrames(t: FrameTable): { frames: number; seconds: number; longestFrameMs: number; values: ValueSummary[] } {
  const rows = t.rows;
  const times = rows.map((r) => r[0]);
  let longest = 0;
  for (let i = 1; i < times.length; i++) longest = Math.max(longest, times[i]! - times[i - 1]!);
  return {
    frames: rows.length,
    seconds: round((times.at(-1) ?? 0) - (times[0] ?? 0), 3),
    longestFrameMs: round(longest * 1000, 1),
    values: t.names.map((name, c) => {
      const col = rows.map((r) => r[1][c]);
      const out: ValueSummary = { name, first: col[0], last: col.at(-1) };
      const numeric = col.every((v) => typeof v === 'number');
      const vectors = !numeric && col.every(isNumbers);
      if (numeric && col.length > 0) {
        const nums = col as number[];
        out.min = nums.reduce((a, b) => Math.min(a, b));
        out.max = nums.reduce((a, b) => Math.max(a, b));
      }
      if (numeric || vectors) {
        for (let i = 1; i < col.length; i++) {
          const by = numeric ? Math.abs((col[i] as number) - (col[i - 1] as number)) : distance(col[i] as number[], col[i - 1] as number[]);
          if (by > (out.jump?.by ?? 0)) out.jump = { by: round(by), at: round(times[i]!, 3) };
        }
      } else {
        const changes: { at: number; to: unknown }[] = [];
        for (let i = 1; i < col.length; i++) {
          if (JSON.stringify(col[i]) !== JSON.stringify(col[i - 1])) changes.push({ at: round(times[i]!, 3), to: col[i] });
        }
        if (changes.length > 0) out.changes = changes.slice(0, 20);
      }
      return out;
    }),
  };
}

const cell = (v: unknown): string => {
  const s = typeof v === 'string' ? v : v === undefined ? '' : JSON.stringify(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** 표 프로그램에서 여는 CSV. 엑셀이 한글을 읽게 BOM 을 붙인다. offset 을 더하면 녹화의 시각이 된다. */
export function framesCsv(t: FrameTable, offset = 0): string {
  const head = ['초', ...t.names].map(cell).join(',');
  return '\ufeff' + [head, ...t.rows.map(([at, v]) => [round(at + offset, 4), ...t.names.map((_, i) => cell(v[i]))].join(','))].join('\n') + '\n';
}
