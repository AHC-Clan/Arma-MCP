// video.ts: arma_video 툴 등록. 이미 찍은 영상을 살핀다. 게임이 떠 있지 않아도 된다.

import { existsSync, mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { resolveCaptureDir } from '../../config.js';
import { FFMPEG_MISSING, findFfmpeg, sameFile, videoInfo } from '../../media/ffmpeg.js';
import { scanVideo } from '../../media/inspect.js';
import { compareVideos, makeClip, makeSheet } from '../../media/sheet.js';
import { withAbortSignals } from '../abort.js';
import { type Deps, type ToolHost, imageContent, jsonContent } from '../deps.js';

const VIDEO_INPUT = {
  action: z
    .enum(['sheet', 'check', 'compare', 'clip'])
    .describe(
      "'sheet' everyMs 간격의 장을 시각과 함께 한 장에 늘어놓는다 | 'check' 까만 장, 한 프레임 깜빡임, 반쪽만 그려진 장, 자홍색(깨진 텍스처), 멈칫을 찾는다 | " +
        "'compare' 고치기 전(file)과 뒤(after)를 나란히 놓은 영상과 그림판을 만든다 | 'clip' 잘라서 보여 주기 좋은 mp4 로 만든다",
    ),
  file: z.string().describe('영상의 절대경로. compare 에서는 고치기 전이다.'),
  after: z.string().optional().describe('compare 전용. 고친 뒤 영상의 절대경로.'),
  from: z.number().min(0).optional().describe('시작(초). compare 에서는 file 에서 동작이 시작하는 때.'),
  afterFrom: z.number().min(0).optional().describe('compare 전용. after 에서 같은 동작이 시작하는 때(초).'),
  to: z.number().min(0).optional().describe('끝(초).'),
  everyMs: z.number().int().min(0).max(60_000).optional().describe('장 사이의 간격(ms, 기본 50). 0 이면 모든 프레임이다.'),
  cols: z.number().int().min(1).max(12).optional().describe('sheet 전용. 한 줄의 칸 수.'),
  crop: z
    .object({ x: z.number().min(0), y: z.number().min(0), w: z.number().min(16), h: z.number().min(16) })
    .optional()
    .describe('원래 영상의 픽셀로 자를 자리. 작은 것을 크게 볼 때 쓴다.'),
  slow: z.number().min(1).max(20).optional().describe('compare 는 이 배수로 느리게 만든다. clip 은 뒤에 느린 재생을 붙인다.'),
  out: z.string().optional().describe('결과 파일의 절대경로. 기본은 캡처 폴더다.'),
  returnImage: z.boolean().optional().describe('sheet 와 compare 의 그림판을 함께 돌려준다(기본 true).'),
};

export type VideoToolArgs = z.infer<z.ZodObject<typeof VIDEO_INPUT>>;

type Content = ReturnType<typeof jsonContent> | ReturnType<typeof imageContent>;

async function withImage(file: string, meta: Record<string, unknown>, show: boolean): Promise<Content> {
  return show ? imageContent((await readFile(file)).toString('base64'), 'image/jpeg', meta) : jsonContent(meta);
}

export async function videoForTool(deps: Pick<Deps, 'cfg'>, args: VideoToolArgs, signal?: AbortSignal): Promise<Content> {
  const ff = findFfmpeg(deps.cfg.media.ffmpegPath);
  if (!ff) return jsonContent({ ok: false, error: FFMPEG_MISSING });
  for (const f of [args.file, args.after]) {
    if (f !== undefined && (!path.isAbsolute(f) || !existsSync(f))) return jsonContent({ ok: false, error: `영상이 없다. 절대경로로 준다: ${f}` });
  }
  if (args.out !== undefined && !path.isAbsolute(args.out)) return jsonContent({ ok: false, error: `out 은 절대경로로 준다: ${args.out}` });
  const dir = args.out ? path.dirname(args.out) : resolveCaptureDir(deps.cfg);
  mkdirSync(dir, { recursive: true });
  const base = path.join(dir, `${path.parse(args.file).name}-${args.action}-${Date.now().toString(36)}`);
  // 실제로 쓸 파일들이 원본과 같은 파일이면 쓰지 않는다. compare 는 확장자를 바꿔 둘을 쓴다.
  const stem = (args.out ?? base).replace(/\.(mp4|jpg)$/i, '');
  const outputs = args.action === 'compare' ? [`${stem}.mp4`, `${stem}.jpg`] : args.out ? [args.out] : [];
  if (outputs.some((o) => [args.file, args.after].some((f) => f !== undefined && sameFile(f, o)))) {
    return jsonContent({ ok: false, error: 'out 이 원본 영상과 같은 파일이다' });
  }
  const show = args.returnImage !== false;
  if (args.action === 'sheet') {
    const res = await makeSheet(
      ff,
      { file: args.file, out: args.out ?? `${base}.jpg`, from: args.from, to: args.to, everyMs: args.everyMs, cols: args.cols, crop: args.crop },
      signal,
    );
    return withImage(res.file, { ok: true, ...res, ...(res.cut ? { note: `칸이 많아 ${res.to.toFixed(2)}초까지만 만들었다. from 을 옮겨 이어 본다` } : {}) }, show);
  }
  if (args.action === 'check') {
    const info = await videoInfo(ff, args.file);
    const from = args.from ?? 0;
    const seconds = Math.min(info.seconds, args.to ?? info.seconds) - from;
    if (seconds <= 0) return jsonContent({ ok: false, error: '살필 구간이 비었다' });
    const scan = await scanVideo(ff, args.file, from, seconds, signal);
    if (scan.frames === 0) return jsonContent({ ok: false, error: `그 구간에서 읽은 장이 없다. 영상은 ${info.seconds.toFixed(2)}초다` });
    const until = from + seconds;
    const found = scan.found.map((f) => f.finding);
    const blink = scan.found.filter(({ finding }) => finding.kind !== 'change' && finding.kind !== 'stall');
    const meta = { ok: true, frames: scan.frames, from, to: Math.round(until * 100) / 100, found: found.slice(0, 60), more: Math.max(0, found.length - 60) };
    if (blink.length === 0) return jsonContent(meta);
    // 찾은 장을 앞뒤와 함께 늘어놓는다. 맞는 지적인지 사람과 에이전트가 바로 본다.
    const times = blink.slice(0, 8).flatMap((f) => f.around);
    const sheet = await makeSheet(ff, { file: args.file, out: args.out ?? `${base}.jpg`, from, to: until, everyMs: 3_600_000, also: times, cols: 3, cell: 480 }, signal);
    return withImage(sheet.file, { ...meta, sheet: sheet.file, sheetNote: '첫 칸은 시작 장면이고, 그 뒤로 찾은 곳마다 바로 앞, 그 장, 바로 뒤다' }, show);
  }
  if (args.action === 'compare') {
    if (!args.after) return jsonContent({ ok: false, error: 'compare 에는 after 가 필요하다' });
    const res = await compareVideos(
      ff,
      { before: args.file, after: args.after, beforeFrom: args.from, afterFrom: args.afterFrom ?? args.from, seconds: args.to !== undefined ? args.to - (args.from ?? 0) : undefined, everyMs: args.everyMs, slow: args.slow, crop: args.crop, out: stem },
      signal,
    );
    return withImage(res.sheet, { ok: true, ...res }, show);
  }
  const clip = await makeClip(ff, { file: args.file, out: args.out ?? `${base}.mp4`, from: args.from, to: args.to, crop: args.crop, slow: args.slow }, signal);
  return jsonContent({ ok: true, ...clip });
}

export function registerVideoTool(server: ToolHost, shared: Deps): void {
  server.registerTool(
    'arma_video',
    {
      title: '시험 영상 살피기',
      description:
        '찍어 둔 시험 영상을 살핀다. 게임이 떠 있지 않아도 된다. 짧은 동작의 튐은 0.05초 간격 그림판(sheet)으로 처음과 끝을 본다. ' +
        '눈으로 놓치는 까만 장과 한 프레임 깜빡임은 check 가 찾는다. 고친 것은 compare 로 전과 뒤를 같은 동작에 맞춰 견준다. ffmpeg 가 있어야 한다.',
      inputSchema: VIDEO_INPUT,
    },
    async (args: VideoToolArgs, extra: { signal?: AbortSignal }) =>
      withAbortSignals([shared.session.abortController.signal, extra?.signal], async (signal) => {
        try {
          return await videoForTool(shared, args, signal);
        } catch (error) {
          return jsonContent({ ok: false, error: (error as Error).message });
        }
      }),
  );
}
