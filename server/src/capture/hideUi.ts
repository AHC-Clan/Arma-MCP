// hideUi.ts: 찍는 동안 화면의 UI 를 모두 끄고 되돌린다.
//
// 모드는 끈 것을 프레임마다 다시 켜기도 한다. 그래서 프레임마다 끄고, 끈 것을 적어 두었다가 그것만 다시 켠다.
// 창을 닫거나 층을 지우지 않는다. 지우면 그 모드는 창이 살아 있다고 믿은 채 남는다.
// cutRsc 로 띄운 창은 엔진의 목록에 없고 모드가 uiNamespace 변수에 넣어 둔다. 층이 바뀔 때만 그 변수들을 훑는다.
// 힌트와 cutText, titleText 의 글은 엔진이 그려서 숨길 컨트롤이 없다. 이것만 지우고, 되돌리지 않는다.
// 캡처와 녹화가 겹쳐도 되게 끈 쪽의 이름을 적고, 마지막 하나가 풀 때 되돌린다. 데몬이 죽어도 정한 시간이 지나면 되돌린다.

import { z } from 'zod';
import type { Deps } from '../mcp/deps.js';
import { execOnClient } from '../mcp/clientExec.js';
import { sqfString } from '../mcp/sqfLiteral.js';

export const HIDE_UI_INPUT = z
  .union([
    z.boolean(),
    z.object({
      keep: z
        .array(z.union([z.number().int(), z.string().min(1)]))
        .max(20)
        .describe('남길 창. 숫자는 IDD, 글은 그 창이 든 uiNamespace 변수 이름이다.'),
    }),
  ])
  .optional()
  .describe(
    '찍는 동안 게임과 모드의 HUD, 대화창, 알림, 채팅을 모두 끄고 끝나면 되돌린다. 열린 지도와 메뉴도 꺼진다. 힌트와 cutText 글은 지워져 돌아오지 않는다. 남길 창은 keep 에 준다. 미션 안에서만 된다.',
  );

export type HideUi = boolean | { keep: (number | string)[] };

/** 화면이 바뀐 뒤 찍게 기다리는 시간. */
export const HIDE_UI_SETTLE_MS = 250;

const RESTORE = `
  if (!isNil "ahc_mcp_ui") then {
    { removeMissionEventHandler _x } forEach (ahc_mcp_ui get "eh");
    { if (!isNull _x) then { _x ctrlShow true } } forEach (ahc_mcp_ui get "hidden");
    showHUD (ahc_mcp_ui get "hud");
    showChat (ahc_mcp_ui get "chat");
    ahc_mcp_ui = nil;
  };`;

export function hideUiSqf(owner: string, hide: HideUi, seconds: number): string {
  const keep = typeof hide === 'object' ? hide.keep : [];
  const idds = keep.filter((k): k is number => typeof k === 'number');
  const names = keep.filter((k): k is string => typeof k === 'string');
  return `
ahc_mcp_uiRestore = {${RESTORE}
};
private _until = diag_tickTime + ${Math.ceil(seconds)};
if (isNil "ahc_mcp_ui") then {
  ahc_mcp_ui = createHashMapFromArray [["by", []], ["until", 0], ["hidden", []], ["hud", shownHUD], ["chat", shownChat], ["known", []], ["fx", -1], ["idd", []], ["var", []], ["eh", []]];
  ahc_mcp_uiTick = {
    if (isNil "ahc_mcp_ui") exitWith {};
    if (diag_tickTime > (ahc_mcp_ui get "until")) exitWith { call ahc_mcp_uiRestore };
    showHUD [false, false, false, false, false, false, false, false, false, false, false];
    showChat false;
    hintSilent "";
    { if (((activeTitleEffectParams _x) param [0, ""]) == "TXT") then { if (_x < 0) then { titleText ["", "PLAIN"] } else { _x cutText ["", "PLAIN"] } } } forEach allActiveTitleEffects;
    private _fx = [allActiveTitleEffects, allCutLayers];
    if (_fx isNotEqualTo (ahc_mcp_ui get "fx")) then {
      private _known = [];
      { private _v = uiNamespace getVariable _x; if (!isNil "_v" && { _v isEqualType displayNull } && { !isNull _v }) then { _known pushBackUnique _v } } forEach allVariables uiNamespace;
      ahc_mcp_ui set ["known", _known];
      ahc_mcp_ui set ["fx", _fx];
    };
    private _hidden = ahc_mcp_ui get "hidden";
    private _idd = ahc_mcp_ui get "idd";
    private _keep = (ahc_mcp_ui get "var") apply { uiNamespace getVariable [_x, displayNull] };
    private _all = allDisplays + (uiNamespace getVariable ["IGUI_displays", []]) + (uiNamespace getVariable ["GUI_displays", []]) + (ahc_mcp_ui get "known");
    {
      if (!isNull _x && { !(_x in _keep) } && { !(ctrlIDD _x in _idd) }) then {
        { if (ctrlShown _x) then { _x ctrlShow false; _hidden pushBackUnique _x } } forEach allControls _x;
      };
    } forEach (_all arrayIntersect _all);
  };
  ahc_mcp_ui set ["eh", ["EachFrame", "Draw3D"] apply { [_x, addMissionEventHandler [_x, { call ahc_mcp_uiTick }]] }];
};
(ahc_mcp_ui get "by") pushBackUnique ${sqfString(owner)};
{ (ahc_mcp_ui get "idd") pushBackUnique _x } forEach [${idds.join(',')}];
{ (ahc_mcp_ui get "var") pushBackUnique _x } forEach [${names.map(sqfString).join(',')}];
ahc_mcp_ui set ["until", (ahc_mcp_ui get "until") max _until];
call ahc_mcp_uiTick;
count (ahc_mcp_ui get "hidden")`;
}

export function showUiSqf(owner: string): string {
  return `
if (isNil "ahc_mcp_ui") exitWith { 0 };
private _by = ahc_mcp_ui get "by";
_by deleteAt (_by find ${sqfString(owner)});
if (_by isEqualTo []) then { call ahc_mcp_uiRestore };
count _by`;
}

/** 끄지 못하면 이유를 돌려준다. */
export async function hideUi(deps: Deps, client: number, owner: string, hide: HideUi, seconds: number, signal?: AbortSignal): Promise<string | null> {
  if (!deps.gateway.isConnected()) return '게임이 연결되지 않아 UI 를 끄지 못한다. 미션에 들어간 뒤에 부른다';
  const res = await execOnClient(deps, client, hideUiSqf(owner, hide, seconds), { label: 'hide_ui', signal });
  return res.ok ? null : `UI 를 끄지 못했다: ${res.error}`;
}

/** 되돌리는 말은 취소된 호출에서도 보낸다. */
export async function showUi(deps: Deps, client: number, owner: string): Promise<string | null> {
  if (!deps.gateway.isConnected()) return null;
  const res = await execOnClient(deps, client, showUiSqf(owner), { label: 'hide_ui', signal: new AbortController().signal });
  return res.ok ? null : `UI 를 되돌리지 못했다: ${res.error}`;
}
