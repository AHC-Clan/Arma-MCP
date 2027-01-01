// Count encoded texels in each stored level. No pixel conversion or GPU allocation.
export interface Level {
  width: number;
  height: number;
  bytes: number;
  storedBytes: number;
  lzo?: boolean;
}

export interface Texture {
  format: string;
  width: number;
  height: number;
  layers: number;
  levels: Level[];
  bytes: number;
  topBytes: number;
}

// Original artwork and runtime textures have separate totals.
export function imageDimensions(b: Buffer, ext: string) {
  function dimensions(width: number, height: number) {
    if (width <= 0 || height <= 0 || width > 1000000 || height > 1000000) throw Error('이미지 크기를 확인하세요.');
    return { width, height };
  }
  if (
    ext === 'png' &&
    b.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
    b.toString('ascii', 12, 16) === 'IHDR'
  )
    return dimensions(b.readUInt32BE(16), b.readUInt32BE(20));
  if (ext === 'psd' && b.toString('ascii', 0, 4) === '8BPS')
    return dimensions(b.readUInt32BE(18), b.readUInt32BE(14));
  if (ext === 'bmp' && b.toString('ascii', 0, 2) === 'BM') {
    if (b.readUInt32LE(14) === 12) return dimensions(b.readUInt16LE(18), b.readUInt16LE(20));
    return dimensions(b.readInt32LE(18), Math.abs(b.readInt32LE(22)));
  }
  if (ext === 'tga' && b.length >= 18 && [1, 2, 3, 9, 10, 11].includes(b[2]!))
    return dimensions(b.readUInt16LE(12), b.readUInt16LE(14));
  if ((ext === 'jpeg' || ext === 'jpg') && b.readUInt16BE(0) === 0xffd8) {
    let pos = 2;
    while (pos + 4 <= b.length && b[pos] === 0xff) {
      while (b[pos] === 0xff) pos++;
      const marker = b[pos++]!;
      if (marker === 0xda || marker === 0xd9) break;
      const length = b.readUInt16BE(pos);
      if (length < 2 || pos + length > b.length) break;
      if (length >= 8 && marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
        return dimensions(b.readUInt16BE(pos + 5), b.readUInt16BE(pos + 3));
      pos += length;
    }
  }
  throw Error('원본 이미지의 해상도를 읽지 못했습니다.');
}

// Positive sizes are bytes per 4x4 block. Negative sizes are bytes per pixel.
type Encoding = [string, number];
const paaTypes: Record<number, Encoding> = {
  0xff01: ['DXT1', 8],
  0xff02: ['DXT2', 16],
  0xff03: ['DXT3', 16],
  0xff04: ['DXT4', 16],
  0xff05: ['DXT5', 16],
  0x4444: ['RGBA4444', -2],
  0x1555: ['RGBA5551', -2],
  0x8888: ['RGBA8888', -4],
  0x8080: ['LA88', -2],
};

function encodedBytes(w: number, h: number, unit: number): number {
  return unit > 0 ? Math.ceil(w / 4) * Math.ceil(h / 4) * unit : w * h * -unit;
}

function texture(format: string, levels: Level[], layers = 1): Texture {
  const first = levels[0];
  if (!first) throw Error('밉맵이 없습니다.');
  return {
    format,
    width: first.width,
    height: first.height,
    layers,
    levels,
    topBytes: first.bytes,
    bytes: levels.reduce((n, l) => n + l.bytes, 0),
  };
}

export function paa(b: Buffer): Texture {
  const encoding = paaTypes[b.readUInt16LE(0)];
  if (!encoding) throw Error('지원하지 않는 PAA 형식 0x' + b.readUInt16LE(0).toString(16));
  const [format, unit] = encoding;
  let i = 2;
  while (b.toString('latin1', i, i + 4) === 'GGAT') i += 12 + b.readUInt32LE(i + 8);
  i += 2 + b.readUInt16LE(i) * 3;
  const levels: Level[] = [];
  while (i < b.length) {
    const raw = b.readUInt16LE(i),
      width = raw & 0x7fff,
      height = b.readUInt16LE(i + 2);
    if (!raw && !height) break;
    const len = b.readUIntLE(i + 4, 3);
    const prev = levels.at(-1);
    if (
      !width ||
      !height ||
      !len ||
      i + 7 + len > b.length ||
      levels.length >= 32 ||
      (prev && (width > prev.width || height > prev.height || (width === prev.width && height === prev.height)))
    ) {
      throw Error('PAA 밉맵의 크기나 순서가 잘못됐습니다.');
    }
    const size = encodedBytes(width, height, unit);
    if (unit > 0 && !(raw & 0x8000) && len !== size) throw Error('PAA의 블록 수와 데이터 길이가 다릅니다.');
    levels.push({ width, height, bytes: size, storedBytes: len, lzo: !!(raw & 0x8000) });
    i += 7 + len;
  }
  return texture(format, levels);
}

function dxgi(code: number): Encoding | undefined {
  for (const [idx, base] of [70, 73, 76, 79, 82, 94, 97].entries()) {
    if (code >= base && code <= base + 2) return ['BC' + (idx + 1), idx === 0 || idx === 3 ? 8 : 16];
  }
  if ((code >= 27 && code <= 32) || code === 87 || code === 91) return ['RGBA8', -4];
  if (code === 61) return ['R8', -1];
  return undefined;
}

export function dds(b: Buffer): Texture {
  if (b.toString('latin1', 0, 4) !== 'DDS ' || b.readUInt32LE(4) !== 124 || b.readUInt32LE(76) !== 32)
    throw Error('잘못된 DDS 헤더입니다.');
  let w = b.readUInt32LE(16),
    h = b.readUInt32LE(12);
  const count = Math.max(1, b.readUInt32LE(28)),
    flags = b.readUInt32LE(80),
    caps = b.readUInt32LE(112);
  if (!w || !h || Math.max(w, h) > 65536 || count > 1 + Math.floor(Math.log2(Math.max(w, h))) || caps & 0x200000) {
    throw Error('DDS의 크기나 차원을 확인하세요.');
  }
  const type = b.toString('latin1', 84, 88);
  const formats: Record<string, Encoding> = {
    DXT1: ['DXT1', 8],
    DXT2: ['DXT2', 16],
    DXT3: ['DXT3', 16],
    DXT4: ['DXT4', 16],
    DXT5: ['DXT5', 16],
    ATI1: ['BC4', 8],
    BC4U: ['BC4', 8],
    BC4S: ['BC4', 8],
    ATI2: ['BC5', 16],
    BC5U: ['BC5', 16],
    BC5S: ['BC5', 16],
  };
  let i = 128,
    layers = 1,
    encoding: Encoding | undefined;
  if (flags & 4 && type === 'DX10') {
    if (b.readUInt32LE(132) !== 3) throw Error('2D DDS만 지원합니다.');
    encoding = dxgi(b.readUInt32LE(128));
    layers = b.readUInt32LE(140) * (b.readUInt32LE(136) & 4 ? 6 : 1);
    i += 20;
  } else {
    if (caps & 0x200) layers = (caps & 0xfc00).toString(2).split('1').length - 1;
    const bits = b.readUInt32LE(88);
    if (flags & 4) encoding = formats[type];
    else if (flags & 0x20042 && [8, 16, 24, 32].includes(bits)) encoding = [bits + 'bpp', -bits / 8];
  }
  if (!encoding || !layers || layers > 12288) throw Error('지원하지 않는 DDS 형식입니다.');
  const levels: Level[] = [];
  for (let j = 0; j < count; j++) {
    const size = encodedBytes(w, h, encoding[1]) * layers;
    i += size;
    if (i > b.length) throw Error('DDS 밉맵 데이터가 잘렸습니다.');
    levels.push({ width: w, height: h, bytes: size, storedBytes: size });
    w = Math.max(1, w >> 1);
    h = Math.max(1, h >> 1);
  }
  return texture(encoding[0], levels, layers);
}

// Keep the existing encoding and the smaller mips. A texture with only one
// level still needs a replacement base level when downsized.
export function capped(t: Texture, limit: number) {
  let width = t.width,
    height = t.height;
  if (Math.max(width, height) <= limit) return { width, height, bytes: t.bytes, saved: 0 };
  while (Math.max(width, height) > limit) {
    width = Math.max(1, width >> 1);
    height = Math.max(1, height >> 1);
  }
  const smaller = t.levels.filter((l) => Math.max(l.width, l.height) <= limit);
  let remaining = smaller.reduce((n, l) => n + l.bytes, 0);
  if (!smaller.length || smaller[0]!.width !== width || smaller[0]!.height !== height) {
    const block = /^(DXT|BC)/.test(t.format);
    const area = (w: number, h: number) => (block ? Math.ceil(w / 4) * Math.ceil(h / 4) : w * h);
    remaining += (t.topBytes / area(t.width, t.height)) * area(width, height);
  }
  return { width, height, bytes: remaining, saved: t.bytes - remaining };
}
