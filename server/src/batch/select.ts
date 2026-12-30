// select.ts: 묶음에서 이번에 돌릴 시험만 고른다.
//
// 시험마다 결과에 영향을 주는 것들의 지문을 뜬다: 시험 코드, 기대는 앞 시험, setup, 오류를 가리는 조건, 실행 인자와 설정,
// 미션, 게임 실행 파일, 그리고 covers 로 말한 파일들이다. covers 가 없으면 싣는 모드 전부다.
// 지난번에 맞았고 그 뒤로 지문이 그대로면 다시 돌려도 새로 알 것이 없으므로 건너뛴다.
// 하나라도 모르면(목록을 못 읽음, 따라갈 수 없는 모드 인자, 이어 쓰는 프로필) 돌린다.
// 건너뛴 것은 맞은 것으로 세지 않고 언제 맞았는지를 따로 적는다.
//
// 코드는 고를 때 한 번 읽고, 읽은 그대로 돌린다. 지문을 뜬 것과 돌린 것이 달라지지 않게 하려는 것이다.

import { createHash } from 'node:crypto';
import { createReadStream, promises as fsp } from 'node:fs';
import path from 'node:path';
import { baseName, readCode, type BatchPlan, type BatchStep, type BatchTest } from './spec.js';

/** 이보다 많으면 지문을 뜨지 않는다. 훑는 데 걸리는 시간이 시험보다 길어진다. */
const FILES_MAX = 5000;
const KEEP = 500;
/** 이보다 큰 PBO 는 앞과 뒤만 읽는다. 앞에 목록이, 끝에 내용 전체의 체크섬이 있어 내용이 바뀌면 달라진다. 다른 파일은 다 읽는다. */
const WHOLE_MAX = 1024 * 1024;
const EDGE = 64 * 1024;
/** 데몬이 따라갈 수 없는 모드를 싣는 인자. */
const HIDDEN_MOD = /-(server)?mod=/i;
/** 데몬이 비우지 못하는 프로필로 띄우는 인자. */
const OWN_PROFILE = /-(profiles|name)=/i;

/** 무엇의 지문인지와 지문. 이름은 "종류:경로" 다. */
export type Prints = Record<string, string>;

interface Past {
  /** 그 시험이 마지막으로 끝난 때와 걸린 시간, 그때의 시험 코드. */
  at: number;
  ok: boolean;
  seconds: number;
  code?: string;
  /** 마지막으로 맞은 때의 지문과 결과 폴더. 그 뒤에 틀렸으면 없다. */
  passed?: { at: number; out: string; prints: Prints };
}
export type History = Record<string, Past>;

export interface SelectInput {
  plan: BatchPlan;
  /** 띄우는 인자와, 실행에 쓰이는 데몬 설정과, 스택. 지문에 그대로 들어간다. */
  play: { mission?: string; name?: string };
  settings: unknown;
  /** 싣는 모드 경로들. 싣는 차례다. 모르면 null. */
  mods: readonly string[] | null;
  /** 미션 폴더나 PBO. 없으면 null. */
  mission: string | null;
  /** 게임과 전용 서버의 실행 파일. */
  exes: readonly string[];
}

export interface Selection {
  run: { test: BatchTest; why: string }[];
  unchanged: { name: string; passedAt: number; out: string }[];
  /** 고른 시험만 담은 묶음. 파일을 읽은 코드가 들어 있다. */
  plan: BatchPlan;
  prints: Map<string, Prints | null>;
  /** 시험마다 본 파일들의 고친 때. 도는 동안 바뀌었다가 되돌아온 것을 안다. */
  touched: Map<string, string>;
  /** 시험들이 도는 데 걸릴 시간(초). */
  seconds: number;
}

const digest = (v: unknown): string => createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v) ?? '').digest('hex').slice(0, 24);

/** 앞서 읽은 파일의 지문. 크기, 고친 때, 바뀐 때, 파일 번호가 모두 같으면 다시 읽지 않는다. */
const seen = new Map<string, { stamp: string; print: string }>();

async function filePrint(file: string, touched: string[]): Promise<string> {
  const s = await fsp.stat(file, { bigint: true });
  touched.push(`${file}|${s.size}|${s.mtimeNs}`);
  const stamp = [s.size, s.mtimeNs, s.ctimeNs, s.ino].join('|');
  const had = seen.get(file);
  if (had?.stamp === stamp) return had.print;
  const h = createHash('sha256').update(String(s.size));
  if (s.size <= BigInt(WHOLE_MAX) || !/\.pbo$/i.test(file)) for await (const chunk of createReadStream(file)) h.update(chunk as Buffer);
  else {
    const fh = await fsp.open(file, 'r');
    try {
      for (const at of [0, Number(s.size) - EDGE]) {
        const buf = Buffer.alloc(EDGE);
        const { bytesRead } = await fh.read(buf, 0, EDGE, at);
        h.update(buf.subarray(0, bytesRead));
      }
    } finally {
      await fh.close();
    }
  }
  const print = h.digest('hex').slice(0, 24);
  if (seen.size > FILES_MAX * 4) seen.clear();
  seen.set(file, { stamp, print });
  return print;
}

/** 파일이나 폴더 안의 파일들의 지문. 없으면 던진다. */
async function treePrint(target: string, touched: string[], keep: (name: string) => boolean = () => true): Promise<string> {
  const files: string[] = [];
  const visit = async (p: string): Promise<void> => {
    if (!(await fsp.stat(p)).isDirectory()) {
      if (p === target || keep(path.basename(p))) files.push(p);
      if (files.length > FILES_MAX) throw new Error('파일이 너무 많다');
      return;
    }
    for (const e of (await fsp.readdir(p)).sort()) await visit(path.join(p, e));
  };
  await visit(target);
  const out: string[] = [];
  for (let n = 0; n < files.length; n += 32) {
    out.push(...(await Promise.all(files.slice(n, n + 32).map(async (f) => `${path.relative(target, f).toLowerCase()}|${await filePrint(f, touched)}`))));
  }
  return digest(out);
}

/** covers 한 줄에 맞는 파일들. 마지막 칸에 * 를 쓸 수 있다. */
export async function coveredFiles(pattern: string): Promise<string[]> {
  const last = path.basename(pattern);
  if (!last.includes('*')) return (await fsp.stat(pattern).then(() => true, () => false)) ? [pattern] : [];
  const re = new RegExp('^' + last.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
  const dir = path.dirname(pattern);
  return (await fsp.readdir(dir).catch(() => [] as string[])).filter((n) => re.test(n)).sort().map((n) => path.join(dir, n));
}

const MOD_FILE = /\.(pbo|dll|cpp|hpp)$/i;

/** 파일을 읽어 코드로 바꾼다. */
function loadStep<T extends BatchStep>(s: T): T {
  if (s.file === undefined) return s;
  const { file: _file, ...rest } = s;
  return { ...rest, code: readCode(s) } as T;
}

/** 코드를 모두 읽는다. 못 읽은 것은 그대로 두고 이름을 적는다. 그 시험은 견줄 수 없으므로 돌리고, 돌릴 때 틀린다. */
function loadPlan(plan: BatchPlan): { plan: BatchPlan; unread: Set<string>; setupUnread: boolean } {
  const unread = new Set<string>();
  const attempt = <T extends BatchStep>(s: T, failed: () => void): T => {
    try {
      return loadStep(s);
    } catch {
      failed();
      return s;
    }
  };
  let setupUnread = false;
  const setup = plan.setup.map((s) => attempt(s, () => (setupUnread = true)));
  const tests = plan.tests.map((t) => {
    const failed = (): void => void unread.add(t.name);
    return { ...attempt(t, failed), ...(t.also ? { also: t.also.map((s) => attempt(s, failed)) } : {}) };
  });
  return { plan: { ...plan, setup, tests }, unread, setupUnread };
}

/** 모든 시험이 함께 쓰는 것의 지문. 하나라도 못 뜨면 null 이다. */
async function sharedPrints(input: SelectInput, plan: BatchPlan, touched: string[]): Promise<{ base: Prints; mods: Prints | null } | null> {
  // 프로필의 저장값을 이어 쓰면 앞 시험이 남긴 것이 결과를 바꾼다. 무엇이 남았는지 견줄 수 없다.
  if (!plan.cleanProfile) return null;
  if (HIDDEN_MOD.test(JSON.stringify([input.play, input.settings])) || OWN_PROFILE.test(JSON.stringify(input.play))) return null;
  try {
    const base: Prints = {
      '실행 인자:': digest(input.play),
      '설정:': digest(input.settings),
      'setup:': digest(plan.setup),
      '오류와 모을 줄의 조건:': digest([plan.ignoreErrors, plan.collect]),
    };
    for (const exe of input.exes) base[`실행 파일:${exe.toLowerCase()}`] = await treePrint(exe, touched);
    if (input.mission) base[`미션:${input.mission.toLowerCase()}`] = await treePrint(input.mission, touched);
    let mods: Prints | null = null;
    if (input.mods) {
      mods = { '모드 차례:': digest(input.mods.map((x) => x.toLowerCase())) };
      for (const x of input.mods) mods[`모드:${x.toLowerCase()}`] = await treePrint(x, touched, (n) => MOD_FILE.test(n));
    }
    return { base, mods };
  } catch {
    return null;
  }
}

/** 시험 자신의 것. 시간 제한도 맞고 틀림을 바꾼다. 고르는 데만 쓰는 칸은 뺀다. */
function codePrint(t: BatchTest): string {
  const { covers: _c, needs: _n, required: _r, timeoutSec = 60, ...rest } = t;
  return digest([rest, timeoutSec]);
}

async function printsOf(t: BatchTest, earlier: readonly BatchTest[], done: ReadonlyMap<string, Prints | null>, shared: { base: Prints; mods: Prints | null } | null, touched: string[]): Promise<Prints | null> {
  if (!shared) return null;
  try {
    const own: Prints = { ...shared.base, '시험 코드:': codePrint(t) };
    // 앞 시험이 만든 상태를 이어 쓴다. 앞 시험이나 그 차례가 바뀌면 이 시험도 바뀐 것이다.
    const before: [string, Prints][] = [];
    for (const e of earlier) {
      if (e.required !== true && !(t.needs ?? []).includes(baseName(e))) continue;
      const print = done.get(e.name);
      if (!print) return null;
      before.push([e.name, print]);
    }
    if (before.length > 0) own['앞 시험:'] = digest(before);
    if (!t.covers) return shared.mods ? { ...own, ...shared.mods } : null;
    for (const c of t.covers) {
      const files = await coveredFiles(c);
      if (files.length === 0) return null;
      own[`파일:${path.resolve(c).toLowerCase()}`] = digest(await Promise.all(files.map(async (f) => [f.toLowerCase(), await treePrint(f, touched)])));
    }
    return own;
  } catch {
    return null;
  }
}

/** 지문의 이름을 사람이 읽을 말로. */
function label(key: string): string {
  const at = key.indexOf(':');
  const [kind, what] = [key.slice(0, at), key.slice(at + 1)];
  return what ? `${kind} ${path.win32.basename(what)}` : kind;
}

/** 띄우는 데 1분을 더한 어림 시간(분). */
export function guessMinutes(seconds: number): number {
  return Math.min(40, Math.max(3, Math.ceil(seconds / 60) + 1));
}

export function historyKey(play: { mission?: string; name?: string }, t: BatchTest): string {
  return [play.mission ?? play.name ?? '', t.file ?? '', t.name].join('|').toLowerCase();
}

function changes(before: Prints, now: Prints): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(now)])].filter((k) => before[k] !== now[k]);
}

/** 돌릴 시험을 고른다. all 이면 모두 돌린다. 순서는 묶음에 적힌 대로다. */
export async function selectTests(input: SelectInput, history: History, all: boolean): Promise<Selection> {
  const { plan: loaded, unread, setupUnread } = loadPlan(input.plan);
  const common: string[] = [];
  const shared = setupUnread ? null : await sharedPrints(input, loaded, common);
  const touched = new Map<string, string>();
  const { tests } = input.plan;
  const prints = new Map<string, Prints | null>();
  const why = new Map<string, string>();
  const past = (t: BatchTest): Past | undefined => history[historyKey(input.play, t)];
  for (const [n, t] of tests.entries()) {
    const own: string[] = [];
    const now = unread.has(t.name) ? null : await printsOf(loaded.tests[n]!, loaded.tests.slice(0, n), prints, shared, own);
    touched.set(t.name, digest([...common, ...own].sort()));
    prints.set(t.name, now);
    const p = past(t);
    if (all) why.set(t.name, '모두 돌리라고 했다');
    else if (!p) why.set(t.name, '처음이다');
    else if (!p.ok) why.set(t.name, '지난번에 틀렸다');
    else if (!now) why.set(t.name, '바뀐 것이 없는지 알 수 없다(프로필을 이어 쓰거나, 모드나 파일을 다 읽지 못했다)');
    else if (!p.passed) why.set(t.name, '지난번에 도는 동안 바뀌어 무엇으로 맞았는지 모른다');
    else {
      const diff = changes(p.passed.prints, now);
      if (diff.length > 0) why.set(t.name, `바뀌었다: ${diff.slice(0, 3).map(label).join(', ')}${diff.length > 3 ? ` 밖에 ${diff.length - 3}개` : ''}`);
    }
  }
  // 돌릴 시험이 기대는 앞 시험도 함께 돌린다. 뒤에서부터 보면 이어진 것도 한 번에 따라온다.
  for (let i = tests.length - 1; i >= 0; i--) {
    const t = tests[i]!;
    if (why.has(t.name)) continue;
    const user = tests.slice(i + 1).find((x) => why.has(x.name) && (t.required === true || (x.needs ?? []).includes(baseName(t))));
    if (user) why.set(t.name, `"${user.name}" 에 필요하다`);
  }
  return {
    run: tests.filter((t) => why.has(t.name)).map((test) => ({ test, why: why.get(test.name)! })),
    unchanged: tests.filter((t) => !why.has(t.name)).map((t) => ({ name: t.name, passedAt: past(t)!.passed!.at, out: past(t)!.passed!.out })),
    plan: { ...loaded, tests: loaded.tests.filter((t) => why.has(t.name)) },
    prints,
    touched,
    // 같은 코드로 돌려 본 시험은 그때 걸린 시간, 아니면 시간 제한의 절반으로 본다.
    seconds: tests.reduce((sum, t, n) => {
      if (!why.has(t.name)) return sum;
      const p = past(t);
      return sum + (p && p.seconds > 0 && p.code === codePrint(loaded.tests[n]!) ? p.seconds : (t.timeoutSec ?? 60) / 2);
    }, 0),
  };
}

/**
 * 돌린 결과를 적는다. 띄우기 전과 끝난 뒤의 지문이 같을 때만 "이 상태로 맞았다" 고 남긴다.
 * 도는 동안 고쳤으면 무엇으로 맞은 것인지 모른다. 더 나중에 끝난 결과가 이미 있으면 그대로 둔다.
 */
export function remember(
  history: History,
  play: SelectInput['play'],
  results: readonly { test: BatchTest; ok: boolean; seconds: number; at: number }[],
  before: Selection,
  after: Pick<Selection, 'prints' | 'touched'>,
  out: string,
): History {
  const next: History = { ...history };
  for (const r of results) {
    const key = historyKey(play, r.test);
    // 같은 때에 끝났으면 틀린 쪽을 남긴다.
    const had = next[key];
    if (had && (had.at > r.at || (had.at === r.at && !had.ok))) continue;
    const [a, b] = [before.prints.get(r.test.name), after.prints.get(r.test.name)];
    const steady = a && b && changes(a, b).length === 0 && before.touched.get(r.test.name) === after.touched.get(r.test.name);
    const ran = before.plan.tests.find((t) => t.name === r.test.name);
    next[key] = {
      at: r.at,
      ok: r.ok,
      seconds: r.seconds,
      ...(ran ? { code: codePrint(ran) } : {}),
      ...(r.ok && steady ? { passed: { at: r.at, out, prints: a } } : {}),
    };
  }
  return Object.fromEntries(Object.entries(next).sort((x, y) => y[1].at - x[1].at).slice(0, KEEP));
}

/** 고른 뒤에 바뀐 시험들. skipped 는 바뀐 것이 없다고 할 수 없고, ran 은 지금 코드로 돌린 것이 아니다. */
export function changedSince(before: Selection, after: Pick<Selection, 'prints'>): { skipped: string[]; ran: string[] } {
  const moved = (n: string): boolean => {
    const [a, b] = [before.prints.get(n), after.prints.get(n)];
    return a !== null && a !== undefined && (!b || changes(a, b).length > 0);
  };
  return { skipped: before.unchanged.map((u) => u.name).filter(moved), ran: before.run.map((r) => r.test.name).filter(moved) };
}
