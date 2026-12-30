// modCompare.ts: 시험 모드 폴더가 배포본과 같은 파일인지 견준다.
//
// 손으로 엮은 시험 폴더는 배포본이 바뀌면 옛것이 된다. 그 상태로 시험하면 다른 모드의 동작이 달라 결과를 못 믿는다.
// 띄우기 전에 견줘서, 일부러 바꾼 것 말고 다른 것이 있으면 띄우지 않는다.
// 하드링크로 같은 파일이면 읽지 않는다. 크기가 같을 때만 내용을 견준다.

import { createHash } from 'node:crypto';
import { createReadStream, promises as fsp } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export const SAME_AS_INPUT = z
  .array(
    z.object({
      mod: z.string().describe('시험에 쓰는 모드 폴더의 절대경로.'),
      as: z.string().describe('견줄 배포본 모드 폴더의 절대경로.'),
      except: z.array(z.string()).max(50).optional().describe('일부러 바꾼 파일. * 를 쓴다. 예: ["ahc_atak_*"]'),
    }),
  )
  .max(10)
  .optional()
  .describe(
    '띄우기 전에 시험 모드 폴더의 PBO 와 DLL 이 배포본과 같은지 본다. 다르면 띄우지 않고 다른 파일을 알려 준다.',
  );

export interface SameAs {
  mod: string;
  as: string;
  except?: string[];
}

const FILE_RE = /\.(pbo|dll)$/i;

function matcher(patterns: readonly string[]): (name: string) => boolean {
  const res = patterns.map((p) => new RegExp('^' + p.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i'));
  // 확장자와 서명을 떼고도 견준다. "ahc_atak_*" 와 "ahc_atak_main.pbo" 를 모두 받는다.
  return (name) => res.some((r) => r.test(name) || r.test(name.replace(FILE_RE, '')));
}

/** 모드 폴더의 견줄 파일. 키는 소문자 상대 경로다. */
async function filesOf(mod: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const sub of ['', 'addons']) {
    // 없는 폴더는 빈 것으로 보고, 못 읽는 폴더는 던진다. 못 읽었는데 같다고 답하면 안 된다.
    const entries = await fsp.readdir(path.join(mod, sub), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const e of entries) {
      if (e.isFile() && FILE_RE.test(e.name)) out.set(path.posix.join(sub, e.name.toLowerCase()), path.join(mod, sub, e.name));
    }
  }
  return out;
}

function hash(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(file).on('data', (c) => h.update(c)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

async function same(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([fsp.stat(a, { bigint: true }), fsp.stat(b, { bigint: true })]);
  if (x.ino === y.ino && x.dev === y.dev && x.ino !== 0n) return true;
  if (x.size !== y.size) return false;
  const [hx, hy] = await Promise.all([hash(a), hash(b)]);
  return hx === hy;
}

const day = (ms: number): string => {
  const d = new Date(ms);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

/** 다른 파일을 한 줄씩. 모두 같으면 빈 배열이다. */
export async function modDifferences(list: readonly SameAs[]): Promise<string[]> {
  const out: string[] = [];
  for (const { mod, as, except } of list) {
    const [test, live] = await Promise.all([filesOf(mod), filesOf(as)]);
    if (live.size === 0) {
      out.push(`견줄 배포본에 PBO 나 DLL 이 없다: ${as}`);
      continue;
    }
    const skip = matcher(except ?? []);
    for (const [name, file] of live) {
      const base = path.posix.basename(name);
      if (skip(base)) continue;
      const mine = test.get(name);
      if (!mine) out.push(`없음 ${name} (${mod})`);
      else if (!(await same(mine, file))) {
        const [a, b] = await Promise.all([fsp.stat(file), fsp.stat(mine)]);
        out.push(`다름 ${name} 배포 ${day(a.mtimeMs)}, 시험 ${day(b.mtimeMs)}`);
      }
    }
    for (const name of test.keys()) if (!live.has(name) && !skip(path.posix.basename(name))) out.push(`배포본에 없음 ${name} (${mod})`);
  }
  return out;
}

/** 띄우지 않을 까닭. 모두 같으면 null. */
export async function sameAsProblem(list: readonly SameAs[] | undefined): Promise<string | null> {
  if (!list || list.length === 0) return null;
  let diff: string[];
  try {
    diff = await modDifferences(list);
  } catch (error) {
    return `시험 모드를 배포본과 견주지 못해 띄우지 않았다: ${(error as Error).message}`;
  }
  if (diff.length === 0) return null;
  const more = diff.length > 12 ? ` 외 ${diff.length - 12}개` : '';
  return `시험 모드가 배포본과 달라 띄우지 않았다. ${diff.slice(0, 12).join('; ')}${more}. 시험 폴더를 새로 엮거나, 일부러 바꾼 파일이면 sameAs.except 에 적는다`;
}
