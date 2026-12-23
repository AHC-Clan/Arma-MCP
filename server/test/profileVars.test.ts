// profileVars.test.ts — 프로필 변수 파일에 환영 창을 본 것으로 적는다.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { markWelcomeSeen, withWelcomeSeen } from '../src/launch/profileVars.js';

/** 게임이 적은 파일. 변수가 없는 것(80바이트)과 숫자 변수 셋이 있는 것(425바이트, 변수 이름만 바꿈)이다. */
const EMPTY = Buffer.from(
  'AHJhUAAAAAAIAAAATAAAAAACAQJ2ZXJzaW9uAAIAAAAAUHJvZmlsZVZhcmlhYmxlcwA6AAAATAAAAAABAQJpdGVtcwAAAAAATAAAAAAAAAA=',
  'base64',
);
const THREE = Buffer.from(
  [
    '007261500000000008000000a50100000002010276657273696f6e00020000000050726f66696c655661726961626c6573003a000000a5010000',
    '000501026974656d73000300000001 02736c6f7473000f000000004974656d300079000000004974656d3100db000000004974656d320040010000a5010000',
    '0003 01006e616d650064656d6f5f72616e67655f615f6265737474696d6500006461746100b50000000102726561644f6e6c790000000000db000000',
    '0002010073696e676c6554797065005343414c415200010176616c7565009ae8063ddb000000',
    '000301006e616d650064656d6f5f72616e67655f615f6265737472656c6f61647300006461746100 1a0100000102726561644f6e6c79000000000040010000',
    '0002010073696e676c6554797065005343414c415200010176616c7565000000000040010000',
    '000301006e616d650064656d6f5f72616e67655f615f62657374726174696e677400006461746100 7f0100000102726561644f6e6c790000000000a5010000',
    '0002010073696e676c6554797065005343414c415200010176616c75650000000000a5010000',
    '00000000',
  ]
    .join('')
    .replace(/ /g, ''),
  'hex',
);

interface Parsed {
  items: number;
  /** 변수 이름과 숫자 값. 적힌 순서대로다. */
  vars: [string, number][];
}

/** 시험용 읽기. 클래스가 표 바로 뒤에 순서대로 이어지고 모든 자리 값이 맞는지도 본다. */
function parse(b: Buffer): Parsed {
  assert.equal(b.toString('latin1', 0, 4), '\0raP');
  let at = 16;
  const str = (): string => {
    const end = b.indexOf(0, at);
    const s = b.toString('latin1', at, end);
    at = end + 1;
    return s;
  };
  const u32 = (): number => b.readUInt32LE((at += 4) - 4);
  const cls = (): Record<string, unknown> => {
    assert.equal(str(), '');
    let n = 0;
    for (let shift = 0, byte = 0x80; byte >= 0x80; shift += 7) n |= ((byte = b[at++]!) & 0x7f) << shift;
    const out: Record<string, unknown> = {};
    const children: [string, number][] = [];
    for (let i = 0; i < n; i++) {
      if (b[at++] === 0) children.push([str(), u32()]);
      else {
        const kind = b[at++];
        const name = str();
        out[name] = kind === 0 ? str() : kind === 1 ? b.readFloatLE((at += 4) - 4) : u32();
      }
    }
    const end = u32();
    for (const [name, offset] of children) {
      assert.equal(offset, at, `${name} 자리`);
      out[name] = cls();
    }
    assert.equal(end, at, '클래스 끝 자리');
    return out;
  };
  const root = cls();
  assert.equal(b.readUInt32LE(12), at, 'enum 표 자리');
  assert.equal(b.length, at + 4);
  assert.equal(root.version, 2);
  const pv = root.ProfileVariables as Record<string, unknown>;
  const items = pv.items as number;
  const vars = Array.from({ length: items }, (_, i): [string, number] => {
    const item = pv[`Item${i}`] as { name: string; data: { singleType: string; value: number } };
    assert.equal(item.data.singleType, 'SCALAR');
    return [item.name, item.data.value];
  });
  assert.equal(pv[`Item${items}`], undefined);
  return { items, vars };
}

const WELCOME: [string, number] = ['bis_welcomescreenshown', 1];

test('withWelcomeSeen: 파일이 없거나 변수가 없으면 환영 창 값만 담아 만든다', () => {
  const made = withWelcomeSeen(null)!;
  assert.deepEqual(parse(made), { items: 1, vars: [WELCOME] });
  assert.deepEqual(parse(EMPTY), { items: 0, vars: [] });
  assert.deepEqual(withWelcomeSeen(EMPTY), made);
  assert.equal(withWelcomeSeen(made), null, '두 번 적지 않는다');
});

test('withWelcomeSeen: 있던 변수는 그대로 두고 끝에 더한다', () => {
  const before = parse(THREE);
  assert.equal(before.items, 3);
  const out = withWelcomeSeen(THREE)!;
  assert.deepEqual(parse(out).vars, [...before.vars, WELCOME]);
  assert.equal(withWelcomeSeen(out), null);
});

test('withWelcomeSeen: 변수 수가 늘며 개수 칸이 한 바이트에서 두 바이트가 돼도 자리가 맞는다', () => {
  // ProfileVariables 의 항목 수는 items, slots 와 변수들이다. 변수 126개에서 128 을 넘는다.
  let buf = withWelcomeSeen(null)!;
  for (let i = 1; i <= 130; i++) {
    const renamed = Buffer.from(buf);
    renamed.write(`v${String(i).padStart(WELCOME[0].length - 1, '0')}`, buf.indexOf(WELCOME[0], 0, 'latin1'), 'latin1');
    buf = withWelcomeSeen(renamed)!;
    const { items, vars } = parse(buf);
    assert.equal(items, i + 1);
    assert.deepEqual(vars.at(-1), WELCOME);
    assert.equal(new Set(vars.map(([name]) => name)).size, i + 1);
  }
});

test('markWelcomeSeen: 읽지 못하는 파일은 건드리지 않고 임시 파일도 남기지 않는다', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'arma-mcp-vars-'));
  const file = path.join(dir, 'Users', 'a_c1', 'a_c1.vars.Arma3Profile');
  assert.equal(markWelcomeSeen(file), true);
  assert.equal(markWelcomeSeen(file), false);
  assert.deepEqual(readdirSync(path.dirname(file)), ['a_c1.vars.Arma3Profile']);

  for (const broken of [Buffer.from('version=2;\n'), THREE.subarray(0, 200), Buffer.alloc(0)]) {
    writeFileSync(file, broken);
    assert.throws(() => markWelcomeSeen(file));
    assert.deepEqual(readFileSync(file), broken);
  }
});
