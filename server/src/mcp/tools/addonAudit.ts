import { inputShape, runAudit, type AuditOptions } from '../../assets/audit.js';
import { type Deps, type ToolHost, jsonContent } from '../deps.js';
import { withAbortSignals } from '../abort.js';

export function registerAddonAuditTool(server: ToolHost, shared: Deps): void {
  server.registerTool(
    'arma_addon_audit',
    {
      title: '애드온 파일과 텍스처 메모리 분석',
      description:
        '게임을 켜지 않고 PBO 또는 소스 폴더를 읽는다. 전체 크기, P3D와 텍스처 수, 해상도와 예상 메모리 순위, ' +
        '긴 변을 줄일 때의 예상 절감량을 반환한다. HTML, JSON, CSV에 파일별 밉맵, 중복과 참조를 남긴다. 실제 VRAM 측정값과 구분한다. 원본은 변경하지 않는다.',
      inputSchema: inputShape,
    },
    async (args: AuditOptions, extra: { signal?: AbortSignal }) =>
      withAbortSignals([shared.session.abortController.signal, extra?.signal], async (signal) => {
        try {
          return jsonContent(await runAudit(args, signal));
        } catch (error) {
          return jsonContent({ ok: false, error: (error as Error).message });
        }
      }),
  );
}
