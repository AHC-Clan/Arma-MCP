// frame.ts — 길이 프리픽스 UTF-8 프레이밍. DLL의 FrameCodec 과 바이트 호환.
//   [4바이트 LE uint32 길이][payload: UTF-8]
//
// AHC_TacticalMap/project/webserver/src/frame.js 를 TS 로 포팅.

export const MAX_FRAME = 1 * 1024 * 1024; // kMaxFrameBytes 미러

export function encode(payloadStr: string): Buffer {
  const length = Buffer.byteLength(payloadStr, 'utf8');
  const frame = Buffer.allocUnsafe(4 + length);
  frame.writeUInt32LE(length, 0);
  frame.write(payloadStr, 4, length, 'utf8');
  return frame;
}

/**
 * 한 덩어리로 온 프레임은 원본 버퍼에서 곧바로 디코딩한다. 나뉜 프레임만
 * 조립하고, 헤더가 완성되자마자 크기를 검증한다. UTF-8 변환은 본문 전체에 한 번이다.
 */
export function makeDecoder(): (chunk: Buffer) => string[] {
  const header = Buffer.allocUnsafe(4);
  let headerBytes = 0;
  let body: Buffer | null = null;
  let bodyBytes = 0;

  return function feed(chunk: Buffer): string[] {
    const out: string[] = [];
    let pos = 0;
    while (pos < chunk.length) {
      if (!body) {
        let length: number;
        if (headerBytes === 0 && chunk.length - pos >= 4) {
          length = chunk.readUInt32LE(pos);
          pos += 4;
        } else {
          const n = chunk.copy(header, headerBytes, pos, pos + 4 - headerBytes);
          headerBytes += n;
          pos += n;
          if (headerBytes < 4) break;
          length = header.readUInt32LE(0);
          headerBytes = 0;
        }
        if (length > MAX_FRAME) throw new Error('frame too large: ' + length);
        if (chunk.length - pos >= length) {
          out.push(chunk.toString('utf8', pos, pos + length));
          pos += length;
          continue;
        }
        body = Buffer.allocUnsafe(length);
        bodyBytes = 0;
      }
      const copied = chunk.copy(body, bodyBytes, pos, pos + body.length - bodyBytes);
      pos += copied;
      bodyBytes += copied;
      if (bodyBytes === body.length) {
        out.push(body.toString('utf8'));
        body = null;
      }
    }
    return out;
  };
}
