// userGraphics.ts: 사용자의 Arma 3 프로필에서 그래픽 값만 시험 프로필로 옮긴다. 사용자의 프로필은 읽기만 한다.
//
// 시험 클라는 데몬이 만든 프로필로 떠서 텍스처, 그림자, 시야 거리가 게임 기본값이다. 화질을 보거나 대표 그림을
// 찍을 때는 사용자가 게임하는 화질이 필요하다. 옮기기 전 값을 적어 두고, 다음 실행이 옮기라고 하지 않으면 되돌린다.
// 안티앨리어싱 같은 Arma3.cfg 의 화면 설정은 실행마다 이미 가져온다(stackArgs.ts).

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** 그래픽 메뉴가 프로필에 적는 값. 화면 비율(fovTop, fovLeft)과 UI 크기는 창 크기를 따르므로 옮기지 않는다. */
export const GRAPHICS_KEYS: readonly string[] = [
  'anisoFilter', 'textureQuality', 'shadowQuality', 'sceneComplexity', 'shadowZDistance', 'viewDistance', 'preferredObjectViewDistance',
  'pipViewDistance', 'terrainGrid', 'gamma', 'ppBrightness', 'ppContrast', 'ppSaturation', 'brightness',
];
const BACKUP_NAME = 'graphics-before.json';

export interface UserGraphics {
  /** 읽은 프로필 이름. */
  profile: string;
  values: Record<string, string>;
}

/** 프로필 최상위 줄(들여쓰기 없는 key=값;)에서 그래픽 값만 읽는다. */
export function readGraphics(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [, key, value] of text.matchAll(/^(\w+)=([^;\r\n]*);/gm)) if (GRAPHICS_KEYS.includes(key!) && !(key! in out)) out[key!] = value!;
  return out;
}

/** 값을 바꾸고, 없는 줄은 끝에 더하고, null 인 줄은 지운다. 다른 줄은 그대로 둔다. */
export function withGraphics(text: string, values: Record<string, string | null>): string {
  const eol = text.includes('\r\n') || !text.includes('\n') ? '\r\n' : '\n';
  const seen = new Set<string>();
  const lines = text === '' ? [] : text.split(/\r?\n/).flatMap((line) => {
    const key = /^(\w+)=/.exec(line)?.[1];
    if (!key || !Object.hasOwn(values, key)) return [line];
    seen.add(key);
    return values[key] === null ? [] : [`${key}=${values[key]};`];
  });
  if (lines.at(-1) === '') lines.pop();
  for (const [key, value] of Object.entries(values)) if (value !== null && !seen.has(key)) lines.push(`${key}=${value};`);
  return lines.join(eol) + eol;
}

/** 문서 폴더 아래 사용자의 프로필들. 이름은 게임이 %20 꼴로 적은 것을 푼다. */
export function listUserProfiles(documents: string): { name: string; file: string; mtimeMs: number }[] {
  const out: { name: string; file: string; mtimeMs: number }[] = [];
  const add = (dir: string): void => {
    for (const f of existsSync(dir) ? readdirSync(dir) : []) {
      const base = /^(.+)\.Arma3Profile$/i.exec(f)?.[1];
      if (!base || /\.vars$/i.test(base)) continue;
      let name = base;
      try {
        name = decodeURIComponent(base);
      } catch {
        /* % 가 든 이름 그대로 쓴다 */
      }
      const file = path.join(dir, f);
      out.push({ name, file, mtimeMs: statSync(file).mtimeMs });
    }
  };
  add(path.join(documents, 'Arma 3'));
  const others = path.join(documents, 'Arma 3 - Other Profiles');
  if (existsSync(others)) for (const d of readdirSync(others, { withFileTypes: true })) if (d.isDirectory()) add(path.join(others, d.name));
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** which 가 'user' 면 마지막으로 쓴 프로필, 아니면 그 이름의 프로필. */
export function pickUserGraphics(documents: string, which: string): { ok: true; graphics: UserGraphics } | { ok: false; error: string } {
  const all = listUserProfiles(documents);
  const pick = which === 'user' ? all[0] : all.find((p) => p.name.toLowerCase() === which.toLowerCase());
  if (!pick) {
    return { ok: false, error: all.length === 0 ? `사용자의 Arma 3 프로필이 없다: ${documents}` : `그 이름의 프로필이 없다: ${which}. 있는 것: ${all.map((p) => p.name).join(', ')}` };
  }
  const values = readGraphics(readFileSync(pick.file, 'latin1'));
  if (Object.keys(values).length === 0) return { ok: false, error: `프로필에 그래픽 값이 없다: ${pick.name}` };
  return { ok: true, graphics: { profile: pick.name, values } };
}

/** 시험 프로필(target)에 값을 넣는다. graphics 가 null 이면 지난번에 넣은 것을 되돌린다. 바꿨으면 true. */
export function applyGraphics(target: string, graphics: UserGraphics | null): boolean {
  const backup = path.join(path.dirname(target), BACKUP_NAME);
  const text = existsSync(target) ? readFileSync(target, 'latin1') : '';
  let before: Record<string, string | null> | null = null;
  try {
    const saved = JSON.parse(readFileSync(backup, 'utf8')) as Record<string, unknown>;
    before = Object.fromEntries(GRAPHICS_KEYS.map((k) => [k, typeof saved[k] === 'string' ? (saved[k] as string) : null]));
  } catch {
    /* 옮긴 적이 없다 */
  }
  if (!graphics) {
    if (!before) return false;
    writeFileSync(target, withGraphics(text, before), 'latin1');
    rmSync(backup, { force: true });
    return true;
  }
  mkdirSync(path.dirname(target), { recursive: true });
  // 원래 값을 먼저 적는다. 쓰다 멈춰도 되돌릴 수 있다.
  if (!before) writeFileSync(backup, JSON.stringify(readGraphics(text)), 'utf8');
  writeFileSync(target, withGraphics(text, graphics.values), 'latin1');
  return true;
}
