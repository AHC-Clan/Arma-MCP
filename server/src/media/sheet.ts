// sheet.ts: 영상을 그림판, 나란히 놓기, 느린 재생으로 바꾼다.
//
// 짧은 동작의 튐은 1초에 두 장으로 훑으면 놓친다. 0.05초 간격으로 늘어놓은 그림판이 기본이다.
// 칸마다 그 장면의 시각(초)을 찍어, 어색한 장면의 시각을 바로 댈 수 있다.

import { existsSync } from 'node:fs';
import path from 'node:path';
import { filterText, run, videoInfo, type Ffmpeg } from './ffmpeg.js';

const FONTS = ['malgunbd.ttf', 'malgun.ttf', 'arialbd.ttf', 'arial.ttf'];
/** 그림판 하나의 칸 수. 넘으면 간격을 늘리지 않고 그 시각까지만 만든다. */
export const SHEET_MAX = 120;

function fontOption(): string {
  const dir = path.join(process.env.WINDIR ?? 'C:\\Windows', 'Fonts');
  const font = FONTS.map((f) => path.join(dir, f)).find((f) => existsSync(f));
  return font ? `fontfile='${font.replace(/\\/g, '/').replace(':', '\\:')}':` : '';
}

/** 칸 왼쪽 위에 시각을 찍는 필터. */
function stamp(width: number, prefix = ''): string {
  const size = Math.max(12, Math.round(width / 16));
  const time = "%{eif\\:floor(t+0.0005)\\:d}.%{eif\\:mod(floor(t*100+0.05)\\,100)\\:d\\:2}";
  return `drawtext=${fontOption()}text='${prefix ? filterText(prefix) + ' ' : ''}${time}':x=4:y=4:fontsize=${size}:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=3`;
}

const even = (n: number): number => Math.max(2, Math.round(n / 2) * 2);
const sec = (n: number): string => n.toFixed(3);

export interface Crop {
  x: number;
  y: number;
  w: number;
  h: number;
}

function cropFilter(crop: Crop | undefined): string {
  return crop ? `crop=${even(crop.w)}:${even(crop.h)}:${Math.round(crop.x)}:${Math.round(crop.y)},` : '';
}

/** from 부터 seconds 만큼을 읽는 입력. copyts 로 장마다 원래 영상의 시각을 그대로 둔다. */
function input(file: string, from: number, seconds: number): string[] {
  return ['-ss', sec(from), '-to', sec(from + seconds), '-copyts', '-i', file];
}

/**
 * everyMs 마다 한 장. 0 이면 모든 프레임이다. fps 필터는 가까운 장을 그 시각인 것처럼 넣어 한 장짜리 흠을 지나친다.
 * 그래서 있는 장 가운데서 고르고, also 의 시각에 있는 장은 간격과 상관없이 넣는다. 칸의 시각은 그 장의 진짜 시각이다.
 */
function pickFrames(everyMs: number, also: readonly number[] = []): string {
  if (everyMs <= 0) return '';
  const step = `isnan(prev_selected_t)+gte(t-prev_selected_t,${sec(everyMs / 1000 - 0.002)})`;
  const exact = also.map((t) => `+lt(abs(t-${sec(t)}),0.004)`).join('');
  return `select='${step}${exact}',`;
}

export interface SheetOptions {
  file: string;
  out: string;
  from?: number;
  to?: number;
  everyMs?: number;
  cols?: number;
  /** 칸 하나의 폭. */
  cell?: number;
  crop?: Crop;
  /** 간격과 상관없이 꼭 넣을 장의 시각들. */
  also?: readonly number[];
}

export interface SheetResult {
  file: string;
  from: number;
  to: number;
  everyMs: number;
  cells: number;
  cols: number;
  /** 칸 수 상한 때문에 to 를 앞당겼다. */
  cut: boolean;
}

export async function makeSheet(ff: Ffmpeg, o: SheetOptions, signal?: AbortSignal): Promise<SheetResult> {
  const info = await videoInfo(ff, o.file);
  const from = Math.min(Math.max(0, o.from ?? 0), Math.max(0, info.seconds - 0.05));
  let to = Math.min(info.seconds, o.to ?? info.seconds);
  if (to <= from) throw new Error(`구간이 비었다: ${from} 에서 ${to} 초`);
  const everyMs = o.everyMs ?? 50;
  const step = everyMs > 0 ? everyMs / 1000 : 1 / Math.max(1, info.fps);
  let cells = Math.max(1, Math.ceil((to - from) / step - 1e-6));
  const cut = cells > SHEET_MAX;
  if (cut) {
    cells = SHEET_MAX;
    to = from + cells * step;
  }
  const also = (o.also ?? []).filter((t) => t >= from && t <= to).slice(0, 24);
  cells += also.length;
  const cols = Math.min(o.cols ?? (cells <= 12 ? 4 : cells <= 36 ? 6 : 8), cells);
  const cell = even(o.cell ?? Math.min(480, Math.floor(1920 / cols)));
  const rows = Math.ceil(cells / cols);
  const vf = `${pickFrames(everyMs, also)}${cropFilter(o.crop)}scale=${cell}:-2,${stamp(cell)},tile=${cols}x${rows}:padding=2:color=0x202020`;
  await run(ff.ffmpeg, ['-y', '-v', 'error', ...input(o.file, from, to - from), '-vf', vf, '-frames:v', '1', '-q:v', '3', o.out], { signal });
  return { file: o.out, from, to, everyMs, cells, cols, cut };
}

export interface CompareOptions {
  before: string;
  after: string;
  /** 두 영상에서 같은 동작이 시작하는 때. */
  beforeFrom?: number;
  afterFrom?: number;
  seconds?: number;
  everyMs?: number;
  /** 느린 재생 배수. 2 면 두 배 느리다. */
  slow?: number;
  crop?: Crop;
  /** 확장자를 뺀 결과 경로. */
  out: string;
}

/** 고치기 전과 뒤를 나란히 놓은 영상과, 위아래로 짝지은 그림판을 만든다. */
export async function compareVideos(ff: Ffmpeg, o: CompareOptions, signal?: AbortSignal): Promise<{ video: string; sheet: string; seconds: number }> {
  const [a, b] = await Promise.all([videoInfo(ff, o.before), videoInfo(ff, o.after)]);
  const fromA = o.beforeFrom ?? 0;
  const fromB = o.afterFrom ?? 0;
  const seconds = Math.min(o.seconds ?? Infinity, a.seconds - fromA, b.seconds - fromB);
  if (!(seconds > 0.05)) throw new Error('견줄 구간이 비었다. beforeFrom 과 afterFrom 을 본다');
  const slow = o.slow ?? 1;
  const inputs = [...input(o.before, fromA, seconds), ...input(o.after, fromB, seconds)];
  const side = (i: number, label: string): string =>
    `[${i}:v]${cropFilter(o.crop)}scale=640:360:force_original_aspect_ratio=decrease,pad=640:360:-1:-1,${stamp(640, label)},setpts=(PTS-STARTPTS)*${slow},fps=60[s${i}]`;
  const video = `${o.out}.mp4`;
  const encode = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an'];
  const everyMs = o.everyMs ?? 50;
  const cells = Math.min(SHEET_MAX / 2, Math.max(1, Math.ceil((seconds * 1000) / everyMs - 1e-6)));
  const cols = Math.min(8, cells);
  const rows = Math.ceil(cells / cols);
  const strip = (i: number, label: string): string =>
    `[${i}:v]${pickFrames(everyMs)}${cropFilter(o.crop)}scale=240:136:force_original_aspect_ratio=decrease,pad=240:136:-1:-1,${stamp(240, label)},setpts=PTS-STARTPTS,tile=${cols}x1:padding=2[r${i}]`;
  const sheet = `${o.out}.jpg`;
  // 한쪽이 실패하면 다른 쪽도 멈추고, 둘 다 끝난 것을 보고 돌아간다. 남은 ffmpeg 가 뒤에서 파일을 계속 쓰지 않게 한다.
  const both = new AbortController();
  const stop = (): void => both.abort();
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  const jobs = [
    run(ff.ffmpeg, ['-y', '-v', 'error', ...inputs, '-filter_complex', `${side(0, '전')};${side(1, '뒤')};[s0][s1]hstack[v]`, '-map', '[v]', ...encode, video], { signal: both.signal, timeoutMs: 300_000 }),
    run(ff.ffmpeg, ['-y', '-v', 'error', ...inputs, '-filter_complex', `${strip(0, '전')};${strip(1, '뒤')};[r0][r1]vstack,pad=iw:ih+8:0:0:color=0x202020,tile=1x${rows}[v]`, '-map', '[v]', '-frames:v', '1', '-q:v', '3', sheet], { signal: both.signal }),
  ];
  for (const job of jobs) job.catch(stop);
  const done = await Promise.allSettled(jobs);
  signal?.removeEventListener('abort', stop);
  // 먼저 실패한 쪽의 까닭을 알린다. 따라 멈춘 쪽의 말은 뜻이 없다.
  const failed = done.filter((d): d is PromiseRejectedResult => d.status === 'rejected');
  if (failed.length > 0) throw failed.find((f) => !/끊김|시작하지 않았다/.test(String(f.reason)))?.reason ?? failed[0]!.reason;
  return { video, sheet, seconds: Math.round(seconds * 1000) / 1000 };
}

export interface ClipOptions {
  file: string;
  out: string;
  from?: number;
  to?: number;
  crop?: Crop;
  maxWidth?: number;
  /** 뒤에 이 배수로 느린 재생을 붙인다. */
  slow?: number;
}

/** 보여 주기 좋은 짧은 영상으로 자른다. H.264, yuv420p 라 휴대폰에서도 열린다. */
export async function makeClip(ff: Ffmpeg, o: ClipOptions, signal?: AbortSignal): Promise<{ file: string; seconds: number }> {
  const info = await videoInfo(ff, o.file);
  const from = Math.max(0, o.from ?? 0);
  const seconds = Math.min(info.seconds, o.to ?? info.seconds) - from;
  if (seconds <= 0) throw new Error('자를 구간이 비었다');
  const width = even(Math.min(o.maxWidth ?? 1280, o.crop?.w ?? info.width));
  const slow = o.slow !== undefined && o.slow > 1 ? o.slow : 0;
  const part = (i: number, rate: number): string => `[${i}:v]${cropFilter(o.crop)}scale=${width}:-2,setpts=(PTS-STARTPTS)*${rate},fps=60`;
  // 느린 재생은 같은 파일을 한 번 더 열어 붙인다. 한 번 읽어 둘로 나누면 앞이 끝날 때까지 푼 그림이 모두 메모리에 쌓인다.
  const graph = slow ? `${part(0, 1)}[a];${part(1, slow)}[b];[a][b]concat=n=2:v=1[v]` : `${part(0, 1)}[v]`;
  const inputs = slow ? [...input(o.file, from, seconds), ...input(o.file, from, seconds)] : input(o.file, from, seconds);
  await run(
    ff.ffmpeg,
    ['-y', '-v', 'error', ...inputs, '-filter_complex', graph, '-map', '[v]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-maxrate', '6M', '-bufsize', '12M', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an', o.out],
    { signal, timeoutMs: 300_000 },
  );
  return { file: o.out, seconds: Math.round(seconds * (1 + slow) * 100) / 100 };
}
