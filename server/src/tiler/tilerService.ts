// tilerService.ts: 데몬 안에서 창 타일러, 포커스 가드, 켜지는 게임의 앞 창 되돌리기, 렌더 해상도 맞춤, 메시지 창과 Crash Reporter 창 처리를 돌린다.
// C# 헬퍼를 띄우고 그 관찰을 windowTiler.ts, testGames.ts, focusGuard.ts, startupFocus.ts, resolutionGuard.ts, dialogGuard.ts, crashGuard.ts 에 넘긴다.
//
// 데몬 하나에 하나만 돈다(runtime.ts 가 게임 파이프를 가진 뒤에 시작한다). 런처는 클라를 띄울 때마다
// noteLaunchedClient 로 pid 를 알린다. 이 알림과 칸 배정은 상태 파일에 남아 데몬이 다시 떠도 이어받는다.
// 헬퍼의 stdout 은 데몬으로 오는 파이프이고 데몬 stdout 에는 아무것도 쓰지 않는다. 로그는 공용 로거(stderr)로 간다.

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { ensureCsHelper } from '../csHelper.js';
import { CrashReports } from '../crash/crashReports.js';
import { clearCrashState, setCrashState, type CrashSourceState } from '../crash/crashState.js';
import { log } from '../log.js';
import type { ArmaProcessInfo } from '../stack/processIndex.js';
import { TILER_AGENT_CS_SOURCE } from './agentSource.js';
import { CrashGuard, type CloseCommand } from './crashGuard.js';
import { DialogGuard, type DismissCommand, type GameDialog } from './dialogGuard.js';
import { FocusGuard, type FocusCommand, type FocusTarget } from './focusGuard.js';
import { ResolutionGuard, type ResizeCommand } from './resolutionGuard.js';
import { StartupFocus, type QuietCommand } from './startupFocus.js';
import { TestGames, type TestGame } from './testGames.js';
import type { Size, TilePlan } from './tileGeometry.js';
import {
  EXTERNAL_STACK,
  WindowTiler,
  type AgentSnapshot,
  type HeldWindow,
  type HoldResult,
  type KnownGame,
  type MoveCommand,
  type TiledWindowInfo,
  type TilerState,
  type AgentWindow,
} from './windowTiler.js';

const SAVE_DEBOUNCE_MS = 1000;
const RESTART_DELAY_MS = 5000;
const RESTART_LIMIT = 5;
const RESTART_WINDOW_MS = 10 * 60_000;

export interface TilerServiceOptions {
  stacksRoot: string;
  stacks: readonly string[];
  /** 창을 칸에 놓는다(windowTiler.enabled). 기본 true. */
  tile?: boolean;
  /** 게임이 하나뿐이어도 칸에 놓는다(windowTiler.single). 기본 false. */
  single?: boolean;
  /** 데몬을 거치지 않고 띄운 시험 게임의 -profiles 가 놓이는 상위 폴더들. 비면 그런 게임을 보지 않는다. */
  externalRoots?: readonly string[];
  /** 칸 안 창 클라이언트 영역의 비율(stacks.windowWidth:windowHeight). 기본 16:9. */
  aspect?: { width: number; height: number };
  /** 앞에 없는 게임 창에 비활성 알림을 보낸다(windowTiler.focusGuard). 기본 false. */
  focusGuard?: boolean;
  /** 켜지는 시험 게임이 앞으로 나오면 쓰던 창을 앞으로 되돌린다(windowTiler.returnFocus). 기본 false. */
  returnFocus?: boolean;
  /** 브리지 DLL 없는 시험 게임이 뒤에 있으면 비활성 알림을 한 번 보낸다(windowTiler.releaseKeys). 기본 false. */
  releaseKeys?: boolean;
  /** 위 둘이 볼, 직접 띄운 시험 게임의 -profiles 가 놓이는 상위 폴더들. 비면 창 타일러가 보는 게임만이다. */
  testRoots?: readonly string[];
  /** 이 데몬이 띄우는 추가 클라이언트 이름. */
  clientImages?: readonly string[];
  /** 헬퍼가 칸에 놓지 않고 보기만 할 다른 클라 이미지 이름(프로파일링 exe). */
  auxImages?: readonly string[];
  /**
   * 게임에 뜬 버튼 하나짜리 메시지 창을 누르고 크래시한 게임의 Crash Reporter 창을 닫는다(windowTiler.dismissDialogs).
   * 기본 true. false 면 알리기만 한다.
   */
  dismissDialogs?: boolean;
  /** Crash Reporter 창을 닫을, 이 데몬의 스택이 아닌 시험 게임의 -profiles 가 놓이는 상위 폴더들. 비면 스택 게임만이다. */
  crashRoots?: readonly string[];
  /** 헬퍼가 볼 전용 서버 이미지 이름. 없으면 헬퍼가 알려진 이름을 쓴다. */
  serverImages?: readonly string[];
  onProcesses?: (at: number, list: ArmaProcessInfo[]) => void;
  /** 칸 배정과 띄운 클라를 남기는 파일. 크래시 기록은 그 옆 crashes 폴더에 남긴다. */
  stateFile: string;
  /** 시험에서 헬퍼 대신 쓴다. */
  spawnAgent?: () => Promise<ChildProcess | { error: string }>;
}

let current: WindowTilerService | null = null;

/** 데몬이 전용 서버를 띄웠다. 칸에 놓지 않고 메시지 창만 본다. 헬퍼가 돌지 않으면 아무것도 하지 않는다. */
export function noteLaunchedServer(c: { pid: number | undefined; stack: string }): void {
  if (c.pid === undefined) return;
  current?.noteLaunched({ pid: c.pid, stack: c.stack, label: `${c.stack} 서버`, role: 'server' });
}

/** 데몬이 클라를 띄웠다. slot 은 띄운 칸이다. 타일러가 돌지 않으면 아무것도 하지 않는다. */
export function noteLaunchedClient(c: { pid: number | undefined; stack: string; label: string; slot?: number }): void {
  if (c.pid === undefined) return;
  current?.noteLaunched({ pid: c.pid, stack: c.stack, label: c.label, ...(c.slot !== undefined ? { slot: c.slot } : {}) });
}

/** stack 의 창 모드 클라 count 개를 지금 띄우면 받을 칸의 크기와 자리(WindowTiler.plannedTiles). 타일러가 돌지 않으면 null. */
export function plannedTiles(stack: string, count: number): (TilePlan | null)[] | null {
  return current ? current.plannedTiles(stack, count) : null;
}

/** 돌고 있는 타일러의 창 목록. 돌지 않으면 null. */
export function tiledWindows(): TiledWindowInfo[] | null {
  return current ? current.windows() : null;
}

/** pid 게임 창의 핸들. 창 헬퍼가 그 창을 보고 있지 않으면 null. */
export function gameWindowHandle(pid: number): number | null {
  return current?.windowHandle(pid) ?? null;
}

/** pid 의 보이는 창 하나. 게임 창이 아직 없으면 시작 화면 창이다. 창이 없으면 0, 헬퍼가 돌지 않거나 그 게임을 못 봤으면 null. */
export function gameAnyWindow(pid: number): number | null {
  return current?.anyWindow(pid) ?? null;
}

const TILER_OFF: HoldResult = { ok: false, error: '창 타일러가 돌지 않아 크기를 정하지 못한다' };

/** pid 게임 창을 ms 동안 정한 크기로 둔다(WindowTiler.holdSize). */
export function holdWindowSize(pid: number, size: Size, ms: number): HoldResult {
  return current ? current.holdSize(pid, size, ms) : TILER_OFF;
}

/** 정한 크기로 두기를 끝내고 칸으로 되돌린다. */
export function releaseWindowSize(pid: number): HoldResult {
  return current ? current.releaseSize(pid) : TILER_OFF;
}

/** pid 게임 창의 지금 크기와 요청 상태. 보고 있는 창이 아니거나 타일러가 돌지 않으면 null. */
export function heldWindow(pid: number): HeldWindow | null {
  return current ? current.held(pid) : null;
}

/** 도구가 보이는 메시지 창 하나. 시각은 ISO 문자열이다. */
export interface GameDialogInfo {
  stack: string;
  label: string;
  pid: number;
  title: string;
  text: string;
  buttons: string[];
  state: GameDialog['state'];
  pressed?: string;
  missingAddon?: string;
  seenAt: string;
  closedAt: string | null;
}

function dialogInfo(d: GameDialog): GameDialogInfo {
  return {
    stack: d.stack,
    label: d.label,
    pid: d.pid,
    title: d.title,
    text: d.text,
    buttons: d.buttons,
    state: d.state,
    ...(d.pressed !== undefined ? { pressed: d.pressed } : {}),
    ...(d.missingAddon !== undefined ? { missingAddon: d.missingAddon } : {}),
    seenAt: new Date(d.seenAt).toISOString(),
    closedAt: d.closedAt === null ? null : new Date(d.closedAt).toISOString(),
  };
}

/** 데몬이 띄운 게임에 뜬 메시지 창(오래된 것이 앞). 헬퍼가 돌지 않으면 null. 열린 창은 since 와 상관없이 들어간다. */
export function gameDialogs(filter: { stack?: string; since?: number } = {}): GameDialogInfo[] | null {
  return current ? current.dialogs(filter).map(dialogInfo) : null;
}

/** 그 스택의 게임을 멈춰 세운 채 데몬이 누르지 않는 메시지 창. 없거나 헬퍼가 돌지 않으면 null. */
export function blockingDialog(stack: string): GameDialogInfo | null {
  const d = current?.blockingDialog(stack) ?? null;
  return d ? dialogInfo(d) : null;
}

/**
 * 실행 결과에 이 호출 동안 그 스택 게임에 뜬 메시지 창을 붙인다. 창이 없으면 그대로 돌려준다.
 * gameDialogs 필드에 목록을, warnings 배열(있으면 이어서, 없으면 새로)에 창마다 한 줄을 넣는다.
 * 게임은 실행 결과가 나간 뒤에도 로딩 중일 수 있다. 그 뒤에 뜬 창은 arma_status 의 gameDialogs 에 나온다.
 */
export function attachGameDialogs<T extends object>(out: T, stack: string, since: number): T {
  const dialogs = gameDialogs({ stack, since });
  if (!dialogs || dialogs.length === 0) return out;
  const rec = out as Record<string, unknown>;
  const prev = Array.isArray(rec.warnings) ? (rec.warnings as unknown[]) : [];
  rec.warnings = [...prev, ...dialogs.map(describeDialog)];
  rec.gameDialogs = dialogs;
  return out;
}

/**
 * 그 스택 게임이 데몬이 누르지 않는 메시지 창에 멈추면 signal 을 끊는다. 실행 대기에 묶어 시간 제한까지 기다리지 않게 한다.
 * dispose 는 감시를 멈추고, 끊었으면 그 창을 돌려준다. 헬퍼가 돌지 않으면 끊지 않는다.
 */
export function watchBlockingDialog(stack: string, intervalMs = 500): { signal: AbortSignal; dispose(): GameDialogInfo | null } {
  const ctrl = new AbortController();
  let found: GameDialogInfo | null = null;
  const timer = setInterval(() => {
    const d = blockingDialog(stack);
    if (!d) return;
    found = d;
    clearInterval(timer);
    ctrl.abort(new Error(describeDialog(d)));
  }, intervalMs);
  timer.unref?.();
  return {
    signal: ctrl.signal,
    dispose: () => {
      clearInterval(timer);
      return found;
    },
  };
}

/** 메시지 창 하나를 사람이 읽는 한 줄로. 실행 결과의 warnings 와 대기 실패 오류에 쓴다. */
export function describeDialog(d: GameDialogInfo): string {
  const text = d.text.replace(/\s*\r?\n\s*/g, ' ').trim() || '(본문을 못 읽음)';
  const pressed = d.pressed ? `'${d.pressed}' 버튼` : '버튼';
  const what =
    d.state === 'dismissed'
      ? `데몬이 ${pressed}을 눌러 닫음`
      : d.state === 'dismissing'
        ? `데몬이 ${pressed}을 누르는 중`
        : d.state === 'closed'
          ? '데몬이 누르지 않았는데 닫힘'
          : `열려 있어 게임이 멈춤, 버튼: ${d.buttons.length ? d.buttons.join(', ') : '없음'}`;
  const fix = d.missingAddon ? `. 빠진 애드온: ${d.missingAddon}. 이 애드온이 든 모드를 모드 목록에 넣으면 이 창이 안 뜬다` : '';
  return `게임 메시지 창(${d.label}, ${what}): ${text}${fix}`;
}

async function defaultSpawnAgent(opts: TilerServiceOptions): Promise<ChildProcess | { error: string }> {
  const helper = await ensureCsHelper({
    prefix: 'arma-tiler',
    source: TILER_AGENT_CS_SOURCE,
    references: ['System.Management.dll'],
  });
  if ('error' in helper) return helper;
  const args = [
    ...(opts.serverImages ?? []).flatMap((img) => ['--server', img]),
    ...(opts.clientImages ?? []).flatMap((img) => ['--client', img]),
    ...(opts.auxImages ?? []).flatMap((img) => ['--aux', img]),
    ...(opts.returnFocus === true ? ['--keep-focus'] : []),
  ];
  return spawn(helper.exe, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
}

/** 화면에 보이는 창 하나. 게임 창이 먼저다. 시작 화면은 메시지 창과 같은 클래스(#32770)라 클래스로 거르지 않는다. */
export function pickVisibleWindow(wins: readonly Pick<AgentWindow, 'h' | 'cls' | 'r' | 'min'>[]): number {
  const area = (w: { r: AgentWindow['r'] }): number => (w.r[2] - w.r[0]) * (w.r[3] - w.r[1]);
  const shown = wins.filter((w) => !w.min && area(w) > 0).sort((a, b) => area(b) - area(a));
  return (shown.find((w) => w.cls === 'Arma 3') ?? shown[0])?.h ?? 0;
}

export class WindowTilerService {
  /** 마지막 관찰에서 본 게임 창들. */
  private readonly handles = new Map<number, number>();
  /** 마지막 관찰에서 본 게임마다 보이는 창 하나. 게임 창이 없으면 가장 큰 창이다. */
  private readonly visible = new Map<number, number>();

  anyWindow(pid: number): number | null {
    return this.visible.get(pid) ?? null;
  }

  windowHandle(pid: number): number | null {
    return this.handles.get(pid) ?? null;
  }

  private readonly tiler: WindowTiler;
  private readonly guard: FocusGuard | null;
  private readonly testGames: TestGames;
  private readonly startupFocus: StartupFocus | null;
  private readonly dialogGuard: DialogGuard;
  private readonly crashGuard: CrashGuard;
  private readonly crashState: CrashSourceState;
  private readonly resolutionGuard: ResolutionGuard;
  private agent: ChildProcess | null = null;
  private stopped = false;
  private restarts: number[] = [];
  private restartTimer: NodeJS.Timeout | null = null;
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(private readonly opts: TilerServiceOptions) {
    this.tiler = new WindowTiler({
      stacksRoot: opts.stacksRoot,
      stacks: opts.stacks,
      tile: opts.tile !== false,
      single: opts.single === true,
      externalRoots: opts.externalRoots ?? [],
      ...(opts.aspect ? { aspect: opts.aspect } : {}),
      move: (cmd) => this.send(cmd),
      log: (msg) => log.info(`[tiler] ${msg}`),
      onChange: () => this.scheduleSave(),
    });
    this.tiler.importState(this.load());
    this.testGames = new TestGames({ roots: opts.testRoots ?? [], known: (p) => this.tiler.labelOf(p) });
    this.startupFocus = opts.returnFocus === true
      ? new StartupFocus({
          send: (cmd) => this.sendQuiet(cmd),
          log: (msg) => log.info(`[tiler] ${msg}`),
          warn: (msg) => log.warn(`[tiler] ${msg}`),
        })
      : null;
    this.guard = opts.focusGuard === true || opts.releaseKeys === true
      ? new FocusGuard({
          send: (cmd) => this.sendFocus(cmd),
          log: (msg) => log.info(`[tiler] ${msg}`),
          warn: (msg) => log.warn(`[tiler] ${msg}`),
        })
      : null;
    this.dialogGuard = new DialogGuard({
      dismiss: opts.dismissDialogs !== false,
      send: (cmd) => this.sendDismiss(cmd),
      log: (msg) => log.info(`[tiler] ${msg}`),
      warn: (msg) => log.warn(`[tiler] ${msg}`),
    });
    const reports = new CrashReports({
      dir: path.join(path.dirname(opts.stateFile), 'crashes'),
      log: (msg) => log.info(`[crash] ${msg}`),
      warn: (msg) => log.warn(`[crash] ${msg}`),
    });
    this.crashState = { reports, liveGames: (stack) => this.tiler.liveGames(stack) };
    this.crashGuard = new CrashGuard({
      stacksRoot: opts.stacksRoot,
      stacks: opts.stacks,
      roots: opts.crashRoots ?? [],
      dismiss: opts.dismissDialogs !== false,
      send: (cmd) => this.sendCrashClose(cmd),
      record: (crash) => reports.add(crash),
      analyze: (id, src) => reports.analyze(id, src),
      changed: (id) => reports.save(id),
      log: (msg) => log.info(`[tiler] ${msg}`),
      warn: (msg) => log.warn(`[tiler] ${msg}`),
    });
    this.resolutionGuard = new ResolutionGuard({
      send: (cmd) => this.sendResize(cmd),
      log: (msg) => log.info(`[tiler] ${msg}`),
    });
  }

  start(): void {
    current = this;
    setCrashState(this.crashState);
    void this.launch();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (current === this) current = null;
    clearCrashState(this.crashState);
    if (this.restartTimer) clearTimeout(this.restartTimer);
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.save();
    const agent = this.agent;
    this.agent = null;
    if (agent && agent.exitCode === null) {
      // stdin 을 닫으면 헬퍼가 스스로 끝난다.
      agent.stdin?.end();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          agent.kill();
          resolve();
        }, 2000);
        agent.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  noteLaunched(c: { pid: number; stack: string; label: string; role?: 'server'; slot?: number }): void {
    this.tiler.noteLaunched(c);
  }

  windows(): TiledWindowInfo[] {
    return this.tiler.windows();
  }

  plannedTiles(stack: string, count: number): (TilePlan | null)[] | null {
    return this.tiler.plannedTiles(stack, count);
  }

  holdSize(pid: number, size: Size, ms: number): HoldResult {
    return this.tiler.holdSize(pid, size, ms);
  }

  releaseSize(pid: number): HoldResult {
    return this.tiler.releaseSize(pid);
  }

  held(pid: number): HeldWindow | null {
    return this.tiler.held(pid);
  }

  dialogs(filter: { stack?: string; since?: number }): GameDialog[] {
    return this.dialogGuard.list(filter);
  }

  blockingDialog(stack: string): GameDialog | null {
    return this.dialogGuard.blocking(stack);
  }

  private async launch(): Promise<void> {
    if (this.stopped) return;
    let child: ChildProcess | { error: string };
    try {
      child = await (this.opts.spawnAgent ?? (() => defaultSpawnAgent(this.opts)))();
    } catch (e) {
      child = { error: (e as Error).message };
    }
    if ('error' in child) {
      log.warn(`[tiler] 창 헬퍼를 띄우지 못해 게임 창을 놓지 않는다: ${child.error}`);
      return;
    }
    if (this.stopped) {
      child.stdin?.end();
      return;
    }
    this.agent = child;
    this.startupFocus?.reset();
    child.on('error', (e) => log.warn(`[tiler] 창 헬퍼 오류: ${e.message}`));
    child.stdin?.on('error', () => {});
    if (child.stdout) {
      const lines = createInterface({ input: child.stdout });
      lines.on('line', (line) => this.onLine(line));
    }
    child.once('exit', (code) => {
      if (this.agent === child) this.agent = null;
      if (this.stopped) return;
      this.scheduleRestart(code);
    });
    log.info(`[tiler] 창 헬퍼 시작 pid=${child.pid}`);
  }

  private scheduleRestart(code: number | null): void {
    const now = Date.now();
    this.restarts = this.restarts.filter((at) => now - at < RESTART_WINDOW_MS);
    if (this.restarts.length >= RESTART_LIMIT) {
      log.warn(`[tiler] 창 헬퍼가 ${RESTART_WINDOW_MS / 60_000}분에 ${RESTART_LIMIT}번 끝나 더 띄우지 않는다(마지막 종료 코드 ${code})`);
      return;
    }
    this.restarts.push(now);
    log.warn(`[tiler] 창 헬퍼가 끝남(코드 ${code}), ${RESTART_DELAY_MS / 1000}초 뒤 다시 띄운다`);
    this.restartTimer = setTimeout(() => void this.launch(), RESTART_DELAY_MS);
    this.restartTimer.unref();
  }

  private onLine(line: string): void {
    let msg: { t?: unknown; pid?: unknown; ms?: unknown; h?: unknown; ok?: unknown; err?: unknown; msg?: unknown; op?: unknown; why?: unknown };
    try {
      msg = JSON.parse(line) as typeof msg;
    } catch {
      return;
    }
    try {
      if (msg.t === 'snap') {
        const snap = msg as unknown as AgentSnapshot;
        this.tiler.onSnapshot(snap);
        this.handles.clear();
        this.visible.clear();
        for (const p of snap.procs) {
          const win = p.wins.find((w) => w.cls === 'Arma 3');
          if (win) this.handles.set(p.pid, win.h);
          this.visible.set(p.pid, pickVisibleWindow(p.wins));
        }
        if (this.opts.onProcesses && snap.at && !this.stopped) {
          const list = this.tiler.processes(snap);
          if (list) this.opts.onProcesses(snap.at, list);
        }
        const targets = this.tiler.focusTargets(snap);
        const games = this.testGames.list(snap);
        this.startupFocus?.onSnapshot(games);
        this.guard?.onSnapshot(snap, this.focusTargets(targets, games));
        this.resolutionGuard.onSnapshot(snap, targets);
        this.dialogGuard.onSnapshot(this.tiler.dialogTargets(snap));
        this.crashGuard.onSnapshot(snap.crash ?? [], this.crashOwners(games));
      } else if (msg.t === 'focus') this.guard?.onResult(Number(msg.h), msg.ok === true, msg.why);
      else if (msg.t === 'refocus') this.startupFocus?.onRefocus(Number(msg.pid), msg.ok === true, Number(msg.ms), msg.why);
      else if (msg.t === 'picked') this.startupFocus?.onPicked(Number(msg.pid));
      else if (msg.t === 'size') this.onResizeResult(Number(msg.h), msg.ok === true, msg.why);
      else if (msg.t === 'dismiss') this.dialogGuard.onDismissResult(Number(msg.h), msg.ok === true, msg.why);
      else if (msg.t === 'crashClose') this.crashGuard.onCloseResult(Number(msg.h), msg.ok === true, msg.why);
      else if (msg.t === 'moved') this.tiler.onMoved(Number(msg.h), msg.ok === true, Number(msg.err));
      else if (msg.t === 'error') log.warn(`[tiler] 창 헬퍼: ${String(msg.msg)}`);
    } catch (e) {
      log.warn(`[tiler] 관찰 처리 실패: ${(e as Error).message}`);
    }
  }

  /** 크래시를 창 없이도 알아볼 게임. 데몬 게임에 더해, 직접 띄웠거나 다른 데몬이 띄운 시험 게임을 넣는다. */
  private crashOwners(games: readonly TestGame[]): KnownGame[] {
    const mine = this.tiler.knownGames();
    const pids = new Set(mine.map((g) => g.pid));
    const others = games
      .filter((g) => !pids.has(g.pid))
      .map((g) => ({ pid: g.pid, start: g.start, stack: EXTERNAL_STACK, label: g.label, server: g.server, cmd: g.cmd }));
    return [...mine, ...others];
  }

  /** 포커스 가드가 볼 게임. 직접 켠 focusGuard 는 스택 게임을 늘 맞추고, 그 밖의 시험 게임은 브리지 DLL 이 없을 때 한 번만 맞춘다. */
  private focusTargets(tiled: readonly FocusTarget[], games: readonly TestGame[]): FocusTarget[] {
    const always = this.opts.focusGuard === true ? tiled.filter((t) => !t.external) : [];
    if (this.opts.releaseKeys !== true) return [...always];
    const taken = new Set(always.map((t) => t.key));
    const once = games
      .filter((g) => !g.server && !taken.has(g.key))
      .map((g) => ({ key: g.key, pid: g.pid, label: g.label, win: g.win, once: true as const }));
    return [...always, ...once];
  }

  private sendFocus(cmd: FocusCommand): void {
    const stdin = this.agent?.stdin;
    if (!stdin || stdin.destroyed) return;
    stdin.write(`deact ${cmd.hwnd} ${cmd.pid}${cmd.noBridge ? ' nobridge' : ''}\n`);
  }

  private sendQuiet(cmd: QuietCommand): void {
    const stdin = this.agent?.stdin;
    if (!stdin || stdin.destroyed) return;
    stdin.write(`quiet ${cmd.pid} ${cmd.start}\n`);
  }

  /** 창이 닫혔거나 그 사이 전체 화면이나 최소화로 바뀌어 알릴 창이 없던 것은 남기지 않는다. 그 밖만 경고한다. */
  private onResizeResult(h: number, ok: boolean, why: unknown): void {
    if (ok || why === 'owner' || why === 'fullscreen' || why === 'minimized') return;
    log.warn(`[tiler] 렌더 해상도 맞춤 알림 실패: 창 ${h} (${String(why)})`);
  }

  private sendResize(cmd: ResizeCommand): void {
    const stdin = this.agent?.stdin;
    if (!stdin || stdin.destroyed) return;
    stdin.write(`size ${cmd.hwnd} ${cmd.pid}\n`);
  }

  private sendDismiss(cmd: DismissCommand): void {
    const stdin = this.agent?.stdin;
    if (!stdin || stdin.destroyed) return;
    stdin.write(`dismiss ${cmd.hwnd} ${cmd.pid} ${cmd.button}\n`);
  }

  private sendCrashClose(cmd: CloseCommand): void {
    const stdin = this.agent?.stdin;
    if (!stdin || stdin.destroyed) return;
    stdin.write(`crashclose ${cmd.hwnd} ${cmd.pid}\n`);
  }

  private send(cmd: MoveCommand): void {
    const stdin = this.agent?.stdin;
    if (!stdin || stdin.destroyed) return;
    stdin.write(`move ${cmd.hwnd} ${cmd.pid} ${cmd.x} ${cmd.y} ${cmd.width} ${cmd.height}\n`);
  }

  private load(): TilerState | null {
    try {
      return JSON.parse(readFileSync(this.opts.stateFile, 'utf8')) as TilerState;
    } catch {
      return null;
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer || this.stopped) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save();
    }, SAVE_DEBOUNCE_MS);
    this.saveTimer.unref();
  }

  private save(): void {
    try {
      mkdirSync(path.dirname(this.opts.stateFile), { recursive: true });
      const tmp = `${this.opts.stateFile}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.tiler.exportState()), 'utf8');
      renameSync(tmp, this.opts.stateFile);
    } catch (e) {
      log.warn(`[tiler] 상태 파일 쓰기 실패: ${(e as Error).message}`);
    }
  }
}
