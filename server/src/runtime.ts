import path from 'node:path';
import {
  resolveCrashGameRoots,
  resolveExternalGameRoots,
  resolveServerImage,
  resolveSlotTestRoots,
  resolveSlotsDir,
  resolveStacksRoot,
  resolveStateDir,
  resolveTestGameRoots,
  resolveWebRoot,
  type Config,
} from './config.js';
import type { SharedDeps } from './mcp/deps.js';
import { WebServer } from './web/webServer.js';
import { SessionRegistry } from './daemon/sessionRegistry.js';
import { detectArmaPaths } from './game/steamPaths.js';
import { resolveSelfModSource } from './game/bridgeMod.js';
import { defaultStackContext } from './stack/stackContext.js';
import { createStackBundle } from './stack/stackRuntime.js';
import { StackRegistry } from './stack/stackRegistry.js';
import { WindowTilerService } from './tiler/tilerService.js';
import { CLIENT_IMAGE, CLIENT_IMAGE_CANDIDATES, SERVER_IMAGE_CANDIDATES, watchedClients } from './armaImages.js';
import { observeArmaProcesses } from './stack/processIndex.js';
import { SERVER_RPT_RE, newestRpt } from './rpt/rptFiles.js';
import { BatchManager } from './batch/manager.js';
import { Recordings } from './media/follow.js';
import { SlotControl } from './slots/control.js';
import { setCurrentSlots } from './slots/current.js';
import { slotsView, type SlotsView } from './slots/describe.js';
import { slotsPage } from './slots/page.js';
import { killExact, sampleComputer, type Sampler } from './slots/sample.js';
import { ARMA_MCP_VERSION } from './version.js';
import { log } from './log.js';

export { deriveExpectedMachines } from './stack/stackRuntime.js';

/**
 * 설정이 없는 컴퓨터에서 Steam 설치 경로를 채운다. 사용자가 적어 둔 값이 항상 우선이고,
 * 탐지 결과는 이 프로세스 메모리에만 반영한다.
 */
async function resolveArmaPathSource(cfg: Config): Promise<'config' | 'steam-auto' | 'none'> {
  if (cfg.arma.exePath) return 'config';
  const detected = await detectArmaPaths();
  if (!detected) return 'none';
  cfg.arma.exePath = detected.exePath;
  if (!cfg.arma.serverExePath && detected.serverExePath) {
    cfg.arma.serverExePath = detected.serverExePath;
  }
  log.info('[config] Arma 경로 자동 탐지: ' + detected.exePath);
  return 'steam-auto';
}

export interface RuntimeOptions {
  requireGatewayOwnership?: boolean;
  sessions?: SessionRegistry;
  /** 시험에서 컴퓨터 대신 쓴다. */
  slotSampler?: Sampler;
}

/** 시험 자리 관제. 다른 데몬과 같은 폴더를 보며 한 줄을 함께 지킨다. */
function createSlotControl(cfg: Config, stacks: StackRegistry, sampler: Sampler): SlotControl {
  const s = cfg.testSlots;
  const MIN = 60_000;
  return new SlotControl({
    dir: resolveSlotsDir(cfg),
    limits: {
      maxGames: s.maxGames,
      vramOvercommit: s.vramOvercommit,
      waitWhilePlaying: s.waitWhilePlaying,
      maxClientsWhilePlaying: s.maxClientsWhilePlaying,
      claimMs: s.claimMinutes * MIN,
    },
    timing: {
      idleMs: s.idleMinutes * MIN,
      idleAloneMs: s.idleAloneMinutes * MIN,
      graceMs: s.graceMinutes * MIN,
      closeIdle: s.closeIdle,
      closeOvertime: s.closeOvertime,
      overtimeGraceMs: s.overtimeGraceMinutes * MIN,
    },
    sampler,
    pipe: cfg.pipeName,
    stacksRoot: resolveStacksRoot(cfg),
    version: ARMA_MCP_VERSION,
    testRoots: resolveSlotTestRoots(cfg),
    rptSize: (stack) => {
      const ctx = stacks.get(stack)?.ctx;
      if (!ctx) return -1;
      // 서버만 띄운 시험도 있고 접속자 둘째가 일하는 시험도 있다. 모두의 기록을 더해 본다.
      const clients = Array.from({ length: cfg.stacks.maxClients }, (_, i) => newestRpt(ctx.clientRptDir(i + 1))?.sizeBytes ?? 0);
      return clients.reduce((n, size) => n + size, newestRpt(ctx.serverProfilesDir, SERVER_RPT_RE)?.sizeBytes ?? 0);
    },
    kill: killExact,
  });
}

export interface SharedRuntime {
  deps: SharedDeps;
  sessions: SessionRegistry;
  stop(): Promise<void>;
}

/**
 * Create the one process-wide Arma runtime. No MCP transport owns this object;
 * daemon sessions come and go while the game bridges remain connected.
 *
 * The default stack keeps the 0.4 pipe, ports, and paths. Named test stacks get
 * their own pipe each; stacks saved by an earlier daemon are reopened after the
 * default pipe is owned, so a duplicate daemon still fails on the default pipe first.
 */
export async function startSharedRuntime(
  cfg: Config,
  options: RuntimeOptions = {},
): Promise<SharedRuntime> {
  const serverStartMs = Date.now();
  const sessions = options.sessions ?? new SessionRegistry();
  // 스택 설정 사본은 경로 탐지가 cfg 를 채운 뒤에 만든다.
  const armaPathSource = await resolveArmaPathSource(cfg);
  const selfModSource = resolveSelfModSource(cfg);

  // default 번들은 목록보다 먼저 만들어지므로 다른 스택 상태는 나중에 묶는다.
  let stacks: StackRegistry | undefined;
  let slots: SlotControl | undefined;
  const main = createStackBundle(cfg, defaultStackContext(cfg), {
    othersActive: () => stacks?.othersActive('default') ?? false,
    foreign: async () => (slots ? slots.foreignGames() : { roots: [], pids: [], own: [] }),
  });
  stacks = new StackRegistry(cfg, main);

  const web = new WebServer(cfg.web, resolveWebRoot(cfg));
  try {
    await main.start({
      requireOwnership: options.requireGatewayOwnership !== false,
    });
    web.start();
  } catch (error) {
    await main.stop();
    throw error;
  }
  await stacks.loadPersisted();

  // 게임 창 4분할, 포커스 가드, 앞 창 되돌리기, 메시지 창과 Crash Reporter 창 처리는 게임 파이프를 가진 이 프로세스 하나만 돌린다.
  const serverImages = [...new Set([resolveServerImage(cfg), ...SERVER_IMAGE_CANDIDATES].map((s) => s.toLowerCase()))];
  const clients = watchedClients(cfg.arma.exePath);
  const images = [...clients, ...serverImages];
  const wt = cfg.windowTiler;
  const tiler =
    (wt.enabled || wt.focusGuard || wt.returnFocus || wt.releaseKeys || wt.dismissDialogs) && process.platform === 'win32'
      ? new WindowTilerService({
          stacksRoot: resolveStacksRoot(cfg),
          stacks: cfg.windowTiler.stacks,
          tile: cfg.windowTiler.enabled,
          single: cfg.windowTiler.single,
          externalRoots: resolveExternalGameRoots(cfg),
          aspect: { width: cfg.stacks.windowWidth, height: cfg.stacks.windowHeight },
          focusGuard: wt.focusGuard,
          returnFocus: wt.returnFocus,
          releaseKeys: wt.releaseKeys,
          testRoots: resolveTestGameRoots(cfg),
          clientImages: clients.filter(s => s !== CLIENT_IMAGE),
          auxImages: CLIENT_IMAGE_CANDIDATES.filter(s => !clients.includes(s)),
          dismissDialogs: cfg.windowTiler.dismissDialogs,
          crashRoots: resolveCrashGameRoots(cfg),
          // 메시지 창은 전용 서버도 띄운다. 설정 exe 와 알려진 서버 이미지를 모두 본다.
          serverImages,
          onProcesses: (at, list) => observeArmaProcesses(images, at, list),
          stateFile: path.join(resolveStateDir(cfg), 'window-tiler.json'),
        })
      : null;
  tiler?.start();

  slots =
    cfg.testSlots.enabled && process.platform === 'win32'
      ? createSlotControl(cfg, stacks, options.slotSampler ?? sampleComputer)
      : undefined;
  if (slots) {
    const control = slots;
    const view = async (): Promise<SlotsView> => {
      const { plan, state } = await control.tick();
      return slotsView(plan, state, Date.now());
    };
    web.serveLive('/slots', async () => ({ type: 'text/html; charset=utf-8', body: slotsPage(await view(), true) }));
    web.serveLive('/slots.json', async () => ({ type: 'application/json; charset=utf-8', body: JSON.stringify(await view()) }));
  }
  setCurrentSlots(slots ?? null);
  slots?.start();

  const deps: SharedDeps = {
    cfg,
    armaPathSource,
    selfModSource,
    rptDir: main.rptDir,
    rptSources: main.rptSources,
    gateway: main.gateway,
    telemetry: main.telemetry,
    exec: main.exec,
    launcher: main.launcher,
    mpLauncher: main.mpLauncher,
    playOrchestrator: main.playOrchestrator,
    missionMarker: main.missionMarker,
    web,
    serverStartMs,
    sessions,
    operationCoordinator: main.operationCoordinator,
    procs: main.procs,
    stack: main.ctx,
    stacks,
    ...(slots ? { slots } : {}),
  };

  const batches = new BatchManager(deps);
  deps.batches = batches;
  const recordings = new Recordings();
  deps.recordings = recordings;
  void batches.resume().catch((error: Error) => log.warn(`[batch] 남은 묶음을 잇지 못했다: ${error.message}`));

  let stopped = false;
  return {
    deps,
    sessions,
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      for (const session of sessions.values()) {
        if (!session.abortController.signal.aborted) {
          session.abortController.abort(new Error('Arma-MCP runtime stopped'));
        }
        sessions.remove(session.id);
      }
      await batches.stop();
      await recordings.stopAll();
      slots?.stop();
      setCurrentSlots(null);
      await tiler?.stop();
      await stacks.stopAll();
      await main.stop();
      await web.stop();
    },
  };
}
