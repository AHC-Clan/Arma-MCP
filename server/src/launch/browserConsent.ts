// browserConsent.ts — 클라 프로필에 게임 내장 웹 브라우저 사용을 허용으로 적는다.
//
// 미션이나 모드가 웹 브라우저 컨트롤을 처음 열면 게임이 "본 시나리오는 내장 웹 브라우저를 사용합니다.
// 허용하시겠습니까?" 창을 화면 가운데에 띄운다. 답은 <이름>.Arma3Profile 에 남는다. 1 이 허용이다.
//   wBrowserSP=1;                                싱글과 메인 메뉴
//   class wBrowserMP { <서버 키>=1; };           멀티, 서버 주소와 포트마다
// 새 프로필과 처음 가는 서버에는 답이 없어 창이 뜬다. 그래서 띄우기 전에 답을 적는다.
// 게임은 켤 때 이 파일을 읽고 끌 때 다시 쓴다. 도는 동안에는 잠가 두므로 띄우기 전에만 고칠 수 있다.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { splitCommandLine } from '../cmdline.js';
import { waitPathsWritable } from '../procs.js';

const SP_LINE = 'wBrowserSP=1;';

/** 게임이 쓰는 꼴. 최상위 줄은 들여쓰기가 없고, 서버마다 한 줄이고, 중괄호가 제 줄에 있다. */
const SP_RE = /^wBrowserSP=[^;\r\n]*;$/m;
const MP_RE = /^(class wBrowserMP\r?\n\{\r?\n)((?:\t[0-9a-f]+=[^;\r\n]*;\r?\n)*)\};$/im;
/** 들여쓰기 없이 나온 두 이름. 위의 꼴과 수가 다르면 모르는 꼴이다. */
const TOP_RE = /^(?:class\s+)?wBrowser[SM]P\b/gim;

/** -connect 만 있고 -port 가 없을 때 게임이 쓰는 포트. */
const DEFAULT_GAME_PORT = 2302;
/** 막 끈 게임이 프로필을 놓기를 기다리는 한도. */
const UNLOCK_WAIT_MS = 5000;

/**
 * class wBrowserMP 안의 서버 키. 주소를 IPv6(::ffff:a.b.c.d)로 보고 앞뒤 8바이트를 각각 뒤집은 16진(대문자)에
 * 포트 16진 네 자리(소문자)를 붙인다. 127.0.0.1:2332 는 00000000000000000100007FFFFF0000091c 다(실측).
 * IPv4 주소가 아니면 null.
 */
export function serverConsentKey(host: string, port: number): string | null {
  const parts = (host.toLowerCase() === 'localhost' ? '127.0.0.1' : host).split('.');
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)) return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const address = parts.reverse().map((p) => Number(p).toString(16).toUpperCase().padStart(2, '0')).join('');
  return `${'0'.repeat(16)}${address}FFFF0000${port.toString(16).padStart(4, '0')}`;
}

/** 클라가 들어갈 수 있는 서버의 키. 그 스택의 서버(127.0.0.1:stackPort)와 실행 인자 -connect, -port 가 가리키는 서버다. */
export function launchConsentKeys(stackPort: number, argString: string): string[] {
  const args = splitCommandLine(argString);
  // 같은 인자가 겹치면 뒤의 것을 쓴다.
  const valueOf = (flag: string): string | undefined => args.filter((a) => a.toLowerCase().startsWith(flag)).at(-1)?.slice(flag.length);
  const connect = valueOf('-connect=');
  const keys = [
    serverConsentKey('127.0.0.1', stackPort),
    connect ? serverConsentKey(connect, Number(valueOf('-port=') || DEFAULT_GAME_PORT)) : null,
  ];
  return [...new Set(keys.filter((k): k is string => k !== null))];
}

/**
 * Arma3Profile 본문에 웹 브라우저 사용을 허용으로 적은 본문. 거부로 적힌 값도 허용으로 바꾸고 나머지 바이트는 그대로 둔다.
 * 두 이름이 게임이 쓰는 꼴이 아니면(손으로 고친 프로필) 다른 설정을 다칠 수 있어 던진다.
 */
export function withBrowserAllowed(text: string, serverKeys: readonly string[]): string {
  const eol = text.includes('\r\n') || !text.includes('\n') ? '\r\n' : '\n';
  const hasSp = SP_RE.test(text);
  const hasMp = MP_RE.test(text);
  if ((text.match(TOP_RE)?.length ?? 0) !== Number(hasSp) + Number(hasMp)) throw new Error('wBrowserSP 나 wBrowserMP 가 모르는 꼴이다');
  const append = (body: string, block: string): string => body + (body === '' || body.endsWith('\n') ? '' : eol) + block + eol;
  const allowKeys = (servers: string): string =>
    serverKeys.reduce((body, key) => {
      const line = new RegExp(`^\\t${key}=[^;\\r\\n]*;$`, 'im');
      return line.test(body) ? body.replace(line, `\t${key}=1;`) : `${body}\t${key}=1;${eol}`;
    }, servers);

  let out = hasSp ? text.replace(SP_RE, SP_LINE) : append(text, SP_LINE);
  if (hasMp) out = out.replace(MP_RE, (_all, open: string, servers: string) => `${open}${allowKeys(servers)}};`);
  else if (serverKeys.length > 0) out = append(out, `class wBrowserMP${eol}{${eol}${allowKeys('')}};`);
  return out;
}

/**
 * file 에 웹 브라우저 사용을 허용으로 적는다. 이미 허용이면 손대지 않고 false 를 돌려준다.
 * 막 끈 게임은 프로세스가 사라진 뒤에도 프로필을 2초쯤 잠가 둔다(실측 1.8초). 고칠 것이 있을 때만 풀리기를 기다린다.
 */
export async function allowBrowser(
  file: string,
  serverKeys: readonly string[],
  waitUnlocked: typeof waitPathsWritable = waitPathsWritable,
): Promise<boolean> {
  // 프로필에는 UTF-8 이름이 들어갈 수 있다. latin1 로 읽고 써서 바이트를 그대로 둔다.
  const plan = (): string | null => {
    const text = existsSync(file) ? readFileSync(file, 'latin1') : '';
    const next = withBrowserAllowed(text, serverKeys);
    return next === text ? null : next;
  };
  let next = plan();
  if (next !== null && existsSync(file)) {
    await waitUnlocked([file], { timeoutMs: UNLOCK_WAIT_MS });
    // 게임은 꺼지면서 프로필을 다시 쓴다. 풀린 뒤의 내용으로 다시 만든다.
    next = plan();
  }
  if (next === null) return false;
  mkdirSync(path.dirname(file), { recursive: true });
  // 다른 설정도 든 파일이다. 임시 파일에 다 쓴 뒤 바꿔 쓰다 만 파일이 남지 않게 한다.
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, next, 'latin1');
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return true;
}
