// follow.ts: 게임이 뜨기 전부터 찍고, 창이 바뀌어도 이어 찍어 파일 하나로 낸다.
//
// 게임은 시작 화면 창을 닫고 게임 창을 새로 연다. 창 하나만 찍는 녹화는 거기서 끝난다.
// 창마다 조각을 찍고 끝에 붙인다. 다음 창이 뜰 때까지 비는 동안은 앞 조각의 마지막 장이 멈춰 보인다.
// 그래서 영상의 시각이 실제 시각과 맞는다. 모든 조각을 같은 크기로 찍어 다시 압축하지 않고 붙인다.

import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { log } from '../log.js';
import { run, videoInfo, type Ffmpeg } from './ffmpeg.js';
import { startRecording, type Recording } from './record.js';

const LOOK_MS = 200;
/** 게임이 이만큼 안 보이면 꺼진 것으로 본다. */
const GONE_MS = 3000;

export interface FollowOptions {
  out: string;
  seconds: number;
  fps: number;
  width: number;
  height: number;
  /** 지금 찍을 창. 게임이 없으면 null, 떠 있는데 창이 아직 없으면 hwnd 가 0 이다. */
  find(): Promise<{ pid: number; hwnd: number } | null>;
  /** 녹화가 어떻게 끝나든 한 번 부른다. */
  onEnd?: () => Promise<void>;
}

export interface FollowPart {
  /** 영상에서 이 창이 시작하는 때(초). */
  at: number;
  seconds: number;
  hwnd: number;
}

export interface FollowResult {
  ok: boolean;
  file?: string;
  /** 첫 장의 시각(epoch ms). */
  startedAt?: number;
  seconds?: number;
  parts?: FollowPart[];
  endedBy: 'stop' | 'limit' | 'gameExit' | 'error';
  error?: string;
}

interface RawPart {
  file: string;
  startedAt: number;
  seconds: number;
  hwnd: number;
}

/** 조각을 붙이는 목록. 조각의 길이를 다음 조각의 시작까지로 적어 실제 시각을 지킨다. */
export function concatList(parts: readonly RawPart[]): string {
  const lines = parts.flatMap((p, i) => {
    const next = parts[i + 1];
    const file = `file '${p.file.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`;
    return next ? [file, `duration ${(Math.max(next.startedAt - p.startedAt, p.seconds * 1000) / 1000).toFixed(3)}`] : [file];
  });
  return ['ffconcat version 1.0', ...lines, ''].join('\n');
}

export class FollowRecorder {
  readonly result: Promise<FollowResult>;
  private parts: RawPart[] = [];
  private live: Recording | null = null;
  private stopped = false;
  private wake: () => void = () => {};
  private readonly begun = Date.now();

  constructor(
    private readonly ff: Ffmpeg,
    readonly opts: FollowOptions,
    private readonly start: typeof startRecording = startRecording,
  ) {
    this.result = this.follow().finally(async () => opts.onEnd?.().catch((e: Error) => log.warn(`[record] ${e.message}`)));
  }

  /** waiting 은 찍을 창을 기다리는 중이다. */
  status(): { state: 'waiting' | 'recording'; windows: number; limitInSec: number } {
    return {
      state: this.live ? 'recording' : 'waiting',
      windows: this.parts.length + (this.live ? 1 : 0),
      limitInSec: Math.max(0, Math.round((this.begun + this.opts.seconds * 1000 - Date.now()) / 1000)),
    };
  }

  stop(): Promise<FollowResult> {
    this.stopped = true;
    this.wake();
    return this.result;
  }

  private pause(ms: number, ended?: Promise<void>): Promise<void> {
    if (this.stopped) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      const done = (): void => {
        clearTimeout(timer);
        resolve();
      };
      this.wake = done;
      void ended?.then(done);
    });
  }

  private async follow(): Promise<FollowResult> {
    const deadline = this.begun + this.opts.seconds * 1000;
    let lastSeen = 0;
    let why = '';
    let endedBy: FollowResult['endedBy'] = 'limit';
    try {
      while (Date.now() < deadline && !this.stopped) {
        const game = await this.opts.find();
        if (game) lastSeen = Date.now();
        else if (lastSeen > 0 && Date.now() - lastSeen > GONE_MS) {
          endedBy = 'gameExit';
          break;
        }
        if (!game?.hwnd) {
          await this.pause(LOOK_MS);
          continue;
        }
        const file = `${this.opts.out}.${this.parts.length}.mp4`;
        try {
          const { fps, width, height } = this.opts;
          this.live = await this.start(this.ff, { pid: game.pid, hwnd: game.hwnd, out: file, fps, size: { width, height } });
        } catch (error) {
          // 시작 화면은 첫 장이 오기 전에 닫히기도 한다. 다음 창을 본다.
          why = (error as Error).message;
          log.info(`[record] 창 ${game.hwnd} 은 찍지 못했다: ${why}`);
          await this.pause(LOOK_MS);
          continue;
        }
        const rec = this.live;
        let over = false;
        const ended = rec.ended.then(() => {
          over = true;
        });
        while (!over && !this.stopped && Date.now() < deadline) {
          await this.pause(Math.min(LOOK_MS, Math.max(1, deadline - Date.now())), ended);
          const now = await this.opts.find();
          if (now) lastSeen = Date.now();
          if (now?.hwnd && now.hwnd !== game.hwnd) break;
        }
        const startedAt = rec.startedAt;
        this.live = null;
        await rec.stop();
        this.parts.push({ file, startedAt, seconds: (await videoInfo(this.ff, file)).seconds, hwnd: game.hwnd });
      }
      if (this.stopped) endedBy = 'stop';
      const first = this.parts[0];
      if (!first) return { ok: false, endedBy, error: why || '찍을 게임 창이 뜨지 않았다' };
      await this.join();
      const parts = this.parts.map((p) => ({ at: Math.round(p.startedAt - first.startedAt) / 1000, seconds: Math.round(p.seconds * 1000) / 1000, hwnd: p.hwnd }));
      return { ok: true, file: this.opts.out, startedAt: first.startedAt, seconds: (await videoInfo(this.ff, this.opts.out)).seconds, parts, endedBy };
    } catch (error) {
      await this.live?.stop().catch(() => {});
      this.live = null;
      // 붙이지 못해도 찍은 조각은 남긴다.
      const kept = this.parts.map((p) => p.file).join(', ');
      return { ok: false, endedBy: 'error', error: (error as Error).message + (kept ? `. 찍은 조각: ${kept}` : '') };
    }
  }

  private async join(): Promise<void> {
    const { out } = this.opts;
    if (this.parts.length === 1) {
      await fsp.rename(this.parts[0]!.file, out);
      return;
    }
    const list = `${out}.txt`;
    await fsp.writeFile(list, concatList(this.parts), 'utf8');
    await run(this.ff.ffmpeg, ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', out]);
    await Promise.all([list, ...this.parts.map((p) => p.file)].map((f) => fsp.rm(f, { force: true }).catch(() => {})));
  }
}

/** 스택과 클라마다 녹화 하나. 끝난 녹화의 결과는 다음 녹화를 시작할 때까지 남는다. */
export class Recordings {
  private readonly byKey = new Map<string, { rec: FollowRecorder; done: FollowResult | null }>();

  private static key(stack: string, client: number): string {
    return `${stack}:${client}`;
  }

  get(stack: string, client: number): { rec: FollowRecorder; done: FollowResult | null } | null {
    return this.byKey.get(Recordings.key(stack, client)) ?? null;
  }

  add(stack: string, client: number, rec: FollowRecorder): void {
    const entry: { rec: FollowRecorder; done: FollowResult | null } = { rec, done: null };
    this.byKey.set(Recordings.key(stack, client), entry);
    void rec.result.then((r) => {
      entry.done = r;
    });
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.byKey.values()].filter((e) => !e.done).map((e) => e.rec.stop()));
  }
}
