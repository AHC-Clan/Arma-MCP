// crash.ts: arma_crash 툴 등록. 크래시한 게임의 덤프와 RPT 를 푼 결과를 보인다.

import { existsSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { analyzeCrash, rptBeside, type CrashAnalysis } from '../../crash/crashAnalysis.js';
import { crashInfo, crashReports, latestCrash, settledCrash } from '../../crash/crashState.js';
import { type Deps, type ToolHost, jsonContent } from '../deps.js';
import { STACK_INPUT, onStack } from '../stackDeps.js';

const RECENT = 10;

/** 결과에 싣는 모양. full 이 아니면 레지스터와, 모드가 아닌 모듈의 경로를 뺀다. */
function shown(a: CrashAnalysis, full: boolean): Record<string, unknown> {
  if (full || !a.dump) return { ...a };
  const { registers: _registers, modules, ...dump } = a.dump;
  return {
    ...a,
    dump: {
      ...dump,
      modModules: modules.filter((m) => m.kind === 'mod').map(({ name, path: file, version }) => ({ name, path: file, ...(version ? { version } : {}) })),
      otherModules: modules.filter((m) => m.kind !== 'mod').map((m) => m.name),
    },
  };
}

function recent(): Record<string, unknown>[] {
  return (crashReports()?.list() ?? [])
    .slice(-RECENT)
    .reverse()
    .map((c) => ({ id: c.id, stack: c.stack, label: c.label, crashedAt: new Date(c.crashedAt).toISOString(), summary: c.summary ?? null }));
}

export interface CrashToolArgs {
  stack?: string;
  id?: string;
  mdmp?: string;
  full?: boolean;
}

export async function runCrash(stack: string, args: CrashToolArgs): Promise<Record<string, unknown>> {
  if (args.id !== undefined && args.mdmp !== undefined) return { ok: false, error: 'id 와 mdmp 는 하나만 준다' };
  if (args.mdmp !== undefined) {
    if (!path.isAbsolute(args.mdmp) || !/\.mdmp$/i.test(args.mdmp)) return { ok: false, error: 'mdmp 는 .mdmp 파일의 절대 경로다' };
    if (!existsSync(args.mdmp)) return { ok: false, error: `덤프 파일이 없다: ${args.mdmp}` };
    const rpt = await rptBeside(args.mdmp);
    const analysis = await analyzeCrash({ mdmp: args.mdmp, ...(rpt ? { rpt } : {}) });
    return { ok: analysis.dump !== null, ...(analysis.dump ? {} : { error: analysis.problems.join('. ') }), ...shown(analysis, args.full === true) };
  }
  const reports = crashReports();
  if (!reports) {
    return { ok: false, error: '창 헬퍼가 돌지 않아 크래시를 기록하지 않는다. mdmp 에 덤프 경로를 주면 그 파일을 푼다' };
  }
  const id = args.id ?? latestCrash(stack)?.id;
  if (id === undefined) return { ok: true, crash: null, note: `스택 ${stack} 에서 본 크래시가 없다`, recent: recent() };
  await settledCrash(id, 10_000);
  const found = reports.get(id);
  if (!found) return { ok: false, error: `모르는 크래시 id: ${id}`, recent: recent() };
  const { crash, analysis } = found;
  // 게임이 쓴 파일은 다음 실행이나 정리 스크립트가 지울 수 있다. 푼 결과는 데몬이 따로 남긴다.
  const gone = [crash.mdmp, crash.rpt].filter((f): f is string => f !== undefined && !existsSync(f));
  return {
    ok: true,
    crash: crashInfo(crash),
    ...(analysis ? shown(analysis, args.full === true) : { problems: ['덤프와 RPT 를 풀지 못했다'] }),
    ...(gone.length > 0 ? { deletedFiles: gone } : {}),
    ...(args.id === undefined ? { recent: recent() } : {}),
  };
}

export function registerCrashTool(server: ToolHost, shared: Deps): void {
  server.registerTool(
    'arma_crash',
    {
      title: '게임 크래시 보기',
      description:
        '크래시한 시험 게임의 덤프와 RPT 를 푼 결과를 본다. 예외와 멈춘 모듈, 호출 스택, 불러온 모드 DLL, ' +
        '엔진이 적은 치명 오류, 크래시 전 마지막 exec 와 SQF 오류, RPT 마지막 줄을 돌려준다. ' +
        '인자가 없으면 그 스택의 마지막 크래시다. 결과에 gameCrash 가 붙었거나 게임 연결이 갑자기 끊겼을 때 부른다. ' +
        '게임이 쓴 파일이 지워져도 푼 결과는 남아 있다.',
      inputSchema: {
        stack: STACK_INPUT,
        id: z.string().optional().describe('크래시 id. gameCrash.id, arma_status 의 gameCrashes, 이 도구의 recent 에 있다.'),
        mdmp: z.string().optional().describe('기록에 없는 덤프를 풀 때 그 .mdmp 파일의 절대 경로. 옆에 놓인 RPT 도 읽는다.'),
        full: z.boolean().optional().describe('true 면 레지스터와 모든 모듈의 경로까지 싣는다.'),
      },
      annotations: { readOnlyHint: true },
    },
    onStack(shared, { passive: true }, async (deps, args: CrashToolArgs) => jsonContent(await runCrash(deps.stack?.id ?? 'default', args))),
  );
}
