// clientExec.ts: 화면이 있는 클라 하나에서 SQF 를 돌린다. 싱글과 멀티의 길을 여기서 가른다.

import type { ExecRequestContext } from '../exec/execManager.js';
import { parseSqfValue, type SqfValue } from '../zeus/sqfValue.js';
import type { Deps } from './deps.js';
import { makeSessionExecContext } from './execContext.js';

export type ClientExecResult = { ok: true; value: SqfValue } | { ok: false; error: string };

/** 결과는 500자에서 잘린다. 짧은 배열이나 값으로 끝나는 코드만 준다. */
export async function execOnClient(
  deps: Deps,
  index: number,
  code: string,
  opts: { label: string; signal?: AbortSignal; timeoutMs?: number },
): Promise<ClientExecResult> {
  const mp = (await deps.procs?.list())?.some((p) => p.role === 'server') ?? false;
  const target = deps.stack?.clientName(index);
  const route = mp && target ? { mode: 'client' as const, target } : { mode: 'server' as const };
  const context: ExecRequestContext = makeSessionExecContext(deps, undefined, opts.signal);
  const res = await deps.exec.run({ code, ...route, timeoutMs: opts.timeoutMs ?? 8000, label: opts.label, checkRpt: false, context });
  const got = res.results[0];
  if (!res.ok || !got || got.parsed.kind !== 'value') return { ok: false, error: res.error ?? got?.result ?? '게임이 답하지 않았다' };
  try {
    return { ok: true, value: parseSqfValue(got.parsed.value ?? '') };
  } catch {
    return { ok: false, error: `답을 읽지 못했다: ${got.result}` };
  }
}
