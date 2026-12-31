import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { hideUiSqf, showUiSqf } from '../src/capture/hideUi.js';
import { keyCode, planKeys } from '../src/keys/keySteps.js';
import { KEYS_ENV, findKeyDll, keyModDir, placeKeyDll, prepareKeyMod } from '../src/keys/keyMod.js';
import { stackSpawnEnv } from '../src/launch/stackArgs.js';
import { stripStackMods } from '../src/launch/mods.js';
import { loadConfig } from '../src/config.js';
import { defaultStackContext, namedStackContext, withCallerProfile } from '../src/stack/stackContext.js';

const cfg = loadConfig();

test('키 이름을 DIK 번호로 읽는다', () => {
  const want: [string, number | null][] = [
    ['H', 35], ['w', 17], ['1', 2], ['0', 11], ['Esc', 1], ['F1', 59], ['F10', 68], ['F12', 88], ['Up', 200], ['RCtrl', 157],
    ['35', 35], ['0x23', 35], ['200', 200], ['256', null], ['Hyper', null], ['', null], ['constructor', null],
  ];
  for (const [name, code] of want) assert.equal(keyCode(name), code, name);
});

test('조합 키는 차례로 누르고 거꾸로 뗀다', () => {
  assert.deepEqual(planKeys(['Ctrl+H']), { steps: '0:29:1,40:35:1,140:35:0,180:29:0', events: 4, ms: 180 });
  assert.equal(planKeys([{ key: 'W', ms: 500, times: 2, gapMs: 50 }]).steps, '0:17:1,500:17:0,550:17:1,1050:17:0');
  // 다음 키는 앞의 것을 모두 떼고 쉰 뒤에 누른다.
  assert.equal(planKeys(['Tab', 'A']).steps, '0:15:1,100:15:0,200:30:1,300:30:0');
  assert.match(planKeys(['Ctrl+H', 'A']).steps, /180:29:0,430:30:1,530:30:0$/);
});

test('모르는 키, 겹친 키, 너무 긴 입력은 누르기 전에 거절한다', () => {
  assert.throws(() => planKeys(['Hyper+H']), /모르는 키: "Hyper"/);
  assert.throws(() => planKeys(['Ctrl+LCtrl']), /두 번/);
  assert.throws(() => planKeys([{ key: 'W', ms: 40_000, times: 2 }]), /60초/);
});

test('키 DLL 은 데몬이 만든 프로필의 클라에만 허락한다', () => {
  const named = namedStackContext(cfg, 'keys', 2999);
  assert.equal(stackSpawnEnv(named, 1)[KEYS_ENV], '1');
  assert.equal(stackSpawnEnv(named)[KEYS_ENV], undefined, '서버에는 넣지 않는다');
  const mine = withCallerProfile(defaultStackContext(cfg), null);
  assert.equal(stackSpawnEnv(mine, 1)[KEYS_ENV], undefined, '사람의 프로필로 띄운 게임에는 넣지 않는다');
  assert.equal(keyModDir(mine, 1), null);
  assert.equal(keyModDir(undefined, 1), null);
  // 데몬의 환경에 값이 있어도 서버로 새지 않는다.
  process.env[KEYS_ENV] = '1';
  try {
    assert.equal(stackSpawnEnv(named)[KEYS_ENV], undefined);
  } finally {
    delete process.env[KEYS_ENV];
  }
});

test('RPT 에서 읽은 모드 목록의 키 폴더는 알리지 않고 뺀다', () => {
  const ctx = namedStackContext(cfg, 'keys', 2999);
  const root = path.dirname(ctx.root);
  const got = stripStackMods(`@CBA_A3;${keyModDir(ctx, 1)};${ctx.testModDir}`, root);
  assert.equal(got.modString, '@CBA_A3');
  assert.deepEqual(got.removed, [ctx.testModDir]);
});

test('키 DLL 을 부를 때 놓고, 이전 것은 치운다', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'mcp-keys-'));
  try {
    const ctx = { ...namedStackContext(cfg, 'keys', 2999), root };
    prepareKeyMod(ctx, 1);
    const dir = keyModDir(ctx, 1)!;
    assert.deepEqual(readdirSync(dir), [], '띄울 때는 비어 있다');
    writeFileSync(path.join(dir, 'arma_mcp_key_00000000_x64.dll'), 'old');
    const name = placeKeyDll(dir);
    assert.match(name, /^arma_mcp_key_[0-9a-f]{8}$/);
    assert.deepEqual(readdirSync(dir), [`${name}_x64.dll`]);
    assert.equal(placeKeyDll(dir), name);
    assert.throws(() => placeKeyDll(dir, null), /플러그인에 없다/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  assert.ok(existsSync(findKeyDll()!));
  assert.equal(findKeyDll(path.resolve('bundle')), findKeyDll(), '번들에서도 같은 DLL 을 찾는다');
});

test('UI 끄기 SQF 에 주석이 없고 남길 창과 이름을 안전하게 넣는다', () => {
  const code = hideUiSqf('capture', { keep: [46, 'my "disp"'] }, 30);
  assert.doesNotMatch(code, /\/\/|\/\*/);
  assert.match(code, /forEach \[46\]/);
  assert.match(code, /forEach \["my ""disp"""\]/);
  assert.match(showUiSqf('capture'), /find "capture"/);
});
