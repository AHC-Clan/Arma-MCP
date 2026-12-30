// farOverlay.ts: 스택 폴더와 드라이브가 다른 큰 기본 모드를 그 모드의 드라이브에 엮는 자리.
//
// 하드링크는 같은 드라이브 안에서만 된다. 스택 폴더가 C: 에 있고 3 GB 짜리 모드가 D: 에 있으면
// PBO 하나만 바꿔 끼우려 해도 통째로 복사해야 했다. 그래서 그런 모드는 <드라이브>:\.arma-mcp\overlays
// 아래에 엮는다. 파일은 하드링크라 자리를 거의 안 쓴다. 모드 폴더 안에는 아무것도 만들지 않는다.
//
// 어디에 엮었는지는 스택 폴더의 far-overlays.json 에 적는다. 다음에 띄울 때 안 쓰는 것을 치우고,
// 스택을 지울 때 함께 지운다. 오래 두면 기본 모드가 업데이트된 뒤에도 이전 파일이 디스크를 차지한다.

import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { removeTreeNoFollow } from './fsSafe.js';

const RECORD = 'far-overlays.json';
const FAR_RE = /^[a-z]:[\\/]\.arma-mcp[\\/]overlays[\\/][0-9a-f]{12}[\\/][a-z0-9_]{1,16}$/i;

interface FarOverlay {
  path: string;
  root: string;
}

/** base 와 같은 드라이브에서 이 스택의 오버레이를 둘 폴더. 드라이브 문자가 없는 경로(UNC)면 undefined. */
export function farOverlayDir(base: string, stackRoot: string, stackId: string): string | undefined {
  const drive = path.win32.parse(path.win32.resolve(base)).root;
  if (!/^[a-z]:\\$/i.test(drive)) return undefined;
  const key = createHash('sha256').update(path.win32.resolve(stackRoot).toLowerCase()).digest('hex').slice(0, 12);
  return path.win32.join(drive, '.arma-mcp', 'overlays', key, stackId);
}

/** 이 모드 경로가 위의 자리에 엮은 것인가. */
export function isFarOverlay(mod: string): boolean {
  return FAR_RE.test(path.win32.dirname(path.win32.resolve(mod)));
}

/**
 * 드라이브 맨 위부터 dir 까지의 폴더가 모두 진짜 폴더인지 본다. 하나라도 링크나 정션이면 던진다.
 * 링크를 따라가면 원본 모드 폴더 안을 지우거나 고칠 수 있다. 아직 없는 폴더는 지나간다.
 */
export async function assertPlainPath(dir: string): Promise<void> {
  const full = path.win32.resolve(dir);
  const { root } = path.win32.parse(full);
  let at = root;
  for (const part of full.slice(root.length).split('\\').filter(Boolean)) {
    at = path.win32.join(at, part);
    const st = await fsp.lstat(at).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!st) return;
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`오버레이를 둘 자리에 링크가 있어 쓰지 않는다: ${at}`);
  }
}

/** 오버레이 하나를 지우고, 빈 상위 폴더도 .arma-mcp 까지 치운다. 다른 스택의 것이 남아 있으면 rmdir 이 실패해 그대로 둔다. */
async function remove(o: FarOverlay): Promise<void> {
  await assertPlainPath(o.root);
  await removeTreeNoFollow(o.path, o.root);
  let dir = o.root;
  for (let i = 0; i < 4; i++) {
    try {
      await fsp.rmdir(dir);
    } catch {
      return;
    }
    dir = path.win32.dirname(dir);
  }
}

/** 이 스택 폴더가 엮은 것만. 폴더를 복사해 온 기록은 원래 스택의 자리를 가리키므로 버린다. */
async function read(stackRoot: string): Promise<FarOverlay[]> {
  const id = path.win32.basename(path.win32.resolve(stackRoot));
  try {
    const parsed = JSON.parse(await fsp.readFile(path.join(stackRoot, RECORD), 'utf8')) as unknown;
    if (!Array.isArray(parsed)) return [];
    // 적힌 경로를 그대로 믿고 지우지 않는다. 이 스택이 그 드라이브에 만들 자리와 같을 때만 본다.
    return parsed.filter(
      (o): o is FarOverlay =>
        typeof o?.path === 'string' &&
        typeof o?.root === 'string' &&
        FAR_RE.test(o.root) &&
        path.win32.dirname(o.path) === o.root &&
        farOverlayDir(o.root, stackRoot, id)?.toLowerCase() === o.root.toLowerCase(),
    );
  } catch {
    return [];
  }
}

/** 이번에 쓸 것을 적고, 앞서 적은 것 가운데 안 쓰는 것을 지운다. */
export async function recordFarOverlays(stackRoot: string, next: readonly FarOverlay[]): Promise<void> {
  const before = await read(stackRoot);
  if (before.length === 0 && next.length === 0) return;
  await fsp.mkdir(stackRoot, { recursive: true });
  const all = [...next, ...before.filter((o) => !next.some((n) => n.path === o.path))];
  await fsp.writeFile(path.join(stackRoot, RECORD), JSON.stringify(all, null, 2) + '\n', 'utf8');
  for (const o of all.slice(next.length)) await remove(o);
  await fsp.writeFile(path.join(stackRoot, RECORD), JSON.stringify(next, null, 2) + '\n', 'utf8');
}

/** 스택을 지울 때 그 스택이 다른 드라이브에 엮은 것을 모두 지운다. */
export async function forgetFarOverlays(stackRoot: string): Promise<void> {
  for (const o of await read(stackRoot)) await remove(o);
}
