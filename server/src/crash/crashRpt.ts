// crashRpt.ts: 크래시한 게임의 RPT 끝에서 엔진이 적은 크래시 내용과 그 직전 기록을 뽑는다.
//
// 엔진은 크래시하면 RPT 끝에 Exception code 로 시작하는 묶음을 적고, 그다음에 Crash Reporter 를 띄운다.
// 엔진이 스스로 멈춘 크래시(0xDEAD)는 예외에 까닭이 없다. 까닭은 그 앞의 ErrorMessage 줄에만 있다.

import { open } from 'node:fs/promises';
import { extractErrorBlocks } from '../rpt/rptReader.js';

/** RPT 는 수십 MB 가 된다. 끝에서 이만큼만 본다. */
const TAIL_BYTES = 2 * 1024 * 1024;
const LAST_LINES = 30;
const SCRIPT_ERRORS = 3;
const LINE_MAX = 400;
const TIMESTAMP_RE = /^\s*\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\s+/;
const CONTEXT_RE = /➥ Context: (.+)$/;
/** RPT 머리의 게임 명령줄. */
const COMMAND_RE = /^== (".*arma3[^"\\]*\.exe".*)$/im;
const HEAD_BYTES = 64 * 1024;
const EXEC_RE = /"\[ArmaMCP\] \[EXEC\] mode=/;

export interface CrashRpt {
  /** 엔진이 적은 예외와 문제 주소. 묶음이 없으면 없다. */
  exception?: string;
  faultAddress?: string;
  mission?: string;
  world?: string;
  gameVersion?: string;
  mods?: string;
  /** 엔진이 스스로 멈춘 까닭(마지막 ErrorMessage 줄). */
  errorMessage?: string;
  /** 그 오류를 내며 하던 일(ErrorMessage 바로 앞의 Context 줄). */
  errorContext?: string;
  /** 크래시 앞에 마지막으로 실행한 arma_exec 의 기록. */
  lastExec?: string;
  /** 크래시 앞의 마지막 SQF 오류 묶음들. 오래된 것이 앞이다. */
  scriptErrors: string[];
  /** 크래시 앞의 마지막 줄들. 시각만 다른 같은 줄이 이어지면 하나로 줄인다. */
  lastLines: string[];
}

function clip(line: string): string {
  return line.length > LINE_MAX ? `${line.slice(0, LINE_MAX)}...` : line;
}

function lastIndex(lines: readonly string[], re: RegExp): number {
  let i = lines.length - 1;
  while (i >= 0 && !re.test(lines[i]!)) i--;
  return i;
}

function collapse(lines: readonly string[]): string[] {
  const out: { line: string; key: string; count: number }[] = [];
  for (const line of lines) {
    const key = line.replace(TIMESTAMP_RE, '');
    const prev = out.at(-1);
    if (prev?.key === key) prev.count++;
    else out.push({ line, key, count: 1 });
  }
  return out.slice(-LAST_LINES).map((x) => clip(x.line) + (x.count > 1 ? ` (${x.count}번)` : ''));
}

export function parseCrashRpt(text: string): CrashRpt {
  const lines = text.split(/\r?\n/);
  let at = lastIndex(lines, /^Exception code:/);
  const block = at < 0 ? [] : lines.slice(at);
  const field = (name: string): string | undefined => {
    const line = block.find((l) => l.startsWith(`${name}:`) || l.startsWith(`${name} `));
    return line?.slice(name.length).replace(/^:/, '').trim() || undefined;
  };
  // 묶음 앞의 ===, --- 줄은 뺀다.
  while (at > 0 && /^[=-]{5,}$/.test(lines[at - 1]!)) at--;
  const before = (at < 0 ? lines : lines.slice(0, at)).filter((l) => l.trim() !== '');
  const errorAt = lastIndex(before, /\bErrorMessage: /);
  const error = before[errorAt]?.replace(/^.*?\bErrorMessage: /, '').trim();
  // 엔진은 같은 오류를 두 번 적고 그 사이에 Context 줄을 넣는다.
  const context = before.slice(Math.max(0, errorAt - 3), Math.max(0, errorAt)).map((l) => CONTEXT_RE.exec(l)?.[1]).filter(Boolean).at(-1);
  const exec = before[lastIndex(before, EXEC_RE)]?.trim();
  const out: CrashRpt = { scriptErrors: [], lastLines: collapse(before) };
  const set = <K extends 'exception' | 'faultAddress' | 'mission' | 'world' | 'gameVersion' | 'mods' | 'errorMessage' | 'errorContext' | 'lastExec'>(key: K, value: string | undefined): void => {
    if (value) out[key] = clip(value);
  };
  set('exception', field('Exception code'));
  set('faultAddress', field('Fault address'));
  set('mission', field('file'));
  set('world', field('world'));
  set('gameVersion', field('Version'));
  set('mods', field('Mods'));
  set('errorMessage', error);
  set('errorContext', context);
  set('lastExec', exec);
  return out;
}

/** RPT 머리에 적힌 게임 명령줄. 못 찾으면 null. */
export async function rptCommandLine(file: string): Promise<string | null> {
  try {
    const fh = await open(file, 'r');
    try {
      const buf = Buffer.alloc(HEAD_BYTES);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      return COMMAND_RE.exec(buf.toString('utf8', 0, bytesRead))?.[1]?.trim() ?? null;
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

export async function readCrashRpt(file: string): Promise<CrashRpt> {
  const fh = await open(file, 'r');
  let start: number;
  let text: string;
  try {
    const { size } = await fh.stat();
    start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    const { bytesRead } = await fh.read(buf, 0, buf.length, start);
    text = buf.toString('utf8', 0, bytesRead);
  } finally {
    await fh.close();
  }
  if (start > 0) text = text.slice(text.indexOf('\n') + 1);
  const out = parseCrashRpt(text);
  const { errors } = await extractErrorBlocks(file, start);
  out.scriptErrors = errors.slice(-SCRIPT_ERRORS).map((e) => e.block.map((l) => clip(l.trim())).join('\n'));
  return out;
}
