// stackRegistry.ts — 데몬이 아는 테스트 스택 목록.
//
// default 스택은 데몬과 함께 늘 있다. 다른 스택은 실행 계열 도구가 처음 부를 때 만들고,
// <stacks.root>\<id>\stack.json 에 포트를 적어 둔다. 데몬이 다시 뜨면 적어 둔 스택의
// 파이프를 다시 열어, 돌던 서버가 제 파이프로 다시 붙게 한다.
//
// stacks.max 는 함께 열어 둘 스택 수다. 폴더 수가 아니다. 다 찼을 때 새 스택이 필요하면
// 게임도 실행도 없는 스택 가운데 가장 오래 안 쓴 것의 파이프를 닫는다. 폴더와 포트는 남으므로
// 그 이름을 다시 부르면 그대로 열린다. 게임이 떠 있는 스택은 닫지 않는다.

import dgram from 'node:dgram';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import type { Config } from '../config.js';
import { resolveStacksRoot } from '../config.js';
import { log } from '../log.js';
import {
  DEFAULT_STACK_ID,
  namedStackContext,
  validateStackId,
  type StackContext,
} from './stackContext.js';
import { createStackBundle, type StackBundle, type StackBundleOptions } from './stackRuntime.js';
import { removeTreeNoFollow } from './fsSafe.js';
import { forgetFarOverlays } from './farOverlay.js';
import { listArmaProcesses } from './processIndex.js';
import { classify, watchedImages } from './processScope.js';

const STACK_FILE = 'stack.json';
/** 게임 포트, Steam 쿼리 포트, 그다음 포트까지 UDP 로 비어 있는지 본다. */
const PORT_PROBE_SPAN = 3;
const PORT_SEARCH_LIMIT = 64;

export interface StackRecord {
  v: 1;
  id: string;
  port: number;
  createdAt: number;
}

export type EnsureResult =
  | { ok: true; bundle: StackBundle; created: boolean }
  | { ok: false; error: string };

export interface StackRegistryOptions {
  /** 포트가 비어 있는지. 테스트에서 바꿔 끼운다. */
  probePort?: (port: number) => Promise<boolean>;
  /** 스택 번들 생성. 테스트에서 게임 파이프 없이 만들 때 쓴다. */
  createBundle?: (cfg: Config, ctx: StackContext, options: StackBundleOptions) => StackBundle;
  /** 게임이 떠 있는 스택의 이름들. 테스트에서 바꿔 끼운다. */
  liveStacks?: () => Promise<ReadonlySet<string>>;
}

export class StackRegistry {
  private readonly bundles = new Map<string, StackBundle>();
  /** 스택을 마지막으로 부른 때. */
  private readonly usedAt = new Map<string, number>();
  /** 호출이 쥐고 있는 스택. 자리를 기다리는 실행은 아직 lease 도 게임도 없다. */
  private readonly pins = new Map<string, number>();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly probePort: (port: number) => Promise<boolean>;
  private readonly liveStacks: () => Promise<ReadonlySet<string>>;
  private readonly createBundle: (
    cfg: Config,
    ctx: StackContext,
    options: StackBundleOptions,
  ) => StackBundle;

  constructor(
    private readonly cfg: Config,
    defaultBundle: StackBundle,
    options: StackRegistryOptions = {},
  ) {
    this.bundles.set(DEFAULT_STACK_ID, defaultBundle);
    this.probePort = options.probePort ?? udpPortsFree;
    this.createBundle = options.createBundle ?? createStackBundle;
    this.liveStacks = options.liveStacks ?? (options.createBundle ? async () => new Set() : () => runningStacks(cfg));
  }

  root(): string {
    return resolveStacksRoot(this.cfg);
  }

  get(id: string | undefined): StackBundle | undefined {
    const check = validateStackId(id);
    if (!check.ok) return undefined;
    const bundle = this.bundles.get(check.id);
    if (bundle) this.usedAt.set(check.id, Date.now());
    return bundle;
  }

  /** 호출이 쓰는 동안 이 스택을 쉬게 하지 않는다. 돌려준 함수를 끝날 때 부른다. */
  pin(id: string): () => void {
    this.pins.set(id, (this.pins.get(id) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.usedAt.set(id, Date.now());
      const left = (this.pins.get(id) ?? 1) - 1;
      if (left > 0) this.pins.set(id, left);
      else this.pins.delete(id);
    };
  }

  /** 지금 열려 있지는 않지만 폴더와 포트가 남은 스택인가. ensure 로 다시 열 수 있다. */
  async isSaved(rawId: string | undefined): Promise<boolean> {
    const check = validateStackId(rawId);
    if (!check.ok || check.id === DEFAULT_STACK_ID) return false;
    return (await readRecord(path.join(this.root(), check.id)))?.id === check.id;
  }

  /** 게임도 실행도 없는 스택 하나를 닫는다. 닫을 것이 없으면 false. */
  private async closeIdle(): Promise<boolean> {
    const named = [...this.bundles.values()]
      .filter((b) => !b.ctx.isDefault)
      .sort((a, b) => (this.usedAt.get(a.ctx.id) ?? 0) - (this.usedAt.get(b.ctx.id) ?? 0));
    for (const b of named) {
      if (this.pins.has(b.ctx.id) || b.gateway.isConnected() || b.operationCoordinator.snapshot()) continue;
      // 목록을 못 읽었으면 떠 있는 것으로 본다.
      const procs = await b.procs.list(true);
      if (procs === null || procs.length > 0 || this.pins.has(b.ctx.id) || b.operationCoordinator.snapshot()) continue;
      this.bundles.delete(b.ctx.id);
      await b.stop().catch(() => {});
      log.info(`[stack] ${b.ctx.id} 를 쉬게 함: 자리가 필요하고 게임이 없다. 다시 부르면 열린다`);
      return true;
    }
    return false;
  }

  /** 게임이 떠 있던 채로 다시 연 스택은 포트가 다른 스택과 겹칠 수 있다. 게임이 꺼진 뒤 부르면 닫고 새 포트로 연다. */
  private async closeIfPortShared(b: StackBundle): Promise<boolean> {
    if (b.ctx.isDefault || ![...this.bundles.values()].some((o) => o !== b && o.ctx.port === b.ctx.port)) return false;
    if (this.pins.has(b.ctx.id) || b.operationCoordinator.snapshot()) return false;
    const procs = await b.procs.list(true);
    if (procs === null || procs.length > 0) return false;
    this.bundles.delete(b.ctx.id);
    await b.stop().catch(() => {});
    log.info(`[stack] ${b.ctx.id} 의 포트 ${b.ctx.port} 가 다른 스택과 겹쳐 새로 연다`);
    return true;
  }

  /** default 가 먼저, 나머지는 이름순. */
  list(): StackBundle[] {
    const named = [...this.bundles.values()]
      .filter((b) => !b.ctx.isDefault)
      .sort((a, b) => a.ctx.id.localeCompare(b.ctx.id));
    return [this.bundles.get(DEFAULT_STACK_ID)!, ...named];
  }

  /** 있으면 돌려주고, 없으면 포트를 골라 만들고 파이프를 연다. 동시 호출은 줄을 세운다. */
  ensure(rawId: string | undefined): Promise<EnsureResult> {
    return this.serialize(() => this.ensureNow(rawId));
  }

  private async ensureNow(rawId: string | undefined): Promise<EnsureResult> {
    const check = validateStackId(rawId);
    if (!check.ok) return check;
    const existing = this.bundles.get(check.id);
    this.usedAt.set(check.id, Date.now());
    if (existing && !(await this.closeIfPortShared(existing))) return { ok: true, bundle: existing, created: false };

    const namedCount = this.bundles.size - 1;
    if (namedCount >= this.cfg.stacks.max && !(await this.closeIdle())) {
      return {
        ok: false,
        error:
          `스택 ${namedCount}개가 모두 게임을 돌리고 있다(stacks.max=${this.cfg.stacks.max}). ` +
          '하나가 끝난 뒤 다시 부르거나 stacks.max 를 늘린다',
      };
    }

    const saved = await readRecord(path.join(this.root(), check.id));
    const openPorts = new Set([...this.bundles.values()].map((b) => b.ctx.port));
    const keep = saved?.id === check.id && !openPorts.has(saved.port) && (await this.probePort(saved.port)) ? saved.port : null;
    const port = keep ?? (await this.pickPort());
    if (port === null) {
      return { ok: false, error: `비어 있는 게임 포트를 찾지 못했다(mp.port=${this.cfg.mp.port} 부터)` };
    }
    const ctx = namedStackContext(this.cfg, check.id, port);
    const bundle = this.createBundle(this.cfg, ctx, this.bundleOptions(ctx.id));
    try {
      await bundle.start({ requireOwnership: true });
    } catch (error) {
      await bundle.stop().catch(() => {});
      return { ok: false, error: `스택 ${check.id} 의 게임 파이프를 열지 못했다: ${(error as Error).message}` };
    }
    try {
      await writeRecord(ctx.root, { v: 1, id: check.id, port, createdAt: Date.now() });
    } catch (error) {
      await bundle.stop().catch(() => {});
      return { ok: false, error: `스택 폴더를 만들지 못했다(${ctx.root}): ${(error as Error).message}` };
    }
    this.bundles.set(check.id, bundle);
    log.info(`[stack] ${check.id} 생성: port=${port} pipe=${ctx.pipeName}`);
    return { ok: true, bundle, created: true };
  }

  /**
   * 적어 둔 스택을 다시 연다. 파이프가 잡혀 있으면 그 스택만 5초마다 다시 시도하는
   * degraded 상태로 둔다. 데몬 전체는 멈추지 않는다.
   */
  loadPersisted(): Promise<string[]> {
    return this.serialize(async () => {
      const loaded: string[] = [];
      let entries: string[] = [];
      try {
        entries = await fsp.readdir(this.root());
      } catch {
        return loaded;
      }
      // 게임이 떠 있는 스택은 상한과 상관없이 모두 연다. 안 열면 그 게임이 다시 붙을 데가 없다. 나머지는 최근에 쓴 것부터다.
      const live = await this.liveStacks();
      const recent = await Promise.all(entries.map(async (name) => ({ name, at: await lastWritten(path.join(this.root(), name)) })));
      recent.sort((a, b) => Number(live.has(b.name)) - Number(live.has(a.name)) || b.at - a.at || a.name.localeCompare(b.name));
      const resting: string[] = [];
      for (const { name, at } of recent) {
        if (name === DEFAULT_STACK_ID || this.bundles.has(name)) continue;
        if (this.bundles.size - 1 >= this.cfg.stacks.max && !live.has(name)) {
          resting.push(name);
          continue;
        }
        const record = await readRecord(path.join(this.root(), name));
        if (!record || record.id !== name || !validateStackId(name).ok) continue;
        if (!live.has(name) && [...this.bundles.values()].some((b) => b.ctx.port === record.port)) {
          // 포트가 모자라 다른 스택에 넘긴 적이 있다. 부르면 새 포트로 열린다.
          resting.push(name);
          continue;
        }
        const ctx = namedStackContext(this.cfg, name, record.port);
        const bundle = this.createBundle(this.cfg, ctx, this.bundleOptions(ctx.id));
        try {
          await bundle.start({ requireOwnership: false });
        } catch (error) {
          log.warn(`[stack] ${name} 파이프 열기 실패: ${(error as Error).message}`);
        }
        this.bundles.set(name, bundle);
        this.usedAt.set(name, at);
        loaded.push(name);
      }
      if (resting.length > 0) log.info(`[stack] 쉬는 스택(부르면 열림): ${resting.join(', ')}`);
      if (loaded.length > 0) log.info(`[stack] 저장된 스택 다시 열림: ${loaded.join(', ')}`);
      return loaded;
    });
  }

  /** 파이프를 닫고 스택 폴더를 지운다. default 는 지우지 않는다. */
  forget(rawId: string | undefined): Promise<{ ok: boolean; error?: string; removed?: string }> {
    return this.serialize(async () => {
      const check = validateStackId(rawId);
      if (!check.ok) return { ok: false, error: check.error };
      if (check.id === DEFAULT_STACK_ID) {
        return { ok: false, error: 'default 스택은 지울 수 없다' };
      }
      const bundle = this.bundles.get(check.id);
      const root = bundle?.ctx.root ?? path.join(this.root(), check.id);
      if (bundle) {
        this.bundles.delete(check.id);
        await bundle.stop().catch(() => {});
      }
      try {
        await forgetFarOverlays(root);
        await removeTreeNoFollow(root, this.root());
      } catch (error) {
        return { ok: false, error: `스택 폴더를 지우지 못했다(${root}): ${(error as Error).message}` };
      }
      log.info(`[stack] ${check.id} 삭제`);
      return { ok: true, removed: root };
    });
  }

  /**
   * id 가 아닌 스택이 게임을 돌리는 중인지. 게임 연결이 살아 있거나 실행 lease 를 쥐고 있으면 그렇다.
   * 프로세스 조회가 실패했을 때 default 스택이 이미지 이름 종료로 물러서도 되는지 가린다.
   */
  othersActive(id: string): boolean {
    for (const bundle of this.bundles.values()) {
      if (bundle.ctx.id === id) continue;
      if (bundle.gateway?.isConnected?.()) return true;
      if (bundle.operationCoordinator?.snapshot()) return true;
    }
    return false;
  }

  bundleOptions(id: string): StackBundleOptions {
    return { othersActive: () => this.othersActive(id) };
  }

  async stopAll(): Promise<void> {
    await Promise.all(
      [...this.bundles.values()].filter((b) => !b.ctx.isDefault).map((b) => b.stop().catch(() => {})),
    );
  }

  private async savedPorts(): Promise<number[]> {
    const names = await fsp.readdir(this.root()).catch(() => [] as string[]);
    const records = await Promise.all(names.map((name) => readRecord(path.join(this.root(), name))));
    return records.flatMap((r) => (r ? [r.port] : []));
  }

  private async pickPort(): Promise<number | null> {
    // 쉬는 스택의 포트도 비켜 간다. 같은 포트를 적은 스택 둘이 함께 열리면 서버가 부딪힌다.
    const open = [...this.bundles.values()].map((b) => b.ctx.port);
    const saved = await this.savedPorts();
    // 쉬는 스택이 많아 남는 포트가 없으면 쉬는 스택의 포트를 넘겨받는다. 그 스택은 다시 열릴 때 새 포트를 받는다.
    return (await this.findPort(new Set([...open, ...saved]))) ?? (await this.findPort(new Set(open)));
  }

  private async findPort(taken: ReadonlySet<number>): Promise<number | null> {
    const step = this.cfg.stacks.portStep;
    for (let k = 1; k <= PORT_SEARCH_LIMIT; k++) {
      const port = this.cfg.mp.port + step * k;
      if (port + PORT_PROBE_SPAN > 65535) break;
      if (taken.has(port)) continue;
      if (await this.probePort(port)) return port;
    }
    return null;
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => {});
    return next;
  }
}

/** 지금 게임이나 서버가 떠 있는 스택들. 목록을 못 읽으면 빈 집합이다. */
async function runningStacks(cfg: Config): Promise<ReadonlySet<string>> {
  const list = await listArmaProcesses(watchedImages(cfg), true).catch(() => null);
  return new Set((list ?? []).map((p) => classify(p, resolveStacksRoot(cfg)).stack));
}

/** 스택 폴더에 마지막으로 무엇이 생긴 때. RPT 가 새로 생기면 client 폴더의 시각이 바뀐다. */
async function lastWritten(root: string): Promise<number> {
  const times = await Promise.all(
    [root, path.join(root, 'client1'), path.join(root, 'server', 'profiles')].map(async (p) => {
      try {
        return (await fsp.stat(p)).mtimeMs;
      } catch {
        return 0;
      }
    }),
  );
  return Math.max(...times);
}

async function writeRecord(root: string, record: StackRecord): Promise<void> {
  await fsp.mkdir(root, { recursive: true });
  const file = path.join(root, STACK_FILE);
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await fsp.writeFile(tmp, JSON.stringify(record, null, 2) + '\n', 'utf8');
  await fsp.rename(tmp, file);
}

async function readRecord(root: string): Promise<StackRecord | null> {
  try {
    const parsed = JSON.parse(await fsp.readFile(path.join(root, STACK_FILE), 'utf8')) as Partial<StackRecord>;
    if (
      parsed.v !== 1 ||
      typeof parsed.id !== 'string' ||
      !Number.isInteger(parsed.port) ||
      (parsed.port ?? 0) <= 0 ||
      (parsed.port ?? 0) > 65535
    ) {
      return null;
    }
    return { v: 1, id: parsed.id, port: parsed.port!, createdAt: Number(parsed.createdAt) || 0 };
  } catch {
    return null;
  }
}

/** port 부터 span 개의 UDP 포트에 잠깐 바인드해 본다. */
export async function udpPortsFree(port: number, span = PORT_PROBE_SPAN): Promise<boolean> {
  for (let p = port; p < port + span; p++) {
    if (!(await bindOnce(p))) return false;
  }
  return true;
}

function bindOnce(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    sock.once('error', () => {
      sock.close();
      resolve(false);
    });
    sock.bind(port, '0.0.0.0', () => {
      sock.close(() => resolve(true));
    });
  });
}
