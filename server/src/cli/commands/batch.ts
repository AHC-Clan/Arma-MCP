// batch.ts: arma-mcp batch. 시험 묶음을 맡기고, 끝나기를 기다리고, 결과를 본다(arma_batch).
//
// 묶음은 데몬이 돌린다. 이 명령이 끊겨도 묶음은 계속 돈다. 기다리는 동안 세션을 쥐고 있지 않는다(slot.ts 와 같다).

import path from 'node:path';
import { flagOption, normalizePathFlag, parseCommandArgs, parseDuration, readTextFile, stringListOption, stringOption } from '../args.js';
import type { CliCommand, CliContext } from '../context.js';
import { EXIT, usageError } from '../errors.js';
import { formatDuration, isRecord, num, str } from '../render.js';
import { SLOT_OPTIONS, ask, poll, slotFields } from './slot.js';

const WAIT_DEFAULT_MS = 90 * 60_000;
type Json = Record<string, unknown>;

const USAGE = `arma-mcp batch [run|plan|status|result|wait|cancel] [옵션]

게임에서 볼 것을 한 번에 맡긴다. 차례가 오면 데몬이 띄우고, 돌리고, 결과를 모으고, 끈다.

  batch run SPEC.json    묶음을 맡기고 번호를 찍는다. SPEC 은 arma_batch 의 인자와 같은 JSON 이다
                         tests 와 setup 의 file 과 covers 는 SPEC 이 있는 폴더를 기준으로 푼다
  batch run --test A.sqf [--test B.sqf]
                         SPEC 없이 SQF 파일만 차례로 돌린다. 시험 이름은 파일 이름이다
    --all                바뀐 것이 없는 시험도 모두 돌린다
    --setup FILE         시험 앞에 한 번 돌릴 파일. 여러 번 준다
    --profile NAME       저장된 실행 프로필로 띄운다. --mission PATH 로 미션을 바꾼다
    --test-mod PATH      새로 빌드한 PBO 나 모드 폴더. 여러 번 준다
    --timeout-sec N      시험 하나의 시간 제한(기본 60)
    --fps 25,45,60       같은 시험을 이 초당 장수들로 늦춰 가며 되풀이한다
    --record             시험마다 녹화하고 그림판을 만든다
    --keep-open          다 돈 뒤 게임을 끄지 않는다. 켠 채 바로 고쳐 볼 때만 쓴다
    --wait               끝날 때까지 기다렸다가 결과를 찍는다
  batch plan SPEC.json   게임을 띄우지 않고, 무엇을 왜 돌리고 무엇을 건너뛸지와 걸릴 시간을 본다
  batch                  맡은 묶음들을 본다
  batch result ID        결과를 본다
  batch wait ID          끝나면 결과를 찍고 끝난다
    --timeout 90m        기다릴 시간(기본 90m). 넘기면 종료 코드 5. 묶음은 계속 돈다
  batch cancel ID        그만둔다. 띄운 게임은 끈다

  --who, --title, --minutes, --priority, --blocking, --exclusive
                         시험 자리에 적을 것(arma-mcp help slot 참고)
  --json                 도구 JSON 을 한 줄로 찍는다

지난번에 맞았고 그 뒤로 바뀐 것이 없는 시험은 건너뛴다. 돌릴 것이 없으면 게임을 띄우지 않고 0 으로 끝난다.
시험이 모두 맞으면 0, 하나라도 틀리거나 돌리지 못했으면 1 이다.`;

/** tests 와 setup 의 file 과 covers 의 상대 경로를 SPEC 폴더 기준의 절대경로로 바꾼다. */
function resolveFiles(spec: Json, dir: string): Json {
  const fix = (v: unknown): unknown => {
    if (!isRecord(v)) return v;
    const out: Json = { ...v };
    if (typeof out.file === 'string' && !path.win32.isAbsolute(out.file)) out.file = path.win32.resolve(dir, out.file);
    if (Array.isArray(out.also)) out.also = out.also.map(fix);
    if (Array.isArray(out.covers)) out.covers = out.covers.map((c) => (typeof c === 'string' && !path.win32.isAbsolute(c) ? path.win32.resolve(dir, c) : c));
    return out;
  };
  return {
    ...spec,
    ...(Array.isArray(spec.tests) ? { tests: spec.tests.map(fix) } : {}),
    ...(Array.isArray(spec.setup) ? { setup: spec.setup.map(fix) } : {}),
  };
}

const STATE: Record<string, string> = {
  waiting: '차례를 기다림', launching: '띄우는 중', running: '도는 중', closing: '게임을 끄는 중', done: '끝남', failed: '실패', cancelled: '그만둠', interrupted: '끊김',
};

/** 언제 맞았는지. 오늘이면 시각만 적는다. */
function clock(iso: string): string {
  const at = new Date(iso);
  const time = at.toLocaleTimeString('sv').slice(0, 5);
  return at.toDateString() === new Date().toDateString() ? time : `${at.toLocaleDateString('sv')} ${time}`;
}

/** 묶음 하나를 몇 줄로. */
export function renderBatch(b: Json): string[] {
  const state = STATE[str(b.state)] ?? str(b.state);
  const eta = num(b.startsInMin);
  const bits = [state];
  if (str(b.test)) bits.push(`${str(b.test)}번째 시험`);
  if (Number.isFinite(num(b.passed))) bits.push(`맞음 ${num(b.passed)}, 틀림 ${num(b.failed)}`);
  if (Number.isFinite(eta)) bits.push(`약 ${eta}분 뒤`);
  const lines = [`${str(b.id)} ${str(b.who)} "${str(b.title)}" ${bits.join(', ')}`];
  if (str(b.why)) lines.push(`  ${str(b.why)}`);
  if (str(b.error)) lines.push(`  ${str(b.error)}`);
  const tests = Array.isArray(b.tests) ? b.tests.filter(isRecord) : [];
  for (const t of tests) {
    lines.push(`  ${t.ok === true ? '맞음' : '틀림'} ${str(t.name)} ${num(t.seconds)}초${isRecord(t.fps) ? `, 실제로 초당 ${num(t.fps.got)}장` : ''}${str(t.why) ? `: ${str(t.why)}` : ''}`);
    for (const c of (Array.isArray(t.wrong) ? t.wrong.filter(isRecord) : []).slice(0, 5)) {
      const detail = c.detail === undefined ? '' : ` (${typeof c.detail === 'string' ? c.detail : JSON.stringify(c.detail)})`;
      lines.push(`       틀림: ${str(c.label)}${detail}`);
    }
    for (const v of Array.isArray(t.videos) ? t.videos.filter(isRecord) : []) {
      const odd = Array.isArray(v.odd) ? v.odd.filter(isRecord).filter((o) => o.kind !== 'change') : [];
      lines.push(`       영상: ${str(v.file)}${odd.length > 0 ? `, 살펴볼 장 ${odd.length}곳` : ''}`);
    }
    for (const n of Array.isArray(t.notes) ? t.notes.map(String) : []) lines.push(`       ${n}`);
  }
  for (const u of Array.isArray(b.unchanged) ? b.unchanged.filter(isRecord) : []) lines.push(`  건너뜀 ${str(u.name)}: 바뀐 것이 없다. ${clock(str(u.passedAt))} 에 맞았다`);
  if (str(b.timeUpNote)) lines.push(`  ${str(b.timeUpNote)}`);
  for (const w of Array.isArray(b.warnings) ? b.warnings.map(String) : []) lines.push(`  주의: ${w}`);
  if (Array.isArray(b.skipped)) lines.push(`  돌리지 못함: ${b.skipped.map(String).join(', ')}`);
  if (b.over === true && str(b.out)) lines.push(`  결과 폴더: ${str(b.out)}`);
  return lines;
}

async function waitBatch(ctx: CliContext, id: string, ms: number, asJson: boolean): Promise<number> {
  let last = '';
  const over = await poll<Json>(ctx, 'arma_batch', { action: 'wait', id, waitMs: 0 }, ms, (json) => {
    if (json.ok !== true && json.over !== true) throw usageError(str(json.error) || `묶음 ${id} 를 찾지 못했다`);
    if (json.over === true) return json;
    const line = renderBatch(json).join(' ');
    if (line !== last) ctx.err(line);
    last = line;
    return null;
  });
  if (!over) {
    ctx.err(`${formatDuration(ms)} 안에 끝나지 않았다. 묶음은 계속 돈다. arma-mcp batch wait ${id} 로 이어 기다린다.`);
    return EXIT.timeout;
  }
  if (asJson) ctx.out(JSON.stringify(over));
  else for (const line of renderBatch(over)) ctx.out(line);
  return exitOf(over);
}

/** 끝난 묶음은 모두 맞았을 때만 0 이다. 아직 도는 것을 보기만 했으면 0 이다. */
function exitOf(b: Json): number {
  if (b.over !== true) return EXIT.ok;
  return b.state === 'done' && num(b.failed) === 0 && !Array.isArray(b.skipped) ? EXIT.ok : EXIT.failure;
}

async function run(argv: string[], ctx: CliContext): Promise<number> {
  const { values, positionals } = parseCommandArgs('batch', argv, {
    ...SLOT_OPTIONS,
    test: { type: 'string', multiple: true },
    setup: { type: 'string', multiple: true },
    profile: { type: 'string' },
    mission: { type: 'string' },
    'test-mod': { type: 'string', multiple: true },
    'timeout-sec': { type: 'string' },
    fps: { type: 'string' },
    record: { type: 'boolean' },
    'keep-open': { type: 'boolean' },
    all: { type: 'boolean' },
    wait: { type: 'boolean' },
    timeout: { type: 'string' },
    json: { type: 'boolean' },
  });
  if (flagOption(values, 'help')) {
    ctx.out(USAGE);
    return EXIT.ok;
  }
  const [action = 'status', ...rest] = positionals;
  const asJson = flagOption(values, 'json');
  const timeoutText = stringOption(values, 'timeout');
  const timeoutMs = timeoutText === undefined ? WAIT_DEFAULT_MS : parseDuration(timeoutText, '--timeout');

  if (action === 'status') {
    if (rest.length > 0) throw usageError(`batch status 는 인자를 받지 않는다: ${rest.join(' ')}`);
    const { json } = await ask(ctx, 'arma_batch', { action });
    const list = Array.isArray(json.batches) ? json.batches.filter(isRecord) : [];
    if (asJson) ctx.out(JSON.stringify(json));
    else if (list.length === 0) ctx.out('맡은 묶음이 없다');
    else for (const b of list) for (const line of renderBatch(b).slice(0, 2)) ctx.out(line);
    return EXIT.ok;
  }
  if (action === 'result' || action === 'cancel' || action === 'wait') {
    if (rest.length !== 1) throw usageError(`batch ${action} 에는 묶음 번호 하나를 준다. arma-mcp batch 로 본다.`);
    if (action === 'wait') return waitBatch(ctx, rest[0]!, timeoutMs, asJson);
    const { json } = await ask(ctx, 'arma_batch', { action, id: rest[0]! });
    if (json.ok !== true && json.id === undefined) {
      ctx.err(str(json.error));
      return EXIT.failure;
    }
    if (asJson) ctx.out(JSON.stringify(json));
    else for (const line of renderBatch(json)) ctx.out(line);
    return action === 'result' ? exitOf(json) : EXIT.ok;
  }
  if (action !== 'run' && action !== 'plan') throw usageError(`모르는 동작이다: batch ${action}. arma-mcp help batch 로 본다.`);

  const tests = stringListOption(values, 'test');
  if (rest.length > 1 || (rest.length === 1) === (tests.length > 0)) throw usageError(`batch ${action} 에는 SPEC.json 하나나 --test 를 준다.`);
  let args: Json;
  if (rest.length === 1) {
    const file = normalizePathFlag(rest[0]!, 'SPEC', ctx.paths);
    let spec: unknown;
    try {
      spec = JSON.parse(readTextFile(file, 'SPEC'));
    } catch (error) {
      if (error instanceof SyntaxError) throw usageError(`SPEC 이 JSON 이 아니다: ${error.message}`);
      throw error;
    }
    if (!isRecord(spec)) throw usageError('SPEC 은 JSON 객체여야 한다.');
    args = resolveFiles(spec, path.win32.dirname(file));
  } else {
    const limit = stringOption(values, 'timeout-sec');
    const rates = stringOption(values, 'fps')?.split(',').map(Number);
    if (rates?.some((f) => !Number.isInteger(f) || f < 5 || f > 120)) throw usageError('--fps 에는 5 에서 120 사이 정수를 쉼표로 이어 준다. 예: --fps 25,45,60');
    args = {
      tests: tests.map((t) => {
        const file = normalizePathFlag(t, '--test', ctx.paths);
        return {
          name: path.win32.parse(file).name.slice(0, 60),
          file,
          ...(limit !== undefined ? { timeoutSec: Number(limit) } : {}),
          ...(flagOption(values, 'record') ? { record: true } : {}),
          ...(rates ? { fps: rates } : {}),
        };
      }),
    };
  }
  const setup = stringListOption(values, 'setup').map((f) => ({ file: normalizePathFlag(f, '--setup', ctx.paths) }));
  if (setup.length > 0) args.setup = setup;
  const play: Json = isRecord(args.play) ? { ...args.play } : {};
  const profile = stringOption(values, 'profile');
  const mission = stringOption(values, 'mission');
  const mods = stringListOption(values, 'test-mod').map((m) => normalizePathFlag(m, '--test-mod', ctx.paths));
  if (profile !== undefined) play.profile = profile;
  if (mission !== undefined) play.mission = normalizePathFlag(mission, '--mission', ctx.paths);
  if (mods.length > 0) play.testMods = mods;
  if (Object.keys(play).length > 0) args.play = play;
  if (flagOption(values, 'keep-open')) args.keepOpen = true;
  if (flagOption(values, 'all')) args.all = true;
  Object.assign(args, slotFields(values), { action });

  const { json } = await ask(ctx, 'arma_batch', args);
  if (json.ok !== true && json.id === undefined) {
    ctx.err(str(json.error));
    return EXIT.failure;
  }
  if (action === 'plan') {
    if (asJson) ctx.out(JSON.stringify(json));
    else {
      const run = Array.isArray(json.run) ? json.run.filter(isRecord) : [];
      ctx.out(run.length > 0 ? `시험 ${run.length}개를 돌린다. 약 ${num(json.minutes)}분` : '돌릴 것이 없다. 게임을 띄우지 않는다');
      for (const t of run) ctx.out(`  돌림   ${str(t.name)}: ${str(t.why)}`);
      for (const line of renderBatch(json).slice(1)) ctx.out(line);
    }
    return EXIT.ok;
  }
  if (flagOption(values, 'wait')) return waitBatch(ctx, str(json.id), timeoutMs, asJson);
  if (asJson) ctx.out(JSON.stringify(json));
  else ctx.out(str(json.id));
  return EXIT.ok;
}

export const batchCommand: CliCommand = {
  name: 'batch',
  summary: '볼 것을 묶어 맡기고 결과를 받는다(arma_batch)',
  usage: USAGE,
  run,
};
