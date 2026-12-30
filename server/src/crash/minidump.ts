// minidump.ts: Windows 미니덤프(.mdmp)에서 크래시 분석에 쓰는 부분만 읽는다.
//
// Arma 의 덤프는 70~90MB 지만 필요한 것은 앞쪽 표 몇 개와 크래시한 스레드의 스택뿐이다. 파일을 통째로 올리지 않고 그 자리만 읽는다.
// 모든 길이와 개수는 파일에서 온 값이라 상한을 둔다. 잘린 파일이나 다른 파일이면 DumpError 를 던진다.

import { open, type FileHandle } from 'node:fs/promises';

const STREAM_THREADS = 3;
const STREAM_MODULES = 4;
const STREAM_MEMORY = 5;
const STREAM_EXCEPTION = 6;
const STREAM_SYSTEM = 7;
const STREAM_MISC = 15;
const STREAM_THREAD_NAMES = 24;
const MODULE_SIZE = 108;
const THREAD_SIZE = 48;
const MEMORY_SIZE = 16;
const MAX_STREAMS = 256;
const MAX_ITEMS = 65536;
const MAX_NAME_BYTES = 2048;
const MAX_CONTEXT = 64 * 1024;
const MAX_STACK = 16 * 1024 * 1024;
const ARCH_AMD64 = 9;
const MISC_PROCESS_TIMES = 2;
const VERSION_SIGNATURE = 0xfeef04bd;

export class DumpError extends Error {}

export interface DumpModule {
  name: string;
  path: string;
  base: bigint;
  size: number;
  /** PE 머리글의 시각. 디스크의 파일이 같은 것인지 가릴 때 쓴다. */
  timestamp: number;
  version: string | null;
}

interface Location {
  size: number;
  rva: number;
}

interface MemoryRange extends Location {
  start: bigint;
}

export interface DumpThread {
  id: number;
  stackStart: bigint;
  /** Arma 의 덤프는 여기의 rva 가 0 이고 내용은 메모리 목록에만 있다. */
  stack: Location;
  context: Location;
}

export interface DumpException {
  threadId: number;
  code: number;
  address: bigint;
  params: bigint[];
  context: Location;
}

export interface Minidump {
  sizeBytes: number;
  /** 덤프를 쓴 시각(epoch ms). */
  time: number;
  /** 게임이 시작한 시각(epoch ms). 덤프에 없으면 null. */
  processStart: number | null;
  /** 64비트 게임이다. 아니면 스택을 풀지 않는다. */
  x64: boolean;
  modules: DumpModule[];
  threads: DumpThread[];
  /** 예외가 난 스레드의 이름. 이름을 안 붙인 스레드면 null. */
  threadName: string | null;
  memory: MemoryRange[];
  exception: DumpException | null;
}

export class DumpReader {
  private constructor(private readonly fh: FileHandle, private readonly size: number) {}

  static async open(file: string): Promise<DumpReader> {
    const fh = await open(file, 'r');
    try {
      return new DumpReader(fh, (await fh.stat()).size);
    } catch (e) {
      await fh.close();
      throw e;
    }
  }

  close(): Promise<void> {
    return this.fh.close();
  }

  async bytes(loc: Location, max: number): Promise<Buffer> {
    if (loc.size > max || loc.rva + loc.size > this.size) throw new DumpError('덤프가 잘렸거나 값이 이상하다');
    const buf = Buffer.alloc(loc.size);
    let done = 0;
    while (done < buf.length) {
      const { bytesRead } = await this.fh.read(buf, done, buf.length - done, loc.rva + done);
      if (bytesRead === 0) throw new DumpError('덤프가 잘렸다');
      done += bytesRead;
    }
    return buf;
  }

  context(loc: Location): Promise<Buffer> {
    return this.bytes(loc, MAX_CONTEXT);
  }

  /** 스레드의 스택 메모리. 덤프에 없으면 null. */
  async stack(dump: Minidump, thread: DumpThread): Promise<Buffer | null> {
    if (thread.stack.rva !== 0) return this.bytes(thread.stack, MAX_STACK);
    const range = dump.memory.find((m) => thread.stackStart >= m.start && thread.stackStart < m.start + BigInt(m.size));
    if (!range) return null;
    const skip = Number(thread.stackStart - range.start);
    return this.bytes({ rva: range.rva + skip, size: Math.min(thread.stack.size, range.size - skip) }, MAX_STACK);
  }

  async parse(): Promise<Minidump> {
    const head = await this.bytes({ rva: 0, size: 32 }, 32);
    if (head.toString('latin1', 0, 4) !== 'MDMP') throw new DumpError('미니덤프가 아니다');
    const count = head.readUInt32LE(8);
    if (count > MAX_STREAMS) throw new DumpError('덤프의 표 수가 이상하다');
    const dir = await this.bytes({ rva: head.readUInt32LE(12), size: count * 12 }, MAX_STREAMS * 12);
    const streams = new Map<number, Location>();
    for (let i = 0; i < count; i++) {
      const type = dir.readUInt32LE(i * 12);
      if (type !== 0) streams.set(type, { size: dir.readUInt32LE(i * 12 + 4), rva: dir.readUInt32LE(i * 12 + 8) });
    }
    const stream = async (type: number): Promise<Buffer | null> => {
      const loc = streams.get(type);
      return loc ? this.bytes(loc, 4 * 1024 * 1024) : null;
    };
    const system = await stream(STREAM_SYSTEM);
    const fault = exception(await stream(STREAM_EXCEPTION));
    return {
      sizeBytes: this.size,
      time: head.readUInt32LE(20) * 1000,
      processStart: processStart(await stream(STREAM_MISC)),
      x64: system !== null && system.length >= 2 && system.readUInt16LE(0) === ARCH_AMD64,
      modules: await this.modules(await stream(STREAM_MODULES)),
      threads: threads(await stream(STREAM_THREADS)),
      threadName: fault ? await this.threadName(await stream(STREAM_THREAD_NAMES), fault.threadId) : null,
      memory: memory(await stream(STREAM_MEMORY)),
      exception: fault,
    };
  }

  private async text(rva: number): Promise<string> {
    const len = (await this.bytes({ rva, size: 4 }, 4)).readUInt32LE(0);
    return (await this.bytes({ rva: rva + 4, size: len }, MAX_NAME_BYTES)).toString('utf16le');
  }

  private async threadName(b: Buffer | null, id: number): Promise<string | null> {
    const at = items(b, 12).find((i) => b!.readUInt32LE(i) === id);
    return at === undefined ? null : (await this.text(Number(b!.readBigUInt64LE(at + 4)))) || null;
  }

  private async modules(b: Buffer | null): Promise<DumpModule[]> {
    const out: DumpModule[] = [];
    for (const at of items(b, MODULE_SIZE)) {
      const path = await this.text(b!.readUInt32LE(at + 20));
      const ms = b!.readUInt32LE(at + 32);
      const ls = b!.readUInt32LE(at + 36);
      out.push({
        name: path.slice(path.lastIndexOf('\\') + 1),
        path,
        base: b!.readBigUInt64LE(at),
        size: b!.readUInt32LE(at + 8),
        timestamp: b!.readUInt32LE(at + 16),
        version: b!.readUInt32LE(at + 24) === VERSION_SIGNATURE ? `${ms >>> 16}.${ms & 0xffff}.${ls >>> 16}.${ls & 0xffff}` : null,
      });
    }
    return out;
  }
}

/** 개수 뒤에 고정 크기 항목이 이어지는 표의 항목 위치들. */
function items(b: Buffer | null, size: number): number[] {
  if (!b || b.length < 4) return [];
  const count = b.readUInt32LE(0);
  if (count > MAX_ITEMS || 4 + count * size > b.length) throw new DumpError('덤프의 항목 수가 이상하다');
  return Array.from({ length: count }, (_, i) => 4 + i * size);
}

function threads(b: Buffer | null): DumpThread[] {
  return items(b, THREAD_SIZE).map((at) => ({
    id: b!.readUInt32LE(at),
    stackStart: b!.readBigUInt64LE(at + 24),
    stack: { size: b!.readUInt32LE(at + 32), rva: b!.readUInt32LE(at + 36) },
    context: { size: b!.readUInt32LE(at + 40), rva: b!.readUInt32LE(at + 44) },
  }));
}

function memory(b: Buffer | null): MemoryRange[] {
  return items(b, MEMORY_SIZE).map((at) => ({ start: b!.readBigUInt64LE(at), size: b!.readUInt32LE(at + 8), rva: b!.readUInt32LE(at + 12) }));
}

function exception(b: Buffer | null): DumpException | null {
  if (!b || b.length < 168) return null;
  const params = Math.min(b.readUInt32LE(32), 15);
  return {
    threadId: b.readUInt32LE(0),
    code: b.readUInt32LE(8),
    address: b.readBigUInt64LE(24),
    params: Array.from({ length: params }, (_, i) => b.readBigUInt64LE(40 + i * 8)),
    context: { size: b.readUInt32LE(160), rva: b.readUInt32LE(164) },
  };
}

function processStart(b: Buffer | null): number | null {
  if (!b || b.length < 24 || (b.readUInt32LE(4) & MISC_PROCESS_TIMES) === 0) return null;
  return b.readUInt32LE(12) * 1000 || null;
}
