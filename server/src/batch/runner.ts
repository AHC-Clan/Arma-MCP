// runner.ts: 시험 묶음 하나를 처음부터 끝까지 돌린다.
//
// 띄우기, 게임에 보내기, 찍기, 끄기는 io 로 받는다. 그래서 게임 없이 시험할 수 있다.
//
// 시험 하나가 맞았다고 보는 조건: 끝까지 돌았고, AMT_check 가 모두 맞았고, 그동안 새 RPT 오류가 없다.
// 시험을 시작하기 전부터 나오던 오류는 이 묶음의 탓이 아니므로 세지 않는다. 결과에는 따로 적는다.
//
// 어떻게 끝나든 게임은 끈다. keepOpen 을 줬고 게임이 살아 있을 때만 켜 둔다.

import { promises as fsp } from 'node:fs';
import path from 'node:path';
import type { Ffmpeg } from '../media/ffmpeg.js';
import { framesCsv, summarizeFrames, type FrameTable } from '../media/frames.js';
import { scanVideo, type Finding } from '../media/inspect.js';
import type { Recording } from '../media/record.js';
import { SHEET_MAX, makeSheet } from '../media/sheet.js';
import { extractErrorBlocks } from '../rpt/rptReader.js';
import {
  MessageReader,
  PRELUDE_SQF,
  STOP_FRAMES_SQF,
  STOP_TEST_SQF,
  beginTestSqf,
  endSlowFramesSqf,
  frameLogSqf,
  shotDoneSqf,
  slowFramesSqf,
  testSqf,
  type GameMessage,
} from './protocol.js';
import { RptTail } from './rptTail.js';
import { readCode, type BatchPlan, type BatchStep, type BatchTest } from './spec.js';

export interface CheckResult {
  label: string;
  ok: boolean;
  detail?: unknown;
}

export interface TestResult {
  name: string;
  ok: boolean;
  /** 틀린 까닭. 맞았으면 없다. */
  why?: string;
  seconds: number;
  /** 끝난 때. */
  at: number;
  value?: unknown;
  checks: CheckResult[];
  logs: { label: string; value: unknown }[];
  shots: { label: string; file: string }[];
  /** 이 시험 동안 새로 난 RPT 오류. */
  errors: string[];
  /** collect 에 맞은 RPT 줄. */
  lines: string[];
  videos?: { client: number; file: string; sheet?: string; odd?: Finding[] }[];
  /** incomplete 면 게임이 적은 값이 다 오지 않은 것이다. */
  frames?: ReturnType<typeof summarizeFrames> & { csv: string; incomplete?: true };
  /** 초당 몇 장으로 늦췄고 실제로 몇 장이 나왔나. */
  fps?: { asked: number; got: number };
  notes?: string[];
}

export interface BatchOutcome {
  ok: boolean;
  error?: string;
  tests: TestResult[];
  /** 돌리지 못한 시험의 이름. */
  skipped: string[];
  /** 말한 시간이 다 되어 남은 시험을 시작하지 않았다. */
  timeUp?: true;
  /** 시험 전부터 나오던 오류의 가짓수. */
  knownErrors: number;
  rpt: string[];
}

export interface ExecAnswer {
  ok: boolean;
  error?: string;
}

export interface BatchIo {
  mode: 'sp' | 'mp';
  /** 떠 있는 클라의 순번들. */
  clients: readonly number[];
  /** 게임에 코드를 보낸다. 'client1', 'server', 'all'. */
  exec(on: string, code: string): Promise<ExecAnswer>;
  /** 그 기계의 이번 RPT. */
  rpt(on: string): string | null;
  shoot(client: number, out: string): Promise<string | null>;
  record(client: number, out: string, fps: number | undefined): Promise<Recording>;
  /** 게임이 죽었거나 미션이 끝났으면 그 까닭. */
  gone(): string | null;
  /** gone 보다 느리지만 프로세스까지 새로 본다. 시험이 끝날 때마다 한 번 부른다. */
  check?(): Promise<string | null>;
  ffmpeg: Ffmpeg | null;
}

const DEFAULT_TIMEOUT_SEC = 60;
/** RPT 마지막 줄이 쓰이기를 기다리는 시간. */
const SETTLE_MS = 250;
const SHEET_STEP_MS = 50;
/** 영상에서 시험 앞뒤로 함께 살피는 시간(초). */
const LEAD_SEC = 0.1;
const TAIL_SEC = 0.3;
const BEGIN_WAIT_MS = 10_000;
const FPS_WAIT_MS = 5000;
/** 시킨 장수의 이만큼도 안 나왔으면 알린다. */
const FPS_SHORT = 0.9;
/** 프레임 값이 다 쓰이기를 기다리는 시간. 10분을 적으면 줄이 만 개쯤이다. */
const FRAMES_WAIT_MS = 30_000;

function emptyResult(name: string): TestResult {
  return { name, ok: false, seconds: 0, at: Date.now(), checks: [], logs: [], shots: [], errors: [], lines: [] };
}

export function safeName(name: string): string {
  return name.replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'test';
}

/** 오류 블록의 지문. 시각과 홀로 선 숫자(줄 번호, 좌표)를 빼서 되풀이된 오류를 알아본다. 이름에 붙은 숫자는 남긴다. */
function errorKey(block: readonly string[]): string {
  return block
    .map((l) => l.replace(/^\s*\d{1,2}:\d{2}:\d{2}(\.\d+)?\s*/, '').replace(/(?<![\w.])\d+(\.\d+)?(?![\w.])/g, '#'))
    .join('\n')
    .slice(0, 2000);
}

interface Waiting {
  /** 아직 안 끝난 스크립트. `<기계>/<스크립트>` 다. */
  open: Set<string>;
  finish: (why?: string) => void;
}

const GIVEN_UP = '그만두라고 했다';

export class BatchRunner {
  private readonly tails = new Map<string, { tail: RptTail; reader: MessageReader }>();
  private current: TestResult | null = null;
  /** 지금 도는 시험의 이름표. 다른 이름표가 붙은 기록은 끝난 시험이 늦게 적은 것이다. */
  private id = '';
  private waiting: Waiting | null = null;
  private table: FrameTable | null = null;
  private framesAt = 0;
  private framesEnd: ((count: number) => void) | null = null;
  private readonly late = new Map<string, number>();
  /** 늦춘 화면에서 실제로 나온 초당 장수. 클라 순번마다다. */
  private readonly rates = new Map<string, number>();
  /** 이번 시험의 시작 표시가 온 기계들. */
  private readonly begun = new Set<string>();
  private readonly jobs = new Set<Promise<void>>();
  private readonly known = new Set<string>();
  private readonly collect: RegExp[];
  private readonly ignore: RegExp[];
  private prefix = '';
  private shotCount = 0;
  /** 이름표로 시험 이름을 찾는다. */
  private readonly names = new Map<string, string>();
  /** 앞서 돈 묶음이나 재기가 남긴 기록과 섞이지 않게 하는 이름표 머리. */
  private readonly run36 = Math.random().toString(36).slice(2, 6).padEnd(4, 'x');

  constructor(
    private readonly plan: BatchPlan,
    private readonly io: BatchIo,
    private readonly out: string,
    private readonly signal: AbortSignal,
    private readonly progress: (index: number, results: readonly TestResult[]) => void = () => {},
  ) {
    this.collect = plan.collect.map((r) => new RegExp(r));
    this.ignore = plan.ignoreErrors.map((r) => new RegExp(r, 'i'));
  }

  /** 싱글은 그 게임이 서버이기도 하다. RPT 도 하나다. */
  private machines(): string[] {
    const clients = this.io.clients.map((i) => `client${i}`);
    return this.io.mode === 'mp' ? [...clients, 'server'] : clients;
  }

  private where(on: string | undefined): string {
    const first = `client${this.io.clients[0] ?? 1}`;
    return this.io.mode === 'sp' ? first : (on ?? first);
  }

  /** 코드를 보낼 때 실제로 도는 기계들. */
  private targets(on: string | undefined): string[] {
    const place = this.where(on);
    return place === 'all' ? this.machines() : [place];
  }

  async run(): Promise<BatchOutcome> {
    const tests: TestResult[] = [];
    const until = this.plan.limitMin ? Date.now() + this.plan.limitMin * 60_000 : Infinity;
    let timeUp = false;
    const outcome = (error?: string): BatchOutcome => ({
      ok: !error && tests.length === this.plan.tests.length && tests.every((t) => t.ok),
      ...(error ? { error } : {}),
      ...(timeUp ? { timeUp: true as const } : {}),
      tests,
      skipped: this.plan.tests.slice(tests.length).map((t) => t.name),
      knownErrors: this.known.size,
      rpt: [...this.tails.values()].map((t) => t.tail.file),
    });
    await fsp.mkdir(this.out, { recursive: true });
    try {
      for (const m of this.machines()) {
        const file = this.io.rpt(m);
        // 기록을 못 보는 기계가 있으면 거기서 난 오류와 틀린 검사를 놓친다. 맞았다고 답할 수 없다.
        if (!file) return outcome(`${m} 의 RPT 를 찾지 못해 결과를 읽을 수 없다`);
        const reader = new MessageReader();
        const size = await fsp.stat(file).then((s) => s.size, () => 0);
        const tail = new RptTail(file, size, (line) => this.onLine(m, line, reader));
        this.tails.set(m, { tail, reader });
        tail.start();
      }
      const ready = await this.io.exec('all', PRELUDE_SQF);
      if (!ready.ok) return outcome(`시험 함수를 넣지 못했다: ${ready.error ?? '답이 없다'}`);
      for (const [i, step] of this.plan.setup.entries()) {
        if (this.signal.aborted) return outcome(GIVEN_UP);
        const bad = await this.setup(step, i);
        if (bad) return outcome(`setup ${i + 1} 이 틀려 시험을 돌리지 않았다: ${bad}`);
      }
      await this.learnErrors();
      for (const [i, t] of this.plan.tests.entries()) {
        if (this.signal.aborted) return outcome(GIVEN_UP);
        if (Date.now() >= until) {
          timeUp = true;
          return outcome();
        }
        this.progress(i, tests);
        const result = await this.test(t, i);
        result.at = Date.now();
        // 끝나자마자 게임이 꺼졌으면 맞은 것이 아니다. 그 시험 때문일 수 있다.
        const died = this.signal.aborted ? null : (this.io.gone() ?? (await this.io.check?.().catch(() => null)) ?? null);
        if (died && result.ok) Object.assign(result, { ok: false, why: `끝나자마자 게임이 끝났다: ${died}` });
        tests.push(result);
        if (this.signal.aborted) return outcome(GIVEN_UP);
        const gone = died ?? this.io.gone();
        if (gone) return outcome(`"${t.name}" 도중에 게임이 끝났다: ${gone}`);
        if (t.required && !result.ok) return outcome(`꼭 맞아야 하는 "${t.name}" 이 틀려 나머지를 돌리지 않았다`);
      }
      return outcome();
    } finally {
      await Promise.allSettled([...this.jobs]);
      await Promise.all([...this.tails.values()].map((t) => t.tail.stop()));
      for (const [m, t] of this.tails) await fsp.copyFile(t.tail.file, path.join(this.out, `${m}.rpt`)).catch(() => {});
      for (const t of tests) {
        const count = this.late.get(t.name);
        if (count) (t.notes ??= []).push(`시험이 끝난 뒤에 온 기록 ${count}개는 뺐다. 이 시험이 따로 띄운 스크립트가 늦게 적었다`);
      }
    }
  }

  // ── 게임이 적은 줄 ──

  private onLine(machine: string, line: string, reader: MessageReader): void {
    const msg = reader.read(line);
    if (msg) this.onMessage(machine, msg);
    else if (this.current && this.collect.some((r) => r.test(line)) && this.current.lines.length < 2000) this.current.lines.push(line.trim());
  }

  private onMessage(machine: string, msg: GameMessage): void {
    if (msg.id !== this.id) {
      if (msg.id.startsWith(this.run36) && (msg.kind === 'log' || msg.kind === 'check' || msg.kind === 'shot' || msg.kind === 'abort')) {
        const name = this.names.get(msg.id);
        if (name) this.late.set(name, (this.late.get(name) ?? 0) + 1);
      }
      // 찍어 달라고 기다리는 스크립트는 풀어 준다.
      if (msg.kind === 'shot') void this.io.exec(machine, shotDoneSqf(msg.n)).catch(() => {});
      return;
    }
    const cur = this.current;
    switch (msg.kind) {
      case 'begin':
        this.begun.add(machine);
        break;
      case 'log':
        cur?.logs.push({ label: msg.label, value: msg.value });
        break;
      case 'check':
        cur?.checks.push({ label: msg.label, ok: msg.ok, ...(msg.detail !== '' ? { detail: msg.detail } : {}) });
        break;
      case 'abort':
        this.waiting?.finish(`앞 조건이 안 맞는다: ${msg.why}`);
        break;
      case 'end':
        if (!this.waiting?.open.delete(`${machine}/${msg.key}`)) break;
        if (cur && msg.key === 's0' && cur.value === undefined) cur.value = msg.value;
        if (this.waiting.open.size === 0) this.waiting.finish();
        break;
      case 'died':
        if (this.waiting?.open.has(`${machine}/${msg.key}`)) this.waiting.finish('스크립트가 오류로 멈췄다');
        break;
      case 'shot':
        this.shoot(machine, msg.n, msg.label);
        break;
      case 'framesStart':
        this.table = { names: msg.names, rows: [] };
        this.framesAt = msg.at;
        break;
      case 'frames':
        for (const r of msg.rows) this.table?.rows.push(r);
        break;
      case 'framesEnd':
        this.framesEnd?.(msg.count);
        break;
      case 'fps':
        this.rates.set(machine, msg.seconds > 0 ? Math.round((msg.frames / msg.seconds) * 10) / 10 : 0);
        break;
    }
  }

  private shoot(machine: string, n: number, label: string): void {
    const m = /^client(\d+)$/.exec(machine);
    const client = m ? Number(m[1]) : 1;
    const cur = this.current;
    // 같은 이름으로 두 번 찍어도 앞 사진을 덮지 않는다.
    this.shotCount += 1;
    const file = path.join(this.out, `${this.prefix}-사진${this.shotCount}-${safeName(label)}${client > 1 ? `-client${client}` : ''}.jpg`);
    const job = (async () => {
      const problem = await this.io.shoot(client, file).catch((error: Error) => error.message);
      if (problem) cur && (cur.notes ??= []).push(`"${label}" 를 못 찍었다: ${problem}`);
      else cur?.shots.push({ label, file });
      await this.io.exec(machine, shotDoneSqf(n));
    })();
    this.jobs.add(job);
    void job.catch(() => {}).finally(() => this.jobs.delete(job));
  }

  // ── 시험 하나 ──

  private async setup(step: BatchStep, i: number): Promise<string | null> {
    const spec: BatchTest = { name: `setup-${i + 1}`, ...step, timeoutSec: 120 };
    const id = await this.begin(`00-setup-${i + 1}`, spec.name, `s${i}`);
    if (typeof id !== 'string') return id.why;
    const r = await this.script(spec, id, [], false);
    this.current = null;
    return r.ok ? null : (r.why ?? '틀림');
  }

  /** 시험의 이름표를 게임에 건다. 앞 시험이 남긴 스크립트는 여기서 멈춘다. */
  private async begin(prefix: string, name: string, tag: string): Promise<string | { why: string }> {
    this.prefix = prefix;
    this.shotCount = 0;
    const id = `${this.run36}${tag}`;
    this.names.set(id, name);
    this.id = id;
    this.begun.clear();
    const sent = await this.io.exec('all', beginTestSqf(id));
    if (!sent.ok) return { why: `게임에 보내지 못했다: ${sent.error ?? '답이 없다'}` };
    const until = Date.now() + BEGIN_WAIT_MS;
    for (;;) {
      const missing = this.machines().filter((m) => !this.begun.has(m));
      if (missing.length === 0) return id;
      const gone = this.io.gone();
      if (gone) return { why: `게임이 끝났다: ${gone}` };
      if (this.signal.aborted) return { why: GIVEN_UP };
      if (Date.now() > until) return { why: `${missing.join(', ')} 의 RPT 에 시작 표시가 나오지 않는다. 결과를 읽을 수 없다` };
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  }

  /** 코드를 돌리고 끝나기를 기다린다. 녹화는 하지 않는다. */
  private async script(t: BatchTest, id: string, also: readonly BatchStep[], own = true): Promise<TestResult> {
    const result: TestResult = emptyResult(t.name);
    // 앞 시험의 끝에 쓰인 줄까지 읽고 시작한다. 그 줄이 이 시험의 것으로 섞이지 않게 한다.
    await Promise.all([...this.tails.values()].map(({ tail }) => tail.pull()));
    this.current = result;
    const from = new Map([...this.tails].map(([m, { tail }]) => [m, tail.offset()]));
    const began = Date.now();
    const scripts = [{ key: 's0', step: t as BatchStep, until: t.until }, ...also.map((step, k) => ({ key: `s${k + 1}`, step, until: undefined }))];
    const open = new Set(scripts.flatMap((s) => this.targets(s.step.on).map((m) => `${m}/${s.key}`)));
    let why: string | undefined;
    const ended = new Promise<void>((resolve) => {
      this.waiting = {
        open,
        finish: (reason) => {
          why ??= reason;
          this.waiting = null;
          resolve();
        },
      };
    });
    const stop = this.waiting!.finish;
    const timeoutSec = t.timeoutSec ?? DEFAULT_TIMEOUT_SEC;
    const timer = setTimeout(() => stop(`${timeoutSec}초 안에 끝나지 않았다`), timeoutSec * 1000);
    const watch = setInterval(() => {
      const gone = this.io.gone();
      if (gone) stop(`게임이 끝났다: ${gone}`);
      else if (this.signal.aborted) stop(GIVEN_UP);
    }, 300);
    try {
      if (this.signal.aborted) stop(GIVEN_UP);
      else {
        // 파일은 지금 읽는다. 자리를 기다리는 동안 고친 것이 들어간다.
        const sent = await Promise.all(
          scripts.map((s) => this.io.exec(this.where(s.step.on), testSqf(id, s.key, readCode(s.step), { until: s.until, own }))),
        );
        const bad = sent.find((s) => !s.ok);
        if (bad) stop(`게임에 보내지 못했다: ${bad.error ?? '답이 없다'}`);
      }
      await ended;
    } catch (error) {
      why ??= (error as Error).message;
    } finally {
      clearTimeout(timer);
      clearInterval(watch);
      this.waiting = null;
    }
    result.seconds = Math.round((Date.now() - began) / 100) / 10;
    if (why && !this.io.gone()) await this.io.exec('all', STOP_TEST_SQF).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    await Promise.all([...this.tails.values()].map(({ tail }) => tail.pull()));
    await Promise.allSettled([...this.jobs]);
    if (this.lost() > 0) {
      // 다른 스크립트가 막 쓰는 중일 수 있다. 한 번 더 읽고 센다.
      await new Promise((resolve) => setTimeout(resolve, SETTLE_MS * 2));
      await Promise.all([...this.tails.values()].map(({ tail }) => tail.pull()));
    }
    const lost = this.lost();
    let unread: string | undefined;
    try {
      result.errors = await this.newErrors(from);
    } catch (error) {
      unread = (error as Error).message;
    }
    const wrong = result.checks.filter((c) => !c.ok);
    if (why) result.why = why;
    else if (wrong.length > 0) result.why = `${wrong.length}가지가 틀렸다: ${wrong.slice(0, 3).map((c) => c.label).join(', ')}`;
    else if (result.errors.length > 0) result.why = `새 RPT 오류가 ${result.errors.length}가지 났다`;
    else if (unread !== undefined) result.why = `RPT 를 읽지 못해 오류가 없었는지 모른다: ${unread}`;
    else if (lost > 0) result.why = `게임이 적은 기록 ${lost}개를 되살리지 못해 맞았는지 모른다`;
    result.ok = result.why === undefined;
    return result;
  }

  private lost(): number {
    return [...this.tails.values()].reduce((n, { reader }) => n + reader.lost(), 0);
  }

  private async test(t: BatchTest, i: number): Promise<TestResult> {
    const id = await this.begin(`${String(i + 1).padStart(2, '0')}-${safeName(t.name)}`, t.name, `t${i}`);
    if (typeof id !== 'string') return { ...emptyResult(t.name), why: id.why };
    const opts = typeof t.record === 'object' ? t.record : {};
    const main = opts.client ?? this.io.clients[0] ?? 1;
    const notes: string[] = [];
    const fps = t.fps?.[0];
    if (fps) {
      const sent = await this.io.exec('all', slowFramesSqf(fps, (t.timeoutSec ?? DEFAULT_TIMEOUT_SEC) + 60));
      if (!sent.ok) return { ...emptyResult(t.name), why: `화면을 초당 ${fps}장으로 늦추지 못했다: ${sent.error ?? '답이 없다'}` };
    }
    const recordings = t.record ? await this.startRecordings(opts, notes) : [];
    const stopped: { client: number; file: string; startedAt: number }[] = [];
    let began = 0;
    let result: TestResult | undefined;
    let frames: { table: FrameTable; complete: boolean } | null = null;
    try {
      const values = opts.values && Object.keys(opts.values).length > 0 ? opts.values : null;
      this.table = null;
      if (values && !this.signal.aborted) {
        const seconds = (t.timeoutSec ?? DEFAULT_TIMEOUT_SEC) + 5;
        const sent = await this.io.exec(this.where(`client${main}`), frameLogSqf(id, { values, seconds }));
        if (!sent.ok) notes.push(`프레임 값을 적지 못했다: ${sent.error ?? '답이 없다'}`);
      }
      began = Date.now();
      result = await this.script(t, id, t.also ?? []);
      if (values && !this.io.gone()) frames = await this.finishFrames(main);
      if (t.shot && !this.io.gone() && !this.signal.aborted) {
        const file = path.join(this.out, `${this.prefix}-끝.jpg`);
        const problem = await this.io.shoot(main, file).catch((error: Error) => error.message);
        if (problem) notes.push(`끝난 화면을 못 찍었다: ${problem}`);
        else result.shots.push({ label: '끝', file });
      }
    } finally {
      if (fps && this.io.gone()) {
        // 하나만 꺼졌을 수 있다. 남은 게임이 느린 채로 있지 않게 답을 기다리지 않고 보낸다.
        void this.io.exec('all', endSlowFramesSqf(id)).catch(() => {});
      } else if (fps) {
        // 시험 코드가 도는 접속자들 가운데 가장 느린 값이다. 서버에서 도는 시험이면 모든 접속자를 본다.
        const where = [t, ...(t.also ?? [])].flatMap((s) => this.targets(s.on)).filter((m) => m !== 'server');
        const got = await this.endSlowFrames(id, where.length > 0 ? where : this.io.clients.map((c) => `client${c}`)).catch(() => null);
        if (got === null) notes.push('실제로 나온 초당 장수를 읽지 못했다');
        else {
          if (result) result.fps = { asked: fps, got };
          if (got < fps * FPS_SHORT) notes.push(`초당 ${fps}장을 시켰는데 ${got}장이 나왔다. 게임이 그만큼 빠르게 돌지 못했다`);
        }
      }
      // 무엇이 틀어져도 녹화는 모두 멈춘다. 살피기는 다 멈춘 뒤에 한다. 하나를 살피는 동안 다른 영상이 길어지지 않게 한다.
      const ends = await Promise.allSettled(recordings.map(async (r) => ({ client: r.client, file: await r.rec.stop(), startedAt: r.rec.startedAt })));
      for (const e of ends) {
        if (e.status === 'fulfilled') stopped.push(e.value);
        else notes.push(`녹화를 마치지 못했다: ${(e.reason as Error).message}`);
      }
    }
    for (const v of stopped) {
      // 녹화는 시험보다 먼저 켜지고 늦게 꺼진다. 준비하느라 멈칫한 것을 흠으로 짚지 않게 시험이 돈 동안만 살핀다.
      const from = Math.max(0, (began - v.startedAt) / 1000 - LEAD_SEC);
      await this.keepVideo(result, v.client, v.file, from, from + LEAD_SEC + result.seconds + TAIL_SEC).catch((error: Error) => notes.push(`영상을 살피지 못했다: ${error.message}`));
    }
    if (frames && frames.table.rows.length > 0) {
      const { table, complete } = frames;
      const csv = path.join(this.out, `${this.prefix}.csv`);
      const rec = recordings.find((r) => r.client === main)?.rec;
      const offset = rec && this.framesAt > 0 ? (this.framesAt - rec.startedAt) / 1000 : 0;
      await fsp.writeFile(csv, framesCsv(table, offset), 'utf8');
      const shifted = { names: table.names, rows: table.rows.map(([at, v]) => [at + offset, v] as [number, unknown[]]) };
      result.frames = { ...summarizeFrames(shifted), csv, ...(complete ? {} : { incomplete: true as const }) };
    }
    if (frames && !frames.complete) notes.push('프레임 값이 다 오지 않았다. 표와 요약은 온 데까지다');
    if (notes.length > 0) result.notes = [...(result.notes ?? []), ...notes];
    this.current = null;
    return result;
  }

  /** 늦추기를 그만두고 실제로 나온 초당 장수를 받는다. 여럿이면 가장 느린 값이다. */
  private async endSlowFrames(id: string, machines: readonly string[]): Promise<number | null> {
    this.rates.clear();
    await this.io.exec('all', endSlowFramesSqf(id));
    const until = Date.now() + FPS_WAIT_MS;
    while (!machines.every((m) => this.rates.has(m))) {
      if (Date.now() > until || this.io.gone()) return null;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return Math.min(...machines.map((m) => this.rates.get(m)!));
  }

  private async startRecordings(opts: { client?: number; others?: boolean; fps?: number }, notes: string[]): Promise<{ client: number; rec: Recording }[]> {
    const clients = opts.others ? this.io.clients : [opts.client ?? this.io.clients[0] ?? 1];
    const out: { client: number; rec: Recording }[] = [];
    for (const client of clients) {
      if (this.signal.aborted) break;
      const file = path.join(this.out, `${this.prefix}${client > 1 ? `-client${client}` : ''}.mp4`);
      try {
        out.push({ client, rec: await this.io.record(client, file, opts.fps) });
      } catch (error) {
        notes.push((error as Error).message);
      }
    }
    return out;
  }

  /** 프레임 적기를 멈추고 다 올 때까지 기다린다. 말한 줄 수가 다 왔는지 본다. */
  private async finishFrames(client: number): Promise<{ table: FrameTable; complete: boolean } | null> {
    const count = new Promise<number>((resolve) => {
      this.framesEnd = resolve;
    });
    await this.io.exec(this.where(`client${client}`), STOP_FRAMES_SQF).catch(() => {});
    let timer: NodeJS.Timeout | undefined;
    const told = await Promise.race([count, new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), FRAMES_WAIT_MS)))]);
    clearTimeout(timer);
    this.framesEnd = null;
    const table = this.table as FrameTable | null;
    return table ? { table, complete: told !== null && table.rows.length === told } : null;
  }

  /** 그림판을 만들고 이상한 장을 찾아 둔다. 실패해도 영상은 남는다. */
  private async keepVideo(result: TestResult, client: number, file: string, from: number, to: number): Promise<void> {
    const video: NonNullable<TestResult['videos']>[number] = { client, file };
    (result.videos ??= []).push(video);
    if (!this.io.ffmpeg) return;
    if (this.signal.aborted) return;
    const scan = await scanVideo(this.io.ffmpeg, file, from, to - from, this.signal);
    if (scan.frames === 0) throw new Error('녹화에 장이 없다');
    const seconds = scan.end - from;
    const odd = scan.found.map((f) => f.finding);
    if (odd.length > 0) video.odd = odd.slice(0, 40);
    const sheet = file.replace(/\.mp4$/i, '-sheet.jpg');
    const everyMs = Math.max(SHEET_STEP_MS, Math.ceil((seconds * 1000) / (SHEET_MAX - 24)));
    await makeSheet(this.io.ffmpeg, { file, out: sheet, from, to: scan.end, everyMs, also: odd.filter((o) => o.kind !== 'change' && o.kind !== 'stall').map((o) => o.at) }, this.signal);
    video.sheet = sheet;
  }

  // ── 오류 ──

  private async blocks(from: Map<string, number> | null): Promise<string[][]> {
    const all: string[][] = [];
    for (const [m, { tail }] of this.tails) {
      const { errors } = await extractErrorBlocks(tail.file, from?.get(m) ?? 0);
      all.push(...errors.map((e) => e.block.map((l) => l.trim())));
    }
    return all;
  }

  /** 못 읽으면 아는 오류가 없는 것으로 둔다. 그러면 앞서 나던 오류를 새것으로 세지, 새 오류를 놓치지는 않는다. */
  private async learnErrors(): Promise<void> {
    for (const b of await this.blocks(null).catch(() => [])) this.known.add(errorKey(b));
  }

  private async newErrors(from: Map<string, number>): Promise<string[]> {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const b of await this.blocks(from)) {
      const key = errorKey(b);
      const text = b.join('\n');
      if (this.known.has(key) || seen.has(key) || this.ignore.some((r) => r.test(text))) continue;
      seen.add(key);
      out.push(text);
    }
    return out;
  }
}
