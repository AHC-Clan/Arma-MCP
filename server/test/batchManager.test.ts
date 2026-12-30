// batchManager.test.ts: 맡은 묶음들의 줄, 저장, 뒤처리. 게임과 관제는 가짜다.

import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { BatchManager, clientCount, type BatchOs, type BatchRecord, type BatchRequest } from '../src/batch/manager.js';
import { resolveStateDir } from '../src/config.js';
import { measureForTool } from '../src/mcp/tools/measure.js';
import type { Deps, SharedDeps } from '../src/mcp/deps.js';
import { noteSlotGame } from '../src/slots/current.js';
import type { ProcessRef } from '../src/slots/types.js';

const root = mkdtempSync(path.join(tmpdir(), 'arma-mcp-batches-'));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;

interface Proc extends ProcessRef {
  stack: string;
}

/** 묶음이 부르는 바깥을 모두 흉내 낸다. */
class World {
  readonly dir = path.join(root, `w${++n}`);
  procs: Proc[] = [];
  killed: number[] = [];
  /** 종료를 안 듣는 게임. */
  stubborn = false;
  launches: { stack: string; killRunning: unknown }[] = [];
  /** 시험 코드마다 끝나기까지의 시간(ms). */
  takes = 20;
  fail = false;
  /** 띄운 뒤 인게임까지 기다리는 동안 할 일. */
  booting: (() => Promise<void>) | null = null;
  /** 실행 권한을 받기 전에 일어나는 일. */
  before: ((stack: string) => Promise<void>) | null = null;
  /** 시작 시각을 못 읽는다. */
  blind = false;
  /** 싣는 모드. 모르면 null. */
  mods: string[] | null = [];
  private pid = 100;
  private seq = 0;

  spawn(stack: string): number {
    this.procs.push({ pid: ++this.pid, start: Date.now(), stack });
    return this.pid;
  }

  deps(stack: string): Deps {
    const rpt = path.join(this.dir, stack, 'client1', 'arma3_x64_2026-12-30_10-00-00.rpt');
    mkdirSync(path.dirname(rpt), { recursive: true });
    if (!existsSync(rpt)) writeFileSync(rpt, '== start\n');
    const say = (id: string, kind: string, data: string): void =>
      appendFileSync(rpt, `10:00:00 [AMT] ${++this.seq} 1/1 ["${id}","${kind}",${data}]\r\n`);
    return {
      batches: undefined,
      cfg: this.shared.cfg,
      session: { shortId: 'x', abortController: new AbortController(), label: 'x' },
      stack: {
        id: stack,
        root: path.join(this.dir, stack),
        serverProfilesDir: path.join(this.dir, stack, 'server'),
        clientRptDir: (i: number) => path.join(this.dir, stack, `client${i}`),
        clientProfilesDir: (i: number) => path.join(this.dir, stack, `client${i}`),
        clientName: (i: number) => `${stack}_c${i}`,
      },
      gateway: { isConnected: () => this.procs.some((p) => p.stack === stack) },
      procs: { list: async () => this.procs.filter((p) => p.stack === stack).map((p) => ({ pid: p.pid, role: 'client', index: 1 })) },
      rptSources: { resolve: () => ({ dir: path.dirname(rpt), re: /\.rpt$/ }) },
      mpLauncher: { killMp: async () => ({}) },
      sessions: { get: () => undefined },
      operationCoordinator: { snapshot: () => null },
      exec: {
        run: async ({ code }: { code: string }) => {
          const begin = /AMT_now = "(\w+)"/.exec(code);
          if (begin) say(begin[1]!, 'begin', '0');
          const m = /\["(\w+)", "end", \["(s\d+)"/.exec(code);
          if (m && !code.includes('HANG')) setTimeout(() => {
            if (code.includes('WRONG')) say(m[1]!, 'check', '["x",false,""]');
            say(m[1]!, 'end', `["${m[2]}",1]`);
            if (code.includes('DIE')) this.procs = this.procs.filter((p) => p.stack !== stack);
          }, this.takes);
          return { ok: true, results: [] };
        },
      },
    } as unknown as Deps;
  }

  readonly shared = {
    cfg: { pipeName: 'P', arma: { exePath: process.execPath }, mcp: { tokenFile: path.join(root, `state${n}`, 'daemon.token') }, media: {}, testSlots: {}, capture: {} },
    launcher: { plannedMods: () => this.mods },
  } as unknown as SharedDeps;

  readonly os: BatchOs = {
    refs: async (pids) => this.procs.filter((p) => pids.includes(p.pid)).map(({ pid, start }) => ({ pid, start: this.blind ? 0 : start })),
    kill: async (targets) => {
      if (this.stubborn) return { ok: false, detail: 'FAILED' };
      this.killed.push(...targets.map((t) => t.pid));
      this.procs = this.procs.filter((p) => !targets.some((t) => t.pid === p.pid && t.start === p.start));
      return { ok: true, detail: '' };
    },
    open: async (stack) => this.deps(stack),
    play: (async (deps: Deps, args: { killRunning?: boolean }, _signal: AbortSignal, hooks: { beforeLaunch(): Promise<string | null>; onResult(r: unknown): void }) => {
      const stack = deps.stack!.id;
      this.launches.push({ stack, killRunning: args.killRunning });
      const text = (json: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(json) }] });
      await this.before?.(stack);
      if (this.procs.some((p) => p.stack === stack)) return text({ ok: false, error: '이미 실행 중' });
      const problem = await hooks.beforeLaunch();
      if (problem || this.fail) return text({ ok: false, error: problem ?? '배포본과 다르다' });
      const pid = this.spawn(stack);
      noteSlotGame(stack, pid, 'client');
      await this.booting?.();
      hooks.onResult({ ok: true, mode: 'sp', launch: { launched: true } });
      return text({ ok: true });
    }) as unknown as BatchOs['play'],
  };

  manager(): BatchManager {
    return new BatchManager(this.shared, this.os);
  }

  request(over: Partial<BatchRequest> = {}, code = 'x'): BatchRequest {
    return {
      title: 't',
      who: 'w',
      minutes: 3,
      priority: 'normal',
      blocking: false,
      exclusive: false,
      all: true,
      play: {},
      plan: { tests: [{ name: 'a', code }], setup: [], collect: [], ignoreErrors: [], cleanProfile: false, keepOpen: false, out: path.join(this.dir, 'out') },
      ...over,
    };
  }
}

const until = async (ok: () => boolean | Promise<boolean>): Promise<void> => {
  const end = Date.now() + 10_000;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error('기다리던 일이 일어나지 않았다');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

test('묶음을 돌리고, 제가 띄운 게임만 끄고, 결과를 남긴다', async () => {
  const w = new World();
  const m = w.manager();
  const { id } = await m.submit(w.request());
  const r = (await m.wait(id, 20_000))!;
  assert.equal(r.state, 'done', r.error);
  assert.equal(r.outcome!.ok, true);
  assert.equal(w.killed.length, 1);
  const listed = (await m.list())[0]!;
  assert.equal(listed.outcome, undefined, '목록이 결과 전체를 읽었다');
  assert.deepEqual(listed.summary, { ok: true, passed: 1, failed: 0, skipped: [], knownErrors: 0, seconds: 0 });
  assert.equal(w.launches[0]!.killRunning, false);
});

test('고른 스택에 남의 게임이 떠 있으면 띄우지도 끄지도 않는다', async () => {
  const w = new World();
  const theirs = w.spawn('mine');
  const m = w.manager();
  const { id } = await m.submit(w.request({ stack: 'mine' }));
  const r = (await m.wait(id, 20_000))!;
  assert.equal(r.state, 'failed');
  assert.match(r.error!, /이미 실행 중/);
  assert.deepEqual(w.killed, []);
  assert.ok(w.procs.some((p) => p.pid === theirs));
});

test('띄우기 바로 전에 거절돼도 그 스택의 게임을 끄지 않는다', async () => {
  const w = new World();
  w.fail = true;
  const m = w.manager();
  const { id } = await m.submit(w.request());
  assert.equal((await m.wait(id, 20_000))!.state, 'failed');
  assert.deepEqual(w.killed, []);
});

test('함께 차례를 받은 묶음은 서로 다른 스택에서 돌고, 같은 스택을 고른 묶음은 차례로 돈다', async () => {
  const w = new World();
  w.takes = 300;
  const m = w.manager();
  const free = await Promise.all([1, 2, 3].map(() => m.submit(w.request())));
  await Promise.all(free.map((r) => m.wait(r.id, 20_000)));
  assert.equal(new Set(w.launches.map((l) => l.stack)).size, 3);
  w.launches = [];
  const same = [await m.submit(w.request({ stack: 'one' })), await m.submit(w.request({ stack: 'one' }))];
  await until(() => w.launches.length === 1);
  assert.match((await m.get(same[1]!.id))!.why!, /먼저 돈다/);
  const done = await Promise.all(same.map((r) => m.wait(r.id, 20_000)));
  assert.deepEqual(done.map((r) => r!.state), ['done', 'done']);
});

test('게임이 안 꺼지면 결과에 적는다', async () => {
  const w = new World();
  w.stubborn = true;
  const m = w.manager();
  const { id } = await m.submit(w.request());
  const r = (await m.wait(id, 20_000))!;
  assert.equal(r.state, 'done');
  assert.match(r.warnings[0]!, /꺼지지 않았다/);
  assert.equal(r.games.length, 1);
});

test('데몬이 멈추면 돌던 것과 기다리던 것이 남고, 다음 데몬이 잇는다', async () => {
  const w = new World();
  const m = w.manager();
  const run = await m.submit(w.request({ stack: 's' }, 'HANG'));
  const waiting = await m.submit(w.request({ stack: 's' }));
  await until(async () => (await m.get(run.id))!.state === 'running');
  const game = w.procs[0]!.pid;
  await m.stop();
  assert.deepEqual(w.killed, [game]);
  assert.equal(w.launches.length, 1, '멈추는 중에 기다리던 묶음이 게임을 띄웠다');
  await assert.rejects(m.submit(w.request()), /멈추는 중/);

  const next = w.manager();
  assert.deepEqual((await next.list()).map((r) => r.state).sort(), ['running', 'waiting']);
  await next.resume();
  await until(async () => (await next.get(run.id))!.state === 'running');
  assert.equal((await next.get(run.id))!.reruns, 1);
  assert.equal(w.launches.length, 2);
  assert.equal(await next.cancel(run.id), true);
  assert.equal((await next.get(run.id))!.state, 'cancelled');
  assert.equal((await next.wait(waiting.id, 20_000))!.state, 'done');
});

test('판정까지 적고 데몬이 죽었으면 다시 돌리지 않고 게임만 끈다', async () => {
  const w = new World();
  const m = w.manager();
  const { id } = await m.submit(w.request());
  await m.wait(id, 20_000);
  const file = path.join(resolveStateDir(w.shared.cfg), 'batches', `${id}.json`);
  const r = JSON.parse(readFileSync(file, 'utf8')) as BatchRecord;
  const pid = w.spawn(r.stack);
  writeFileSync(file, JSON.stringify({ ...r, state: 'closing', endedAt: 0, games: [{ pid, start: w.procs.at(-1)!.start, at: Date.now() }] }));
  w.launches = [];
  const next = w.manager();
  await next.resume();
  const after = (await next.get(id))!;
  assert.equal(after.state, 'done');
  assert.equal(after.outcome!.tests.length, 1);
  assert.ok(w.killed.includes(pid));
  assert.equal(w.launches.length, 0);
});

test('데몬이 죽은 사이 pid 가 다시 쓰였으면 그 프로세스를 끄지 않는다', async () => {
  const w = new World();
  const m = w.manager();
  const { id } = await m.submit(w.request());
  await m.wait(id, 20_000);
  const file = path.join(resolveStateDir(w.shared.cfg), 'batches', `${id}.json`);
  const r = JSON.parse(readFileSync(file, 'utf8')) as BatchRecord;
  const pid = w.spawn('other');
  writeFileSync(file, JSON.stringify({ ...r, state: 'closing', games: [{ pid, start: 1, at: 1 }] }));
  await w.manager().resume();
  assert.ok(w.procs.some((p) => p.pid === pid));
});

test('오래 기다린 묶음도 끝난 직후에는 결과가 남는다', async () => {
  const w = new World();
  const m = w.manager();
  const { id } = await m.submit(w.request());
  await m.wait(id, 20_000);
  const dir = path.join(resolveStateDir(w.shared.cfg), 'batches');
  const r = JSON.parse(readFileSync(path.join(dir, `${id}.json`), 'utf8')) as BatchRecord;
  for (let i = 0; i < 65; i++) {
    const other = `b${i.toString(16).padStart(6, '0')}`;
    writeFileSync(path.join(dir, `${other}.json`), JSON.stringify({ ...r, id: other, createdAt: r.createdAt + 1000 + i, endedAt: r.createdAt - 1000 + i }));
  }
  const old = await m.submit(w.request());
  const file = path.join(dir, `${old.id}.json`);
  await m.wait(old.id, 20_000);
  assert.ok(existsSync(file));
  assert.ok((await m.get(old.id))!.outcome);
  assert.equal(readdirSync(dir).filter((f) => /^b\w{6}\.json$/.test(f)).length, 60);
});

test('관제가 답하지 못해도 묶음은 돈다', async () => {
  const w = new World();
  (w.shared as { slots?: unknown }).slots = {
    request: async () => {
      throw new Error('잠금 실패');
    },
    beginCall: () => () => {},
    release: async () => {},
  };
  const m = w.manager();
  const { id } = await m.submit(w.request());
  assert.equal((await m.wait(id, 20_000))!.state, 'done');
});

test('한 게임에서 재기 둘이 함께 돌지 않고, 게임이 죽으면 맞았다고 하지 않는다', async () => {
  const w = new World();
  w.takes = 400;
  const m = w.manager();
  const pid = w.spawn('g');
  const deps = { ...w.deps('g'), batches: m } as Deps;
  const signal = new AbortController().signal;
  const measure = (name: string): Promise<Record<string, unknown>> =>
    measureForTool(deps, { action: 'frames', code: 'x', record: false, out: path.join(w.dir, name) } as never, signal);
  const first = measure('m1');
  await assert.rejects(measure('m2'), /다른 재기/);
  assert.equal((await first).ok, true);
  w.takes = 100;
  setTimeout(() => (w.procs = w.procs.filter((p) => p.pid !== pid)), 150);
  const died = await measure('m3');
  assert.equal(died.ok, false, JSON.stringify(died));
});

test('역할로 정한 접속자 수를 쓴다', () => {
  assert.equal(clientCount({ mode: 'mp', roles: ['a', 'b'] } as never), 2);
  assert.equal(clientCount({ mode: 'sp', clients: 3 } as never), 1);
});

/** 상태 파일을 직접 고친다. 데몬이 죽은 때를 흉내 낸다. */
function rewrite(w: World, id: string, over: Partial<BatchRecord>): void {
  const file = path.join(resolveStateDir(w.shared.cfg), 'batches', `${id}.json`);
  writeFileSync(file, JSON.stringify({ ...(JSON.parse(readFileSync(file, 'utf8')) as BatchRecord), ...over }));
}

test('띄우는 사이 사람이 켠 게임은 끄지 않는다', async () => {
  const w = new World();
  let person = 0;
  w.booting = async () => {
    person = w.spawn('batch1');
  };
  const m = w.manager();
  const { id } = await m.submit(w.request());
  assert.equal((await m.wait(id, 20_000))!.state, 'done');
  assert.equal(w.killed.length, 1);
  assert.ok(w.procs.some((p) => p.pid === person));
});

test('상태 폴더를 함께 쓰는 다른 데몬의 묶음은 잇지도 끄지도 않는다', async () => {
  const w = new World();
  const m = w.manager();
  const { id } = await m.submit(w.request({}, 'HANG'));
  await until(async () => (await m.get(id))!.state === 'running');
  const other = new BatchManager({ ...w.shared, cfg: { ...w.shared.cfg, pipeName: 'Q' } } as SharedDeps, w.os);
  await other.resume();
  assert.equal(w.killed.length, 0);
  assert.equal(w.launches.length, 1);
  await m.cancel(id);
});

test('띄우는 중에 데몬이 죽으면 다음 데몬이 그 게임을 끄고 다시 돌린다', async () => {
  const w = new World();
  let seen: BatchRecord | null = null;
  const m = w.manager();
  let id = '';
  w.booting = async () => {
    const file = path.join(resolveStateDir(w.shared.cfg), 'batches', `${id}.json`);
    await until(() => (JSON.parse(readFileSync(file, 'utf8')) as BatchRecord).games.length > 0);
    seen = JSON.parse(readFileSync(file, 'utf8')) as BatchRecord;
  };
  id = (await m.submit(w.request())).id;
  await m.wait(id, 20_000);
  assert.equal(seen!.state, 'launching');
  const pid = w.spawn('batch1');
  rewrite(w, id, { state: 'launching', verdict: undefined, summary: undefined, games: [{ pid, start: 0, at: Date.now() }, { pid: 99_999, start: 0, at: Date.now() }] });
  rmSync(path.join(resolveStateDir(w.shared.cfg), 'batches', `${id}.result.json`));
  w.booting = null;
  w.launches = [];
  const next = w.manager();
  await next.resume();
  assert.ok(w.killed.includes(pid), '이미 꺼진 게임 하나 때문에 산 게임을 남겼다');
  assert.equal((await next.wait(id, 20_000))!.state, 'done');
  assert.equal(w.launches.length, 1);
});

test('결과 파일까지 쓰고 데몬이 죽었으면 다시 돌리지 않는다', async () => {
  const w = new World();
  const m = w.manager();
  const { id } = await m.submit(w.request());
  await m.wait(id, 20_000);
  rewrite(w, id, { state: 'running', verdict: undefined });
  w.launches = [];
  const next = w.manager();
  await next.resume();
  assert.equal((await next.get(id))!.state, 'done');
  assert.equal(w.launches.length, 0);
});

test('켜 두기로 한 게임은 데몬이 바뀌어도 끄지 않는다', async () => {
  const w = new World();
  const m = w.manager();
  const base = w.request();
  const { id } = await m.submit({ ...base, plan: { ...base.plan, keepOpen: true } });
  const r = (await m.wait(id, 20_000))!;
  assert.equal(r.state, 'done');
  assert.equal(w.killed.length, 0);
  rewrite(w, id, { state: 'closing' });
  await w.manager().resume();
  assert.equal(w.killed.length, 0);
});

test('같은 스택의 가운데 묶음을 취소해도 앞 묶음이 끝나야 다음이 돈다', async () => {
  const w = new World();
  w.takes = 600;
  const m = w.manager();
  const [a, b, c] = [await m.submit(w.request({ stack: 'q' })), await m.submit(w.request({ stack: 'q' })), await m.submit(w.request({ stack: 'q' }))];
  await until(async () => (await m.get(a.id))!.state === 'running');
  await m.cancel(b.id);
  const last = (await m.wait(c.id, 20_000))!;
  assert.equal(last.state, 'done', last.error);
  assert.equal((await m.get(a.id))!.state, 'done');
});

test('꺼진 접속자를 빼고 떠 있는 번호로 잰다', async () => {
  const w = new World();
  const m = w.manager();
  w.spawn('g3');
  const deps = { ...w.deps('g3'), batches: m, procs: { list: async () => [{ pid: w.procs[0]!.pid, role: 'client', index: 3 }] } } as unknown as Deps;
  const rpt = path.join(w.dir, 'g3', 'client3', 'arma3_x64_2026-12-30_10-00-00.rpt');
  mkdirSync(path.dirname(rpt), { recursive: true });
  writeFileSync(rpt, '');
  const asked: string[] = [];
  const run = deps.exec.run.bind(deps.exec);
  deps.exec.run = (async (a: { code: string }) => {
    const res = await run(a as never);
    asked.push(readFileSync(path.join(w.dir, 'g3', 'client1', 'arma3_x64_2026-12-30_10-00-00.rpt'), 'utf8'));
    writeFileSync(rpt, asked.at(-1)!);
    return res;
  }) as never;
  const copy = setInterval(() => writeFileSync(rpt, readFileSync(path.join(w.dir, 'g3', 'client1', 'arma3_x64_2026-12-30_10-00-00.rpt'), 'utf8')), 20);
  const out = await measureForTool(deps, { action: 'frames', code: 'x', record: false, out: path.join(w.dir, 'm') } as never, new AbortController().signal);
  clearInterval(copy);
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.ok(existsSync(path.join(w.dir, 'm', 'client3.rpt')));
});

test('실행 권한을 받기 전에 다른 호출이 띄운 게임은 끄지 않는다', async () => {
  const w = new World();
  let theirs = 0;
  w.before = async (stack) => {
    theirs = w.spawn(stack);
    noteSlotGame(stack, theirs, 'client');
  };
  const m = w.manager();
  const { id } = await m.submit(w.request());
  assert.equal((await m.wait(id, 20_000))!.state, 'failed');
  assert.ok(w.procs.some((p) => p.pid === theirs));
});

test('시작 시각을 못 읽는 게임은 끄지 않고 남았다고 알린다', async () => {
  const w = new World();
  w.blind = true;
  const m = w.manager();
  const { id } = await m.submit(w.request());
  const r = (await m.wait(id, 20_000))!;
  assert.deepEqual(w.killed, []);
  assert.match(r.warnings[0]!, /꺼지지 않았다/);
});

test('데몬이 서버까지만 적고 죽었으면 자리에 적힌 접속자도 함께 끈다', async () => {
  const w = new World();
  const m = w.manager();
  const { id } = await m.submit(w.request());
  await m.wait(id, 20_000);
  const [server, client] = [w.spawn('batch1'), w.spawn('batch1')];
  const start = (pid: number): number => w.procs.find((p) => p.pid === pid)!.start;
  rewrite(w, id, { state: 'closing', slotId: 's1', games: [{ pid: server, start: start(server), at: Date.now() }] });
  (w.shared as { slots?: unknown }).slots = {
    tick: async () => ({ state: { tickets: [{ id: 's1', games: [{ pid: client, start: start(client), ours: true }] }] } }),
    release: async () => {},
  };
  await w.manager().resume();
  assert.ok(w.killed.includes(server) && w.killed.includes(client));
});

test('결과 파일로 되살린 묶음은 요약과 켜 두기 결정도 되살린다', async () => {
  const w = new World();
  const m = w.manager();
  const base = w.request();
  const { id } = await m.submit({ ...base, plan: { ...base.plan, keepOpen: true } });
  await m.wait(id, 20_000);
  rewrite(w, id, { state: 'running', verdict: undefined, summary: undefined, kept: undefined });
  const next = w.manager();
  await next.resume();
  const r = (await next.get(id))!;
  assert.deepEqual([r.state, r.summary!.passed, r.outcome!.tests.length], ['done', 1, 1]);
  assert.deepEqual(w.killed, []);
});

test('같은 번호의 게임이 둘 떠 있으면 재지 않는다', async () => {
  const w = new World();
  const m = w.manager();
  w.spawn('d');
  w.spawn('d');
  const deps = { ...w.deps('d'), batches: m } as Deps;
  await assert.rejects(measureForTool(deps, { action: 'frames', code: 'x', record: false, out: path.join(w.dir, 'dup') } as never, new AbortController().signal), /같은 번호의 게임이 둘/);
});

test('도는 중에 모두 멈추면 게임을 치우고 줄로 돌아갔다가, 풀리면 처음부터 돈다', async () => {
  const w = new World();
  let held: string | null = null;
  let open: (() => void) | null = null;
  let tickets = 0;
  (w.shared as { slots?: unknown }).slots = {
    heldBy: async () => held,
    request: async () => {
      if (held) await new Promise<void>((resolve) => (open = resolve));
      return { ticket: { id: `s${++tickets}`, state: 'granted' } };
    },
    leave: () => {},
    beginCall: () => () => {},
    release: async () => {},
  };
  w.takes = 60_000;
  const m = w.manager();
  const { id } = await m.submit(w.request());
  await until(async () => (await m.get(id))!.state === 'running');
  held = '모두 멈춰 두었다';
  w.procs = [];
  await until(() => open !== null);
  assert.equal((await m.get(id))!.state, 'waiting');
  assert.equal(w.launches.length, 1);
  held = null;
  w.takes = 20;
  open!();
  const r = (await m.wait(id, 20_000))!;
  assert.equal(r.state, 'done', r.error);
  assert.equal(w.launches.length, 2);
  assert.match(r.warnings[0]!, /모두 멈추면서/);
});

/** covers 와 needs 가 있는 시험 셋. 소스 파일을 고치며 무엇이 도는지 본다. */
function picky(w: World): { src: (n: string) => string; req: (over?: Partial<BatchRequest>) => BatchRequest; ran: (m: BatchManager, r?: BatchRequest) => Promise<{ ran: string[]; kept: string[]; launched: number; r: BatchRecord }> } {
  const dir = path.join(w.dir, 'src');
  mkdirSync(dir, { recursive: true });
  const src = (n: string): string => path.join(dir, n);
  for (const n of ['open.sqf', 'close.sqf', 'other.sqf']) writeFileSync(src(n), n);
  const base = w.request({ all: false });
  base.plan.cleanProfile = true;
  const req = (over: Partial<BatchRequest> = {}): BatchRequest => ({
    ...base,
    plan: {
      ...base.plan,
      tests: [
        { name: '펴기', code: 'open', covers: [src('open.sqf')] },
        { name: '넣기', code: 'close', covers: [src('close*')], needs: ['펴기'] },
        { name: '딴것', code: 'other', covers: [src('other.sqf')] },
      ],
    },
    ...over,
  });
  const ran = async (m: BatchManager, r = req()): Promise<{ ran: string[]; kept: string[]; launched: number; r: BatchRecord }> => {
    w.launches = [];
    const { id } = await m.submit(r);
    const got = (await m.wait(id, 20_000))!;
    return { ran: (got.outcome?.tests ?? []).map((t) => t.name), kept: got.unchanged.map((u) => u.name), launched: w.launches.length, r: got };
  };
  return { src, req, ran };
}

test('지난번에 맞았고 바뀐 것이 없으면 게임을 띄우지 않고, 바뀐 것과 그것에 필요한 것만 돌린다', async () => {
  const w = new World();
  const m = w.manager();
  const { src, req, ran } = picky(w);
  const first = await ran(m);
  assert.deepEqual([first.ran, first.kept, first.launched], [['펴기', '넣기', '딴것'], [], 1]);
  const none = await ran(m);
  assert.deepEqual([none.ran, none.kept, none.launched, none.r.state], [[], ['펴기', '넣기', '딴것'], 0, 'done']);
  assert.equal(none.r.summary!.passed, 0, '돌리지 않은 것을 맞았다고 셌다');
  writeFileSync(src('close.sqf'), 'close 2');
  const one = await ran(m);
  assert.deepEqual([one.ran, one.kept], [['펴기', '넣기'], ['딴것']]);
  const all = await ran(m, req({ all: true }));
  assert.equal(all.ran.length, 3);
  // 데몬이 바뀌어도 기억한다.
  assert.equal((await ran(w.manager())).launched, 0);
});

test('시험 코드나 실행 인자가 바뀌면 돌고, 틀린 시험은 바뀐 것이 없어도 다시 돈다', async () => {
  const w = new World();
  const m = w.manager();
  const { req, ran } = picky(w);
  await ran(m);
  const code = req();
  code.plan.tests[2] = { ...code.plan.tests[2]!, code: 'WRONG' };
  assert.deepEqual((await ran(m, code)).ran, ['딴것']);
  assert.deepEqual((await ran(m, code)).ran, ['딴것'], '틀린 시험을 건너뛰었다');
  assert.equal((await ran(m, req({ play: { world: 'VR' } as never }))).ran.length, 3);
});

test('covers 가 없으면 모드 하나만 바뀌어도 돌고, 모드를 모르거나 도는 동안 바뀌었으면 건너뛰지 않는다', async () => {
  const w = new World();
  const mod = path.join(w.dir, '@m');
  mkdirSync(path.join(mod, 'addons'), { recursive: true });
  writeFileSync(path.join(mod, 'addons', 'a.pbo'), '1');
  w.mods = [mod];
  const m = w.manager();
  const plain = w.request({ all: false });
  plain.plan.cleanProfile = true;
  const go = async (): Promise<number> => {
    w.launches = [];
    await m.wait((await m.submit(plain)).id, 20_000);
    return w.launches.length;
  };
  assert.deepEqual([await go(), await go()], [1, 0]);
  writeFileSync(path.join(mod, 'addons', 'a.pbo'), '22');
  assert.equal((await m.select(plain)).run[0]!.why, '바뀌었다: 모드 @m');
  assert.equal((await m.list())[0]!.out, '', '돌리지 않았는데 지난 결과 폴더를 가리킨다');
  // 도는 동안 또 바뀌면 무엇으로 맞았는지 모른다.
  w.booting = async () => writeFileSync(path.join(mod, 'addons', 'a.pbo'), '333');
  assert.equal(await go(), 1);
  w.booting = null;
  assert.deepEqual([await go(), await go()], [1, 0]);
  w.mods = null;
  assert.equal(await go(), 1);
});

test('줄에서 기다리는 사이 고치면 그 시험도 돈다', async () => {
  const w = new World();
  const m = w.manager();
  const { src, req, ran } = picky(w);
  await ran(m, req({ stack: 'q' }));
  w.takes = 300;
  const hold = await m.submit(w.request({ stack: 'q' }));
  writeFileSync(src('open.sqf'), 'open 2');
  const { id } = await m.submit(req({ stack: 'q' }));
  assert.deepEqual((await m.get(id))!.unchanged.map((u) => u.name), ['딴것']);
  writeFileSync(src('other.sqf'), 'other 2');
  await m.wait(hold.id, 20_000);
  const r = (await m.wait(id, 20_000))!;
  assert.deepEqual(r.outcome!.tests.map((t) => t.name), ['펴기', '넣기', '딴것']);
});

test('말한 시간이 지나면 남은 시험을 시작하지 않고, 다 맞았다고 하지 않는다', async () => {
  const w = new World();
  w.takes = 700;
  const m = w.manager();
  const base = w.request();
  const tests = ['a', 'b', 'c'].map((name) => ({ name, code: 'x' }));
  const { id } = await m.submit({ ...base, plan: { ...base.plan, tests, limitMin: 0.015 } });
  const r = (await m.wait(id, 20_000))!;
  assert.equal(r.summary!.timeUp, true);
  assert.equal(r.summary!.ok, false);
  assert.ok(r.summary!.skipped.length > 0 && r.summary!.skipped.length < 3, r.summary!.skipped.join());
});

test('건너뛴 시험의 파일이 도는 동안 바뀌면 바뀐 것이 없다고 하지 않고, 끝나자마자 죽은 게임의 시험을 맞았다고 적지 않는다', async () => {
  const w = new World();
  const m = w.manager();
  const { src, req, ran } = picky(w);
  await ran(m);
  writeFileSync(src('open.sqf'), 'open 2');
  w.booting = async () => writeFileSync(src('other.sqf'), 'other 2');
  const got = await ran(m);
  w.booting = null;
  assert.deepEqual([got.ran, got.kept, got.r.summary!.skipped, got.r.summary!.ok], [['펴기'].concat('넣기'), [], ['딴것'], false]);
  assert.match(got.r.warnings.join(), /아직 안 돌린 시험: 딴것/);
  // 결과 파일도 같은 판정이다. 데몬이 죽어도 이것으로 되살린다.
  const saved = JSON.parse(readFileSync(path.join(w.dir, 'out', 'result.json'), 'utf8')) as { ok: boolean; skipped: string[] };
  assert.deepEqual([saved.ok, saved.skipped], [false, ['딴것']]);
  assert.deepEqual((await ran(m)).ran, ['딴것']);
  // 끝났다는 기록을 적은 바로 뒤에 게임이 꺼진다.
  const one = req();
  one.plan.tests = [{ name: '마지막', code: 'DIE' }];
  w.mods = [];
  await ran(m, one);
  assert.deepEqual((await ran(m, one)).ran, ['마지막']);
});
