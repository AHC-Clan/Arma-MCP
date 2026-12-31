import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { findFfmpeg, run, videoInfo } from '../src/media/ffmpeg.js';
import { FollowRecorder, Recordings, concatList } from '../src/media/follow.js';
import { findOddFrames, magentaArea, readGray, H, W } from '../src/media/inspect.js';
import type { Recording, startRecording } from '../src/media/record.js';
import { pickVisibleWindow } from '../src/tiler/tilerService.js';

const root = mkdtempSync(path.join(tmpdir(), 'mcp-follow-'));
after(() => rmSync(root, { recursive: true, force: true }));
const ff = findFfmpeg();
const skip = ff ? false : 'ffmpeg 가 없는 PC';
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 창마다 색이 다른 0.5초 영상을 낸다. close 를 부르면 창이 닫힌 것처럼 끝난다. */
function fakeStart(): { start: typeof startRecording; windows: number[]; close: () => void } {
  const windows: number[] = [];
  let close = (): void => {};
  const start = async (_ff: unknown, opts: Parameters<typeof startRecording>[1]): Promise<Recording> => {
    if (opts.hwnd === 666) throw new Error('첫 장이 오기 전에 닫혔다');
    windows.push(opts.hwnd!);
    const { width, height } = opts.size!;
    await run(ff!.ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', `color=${opts.hwnd === 1 ? 'gray' : 'white'}:s=${width}x${height}:r=30:d=0.5`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', opts.out]);
    const ended = new Promise<void>((resolve) => (close = resolve));
    return { startedAt: Date.now(), ended, stop: async () => opts.out };
  };
  return { start: start as typeof startRecording, windows, close: () => close() };
}

test('붙이는 목록은 다음 창이 뜰 때까지를 앞 조각의 길이로 적는다', () => {
  const list = concatList([
    { file: "C:\\a\\it's.0.mp4", startedAt: 1000, seconds: 0.5, hwnd: 1 },
    { file: 'C:\\a\\b.1.mp4', startedAt: 3500, seconds: 4, hwnd: 2 },
  ]);
  assert.equal(list, "ffconcat version 1.0\nfile 'C:/a/it'\\''s.0.mp4'\nduration 2.500\nfile 'C:/a/b.1.mp4'\n");
});

test('띄우기 전부터 기다리고, 창이 바뀌어도 한 파일로 잇고, 비는 시간을 지킨다', { skip }, async () => {
  const fake = fakeStart();
  let game: { pid: number; hwnd: number } | null = null;
  let ended = 0;
  const out = path.join(root, 'a.mp4');
  const rec = new FollowRecorder(ff!, { out, seconds: 30, fps: 30, width: 320, height: 180, find: async () => game, onEnd: async () => void (ended += 1) }, fake.start);
  assert.equal(rec.status().state, 'waiting');
  game = { pid: 7, hwnd: 0 };
  await wait(250);
  game = { pid: 7, hwnd: 666 };
  await wait(250);
  game = { pid: 7, hwnd: 1 };
  while (rec.status().state !== 'recording') await wait(20);
  const first = Date.now();
  // 시작 화면이 닫히고 게임 창은 1.2초 뒤에 뜬다.
  game = { pid: 7, hwnd: 0 };
  fake.close();
  await wait(1200);
  game = { pid: 7, hwnd: 2 };
  while (rec.status().windows < 2 || rec.status().state !== 'recording') await wait(20);
  const gap = (Date.now() - first) / 1000;
  const res = await rec.stop();
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(fake.windows, [1, 2]);
  assert.equal(res.endedBy, 'stop');
  assert.ok(Math.abs(res.parts![1]!.at - gap) < 0.4, `둘째 창의 때: ${res.parts![1]!.at}, 잰 값 ${gap}`);
  assert.ok(Math.abs((await videoInfo(ff!, out)).seconds - (res.parts![1]!.at + 0.5)) < 0.15);
  assert.equal(ended, 1);
  assert.deepEqual(readdirSync(root).filter((f) => f.startsWith('a.')), ['a.mp4'], '조각과 목록을 치운다');
});

test('게임이 꺼지면 끝나고, 시간이 다 되면 끝나고, 창이 없었으면 실패로 답한다', { skip }, async () => {
  const fake = fakeStart();
  let game: { pid: number; hwnd: number } | null = { pid: 7, hwnd: 1 };
  const opts = { fps: 30, width: 320, height: 180, find: async () => game };
  const exit = new FollowRecorder(ff!, { ...opts, out: path.join(root, 'b.mp4'), seconds: 30 }, fake.start);
  while (exit.status().state !== 'recording') await wait(20);
  game = null;
  fake.close();
  const gone = await exit.result;
  assert.equal(gone.endedBy, 'gameExit');
  assert.ok(gone.ok && existsSync(gone.file!));
  const none = await new FollowRecorder(ff!, { ...opts, out: path.join(root, 'c.mp4'), seconds: 1 }, fake.start).result;
  assert.deepEqual([none.ok, none.endedBy], [false, 'limit']);
  assert.match(none.error!, /뜨지 않았다/);
  const all = new Recordings();
  all.add('s', 1, new FollowRecorder(ff!, { ...opts, out: path.join(root, 'd.mp4'), seconds: 30 }, fake.start));
  await all.stopAll();
  assert.equal(all.get('s', 1)!.done?.endedBy, 'stop');
  assert.equal(all.get('s', 2), null);
});

test('게임 창이 없으면 시작 화면을, 있으면 메시지 창이 떠도 게임 창을 찍는다', () => {
  const splash = { h: 1, cls: '#32770', r: [0, 0, 600, 300] as [number, number, number, number], min: false };
  const game = { h: 2, cls: 'Arma 3', r: [0, 0, 500, 200] as [number, number, number, number], min: false };
  assert.equal(pickVisibleWindow([splash]), 1);
  assert.equal(pickVisibleWindow([splash, game]), 2);
  assert.equal(pickVisibleWindow([splash, { ...game, min: true }]), 1);
  assert.equal(pickVisibleWindow([]), 0);
});

test('자홍색 덩어리만 찾고 노을, 보라, 분홍은 넘긴다', { skip }, async () => {
  const at = async (color: string): Promise<string[]> => {
    const file = path.join(root, `m-${color}.mp4`);
    await run(ff!.ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=0x406040:s=640x360:r=30:d=1', '-vf', `drawbox=320:180:80:60:${color}:fill:enable='between(n,10,12)'`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file]);
    return findOddFrames(await readGray(ff!, file, 0, 2)).filter((f) => f.kind === 'magenta').map((f) => `${f.at} ${f.frames} ${f.area!.join(' ')}`);
  };
  assert.deepEqual(await at('0xFF00FF'), ['0.333 3 0.5 0.5 0.63 0.67']);
  for (const color of ['0xFF8040', '0x8040C0', '0xFF80C0', '0xC03060']) assert.deepEqual(await at(color), [], color);
  const plain = new Uint8Array(W * H).fill(128);
  assert.equal(magentaArea(plain, plain), undefined);
});
