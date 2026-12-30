// windowTiler.ts: 데몬이 띄운 게임 창을 모니터마다 작업 영역의 네 칸에 놓는 판단.
//
// 창을 보고 옮기는 일은 C# 헬퍼(agentSource.ts)가 하고, 여기서는 헬퍼의 관찰을 받아 무엇을 옮길지만 정한다.
// 대상은 데몬이 띄운 클라(launch 가 noteLaunched 로 알린 pid)와 -profiles 가 stacks.root 아래인 클라다.
// 데몬이 다시 떠 알림을 잃은 default 클라 1 은 -mod 의 stacks.root 아래 경로로 가른다.
// externalRoots 가 있으면 데몬을 거치지 않고 직접 띄운 시험 게임(-window 와 그 폴더 아래 -profiles 를 함께 준 클라)도 칸에 놓는다.
// 이 게임에는 칸 놓기와 렌더 해상도 맞춤만 하고, 비활성 알림과 메시지 창 처리는 하지 않는다.
// 사람이 직접 띄운 게임과 서버는 보지 않는다. 전용 서버는 놓지 않는다. 데몬이 띄운 서버와 -profiles 가 stacks.root 아래인 서버는
// 메시지 창 처리(dialogTargets)와 크래시 기록(knownGames)에만 쓴다.
// 포커스 가드(focusGuard.ts), 렌더 해상도 맞춤(resolutionGuard.ts), 메시지 창 처리(dialogGuard.ts)도 여기서 고른 게임을 대상으로 쓴다. tile 이 false 면 고르기만 하고 옮기지 않는다.
//
// 규칙
//   대상 창이 둘 이상일 때만 놓는다. 하나뿐이면 손대지 않아 그 창은 띄운 크기 그대로다. single 이면 하나뿐이어도 놓는다.
//   런처는 띄우기 전에 칸을 묻고(plannedTiles) 그 자리와 크기로 띄운다. 그 칸은 게임이 뜰 때까지 그 클라 몫으로 남겨 둔다.
//   칸 순서는 모니터마다 왼쪽 위, 오른쪽 위, 왼쪽 아래, 오른쪽 아래. 창은 시작 시각이 이른 순으로 빈 칸을 받는다.
//   칸 안의 창은 클라이언트 영역이 설정 비율(기본 16:9)인 가장 큰 크기이고, 네 창이 작업 영역 가운데에 붙어 모인다(tileGeometry.ts).
//   바깥 창과 클라이언트 영역의 차이는 헬퍼가 창마다 잰 값을 쓴다.
//   데몬이 놓은 그대로인 창은 칸 사각형이 바뀌면(모니터, 작업 표시줄, 비율, 이전 데몬의 칸) 한 번 다시 맞춘다.
//   주 모니터 네 칸이 먼저이고, 그다음은 나머지 모니터를 왼쪽부터(같으면 위부터) 네 칸씩 채운다.
//   창이 닫히면 그 칸이 빈다. 같은 창은 같은 칸에 둔다. 모든 모니터의 칸이 차면 그 뒤 창은 칸 없이 둔다.
//   모니터가 빠져 칸이 없어진 창은 다음에 맞출 때 빈 칸을 다시 받는다.
//   창이 처음 창 모드로 보이거나 게임이나 스크립트가 자리나 크기를 바꾸면 칸에 맞춘다.
//   120초에 6번을 넘기거나 끝내 칸에 못 맞추면 30초 쉬었다가 다시 맞춘다. 쉰 뒤에 또 바뀌면 쉬는 시간을 두 배로 늘린다(최대 10분).
//   제 칸에 60초 머물면 처음으로 돌아간다.
//   사람이 끌거나 크기를 바꾸거나 최대화한 창은 다시 끌어오지 않는다(칸은 계속 그 창 몫이다).
//   사람이 했는지는 끄는 중 표시와, 직전 1초 안에 그 창의 테두리나 제목 표시줄을 눌렀거나 그 창에서 Win 키를 눌렀는지로 본다(hu).
//   게임 화면 안이나 다른 창을 누르는 사이에 바뀐 것은 사람이 한 것이 아니다.
//   특정 해상도가 필요한 시험은 holdSize 로 정한 시간만 그 크기로 둔다(arma_window). 시간이 되면 칸으로 되돌린다.
//   전체 화면(제목 표시줄 없음) 창은 옮기지 않는다. 창 모드로 바뀌면 그때 맞춘다.
//   새로 뜨는 게임은 시작 중에 창 메시지를 늦게 처리한다. 옮긴 뒤 목표에 닿을 때까지 8초 기다리고,
//   그때도 게임이 WM_NULL 에 바로 답하지 못하면(로딩 중) 최대 3분까지 더 기다린다.
//   기다림이 끝난 뒤에라도 제 칸에 정확히 닿으면 데몬이 옮긴 것이다. 그때 마우스가 눌렸어도 사람이 한 것으로 보지 않는다.
//   같은 pid 가 다른 프로세스에 다시 쓰이면 시작 시각이 달라 다른 창으로 본다.

import path from 'node:path';
import { splitCommandLine } from '../cmdline.js';
import { profilesArg, stackOfProfiles, type ArmaProcessInfo } from '../stack/processIndex.js';
import type { DialogTarget } from './dialogGuard.js';
import type { FocusTarget } from './focusGuard.js';
import { FAST_MS } from './resolutionGuard.js';
import {
  DEFAULT_ASPECT,
  TILE_SLOTS,
  WINDOW_FRAME,
  cornerWindowRect,
  tileClient,
  tileWindowRect,
  type Rect,
  type Size,
  type TilePlan,
  type WindowFrame,
} from './tileGeometry.js';

export { TILE_COLUMNS, TILE_ROWS, TILE_SLOTS, tileWindowRect, type Rect } from './tileGeometry.js';

type RectTuple = [number, number, number, number];

/** Windows 대화 상자 창 클래스. MessageBox 와 Arma 의 시작 화면 창이 이 클래스다. */
export const DIALOG_CLASS = '#32770';

/**
 * 헬퍼가 대화 상자 창에서 읽은 모양, 제목, 본문, 버튼([컨트롤 id, 글]). 못 읽은 글은 빈 문자열이다.
 * mb 는 메시지 창(MessageBox) 모양이다. Arma 의 시작 화면 창도 대화 상자 클래스라 mb 가 false 다.
 */
export interface AgentDialog {
  mb: boolean;
  title: string;
  text: string;
  btns: [number, string][];
}

/** 헬퍼가 본 창 하나. r 은 바깥 창 사각형이다. */
export interface AgentWindow {
  h: number;
  cls: string;
  r: RectTuple;
  /** 제목 표시줄이 있다(창 모드). */
  cap: boolean;
  min: boolean;
  max: boolean;
  /** 끌거나 크기를 바꾸는 중(GUI_INMOVESIZE). */
  mv: boolean;
  /** 클라이언트 영역의 화면 사각형. 이전 헬퍼는 보내지 않는다. */
  c?: RectTuple;
  /** 사람이 이 창의 테두리나 제목 표시줄을 누르거나 이 창에서 Win 키를 누른 뒤 ms. 만진 적이 없으면 없다. */
  hu?: number;
  /**
   * 게임 창이 WM_NULL 에 답한 ms(시간 안에 못 답하면 -1). 클라의 제목 표시줄 있는 게임 창에만 붙고,
   * 아직 못 쟀거나 이전 헬퍼면 없다(resolutionGuard.ts).
   */
  rsp?: number;
  /** 대화 상자 창(DIALOG_CLASS)이면 그 내용. */
  dlg?: AgentDialog;
}

export interface AgentProc {
  pid: number;
  image?: string;
  /** 시작 시각(epoch ms). 못 읽으면 0. */
  start: number;
  /** 전용 서버 프로세스. 이전 헬퍼는 서버를 보내지 않는다. */
  srv?: boolean;
  /** 명령줄. 헬퍼는 프로세스마다 처음 한 번만 보낸다. */
  cmd?: string;
  /** 명령줄을 끝내 못 읽었다. */
  cmdFail?: boolean;
  wins: AgentWindow[];
}

/** 헬퍼가 본 CrashReporter.exe 하나(crashGuard.ts). */
export interface AgentCrash {
  /** CrashReporter.exe 의 pid 와 시작 시각(epoch ms, 못 읽으면 0). 게임의 pid 가 아니다. */
  pid: number;
  start: number;
  /** 부모 pid, 곧 크래시한 게임. 못 읽으면 0. */
  ppid: number;
  /** 그 창. 프로세스보다 몇 초 늦게 뜨고, 전용 서버가 띄운 것은 창이 없다. */
  h?: number;
  /** 창의 보고서 글. 헬퍼는 창마다 처음 읽은 관찰에 한 번만 보낸다. */
  text?: string;
}

export interface AgentSnapshot {
  /** 프로세스 열거를 시작한 시각(epoch ms). */
  at?: number;
  /** 주 모니터 작업 영역. */
  area: RectTuple;
  /** 모든 모니터의 작업 영역과 주 모니터 표시(1). 이전 헬퍼는 보내지 않는다. */
  mons?: [number, number, number, number, number][];
  /** 앞 창과 그 pid(없으면 0). 이전 헬퍼는 보내지 않는다. */
  fg?: number;
  fgPid?: number;
  /** 관찰 때 마우스 단추가 눌려 있었다. */
  btn?: boolean;
  procs: AgentProc[];
  /** 칸에 놓지 않는 다른 클라 이미지(프로파일링 exe). testGames.ts 만 본다. 이전 헬퍼는 보내지 않는다. */
  aux?: AgentProc[];
  /** 떠 있는 CrashReporter.exe. 이전 헬퍼는 보내지 않는다. */
  crash?: AgentCrash[];
}

/** 데몬이 띄운 클라나 전용 서버 하나. */
export interface KnownGame {
  pid: number;
  start: number;
  stack: string;
  label: string;
  server: boolean;
  /** 명령줄. 못 읽었으면 null. */
  cmd: string | null;
}

/** 바깥 창을 (x, y) 에 width x height 로 놓는다. 창 주인이 pid 가 아니면 헬퍼가 옮기지 않는다. */
export interface MoveCommand {
  hwnd: number;
  pid: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 데몬이 띄운 클라. spawnedAt 은 띄운 시각(epoch ms)이고 pid 가 다시 쓰였는지 가를 때 쓴다. */
export interface LaunchedClient {
  pid: number;
  stack: string;
  label: string;
  spawnedAt: number;
  /** 처음 맞춰 본 프로세스 시작 시각. 그 뒤로는 이 값과 같은 프로세스만 이 클라다. */
  start?: number;
  /** 데몬이 띄운 전용 서버. 칸에 놓지 않고 메시지 창만 본다. */
  role?: 'server';
  /** 이 칸 자리와 크기로 띄웠다. 게임 창이 뜰 때까지 이 클라 몫으로 남겨 둔다. */
  slot?: number;
}

/** 데몬을 거치지 않고 띄운 시험 게임의 스택 이름. 스택 이름 규칙에 맞지 않는 글자를 넣어 진짜 스택과 겹치지 않는다. */
export const EXTERNAL_STACK = '~external';

export const SLOT_NAMES: readonly string[] = ['왼쪽 위', '오른쪽 위', '왼쪽 아래', '오른쪽 아래'];

/** 칸 이름. 주 모니터 칸은 자리만 쓰고, 다른 모니터 칸은 채우는 순서의 모니터 번호를 앞에 붙인다. */
export function slotName(slot: number): string {
  const monitor = Math.floor(slot / TILE_SLOTS);
  const cell = SLOT_NAMES[slot % TILE_SLOTS]!;
  return monitor === 0 ? cell : `모니터 ${monitor + 1} ${cell}`;
}

/**
 * 칸을 채울 모니터 작업 영역의 순서. 주 모니터가 먼저이고 나머지는 왼쪽부터, 같으면 위부터다.
 * 모니터 목록이 없으면(이전 헬퍼) 주 모니터 하나다.
 */
export function tileAreas(snap: Pick<AgentSnapshot, 'area' | 'mons'>): Rect[] {
  const mons = (snap.mons ?? []).filter((m) => m[2] > m[0] && m[3] > m[1]);
  if (mons.length === 0) return [rectOf(snap.area)];
  return [...mons]
    .sort((a, b) => b[4] - a[4] || a[0] - b[0] || a[1] - b[1])
    .map((m) => ({ l: m[0], t: m[1], r: m[2], b: m[3] }));
}

const SETTLE_MS = 8000;
/** 게임이 로딩 중이라 창 메시지를 못 받는 동안 더 기다리는 최대 시간. */
const SETTLE_BUSY_MS = 180_000;
const SETTLE_GRACE_MS = 2000;
const REAPPLY_LIMIT = 6;
const REAPPLY_WINDOW_MS = 120_000;
/** 자꾸 밀려나거나 못 맞춘 창을 다시 맞추기 전에 쉬는 시간. 되풀이되면 두 배씩 늘린다. */
const REST_MIN_MS = 30_000;
const REST_MAX_MS = 10 * 60_000;
/** 제 자리에 이만큼 머물면 쉬는 시간을 처음으로 되돌린다. */
const STEADY_MS = 60_000;
const HUMAN_RECENT_MS = 1000;
const MIN_W = 320;
const MIN_H = 240;
const GAME_CLASS = 'Arma 3';
/** 띄운 시각과 프로세스 시작 시각이 이만큼 안이면 같은 프로세스로 본다. */
const LAUNCH_MATCH_MS = 30_000;
/** 띄웠다고 알린 pid 가 이만큼 지나도 안 보이면 잊는다. */
const LAUNCH_FORGET_MS = 60_000;

/** 헬퍼가 잰 바깥 창과 클라이언트 영역의 차이. 못 쟀거나 값이 이상하면 null. */
export function measuredFrame(win: Pick<AgentWindow, 'r' | 'c'>): WindowFrame | null {
  if (!win.c) return null;
  const f = { left: win.c[0] - win.r[0], top: win.c[1] - win.r[1], right: win.r[2] - win.c[2], bottom: win.r[3] - win.c[3] };
  return Object.values(f).every((v) => Number.isInteger(v) && v >= 0 && v <= 64) ? f : null;
}

function rectOf(r: RectTuple): Rect {
  return { l: r[0], t: r[1], r: r[2], b: r[3] };
}

function sameRect(a: Rect | null, b: Rect | null): boolean {
  return !!a && !!b && a.l === b.l && a.t === b.t && a.r === b.r && a.b === b.b;
}

/** 바깥 창 사각형 r 에서 테두리 몫을 뺀 클라이언트 영역 크기. */
function clientOf(r: Rect, frame: WindowFrame): Size {
  return { width: r.r - r.l - frame.left - frame.right, height: r.b - r.t - frame.top - frame.bottom };
}

/** 잠깐 정한 크기로 두는 요청 하나. */
interface SizeHold extends Size {
  ms: number;
  /** 이 시각이 지나면 칸으로 되돌린다. 그 크기에 처음 닿은 때부터 ms 를 센다. */
  until: number;
  reached: boolean;
  /** 요청 전 창 자리. 놓기를 쉬는 중(게임 하나)이면 끝난 뒤 여기로 되돌린다. */
  before: Rect | null;
}

/** 창 크기 요청의 상태(도구가 기다리며 본다). */
export interface HeldWindow {
  pid: number;
  label: string;
  /** 지금 클라이언트 영역 크기. 아직 창을 못 봤으면 null. */
  client: Size | null;
  /** 요청한 크기나 칸에 닿았고 더 옮길 일이 없다. */
  settled: boolean;
  /** 게임이 로딩 중이라 창 메시지를 늦게 처리한다. */
  busy: boolean;
  manual: boolean;
  hold: (Size & { until: number }) | null;
}

export type HoldResult = { ok: true } | { ok: false; error: string };

function showRect(r: Rect | null): string {
  return r ? `(${r.l},${r.t} ${r.r - r.l}x${r.b - r.t})` : '(없음)';
}

/** 스택 이름이 패턴 중 하나에 맞는가. 패턴이 없으면 모두 맞는다. `*` 는 아무 글자나 맞는다. */
export function stackAllowed(stack: string, patterns: readonly string[]): boolean {
  if (patterns.length === 0) return true;
  return patterns.some((p) => {
    const rx = '^' + p.trim().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$';
    return new RegExp(rx, 'i').test(stack);
  });
}

/** 명령줄의 -name 값. 없으면 null. */
export function nameArg(cmd: string): string | null {
  for (const arg of splitCommandLine(cmd)) {
    const m = /^-name=(.+)$/i.exec(arg);
    if (m) return m[1]!.trim() || null;
  }
  return null;
}

/** 명령줄의 -x, -y 로 준 클라이언트 영역 크기. 둘 다 없으면 null. */
function sizeArgs(cmd: string): Size | null {
  let width = 0;
  let height = 0;
  for (const arg of splitCommandLine(cmd)) {
    const m = /^-([xy])=(\d+)$/i.exec(arg);
    if (!m) continue;
    if (m[1]!.toLowerCase() === 'x') width = Number(m[2]);
    else height = Number(m[2]);
  }
  return width > 0 && height > 0 ? { width, height } : null;
}

/**
 * 데몬을 거치지 않고 띄운 시험 게임인가. 창 모드(-window)이고 -profiles 가 roots 아래여야 한다.
 * 사람이 즐기는 게임은 프로필을 임시 폴더에 두지 않는다. 다른 데몬이 띄운 클라(<스택>\client<i> 와 -name=<스택>_c<i>)는
 * 그 데몬이 놓으므로 뺀다.
 */
export function isExternalTestGame(cmd: string, roots: readonly string[]): boolean {
  const profiles = profilesArg(cmd);
  if (!profiles || !path.isAbsolute(profiles) || !roots.some((root) => underRoot(profiles, root))) return false;
  if (!splitCommandLine(cmd).some((arg) => arg.toLowerCase() === '-window')) return false;
  const dir = path.resolve(profiles);
  const client = /^client(\d+)$/i.exec(path.basename(dir));
  const daemonName = client ? `${path.basename(path.dirname(dir))}_c${client[1]}` : null;
  return daemonName === null || nameArg(cmd)?.toLowerCase() !== daemonName.toLowerCase();
}

/** dir 이 root 아래인가. root 자신은 아니다. */
export function underRoot(dir: string, root: string): boolean {
  const norm = (p: string): string => path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
  const d = norm(dir);
  const r = norm(root);
  return d.startsWith(r + '\\') || d.startsWith(r + '/');
}

interface Tracked {
  pid: number;
  start: number;
  stack: string;
  label: string;
  h: number | null;
  slot: number;
  manual: boolean;
  manualWhy: string | null;
  wasWindowed: boolean;
  hasApplied: boolean;
  applied: Rect | null;
  target: Rect | null;
  settling: boolean;
  settleUntil: number;
  applies: number[];
  /** 이 시각까지 다시 맞추지 않고 쉰다. 쉬지 않으면 0. */
  restUntil: number;
  /** 마지막으로 쉰 길이. 제 자리에 STEADY_MS 머물면 0 으로 되돌린다. */
  restMs: number;
  /** 제 자리에 머물기 시작한 시각. 밀려나면 null. */
  steadySince: number | null;
  /** 옮기기를 기다렸지만 목표에 못 닿았다. 쉰 뒤 다시 맞춘다. */
  missed: boolean;
  /** 잠깐 정한 크기로 두는 중. */
  hold: SizeHold | null;
  /** 놓기를 쉬는 중에 크기 요청이 끝난 창이 되돌아갈 자리. */
  back: Rect | null;
  /** 게임이 창 메시지를 늦게 처리하는 중(지난 관찰). */
  busy: boolean;
  notedFull: boolean;
  notedNoSlot: boolean;
  /** 지난 관찰의 바깥 창 사각형. */
  lastRect: Rect | null;
  /** 상태 파일에서 이어받고 아직 창을 못 봤다. */
  restored: boolean;
  /** 마지막으로 맞추려던 칸 사각형. 칸 사각형이 바뀌었는지 가를 때 쓴다. */
  aimed: Rect | null;
  /** 창 모드 창에서 잰 테두리 몫. 아직 못 쟀으면 null. */
  frame: WindowFrame | null;
  /** 데몬을 거치지 않고 띄운 시험 게임. */
  external: boolean;
  /** 이 창만의 클라이언트 영역 비율. null 이면 설정 비율이다. 직접 띄운 게임이 -x, -y 로 준 비율을 지킨다. */
  aspect: Size | null;
}

/** 다시 떠도 이어받는 창 상태. pid 와 시작 시각이 같을 때만 이어받는다. */
export interface SavedWindow {
  pid: number;
  start: number;
  slot: number;
  manual: boolean;
  manualWhy: string | null;
  wasWindowed: boolean;
  hasApplied: boolean;
  applied: Rect | null;
  /** 마지막으로 맞추려던 칸 사각형. 이전 데몬은 남기지 않는다. */
  aimed?: Rect | null;
  /** 목표에 못 닿은 채 쉬던 창. 이어받은 데몬이 다시 맞춘다. */
  missed?: boolean;
}

export interface TilerState {
  v: 1;
  launched: LaunchedClient[];
  windows: SavedWindow[];
}

export interface WindowTilerOptions {
  stacksRoot: string;
  /** 대상 스택 패턴. 비면 모든 스택이다. */
  stacks: readonly string[];
  /** 창을 칸에 놓는다(기본 true). false 면 대상 게임을 보기만 한다(포커스 가드만 쓸 때). */
  tile?: boolean;
  /** 게임이 하나뿐이어도 칸에 놓는다(기본 false). */
  single?: boolean;
  /** 직접 띄운 시험 게임의 -profiles 가 놓이는 상위 폴더들. 비면 그런 게임을 보지 않는다. */
  externalRoots?: readonly string[];
  /** 칸 안 창 클라이언트 영역의 가로세로 비율(stacks.windowWidth:windowHeight). 기본 16:9. */
  aspect?: Size;
  move(cmd: MoveCommand): void;
  log?: (msg: string) => void;
  now?: () => number;
  /** 저장할 상태가 바뀌었다. */
  onChange?: () => void;
}

/** 지금 놓인 창 하나(상태 조회용). */
export interface TiledWindowInfo {
  pid: number;
  stack: string;
  label: string;
  slot: number | null;
  manual: boolean;
  windowed: boolean;
  /** 데몬을 거치지 않고 띄운 시험 게임이면 true. */
  external?: true;
  /** arma_window 로 잠깐 정한 크기로 두는 중. until 은 끝나는 시각(ISO)이다. */
  hold?: { width: number; height: number; until: string };
  /** 창이 자꾸 밀려나거나 못 맞춰 쉬는 중. 이 시각(ISO)에 다시 맞춘다. */
  retryAt?: string;
}

export class WindowTiler {
  private readonly tracked = new Map<number, Tracked>();
  private readonly ignored = new Map<number, { start: number; reason: string }>();
  private readonly launched = new Map<number, LaunchedClient>();
  /** 대상 전용 서버. 칸에 놓지 않고 메시지 창 처리에만 쓴다. */
  private readonly servers = new Map<number, { pid: number; start: number; stack: string; label: string }>();
  private readonly cmds = new Map<string, string>();
  private readonly cmdFailed = new Set<string>();
  private saved = new Map<string, SavedWindow>();
  /** 칸을 채우는 순서의 모니터 작업 영역. 모니터마다 TILE_SLOTS 칸이다. */
  private areas: Rect[] = [];
  private active = false;
  private readonly now: () => number;
  private readonly log: (msg: string) => void;

  constructor(private readonly opts: WindowTilerOptions) {
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
  }

  /** 데몬이 클라나 전용 서버(role 'server')를 띄웠다. 다음 관찰부터 이 pid 를 대상으로 본다. slot 은 띄운 칸이다. */
  noteLaunched(c: { pid: number; stack: string; label: string; role?: 'server'; slot?: number }): void {
    if (!Number.isInteger(c.pid) || c.pid <= 0) return;
    this.launched.set(c.pid, { ...c, spawnedAt: this.now() });
    // 띄운 줄 알기 전에 관찰이 먼저 왔으면 대상이 아니라고 본 판정을 지운다.
    this.ignored.delete(c.pid);
    this.changed();
  }

  /** 헬퍼가 옮긴 결과. 실패만 남긴다. */
  onMoved(h: number, ok: boolean, err: number): void {
    if (ok) return;
    const t = [...this.tracked.values()].find((x) => x.h === h);
    this.log(`옮기기 실패: ${t ? t.label : `창 ${h}`} (${err === -1 ? '창 주인이 바뀜' : `오류 ${err}`})`);
    if (err === -1 && t) t.h = null;
  }

  importState(state: TilerState | null | undefined): void {
    if (!state || state.v !== 1) return;
    for (const c of state.launched ?? []) {
      if (Number.isInteger(c.pid) && c.pid > 0) this.launched.set(c.pid, c);
    }
    this.saved = new Map((state.windows ?? []).map((w) => [`${w.pid}:${w.start}`, w]));
  }

  exportState(): TilerState {
    return {
      v: 1,
      launched: [...this.launched.values()],
      // 아직 다시 못 본 저장 항목도 남긴다. 첫 관찰 전에 끝나도 다음 실행이 이어받는다.
      windows: [...this.saved.values(), ...[...this.tracked.values()].map((t) => ({
        pid: t.pid,
        start: t.start,
        slot: t.slot,
        manual: t.manual,
        manualWhy: t.manualWhy,
        wasWindowed: t.wasWindowed,
        hasApplied: t.hasApplied,
        applied: t.applied,
        aimed: t.aimed,
        ...(t.missed ? { missed: true } : {}),
      }))],
    };
  }

  windows(): TiledWindowInfo[] {
    return this.sorted().map((t) => ({
      pid: t.pid,
      stack: t.stack,
      label: t.label,
      slot: this.opts.tile !== false && t.slot >= 0 ? t.slot : null,
      manual: t.manual,
      windowed: t.wasWindowed,
      ...(t.external ? { external: true as const } : {}),
      ...(t.hold ? { hold: { width: t.hold.width, height: t.hold.height, until: new Date(t.hold.until).toISOString() } } : {}),
      ...(t.restUntil > this.now() ? { retryAt: new Date(t.restUntil).toISOString() } : {}),
    }));
  }

  /** 헬퍼의 관찰 하나를 받아 판단한다. */
  onSnapshot(snap: AgentSnapshot): void {
    this.areas = tileAreas(snap);
    this.discover(snap);
    const byPid = new Map(snap.procs.map((p) => [p.pid, p]));
    for (const t of this.sorted()) this.pickWindow(t, byPid.get(t.pid));
    if (this.opts.tile === false) {
      // 옮기지 않을 때는 지금 창이 창 모드인지만 적는다(상태 조회용).
      for (const t of this.sorted()) {
        const win = byPid.get(t.pid)?.wins.find((w) => w.h === t.h);
        if (win && !win.min && win.cap !== t.wasWindowed) {
          t.wasWindowed = win.cap;
          this.changed();
        }
      }
      return;
    }
    // 창이 아니라 게임 프로세스를 센다. 시작 화면 창이 닫히고 게임 창이 뜨는 사이에는 창이 잠깐 없다.
    const count = this.tracked.size;
    const active = count >= this.minGames();
    if (active !== this.active) {
      this.active = active;
      this.log(active ? `게임 창 ${count}개, 네 칸으로 놓기 시작` : `게임 창 ${count}개, 놓기 쉼${count > 0 ? '(하나뿐인 창은 손대지 않음)' : ''}`);
    }
    for (const t of this.sorted()) this.observe(t, byPid.get(t.pid)?.wins.find((w) => w.h === t.h));
  }

  /**
   * pid 창의 클라이언트 영역을 ms 동안 size 로 둔다. 그 크기에 닿은 때부터 시간을 세고, 끝나면 칸으로 되돌린다.
   * 옮기기는 다음 관찰에서 한다. 사람이 옮긴 창과 어느 모니터에도 안 들어가는 크기는 거절한다.
   */
  holdSize(pid: number, size: Size, ms: number): HoldResult {
    const found = this.sizable(pid);
    if ('error' in found) return { ok: false, error: found.error };
    const t = found.t;
    if (t.slot < 0) {
      const s = this.freeSlot();
      if (s >= 0) t.slot = s;
    }
    if (!this.holdRect(t, size)) {
      const most = this.areas.map((a) => `${a.r - a.l}x${a.b - a.t - (t.frame ?? WINDOW_FRAME).top}`);
      return { ok: false, error: `${size.width}x${size.height} 창은 어느 모니터에도 안 들어간다. 모니터마다 들어가는 최대 크기: ${most.join(', ')}` };
    }
    const now = this.now();
    t.hold = { ...size, ms, until: now + SETTLE_BUSY_MS + ms, reached: false, before: t.hold ? t.hold.before : t.frame ? t.lastRect : null };
    this.freshStart(t);
    this.log(`크기 요청: ${t.label} ${size.width}x${size.height}, ${Math.round(ms / 1000)}초 동안`);
    this.changed();
    return { ok: true };
  }

  /** 정한 크기로 두기를 지금 끝낸다. 다음 관찰에서 칸으로 되돌린다. */
  releaseSize(pid: number): HoldResult {
    const found = this.sizable(pid);
    if ('error' in found) return { ok: false, error: found.error };
    if (found.t.hold) this.endHold(found.t, '요청으로 끝냄');
    return { ok: true };
  }

  /** pid 창이 요청한 크기나 칸에 닿았는지. 보고 있는 창이 아니면 null. */
  held(pid: number): HeldWindow | null {
    const t = this.tracked.get(pid);
    if (!t) return null;
    const target = this.targetOf(t);
    return {
      pid,
      label: t.label,
      client: t.lastRect ? clientOf(t.lastRect, t.frame ?? WINDOW_FRAME) : null,
      settled: !t.settling && !t.back && (t.hold || this.active ? sameRect(t.lastRect, target) : true),
      busy: t.busy,
      manual: t.manual,
      hold: t.hold ? { width: t.hold.width, height: t.hold.height, until: t.hold.until } : null,
    };
  }

  private sizable(pid: number): { t: Tracked } | { error: string } {
    if (this.opts.tile === false) return { error: '창 4분할(windowTiler.enabled)이 꺼져 있어 크기를 정하지 못한다' };
    const t = this.tracked.get(pid);
    if (!t) {
      const ig = this.ignored.get(pid);
      return { error: ig ? `pid ${pid} 는 창 4분할이 보지 않는 게임이다(${ig.reason})` : `pid ${pid} 게임을 못 찾았다. arma_status 의 windowTiler 에 나온 pid 를 준다` };
    }
    if (t.manual) return { error: `${t.label} 창은 사람이 옮긴 창이라 크기를 바꾸지 않는다(${t.manualWhy ?? ''})` };
    return { t };
  }

  /** 쉬던 것과 기다리던 것을 지우고 다음 관찰에서 바로 맞추게 한다. */
  private freshStart(t: Tracked): void {
    t.settling = false;
    t.restUntil = 0;
    t.restMs = 0;
    t.applies = [];
    t.steadySince = null;
    t.back = null;
  }

  private endHold(t: Tracked, why: string): void {
    const hold = t.hold;
    if (!hold) return;
    t.hold = null;
    this.freshStart(t);
    // 게임이 하나뿐이라 칸에 놓지 않는 중이면 요청 전 자리로 되돌린다.
    if (!this.active) t.back = hold.before;
    this.log(`크기 요청 끝: ${t.label} ${hold.width}x${hold.height}, ${why}`);
    this.changed();
  }

  /** 창이나 타일 배정이 없는 게임도 포함한다. 식별 정보가 하나라도 부족하면 따로 조회한다. */
  processes(snap: AgentSnapshot): ArmaProcessInfo[] | null {
    const list: ArmaProcessInfo[] = [];
    for (const p of snap.procs) {
      const commandLine = this.cmds.get(`${p.pid}:${p.start}`);
      if (!p.start || !p.image || !commandLine) return null;
      list.push({ pid: p.pid, image: p.image, commandLine });
    }
    return list;
  }

  /** 지난 관찰에서 고른 대상 게임 창. onSnapshot 뒤에 부른다. */
  focusTargets(snap: AgentSnapshot): FocusTarget[] {
    const byPid = new Map(snap.procs.map((p) => [p.pid, p]));
    return this.sorted().map((t) => ({
      key: `${t.pid}:${t.start}`,
      pid: t.pid,
      label: t.label,
      win: byPid.get(t.pid)?.wins.find((w) => w.h === t.h),
      ...(t.external ? { external: true as const } : {}),
    }));
  }

  /** 지난 관찰에서 고른 대상 클라와 전용 서버. 직접 띄운 게임은 뺀다. onSnapshot 뒤에 부른다. */
  knownGames(): KnownGame[] {
    const servers = [...this.servers.values()].sort((a, b) => a.start - b.start || a.pid - b.pid);
    return [...this.sorted().filter((t) => !t.external), ...servers].map(({ pid, start, stack, label }) => ({
      pid,
      start,
      stack,
      label,
      server: this.servers.has(pid),
      cmd: this.cmds.get(`${pid}:${start}`) ?? null,
    }));
  }

  /** 그 스택에서 떠 있거나 방금 띄워 아직 관찰에 안 보인 게임들. */
  liveGames(stack: string): { pid: number; start: number; server: boolean }[] {
    const seen = this.knownGames().filter((g) => g.stack === stack);
    const pending = [...this.launched.values()].filter((c) => c.stack === stack && c.start === undefined && !seen.some((g) => g.pid === c.pid));
    return [
      ...seen.map(({ pid, start, server }) => ({ pid, start, server })),
      ...pending.map((c) => ({ pid: c.pid, start: c.spawnedAt, server: c.role === 'server' })),
    ];
  }

  /** 지난 관찰에서 고른 대상 클라와 전용 서버, 그 프로세스의 보이는 최상위 창 전부. 직접 띄운 게임은 뺀다. onSnapshot 뒤에 부른다. */
  dialogTargets(snap: AgentSnapshot): DialogTarget[] {
    const byPid = new Map(snap.procs.map((p) => [p.pid, p]));
    return this.knownGames().map((t) => ({
      key: `${t.pid}:${t.start}`,
      pid: t.pid,
      stack: t.stack,
      label: t.label,
      wins: byPid.get(t.pid)?.wins ?? [],
    }));
  }

  /** 지난 관찰에서 대상으로 본 클라나 전용 서버면 그 이름, 아니면 null. onSnapshot 뒤에 부른다. */
  labelOf(p: Pick<AgentProc, 'pid' | 'start'>): string | null {
    const t = this.tracked.get(p.pid) ?? this.servers.get(p.pid);
    return t && t.start === p.start ? t.label : null;
  }

  private sorted(): Tracked[] {
    return [...this.tracked.values()].sort((a, b) => a.start - b.start || a.pid - b.pid);
  }

  private changed(): void {
    this.opts.onChange?.();
  }

  private discover(snap: AgentSnapshot): void {
    const now = this.now();
    const alive = new Map(snap.procs.map((p) => [p.pid, p]));
    const reused = (start: number, p: AgentProc): boolean => start !== 0 && p.start !== 0 && start !== p.start;
    for (const [pid, t] of this.tracked) {
      const p = alive.get(pid);
      if (!p || reused(t.start, p)) {
        this.log(`닫힘: ${t.label} pid ${pid}${t.slot >= 0 ? `, 칸 ${t.slot + 1} 비움` : ''}`);
        this.tracked.delete(pid);
        this.changed();
      }
    }
    for (const [pid, ig] of this.ignored) {
      const p = alive.get(pid);
      if (!p || reused(ig.start, p)) this.ignored.delete(pid);
    }
    for (const [pid, s] of this.servers) {
      const p = alive.get(pid);
      if (!p || reused(s.start, p)) {
        this.log(`닫힘: ${s.label} pid ${pid}`);
        this.servers.delete(pid);
      }
    }
    for (const [pid, c] of this.launched) {
      const p = alive.get(pid);
      const gone = p ? !this.launchMatches(c, p) : now - c.spawnedAt > LAUNCH_FORGET_MS;
      if (gone) {
        this.launched.delete(pid);
        this.changed();
      }
    }
    const liveKeys = new Set(snap.procs.map((p) => `${p.pid}:${p.start}`));
    for (const k of this.cmds.keys()) if (!liveKeys.has(k)) this.cmds.delete(k);
    for (const k of this.cmdFailed) if (!liveKeys.has(k)) this.cmdFailed.delete(k);
    for (const k of this.saved.keys()) if (!liveKeys.has(k)) this.saved.delete(k);

    for (const p of snap.procs) {
      const key = `${p.pid}:${p.start}`;
      if (p.cmd !== undefined) this.cmds.set(key, p.cmd);
      if (p.cmdFail) this.cmdFailed.add(key);
      if (this.tracked.has(p.pid) || this.ignored.has(p.pid) || this.servers.has(p.pid)) continue;
      const verdict = this.classify(p, this.cmds.get(key), this.cmdFailed.has(key));
      if (verdict === null) continue;
      if ('reason' in verdict) {
        this.ignored.set(p.pid, { start: p.start, reason: verdict.reason });
        this.log(`무시: pid ${p.pid} ${verdict.reason}`);
        continue;
      }
      if (p.srv) {
        const s = { pid: p.pid, start: p.start, stack: verdict.stack, label: `${verdict.stack} 서버` };
        this.servers.set(p.pid, s);
        this.log(`발견: ${s.label} pid ${s.pid} (메시지 창만 본다)`);
        continue;
      }
      const t: Tracked = {
        pid: p.pid,
        start: p.start,
        stack: verdict.stack,
        label: verdict.label,
        h: null,
        slot: -1,
        manual: false,
        manualWhy: null,
        wasWindowed: false,
        hasApplied: false,
        applied: null,
        target: null,
        settling: false,
        settleUntil: 0,
        applies: [],
        restUntil: 0,
        restMs: 0,
        steadySince: null,
        missed: false,
        hold: null,
        back: null,
        busy: false,
        notedFull: false,
        notedNoSlot: false,
        lastRect: null,
        restored: false,
        aimed: null,
        frame: null,
        external: verdict.external === true,
        aspect: verdict.aspect ?? null,
      };
      this.restore(t);
      this.takePlannedSlot(t);
      this.tracked.set(p.pid, t);
      this.log(`발견: ${t.label} (${t.external ? '데몬 없이 띄운 시험 게임' : `스택 ${t.stack}`}) pid ${t.pid}`);
      this.changed();
    }
  }

  private launchMatches(c: LaunchedClient, p: AgentProc): boolean {
    if (c.start !== undefined) return p.start === c.start;
    return p.start === 0 || Math.abs(p.start - c.spawnedAt) <= LAUNCH_MATCH_MS;
  }

  /** 대상이면 스택과 이름, 아니면 이유, 아직 모르면 null. */
  private classify(
    p: AgentProc,
    cmd: string | undefined,
    cmdFailed: boolean,
  ): { stack: string; label: string; external?: true; aspect?: Size | null } | { reason: string } | null {
    const c = this.launched.get(p.pid);
    const launched = c && this.launchMatches(c, p) ? c : null;
    if (launched && launched.start === undefined && p.start !== 0) {
      launched.start = p.start;
      this.changed();
    }
    const profiles = cmd ? profilesArg(cmd) : null;
    let stack: string | null = null;
    if (launched) stack = launched.stack;
    else if (profiles && underRoot(profiles, this.opts.stacksRoot)) stack = stackOfProfiles(profiles, this.opts.stacksRoot);
    else if (cmd) stack = this.stackOfDaemonMarks(cmd);
    if (stack === null) {
      if (cmd === undefined && !cmdFailed) return null;
      if (cmd !== undefined && !p.srv && isExternalTestGame(cmd, this.opts.externalRoots ?? [])) {
        return { stack: EXTERNAL_STACK, label: nameArg(cmd) ?? `pid ${p.pid}`, external: true, aspect: sizeArgs(cmd) };
      }
      return { reason: '데몬이 띄운 스택 게임이 아님' };
    }
    if (!stackAllowed(stack, this.opts.stacks)) return { reason: `대상 밖 스택 ${stack}` };
    const label = launched?.label ?? (cmd ? nameArg(cmd) : null) ?? stack;
    return { stack, label };
  }

  /**
   * 이전 데몬이 띄운 default 클라 1 은 알림도 스택 -profiles 도 없다. -mod 에 stacks.root 아래 경로(테스트 애드온,
   * 오버레이)가 있으면 그 스택으로 본다. autotest cfg 이름은 다른 데몬도 같아 보지 않는다.
   */
  private stackOfDaemonMarks(cmd: string): string | null {
    for (const arg of splitCommandLine(cmd)) {
      const m = /^-mod=(.*)$/i.exec(arg);
      if (!m) continue;
      for (const entry of m[1]!.replace(/^"|"$/g, '').split(';')) {
        const dir = entry.trim();
        if (dir && path.isAbsolute(dir) && underRoot(dir, this.opts.stacksRoot)) return stackOfProfiles(dir, this.opts.stacksRoot);
      }
    }
    return null;
  }

  /** 칸 자리로 띄운 클라면 남겨 둔 칸을 준다. 그 사이 다른 창이 받았으면 칸 없이 두고, 놓을 때 빈 칸을 찾는다. */
  private takePlannedSlot(t: Tracked): void {
    const slot = this.launched.get(t.pid)?.slot;
    if (this.opts.tile === false || t.slot >= 0 || slot === undefined || slot < 0 || slot >= this.slotCount()) return;
    if ([...this.tracked.values()].some((o) => o.slot === slot)) return;
    t.slot = slot;
    this.log(`칸 배정(띄울 때 정함): ${t.label} -> 칸 ${slot + 1} ${slotName(slot)}`);
  }

  private restore(t: Tracked): void {
    const s = this.saved.get(`${t.pid}:${t.start}`);
    if (!s) return;
    this.saved.delete(`${t.pid}:${t.start}`);
    const taken = [...this.tracked.values()].some((o) => o.slot === s.slot);
    if (s.slot >= 0 && s.slot < this.slotCount() && !taken) t.slot = s.slot;
    t.manual = s.manual;
    t.manualWhy = s.manualWhy;
    t.wasWindowed = s.wasWindowed;
    t.hasApplied = s.hasApplied;
    t.applied = s.applied;
    t.aimed = s.aimed ?? null;
    t.missed = s.missed === true;
    t.restored = true;
    this.log(`이어받음: ${t.label}${t.slot >= 0 ? ` 칸 ${t.slot + 1}` : ' (칸 없음)'}${t.manual ? ' (사람이 옮긴 창)' : ''}`);
  }

  /** 프로세스의 보이는 최상위 창 중 게임 창을 고른다. 고른 창이 살아 있으면 그대로 둔다. 메시지 창은 고르지 않는다. */
  private pickWindow(t: Tracked, p: AgentProc | undefined): void {
    const wins = (p?.wins ?? []).filter((w) => w.dlg?.mb !== true);
    let best: AgentWindow | null = null;
    let bestArea = -1;
    for (const w of wins) {
      const area = Math.max(0, w.r[2] - w.r[0]) * Math.max(0, w.r[3] - w.r[1]) + (w.cls === GAME_CLASS ? 2 ** 40 : 0);
      if (area > bestArea) {
        bestArea = area;
        best = w;
      }
    }
    const cur = wins.find((w) => w.h === t.h) ?? null;
    let next = cur ? cur.h : best ? best.h : null;
    // 시작 화면 창에서 게임 창으로 넘어간다.
    if (cur && best && best.h !== cur.h && cur.cls !== GAME_CLASS && best.cls === GAME_CLASS) next = best.h;
    if (next !== t.h) {
      t.h = next;
      this.changed();
    }
  }

  private observe(t: Tracked, win: AgentWindow | undefined): void {
    const now = this.now();
    if (t.hold && now >= t.hold.until) this.endHold(t, t.hold.reached ? '시간이 다 됨' : '끝내 그 크기로 못 바꿈');
    if (!win || win.min) {
      // 창이 숨거나 작아져 확인을 못 끝낸 경우
      if (t.settling && now > t.settleUntil + SETTLE_GRACE_MS) t.settling = false;
      return;
    }
    const cur = rectOf(win.r);
    const prev = t.lastRect;
    t.lastRect = cur;
    if (cur.r - cur.l < MIN_W || cur.b - cur.t < MIN_H) return; // 시작 중의 작은 창
    if (!win.cap) {
      // 시작 화면(512x256)도 제목 표시줄이 없다. 어느 모니터의 작업 영역을 거의 덮을 때만 전체 화면으로 적는다.
      const covers = this.areas.some(
        (area) => cur.r - cur.l >= (area.r - area.l) * 0.9 && cur.b - cur.t >= (area.b - area.t) * 0.9,
      );
      if (!covers) return;
      if (!t.notedFull) {
        this.log(`전체 화면(테두리 없음)이라 못 옮김: ${t.label} ${showRect(cur)}. 창 모드(-window)로 뜨면 그때 맞춘다`);
        t.notedFull = true;
      }
      if (t.wasWindowed) {
        t.wasWindowed = false;
        this.changed();
      }
      return;
    }
    t.notedFull = false;
    const frame = measuredFrame(win);
    if (frame) t.frame = frame;
    // 게임이 시작 중이면 창 메시지를 늦게 처리한다.
    t.busy = win.rsp !== undefined && (win.rsp < 0 || win.rsp >= FAST_MS);
    const touched = win.hu !== undefined && win.hu >= 0 && win.hu < HUMAN_RECENT_MS;
    if (this.active) t.back = null;

    if (win.max) {
      this.markManual(t, '최대화');
      return;
    }
    if (win.mv) {
      // 아직 한 번도 놓지 않은 창을 혼자 있을 때 옮기는 것은 사람 마음이다. 둘 이상이 되면 그때 놓는다.
      if (this.active || t.hasApplied) this.markManual(t, '끌거나 크기를 바꾸는 중');
      return;
    }

    if (t.restored) {
      // 데몬이 꺼진 사이 바뀐 자리는 누가 옮겼는지 모른다. 끌어오지 않고 지금 자리를 맞춘 자리로 받는다.
      t.restored = false;
      if (t.hasApplied && !sameRect(cur, t.applied)) {
        this.log(`이어받은 창의 자리가 ${showRect(t.applied)} 에서 ${showRect(cur)} 로 바뀌어 있어 그대로 둔다: ${t.label}`);
        t.applied = cur;
        t.aimed = this.targetOf(t);
        this.changed();
      }
    }

    if (t.settling) {
      // 옮기기를 기다리는 사이 사람이 옮겼으면 기다림을 멈추고 손대지 않는다.
      if (touched && prev && !sameRect(cur, prev) && !sameRect(cur, t.target)) {
        this.markManual(t, `옮기기를 기다리는 사이 사람이 자리나 크기를 바꿈 ${showRect(prev)} -> ${showRect(cur)}`);
        return;
      }
      // 목표에 닿거나 시간이 다 될 때까지 기다린다.
      const reached = sameRect(cur, t.target);
      if (!reached && now < t.settleUntil) return;
      // 로딩 중인 게임은 옮기라는 요청을 큐에 두고 로딩이 풀린 뒤에 처리한다. 30초 넘게 걸리기도 한다.
      if (!reached && t.busy && now < t.settleUntil - SETTLE_MS + SETTLE_BUSY_MS) return;
      t.settling = false;
      if (reached) {
        this.arrived(t, cur);
        this.log(`맞춤: ${this.placeOf(t)} ${showRect(cur)}`);
        return;
      }
      t.applied = cur;
      t.hasApplied = true;
      t.missed = true;
      this.rest(t, `칸에 다 안 맞음: ${this.placeOf(t)} 목표 ${showRect(t.target)} 실제 ${showRect(cur)} (다른 프로그램이 옮겼거나 게임이 크기를 따로 정함)`);
      return;
    }

    // 기다림이 끝난 뒤에 데몬이 보낸 옮기기가 처리됐다. 다른 창을 누른 사람 입력과 겹쳐도 사람이 옮긴 것이 아니다.
    const inPlace = sameRect(cur, this.targetOf(t));
    if (t.wasWindowed && t.hasApplied && !t.manual && !sameRect(cur, t.applied) && inPlace) {
      this.arrived(t, cur);
      this.log(`맞춤(늦게 처리됨): ${this.placeOf(t)} ${showRect(cur)}`);
      return;
    }
    if (!inPlace) t.steadySince = null;
    else {
      if (t.steadySince === null) t.steadySince = now;
      if (t.restMs > 0 && now - t.steadySince >= STEADY_MS) {
        t.restMs = 0;
        t.applies = [];
      }
    }

    if (!this.active && !t.hold && !t.back) {
      // 창이 하나뿐이면 옮기지 않는다. 전에 놓았던 창을 사람이 옮기면 그 표시만 남긴다.
      if (t.hasApplied && !t.manual && !sameRect(cur, t.applied) && touched) {
        this.markManual(t, `사람이 자리나 크기를 바꿈 ${showRect(t.applied)} -> ${showRect(cur)}`);
      }
      return;
    }

    if (!t.wasWindowed) {
      // 처음 창 모드로 보임, 또는 전체 화면에서 창 모드로 바뀜. 사람이 옮겼던 표시는 지운다.
      const first = !t.hasApplied;
      t.wasWindowed = true;
      t.manual = false;
      t.manualWhy = null;
      this.changed();
      this.apply(t, cur, first ? '처음 보임' : '창 모드로 바뀜');
      return;
    }

    if (t.manual) return;
    // 놓을 자리가 바뀌었으면(모니터, 작업 표시줄, 크기 요청) 쉬지 않고 새 자리에 맞춘다.
    if (now < t.restUntil && sameRect(this.targetOf(t), t.aimed)) {
      if (touched && prev && !sameRect(cur, prev)) this.markManual(t, `쉬는 사이 사람이 자리나 크기를 바꿈 ${showRect(prev)} -> ${showRect(cur)}`);
      return;
    }
    if (this.usesSlot(t) && (t.slot < 0 || t.slot >= this.slotCount())) {
      this.apply(t, cur, t.slot < 0 ? '칸이 비어 다시 시도' : '모니터가 빠짐');
      return;
    }
    if (!t.hasApplied) {
      this.apply(t, cur, '맞춘 기록 없음');
      return;
    }
    if (sameRect(cur, t.applied)) {
      // 놓은 그대로인 창. 칸 사각형이 바뀌었으면(모니터, 작업 표시줄, 비율, 이전 데몬의 칸) 한 번 다시 맞춘다.
      const target = this.targetOf(t);
      const before = t.aimed ?? t.applied;
      if (t.missed) this.apply(t, cur, '쉰 뒤 다시 맞춤');
      else if (target && !sameRect(target, before)) this.apply(t, cur, `놓을 자리가 ${showRect(before)} 에서 ${showRect(target)} 로 바뀜`);
      else if (inPlace && t.hold && !t.hold.reached) this.arrived(t, cur);
      return;
    }

    // 자리나 크기가 달라졌다. 방금 사람이 이 창을 만졌으면 사람이, 아니면 게임이나 스크립트가 한 것으로 본다.
    if (touched) {
      this.markManual(t, `사람이 자리나 크기를 바꿈 ${showRect(t.applied)} -> ${showRect(cur)}`);
      return;
    }
    this.apply(t, cur, `게임이나 스크립트가 자리나 크기를 ${showRect(t.applied)} -> ${showRect(cur)} 로 바꿈`);
  }

  /** 창이 목표 자리에 닿았다. */
  private arrived(t: Tracked, cur: Rect): void {
    t.applied = cur;
    t.aimed = cur;
    t.hasApplied = true;
    t.missed = false;
    t.restUntil = 0;
    t.back = null;
    if (t.hold && !t.hold.reached) {
      t.hold.reached = true;
      t.hold.until = this.now() + t.hold.ms;
    }
    this.changed();
  }

  /** 다시 맞추기를 쉰다. 되풀이될수록 오래 쉰다. */
  private rest(t: Tracked, why: string): void {
    t.restMs = t.restMs > 0 ? Math.min(t.restMs * 2, REST_MAX_MS) : REST_MIN_MS;
    t.restUntil = this.now() + t.restMs;
    t.applies = [];
    this.changed();
    this.log(`${why}. ${t.restMs / 1000}초 뒤 다시 맞춘다`);
  }

  /** 칸에 놓을 창인가. 정한 크기로 두거나 요청 전 자리로 되돌릴 창은 칸이 없어도 옮긴다. */
  private usesSlot(t: Tracked): boolean {
    return !t.hold && !t.back;
  }

  /** 로그에 쓰는 창 이름과 자리. */
  private placeOf(t: Tracked): string {
    if (t.hold) return `${t.label} ${t.hold.width}x${t.hold.height} 요청`;
    return t.slot >= 0 ? `${t.label} 칸 ${t.slot + 1}` : t.label;
  }

  private slotCount(): number {
    return this.areas.length * TILE_SLOTS;
  }

  /** 놓기를 시작하는 게임 수. */
  private minGames(): number {
    return this.opts.single === true ? 1 : 2;
  }

  /** 띄웠지만 아직 관찰에 안 나온 클라. */
  private pendingClients(): LaunchedClient[] {
    return [...this.launched.values()].filter(
      (c) => c.role !== 'server' && !this.tracked.has(c.pid) && !this.ignored.has(c.pid) && stackAllowed(c.stack, this.opts.stacks),
    );
  }

  /**
   * 지금 stack 의 창 모드 클라 count 개를 띄우면 받을 칸. 런처가 크기를 Arma3.cfg 에, 자리를 -posX, -posY 에 적어
   * 게임이 처음부터 제 칸에 뜨게 한다. 게임은 시작 중에 바뀐 창 크기를 렌더 해상도에 반영하지 않고, 옮기기도 로딩이 풀린 뒤에 처리한다.
   * 놓지 않을 실행이면 null 이고, 칸이 모자라 칸 없이 둘 클라는 null 항목이다.
   * 같은 스택의 떠 있는 창은 이번 실행이 끄거나 바꾸므로 세지 않는다.
   */
  plannedTiles(stack: string, count: number): (Required<TilePlan> | null)[] | null {
    if (this.opts.tile === false || count < 1 || this.areas.length === 0) return null;
    if (!stackAllowed(stack, this.opts.stacks)) return null;
    const others = [...this.tracked.values()].filter((t) => t.stack !== stack);
    const pending = this.pendingClients().filter((c) => c.stack !== stack);
    if (others.length + pending.length + count < this.minGames()) return null;
    const taken = new Set([...others.map((t) => t.slot), ...pending.map((c) => c.slot ?? -1)].filter((s) => s >= 0));
    // 칸 없는 앞 창(혼자라 아직 안 놓은 창)이 먼저 빈 칸을 받는다. 전체 화면 창은 칸을 받지 않는다.
    let skip =
      others.filter((t) => t.slot < 0 && !t.notedFull).length + pending.filter((c) => c.slot === undefined).length;
    const frame = others.find((t) => t.frame)?.frame ?? WINDOW_FRAME;
    const aspect = this.opts.aspect ?? DEFAULT_ASPECT;
    const plans: (Required<TilePlan> | null)[] = [];
    for (let slot = 0; slot < this.slotCount() && plans.length < count; slot++) {
      if (taken.has(slot)) continue;
      if (skip > 0) {
        skip--;
        continue;
      }
      const area = this.areas[Math.floor(slot / TILE_SLOTS)]!;
      const outer = tileWindowRect(area, slot % TILE_SLOTS, frame, aspect);
      plans.push({ ...tileClient(area, frame, aspect), slot, position: { x: outer.l + frame.left, y: outer.t + frame.top } });
    }
    while (plans.length < count) plans.push(null);
    return plans;
  }

  /** 정한 크기의 바깥 창 사각형. 제 칸이 있는 모니터에서 그 칸 쪽 모서리에 붙이고, 안 들어가면 다음 모니터에 놓는다. */
  private holdRect(t: Tracked, size: Size): Rect | null {
    const frame = t.frame ?? WINDOW_FRAME;
    const placed = t.slot >= 0 && t.slot < this.slotCount();
    const own = placed ? Math.floor(t.slot / TILE_SLOTS) : 0;
    const order = [own, ...this.areas.keys()].filter((v, i, all) => all.indexOf(v) === i && v < this.areas.length);
    for (const i of order) {
      const r = cornerWindowRect(this.areas[i]!, placed && i === own ? t.slot % TILE_SLOTS : 0, frame, size);
      if (r) return r;
    }
    return null;
  }

  /** 창 t 를 놓을 바깥 창 사각형. 정한 크기, 되돌아갈 자리, 칸 순서로 본다. 놓을 곳이 없으면 null. */
  private targetOf(t: Tracked): Rect | null {
    if (t.hold) return this.holdRect(t, t.hold);
    if (t.back) return t.back;
    if (t.slot < 0 || t.slot >= this.slotCount()) return null;
    const area = this.areas[Math.floor(t.slot / TILE_SLOTS)]!;
    return tileWindowRect(area, t.slot % TILE_SLOTS, t.frame ?? WINDOW_FRAME, t.aspect ?? this.opts.aspect ?? DEFAULT_ASPECT);
  }

  private freeSlot(): number {
    const taken = new Set([...[...this.tracked.values()].map((t) => t.slot), ...this.pendingClients().map((c) => c.slot ?? -1)]);
    for (let i = 0; i < this.slotCount(); i++) if (!taken.has(i)) return i;
    return -1;
  }

  private markManual(t: Tracked, why: string): void {
    // 창 모드인 것을 본 뒤에만 부른다. 조작이 끝나도 사람이 한 표시를 지우지 않는다.
    if (!t.wasWindowed) {
      t.wasWindowed = true;
      this.changed();
    }
    if (t.slot < 0) {
      const s = this.freeSlot();
      if (s >= 0) {
        t.slot = s;
        this.log(`칸 배정(옮기지 않음): ${t.label} -> 칸 ${s + 1}`);
        this.changed();
      }
    }
    if (t.manual) return;
    if (t.hold) this.log(`크기 요청 끝: ${t.label} ${t.hold.width}x${t.hold.height}, 사람이 창을 만짐`);
    t.hold = null;
    t.back = null;
    t.restUntil = 0;
    t.missed = false;
    t.manual = true;
    t.manualWhy = why;
    t.settling = false;
    this.changed();
    this.log(`손대지 않음: ${t.label}${t.slot >= 0 ? ` 칸 ${t.slot + 1}` : ''}, ${why}`);
  }

  private apply(t: Tracked, cur: Rect, why: string): void {
    if (this.areas.length === 0 || t.h === null) return;
    if (this.usesSlot(t) && t.slot >= this.slotCount()) {
      this.log(`모니터가 빠져 칸 ${t.slot + 1} 이 없어짐: ${t.label}, 빈 칸을 다시 찾는다`);
      t.slot = -1;
      this.changed();
    }
    if (this.usesSlot(t) && t.slot < 0) {
      const s = this.freeSlot();
      if (s < 0) {
        if (!t.notedNoSlot) {
          this.log(`칸이 없음(창 ${this.slotCount()}개 초과): ${t.label} 는 두고 본다`);
          t.notedNoSlot = true;
        }
        return;
      }
      t.slot = s;
      t.notedNoSlot = false;
      this.changed();
      this.log(`칸 배정: ${t.label} (스택 ${t.stack}) -> 칸 ${s + 1} ${slotName(s)}`);
    }
    const now = this.now();
    t.applies = t.applies.filter((at) => now - at <= REAPPLY_WINDOW_MS);
    // 쉰 뒤에는 한 번만 맞춰 본다. 또 밀려나면 옮기는 쪽이 아직 돌고 있는 것이다.
    if (t.applies.length >= (t.restMs > 0 ? 1 : REAPPLY_LIMIT)) {
      this.rest(t, `밀려남: ${this.placeOf(t)} 창을 게임이나 스크립트가 자꾸 옮겨 쉰다. 지금 ${showRect(cur)}`);
      return;
    }
    const target = this.targetOf(t);
    if (!target) {
      if (t.hold) this.endHold(t, '들어갈 모니터가 없어짐');
      return;
    }
    t.target = target;
    t.aimed = target;
    if (sameRect(cur, target)) {
      this.arrived(t, cur);
      return;
    }
    this.log(`옮김(${why}): ${this.placeOf(t)} ${showRect(cur)} -> ${showRect(target)}`);
    this.opts.move({ hwnd: t.h, pid: t.pid, x: target.l, y: target.t, width: target.r - target.l, height: target.b - target.t });
    t.applies.push(now);
    t.settling = true;
    t.settleUntil = now + SETTLE_MS;
    this.changed();
  }
}
