// manager.ts: 맡은 시험 묶음들을 자리 순서대로 돌리고, 결과를 남긴다.
//
// 묶음마다 자리 하나를 청한다. 차례가 오면 빈 묶음용 스택(batch1, batch2, ...)을 골라 띄운다.
// 스택을 차례가 온 뒤에 고르므로, 기다리는 묶음이 많아도 스택과 포트를 미리 쥐지 않는다.
//
// 상태는 <상태 폴더>\batches\<id>.json 에, 시험마다의 결과는 옆의 <id>.result.json 에 남는다.
// 시험이 끝나면 판정을 먼저 적고 게임을 끈다. 데몬이 다시 뜨면 판정이 있는 묶음은 뒤처리만 하고,
// 기다리던 묶음은 서 있던 줄에서 이어 기다리고, 돌던 묶음은 그 게임을 끈 뒤 처음부터 한 번 더 돈다.
//
// 끄는 것은 이 묶음이 띄운 게임뿐이다. 실행기가 띄우자마자 알린 pid 를 적어 두고, 끌 때 시작 시각까지 맞는 것만 끈다.

import { createHash, randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { resolveServerExePath, resolveStateDir } from '../config.js';
import { captureWindow } from '../capture/capture.js';
import { clientProfileVarsPath } from '../launch/stackArgs.js';
import { log } from '../log.js';
import { type Deps, type SharedDeps, withSession } from '../mcp/deps.js';
import { makeSessionExecContext } from '../mcp/execContext.js';
import { createSessionContext } from '../mcp/session.js';
import { resolveStackDeps } from '../mcp/stackDeps.js';
import { handlePlay, type PlayToolArgs } from '../mcp/tools/play.js';
import { launchRptFiles } from '../launch/playFollowUps.js';
import { killSucceeded } from '../launch/mpLauncher.js';
import type { PlayResult } from '../launch/playOrchestrator.js';
import { FFMPEG_MISSING, findFfmpeg } from '../media/ffmpeg.js';
import { startRecording } from '../media/record.js';
import { newestRpt, SERVER_RPT_RE } from '../rpt/rptFiles.js';
import { TooManyGamesError } from '../slots/control.js';
import { killExact, sampleComputer } from '../slots/sample.js';
import { onSlotGame } from '../slots/current.js';
import { isLaunchOf, sameProcess, type ProcessRef, type SlotPriority } from '../slots/types.js';
import { SLOT_WAIT_MAX_MS } from '../mcp/slotGate.js';
import { describeCrash } from '../crash/crashNotice.js';
import { deadCrash } from '../crash/crashState.js';
import { BatchRunner, type BatchIo, type BatchOutcome, type TestResult } from './runner.js';
import { planProblems, type BatchPlan } from './spec.js';
import { changedSince, guessMinutes, remember, selectTests, type History, type Selection } from './select.js';

const MIN = 60_000;
const POOL = 12;
const KEEP = 60;
const TURN_WAIT_MS = 10 * MIN;

/** closing 은 판정이 나서 게임을 끄는 중이다. */
export type BatchState = 'waiting' | 'launching' | 'running' | 'closing' | 'done' | 'failed' | 'cancelled' | 'interrupted';

interface Verdict {
  state: 'done' | 'failed' | 'cancelled' | 'interrupted';
  error?: string;
}

export interface BatchRequest {
  title: string;
  who: string;
  minutes: number;
  priority: SlotPriority;
  blocking: boolean;
  exclusive: boolean;
  stack?: string;
  /** 바뀐 것이 없는 시험도 모두 돌린다. */
  all?: boolean;
  play: Omit<PlayToolArgs, 'stack' | 'slot' | 'then' | 'ready' | 'dryRun' | 'saveProfile'>;
  plan: BatchPlan;
}

interface BatchGame extends ProcessRef {
  /** 띄운 때. */
  at: number;
}

export interface BatchRecord {
  v: 1;
  id: string;
  request: BatchRequest;
  state: BatchState;
  out: string;
  createdAt: number;
  startedAt: number;
  endedAt: number;
  slotId: string;
  stack: string;
  /** 몇 번째 시험을 하는가(0부터). */
  at: number;
  /** 데몬이 바뀌어 처음부터 다시 돈 횟수. */
  reruns: number;
  /** 맡은 데몬의 게임 파이프. 상태 폴더를 함께 쓰는 다른 데몬은 이 묶음을 잇지 않는다. */
  pipe: string;
  /** 이 묶음이 띄운 프로세스. 이것만 끈다. start 를 아직 모르면 0 이다. */
  games: BatchGame[];
  /** 판정. 이것이 있으면 다시 돌리지 않는다. */
  verdict?: Verdict;
  /** 판정이 났고 게임은 켜 두기로 했다. */
  kept?: boolean;
  error?: string;
  /** 시험과 따로 사람이 알아야 할 것. */
  warnings: string[];
  /** 줄에 안 섰는데 기다리는 까닭. */
  why?: string;
  /** 이번에 고른 시험 수. */
  total: number;
  /** 바뀐 것이 없어 돌리지 않은 시험. 이번에 맞은 것으로 세지 않는다. */
  unchanged: Selection['unchanged'];
  summary?: { ok: boolean; passed: number; failed: number; skipped: string[]; knownErrors: number; seconds: number; timeUp?: true };
  /** 시험마다의 결과. 목록에는 없고 get 과 wait 가 붙인다. */
  outcome?: BatchOutcome;
}

export function isOver(state: BatchState): boolean {
  return state === 'done' || state === 'failed' || state === 'cancelled' || state === 'interrupted';
}

interface Running {
  record: BatchRecord;
  abort: AbortController;
  done: Promise<void>;
  deps?: Deps;
  /** 뒤처리까지 끝나면 부를 것들. */
  release: (() => void)[];
}

/** 바깥을 다루는 함수. 시험에서 바꿔 끼운다. */
export interface BatchOs {
  play: typeof handlePlay;
  /** 스택을 연다. 안 주면 스택 목록에서 연다. */
  open?: (stack: string) => Promise<Deps | null>;
  refs(pids: readonly number[]): Promise<ProcessRef[]>;
  kill(targets: readonly ProcessRef[]): Promise<{ ok: boolean; detail: string }>;
}

// 아르마 프로세스만 본다. pid 가 다른 프로그램에 다시 쓰였으면 없는 것이다.
const REAL_OS: BatchOs = {
  play: handlePlay,
  refs: async (pids) => (await sampleComputer(pids)).games.filter((g) => pids.includes(g.pid)).map(({ pid, start }) => ({ pid, start })),
  kill: killExact,
};

/** 데몬이 멈춘다는 신호. 사람이 그만두라고 한 것과 가린다. */
const STOPPING = new Error('데몬이 멈춘다');
/** 데몬이 멈출 때 묶음의 뒤처리를 기다리는 시간. 넘으면 다음 데몬이 치운다. */
const STOP_WAIT_MS = 5000;
const WATCH_MS = 2000;

/** 줄에서 빠졌다. 관제 고장과 가린다. */
class Dropped extends Error {}

export function clientCount(play: Pick<PlayToolArgs, 'mode' | 'clients' | 'roles'>): number {
  return play.mode === 'mp' ? (play.clients ?? Math.max(1, play.roles?.length ?? 1)) : 1;
}

function summarize(o: BatchOutcome): NonNullable<BatchRecord['summary']> {
  const passed = o.tests.filter((t) => t.ok).length;
  return { ok: o.ok, passed, failed: o.tests.length - passed, skipped: o.skipped, knownErrors: o.knownErrors, seconds: Math.round(o.tests.reduce((n, t) => n + t.seconds, 0)), ...(o.timeUp ? { timeUp: true as const } : {}) };
}

export class BatchManager {
  private readonly active = new Map<string, Running>();
  private readonly dir: string;
  private stopping = false;
  /** 같은 스택을 고른 묶음들의 줄. 하나가 뒤처리까지 끝나야 다음이 자리를 청한다. */
  private readonly lines = new Map<string, Promise<void>>();
  /** 지금 시험 코드를 돌리는 스택. 한 게임에서 둘이 돌면 서로의 스크립트를 멈춘다. */
  private readonly using = new Map<string, string>();
  private readonly saves = new Map<string, Promise<void>>();
  private learning: Promise<void> = Promise.resolve();

  constructor(
    private readonly shared: SharedDeps,
    private readonly os: BatchOs = REAL_OS,
  ) {
    this.dir = path.join(resolveStateDir(shared.cfg), 'batches');
  }

  // ── 맡기기 ──

  /** 게임을 띄우기 전에 알 수 있는 잘못. 없으면 빈 배열이다. */
  problems(req: BatchRequest): string[] {
    return planProblems(req.plan, { mode: req.play.mode ?? 'sp', clients: clientCount(req.play) });
  }

  /** 이번에 돌릴 시험을 고른다. 게임을 띄우지 않는다. */
  async select(req: BatchRequest): Promise<Selection> {
    const { launcher, cfg } = this.shared;
    const { mission } = req.play;
    const base = launcher.plannedMods(req.play);
    return selectTests(
      {
        plan: req.plan,
        play: req.play,
        // 스택마다 프로필과 이름이 다르다. 데몬이 더하는 실행 인자와 서버 설정도 결과를 바꾼다.
        settings: { stack: req.stack ?? '', arma: cfg.arma, mp: req.play.mode === 'mp' ? cfg.mp : null, window: [cfg.stacks, cfg.windowTiler] },
        mods: base && [...base, ...(req.play.testMods ?? [])],
        mission: mission ? (launcher.resolveMissionPath?.(mission) ?? mission) : null,
        exes: [cfg.arma.exePath, ...(req.play.mode === 'mp' ? [resolveServerExePath(cfg)] : [])],
      },
      await this.history(),
      req.all === true,
    );
  }

  /** 데몬마다 따로 둔다. 상태 폴더를 함께 쓰는 데몬끼리 서로의 기록을 덮지 않는다. */
  private historyFile(): string {
    return path.join(this.dir, `history-${createHash('sha256').update(this.shared.cfg.pipeName).digest('hex').slice(0, 8)}.json`);
  }

  private async history(): Promise<History> {
    try {
      return JSON.parse(await fsp.readFile(this.historyFile(), 'utf8')) as History;
    } catch {
      return {};
    }
  }

  /** 도는 동안 바뀐 시험을 결과에 반영한다. 건너뛴 것이면 못 돌린 것이고, 돌린 것이면 지금 코드로 본 것이 아니다. */
  private settle(r: BatchRecord, picked: Selection, after: Selection, outcome: BatchOutcome): BatchOutcome {
    const { skipped, ran } = changedSince(picked, after);
    if (ran.length > 0) r.warnings.push(`도는 동안 바뀌어, 고치기 전의 것으로 돌린 시험: ${ran.join(', ')}. 다시 맡기면 돈다`);
    if (skipped.length === 0) return outcome;
    r.unchanged = r.unchanged.filter((u) => !skipped.includes(u.name));
    r.warnings.push(`도는 동안 바뀌어 아직 안 돌린 시험: ${skipped.join(', ')}. 다시 맡기면 돈다`);
    return { ...outcome, ok: false, skipped: [...outcome.skipped, ...skipped] };
  }

  /** 돌린 결과를 다음에 고를 때 쓰게 적는다. 묶음 여럿이 함께 끝나도 차례로 적는다. */
  private learn(r: BatchRecord, picked: Selection, after: Selection, outcome: BatchOutcome): Promise<void> {
    const next = this.learning.catch(() => {}).then(async () => {
      const results = outcome.tests.flatMap((t) => {
        const found = picked.run.find((x) => x.test.name === t.name);
        return found ? [{ test: found.test, ok: t.ok, seconds: t.seconds, at: t.at }] : [];
      });
      const file = this.historyFile();
      const history = remember(await this.history(), r.request.play, results, picked, after, r.out);
      await fsp.writeFile(`${file}.tmp`, JSON.stringify(history), 'utf8');
      await fsp.rename(`${file}.tmp`, file);
    });
    this.learning = next;
    return next.catch((error: Error) => log.warn(`[batch] ${r.id} 의 결과를 다음을 위해 적지 못했다: ${error.message}`));
  }

  async submit(req: BatchRequest): Promise<BatchRecord> {
    if (this.stopping) throw new Error('데몬이 멈추는 중이라 묶음을 받지 않는다. 잠시 뒤 다시 맡긴다');
    const id = 'b' + randomBytes(4).toString('hex').slice(0, 6);
    const record: BatchRecord = {
      v: 1,
      id,
      request: req,
      state: 'waiting',
      out: req.plan.out ?? path.join(homedir(), '.arma-mcp', 'batches', id),
      createdAt: Date.now(),
      startedAt: 0,
      endedAt: 0,
      slotId: '',
      stack: '',
      at: 0,
      reruns: 0,
      pipe: this.shared.cfg.pipeName,
      games: [],
      warnings: [],
      total: req.plan.tests.length,
      unchanged: [],
    };
    // 돌릴 것이 하나도 없으면 줄도 안 서고 게임도 안 띄운다.
    const picked = await this.select(req);
    if (picked.run.length === 0) {
      this.nothingToRun(record, picked);
      this.finish(record, { state: 'done' });
      await this.save(record);
      this.saves.delete(record.id);
      return record;
    }
    record.total = picked.run.length;
    record.unchanged = picked.unchanged;
    await this.save(record);
    this.launch(record);
    return record;
  }

  /** 데몬이 다시 떴을 때 부른다. 먼저 맡은 것부터 잇는다. */
  async resume(): Promise<void> {
    for (const r of (await this.list()).reverse()) {
      if (this.stopping) return;
      if (isOver(r.state) || this.active.has(r.id) || r.pipe !== this.shared.cfg.pipeName) continue;
      // 돌던 게임은 지켜보는 쪽이 없어졌다. 끄고 처음부터 한 번 더 돌린다. 판정이 났으면 뒤처리만 한다.
      if (r.state !== 'waiting') {
        // 결과 파일을 쓴 뒤 상태 파일을 고치기 전에 죽었을 수 있다. 판정은 두 파일에 다 있다.
        const written = r.verdict ? null : await this.readResult(r.id);
        if (written) {
          r.summary = summarize(written.outcome);
          if (written.kept) r.kept = true;
        }
        const settled = r.verdict ?? written?.verdict;
        await this.adopt(r);
        if (!r.kept) await this.tidy(r, null, 'interrupted');
        const verdict: Verdict | undefined =
          settled ?? (r.reruns >= 1 ? { state: 'interrupted', error: '도는 동안 데몬이 두 번 바뀌어 그만두었다. 다시 맡긴다' } : undefined);
        if (verdict) {
          this.finish(r, verdict);
          await this.save(r);
          continue;
        }
        r.reruns += 1;
        r.slotId = '';
        r.stack = '';
        r.at = 0;
      }
      r.state = 'waiting';
      this.launch(r);
    }
  }

  /** 띄우던 중에 데몬이 죽었으면 무엇을 띄웠는지 묶음에는 없다. 관제가 자리에 적어 둔 것을 쓴다. */
  private async adopt(r: BatchRecord): Promise<void> {
    if (!r.slotId || !this.shared.slots) return;
    try {
      const { state } = await this.shared.slots.tick(true);
      const t = state.tickets.find((x) => x.id === r.slotId);
      // 서버까지만 적고 죽었을 수도 있다. 묶음에 적힌 것과 자리에 적힌 것을 합친다.
      for (const g of t?.games ?? []) if (g.ours && !r.games.some((x) => x.pid === g.pid)) r.games.push({ pid: g.pid, start: g.start, at: g.start });
    } catch (error) {
      log.warn(`[batch] ${r.id} 가 띄운 게임을 알아내지 못했다: ${(error as Error).message}`);
    }
  }

  private launch(record: BatchRecord): void {
    const run: Running = { record, abort: new AbortController(), done: Promise.resolve(), release: [] };
    const { stack } = record.request;
    const before = stack ? this.lines.get(stack) : undefined;
    this.active.set(record.id, run);
    run.done = this.live(run, before).catch((error: Error) => log.warn(`[batch] ${record.id} 를 마무리하지 못했다: ${error.stack ?? error.message}`));
    if (stack) {
      // 가운데 것을 취소해도 그 앞의 것이 끝나야 다음 차례다.
      const done = Promise.all([before, run.done]).then(() => {});
      this.lines.set(stack, done);
      void done.then(() => {
        if (this.lines.get(stack) === done) this.lines.delete(stack);
      });
    }
  }

  /** 묶음 하나의 처음부터 끝. 판정을 적고, 게임을 끄고, 끝났다고 적는다. */
  private async live(run: Running, before: Promise<void> | undefined): Promise<void> {
    const r = run.record;
    const { signal } = run.abort;
    let verdict: Verdict | null;
    try {
      for (;;) {
        const end = await this.drive(run, before);
        if (end !== 'again') {
          verdict = end;
          break;
        }
        // 모두 멈춰서 못 돌았다. 줄로 돌아가 다시 열리기를 기다린다.
        for (const f of run.release.splice(0).reverse()) f();
        Object.assign(r, { state: 'waiting', slotId: '', stack: '', at: 0, games: [] });
        await this.save(r);
      }
    } catch (error) {
      if (!signal.aborted) log.warn(`[batch] ${r.id} 가 오류로 끝났다: ${(error as Error).stack ?? (error as Error).message}`);
      verdict = signal.aborted ? this.cut(signal) : { state: 'failed', error: (error as Error).message };
    }
    try {
      const alive = run.deps?.gateway.isConnected() === true;
      const keep = r.request.plan.keepOpen && alive && r.games.length > 0 && verdict !== null && verdict.state !== 'cancelled';
      if (verdict) {
        r.verdict = verdict;
        if (keep) r.kept = true;
        r.state = 'closing';
        await this.save(r).catch((error: Error) => log.warn(`[batch] ${r.id} 의 판정을 적지 못했다: ${error.message}`));
      }
      // 데몬이 멈추는데 아직 줄에 서 있으면 자리를 그대로 둔다. 다음 데몬이 그 자리에서 이어 기다린다.
      if (verdict || r.state !== 'waiting') {
        if (!keep) await this.tidy(r, run.deps ?? null, verdict?.state ?? 'interrupted');
      }
    } finally {
      for (const f of run.release.splice(0).reverse()) f();
    }
    if (!verdict) return;
    this.finish(r, verdict);
    log.info(`[batch] ${r.id} "${r.request.title}" ${r.state}${r.error ? `: ${r.error}` : ''}`);
    // 적지 못했으면 기억에 남겨 둔다. 이 데몬이 사는 동안은 결과를 볼 수 있다.
    await this.save(r);
    this.active.delete(r.id);
    this.saves.delete(r.id);
  }

  private nothingToRun(r: BatchRecord, picked: Selection): void {
    r.total = 0;
    // 이번에 만든 결과가 없다. 같은 폴더에 남은 지난 결과를 이번 것으로 보이지 않게 한다.
    r.out = '';
    r.unchanged = picked.unchanged;
    r.summary = { ok: true, passed: 0, failed: 0, skipped: [], knownErrors: 0, seconds: 0 };
  }

  private finish(r: BatchRecord, verdict: Verdict): void {
    r.state = verdict.state;
    if (verdict.error) r.error = verdict.error;
    r.endedAt = Date.now();
    delete r.why;
  }

  /** 끊긴 까닭. 데몬이 멈추는 것이면 판정이 아니므로 null 이다. */
  private cut(signal: AbortSignal): Verdict | null {
    return signal.reason === STOPPING ? null : { state: 'cancelled', error: signal.reason instanceof Error ? signal.reason.message : '그만두라고 했다' };
  }

  /** 데몬이 멈춘다. 모두 끊고 뒤처리를 잠깐 기다린다. 기다리던 것과 돌던 것은 디스크에 남아 다음 데몬이 잇는다. */
  async stop(): Promise<void> {
    this.stopping = true;
    const runs = [...this.active.values()];
    for (const r of runs) r.abort.abort(STOPPING);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.all(runs.map((r) => r.done)), new Promise((resolve) => (timer = setTimeout(resolve, STOP_WAIT_MS)))]);
    clearTimeout(timer);
  }

  async cancel(id: string): Promise<boolean> {
    const r = this.active.get(id);
    if (!r || r.record.verdict) return false;
    r.abort.abort(new Error('그만두라고 했다'));
    await r.done;
    return true;
  }

  // ── 보기 ──

  /** 최근 것부터. 시험마다의 결과는 빼고 읽는다. */
  async list(): Promise<BatchRecord[]> {
    const names = await fsp.readdir(this.dir).catch(() => [] as string[]);
    const ids = names.filter((n) => /^b[0-9a-f]{6}\.json$/.test(n)).map((n) => n.slice(0, -5));
    const records = await Promise.all(ids.map((id) => this.active.get(id)?.record ?? this.read(id)));
    return records.filter((r): r is BatchRecord => r !== null).sort((a, b) => b.createdAt - a.createdAt);
  }

  async get(id: string): Promise<BatchRecord | null> {
    const live = this.active.get(id)?.record;
    if (live) return live;
    const r = /^b[0-9a-f]{6}$/.test(id) ? await this.read(id) : null;
    // 결과 파일을 누가 지웠으면 요약만 답한다.
    const outcome = r?.summary ? (await this.readResult(id))?.outcome : undefined;
    return r && outcome ? { ...r, outcome } : r;
  }

  private async readResult(id: string): Promise<{ verdict: Verdict; kept?: boolean; outcome: BatchOutcome } | null> {
    try {
      return JSON.parse(await fsp.readFile(this.resultFile(id), 'utf8')) as { verdict: Verdict; kept?: boolean; outcome: BatchOutcome };
    } catch {
      return null;
    }
  }

  /** 끝나거나 시간이 다 될 때까지 기다린다. */
  async wait(id: string, ms: number, signal?: AbortSignal): Promise<BatchRecord | null> {
    const r = this.active.get(id);
    if (r) await within(r.done, ms, signal);
    return this.get(id);
  }

  private async read(id: string): Promise<BatchRecord | null> {
    try {
      const r = JSON.parse(await fsp.readFile(path.join(this.dir, `${id}.json`), 'utf8')) as BatchRecord;
      return r.v === 1 && r.id === id ? { ...r, total: r.total ?? r.request.plan.tests.length, unchanged: r.unchanged ?? [], pipe: r.pipe ?? '', games: r.games ?? [], warnings: r.warnings ?? [] } : null;
    } catch {
      return null;
    }
  }

  private resultFile(id: string): string {
    return path.join(this.dir, `${id}.result.json`);
  }

  /** 묶음마다 차례로 적는다. 진행 상황과 끝난 기록이 같은 파일을 두고 다투지 않는다. */
  private save(r: BatchRecord): Promise<void> {
    const next = (this.saves.get(r.id) ?? Promise.resolve()).catch(() => {}).then(() => this.write(r));
    this.saves.set(r.id, next);
    next.catch(() => {});
    return next;
  }

  private async write(record: BatchRecord): Promise<void> {
    await fsp.mkdir(this.dir, { recursive: true });
    const { outcome, ...rest } = record;
    const put = async (file: string, body: unknown): Promise<void> => {
      await fsp.writeFile(`${file}.tmp`, JSON.stringify(body), 'utf8');
      await fsp.rename(`${file}.tmp`, file);
    };
    if (outcome && rest.verdict && !isOver(rest.state)) await put(this.resultFile(record.id), { verdict: rest.verdict, ...(rest.kept ? { kept: true } : {}), outcome });
    await put(path.join(this.dir, `${record.id}.json`), rest);
    if (!isOver(rest.state)) return;
    // 오래 기다린 묶음도 방금 끝났으면 남는다. 끝난 때로 줄을 세운다.
    const old = (await this.list()).filter((r) => isOver(r.state)).sort((a, b) => b.endedAt - a.endedAt).slice(KEEP);
    for (const r of old) for (const file of [this.resultFile(r.id), path.join(this.dir, `${r.id}.json`)]) await fsp.unlink(file).catch(() => {});
  }

  // ── 돌리기 ──

  private async stackDeps(stack: string, abort: AbortController): Promise<Deps | null> {
    if (this.os.open) return this.os.open(stack);
    const session = createSessionContext('standalone');
    abort.signal.addEventListener('abort', () => session.abortController.abort(abort.signal.reason), { once: true });
    const picked = await resolveStackDeps(withSession(this.shared, session), stack, { create: true });
    return picked.ok ? picked.deps : null;
  }

  /** 줄을 서서 차례를 기다린다. 관제가 답하지 못하면 던진다. */
  private async turn(r: BatchRecord, signal: AbortSignal): Promise<void> {
    const control = this.shared.slots;
    if (!control) return;
    const { request: req } = r;
    const { ticket } = await control.request({
      who: req.who,
      title: req.title,
      clients: clientCount(req.play),
      servers: req.play.mode === 'mp' ? 1 : 0,
      minutes: req.minutes,
      priority: req.priority,
      blocking: req.blocking,
      exclusive: req.exclusive,
      mods: this.shared.launcher.plannedMods(req.play),
      launch: 'daemon',
      kills: [],
      // 진짜 스택은 차례가 온 뒤에 정한다. 그때까지 다른 자리와 겹치지 않는 이름을 쓴다.
      stack: `batch:${r.id}`,
      roots: [],
      session: r.id,
      ...(r.slotId ? { ticket: r.slotId } : {}),
    });
    r.slotId = ticket.id;
    // 차례를 받은 뒤 arma_play 와 같은 길이 이 자리를 이어 쓴다.
    control.leave(ticket.id);
    await this.save(r);
    let t = ticket;
    while (t.state === 'waiting' && !signal.aborted) {
      t = await control.wait(t.id, TURN_WAIT_MS, signal);
      if (t.state === 'waiting') await control.change(t.id, (x) => {
        x.polledAt = Date.now();
      });
    }
    if (t.state === 'ended') throw new Dropped('줄에서 빠졌다. 다시 맡긴다');
  }

  private async drive(run: Running, before: Promise<void> | undefined): Promise<Verdict | null | 'again'> {
    const r = run.record;
    const { request: req } = r;
    const { signal } = run.abort;
    if (before) {
      r.why = `같은 스택 "${req.stack}" 을 쓰는 다른 묶음이 먼저 돈다`;
      await within(before, 2 ** 31 - 1, signal);
      delete r.why;
    }
    if (signal.aborted) return this.cut(signal);
    // 같은 스택의 앞 묶음이 같은 시험을 맞혔을 수 있다. 줄을 서기 전에 본다.
    const early = await this.select(req);
    if (early.run.length === 0) {
      this.nothingToRun(r, early);
      return { state: 'done' };
    }
    try {
      await this.turn(r, signal);
    } catch (error) {
      if (signal.aborted) return this.cut(signal);
      if (error instanceof Dropped || error instanceof TooManyGamesError) return { state: 'failed', error: error.message };
      // 관제가 고장 나도 시험은 돈다. 아래 실행 길이 한 번 더 청하고, 그래도 안 되면 자리 없이 띄운다.
      log.warn(`[batch] ${r.id} 의 차례를 관제에 묻지 못했다: ${(error as Error).message}`);
    }
    if (signal.aborted) return this.cut(signal);

    // 기다리는 동안 고친 것이 있을 수 있다. 띄우기 바로 전에 다시 고른다.
    const picked = await this.select(req);
    if (picked.run.length === 0) {
      this.nothingToRun(r, picked);
      return { state: 'done' };
    }
    r.total = picked.run.length;
    r.unchanged = picked.unchanged;
    // 돌릴 것이 늘었으면 어림해 둔 자리 시간도 늘린다. 사람이 말한 시간은 그대로 둔다.
    const minutes = guessMinutes(picked.seconds);
    if (req.plan.limitMin === undefined && minutes > req.minutes) {
      req.minutes = minutes;
      if (r.slotId) await this.shared.slots?.change(r.slotId, (t) => {
        t.minutes = Math.max(t.minutes, minutes);
      }).catch(() => false);
    }
    r.state = 'launching';
    r.startedAt = Date.now();
    const stack = await this.pickStack(r);
    const deps = stack ? await this.stackDeps(stack, run.abort) : null;
    if (!deps?.stack) return { state: 'failed', error: '묶음을 돌릴 스택을 열지 못했다. arma_status 의 stacks 를 본다' };
    run.deps = deps;
    const { id } = deps.stack;
    run.release.push(this.occupy(id, `묶음 ${r.id}`));
    // 시험이 도는 동안은 노는 게임으로 보지 않고, 그 스택을 쉬게 하지도 않는다.
    const endCall = this.shared.slots?.beginCall(id);
    const unpin = this.shared.stacks?.pin(id);
    if (endCall) run.release.push(endCall);
    if (unpin) run.release.push(unpin);
    await this.save(r);

    const played = await this.play(r, deps, signal);
    if (signal.aborted) return this.cut(signal);
    if (!played.result?.ok && (await this.stoppedByHold(run))) return 'again';
    if (!played.result?.ok) return { state: 'failed', error: `게임을 띄우지 못했다: ${played.error}` };
    r.state = 'running';
    await this.save(r);
    const ids = Array.from({ length: clientCount(req.play) }, (_, i) => i + 1);
    const { io, dispose } = this.io(deps, played.result, req.play.mode ?? 'sp', ids, r.games.map((g) => g.pid), signal);
    let outcome: BatchOutcome;
    try {
      const runner = new BatchRunner(picked.plan, io, r.out, signal, (at) => {
        r.at = at;
        void this.save(r).catch(() => {});
      });
      outcome = await runner.run();
    } finally {
      dispose();
    }
    if (signal.reason === STOPPING) return null;
    if (outcome.error && !signal.aborted && (await this.stoppedByHold(run))) return 'again';
    const after = await this.select(req);
    await this.learn(r, picked, after, outcome);
    outcome = this.settle(r, picked, after, outcome);
    r.outcome = outcome;
    r.summary = summarize(outcome);
    const verdict: Verdict | null = signal.aborted ? this.cut(signal) : outcome.error ? { state: 'failed', error: outcome.error } : { state: 'done' };
    await fsp
      .writeFile(path.join(r.out, 'result.json'), JSON.stringify({ id: r.id, title: req.title, state: verdict?.state, ...outcome }, null, 2), 'utf8')
      .catch((error: Error) => r.warnings.push(`결과 폴더에 result.json 을 적지 못했다: ${error.message}`));
    return verdict;
  }

  /** 모두 멈추면서 끊긴 것인가. 그러면 띄운 것을 치우고 자리를 비운다. 게임이 남았으면 다시 돌리지 않는다. */
  private async stoppedByHold(run: Running): Promise<boolean> {
    const r = run.record;
    if (!(await this.shared.slots?.heldBy().catch(() => null))) return false;
    await this.tidy(r, run.deps ?? null, 'held');
    if (r.games.length > 0) return false;
    r.warnings.push('모두 멈추면서 도중에 끊겨, 다시 열린 뒤 처음부터 돌렸다');
    return true;
  }

  /** 스택에서 시험 코드를 돌린다고 적는다. 이미 도는 것이 있으면 던진다. */
  private occupy(stack: string, what: string): () => void {
    const now = this.using.get(stack);
    if (now) throw new Error(`스택 "${stack}" 에서 ${now} 가 돌고 있다. 끝난 뒤 다시 부른다`);
    this.using.set(stack, what);
    return () => this.using.delete(stack);
  }

  /** 고른 스택이나, 게임이 없고 다른 묶음이 안 쓰는 묶음용 스택. 고르는 즉시 이 묶음의 것으로 적는다. */
  private async pickStack(r: BatchRecord): Promise<string | null> {
    if (r.request.stack) return (r.stack = r.request.stack);
    for (let i = 1; i <= POOL; i++) {
      const id = `batch${i}`;
      if (this.using.has(id) || [...this.active.values()].some((x) => x.record !== r && x.record.stack === id)) continue;
      // 아래에서 기다리는 사이 다른 묶음이 같은 것을 고르지 못하게 먼저 적는다.
      r.stack = id;
      const bundle = this.shared.stacks?.get(id);
      if (!bundle) return id;
      const procs = await bundle.procs.list(true).catch(() => null);
      if (procs && procs.length === 0 && !bundle.operationCoordinator.snapshot()) return id;
      r.stack = '';
    }
    return null;
  }

  private async play(r: BatchRecord, deps: Deps, signal: AbortSignal): Promise<{ result: PlayResult | null; error: string }> {
    const { request: req } = r;
    let result: PlayResult | null = null;
    let off = (): void => {};
    try {
      const answer = await this.os.play(
        deps,
        {
          ...req.play,
          // 고른 스택에 남의 게임이 떠 있으면 끄지 않고 실패한다.
          killRunning: false,
          slot: { waitMs: SLOT_WAIT_MAX_MS, title: req.title, who: req.who, minutes: req.minutes, priority: req.priority, blocking: req.blocking, exclusive: req.exclusive },
        },
        signal,
        {
          ticket: r.slotId,
          beforeLaunch: async () => {
            // 이 스택의 실행 권한을 쥔 뒤부터 듣는다. 그 전에 뜨는 것은 다른 호출이 띄운 것이다.
            // 띄우자마자 적으므로, 접속을 기다리는 사이 데몬이 죽어도 다음 데몬이 무엇을 끌지 안다.
            off();
            off = onSlotGame((stack, pid) => {
              if (stack !== deps.stack!.id) return;
              r.games.push({ pid, start: 0, at: Date.now() });
              void this.save(r).catch(() => {});
            });
            if (req.plan.cleanProfile) await this.cleanProfiles(deps, clientCount(req.play));
            return null;
          },
          onResult: (x) => {
            result = x;
          },
        },
      );
      const json = JSON.parse(answer.content.at(-1)!.text) as { error?: string; slot?: { id?: string; bypassed?: boolean; why?: string } };
      if (json.slot?.id) r.slotId = json.slot.id;
      if (json.slot?.bypassed) r.warnings.push(json.slot.why ?? '시험 자리 없이 띄웠다');
      return { result, error: json.error ?? '까닭을 모른다' };
    } finally {
      off();
      r.games = await this.living(r.games).catch(() => r.games);
    }
  }

  /** 아직 그 프로세스인 것만 남기고 시작 시각을 채운다. 시작 시각을 못 읽은 것은 0 으로 남긴다. 목록을 읽지 못하면 던진다. */
  private async living(games: readonly BatchGame[]): Promise<BatchGame[]> {
    if (games.length === 0) return [];
    const now = await this.os.refs(games.map((g) => g.pid));
    return games.flatMap((g) => {
      const seen = now.find((x) => x.pid === g.pid);
      if (!seen) return [];
      if (seen.start === 0) return [g];
      const same = g.start > 0 ? sameProcess(seen, g) : isLaunchOf({ pid: g.pid, role: 'client', at: g.at }, seen);
      return same ? [{ ...g, start: seen.start }] : [];
    });
  }

  /** 시험 프로필의 저장값을 지운다. 데몬이 띄우면서 환영 창과 브라우저 허용은 다시 적는다. */
  private async cleanProfiles(deps: Deps, clients: number): Promise<void> {
    for (let i = 1; i <= clients; i++) {
      const dir = deps.stack?.clientProfilesDir(i);
      const name = deps.stack?.clientName(i);
      if (!dir || !name) continue;
      const file = clientProfileVarsPath(dir, name);
      await fsp.unlink(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') log.warn(`[batch] 시험 프로필을 비우지 못했다(${file}): ${error.message}`);
      });
    }
  }

  /** 이미 떠 있는 게임에서 시험 하나를 돌린다. 띄우지도 끄지도 않는다. */
  async measure(deps: Deps, plan: BatchPlan, out: string, signal: AbortSignal): Promise<BatchOutcome> {
    const free = this.occupy(deps.stack!.id, '다른 재기');
    try {
      const procs = (await deps.procs?.list(true)) ?? [];
      // 접속자 하나가 꺼졌을 수 있다. 떠 있는 번호를 그대로 쓴다.
      const found = procs.filter((p) => p.role === 'client').map((p) => p.index).sort((a, b) => a - b);
      if (new Set(found).size < found.length) throw new Error('이 스택에 같은 번호의 게임이 둘 떠 있어 어느 쪽을 잴지 모른다. 하나를 끄고 다시 부른다');
      const clients = found.length > 0 ? found : [1];
      const mode = procs.some((p) => p.role === 'server') ? 'mp' : 'sp';
      const { io, dispose } = this.io(deps, null, mode, clients, procs.map((p) => p.pid), signal);
      try {
        return await new BatchRunner(plan, io, out, signal).run();
      } finally {
        dispose();
      }
    } finally {
      free();
    }
  }

  private io(
    deps: Deps,
    played: PlayResult | null,
    mode: 'sp' | 'mp',
    clients: readonly number[],
    own: readonly number[],
    signal: AbortSignal,
  ): { io: BatchIo; dispose: () => void } {
    const files = played ? launchRptFiles(played) : {};
    const ctx = deps.stack!;
    const began = Date.now();
    const pidOf = async (client: number): Promise<number | null> => {
      const procs = await deps.procs?.list(true);
      return procs?.find((p) => p.role === 'client' && p.index === client)?.pid ?? null;
    };
    // 시험하던 게임이 꺼지고 다른 게임이 그 자리에 떠도 연결은 이어져 보인다. 프로세스를 함께 본다.
    let missing = 0;
    const watch = setInterval(() => {
      void deps.procs?.list().then(
        (list) => {
          if (list) missing = own.every((pid) => list.some((p) => p.pid === pid)) ? 0 : missing + 1;
        },
        () => {},
      );
    }, WATCH_MS);
    const io: BatchIo = {
      check: async () => {
        const list = await deps.procs?.list(true);
        return list && !own.every((pid) => list.some((p) => p.pid === pid)) ? '시험하던 게임이 꺼졌다' : null;
      },
      mode,
      clients,
      ffmpeg: findFfmpeg(this.shared.cfg.media.ffmpegPath),
      exec: async (on, code) => {
        const client = /^client(\d+)$/.exec(on);
        const target = client ? ctx.clientName(Number(client[1])) : null;
        const route =
          mode === 'sp' || on === 'server' ? { mode: 'server' as const } : on === 'all' ? { mode: 'all' as const } : { mode: 'client' as const, target: target! };
        // 그만두는 중에도 게임 안의 스크립트를 멈추는 말은 보내야 한다. 세션 신호를 쓰지 않는다.
        const context = makeSessionExecContext(deps, undefined, new AbortController().signal);
        const res = await deps.exec.run({ code, ...route, timeoutMs: 15_000, label: 'arma_batch', checkRpt: false, context });
        const wrong = res.results.find((x) => x.parsed.kind === 'error');
        return { ok: res.ok && !wrong, ...(res.ok && !wrong ? {} : { error: res.error ?? wrong?.result ?? '답이 오지 않았다' }) };
      },
      rpt: (on) => {
        if (on === 'server') return files.server ?? newestRpt(ctx.serverProfilesDir, SERVER_RPT_RE)?.path ?? null;
        const i = Number(on.replace('client', '')) || 1;
        if (i > 1) return newestRpt(ctx.clientRptDir(i))?.path ?? null;
        if (files.client) return files.client;
        // 사람이 메인 메뉴에서 켠 게임에서 잴 수도 있다. 그 게임은 다른 폴더에 쓴다.
        const scope = deps.rptSources.resolve('client');
        return newestRpt(scope.dirs ?? scope.dir, scope.re)?.path ?? null;
      },
      shoot: async (client, out) => {
        const pid = await pidOf(client);
        if (!pid) return `클라 ${client} 가 떠 있지 않다`;
        const shot = await captureWindow({ processImage: 'arma3_x64.exe', scope: 'window', delayMs: 0, format: 'jpeg', quality: 90, maxWidth: 1920, outFile: out, pid });
        return shot.ok ? null : shot.error;
      },
      record: async (client, out, fps) => {
        const ff = findFfmpeg(this.shared.cfg.media.ffmpegPath);
        if (!ff) throw new Error(FFMPEG_MISSING);
        const pid = await pidOf(client);
        if (!pid) throw new Error(`클라 ${client} 가 떠 있지 않아 녹화하지 못했다`);
        return startRecording(ff, { pid, out, ...(fps ? { fps } : {}) });
      },
      gone: () => {
        if (signal.aborted) return null;
        const crash = deadCrash(ctx.id);
        if (crash && crash.crashedAt >= began) return describeCrash(crash);
        if (missing >= 2) return '시험하던 게임이 꺼졌다';
        return deps.gateway.isConnected() ? null : '미션이 끝났거나 게임이 꺼졌다';
      },
    };
    return { io, dispose: () => clearInterval(watch) };
  }

  /** 띄운 게임을 끄고 자리를 비운다. 안 꺼진 게임이 있으면 자리를 그대로 두고 결과에 적는다. */
  private async tidy(r: BatchRecord, deps: Deps | null, reason: string): Promise<void> {
    const left = await this.closeGames(r, deps);
    if (left.length > 0) {
      r.warnings.push(`게임이 꺼지지 않았다(pid ${left.map((g) => g.pid).join(', ')}). arma_kill 을 stack "${r.stack}" 으로 부르거나 작업 관리자에서 끈다`);
      log.warn(`[batch] ${r.id} 의 게임이 아직 남아 있다: ${left.map((g) => g.pid).join(', ')}`);
      r.games = left;
      return;
    }
    r.games = [];
    if (this.shared.slots && r.slotId) await this.shared.slots.release(r.slotId, reason).catch(() => {});
  }

  /** 이 묶음이 띄운 프로세스만 끈다. 끄지 못한 것을 돌려준다. */
  private async closeGames(r: BatchRecord, deps: Deps | null): Promise<BatchGame[]> {
    if (r.games.length === 0) return [];
    try {
      const alive = await this.living(r.games);
      // 시작 시각을 모르는 것은 끄지 않고 남은 것으로 알린다.
      const sure = alive.filter((g) => g.start > 0);
      if (sure.length > 0) await this.os.kill(sure);
      return alive.length === 0 ? [] : await this.living(alive);
    } catch (error) {
      log.warn(`[batch] 종료 헬퍼를 쓰지 못했다: ${(error as Error).message}`);
    }
    // 헬퍼가 안 되면 스택째 끄는 길로 간다. 그 스택에 떠 있는 것이 모두 이 묶음이 띄운 pid 일 때만이다.
    const list = await deps?.procs?.list(true);
    if (list?.length === 0) return [];
    if (deps && list?.every((p) => r.games.some((g) => g.pid === p.pid))) {
      const res = await deps.mpLauncher.killMp('all', {}).catch(() => null);
      if (res && killSucceeded(res)) return [];
    }
    return r.games;
  }
}

/** 끝나거나, 시간이 다 되거나, 그만두라고 할 때까지. */
async function within(work: Promise<unknown>, ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  let stop = (): void => {};
  const limit = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    const quit = (): void => resolve();
    signal?.addEventListener('abort', quit, { once: true });
    stop = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', quit);
    };
  });
  await Promise.race([work, limit]);
  stop();
}

export type { BatchOutcome, TestResult };
