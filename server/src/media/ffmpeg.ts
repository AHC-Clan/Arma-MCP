// ffmpeg.ts: ffmpeg 찾기와 돌리기.
//
// 녹화와 그림판은 ffmpeg 를 쓴다. Arma-MCP 에 넣어 두지 않으므로 PC 에 깔린 것을 찾는다.
// 설정 media.ffmpegPath, PATH 순서로 본다. 없으면 무엇을 깔아야 하는지 말한다.

import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';

export const FFMPEG_MISSING =
  'ffmpeg 를 찾지 못했다. winget install Gyan.FFmpeg 로 깔고 데몬을 다시 띄우거나, 설정 media.ffmpegPath 에 ffmpeg.exe 의 경로를 적는다';

export interface Ffmpeg {
  ffmpeg: string;
  ffprobe: string;
}

/** 설정이나 PATH 에서 ffmpeg 를 찾는다. ffprobe 는 같은 폴더에 있어야 한다. */
export function findFfmpeg(configured = '', env: NodeJS.ProcessEnv = process.env): Ffmpeg | null {
  const exe = process.platform === 'win32' ? '.exe' : '';
  const dirs = configured
    ? [configured.toLowerCase().endsWith('ffmpeg' + exe) ? path.dirname(configured) : configured]
    : (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const found = { ffmpeg: path.join(dir, 'ffmpeg' + exe), ffprobe: path.join(dir, 'ffprobe' + exe) };
    if (existsSync(found.ffmpeg) && existsSync(found.ffprobe)) return found;
  }
  return null;
}

export interface RunOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  /** stdout 을 덩어리로 받는다. 주지 않으면 모아서 돌려준다. */
  onData?: (chunk: Buffer) => void;
}

/** 프로그램을 돌리고 stdout 을 돌려준다. 실패하면 stderr 끝부분을 담아 던진다. */
export function run(exe: string, args: readonly string[], opts: RunOptions = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new Error('그만두라고 해서 영상 작업을 시작하지 않았다'));
      return;
    }
    const child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let err = '';
    const kill = (): void => {
      child.kill();
    };
    const timer = setTimeout(kill, opts.timeoutMs ?? 120_000);
    opts.signal?.addEventListener('abort', kill, { once: true });
    child.stdout.on('data', (chunk: Buffer) => (opts.onData ? opts.onData(chunk) : out.push(chunk)));
    child.stderr.on('data', (chunk: Buffer) => {
      err = (err + chunk.toString('utf8')).slice(-2000);
    });
    const done = (error?: Error): void => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', kill);
      if (error) reject(error);
      else resolve(Buffer.concat(out));
    };
    child.on('error', done);
    child.on('close', (code) =>
      done(code === 0 ? undefined : new Error(`${path.basename(exe)} 가 실패했다(${code ?? '끊김'}): ${err.trim().split(/\r?\n/).slice(-3).join(' ')}`)),
    );
  });
}

/** 두 경로가 같은 파일인가. 대소문자, 하드링크, 정션으로 이름만 다른 경우도 본다. 아직 없는 파일이면 경로로만 견준다. */
export function sameFile(a: string, b: string): boolean {
  if (path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()) return true;
  try {
    const [x, y] = [statSync(a, { bigint: true }), statSync(b, { bigint: true })];
    return x.ino !== 0n && x.ino === y.ino && x.dev === y.dev;
  } catch {
    return false;
  }
}

/** 필터 글 안의 값. 필터 문법에서 뜻이 있는 글자를 막는다. */
export function filterText(value: string): string {
  return value.replace(/\\/g, '\\\\\\\\').replace(/'/g, '’').replace(/:/g, '\\\\:').replace(/%/g, '\\\\%').replace(/([,;[\]])/g, '\\$1');
}

export interface VideoInfo {
  seconds: number;
  width: number;
  height: number;
  fps: number;
  codec: string;
}

export async function videoInfo(ff: Ffmpeg, file: string): Promise<VideoInfo> {
  const text = await run(ff.ffprobe, [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'format=duration:stream=width,height,avg_frame_rate,codec_name', '-of', 'json', file,
  ]);
  const parsed = JSON.parse(text.toString('utf8')) as {
    format?: { duration?: string };
    streams?: { width?: number; height?: number; avg_frame_rate?: string; codec_name?: string }[];
  };
  const s = parsed.streams?.[0];
  if (!s?.width || !s.height) throw new Error(`영상이 아니다: ${file}`);
  const [n, d] = (s.avg_frame_rate ?? '0/1').split('/').map(Number);
  return { seconds: Number(parsed.format?.duration) || 0, width: s.width, height: s.height, fps: d ? (n ?? 0) / d : 0, codec: s.codec_name ?? '' };
}
