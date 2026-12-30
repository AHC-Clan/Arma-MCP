// crash.ts: arma-mcp crash. arma_crash 한 번으로 크래시한 게임의 덤프와 RPT 요약을 읽기 좋게 찍는다.

import { flagOption, normalizeGamePath, parseCommandArgs, stringOption } from '../args.js';
import type { CliCommand, CliContext } from '../context.js';
import { EXIT, usageError } from '../errors.js';
import { clockTime, isRecord, jsonLine, num, readToolResult, str, toolExitCode } from '../render.js';

type Json = Record<string, unknown>;

const RPT_LINES = 12;

const USAGE = `arma-mcp crash [ID] [--dump PATH] [--list] [--full] [--json]

크래시한 게임의 덤프와 RPT 를 푼 결과를 찍는다. ID 가 없으면 고른 스택의 마지막 크래시다.
멈춘 모듈, 호출 스택, 엔진이 적은 치명 오류, 크래시 전 마지막 exec 와 SQF 오류, RPT 마지막 줄이 나온다.

  ID            크래시 id. status 의 crash 줄과 --list 에 있다
  --dump PATH   기록에 없는 .mdmp 파일을 푼다. 게임 기계의 절대 경로다
  --list        최근 크래시를 모든 스택에서 한 줄씩 찍는다
  --full        레지스터와 불러온 모듈의 경로까지 찍는다
  --json        도구 JSON 을 한 줄로 찍는다

종료 코드는 크래시를 찍었으면 0, 본 크래시가 없거나 읽지 못했으면 1 이다. --list 는 늘 0 이다.`;

const list = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isRecord) : []);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

export function crashListLines(json: Json): string[] {
  return list(json.recent).map((c) => `${str(c.id)}  스택 ${str(c.stack)}  ${str(c.summary) || '덤프를 푸는 중'}`);
}

export function renderCrash(json: Json): string[] {
  const lines: string[] = [];
  const crash = isRecord(json.crash) ? json.crash : null;
  if (crash) lines.push(`crash    ${str(crash.id)}, 스택 ${str(crash.stack)}, pid ${num(crash.pid)}, ${clockTime(str(crash.crashedAt))}`);
  lines.push(`summary  ${str(json.summary) || '덤프와 RPT 를 풀지 못했다'}`);
  for (const f of strings(json.findings)) lines.push(`         ${f}`);
  const dump = isRecord(json.dump) ? json.dump : null;
  const frames = list(dump?.stack);
  if (frames.length > 0) {
    lines.push('stack');
    for (const f of frames) {
      const symbol = str(f.symbol) ? `  ${str(f.symbol)}` : '';
      lines.push(`  ${str(f.kind).padEnd(7)} ${str(f.at)}${symbol}${f.guessed === true ? '  (추정)' : ''}`);
    }
  }
  const mods = [...list(dump?.modModules), ...list(dump?.modules)];
  if (mods.length > 0) {
    lines.push('dll');
    for (const m of mods) lines.push(`  ${str(m.name)}${str(m.version) ? ` ${str(m.version)}` : ''}  ${str(m.path)}`);
  }
  if (isRecord(dump?.registers)) {
    lines.push(`regs     ${Object.entries(dump.registers).map(([k, v]) => `${k}=${String(v)}`).join(' ')}`);
  }
  const rpt = isRecord(json.rpt) ? json.rpt : null;
  for (const e of strings(rpt?.scriptErrors)) lines.push('sqf 오류', ...e.split('\n').map((l) => `  ${l}`));
  const last = strings(rpt?.lastLines).slice(-RPT_LINES);
  if (last.length > 0) lines.push('rpt 마지막 줄', ...last.map((l) => `  ${l}`));
  if (dump) lines.push(`mdmp     ${str(dump.path)}`);
  if (rpt) lines.push(`rpt      ${str(rpt.path)}`);
  for (const f of strings(json.deletedFiles)) lines.push(`지워짐   ${f}`);
  for (const p of strings(json.problems)) lines.push(`못 읽음  ${p}`);
  return lines;
}

async function run(argv: string[], ctx: CliContext): Promise<number> {
  const { values, positionals } = parseCommandArgs('crash', argv, {
    dump: { type: 'string' },
    list: { type: 'boolean' },
    full: { type: 'boolean' },
    json: { type: 'boolean' },
  });
  if (flagOption(values, 'help')) {
    ctx.out(USAGE);
    return EXIT.ok;
  }
  if (positionals.length > 1) throw usageError(`crash 는 id 하나만 받는다: ${positionals.join(' ')}`);
  const [id] = positionals;
  const dump = stringOption(values, 'dump');
  const listOnly = flagOption(values, 'list');
  if ([id !== undefined, dump !== undefined, listOnly].filter(Boolean).length > 1) {
    throw usageError('ID, --dump, --list 는 하나만 쓴다.');
  }
  const args: Json = {
    ...(id !== undefined ? { id } : {}),
    ...(dump !== undefined ? { mdmp: normalizeGamePath(dump, '--dump', ctx.gamePaths) } : {}),
    ...(flagOption(values, 'full') ? { full: true } : {}),
  };
  return ctx.withSession(async (session) => {
    const payload = readToolResult(await session.call('arma_crash', args));
    if (payload.isError || !isRecord(payload.json)) {
      ctx.err(`arma_crash 실패: ${payload.text}`);
      return EXIT.failure;
    }
    const json = payload.json;
    const asJson = flagOption(values, 'json');
    if (asJson) ctx.out(jsonLine(payload));
    if (listOnly) {
      const lines = crashListLines(json);
      if (!asJson) for (const line of lines.length > 0 ? lines : ['본 크래시가 없다']) ctx.out(line);
      return EXIT.ok;
    }
    if (json.crash === null) {
      ctx.err(`${str(json.note)}.`);
      for (const line of crashListLines(json)) ctx.err(`  ${line}`);
      return EXIT.failure;
    }
    const code = toolExitCode(payload);
    if (code !== EXIT.ok) ctx.err(`crash 실패: ${str(json.error)}`);
    else if (!asJson) for (const line of renderCrash(json)) ctx.out(line);
    return code;
  });
}

export const crashCommand: CliCommand = {
  name: 'crash',
  summary: '크래시한 게임의 덤프와 RPT 요약을 본다',
  usage: USAGE,
  run,
};
