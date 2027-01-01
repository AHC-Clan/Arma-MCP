import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { directory, expand } from '../src/assets/archive.js';
import { capped, dds, imageDimensions, paa } from '../src/assets/texture.js';
import { analyze, references } from '../src/assets/analyze.js';
import { runAudit } from '../src/assets/audit.js';

function word(n: number, len = 4) {
  const b = Buffer.alloc(len);
  b.writeUIntLE(n, 0, len);
  return b;
}
function mip(w: number, h: number, n: number) {
  return Buffer.concat([word(w, 2), word(h, 2), word(n, 3), Buffer.alloc(n, 1)]);
}
function sample() {
  return Buffer.concat([
    word(0xff01, 2),
    Buffer.from('GGATCGVA'),
    word(4),
    word(0),
    word(0, 2),
    mip(0x8008, 8, 15),
    mip(4, 4, 8),
    Buffer.alloc(6),
  ]);
}
function pack(items: [string, Buffer][]) {
  const header = (name: string, len: number, method = 0) =>
    Buffer.concat([Buffer.from(name + '\0'), word(method), Buffer.alloc(12), word(len)]);
  return Buffer.concat([
    header('', 0, 0x56657273),
    Buffer.from('prefix\0mod\\one\0\0'),
    ...items.map(([name, b]) => header(name, b.length)),
    header('', 0),
    ...items.map(([, b]) => b),
    Buffer.alloc(21),
  ]);
}
async function scratch(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'arma-assets-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
test('PAA는 LZO 길이와 GPU 블록 크기를 구분하고 실제로 저장된 밉만 더한다', () => {
  const t = paa(sample());
  assert.equal(t.width, 8);
  assert.equal(t.levels[0]!.storedBytes, 15);
  assert.equal(t.levels[0]!.lzo, true);
  assert.equal(t.bytes, 40);
  assert.deepEqual(capped(t, 4), { width: 4, height: 4, bytes: 8, saved: 32 });
  assert.equal(capped(t, 8).saved, 0);
  assert.throws(() => paa(sample().subarray(0, -8)));
  assert.throws(() => paa(Buffer.alloc(10)));
});
test('긴 변 기준으로 가로세로를 함께 줄인다. 작은 밉도 최소 한 블록이다', () => {
  const t = paa(Buffer.concat([word(0xff05, 2), word(0, 2), mip(16, 4, 64), Buffer.alloc(6)]));
  assert.deepEqual(capped(t, 8), { width: 8, height: 2, bytes: 32, saved: 32 });
  assert.equal(capped(t, 2).bytes, 16);
  const rgba = paa(Buffer.concat([word(0x8888, 2), word(0, 2), mip(8, 4, 128), Buffer.alloc(6)]));
  assert.equal(capped(rgba, 4).bytes, 32);
});
test('DDS DX10의 배열과 작은 밉을 계산하고 잘린 데이터는 거절한다', () => {
  const b = Buffer.alloc(148 + 2 * (64 + 16 + 16));
  b.write('DDS ');
  for (const [i, n] of [
    [4, 124],
    [12, 8],
    [16, 8],
    [28, 3],
    [76, 32],
    [80, 4],
    [128, 98],
    [132, 3],
    [140, 2],
  ] as const)
    b.writeUInt32LE(n, i);
  b.write('DX10', 84);
  assert.equal(dds(b).bytes, 192);
  assert.equal(dds(b).format, 'BC7');
  assert.throws(() => dds(b.subarray(0, -1)));
});
test('편집용 원본에서 해상도를 읽고 잘린 헤더는 거절한다', () => {
  const png = Buffer.from('89504e470d0a1a0a0000000d494844520000100000000800', 'hex');
  const jpeg = Buffer.from('ffd8ffe00004abcdffc00008080800100003', 'hex');
  const tga = Buffer.alloc(18);
  tga[2] = 2;
  tga.writeUInt16LE(4096, 12);
  tga.writeUInt16LE(2048, 14);
  for (const [ext, b] of [
    ['png', png],
    ['jpg', jpeg],
    ['tga', tga],
  ] as const) {
    assert.deepEqual(imageDimensions(b, ext), { width: 4096, height: 2048 });
    assert.throws(() => imageDimensions(b.subarray(0, 7), ext));
  }
});
test('PBO 헤더 경계, Cprs의 상대 참조와 검사값을 확인한다', () => {
  const b = pack([['one.paa', sample()]]);
  const h = directory(b, b.length);
  assert.equal(h.prefix, 'mod/one');
  assert.equal(h.entries.length, 1);
  assert.deepEqual(b.subarray(h.entries[0]!.offset, -21), sample());
  assert.throws(() => directory(b, b.length - 22));
  assert.throws(() => directory(b.subarray(0, 6), b.length));
  const src = Buffer.concat([Buffer.from([7, 97, 98, 99, 3, 0]), word(588)]);
  assert.equal(expand(src, 6).toString(), 'abcabc');
  src[2] = 0;
  assert.throws(() => expand(src, 6));
});
test('파일 경로만 뽑고 스크립트 내용과 동적 표현식은 내보내지 않는다', () => {
  const b = Buffer.from('"\\Z\\Pack\\Color_co.PAA"\0z\\pack\\color_co.paa\0"other\\tex.rvmat"\0"base_%1.paa"');
  assert.deepEqual(references(b), ['other/tex.rvmat', 'z/pack/color_co.paa']);
});
test('PBO 단위 선택과 모델에서 재질을 거친 참조를 확인한다. 색인만 있는 파일은 사용으로 세지 않는다', async (t) => {
  const root = await scratch(t);
  const b = pack([
    ['a_nohq.paa', sample()],
    ['copy.paa', sample()],
    ['m.rvmat', Buffer.from('texture="mod\\one\\a_nohq.paa"')],
    ['m.p3d', Buffer.from('ODOL\x4b\0\0\0mod\\one\\m.rvmat\0other\\file.paa\0')],
    ['texHeaders.bin', Buffer.from('mod\\one\\copy.paa\0')],
  ]);
  await writeFile(path.join(root, 'unit.pbo'), b);
  await writeFile(path.join(root, 'other.pbo'), Buffer.alloc(3));
  await writeFile(path.join(root, 'loose.paa'), sample());
  const r = await analyze({ input: root, mode: 'auto', match: 'UNIT' });
  assert.equal(r.totals.diskBytes, b.length);
  assert.equal(r.totals.textures, 2);
  assert.equal(r.totals.uniqueTextures, 1);
  assert.equal(r.totals.textureBytes, 80);
  assert.equal(r.totals.uniqueTextureBytes, 40);
  assert.equal(r.totals.noReferenceFound, 1);
  assert.equal(r.totals.unresolved, 1);
  assert.deepEqual(r.files[0]!.models, [3]);
  assert.equal(r.files[3]!.localTextureBytes, 40);
  assert.equal(r.files[3]!.version, 75);
  await assert.rejects(analyze({ input: root, mode: 'pbo', match: 'unknown' }));
});
test('보고서는 외부 새 폴더에만 만들고 손상된 텍스처를 0으로 판정하지 않는다', async (t) => {
  const dir = await scratch(t),
    input = path.join(dir, 'mod'),
    out = path.join(dir, 'out');
  await mkdir(input);
  await writeFile(path.join(input, '$PBOPREFIX$'), 'abc\\unit\n');
  await writeFile(path.join(input, 'bad.paa'), Buffer.from('bad'));
  await writeFile(path.join(input, 'a.paa'), sample());
  await writeFile(path.join(input, 'source.png'), Buffer.alloc(2));
  const a = await runAudit({ input, out });
  assert.equal(a.complete, false);
  assert.equal(a.totals.parsed, 1);
  assert.equal(a.totals.images, 1);
  assert.equal(a.totals.textureBytes, 40);
  assert.equal(a.highestMemory[0]!.name, 'a.paa');
  assert.equal(a.heaviestPackages[0]!.prefix, 'abc/unit');
  assert.ok((await readFile(a.report, 'utf8')).includes('audit.json'));
  assert.equal((await readdir(out)).length, 8);
  await assert.rejects(runAudit({ input, out }));
  await assert.rejects(runAudit({ input, out: path.join(input, 'report') }));
  assert.equal((await readdir(input)).length, 4);
  assert.deepEqual(await readFile(path.join(input, 'a.paa')), sample());
  await assert.rejects(runAudit({ input }, AbortSignal.abort()));
});
