// slotGate.test.ts: 실행 도구 앞의 문과 arma_slot 도구, CLI 의 slot 명령.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { runCli } from '../src/cli/main.js';
import { OperationCoordinator } from '../src/launch/operationCoordinator.js';
import { jsonContent, type Deps } from '../src/mcp/deps.js';
import { createSessionContext } from '../src/mcp/session.js';
import { editedMission, inSlot, leaveSlot, spawnedAny, withSlotNotice, type SlotNeed } from '../src/mcp/slotGate.js';
import { slotForTool } from '../src/mcp/tools/slot.js';
import { SlotControl } from '../src/slots/control.js';
import { noticeFor, slotsView } from '../src/slots/describe.js';
import { slotsPage } from '../src/slots/page.js';
import type { Sample, SampledGame } from '../src/slots/types.js';

const root = mkdtempSync(path.join(tmpdir(), 'arma-mcp-gate-'));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;

interface World {
  deps: (stack: string) => Deps;
  control: SlotControl;
  games: SampledGame[];
  open(stack: string): void;
  fail: { sampler: boolean };
}

/** 게임 하나가 자리를 다 차지하는 작은 PC. */
function world(): World {
  const games: SampledGame[] = [];
  const fail = { sampler: false };
  let pid = 100;
  const sampler = async (pids: readonly number[]): Promise<Sample> => {
    if (fail.sampler) throw new Error('헬퍼가 없다');
    return {
      at: Date.now(),
      cpuCount: 16,
      cpuPercent: 5,
      ram: { totalMB: 32_000, freeMB: 20_000 - games.length * 8000, commitTotalMB: 64_000, commitFreeMB: 50_000 },
      gpu: { name: 'g', totalMB: 8000, usedMB: 1000 + games.length * 6000 },
      foregroundPid: 0,
      inputIdleMs: 3_600_000,
      games: games.map((g) => ({ ...g })),
      alive: pids.map((p) => ({ pid: p, start: 0 })),
    };
  };
  const dir = path.join(root, `w${++dirs}`);
  const cfg = loadConfig(path.join(root, 'none.json'), { quiet: true, env: {} });
  const stacksRoot = path.join(dir, 'stacks');
  const control = new SlotControl({
    dir,
    limits: { maxGames: 1, vramOvercommit: 1.35, waitWhilePlaying: true, claimMs: 180_000 },
    timing: { idleMs: 300_000, idleAloneMs: 900_000, graceMs: 120_000, closeIdle: true },
    sampler,
    pipe: 'p',
    stacksRoot,
    version: '0',
    testRoots: [],
    kill: async () => ({ ok: true, detail: '' }),
  });
  const sessions = new Map<string, ReturnType<typeof createSessionContext>>();
  const sessionOf = (stack: string): ReturnType<typeof createSessionContext> => {
    let s = sessions.get(stack);
    if (!s) sessions.set(stack, (s = createSessionContext('relay')));
    return s;
  };
  const coordinators = new Map<string, OperationCoordinator>();
  const mine = (stack: string): SampledGame[] => games.filter((g) => g.commandLine.includes(`\\${stack}\\client`));
  return {
    control,
    games,
    fail,
    open(stack) {
      games.push({
        pid: ++pid,
        start: Date.now(),
        image: 'arma3_x64.exe',
        role: 'client',
        commandLine: `-profiles="${path.join(stacksRoot, stack, 'client1')}"`,
        ramMB: 8000,
        commitMB: 8000,
        vramMB: 6000,
        vramNowMB: 6000,
        cpuMs: 0,
      });
    },
    deps(stack) {
      let c = coordinators.get(stack);
      if (!c) coordinators.set(stack, (c = new OperationCoordinator()));
      return {
        cfg,
        session: sessionOf(stack),
        slots: control,
        operationCoordinator: c,
        stack: { id: stack, isDefault: false, root: path.join(stacksRoot, stack), serverProfilesDir: path.join(stacksRoot, stack, 'server') },
        procs: { list: async () => mine(stack).map((g) => ({ pid: g.pid, role: g.role })) },
      } as unknown as Deps;
    },
  };
}

const need = (over: Partial<SlotNeed> = {}): SlotNeed => ({ clients: 1, servers: 0, mods: [], title: '시험', killRunning: false, refusedBy: 'client', ...over });
const read = (r: unknown): Record<string, any> => JSON.parse((r as { content: { text: string }[] }).content.at(-1)!.text);

test('자리가 있으면 띄우고 결과에 자리를 적는다. 끄면 바로 빈다', async () => {
  const w = world();
  const out = read(
    await inSlot(w.deps('a'), need(), { title: '거치대' }, undefined, async () => {
      w.open('a');
      return { result: jsonContent({ ok: true }), launched: true, ready: true };
    }),
  );
  assert.equal(out.ok, true);
  assert.match(out.slot.next, /켠 채 바로 고쳐 볼 수 있으면 그대로 둔다/);
  assert.equal(w.control.seen()!.state.tickets[0]!.state, 'running');
  w.games.length = 0;
  await leaveSlot(w.deps('a'), 'killed');
  assert.equal((await w.control.store.read()).tickets[0]!.state, 'ended');
});

test('자리가 없으면 띄우지 않고 줄에 세운다. 차례가 오면 같은 호출이 그 자리를 쓴다', async () => {
  const w = world();
  const launch = (stack: string) => async () => {
    w.open(stack);
    return { result: jsonContent({ ok: true }), launched: true, ready: true };
  };
  await inSlot(w.deps('a'), need(), undefined, undefined, launch('a'));
  let ran = false;
  const queued = read(
    await inSlot(w.deps('b'), need({ title: '둘째' }), { waitMs: 0 }, undefined, async () => {
      ran = true;
      return { result: jsonContent({ ok: true }), launched: true, ready: true };
    }),
  );
  assert.equal(ran, false);
  assert.equal(queued.ok, false);
  assert.equal(queued.queued, true);
  assert.equal(queued.slot.rank, 1);
  assert.match(queued.slot.why, /1개가 다 찼다/);
  // 다시 불러도 줄이 늘지 않는다.
  await inSlot(w.deps('b'), need({ title: '둘째' }), { waitMs: 0, priority: 'high' }, undefined, launch('b'));
  const state = await w.control.store.read();
  assert.equal(state.tickets.filter((t) => t.state === 'waiting').length, 1);
  assert.equal(state.tickets.find((t) => t.state === 'waiting')!.priority, 'high');
  w.games.length = 0;
  await leaveSlot(w.deps('a'), 'killed');
  assert.match(read(withSlotNotice(w.deps('b'), 'b', jsonContent({ ok: true }))).slotNotice, /차례가 왔다/);
  const done = read(await inSlot(w.deps('b'), need(), { waitMs: 0 }, undefined, launch('b')));
  assert.equal(done.ok, true);
  assert.equal(done.slot.id, queued.slot.id);
});

test('띄우지 못했으면 자리를 바로 비운다. 던져도 비운다', async () => {
  const w = world();
  await inSlot(w.deps('a'), need(), undefined, undefined, async () => ({ result: jsonContent({ ok: false }), launched: false, ready: false }));
  await assert.rejects(
    inSlot(w.deps('b'), need(), undefined, undefined, async () => {
      throw new Error('spawn 실패');
    }),
    /spawn 실패/,
  );
  assert.deepEqual((await w.control.store.read()).tickets.map((t) => t.endReason), ['failed', 'failed']);
});

test('관제가 답하지 못하면 띄우고 그렇게 적는다. 두 번 띄우지 않는다', async () => {
  const w = world();
  w.fail.sampler = true;
  let runs = 0;
  const out = read(
    await inSlot(w.deps('a'), need(), undefined, undefined, async () => {
      runs += 1;
      return { result: jsonContent({ ok: true }), launched: true, ready: true };
    }),
  );
  assert.equal(runs, 1);
  assert.equal(out.ok, true);
  assert.equal(out.slot.bypassed, true);
  assert.match(out.slot.why, /헬퍼가 없다/);
});

test('이미 떠 있는데 끄라는 말이 없거나 다른 실행이 도는 중이면 줄에 세우지 않는다', async () => {
  const w = world();
  w.open('a');
  let runs = 0;
  const launch = async (): Promise<{ result: ReturnType<typeof jsonContent>; launched: boolean; ready: boolean }> => {
    runs += 1;
    return { result: jsonContent({ ok: false, error: '이미 실행 중' }), launched: true, ready: false };
  };
  await inSlot(w.deps('a'), need(), undefined, undefined, launch);
  const busy = w.deps('b');
  assert.equal(busy.operationCoordinator.tryAcquire('arma_play').acquired, true);
  assert.equal(read(await inSlot(busy, need(), undefined, undefined, launch)).busy.operation, 'arma_play');
  assert.equal(runs, 1, '다른 실행이 도는 중인데 실행기를 불렀다');
  assert.equal((await w.control.store.read()).tickets.length, 0);
});

test('알림에 적힌 keep 을 그대로 불러도 된다', async () => {
  const w = world();
  await inSlot(w.deps('a'), need(), undefined, undefined, async () => {
    w.open('a');
    return { result: jsonContent({ ok: true }), launched: true, ready: true };
  });
  const id = w.control.seen()!.state.tickets[0]!.id;
  await w.control.change(id, (t) => {
    t.askedAt = Date.now();
    t.usedAt = Date.now() - 400_000;
  });
  const seen = await w.control.tick();
  const notice = noticeFor({ ...seen.state.tickets[0]!, askedAt: Date.now() }, seen.plan, Date.now(), 120_000)!;
  const args = JSON.parse(/arma_slot (\{.*?\})/.exec(notice)![1]!);
  const kept = await slotForTool(w.deps('a'), args);
  assert.equal(kept.ok, true);
  assert.equal(kept.editing, true);
});

test('기다리던 호출이 취소되면 차례가 와도 띄우지 않고 자리를 비운다', async () => {
  const w = world();
  const launch = (stack: string) => async () => {
    w.open(stack);
    return { result: jsonContent({ ok: true }), launched: true, ready: true };
  };
  await inSlot(w.deps('a'), need(), undefined, undefined, launch('a'));
  const deps = w.deps('b');
  let ran = false;
  const call = inSlot(deps, need(), { waitMs: 20_000 }, undefined, async () => {
    ran = true;
    return { result: jsonContent({ ok: true }), launched: true, ready: true };
  });
  setTimeout(() => deps.session.abortController.abort(new Error('세션 끊김')), 700);
  const out = read(await call);
  assert.equal(out.aborted, true);
  assert.equal(ran, false);
  assert.equal((await w.control.store.read()).tickets.filter((t) => t.state === 'waiting' || t.state === 'granted').length, 0);
});

test('기다리는 동안 남이 같은 스택으로 부르고 그만두어도 먼저 기다리던 호출은 제 차례를 받는다', async () => {
  const w = world();
  const launch = (stack: string) => async () => {
    w.open(stack);
    return { result: jsonContent({ ok: true }), launched: true, ready: true };
  };
  await inSlot(w.deps('a'), need(), undefined, undefined, launch('a'));
  const waiting = inSlot(w.deps('b'), need(), { waitMs: 20_000 }, undefined, launch('b'));
  await new Promise((resolve) => setTimeout(resolve, 300));
  const quit = new AbortController();
  const second = inSlot(w.deps('b'), need({ clients: 1 }), { waitMs: 20_000 }, quit.signal, launch('b'));
  setTimeout(() => quit.abort(), 500);
  assert.equal(read(await second).aborted, true);
  w.games.length = 0;
  await leaveSlot(w.deps('a'), 'killed');
  assert.equal(read(await waiting).ok, true);
});

test('서버만 떠 있는 스택에 싱글을 더 띄우는 것도 자리를 받는다', async () => {
  const w = world();
  w.open('a');
  w.games[0]!.role = 'server';
  let ran = false;
  const out = read(
    await inSlot(w.deps('a'), need(), { waitMs: 0 }, undefined, async () => {
      ran = true;
      return { result: jsonContent({ ok: true }), launched: true, ready: true };
    }),
  );
  assert.equal(ran, false);
  assert.equal(out.queued, true);
});

test('실행기가 아무것도 안 띄웠으면 앞서 떠 있던 게임이 있어도 띄운 것으로 세지 않는다', () => {
  assert.equal(spawnedAny(undefined), false);
  assert.equal(spawnedAny({ ok: false, launched: false } as never), false);
  assert.equal(spawnedAny({ server: { launched: false }, clients: [{ launched: false }] } as never), false);
  assert.equal(spawnedAny({ server: { launched: true } } as never), true);
});

test('고치면 바로 들어가는 미션 폴더만 지켜본다', () => {
  const deps = { launcher: { resolveMissionPath: (m: string) => (m === 'demo.VR' ? 'E:\\missions\\demo.VR' : null) } } as unknown as Deps;
  const mp = (deployMethod: string) => ({ server: {}, mission: { deployMethod, deployedPath: 'G:\\MPMissions\\demo.VR' } }) as never;
  assert.deepEqual(editedMission(deps, { launched: true } as never, 'demo.VR'), { missionDir: 'E:\\missions\\demo.VR' });
  assert.deepEqual(editedMission(deps, mp('in-place'), 'x'), { missionDir: 'G:\\MPMissions\\demo.VR' });
  assert.deepEqual(editedMission(deps, mp('junction'), 'x'), { missionDir: 'G:\\MPMissions\\demo.VR' });
  assert.deepEqual(editedMission(deps, mp('copy'), 'demo.VR'), {});
});

test('사람이 지금 띄우라고 했으면 자리를 기다리지 않는다', async () => {
  const w = world();
  w.open('x');
  const out = read(await inSlot(w.deps('a'), need(), { force: true }, undefined, async () => ({ result: jsonContent({ ok: true }), launched: true, ready: true })));
  assert.equal(out.slot.bypassed, true);
});

test('관제가 없는 실행 모드에서는 그대로 띄운다', async () => {
  const w = world();
  const deps = { ...w.deps('a'), slots: undefined };
  const out = read(await inSlot(deps, need(), undefined, undefined, async () => ({ result: jsonContent({ ok: true }), launched: true, ready: true })));
  assert.deepEqual(out, { ok: true });
});

test('arma_slot: 청하기, 현황, 순서 옮기기, 빠지기', async () => {
  const w = world();
  w.open('a');
  const deps = w.deps('a');
  const first = await slotForTool(deps, { action: 'take', who: 'W1', title: '직접 띄움' });
  const second = await slotForTool(deps, { action: 'take', who: 'W2', title: '급한 것' });
  assert.equal(first.granted, false);
  await slotForTool(deps, { action: 'front', id: String(second.id) });
  const status = (await slotForTool(deps, {})) as any;
  assert.deepEqual(status.waiting.map((x: any) => x.who), ['W2', 'W1']);
  assert.equal(status.others.length, 1);
  await slotForTool(deps, { action: 'pause', id: String(second.id) });
  assert.match(((await slotForTool(deps, {})) as any).waiting[1].why, /멈춰 두었다/);
  assert.equal((await slotForTool(deps, { action: 'cancel', id: String(second.id) })).ok, true);
  assert.equal((await slotForTool(deps, { action: 'cancel', id: String(second.id) })).ok, false);
  assert.match(String((await slotForTool(deps, { action: 'keep', id: 'x' })).error), /없거나 이미 끄는 중/);
  assert.match(String((await slotForTool(deps, { action: 'wait' })).error), /id 가 필요/);
  w.games.length = 0;
  await w.control.tick(true);
  const got = await slotForTool(deps, { action: 'wait', id: String(first.id), waitMs: 5000 });
  assert.equal(got.granted, true);
});

test('현황 화면에 남이 적은 이름이 태그로 들어가지 않는다', async () => {
  const w = world();
  w.open('a');
  await slotForTool(w.deps('a'), { action: 'take', who: '</script><img src=x onerror=alert(1)>', title: '<b>x</b>' });
  const { plan, state } = w.control.seen()!;
  const html = slotsPage(slotsView(plan, state, Date.now()), false);
  assert.equal(html.includes('</script><img'), false);
  assert.equal(html.match(/<\/script>/g)!.length, 1);
  assert.equal(html.includes('/slots.json'), false, '파일로 쓴 화면은 데몬에 묻지 않는다');
});

async function cli(w: World, argv: string[], patch: (args: Record<string, unknown>) => void = () => {}): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const code = await runCli(argv, {
    stdout: { write: (s) => (out += s) },
    stderr: { write: (s) => (err += s) },
    env: { ARMA_MCP_STACK: 'zzz' },
    cwd: root,
    loadConfig: () => loadConfig(path.join(root, 'none.json'), { quiet: true, env: {} }),
    openSession: async () => ({
      endpoint: new URL('http://127.0.0.1/'),
      call: async (_name, args) => {
        assert.equal(args.stack, undefined, 'slot 명령에 stack 을 얹었다');
        patch(args);
        return jsonContent(await slotForTool(w.deps('a'), args));
      },
      close: async () => {},
    }),
  });
  return { code, out, err };
}

test('CLI slot take --json 은 바로 받든 기다렸다 받든 JSON 을 찍는다', async () => {
  const w = world();
  const now = await cli(w, ['slot', 'take', '--json', '--wait', '5s']);
  assert.equal(JSON.parse(now.out).granted, true);
  const w2 = world();
  w2.open('a');
  setTimeout(() => {
    w2.games.length = 0;
    void w2.control.tick(true);
  }, 300);
  const later = await cli(w2, ['slot', 'take', '--json', '--wait', '20s']);
  assert.equal(later.code, 0);
  assert.equal(JSON.parse(later.out).granted, true);
});

test('CLI slot: 못 받으면 6, 기다리면 차례가 왔을 때 0 으로 끝난다', async () => {
  const w = world();
  w.open('a');
  const taken = await cli(w, ['slot', 'take', '--who', 'W4', '--title', '표', '--minutes', '5']);
  assert.equal(taken.code, 6);
  const id = taken.out.trim();
  assert.match(taken.err, new RegExp(`slot wait ${id}`));
  const shown = await cli(w, ['slot']);
  assert.match(shown.out, new RegExp(`기다림 1 ${id} W4 "표" 싱글 5분`));
  const late = await cli(w, ['slot', 'wait', id, '--timeout', '10ms']);
  assert.equal(late.code, 5);
  w.games.length = 0;
  await w.control.tick(true);
  assert.equal((await cli(w, ['slot', 'wait', id])).code, 0);
  const file = path.join(root, 'page', 'slots.html');
  assert.equal((await cli(w, ['slot', 'page', path.join('page', 'slots.html')])).code, 0);
  assert.match(readFileSync(file, 'utf8'), /시험 게임 현황/);
  assert.equal((await cli(w, ['slot', 'cancel', id])).code, 0);
  assert.equal((await cli(w, ['slot', 'wait', id])).code, 1);
  assert.equal((await cli(w, ['slot', 'dance'])).code, 2);
  assert.equal((await cli(w, ['slot', 'take', '--priority', 'max'])).code, 2);
});

test('모두 멈춰 두면 force 도, 이미 뜬 게임이 있는 스택도 새로 띄우지 않는다', async () => {
  const w = world();
  let runs = 0;
  const launch = async () => {
    runs += 1;
    return { result: jsonContent({ ok: true }), launched: true, ready: true };
  };
  await w.control.setHold(true, '감독', '배포 중');
  const forced = read(await inSlot(w.deps('a'), need(), { force: true }, undefined, launch));
  assert.deepEqual([forced.ok, forced.held], [false, true]);
  assert.match(forced.error, /감독 "배포 중"/);
  w.open('b');
  assert.equal(read(await inSlot(w.deps('b'), need(), undefined, undefined, launch)).held, true);
  assert.equal(read(await inSlot(w.deps('c'), need(), { waitMs: 0 }, undefined, launch)).queued, true);
  assert.equal(runs, 0);
  await w.control.setHold(false, '', '');
  assert.equal(read(await inSlot(w.deps('a'), need(), { force: true }, undefined, launch)).ok, true);
});

test('차례를 받고 띄우기 직전에 모두 멈췄다가 풀리면 같은 자리에서 이어 띄운다', async () => {
  const w = world();
  const { claim } = w.control;
  let first = true;
  w.control.claim = async (id) => {
    if (first) {
      first = false;
      await w.control.setHold(true, '감독', '배포 중');
      setTimeout(() => void w.control.setHold(false, '', '').then(() => w.control.tick(true)), 700);
    }
    return claim.call(w.control, id);
  };
  const res = read(
    await inSlot(w.deps('a'), need(), { waitMs: 20_000 }, undefined, async () => {
      w.open('a');
      return { result: jsonContent({ ok: true }), launched: true, ready: true };
    }),
  );
  assert.equal(res.ok, true, JSON.stringify(res));
  const { tickets } = await w.control.store.read();
  assert.equal(tickets.length, 1, '새로 줄을 섰다');
});

test('멈춤은 적혔는데 현황을 못 읽었으면 실패라고 하지 않는다', async () => {
  const w = world();
  w.fail.sampler = true;
  const res = await slotForTool(w.deps('a'), { action: 'pause', id: 'all', who: '감독' });
  assert.deepEqual([res.ok, res.held], [true, true]);
  assert.match(String(res.warning), /모두 멈췄다/);
});
