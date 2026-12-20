import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { includesOf, normVfs, planSources, scanIncludes, tailOf, vfsPathOf } from '../src/recompile/sources.js';

function put(file: string, text: string): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text, 'utf8');
  return file;
}

function hemttProject(): { root: string; fn: string; hpp: string } {
  const root = mkdtempSync(path.join(tmpdir(), 'arma-mcp-rcs-'));
  put(path.join(root, '.hemtt', 'project.toml'), 'name = "X"\nprefix = "my_mod"\nmainprefix = "z"\n\n[version]\nmajor = 1\n');
  const hpp = put(path.join(root, 'addons', 'main', 'script_component.hpp'), '#include "\\z\\my_mod\\addons\\main\\script_macros.hpp"\n#define X 1\n');
  const fn = put(
    path.join(root, 'addons', 'main', 'functions', 'fn_doThing.sqf'),
    '#include "..\\script_component.hpp"\n// #include "commented.hpp"\n/* #include "block.hpp" */\nX\n',
  );
  return { root, fn, hpp };
}

test('includesOf: 주석 속 include 는 빼고 따옴표와 꺾쇠를 읽는다', () => {
  assert.deepEqual(includesOf('#include "a.hpp"\n  # include <b\\c.hpp>\n// #include "no.hpp"\n"#include x"\n'), ['a.hpp', 'b\\c.hpp']);
});

test('vfsPathOf: HEMTT project.toml 의 mainprefix 와 prefix 로 게임 안 경로를 만든다', () => {
  const p = hemttProject();
  assert.equal(vfsPathOf(p.fn), 'z\\my_mod\\addons\\main\\functions\\fn_dothing.sqf');
});

test('vfsPathOf: 가까운 $PBOPREFIX$ 가 project.toml 보다 먼저다', () => {
  const p = hemttProject();
  put(path.join(p.root, 'addons', 'main', '$PBOPREFIX$'), 'prefix=other\\addons\\main\n');
  assert.equal(vfsPathOf(p.fn), 'other\\addons\\main\\functions\\fn_dothing.sqf');
  const plain = mkdtempSync(path.join(tmpdir(), 'arma-mcp-rcs-'));
  const loose = put(path.join(plain, 'functions', 'fn_a.sqf'), '1');
  assert.equal(vfsPathOf(loose), undefined);
});

test('planSources: 상대 include 를 함께 복사하고 게임 안 include 는 따로 모은다', () => {
  const p = hemttProject();
  const r = planSources([p.fn]);
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.plan.root, path.join(p.root, 'addons', 'main'));
  assert.deepEqual(r.plan.copies.map((c) => c.rel).sort(), ['functions\\fn_doThing.sqf', 'script_component.hpp']);
  assert.deepEqual(r.plan.vfsIncludes, ['\\z\\my_mod\\addons\\main\\script_macros.hpp']);
  assert.equal(r.plan.files[0]!.rel, 'functions\\fn_doThing.sqf');
  assert.equal(r.plan.files[0]!.vfsPath, 'z\\my_mod\\addons\\main\\functions\\fn_dothing.sqf');
  assert.deepEqual(r.plan.files[0]!.tail.slice(0, 3), ['fn_dothing.sqf', 'functions', 'main']);
});

test('planSources: 디스크에 없는 상대 include 는 컴파일 전에 거절한다', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'arma-mcp-rcs-'));
  const fn = put(path.join(root, 'functions', 'fn_a.sqf'), '#include "..\\missing.hpp"\n1\n');
  const r = planSources([fn]);
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /missing\.hpp/);
});

test('planSources: 폴더는 바로 아래 fn_*.sqf 로 풀고 functions 와 함께 주지 못한다', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'arma-mcp-rcs-'));
  const dir = path.join(root, 'functions');
  put(path.join(dir, 'fn_b.sqf'), '2');
  put(path.join(dir, 'fn_a.sqf'), '1');
  put(path.join(dir, 'helper.sqf'), '3');
  put(path.join(dir, 'sub', 'fn_c.sqf'), '4');
  const r = planSources([dir]);
  assert.ok(r.ok);
  if (r.ok) assert.deepEqual(r.plan.files.map((f) => path.basename(f.source)), ['fn_a.sqf', 'fn_b.sqf']);

  const named = planSources([dir], ['TAG_fnc_a']);
  assert.equal(named.ok, false);
  const mismatch = planSources([path.join(dir, 'fn_a.sqf')], ['A', 'B']);
  assert.equal(mismatch.ok, false);
  const badName = planSources([path.join(dir, 'fn_a.sqf')], ['not a name']);
  assert.equal(badName.ok, false);
  const relative = planSources(['functions\\fn_a.sqf']);
  assert.equal(relative.ok, false);
  const notSqf = planSources([put(path.join(root, 'x.hpp'), '1')]);
  assert.equal(notSqf.ok, false);
});

test('tailOf, normVfs: 소문자 조각과 앞 \\ 없는 경로', () => {
  assert.deepEqual(tailOf('C:\\A\\Addons\\Main\\fn_X.sqf').slice(0, 3), ['fn_x.sqf', 'main', 'addons']);
  assert.equal(normVfs('\\z\\A//B\\\\c.sqf'), 'z\\a\\b\\c.sqf');
});

test('scanIncludes: BOM 뒤 첫 include 를 읽고, 경로를 못 읽는 include 는 따로 낸다', () => {
  assert.deepEqual(scanIncludes('\uFEFF#include "a.hpp"\n1\n'), { targets: ['a.hpp'], bad: [] });
  assert.deepEqual(scanIncludes('#include MACRO_PATH\n'), { targets: [], bad: ['#include MACRO_PATH'] });
  // 짝이 안 맞는 따옴표가 뒤 include 를 가리지 않는다.
  assert.deepEqual(scanIncludes("#define MSG don't\n#include \"b.hpp\"\n").targets, ['b.hpp']);
  // 블록 주석 안의 줄만 뺀다.
  assert.deepEqual(scanIncludes('/*\n#include "x.hpp"\n*/\n#include "y.hpp"\n').targets, ['y.hpp']);
});

test('planSources: 읽지 못한 include 줄은 거절한다', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'arma-mcp-rcs-'));
  const fn = put(path.join(root, 'functions', 'fn_a.sqf'), '#include MACRO_PATH\n1\n');
  const r = planSources([fn]);
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /MACRO_PATH/);
});

test('planSources: 상위로 갔다 돌아오는 include 도 복사본에서 같은 자리를 가리킨다', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'arma-mcp-rcs-'));
  const fn = put(path.join(root, 'a', 'functions', 'fn_a.sqf'), '#include "..\\functions\\header.hpp"\n1\n');
  put(path.join(root, 'a', 'functions', 'header.hpp'), '#define X 1\n');
  const r = planSources([fn]);
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.plan.root, path.join(root, 'a'));
  assert.deepEqual(r.plan.copies.map((c) => c.rel).sort(), ['functions\\fn_a.sqf', 'functions\\header.hpp']);
});

test('planSources: 같은 파일에 다른 함수 이름을 주면 둘 다 남고, 복사본은 읽은 바이트다', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'arma-mcp-rcs-'));
  const fn = put(path.join(root, 'functions', 'fn_a.sqf'), 'first\n');
  const r = planSources([fn, fn], ['TAG_fnc_a', 'TAG_fnc_b']);
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.deepEqual(r.plan.files.map((f) => f.name), ['TAG_fnc_a', 'TAG_fnc_b']);
  writeFileSync(fn, 'second\n', 'utf8');
  assert.equal(r.plan.copies[0]!.data.toString('utf8'), 'first\n');
});
