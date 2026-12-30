// crashAnalysis.ts: 덤프와 RPT 로 크래시 하나를 풀어 에이전트가 읽을 결과로 만든다.
//
// 확인한 사실만 적는다. 예외가 난 모듈과 호출 스택에 든 모드 DLL 은 알려 주지만 그것이 원인이라고 하지 않는다.
// 덤프나 RPT 한쪽을 못 읽어도 다른 쪽으로 만들고, 못 읽은 까닭을 problems 에 적는다.

import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { splitCommandLine } from '../cmdline.js';
import { readCrashRpt, rptCommandLine, type CrashRpt } from './crashRpt.js';
import { DumpReader, type DumpException, type DumpModule, type Minidump } from './minidump.js';
import { REGISTER_NAMES, StackWalker, readContext, type StackFrame } from './stackWalk.js';

/** mod: -mod 폴더의 DLL. game: Arma 설치 폴더. system: Windows 폴더. other: 그 밖(오버레이, 드라이버 등). */
export type ModuleKind = 'mod' | 'game' | 'system' | 'other';

export interface CrashFrame {
  /** 모듈+오프셋. 모듈 밖이면 주소. */
  at: string;
  kind: ModuleKind | 'unknown';
  symbol?: string;
  /** 스택에서 값으로 찾은 칸이라 이미 끝난 호출일 수 있다. */
  guessed?: true;
}

export interface CrashDump {
  path: string;
  sizeBytes: number;
  exception: {
    code: string;
    name: string;
    at: string;
    kind: ModuleKind | 'unknown';
    /** 잘못된 메모리 접근이면 무엇을 하려 했는지. */
    access?: string;
  } | null;
  thread: { id: number; name?: string; main: boolean } | null;
  /** 크래시한 스레드의 호출 스택. 맨 앞이 멈춘 자리다. */
  stack: CrashFrame[];
  registers?: Record<string, string>;
  /** 게임이 시작해서 크래시할 때까지. */
  uptimeSec?: number;
  /** 불러와 있던 모드 DLL 과 그 밖의 DLL. 게임과 Windows 의 것은 뺀다. */
  modules: { name: string; path: string; kind: ModuleKind; version?: string }[];
}

export interface CrashAnalysis {
  /** 한 문장 요약. */
  summary: string;
  /** 확인한 사실들. */
  findings: string[];
  dump: CrashDump | null;
  rpt: (CrashRpt & { path: string }) | null;
  /** 못 읽은 것과 그 까닭. */
  problems: string[];
}

const EXCEPTIONS: Record<number, string> = {
  0x80000003: 'BREAKPOINT',
  0xc0000005: 'ACCESS_VIOLATION',
  0xc0000006: 'IN_PAGE_ERROR',
  0xc0000017: 'NO_MEMORY',
  0xc000001d: 'ILLEGAL_INSTRUCTION',
  0xc0000094: 'INTEGER_DIVIDE_BY_ZERO',
  0xc00000fd: 'STACK_OVERFLOW',
  0xc0000374: 'HEAP_CORRUPTION',
  0xc0000409: 'STACK_BUFFER_OVERRUN',
  0xc0000602: 'FAIL_FAST',
  0xe06d7363: 'CPP_EXCEPTION',
  0xdead: 'ENGINE_FATAL_ERROR',
};
const ENGINE_FATAL = 0xdead;
const ACCESS: Record<string, string> = { '0': '읽기', '1': '쓰기', '8': '실행' };

const hex = (v: number | bigint): string => `0x${v.toString(16)}`;

/** 명령줄의 -mod 와 -serverMod 폴더들. 상대 경로는 게임 폴더 기준이다. */
export function modDirs(cmd: string | null, gameDir: string): string[] {
  if (!cmd) return [];
  return splitCommandLine(cmd)
    .flatMap((arg) => /^-(?:server)?mod=(.*)$/i.exec(arg)?.[1]?.split(';') ?? [])
    .map((d) => d.trim())
    .filter((d) => d !== '')
    .map((d) => path.win32.resolve(gameDir, d));
}

function under(file: string, dir: string): boolean {
  return file.toLowerCase().startsWith(dir.toLowerCase().replace(/[\\/]+$/, '') + '\\');
}

function classifier(dump: Minidump, cmd: string | null): (m: DumpModule | null) => ModuleKind | 'unknown' {
  const gameDir = path.win32.dirname(dump.modules[0]?.path ?? '');
  const mods = modDirs(cmd, gameDir);
  const windows = process.env.SystemRoot ?? 'C:\\Windows';
  return (m) => {
    if (!m) return 'unknown';
    // 명령줄을 모르면 폴더 이름이 @ 로 시작하는 것을 모드로 본다. 모드는 게임 폴더 안에도 놓인다.
    if (mods.some((d) => under(m.path, d)) || /\\(@|!Workshop\\)/i.test(m.path)) return 'mod';
    if (under(m.path, windows)) return 'system';
    return gameDir && under(m.path, gameDir) ? 'game' : 'other';
  };
}

function frameAt(address: bigint, m: DumpModule | null): string {
  return m ? `${m.name}+${hex(address - m.base)}` : hex(address);
}

function accessOf(e: DumpException): string | undefined {
  if (e.code !== 0xc0000005 || e.params.length < 2) return undefined;
  const what = ACCESS[String(e.params[0])];
  return what ? `${hex(e.params[1]!)} ${what}` : undefined;
}

export async function analyzeDump(file: string, cmd: string | null): Promise<CrashDump> {
  const reader = await DumpReader.open(file);
  try {
    const dump = await reader.parse();
    const kind = classifier(dump, cmd);
    const ex = dump.exception;
    const thread = ex ? dump.threads.find((t) => t.id === ex.threadId) : undefined;
    const cpu = ex && dump.x64 ? readContext(await reader.context(ex.context)) : null;
    const memory = thread ? await reader.stack(dump, thread) : null;
    let frames: StackFrame[] = [];
    if (thread && cpu && memory) {
      const walker = new StackWalker(dump.modules, thread.stackStart, memory);
      try {
        frames = await walker.walk(cpu);
      } finally {
        await walker.close();
      }
    }
    const faultModule = ex ? (dump.modules.find((m) => ex.address >= m.base && ex.address < m.base + BigInt(m.size)) ?? null) : null;
    const access = ex ? accessOf(ex) : undefined;
    return {
      path: file,
      sizeBytes: dump.sizeBytes,
      exception: ex && {
        code: hex(ex.code),
        name: EXCEPTIONS[ex.code] ?? 'UNKNOWN',
        at: frameAt(ex.address, faultModule),
        kind: kind(faultModule),
        ...(access ? { access } : {}),
      },
      thread: ex && { id: ex.threadId, ...(dump.threadName ? { name: dump.threadName } : {}), main: dump.threads[0]?.id === ex.threadId },
      stack: frames.map((f) => ({
        at: frameAt(f.address, f.module),
        kind: kind(f.module),
        ...(f.symbol ? { symbol: f.symbol } : {}),
        ...(f.scanned ? { guessed: true as const } : {}),
      })),
      ...(cpu ? { registers: Object.fromEntries([['rip', hex(cpu.rip)], ...REGISTER_NAMES.map((n, i) => [n, hex(cpu.regs[i]!)])]) } : {}),
      ...(dump.processStart ? { uptimeSec: Math.max(0, Math.round((dump.time - dump.processStart) / 1000)) } : {}),
      modules: dump.modules
        .map((m) => ({ name: m.name, path: m.path, kind: kind(m) as ModuleKind, ...(m.version ? { version: m.version } : {}) }))
        .filter((m) => m.kind === 'mod' || m.kind === 'other')
        .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'mod' ? -1 : 1)),
    };
  } finally {
    await reader.close();
  }
}

function describe(dump: CrashDump | null, rpt: CrashRpt | null): { summary: string; findings: string[] } {
  const findings: string[] = [];
  const ex = dump?.exception;
  const fatal = ex?.code === hex(ENGINE_FATAL) || /^0*DEAD\b/i.test(rpt?.exception ?? '');
  let summary: string;
  if (fatal) {
    summary = rpt?.errorMessage
      ? `게임 엔진이 치명 오류로 스스로 멈춤: ${rpt.errorMessage.replace(/\.$/, '')}`
      : '게임 엔진이 치명 오류로 스스로 멈춤(0xdead). RPT 에서 ErrorMessage 줄을 못 찾음';
  } else if (ex) {
    summary = `${ex.name}(${ex.code}): ${ex.at}${ex.access ? ` 에서 ${ex.access}` : ''}`;
  } else {
    summary = rpt?.exception ? `예외 ${rpt.exception}` : '예외를 못 읽음';
  }
  if (fatal && rpt?.errorContext) findings.push(`그 오류를 내며 하던 일: ${rpt.errorContext}`);
  const mod = dump?.stack.find((f) => f.kind === 'mod');
  const pathOf = (at: string): string => dump?.modules.find((m) => at.startsWith(`${m.name}+`))?.path ?? at;
  if (ex?.kind === 'mod') findings.push(`예외가 모드 DLL 안에서 났다: ${ex.at} (${pathOf(ex.at)})`);
  else if (mod) findings.push(`크래시한 스레드의 호출 스택에 모드 DLL 이 있다: ${mod.at} (${pathOf(mod.at)})${mod.guessed ? '. 이미 끝난 호출일 수 있다' : ''}`);
  else if (dump && dump.stack.length > 0) findings.push('크래시한 스레드의 호출 스택에 모드 DLL 이 없다');
  if (ex?.kind === 'unknown') findings.push(`멈춘 주소 ${ex.at} 는 어느 모듈에도 없다. 잘못된 함수 주소를 불렀다`);
  if (dump?.thread) findings.push(`크래시한 스레드: ${dump.thread.id}${dump.thread.name ? ` ${dump.thread.name}` : ''}${dump.thread.main ? ' (메인 스레드)' : ''}`);
  if (dump?.uptimeSec !== undefined) findings.push(`게임을 켠 지 ${dump.uptimeSec}초 뒤에 크래시했다`);
  if (rpt?.mission || rpt?.world) findings.push(`미션 ${rpt.mission || '(없음)'}, 맵 ${rpt.world || '(없음)'}`);
  if (rpt?.lastExec) findings.push(`크래시 전 마지막 exec: ${rpt.lastExec}`);
  if (rpt && rpt.scriptErrors.length > 0) findings.push(`크래시 전 마지막 SQF 오류: ${rpt.scriptErrors.at(-1)!.split('\n').at(-1)}`);
  return { summary, findings };
}

export async function analyzeCrash(src: { mdmp?: string; rpt?: string; cmd?: string | null }): Promise<CrashAnalysis> {
  const problems: string[] = [];
  const attempt = async <T>(what: string, file: string | undefined, fn: (file: string) => Promise<T>): Promise<T | null> => {
    if (!file) {
      problems.push(`${what}를 찾지 못했다`);
      return null;
    }
    try {
      return await fn(file);
    } catch (e) {
      problems.push(`${what}를 읽지 못했다(${file}): ${(e as Error).message}`);
      return null;
    }
  };
  const cmd = src.cmd ?? (src.rpt ? await rptCommandLine(src.rpt) : null);
  const [dump, rpt] = await Promise.all([
    attempt('덤프', src.mdmp, (f) => analyzeDump(f, cmd)),
    attempt('RPT', src.rpt, async (f) => ({ path: f, ...(await readCrashRpt(f)) })),
  ]);
  return { ...describe(dump, rpt), dump, rpt, problems };
}

const DUMP_RE = /^arma3.*\.mdmp$/i;
/** 게임이 멈춘 것을 엔진이 알아채고 쓴 덤프. 크래시가 아니다. */
const FROZEN_RE = /FROZEN\d*\.mdmp$/i;
/** 엔진은 덤프를 다 쓴 뒤 Crash Reporter 를 띄운다. */
const DUMP_WINDOW_MS = 60_000;

/** 덤프와 같은 실행의 RPT 이름. 같은 이름의 덤프가 이미 있으면 엔진이 뒤에 숫자를 붙이므로 RPT 이름은 그 앞부분이다. */
function rptNameOf(dump: string, names: readonly string[]): string | undefined {
  const base = dump.toLowerCase();
  return names
    .filter((n) => n.toLowerCase().endsWith('.rpt') && base.startsWith(n.slice(0, -4).toLowerCase()))
    .sort((a, b) => b.length - a.length)[0];
}

/** 덤프 옆에 놓인 같은 실행의 RPT. */
export async function rptBeside(mdmp: string): Promise<string | undefined> {
  const dir = path.dirname(mdmp);
  const name = rptNameOf(path.basename(mdmp), await readdir(dir).catch(() => []));
  return name ? path.join(dir, name) : undefined;
}

/** dir 에서 crashedAt 에 난 크래시의 덤프와 RPT. Crash Reporter 창이 없는 전용 서버는 이것으로만 찾는다. */
export async function findCrashFiles(dir: string, crashedAt: number): Promise<{ mdmp?: string; rpt?: string }> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return {};
  }
  let best: { name: string; at: number } | null = null;
  for (const name of names) {
    if (!DUMP_RE.test(name) || FROZEN_RE.test(name)) continue;
    const at = await stat(path.join(dir, name)).then((s) => s.mtimeMs, () => 0);
    if (Math.abs(crashedAt - at) <= DUMP_WINDOW_MS && (!best || at > best.at)) best = { name, at };
  }
  if (!best) return {};
  const rpt = rptNameOf(best.name, names);
  return { mdmp: path.join(dir, best.name), ...(rpt ? { rpt: path.join(dir, rpt) } : {}) };
}
