// sample.ts: 헬퍼를 돌려 컴퓨터 상태를 읽고 풀이한다.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ensureCsHelper } from '../csHelper.js';
import { invalidateProcCache } from '../procs.js';
import { SAMPLE_CS_SOURCE } from './sampleSource.js';
import type { GameRole, ProcessRef, Sample, SampledGame } from './types.js';

const execFileAsync = promisify(execFile);
const SAMPLE_TIMEOUT_MS = 10_000;
const MB = 1024 * 1024;
/** 전용 메모리가 이보다 작으면 내장 그래픽으로 본다. 게임은 램을 나눠 쓰므로 램으로만 정한다. */
const MIN_GPU_MB = 1536;
/** 게임과 전용 서버의 실행 파일. 런처와 BattlEye 실행기는 세지 않는다. */
const GAME_IMAGE_RE = /^arma3(server)?(profiling|diag)?(_x64)?\.exe$/i;

export type Sampler = (pids: readonly number[]) => Promise<Sample>;

function num(text: string | undefined): number {
  const v = Number(text);
  return Number.isFinite(v) ? v : 0;
}

function decode(text: string | undefined): string {
  return Buffer.from(text ?? '', 'base64').toString('utf8');
}

/** 헬퍼 출력을 풀이한다. 마지막 줄이 OK 가 아니면 던진다. */
export function parseSample(stdout: string, at: number): Sample {
  const lines = stdout.trimEnd().split(/\r?\n/);
  if (lines.pop() !== 'OK') throw new Error('컴퓨터 상태를 끝까지 읽지 못했다');
  const cards = new Map<string, { name: string; totalMB: number }>();
  const usedByCard = new Map<string, number>();
  const vram = new Map<string, { pid: number; needMB: number; nowMB: number }[]>();
  const games: SampledGame[] = [];
  const alive: ProcessRef[] = [];
  const sample: Sample = {
    at,
    cpuCount: 0,
    cpuPercent: 0,
    ram: { totalMB: 0, freeMB: 0, commitTotalMB: 0, commitFreeMB: 0 },
    gpu: null,
    foregroundPid: 0,
    inputIdleMs: 0,
    games,
    alive,
  };
  // 카운터의 인스턴스 이름은 luid_<높은 쪽>_<낮은 쪽>_phys_<n> 이다. 카드 하나로 모은다.
  const cardOf = (instance: string): string => instance.toLowerCase().replace(/_phys_\d+.*$/, '');
  for (const line of lines) {
    const f = line.split('\t');
    if (f[0] === 'CARD') cards.set(f[1]!.toLowerCase(), { totalMB: num(f[2]) / MB, name: decode(f[3]) });
    else if (f[0] === 'ADAPTER') {
      const card = cardOf(f[1]!);
      usedByCard.set(card, (usedByCard.get(card) ?? 0) + num(f[2]) / MB);
    } else if (f[0] === 'VRAM') {
      const card = cardOf(f[2]!);
      vram.set(card, [...(vram.get(card) ?? []), { pid: num(f[1]), needMB: num(f[3]) / MB, nowMB: num(f[4]) / MB }]);
    } else if (f[0] === 'GAME') {
      const image = f[3] ?? '';
      if (!GAME_IMAGE_RE.test(image)) continue;
      const role: GameRole = /^arma3server/i.test(image) ? 'server' : 'client';
      games.push({
        pid: num(f[1]),
        start: num(f[2]),
        image,
        role,
        ramMB: Math.round(num(f[4]) / MB),
        commitMB: Math.round(num(f[5]) / MB),
        cpuMs: num(f[6]),
        commandLine: decode(f[7]),
        vramMB: 0,
        vramNowMB: 0,
      });
    } else if (f[0] === 'PID') alive.push({ pid: num(f[1]), start: num(f[2]) });
    else if (f[0] === 'RAM') {
      const [total, free, commitTotal, commitFree] = f.slice(1).map((v) => Math.round(num(v) / MB));
      sample.ram = { totalMB: total ?? 0, freeMB: free ?? 0, commitTotalMB: commitTotal ?? 0, commitFreeMB: commitFree ?? 0 };
    } else if (f[0] === 'PERSON') {
      sample.foregroundPid = num(f[1]);
      sample.inputIdleMs = num(f[2]);
    } else if (f[0] === 'CPU') {
      sample.cpuCount = num(f[1]);
      sample.cpuPercent = num(f[2]);
    }
  }
  if (sample.ram.totalMB <= 0 || sample.cpuCount <= 0) throw new Error('컴퓨터 상태에 램이나 CPU 값이 없다');

  // 게임이 쓰는 카드를 고른다. 도는 게임이 없으면 전용 메모리가 가장 큰 카드다.
  const need = (card: string): number => (vram.get(card) ?? []).reduce((n, g) => n + g.needMB, 0);
  const picked = [...cards.entries()]
    .filter(([card, c]) => c.totalMB >= MIN_GPU_MB && usedByCard.has(card))
    .sort(([a, x], [b, y]) => need(b) - need(a) || y.totalMB - x.totalMB)[0];
  if (picked) {
    const [card, c] = picked;
    sample.gpu = { name: c.name, totalMB: Math.round(c.totalMB), usedMB: Math.round(usedByCard.get(card) ?? 0) };
    for (const g of games) {
      for (const v of vram.get(card) ?? []) {
        if (v.pid !== g.pid) continue;
        g.vramMB += Math.round(v.needMB);
        g.vramNowMB += Math.round(v.nowMB);
      }
    }
  }
  return sample;
}

let helper: ReturnType<typeof ensureCsHelper> | undefined;

async function runHelper(args: string[], timeout: number): Promise<string> {
  helper ??= ensureCsHelper({ prefix: 'arma-slots', source: SAMPLE_CS_SOURCE, references: [] });
  const binary = await helper;
  if ('error' in binary) {
    helper = undefined;
    throw new Error(binary.error);
  }
  const { stdout } = await execFileAsync(binary.exe, args, { encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 4 * MB });
  return stdout;
}

/** 이 컴퓨터를 한 번 읽는다. 헬퍼를 못 만들거나 못 돌리면 던진다. */
export const sampleComputer: Sampler = async (pids) => parseSample(await runHelper(pids.map(String), SAMPLE_TIMEOUT_MS), Date.now());

/**
 * pid 와 시작 시각이 모두 같은 프로세스만 끝낸다. 하나라도 살아 있으면 ok 가 false 다.
 * sparePerson 이면 사람이 앞에 두고 만지는 게임이 끼어 있을 때 하나도 끝내지 않는다.
 */
export async function killExact(targets: readonly ProcessRef[], sparePerson = false): Promise<{ ok: boolean; detail: string }> {
  if (targets.length === 0) return { ok: false, detail: '끌 게임이 없다' };
  const out = await runHelper([sparePerson ? 'kill-idle' : 'kill', ...targets.map((t) => `${t.pid}:${t.start}`)], 25_000);
  const lines = out.trimEnd().split(/\r?\n/);
  const done = lines.pop() === 'OK';
  invalidateProcCache();
  const failed = lines.filter((l) => l.startsWith('FAILED') || l.startsWith('BUSY'));
  return { ok: done && failed.length === 0, detail: lines.map((l) => l.replace('\t', ' ')).join(', ') };
}
