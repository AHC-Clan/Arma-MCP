// types.ts: 시험 자리 관제가 쓰는 모양. 상태 파일에 그대로 적힌다.

/** 급한 정도. urgent 는 사람이 게임하는 중에도 띄운다. */
export type SlotPriority = 'urgent' | 'high' | 'normal' | 'low';
export const SLOT_PRIORITIES: readonly SlotPriority[] = ['urgent', 'high', 'normal', 'low'];

/** pid 와 시작 시각(epoch ms). pid 는 다시 쓰이므로 늘 둘을 함께 견준다. */
export interface ProcessRef {
  pid: number;
  start: number;
}

/** 게임 하나가 쓰는 양. 메모리는 MB, cores 는 평균으로 쓴 CPU 코어 수다. */
export interface Usage {
  vram: number;
  ram: number;
  commit: number;
  cores: number;
}

export type GameRole = 'client' | 'server';

/** 한 번 읽은 Arma 프로세스. */
export interface SampledGame extends ProcessRef {
  image: string;
  role: GameRole;
  commandLine: string;
  ramMB: number;
  commitMB: number;
  /** 필요한 그래픽 메모리(Total Committed). 카운터를 못 읽었으면 0. */
  vramMB: number;
  /** 지금 그래픽카드에 올라 있는 양(Dedicated Usage). */
  vramNowMB: number;
  cpuMs: number;
}

/** 컴퓨터 상태를 한 번 읽은 것. */
export interface Sample {
  at: number;
  cpuCount: number;
  cpuPercent: number;
  ram: { totalMB: number; freeMB: number; commitTotalMB: number; commitFreeMB: number };
  /** 전용 메모리가 있는 그래픽카드. 카운터가 없거나 내장 그래픽뿐이면 null 이고 램으로만 정한다. */
  gpu: { name: string; totalMB: number; usedMB: number } | null;
  foregroundPid: number;
  /** 사람이 마지막으로 입력한 뒤 지난 시간. */
  inputIdleMs: number;
  games: SampledGame[];
  /** 물어본 pid 가운데 살아 있는 것. start 를 못 읽었으면 0. */
  alive: ProcessRef[];
}

/** 데몬이 띄운 프로세스. pid 는 다시 쓰이므로 띄운 때와 시작 시각이 맞아야 그 프로세스로 본다. */
export interface LaunchRecord {
  pid: number;
  role: GameRole;
  at: number;
}

/** 자리에 묶인 게임. */
export interface SlotGame extends ProcessRef {
  role: GameRole;
  /**
   * 이 자리의 것이 확실하다. 데몬이 띄웠다고 적은 pid 이고 스택 폴더의 프로필로 떴거나,
   * 직접 띄우는 자리에 헷갈릴 것 없이 묶였다. 이것만 관제가 끌 수 있다.
   */
  ours: boolean;
  peak: Usage;
  firstCpuMs: number;
}

/** 자리를 청한 데몬의 한도. 여러 데몬이 서로의 자리를 정해 주므로 자리마다 제 것을 들고 다닌다. */
export interface SlotLimits {
  /** 함께 띄울 게임과 서버 수의 최댓값. 0 이면 자원만 본다. */
  maxGames: number;
  /** 게임들이 바라는 그래픽 메모리의 합을 카드 용량의 몇 배까지 허락하나. 뒤에 있는 게임은 드라이버가 덜 올려 둔다. */
  vramOvercommit: number;
  /** 본게임을 하는 동안 제한을 적용한다. 이전 데몬은 이 값만 읽고 기다린다. */
  waitWhilePlaying: boolean;
  /** 본게임을 하는 동안 함께 띄울 시험 클라이언트 수. 0 이나 이전 데몬의 빈 값이면 새 시험을 미룬다. */
  maxClientsWhilePlaying?: number;
  /** 차례를 받고 띄우기까지 기다려 주는 시간. */
  claimMs: number;
  /** 말한 시간을 이만큼 넘기면 게임을 끈다. 없거나 null 이면 끄지 않는다. */
  overtimeMs?: number | null;
}

export interface SlotOwner extends ProcessRef {
  /** 데몬의 게임 파이프. 데몬이 다시 떠도 같아서 자리를 이어받는 표시로 쓴다. */
  pipe: string;
  stack: string;
  /** 스택 게임의 -profiles 가 놓이는 폴더들. 게임을 자리에 묶을 때 쓴다. */
  roots: string[];
  session: string;
}

/**
 * waiting: 차례를 기다린다. granted: 차례가 왔고 아직 안 띄웠다. starting: 띄우는 중이다.
 * running: 게임이 떠 있다. closing: 데몬이 거두는 중이다. ended: 끝났다.
 */
export type SlotState = 'waiting' | 'granted' | 'starting' | 'running' | 'closing' | 'ended';

export interface SlotTicket {
  id: string;
  who: string;
  title: string;
  clients: number;
  servers: number;
  minutes: number;
  priority: SlotPriority;
  /** 다른 일이 이 시험을 기다린다. */
  blocking: boolean;
  /** 다른 시험 없이 혼자 돈다. 성능을 잴 때 쓴다. */
  exclusive: boolean;
  /** 모드 폴더 이름들. 쓸 메모리를 어림할 때 쓴다. 아직 모르면 null 이고, 모드가 없으면 빈 배열이다. */
  mods: string[] | null;
  /** 데몬이 띄우는가, 부른 쪽이 직접 띄우는가. */
  launch: 'daemon' | 'external';
  owner: SlotOwner;
  state: SlotState;
  /** 사람이 정한 자리. */
  place: 'front' | 'back' | 'paused' | null;
  placedAt: number;
  createdAt: number;
  /** 기다린 시간을 세기 시작한 때. 차례를 놓치면 다시 센다. */
  waitingSince: number;
  /** 부른 쪽이 마지막으로 살아 있음을 보인 때. */
  polledAt: number;
  /** 이 때부터 맨 앞에서 자원이 나기를 기다렸다. 맨 앞이 아니면 0. */
  headSince: number;
  missed: number;
  grantedAt: number;
  startingAt: number;
  startedAt: number;
  /** 인게임까지 확인하지 못한 띄우기. 마지막 게임이 뜨고 잠시 지나면 다 뜬 것으로 본다. */
  settle: boolean;
  endedAt: number;
  endReason: string;
  /** 띄우면서 끌 게임의 pid. 같은 스택에 떠 있는 것이고, 자원과 사람이 하는 게임을 셀 때 뺀다. */
  kills: number[];
  /** 이 자리가 대신하는 같은 스택의 자리들. 띄우면서 그 게임이 모두 꺼진다. */
  replaces: string[];
  /** 앞 자리의 남은 시간 안에서 다시 띄우는 것이다. 새 자원을 안 쓰므로 줄의 맨 앞에 둔다. */
  swap: boolean;
  /** 앞 자리에서 이어받은 끝나는 때. 다시 띄운다고 시간을 새로 얻지 않게 한다. 없으면 0 이다. */
  until: number;
  limits: SlotLimits;
  /** 데몬이 이 자리로 띄운 프로세스. 띄우자마자 적는다. */
  launched: LaunchRecord[];
  /** 띄우기로 정한 때 어림한 쓸 양(이 자리 전체). */
  estimate: Usage;
  games: SlotGame[];
  /** 게임이 모두 사라진 것을 처음 본 때. 떠 있으면 0. */
  goneAt: number;
  /** 마지막으로 게임에 무엇을 시킨 때. */
  usedAt: number;
  /** 노는 게임이라고 알린 때. 안 알렸으면 0. */
  askedAt: number;
  /** 거두기 시작한 때와, 이제 취소할 수 없는지. */
  closingAt: number;
  killing: boolean;
  /** 이 때까지는 켠 채 고치는 중으로 보고 끄지 않는다. 미션 파일을 고치거나 arma_recompile 을 쓰면 늘어난다. */
  editingUntil: number;
  /** 직접 띄우는 자리에서, 말한 수보다 많은 게임이 후보로 보였다. 어느 것이 이 자리의 것인지 모르므로 끄지 않는다. */
  mixed: boolean;
  /** 직접 띄우는 쪽에 준 포트 묶음의 첫 포트. 안 줬으면 0 이다. */
  ports: number;
  /** 도는 미션의 폴더. 그 안의 파일이 바뀌는지 본다. 모르면 빈 글이다. */
  missionDir: string;
}

export interface LearnedUsage {
  mods: string[];
  client: (Usage & { runs: number }) | null;
  server: (Usage & { runs: number }) | null;
  at: number;
}

export interface SlotDaemon extends ProcessRef {
  pipe: string;
  stacksRoot: string;
  version: string;
  at: number;
}

/** 자리 없이 떠 있는 게임. test 는 직접 띄운 시험 게임, person 은 사람이 하는 게임, server 는 그 밖의 전용 서버다. */
export interface OtherGame extends ProcessRef {
  kind: 'test' | 'person' | 'server';
  role: GameRole;
  profiles: string;
  seenAt: number;
  /** 쓸 것으로 보는 양. 막 뜬 게임은 아직 덜 쓰므로 모드 묶음에서 어림한 값과 지금 값 가운데 큰 쪽이다. */
  usage: Usage;
}

export interface SlotStateFile {
  v: 1;
  rev: number;
  tickets: SlotTicket[];
  daemons: SlotDaemon[];
  learned: LearnedUsage[];
  sample: Sample | null;
  /** 자리 없이 떠 있는 게임. */
  others: OtherGame[];
  /** 자리 없이 띄운 것까지, 데몬들이 띄운 프로세스. 누구의 게임인지 가릴 때 쓴다. */
  launches: (LaunchRecord & { pipe: string })[];
  /** 사람이 하는 게임을 마지막으로 만진 때. */
  personAt: number;
  /** 이 때까지 새 게임을 띄우지 않는다. 키 입력 시험 중에 부른 쪽이 정한다. */
  quiet: { until: number; who: string; reason: string } | null;
  /** 모두 멈춤. 사람이 풀 때까지 새 게임을 하나도 띄우지 않는다. close 면 데몬들이 저마다 띄운 시험 게임도 끈다. */
  hold: { at: number; who: string; reason: string; close?: boolean } | null;
}

export function emptyState(): SlotStateFile {
  return { v: 1, rev: 0, tickets: [], daemons: [], learned: [], sample: null, others: [], launches: [], personAt: 0, quiet: null, hold: null };
}

/** 자리 하나에 주는 포트 수. */
export const PORTS_EACH = 10;

export const ZERO_USAGE: Usage = { vram: 0, ram: 0, commit: 0, cores: 0 };

export function sameProcess(a: ProcessRef, b: ProcessRef): boolean {
  // 시작 시각을 읽는 방법이 둘이라 조금 다를 수 있다. pid 가 2초 안에 다시 쓰이는 일은 없다고 본다.
  return a.pid === b.pid && (a.start === 0 || b.start === 0 || Math.abs(a.start - b.start) < 2000);
}

/** 띄운 기록과 지금 보이는 프로세스가 같은 것인가. 띄운 바로 그때 시작했어야 한다. */
export function isLaunchOf(l: LaunchRecord, g: ProcessRef): boolean {
  return l.pid === g.pid && g.start > 0 && Math.abs(g.start - l.at) < 10_000;
}

/** 자리의 주인이 말한 끝나는 때. */
export function promisedEnd(t: SlotTicket): number {
  return t.until || (t.startedAt || t.startingAt) + t.minutes * 60_000;
}

/** 띄우는 호출이 끝났거나 다 떠서, 게임을 쥐고 있는 자리인가. */
export function hasGames(t: SlotTicket): boolean {
  return t.state === 'running' || t.state === 'closing' || (t.state === 'starting' && t.settle);
}

/** 이전 버전 데몬이 적은 자리에 없는 필드를 채운다. 여러 버전이 같은 파일을 쓴다. */
export function completeTicket(t: Partial<SlotTicket>): SlotTicket {
  const base = {
    mods: null,
    kills: [],
    replaces: [],
    swap: false,
    until: 0,
    limits: { maxGames: 0, vramOvercommit: 1.35, waitWhilePlaying: true, claimMs: 180_000 },
    launched: [],
    settle: false,
    games: [],
    closingAt: 0,
    killing: false,
    editingUntil: 0,
    missionDir: '',
    ports: 0,
    mixed: false,
    askedAt: 0,
    goneAt: 0,
    headSince: 0,
    missed: 0,
    place: null,
    placedAt: 0,
  };
  const out = { ...base, ...t } as SlotTicket;
  if (!Array.isArray(out.replaces)) out.replaces = out.replaces ? [out.replaces as unknown as string] : [];
  // 누가 띄웠는지 적은 기록이 없으면 끌 수 있는 게임으로 보지 않는다.
  if (!t.launched) out.games = out.games.map((g) => ({ ...g, ours: false }));
  out.launched = out.launched.map((l) => ({ ...l, at: l.at ?? (out.startingAt || out.grantedAt) }));
  return out;
}

export function isLive(t: SlotTicket): boolean {
  return t.state !== 'ended';
}
/** 자리를 쥐고 있는가. 띄웠거나 곧 띄운다. */
export function holdsSlot(t: SlotTicket): boolean {
  return t.state === 'granted' || t.state === 'starting' || t.state === 'running' || t.state === 'closing';
}
