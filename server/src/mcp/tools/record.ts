// record.ts: arma_record 툴 등록. 게임 화면을 따로 켜고 끄는 녹화다. 게임을 띄우기 전에도 시작한다.

import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { HIDE_UI_INPUT, hideUi, showUi, type HideUi } from '../../capture/hideUi.js';
import { resolveCaptureDir } from '../../config.js';
import { FFMPEG_MISSING, findFfmpeg } from '../../media/ffmpeg.js';
import { FollowRecorder } from '../../media/follow.js';
import { windowHandle } from '../../media/record.js';
import { DEFAULT_STACK_ID } from '../../stack/stackContext.js';
import { gameAnyWindow } from '../../tiler/tilerService.js';
import { type Deps, type ToolHost, jsonContent } from '../deps.js';
import { STACK_INPUT, onStack } from '../stackDeps.js';

const DEFAULT_SECONDS = 300;

const RECORD_TOOL_INPUT = {
  action: z.enum(['start', 'stop', 'status']).describe("'start' 는 바로 돌아온다. 'stop' 은 영상을 마무리하고 파일을 돌려준다."),
  client: z.number().int().min(1).max(16).optional().describe('클라 순번(기본 1). 클라마다 하나씩 찍는다.'),
  seconds: z.number().int().min(1).max(1800).optional().describe(`이 시간이 지나면 저절로 끝난다(기본 ${DEFAULT_SECONDS}).`),
  width: z.number().int().min(320).max(3840).multipleOf(2).optional().describe('영상 폭(짝수, 기본 1280). 비율이 다르면 검은 띠가 붙는다.'),
  height: z.number().int().min(240).max(2160).multipleOf(2).optional().describe('영상 높이(짝수, 기본 720).'),
  fps: z.number().int().min(10).max(120).optional().describe('초당 최대 장수(기본 60).'),
  hideUi: HIDE_UI_INPUT,
  out: z.string().optional().describe('결과 mp4 의 절대경로. 기본은 캡처 폴더다.'),
};

export interface RecordToolArgs {
  action: 'start' | 'stop' | 'status';
  client?: number;
  seconds?: number;
  width?: number;
  height?: number;
  fps?: number;
  hideUi?: HideUi;
  out?: string;
}

async function start(deps: Deps, args: RecordToolArgs, stack: string, client: number, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const { recordings, procs } = deps;
  if (!recordings || !procs) return { ok: false, error: '녹화는 데몬에서만 쓴다' };
  const ff = findFfmpeg(deps.cfg.media.ffmpegPath);
  if (!ff) return { ok: false, error: FFMPEG_MISSING };
  if (args.out !== undefined && (!path.isAbsolute(args.out) || !/\.mp4$/i.test(args.out))) return { ok: false, error: `out 은 mp4 의 절대경로로 준다: ${args.out}` };
  const old = recordings.get(stack, client);
  if (old && !old.done) return { ok: false, error: '이미 찍는 중이다. stop 으로 끝낸다', ...old.rec.status() };
  const out = args.out ?? path.join(resolveCaptureDir(deps.cfg), `record-${stack}-c${client}-${Date.now().toString(36)}.mp4`);
  mkdirSync(path.dirname(out), { recursive: true });
  const seconds = args.seconds ?? DEFAULT_SECONDS;
  const owner = `record${client}`;
  if (args.hideUi) {
    const problem = await hideUi(deps, client, owner, args.hideUi, seconds + 15, signal);
    if (problem) return { ok: false, error: problem };
  }
  const rec = new FollowRecorder(ff, {
    out,
    seconds,
    fps: args.fps ?? 60,
    width: args.width ?? 1280,
    height: args.height ?? 720,
    find: async () => {
      const game = (await procs.list())?.find((p) => p.role === 'client' && p.index === client);
      if (!game) return null;
      // 창 헬퍼가 돌지 않으면 Windows 에 묻는다.
      return { pid: game.pid, hwnd: gameAnyWindow(game.pid) ?? (await windowHandle(game.pid).catch(() => 0)) };
    },
    ...(args.hideUi ? { onEnd: async () => void (await showUi(deps, client, owner)) } : {}),
  });
  recordings.add(stack, client, rec);
  return { ok: true, file: out, ...rec.status() };
}

export async function recordForTool(deps: Deps, args: RecordToolArgs, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const stack = deps.stack?.id ?? DEFAULT_STACK_ID;
  const client = args.client ?? 1;
  if (args.action === 'start') return start(deps, args, stack, client, signal);
  const entry = deps.recordings?.get(stack, client);
  if (!entry) return { ok: false, error: `스택 ${stack} 의 클라 ${client} 는 찍은 적이 없다` };
  if (args.action === 'stop') return { ...(await entry.rec.stop()) };
  return entry.done ? { state: 'done', ...entry.done } : { ok: true, file: entry.rec.opts.out, ...entry.rec.status() };
}

export function registerRecordTool(server: ToolHost, shared: Deps): void {
  server.registerTool(
    'arma_record',
    {
      title: '게임 화면 녹화',
      description:
        '게임 창을 녹화한다. 다른 창에 가려도 게임만 찍힌다. 게임을 띄우기 전에 start 를 부르면 시작 화면과 로딩부터 찍고, 창이 바뀌어도 한 파일로 잇는다. ' +
        '게임이 꺼지면 저절로 끝난다. 소리는 찍지 않는다. 코드를 돌리며 값까지 적으려면 arma_measure, 찍은 영상을 살피려면 arma_video 를 쓴다. ffmpeg 가 있어야 한다.',
      inputSchema: { stack: STACK_INPUT, ...RECORD_TOOL_INPUT },
    },
    // 띄우기 전에 부르는 도구라 없는 스택은 만든다.
    onStack(shared, { create: true }, async (deps, args: RecordToolArgs & { stack?: string }, extra: { signal?: AbortSignal }) => {
      try {
        return jsonContent(await recordForTool(deps, args, extra?.signal));
      } catch (error) {
        return jsonContent({ ok: false, error: (error as Error).message });
      }
    }),
  );
}
