// missionRecompile.ts — 시험 미션 description.ext 에 allowFunctionsRecompile = 1; 을 둔다.
//
// 이 줄이 있으면 함수 라이브러리가 CfgFunctions 함수(애드온 함수 포함)를 미션 안에서 final 이 아닌
// 복사본으로 둔다(Arma 3 2.22 initFunctions.sqf 의 _compileFinal). 그래서 arma_recompile 이
// 게임을 다시 켜지 않고 고친 함수를 바꿔 끼울 수 있다. 값은 미션을 불러올 때 읽힌다.
//
// 사람이 만든 미션은 고치지 않는다. 그대로 서버에 올라가면 누구나 함수를 덮어쓸 수 있기 때문이다.
// 데몬의 시험 미션 폴더(~/.arma-mcp/missions, <stacks.root>\<스택>\missions) 아래에 있거나
// 스캐폴드가 쓴 author = "arma-mcp" 표시가 있는 미션만 고친다.

import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { Config } from '../config.js';
import { resolveStacksRoot } from '../config.js';
import { sanitizeSqf } from '../exec/sanitize.js';

export const RECOMPILE_LINE = 'allowFunctionsRecompile = 1;';
/** arma_recompile 이 미션 폴더 안에 복사본을 두는 폴더. */
export const RECOMPILE_STAGE_DIR = 'arma_mcp_recompile';
/** 데몬이 만든 복사본 폴더에 두는 표시 파일. 이 파일이 있는 폴더만 지운다. */
export const RECOMPILE_STAGE_MARKER = '.arma-mcp-stage';
export const RECOMPILE_COMMENT =
  '// arma-mcp: 게임을 다시 켜지 않고 함수를 바꿔 끼울 수 있게 한다(arma_recompile).';

/**
 * 실행 결과에 싣는 상태.
 * on: 이미 켜져 있다. added: 이번에 넣었다. off: 미션이 0 으로 정해 두어 그대로 두었다.
 * not-test-mission: 꺼져 있지만 데몬의 시험 미션이 아니라 고치지 않았다. error: 넣으려다 쓰지 못했다.
 */
export type FunctionsRecompileState = 'on' | 'added' | 'off' | 'not-test-mission' | 'error';

const SETTING_RE = /(?:^|[\s;{}])allowFunctionsRecompile\s*=\s*([^;]*);/i;
const INCLUDE_RE = /^[ \t]*#[ \t]*include[ \t]+["<]([^">]+)[">]/gim;
const SIGNATURE_RE = /(?:^|[\s;{}])author\s*=\s*"arma-mcp"\s*;/i;
// stackContext.ts 의 STACK_ID_RE 와 같다. 그 모듈은 이 모듈을 거꾸로 불러 여기서 가져오지 않는다.
const STACK_ID_RE = /^[a-z0-9][a-z0-9_]{0,15}$/;
const INCLUDE_DEPTH = 8;

/** 주석을 뺀 description.ext 글에서 allowFunctionsRecompile 값. 없으면 undefined 다. */
export function recompileValueIn(text: string): boolean | undefined {
  const stripped = sanitizeSqf(text).code;
  const m = SETTING_RE.exec(stripped);
  if (!m) return undefined;
  const raw = (m[1] ?? '').trim().replace(/^"|"$/g, '').toLowerCase();
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0;
}

/** description.ext 와 그 파일이 미션 안에서 include 하는 파일(여러 단)에서 값을 찾는다. */
export function missionRecompileValue(missionDir: string): boolean | undefined {
  const seen = new Set<string>();
  const visit = (file: string, depth: number): boolean | undefined => {
    const key = file.toLowerCase();
    if (seen.has(key) || depth > INCLUDE_DEPTH || !existsSync(file)) return undefined;
    seen.add(key);
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      return undefined;
    }
    const own = recompileValueIn(text);
    if (own !== undefined) return own;
    for (const m of sanitizeSqf(text.replace(/^\uFEFF/, '')).code.matchAll(INCLUDE_RE)) {
      const target = (m[1] ?? '').replace(/\//g, '\\');
      if (target.startsWith('\\')) continue;
      const included = path.resolve(path.dirname(file), target);
      if (!isInside(included, missionDir)) continue;
      const value = visit(included, depth + 1);
      if (value !== undefined) return value;
    }
    return undefined;
  };
  return visit(path.join(missionDir, 'description.ext'), 0);
}

/** 데몬이 만든 시험 미션인가. 정션을 푼 실제 폴더 자리나 스캐폴드 표시로 가른다. */
export function isTestMission(cfg: Config, missionDir: string): boolean {
  const dir = realDir(missionDir);
  const parent = path.dirname(dir);
  if (samePath(parent, realDir(path.join(homedir(), '.arma-mcp', 'missions')))) return true;
  // <stacks.root>\<스택>\missions\<미션>. 스택 이름 규칙에 맞는 폴더만 스택이다.
  const stackDir = path.dirname(parent);
  if (
    path.basename(parent).toLowerCase() === 'missions' &&
    STACK_ID_RE.test(path.basename(stackDir)) &&
    samePath(path.dirname(stackDir), realDir(resolveStacksRoot(cfg)))
  ) {
    return true;
  }
  return hasSignature(path.join(dir, 'description.ext')) || hasSignature(path.join(dir, 'mission.sqm'));
}

/**
 * 시험 미션이면 description.ext 에 allowFunctionsRecompile = 1; 을 넣는다. 파일이 없으면 만든다.
 * 이미 정해 둔 값은 바꾸지 않는다. 쓰지 못하면 error 를 싣는다.
 */
export function ensureTestMissionRecompile(
  cfg: Config,
  missionDir: string,
): { state: FunctionsRecompileState; error?: string } {
  const value = missionRecompileValue(missionDir);
  if (value === true) return { state: 'on' };
  if (value === false) return { state: 'off' };
  if (!isTestMission(cfg, missionDir)) return { state: 'not-test-mission' };
  const file = path.join(missionDir, 'description.ext');
  try {
    const raw = existsSync(file) ? readFileSync(file, 'utf8') : '';
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const lead = raw === '' ? '' : raw.endsWith('\n') ? eol : eol + eol;
    writeFileSync(file, raw + lead + RECOMPILE_COMMENT + eol + RECOMPILE_LINE + eol, 'utf8');
    return { state: 'added' };
  } catch (e) {
    return { state: 'error', error: `description.ext 에 ${RECOMPILE_LINE} 을 넣지 못했다: ${(e as Error).message}` };
  }
}

/** 데몬이 만든 복사본 폴더인가. 표시 파일로 가른다. */
export function isDaemonStage(dir: string): boolean {
  return existsSync(path.join(dir, RECOMPILE_STAGE_MARKER));
}

/**
 * arma_recompile 이 남긴 복사본을 지운다. 표시 파일이 있는 폴더만 지운다.
 * 미션이 도는 동안 게임이 읽은 파일을 잠가 그때는 못 지운다. 그래서 게임을 띄우기 전에 부른다.
 * 지우지 못한 것이 있으면 false 다.
 */
export function clearRecompileStage(missionDir: string): boolean {
  const base = path.join(missionDir, RECOMPILE_STAGE_DIR);
  if (!existsSync(base)) return true;
  let clean = true;
  try {
    for (const name of readdirSync(base)) {
      const dir = path.join(base, name);
      if (!isDaemonStage(dir)) continue;
      try {
        // 게임을 끈 직후에는 잠금이 잠깐 남는다(실게임에서 끈 바로 뒤 지우기가 실패했다).
        rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
      } catch {
        clean = false;
        // 잠기지 않은 표시 파일은 먼저 지워졌을 수 있다. 다시 써야 다음 실행이 지운다.
        try {
          if (existsSync(dir)) writeFileSync(path.join(dir, RECOMPILE_STAGE_MARKER), '{"expires":0}', 'utf8');
        } catch {
          // 표시를 못 쓰면 그 폴더는 남는다.
        }
      }
    }
    if (readdirSync(base).length === 0) rmSync(base, { recursive: true, force: true });
  } catch {
    return false;
  }
  return clean;
}

function hasSignature(file: string): boolean {
  if (!existsSync(file)) return false;
  let fd: number | undefined;
  try {
    // 큰 mission.sqm 도 앞부분만 본다. ScenarioData 는 앞쪽에 있다.
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(65536);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return SIGNATURE_RE.test(sanitizeSqf(buf.subarray(0, n).toString('utf8')).code);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function realDir(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

function norm(p: string): string {
  return path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
}

function samePath(a: string, b: string): boolean {
  return norm(a) === norm(b);
}

function isInside(child: string, parent: string): boolean {
  const c = norm(child);
  const p = norm(parent);
  return c.startsWith(p + '\\') || c.startsWith(p + '/');
}
