// keyMod.ts: 시험 게임에만 키 입력 DLL 을 둔다.
//
// 이 DLL 은 브리지 모드에 넣지 않는다. 모드는 사람이 직접 켠 게임에도 실리기 때문이다.
// 데몬이 만든 프로필로 뜨는 클라만 스택 폴더의 빈 모드 폴더 하나를 더 싣고, arma_key 를 부를 때 거기에 DLL 을 놓는다.
// DLL 도 환경 변수가 없는 게임에서는 거절한다.

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StackContext } from '../stack/stackContext.js';

export const KEY_MOD_DIR_NAME = '@arma_mcp_keys';
/** DLL 이 보는 환경 변수(extension/testkey 와 같은 이름). 데몬이 만든 프로필의 클라에만 넣는다. */
export const KEYS_ENV = 'ARMA_MCP_KEYS';
const DLL_NAME = 'arma_mcp_key_x64.dll';

/** 클라 index 가 싣는 키 모드 폴더. 프로필을 호출이 정한 클라(사람의 프로필)는 null 이다. */
export function keyModDir(ctx: StackContext | undefined, index: number): string | null {
  return ctx?.clientProfilesDir(index) ? path.join(ctx.root, KEY_MOD_DIR_NAME) : null;
}

/** 게임을 띄우기 전에 빈 폴더를 만든다. 없는 폴더는 게임이 모드로 싣지 않는다. */
export function prepareKeyMod(ctx: StackContext | undefined, index: number): void {
  const dir = keyModDir(ctx, index);
  if (dir) mkdirSync(dir, { recursive: true });
}

/** 플러그인에 든 DLL. 번들, dist, src 어디에서 돌아도 server/native 를 찾는다. */
export function findKeyDll(from = path.dirname(fileURLToPath(import.meta.url))): string | null {
  for (let dir = from, i = 0; i < 4; dir = path.dirname(dir), i++) {
    const file = path.join(dir, 'native', DLL_NAME);
    if (existsSync(file)) return file;
  }
  return null;
}

/**
 * DLL 을 키 모드 폴더에 놓고 callExtension 에 쓸 이름을 돌려준다.
 * 이름에 내용의 해시를 넣는다. 게임이 이전 DLL 을 잡고 있어도 새 DLL 을 옆에 둘 수 있다.
 */
export function placeKeyDll(dir: string, source = findKeyDll()): string {
  if (!source) throw new Error(`${DLL_NAME} 가 플러그인에 없다. 플러그인을 다시 설치한다`);
  const name = `arma_mcp_key_${createHash('sha256').update(readFileSync(source)).digest('hex').slice(0, 8)}`;
  const target = path.join(dir, `${name}_x64.dll`);
  if (!existsSync(target)) {
    for (const old of readdirSync(dir).filter((f) => /^arma_mcp_key_[0-9a-f]{8}_x64\.dll$/.test(f))) {
      try {
        rmSync(path.join(dir, old));
      } catch {
        /* 다른 클라가 쓰는 중이다 */
      }
    }
    const part = `${target}.${process.pid}.part`;
    copyFileSync(source, part);
    renameSync(part, target);
  }
  return name;
}
