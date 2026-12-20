import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import {
  RECOMPILE_LINE,
  RECOMPILE_STAGE_DIR,
  RECOMPILE_STAGE_MARKER,
  clearRecompileStage,
  ensureTestMissionRecompile,
  isTestMission,
  missionRecompileValue,
  recompileValueIn,
} from '../src/launch/missionRecompile.js';

function setup(): { root: string; stacksRoot: string; cfg: ReturnType<typeof loadConfig> } {
  const root = mkdtempSync(path.join(tmpdir(), 'arma-mcp-mrc-'));
  const stacksRoot = path.join(root, 'stacks');
  const cfgPath = path.join(root, 'cfg.json');
  writeFileSync(cfgPath, JSON.stringify({ stacks: { root: stacksRoot } }), 'utf8');
  return { root, stacksRoot, cfg: loadConfig(cfgPath) };
}

function mission(dir: string, description?: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'mission.sqm'), 'version=54;\n', 'utf8');
  if (description !== undefined) writeFileSync(path.join(dir, 'description.ext'), description, 'utf8');
  return dir;
}

test('recompileValueIn: 주석 속 값은 무시하고 숫자와 true, false 를 읽는다', () => {
  assert.equal(recompileValueIn('respawn = 2;\n'), undefined);
  assert.equal(recompileValueIn('// allowFunctionsRecompile = 1;\nrespawn = 2;\n'), undefined);
  assert.equal(recompileValueIn('/* allowFunctionsRecompile = 1; */'), undefined);
  assert.equal(recompileValueIn('allowFunctionsRecompile = 1;'), true);
  assert.equal(recompileValueIn('respawn=2;allowFunctionsRecompile=0;'), false);
  assert.equal(recompileValueIn('AllowFunctionsRecompile = true;'), true);
  assert.equal(recompileValueIn('allowFunctionsRecompile = false;'), false);
});

test('missionRecompileValue: 미션 안 include 파일의 값도 읽는다', () => {
  const s = setup();
  const dir = mission(path.join(s.root, 'inc.VR'), '#include "cfg\\common.hpp"\nrespawn = 2;\n');
  mkdirSync(path.join(dir, 'cfg'));
  writeFileSync(path.join(dir, 'cfg', 'common.hpp'), 'allowFunctionsRecompile = 1;\n', 'utf8');
  assert.equal(missionRecompileValue(dir), true);
  // 두 단 아래 include 의 0 도 찾는다.
  writeFileSync(path.join(dir, 'cfg', 'common.hpp'), '#include "settings.hpp"\n', 'utf8');
  writeFileSync(path.join(dir, 'cfg', 'settings.hpp'), 'allowFunctionsRecompile = 0;\n', 'utf8');
  assert.equal(missionRecompileValue(dir), false);
  assert.equal(missionRecompileValue(mission(path.join(s.root, 'none.VR'))), undefined);
});

test('isTestMission: 스택 미션 폴더와 스캐폴드 표시만 시험 미션이다', () => {
  const s = setup();
  const stackMission = mission(path.join(s.stacksRoot, 'a', 'missions', 'x.VR'), 'respawn = 2;\n');
  const signed = mission(path.join(s.root, 'elsewhere', 'signed.VR'), 'author = "arma-mcp";\n');
  const sqmSigned = path.join(s.root, 'elsewhere', 'sqm.VR');
  mission(sqmSigned);
  writeFileSync(path.join(sqmSigned, 'mission.sqm'), 'class ScenarioData\n{\n\tauthor="arma-mcp";\n};\n', 'utf8');
  const user = mission(path.join(s.root, 'elsewhere', 'user.VR'), 'author = "someone";\n');
  const commented = mission(path.join(s.root, 'elsewhere', 'commented.VR'), '// author = "arma-mcp";\nauthor = "me";\n');
  const other = mission(path.join(s.root, 'elsewhere', 'other.VR'), 'otherAuthor = "arma-mcp";\n');
  // 스택 이름 규칙에 안 맞는 폴더(예: stacks.root 를 문서 폴더로 둔 경우의 "Arma 3")는 스택이 아니다.
  const notStack = mission(path.join(s.stacksRoot, 'Arma 3', 'missions', 'mine.VR'), 'respawn = 2;\n');
  assert.equal(isTestMission(s.cfg, commented), false);
  assert.equal(isTestMission(s.cfg, other), false);
  assert.equal(isTestMission(s.cfg, notStack), false);
  assert.equal(isTestMission(s.cfg, stackMission), true);
  assert.equal(isTestMission(s.cfg, signed), true);
  assert.equal(isTestMission(s.cfg, sqmSigned), true);
  assert.equal(isTestMission(s.cfg, user), false);
});

test('ensureTestMissionRecompile: 시험 미션에 줄을 더하고 줄바꿈과 BOM 을 지킨다', () => {
  const s = setup();
  const crlf = mission(path.join(s.stacksRoot, 'a', 'missions', 'crlf.VR'), '\uFEFFauthor = "x";\r\nrespawn = 2;\r\n');
  assert.deepEqual(ensureTestMissionRecompile(s.cfg, crlf), { state: 'added' });
  const text = readFileSync(path.join(crlf, 'description.ext'), 'utf8');
  assert.ok(text.startsWith('\uFEFFauthor = "x";\r\nrespawn = 2;\r\n'));
  assert.ok(text.endsWith(`\r\n${RECOMPILE_LINE}\r\n`));
  assert.doesNotMatch(text.replace(/\r\n/g, ''), /\n/);
  assert.equal(missionRecompileValue(crlf), true);
  // 한 번 더 불러도 두 번 넣지 않는다.
  assert.deepEqual(ensureTestMissionRecompile(s.cfg, crlf), { state: 'on' });
  assert.equal(readFileSync(path.join(crlf, 'description.ext'), 'utf8'), text);
});

test('ensureTestMissionRecompile: description.ext 가 없으면 만든다', () => {
  const s = setup();
  const bare = mission(path.join(s.stacksRoot, 'a', 'missions', 'bare.VR'));
  assert.deepEqual(ensureTestMissionRecompile(s.cfg, bare), { state: 'added' });
  assert.equal(missionRecompileValue(bare), true);
});

test('ensureTestMissionRecompile: 정해 둔 0 과 사람이 만든 미션은 고치지 않는다', () => {
  const s = setup();
  const off = mission(path.join(s.stacksRoot, 'a', 'missions', 'off.VR'), 'allowFunctionsRecompile = 0;\n');
  assert.deepEqual(ensureTestMissionRecompile(s.cfg, off), { state: 'off' });
  assert.equal(readFileSync(path.join(off, 'description.ext'), 'utf8'), 'allowFunctionsRecompile = 0;\n');

  const user = mission(path.join(s.root, 'mine', 'user.VR'), 'respawn = 2;\n');
  assert.deepEqual(ensureTestMissionRecompile(s.cfg, user), { state: 'not-test-mission' });
  assert.equal(readFileSync(path.join(user, 'description.ext'), 'utf8'), 'respawn = 2;\n');
});

test('clearRecompileStage: 표시 파일이 있는 데몬 복사본만 지운다', () => {
  const s = setup();
  const dir = mission(path.join(s.stacksRoot, 'a', 'missions', 'stage.VR'), 'respawn = 2;\n');
  mkdirSync(path.join(dir, RECOMPILE_STAGE_DIR, 'abc', 'functions'), { recursive: true });
  writeFileSync(path.join(dir, RECOMPILE_STAGE_DIR, 'abc', RECOMPILE_STAGE_MARKER), '{}', 'utf8');
  writeFileSync(path.join(dir, RECOMPILE_STAGE_DIR, 'abc', 'functions', 'fn_x.sqf'), '1', 'utf8');
  assert.equal(clearRecompileStage(dir), true);
  assert.equal(existsSync(path.join(dir, RECOMPILE_STAGE_DIR)), false);
  assert.equal(existsSync(path.join(dir, 'description.ext')), true);
  assert.equal(clearRecompileStage(dir), true);

  // 사람이 같은 이름 폴더를 쓰고 있었으면 건드리지 않는다.
  mkdirSync(path.join(dir, RECOMPILE_STAGE_DIR, 'mine'), { recursive: true });
  writeFileSync(path.join(dir, RECOMPILE_STAGE_DIR, 'mine', 'keep.sqf'), '1', 'utf8');
  clearRecompileStage(dir);
  assert.equal(existsSync(path.join(dir, RECOMPILE_STAGE_DIR, 'mine', 'keep.sqf')), true);
});
