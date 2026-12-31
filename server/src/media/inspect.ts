// inspect.ts: 영상에서 눈으로 놓치기 쉬운 장면을 찾는다.
//
//   black    까만 장. 화면 전체가 까매졌다 돌아온다
//   flicker  몇 장만 달라졌다 바로 돌아온다. 한 프레임 깜빡임이 여기 든다
//   partial  화면 일부만 그렇게 깜빡인다. 반쪽만 그려진 장이 여기 든다
//   magenta  자홍색 덩어리가 있는 장. 셰이더나 텍스처가 깨졌을 때 이 색이 나온다
//   stall    새 그림이 안 온 시간. 게임이 멈칫한 것이다
//   change   화면이 한 번에 바뀌어 그대로 남는다. 카메라를 바꾼 것일 수 있다
//
// 줄인 흑백 그림(96x54)으로 앞뒤 장을 견준다. 못 찾았다고 없는 것은 아니다. 작은 물건 하나의 튐은 값 적기로 본다.

import { spawn } from 'node:child_process';
import type { Ffmpeg } from './ffmpeg.js';

export const W = 96;
export const H = 54;
const TILE = 6;
const COLS = W / TILE;
const ROWS = H / TILE;

export type FindingKind = 'black' | 'flicker' | 'partial' | 'magenta' | 'stall' | 'change';

export interface Finding {
  kind: FindingKind;
  /** 시작 시각(초). */
  at: number;
  /** 이어진 시간(초). */
  seconds: number;
  frames: number;
  /** partial 과 magenta 의 자리. 화면 폭과 높이를 1 로 본 [왼쪽, 위, 오른쪽, 아래]. */
  area?: [number, number, number, number];
}

export interface GrayFrame {
  t: number;
  px: Uint8Array;
  /** 자홍색 점들이 든 자리. 없으면 그런 점이 없다. */
  magenta?: [number, number, number, number];
}

function tileMeans(px: Uint8Array): Float32Array {
  const out = new Float32Array(COLS * ROWS);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) out[((y / TILE) | 0) * COLS + ((x / TILE) | 0)]! += px[y * W + x]!;
  for (let i = 0; i < out.length; i++) out[i]! /= TILE * TILE;
  return out;
}

function tileDiffs(a: Uint8Array, b: Uint8Array): Float32Array {
  const out = new Float32Array(COLS * ROWS);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) out[((y / TILE) | 0) * COLS + ((x / TILE) | 0)]! += Math.abs(a[y * W + x]! - b[y * W + x]!);
  }
  for (let i = 0; i < out.length; i++) out[i]! /= TILE * TILE;
  return out;
}

const mean = (v: Float32Array): number => v.reduce((n, x) => n + x, 0) / v.length;

/** 이어 붙은 칸 가운데 가장 큰 덩어리. */
function largestPatch(hit: boolean[]): number[] {
  const seen = new Set<number>();
  let best: number[] = [];
  for (let s = 0; s < hit.length; s++) {
    if (!hit[s] || seen.has(s)) continue;
    const patch = [s];
    seen.add(s);
    for (let i = 0; i < patch.length; i++) {
      const c = patch[i]! % COLS;
      const r = (patch[i]! / COLS) | 0;
      for (const [dc, dr] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const nc = c + dc;
        const nr = r + dr;
        const n = nr * COLS + nc;
        if (nc < 0 || nr < 0 || nc >= COLS || nr >= ROWS || !hit[n] || seen.has(n)) continue;
        seen.add(n);
        patch.push(n);
      }
    }
    if (patch.length > best.length) best = patch;
  }
  return best;
}

const MAX_BLINK = 4;
/** 한 번에 읽는 장 수의 상한. 60 fps 로 4분이고 75 MB 쯤이다. 프레임이 많은 영상도 메모리를 더 쓰지 않는다. */
export const GRAY_MAX_FRAMES = 14_400;

/** 장들에서 이상한 것을 찾는다. 시간 순서다. */
export function findOddFrames(frames: readonly GrayFrame[]): Finding[] {
  const out: Finding[] = [];
  const n = frames.length;
  if (n < 3) return out;
  const means = frames.map((f) => tileMeans(f.px));
  const luma = means.map(mean);
  const sorted = [...luma].sort((a, b) => a - b);
  const typical = sorted[(n * 0.6) | 0]!;
  const gaps = frames.slice(1).map((f, i) => f.t - frames[i]!.t);
  const usual = [...gaps].sort((a, b) => a - b)[(gaps.length / 2) | 0]!;
  const endOf = (i: number): number => (i + 1 < n ? frames[i + 1]!.t : frames[i]!.t + usual);
  const round = (v: number): number => Math.round(v * 1000) / 1000;
  const used = new Set<number>();

  // 원래 어두운 장면(밤)에서는 까만 장을 가리지 못한다.
  if (typical > 18) {
    for (let i = 0; i < n; i++) {
      if (luma[i]! >= Math.min(8, typical * 0.25)) continue;
      let j = i;
      while (j + 1 < n && luma[j + 1]! < Math.min(8, typical * 0.25)) j += 1;
      for (let k = i; k <= j; k++) used.add(k);
      // 처음부터 까맣거나 끝까지 까만 것은 앞뒤를 알 수 없어도 알린다.
      out.push({ kind: 'black', at: round(frames[i]!.t), seconds: round(endOf(j) - frames[i]!.t), frames: j - i + 1 });
      i = j;
    }
  }

  const moved = (i: number): number => (i >= 1 && i < n ? mean(tileDiffs(frames[i - 1]!.px, frames[i]!.px)) : 0);
  for (let i = 1; i < n - 1; i++) {
    if (used.has(i) || used.has(i - 1)) continue;
    const enter = tileDiffs(frames[i - 1]!.px, frames[i]!.px);
    const all = mean(enter);
    if (all < 1.2) continue;
    let blink: Finding | null = null;
    for (let len = 1; len <= MAX_BLINK && i + len < n; len++) {
      if (used.has(i + len)) break;
      const leave = tileDiffs(frames[i + len - 1]!.px, frames[i + len]!.px);
      const back = tileDiffs(frames[i - 1]!.px, frames[i + len]!.px);
      const out1 = mean(leave);
      const returned = mean(back);
      const base = { at: round(frames[i]!.t), seconds: round(frames[i + len]!.t - frames[i]!.t), frames: len };
      // 칸 하나하나가 크게 바뀌었다가 제자리로 온 곳만 센다. 움직이는 물건은 돌아오지 않는다.
      const hit = Array.from(enter, (e, k) => Math.min(e, leave[k]!) > 24 && back[k]! < 0.3 * Math.min(e, leave[k]!));
      const patch = largestPatch(hit);
      const whole = Math.min(all, out1) > 6 && returned < 0.35 * Math.min(all, out1);
      if (whole && (patch.length < 4 || patch.length > hit.length * 0.8)) {
        blink = { kind: 'flicker', ...base };
        break;
      }
      if (patch.length >= 4) {
        const cs = patch.map((p) => p % COLS);
        const rs = patch.map((p) => (p / COLS) | 0);
        const area = [Math.min(...cs) / COLS, Math.min(...rs) / ROWS, (Math.max(...cs) + 1) / COLS, (Math.max(...rs) + 1) / ROWS].map((v) => Math.round(v * 100) / 100);
        blink = { kind: 'partial', ...base, area: area as [number, number, number, number] };
        break;
      }
    }
    if (blink) {
      for (let k = 0; k < blink.frames; k++) used.add(i + k);
      out.push(blink);
      i += blink.frames;
    } else if (all > 28 && all > 4 * Math.max(moved(i - 1), moved(i + 1))) {
      // 빨리 도는 화면은 장마다 크게 바뀐다. 앞뒤가 잔잔한데 한 번에 바뀐 것만 센다.
      out.push({ kind: 'change', at: round(frames[i]!.t), seconds: 0, frames: 1 });
    }
  }

  for (let i = 0; i < n; i++) {
    const area = frames[i]!.magenta;
    if (!area) continue;
    let j = i;
    while (j + 1 < n && frames[j + 1]!.magenta) j += 1;
    out.push({ kind: 'magenta', at: round(frames[i]!.t), seconds: round(endOf(j) - frames[i]!.t), frames: j - i + 1, area });
    i = j;
  }

  gaps.forEach((g, i) => {
    if (g > Math.max(0.12, usual * 5)) out.push({ kind: 'stall', at: round(frames[i]!.t), seconds: round(g), frames: 1 });
  });
  return out.sort((a, b) => a.at - b.at);
}

/** 조각을 나눠 읽을 때 겹치는 장 수. 앞뒤 장을 견줘야 깜빡임을 안다. */
const OVERLAP = 60;

export interface VideoScan {
  frames: number;
  /** 마지막으로 본 장의 시각. */
  end: number;
  /** around 는 그 장의 바로 앞, 그 장, 바로 뒤의 시각이다. */
  found: { finding: Finding; around: number[] }[];
}

/** 영상 구간을 나눠 읽으며 이상한 장을 찾는다. 길이와 상관없이 메모리를 한 조각만큼만 쓴다. */
export async function scanVideo(ff: Ffmpeg, file: string, from: number, seconds: number, signal?: AbortSignal, most = GRAY_MAX_FRAMES): Promise<VideoScan> {
  const out: VideoScan = { frames: 0, end: from, found: [] };
  const to = from + seconds;
  let start = from;
  let kept = -Infinity;
  /** 앞 조각의 끝까지 이어진 까만 구간. 다음 조각에서 이어진 만큼 늘린다. */
  let open: { finding: Finding; around: number[] } | null = null;
  for (;;) {
    const frames = await readGray(ff, file, start, to - start, signal, most);
    const last = frames.length < most;
    if (frames.length === 0) return out;
    // 겹친 구간의 가운데에서 나눈다. 같은 장을 두 번 알리지 않고, 나눈 자리의 장도 앞뒤와 견준다.
    const cut = last ? Infinity : frames[frames.length - OVERLAP / 2]!.t;
    const found = findOddFrames(frames);
    const lead: Finding | undefined = open ? found.find((f) => f.kind === 'black' && f.at < kept) : undefined;
    if (open && lead) {
      const f = open.finding;
      const until = lead.at + lead.seconds;
      // 시각은 1ms 로 반올림돼 있다. 장 하나의 절반만큼 여유를 두고 견준다.
      const half = (frames[1]!.t - frames[0]!.t) / 2;
      f.seconds = Math.round((until - f.at) * 1000) / 1000;
      // 두 조각에 다 든 장은 한 번만 센다.
      f.frames += frames.filter((x) => x.t > out.end + half && x.t < until - half).length;
      const after = frames.find((x) => x.t >= until - half);
      if (after) open.around = [...open.around.slice(0, 2), after.t];
    }
    open = lead && !last && lead.at + lead.seconds >= frames.at(-1)!.t ? open : null;
    for (const finding of found) {
      if (finding.at < kept || finding.at >= cut) continue;
      const i = frames.findIndex((x) => x.t >= finding.at - 0.0005);
      const around = [i - 1, i, i + finding.frames].flatMap((k) => (frames[k] ? [frames[k]!.t] : []));
      const entry = { finding, around };
      out.found.push(entry);
      if (!last && finding.kind === 'black' && finding.at + finding.seconds >= frames.at(-1)!.t) open = entry;
    }
    out.frames += frames.filter((f) => f.t >= kept && f.t < cut).length;
    out.end = frames.at(-1)!.t;
    if (last) return out;
    kept = cut;
    start = frames[frames.length - OVERLAP]!.t;
  }
}

/** 색차 두 값이 모두 이보다 크면 자홍색이다. 순수한 자홍색은 220 안팎이고 노을과 보라색 불빛은 이 아래다. */
const MAGENTA_CHROMA = 180;
/** 한두 점은 압축 얼룩일 수 있다. 화면의 0.1% 쯤이다. */
const MAGENTA_POINTS = 5;

/** 색차 그림 둘에서 자홍색 점들이 든 자리. 적으면 undefined. */
export function magentaArea(u: Uint8Array, v: Uint8Array): [number, number, number, number] | undefined {
  let points = 0;
  let [l, t, r, b] = [W, H, 0, 0];
  for (let i = 0; i < W * H; i++) {
    if (u[i]! < MAGENTA_CHROMA || v[i]! < MAGENTA_CHROMA) continue;
    points += 1;
    const x = i % W;
    const y = (i / W) | 0;
    [l, t, r, b] = [Math.min(l, x), Math.min(t, y), Math.max(r, x + 1), Math.max(b, y + 1)];
  }
  if (points < MAGENTA_POINTS) return undefined;
  return [l / W, t / H, r / W, b / H].map((n) => Math.round(n * 100) / 100) as [number, number, number, number];
}

/** 영상을 줄인 흑백 장들로 읽는다. 색차는 자홍색을 찾는 데만 쓰고 버린다. 시각은 영상의 것이다. */
export async function readGray(ff: Ffmpeg, file: string, from: number, seconds: number, signal?: AbortSignal, most = GRAY_MAX_FRAMES): Promise<GrayFrame[]> {
  const range = ['-ss', from.toFixed(3), '-to', (from + seconds).toFixed(3), '-copyts'];
  if (signal?.aborted) throw new Error('그만두라고 해서 영상을 읽지 않았다');
  const plane = W * H;
  const size = plane * 3;
  const frames: Omit<GrayFrame, 't'>[] = [];
  let carry = Buffer.alloc(0);
  let log = '';
  // showinfo 가 장마다 시각을 stderr 에 적는다. 같은 디코드에서 나온 시각이라 장과 어긋나지 않는다.
  const times: number[] = [];
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      ff.ffmpeg,
      ['-v', 'info', '-nostats', ...range, '-i', file, '-an', '-fps_mode', 'passthrough', '-vf', `scale=${W}:${H}:flags=area:out_range=pc,format=yuv444p,showinfo=checksum=0`, '-frames:v', String(most), '-f', 'rawvideo', '-'],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const kill = (): void => {
      child.kill();
    };
    const timer = setTimeout(kill, 180_000);
    signal?.addEventListener('abort', kill, { once: true });
    child.stdout.on('data', (chunk: Buffer) => {
      const data = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
      let i = 0;
      for (; i + size <= data.length; i += size) {
        const magenta = magentaArea(data.subarray(i + plane, i + 2 * plane), data.subarray(i + 2 * plane, i + size));
        frames.push({ px: Uint8Array.from(data.subarray(i, i + plane)), ...(magenta ? { magenta } : {}) });
      }
      carry = Buffer.from(data.subarray(i));
    });
    child.stderr.on('data', (chunk: Buffer) => {
      log += chunk.toString('latin1');
      for (let nl = log.indexOf('\n'); nl >= 0; nl = log.indexOf('\n')) {
        const m = /pts_time:\s*(-?[\d.]+)/.exec(log.slice(0, nl));
        if (m) times.push(Number(m[1]));
        log = log.slice(nl + 1);
      }
    });
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', kill);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg 가 영상을 읽지 못했다(${code ?? '끊김'}): ${file}`));
    });
  });
  return frames.slice(0, times.length).map((f, i) => ({ t: times[i]!, ...f }));
}
