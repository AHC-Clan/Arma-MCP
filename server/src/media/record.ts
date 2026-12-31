// record.ts: 게임 창 하나를 녹화한다. 앞에 있지 않아도 되고, 다른 창에 가려도 그 게임만 찍힌다.
//
// ffmpeg 의 gfxcapture(Windows Graphics Capture)로 창 핸들을 찍는다. 게임이 새로 그린 장만 오므로
// 프레임이 낮으면 장 사이가 벌어진 채 남는다. 그래서 장마다의 시각을 그대로 두는 VFR 로 쓴다.

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import { promisify } from 'node:util';
import { gameWindowHandle } from '../tiler/tilerService.js';
import { run, type Ffmpeg } from './ffmpeg.js';

const execFileAsync = promisify(execFile);
const START_TIMEOUT_MS = 8000;
const STOP_TIMEOUT_MS = 10_000;

export interface Recording {
  /** 첫 장의 시각(epoch ms). 게임이 적은 값과 맞출 때 쓴다. 수십 ms 어긋날 수 있다. */
  startedAt: number;
  /** ffmpeg 가 끝났다. 창이 닫히면 멈추라고 하지 않아도 끝난다. */
  ended: Promise<void>;
  /** 멈추고 mp4 로 옮긴다. 결과 파일의 경로를 돌려준다. */
  stop(): Promise<string>;
}

/** pid 의 게임 창 핸들. 창 헬퍼가 알면 그 값을 쓰고, 모르면 Windows 에 묻는다. */
export async function windowHandle(pid: number): Promise<number> {
  const known = gameWindowHandle(pid);
  if (known) return known;
  const { stdout } = await execFileAsync(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${Math.trunc(pid)}).MainWindowHandle.ToInt64()`],
    { windowsHide: true, encoding: 'utf8', timeout: 8000 },
  );
  const h = Number(stdout.trim());
  if (!Number.isFinite(h) || h <= 0) throw new Error(`pid ${pid} 의 게임 창을 찾지 못했다`);
  return h;
}

export interface RecordOptions {
  pid: number;
  out: string;
  fps?: number;
  /** 찍을 창. 없으면 pid 의 게임 창이다. */
  hwnd?: number;
  /** 영상 크기. 창 크기와 상관없이 이 크기로 찍고 커서는 뺀다. 여러 창을 한 영상으로 붙일 때 쓴다. */
  size?: { width: number; height: number };
}

export async function startRecording(ff: Ffmpeg, opts: RecordOptions): Promise<Recording> {
  const hwnd = opts.hwnd ?? (await windowHandle(opts.pid));
  const fps = opts.fps ?? 60;
  const raw = `${opts.out}.part.mkv`;
  const sized = opts.size ? `:width=${opts.size.width}:height=${opts.size.height}:resize_mode=scale_aspect` : '';
  const child = spawn(
    ff.ffmpeg,
    [
      '-y', '-v', 'error', '-stats_period', '0.1', '-progress', 'pipe:1',
      '-filter_complex',
      `gfxcapture=hwnd=${hwnd}:capture_cursor=${opts.size ? 0 : 1}:max_framerate=${fps}${sized},hwdownload,format=bgra,crop=trunc(iw/2)*2:trunc(ih/2)*2:0:0,format=yuv420p[v]`,
      '-map', '[v]', '-fps_mode', 'vfr', '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-crf', '16', '-threads', '4', raw,
    ],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let err = '';
  child.stderr.on('data', (c: Buffer) => {
    err = (err + c.toString('utf8')).slice(-1500);
  });
  const closed = new Promise<number | null>((resolve) => {
    child.on('close', resolve);
    child.on('error', () => resolve(null));
  });

  // 진행 줄마다 "지금 - 쓴 길이" 를 재고 가장 이른 값을 첫 장의 시각으로 본다.
  let startedAt = 0;
  let text = '';
  let frames = 0;
  const first = new Promise<void>((resolve) => {
    child.stdout.on('data', (c: Buffer) => {
      text += c.toString('latin1');
      for (let nl = text.indexOf('\n'); nl >= 0; nl = text.indexOf('\n')) {
        const line = text.slice(0, nl);
        text = text.slice(nl + 1);
        frames = Number(/^frame=\s*(\d+)/.exec(line)?.[1] ?? frames);
        // 시작 화면처럼 멈춘 그림은 장이 하나뿐이라 쓴 길이가 0 에 머문다. 장이 왔으면 시작한 것이다.
        const m = /^out_time_us=(\d+)/.exec(line);
        if (!m || frames === 0) continue;
        const at = Date.now() - Number(m[1]) / 1000;
        if (startedAt === 0 || at < startedAt) startedAt = at;
        resolve();
      }
    });
  });
  const failed = (why: string): Error => new Error(`녹화를 시작하지 못했다: ${why}${err ? ` (${err.trim().split(/\r?\n/).at(-1)})` : ''}`);
  const outcome = await Promise.race([
    first.then(() => 'ok' as const),
    closed.then(() => 'closed' as const),
    new Promise<'late'>((resolve) => setTimeout(() => resolve('late'), START_TIMEOUT_MS)),
  ]);
  if (outcome !== 'ok') {
    child.kill();
    await fsp.unlink(raw).catch(() => {});
    throw failed(outcome === 'late' ? '창에서 그림이 오지 않는다. 최소화됐는지 본다' : 'ffmpeg 가 끝났다');
  }

  let stopping: Promise<string> | null = null;
  return {
    get startedAt() {
      return Math.round(startedAt);
    },
    ended: closed.then(() => {}),
    stop: () =>
      (stopping ??= (async () => {
        await finish(child, closed);
        try {
          await run(ff.ffmpeg, ['-y', '-v', 'error', '-i', raw, '-c', 'copy', '-movflags', '+faststart', opts.out]);
        } finally {
          await fsp.unlink(raw).catch(() => {});
        }
        return opts.out;
      })()),
  };
}

/** q 를 보내 파일을 온전히 닫게 하고, 안 끝나면 끊는다. mkv 는 끊겨도 읽힌다. */
async function finish(child: ChildProcess, closed: Promise<number | null>): Promise<void> {
  try {
    child.stdin?.write('q');
    child.stdin?.end();
  } catch {
    /* 이미 끝났다 */
  }
  const timer = setTimeout(() => child.kill(), STOP_TIMEOUT_MS);
  await closed;
  clearTimeout(timer);
}
