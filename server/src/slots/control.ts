// control.ts: 시험 자리 관제. 데몬마다 하나씩 돌고, 상태 파일 하나를 함께 고친다.
//
// 한 번 훑을 때(tick) 하는 일
//   1. 상태가 낡았으면 컴퓨터를 새로 읽는다. 여러 데몬 가운데 먼저 본 쪽이 읽고 나머지는 그 값을 쓴다.
//   2. 읽은 것에 자리들을 맞추고(reconcile.ts), 다음 자리를 정한다(policy.ts). 잠금 안에서 한다.
//   3. 제 자리의 게임이 노는지 본다. 놀면 알리고, 그래도 놀면 끈다. 남의 데몬이 띄운 게임은 끄지 않는다.
//
// 끄지 않는 때: 도구 호출이 진행 중일 때, 사람이 그 게임을 앞에 두고 만질 때, 말한 시간 안에 RPT 가 늘 때,
// 켠 채 고치는 중(미션 파일이 바뀌거나 arma_recompile 을 쓴 뒤)일 때다.
//
// 여기서 던진 오류는 부르는 쪽(mcp/slotGate.ts)이 받아 관제 없이 띄운다. 관제가 시험을 막지 않는다.

import { randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { log } from '../log.js';
import { profilesArg } from '../stack/processIndex.js';
import { estimate, modNames } from './learn.js';
import { plan, type SlotPlan } from './policy.js';
import { applySample, endTicket, markRunning, missTurn, reopen, underAny } from './reconcile.js';
import type { Sampler } from './sample.js';
import { SlotStore } from './store.js';
import {
  completeTicket,
  hasGames,
  holdsSlot,
  isLaunchOf,
  isLive,
  promisedEnd,
  sameProcess,
  type LaunchRecord,
  type ProcessRef,
  type Sample,
  type SlotLimits,
  type SlotPriority,
  type SlotStateFile,
  type SlotTicket,
} from './types.js';

const MIN = 60_000;
/** 이보다 낡은 값으로는 자리를 주지 않는다. */
const SAMPLE_TTL_MS = 3000;
const TICK_BUSY_MS = 4000;
const TICK_IDLE_MS = 30_000;
const WAIT_POLL_MS = 500;
/** 켠 채 고친 흔적이 있으면 이만큼 더 둔다. */
export const EDIT_MS = 10 * MIN;
const POLL_WRITE_MS = MIN;
/** 누구의 게임인지 가릴 때 이보다 낡은 값은 믿지 않는다. 그사이 꺼지고 pid 가 다시 쓰였을 수 있다. */
const OWNER_TTL_MS = MIN;
const OWNER_RETRY_MS = 15_000;
const MISSION_SCAN_MAX = 600;
const MISSION_FILE_RE = /\.(sqf|sqs|fsm|ext|hpp|h|inc|sqm|html|js|css|xml)$/i;

export interface SlotTiming {
  /** 기다리는 시험이 있을 때 노는 게임으로 보는 시간. */
  idleMs: number;
  /** 아무도 안 기다릴 때 노는 게임으로 보는 시간. */
  idleAloneMs: number;
  /** 알린 뒤 끄기까지. */
  graceMs: number;
  closeIdle: boolean;
  /** 말한 시간을 넘긴 게임을 끄는가. all 은 자리를 받아 직접 띄운 게임까지다. */
  closeOvertime?: 'off' | 'own' | 'all';
  overtimeGraceMs?: number;
}

/** 관제가 게임을 끄는 까닭. */
type CloseWhy = 'idle' | 'held' | 'overtime';
const CLOSE_TEXT: Record<CloseWhy, string> = { idle: '노는 게임을 끔', held: '모두 멈추면서 끔', overtime: '말한 시간이 지난 게임을 끔' };
/** 시간이 지난 게임을 못 껐을 때 다시 해 보기까지. */
const OVERTIME_RETRY_MS = 30_000;

export interface SlotRequest {
  who: string;
  title: string;
  clients: number;
  servers: number;
  minutes: number;
  priority: SlotPriority;
  blocking: boolean;
  exclusive: boolean;
  /** 실을 모드 경로들. 모르면 null. */
  mods: readonly string[] | null;
  launch: 'daemon' | 'external';
  /** 띄우면서 실행기가 실제로 끌, 같은 스택의 게임들의 pid. */
  kills: readonly number[];
  stack: string;
  /** 스택 게임의 -profiles 가 놓이는 폴더들. */
  roots: string[];
  session: string;
  /** 이어 쓸 자리. 묶음은 스택을 정하기 전에 줄을 서고, 띄울 때 그 자리를 진짜 스택으로 옮긴다. */
  ticket?: string;
}

export interface SlotControlOptions {
  dir: string;
  limits: SlotLimits;
  timing: SlotTiming;
  sampler: Sampler;
  pipe: string;
  stacksRoot: string;
  version: string;
  /** 직접 띄운 시험 게임의 -profiles 가 놓이는 폴더들. */
  testRoots: readonly string[];
  /** 스택 클라의 최신 RPT 크기. 게임이 시험을 돌리는 중인지 볼 때 쓴다. */
  rptSize?: (stack: string) => number;
  /** 시작 시각까지 같은 프로세스만 끈다(sample.ts 의 killExact). */
  kill: (targets: ProcessRef[], sparePerson: boolean) => Promise<{ ok: boolean; detail: string }>;
  now?: () => number;
  self?: ProcessRef;
}

/** 설정한 수보다 많은 게임을 한 번에 청했다. 기다려도 자리가 나지 않으므로 줄에 세우지 않는다. */
export class TooManyGamesError extends Error {
  constructor(count: number, most: number) {
    super(`게임과 서버 ${count}개는 함께 띄울 수 있는 ${most}개(testSlots.maxGames)를 넘는다`);
    this.name = 'TooManyGamesError';
  }
}

export interface TickOutcome {
  plan: SlotPlan;
  state: SlotStateFile;
}

interface Local {
  /** 진행 중인 도구 호출 수. */
  calls: number;
  usedAt: number;
  editingUntil: number;
  rpt: number;
  missionAt: number;
}

export class SlotControl {
  readonly store: SlotStore;
  private readonly now: () => number;
  private readonly self: ProcessRef;
  private readonly local = new Map<string, Local>();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  /** 다음 훑기를 하기로 한 때. */
  private dueAt = 0;
  private ticking: Promise<TickOutcome> | null = null;
  /** 마지막으로 본 상태. 도구 결과에 알림을 붙일 때 파일을 다시 읽지 않는다. */
  private last: TickOutcome | null = null;
  private failure: string | null = null;
  /** 지금 호출이 쥐고 있는 자리. 자리 하나를 두 호출이 나눠 쓰지 않는다. */
  private readonly callers = new Set<string>();
  /** 이 데몬이 띄운 프로세스. 상태 파일에 못 적어도 제 게임을 알아본다. */
  private readonly mineByHand: LaunchRecord[] = [];
  private ownerTriedAt = 0;
  private readonly overtimeRetry = new Map<string, number>();
  private foreign: { at: number; state: SlotStateFile; roots: string[]; pids: number[] } | null = null;

  constructor(private readonly opts: SlotControlOptions) {
    this.store = new SlotStore(opts.dir);
    this.now = opts.now ?? Date.now;
    this.self = opts.self ?? { pid: process.pid, start: Math.round(Date.now() - process.uptime() * 1000) };
  }

  start(): void {
    this.schedule(1000);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** 마지막 훑기가 실패한 까닭. 잘 됐으면 null. */
  problem(): string | null {
    return this.failure;
  }

  seen(): TickOutcome | null {
    return this.last;
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.dueAt = Date.now() + ms;
    this.timer = setTimeout(() => {
      void this.background();
    }, ms);
    this.timer.unref?.();
  }

  private async background(): Promise<void> {
    let next = TICK_IDLE_MS;
    try {
      // 자리도 기다리는 사람도 없으면 컴퓨터를 읽지 않는다.
      const state = await this.store.read();
      if (state.tickets.some(isLive)) {
        await this.tick();
        next = TICK_BUSY_MS + Math.random() * 1000;
      } else if (this.last) this.last = { ...this.last, state };
      this.failure = null;
    } catch (error) {
      const text = (error as Error).message;
      if (text !== this.failure) log.warn(`[slots] 시험 자리를 훑지 못했다: ${text}`);
      this.failure = text;
    }
    this.schedule(next);
  }

  /** 한 번 훑는다. 진행 중이면 그것을 함께 기다린다. fresh 면 컴퓨터를 꼭 새로 읽는다. */
  tick(fresh = false): Promise<TickOutcome> {
    if (this.ticking && !fresh) return this.ticking;
    const run = this.tickNow(fresh).finally(() => {
      if (this.ticking === run) this.ticking = null;
    });
    this.ticking = run;
    return run;
  }

  private async tickNow(fresh: boolean): Promise<TickOutcome> {
    const before = await this.store.read();
    const sample = fresh || !before.sample || this.now() - before.sample.at > SAMPLE_TTL_MS ? await this.read(before) : null;
    const signs = await this.signs(before);
    const { outcome, close } = await this.store.update((state) => {
      const now = this.now();
      if (sample && (!state.sample || sample.at >= state.sample.at)) {
        applySample(state, sample, this.opts.testRoots);
      }
      this.enlist(state, now);
      settleSwaps(state);
      const closing = this.watchIdle(state, signs, now);
      const decided = this.grant(state, now);
      return { result: { outcome: { plan: decided, state }, close: closing } };
    });
    this.last = outcome;
    for (const c of close) await this.closeGames(c.ticket, c.why);
    return outcome;
  }

  private read(state: SlotStateFile): Promise<Sample> {
    const pids = new Set([this.self.pid, ...state.daemons.map((d) => d.pid), ...state.tickets.filter(isLive).map((t) => t.owner.pid)]);
    return this.opts.sampler([...pids]);
  }

  /** 이 데몬을 적고, 다시 뜬 데몬이면 앞 데몬의 자리를 이어받는다. */
  private enlist(state: SlotStateFile, now: number): void {
    const me = { ...this.self, pipe: this.opts.pipe, stacksRoot: this.opts.stacksRoot, version: this.opts.version, at: now };
    state.daemons = [...state.daemons.filter((d) => d.pipe !== me.pipe), me];
    for (const t of state.tickets) {
      if (!isLive(t) || t.owner.pipe !== this.opts.pipe || sameProcess(t.owner, this.self)) continue;
      t.owner = { ...t.owner, ...this.self };
      // 앞 데몬이 띄우던 중에 죽었다. 이 데몬은 그 호출을 잇지 못하므로 게임이 떴는지로 가린다.
      if (t.state === 'starting') t.settle = true;
      if (t.state === 'closing') reopen(t, now);
    }
  }

  /** 다음 자리를 정해 준다. 하나 주면 그 자리를 넣고 다시 셈해 나머지의 까닭을 맞춘다. */
  private grant(state: SlotStateFile, now: number): SlotPlan {
    let decided = plan(state, now);
    if (decided.grant) {
      const { ticket, between } = decided.grant;
      ticket.state = 'granted';
      ticket.grantedAt = now;
      ticket.headSince = 0;
      ticket.settle = ticket.launch === 'external';
      log.info(`[slots] 자리를 줌: ${ticket.id} ${ticket.who} "${ticket.title}"${between ? ' (사이에 넣음)' : ''}`);
      decided = plan(state, now);
    }
    const head = decided.order.find((t) => t.place !== 'paused');
    for (const t of decided.order) t.headSince = t === head ? t.headSince || now : 0;
    return decided;
  }

  // ── 노는 게임 ──

  private localOf(stack: string): Local {
    let l = this.local.get(stack);
    if (!l) this.local.set(stack, (l = { calls: 0, usedAt: 0, editingUntil: 0, rpt: -1, missionAt: 0 }));
    return l;
  }

  /** 도구가 스택의 게임을 쓰기 시작했다. 돌려준 함수를 끝날 때 부른다. */
  beginCall(stack: string): () => void {
    const l = this.localOf(stack);
    l.calls += 1;
    l.usedAt = this.now();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      l.calls -= 1;
      l.usedAt = this.now();
    };
  }

  /** 게임을 켠 채 고치는 중이다. arma_recompile 이 부른다. */
  noteEditing(stack: string, ms = EDIT_MS): void {
    const l = this.localOf(stack);
    l.usedAt = this.now();
    l.editingUntil = Math.max(l.editingUntil, this.now() + ms);
  }

  /** 잠금 밖에서 모으는 흔적: RPT 가 늘었나, 미션 파일이 바뀌었나. */
  private async signs(state: SlotStateFile): Promise<Map<string, { rptGrew: boolean; editedAt: number }>> {
    const out = new Map<string, { rptGrew: boolean; editedAt: number }>();
    for (const t of state.tickets) {
      if (t.state !== 'running' || !this.mine(t) || t.launch !== 'daemon') continue;
      const l = this.localOf(t.owner.stack);
      let size = -1;
      try {
        size = this.opts.rptSize?.(t.owner.stack) ?? -1;
      } catch {
        /* RPT 를 못 읽으면 늘지 않은 것으로 본다 */
      }
      const rptGrew = l.rpt >= 0 && size > l.rpt;
      l.rpt = size;
      out.set(t.id, { rptGrew, editedAt: t.missionDir ? await newestEdit(t.missionDir) : 0 });
    }
    return out;
  }

  private mine(t: SlotTicket): boolean {
    return t.owner.pipe === this.opts.pipe;
  }

  /** 제 자리의 게임이 노는지 보고, 꺼야 할 자리를 돌려준다. */
  private watchIdle(state: SlotStateFile, signs: Map<string, { rptGrew: boolean; editedAt: number }>, now: number): { ticket: SlotTicket; why: CloseWhy }[] {
    const { timing } = this.opts;
    const close: { ticket: SlotTicket; why: CloseWhy }[] = [];
    const shut = (t: SlotTicket, why: CloseWhy): void => {
      t.state = 'closing';
      t.closingAt = now;
      t.killing = false;
      close.push({ ticket: structuredClone(t), why });
    };
    const waiting = state.tickets.some((t) => t.state === 'waiting' && t.place !== 'paused');
    for (const t of state.tickets) {
      if (state.hold?.close && this.mine(t) && t.launch === 'daemon' && (t.state === 'running' || t.state === 'starting') && t.games.some((g) => g.ours)) {
        shut(t, 'held');
        continue;
      }
      if (t.state !== 'running' || !this.mine(t)) continue;
      const l = this.local.get(t.owner.stack);
      const sign = signs.get(t.id);
      let used = Math.max(t.usedAt, l?.usedAt ?? 0);
      if (l && l.calls > 0) used = now;
      if (sign?.rptGrew && now < promisedEnd(t)) used = now;
      const s = state.sample;
      if (s && s.inputIdleMs < MIN && now - s.at < MIN && t.games.some((g) => g.pid === s.foregroundPid)) used = now;
      if (sign && sign.editedAt > t.startedAt) {
        used = Math.max(used, Math.min(now, sign.editedAt));
        t.editingUntil = Math.max(t.editingUntil, sign.editedAt + EDIT_MS);
      }
      t.editingUntil = Math.max(t.editingUntil, l?.editingUntil ?? 0);
      if (used > t.usedAt) t.usedAt = used;
      // 켜 둔 채 받은 자리라도, 지금 이 데몬이 끄지 않기로 했으면 끄지 않는다. 알림도 그렇게 바뀐다.
      if (this.overtimeFor(t.launch) === null && t.limits.overtimeMs) t.limits = { ...t.limits, overtimeMs: null };
      const extra = t.limits.overtimeMs ?? null;
      if (extra !== null && t.games.length > 0 && now - promisedEnd(t) >= extra && now >= (this.overtimeRetry.get(t.id) ?? 0)) {
        shut(t, 'overtime');
        continue;
      }
      // 직접 띄운 게임은 무엇을 시키는지 볼 수 없다. 말한 시간만 견준다.
      if (t.launch !== 'daemon') continue;
      const limit = waiting ? timing.idleMs : timing.idleAloneMs;
      if (now < t.editingUntil || now - t.usedAt < limit) {
        t.askedAt = 0;
        continue;
      }
      if (t.askedAt === 0) {
        t.askedAt = now;
        log.info(`[slots] 노는 게임: ${t.id} ${t.who} "${t.title}", ${Math.round((now - t.usedAt) / MIN)}분째`);
      } else if (timing.closeIdle && now - t.askedAt >= timing.graceMs && t.games.some((g) => g.ours)) {
        shut(t, 'idle');
      }
    }
    return close;
  }

  /**
   * 노는 자리의 게임을 끈다. 끄기 바로 전에 새로 읽어, 이 자리가 띄웠고 시작 시각이 같고
   * 프로필이 그 스택 폴더 아래인 게임만 고른다. 그사이 다시 쓰거나 keep 을 불렀으면 되돌린다.
   * 모두 멈추거나 말한 시간이 지난 것은 쓰고 있어도 끈다. 사람이 앞에 두고 만지는 게임은 모두 멈출 때만 끈다.
   */
  private async closeGames(t: SlotTicket, why: CloseWhy): Promise<void> {
    let killed = false;
    try {
      const sample = await this.opts.sampler([this.self.pid]);
      const front = why !== 'held' && t.games.some((g) => g.pid === sample.foregroundPid) && sample.inputIdleMs < MIN;
      const targets = front ? [] : sample.games.filter((g) => killable(t, g, this.opts.testRoots));
      // 여기까지 keep 이나 도구 호출이 없었으면 이제 취소할 수 없다고 적고 끈다.
      const sure =
        targets.length > 0 &&
        (await this.store.update((state) => {
          const found = state.tickets.find((x) => x.id === t.id);
          const local = this.local.get(t.owner.stack);
          const usedAgain = local !== undefined && (local.calls > 0 || local.usedAt > t.usedAt || local.editingUntil > this.now());
          if (!found || found.state !== 'closing' || (why === 'idle' && (found.usedAt !== t.usedAt || usedAgain))) return { result: false, write: false };
          found.killing = true;
          return { result: true };
        }));
      if (sure) {
        const res = await this.opts.kill(targets.map((g) => ({ pid: g.pid, start: g.start })), why !== 'held');
        // 묶인 게임 가운데 확인하지 못해 남긴 것이 있으면 자리를 비우지 않는다.
        killed = res.ok && !t.games.some((b) => sample.games.some((g) => sameProcess(g, b)) && !targets.some((g) => g.pid === b.pid));
        log.info(`[slots] ${CLOSE_TEXT[why]}: ${t.id} ${t.who} "${t.title}" ${res.detail}`);
      }
    } catch (error) {
      log.warn(`[slots] 노는 게임을 끄지 못했다(${t.id}): ${(error as Error).message}`);
    }
    // 여기서 저장에 실패해도 자리가 갇히지 않는다. 오래된 closing 은 다음 훑기가 되돌린다(reconcile.ts).
    await this.store.update((state) => {
      const now = this.now();
      const found = state.tickets.find((x) => x.id === t.id);
      if (!found || found.state !== 'closing') return { result: undefined, write: false };
      if (killed) endTicket(state, found, why, now);
      else reopen(found, now);
      if (why === 'overtime') this.overtimeRetry.set(t.id, now + OVERTIME_RETRY_MS);
      return { result: undefined };
    });
  }

  /**
   * 이 데몬의 것이 아닌 시험 게임. 상태 파일이 바뀌었을 때만 다시 읽는다.
   * 못 읽으면 던진다. 누구의 게임인지 모르는 채로 끄지 않게 하려는 것이다(processScope.ts).
   */
  async foreignGames(): Promise<{ roots: string[]; pids: number[]; own: number[] }> {
    await this.refreshOwners();
    const at = await this.store.changedAt();
    if (this.foreign?.at !== at) {
      const state = await this.store.read();
      const inOwn = (root: string): boolean => underAny(root, [this.opts.stacksRoot]);
      const others = state.tickets.filter((t) => isLive(t) && (!this.mine(t) || t.launch === 'external'));
      this.foreign = {
        at,
        state,
        // 두 데몬이 같은 스택 폴더를 쓰면 폴더로는 가릴 수 없다. 그런 게임은 묶인 pid 로만 가린다.
        roots: [
          ...state.daemons.filter((d) => d.pipe !== this.opts.pipe).map((d) => d.stacksRoot),
          ...others.flatMap((t) => (this.mine(t) ? [] : t.owner.roots.slice(0, 1))),
          ...this.opts.testRoots,
        ].filter((root) => root && !inOwn(root)),
        pids: [
          ...others.flatMap((t) => [...t.games.filter((g) => !state.sample || state.sample.games.some((s) => sameProcess(s, g))).map((g) => g.pid), ...this.current(state, t.launched)]),
          ...this.current(state, state.launches.filter((l) => l.pipe !== this.opts.pipe)),
        ],
      };
    }
    const { roots, pids, state } = this.foreign;
    const records = [
      ...state.tickets.filter((t) => isLive(t) && this.mine(t)).flatMap((t) => t.launched),
      ...state.launches.filter((l) => l.pipe === this.opts.pipe),
      ...this.mineByHand,
    ];
    return { roots, pids, own: [...new Set(this.current(state, records))].filter((pid) => !pids.includes(pid)) };
  }

  /**
   * 기록으로 가릴 게임이 있는데 읽은 값이 낡았으면 새로 읽는다. 자리 없이 띄운 게임만 있으면 훑기가 쉬고 있어 값이 멈춰 있다.
   * 못 읽으면 자리 없이 띄운 기록을 버린다. 모르는 게임을 제 것이라 하지 않는다.
   */
  private async refreshOwners(): Promise<void> {
    const state = this.foreign?.state ?? (await this.store.read());
    if (this.mineByHand.length === 0 && state.launches.length === 0) return;
    const now = this.now();
    if ((state.sample && now - state.sample.at < OWNER_TTL_MS) || now - this.ownerTriedAt < OWNER_RETRY_MS) return;
    this.ownerTriedAt = now;
    try {
      const outcome = await this.tick(true);
      const { sample } = outcome.state;
      const kept = this.mineByHand.filter((l) => !sample || l.at > sample.at - 2000 || sample.games.some((g) => isLaunchOf(l, g)));
      this.mineByHand.splice(0, this.mineByHand.length, ...kept);
    } catch (error) {
      log.warn(`[slots] 누구의 게임인지 새로 읽지 못했다: ${(error as Error).message}`);
      const recent = this.mineByHand.filter((l) => now - l.at < OWNER_TTL_MS);
      this.mineByHand.splice(0, this.mineByHand.length, ...recent);
    }
  }

  /** 띄운 기록 가운데 지금도 그 프로세스인 것. 띄운 뒤 아직 안 읽었으면 그대로 믿고, 읽었는데 없거나 시작 시각이 다르면 뺀다. */
  private current(state: SlotStateFile, records: readonly LaunchRecord[]): number[] {
    const { sample } = state;
    return records.filter((l) => !sample || sample.at < l.at + 2000 || sample.games.some((g) => isLaunchOf(l, g))).map((l) => l.pid);
  }

  // ── 부르는 쪽이 쓰는 것 ──

  /**
   * 줄을 선다. 바로 줄 수 있으면 granted 로 돌아온다. 부른 쪽은 자리를 다 쓰면 leave 를 부른다.
   *
   * 같은 스택이 앞서 줄에 세우고 돌아간 자리가 있으면 그것을 이어 쓴다. 다른 호출이 지금 쥐고 있는 자리는
   * 나눠 쓰지 않는다. 나눠 쓰면 한쪽이 바꾼 수나 취소가 다른 쪽에 미친다.
   *
   * 같은 스택의 게임을 다시 띄우는 것이고 앞 자리의 약속한 시간과 크기 안이면 줄의 맨 앞에 둔다.
   */
  async request(req: SlotRequest): Promise<{ ticket: SlotTicket; outcome: TickOutcome }> {
    const { maxGames } = this.opts.limits;
    if (maxGames > 0 && req.clients + req.servers > maxGames) throw new TooManyGamesError(req.clients + req.servers, maxGames);
    let held = '';
    const hold = (t: string): string => {
      this.callers.add(t);
      return (held = t);
    };
    const update = this.store.update((state) => {
      const now = this.now();
      const mods = req.mods === null ? null : modNames(req.mods);
      const need = estimate(state.learned, mods, req.clients, req.servers);
      const left = req.launch === 'daemon' ? this.leftBehind(state, req) : undefined;
      const waiting = state.tickets.some((t) => t.state === 'waiting' && t.place !== 'paused' && t.id !== left?.id);
      const olds = req.launch === 'daemon' && req.kills.length > 0 ? this.closedBy(state, req.stack, req.kills) : [];
      // 자리 여럿을 한꺼번에 대신하면 가장 먼저 끝나기로 한 때를 이어받는다. 긴 쪽을 따르면 이미 끝났어야 할 것까지 늘어난다.
      const promised = olds.length > 0 ? Math.min(...olds.map(promisedEnd)) : 0;
      const sum = (pick: (t: SlotTicket) => number): number => olds.reduce((n, t) => n + pick(t), 0);
      // 같은 모드로 같은 수를 다시 띄우면 자원이 늘지 않는다. 그사이 배운 값이 커졌어도 그렇다.
      const sameLoad =
        olds.length > 0 &&
        req.clients <= sum((t) => t.clients) &&
        req.servers <= sum((t) => t.servers) &&
        (olds.every((t) => JSON.stringify(t.mods) === JSON.stringify(mods)) ||
          (need.vram <= sum((t) => t.estimate.vram) && need.ram <= sum((t) => t.estimate.ram)));
      const swap = sameLoad && olds.every((t) => t.exclusive === req.exclusive) && (!waiting || now < promised);
      const wanted = {
        clients: req.clients,
        servers: req.servers,
        exclusive: req.exclusive,
        mods,
        estimate: need,
        kills: [...req.kills],
        replaces: olds.map((t) => t.id),
        swap,
        // 기다리는 시험이 있으면 다시 띄운다고 시간을 새로 얻지 않는다. 끝나는 때를 그대로 이어받는다.
        // 기다리는 동안 늘려 둔 것이 있으면 그것을 지킨다.
        until: swap && waiting ? Math.max(promised, left?.swap ? left.until : 0) : 0,
        polledAt: now,
      };
      if (req.launch === 'daemon') {
        const move = left !== undefined && left.id === req.ticket;
        if (move) left.owner = { ...left.owner, stack: req.stack, roots: req.roots };
        if (left?.state === 'granted' && left.clients >= req.clients && left.servers >= req.servers && left.exclusive === req.exclusive) {
          return { result: hold(left.id), write: move };
        }
        if (left?.state === 'waiting') {
          Object.assign(left, wanted);
          // 데몬이 다시 뜬 뒤 이어받은 대기표도 현재 본게임 설정을 따른다.
          left.limits.waitWhilePlaying = this.opts.limits.waitWhilePlaying;
          left.limits.maxClientsWhilePlaying = this.opts.limits.maxClientsWhilePlaying;
          return { result: hold(left.id) };
        }
        // 받아 둔 차례보다 큰 것을 띄우려 한다. 그 차례로는 못 띄우므로 새로 선다.
        if (left) endTicket(state, left, 'cancelled', now);
      }
      const fresh = 's' + randomBytes(4).toString('hex').slice(0, 6);
      state.tickets.push(
        completeTicket({
          ...wanted,
          id: fresh,
          who: req.who,
          title: req.title,
          minutes: req.minutes,
          priority: req.priority,
          blocking: req.blocking,
          launch: req.launch,
          owner: { ...this.self, pipe: this.opts.pipe, stack: req.stack, roots: req.roots, session: req.session },
          state: 'waiting',
          createdAt: now,
          waitingSince: now,
          grantedAt: 0,
          startingAt: 0,
          startedAt: 0,
          endedAt: 0,
          endReason: '',
          limits: { ...this.opts.limits, overtimeMs: this.overtimeFor(req.launch) },
          usedAt: now,
        }),
      );
      return { result: hold(fresh) };
    });
    // 적지 못했으면 쥐지도 않은 것이다. 남겨 두면 이 자리를 아무도 이어 쓰지 못한다.
    const id = await update.catch((error: unknown) => {
      this.leave(held);
      throw error;
    });
    try {
      const outcome = await this.tick(true);
      this.schedule(TICK_BUSY_MS);
      return { ticket: this.find(outcome.state, id), outcome };
    } catch (error) {
      // 부르는 쪽은 관제 없이 띄운다. 줄에 남은 자리가 나중에 차례를 받아 남을 막지 않게 치운다. 이 호출만 쥔 자리다.
      await this.end(id, 'cancelled', (t) => t.state === 'waiting' || t.state === 'granted').catch(() => {});
      this.leave(id);
      throw error;
    }
  }

  /**
   * 앞선 호출이 줄에 세우고 돌아간, 이어 쓸 자리. 이미 받은 차례가 있으면 그것부터 쓴다.
   * ticket 을 준 호출(묶음)은 그 번호만 이어 쓴다. 빈 글이면 이어 쓰지 않는다. 같은 스택을 쓰는 남의 줄을 가져가지 않게 한다.
   */
  private leftBehind(state: SlotStateFile, req: SlotRequest): SlotTicket | undefined {
    const list = req.ticket === undefined ? this.ofStack(state, req.stack) : state.tickets.filter((t) => t.id === req.ticket && isLive(t) && this.mine(t));
    const free = list.filter((t) => !this.callers.has(t.id));
    return free.find((t) => t.state === 'granted') ?? free.find((t) => t.state === 'waiting');
  }

  private overtimeFor(launch: SlotTicket['launch']): number | null {
    const { closeOvertime = 'off', overtimeGraceMs = MIN } = this.opts.timing;
    return closeOvertime === 'all' || (closeOvertime === 'own' && launch === 'daemon') ? overtimeGraceMs : null;
  }

  /** 호출이 자리를 더 쥐지 않는다. 자리는 줄에 그대로 남고, 같은 스택의 다음 호출이 이어 쓴다. */
  leave(id: string): void {
    this.callers.delete(id);
  }

  /** kills 의 게임이 꺼지면 빌 자리들. 살아남는 게임이 있는 자리는 뺀다. */
  private closedBy(state: SlotStateFile, stack: string, kills: readonly number[]): SlotTicket[] {
    const live = state.sample?.games ?? [];
    return this.ofStack(state, stack)
      .filter(hasGames)
      .filter((t) => {
        const pids = [...t.games.filter((g) => live.some((s) => sameProcess(s, g))).map((g) => g.pid), ...this.current(state, t.launched)];
        return pids.length > 0 && pids.every((p) => kills.includes(p));
      });
  }

  private sameStack(t: SlotTicket, stack: string): boolean {
    return t.launch === 'daemon' && this.mine(t) && t.owner.stack === stack;
  }

  private find(state: SlotStateFile, id: string): SlotTicket {
    const t = state.tickets.find((x) => x.id === id);
    if (!t) throw new Error(`자리 ${id} 를 찾지 못했다`);
    return t;
  }

  private ofStack(state: SlotStateFile, stack: string): SlotTicket[] {
    return state.tickets.filter((t) => isLive(t) && this.sameStack(t, stack));
  }

  /** 이 세션이 직접 띄우려고 받은 자리. */
  takenBy(state: SlotStateFile, session: string): SlotTicket | undefined {
    return state.tickets.find((t) => isLive(t) && t.launch === 'external' && this.mine(t) && t.owner.session === session);
  }

  /** 이 데몬의 스택이 띄우려고 줄에 섰거나 차례를 받은 자리. */
  pending(state: SlotStateFile, stack: string): SlotTicket | undefined {
    return this.ofStack(state, stack).find((t) => !hasGames(t));
  }

  /** 이 데몬의 스택에서 게임이 돌고 있는 자리. */
  holder(state: SlotStateFile, stack: string): SlotTicket | undefined {
    return this.ofStack(state, stack).find(hasGames);
  }

  /** 차례가 오거나, 자리가 끝나거나, 시간이 다 될 때까지 기다린다. */
  async wait(id: string, ms: number, signal?: AbortSignal): Promise<SlotTicket> {
    // 이 데몬이 쉬고 있었으면 바로 훑기 시작한다. 이미 바쁘게 훑고 있으면 그대로 둔다.
    if (this.dueAt - Date.now() > TICK_BUSY_MS + 1000) this.schedule(0);
    const deadline = this.now() + ms;
    let changed = -1;
    for (;;) {
      const at = await this.store.changedAt();
      if (at !== changed) {
        changed = at;
        const t = (await this.store.read()).tickets.find((x) => x.id === id);
        if (!t) throw new Error(`자리 ${id} 를 찾지 못했다`);
        if (t.state === 'waiting' && this.now() - t.polledAt >= POLL_WRITE_MS) {
          await this.change(id, (x, _state, now) => {
            x.polledAt = now;
          });
        }
        if (t.state !== 'waiting' || signal?.aborted || this.now() >= deadline) return t;
      }
      const left = deadline - this.now();
      if (left <= 0 || signal?.aborted) return this.find(await this.store.read(), id);
      await new Promise((resolve) => setTimeout(resolve, Math.min(WAIT_POLL_MS, left)));
    }
  }

  /** 자리 하나를 고친다. 없으면 false. 끄는 중인 자리를 살리는 일은 keep 이 한다. */
  change(id: string, edit: (t: SlotTicket, state: SlotStateFile, now: number) => void): Promise<boolean> {
    return this.store.update((state) => {
      const t = state.tickets.find((x) => x.id === id && isLive(x));
      if (!t) return { result: false, write: false };
      edit(t, state, this.now());
      return { result: true };
    });
  }

  /** 받은 차례를 쓴다. 띄우기 바로 전에 부른다. 그사이 차례를 놓쳤거나 다른 호출이 먼저 썼으면 false. */
  claim(id: string): Promise<boolean> {
    return this.store.update((state) => {
      const t = state.tickets.find((x) => x.id === id);
      if (!t || t.state !== 'granted') return { result: false, write: false };
      const now = this.now();
      t.state = 'starting';
      t.startingAt = now;
      t.settle = false;
      t.usedAt = now;
      return { result: true };
    });
  }

  /** 띄우기가 끝났다. ready 는 인게임까지 확인했다는 뜻이다. 대신한 앞 자리는 여기서 끝난다. */
  async launched(id: string, info: { ready: boolean; missionDir?: string }): Promise<void> {
    await this.store.update((state) => {
      const now = this.now();
      const t = state.tickets.find((x) => x.id === id && isLive(x));
      if (!t) return { result: undefined, write: false };
      if (info.missionDir) t.missionDir = info.missionDir;
      for (const old of state.tickets.filter((x) => t.replaces.includes(x.id))) endTicket(state, old, 'replaced', now);
      // 일부만 껐으면 남은 게임만큼만 그 자리의 것이다.
      for (const old of this.ofStack(state, t.owner.stack)) {
        const closed = old.id === t.id ? [] : old.games.filter((g) => t.kills.includes(g.pid));
        if (closed.length === 0) continue;
        old.games = old.games.filter((g) => !closed.includes(g));
        old.clients = Math.max(0, old.clients - closed.filter((g) => g.role === 'client').length);
        old.servers = Math.max(0, old.servers - closed.filter((g) => g.role === 'server').length);
        old.estimate = estimate(state.learned, old.mods, old.clients, old.servers);
      }
      if (t.state === 'starting') {
        if (info.ready) markRunning(t, now);
        else t.settle = true;
      }
      return { result: undefined };
    });
    await this.tick(true);
  }

  private end(id: string, reason: string, only?: (t: SlotTicket) => boolean): Promise<boolean> {
    return this.store.update((state) => {
      const t = state.tickets.find((x) => x.id === id && isLive(x));
      if (!t || (only && !only(t))) return { result: false, write: false };
      endTicket(state, t, reason, this.now());
      return { result: true };
    });
  }

  /** 띄우지 못했거나 게임을 껐다. 자리를 바로 비우고 다음 사람에게 준다. */
  async release(id: string, reason: string): Promise<void> {
    await this.end(id, reason);
    await this.tick(true).catch(() => {});
  }

  /** 아직 안 띄운 자리만 줄에서 뺀다. 이미 띄웠으면 false. */
  async cancel(id: string): Promise<boolean> {
    const done = await this.end(id, 'cancelled', (t) => t.state === 'waiting' || t.state === 'granted');
    if (done) await this.tick(true).catch(() => {});
    return done;
  }

  /** 스택의 게임을 모두 껐다. 기다리는 자리는 남긴다. */
  async releaseStack(stack: string, reason: string): Promise<void> {
    const ended = await this.store.update((state) => {
      const held = this.ofStack(state, stack).filter((t) => t.state === 'running' || t.state === 'closing' || t.state === 'starting');
      for (const t of held) endTicket(state, t, reason, this.now());
      return { result: held.length, write: held.length > 0 };
    });
    if (ended > 0) await this.tick(true).catch(() => {});
  }

  /** 이 데몬이 띄운 프로세스를 자리에 적는다. 이렇게 적힌 게임만 관제가 끌 수 있다. */
  noteLaunched(stack: string, pid: number | undefined, role: 'client' | 'server'): void {
    if (pid === undefined) return;
    const record: LaunchRecord = { pid, role, at: this.now() };
    this.mineByHand.push(record);
    if (this.mineByHand.length > 64) this.mineByHand.shift();
    this.store
      .update((state) => {
        this.ofStack(state, stack).find((x) => x.state === 'starting' && !x.settle)?.launched.push(record);
        state.launches.push({ ...record, pipe: this.opts.pipe });
        return { result: undefined };
      })
      .catch((error: Error) => log.warn(`[slots] 띄운 게임을 자리에 적지 못했다(pid ${pid}): ${error.message}`));
  }

  /** 쉬는 게임을 끄지 않게 한다. 이미 끄고 있으면 false. */
  keep(id: string, edit: (t: SlotTicket, now: number) => void): Promise<boolean> {
    return this.store.update((state) => {
      const t = state.tickets.find((x) => x.id === id && isLive(x));
      if (!t || t.killing) return { result: false, write: false };
      const now = this.now();
      if (t.state === 'closing') reopen(t, now);
      t.usedAt = now;
      t.askedAt = 0;
      edit(t, now);
      return { result: true };
    });
  }

  /** 모두 멈춰 두었으면 그 까닭. */
  async heldBy(): Promise<string | null> {
    const { hold } = await this.store.read();
    return hold ? `모두 멈춰 두었다: ${hold.who}${hold.reason ? ` "${hold.reason}"` : ''}` : null;
  }

  /** 모두 멈추면서 게임까지 끄는 중인가. */
  async closingAll(): Promise<boolean> {
    return (await this.store.read()).hold?.close === true;
  }

  /** 모두 멈추거나 다시 돌린다. 줄은 그대로 남는다. close 면 데몬들이 띄운 시험 게임도 끈다. */
  setHold(on: boolean, who: string, reason: string, close = false): Promise<void> {
    return this.store.update((state) => {
      const now = this.now();
      state.hold = on ? { at: state.hold?.at ?? now, who, reason, ...(close ? { close } : {}) } : null;
      for (const t of state.tickets) {
        // 멈춘 동안은 아무도 묻지 않았어도 줄에서 빼지 않는다.
        if (t.state === 'waiting') t.polledAt = now;
        // 데몬이 차례만 받고 아직 안 띄웠으면 돌려놓는다. 차례를 놓친 것으로 세지 않는다. 직접 띄우는 쪽은 이미 띄우고 있을 수 있어 둔다.
        if (on && t.state === 'granted' && t.launch === 'daemon') {
          t.state = 'waiting';
          t.grantedAt = 0;
        }
      }
      return { result: undefined };
    });
  }

  setQuiet(until: number, who: string, reason: string): Promise<void> {
    return this.store.update((state) => {
      state.quiet = until > this.now() ? { until, who, reason } : null;
      return { result: undefined };
    });
  }
}

/**
 * 대신하려던 앞 자리가 이미 끝난 다시 띄우기. 이어받을 시간도 게임도 없다. 보통 시험으로 돌린다.
 * 그대로 두면 지난 시각을 이어받아, 뜨자마자 시간이 지난 게임이 된다.
 */
function settleSwaps(state: SlotStateFile): void {
  for (const t of state.tickets) {
    if ((t.state !== 'waiting' && t.state !== 'granted') || t.replaces.length === 0) continue;
    if (state.tickets.some((o) => t.replaces.includes(o.id) && isLive(o))) continue;
    Object.assign(t, { swap: false, until: 0, replaces: [], kills: [] });
  }
}

/**
 * 관제가 꺼도 되는 게임인가. 데몬이 띄우며 적은 게임이고 프로필이 그 스택 폴더 아래여야 한다.
 * 직접 띄운 게임은 시간을 지키기로 한 자리(limits.overtimeMs)에 묶였고 시험 게임 폴더의 프로필일 때만이다.
 */
export function killable(t: SlotTicket, g: Sample['games'][number], testRoots: readonly string[] = []): boolean {
  const known = t.games.find((b) => sameProcess(b, g));
  if (!known?.ours || known.start === 0 || g.start === 0) return false;
  const profiles = profilesArg(g.commandLine);
  if (profiles === null) return false;
  if (t.launch === 'daemon') return underAny(profiles, t.owner.roots);
  // 데몬이 적은 pid 가 없으므로 더 엄하게 본다. 시작 시각이 똑같고, 말한 폴더가 있으면 그 아래여야 한다.
  if (known.start !== g.start || t.mixed || (t.owner.roots.length > 0 && !underAny(profiles, t.owner.roots))) return false;
  return (t.limits?.overtimeMs ?? null) !== null && underAny(profiles, testRoots);
}

/** 미션 폴더에서 가장 최근에 바뀐 스크립트의 시각. 데몬이 넣는 복사본 폴더는 보지 않는다. */
async function newestEdit(dir: string): Promise<number> {
  let newest = 0;
  let left = MISSION_SCAN_MAX;
  const visit = async (d: string, depth: number): Promise<void> => {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fsp.readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (left-- <= 0) return;
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (depth < 6 && e.name !== 'arma_mcp_recompile') await visit(p, depth + 1);
      } else if (MISSION_FILE_RE.test(e.name)) {
        try {
          newest = Math.max(newest, (await fsp.stat(p)).mtimeMs);
        } catch {
          /* 그사이 지워진 파일 */
        }
      }
    }
  };
  await visit(dir, 0);
  return newest;
}
