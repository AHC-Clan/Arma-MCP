// processScope.ts — 한 스택의 Arma 프로세스만 보는 조회와 종료.
//
// MpLauncher.killMp 와 실행 가드는 이미지 이름으로 묻는 MpProcFns 를 쓴다. 여기서는 같은
// 모양을 유지하되 "그 이미지 중 이 스택의 프로세스" 로 좁힌다. 그래서 killMp 의 대기와
// 잠금 해제 로직은 그대로 두고, default 스택의 종료가 다른 스택의 게임을 죽이지 않는다.

import path from 'node:path';
import { CLIENT_IMAGE_CANDIDATES, watchedClients } from '../armaImages.js';
import type { Config } from '../config.js';
import { resolveServerImage, resolveServerProfilesDir } from '../config.js';
import {
  CLIENT_IMAGE,
  SERVER_IMAGE_CANDIDATES,
  findRunningServerImage,
  invalidateProcCache,
  isProcRunningAsync,
  killProcAsync,
  waitPathsWritable,
  waitProcGone,
} from '../procs.js';
import type { MpProcFns } from '../launch/mpLauncher.js';
import { isStrictlyInside } from './fsSafe.js';
import {
  clientIndexOf,
  killPids,
  listArmaProcesses,
  pidAlive,
  profilesArg,
  stackOfProfiles,
  type ArmaProcessInfo,
  type ProcessLister,
} from './processIndex.js';

export interface StackProcess {
  pid: number;
  image: string;
  role: 'client' | 'server';
  /** 클라 순번(1부터). 서버는 0. */
  index: number;
  profiles: string | null;
}

export interface ScopedProcs extends MpProcFns {
  /** 이 스택의 Arma 프로세스. 조회에 실패하면 null. */
  list(force?: boolean): Promise<StackProcess[] | null>;
}

export interface ForeignGames {
  /** 이 폴더들 아래의 -profiles 로 뜬 게임. 시험 게임이 놓이는 임시 폴더도 든다. */
  roots: readonly string[];
  pids: readonly number[];
  /** 이 데몬이 띄웠다고 적은 게임. 프로필이 위 폴더에 있어도 제 것이다. */
  own: readonly number[];
}

export interface ScopedProcsOptions {
  cfg: Config;
  stackId: string;
  stacksRoot: string;
  /** 다른 스택이 게임을 돌리는 중인지. 조회 실패 때 이미지 이름 종료로 물러설지 정한다. */
  othersActive?: () => boolean;
  /**
   * 다른 데몬이나 다른 자리의 게임. default 스택은 어느 스택의 것도 아닌 게임을 모두 제 것으로 치므로 이것을 뺀다.
   * 안 빼면 default 스택의 종료가 다른 데몬의 시험 게임까지 끈다.
   */
  foreign?: () => Promise<ForeignGames>;
  lister?: ProcessLister;
  killer?: typeof killPids;
  alive?: (pid: number) => boolean;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

export function watchedImages(cfg: Config): string[] {
  return [...watchedClients(cfg.arma.exePath), resolveServerImage(cfg), ...SERVER_IMAGE_CANDIDATES];
}

// 한 번 읽은 목록을 모든 스택이 분류한다. 긴 -mod 인자까지 스택마다 다시 파싱하지 않는다.
const parsedProfiles = new WeakMap<ArmaProcessInfo, { line: string; profiles: string | null }>();

export function classify(
  info: ArmaProcessInfo,
  stacksRoot: string,
): { stack: string; process: StackProcess } {
  let parsed = parsedProfiles.get(info);
  if (!parsed || parsed.line !== info.commandLine) {
    parsed = { line: info.commandLine, profiles: profilesArg(info.commandLine) };
    parsedProfiles.set(info, parsed);
  }
  const { profiles } = parsed;
  const role: StackProcess['role'] =
    CLIENT_IMAGE_CANDIDATES.includes(info.image.toLowerCase()) ? 'client' : 'server';
  return {
    stack: stackOfProfiles(profiles, stacksRoot),
    process: {
      pid: info.pid,
      image: info.image,
      role,
      index: role === 'client' ? clientIndexOf(profiles) : 0,
      profiles,
    },
  };
}

/**
 * 스택 범위 MpProcFns. 이미지 이름을 받는 자리는 "그 이미지 중 이 스택 것" 으로 읽는다.
 * 조회에 실패하면 default 스택만, 그리고 다른 스택이 조용할 때만 이미지 이름 방식으로 물러선다.
 */
export function createScopedProcs(opts: ScopedProcsOptions): ScopedProcs {
  const lister = opts.lister ?? ((images) => listArmaProcesses(images));
  const forcedLister = opts.lister ?? ((images) => listArmaProcesses(images, true));
  const killer = opts.killer ?? killPids;
  const alive = opts.alive ?? pidAlive;
  const isDefault = opts.stackId === 'default';
  const images = (): string[] => watchedImages(opts.cfg);
  const canFallBack = (): boolean => isDefault && !(opts.othersActive?.() ?? false);

  /** strict 면 누구의 게임인지 확인하지 못했을 때 던진다. 끌 때 쓴다. 볼 때는 모두 보인다. */
  const list = async (force = false, strict = false): Promise<StackProcess[] | null> => {
    const raw = await (force ? forcedLister : lister)(images());
    if (raw === null) return null;
    const mine = raw
      .map((info) => classify(info, opts.stacksRoot))
      .filter((c) => c.stack === opts.stackId)
      .map((c) => c.process);
    if (!isDefault || !opts.foreign || mine.length === 0) return mine;
    let foreign: ForeignGames;
    try {
      foreign = await opts.foreign();
    } catch (error) {
      if (strict) throw error;
      return mine;
    }
    // 프로필이 임시 폴더에 있는 게임은 다른 데몬이나 스크립트가 띄운 시험이다. 줄에 등록하지 않는 이전 버전 데몬의 것도 여기서 걸린다.
    const serverDir = resolveServerProfilesDir(opts.cfg);
    const inside = (dir: string, root: string): boolean => isStrictlyInside(dir, root) || isStrictlyInside(path.join(dir, 'x'), root);
    return mine.filter((p) => {
      if (foreign.own.includes(p.pid)) return true;
      if (foreign.pids.includes(p.pid)) return false;
      const dir = p.profiles;
      if (!dir || inside(dir, opts.stacksRoot) || inside(dir, serverDir)) return true;
      return !foreign.roots.some((root) => inside(dir, root));
    });
  };

  const ofImage = (procs: StackProcess[], image: string): StackProcess[] =>
    procs.filter((p) => p.image.toLowerCase() === image.toLowerCase() ||
      (!isDefault && image === CLIENT_IMAGE && p.role === 'client'));

  const isRunning: MpProcFns['isProcRunningAsync'] = async (image, force = false) => {
    const procs = await list(force);
    if (procs === null) return canFallBack() ? isProcRunningAsync(image, force) : false;
    if (image === CLIENT_IMAGE) return procs.some(p => p.role === 'client');
    return ofImage(procs, image).length > 0;
  };

  const findServer: MpProcFns['findRunningServerImage'] = async (preferred = '', force = false) => {
    const procs = await list(force);
    if (procs === null) return canFallBack() ? findRunningServerImage(preferred, force) : null;
    const servers = procs.filter((p) => p.role === 'server');
    if (servers.length === 0) return null;
    const pref = servers.find((p) => p.image.toLowerCase() === preferred.toLowerCase());
    return (pref ?? servers[0]!).image;
  };

  const kill: MpProcFns['killProcAsync'] = async (image) => {
    // 죽이기 직전에 새로 읽는다. 그 사이 끝나고 pid 가 재사용된 프로세스를 잡지 않기 위해서다.
    let procs: StackProcess[] | null;
    try {
      procs = await list(true, true);
    } catch (error) {
      return { killed: false, detail: `다른 데몬의 게임인지 확인하지 못해 ${image} 를 끄지 않음: ${(error as Error).message}` };
    }
    if (procs === null) {
      if (canFallBack()) return killProcAsync(image);
      return { killed: false, detail: `프로세스 목록을 읽지 못해 ${image} 를 끄지 않음` };
    }
    const targets = ofImage(procs, image);
    if (targets.length === 0) return { killed: false, detail: `${image} 미실행` };
    const res = await killer(targets.map((p) => p.pid));
    invalidateProcCache();
    return { killed: res.ok, detail: res.detail };
  };

  const waitGone: MpProcFns['waitProcGone'] = async (image, timeoutMs, pollMs = 150, signal) => {
    if (signal?.aborted) return false;
    const procs = await list(true);
    if (procs === null) {
      return canFallBack() ? waitProcGone(image, timeoutMs, pollMs, signal) : false;
    }
    const pids = ofImage(procs, image).map((p) => p.pid);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (pids.every((pid) => !alive(pid))) return true;
      if (signal?.aborted || Date.now() >= deadline) return false;
      await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())), signal);
    }
  };

  return {
    list: (force) => list(force),
    isProcRunningAsync: isRunning,
    findRunningServerImage: findServer,
    killProcAsync: kill,
    waitProcGone: waitGone,
    waitPathsWritable,
  };
}

/** 스택을 모르는 기존 이미지 방식. 테스트와 standalone 호출부가 쓴다. */
export function imageScopedProcs(): ScopedProcs {
  return {
    async list() {
      return null;
    },
    isProcRunningAsync,
    findRunningServerImage,
    killProcAsync,
    waitProcGone,
    waitPathsWritable,
  };
}
