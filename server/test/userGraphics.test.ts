import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { applyGraphics, pickUserGraphics, readGraphics, withGraphics } from '../src/launch/userGraphics.js';
import { planGraphics } from '../src/launch/stackArgs.js';
import { loadConfig } from '../src/config.js';
import { defaultStackContext, namedStackContext, withCallerProfile } from '../src/stack/stackContext.js';

const USER = 'version=1;\r\ntextureQuality=4;\r\nclass Sub\r\n{\r\n\tviewDistance=1;\r\n};\r\nviewDistance=6000;\r\nfovLeft=1.7;\r\nbrightness=1.2;\r\n';

async function inTemp(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), 'mcp-gfx-'));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('그래픽 값만 최상위 줄에서 읽는다', () => {
  assert.deepEqual(readGraphics(USER), { textureQuality: '4', viewDistance: '6000', brightness: '1.2' });
});

test('값을 바꾸고 더하고 지우며 다른 줄은 그대로 둔다', () => {
  assert.equal(withGraphics('a=1;\r\ngamma=1;\r\nclass X\r\n{\r\n\tgamma=9;\r\n};\r\n', { gamma: '2', viewDistance: '5000' }), 'a=1;\r\ngamma=2;\r\nclass X\r\n{\r\n\tgamma=9;\r\n};\r\nviewDistance=5000;\r\n');
  assert.equal(withGraphics('a=1;\ngamma=1;\n', { gamma: null }), 'a=1;\n');
});

test('마지막으로 쓴 프로필이나 이름으로 고르고, 없으면 있는 이름을 알린다', () =>
  inTemp((docs) => {
    const main = path.join(docs, 'Arma 3');
    const other = path.join(docs, 'Arma 3 - Other Profiles', 'My%20Name');
    mkdirSync(main, { recursive: true });
    mkdirSync(other, { recursive: true });
    writeFileSync(path.join(main, 'win.Arma3Profile'), 'gamma=1;\r\n');
    writeFileSync(path.join(main, 'win.vars.Arma3Profile'), 'gamma=7;\r\n');
    writeFileSync(path.join(other, 'My%20Name.Arma3Profile'), USER);
    utimesSync(path.join(main, 'win.Arma3Profile'), 1000, 1000);
    const latest = pickUserGraphics(docs, 'user');
    assert.ok(latest.ok && latest.graphics.profile === 'My Name' && latest.graphics.values.viewDistance === '6000');
    const named = pickUserGraphics(docs, 'WIN');
    assert.ok(named.ok && named.graphics.values.gamma === '1');
    const missing = pickUserGraphics(docs, 'nobody');
    assert.ok(!missing.ok && /My Name, win/.test(missing.error));
  }));

test('옮긴 값은 다음 실행이 옮기라고 하지 않으면 원래대로 돌아온다', () =>
  inTemp((dir) => {
    const target = path.join(dir, 'c1.Arma3Profile');
    const before = 'version=1;\r\ntextureQuality=2;\r\nfovLeft=1.3;\r\n';
    writeFileSync(target, before);
    const graphics = { profile: 'me', values: { textureQuality: '4', viewDistance: '6000' } };
    assert.equal(applyGraphics(target, graphics), true);
    // 이어서 두 번 옮겨도 되돌릴 값은 맨 처음 것이다.
    applyGraphics(target, { profile: 'me', values: { textureQuality: '3' } });
    assert.match(readFileSync(target, 'latin1'), /textureQuality=3;/);
    assert.equal(applyGraphics(target, null), true);
    assert.equal(readFileSync(target, 'latin1'), before);
    assert.equal(applyGraphics(target, null), false);
    assert.equal(existsSync(path.join(dir, 'graphics-before.json')), false);
  }));

test('사람의 프로필로 띄우는 실행에는 graphics 를 받지 않는다', async () => {
  const cfg = loadConfig();
  const mine = withCallerProfile(defaultStackContext(cfg), null);
  const refused = await planGraphics(mine, 'user', 'C:\\none');
  assert.ok(!refused.ok && /-profiles/.test(refused.error));
  assert.deepEqual(await planGraphics(namedStackContext(cfg, 'g', 2999), undefined), { ok: true, graphics: null });
});
