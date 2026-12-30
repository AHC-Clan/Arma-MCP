// recompile.ts — arma_recompile 툴 등록.
//
// 게임을 다시 켜지 않고 고친 SQF 함수 파일을 실행 중인 미션에 바꿔 끼운다. 순서와 이유는
// recompile/recompile.ts 에 있다.

import path from 'node:path';
import { z } from 'zod';
import { resolveServerExePath } from '../../config.js';
import { runRecompile } from '../../recompile/recompile.js';
import { MAX_FUNCTION_FILES } from '../../recompile/sources.js';
import { withAbortSignals } from '../abort.js';
import { type Deps, type ToolHost, jsonContent } from '../deps.js';
import { makeSessionExecContext } from '../execContext.js';
import { STACK_INPUT, onStack } from '../stackDeps.js';

export function registerRecompileTool(server: ToolHost, shared: Deps): void {
  server.registerTool(
    'arma_recompile',
    {
      title: '게임을 끄지 않고 SQF 함수 바꿔 끼우기',
      description:
        '게임을 다시 켜지 않고 고친 SQF 함수 파일을 실행 중인 미션에 바꿔 끼운다. CfgFunctions 함수(애드온 함수 포함)를 바꾼다. ' +
        '미션이 description.ext 에 allowFunctionsRecompile = 1; 을 두고 시작해야 한다. 데몬이 띄우는 시험 미션은 늘 둔다. ' +
        '함수 이름은 $PBOPREFIX$ 나 HEMTT .hemtt/project.toml 로 구한 게임 안 경로로 찾고, 못 찾으면 functions 로 준다. ' +
        '상대 #include 는 함께 복사하고, \\ 로 시작하는 include 는 로드된 PBO 에서 읽는다. ' +
        '하나라도 컴파일 오류가 나면 아무것도 바꾸지 않고 RPT 오류를 파일과 줄 번호로 돌려준다. ' +
        'MP 는 서버가 컴파일해 모든 기계에 보내고 기계마다 같은 코드인지 확인한다. ' +
        'config.cpp, 문자열표, 그림과 CBA PREP 함수(final)는 바꾸지 못한다. preInit, postInit 은 다시 돌지 않는다.',
      inputSchema: {
        stack: STACK_INPUT,
        files: z
          .array(z.string())
          .min(1)
          .max(MAX_FUNCTION_FILES)
          .describe('이 PC 의 SQF 함수 파일 절대 경로. 폴더를 주면 바로 아래의 fn_*.sqf 를 모두 쓴다.'),
        functions: z
          .array(z.string())
          .max(MAX_FUNCTION_FILES)
          .optional()
          .describe(
            'files 와 같은 순서의 함수 변수 이름(예: TAG_fnc_name). 경로로 못 찾는 함수나 새 함수에 준다. ' +
              '주면 files 에 폴더를 넣지 않는다.',
          ),
        timeoutMs: z
          .number()
          .int()
          .min(500)
          .max(60000)
          .optional()
          .describe('게임 안 실행 한 번의 결과 대기(ms, 기본 5000). 파일마다 한 번 돈다.'),
      },
    },
    onStack(shared, {}, async (deps, args, extra) =>
      withAbortSignals([deps.session.abortController.signal, extra?.signal], async (signal) => {
        if (!deps.gateway.isConnected()) return jsonContent({ ok: false, error: 'game not connected' });
        if (deps.telemetry.editor() === true) {
          return jsonContent({
            ok: false,
            error: 'Eden 에디터에서는 미션이 돌지 않는다. 미리보기나 arma_play 로 미션을 띄운 뒤 부른다',
          });
        }
        // 켠 채 고치는 중이다. 이 뒤로 한동안은 노는 게임으로 보지 않는다.
        deps.slots?.noteEditing(deps.stack?.id ?? 'default');
        const serverExe = resolveServerExePath(deps.cfg);
        const result = await runRecompile(
          { files: args.files, functions: args.functions, timeoutMs: args.timeoutMs },
          {
            cfg: deps.cfg,
            run: (opts) => deps.exec.run(opts),
            context: () => makeSessionExecContext(deps, undefined, signal),
            // 호출이 취소돼도 게임 안 임시 변수는 비운다.
            cleanupContext: () => makeSessionExecContext(deps, undefined, new AbortController().signal),
            serverDir: serverExe ? path.dirname(serverExe) : '',
          },
        );
        return jsonContent(result);
      })),
  );
}
