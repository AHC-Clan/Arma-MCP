// spec.ts: 시험 묶음의 모양과 검사. 도구 입력 스키마이기도 하다.

import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { sanitizeSqf } from '../exec/sanitize.js';

const CODE = {
  file: z.string().optional().describe('SQF 파일의 절대경로. 띄울 때 읽으므로 기다리는 동안 고쳐도 된다.'),
  code: z.string().optional().describe('SQF 글. file 대신 준다.'),
};
const ON = z
  .string()
  .regex(/^(client([1-9]|1[0-6])|server|all)$/)
  .optional();

const STEP = z.object({ ...CODE, on: ON.describe("돌릴 곳. 'client1'(기본), 'client2', 'server', 'all'.") });
export type BatchStep = z.infer<typeof STEP>;

export const RECORD_INPUT = z
  .union([
    z.boolean(),
    z.object({
      fps: z.number().int().min(5).max(120).optional().describe('기본 60.'),
      values: z
        .record(z.string().max(60), z.string().max(2000))
        .optional()
        .describe('프레임마다 적을 값. 이름과 SQF 식. 예: {"손과 휴대폰": "(player selectionPosition \\"lefthand\\") distance AP_pos"}'),
      client: z.number().int().min(1).max(16).optional().describe('찍을 클라 순번(기본 1).'),
      others: z.boolean().optional().describe('true 면 다른 클라의 화면도 함께 찍는다. 옆 사람 눈에 보이는 것을 견줄 때 쓴다.'),
    }),
  ])
  .optional();

const TEST = z.object({
  name: z.string().trim().min(1).max(60),
  ...CODE,
  on: ON.describe("돌릴 곳. 기본은 'client1' 이다. 싱글도 그렇다."),
  also: z.array(STEP).max(8).optional().describe('같은 때에 다른 곳에서 함께 돌릴 코드. 접속자 둘의 일을 맞출 때 쓴다.'),
  until: z
    .string()
    .optional()
    .describe('코드가 끝난 뒤 참이 되기를 기다릴 SQF 식. 코드가 spawn 으로 일을 따로 돌릴 때 준다. 예: "!isNil \\"T_done\\""'),
  timeoutSec: z.number().min(1).max(900).optional().describe('이 시험의 시간 제한(기본 60).'),
  record: RECORD_INPUT.describe('시험 동안 게임 창을 녹화한다. 그림판과 값 표가 함께 나온다. ffmpeg 가 있어야 한다.'),
  fps: z
    .array(z.number().int().min(5).max(120))
    .min(1)
    .max(6)
    .optional()
    .describe('같은 시험을 이 초당 장수들로 늦춰 가며 되풀이한다. 예: [25, 45, 60]. 느린 PC 에서만 떨리는 동작을 찾는다. 결과에 실제로 나온 장수가 적힌다.'),
  shot: z.boolean().optional().describe('true 면 시험이 끝난 순간의 화면을 한 장 찍는다.'),
  covers: z
    .array(z.string().min(1).max(500))
    .min(1)
    .max(30)
    .optional()
    .describe('이 시험이 보는 파일이나 폴더의 절대경로(소스나 PBO). 마지막 칸에 * 를 쓴다. 이것이 안 바뀌었고 지난번에 맞았으면 건너뛴다. 안 주면 싣는 모드가 하나라도 바뀔 때마다 돈다.'),
  needs: z.array(z.string()).max(20).optional().describe('먼저 돌아야 하는 앞 시험의 이름. 이 시험을 돌릴 때 함께 돈다.'),
  required: z.boolean().optional().describe('true 면 이 시험이 틀렸을 때 나머지를 돌리지 않고 끝낸다.'),
});
export type BatchTest = z.infer<typeof TEST>;

export const BATCH_FIELDS = {
  tests: z.array(TEST).min(1).max(100).optional().describe('차례로 돌릴 시험들.'),
  setup: z.array(STEP).max(20).optional().describe('시험 앞에 한 번 돌릴 코드들. 하나라도 틀리면 시험을 돌리지 않는다.'),
  collect: z
    .array(z.string().min(1).max(200))
    .max(10)
    .optional()
    .describe('결과에 담을 RPT 줄의 정규식. 예: ["\\\\[T33\\\\]"]'),
  ignoreErrors: z.array(z.string().min(1).max(200)).max(30).optional().describe('틀린 것으로 세지 않을 RPT 오류의 정규식.'),
  out: z.string().optional().describe('결과를 둘 폴더의 절대경로. 기본은 데몬이 만드는 폴더다.'),
  cleanProfile: z
    .boolean()
    .optional()
    .describe('띄우기 전에 시험 프로필의 저장값(profileNamespace)을 비운다. 앞 시험이 남긴 그래픽 설정과 색이 섞이지 않는다. stack 을 안 주면 기본 true.'),
  keepOpen: z
    .boolean()
    .optional()
    .describe('true 면 다 돈 뒤 게임을 끄지 않는다. 켠 채 바로 고쳐 볼 것이 있을 때만 쓴다. 기본은 바로 끈다.'),
};

/** fps 로 펴기 전의 이름. */
export function baseName(t: BatchTest): string {
  return t.fps?.length === 1 ? t.name.replace(/ 초당 \d+장$/, '') : t.name;
}

/** fps 를 여럿 준 시험을 장수마다 하나씩으로 편다. */
export function expandFps(tests: readonly BatchTest[]): BatchTest[] {
  return tests.flatMap((t) => {
    const rates = [...new Set(t.fps ?? [])];
    return rates.length === 0 ? [t] : rates.map((f) => ({ ...t, name: `${t.name} 초당 ${f}장`, fps: [f] }));
  });
}

export interface BatchPlan {
  tests: BatchTest[];
  setup: BatchStep[];
  collect: string[];
  ignoreErrors: string[];
  out?: string;
  cleanProfile: boolean;
  keepOpen: boolean;
  /** 시험을 시작해도 되는 시간(분). 지나면 남은 시험을 시작하지 않는다. 없으면 보지 않는다. */
  limitMin?: number;
}

/** 코드를 읽는다. 편집기가 붙인 BOM 은 벗긴다. */
export function readCode(step: { file?: string; code?: string }): string {
  if (step.code !== undefined) return step.code;
  const text = readFileSync(step.file!, 'utf8');
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function stepProblem(step: { file?: string; code?: string }, where: string): string | null {
  if ((step.file === undefined) === (step.code === undefined)) return `${where}: file 과 code 가운데 하나만 준다`;
  if (step.file === undefined) return step.code!.trim() ? sqfProblem(step.code!, `${where}: code`) : `${where}: code 가 비어 있다`;
  if (!path.isAbsolute(step.file)) return `${where}: file 은 절대경로로 준다: ${step.file}`;
  if (!existsSync(step.file) || !statSync(step.file).isFile()) return `${where}: 파일이 없다: ${step.file}`;
  return sqfProblem(readCode(step), `${where}: ${step.file}`);
}

/** 게임을 띄우기 전에 알 수 있는 SQF 글의 잘못. */
export function sqfProblem(text: string, where: string): string | null {
  const bracket = bracketProblem(text);
  if (bracket) return `${where} 의 ${bracket}`;
  // 주석 안의 지시문은 어차피 지워진다.
  const macro = /^[ \t]*#[ \t]*(include|define|if|ifdef|ifndef)\b/m.exec(sanitizeSqf(text).code);
  if (macro) return `${where} 에 #${macro[1]} 이 있다. 실행 경로는 전처리를 하지 않는다. 풀어 쓴 코드를 준다`;
  return null;
}

/**
 * 괄호와 따옴표의 짝을 본다. 오타 하나로 게임을 띄웠다 끄는 일을 막는다.
 * SQF 글은 "" 로 따옴표를 겹쳐 쓰고, 큰따옴표와 작은따옴표 글이 있다.
 */
export function bracketProblem(source: string): string | null {
  const open: { ch: string; line: number }[] = [];
  const pair: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
  let line = 1;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === '\n') line += 1;
    else if (ch === '/' && source[i + 1] === '/') {
      while (i + 1 < source.length && source[i + 1] !== '\n') i += 1;
    } else if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end < 0) return `${line}번째 줄에서 연 주석이 안 닫혔다`;
      line += source.slice(i, end).split('\n').length - 1;
      i = end + 1;
    } else if (ch === '"' || ch === "'") {
      const began = line;
      for (i += 1; ; i++) {
        if (i >= source.length) return `${began}번째 줄에서 연 따옴표가 안 닫혔다`;
        if (source[i] === '\n') line += 1;
        if (source[i] !== ch) continue;
        if (source[i + 1] !== ch) break;
        i += 1;
      }
    } else if ('([{'.includes(ch)) open.push({ ch, line });
    else if (pair[ch]) {
      const last = open.pop();
      if (!last) return `${line}번째 줄의 ${ch} 에 짝이 없다`;
      if (last.ch !== pair[ch]) return `${last.line}번째 줄의 ${last.ch} 를 ${line}번째 줄의 ${ch} 가 닫는다`;
    }
  }
  const left = open.pop();
  return left ? `${left.line}번째 줄의 ${left.ch} 가 안 닫혔다` : null;
}

function clientOf(on: string | undefined): number {
  const m = /^client(\d+)$/.exec(on ?? 'client1');
  return m ? Number(m[1]) : 0;
}

/** 게임을 띄우기 전에 알 수 있는 잘못을 모두 찾는다. 없으면 빈 배열이다. */
export function planProblems(plan: BatchPlan, launch: { mode: 'sp' | 'mp'; clients: number }): string[] {
  const out: string[] = [];
  const place = (on: string | undefined, where: string): void => {
    if (launch.mode === 'sp' && on === 'server') return;
    if (clientOf(on) > launch.clients) out.push(`${where}: ${on} 이 없다. 클라는 ${launch.clients}개다`);
  };
  const names = new Set<string>();
  plan.setup.forEach((s, i) => {
    const p = stepProblem(s, `setup ${i + 1}`);
    if (p) out.push(p);
    place(s.on, `setup ${i + 1}`);
  });
  for (const t of plan.tests) {
    const where = `시험 "${t.name}"`;
    if (names.has(t.name)) out.push(`${where}: 같은 이름이 둘이다`);
    names.add(t.name);
    for (const s of [t, ...(t.also ?? [])]) {
      const p = stepProblem(s, where);
      if (p) out.push(p);
      place(s.on, where);
    }
    const before = plan.tests.slice(0, plan.tests.indexOf(t)).map(baseName);
    for (const n of t.needs ?? []) if (!before.includes(n)) out.push(`${where}: needs 의 "${n}" 이 앞에 없다`);
    for (const c of t.covers ?? []) if (!path.isAbsolute(c)) out.push(`${where}: covers 는 절대경로로 준다: ${c}`);
    if (t.until !== undefined && bracketProblem(t.until)) out.push(`${where}: until 의 ${bracketProblem(t.until)}`);
    if (typeof t.record === 'object') {
      if ((t.record.client ?? 1) > launch.clients) out.push(`${where}: record.client ${t.record.client} 가 없다`);
      for (const [name, expr] of Object.entries(t.record.values ?? {})) {
        if (bracketProblem(expr)) out.push(`${where}: 값 "${name}" 의 ${bracketProblem(expr)}`);
      }
    }
  }
  for (const [what, list] of [['collect', plan.collect], ['ignoreErrors', plan.ignoreErrors]] as const) {
    for (const re of list) {
      try {
        new RegExp(re);
      } catch (error) {
        out.push(`${what} 의 정규식이 잘못됐다: ${(error as Error).message}`);
      }
    }
  }
  if (plan.out !== undefined && !path.isAbsolute(plan.out)) out.push(`out 은 절대경로로 준다: ${plan.out}`);
  return out;
}
