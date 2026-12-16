// mission.ts — arma_mission_info 툴 등록.

import { z } from 'zod';
import { type Deps, type ToolHost, jsonContent } from '../deps.js';
import { STACK_INPUT, onStack } from '../stackDeps.js';
import { withAbortSignals } from '../abort.js';

export function registerMissionTool(server: ToolHost, shared: Deps): void {
  server.registerTool(
    'arma_mission_info',
    {
      title: 'Arma 미션 정보',
      description:
        '진행 중 미션 정보(world, mission, briefing, editor, players, time, fps, fpsMin, scripts, paused, focused)를 반환한다. ' +
        '기본은 서버가 캐시한 최근 텔레메트리(즉답, 프레임 프리즈에도 강건). ' +
        'fresh=true 면 게임에 즉시 갱신을 요청해 라운드트립 후 반환. 미접속 시 lastKnown 반환.',
      inputSchema: {
        stack: STACK_INPUT,
        fresh: z
          .boolean()
          .optional()
          .describe('true 면 telemetryRequest 를 보내 최신값을 받아온 뒤 반환.'),
      },
    },
    onStack(shared, {}, async (deps, args, extra) => {
      if (args.fresh && deps.gateway.isConnected()) {
        await withAbortSignals([deps.session.abortController.signal, extra?.signal], async (signal) => {
          if (!signal.aborted && deps.telemetry.requestTelemetry(deps.gateway)) {
            await deps.telemetry.waitForTelemetry(1200, signal);
          }
        });
      }
      const snap = deps.telemetry.current();
      if (!deps.gateway.isConnected()) {
        const last = deps.telemetry.lastKnownSnapshot();
        return jsonContent({
          connected: false,
          lastKnown: last,
          disconnectedAtMs: deps.telemetry.disconnectedAtMs(),
        });
      }
      return jsonContent({
        connected: true,
        world: snap.world,
        mission: snap.mission,
        briefing: snap.briefing,
        dedicated: snap.dedicated,
        multiplayer: snap.multiplayer,
        cba: deps.telemetry.cba(),
        ace: deps.telemetry.ace(),
        aceVersion: deps.telemetry.aceVersion() || null,
        aceComponents: deps.telemetry.aceComponents(),
        tacmap: deps.telemetry.tacmap(),
        tacmapZeusTool: deps.telemetry.tacmapZeusTool(),
        // Eden 에디터 브리지면 true. 에디터에는 플레이어가 없고 missionTime 이 흐르지 않는다.
        editor: snap.editor ?? null,
        missionTime: snap.missionTime,
        date: snap.date,
        fps: snap.fps,
        fpsMin: snap.fpsMin,
        scripts: snap.scripts,
        // 창이 있는 쪽(SP, 플레이어가 연 서버)만 보낸다. 데디 서버는 null.
        paused: snap.paused,
        focused: snap.focused,
        players: snap.players,
        playerCount: snap.playerCount,
        cacheAgeMs: deps.telemetry.cacheAgeMs(),
      });
    }),
  );
}
