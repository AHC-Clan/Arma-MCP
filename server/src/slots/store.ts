// store.ts: 시험 자리의 상태 파일. 이 컴퓨터의 모든 데몬이 함께 읽고 고친다.
//
// 고치는 쪽은 잠금을 쥔 채 읽고, 고치고, 통째로 바꿔 쓴다. 읽기만 하는 쪽은 잠그지 않는다.
// 파일이 깨졌으면 옆에 치워 두고 빈 상태로 시작한다. 떠 있는 게임은 프로세스 목록으로 다시 센다.
// 더 새로운 형식의 파일은 건드리지 않는다. 그때는 관제 없이 띄운다.

import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { log } from '../log.js';
import { acquireLock, lockNameFor } from './lock.js';
import { completeTicket, emptyState, type SlotStateFile } from './types.js';

const FILE = 'state.json';
export const LOCK_WAIT_MS = 5000;
/** 백신이나 색인이 파일을 잠깐 쥐면 바꿔 쓰기가 막힌다. */
const RENAME_TRIES = 12;

export class NewerStateError extends Error {
  constructor(v: unknown) {
    super(`시험 자리 파일이 더 새로운 형식이다(v${String(v)}). Arma-MCP 를 업데이트한다`);
    this.name = 'NewerStateError';
  }
}

export class SlotStore {
  readonly file: string;
  private lockName: string | null = null;
  /** 한 데몬 안의 고치기는 줄을 세워 잠금을 두고 스스로 다투지 않는다. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(readonly dir: string) {
    this.file = path.join(dir, FILE);
  }

  /** 잠그지 않고 읽는다. 파일이 없거나 깨졌으면 빈 상태다. */
  async read(): Promise<SlotStateFile> {
    return (await this.load()) ?? emptyState();
  }

  /** 마지막으로 바뀐 때(ms). 없으면 0. 기다리는 쪽이 파일을 통째로 읽기 전에 본다. */
  async changedAt(): Promise<number> {
    try {
      return (await fsp.stat(this.file)).mtimeMs;
    } catch {
      return 0;
    }
  }

  /**
   * 잠근 채 고친다. change 가 false 를 돌려주면 쓰지 않는다.
   * change 안에서 오래 걸리는 일을 하지 않는다. 다른 데몬이 모두 기다린다.
   */
  update<T>(change: (state: SlotStateFile) => { result: T; write?: boolean }, timeoutMs = LOCK_WAIT_MS): Promise<T> {
    const run = async (): Promise<T> => {
      await fsp.mkdir(this.dir, { recursive: true });
      // 정션이나 짧은 이름으로 같은 폴더를 가리키는 데몬과도 같은 잠금을 써야 한다.
      this.lockName ??= lockNameFor(await fsp.realpath(this.dir));
      const release = await acquireLock(this.lockName, timeoutMs);
      try {
        const state = (await this.load(true)) ?? emptyState();
        const { result, write } = change(state);
        if (write !== false) {
          state.rev += 1;
          await this.save(state);
        }
        return result;
      } finally {
        await release();
      }
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  private async load(quarantine = false): Promise<SlotStateFile | null> {
    let text: string;
    try {
      text = await fsp.readFile(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    const v = (parsed as { v?: unknown } | null)?.v;
    if (typeof v === 'number' && v > 1) throw new NewerStateError(v);
    if (v === 1 && Array.isArray((parsed as SlotStateFile).tickets)) {
      const state = { ...emptyState(), ...(parsed as SlotStateFile) };
      state.tickets = state.tickets.map(completeTicket);
      return state;
    }
    if (quarantine) {
      const aside = path.join(this.dir, `state.broken-${Date.now()}.json`);
      await fsp.rename(this.file, aside).catch(() => {});
      log.warn(`[slots] 시험 자리 파일이 깨져 ${aside} 로 치우고 새로 시작한다`);
    }
    return null;
  }

  private async save(state: SlotStateFile): Promise<void> {
    const tmp = `${this.file}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(state), 'utf8');
    for (let i = 1; ; i++) {
      try {
        await fsp.rename(tmp, this.file);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (i >= RENAME_TRIES || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) {
          await fsp.unlink(tmp).catch(() => {});
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 15 * i));
      }
    }
  }
}
