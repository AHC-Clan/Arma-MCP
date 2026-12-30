// browserConsent.test.ts — 클라 프로필에 게임 내장 웹 브라우저 사용을 허용으로 적는다.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { allowBrowser, launchConsentKeys, serverConsentKey, withBrowserAllowed } from '../src/launch/browserConsent.js';

const LOCAL = '00000000000000000100007FFFFF0000091c';
const OTHER = '0000000000000000010200C0FFFF000008fe';

test('serverConsentKey: 게임이 적은 키와 같다', () => {
  // 127.0.0.1:2332 는 게임이 프로필에 적은 값이다.
  assert.equal(serverConsentKey('127.0.0.1', 2332), LOCAL);
  assert.equal(serverConsentKey('localhost', 2332), LOCAL);
  assert.equal(serverConsentKey('192.0.2.1', 2302), OTHER);
  for (const host of ['', 'example.com', '1.2.3', '1.2.3.256', '::1']) assert.equal(serverConsentKey(host, 2302), null, host);
  for (const port of [0, 65536, NaN, 1.5]) assert.equal(serverConsentKey('127.0.0.1', port), null, String(port));
});

test('launchConsentKeys: 스택 서버와 실행 인자가 가리키는 서버의 키를 겹치지 않게 준다', () => {
  assert.deepEqual(launchConsentKeys(2332, '-skipIntro -window'), [LOCAL]);
  assert.deepEqual(launchConsentKeys(2332, '-window -connect=127.0.0.1 -port=2332 -noPause'), [LOCAL]);
  assert.deepEqual(launchConsentKeys(2332, '-connect=192.0.2.1 -port=2302'), [LOCAL, OTHER]);
  assert.deepEqual(launchConsentKeys(2332, '-connect="192.0.2.1"'), [LOCAL, OTHER], '-port 가 없으면 2302 다');
  // 게임은 뒤에 온 인자를 쓴다. 이름으로 준 주소는 키를 모른다.
  assert.deepEqual(launchConsentKeys(2332, '-connect=127.0.0.1 -port=2332 -PORT=2302 -Connect=192.0.2.1'), [LOCAL, OTHER]);
  assert.deepEqual(launchConsentKeys(2332, '-connect=example.com'), [LOCAL]);
  // 따옴표로 묶은 경로 안의 글은 인자가 아니다.
  assert.deepEqual(launchConsentKeys(2332, '-connect=192.0.2.1 -port=2302 -mod="D:\\Mods\\Demo -port=2402 -connect=192.0.2.9 pack"'), [LOCAL, OTHER]);
  assert.deepEqual(launchConsentKeys(2332, '-connect=192.0.2.1 -port=2402 -port='), [LOCAL, OTHER], '마지막 값이 비면 2302 다');
  assert.deepEqual(launchConsentKeys(2332, '-connect=192.0.2.1 -connect='), [LOCAL]);
});

test('withBrowserAllowed: 없는 값은 더하고 거부로 적힌 값은 허용으로 바꾼다', () => {
  const block = (...keys: string[]): string => ['class wBrowserMP', '{', ...keys.map((k) => `\t${k};`), '};', ''].join('\r\n');
  assert.equal(withBrowserAllowed('', []), 'wBrowserSP=1;\r\n');
  assert.equal(withBrowserAllowed('', [LOCAL]), `wBrowserSP=1;\r\n${block(`${LOCAL}=1`)}`);

  // 게임이 쓴 꼴. 앞뒤 줄과 다른 서버의 답은 그대로다.
  const head = 'version=1;\r\nclass Other\r\n{\r\n\twBrowserSP=0;\r\n};\r\n';
  const tail = 'playerName="\u00ed\u0095\u009c";\r\nclass Filter\r\n{\r\n\tserverName="";\r\n};\r\n';
  assert.equal(
    withBrowserAllowed(`${head}wBrowserSP=0;\r\n${block(`${OTHER}=2`, `${LOCAL}=2`)}${tail}`, [LOCAL]),
    `${head}wBrowserSP=1;\r\n${block(`${OTHER}=2`, `${LOCAL}=1`)}${tail}`,
  );
  const added = `${head}wBrowserSP=1;\r\n${block(`${OTHER}=1`, `${LOCAL}=1`)}${tail}`;
  assert.equal(withBrowserAllowed(`${head}wBrowserSP=1;\r\n${block(`${OTHER}=1`)}${tail}`, [LOCAL]), added);
  assert.equal(withBrowserAllowed(added, [LOCAL, OTHER]), added, '두 번 적어도 같다');
  assert.equal(withBrowserAllowed(`wBrowserSP=1;\r\n${block()}`, [LOCAL, OTHER]), `wBrowserSP=1;\r\n${block(`${LOCAL}=1`, `${OTHER}=1`)}`);
  assert.equal(withBrowserAllowed('version=1;\n', [LOCAL]), `version=1;\nwBrowserSP=1;\nclass wBrowserMP\n{\n\t${LOCAL}=1;\n};\n`);
});

test('withBrowserAllowed: 고칠 것이 없으면 섞인 줄바꿈과 끝 줄바꿈까지 그대로다', () => {
  for (const text of ['a=1;\r\nb=1;\nwBrowserSP=1;', `wBrowserSP=1;\nclass wBrowserMP\r\n{\n\t${LOCAL}=1;\r\n};`]) {
    assert.equal(withBrowserAllowed(text, text.includes(LOCAL) ? [LOCAL] : []), text);
  }
  assert.equal(withBrowserAllowed('a=1;\r\nb=1;\nwBrowserSP=2;', []), 'a=1;\r\nb=1;\nwBrowserSP=1;', '고친 줄만 바뀐다');
  assert.equal(withBrowserAllowed('a=1;', []), 'a=1;\r\nwBrowserSP=1;\r\n');
});

test('withBrowserAllowed: 게임이 쓰는 꼴이 아니면 다른 설정을 다치지 않게 던진다', () => {
  const mp = (...body: string[]): string => ['wBrowserSP=1;', 'class wBrowserMP', '{', ...body, '};', ''].join('\n');
  const unknown = {
    '하위 클래스': mp('\tclass X', '\t{', `\t\t${LOCAL}=2;`, '\t};'),
    '닫는 줄 없음': `wBrowserSP=1;\nclass wBrowserMP\n{\n\t${OTHER}=1;\nclass Filter\n{\n\ta=1;\n};\n`,
    '한 줄에 설정 둘': 'wBrowserSP=2;playerName="me";\n',
    '한 줄에 서버 둘': mp(`\t${LOCAL}=2; ${OTHER}=2;`),
    'class 뒤 공백 둘': `class  wBrowserMP\n{\n\t${LOCAL}=2;\n};\n`,
    '등호 앞뒤 공백': 'wBrowserSP = 2;\n',
    '서버 줄의 공백': mp(`\t${LOCAL} = 2;`),
    '같은 항목 둘': 'wBrowserSP=1;\nwBrowserSP=2;\n',
  };
  for (const [name, text] of Object.entries(unknown)) assert.throws(() => withBrowserAllowed(text, [LOCAL]), /모르는 꼴/, name);
});

test('allowBrowser: 모르는 구조의 파일은 건드리지 않고 임시 파일도 남기지 않는다', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arma-mcp-consent-'));
  const file = path.join(dir, 'Users', 'a_c1', 'a_c1.Arma3Profile');
  assert.equal(await allowBrowser(file, [LOCAL]), true);
  assert.equal(await allowBrowser(file, [LOCAL]), false);
  assert.deepEqual(readdirSync(path.dirname(file)), ['a_c1.Arma3Profile']);

  // 이름에 든 UTF-8 바이트가 그대로 남는다.
  const name = Buffer.from('playerName="한글";\r\n', 'utf8');
  writeFileSync(file, name);
  assert.equal(await allowBrowser(file, []), true);
  assert.deepEqual(readFileSync(file), Buffer.concat([name, Buffer.from('wBrowserSP=1;\r\n')]));

  for (const broken of ['class wBrowserMP;\r\n', 'class wBrowserMP {\r\n};\r\n', 'class wBrowserMP\r\n{\r\n\t1=1;\r\n']) {
    writeFileSync(file, broken);
    await assert.rejects(allowBrowser(file, [LOCAL]), broken);
    assert.equal(readFileSync(file, 'utf8'), broken);
  }
});

test('allowBrowser: 막 끈 게임이 잠가 둔 프로필은 풀리기를 기다렸다가 그때 내용에 적는다', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arma-mcp-consent-'));
  const file = path.join(dir, 'a_c1.Arma3Profile');
  writeFileSync(file, 'version=1;\r\n');
  let waits = 0;
  const wait = async (paths: readonly string[]): Promise<[]> => {
    waits++;
    assert.deepEqual(paths, [file]);
    // 게임은 꺼지면서 프로필을 다시 쓴다.
    writeFileSync(file, 'version=1;\r\nblood=1;\r\n');
    return [];
  };
  assert.equal(await allowBrowser(file, [], wait), true);
  assert.equal(readFileSync(file, 'utf8'), 'version=1;\r\nblood=1;\r\nwBrowserSP=1;\r\n');
  assert.equal(await allowBrowser(file, [], wait), false);
  assert.equal(waits, 1, '고칠 것이 없으면 기다리지 않는다');
  assert.equal(await allowBrowser(path.join(dir, 'new.Arma3Profile'), [], wait), true);
  assert.equal(waits, 1, '파일이 없으면 기다리지 않는다');
});
