// stackWalk.ts: 덤프에 든 레지스터와 스택 메모리로 x64 호출 스택을 푼다.
//
// 함수마다 .xdata 에 적힌 순서대로 스택을 되돌린다(Windows 의 RtlVirtualUnwind 와 같은 규칙).
// 디스크의 파일이 없거나 바뀌어 표를 못 읽으면, 스택에서 call 바로 뒤를 가리키는 값을 찾아 잇는다. 그 칸은 scanned 로 표시한다.
// 찾은 값에는 이미 끝난 호출이 섞일 수 있다.

import type { DumpModule } from './minidump.js';
import { PeImage, type FunctionEntry } from './peImage.js';

const MAX_FRAMES = 64;
const MAX_SCANNED = 16;
const MAX_SCAN_BYTES = 512n * 1024n;
/** 덤프는 남에게 받은 것일 수 있다. 거기 적힌 네트워크 경로를 열면 그 서버에 접속하게 되므로 이 기계의 드라이브만 연다. */
const LOCAL_PATH_RE = /^[a-z]:\\/i;
const MAX_CHAIN = 32;
// CONTEXT(x64)에서 rax 부터 r15 까지, 그다음 rip 의 자리.
const CONTEXT_RAX = 0x78;
const CONTEXT_RIP = 0xf8;
const RSP = 4;
export const REGISTER_NAMES = ['rax', 'rcx', 'rdx', 'rbx', 'rsp', 'rbp', 'rsi', 'rdi', 'r8', 'r9', 'r10', 'r11', 'r12', 'r13', 'r14', 'r15'];

export interface StackFrame {
  address: bigint;
  module: DumpModule | null;
  /** 내보낸 함수 이름과 그 안의 오프셋. */
  symbol?: string;
  scanned?: true;
}

export interface CpuState {
  rip: bigint;
  regs: bigint[];
}

export function readContext(b: Buffer): CpuState | null {
  if (b.length < CONTEXT_RIP + 8) return null;
  return { rip: b.readBigUInt64LE(CONTEXT_RIP), regs: REGISTER_NAMES.map((_, i) => b.readBigUInt64LE(CONTEXT_RAX + i * 8)) };
}

export class StackWalker {
  private readonly images = new Map<DumpModule, Promise<PeImage | null>>();

  constructor(
    private readonly modules: readonly DumpModule[],
    private readonly stackStart: bigint,
    private readonly stack: Buffer,
    private readonly openImage: (m: DumpModule) => Promise<PeImage | null> = async (m) => (LOCAL_PATH_RE.test(m.path) ? PeImage.open(m.path, m) : null),
  ) {}

  async close(): Promise<void> {
    for (const image of this.images.values()) await (await image)?.close();
    this.images.clear();
  }

  moduleAt(address: bigint): DumpModule | null {
    return this.modules.find((m) => address >= m.base && address < m.base + BigInt(m.size)) ?? null;
  }

  async walk(start: CpuState): Promise<StackFrame[]> {
    const cpu: CpuState = { rip: start.rip, regs: [...start.regs] };
    const frames: StackFrame[] = [];
    while (frames.length < MAX_FRAMES && cpu.rip !== 0n) {
      const module = this.moduleAt(cpu.rip);
      const before = cpu.regs[RSP]!;
      const image = module ? await this.image(module) : null;
      frames.push(await this.frame(cpu.rip, module, image));
      let ok: boolean;
      if (!module) {
        // 첫 칸이 모듈 밖이면 잘못된 주소를 호출한 것이다. 돌아갈 주소가 스택 맨 위에 있다. 그 뒤에서 밖이면 끝이다.
        ok = frames.length === 1 && this.popReturn(cpu) && this.moduleAt(cpu.rip) !== null;
      } else {
        ok = image !== null && (await this.unwind(cpu, module, image));
      }
      if (ok && cpu.rip === 0n) break;
      if (!ok || cpu.regs[RSP]! <= before) {
        frames.push(...(await this.scan(before + 8n)));
        break;
      }
    }
    return frames;
  }

  private image(m: DumpModule): Promise<PeImage | null> {
    let image = this.images.get(m);
    if (!image) this.images.set(m, (image = this.openImage(m)));
    return image;
  }

  private async frame(address: bigint, module: DumpModule | null, image: PeImage | null, scanned = false): Promise<StackFrame> {
    const out: StackFrame = { address, module, ...(scanned ? { scanned: true as const } : {}) };
    if (!module || !image) return out;
    const rva = Number(address - module.base);
    const fn = image.functionAt(rva);
    const begin = fn ? await primaryBegin(image, fn) : null;
    const name = begin === null ? null : await image.exportAt(begin);
    if (name !== null) out.symbol = `${name}+0x${(rva - begin!).toString(16)}`;
    return out;
  }

  private read(address: bigint): bigint | null {
    const at = Number(address - this.stackStart);
    return at >= 0 && at + 8 <= this.stack.length ? this.stack.readBigUInt64LE(at) : null;
  }

  private popReturn(cpu: CpuState): boolean {
    const rip = this.read(cpu.regs[RSP]!);
    if (rip === null) return false;
    cpu.rip = rip;
    cpu.regs[RSP] = cpu.regs[RSP]! + 8n;
    return true;
  }

  /** 함수 하나를 되돌려 cpu 를 부른 쪽 상태로 바꾼다. 못 하면 false. */
  private async unwind(cpu: CpuState, module: DumpModule, image: PeImage): Promise<boolean> {
    const rva = Number(cpu.rip - module.base);
    let fn = image.functionAt(rva);
    if (!fn) return image.isCode(rva) && this.popReturn(cpu);
    let offset = rva - fn.begin;
    for (let depth = 0; depth < MAX_CHAIN; depth++) {
      const info = await readUnwindInfo(image, fn);
      if (!info) return false;
      const { regs } = cpu;
      // 틀 레지스터를 쓰는 함수는 프롤로그가 그 레지스터를 정한 뒤부터 그것을 기준으로 본다.
      const framed = info.frameReg !== 0 && offset >= info.frameSet;
      const base = framed ? regs[info.frameReg]! - info.frameOffset : regs[RSP]!;
      for (const c of info.codes) {
        // 아직 실행하지 않은 프롤로그 명령은 되돌리지 않는다.
        if (c.at > offset) continue;
        switch (c.op) {
          case 'push': {
            const v = this.read(regs[RSP]!);
            if (v === null) return false;
            regs[c.reg] = v;
            regs[RSP] = regs[RSP]! + 8n;
            break;
          }
          case 'alloc':
            regs[RSP] = regs[RSP]! + BigInt(c.size);
            break;
          case 'frame':
            regs[RSP] = regs[info.frameReg]! - info.frameOffset;
            break;
          case 'save': {
            const v = this.read(base + BigInt(c.size));
            if (v === null) return false;
            regs[c.reg] = v;
            break;
          }
          case 'machine': {
            // 인터럽트 틀. 돌아갈 주소와 스택이 통째로 놓여 있다.
            const at = regs[RSP]! + BigInt(c.size);
            const rip = this.read(at);
            const rsp = this.read(at + 24n);
            if (rip === null || rsp === null) return false;
            cpu.rip = rip;
            regs[RSP] = rsp;
            return true;
          }
        }
      }
      if (!info.chained) return this.popReturn(cpu);
      // 나뉜 함수의 앞부분은 이미 다 실행됐다.
      fn = info.chained;
      offset = Number.MAX_SAFE_INTEGER;
    }
    return false;
  }

  /** from 위쪽 스택에서 call 바로 뒤를 가리키는 값들. */
  private async scan(from: bigint): Promise<StackFrame[]> {
    const out: StackFrame[] = [];
    const start = from < this.stackStart ? this.stackStart : from;
    for (let at = start; out.length < MAX_SCANNED && at - start < MAX_SCAN_BYTES; at += 8n) {
      const value = this.read(at);
      if (value === null) break;
      const module = this.moduleAt(value);
      if (!module) continue;
      const image = await this.image(module);
      const rva = Number(value - module.base);
      if (!image || !image.isCode(rva) || !(await followsCall(image, rva))) continue;
      out.push(await this.frame(value, module, image, true));
    }
    return out;
  }
}

/** rva 바로 앞이 call 명령인가. E8 rel32, FF /2(길이 2~7)를 본다. */
async function followsCall(image: PeImage, rva: number): Promise<boolean> {
  const b = await image.bytes(rva - 7, 7);
  if (!b) return false;
  if (b[2] === 0xe8) return true;
  for (let len = 2; len <= 7; len++) if (b[7 - len] === 0xff && ((b[8 - len]! >> 3) & 7) === 2) return true;
  return false;
}

type UnwindCode =
  | { at: number; op: 'push' | 'save'; reg: number; size: number }
  | { at: number; op: 'alloc' | 'frame' | 'machine'; size: number };

interface UnwindInfo {
  frameReg: number;
  frameOffset: bigint;
  /** 틀 레지스터를 정하는 명령이 끝나는 프롤로그 오프셋. */
  frameSet: number;
  codes: UnwindCode[];
  chained: FunctionEntry | null;
}

function entryAt(b: Buffer, at: number): FunctionEntry {
  return { begin: b.readUInt32LE(at), end: b.readUInt32LE(at + 4), unwind: b.readUInt32LE(at + 8) };
}

/** 항목이 다른 항목을 가리키면(최하위 비트) 그것을 따라간다. */
async function resolveEntry(image: PeImage, fn: FunctionEntry): Promise<FunctionEntry | null> {
  for (let i = 0; i < MAX_CHAIN; i++) {
    if ((fn.unwind & 1) === 0) return fn;
    const b = await image.bytes(fn.unwind & ~1, 12);
    if (!b) return null;
    fn = entryAt(b, 0);
  }
  return null;
}

async function readUnwindInfo(image: PeImage, entry: FunctionEntry): Promise<UnwindInfo | null> {
  const fn = await resolveEntry(image, entry);
  const head = fn && (await image.bytes(fn.unwind, 4));
  if (!head) return null;
  const count = head[2]!;
  const chainedFlag = ((head[0]! >> 3) & 4) !== 0;
  const codesSize = (count + (count & 1)) * 2;
  const b = await image.bytes(fn.unwind + 4, codesSize + (chainedFlag ? 12 : 0));
  if (!b) return null;
  const info: UnwindInfo = {
    frameReg: head[3]! & 15,
    frameOffset: BigInt((head[3]! >> 4) * 16),
    frameSet: 0,
    codes: [],
    chained: chainedFlag ? entryAt(b, codesSize) : null,
  };
  for (let i = 0; i < count; ) {
    const at = b[i * 2]!;
    const code = b[i * 2 + 1]! & 15;
    const arg = b[i * 2 + 1]! >> 4;
    const u16 = (): number => (i + 1 < count ? b.readUInt16LE((i + 1) * 2) : 0);
    const u32 = (): number => (i + 2 < count ? b.readUInt32LE((i + 1) * 2) : 0);
    let slots = 1;
    switch (code) {
      case 0:
        info.codes.push({ at, op: 'push', reg: arg, size: 0 });
        break;
      case 1:
        info.codes.push({ at, op: 'alloc', size: arg === 0 ? u16() * 8 : u32() });
        slots = arg === 0 ? 2 : 3;
        break;
      case 2:
        info.codes.push({ at, op: 'alloc', size: arg * 8 + 8 });
        break;
      case 3:
        info.codes.push({ at, op: 'frame', size: 0 });
        info.frameSet = at;
        break;
      case 4:
        info.codes.push({ at, op: 'save', reg: arg, size: u16() * 8 });
        slots = 2;
        break;
      case 5:
        info.codes.push({ at, op: 'save', reg: arg, size: u32() });
        slots = 3;
        break;
      // 에필로그 표시와 xmm 저장은 스택 풀기와 상관없다. 칸 수만 건너뛴다.
      case 6:
      case 8:
        slots = 2;
        break;
      case 7:
      case 9:
        slots = 3;
        break;
      case 10:
        info.codes.push({ at, op: 'machine', size: arg === 1 ? 8 : 0 });
        break;
      default:
        return null;
    }
    i += slots;
  }
  return info;
}

/** 여러 조각으로 나뉜 함수의 첫 조각이 시작하는 자리. */
async function primaryBegin(image: PeImage, fn: FunctionEntry): Promise<number> {
  let begin = fn.begin;
  let next: FunctionEntry | null = fn;
  for (let i = 0; i < MAX_CHAIN && next; i++) {
    begin = next.begin;
    next = (await readUnwindInfo(image, next))?.chained ?? null;
  }
  return begin;
}
