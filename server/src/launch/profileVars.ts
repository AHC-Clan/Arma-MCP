// profileVars.ts — 클라 프로필에 게임과 모드의 환영 창을 이미 본 것으로 적는다.
//
// 게임은 profileNamespace 에 BIS_welcomeScreenShown 이 없으면 메인 메뉴 위에 환영 창을 띄운다
// (BIS_fnc_showWelcomeScreen). -autotest 실행만 건너뛴다. 미션 없이 띄운 클라와 자동 접속이 풀려
// 메인 메뉴로 온 클라에서 이 창이 화면을 막는다. 그래서 띄우기 전에 그 값을 프로필에 적는다.
// 자동 접속이 풀리는 일 자체는 이 값으로 막지 못한다. 환영 창은 그 뒤에 뜬다.
//
// RHS 는 RHS_welcomeShown 이 없으면 제 환영 창을 띄운다. 이 창은 -autotest 실행에도 떠서, 누가 CONTINUE 를
// 누를 때까지 미션이 시작되지 않는다. 데몬 없이 띄운 시험 게임은 애드온의 fn_skipWelcome 이 같은 값을 넣는다.
// 두 목록은 같아야 한다.
//
// profileNamespace 는 <이름>.vars.Arma3Profile 에 raP(바이너리 config)로 저장된다. 최상위 클래스
// ProfileVariables 가 items(변수 수), slots 와 Item0 부터의 클래스를 가진다. 클래스 자리는 파일 처음부터
// 센 값이라, 변수를 더하면 그 뒤의 자리 값을 모두 밀어야 한다.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

interface SeenVar {
  /** 게임은 변수 이름을 소문자로 저장한다. */
  name: string;
  /** 창을 띄우는 스크립트가 읽는 형식이다. RHS 는 참거짓이 아니면 SQF 오류를 낸다. */
  value: number | boolean;
}

/** 환영 창을 본 것으로 적는 변수. */
const WELCOME_VARS: readonly SeenVar[] = [
  { name: 'bis_welcomescreenshown', value: 1 },
  { name: 'rhs_welcomeshown', value: true },
];

const RAP_MAGIC = Buffer.from('\0raP', 'latin1');
/** 머리(표식, 0, 8, enum 표 자리)의 크기. 최상위 클래스가 바로 뒤에 온다. */
const RAP_HEADER = 16;
const ENUM_OFFSET_AT = 12;

/** config 항목 종류. */
const ENTRY_CLASS = 0;
const ENTRY_VALUE = 1;
const ENTRY_ARRAY = 2;
/** 값 종류. */
const VALUE_STRING = 0;
const VALUE_FLOAT = 1;
const VALUE_INT = 2;
const VALUE_ARRAY = 3;

const str = (s: string): Buffer => Buffer.from(`${s}\0`, 'latin1');
const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const f32 = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeFloatLE(n);
  return b;
};
/** 7비트씩 끊어 적는 개수. */
const count = (n: number): Buffer => {
  const bytes: number[] = [];
  let rest = n;
  do {
    bytes.push((rest & 0x7f) | (rest > 0x7f ? 0x80 : 0));
    rest >>>= 7;
  } while (rest > 0);
  return Buffer.from(bytes);
};
const classEntry = (name: string, offset: number): Buffer => Buffer.concat([Buffer.from([ENTRY_CLASS]), str(name), u32(offset)]);
const valueEntry = (kind: number, name: string, value: Buffer): Buffer =>
  Buffer.concat([Buffer.from([ENTRY_VALUE, kind]), str(name), value]);

/** 클래스 하나의 표. 뒤에 표가 끝난 자리 값(end)이 붙는다. */
const table = (entries: readonly Buffer[], end: number): Buffer =>
  Buffer.concat([str(''), count(entries.length), ...entries, u32(end)]);

/** 파일의 start 자리에 놓일 변수 하나. */
function varItem(v: SeenVar, start: number): Buffer {
  const [type, value] =
    typeof v.value === 'boolean'
      ? ['BOOL', valueEntry(VALUE_INT, 'value', u32(v.value ? 1 : 0))] as const
      : ['SCALAR', valueEntry(VALUE_FLOAT, 'value', f32(v.value))] as const;
  const data = (end: number): Buffer => table([valueEntry(VALUE_STRING, 'singleType', str(type)), value], end);
  const item = (dataAt: number, end: number): Buffer =>
    table(
      [
        valueEntry(VALUE_STRING, 'name', str(v.name)),
        classEntry('data', dataAt),
        valueEntry(VALUE_INT, 'readOnly', u32(0)),
      ],
      end,
    );
  const dataAt = start + item(0, 0).length;
  const end = dataAt + data(0).length;
  return Buffer.concat([item(dataAt, end), data(end)]);
}

/** 변수 하나만 담은 파일. */
function newVars(v: SeenVar): Buffer {
  const root = (varsAt: number, end: number): Buffer =>
    table([valueEntry(VALUE_INT, 'version', u32(2)), classEntry('ProfileVariables', varsAt)], end);
  const vars = (itemAt: number, end: number): Buffer =>
    table([valueEntry(VALUE_INT, 'items', u32(1)), valueEntry(VALUE_INT, 'slots', u32(15)), classEntry('Item0', itemAt)], end);
  const varsAt = RAP_HEADER + root(0, 0).length;
  const itemAt = varsAt + vars(0, 0).length;
  const item = varItem(v, itemAt);
  const end = itemAt + item.length;
  return Buffer.concat([RAP_MAGIC, u32(0), u32(8), u32(end), root(varsAt, end), vars(itemAt, end), item, u32(0)]);
}

interface RapEntry {
  type: number;
  name: string;
  /** 값이나 클래스 자리 값이 적힌 곳. */
  valueAt: number;
}

interface RapClass {
  countAt: number;
  countEnd: number;
  entries: RapEntry[];
  /** 표가 끝난 자리 값이 적힌 곳. */
  endAt: number;
}

/** 클래스를 읽으며 자리 값이 적힌 곳을 모두 모은다. 모르는 종류나 파일 밖을 만나면 던진다. */
class RapReader {
  readonly offsetsAt: number[] = [];

  constructor(private readonly buf: Buffer) {}

  classAt(start: number): RapClass {
    let at = this.skipString(start);
    const countAt = at;
    let n: number;
    [n, at] = this.count(at);
    const countEnd = at;
    const entries: RapEntry[] = [];
    for (let i = 0; i < n; i++) {
      const type = this.buf.readUInt8(at++);
      const kind = type === ENTRY_VALUE ? this.buf.readUInt8(at++) : type === ENTRY_ARRAY ? VALUE_ARRAY : null;
      if (type !== ENTRY_CLASS && kind === null) throw new Error(`모르는 항목 종류 ${type}`);
      const valueAt = this.skipString(at);
      entries.push({ type, name: this.buf.toString('latin1', at, valueAt - 1), valueAt });
      if (kind === null) {
        this.offsetsAt.push(valueAt);
        at = valueAt + 4;
      } else {
        at = this.skipValue(kind, valueAt);
      }
    }
    this.offsetsAt.push(at);
    for (const e of entries) {
      if (e.type === ENTRY_CLASS) this.classAt(this.buf.readUInt32LE(e.valueAt));
    }
    return { countAt, countEnd, entries, endAt: at };
  }

  private skipString(at: number): number {
    const end = this.buf.indexOf(0, at);
    if (end < 0) throw new Error('글이 끝나지 않는다');
    return end + 1;
  }

  private count(at: number): [value: number, next: number] {
    let value = 0;
    for (let shift = 0; ; shift += 7) {
      const byte = this.buf.readUInt8(at++);
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return [value, at];
    }
  }

  private skipValue(kind: number, at: number): number {
    if (kind === VALUE_STRING) return this.skipString(at);
    if (kind === VALUE_FLOAT || kind === VALUE_INT) return at + 4;
    if (kind !== VALUE_ARRAY) throw new Error(`모르는 값 종류 ${kind}`);
    let [n, next] = this.count(at);
    for (; n > 0; n--) next = this.skipValue(this.buf.readUInt8(next), next + 1);
    return next;
  }
}

/**
 * vars.Arma3Profile 본문에 환영 창을 모두 본 것으로 적은 새 본문. 이미 다 적혀 있으면 null.
 * 본문이 없거나 변수가 하나도 없으면 그 값들만 담은 본문이다. 읽지 못하는 본문이면 던진다.
 */
export function withWelcomeSeen(buf: Buffer | null): Buffer | null {
  let next: Buffer | null = null;
  for (const v of WELCOME_VARS) next = withVar(next ?? buf, v) ?? next;
  return next;
}

/** 변수 하나를 더한 새 본문. 같은 이름이 있으면 null. */
function withVar(buf: Buffer | null, v: SeenVar): Buffer | null {
  if (!buf) return newVars(v);
  if (buf.includes(`name\0${v.name}\0`, 0, 'latin1')) return null;
  if (!buf.subarray(0, RAP_MAGIC.length).equals(RAP_MAGIC)) throw new Error('raP 파일이 아니다');

  const reader = new RapReader(buf);
  const root = reader.classAt(RAP_HEADER);
  const varsAt = root.entries.find((e) => e.type === ENTRY_CLASS && e.name === 'ProfileVariables')?.valueAt;
  if (varsAt === undefined) throw new Error('ProfileVariables 가 없다');
  const vars = new RapReader(buf).classAt(buf.readUInt32LE(varsAt));
  const itemsAt = vars.entries.find((e) => e.type === ENTRY_VALUE && e.name === 'items')?.valueAt;
  if (itemsAt === undefined) throw new Error('items 가 없다');
  const items = buf.readUInt32LE(itemsAt);
  if (items === 0) return newVars(v);

  // 변수 클래스들이 파일 끝(enum 표)까지 이어질 때만 그 끝에 하나를 더할 수 있다.
  const end = buf.readUInt32LE(ENUM_OFFSET_AT);
  const itemName = `Item${items}`;
  if (buf.readUInt32LE(root.endAt) !== end || buf.readUInt32LE(vars.endAt) !== end || vars.entries.some((e) => e.name === itemName)) {
    throw new Error('모르는 구조다');
  }

  const newCount = count(vars.entries.length + 1);
  const countGrowth = newCount.length - (vars.countEnd - vars.countAt);
  const growth = countGrowth + classEntry(itemName, 0).length;
  const item = varItem(v, end + growth);
  const out = Buffer.concat([
    buf.subarray(0, vars.countAt),
    newCount,
    buf.subarray(vars.countEnd, vars.endAt),
    classEntry(itemName, end + growth),
    buf.subarray(vars.endAt, end),
    item,
    buf.subarray(end),
  ]);
  const moved = (at: number): number => at + (at >= vars.endAt ? growth : at >= vars.countEnd ? countGrowth : 0);
  for (const at of reader.offsetsAt) out.writeUInt32LE(moved(buf.readUInt32LE(at)), moved(at));
  out.writeUInt32LE(items + 1, moved(itemsAt));
  for (const at of [ENUM_OFFSET_AT, root.endAt, vars.endAt]) out.writeUInt32LE(end + growth + item.length, moved(at));
  return out;
}

/** file 에 환영 창을 본 것으로 적는다. 이미 적혀 있으면 손대지 않고 false 를 돌려준다. */
export function markWelcomeSeen(file: string): boolean {
  const next = withWelcomeSeen(existsSync(file) ? readFileSync(file) : null);
  if (!next) return false;
  mkdirSync(path.dirname(file), { recursive: true });
  // 다른 변수도 든 파일이다. 임시 파일에 다 쓴 뒤 바꿔 쓰다 만 파일이 남지 않게 한다.
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, next);
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return true;
}
