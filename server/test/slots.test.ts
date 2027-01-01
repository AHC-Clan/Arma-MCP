// slots.test.ts: 시험 자리 관제. 진짜 게임과 컴퓨터 대신 가짜 PC 를 쓴다.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, utimesSync, readdirSync, symlinkSync } from 'node:fs';
import dgram from 'node:dgram';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { SlotControl, TooManyGamesError, killable, type SlotRequest } from '../src/slots/control.js';
import { refuseIfHeld, setCurrentSlots } from '../src/slots/current.js';
import { estimateOne, learn, modNames } from '../src/slots/learn.js';
import { acquireLock, LockTimeoutError, lockNameFor } from '../src/slots/lock.js';
import { plan, score, waitingOrder } from '../src/slots/policy.js';
import { freePortBlocks } from '../src/slots/ports.js';
import { parseSample } from '../src/slots/sample.js';
import { slotForTool } from '../src/mcp/tools/slot.js';
import { SlotStore } from '../src/slots/store.js';
import { noticeFor, slotsView } from '../src/slots/describe.js';
import { emptyState, promisedEnd, type Sample, type SampledGame, type SlotLimits, type SlotTicket } from '../src/slots/types.js';

const MIN = 60_000;
const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(path.join(tmpdir(), 'arma-mcp-slots-'));
  dirs.push(d);
  return d;
}
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const LIMITS: SlotLimits = { maxGames: 0, vramOvercommit: 1.35, waitWhilePlaying: true, claimMs: 3 * MIN };
const PLAY_LIMITS = { ...LIMITS, maxClientsWhilePlaying: 2 };
const TIMING = { idleMs: 5 * MIN, idleAloneMs: 15 * MIN, graceMs: 2 * MIN, closeIdle: true };

/** 램 96 GB, 그래픽 메모리 16 GB, 32 스레드. 게임 하나가 램 12 GB, 그래픽 메모리 6.2 GB 를 쓴다. */
class FakePc {
  now = 1_800_000_000_000;
  games: SampledGame[] = [];
  foregroundPid = 0;
  inputIdleMs = 10 * MIN;
  ramMB = 97_936;
  gpuMB = 15_977;
  baseRamMB = 28_000;
  baseVramMB = 1600;
  dead = new Set<number>();
  killed: number[] = [];
  samples = 0;
  fail: Error | null = null;
  private nextPid = 5000;

  launch(profiles: string, opts: { server?: boolean; mods?: string; vram?: number; ram?: number; args?: string } = {}): number {
    const pid = (this.nextPid += 4);
    const server = opts.server === true;
    this.games.push({
      pid,
      start: this.now,
      image: server ? 'arma3server_x64.exe' : 'arma3_x64.exe',
      role: server ? 'server' : 'client',
      commandLine: `"C:\\Arma 3\\arma3_x64.exe" -window ${profiles ? `-profiles="${profiles}" ` : ''}-mod="${opts.mods ?? 'D:\\m\\@a;D:\\m\\@b'}" ${opts.args ?? ''}`,
      ramMB: opts.ram ?? (server ? 4000 : 12_000),
      commitMB: opts.ram ?? (server ? 5000 : 15_000),
      vramMB: opts.vram ?? (server ? 0 : 6200),
      vramNowMB: Math.round((opts.vram ?? (server ? 0 : 6200)) * 0.75),
      cpuMs: 0,
    });
    return pid;
  }

  close(pid: number): void {
    this.games = this.games.filter((g) => g.pid !== pid);
  }

  sampler = async (pids: readonly number[]): Promise<Sample> => {
    if (this.fail) throw this.fail;
    this.samples += 1;
    const ram = this.games.reduce((n, g) => n + g.ramMB, this.baseRamMB);
    const commit = this.games.reduce((n, g) => n + g.commitMB, this.baseRamMB);
    return {
      at: this.now,
      cpuCount: 32,
      cpuPercent: 30,
      ram: { totalMB: this.ramMB, freeMB: this.ramMB - ram, commitTotalMB: 163_000, commitFreeMB: 163_000 - commit },
      gpu: { name: 'Fake GPU', totalMB: this.gpuMB, usedMB: this.games.reduce((n, g) => n + g.vramNowMB, this.baseVramMB) },
      foregroundPid: this.foregroundPid,
      inputIdleMs: this.inputIdleMs,
      games: this.games.map((g) => ({ ...g })),
      alive: pids.filter((p) => !this.dead.has(p)).map((pid) => ({ pid, start: 0 })),
    };
  };

  control(dir: string, name: string, over: Partial<ConstructorParameters<typeof SlotControl>[0]> = {}): SlotControl {
    return new SlotControl({
      dir,
      limits: LIMITS,
      timing: TIMING,
      sampler: this.sampler,
      pipe: `\\\\.\\pipe\\${name}`,
      stacksRoot: `T:\\${name}\\stacks`,
      version: '0.0.0',
      testRoots: ['T:\\temp'],
      kill: async (targets) => {
        for (const t of targets) {
          // 진짜 헬퍼처럼 시작 시각이 다르면 끄지 않는다.
          if (!this.games.some((g) => g.pid === t.pid && g.start === t.start)) continue;
          this.killed.push(t.pid);
          this.close(t.pid);
        }
        return { ok: true, detail: '' };
      },
      now: () => this.now,
      self: { pid: 100 + name.length, start: 1 },
      ...over,
    });
  }
}

function req(stack: string, daemon: string, over: Partial<SlotRequest> = {}): SlotRequest {
  return {
    who: stack,
    title: '시험',
    clients: 1,
    servers: 0,
    minutes: 10,
    priority: 'normal',
    blocking: false,
    exclusive: false,
    mods: ['D:\\m\\@a', 'D:\\m\\@b'],
    launch: 'daemon',
    kills: [],
    stack,
    roots: [`T:\\${daemon}\\stacks\\${stack}`],
    session: 'abcd1234',
    ...over,
  };
}

const profile = (daemon: string, stack: string): string => `T:\\${daemon}\\stacks\\${stack}\\client1`;

/** 자리를 받아 게임을 띄우고 인게임까지 확인한 것으로 둔다. */
async function run(pc: FakePc, c: SlotControl, daemon: string, stack: string, over: Partial<SlotRequest> = {}): Promise<{ id: string; pid: number }> {
  const { ticket } = await c.request(req(stack, daemon, over));
  assert.equal(ticket.state, 'granted', `${stack} 가 자리를 못 받았다`);
  assert.equal(await c.claim(ticket.id), true);
  pc.now += 1000;
  const pid = pc.launch(profile(daemon, stack));
  c.noteLaunched(stack, pid, 'client');
  pc.now += 30_000;
  await c.launched(ticket.id, { ready: true });
  c.leave(ticket.id);
  return { id: ticket.id, pid };
}

async function stateOf(c: SlotControl, id: string): Promise<SlotTicket> {
  const t = (await c.store.read()).tickets.find((x) => x.id === id);
  assert.ok(t, `자리 ${id} 가 없다`);
  return t;
}

test('비어 있으면 바로 준다. 16 GB 카드에서 6.2 GB 게임은 셋까지 들어가고 넷째는 까닭을 안다', async () => {
  const pc = new FakePc();
  const dir = tempDir();
  const c = pc.control(dir, 'one');
  for (const s of ['a', 'b', 'c']) {
    await run(pc, c, 'one', s);
    // 배운 값이 없을 때의 어림(5.5 GB)이 아니라 실제로 쓰는 양으로 센다.
  }
  const { ticket, outcome } = await c.request(req('d', 'one'));
  assert.equal(ticket.state, 'waiting');
  const view = slotsView(outcome.plan, outcome.state, pc.now);
  assert.match(view.waiting[0]!.why, /그래픽 메모리가 모자란다/);
  assert.ok(view.waiting[0]!.startsInMin! > 0 && view.waiting[0]!.startsInMin! <= 10);
  assert.equal(view.running.length, 3);
});

test('비어 있는 컴퓨터에서는 어림한 양이 커도 하나는 띄운다', async () => {
  const pc = new FakePc();
  pc.ramMB = 16_000;
  pc.baseRamMB = 7000;
  pc.gpuMB = 4096;
  const c = pc.control(tempDir(), 'small');
  const { ticket } = await c.request(req('mp', 'small', { clients: 2, servers: 1 }));
  assert.equal(ticket.state, 'granted');
});

test('막 떠서 아직 덜 쓰는 남의 게임은 다 떴을 때 쓸 양으로 센다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'grow');
  for (const n of ['x', 'y', 'z']) pc.launch(`T:\\temp\\${n}`, { vram: 300, ram: 1500 });
  const { ticket } = await c.request(req('a', 'grow'));
  assert.equal(ticket.state, 'waiting');
  pc.now += 4 * MIN;
  await c.tick(true);
  assert.equal((await stateOf(c, ticket.id)).state, 'granted', '다 뜬 뒤에도 가볍게 도는 게임을 무겁게 셌다');
});

test('시험이 다 뜨면 이전 실행의 큰 예상치 대신 이번에 확인한 최대 메모리를 쓴다', async () => {
  const pc = new FakePc();
  pc.gpuMB = 7300;
  const c = pc.control(tempDir(), 'loaded');
  const first = await c.request(req('one', 'loaded'));
  await c.claim(first.ticket.id);
  const pid = pc.launch(profile('loaded', 'one'), { vram: 2200, ram: 4500 });
  c.noteLaunched('one', pid, 'client');
  pc.now += 10_000;
  await c.launched(first.ticket.id, { ready: true });
  const second = await c.request(req('two', 'loaded'));
  assert.equal(second.ticket.state, 'waiting', '로딩 중에는 예상치를 남긴다');
  pc.now += 3 * MIN;
  const game = pc.games[0]!;
  game.vramMB = 0;
  await c.tick(true);
  assert.equal((await stateOf(c, second.ticket.id)).state, 'waiting', '카운터가 없을 때는 예상치를 남긴다');
  game.vramMB = 1000;
  game.vramNowMB = 750;
  pc.gpuMB = 6500;
  await c.tick(true);
  assert.equal((await stateOf(c, second.ticket.id)).state, 'waiting', '이번 실행에서 이미 2200 MB 를 썼다');
  pc.gpuMB = 7300;
  await c.tick(true);
  assert.equal((await stateOf(c, second.ticket.id)).state, 'granted');
});

test('램이 바닥났으면 비어 있어도 띄우지 않고 까닭을 말한다', async () => {
  const pc = new FakePc();
  pc.baseRamMB = pc.ramMB - 1700;
  const c = pc.control(tempDir(), 'floor');
  const { ticket, outcome } = await c.request(req('a', 'floor'));
  assert.equal(ticket.state, 'waiting');
  assert.match(slotsView(outcome.plan, outcome.state, pc.now).waiting[0]!.why, /1\.7 GB 뿐/);
});

test('데몬 둘이 같은 줄에 선다. 한쪽의 게임이 꺼지면 다른 쪽의 차례가 온다', async () => {
  const pc = new FakePc();
  const dir = tempDir();
  const a = pc.control(dir, 'aa');
  const b = pc.control(dir, 'bbb');
  const first = await run(pc, a, 'aa', 'x');
  await run(pc, b, 'bbb', 'y');
  await run(pc, a, 'aa', 'z');
  const { ticket } = await b.request(req('w', 'bbb'));
  assert.equal(ticket.state, 'waiting');
  pc.close(first.pid);
  await a.release(first.id, 'killed');
  assert.equal((await stateOf(b, ticket.id)).state, 'granted');
});

test('한 번에 하나씩 띄운다. 띄우는 중이면 자원이 남아도 기다린다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'serial');
  const one = await c.request(req('a', 'serial'));
  await c.claim(one.ticket.id);
  const two = await c.request(req('b', 'serial'));
  assert.equal(two.ticket.state, 'waiting');
  assert.match(slotsView(two.outcome.plan, two.outcome.state, pc.now).waiting[0]!.why, /뜨는 중/);
  pc.launch(profile('serial', 'a'));
  pc.now += 40_000;
  await c.launched(one.ticket.id, { ready: true });
  assert.equal((await stateOf(c, two.ticket.id)).state, 'granted');
});

test('동시에 청해도 자리를 두 번 주지 않는다', async () => {
  const pc = new FakePc();
  const dir = tempDir();
  const controls = Array.from({ length: 6 }, (_, i) => pc.control(dir, 'd'.repeat(i + 1)));
  const results = await Promise.all(controls.map((c, i) => c.request(req(`s${i}`, 'd'.repeat(i + 1)))));
  const state = await controls[0]!.store.read();
  assert.equal(state.tickets.length, 6, '청한 자리가 사라졌다');
  assert.equal(state.tickets.filter((t) => t.state === 'granted').length, 1);
  assert.equal(new Set(results.map((r) => r.ticket.id)).size, 6);
});

test('셋이 필요한 맨 앞이 기다리는 동안, 맨 앞을 늦추지 않는 짧은 시험이 먼저 들어간다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'fill');
  await run(pc, c, 'fill', 'long1', { minutes: 30 });
  await run(pc, c, 'fill', 'long2', { minutes: 30 });
  const big = await c.request(req('mp', 'fill', { clients: 2, servers: 1, priority: 'high' }));
  assert.equal(big.ticket.state, 'waiting');
  const long = await c.request(req('slow', 'fill', { minutes: 60 }));
  assert.equal(long.ticket.state, 'waiting', '맨 앞을 늦추는 긴 시험이 들어갔다');
  const short = await c.request(req('quick', 'fill', { minutes: 5 }));
  assert.equal(short.ticket.state, 'granted', '짧은 시험이 사이에 못 들어갔다');
});

test('맨 앞이 오래 기다렸으면 더는 사이에 넣지 않는다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'drain');
  await run(pc, c, 'drain', 'l1', { minutes: 60 });
  await run(pc, c, 'drain', 'l2', { minutes: 60 });
  const big = await c.request(req('mp', 'drain', { clients: 2, servers: 1 }));
  assert.equal(big.ticket.state, 'waiting');
  for (let i = 0; i < 4; i++) {
    pc.now += 4 * MIN;
    for (const s of ['l1', 'l2']) c.beginCall(s)();
    await c.tick(true);
  }
  const short = await c.request(req('quick', 'drain', { minutes: 2 }));
  assert.equal(short.ticket.state, 'waiting');
});

test('급한 정도, 막고 있는지, 기다린 시간, 걸리는 시간으로 줄을 세운다', () => {
  const now = 1_800_000_000_000;
  const t = (id: string, over: Partial<SlotTicket>): SlotTicket =>
    ({ id, state: 'waiting', priority: 'normal', blocking: false, minutes: 15, waitingSince: now, createdAt: now, missed: 0, place: null, placedAt: 0, ...over }) as SlotTicket;
  const ids = (list: SlotTicket[]): string => waitingOrder(list, now).map((x) => x.id).join(' ');
  assert.equal(ids([t('n', {}), t('h', { priority: 'high' }), t('l', { priority: 'low' }), t('u', { priority: 'urgent' })]), 'u h n l');
  assert.equal(ids([t('n', { waitingSince: now - 31 * MIN }), t('h', { priority: 'high' })]), 'n h', '30분 기다린 보통이 방금 온 높음보다 앞선다');
  assert.equal(ids([t('a', {}), t('b', { blocking: true })]), 'b a');
  assert.equal(ids([t('long', { minutes: 30 }), t('short', { minutes: 3 })]), 'short long');
  assert.equal(ids([t('u', { priority: 'urgent' }), t('f', { place: 'front', placedAt: 1 }), t('b', { place: 'back', priority: 'urgent' }), t('n', {})]), 'f u n b');
  assert.ok(score(t('m', { missed: 1, priority: 'urgent' }), now) < score(t('l', { priority: 'low' }), now));
});

test('차례를 받고 안 띄우면 다음 사람에게 넘기고, 세 번이면 줄에서 뺀다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'miss');
  const lazy = await c.request(req('lazy', 'miss', { priority: 'high' }));
  const next = await c.request(req('next', 'miss'));
  assert.equal(next.ticket.state, 'waiting');
  pc.now += 3 * MIN + 1000;
  await c.tick(true);
  assert.equal((await stateOf(c, lazy.ticket.id)).state, 'waiting');
  assert.equal((await stateOf(c, next.ticket.id)).state, 'granted');
  await c.release(next.ticket.id, 'cancelled');
  for (let i = 0; i < 3; i++) {
    pc.now += 3 * MIN + 1000;
    await c.tick(true);
  }
  const t = await stateOf(c, lazy.ticket.id);
  assert.equal(t.state, 'ended');
  assert.equal(t.endReason, 'no-show');
});

test('노는 게임은 5분에 알리고 2분 뒤에 끈다. 이 데몬이 띄운 것만 끈다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'idle');
  const mine = await run(pc, c, 'idle', 'a');
  const stranger = pc.launch('T:\\temp\\someone');
  await run(pc, c, 'idle', 'b');
  await c.request(req('w', 'idle'));
  for (let i = 0; i < 5; i++) {
    pc.now += MIN;
    c.beginCall('b')();
    await c.tick(true);
  }
  pc.now += 1000;
  const asked = await c.tick(true);
  const t = asked.state.tickets.find((x) => x.id === mine.id)!;
  assert.ok(t.askedAt > 0);
  assert.match(noticeFor(t, asked.plan, pc.now, TIMING.graceMs)!, /arma_kill 로 끈다/);
  assert.deepEqual(pc.killed, []);
  pc.now += 2 * MIN + 1000;
  c.beginCall('b')();
  await c.tick(true);
  assert.deepEqual(pc.killed, [mine.pid]);
  assert.ok(pc.games.some((g) => g.pid === stranger));
  assert.equal((await stateOf(c, mine.id)).endReason, 'idle');
});

test('알린 뒤에 다시 쓰면 끄지 않는다. 도구 호출이 진행 중이어도 끄지 않는다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'busy');
  const a = await run(pc, c, 'busy', 'a');
  await run(pc, c, 'busy', 'b');
  await run(pc, c, 'busy', 'c');
  await c.request(req('w', 'busy'));
  const end = c.beginCall('b');
  const keepC = c.beginCall('c');
  pc.now += 6 * MIN;
  await c.tick(true);
  assert.ok((await stateOf(c, a.id)).askedAt > 0);
  c.beginCall('a')();
  await c.tick(true);
  assert.equal((await stateOf(c, a.id)).askedAt, 0);
  const pending = c.beginCall('a');
  pc.now += 20 * MIN;
  await c.tick(true);
  pc.now += 20 * MIN;
  await c.tick(true);
  assert.deepEqual(pc.killed, []);
  pending();
  end();
  keepC();
});

test('기다리는 시험이 없으면 15분을 둔다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'alone');
  const a = await run(pc, c, 'alone', 'a');
  pc.now += 14 * MIN;
  await c.tick(true);
  assert.equal((await stateOf(c, a.id)).askedAt, 0);
  pc.now += 2 * MIN;
  await c.tick(true);
  assert.ok((await stateOf(c, a.id)).askedAt > 0);
});

test('켠 채 고치는 중이면 끄지 않는다: 미션 파일이 바뀌거나 arma_recompile 을 썼을 때', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'edit');
  const mission = tempDir();
  const file = path.join(mission, 'init.sqf');
  writeFileSync(file, 'hint "a";');
  const touch = (ms: number): void => utimesSync(file, ms / 1000, ms / 1000);
  touch(pc.now - 60 * MIN);
  const { ticket } = await c.request(req('a', 'edit'));
  await c.claim(ticket.id);
  const pid = pc.launch(profile('edit', 'a'));
  c.noteLaunched('a', pid, 'client');
  pc.now += 30_000;
  await c.launched(ticket.id, { ready: true, missionDir: mission });
  await c.request(req('w', 'edit', { clients: 8 }));
  pc.now += 8 * MIN;
  touch(pc.now - MIN);
  await c.tick(true);
  pc.now += 7 * MIN;
  await c.tick(true);
  assert.equal((await stateOf(c, ticket.id)).state, 'running');
  assert.equal((await stateOf(c, ticket.id)).askedAt, 0);
  c.noteEditing('a');
  pc.now += 9 * MIN;
  await c.tick(true);
  assert.deepEqual(pc.killed, []);
  // 고치기를 멈춘 지 오래면 그때는 끈다.
  pc.now += 10 * MIN;
  await c.tick(true);
  pc.now += 3 * MIN;
  await c.tick(true);
  assert.deepEqual(pc.killed, [pid]);
});

test('RPT 가 느는 동안은 말한 시간까지 시험 중으로 본다', async () => {
  const pc = new FakePc();
  let size = 100;
  const c = pc.control(tempDir(), 'rpt', { rptSize: () => (size += 50) });
  const a = await run(pc, c, 'rpt', 'a', { minutes: 12 });
  await c.request(req('w', 'rpt', { clients: 8 }));
  for (let i = 0; i < 11; i++) {
    pc.now += MIN;
    await c.tick(true);
  }
  assert.equal((await stateOf(c, a.id)).askedAt, 0);
  // 말한 시간이 지나면 기록이 쌓이는 것만으로는 봐주지 않는다.
  for (let i = 0; i < 8; i++) {
    pc.now += MIN;
    await c.tick(true);
  }
  assert.ok((await stateOf(c, a.id)).state !== 'running' || (await stateOf(c, a.id)).askedAt > 0);
});

test('사람이 그 게임을 앞에 두고 만지면 노는 게임이 아니다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'front');
  const a = await run(pc, c, 'front', 'a');
  await c.request(req('w', 'front', { clients: 8 }));
  pc.foregroundPid = a.pid;
  pc.inputIdleMs = 5000;
  pc.now += 20 * MIN;
  await c.tick(true);
  assert.equal((await stateOf(c, a.id)).askedAt, 0);
});

test('끄기 바로 전에 다시 쓰기 시작했으면 끄지 않는다', async () => {
  const pc = new FakePc();
  const dir = tempDir();
  let late: (() => void) | null = null;
  const c = pc.control(dir, 'race', {
    sampler: async (pids) => {
      late?.();
      return pc.sampler(pids);
    },
  });
  const a = await run(pc, c, 'race', 'a');
  await c.request(req('w', 'race', { clients: 8 }));
  pc.now += 6 * MIN;
  await c.tick(true);
  pc.now += 3 * MIN;
  let calls = 0;
  late = () => {
    // 첫째 읽기는 훑기의 것, 둘째는 끄기 바로 전의 것이다.
    if (++calls === 2) c.beginCall('a');
  };
  await c.tick(true);
  assert.equal(calls, 2);
  assert.deepEqual(pc.killed, []);
  assert.equal((await stateOf(c, a.id)).state, 'running');
});

test('끌 수 있는 게임: 자리에 묶이고, 시작 시각이 같고, 스택 폴더의 프로필로 뜬 것뿐이다', () => {
  const game = { pid: 10, start: 1000, commandLine: '-profiles="T:\\d\\stacks\\a\\client1"' } as SampledGame;
  const ticket = (over: object, g: object = {}): SlotTicket =>
    ({ launch: 'daemon', owner: { roots: ['T:\\d\\stacks\\a'] }, games: [{ pid: 10, start: 1000, ours: true, ...g }], ...over }) as unknown as SlotTicket;
  assert.equal(killable(ticket({}), game), true);
  assert.equal(killable(ticket({}, { ours: false }), game), false, '데몬이 안 띄운 게임');
  assert.equal(killable(ticket({}, { start: 90_000 }), game), false, 'pid 가 다시 쓰인 다른 프로세스');
  assert.equal(killable(ticket({}, { start: 0 }), game), false, '시작 시각을 모르는 게임');
  assert.equal(killable(ticket({ launch: 'external' }), game), false, '직접 띄운 게임');
  assert.equal(killable(ticket({}), { ...game, commandLine: '-profiles="C:\\Users\\me\\Documents\\Arma 3"' }), false, '사용자 프로필로 뜬 게임');
  assert.equal(killable(ticket({}), { ...game, commandLine: '-profiles="T:\\d\\stacks\\ab\\client1"' }), false, '이름이 비슷한 다른 스택');
  assert.equal(killable(ticket({}), { ...game, commandLine: '' }), false, '명령줄을 못 읽은 게임');
});

test('이전 대기표는 본게임 중에 기다리고 급한 것과 5분 쉰 뒤는 띄운다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'person');
  const game = pc.launch('');
  pc.foregroundPid = game;
  pc.inputIdleMs = 100;
  const { ticket, outcome } = await c.request(req('a', 'person'));
  assert.equal(ticket.state, 'waiting');
  assert.match(slotsView(outcome.plan, outcome.state, pc.now).waiting[0]!.why, /사람이 게임/);
  const urgent = await c.request(req('u', 'person', { priority: 'urgent' }));
  assert.equal(urgent.ticket.state, 'granted');
  await c.release(urgent.ticket.id, 'cancelled');
  pc.foregroundPid = 1;
  pc.now += 5 * MIN + 1000;
  await c.tick(true);
  assert.equal((await stateOf(c, ticket.id)).state, 'granted');
  assert.deepEqual(pc.killed, []);
});

test('본게임 중 여러 데몬에서 시험 둘을 띄운다. 셋째는 본게임을 5분 쉬면 띄운다', async () => {
  const pc = new FakePc();
  pc.gpuMB = 32_000;
  const dir = tempDir();
  const a = pc.control(dir, 'aa', { limits: PLAY_LIMITS });
  const b = pc.control(dir, 'bbb', { limits: PLAY_LIMITS });
  pc.foregroundPid = pc.launch('');
  pc.inputIdleMs = 50;
  await run(pc, a, 'aa', 'one');
  await run(pc, b, 'bbb', 'two');
  const third = await b.request(req('three', 'bbb'));
  assert.equal(third.ticket.state, 'waiting');
  const view = slotsView(third.outcome.plan, third.outcome.state, pc.now);
  assert.match(view.waiting[0]!.why, /2개까지.*현재 2개.*1개가 필요/);
  assert.ok(view.waiting[0]!.startsInMin! > 0);
  pc.foregroundPid = 0;
  pc.now += 5 * MIN;
  await a.tick(true);
  assert.equal((await stateOf(a, third.ticket.id)).state, 'granted');
  assert.deepEqual(pc.killed, []);
});

test('본게임 중 서버를 빼고 직접 띄운 시험 클라이언트까지 센다', async () => {
  const pc = new FakePc();
  pc.gpuMB = 32_000;
  const c = pc.control(tempDir(), 'limit', { limits: PLAY_LIMITS });
  pc.launch('');
  pc.launch('T:\\temp\\manual');
  pc.launch('T:\\temp\\server', { server: true });
  const pair = await c.request(req('pair', 'limit', { clients: 2, servers: 1 }));
  assert.equal(pair.ticket.state, 'waiting');
  assert.deepEqual(pair.outcome.plan.waits.get(pair.ticket.id)?.reason, { kind: 'playingLimit', max: 2, used: 1, requested: 2 });
  const mp = await c.request(req('mp', 'limit', { servers: 1, minutes: 2 }));
  assert.equal(mp.ticket.state, 'granted');
});

test('본게임 중 한도를 넘는 큰 요청이 15분 넘게 기다려도 작은 시험은 진행한다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'large', { limits: { ...PLAY_LIMITS, maxClientsWhilePlaying: 1 } });
  pc.foregroundPid = pc.launch('');
  pc.inputIdleMs = 100;
  const big = await c.request(req('big', 'large', { clients: 2 }));
  assert.equal(big.outcome.plan.waits.get(big.ticket.id)?.at, null);
  pc.now += 16 * MIN;
  const small = await c.request(req('small', 'large', { servers: 1 }));
  assert.equal(small.ticket.state, 'granted');
  assert.equal((await stateOf(c, big.ticket.id)).state, 'waiting');
});

test('성능 시험은 본게임과 함께 돌 수 있다. 다른 시험과는 겹치지 않는다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'perf', { limits: PLAY_LIMITS });
  pc.foregroundPid = pc.launch('');
  pc.inputIdleMs = 10;
  const other = await run(pc, c, 'perf', 'one');
  const perf = await c.request(req('measure', 'perf', { exclusive: true, servers: 1 }));
  assert.equal(perf.outcome.plan.waits.get(perf.ticket.id)?.reason.kind, 'alone');
  pc.close(other.pid);
  await c.release(other.id, 'done');
  assert.equal((await stateOf(c, perf.ticket.id)).state, 'granted');
  assert.deepEqual(pc.killed, []);
});

test('본게임의 그래픽 메모리도 센다. 시험 한도가 남아도 자원이 모자라면 기다린다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'gpu', { limits: PLAY_LIMITS });
  pc.launch('', { vram: 15_000 });
  const t = await c.request(req('measure', 'gpu', { exclusive: true }));
  assert.equal(t.outcome.plan.waits.get(t.ticket.id)?.reason.kind, 'vram');
});

test('대기 중이던 시험을 새 설정으로 이어 받으면 본게임 중에도 같은 차례로 띄운다', async () => {
  const pc = new FakePc();
  const dir = tempDir();
  pc.launch('');
  const old = pc.control(dir, 'resume');
  const before = await old.request(req('job', 'resume', { exclusive: true }));
  assert.equal(before.ticket.state, 'waiting');
  old.leave(before.ticket.id);
  const fresh = pc.control(dir, 'resume', { limits: PLAY_LIMITS });
  const after = await fresh.request(req('job', 'resume', { exclusive: true, ticket: before.ticket.id }));
  assert.equal(after.ticket.id, before.ticket.id);
  assert.equal(after.ticket.state, 'granted');
});

test('사람이 켠 게임을 끄고 띄우라고 했으면 그 게임 때문에 기다리지 않는다', async () => {
  const pc = new FakePc();
  pc.gpuMB = 8000;
  const c = pc.control(tempDir(), 'takeover');
  const mine = pc.launch('');
  pc.foregroundPid = mine;
  pc.inputIdleMs = 100;
  const { ticket } = await c.request(req('default', 'takeover', { kills: [mine] }));
  assert.equal(ticket.state, 'granted');
  await c.cancel(ticket.id);
  pc.launch('');
  const other = await c.request(req('default', 'takeover', { kills: [mine] }));
  assert.equal(other.ticket.state, 'waiting', '다른 사람 게임이 있는데 띄웠다');
});

test('혼자 도는 시험은 다른 게임이 다 끝난 뒤 시작하고, 도는 동안 새로 띄우지 않는다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'excl');
  const a = await run(pc, c, 'excl', 'a');
  const perf = await c.request(req('perf', 'excl', { exclusive: true, priority: 'high' }));
  assert.equal(perf.ticket.state, 'waiting');
  pc.close(a.pid);
  await c.release(a.id, 'killed');
  assert.equal((await stateOf(c, perf.ticket.id)).state, 'granted');
  await c.claim(perf.ticket.id);
  pc.launch(profile('excl', 'perf'));
  pc.now += 30_000;
  await c.launched(perf.ticket.id, { ready: true });
  const b = await c.request(req('b', 'excl'));
  assert.equal(b.ticket.state, 'waiting');
  assert.match(slotsView(b.outcome.plan, b.outcome.state, pc.now).waiting[0]!.why, /혼자 돌아야 하는 시험이 돌고 있다/);
});

test('직접 띄우는 자리: 뜬 게임을 알아보고, 다 꺼지면 비운다. 노는 것으로 보고 끄지 않는다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'ext');
  const { ticket } = await c.request(req('', 'ext', { launch: 'external', roots: [], stack: '', mods: null, clients: 2, servers: 1 }));
  assert.equal(ticket.state, 'granted');
  pc.now += 5000;
  const person = pc.launch('');
  const server = pc.launch('T:\\temp\\run\\server', { server: true });
  await c.tick(true);
  assert.equal((await stateOf(c, ticket.id)).state, 'starting');
  assert.equal((await stateOf(c, ticket.id)).games.some((g) => g.pid === person), false, '사람의 게임을 자리에 묶었다');
  pc.now += 20_000;
  const c1 = pc.launch('T:\\temp\\run\\c1');
  const c2 = pc.launch('T:\\temp\\run\\c2');
  const extra = pc.launch('T:\\temp\\other\\c1');
  await c.tick(true);
  pc.now += 61_000;
  await c.tick(true);
  const t = await stateOf(c, ticket.id);
  assert.equal(t.state, 'running');
  assert.deepEqual(t.games.map((g) => g.pid).sort(), [server, c1, c2].sort());
  assert.ok((await c.store.read()).others.some((o) => o.pid === extra && o.kind === 'test'));
  await c.request(req('w', 'ext', { clients: 8 }));
  pc.now += 60 * MIN;
  await c.tick(true);
  pc.now += 60 * MIN;
  await c.tick(true);
  assert.deepEqual(pc.killed, []);
  for (const p of [server, c1, c2]) pc.close(p);
  await c.tick(true);
  pc.now += 21_000;
  await c.tick(true);
  assert.equal((await stateOf(c, ticket.id)).state, 'ended');
});

test('데몬이 다시 떠도 자리와 게임을 이어받는다', async () => {
  const pc = new FakePc();
  const dir = tempDir();
  const old = pc.control(dir, 'again', { self: { pid: 900, start: 1 } });
  const a = await run(pc, old, 'again', 'a');
  const waiting = await old.request(req('w', 'again', { clients: 8 }));
  pc.dead.add(900);
  const fresh = pc.control(dir, 'again', { self: { pid: 901, start: 2 } });
  pc.now += 1000;
  await fresh.tick(true);
  const t = await stateOf(fresh, a.id);
  assert.equal(t.owner.pid, 901);
  assert.equal(t.state, 'running');
  assert.equal((await stateOf(fresh, waiting.ticket.id)).state, 'waiting');
  pc.now += 6 * MIN;
  await fresh.tick(true);
  pc.now += 3 * MIN;
  await fresh.tick(true);
  assert.deepEqual(pc.killed, [a.pid]);
});

test('띄우던 데몬이 죽으면 자리가 묶이지 않는다', async () => {
  const pc = new FakePc();
  const dir = tempDir();
  const dying = pc.control(dir, 'dying', { self: { pid: 910, start: 1 } });
  const other = pc.control(dir, 'other');
  const { ticket } = await dying.request(req('a', 'dying'));
  await dying.claim(ticket.id);
  const next = await other.request(req('b', 'other'));
  assert.equal(next.ticket.state, 'waiting');
  pc.dead.add(910);
  pc.now += 61_000;
  await other.tick(true);
  assert.equal((await stateOf(other, ticket.id)).endReason, 'owner-gone');
  assert.equal((await stateOf(other, next.ticket.id)).state, 'granted');
});

test('같은 스택에서 다시 띄우면 앞 게임이 쥔 자원은 셈하지 않는다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'swap');
  const a = await run(pc, c, 'swap', 'a');
  await run(pc, c, 'swap', 'b');
  await run(pc, c, 'swap', 'c');
  const { ticket } = await c.request(req('a', 'swap', { clients: 1, servers: 1, kills: [a.pid] }));
  assert.deepEqual(ticket.replaces, [a.id]);
  assert.equal(ticket.state, 'granted');
  await c.claim(ticket.id);
  assert.equal((await stateOf(c, a.id)).state, 'running', '띄우기 전에는 앞 자리를 끝내지 않는다');
  await c.launched(ticket.id, { ready: true });
  assert.equal((await stateOf(c, a.id)).endReason, 'replaced');
});

test('다른 데몬의 스택과 직접 띄운 자리의 게임을 남의 것으로 알려 준다', async () => {
  const pc = new FakePc();
  const dir = tempDir();
  const a = pc.control(dir, 'aa');
  const b = pc.control(dir, 'bbb');
  await run(pc, a, 'aa', 'x');
  const mine = await run(pc, b, 'bbb', 'y');
  const { ticket } = await a.request(req('', 'aa', { launch: 'external', roots: [], stack: '', mods: null }));
  assert.equal(ticket.state, 'granted');
  pc.now += 1000;
  const hand = pc.launch('T:\\temp\\hand');
  await a.tick(true);
  const seen = await b.foreignGames();
  assert.ok(seen.roots.includes('T:\\aa\\stacks'));
  assert.equal(seen.roots.some((r) => r.startsWith('T:\\bbb')), false);
  assert.deepEqual(seen.pids.includes(hand), true);
  assert.equal(seen.pids.includes(mine.pid), false);
});

test('키 입력을 시험하는 동안 새 게임을 띄우지 않는다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'quiet');
  await c.setQuiet(pc.now + 60_000, 'W6', '키 시험');
  const { ticket, outcome } = await c.request(req('a', 'quiet'));
  assert.equal(ticket.state, 'waiting');
  assert.match(slotsView(outcome.plan, outcome.state, pc.now).waiting[0]!.why, /1분 동안 새 게임을 미룬다: W6 "키 시험"/);
  pc.now += 61_000;
  await c.tick(true);
  assert.equal((await stateOf(c, ticket.id)).state, 'granted');
});

test('쓰는 양을 배워 다음 어림에 쓴다. 늘면 바로, 줄면 천천히 따라간다', () => {
  const mods = modNames(['D:\\x\\@A', 'C:\\y\\@b\\', 'T:\\s\\@arma_mcp_test']);
  assert.deepEqual(mods, ['@a', '@b']);
  let learned = learn([], mods, 'client', { vram: 6000, ram: 12_000, commit: 15_000, cores: 3 }, 1);
  assert.equal(estimateOne(learned, mods, 'client').vram, 6000);
  learned = learn(learned, mods, 'client', { vram: 7000, ram: 10_000, commit: 15_000, cores: 3 }, 2);
  assert.equal(estimateOne(learned, mods, 'client').vram, 7000);
  assert.equal(estimateOne(learned, mods, 'client').ram, 11_600);
  assert.equal(estimateOne(learned, ['@a', '@b', '@c'], 'client').vram, 7000, '비슷한 묶음의 값을 쓴다');
  assert.equal(estimateOne(learned, [], 'client').vram, 3000, '모드가 없으면 배운 큰 값을 쓰지 않는다');
  assert.equal(estimateOne(learned, null, 'client').vram, 7000, '모르면 최근에 배운 값을 쓴다');
});

test('다 돈 게임에서 배운 값이 다음 자리의 어림이 된다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'learn');
  const a = await run(pc, c, 'learn', 'a');
  pc.now += 4 * MIN;
  await c.tick(true);
  pc.close(a.pid);
  await c.release(a.id, 'killed');
  const { ticket } = await c.request(req('b', 'learn'));
  assert.equal(ticket.estimate.vram, 6200);
  assert.equal(ticket.estimate.ram, 12_000);
});

test('상태 파일이 깨지면 치우고 새로 시작한다. 더 새로운 형식은 건드리지 않는다', async () => {
  const dir = tempDir();
  const store = new SlotStore(dir);
  writeFileSync(store.file, '{ "v": 1, "tick');
  await store.update(() => ({ result: 1 }));
  assert.equal((await store.read()).rev, 1);
  assert.ok(readdirSync(dir).some((f) => f.startsWith('state.broken-')));
  writeFileSync(store.file, JSON.stringify({ v: 2, tickets: [], future: true }));
  await assert.rejects(store.update(() => ({ result: 1 })), /더 새로운 형식/);
  assert.equal(JSON.parse(readFileSync(store.file, 'utf8')).future, true);
});

test('잠금은 하나만 쥔다. 쥔 동안 기다리고, 시간이 지나면 알린다', async () => {
  const dir = tempDir();
  mkdirSync(dir, { recursive: true });
  const name = lockNameFor(dir);
  const release = await acquireLock(name, 1000);
  await assert.rejects(acquireLock(name, 120), LockTimeoutError);
  const waiting = acquireLock(name, 3000);
  await release();
  await (await waiting)();
  assert.notEqual(lockNameFor(tempDir()), name);
});

test('여러 데몬이 함께 고쳐도 쓴 것이 사라지지 않는다', async () => {
  const dir = tempDir();
  const stores = Array.from({ length: 4 }, () => new SlotStore(dir));
  await Promise.all(
    stores.flatMap((s, i) =>
      Array.from({ length: 10 }, (_, k) =>
        s.update((state) => {
          state.others.push({ pid: i * 100 + k, start: 1, kind: 'test', role: 'client', profiles: '', seenAt: 0, usage: { vram: 0, ram: 0, commit: 0, cores: 0 } });
          return { result: undefined };
        }),
      ),
    ),
  );
  assert.equal((await stores[0]!.read()).others.length, 40);
});

test('명령줄은 상태 파일에 남기지 않는다. 비밀번호가 들어 있을 수 있다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'secret');
  pc.launch('T:\\temp\\x', { args: '-password=hunter2' });
  await c.request(req('a', 'secret'));
  assert.equal(readFileSync(c.store.file, 'utf8').includes('hunter2'), false);
});

test('컴퓨터를 못 읽으면 던진다. 부르는 쪽이 관제 없이 띄운다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'fail');
  pc.fail = new Error('csc.exe not found');
  await assert.rejects(c.request(req('a', 'fail')), /csc\.exe/);
});

test('헬퍼 출력을 풀이한다: 카드 고르기, 런처 빼기, 끊긴 출력 거르기', () => {
  const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');
  const GB = 1024 ** 3;
  const lines = [
    `CARD\tluid_0x00000000_0x0000aaaa\t${16 * GB}\t${b64('큰 카드')}`,
    `CARD\tluid_0x00000000_0x0000bbbb\t${0.5 * GB}\t${b64('내장')}`,
    `ADAPTER\tluid_0x00000000_0x0000AAAA_phys_0\t${9 * GB}`,
    `ADAPTER\tluid_0x00000000_0x0000bbbb_phys_0\t${0.1 * GB}`,
    `VRAM\t10\tluid_0x00000000_0x0000AAAA_phys_0\t${6 * GB}\t${4 * GB}`,
    `GAME\t10\t1000\tArma3_x64.exe\t${12 * GB}\t${15 * GB}\t5000\t${b64('"a" -profiles="C:\\한글"')}`,
    `GAME\t11\t1000\tarma3launcher.exe\t${GB}\t${GB}\t1\t${b64('x')}`,
    `GAME\t12\t1000\tarma3serverprofiling_x64.exe\t${4 * GB}\t${4 * GB}\t1\t${b64('x')}`,
    'PID\t77\t123',
    `RAM\t${96 * GB}\t${40 * GB}\t${160 * GB}\t${90 * GB}`,
    'PERSON\t10\t250',
    'CPU\t32\t41',
    'OK',
  ];
  const s = parseSample(lines.join('\r\n') + '\r\n', 5);
  assert.equal(s.gpu?.name, '큰 카드');
  assert.equal(s.gpu?.usedMB, 9 * 1024);
  assert.deepEqual(s.games.map((g) => [g.pid, g.role, g.vramMB]), [[10, 'client', 6144], [12, 'server', 0]]);
  assert.match(s.games[0]!.commandLine, /한글/);
  assert.throws(() => parseSample(lines.slice(0, -1).join('\n'), 5), /끝까지/);
});

test('내장 그래픽뿐이면 그래픽 메모리로 정하지 않는다', () => {
  const state = emptyState();
  state.sample = {
    at: 1, cpuCount: 16, cpuPercent: 0,
    ram: { totalMB: 64_000, freeMB: 50_000, commitTotalMB: 80_000, commitFreeMB: 60_000 },
    gpu: null, foregroundPid: 0, inputIdleMs: 0, games: [], alive: [],
  };
  const p = plan(state, 1);
  assert.equal(p.grant, null);
  assert.equal(p.order.length, 0);
});

// ── Codex 적대적 리뷰(2026-12-30)에서 나온 길 ──

test('두 데몬이 같은 서버 프로필 폴더를 써도 남의 서버를 제 것으로 묶어 끄지 않는다', async () => {
  const pc = new FakePc();
  const dir = tempDir();
  const shared = 'T:\\home\\server\\profiles';
  const a = pc.control(dir, 'aa');
  const b = pc.control(dir, 'bbb');
  const mine = await run(pc, a, 'aa', 'default', { roots: ['T:\\aa\\stacks\\default', shared] });
  const other = await b.request(req('default', 'bbb', { clients: 0, servers: 1, roots: ['T:\\bbb\\stacks\\default', shared] }));
  await b.claim(other.ticket.id);
  pc.now += 1000;
  const server = pc.launch(shared, { server: true });
  // B 가 제 pid 를 적기 전에 A 가 먼저 읽는다.
  await a.tick(true);
  assert.equal((await stateOf(a, mine.id)).games.some((g) => g.pid === server), false);
  b.noteLaunched('default', server, 'server');
  pc.now += 1000;
  await b.launched(other.ticket.id, { ready: true });
  await a.request(req('w', 'aa', { clients: 8 }));
  pc.now += 6 * MIN;
  b.beginCall('default');
  await b.tick(true);
  await a.tick(true);
  pc.now += 3 * MIN;
  await b.tick(true);
  await a.tick(true);
  assert.deepEqual(pc.killed, [mine.pid]);
});

test('폴더만 보고 묶은 게임은 끄지 않는다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'root');
  const { ticket } = await c.request(req('a', 'root'));
  await c.claim(ticket.id);
  pc.launch(profile('root', 'a'));
  pc.now += 30_000;
  await c.launched(ticket.id, { ready: true });
  assert.equal((await stateOf(c, ticket.id)).games.length, 1, '자원은 센다');
  await c.request(req('w', 'root', { clients: 8 }));
  for (let i = 0; i < 4; i++) {
    pc.now += 6 * MIN;
    await c.tick(true);
  }
  assert.deepEqual(pc.killed, []);
});

test('같은 스택 폴더를 쓰는 데몬의 대기 자리가 내 게임을 남의 것으로 만들지 않는다', async () => {
  const pc = new FakePc();
  const dir = tempDir();
  const same = { stacksRoot: 'T:\\same\\stacks' };
  const roots = ['T:\\same\\stacks\\default'];
  const a = pc.control(dir, 'aa', same);
  const b = pc.control(dir, 'bbb', same);
  const { ticket } = await a.request(req('default', 'x', { roots }));
  await a.claim(ticket.id);
  const pid = pc.launch('T:\\same\\stacks\\default\\client1');
  a.noteLaunched('default', pid, 'client');
  pc.now += 1000;
  await a.launched(ticket.id, { ready: true });
  await b.request(req('default', 'x', { roots, clients: 8 }));
  assert.deepEqual(await a.foreignGames().then((f) => [f.roots, f.pids, f.own]), [['T:\\temp'], [], [pid]]);
  assert.deepEqual([...new Set((await b.foreignGames()).pids)], [pid]);
});

test('상태 파일을 못 읽으면 누구의 게임인지 답하지 않고 던진다', async () => {
  const pc = new FakePc();
  const dir = tempDir();
  const c = pc.control(dir, 'unread');
  mkdirSync(dir, { recursive: true });
  writeFileSync(c.store.file, JSON.stringify({ v: 9 }));
  await assert.rejects(c.foreignGames(), /더 새로운 형식/);
});

test('다시 띄우기: 약속한 시간 안이면 맨 앞에 서고, 혼자 도는 시험으로 바꾸면 새로 줄을 선다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 're');
  const a = await run(pc, c, 're', 'a', { minutes: 10 });
  await run(pc, c, 're', 'b', { minutes: 10 });
  await run(pc, c, 're', 'c', { minutes: 10 });
  await c.request(req('w', 're', { priority: 'urgent' }));
  const promised = promisedEnd(await stateOf(c, a.id));
  pc.now += 5 * MIN;
  for (const s of ['a', 'b', 'c']) c.beginCall(s)();
  const again = await c.request(req('a', 're', { kills: [a.pid], minutes: 10 }));
  assert.equal(again.ticket.state, 'granted', '제 자리를 다시 쓰는데 남의 뒤에 섰다');
  assert.equal(promisedEnd(again.ticket), promised, '다시 띄운다고 시간을 새로 얻었다');
  await c.cancel(again.ticket.id);
  c.leave(again.ticket.id);
  const alone = await c.request(req('a', 're', { kills: [a.pid], exclusive: true }));
  assert.equal(alone.ticket.state, 'waiting');
  await c.cancel(alone.ticket.id);
  c.leave(alone.ticket.id);
  pc.now += 6 * MIN;
  for (const s of ['a', 'b', 'c']) c.beginCall(s)();
  const late = await c.request(req('a', 're', { kills: [a.pid] }));
  assert.equal(late.ticket.state, 'waiting', '약속한 시간이 지났는데 기다리는 시험을 앞질렀다');
  assert.equal((await stateOf(c, a.id)).state, 'running');
});

test('교체를 기다리던 자리는 다시 불러도 그대로 쓰고, 다른 호출이 쥔 자리는 나눠 쓰지 않는다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'dup', { limits: { ...LIMITS, maxGames: 2 } });
  const a = await run(pc, c, 'dup', 'a');
  const b = await run(pc, c, 'dup', 'b');
  const swap = await c.request(req('a', 'dup', { clients: 1, servers: 1, kills: [a.pid] }));
  c.leave(swap.ticket.id);
  assert.equal(swap.ticket.state, 'waiting');
  pc.close(b.pid);
  await c.releaseStack('b', 'killed');
  const again = await c.request(req('a', 'dup', { clients: 1, servers: 1, kills: [a.pid] }));
  assert.equal(again.ticket.id, swap.ticket.id);
  assert.equal(again.ticket.state, 'granted');
  const [x, y] = await Promise.all([c.request(req('z', 'dup')), c.request(req('z', 'dup', { clients: 2 }))]);
  assert.notEqual(x.ticket.id, y.ticket.id);
  assert.equal((await stateOf(c, x.ticket.id)).clients, 1, '다른 호출이 청한 수를 바꿨다');
});

test('띄웠다는데 게임이 한 번도 안 보이면 자리를 비운다', async () => {
  const pc = new FakePc();
  const dir = tempDir();
  const c = pc.control(dir, 'ghost', { self: { pid: 700, start: 1 } });
  const one = await c.request(req('a', 'ghost'));
  await c.claim(one.ticket.id);
  await c.launched(one.ticket.id, { ready: true });
  pc.now += 61_000;
  await c.tick(true);
  assert.equal((await stateOf(c, one.ticket.id)).state, 'ended');
  // 띄우던 중 죽은 데몬을 금방 다시 띄워도 줄을 30분 막지 않는다.
  const two = await c.request(req('b', 'ghost'));
  await c.claim(two.ticket.id);
  pc.dead.add(700);
  const fresh = pc.control(dir, 'ghost', { self: { pid: 701, start: 2 } });
  pc.now += 10_000;
  await fresh.tick(true);
  pc.now += 90_000;
  await fresh.tick(true);
  assert.equal((await stateOf(fresh, two.ticket.id)).state, 'ended');
});

test('거두다 저장에 실패해도 줄이 멈추지 않는다', async () => {
  const pc = new FakePc();
  const dir = tempDir();
  const c = pc.control(dir, 'stuck');
  const a = await run(pc, c, 'stuck', 'a');
  await c.store.update((state) => {
    const t = state.tickets.find((x) => x.id === a.id)!;
    t.state = 'closing';
    t.closingAt = pc.now;
    return { result: undefined };
  });
  const next = await c.request(req('b', 'stuck'));
  assert.equal(next.ticket.state, 'waiting');
  pc.now += 61_000;
  c.beginCall('a')();
  await c.tick(true);
  assert.equal((await stateOf(c, a.id)).state, 'running');
  assert.equal((await stateOf(c, next.ticket.id)).state, 'granted');
});

test('끄기 바로 전에 keep 을 부르면 끄지 않고, 이미 끄는 중이면 keep 을 거절한다', async () => {
  const pc = new FakePc();
  let during: (() => Promise<void>) | null = null;
  const c = pc.control(tempDir(), 'keep', {
    sampler: async (pids) => {
      const s = await pc.sampler(pids);
      if ((await c.store.read()).tickets.some((t) => t.state === 'closing')) await during?.();
      return s;
    },
  });
  const a = await run(pc, c, 'keep', 'a');
  await c.request(req('w', 'keep', { clients: 8 }));
  pc.now += 6 * MIN;
  await c.tick(true);
  pc.now += 3 * MIN;
  during = async () => {
    during = null;
    assert.equal(await c.keep(a.id, (t, now) => (t.editingUntil = now + 10 * MIN)), true);
  };
  await c.tick(true);
  assert.deepEqual(pc.killed, []);
  assert.equal((await stateOf(c, a.id)).state, 'running');
  await c.store.update((state) => {
    Object.assign(state.tickets.find((x) => x.id === a.id)!, { state: 'closing', closingAt: pc.now, killing: true });
    return { result: undefined };
  });
  assert.equal(await c.keep(a.id, () => {}), false);
});

test('줄에 선 뒤 컴퓨터를 못 읽으면 자리를 남기지 않는다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'leftover');
  await c.tick(true);
  pc.fail = new Error('헬퍼 실패');
  await assert.rejects(c.request(req('a', 'leftover')));
  assert.deepEqual((await c.store.read()).tickets.filter((t) => t.state !== 'ended'), []);
});

test('다른 데몬이 줄을 훑어도 자리를 청한 데몬의 한도를 지킨다', async () => {
  const pc = new FakePc();
  const dir = tempDir();
  const strict = pc.control(dir, 'aa', { limits: { ...LIMITS, maxGames: 1 } });
  const loose = pc.control(dir, 'bbb');
  await run(pc, strict, 'aa', 'x');
  const { ticket } = await strict.request(req('y', 'aa'));
  await loose.tick(true);
  assert.equal((await stateOf(strict, ticket.id)).state, 'waiting');
});

test('이미 띄우기 시작한 자리는 cancel 로 빠지지 않는다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'late');
  const { ticket } = await c.request(req('a', 'late'));
  await c.claim(ticket.id);
  assert.equal(await c.cancel(ticket.id), false);
  assert.equal(await c.claim(ticket.id), false, '차례 하나를 두 번 썼다');
});

test('정션으로 가리킨 같은 폴더도 잠금이 같다', async () => {
  const dir = tempDir();
  const link = path.join(tempDir(), 'link');
  symlinkSync(dir, link, 'junction');
  const [a, b] = [new SlotStore(dir), new SlotStore(link)];
  await Promise.all(
    [a, b].flatMap((s) => Array.from({ length: 8 }, () => s.update((state) => {
      state.personAt += 1;
      return { result: undefined };
    }))),
  );
  assert.equal((await a.read()).personAt, 16);
});

// ── 둘째 리뷰(2026-12-30)에서 나온 길 ──

test('이전 버전이 적은 상태 파일의 빠진 필드를 채운다', async () => {
  const pc = new FakePc();
  const dir = tempDir();
  const c = pc.control(dir, 'oldfile');
  const a = await run(pc, c, 'oldfile', 'a');
  await c.request(req('w', 'oldfile', { clients: 8 }));
  const state = JSON.parse(readFileSync(c.store.file, 'utf8'));
  delete state.launches;
  for (const t of state.tickets) for (const k of ['launched', 'kills', 'limits', 'replaces', 'swap', 'until', 'closingAt', 'killing']) delete t[k];
  writeFileSync(c.store.file, JSON.stringify(state));
  pc.now += 5000;
  await c.tick(true);
  assert.equal((await stateOf(c, a.id)).state, 'running');
});

test('pid 가 다시 쓰여도 앞 자리가 새 게임을 제 것으로 삼지 않는다', async () => {
  const pc = new FakePc();
  const dir = tempDir();
  const c = pc.control(dir, 'reuse');
  const { ticket } = await c.request(req('a', 'reuse', { clients: 1, servers: 1 }));
  await c.claim(ticket.id);
  const server = pc.launch(profile('reuse', 'a'), { server: true });
  const client = pc.launch(profile('reuse', 'a'));
  c.noteLaunched('a', server, 'server');
  c.noteLaunched('a', client, 'client');
  pc.now += 30_000;
  await c.launched(ticket.id, { ready: true });
  pc.close(client);
  pc.now += 5 * MIN;
  const again = pc.launch(profile('reuse', 'a'));
  pc.games.find((g) => g.pid === again)!.pid = client;
  await c.tick(true);
  const bound = (await stateOf(c, ticket.id)).games.filter((g) => g.pid === client && g.ours);
  assert.equal(bound.length, 1, '처음 띄운 것만 제 것이다');
  assert.ok(bound[0]!.start < pc.now - MIN);
  assert.equal((await c.foreignGames()).own.includes(client), false, '다시 쓰인 pid 를 제 것이라 했다');
});

test('자리 없이 띄운 게임도 제 것으로 알아본다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'force');
  await c.tick(true);
  pc.now += 5000;
  const pid = pc.launch('T:\\temp\\mine');
  c.noteLaunched('default', pid, 'client');
  assert.deepEqual((await c.foreignGames()).own, [pid]);
  pc.now += 1000;
  await c.tick(true);
  assert.deepEqual((await c.foreignGames()).own, [pid]);
  pc.close(pid);
  pc.now += 5000;
  await c.tick(true);
  assert.deepEqual((await c.foreignGames()).own, []);
});

test('다시 띄우기: 살아남는 서버의 자리는 대신하지 않고, 함께 꺼지는 자리는 모두 대신한다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'multi', { limits: { ...LIMITS, maxGames: 2 } });
  const server = await c.request(req('a', 'multi', { clients: 0, servers: 1 }));
  await c.claim(server.ticket.id);
  const sp = pc.launch(profile('multi', 'a'), { server: true });
  c.noteLaunched('a', sp, 'server');
  pc.now += 1000;
  await c.launched(server.ticket.id, { ready: true });
  c.leave(server.ticket.id);
  const client = await run(pc, c, 'multi', 'a');
  const single = await c.request(req('a', 'multi', { kills: [client.pid] }));
  assert.deepEqual(single.ticket.replaces, [client.id]);
  assert.equal(single.ticket.state, 'granted');
  await c.cancel(single.ticket.id);
  c.leave(single.ticket.id);
  const both = await c.request(req('a', 'multi', { clients: 1, servers: 1, kills: [client.pid, sp] }));
  assert.deepEqual([...both.ticket.replaces].sort(), [client.id, server.ticket.id].sort());
  assert.equal(both.ticket.state, 'granted');
});

test('막 띄운 게임을 바로 다시 띄워도 제 앞 자리 때문에 기다리지 않는다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'soon', { limits: { ...LIMITS, maxGames: 1 } });
  const first = await c.request(req('a', 'soon'));
  await c.claim(first.ticket.id);
  const pid = pc.launch(profile('soon', 'a'));
  c.noteLaunched('a', pid, 'client');
  pc.now += 3000;
  await c.launched(first.ticket.id, { ready: false });
  c.leave(first.ticket.id);
  assert.equal((await stateOf(c, first.ticket.id)).state, 'starting');
  const again = await c.request(req('a', 'soon', { kills: [pid] }));
  assert.equal(again.ticket.state, 'granted');
});

test('다시 띄우기를 되풀이해도 약속한 때를 넘겨 줄을 막지 못한다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'loop');
  let a = await run(pc, c, 'loop', 'a', { minutes: 10 });
  const end = promisedEnd(await stateOf(c, a.id));
  await c.request(req('w', 'loop', { clients: 8 }));
  for (let i = 0; i < 3; i++) {
    pc.now += 3 * MIN;
    const again = await c.request(req('a', 'loop', { minutes: 10, kills: [a.pid] }));
    assert.equal(again.ticket.state, 'granted');
    await c.claim(again.ticket.id);
    pc.close(a.pid);
    const pid = pc.launch(profile('loop', 'a'));
    c.noteLaunched('a', pid, 'client');
    pc.now += 5000;
    await c.launched(again.ticket.id, { ready: true });
    c.leave(again.ticket.id);
    assert.equal(promisedEnd(await stateOf(c, again.ticket.id)), end);
    a = { id: again.ticket.id, pid };
  }
  pc.now += 2 * MIN;
  const late = await c.request(req('a', 'loop', { kills: [a.pid] }));
  assert.equal(late.ticket.state, 'waiting');
});

test('컴퓨터를 못 읽은 호출은 제가 쥔 자리만 치운다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'own');
  const other = await c.request(req('z', 'own', { clients: 1 }));
  await c.claim(other.ticket.id);
  pc.fail = new Error('헬퍼 실패');
  await assert.rejects(c.request(req('z', 'own')));
  pc.fail = null;
  assert.equal((await stateOf(c, other.ticket.id)).state, 'starting');
});

test('한도보다 많은 게임은 줄에 세우지 않고 바로 알린다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'cap', { limits: { ...LIMITS, maxGames: 1 } });
  await assert.rejects(c.request(req('', 'cap', { launch: 'external', clients: 2 })), TooManyGamesError);
  assert.equal((await c.store.read()).tickets.length, 0);
});

test('묶음의 자리는 스택을 정한 뒤 번호로 이어 쓰고, 그 스택의 다른 자리와 섞이지 않는다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'move');
  const batch = await c.request(req('batch:b1', 'move', { roots: [] }));
  c.leave(batch.ticket.id);
  const other = await c.request(req('batch1', 'move'));
  c.leave(other.ticket.id);
  const { ticket } = await c.request(req('batch1', 'move', { ticket: batch.ticket.id }));
  assert.equal(ticket.id, batch.ticket.id);
  assert.equal(ticket.owner.stack, 'batch1');
  assert.ok(ticket.owner.roots.length > 0, '진짜 스택의 폴더로 바꾸지 않았다');
  assert.equal(ticket.state, 'granted');
});

// ── 셋째 리뷰(2026-12-30)에서 나온 길 ──

test('같은 스택에 줄이 둘이면 이미 받은 차례를 먼저 쓴다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'two');
  await c.setQuiet(pc.now + MIN, 'x', '키 시험');
  const low = await c.request(req('a', 'two', { priority: 'low' }));
  const high = await c.request(req('a', 'two', { priority: 'high' }));
  assert.notEqual(low.ticket.id, high.ticket.id);
  c.leave(low.ticket.id);
  c.leave(high.ticket.id);
  await c.setQuiet(0, '', '');
  await c.tick(true);
  assert.equal((await stateOf(c, high.ticket.id)).state, 'granted');
  const again = await c.request(req('a', 'two'));
  assert.equal(again.ticket.id, high.ticket.id);
});

test('번호 없이 온 묶음은 그 스택에 남은 줄을 가져가지 않는다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'mineonly');
  await c.setQuiet(pc.now + MIN, 'x', '키 시험');
  const theirs = await c.request(req('a', 'mineonly'));
  c.leave(theirs.ticket.id);
  const batch = await c.request(req('a', 'mineonly', { ticket: '', clients: 1 }));
  assert.notEqual(batch.ticket.id, theirs.ticket.id);
});

test('줄에 적지 못한 호출이 그 자리를 쥔 채로 남지 않는다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'savefail');
  await c.setQuiet(pc.now + MIN, 'x', '키 시험');
  const first = await c.request(req('a', 'savefail'));
  c.leave(first.ticket.id);
  const { update } = c.store;
  c.store.update = (async (edit: Parameters<typeof update>[0]) => {
    edit(await c.store.read());
    throw new Error('디스크가 찼다');
  }) as typeof update;
  await assert.rejects(c.request(req('a', 'savefail')), /디스크/);
  c.store.update = update;
  const again = await c.request(req('a', 'savefail'));
  assert.equal(again.ticket.id, first.ticket.id);
});

test('자리 여럿을 한꺼번에 다시 띄우면 먼저 끝나기로 한 때를 따른다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'min', { limits: { ...LIMITS, maxGames: 2 } });
  const short = await run(pc, c, 'min', 'a', { minutes: 1 });
  const long = await run(pc, c, 'min', 'a', { minutes: 60 });
  await c.request(req('w', 'min', { clients: 2 }));
  pc.now += 3 * MIN;
  const both = await c.request(req('a', 'min', { clients: 2, minutes: 60, kills: [short.pid, long.pid] }));
  assert.equal(both.ticket.swap, false);
});

test('접속자 시험에서 클라만 다시 띄우면 남는 서버만큼만 센다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'part', { limits: { ...LIMITS, maxGames: 2 } });
  const mp = await c.request(req('a', 'part', { clients: 1, servers: 1 }));
  await c.claim(mp.ticket.id);
  const server = pc.launch(profile('part', 'a'), { server: true });
  const client = pc.launch(profile('part', 'a'));
  c.noteLaunched('a', server, 'server');
  c.noteLaunched('a', client, 'client');
  pc.now += 1000;
  await c.launched(mp.ticket.id, { ready: true });
  c.leave(mp.ticket.id);
  const single = await c.request(req('a', 'part', { kills: [client] }));
  assert.equal(single.ticket.state, 'granted');
  await c.claim(single.ticket.id);
  pc.close(client);
  c.noteLaunched('a', pc.launch(profile('part', 'a')), 'client');
  pc.now += 1000;
  await c.launched(single.ticket.id, { ready: true });
  const left = await stateOf(c, mp.ticket.id);
  assert.deepEqual([left.state, left.clients, left.servers, left.games.length], ['running', 0, 1, 1]);
});

test('기다리는 시험 때문에 끝나는 때를 이어받은 자리도 늘릴 수 있다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'ext');
  const a = await run(pc, c, 'ext', 'a', { minutes: 10 });
  await c.request(req('w', 'ext', { clients: 8 }));
  const again = await c.request(req('a', 'ext', { kills: [a.pid] }));
  const end = promisedEnd(again.ticket);
  const res = await slotForTool({ slots: c, session: { shortId: 'x' }, cfg: { testSlots: { defaultMinutes: 15 } } } as never, { action: 'extend', id: again.ticket.id, minutes: 7 } as never);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(promisedEnd(await stateOf(c, again.ticket.id)), end + 7 * MIN);
});

test('자리 없이 띄운 게임이 꺼지고 pid 가 다시 쓰이면 제 것이 아니다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'stale');
  await c.tick(true);
  const pid = pc.launch('T:\\temp\\mine');
  c.noteLaunched('default', pid, 'client');
  pc.now += 5000;
  await c.tick(true);
  assert.deepEqual((await c.foreignGames()).own, [pid]);
  // 자리가 없어 아무도 훑지 않는 사이 한 시간이 지났다.
  pc.close(pid);
  pc.now += 60 * MIN;
  const other = pc.launch('T:\\temp\\theirs');
  pc.games.find((g) => g.pid === other)!.pid = pid;
  assert.deepEqual((await c.foreignGames()).own, []);
});

test('다른 데몬의 꺼진 게임이 쓰던 pid 때문에 내 게임을 남의 것이라 하지 않는다', async () => {
  const pc = new FakePc();
  const dir = tempDir();
  const theirs = pc.control(dir, 'them');
  const mine = pc.control(dir, 'me');
  const { ticket } = await theirs.request(req('a', 'them', { clients: 1, servers: 1 }));
  await theirs.claim(ticket.id);
  const server = pc.launch(profile('them', 'a'), { server: true });
  const client = pc.launch(profile('them', 'a'));
  theirs.noteLaunched('a', server, 'server');
  theirs.noteLaunched('a', client, 'client');
  pc.now += 1000;
  await theirs.launched(ticket.id, { ready: true });
  pc.close(client);
  pc.now += 5 * MIN;
  const reused = pc.launch(profile('me', 'default'));
  pc.games.find((g) => g.pid === reused)!.pid = client;
  mine.noteLaunched('default', client, 'client');
  pc.now += 1000;
  await mine.tick(true);
  const seen = await mine.foreignGames();
  assert.equal(seen.pids.includes(client), false);
  assert.ok(seen.own.includes(client));
});

test('누가 띄웠는지 적은 기록이 없는 자리의 게임은 끌 수 있는 것으로 보지 않는다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'norecord');
  const a = await run(pc, c, 'norecord', 'a');
  assert.equal((await stateOf(c, a.id)).games[0]!.ours, true);
  const state = JSON.parse(readFileSync(c.store.file, 'utf8'));
  delete state.tickets[0].launched;
  state.launches = [];
  writeFileSync(c.store.file, JSON.stringify(state));
  assert.equal((await c.store.read()).tickets[0]!.games[0]!.ours, false);
});

test('직접 띄우는 자리마다 겹치지 않는 빈 포트를 준다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'ports');
  const deps = { slots: c, session: { shortId: 'x' }, cfg: { testSlots: { defaultMinutes: 15 } } } as never;
  await c.setQuiet(pc.now + MIN, 'x', '키 시험');
  const block = (await freePortBlocks(new Set()))[0]!;
  const server = net.createServer().listen(block + 3, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const next = await freePortBlocks(new Set());
    assert.equal(next.includes(block), false, '누가 쓰는 포트를 주려 했다');
    await Promise.all([slotForTool(deps, { action: 'take', who: 'a' } as never), slotForTool(deps, { action: 'take', who: 'b' } as never)]);
    const { tickets } = await c.store.read();
    assert.equal(new Set(tickets.map((t) => t.ports)).size, 2);
    assert.ok(tickets.every((t) => t.ports >= 24_000 && t.ports !== block));
    await c.setQuiet(0, '', '');
    await c.tick(true);
    const first = (await c.store.read()).tickets.find((t) => t.state === 'granted')!;
    const got = await slotForTool(deps, { action: 'wait', id: first.id, waitMs: 0 } as never);
    assert.deepEqual(got.ports, [first.ports, first.ports + 9]);
  } finally {
    server.close();
  }
});

test('모두 멈추면 새 게임이 하나도 안 뜨고, 풀면 서 있던 차례대로 뜬다', async () => {
  const pc = new FakePc();
  const dir = tempDir();
  const c = pc.control(dir, 'hold');
  const running = await run(pc, c, 'hold', 'a');
  const deps = { slots: c, session: { shortId: 'x' }, cfg: { testSlots: { defaultMinutes: 15 } } } as never;
  const got = await c.request(req('b', 'hold'));
  assert.equal(got.ticket.state, 'granted');
  c.leave(got.ticket.id);
  const held = await slotForTool(deps, { action: 'pause', id: 'all', who: '감독', title: '배포 중' } as never);
  assert.deepEqual([(held.hold as { who: string }).who, (held.hold as { reason: string }).reason], ['감독', '배포 중']);
  assert.equal((await stateOf(c, got.ticket.id)).state, 'waiting', '아직 안 띄운 차례를 거두지 않았다');
  assert.equal(await c.claim(got.ticket.id), false);
  const urgent = await c.request(req('u', 'hold', { priority: 'urgent' }));
  const again = await c.request(req('a', 'hold', { kills: [running.pid] }));
  assert.deepEqual([urgent.ticket.state, again.ticket.state], ['waiting', 'waiting']);
  assert.equal((await stateOf(c, running.id)).state, 'running');
  // 두 시간 멈춰 둬도, 데몬이 바뀌어도 줄이 남는다.
  const next = pc.control(dir, 'hold', { self: { pid: 999, start: 5 } });
  pc.now += 120 * MIN;
  const { plan: seen, state } = await next.tick(true);
  assert.equal(seen.grant, null);
  assert.equal(state.tickets.filter((t) => t.state === 'waiting').length, 3);
  assert.match(slotsView(seen, state, pc.now).waiting[0]!.why, /감독 "배포 중"/);
  assert.equal(slotsView(seen, state, pc.now).waiting[0]!.startsInMin, null);
  await next.setHold(false, '', '');
  await next.tick(true);
  assert.equal((await stateOf(next, urgent.ticket.id)).state !== 'waiting' || (await stateOf(next, again.ticket.id)).state !== 'waiting', true);
  assert.equal((await slotForTool(deps, { action: 'front', id: 'all' } as never)).ok, false);
});

test('UDP 만 쓰는 포트와 데몬이 스택에 나눠 줄 포트를 비켜 가고, 한꺼번에 청해도 모두 받는다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'ports2');
  const block = (await freePortBlocks(new Set()))[0]!;
  const socket = dgram.createSocket('udp4');
  await new Promise<void>((resolve) => socket.bind(block + 7, () => resolve()));
  try {
    assert.equal((await freePortBlocks(new Set())).includes(block), false);
  } finally {
    socket.close();
  }
  await c.setQuiet(pc.now + MIN, 'x', '키 시험');
  const deps = { slots: c, session: { shortId: 'x' }, cfg: { testSlots: { defaultMinutes: 15 }, mp: { port: 24_000 }, stacks: { portStep: 2 } } } as never;
  await Promise.all(Array.from({ length: 6 }, (_, i) => slotForTool(deps, { action: 'take', who: String(i) } as never)));
  const ports = (await c.store.read()).tickets.map((t) => t.ports);
  assert.equal(new Set(ports).size, 6, ports.join(' '));
  assert.ok(ports.every((p) => p > 24_130), ports.join(' '));
});

test('멈추면서 끄라고 하면 데몬마다 제가 띄운 시험 게임만 끈다. 쓰는 중이어도, 뜨는 중이어도 끈다', async () => {
  const pc = new FakePc();
  const dir = tempDir();
  const one = pc.control(dir, 'one');
  const two = pc.control(dir, 'other');
  const a = await run(pc, one, 'one', 'a');
  const starting = await one.request(req('b', 'one'));
  await one.claim(starting.ticket.id);
  const booting = pc.launch(profile('one', 'b'));
  one.noteLaunched('b', booting, 'client');
  const byHand = pc.launch('T:\\temp\\hand');
  const person = pc.launch('');
  one.beginCall('a');
  await two.setHold(true, '감독', '배포 중', true);
  pc.now += 1000;
  await two.tick(true);
  assert.deepEqual(pc.killed, [], '남의 데몬이 띄운 게임을 껐다');
  await one.tick(true);
  assert.deepEqual([...pc.killed].sort(), [a.pid, booting].sort());
  assert.ok(pc.games.some((g) => g.pid === byHand) && pc.games.some((g) => g.pid === person));
  assert.equal((await stateOf(one, a.id)).endReason, 'held');
});

test('자리를 받은 뒤라도 모두 멈췄으면 프로세스를 띄우기 바로 전에 그만둔다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'last');
  await refuseIfHeld();
  setCurrentSlots(c);
  try {
    await refuseIfHeld();
    await c.setHold(true, '감독', '배포 중');
    await assert.rejects(refuseIfHeld(), /감독 "배포 중"/);
    const { read } = c.store;
    c.store.read = async () => {
      throw new Error('파일이 깨졌다');
    };
    await refuseIfHeld();
    c.store.read = read;
  } finally {
    setCurrentSlots(null);
  }
});

/** 자리를 받아 직접 띄운 게임을 도는 상태까지 만든다. */
async function byHand(pc: FakePc, c: SlotControl, minutes: number): Promise<{ id: string; pid: number }> {
  const { ticket } = await c.request(req('', 'x', { launch: 'external', minutes, roots: [] }));
  c.leave(ticket.id);
  assert.equal(ticket.state, 'granted');
  pc.now += 1000;
  const pid = pc.launch('T:\\temp\\w4\\client1');
  pc.now += 1000;
  await c.tick(true);
  pc.now += 70_000;
  await c.tick(true);
  assert.equal((await stateOf(c, ticket.id)).state, 'running');
  return { id: ticket.id, pid };
}

test('말한 시간이 지난 게임을 끄는 것은 켰을 때만이고, 켜면 직접 띄운 게임도 알린 뒤 끈다', async () => {
  const pc = new FakePc();
  const off = pc.control(tempDir(), 'off');
  const kept = await byHand(pc, off, 10);
  pc.now += 30 * MIN;
  await off.tick(true);
  assert.equal((await stateOf(off, kept.id)).state, 'running');
  assert.deepEqual(pc.killed, [], '켜지 않았는데 껐다');
  pc.close(kept.pid);

  const c = pc.control(tempDir(), 'limit', { limits: { ...LIMITS, waitWhilePlaying: false }, timing: { ...TIMING, closeOvertime: 'all', overtimeGraceMs: MIN } });
  const person = pc.launch('');
  const loose = pc.launch('T:\\temp\\other\\client1');
  const { id, pid } = await byHand(pc, c, 10);
  const end = promisedEnd(await stateOf(c, id));
  pc.now = end - 30_000;
  const soon = await c.tick(true);
  assert.match(noticeFor(soon.state.tickets.find((t) => t.id === id)!, soon.plan, pc.now, 0)!, /곧 끝난다. 2분 뒤에 게임을 끈다/);
  assert.equal(slotsView(soon.plan, soon.state, pc.now).running[0]!.closesInMin, 2);
  pc.now = end + 30_000;
  await c.tick(true);
  assert.deepEqual(pc.killed, [], '여유를 주지 않고 껐다');
  // 늘리면 그만큼 더 둔다.
  await c.keep(id, (t) => {
    t.minutes += 5;
  });
  pc.now = end + 2 * MIN;
  await c.tick(true);
  assert.deepEqual(pc.killed, []);
  // 사람이 앞에 두고 만지면 끄지 않는다. 손을 떼면 끈다.
  pc.now = end + 7 * MIN;
  pc.foregroundPid = pid;
  pc.inputIdleMs = 1000;
  await c.tick(true);
  assert.deepEqual(pc.killed, [], '사람이 만지는 게임을 껐다');
  pc.foregroundPid = 0;
  pc.now += 40_000;
  await c.tick(true);
  assert.deepEqual(pc.killed, [pid]);
  assert.equal((await stateOf(c, id)).endReason, 'overtime');
  assert.ok(pc.games.some((g) => g.pid === person) && pc.games.some((g) => g.pid === loose), '자리와 상관없는 게임을 껐다');
});

test('own 이면 직접 띄운 게임은 시간이 지나도 두고, 데몬이 띄운 게임만 끈다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'own2', { timing: { ...TIMING, idleMs: 999 * MIN, idleAloneMs: 999 * MIN, closeOvertime: 'own', overtimeGraceMs: MIN } });
  const hand = await byHand(pc, c, 5);
  const mine = await run(pc, c, 'own2', 'a', { minutes: 5 });
  pc.now += 20 * MIN;
  await c.tick(true);
  assert.deepEqual(pc.killed, [mine.pid]);
  assert.equal((await stateOf(c, hand.id)).state, 'running');
});

test('직접 띄우는 자리: 어느 게임인지 헷갈리면 끄지 않고, 폴더를 말하면 그 폴더의 게임만 묶는다', async () => {
  const over = { limits: { ...LIMITS, waitWhilePlaying: false }, timing: { ...TIMING, closeOvertime: 'all' as const, overtimeGraceMs: MIN } };
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'amb', over);
  const a = await c.request(req('', 'x', { launch: 'external', minutes: 5, roots: [] }));
  pc.now += 1000;
  pc.launch('T:\\temp\\one\\client1');
  pc.launch('T:\\temp\\two\\client1');
  pc.now += 1000;
  await c.tick(true);
  assert.deepEqual((await stateOf(c, a.ticket.id)).games.map((g) => g.ours), [false]);
  pc.now += 60 * MIN;
  await c.tick(true);
  await c.tick(true);
  assert.deepEqual(pc.killed, []);

  const pc2 = new FakePc();
  const d = pc2.control(tempDir(), 'dir', over);
  const b = await d.request(req('', 'x', { launch: 'external', minutes: 5, roots: ['T:\\temp\\mine'] }));
  pc2.now += 1000;
  pc2.launch('T:\\temp\\theirs\\client1');
  pc2.now += 1000;
  await d.tick(true);
  assert.equal((await stateOf(d, b.ticket.id)).games.length, 0, '말한 폴더 밖의 게임을 묶었다');
  const mine = pc2.launch('T:\\temp\\mine\\client1');
  pc2.now += 1000;
  await d.tick(true);
  assert.deepEqual((await stateOf(d, b.ticket.id)).games.map((g) => [g.pid, g.ours]), [[mine, true]]);
  pc2.now += 70_000;
  await d.tick(true);
  pc2.now += 7 * MIN;
  await d.tick(true);
  assert.deepEqual(pc2.killed, [mine]);
});

// ── 시간 지키기 리뷰(2026-12-30)에서 나온 길. 모두 남의 게임을 끄지 않는지 본다. ──

const STRICT = { limits: { ...LIMITS, waitWhilePlaying: false }, timing: { ...TIMING, closeOvertime: 'all' as const, overtimeGraceMs: MIN } };
const external = (over: Partial<SlotRequest> = {}): SlotRequest => req('', 'x', { launch: 'external', minutes: 5, roots: [], ...over });
/** 게임이 다 뜨고 시간이 한참 지날 때까지 훑는다. */
async function longAfter(pc: FakePc, ...cs: SlotControl[]): Promise<void> {
  for (const step of [70_000, 7 * MIN, 40_000]) {
    pc.now += step;
    for (const c of cs) await c.tick(true);
  }
}

test('다른 데몬이 자리 없이 띄운 게임은 직접 띄우는 자리에 묶지 않는다', async () => {
  const pc = new FakePc();
  const dir = tempDir();
  const a = pc.control(dir, 'aa', STRICT);
  const b = pc.control(dir, 'bbb', STRICT);
  const { ticket } = await a.request(external());
  pc.now += 1000;
  const pid = pc.launch('T:\\temp\\b\\client1');
  b.noteLaunched('default', pid, 'client');
  pc.now += 1000;
  await a.tick(true);
  assert.equal((await stateOf(a, ticket.id)).games.length, 0);
  await longAfter(pc, a);
  assert.deepEqual(pc.killed, []);
});

test('먼저 묶은 뒤에 또 다른 게임이 떠도, 차례가 지난 뒤에 떠도, 상대 경로 프로필이어도 끄지 않는다', async () => {
  const later = new FakePc();
  const c = later.control(tempDir(), 'later', STRICT);
  const one = await c.request(external());
  later.now += 1000;
  later.launch('T:\\temp\\theirs\\client1');
  later.now += 5000;
  await c.tick(true);
  assert.equal((await stateOf(c, one.ticket.id)).games[0]!.ours, true);
  later.launch('T:\\temp\\mine\\client1');
  await longAfter(later, c);
  assert.deepEqual(later.killed, []);

  const late = new FakePc();
  const d = late.control(tempDir(), 'late', STRICT);
  const two = await d.request(external());
  late.now += 3 * MIN + 1000;
  late.launch('T:\\temp\\someone\\client1');
  late.now += 1000;
  await d.tick(true);
  assert.equal((await stateOf(d, two.ticket.id)).games.length, 0, '차례를 놓친 자리에 남의 게임을 묶었다');

  const relative = new FakePc();
  const e = relative.control(tempDir(), 'rel', { ...STRICT, testRoots: [process.cwd()] });
  await e.request(external());
  relative.now += 1000;
  relative.launch('profiles');
  await longAfter(relative, e);
  assert.deepEqual(relative.killed, []);
});

test('켜 둔 채 받은 자리도 데몬이 끄지 않기로 바뀌면 끄지 않고 끈다고 알리지도 않는다', async () => {
  const pc = new FakePc();
  const dir = tempDir();
  const on = pc.control(dir, 'same', STRICT);
  const { id } = await byHand(pc, on, 5);
  const off = pc.control(dir, 'same', { limits: STRICT.limits, self: { pid: 777, start: 9 } });
  await longAfter(pc, off);
  assert.deepEqual(pc.killed, []);
  const seen = off.seen()!;
  assert.equal(noticeFor(seen.state.tickets.find((t) => t.id === id)!, seen.plan, pc.now, 0), null);
});

test('묶인 게임 하나를 확인하지 못했으면 자리를 비우지 않는다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'rest', STRICT);
  const { ticket } = await c.request(external({ clients: 2 }));
  c.leave(ticket.id);
  pc.now += 1000;
  const a = pc.launch('T:\\temp\\w\\client1');
  const b = pc.launch('T:\\temp\\w\\client2');
  pc.now += 1000;
  await c.tick(true);
  pc.now += 70_000;
  await c.tick(true);
  const hidden = pc.games.find((g) => g.pid === b)!;
  const line = hidden.commandLine;
  hidden.commandLine = '';
  pc.now += 7 * MIN;
  await c.tick(true);
  assert.deepEqual(pc.killed, [a]);
  assert.equal((await stateOf(c, ticket.id)).state, 'running');
  hidden.commandLine = line;
  pc.now += 40_000;
  await c.tick(true);
  assert.deepEqual(pc.killed, [a, b]);
});

test('기다리는 동안 늘린 시간을 지키고, 앞 게임이 끝난 다시 띄우기는 지난 시각을 이어받지 않는다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'swap2', { ...STRICT, timing: { ...STRICT.timing, idleMs: 999 * MIN, idleAloneMs: 999 * MIN } });
  const a = await run(pc, c, 'swap2', 'a', { minutes: 10 });
  await c.request(req('w', 'swap2', { clients: 8 }));
  await c.setQuiet(pc.now + 30 * MIN, 'x', '키 시험');
  const again = await c.request(req('a', 'swap2', { kills: [a.pid] }));
  c.leave(again.ticket.id);
  const end = promisedEnd(again.ticket);
  await c.keep(again.ticket.id, (t) => {
    t.until += 5 * MIN;
  });
  const third = await c.request(req('a', 'swap2', { kills: [a.pid] }));
  assert.equal(third.ticket.id, again.ticket.id);
  assert.equal(third.ticket.until, end + 5 * MIN);
  c.leave(third.ticket.id);
  // 앞 게임이 시간이 지나 꺼진 뒤에 차례가 온다.
  pc.now = end + 2 * MIN;
  await c.tick(true);
  assert.deepEqual(pc.killed, [a.pid]);
  pc.now += MIN;
  await c.tick(true);
  const left = await stateOf(c, third.ticket.id);
  assert.deepEqual([left.swap, left.until, left.replaces], [false, 0, []]);
});

test('노는 것과 시간이 지난 것이 겹치면 먼저 닥칠 쪽을 알리고, 직접 받은 자리도 제 세션에 알린다', async () => {
  const pc = new FakePc();
  const c = pc.control(tempDir(), 'say', { ...STRICT, timing: { ...STRICT.timing, idleAloneMs: 15 * MIN, graceMs: 2 * MIN } });
  const a = await run(pc, c, 'say', 'a', { minutes: 15 });
  pc.now += 15 * MIN;
  const { state, plan: p } = await c.tick(true);
  const t = state.tickets.find((x) => x.id === a.id)!;
  assert.ok(t.askedAt > 0);
  assert.match(noticeFor(t, p, pc.now, 2 * MIN)!, /extend/);
  const mine = await c.request(external({ session: 'me' }));
  assert.equal(c.takenBy(mine.outcome.state, 'me')!.id, mine.ticket.id);
  assert.equal(c.takenBy(mine.outcome.state, 'you'), undefined);
});
