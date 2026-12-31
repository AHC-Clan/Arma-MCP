// keySteps.ts: 누를 키 목록을 시험 DLL 이 읽는 눌림과 뗌의 목록으로 바꾼다.
//
// 키 번호는 DIK 코드다. SQF 의 KeyDown 과 CBA 키 설정이 쓰는 번호와 같다. 128 이상은 확장 키다.

/** 이름은 소문자로 견준다. */
const NAMED: Record<string, number> = {
  esc: 1, escape: 1, minus: 12, '-': 12, equals: 13, '=': 13, backspace: 14, tab: 15, '[': 26, ']': 27, enter: 28, return: 28,
  ctrl: 29, lctrl: 29, ';': 39, "'": 40, '`': 41, shift: 42, lshift: 42, '\\': 43, ',': 51, '.': 52, '/': 53, rshift: 54,
  numpadmultiply: 55, alt: 56, lalt: 56, space: 57, capslock: 58, numlock: 69, scrolllock: 70,
  numpad7: 71, numpad8: 72, numpad9: 73, numpadsubtract: 74, numpad4: 75, numpad5: 76, numpad6: 77, numpadadd: 78,
  numpad1: 79, numpad2: 80, numpad3: 81, numpad0: 82, numpaddecimal: 83, f11: 87, f12: 88,
  numpadenter: 156, rctrl: 157, numpaddivide: 181, ralt: 184, home: 199, up: 200, pageup: 201, left: 203, right: 205,
  end: 207, down: 208, pagedown: 209, insert: 210, delete: 211,
};
const ROWS: readonly (readonly [number, string])[] = [
  [2, '1234567890'],
  [16, 'qwertyuiop'],
  [30, 'asdfghjkl'],
  [44, 'zxcvbnm'],
];
for (const [first, row] of ROWS) [...row].forEach((ch, i) => (NAMED[ch] = first + i));
for (let i = 1; i <= 10; i++) NAMED[`f${i}`] = 58 + i;

export interface KeyPress {
  key: string;
  ms?: number;
  times?: number;
  gapMs?: number;
}

export interface KeyPlan {
  /** DLL 에 넘기는 글. `<ms>:<DIK>:<1 누름, 0 뗌>` 을 쉼표로 잇는다. */
  steps: string;
  events: number;
  ms: number;
}

export const DEFAULT_HOLD_MS = 100;
export const DEFAULT_GAP_MS = 100;
/** 조합 키 뒤의 쉼. 엔진은 Ctrl 을 뗀 뒤 0.1초가 지나도 다음 키를 Ctrl 조합으로 본다(0.2초면 아니다). */
export const DEFAULT_CHORD_GAP_MS = 250;
/** 조합 키는 차례로 누른다. 같은 프레임에 들어가면 게임이 앞 키를 못 볼 수 있다. */
const CHORD_STEP_MS = 40;
export const MAX_KEYS_MS = 60_000;
const MAX_EVENTS = 600;

/** 키 하나의 DIK 번호. 이름이나 번호(35, 0x23)를 받는다. 모르면 null. */
export function keyCode(name: string): number | null {
  const text = name.trim().toLowerCase();
  const named = Object.hasOwn(NAMED, text) ? NAMED[text]! : null;
  if (named !== null) return named;
  // 한 자리 숫자는 위에서 숫자 키로 읽었다.
  if (!/^(0x[0-9a-f]{1,2}|\d{2,3})$/.test(text)) return null;
  const n = Number(text);
  return n >= 1 && n <= 255 ? n : null;
}

/** 틀린 값이면 던진다. */
export function planKeys(keys: readonly (string | KeyPress)[]): KeyPlan {
  const out: string[] = [];
  let at = 0;
  let end = 0;
  for (const item of keys) {
    const { key, ms = DEFAULT_HOLD_MS, times = 1, gapMs } = typeof item === 'string' ? { key: item, gapMs: undefined } : item;
    const codes = key.split('+').map((name) => {
      const code = keyCode(name);
      if (code === null) throw new Error(`모르는 키: "${name.trim()}" (${key}). 이름(H, Ctrl, F5, Up, NumpadAdd)이나 DIK 번호를 준다`);
      return code;
    });
    if (new Set(codes).size !== codes.length) throw new Error(`같은 키가 두 번 들었다: ${key}`);
    const gap = gapMs ?? (codes.length > 1 ? DEFAULT_CHORD_GAP_MS : DEFAULT_GAP_MS);
    for (let n = 0; n < times; n++) {
      codes.forEach((code, i) => out.push(`${at + i * CHORD_STEP_MS}:${code}:1`));
      at += (codes.length - 1) * CHORD_STEP_MS + ms;
      [...codes].reverse().forEach((code, i) => out.push(`${at + i * CHORD_STEP_MS}:${code}:0`));
      at += (codes.length - 1) * CHORD_STEP_MS;
      end = at;
      at += gap;
    }
    if (end > MAX_KEYS_MS) throw new Error(`한 번에 ${MAX_KEYS_MS / 1000}초까지만 누른다. 나눠 부른다`);
    if (out.length > MAX_EVENTS) throw new Error('한 번에 누르는 키가 너무 많다. 나눠 부른다');
  }
  return { steps: out.join(','), events: out.length, ms: end };
}
