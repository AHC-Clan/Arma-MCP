// sources.ts — arma_recompile 이 게임에 넘길 SQF 파일과 그 #include 를 모은다.
//
// 게임은 디스크의 아무 경로나 읽지 못한다(-filePatching 없이 절대 경로는 fileExists 도 거짓이다).
// 미션 폴더 안의 파일은 미션이 도는 중에 새로 넣어도 읽는다. 그래서 고친 파일과 그 파일이
// 상대 경로로 include 하는 헤더를 같은 상대 배치로 미션 폴더에 복사해 거기서 컴파일한다.
//
// \ 로 시작하는 include 는 게임 안 경로다(로드된 PBO). 복사하지 않고 게임에서 fileExists 로 확인한다.
// 없는 include 를 preprocess 하면 게임이 0xDEAD 로 꺼지므로 컴파일 전에 모두 확인한다.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/** 한 번에 바꿀 함수 파일 수. */
export const MAX_FUNCTION_FILES = 200;
/** 복사할 파일 수(함수 파일과 상대 include). */
export const MAX_COPY_FILES = 600;
/** 복사할 파일 전체 크기. */
export const MAX_COPY_BYTES = 16 * 1024 * 1024;
/** 게임 안 경로 끝 조각을 몇 개까지 견주는가. */
export const TAIL_SEGMENTS = 8;

export interface PlanFile {
  /** 함수 파일 절대 경로. */
  source: string;
  /** root 기준 상대 경로(\ 구분). */
  rel: string;
  /** 호출이 준 함수 이름. */
  name?: string;
  /** $PBOPREFIX$ 나 HEMTT project.toml 로 구한 게임 안 경로. 소문자이고 앞 \ 가 없다. */
  vfsPath?: string;
  /** 경로 끝 조각. 소문자, 파일 이름부터 거꾸로. */
  tail: string[];
}

export interface SourcePlan {
  /** 복사할 파일 모두의 공통 상위 폴더. */
  root: string;
  files: PlanFile[];
  /** 미션 폴더로 복사할 파일(함수 파일과 상대 include). rel 은 root 기준이다. data 는 include 를 검사한 그 바이트다. */
  copies: { source: string; rel: string; bytes: number; data: Buffer }[];
  /** 게임 안에서 있는지 확인할 절대 include. */
  vfsIncludes: string[];
  totalBytes: number;
}

export type PlanResult = { ok: true; plan: SourcePlan } | { ok: false; error: string };

const INCLUDE_LINE_RE = /^[ \t]*#[ \t]*include\b.*$/gim;
const INCLUDE_ONE_RE = /^#[ \t]*include[ \t]*["<]([^">]+)[">]/i;
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * 입력 경로를 함수 파일 목록으로 풀고 include 를 따라가 복사 계획을 세운다.
 * 폴더는 바로 아래의 fn_*.sqf 로 푼다. names 는 files 와 같은 순서의 함수 이름이다.
 */
export function planSources(inputs: readonly string[], names?: readonly string[]): PlanResult {
  if (inputs.length === 0) return { ok: false, error: 'files 가 비었다' };
  if (names && names.length !== inputs.length) {
    return { ok: false, error: `functions(${names.length}개)는 files(${inputs.length}개)와 개수가 같아야 한다` };
  }
  const functionFiles: { source: string; name?: string }[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < inputs.length; i++) {
    const raw = (inputs[i] ?? '').trim();
    if (!path.isAbsolute(raw)) return { ok: false, error: `절대 경로가 아니다: ${raw}` };
    const full = path.resolve(raw);
    if (!existsSync(full)) return { ok: false, error: `없는 경로: ${full}` };
    const name = names?.[i]?.trim();
    if (name !== undefined && !NAME_RE.test(name)) {
      return { ok: false, error: `함수 이름이 SQF 변수 이름이 아니다: ${name}` };
    }
    const entries: string[] = [];
    if (statSync(full).isDirectory()) {
      if (name !== undefined) return { ok: false, error: `functions 를 줄 때는 폴더를 줄 수 없다: ${full}` };
      const found = readdirSync(full)
        .filter((f) => /^fn_.+\.sqf$/i.test(f))
        .sort()
        .map((f) => path.join(full, f))
        .filter((f) => statSync(f).isFile());
      if (found.length === 0) return { ok: false, error: `폴더에 fn_*.sqf 가 없다: ${full}` };
      entries.push(...found);
    } else {
      if (!/\.sqf$/i.test(full)) return { ok: false, error: `.sqf 파일이 아니다: ${full}` };
      entries.push(full);
    }
    for (const entry of entries) {
      // 같은 파일이라도 다른 함수 이름이면 따로 둔다.
      const key = `${entry.toLowerCase()}\0${name ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      functionFiles.push({ source: entry, ...(name !== undefined ? { name } : {}) });
    }
  }
  if (functionFiles.length > MAX_FUNCTION_FILES) {
    return { ok: false, error: `함수 파일이 ${functionFiles.length}개다. 한 번에 ${MAX_FUNCTION_FILES}개까지 바꾼다` };
  }

  // include 를 따라간다. 상대 include 는 디스크에 있어야 한다.
  const closure = new Map<string, { file: string; data: Buffer }>();
  const vfs = new Map<string, string>();
  // 상대 include 가 지나가는 폴더. "..\\functions\\x.hpp" 는 한 단 위를 거치므로 그 폴더까지 복사 배치에 넣는다.
  const anchors: string[] = [];
  const queue = functionFiles.map((f) => f.source);
  let totalBytes = 0;
  while (queue.length > 0) {
    const file = queue.shift()!;
    const key = file.toLowerCase();
    if (closure.has(key)) continue;
    if (closure.size >= MAX_COPY_FILES) {
      return { ok: false, error: `복사할 파일이 ${MAX_COPY_FILES}개를 넘는다` };
    }
    let data: Buffer;
    try {
      data = readFileSync(file);
    } catch (e) {
      return { ok: false, error: `읽지 못했다: ${file}: ${(e as Error).message}` };
    }
    closure.set(key, { file, data });
    totalBytes += data.length;
    if (totalBytes > MAX_COPY_BYTES) {
      return { ok: false, error: `복사할 파일이 ${MAX_COPY_BYTES} 바이트를 넘는다` };
    }
    const inc = scanIncludes(data.toString('utf8'));
    if (inc.bad.length > 0) {
      return {
        ok: false,
        error:
          `${file} 의 "${inc.bad[0]}" 를 읽지 못했다. 따옴표나 꺾쇠로 감싼 경로만 미리 확인할 수 있다. ` +
          '확인하지 못한 include 를 게임이 읽으면 게임이 꺼질 수 있어 컴파일하지 않았다',
      };
    }
    for (const target of inc.targets) {
      const t = target.replace(/\//g, '\\');
      if (t.startsWith('\\')) {
        if (!vfs.has(t.toLowerCase())) vfs.set(t.toLowerCase(), t);
        continue;
      }
      const from = path.dirname(file);
      const resolved = path.resolve(from, t);
      if (!existsSync(resolved) || !statSync(resolved).isFile()) {
        return {
          ok: false,
          error:
            `${file} 의 #include "${target}" 를 찾지 못했다(${resolved}). ` +
            '없는 include 를 게임이 읽으면 게임이 꺼지므로 컴파일하지 않았다',
        };
      }
      anchors.push(shallowestDir(from, t));
      queue.push(resolved);
    }
  }

  const all = [...closure.values()];
  const root = commonDir([...all.map((c) => path.dirname(c.file)), ...anchors]);
  if (!root) return { ok: false, error: '파일들이 서로 다른 드라이브에 있어 한 폴더로 묶지 못했다' };
  const relOf = (f: string): string => path.relative(root, f).split(path.sep).join('\\');
  const copies = all.map((c) => ({ source: c.file, rel: relOf(c.file), bytes: c.data.length, data: c.data }));
  const files: PlanFile[] = functionFiles.map((f) => {
    const vfsPath = vfsPathOf(f.source);
    return {
      source: f.source,
      rel: relOf(f.source),
      ...(f.name !== undefined ? { name: f.name } : {}),
      ...(vfsPath ? { vfsPath } : {}),
      tail: tailOf(f.source),
    };
  });
  return { ok: true, plan: { root, files, copies, vfsIncludes: [...vfs.values()], totalBytes } };
}

/** 주석을 뺀 SQF 에서 #include 대상. */
export function includesOf(text: string): string[] {
  return scanIncludes(text).targets;
}

/**
 * #include 대상과, 따옴표나 꺾쇠 경로로 읽지 못한 #include 줄. 첫 줄의 BOM 은 벗긴다.
 * 전처리기처럼 줄 앞의 #include 만 본다. 블록 주석 안의 줄만 뺀다. 문자열은 따지지 않는다.
 * 짝이 안 맞는 따옴표 하나가 뒤의 include 를 가리면 게임이 꺼질 수 있어서다.
 */
export function scanIncludes(text: string): { targets: string[]; bad: string[] } {
  const code = text.replace(/^\uFEFF/, '').replace(/\/\*[\s\S]*?(?:\*\/|$)/g, (c) => c.replace(/[^\n]/g, ' '));
  const targets: string[] = [];
  const bad: string[] = [];
  for (const m of code.matchAll(INCLUDE_LINE_RE)) {
    const line = m[0].trim();
    const q = INCLUDE_ONE_RE.exec(line);
    const t = (q?.[1] ?? '').trim();
    if (t === '') bad.push(line);
    else targets.push(t);
  }
  return { targets, bad };
}

/** from 에서 상대 경로 rel 을 따라가며 지나는 가장 얕은 폴더. */
function shallowestDir(from: string, rel: string): string {
  let cur = from;
  let top = from;
  const parts = rel.split(/[\\/]+/).filter((s) => s !== '' && s !== '.');
  for (const seg of parts.slice(0, -1)) {
    cur = seg === '..' ? path.dirname(cur) : path.join(cur, seg);
    if (cur.length < top.length) top = cur;
  }
  return top;
}

/** 경로 끝 조각. 소문자, 파일 이름부터 거꾸로, TAIL_SEGMENTS 개까지. */
export function tailOf(file: string): string[] {
  return path
    .resolve(file)
    .toLowerCase()
    .split(/[\\/]+/)
    .filter((s) => s !== '')
    .reverse()
    .slice(0, TAIL_SEGMENTS);
}

/**
 * 파일의 게임 안 경로. 파일에서 위로 올라가며 $PBOPREFIX$ 를 먼저 찾고,
 * 없으면 HEMTT .hemtt/project.toml 의 mainprefix 와 prefix 로 \<mainprefix>\<prefix>\addons\... 를 만든다.
 * 둘 다 없으면 undefined 다. 소문자이고 앞 \ 가 없다.
 */
export function vfsPathOf(file: string): string | undefined {
  const full = path.resolve(file);
  let dir = path.dirname(full);
  for (let depth = 0; depth < 16; depth++) {
    for (const name of ['$PBOPREFIX$', '$PBOPREFIX$.txt']) {
      const prefixFile = path.join(dir, name);
      if (existsSync(prefixFile)) {
        const prefix = readPboPrefix(prefixFile);
        if (!prefix) return undefined;
        return normVfs(prefix + '\\' + path.relative(dir, full));
      }
    }
    const project = path.join(dir, '.hemtt', 'project.toml');
    if (existsSync(project)) {
      const rel = path.relative(dir, full).split(path.sep);
      if ((rel[0] ?? '').toLowerCase() !== 'addons') return undefined;
      const toml = readTomlPrefix(project);
      if (!toml.prefix) return undefined;
      return normVfs([toml.mainprefix, toml.prefix, ...rel].filter((s) => !!s).join('\\'));
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function readPboPrefix(file: string): string | undefined {
  try {
    for (const line of readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
      const t = line.trim();
      if (t === '') continue;
      const kv = /^prefix\s*=\s*(.+)$/i.exec(t);
      if (kv) return (kv[1] ?? '').trim();
      if (!t.includes('=')) return t;
    }
  } catch {
    // 못 읽으면 경로를 모른다.
  }
  return undefined;
}

function readTomlPrefix(file: string): { prefix?: string; mainprefix?: string } {
  const out: { prefix?: string; mainprefix?: string } = {};
  try {
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (/^\s*\[/.test(line)) break; // 최상위 키만 본다.
      const m = /^\s*(prefix|mainprefix)\s*=\s*"([^"]*)"/i.exec(line);
      if (m) out[(m[1] ?? '').toLowerCase() as 'prefix' | 'mainprefix'] = m[2] ?? '';
    }
  } catch {
    // 못 읽으면 경로를 모른다.
  }
  return out;
}

/** 게임 안 경로 비교용. 소문자, \ 구분, 앞뒤 \ 없음. */
export function normVfs(p: string): string {
  return p.replace(/\//g, '\\').replace(/\\{2,}/g, '\\').replace(/^\\+|\\+$/g, '').toLowerCase();
}

function commonDir(dirs: readonly string[]): string | null {
  if (dirs.length === 0) return null;
  let parts = path.resolve(dirs[0]!).split(path.sep);
  for (const d of dirs.slice(1)) {
    const other = path.resolve(d).split(path.sep);
    let i = 0;
    while (i < parts.length && i < other.length && parts[i]!.toLowerCase() === other[i]!.toLowerCase()) i++;
    parts = parts.slice(0, i);
  }
  if (parts.length === 0 || parts[0] === '') return null;
  const joined = parts.join(path.sep);
  return /^[A-Za-z]:$/.test(joined) ? joined + path.sep : joined;
}
