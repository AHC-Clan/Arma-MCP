# Arma-MCP 검증 절차

## 게임 없이 (자동)

### TS 서버
```powershell
cd server
npm install
npx tsx --test test/*.test.ts     # 유닛: daemon/session/auth/relay/selfupdate + 기존 런처/RPT/exec/gateway/web
npx tsx test/mcp_smoke.ts         # E2E: standalone 서버 + fake_dll 접속, 툴 호출 검증
```

`selfupdate.test.ts` 는 세션 시작 자동 업데이트를 네트워크 없이 검증한다: 순수 판정 함수(쿨다운·원격
게이트·설치 판정·1회성 알림·URL 불일치 안내)와 host adapter 판별(Claude/Codex 캐시 경로, 경로 경계,
Codex `config.toml` 파싱), 그리고 io 를 주입해 **실제로 실행될 호스트 CLI argv 시퀀스**를 그대로
검증한다 — 원격 무변동 시 CLI 0회, 버전 미변동 시 갱신만 1회, 버전 상승 시 갱신+설치 2회,
스냅샷 선행 시 git 0회. 마지막 두 케이스는 실제 프로세스를 띄워 `selfupdate hook` 의 stdout 계약
(알릴 것이 없으면 0바이트, 있으면 정확히 한 줄 JSON, 어느 쪽이든 exit 0)을 확인한다.
상태 폴더는 `ARMA_MCP_TOKEN_FILE` 로 임시 경로에 격리된다.

자동 업데이트를 손으로 확인하려면(쿨다운 무시, **실제로 설치까지 수행할 수 있다**):

```powershell
$p = "$env:USERPROFILE\.claude\plugins\cache\ahc\arma-mcp\<버전>"
node "$p\server\bundle\index.mjs" selfupdate check --root "$p" --cli claude --json
```
`mcp_smoke.ts` 는 실제 MCP 서버를 `standalone` stdio 모드로 스폰하고, `fake_dll.ts`(모의 DLL 클라이언트)를
파이프에 접속시켜 다음을 검증한다: 툴 23개 등록 → 미접속 status → 접속 후 status →
mission_info(Altis) → TacMap 감지(`tacmap`/`tacmapZeusTool` + 유도 힌트) → `arma_tacmap_subtitle`/`arma_tacmap_mark`
ack 해석 → exec `1+1`=`SCALAR: 2` → 주석 제거 → nil 처리 → 단절 후 exec 실패.
`arma_capture` 는 데디 서버 미실행 시 우아한 실패(`ok:false`)를 조건부로 확인한다.
`fake_dll.ts --no-tacmap` 으로 TacMap 부재 경로를 수동 탐색할 수 있다.

스모크는 이어서 이름 있는 스택 b 를 dryRun 실행으로 만들고, 그 파이프에 태그 B 인 fake_dll 을 붙여
mission_info 와 exec 가 스택마다 제 게임에서 답하는지, 스택 b 가 끊겨도 default 가 도는지 본다.

daemon 통합 테스트는 임시 loopback 포트와 token을 사용해 두 stdio relay와 한 직접 HTTP 클라이언트를
동시에 연결한다. 한 세션의 DELETE/stdio 종료가 다른 세션과 공유 game gateway를 닫지 않는지,
잘못된 bearer·Host·Origin·과대 본문·세션 ID와 idle/max-session 제한을 거부하는지 확인한다.

수동 탐색:
```powershell
npm run fake        # fake_dll 을 파이프에 붙여 두고
npm run inspect     # @modelcontextprotocol/inspector 로 툴 직접 호출
```
`fake_dll.ts` 플래그: `--tcp <host> <port>`, `--machines server,Alice`(all 모드 다중 결과),
`--no-telemetry`, `--reconnect`(미션 재시작 시뮬).

### MCP 호출 지연 측정

저장소 루트에서 번들을 만든 뒤 다음 명령을 실행한다. 별도 파이프와 임시 설정에서 모의 DLL 이 즉답한다.
실제 게임 프레임이나 SQF 실행 시간은 측정에 포함되지 않는다.

```powershell
cmd /c npm --prefix server run bench -- --server bundle/index.mjs --relay --observe --stacks 10 --cold 5 --n 120
```

- `--relay` 는 임시 포트와 토큰으로 데몬을 띄워 stdio 릴레이를 거친다. 생략하면 standalone 으로 측정한다.
- `--observe` 는 Windows 창 헬퍼의 관찰을 켠다. 모든 스택을 창 조작 대상에서 제외한다. 생략하면 헬퍼를 끈다.
- `--stacks` 는 default 를 포함한 스택 수다. 프로필 100개와 사용자·에이전트 폴더에 RPT 를 20개씩 만든다.
- `--cold 5` 는 첫 상태 조회와 3.1초 간격의 후속 네 번을 구분한다. 첫 호출에는 필요에 따라 C# 헬퍼 컴파일 비용도 든다.
  이후 각 도구를 `--n` 회 연속 측정한다. `x8 concurrent` 는 여덟 호출이 모두 끝날 때까지 걸린 시간이다.
- 이전 번들도 `--server` 로 지정할 수 있다. `--json` 으로 결과를 저장하고 같은 PC와 실행 조건에서 순서를 바꿔 비교한다.

### C++ 확장
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File build\test-cpp.ps1
```
- 유닛: `test_utf8` / `test_safearray`(주입 방어) / `test_json` / `test_queue`(90/frame 백프레셔) / `test_wrapbody`(봉투 + 인바운드 라우팅)
- **loopback**: 실제 named pipe 로 C++ Bridge(DLL 클라이언트) ↔ Node peer(서버) 상호운용 —
  hello/sessionInfo/execResult 프레임 봉투 검증 + 인바운드 exec 라우팅.

CMake 로도 유닛 테스트 가능:
```powershell
cd extension; cmake -B build -A x64; cmake --build build; ctest --test-dir build
```

## 실게임 E2E

전제: `build\build-all.ps1` 로 만든 모드를 `arma.selfModPath` 에 지정,
`arma-mcp.config.json` 작성, 서버 컴퓨터에서 `node server\bundle\index.mjs daemon` 실행,
MCP relay가 클라이언트(Claude/Codex)에 등록됨.

```
1. arma_launch { mission: "<VR 미션>", killRunning: true }
2. arma_rpt_wait { file: "next", pattern: "\\[ArmaMCP\\].*server bridge" }
3. arma_status                                   # dllConnected: true
4. arma_exec { code: "1 + 1" }                   # results[0].result == "SCALAR: 2"
5. arma_exec { code: "_undef + 1" }              # parsed.kind=nil, rptErrors 에 "Error in expression"
6. arma_exec { code: "1+1 // 주석" }             # sanitized:true, 여전히 SCALAR: 2
7. arma_mission_info                             # world/mission/players
8. arma_exec { code: "systemChat \"hi\"", mode: "all" }   # 리슨 호스트에서 다중 결과
9. arma_kill
```

### arma_capture (게임 화면 캡처)

exec 와 무관한 독립 경로라 브리지 접속 없이도 동작 — 실게임 어느 상태에서든 검증 가능.

```
1. arma_launch { worldEmpty: true }              # 또는 임의 미션
2. (메인메뉴/로딩 중) arma_capture               # exec 불가 상태에서도 이미지 반환 확인 — 이 도구의 존재 이유
3. (미션 진입 후) arma_capture                   # 게임 창 캡처, method=printwindow 확인
4. arma_capture { scope: "screen" }              # 주 모니터 전체
5. arma_capture { delayMs: 500, format: "png" }  # 대기 + png
6. (게임 창 최소화 후) arma_capture              # stage=minimized 로 실패해야 정상
7. arma_kill
```

체크포인트:
- 최초 호출은 C# 헬퍼를 `csc.exe` 로 컴파일하므로 느리다(~수백 ms). 이후 `~/.arma-mcp/bin/` 캐시로 즉답.
- 비디오 설정이 창모드/테두리없는 → `method:printwindow`, 독점 전체화면 → 검정 감지 후 `method:screen` + `note`.
- 캡처 파일은 `~/.arma-mcp/captures/`, `capture.keepMax`(기본 100) 초과분 자동 정리.
- AMSI: PowerShell 이 아니라 컴파일된 exe 라 Defender 스크린 그래버 오탐(ScriptContainedMaliciousContent)을 피한다.

체크포인트:
- DLL 접속 = `[ArmaMCP] server bridge starting on <world>` 이후 `hello`/`sessionInfo` 수신.
- exec 감사 로그: RPT 에 `[ArmaMCP] [EXEC] mode=... reqId=... code=...` 와 `[EXEC] result <- ...`.
- 텔레메트리: 접속 상태에서 5s 주기로 `arma_mission_info` 의 `cacheAgeMs` 가 갱신됨.
- 서버 재시작 후에도 DLL 이 백오프 재접속하는지(게임 켠 채 MCP 서버만 재시작) 확인.

## 실게임 E2E — 멀티플레이 (`arma_launch_mp`)

전제는 위와 동일 + `arma.exePath` 옆에 `arma3server_x64.exe` 존재(또는 `arma.serverExePath` 설정).

```
1. arma_launch_mp { mission: "<미션 경로>", dryRun: true }   # 서버/클라 인자·server.cfg·배치 계획 확인
2. arma_scaffold_mission { launch: false }                   # 테스트 미션 생성만
3. arma_launch_mp { mission: "<missionPath>", killRunning: true }
   # → 미션 MPMissions 배치 → server.cfg 생성 → 서버 spawn → 부팅 감지 → 클라 spawn
4. 반환 확인: server.ready=true. 로비 대기라 서버 브리지가 없어 lobby 는 없고 nextSteps 가 판정하지 않았다고 적는다
5. (사람) 로비에서 슬롯 선택 → 미션 시작
6. arma_status                                   # dllConnected: true (서버 브리지), dedicated
7. arma_exec { code: "count allPlayers" }        # 서버 컨텍스트로 실행
8. arma_rpt_read { source: "server" }            # 데디 서버 RPT tail
9. arma_kill { target: "all" }                   # 클라+서버 정리
```

autoInit 실행은 서버가 역할을 배정한다. 사람 손 없이 인게임까지 가는지 본다.

| # | 단계 | 기대 |
|---|---|---|
| 1 | `arma_launch_mp { stack:"<id>", mission:"<미션 경로>", autoInit:true, clients:2, killRunning:true }` | `ok:true`, `autoSlot.entries` 가 `[]` 다. 생성된 `server.cfg` 에 `skipLobby = 1;` 이 있다. `nextSteps` 가 서버 배정을 적는다 |
| 2 | `arma_status { stack:"<id>", waitFor:"dedicated" }` 뒤 `arma_exec { stack:"<id>", mode:"server", code:"count allPlayers" }` | 사람이 슬롯을 고르지 않았는데 `2` 다. 서버 RPT 에 클라마다 `[ArmaMCP] autoSelectRole|pick=-1|match=none` 줄이 있다 |
| 3 | `arma_launch_mp { ..., autoInit:true, roles:["<역할 설명>"] }` | 클라 1 의 `roleDescription` 이 지정 역할이다. 훅 줄이 `match=desc` 다 |
| 4 | `arma_launch_mp { ..., autoInit:true, autoSlot:false }` | `server.cfg` 에 `skipLobby` 가 없고 클라가 로비에 선다 |
| 5 | `arma_launch_server { mission:"<미션 경로>" }` 뒤 클라 하나를 `-connect` 로 붙인다 | 로비 없이 서버 기본 배정으로 들어간다 |

2026-10-24 결과(저장소 번들 0.5.7, 격리 데몬, 이름 있는 스택, 2슬롯 즉석 VR 미션, 브리지 0.5.5):

- 1, 2: 클라 둘이 접속 9초 안에 `mcp_slot_0`, `mcp_slot_1` 로 들어갔고 `getUserInfo` 상태가 둘 다 10 이었다.
- 3: `roles:["mcp_slot_1", null]` 로 클라 1 이 `match=var` 로 `mcp_slot_1`, 클라 2 가 기본 배정으로 `mcp_slot_0` 에 들어갔다.
- 4, 5 는 아직 안 돌렸다.

체크포인트:
- 서버 부팅 = 서버 RPT(`arma_rpt_wait { source: "server", ... }`)에 `Initializing Steam server - Game Port`,
  `Connected to Steam servers` 중 하나. LAN 모드(`loopback = true;`) 서버는 Steam 초기화를 건너뛰어 둘 다 없고 서버 브리지로 판정한다.
- 클라 접속 = 서버 텔레메트리의 `clients` 나 `players` 에 클라 이름이 보이는 것. `autoInit` 서버에서만 본다.
  `Host identity created`, `Player <name> connecting.`, `Player <name> connected` 는 서버 콘솔에만 찍히고 RPT 에는 없다(엔진 분석).
  로비 대기에서 사람 눈으로 확인하려면 서버 콘솔 창을 본다.
- 스캐폴드 미션 유닛이 데디 로비에서 선택 가능한 슬롯으로 보이는지 — 안 보이면 scaffold 의
  mission.sqm 에 `isPlayable=1` 병기 필요(후속 수정).
- 로비 대기 상태에선 브리지 미접속(`dllConnected:false`)이 정상 — 미션 시작 후 접속된다.

## 실게임 E2E — 클라이언트 없는 전용 서버와 다중 세션

서버 컴퓨터에는 Arma 클라이언트를 실행하지 않는다. Claude와 Codex를 동시에 연결하고 필요하면
원격 관리 PC에서는 `ssh -N -L 5303:127.0.0.1:5303 user@arma-server` 터널을 연다.

```
1. arma_launch_server { mission: "<미션 경로>", dryRun: true }
2. arma_launch_server { mission: "<미션 경로>", killRunning: true }
3. 반환: server.ready=true, missionStarted=true, bridgeReady=true
4. arma_status { waitFor: "dedicated", timeoutMs: 120000 }
5. dedicated=true, playerCount=0, rawConnected=true, bridgeReady=true 확인
6. Claude: arma_exec { code: "1 + 1", mode: "server" }
7. Codex:  arma_exec { code: "2 + 2", mode: "server" }       # 병렬 실행
8. 각 세션 결과가 SCALAR: 2 / SCALAR: 4로 올바르게 귀속되는지 확인
9. 한 MCP 세션 종료 후 다른 세션의 status/exec와 DLL 연결이 유지되는지 확인
10. daemon 재시작 후 실행 중 전용 서버 애드온이 백오프로 재접속하는지 확인
```

외부 attach도 검증한다: daemon 없이 전용 서버를 먼저 실행하고 미션을 시작한 다음 daemon을 켜서
`arma_status { waitFor:"dedicated" }`가 새 연결과 서버 profiles RPT를 선택하는지 확인한다.

체크포인트:
- `arma3_x64.exe` 프로세스가 없어야 한다.
- 이전 연결 generation이나 이전 RPT를 새 실행 성공으로 오인하지 않아야 한다.
- 준비 timeout 시 `arma3server_x64.exe`는 유지되고 진단 정보가 반환되어야 한다.
- `mode:"all"`은 플레이어 0명일 때 서버 결과 하나로 완료하고, `mode:"client"`는 명확히 실패해야 한다.
- `arma_rpt_read { source:"auto" }`의 `resolvedSource`가 `server`여야 한다.

## 실게임 E2E — AHC_TacticalMap 연동 (`arma_tacmap_*`)

전제: 서버에 `@AHC_TacticalMap`(+선택 `@AHC_ZeusTool`)과 `@arma_mcp` 가 함께 로드되고 TacMap 웹서버(8088)가 기동 중.
계약 배경은 `docs/tacmap.md`.

```
 1. arma_status                                   # tacmap:true, hints 에 arma_tacmap_* 유도문
 2. arma_tacmap_subtitle { "text":"무전 테스트", "speaker":"지휘부", "color":"hq" }
 3. arma_tacmap_subtitle { "text":"블루포만", "audience":"side", "side":"WEST" }
 4. arma_tacmap_open {}                           # url/source 확인 후 전 클라 브라우저에 전술지도
 5. arma_tacmap_mark { "pos":[<x>,<y>], "text":"적 집결지", "iconType":"mil_destroy", "ttlSec":120 }
 6. arma_tacmap_mark { "pos":[<x>,<y>], "ping":true, "pingType":"attack" }
 7. 6 을 "commanderOverride": true 로 재실행
 8. 7 을 1.5초 안에 재실행
 9. arma_tacmap_mark { "action":"clearAll" }
10. arma_rpt_read { "source":"server" }           # [TacMap] cheat ... 감사 로그 확인
```

체크포인트:
- 2번 자막이 화면 하단에 7초 표시되고 무전음이 난다. **`@AHC_ZeusTool` 이 없는 서버에서도 자막은 보여야 한다**
  (사운드만 빠짐) — TacMap 웹 UI 경로와 달라지는 지점이며 응답 `note` 가 이를 설명해야 한다.
- 2번 이후 웹 전술지도 채팅 로그에 한 줄이 남는다(`webChatMirrored:true`). 3번은 남지 않는다.
- 3번의 `recipients` 가 실제 WEST 플레이어 수와 일치한다.
- 5번 마커가 인게임 지도에 즉시, 웹 전술지도에 `resync` 로 즉시 나타난다. 마커 이름은 `mcp_mark_*` 다
  (`ahc_web_`/`ahc_text_` 였다면 수집에서 스킵돼 웹에 안 보인다).
- 6번은 지휘관 좌석이 비어 있으면 `ping.status:"no-commander"` 로 **이유를 명시해** 실패해야 한다 — 절대 `<nil>` 이 아니다.
- 7번은 `ping.status:"ok"`, 그리고 **호출 후 웹 UI 의 지휘관 좌석이 여전히 비어 있어야** 한다(임시 점유 복원 검증).
- 8번은 `ping.status:"no-effect"`(쿨다운은 override 로 우회 불가).
- 9번은 `mcp_mark_*` 만 지우고 TacMap/미션 마커는 그대로 남아야 한다.
- 전술지도 화면 자체는 어느 단계에서도 이동하지 않는다 — 포커스 API 부재가 정상 동작이다.

## 실게임 E2E — `arma_watch` / `arma_exec.verify` / 링크 단계 (0.3.6)

**전제: PBO·DLL 을 재빌드하지 않는다.** exec 경로 SQF(`fn_execDispatch`/`fn_execRun`/
`fn_execRunRemote`/`fn_execResultIn`/`fn_pushResult`)는 최초 커밋 이후 변경된 적이 없으므로
배포된 구버전 애드온에서 그대로 동작해야 한다. **증거로 각 단계에서 `arma_status` 의
`dllVersion` 을 기록한다** — 구버전 그대로여야 이 전제가 검증된 것이다.

| # | 실행 | 기대 |
|---|---|---|
| 1 | `arma_watch { condition: "count allUnits > 0" }` | `met:true`, `iterations ≤ 3`, `gameElapsedMs < 800` |
| 2 | `arma_watch { condition: "round allUnits", timeoutMs: 10000 }` | **1.5초 안에** `reason:"threw:cond"`. 10초 타임아웃이 **아니어야** 한다 — 자식 spawn 격리의 수용 시험이다 |
| 3 | `arma_watch { condition: "false", timeoutMs: 5000, sample: "count allUnits", intervalMs: 250 }` | `reason:"timeout"`, `iterations ≈ 18~20`, 샘플 8건 + `samplesDropped > 0` |
| 4 | 세션1에서 장기 워치 → 세션2에서 `arma_watch { stop: "<watchId>" }` | 세션1이 한 인터벌 안에 `reason:"stopped"` |
| 5 | `arma_exec { code: "systemChat \"x\"; true", verify: "round allUnits" }` | `ok:true`, `results[0].result = "BOOL: true"`, `verify.parsed.kind = "error"`, **총 1초 미만** |
| 6 | `arma_exec { code: "sleep 30; true", verify: "true", timeoutMs: 6000 }` | 본문은 step timeout, `verify.result = "BOOL: true"` |
| 7 | 워치·verify 실행 후 `arma_exec { code: "count (allVariables missionNamespace select {_x find ""AHC_MCP_"" == 0})" }` | **0** — 래퍼가 만든 전역을 모두 정리했는지 |
| 8 | 전용 서버를 로비에 1시간 방치 | `daemon.log` 의 `link stale` 증가 **0줄**, `/health` 의 `generation` 증가 **0회**, `arma_status.linkPhase = "pre-bridge"`. 이후 미션 시작 시 한 텔레메트리 주기 안에 `live` 로 전환 |
| 9 | relay 2개를 1시간 유지 | `relay.log` 의 `SSE stream disconnected` 증가 **0줄**, 두 세션 모두 툴 정상 |
| 10 | `arma3serverprofiling_x64.exe` 가동 중 `arma_status` | `serverProcessRunning:true`, `serverProcessImage:"arma3serverprofiling_x64.exe"`. 이어서 `arma_launch_server` 는 중복 실행을 거부해야 한다 |

2번과 5번이 이 릴리스의 핵심이다 — 관측된 30초 타임아웃 10건이 전부 이 경로였다.
8번은 `daemon.log` 를 21MB 로 불린 재접속 폭주(69,557회)의 수용 시험이다.

## 실게임 E2E — relay 연결 안정성 (0.3.8)

**전제: PBO·DLL 재빌드 불필요.** 이 릴리스는 relay↔daemon HTTP 구간만 바꿨다.
각 항목의 증거는 `%LOCALAPPDATA%\Arma-MCP\relay.log` 와 `daemon.log` 다.

| # | 실행 | 기대 |
|---|---|---|
| 1 | `arma_rpt_wait { pattern: "<안 뜨는 패턴>", timeoutMs: 420000 }` | 7분을 **완주**해 `timeout` 으로 답한다. 0.3.7 이하에서는 5분에 `fetch failed` 로 연결이 끊겼다 |
| 2 | `arma_watch { condition: "false", timeoutMs: 300000 }` | 5분 + grace 를 완주. `relay.log` 에 `fetch failed` **0줄** |
| 3 | 툴 호출 없이 10분 방치 후 `arma_status` | 첫 호출에 성공. 재시도가 걸렸다면 `relay.log` 에 `daemon closed an idle keep-alive socket` 1줄이 남고 그래도 결과는 정상이어야 한다 |
| 4 | 한 세션을 1시간 유지하며 간헐 호출 | `relay.log` 에 `A valid MCP session ID` **0줄**, `downstream request failed` **0줄**, MCP 서버가 한 번도 disconnected 로 떨어지지 않는다 |
| 5 | 세션 유지 중 `build\daemon.ps1 restart` | 다음 툴 호출이 **성공**한다(세션 재수립). `relay.log` 에 `daemon session re-established` 가 남고 relay 프로세스는 살아 있어야 한다 |

4번이 이 릴리스의 수용 기준이다 — 보고된 증상(유휴 후·긴 툴 실행 중 disconnected)이
`relay.log` 에서 `fetch failed` 3건과 400 세션 오류 다수로 관측된 것을 그대로 뒤집는다.

## 실게임 E2E — 바다와 공중 스폰 방지 (`arma_scaffold_mission`, 0.4.0)

전제: PBO 와 DLL 재빌드 없이도 검증된다. 보정 프렐류드는 서버가 생성하는 미션 파일에만 들어간다.

| # | 실행 | 기대 |
|---|---|---|
| 1 | `arma_scaffold_mission { world:"VR" }` | RPT 에 `result=ok reason=none`, `to == from`. **VR 회귀 방지가 첫 관문이다.** 여기서 `moved` 가 나오면 `_isLand` 의 `-0.5` 임계를 재검토한다 |
| 2 | `arma_scaffold_mission { world:"Altis", position:[3000,4000], killRunning:true }` 뒤 `arma_rpt_wait { pattern:"\\[arma-mcp\\]\\[safeSpawn\\] result=", fromEnd:true }` | `result=` 줄이 뜬다 |
| 3 | `arma_exec { code:"str [getPosATL player, getPosASL player, surfaceIsWater (getPosWorld player), damage player]" }` | 로그와 독립적으로 육지 지면임을 교차 확인 |
| 4 | `position:[3000,4000,4000]` 로 만들고 `arma_watch { condition:"(getPosATL player select 2) < 2", sample:"str [round (getPosATL player select 2), damage player]" }` | `result=moved reason=air`, `gameElapsedMs` 가 낙하 시간보다 훨씬 작고 `damage` 가 계속 0 |
| 5 | 바다 좌표로 스캐폴드 | `result=moved reason=water`, `to` 가 출발점에서 멀고 `land=true` |
| 6 | `arma_scaffold_mission { world:"Altis" }` (position 미지정) | `to` 가 맵 중앙 근처 육지 |
| 7 | `position:[3000,4000,4000], safeSpawn:"off"` | `result=` 줄이 **없다**(대조군) |
| 8 | `arma_launch_server { mission:"<스캐폴드된 Altis 미션>" }` 뒤 `arma_rpt_wait { source:"server", pattern:"\\[arma-mcp\\]\\[safeSpawn\\] result=" }` | `hasInterface=false` 인데도 `isServer` 경로로 playable AI 를 보정한 줄이 나온다 |

체크포인트.

- 5번의 바다 좌표는 **추측하지 말고 실측한다**. Altis 가 떠 있는 상태에서
  `arma_exec { code:"str [surfaceIsWater [8000,8000], getTerrainHeightASL [8000,8000]]" }` 로 확인한 뒤
  값을 이 표에 적는다.
- 7번의 `getPosATL select 2` 로 mission.sqm 가운데 값의 의미(절대 ASL 인지 지면 스냅인지)를 확정하고
  결과를 여기에 기록한다. VR 은 지형 높이가 0 이라 세 해석이 모두 같은 값을 설명해 구분되지 않는다.
- 4번의 `damage` 가 0 이 아니면 `HandleDamage` 창이 짧거나 `setVelocity` 가 안 먹은 것이다.
- `arma_watch` 는 `mode: 'server'` 고정이라(`server/src/mcp/tools/watch.ts`) 데디케이트 서버에서
  `player` 를 쓰는 조건은 항상 objNull 이다. 데디에서는 `playableUnits select 0` 으로 바꾼다.

## 실게임 E2E — 원콜 인게임 진입 (`arma_play`, 0.4.0)

| # | 실행 | 기대 |
|---|---|---|
| 1 | `arma_play { mode:"sp", dryRun:true }` | `-autotest` cfg 경로와 인자 확인. 미션 폴더가 생긴다 |
| 2 | `arma_play { mode:"sp", killRunning:true }` | `phase:"in-game"`, `inGame.evidence:"simProgress"` |
| 3 | `arma_play { mode:"mp", dryRun:true }` | 서버 인자에 `-autoInit`, `server.cfg` 에 `persistent = 1`, `skipLobby = 1;`, `OnAutoSelectRole = "..."`. 클라 인자에는 `-connect` 만 있고 `-init` 이 없다 |
| 4 | `arma_play { mode:"mp", autoSlot:false, killRunning:true }` | 사람이 직접 슬롯 선택. `phase:"in-game"` 과 `humanWait.waited:true`. 인게임에서 `inGame.clients[].state` 가 10 이다 |
| 5 | `arma_play { mode:"mp", roles:["<다른 진영 역할 설명>"], killRunning:true }` | `phase:"in-game"`, `autoSlot.clients[0]` 이 `state:"assigned"`, `match:"desc"` 이고 `role`, `side` 가 지정한 역할이다. 서버 RPT 에 `[ArmaMCP] autoSelectRole|pick=` 줄이 있다 |
| 6 | `arma_play { mode:"mp", killRunning:true }` | `autoSlot.state:"assigned"` 와 `phase:"in-game"`. 클라가 로비를 보지 않고 들어간다 |
| 7 | 런처로 Arma 를 직접 켜고 같은 서버에 접속 | `arma_mcp` 애드온이 로비에서 아무것도 하지 않는다(클라 RPT 에 `[ArmaMCP] lobby:` 줄이 없다). 서버가 `skipLobby` 로 배정하고, 이름이 지정에 없으면 기본 배정이다 |
| 8 | `arma_kill { target:"all" }` | 정리 |

체크포인트.

- `playOrchestrator.ts` 의 `IN_GAME_CLIENT_STATE = 10`(BRIEFING READ)은 엔진 기준과 같다(닫음, 2026-10-15).
  Arma 3 2.22 exe 에서 월드 시뮬레이션은 MP 일 때 서버 상태 7 이나 8 이고 클라 상태 10 일 때만 게임 시간을 진행한다.
  `getClientState` 의 이름 표도 값 0~12 가 `telemetry.ts` 의 `CLIENT_STATE_NAMES` 와 같은 순서다.
  실측도 맞았다. 아래 서버 배정 실측에서 인게임 클라는 모두 상태 10 이었다.
  로비 역할 화면은 5(MISSION ASKED)와 6(ROLE ASSIGNED)이다. 서버 훅 `OnAutoSelectRole` 은 클라가 5 가 될 때 불리고,
  로비 OK 는 6 에서만 먹는다(엔진 분석). 7~9 는 미션 받기, 로드, 브리핑이고, 서버 미션이 이미 돌면 클라는 브리핑 없이 10 으로 간다.
  이전 문서의 "로비 단계에서는 6~9" 는 근거가 없었다.
- 4번 도중과 직후에 최신 `Arma3_x64_*.rpt` 에 `fn_jsonEsc.sqf` 오류가 한 줄도 없어야 한다.
  0.4.1 이전에는 텔레메트리 push 마다 접속자 수만큼 `Error toarray` 가 쌓였다.
- 로비 역할은 서버가 배정한다. 2.22 에서 클라 SQF 의 `lbSetCurSel` 과 `ctrlActivate` 로는 배정 요청이 나가지 않는다(실측).
  꺼진 OK 버튼에 `ctrlActivate` 를 하면 역할 없이 넘어가 갈매기가 된다(`NetworkClient::PrepareGame - no role assigned`).
- 7번이 이 기능의 수용 기준이다. 사람이 직접 켠 클라의 로비 화면을 애드온이 건드리면 안 된다.

2026-10-15 서버 배정으로 바꾼 뒤 실측(Arma 3 2.22 profiling, 저장소 빌드 `@AHC_ArmaMCP` 하나만, 격리 데몬의 스택 `lobby`).
시험 미션은 청군 3역할(그룹 둘)과 대항군 2역할이고 `disabledAI = 1` 이다. 대항군 소총수에 변수 이름 `opf_rifle` 을 붙였다.

| 실행 | 결과 |
|---|---|
| 클라 1개, `roles:["OPFOR Rifleman"]` | 19초에 상태 10. 서버 `OPFOR Rifleman`, `O_Soldier_F`, `EAST`. 훅 `pick=4 match=desc` |
| 클라 2개, `roles:["Alpha Rifleman","opf_rifle"]` | 27초에 둘 다 상태 10. 클라 1 `Alpha Rifleman`, `WEST`(`desc`, 1번), 클라 2 `OPFOR Rifleman`, `EAST`(`var`, 4번) |
| 클라 2개, `roles:[4,4]` | 클라 2 는 서버 RPT `Error, OnSelectRole tried to select a role that is occupied` 뒤 기본 배정 `Alpha Squad Leader`. 결과 `fallback` |
| 클라 2개, 지정 없음 | 기본 배정. 클라 1 `Alpha Squad Leader`(`WEST`), 클라 2 `OPFOR Squad Leader`(`EAST`). 진영 균형이다 |
| 클라 1개 위에 런처 대역(`Arma3_x64.exe` 를 직접, `-name=human_test`) | 대역 클라 RPT 에 `[ArmaMCP] lobby:` 줄 0개. 서버가 로비 없이 기본 배정 `OPFOR Squad Leader`. 훅 `match=none` |

- `getRoles` 원소는 `[진영, 그룹 id, 유닛 id, 클래스, bool, 차지한 플레이어 id(빈 슬롯 ""), 역할 설명, 변수 이름, 플래그]` 였다.
  역할 번호는 이 배열 순서이고 로비 역할 행의 `lbValue` 와 같다(청군 0~2, 대항군 3~4).
- `OnAutoSelectRole` 의 `_this` 는 `[플레이어 이름, 플레이어 id]` 였다. `getUserInfo` 의 3번도 `-name` 과 같았다.
- 클라 둘 이상(`loopback = true`) 서버 RPT 에는 Steam 서버 줄이 없고 `Starting mission:` 은 있다. 준비는 브리지로 판정됐다
  (`steps` 의 server 가 `MCP 서버 브리지 준비(서버 RPT 의 준비 줄 없이)`). 둘째 클라도 붙어 인게임까지 갔다.
- 바꾸기 전 클라 SQF 방식은 로비 훅(숨은 컨트롤 onLoad)까지는 돌았지만 `lbSetCurSel`, 목록 `ctrlActivate` 로 배정되지 않았다.
- 못 본 것: 미션이 `skipLobby = 0;` 을 정한 실행. 데몬이 읽어 경고하는 것은 단위 테스트로만 확인했다.

## 실게임 E2E: 재실행 사이클 단축 (0.4.2)

전제: PBO 와 DLL 재빌드는 필요 없다. 이 릴리스의 동작 변경은 서버에만 있다.
nil 결과 대기가 기다리는 `[EXEC] result <- ... (reqId=...)` 줄은 이전 애드온도 남긴다.
공유 게임을 끄고 켜므로 돌리기 전에 사용자에게 묻는다. 다른 세션의 실행과 겹치지 않을 때 한다.
`arma_status` 의 `operation` 이 `null` 인지 먼저 본다.

| # | 실행 | 기대 |
|---|---|---|
| 1 | `arma_launch_server { mission:"<미션 경로>", killRunning:true }` | `server.ready:true`. `server.readyLine` 이 `Initializing Steam server - Game Port` 나 `Connected to Steam servers` 줄이고 끝에 `\r` 이 없다. 0.4.1 이하는 `Host identity created` 만 기다려 이 빌드에서 늘 준비 시간 초과였다 |
| 2 | 1번 서버가 떠 있는 채로 `arma_kill { target:"all", unlockPaths:["<서버가 로드한 모드 폴더>"] }` | `ok:true`, `server.gone:true`. `unlock[]` 이 모두 `ok:true` 다. 폴더는 그 안과 `addons` 안의 `*.pbo`, `*.dll` 로 펼쳐진다. 이어서 PBO 빌드가 잠금 오류 없이 바로 끝난다 |
| 3 | `arma_kill { unlockPaths:["<없는 경로>"] }` | 떠 있는 프로세스가 없어 아무것도 끄지 않는다. `ok:false`, `unlock[0].code:"ENOENT"` |
| 4 | `arma_play { mission:"<미션 경로>", saveProfile:"e2e", ready:{ rpt:"\\[ArmaMCP\\].*server bridge" } }` | `phase:"in-game"`, `ready.ok:true`, `profile.saved:"e2e"`. `rpt.client` 에 `errorBlocks` 와 `warningMessages` 가 있다 |
| 5 | `arma_status` | `profiles` 에 `e2e` 가 있다 |
| 6 | `arma_exec { code:"openMap true; visibleMap", capture:true }` | 이미지 블록이 JSON 보다 먼저 온다. `results[0].result:"BOOL: true"`, `capture.ok:true`. 이미지에 지도가 열려 있다 |
| 7 | 게임 창을 최소화하고 `arma_exec { code:"1 + 1", capture:true }` | `results[0].result:"SCALAR: 2"` 는 그대로 온다. `capture.ok:false`, `capture.stage:"minimized"` |
| 8 | `arma_exec { code:"_undef + 1" }` 와 `arma_exec { code:"_undef + 1", mode:"all" }` | 둘 다 `parsed.kind:"nil"` 이다. `rptErrors` 에 `Error in expression` 블록이 하나 이상 있다. `mode:"all"` 의 `machine` 은 플레이어 이름이다 |
| 9 | `arma_exec { code:"round allUnits", timeoutMs:3000 }` | `ok:false`, `timedOut:true`. `rptErrors` 에 `round` 오류 블록이 있고 `note` 가 `결과가 오지 않았다.` 로 시작한다 |
| 10 | `arma_play { profile:"e2e", killRunning:true, then:{ code:"missionNamespace setVariable [\"E2E_SETUP\", true]; true" } }` | 미션과 모드를 다시 적지 않아도 같은 미션으로 들어간다. 저장된 `ready` 가 다시 돌아 `ready.ok:true` 다. `then.ok:true`, `then.exec.results[0].result:"BOOL: true"` |
| 11 | `arma_play { profile:"e2e", killRunning:true, then:{ code:"round allUnits", timeoutMs:3000 } }` | `ok:false`, `error` 가 `then 실패:` 로 시작한다. 게임은 떠 있다(`arma_status.armaProcessRunning:true`) |
| 12 | `arma_play { profile:"nope" }` | 게임을 건드리지 않고 `ok:false` 로 답한다. `profiles` 에 `e2e` 가 있다 |
| 13 | 세션1의 `arma_play` 가 도는 동안 세션2에서 `arma_status` 와 `arma_play { dryRun:true }` | `operation.owner.session` 이 세션1의 `shortId` 다. 세션2의 `arma_play` 는 `busy.owner` 가 세션1이고 `busy.mine` 이 없다. `arma_launch` 의 dryRun 은 lease 를 잡지 않아 `busy` 가 오지 않으므로 이 확인에 쓰지 않는다 |
| 14 | 세션1에서 `arma_rpt_wait { pattern:"<안 뜨는 패턴>", timeoutMs:120000 }` 를 거는 동안 셸에서 `build\daemon.ps1 stop` | 세션1의 호출이 2초 남짓 뒤 오류로 끝난다. 문구에 `the tool may or may not have run` 과 `The next call reconnects` 가 있고 `ECONNREFUSED` 는 없다. `daemon.log` 에 `daemon stopped` 가 남고 daemon 프로세스가 5초 안에 사라진다. 게임 파이프가 비어 있다 |
| 15 | 14번 직후 세션1에서 `arma_status` | 성공한다. `relay.log` 에 `starting it again` 과 `daemon session re-established` 가 남고 새 daemon 의 `/health` `pid` 가 14번과 다르다. 5초 남짓 걸린다 |
| 16 | 0.4.1 daemon 과 0.4.1 세션이 떠 있고 그 세션이 `arma_rpt_wait` 를 거는 동안 0.4.2 세션을 연다 | 새 relay 가 옛 daemon 을 내린다. 옛 daemon 이 남으면 3초 뒤 `relay.log` 에 `acknowledged shutdown but is still running after 3000ms; killing it` 이 남고, 새 daemon 이 `cannot own pipe` 없이 뜬다. 새 세션의 기동이 10초 안에 끝난다 |
| 17 | `arma_kill { target:"all" }` | 정리 |

체크포인트.

- 1번이 준비 판정 수정의 수용 기준이다. 0.4.1 이하 기록에서 전용 서버 준비 판정은 64회 중 한 번도 성공하지 못했다.
- 2번의 `unlock[].waitedMs` 를 기록한다. 에이전트가 셸 대기 루프 없이 바로 빌드로 넘어가면 이 기능이 동작한 것이다.
- 8번에서 오류 블록이 결과보다 늦게 기록되면 0.4.1 이하는 빈 `rptErrors` 를 돌려줬다.
  0.4.2 초기 빌드도 결과를 받은 시점에 RPT 가 자라지 않았으면 기다리지 않아 두 모드 모두 빈 `rptErrors` 였다.
  실행 구간에 블록이 있는데 비어 있으면 RPT 커서와 감사 줄의 `reqId` 를 대조한다.
- 14번에서 16번은 daemon 을 내리므로 다른 세션도 잠시 끊긴다. 돌리기 전에 사용자에게 묻는다.
  0.4.1 이하 daemon 은 14번에서 90초 넘게 파이프를 쥔 채 남았고, 0.4.1 이하 relay 는 15번에서 `ECONNREFUSED` 로 계속 실패했다.
- 10번이 재실행 사이클의 수용 기준이다. 한 호출로 인게임 진입, 준비 마커, 셋업 SQF 까지 간다.
- 끝나면 프로필 파일(`arma.profilesFile`, 기본 `~/.arma-mcp/launch-profiles.json`)에서 `e2e` 항목을 지운다.

## 실게임 E2E: 셸 CLI (0.4.3)

전제: 이 릴리스의 동작 변경은 서버와 CLI, 애드온의 exec 감사 줄에 있다.
애드온은 여러 줄 코드와 결과를 감사 줄 한 줄에 찍도록 바뀌어 PBO 를 다시 배포한다. DLL 은 버전 문자열만 바뀌어 재배포하지 않아도 된다.
공유 게임을 끄고 켜므로 돌리기 전에 사용자에게 묻는다. 다른 세션의 실행과 겹치지 않을 때 한다.
명령은 플러그인 `bin` 이 PATH 에 있는 셸에서 돌린다. 명령과 출력 모양은 [CLI 안내](cli.md)에 있다.

| # | 실행 | 기대 |
|---|---|---|
| 1 | `arma-mcp status` | 종료 코드 0. `daemon` 줄의 버전이 `arma-mcp --version` 과 같다. `lease` 줄이 `없음` 이다 |
| 2 | `arma-mcp play --mission "<미션 경로>" --mods-file <모드 목록 파일> --ready '<준비 마커>' --save e2e` | 종료 코드 0. `in-game`, `ready`, `profile e2e 저장` 줄이 나온다 |
| 3 | 셸 한 번으로 `arma-mcp kill --unlock "<모드 폴더>" && <빌드 명령> && arma-mcp play e2e --setup <셋업 SQF 파일>` | 종료 코드 0. `unlock` 줄이 `풀림` 이다. 빌드가 잠금 오류 없이 끝난다. `then` 줄에 셋업 결과가 나온다 |
| 4 | `E2E_DONE` 을 몇 초 뒤에 세우는 파일로 `arma-mcp exec -f <파일> && arma-mcp wait sqf "!isNil 'E2E_DONE'" --timeout 60s` | 종료 코드 0. `met` 줄이 나온다 |
| 5 | `arma-mcp exec "openMap true; visibleMap" --capture` | 종료 코드 0. `BOOL: true` 와 `shot:` 경로가 나온다. 그 파일에 지도가 열린 화면이 있다 |
| 6 | `arma-mcp exec --rpt '[] spawn { sleep 5; diag_log "E2E_MARKER done" }'` 로 받은 `rpt:` 값으로 `arma-mcp wait rpt E2E_MARKER --since '<rpt 값>'` | 종료 코드 0. 5초 남짓 뒤 `"E2E_MARKER done"` 줄로 끝난다. `[ArmaMCP] [EXEC]` 감사 줄로 곧바로 끝나면 실패다 |
| 7 | 세 줄짜리 SQF 파일로 `arma-mcp exec -f <파일> --rpt` | 종료 코드 0. RPT 의 `[ArmaMCP] [EXEC] mode=` 감사 줄이 한 줄이고 줄바꿈 자리가 공백이다. 그 뒤에 접두어 없는 코드 줄이 없다 |
| 8 | 다른 에이전트 세션의 `arma_play` 가 도는 동안 `arma-mcp kill` | 종료 코드 4. stderr 에 lease 주인이 나온다. 게임은 그대로다 |
| 9 | 포그라운드 `arma-mcp play e2e --kill` 이 부팅을 기다리는 동안 그 셸의 node 프로세스를 죽인다 | 2초 안에 `arma-mcp status` 의 `lease` 가 `없음` 이다. 게임 프로세스는 살아 있다. `daemon.log` 에 `cli session <id> closed: client disconnected mid-request` 줄이 있다 |
| 10 | `arma-mcp wait rpt '<안 뜨는 패턴>' --timeout 2m` 이 기다리는 동안 셸에서 `build\daemon.ps1 stop` | 2초 남짓 뒤 종료 코드 3. stderr 가 `데몬이 멈추는 중이다(HTTP 503` 으로 시작하고 `the tool may or may not have run` 이 있다. stderr 는 다시 실행하라고 하지 않고 게임 상태부터 확인하라고 안내한다. `daemon.log` 에 `client disconnected mid-request` 줄이 없다 |
| 11 | 에이전트 세션에서 `arma_status` 를 한 번 부른 뒤 `arma-mcp kill` | relay 가 daemon 을 다시 띄운다. 이어서 정리 |

체크포인트.

- 3번이 이 릴리스의 수용 기준이다. 수정, 빌드, 재실행 사이클이 셸 호출 한 번으로 인게임과 셋업까지 간다.
- 3번이 2분을 넘기면 셸의 백그라운드 실행으로 돌렸는지 기록한다.
- 6번이 exec 커서 대기의 수용 기준이다. 0.4.3 초기 빌드는 감사 줄에 찍힌 코드 속 마커에 곧바로 맞아 5초를 기다리지 않았다.
- 9번이 끊김 처리의 수용 기준이다. 죽은 CLI 가 lease 를 쥔 채 남으면 다음 kill 과 play 가 종료 코드 4 로 막힌다.
- 10번은 daemon 을 내리므로 다른 세션도 잠시 끊긴다. 돌리기 전에 사용자에게 묻는다. CLI 는 daemon 을 다시 띄우지 않으므로 11번의 에이전트 호출이 띄운다.
- 끝나면 프로필 파일에서 `e2e` 항목을 지운다.

## 실게임 E2E: 탐색 요청을 먼저 보내는 클라이언트 (0.4.4)

전제: 이 릴리스는 relay 만 바꿨다. PBO 와 DLL 은 버전 문자열만 바뀌어 재배포하지 않아도 된다.
클라이언트는 `initialize` 전에 `server/discover` 를 보내는 MCP 클라이언트다(Claude Code 2.1.283 이상).
증거는 `%LOCALAPPDATA%\Arma-MCP\relay.log` 와 클라이언트의 MCP 로그다.

| # | 실행 | 기대 |
|---|---|---|
| 1 | 새 에이전트 세션을 연다 | arma 서버가 연결된다. `relay.log` 에 `answered server/discover before initialize` 1줄이 남고 `A valid MCP session ID` 는 없다 |
| 2 | 1번 세션에서 `/mcp` 로 arma 를 reconnect 한 뒤 `arma_status` | 성공한다. reconnect 가 `CONNECTION_CLOSED` 로 실패하지 않는다 |
| 3 | 다른 호스트의 세션(Codex 등)을 함께 열고 양쪽에서 `arma_status` | 둘 다 성공한다. `sessions.byTransport.relay` 가 2 이상이다 |

체크포인트.

- 2번이 이 릴리스의 수용 기준이다. 0.4.3 이하 relay 는 1번과 2번에서 `CONNECTION_CLOSED` 로 끝났다.

## 실게임 E2E: 다중 스택 (0.5.0)

전제: 0.5.0 DLL 과 PBO 가 `selfModPath` 에 배포되어 있다. 배포 전이면 이름 있는 스택 실행이 "브리지를 다시 배포하라" 로 거절된다.
공유 게임을 끄고 켜므로 돌리기 전에 사용자에게 묻는다. default 스택으로 이미 떠 있는 게임이 있으면 그대로 두고 시작한다.
6번이 그 게임을 건드리지 않는지 보는 확인이다. 기본 모드의 PBO 를 고쳐 시험하는 5번은 `stacks.root` 가 그 모드와 같은 드라이브여야 한다.

| # | 실행 | 기대 |
|---|---|---|
| 1 | 기본 스택으로 지금 하던 `arma_play` | 결과와 경로가 0.4.4 와 같다. `arma_status.stack` 이 `default` 다 |
| 2 | `arma_play { stack:"a", mode:"mp", clients:2, testMods:[<새 PBO>] }` | `phase:"in-game"`, `inGame.playing:2`. `stacks.root\a\client1`, `client2` 에 RPT 가 따로 생긴다. `autoSlot.clients` 가 둘 다 `assigned` 다 |
| 3 | 2 가 도는 동안 `arma_play { stack:"b", mode:"sp", testMods:[<다른 PBO>] }` | 둘 다 in-game. `arma_exec { stack:"a", code:"worldName" }` 와 `{ stack:"b" }` 가 각자 제 게임에서 답한다 |
| 4 | 2 가 도는 동안 2 의 테스트 PBO 원본 빌드를 다시 돌린다 | 잠금 오류 없이 끝난다 |
| 5 | 기본 모드에 있는 PBO 를 고쳐 `testMods` 로 실행 | `testMods.overlays[].excluded` 에 원본이 있고 `method:"hardlink"` 다. 게임 안에서 고친 쪽 설정 값이 보인다. `rpt.client.conflictingAddons` 가 늘지 않는다 |
| 6 | `arma_kill { stack:"b" }` | b 의 프로세스만 사라진다. a 와 default 스택 프로세스는 남는다(`arma_status.stacks[].processes`) |
| 7 | `build\daemon.ps1 restart` | a 의 서버가 제 파이프로 다시 붙는다(`stacks[a].linkPhase:"live"`) |
| 8 | `arma_capture { stack:"a", client:2 }` | 두 번째 클라 창이 찍힌다 |
| 9 | 0.4.4 DLL 이 배포된 채로 이름 있는 스택 실행 | 게임을 띄우기 전에 "브리지를 다시 배포하라" 로 거절한다 |
| 10 | `arma_kill { stack:"a", forget:true }` | 파이프가 닫히고 `stacks.root\a` 가 사라진다. 기본 모드 원본 파일은 모두 남는다 |
| 11 | 셸에서 `arma-mcp status --stack a` 와 `ARMA_MCP_STACK=a arma-mcp exec "worldName"` | 스택 줄에 `*a` 가 있고 exec 가 a 의 게임에서 답한다 |

이 시나리오에서 처음 확인하고 결과를 표에 적을 것.

2026-09-28 첫 실행(0.5.0, default 스택에 사람이 띄운 서버와 클라가 떠 있는 채로 스택 a 를 mp, clients:2, testMods 로 실행)에서 확인한 것.

- 스택 a 서버가 `ARMA_MCP_GAME_PIPE` 로 `\\.\pipe\arma_mcp_s_a` 에 붙었다. hello 의 pid 가 서버 프로세스 pid 와 같았다. default 게임의 연결은 그대로였다.
- 클라 `-profiles` 가 클라 RPT 를 `stacks\a\client1` 로 옮겼다.
- `-name=a_c1` 이 그대로 플레이어 이름이 됐다. 첫 클라는 자동 슬롯으로 인게임까지 갔다.
- 서버 RPT 에 `@arma_mcp_test\addons\arma_mcp.pbo` 만 로드됐고 `Conflicting addon AHC_ArmaMCP` 줄이 없었다. 오버레이(복사, 131개 파일)가 원본 PBO 를 뺐다.
- 게임이 도는 동안 원본 `build\bin\arma_mcp.pbo` 를 다시 빌드했고 잠금 오류가 없었다(4번).
- 데몬을 다시 띄우자 1초 안에 스택 a 서버와 default 서버가 각자 제 파이프로 다시 붙었다(7번).
- 서버 RPT 에 `Player <이름> connecting` 줄이 끝내 없어 클라 1 이 인게임인데도 로비 대기가 180초 시간 초과로 끝났다.
  0.5.1 부터 autoInit 실행은 서버 텔레메트리로도 클라 접속을 본다. 엔진 분석으로 보니 이 줄은 버퍼 지연이 아니라
  서버 콘솔에만 찍히고 RPT 에는 쓰이지 않는 줄이었다. 0.5.4 다음 릴리스부터 접속은 서버 텔레메트리로만 본다.
- 아직 못 본 것: 클라 2 의 `-init` 문장 두 개와 슬롯 행, `kickDuplicate = 0` 으로 같은 Steam ID 클라 둘 접속, 스택 둘 동시 실행(메모리 여유 때문에 이번에는 하나만 띄웠다).

2026-10-04 클라 창 크기 확인(모드 없이 `-profiles=<임시 폴더> -name=cfgtest -window` 로 클라 하나).

- `-profiles` 를 받은 Arma 는 `Arma3.cfg` 를 `<profiles>\Users\<Windows 사용자>\` 에서 읽고 쓴다. `-name` 이 달라도 이 자리다.
  0.5.1 은 `<profiles>\Arma3.cfg` 에 복사했고, 원본도 OneDrive 로 옮겨진 문서 폴더에서 못 찾아 클라가 기본값 1024x768 로 떴다.
- `winWidth=1600`, `winHeight=900`, `renderWidth=1600`, `renderHeight=900` 을 적고 띄우자 창 클라이언트 영역이 1600x900 이었다.
  사용자 파일의 `displayMode=2` 는 `-window` 를 이기지 않았다. 사용자 파일의 `language="Korean"` 이 메뉴에 그대로 보였다.


2026-10-06 스택 `screenshot` 에서 clients:2 실행(0.5.2).

- 둘째 클라 `screenshot_c2` 가 `Steam ticket check failed: Same Steam user already in game` 으로 킥됐다. `kickDuplicate = 0` 만으로는 같은 Steam ID 클라 둘이 붙지 않는다.
  다음 릴리스는 클라가 둘 이상이면 `server.cfg` 에 `loopback = true;` 를 넣는다. 그 뒤 2번을 다시 돌려 둘째 클라가 붙는지, 서버 부팅 줄(`SERVER_READY_PATTERN`)이 LAN 모드에서도 찍히는지 본다.

2026-10-15 창 자리, `-noPause`, 텔레메트리 접속 판정(Arma 3 2.22, 저장소 빌드 `@AHC_ArmaMCP` 하나, 격리 데몬의 스택 `lobby`,
`cli play --mode mp --clients 2`, 주 모니터 2560x1440 배율 100%, `stacks.windowWidth` 1260, `windowHeight` 709, `baseArgs` 에 `-noPause` 없음).

- 21초에 `phase:"in-game"`, 두 클라 모두 상태 10. 클라마다 `lobby.line` 이 `telemetry: lobby_c<i> 접속` 이었고 둘 다 띄운 뒤 약 6.8초였다.
- 클라 RPT 셋째 줄(명령줄)에 `-posX=8 -posY=31 -noPause`, `-posX=1284 -posY=31 -noPause` 가 한 번씩 있었다.
- `arma_capture` 의 `windowRect` 가 `(0,0) 1276x748`, `(1276,0) 1276x748` 이었다. 두 창이 맞닿고 겹치지 않았으며 작업 영역 2560x1392 안이다.
- 처음에는 바깥 창 자리를 `-posX=0 -posY=0` 으로 줬는데 창이 `(-8,-31)` 에 떠 제목 표시줄이 화면 위로 나갔다.
  `-posX`, `-posY` 는 클라이언트 영역의 자리다. 그래서 테두리 몫(왼쪽 8, 위 31)을 더해 준다.
- 클라 1 화면 왼쪽 아래에 `플레이어 lobby_c2: 접속 중`, `접속` 채팅 줄이 보였다. 이 줄은 화면과 서버 콘솔에만 있고 RPT 에는 없다.

같은 날 창 자동 축소(같은 조건에서 `stacks.windowWidth`, `windowHeight` 를 빼 기본 1600x900 으로).

- `windowLayout` 이 `mode:"shrunk"`, `size` 1264x711 이었다. 클라 항목 `window` 가 `{1264,711,8,31}`, `{1264,711,1288,31}` 이었다.
- 두 클라의 `Users\<사용자>\Arma3.cfg` 에 `winWidth=1264; winHeight=711; renderWidth=1264; renderHeight=711;` 이 적혔다. 설정 파일은 그대로다.
- `arma_capture` 의 `windowRect` 가 `(0,0) 1280x750`, `(1280,0) 1280x750` 이었다. 둘이 맞닿고 오른쪽 끝이 작업 영역 폭 2560 이다.
- 20초에 둘 다 상태 10 이었다.

- 클라 `-profiles` 가 RPT 와 `Arma3.cfg` 위치를 옮기는지. 옮기지 않으면 2번의 클라 RPT 가 `%LOCALAPPDATA%\Arma 3` 에 섞인다.
- 서버 훅이 클라 이름으로 지정 역할을 고르는지. `autoSlot.clients[].match` 와 서버 RPT 의 `[ArmaMCP] autoSelectRole` 줄로 본다.
- `kickDuplicate = 0` 으로 같은 Steam ID 클라 둘이 붙는지.
- 새 프로필 이름(`a_c1`)이 서버 텔레메트리의 `clients[].name` 에 그대로 보이는지. 다르면 2번이 클라 접속 시간 초과로 끝난다.
- 클라 창이 겹치지 않는지. `arma_capture { stack:"a", client:<i> }` 의 `windowRect` 와 클라 RPT 첫 줄의 `-posX`, `-posY` 로 본다.

체크포인트.

- 2번과 3번이 이 릴리스의 수용 기준이다. 한 PC 에서 스택 둘이 서로의 게임을 건드리지 않고 동시에 돈다.
- 4번이 폴더 충돌 대응의 수용 기준이다. 0.4 에서는 게임을 끄고 잠금이 풀리기를 기다려야 다시 빌드할 수 있었다.
- 끝나면 `arma_kill { stack:"a", forget:true }` 처럼 만든 스택을 지운다.

## 실게임 E2E: Zeus 이름과 모듈 (`arma_zeus_find`, `arma_zeus_module`)

전제: 데몬만 새 빌드다. 애드온과 DLL 은 바뀌지 않았으므로 배포된 PBO 그대로 돈다.
`zeustool_mp` 프로필(데디 서버와 클라 하나, AHC_ZeusTool)을 쓴다. 클라 게임 언어는 한국어다.
Zeus 를 쓰는 클라가 받은 curator 가 있어야 한다. 없으면 0번에서 만든다.

| # | 실행 | 기대 |
|---|---|---|
| 0 | `arma_exec { code:"allCurators apply {[_x, getAssignedCuratorUnit _x]}" }`. 비었으면 서버에서 `ModuleCurator_F` 를 만들어 클라 플레이어에 `assignCurator` | 클라 플레이어에 curator 가 하나 배정된다 |
| 1 | 클라에서 Zeus 를 열고 `arma_exec { mode:"client", target:<클라 이름>, code:<findDisplay 312 의 트리 컨트롤 tvText 덤프> }` | Zeus 가 유닛, 그룹, 모듈을 어떤 이름으로 보여 주는지 적는다. `label` 규칙(플레이어는 `종류명 (이름)`, AI 와 차량과 모듈은 종류명, 그룹은 콜사인)과 다르면 고친다 |
| 2 | Zeus 로 분대 하나와 차량 하나를 놓고 `arma_zeus_find { query:<한국어 종류명> }`, `{ query:<콜사인>, kind:"group" }` | `machine` 이 클라 이름, `language:"Korean"`. 놓은 것이 `zeus:true` 로 나온다. 받은 `sqf` 를 `arma_exec` 에 넣어 `move` 하고 `arma_watch` 로 위치가 바뀌는지 본다 |
| 3 | 유닛 30개 이상이 있는 상태에서 `arma_zeus_find { limit:100 }` | `exec.count` 가 2 이상이고 `returned` 가 `total` 과 같다(100 이하일 때). 한국어 이름이 깨지지 않는다 |
| 4 | Zeus 에서 유닛 둘을 선택하고 `arma_zeus_find { source:"selected" }` | 그 둘이 나온다. Zeus 를 닫고 다시 부르면 `zeusOpen:false` 와 안내가 붙는다 |
| 5 | `arma_zeus_find { source:"palette", query:"소총수", kind:"unit" }`, `{ source:"palette", kind:"module", query:"치료" }` | 클래스명이 Zeus 생성 패널과 맞는다. 두 번째 호출이 첫 호출보다 빠르다(색인 캐시) |
| 6 | 다친 플레이어 위치에 `arma_zeus_module { module:"주변 10m 완전 치료" }` | `outcome:"consumed"`. 플레이어 체력이 회복되고 Zeus 피드백 메시지가 뜬다 |
| 7 | 차량 `ref` 로 `arma_zeus_module { module:"2_변수명 지정", target:<ref> }` | `outcome:"dialog"`. 클라에 이름 입력 창이 뜨고 대상 목록 첫 줄이 그 차량이다 |
| 8 | `arma_zeus_module { module:"텔레포트" }` | 만들지 않고 `candidates` 에 텔레포트 모듈 둘이 나온다 |
| 9 | ZEN 모듈 하나를 `dryRun` 으로 본 뒤 실행 | `opensDialog` 와 실제 `outcome` 을 적는다. ZEN 모듈이 `createUnit` 경로에서 창을 띄우는지가 이 단계의 확인 대상이다 |
| 10 | SP(`zeustool_ui`)에서 `ModuleCurator_F` 를 만들어 플레이어에 배정한 뒤 2, 5, 6 | SP 에서 `BIS_fnc_netId` 와 `objectFromNetId` 경로가 돈다. 모든 exec 가 server 모드다 |

각 단계 뒤 `arma_rpt_errors` 로 서버 RPT 를, 클라 RPT 는 `arma_rpt_errors { source:"client" }` 로 본다. `Error in expression` 이 없어야 한다.

2026-10-09 첫 실행. 공유 데몬을 건드리지 않으려고 저장소 번들을 격리 데몬(포트, 파이프, 스택 폴더를 따로 둔 설정)으로 띄우고 CLI 로 불렀다.
모드는 ACE 와 ZEN, AHC_ZeusTool 을 모은 작은 폴더다. 큰 모드 묶음을 통째로 넣으면 없는 클래스를 찾느라 서버 RPT 가 500MB 로 불어나고 서버가 꺼질 수 있다.
`zeustool_opt.VR` 에는 Zeus 모듈이 없어 0번에서 서버가 `ModuleCurator_F` 를 만들고 `addCuratorAddons activatedAddons` 뒤 배정했다. 클라 게임 언어는 `Korean` 이었다.

- 1번: Zeus 창의 IDC 251 이 엔티티 목록이었다. `청군 > 알파 1-1 > 소총수 (zdev_c1)`, `독수리 1 > 조장`, `비어있음 > M-ATV` 처럼 보였다. 플레이어는 종류명 뒤 괄호에 이름이 붙는다. 변수명을 준 차량도 종류명만 보인다. IDC 270~274 는 생성 패널 유닛(진영 > 하위 분류 > 종류명, 데이터는 클래스명), 275~277 은 그룹 편성, 280 은 모듈(카테고리 > 이름)이다.
- 2번: `소총수` 로 세 개(정확 일치 100, 앞부분 60, 포함 40), `독수리` 로 그룹 하나가 클라 머신에서 나왔다. 받은 그룹 식으로 서버 exec 에서 `move` 가 됐다.
  플레이어에는 다른 모드가 붙인 변수명이 있었다. 처음에는 `sqf` 가 그 변수명이었으나 클라에서만 확인한 값이라 netId 식으로 바꿨다. 서버에서 `setVehicleVarName` 한 차량은 클라에서 `var` 가 비었다.
- 3번: 유닛 37개, 그룹 6개를 `limit:100` 으로 받았다. 47행이 한국어 그대로 왔다. 쪽 상한 380 에서 18번 왕복에 2.9초가 걸려 상한을 440 으로 올리고 `label` 과 같은 종류명은 보내지 않게 했다.
- 4번: Zeus 선택을 만드는 명령이 없어 엔티티 트리에서 `tvSetCurSel` 로 골랐다. 그러자 `curatorSelected` 와 `source:"selected"` 에 그 유닛 하나가 나왔다. 고르기 전에는 빈 결과와 안내가 나왔다.
- 5번: palette `소총수` 가 34개, 모듈 `치료` 가 `PH_Mission_HealArea` 하나, groupTemplate `화력조` 가 `configFile >> "CfgGroups" >> ...` 식으로 나왔다.
- 6번: `주변 10m 완전 치료` 가 `consumed` 였고 플레이어 피해가 0.4 에서 0 이 됐다.
- 7번: `PH_Mission_VarName` 을 차량 ref 로 실행하자 `dialog` 였다. 창의 `PH_VarName_Target` 이 그 차량이었다.
- 8번: `텔레포트` 는 만들지 않고 후보 둘을 돌려줬다.
- 9번: ZEN `회복`(`zen_modules_moduleHeal`)을 AI 대상으로 실행하자 `consumed` 이고 피해가 0.5 에서 0 이 됐다. ZEN `무적으로 만들기` 는 `opensDialog:true`, 실행 결과 `dialog` 였고 클라에 IDD -1 창이 하나 늘었다.
- 지속형 모듈 `양`(`ModuleAnimalsSheep_F`)은 `persistent`, `curatorAdded:1` 이었고 서버 curator 편집 대상에 들어갔다.
- 10번: 스캐폴드 VR 미션 SP 에서 같은 방식으로 curator 를 배정했다. 모든 exec 가 server 모드였고 결과 `machine` 은 `server` 였다.
  ref 는 `0:2` 꼴이었고 `BIS_fnc_groupFromNetId`, `BIS_fnc_objectFromNetId` 로 되찾아졌다. `주변 10m 완전 치료` 는 `consumed`(피해 0.4 에서 0), `2_변수명 지정` 은 `dialog` 이고 창 대상이 그 차량이었다.

## 실게임 E2E: 게임 시간 정지와 하트비트

격리 데몬의 이름 있는 스택으로 SP 를 띄운다. `baseArgs` 에서 `-noPauseAudio` 를 뺀다.
0.5.4 다음 릴리스부터 데몬이 `-noPause` 를 늘 넣는다. 아래 2026-10-15 실측은 `-noPause` 없이 했다.
4번의 일시정지 메뉴는 포커스와 상관없는 일시정지라 `-noPause` 로 풀리지 않을 것으로 보지만, `-noPause` 를 넣고 다시 재지는 않았다.

1. `cli play --stack <id> --mode sp --mod <저장소 빌드 모드>` 로 인게임까지 간다.
2. `arma_mission_info { fresh:true }` 에 `fpsMin`, `scripts`, `paused`, `focused` 가 있어야 한다.
3. exec 로 `EachFrame` 에서 5초(`diag_tickTime`)마다 `time`, `isGamePaused`, `isGameFocused`, `diag_fpsMin`, `diag_activeScripts` 를 `diag_log` 하게 둔다.
4. exec 로 `(findDisplay 46) createDisplay "RscDisplayInterrupt"` 를 열고, 같은 `EachFrame` 에서 실제 시간 25초 뒤 닫게 한다.
   일시정지 중에는 스케줄러가 멈춰서 닫는 exec 를 따로 보낼 수 없다.
5. 일시정지 동안 `arma_status` 를 5초마다 본다. `linkPhase:'live'`, 같은 `gameGeneration`, `game.paused:true` 와 멈춘 `game.missionTime` 이 15초 넘게 이어져야 한다.

2026-10-15 실측(Arma 3 2.22, 저장소 빌드 `@AHC_ArmaMCP` 하나, 스택 `lobby`):

- 2번: `fpsMin` 100, `scripts` `{spawn:0,execVM:0,exec:0,fsm:1}`, `paused:false`, `focused:true`.
- 5번: 25초 동안 `missionTime` 189.7 고정, `paused:true`, `linkPhase:'live'`, 세대 1 그대로, `lastFrameAgeMs` 최대 4.6초. 데몬 로그에 끊김 줄이 없었다.
  클라 RPT 의 3번 줄은 그동안 `tick` 이 198 에서 223 으로 늘고 `time=189.702` 그대로였다. 일시정지 중에도 `EachFrame` 이 돈다.
- 창에 `WM_ACTIVATEAPP` false 만 보내자 `focused:false` 가 됐지만 게임 시간은 흘렀고 FPS 가 약 56 으로 묶였다. `-autotest` SP 는 비활성이어도 멈추지 않는다.
- Windows 전경 창이 브라우저였는데도 처음에는 `focused:true`, FPS 115 였다. `isGameFocused` 는 전경 창이 아니라 창이 받은 활성 메시지를 따른다.

## 실게임 E2E: 창 4분할

게임 창을 놓을 데몬 하나로 한다. 창 타일러는 데몬 하나에 하나만 돌고 다른 창 배치 도구와 함께 돌리지 않는다.
주 모니터 작업 영역이 2560x1392 이면 칸은 1280x696 이고, 칸 안의 창은 클라이언트 1168x657(16:9), 바깥 창 1184x696 이다.
다른 모니터 칸은 그 모니터 작업 영역의 4분의 1 이다. 창의 렌더 해상도는 `getResolution` 의 앞 두 값으로 본다. 클라이언트 영역과 같아야 한다.

1. 스택 하나에 SP 클라 하나를 띄운다. 창이 띄운 크기와 자리 그대로여야 하고 데몬 로그에 `[tiler] 옮김` 줄이 없어야 한다.
   `windowTiler.single` 을 켰으면 처음부터 왼쪽 위 칸에 칸 크기로 떠야 한다.
2. 다른 스택에 클라 하나를 더 띄운다. 먼저 뜬 창이 왼쪽 위, 나중 창이 오른쪽 위로 가야 한다. `arma_status` 의 `windowTiler` 에서 `slot` 0, 1 을 본다.
   `arma_capture { stack }` 의 `windowRect` 가 칸 안 창 크기여야 하고, 앞 창(foreground)이 바뀌지 않아야 한다.
   나중 창은 데몬 로그에 `창 타일러 칸 크기로 띄움` 과 `칸 배정(띄울 때 정함)` 이 남고, 로딩 화면부터 제 칸에 있어야 하며 `옮김` 줄이 없어야 한다. 두 창 모두 인게임에서 `getResolution` 이 클라이언트 영역 크기여야 한다.
3. 클라 넷이 되게 더 띄운다(스택 하나의 `clients:2` 도 된다). 네 칸이 다 차야 한다. `clients:2` 실행의 `windowLayout.mode` 는 `tiled` 다.
4. 다섯째를 띄운다. 모니터가 둘 이상이면 그 창이 주 모니터 밖에서 가장 왼쪽 모니터의 왼쪽 위(`slot` 4)로 가야 한다.
   모니터가 하나면 옮기지 않고 데몬 로그에 `칸이 없음` 이 한 번 남아야 한다.
5. 한 창을 마우스로 끌어 옮긴다. 데몬 로그에 `손대지 않음` 이 남고 그 창이 칸으로 돌아오지 않아야 한다.
   스크립트로 다른 창을 옮기면서 게임 화면 안을 누른다. 그 창은 `옮김(게임이나 스크립트가 ...)` 이 남고 칸으로 돌아와야 한다.
6. 한 창을 닫는다. 그 칸이 비고, 칸 없던 창이 다음 관찰에서 그 칸을 받아야 한다.
7. 사람이 직접 띄운 Arma 가 함께 떠 있으면 데몬 로그에 `무시: pid <그 pid> 데몬이 띄운 스택 게임이 아님` 이 남고 그 창은 그대로여야 한다.
   `-window` 와 Windows 임시 폴더 아래 `-profiles` 로 직접 띄운 시험 게임은 `발견: <이름> (데몬 없이 띄운 시험 게임)` 이 남고 빈 칸으로 가야 한다.
8. 대상 게임 창이 하나 떠 있을 때 다른 스택에 클라 하나를 `clientExtraArgs: ["-x=1600","-y=900"]` 로 띄운다. 칸 크기로 뜨지 않아 타일러가 로딩 중에 줄인다.
   데몬 로그에 `[tiler] 렌더 해상도: <이름> 창이 게임이 바쁠 때 1600x900 에서 1168x657 로 바뀜` 과 `<이름> 에 지금 창 크기 1168x657 를 알림(WM_SIZE)` 이 남아야 한다.
   인게임 `getResolution` 앞 두 값이 1168x657 이어야 한다. 먼저 뜬 창(인게임에서 옮겨짐)에는 `렌더 해상도:` 줄이 없어야 한다.
9. 인게임에서 `arma_window { width:1920, height:1080, seconds:20 }` 을 부른다. `ok:true` 이고 `getResolution` 앞 두 값이 1920x1080 이어야 한다. 앞 창(foreground)은 그대로여야 한다.
   20초 뒤 데몬 로그에 `크기 요청 끝: ... 시간이 다 됨` 이 남고, 창이 칸으로 돌아가 `getResolution` 이 1168x657 이어야 한다.
   다시 부른 뒤 `release:true` 를 주면 시간이 남아도 바로 칸으로 돌아가야 한다.
10. 창을 0.1초마다 다른 자리로 옮기는 스크립트를 1분 돌린다. 데몬 로그에 `밀려남` 과 `30초 뒤 다시 맞춘다` 가 남고, 스크립트가 끝난 뒤 다음 `retryAt` 에 창이 칸으로 돌아와야 한다.

2026-12-25 크기 요청과 밀려난 창 되돌리기(Arma 3 2.22, 격리 데몬, `windowTiler.stacks` `["wh*"]`, `single` true, 작업 영역 2560x1392, `--modset none`, VR, SP 클라 하나).

- 9번: 1920x1080 을 12초로 요청하자 0.5초 만에 창이 `(0,0) 1936x1119`, `getResolution` 이 1920x1080 이 됐다. 12초 뒤 0.3초 만에 `(96,0) 1184x696`, 1168x657 로 돌아갔다.
  1600x900 을 600초로 요청하고 `release` 를 주자 바로 칸으로 돌아갔다. 요청과 `release` 를 세 번 되풀이하는 동안 앞 창은 그대로였다. 3840x2160 은 거절했다.
- 10번: 스크립트로 한 번 옮긴 창은 0.3초 만에 칸으로 돌아갔다. 0.1초마다 80번 옮기는 동안에는 `칸에 다 안 맞음 ... 30초 뒤 다시 맞춘다` 가 남았고, 30초 뒤 칸으로 돌아갔다.
- 사람이 누른 자리 가르기는 헬퍼의 `GripAt` 에 좌표를 넣어 봤다. 제목 표시줄과 테두리는 그 창으로, 클라이언트 영역은 0 으로 나왔다.
- 공유 데몬 0.5.26 에서 직접 띄운 게임(`-window -x=1280 -y=720`, 모드 없음, 메인 화면)을 `pid` 로 골랐다. 1920x1080 을 10초 요청하자 그 크기가 됐다가 칸으로 돌아갔고, `release` 도 바로 됐다. 앞 창은 그대로였다.
- 5번: 그 게임의 제목 표시줄을 마우스 입력으로 끌었다. `(96,0)` 에서 `(246,120)` 으로 옮겨졌고 `손대지 않음` 이 남았으며 5초 뒤에도 그 자리였다. 그 뒤 `arma_window` 요청은 사람이 옮긴 창이라 거절했다.

2026-12-24 칸 자리로 띄우기와 직접 띄운 시험 게임(Arma 3 2.22, 모니터 셋, 배율 100%). 데몬이 아니라 타일러 코드와 창 헬퍼를 부르는 스크립트로 봤다.
공유 데몬의 게임이 떠 있어서 옮기기 명령은 이 시험이 띄운 게임에만 보냈다.

- 칸 4 `-posX=1288 -posY=727` 과 왼쪽 모니터 칸 5 `-posX=-2552 -posY=-46` 으로 띄운 두 창이 첫 관찰부터 `(1280,696) 1184x696`, `(-2560,-77) 1024x606` 이었다. 옮기기 명령은 없었다.
- 자리 없이 애드온 둘을 실어 띄운 창은 `(0,696)` 에 떴다. 로딩 중 `rsp` 가 200 ms 를 넘었고, 옮기기 명령 5.6초 뒤 칸 4 에 닿아 `맞춤` 이 찍혔다.
- 다른 세션이 직접 띄운 게임을 `데몬 없이 띄운 시험 게임` 으로 찾아 빈 칸을 줬다. `-x=1680 -y=720` 게임의 칸 안 크기는 1024x471(클라이언트 7:3)로 계산됐다. 다른 세션 창이라 실제로 옮기지는 않았다.
- 8초를 넘겨 닿는 경우는 단위 시험으로만 확인했다.

2026-12-24 네 칸 채우기(Arma 3 2.22, 격리 데몬, `windowTiler.stacks` `[]`, 작업 영역 2560x1392, `modset` none, VR).

- 1번: `fa` SP 창이 `(0,461) 1616x939` 그대로였다.
- 2번: `fb` 를 띄우자 `fa` 가 0.3초 뒤 `(96,0) 1184x696` 에 `맞춤` 이 됐다. `fb` 의 게임 창은 처음부터 `(1280,0) 1184x696` 이었다.
- 3번: `fc` 를 `mode` mp, `clients` 2 로 띄웠다. 두 클라의 게임 창은 처음부터 `(96,696)` 과 `(1280,696)`, 크기 1184x696 이었다. `windowLayout.mode` 는 `tiled` 였다.
- `fb`, `fc_c1`, `fc_c2` 에는 `옮김` 줄이 없었고, 네 클라 모두 `getResolution` 앞 두 값이 1168x657 이었다.
- 로딩 전 작은 시작 창(512x256)은 Arma 가 화면 가운데에 띄운다. 타일러는 이 창을 옮기지 않는다.

2026-10-18 실측(Arma 3 2.22, 격리 데몬, `windowTiler.stacks` `["t56*"]`, 주 모니터 2560x1440 배율 100%, 작업 영역 2560x1392, `--modset none`).

- 1번: `t56a` SP 창이 `(0,461) 1616x939` 그대로였다. 로그에 `옮김` 이 없었다.
- 2번: `t56b` 를 띄우자 `t56a` 가 `(0,0) 1280x696`, `t56b` 가 `(1280,0) 1280x696` 으로 갔다. `옮김` 뒤 0.3초와 2.4초에 `맞춤` 이 찍혔다.
  `arma_capture` 이미지가 둘 다 1280x696 이었고 앞 창(foreground) pid 는 띄우기 전과 같았다.
- 3번: `t56c` 에 `--mode mp --clients 2` 로 넷을 채웠다. `windowLayout` 이 `mode:"tiled"`, `size` 1264x657 이었고 클라 둘이 왼쪽 아래, 오른쪽 아래로 갔다.
  서버 콘솔 창은 옮기지 않았다. 클라 2 는 `Addon 'AHC_ArsenalExt' requires addon 'ace_arsenal'` 대화상자(381x159)에서 멈췄고 타일러는 그 작은 창을 옮기지 않았다.
- 6번: `t56a` 를 끄자 `칸 1 비움` 이 찍혔고, 다시 띄운 `t56a` 가 왼쪽 위를 받았다.
- 5번(사람이 끌기)과 4번(다섯째)은 단위 시험으로 갈음했다. 동시 게임 창을 넷으로 묶은 규칙 때문이다.
- 이때 찾은 두 가지를 고쳤다. 시작 화면(512x256, 제목 표시줄 없음)을 전체 화면으로 적었고,
  시작 화면이 닫히고 게임 창이 뜨는 사이 창 수가 2에서 1로 깜빡였다. 이제 게임 프로세스를 센다.

2026-11-02 16:9 칸과 렌더 해상도(Arma 3 2.22, 격리 데몬, `windowTiler.stacks` `[]`, 스택 폴더는 공유 데몬과 다른 곳, 같은 주 모니터, `--modset none`, Stratis).

- 0.5.9 의 칸 1280x696 은 클라이언트 1264x657(1.92:1)이었다. 새 프로필의 `fovLeft/fovTop` 은 1.33333/0.75(16:9)이고 화면 비율 설정은 `Auto (Stretch)` 였다.
  사람이 그 창을 1630x946 으로 다시 끌어 키운 기록이 공유 데몬 로그에 두 번 있었다.
- 1번: `a169` 가 1600x900 으로 떴고 `getResolution` 이 `[1600,900,1020,765,1.77778,0.85,0.75,1.33333]` 이었다.
- 2번: `b169` 를 띄우자 `a169` 가 `(96,0) 1184x696`, `b169` 가 `(1280,0) 1184x696` 으로 갔다. 두 캡처 모두 1184x696 이었다.
  인게임이던 `a169` 는 `getResolution` 이 1168x657 로 바뀌었다. 로딩 중에 줄어든 `b169` 는 인게임이 된 뒤에도 1600x900 그대로였다.
  `b169` 를 인게임에서 한 번 더 옮기자(타일러가 칸으로 되돌림) 1168x657 이 됐다. 그래서 칸에 놓일 클라를 칸 크기로 띄우게 했다.
- 데몬을 새 번들로 다시 띄웠을 때 두 창은 이어받았고 옮기지 않았다.
- 3번 대신 `c169` 를 SP 로 더 띄웠다. 로그에 `[launch] 창 타일러 칸 크기로 띄움: 1168x657` 이 남았고 `Arma3.cfg` 의 창과 렌더 크기가 1168x657 이었다.
  타일러는 자리만 `(96,696)` 으로 옮겼고, 인게임 첫 `getResolution` 이 1168x657, `samplingPercentage` 100 이었다.

2026-12-07 렌더 해상도 맞춤(Arma 3 2.22, 격리 데몬, `windowTiler.stacks` `["mf*"]`, `focusGuard` false, 같은 주 모니터, `--modset none` 에 저장소 빌드 브리지 모드, VR).

- 공유 데몬에서 두 세션이 23초 사이로 게임을 띄웠다. 먼저 뜬 SP 는 혼자라 1600x900 으로 떴고, MP 클라는 서버를 띄우기 전에 칸을 물어 칸 없이 1600x900 으로 떴다.
  타일러가 두 창을 로딩 중에 1168x657 칸으로 줄였고, 인게임 `getResolution` 은 둘 다 1600x900 이었다.
- 재현: 창이 보이자마자 스크립트로 줄이자 인게임 `getResolution` 이 1600x900, 클라이언트는 1168x1508 이었다.
  크기가 그대로인 `WM_SIZE` 를 게시하자 1168x1508 이 됐다. 다시 게시해도 크기는 그대로이고 그 3초의 최대 프레임 시간이 26 ms 에서 42 ms, 49 ms 로 늘었다.
- 헬퍼가 잰 `WM_NULL` 응답은 시작 화면 2805 ms, 게임 창 로딩 1262 ms 와 30 ms 에서 440 ms 사이, 인게임 0 ms 에서 11 ms 였다.
- 8번: `mfa` 를 띄워 인게임으로 간 뒤 `mfb` 를 `-x=1600 -y=900` 으로 띄웠다. 타일러가 `mfa` 를 인게임에서, `mfb` 를 로딩 중에 칸으로 옮겼다.
  16:07:27 에 `mfb_c1 창이 게임이 바쁠 때 1600x900 에서 1168x657 로 바뀜`, 인게임이 된 16:07:32 뒤 16:07:34 에 `알림(WM_SIZE)` 이 남았다.
  두 창 모두 `getResolution` 이 1168x657 이었고 `mfa` 에는 `렌더 해상도:` 줄이 없었다.
- 클릭 좌표는 재지 않았다. 게임은 게시한 `WM_MOUSEMOVE` 를 무시하고(`getMousePosition` 이 그대로) 실제 입력만 읽는다. 시험 내내 사람이 PC 를 쓰고 있어 실제 커서는 움직이지 않았다.

2026-12-05 프로필 화면 비율 고치기(Arma 3 2.22, 격리 데몬, `windowTiler.enabled` false, 새 스택 `asp`, `cli play --mode sp --modset none`).

- 스택 폴더의 클라 프로필 중 0.5.9 의 1264x657 창에서 만들어진 것들이 `fovLeft=1.4429224`(1.924:1)로 남아 있었다. 4:3(`fovLeft=1`)도 있었다.
- 1번(새 프로필): 띄우기 전 `asp_c1.Arma3Profile` 이 `fovTop=0.75;`, `fovLeft=1.3333333;` 두 줄로 만들어졌다.
  인게임 `getResolution` 이 `[1600,900,1360,765,1.77778,0.85,0.75,1.33333,false,0.8]` 였다. 인터페이스 크기는 게임 기본값 0.85 다.
- 2번(틀린 프로필): 프로필을 `fovLeft=1.4429224`, `uiTopLeftX=0.15348101`, `IGUIScale=1` 로 바꾸고 다시 띄웠다.
  데몬 로그에 `프로필 화면 비율 고침: asp_c1 1.924:1` 이 남았고 프로필이 `fovLeft=1.3333333`, `uiTopLeftX=0.125`, `uiBottomRightX=0.875` 가 됐다.
  `getResolution` 이 `[1600,900,1200,900,1.77778,1,0.75,1.33333,false,0.8]` 였다. 인터페이스 영역은 화면 높이의 4:3 상자(1200x900)다.

## 실게임 E2E: 포커스 가드

공유 데몬과 스택 폴더가 다른 격리 데몬에서 확인한다.
시험 스택은 공유 데몬의 창 배치 대상에서 뺀다.
키는 시험용으로 만든 빈 창에만 보낸다.
사람의 입력이 20초 넘게 없을 때만 시험 창을 앞으로 가져온다.
키를 보내기 직전에 앞 창의 pid 를 확인한다.
끝나면 앞 창과 커서 자리를 되돌린다.
이미 게임이 멈췄다면 추가 실행을 멈추고 해당 클라의 RPT 와 같은 이름의 `FROZEN*.mdmp` 를 확인한다.
같은 실행의 두 덤프에서 `rvMain` 이 모두 `win32u!NtUserSendInput` 에 있는지 본다.
`No alive` 만으로는 어떤 호출에서 멈췄는지 알 수 없다.

1. `windowTiler.enabled` 를 켜고 `focusGuard` 는 생략한다.
   `cli play --stack <id> --mode mp --clients 2 --modset none` 으로 창 둘을 띄운다.
   창을 뒤에 두고 30초 동안 데몬 로그에 비활성 알림 요청이 없는지 본다.
2. 클라마다 `EachFrame` 에서 `isGameFocused` 가 바뀐 시각과 5초 간격의 `diag_frameNo` 를 RPT 에 남긴다.
   `findDisplay 46` 에 `KeyDown` 이벤트 처리기를 붙여 키 번호와 포커스도 기록한다.
   두 창 모두 프레임 번호가 계속 늘어나는지 확인한다.
3. 직접 켠 경우를 확인하려면 `focusGuard: true` 로 격리 데몬을 다시 시작한다.
   뒤에 있고 응답이 빠른 두 창에 각각 비활성 알림 요청이 한 번만 남아야 한다.
   두 창이 뒤에 있는 30초 동안 추가 요청이 없어야 한다.
   처리 완료를 확인하지 못했다는 경고가 나오면 그 게임이 종료될 때까지 두 창 모두에 요청이 없어야 한다.
4. 한 게임을 앞으로 가져왔다가 다른 창으로 전환한다.
   RPT 에서 해당 게임의 `isGameFocused` 변화를 확인한다.
   뒤로 간 창에만 응답 확인 뒤 한 번 더 요청해야 한다.
   두 창의 프레임 번호가 계속 늘어나는지 확인한다.
5. 뒤에 있는 두 게임의 `isGameFocused` 가 `false` 인지 확인한다.
   시험용 빈 창에 F13 을 보낸다.
   두 게임 모두 RPT 에 `KeyDown 100` 이 남지 않아야 한다.

이전 버전의 실측(2026-10-18, Arma 3 2.22, 주 모니터 2560x1440, `--modset none`).

- 가드 없는 공유 데몬 0.5.6, 스택 `llm4` SP: 뒤에 있는 창에 `WA_ACTIVE` 를 넣자 20 ms 안에 `isGameFocused` 가 `true` 가 됐고,
  자기 빈 창에 보낸 F13 을 그 창이 `KeyDown 100` 으로 받았다. `WA_INACTIVE` 를 넣자 14 ms 안에 `false` 가 됐고 다음 F13 은 받지 않았다.
  그 전 8분 동안 눌린 채 남아 매 프레임 `KeyDown 56` 을 내던 Alt 도 이때 풀렸다.
- 같은 창에 `WA_INACTIVE` 를 18초 동안 100번 넣어도 FPS 가 56.3 에서 55.9 였고 창 자리와 크기는 그대로였다.
- 가드 있는 격리 데몬, 스택 `t90a`: SP 클라 하나를 12분, mp 클라 둘을 20분 넘게 뒤에 두는 동안 사람이 터미널에 계속 키를 쳤다.
  그동안 뒤에 있는 창에 기록된 `KeyDown` 은 없었다. 사람이 창을 앞으로 가져와 누른 키만 `focused=true` 로 남았다.
  Alt+Tab 으로 떠난 창에 눌린 채 남은 Alt 는 `KeyDown 56` 세 번(0.2초) 뒤 멈췄다.
  이때 빌드는 `PostMessage` 로 알리고 앞으로 온 창에 활성 알림을 다시 보냈다. 그 활성 알림이 화면 보호기 저장값을 덮고,
  늦게 처리되면 떠난 창을 다시 켤 수 있어 `SendMessageTimeout` 으로 바꾸고 활성 알림을 뺐다.
- 바꾼 빌드로 격리 데몬을 다시 띄우자 떠 있던 클라 둘을 이어받아 바로 비활성 알림을 보냈다. 헬퍼에 `deact` 를 직접 넣으면
  두 창 모두 `ok:true`(게임이 처리를 마침)였고, 같은 창을 곧바로 다시 넣으면 `why:"queued"` 로 겹쳐 넣지 않았다.
- 마지막 빌드(헬퍼가 알림을 따로 도는 스레드에서 보내고 활성 알림을 안 보냄)로 SP 클라 하나를 새로 띄웠다. 뒤에 있는 동안
  `isGameFocused` 는 `false` 였고, `deact` 를 직접 넣으면 `ok:true` 였으며 데몬 로그에 실패 줄이 없었다.
- 이 PC 는 화면 보호기 프로그램이 없어 `SPI_GETSCREENSAVEACTIVE` 가 늘 0 이었다. 화면 보호기 되돌리기는 실게임으로 보지 못했다.

## 실게임 E2E: 켜지는 게임의 키 가로채기

사람이 다른 창에 글을 치는 동안 시험 게임이 켜져도 키가 들어가지 않는지 본다. 키는 횟수만 센다. 어떤 키인지는 적지 않는다.

1. 앞 창의 pid 와 창 클래스를 15 ms 마다 적는 관찰기를 돌린다.
2. 데몬을 띄우고 `-profiles` 가 Windows 임시 폴더 아래인 클라와 전용 서버를 번갈아 여러 번 켠다. 프로파일링 exe 도 켠다.
   앞으로 나온 게임마다 데몬 로그에 `쓰던 창을 앞으로 되돌림` 이 남고 앞 창이 직전 창이어야 한다.
   격리 데몬은 직접 띄운 게임을 보지 않는다. 격리 데몬으로 할 때는 `cli play --mode mp` 로 띄운다.
3. 미션에서 `findDisplay 46` 의 `KeyDown` 횟수를 `isGameFocused` 값마다 나눠 1초마다 RPT 에 남긴다.
   브리지 모드 없이 띄운 클라를 뒤에 두고 다른 창에 키를 친다. 횟수가 모두 0 이고 `isGameFocused` 가 `false` 여야 한다.
   사람 입력이 20초 넘게 없을 때 시험용 빈 창을 앞에 두고 F13 을 보내도 된다.
4. 브리지 모드를 실은 클라로 3번을 한다. 데몬 로그에 비활성 알림을 보냈다는 줄이 없고 횟수가 0 이어야 한다.
5. 켜진 지 3초가 지난 게임 창을 직접 누른다. 그 창이 앞에 남아야 한다.

2026-12-24 결과(Arma 3 2.22, Windows 11, 다른 세션의 게임과 서버 5~8개가 함께 돌던 PC, `ForegroundLockTimeout` 최댓값).

- 고치기 전: 8분 동안 새 클라 9개와 서버 3개가 켜진 지 0~2초에 `#32770` 창으로 앞 창이 됐다.
  모드 없이 띄운 클라는 한 번도 앞에 온 적이 없는데 `isGameFocused` 가 `true` 였고 75초 동안 다른 창에 친 `KeyDown` 118번을 받았다.
- 2번: 직접 띄운 서버 3번, 클라 2번, 프로파일링 클라 2번이 두 번씩 앞으로 나왔고 14번 모두 0~76 ms 에 되돌렸다.
  번들로 띄운 격리 데몬의 서버와 클라도 두 번씩 나왔고 4번 모두 되돌렸다.
- 3번: 모드 없는 클라 둘에 비활성 알림이 한 번씩 나갔다. 사람이 친 키 신호 58번과 F13 20번에 `KeyDown` 은 0번이었다.
- 4번: 알림은 나가지 않았고 F13 20번에 `KeyDown` 은 0번이었다.
- 5번: 게임 대신 작은 시험 창으로 했다. 되돌린 뒤 누르자 앞에 남았고 헬퍼가 `picked` 를 보냈다.
- 뒤에 있는 게임의 FPS 는 `isGameFocused` 가 `true` 일 때 111, `false` 일 때 약 56 이었다.
- WMI 로 명령줄을 읽으면 프로세스 하나에 약 1초가 걸려 헬퍼의 첫 관찰이 7초 늦었다. `NtQueryInformationProcess` 로 바꾼 뒤 관찰 간격은 약 0.3초였다.

## 실게임 E2E: 게임 메시지 창

시작 화면의 애드온 경고 창을 daemon 이 알아보고 누르는지 본다. 공유 데몬을 두고 격리 데몬 하나로 한다.
격리 데몬 설정의 `windowTiler` 는 `{ "enabled": false, "stacks": ["<시험 스택 패턴>"], "focusGuard": false, "dismissDialogs": true }` 로 둔다.

경고는 없는 애드온을 요구하는 시험 PBO 로 만든다. `config.cpp` 하나만 든 PBO 면 된다(접두어 `arma_mcp_dlgtest`).

```cpp
class CfgPatches {
    class arma_mcp_dlgtest {
        units[] = {}; weapons[] = {}; requiredVersion = 0.1;
        requiredAddons[] = {"arma_mcp_missing_dep_test"};
    };
};
```

1. `cli play --stack <id> --mode mp --modset none --test-mod <PBO> --kill` 로 띄운다. 서버와 클라가 각자 메시지 창을 띄운다.
   daemon 로그에 `[tiler] 메시지 창: <id> 서버` 와 `메시지 창 닫힘(데몬이 '확인' 버튼을 누름)` 이 남고, 클라도 같은 두 줄이 남아야 한다.
   결과는 `ok:true`, `phase:"in-game"` 이고 `gameDialogs` 두 항목이 `dismissed`, `missingAddon:"arma_mcp_missing_dep_test"` 여야 한다.
2. 같은 실행을 SP(`--mode sp`)로 한다. `-autotest` 클라는 메시지 창 없이 RPT 에 `Warning Message:` 만 남긴다.
   시작 화면 창(`#32770`, 버튼 10개)을 메시지 창으로 기록하지 않아야 한다.
3. 설정을 `"focusGuard": true, "dismissDialogs": false` 로 바꿔 데몬을 다시 띄우고 1번을 한다.
   서버 부팅 대기가 60초를 기다리지 않고 끝나야 하고, `error` 에 그 창의 본문과 버튼이 있고 `gameDialogs` 가 `open` 이어야 한다.
   그 상태에서 `arma_status { stack, waitFor:"dedicated" }` 는 바로 끝나고 `wait.blockedByDialog` 가 그 창이어야 한다.
4. 끝나면 `cli kill --stack <id>` 로 끄고 `~/.arma-mcp/stacks/<id>` 를 지운다.

2026-12-04 실측(Arma 3 2.22, 격리 데몬, 스택 `dlgt`, `--modset none` 에 브리지 모드 하나).

- SP(`-autotest`): RPT 에 `Warning Message: Addon 'arma_mcp_dlgtest' requires addon 'arma_mcp_missing_dep_test'` 가 두 번 남았고 메시지 창은 뜨지 않았다.
  시작 화면 창이 `#32770`(제목 표시줄 없음, 글 없는 버튼 10개)이라 첫 빌드가 이것을 메시지 창으로 잘못 봤다. 모양 검사를 넣어 고쳤다.
  고친 빌드로는 SP 를 다시 돌리지 않았고, 아래 mp 실행에서 서버와 클라의 시작 화면 창을 기록하지 않은 것으로 확인했다.
- mp, 누르기 켬: 서버 창을 처음 본 뒤 0.32초, 클라 창을 처음 본 뒤 0.29초에 닫혔다. 서버 부팅부터 인게임까지 72.7초였다.
  서버 메시지 창은 `Button` id 2, `Static` id 20(아이콘), `Static` id 65535(본문)였다. 버튼 글은 Windows 언어를 따라 `확인` 이었다.
- mp, 누르기 끔: 서버 부팅 대기가 3.8초에 `게임이 Windows 메시지 창에 멈춰 기다리지 않았다` 로 끝났다(이전에는 60초 뒤 부팅 패턴 미감지).
  `arma_status(waitFor:"dedicated", timeoutMs:20000)` 는 `elapsedMs:0` 으로 끝나고 `blockedByDialog` 를 실었다.
- 같은 PC 에 다른 스택 게임 여섯이 떠 있었다. 격리 데몬은 `stacks` 패턴 밖이라 그 창을 보지 않았다.

## 실게임 E2E: 게임 크래시

daemon 이 크래시를 알리고, 덤프를 풀고, Crash Reporter 창을 닫는지 본다. 공유 데몬을 두고 격리 데몬 하나로 한다.
격리 데몬 설정의 `windowTiler` 는 `{ "enabled": false, "stacks": ["<시험 스택 패턴>"], "external": false }` 로 둔다.

1. SP 로 띄우고 미션 폴더에 `#include "no_such_file.hpp"` 한 줄이 든 `bad.sqf` 를 둔 뒤 `cli exec 'preprocessFile "bad.sqf"' --timeout 30s` 를 부른다.
   엔진이 스스로 멈춘다. exec 가 30초를 기다리지 않고 종료 코드 1 로 끝나고 stderr 에 없는 파일의 이름이 나와야 한다.
   `cli crash` 의 요약에 `ErrorMessage` 줄이, 그다음 줄에 `Preprocessing file: ...bad.sqf at 1` 이 있고, 호출 스택이 `RtlUserFiberStart` 까지 이어져야 한다.
2. 몇 초 뒤 화면에 Crash Reporter 창이 없고 `cli crash --json` 의 `window` 가 `dismissed` 여야 한다.
   클라 폴더의 `CrashReporter.log` 끝이 `User canceled Crash Report!` 이고 `Sending Crash Report!` 가 없어야 한다.
3. 로딩 중에 크래시시킨다. 시험이 띄운 게임 프로세스에 `CreateRemoteThread` 로 주소 `0x10` 을 실행하게 하면 된다. 다른 게임의 pid 를 넣지 않게 명령줄을 먼저 확인한다.
   `cli play` 가 `--deadline` 을 기다리지 않고 끝나고 오류에 크래시 요약이 있어야 한다.
4. mp 로 띄우고 `cli wait rpt <안 뜨는 패턴> --source server` 와 `cli wait sqf false` 를 거는 동안 서버를 크래시시킨다.
   둘 다 바로 종료 코드 1 로 끝나고 크래시를 알려야 한다. 서버는 창이 없어 `window` 가 `none` 이다. 클라가 남아 있어도 그 뒤 `exec` 실패에 크래시가 붙어야 한다.
5. 떠 있는 MCP 세션에서 그 스택에 아무 도구나 두 번 부른다. 첫 결과에만 `gameCrash` 가 있어야 한다.
6. 데몬 없이 `-window -profiles=<임시 폴더 아래>` 로 띄운 게임을 크래시시킨다. 기본 파이프를 가진 daemon 이 1.5초 뒤 창을 닫고 스택 `~external` 로 기록해야 한다.
7. 사람이 켠 게임과 다른 데몬이 맡은 게임의 창은 `그대로 둠` 이 남고 닫히지 않아야 한다.

2026-12-30 실측(Arma 3 2.22, 격리 데몬, `--modset none` 에 브리지 모드 하나, VR). 다른 세션의 게임 셋에서 다섯이 함께 떠 있었다.

- 1번: exec 가 3.4초에 끝났다. 요약은 `게임 엔진이 치명 오류로 스스로 멈춤: Include file ...\no_such_file.hpp not found` 였고 호출 스택 22칸이 모두 풀렸다.
- 2번: `CrashReporter.exe` 는 뜨고 3~6초 뒤에야 창을 보였다. 창은 0.2~0.3초 보였다 사라졌다. mdmp 는 그 프로세스가 뜨기 전에 다 써져 있었다.
  창은 뜰 때 앞 창을 빼앗았고, 닫히자 앞 창이 원래 창으로 돌아갔다.
- 3번: 크래시시킨 뒤 2.1초에 `play` 가 끝났다. 고치기 전 빌드는 죽은 게임을 한도인 35초까지 기다렸다.
- 4번: `wait rpt` 는 3.5초, `wait sqf` 는 1.6초 만에 끝났다. 서버 크래시는 창 없이 0.3초 만에 기록됐고 덤프를 푸는 데 0.03초 걸렸다.
  서버의 Crash Reporter 는 스스로 보고서를 보냈다(`Report Result: - SUCCESS`). daemon 이 막지 않는다.
- 6번: 범위를 시험 폴더로 좁힌 `WindowTilerService` 스크립트로 했다. 기본 파이프를 가진 데몬이 다른 세션의 게임을 보고 있었기 때문이다.
  0.5.28 로 바꾼 공유 데몬은 켜진 지 2초 만에, 다른 격리 데몬의 게임이 남긴 창 2개를 닫고 `~external` 로 기록했다. 떠 있던 다른 세션의 게임은 그대로였다.
  그 두 게임은 RPT 와 덤프가 이미 지워져 있어 요약이 `예외를 못 읽음` 이었다.
- 7번: 격리 데몬은 다른 데몬 게임의 창 2개를 그대로 뒀다. 사람이 켠 게임은 단위 시험으로만 확인했다.
- 앞서 다른 시험에서 난 크래시의 덤프도 풀었다. 시험용 DLL 이 낸 것은 `tstfix_x64.dll+0x154b` 와 직전 `callExtension` 이, DirectX 오류로 멈춘 것은 `CreateRenderTargetView failed` 가 나왔다.

## 실게임 E2E: 메인 화면 연결 창

호스트 CLI 설정을 건드리지 않도록 `CLAUDE_CONFIG_DIR` 과 `CODEX_HOME` 을 임시 폴더로 준 환경에서 게임을 직접 띄운다. 그 환경은 DLL 이 실행하는 CLI 까지 이어진다.
`-mod` 에는 `dist\release\@AHC_ArmaMCP` 의 절대 경로를 준다. 상대 경로를 주면 게임 폴더 기준으로 찾아 모드가 빈 채로 뜬다.
Arma 는 메시지로 보낸 클릭을 받지 않는다. 화면 도구로 누를 때는 실제 커서로 보낸다.

| 시험 | 방법 | 확인할 것 |
|---|---|---|
| 메인 화면 줄 | 게임을 띄운다. `-skipIntro` 있을 때와 없을 때 모두 | SITREP 바로 위에 뜬다. 연결되면 "연결됨" 으로 바뀌고 흐려진다 |
| 연결 | 연결을 누른다 | `connect.log` 에 marketplace list, add, install, list 가 차례로 남고 연결됨이 된다 |
| 기존 등록 | `ahc` 마켓플레이스를 다른 주소로 등록해 두고 연결한다 | add 를 부르지 않고 등록을 그대로 둔다 |
| 해제 | 해제를 누른다 | uninstall 뒤 체크 칸으로 돌아온다. 마켓플레이스는 남는다 |
| 복사 | 복사를 누른다 | 클립보드에 한글이 그대로 들어간다 |
| 실패 | 없는 저장소를 받게 하거나 네트워크를 끊는다 | 오래 멈추지 않고 실패 화면과 CLI 원문이 뜬다. 원문에 사용자 이름이 없다 |
| 진행 | 느린 `claude.cmd` 대역을 Path 앞에 둔다 | 단계 글과 막대가 움직이고 `.cmd` 호스트도 실행된다 |
| 준비 필요 | `ARMA_MCP_CONNECT_HIDE=node,git` | Node.js, Git 줄과 받기가 뜬다 |
| 앱 없음 | `ARMA_MCP_CONNECT_HIDE=claude,codex` | Claude Code, Codex 줄과 받기가 뜬다 |
| 확장 막힘 | DLL 없이 PBO 만 든 모드로 띄운다 | BattlEye 안내와 닫기만 뜬다 |
| 미션에서 호출 | 미션 안에서 `"arma_mcp" callExtension ["connectRun", ["claude"]]` 와 `["copySay", [controlNull]] call AHC_ArmaMCP_fnc_connectAction` | 모두 `err:denied` 이고 `connect.log` 에 `refused ...: called in mission` 이 남는다. 클립보드가 안 바뀐다 |
| 브리지 회귀 | 같은 빌드로 `arma-mcp play --modset none` | 모드 하나로 인게임까지 들어가고 RPT 오류가 없다 |

`ARMA_MCP_CONNECT_HIDE` 는 시험 전용이다. 쉼표로 나눈 이름을 찾지 못한 것으로 친다.

## 실게임 E2E: default 스택 에이전트 프로필

default 스택 게임을 끄고 켜므로 다른 세션이 default 스택을 쓰는 동안에는 돌리지 않는다(`arma_status.stacks[default].processes`).
돌리기 전에 사용자 문서 폴더의 `Arma 3\Arma3.cfg` 와 사용자 `.Arma3Profile` 의 수정 시각을 적어 둔다.

| # | 실행 | 기대 |
|---|---|---|
| 1 | `arma_play { mode:"sp", modset:"none" }` | 클라 RPT 첫 줄 명령줄에 `-profiles=<stacks.root>\default\client1`, `-name=default_c1`, `-window` 가 있다. RPT 가 `client1\` 에 생기고 `newRpt.path` 가 그 파일이다 |
| 2 | 1 이 도는 동안 `arma_status`, `arma_exec { code:"profileName" }` | `newestRpt` 와 `config.rptDir` 이 `client1\` 이다. exec 가 `"default_c1"` 을 돌려준다 |
| 3 | 1 을 `arma_kill` 로 끈다 | 사용자 `Arma3.cfg` 와 사용자 프로필의 수정 시각이 그대로다 |
| 4 | `arma_play { mode:"mp", clients:1, roles:["<역할 설명>"] }` | 서버 RPT 의 `[ArmaMCP] autoSelectRole` 줄이 `name=default_c1` 로 지정을 찾는다 |
| 5 | 사람이 런처로 게임을 켜 메인 메뉴에서 붙인다 | `arma_status.newestRpt` 가 `%LOCALAPPDATA%\Arma 3` 의 새 RPT 이고 `arma_rpt_errors` 가 그 파일을 읽는다 |
| 6 | `arma_launch { extraArgs:["-name=<사용자 프로필 이름>"], dryRun:true }` | `argString` 에 `client1` 과 `-window` 가 없다 |

아직 실게임으로 돌리지 않았다. 처음 돌리면 결과를 이 아래에 적는다.

## 실게임 E2E: 새 프로필의 메인 메뉴

쓴 적 없는 스택 이름으로 돌린다. 프로필 폴더가 이미 있으면 환영 창이 원래 안 뜬다.

| # | 실행 | 기대 |
|---|---|---|
| 1 | `arma_launch { stack:"<새 이름>", modset:"none" }` (미션 없음) | 메인 메뉴에 환영 창도 `Mission '3\Arma3_x64.exe' not found` 창도 없다. 데몬 로그에 `환영 창이 뜨지 않게 프로필에 적음` 이 있다 |
| 2 | 1 의 클라 RPT 첫 줄 | 게임 경로가 큰따옴표 안에 있다 |
| 3 | `arma_play { stack:"<새 이름 2>", mode:"mp", modset:"none" }` | 클라가 인게임까지 간다 |
| 4 | 변수가 든 `vars.Arma3Profile` 을 새 스택 자리에 넣고 3 을 돌린 뒤 클라에서 `saveProfileNamespace` | 있던 변수가 모두 남고 `BIS_welcomeScreenShown` 이 1 이다 |
| 5 | 데몬 없이 `arma3_x64.exe -window -profiles=<임시 폴더 아래 새 폴더> -autotest=<cfg>` 를 이 애드온과 RHS(AFRF, USAF)로 띄운다. `ARMA_MCP_GAME_PIPE` 에는 없는 파이프 이름을 준다 | RHS 의 "Red Hammer Studios: Escalation" 창 없이 미션이 시작된다. RPT 에 `niby uruchamia sie`(RHS 가 창을 띄울 때 남기는 줄)가 없다 |
| 6 | 5 를 애드온 없이, `markWelcomeSeen` 으로 적은 프로필로 띄운다 | 5 와 같다 |
| 7 | 5 를 임시 폴더 밖 `-profiles` 로, `ARMA_MCP_GAME_PIPE` 와 `-autotest` 없이 띄운다 | 사람이 켠 게임으로 보므로 RHS 창이 그대로 뜬다 |

2026-12-24 결과(Arma 3 2.22, 격리 데몬, `windowTiler.enabled` false, `dist\release\@AHC_ArmaMCP`).

- 대조: 모드 없이 직접 띄운 새 프로필은 메인 메뉴에 환영 창이 떴고, 같은 조건에 값을 적은 프로필은 메인 메뉴만 나왔다.
  게임 경로를 따옴표 없이 띄우면 `Mission '3/arma3_x64.exe' not found` 창이 떴다.
- 1번과 2번: 메인 메뉴에 두 창이 모두 없었다. RPT 첫 줄의 게임 경로가 큰따옴표 안에 있었다.
- 3번: `--clients 2` 로 35초에 인게임까지 갔다. 두 클라 모두 로그에 `환영 창이 뜨지 않게 프로필에 적음` 이 남았다.
- 4번: 변수 240개가 든 프로필이 241개가 됐고 값이 1 이었다. `igui_grid_*`, `gui_grid_*` 48개는 게임이 이번 창 비율로 다시 계산해 바뀌었다.
- 서버를 클라보다 45초 늦게 띄워도 클라는 로고 화면에서 기다렸다가 접속했다. 따옴표와 환영 창 값은 여기에 영향이 없었다.
- 5번 대조: 0.5.24 애드온은 20초에 RHS 창이 떴고 그 뒤 46초 동안 미션이 시작되지 않았다.
- 5번: 고친 애드온은 24초에 미션이 시작됐다. 다른 모드의 메인 메뉴가 든 모드셋에서도 창 없이 52초에 시작됐다. 두 값이 1 과 true 였다.
  preStart 에서 넣은 값은 메인 메뉴가 열릴 때 비어 있어 창이 떴다. 메인 메뉴의 우리 줄이 로드될 때 넣으면 RHS 의 onLoad 보다 먼저 들어간다.
- 6번: 22초에 미션이 시작됐다. 7번: RHS 창이 떴다.
- 남은 문제: 자동 접속이 풀려 메인 메뉴에 남는 클라가 있다. 남아 있던 클라 RPT 165개 중 9개가 그랬고, 환영 창을 이미 본 프로필에서도 있었다. 무엇이 푸는지는 모른다.

## 실게임 E2E: 웹 브라우저 허용을 묻는 창

"본 시나리오는 내장 웹 브라우저를 사용합니다. 허용하시겠습니까?" 창이 데몬이 띄운 클라에 뜨지 않는지 본다.
쓴 적 없는 스택 이름으로 돌린다. 한 번 답한 프로필에는 창이 원래 안 뜬다.
시험 미션은 `description.ext` 에 `type = 106; allowExternalURL = 1;` 컨트롤 클래스를 둔다. `allowExternalURL` 이 없으면 외부 주소를 열지 않아 창도 안 뜬다.
인게임에서 `createDisplay "RscDisplayEmpty"` 위에 그 컨트롤 둘을 `ctrlCreate` 로 만들고, 하나는 `ctrlWebBrowserAction ["OpenDataAsURL", <html>]` 로,
하나는 `ctrlSetURL "http://oldman-online.bistudio.com/rules.html"`(게임이 기본으로 허용하는 주소)로 연다.
답하기 전에는 두 컨트롤이 모두 검고 `PageLoaded` 이벤트가 오지 않는다. 그 주소의 서버가 응답하지 않아도 첫 컨트롤로 판정할 수 있다.

| # | 실행 | 기대 |
|---|---|---|
| 1 | `arma_play { stack:"<새 이름>", mode:"mp", clients:2, modset:"none", mission:"<시험 미션>" }` 뒤 클라에서 브라우저를 열고 `arma_capture` | 창이 없고 첫 컨트롤에 페이지가 보인다. 첫 컨트롤의 `PageLoaded` 가 온다. 데몬 로그에 클라마다 `웹 브라우저 허용을 묻는 창이 뜨지 않게 프로필에 적음` 이 있다 |
| 2 | 1 을 `mode:"sp"` 로, 다른 새 스택에서 | 1 과 같다 |
| 3 | 이 기능이 없는 버전(0.5.26)으로 새 스택에 SP 를 띄우고, 데몬을 바꾼 뒤 같은 스택을 `killRunning` 으로 다시 띄운다 | 2 와 같다. 막 끈 게임이 프로필을 잠그고 있어도 `허용 적기 실패` 경고가 없다 |

2026-12-30 결과(Arma 3 2.22, 격리 데몬, `windowTiler.enabled` false, `dist\release\@AHC_ArmaMCP` 하나, VR).

- 대조: 0.5.26 으로 띄운 새 프로필은 멀티에서 창이 떴고(단추 `NO, REMEMBER IN SERVER`, `YES, REMEMBER IN SERVER`) 두 컨트롤이 모두 검었다.
- 1번과 2번: 창이 없고 첫 컨트롤의 페이지가 떴다. 스택 포트 3452 의 두 클라 프로필에 `…0100007FFFFF00000d7c=1` 이 있었다.
- 3번: 창이 없고 첫 컨트롤의 페이지가 떴다. 게임을 끈 뒤 프로필 잠금은 1.8초 더 갔다.
- 프로필 값 `2` 는 거부다. 0.5.26 에서 `wBrowserSP=2` 와 서버 키 `2` 로 띄우면 창 없이 두 컨트롤이 검은 채로 남았다.
- 둘째 컨트롤의 외부 페이지는 그 주소의 서버가 응답하지 않아 모든 실행에서 열리지 않았다. 외부 페이지가 그려지는 것은 보지 못했다.

## 실게임 E2E: Eden 에디터 브리지와 `arma_eden_*`

전제: 이 기능이 든 PBO(`fn_initEditor`, `fn_stopEditor`, `Cfg3DEN >> EventHandlers`)와 데몬. DLL 은 바뀌지 않았다.
`dist\release\@AHC_ArmaMCP` 하나만 실어 BattlEye 없이 띄우고 메인 화면에서 에디터를 연다. 격리 데몬이면 그 파이프로 띄운다.
사람이 에디터에서 만든 것을 툴이 바꾸므로, 시험은 빈 새 미션이나 시험용으로 복사한 미션에서 한다.

아직 아무도 실게임으로 보지 않은 것이다. 각 단계의 결과와 RPT 근거를 이 표 아래에 적는다.

| # | 실행 | 기대 | 실패하면 |
|---|---|---|---|
| 1 | Stratis 로 에디터를 연다 | RPT 에 `[ArmaMCP] editor bridge starting on Stratis (, gen 1)` 이 한 줄. `onTerrainNew` 와 `onMissionNew` 가 같은 프레임이면 줄이 하나, 아니면 둘이고 gen 이 오른다 | 줄이 없으면 `Cfg3DEN` 클래스가 병합되지 않았다. `configFile >> "Cfg3DEN" >> "EventHandlers" >> "AHC_ArmaMCP"` 를 디버그 콘솔에서 본다 |
| 2 | `arma_status` | `linkPhase:"live"`, `bridgeReady:true`, `mission.editor:true`, hints 에 에디터 안내 | `pre-bridge` 에 머물면 에디터에서 `EachFrame` 이 돌지 않거나 `status` 가 접속을 못 본다 |
| 3 | `arma_exec { code:"[is3DEN, isServer, isMultiplayer]" }` | `ARRAY: [true,...]`. **`isServer` 값을 여기에 적는다** | 결과가 오지 않으면 에디터에서 `ExtensionCallback` 이 안 불린다. DLL 의 `poll` 이 프레임을 돌려주게 바꾸는 후속 작업이 필요하다 |
| 4 | `arma_exec { code:"1", mode:"all" }` | `ERROR: mode 'all' is unavailable in the Eden editor (use server)` | |
| 5 | 에디터에 물체 몇 개를 놓고 `arma_eden_scene {}` | 놓은 것이 모두 나온다. `size` 가 사물 크기와 맞고 땅에 놓은 것은 `ground` | `size` 가 0 이면 에디터 엔티티의 `boundingBoxReal` 이 다르다. `z.attr` 와 `z.bottom` 의 관계를 적는다 |
| 6 | 콘크리트 벽 하나의 id 로 `arma_eden_place { items:[{ class:"Land_CncBarrier_F", beside:{ id, side:"front" } }] }` | 벽 앞에 맞닿아 놓이고 `ground`. `overlaps` 에 그 벽이 없다. 에디터에서 새 물체가 선택돼 있다 | 겹치면 `create3DENEntity` 뒤 `rotation` 이 먹지 않았거나 크기 측정(`createSimpleObject`)이 다르다 |
| 7 | 탁자 위에 `arma_eden_place { items:[{ class:"Land_Can_V3_F", on:<탁자 id> }] }` | 캔이 탁자 윗면에 있고 `ground`(탁자가 표면) | 뜨거나 묻히면 `set3DENAttribute "position"` 의 z 가 ATL 이 아니다. 실제 기준을 적는다 |
| 8 | 경사진 곳에 건물을 `at:[x,y]` 로 | `sunk` 와 `slope` 가 함께 나온다 | |
| 9 | Ctrl+Z 한 번, 또는 `arma_eden_edit { undo:1 }` | 7 에서 만든 캔만 사라진다(실행 취소 한 단계) | 여러 단계로 쪼개지면 `collect3DENHistory` 가 `isNil` 안에서 묶지 못한다 |
| 10 | `arma_eden_edit { ops:[{ id:<6의 벽>, turn:90 }, { id:<다른 것>, by:[0,3] }] }` | 둘 다 바뀌고 Ctrl+Z 한 번에 둘 다 되돌아간다 | |
| 11 | `arma_eden_look { ids:[...], views:["iso","top","front"] }` | 이미지 셋. `labels` 의 비율이 이미지 속 물체 자리와 맞다. 끝나면 카메라가 처음 자리다 | 첫 이미지가 옮기기 전 화면이면 `delayMs` 를 늘린다 |
| 12 | 없는 클래스 `B_MRAP_01` 로 place | 아무것도 만들지 않고 `candidates` 에 `B_MRAP_01_F` 가 있다 | |
| 13 | 미리보기(Play) 를 누른다 | RPT 에 `editor bridge stopped for preview` 뒤 `server bridge starting`. `arma_status` 의 `mission.editor:false` | 미리보기 브리지가 안 뜨면 `AHC_ArmaMCP_serverInit` 이 남았다(에디터가 missionNamespace 를 미리보기에 넘긴다) |
| 14 | 미리보기를 끝낸다 | `editor bridge starting ... gen N+1`, `mission.editor:true`. `arma_eden_scene` 이 다시 된다 | 미리보기의 `EachFrame` 이 남아 `poll` 이 두 번 돌면 RPT 의 `[EXEC] result` 가 겹친다. 그때 `fn_initServer` 의 처리기에도 세대 확인을 넣는다 |
| 15 | 다른 미션을 연다(`MissionLoad`) | 연결이 다시 서고 gen 이 오른다. RPT 에 매 프레임 오류가 없다 | |
| 16 | 에디터를 닫고 메인 화면으로 | 15초 안에 `linkPhase` 가 `none` 이나 `pre-bridge`. 메인 화면 연결 창이 그대로 동작한다 | |
| 17 | 회귀: 같은 PBO 로 `arma-mcp play --modset none` | 미션 브리지가 전과 같다. RPT 오류가 없다 | |
| 18 | `arma_eden_find { kind:"module", query:"<패널에 보이는 모듈 이름>" }` 와 `{ kind:"object", query:"<패널의 빈 물체 이름>" }` | 자산 패널에 보이는 이름과 경로로 나온다. 에디터에만 있는 모듈(Zeus 목록에 없는 것)이 나오고 `zeus:false` 다. 첫 호출 `exec.durationMs` 를 적는다 | 패널에 없는 것이 섞이거나 있는 것이 빠지면 그 클래스의 `scope`, `scopeCurator`, `editorCategory` 를 적어 색인 기준을 고친다 |
| 19 | 18 의 결과 `place` 를 그대로 `arma_eden_place` 에 | 모듈은 `type:'logic'` 으로 만들어진다 | |
| 20 | 원점이 치우친 모델(`Land_Cargo_House_V1_F`)을 `at:[x,y]` 로 놓고, 그 앞에 `beside` 로 하나 더 | `created[].at` 이 준 `[x, y]` 와 0.05 m 안에서 같다. `beside` 한 것이 맞닿고 `overlaps` 에 서로가 없다 | 어긋나면 `_center` 가 방향을 넣은 뒤가 아니라 앞에서 쟀다 |
| 21 | 에디터에서 `arma_zeus_find { source:"palette", query:"x" }` | 게임에 보내지 않고 `ok:false`, `hint` 에 `arma_eden_find`. RPT 에 그 시각의 `[EXEC]` 줄이 없다 | |

체크포인트.

- 3, 6, 7, 9 가 이 기능의 수용 기준이다. 3 은 exec 경로 전체(`ExtensionCallback`, `isServer` 우회, spawn), 6 과 7 은 크기와 높이 기준,
  9 는 실행 취소 묶음이다.
- 에디터는 저장하지 않았으므로 끝나면 미션을 저장하지 않고 닫는다.

2026-11-17 첫 실행(Arma 3 2.22, Fjord(Global Ops Terrains), 저장소 데몬 0.5.14, BattlEye 없음). HEMTT 가 없어 PBO 는 바이너리화 없이
원본 파일을 그대로 묶었고(config.cpp, sqf, stringtable.xml), DLL 은 바뀌지 않아 워크숍의 0.5.11 을 썼다.
에디터는 빈 미션의 `mission.sqm` 경로를 실행 인자로 줘서 바로 열었다.

- 1: `editor bridge starting on go_map_fjord (mcp_eden_test, gen 1)` 과 같은 초의 `gen 2` 두 줄. 실행 결과가 겹치지 않았다.
- 2: `game live, go_map_fjord, mcp_eden_test, 브리지 준비됨`.
- 3: `[true,true,false,true,0]`. 에디터에서 `ExtensionCallback` 이 불리고 **`isServer` 는 `true`** 다.
- 4: `ERROR: mode 'all' is unavailable in the Eden editor (use server)`. CLI 가 그 뒤에 nil 안내 줄을 하나 더 찍는다(표시만의 문제).
- 5: 놓은 건물 하나가 나오고 `size [6.24,8.86,4.86]`, `ground`.
- 놓기: 댐(2276, 1157) 동쪽 호숫가 `at:[2404,1081]`, `face:[2276,1157]` 로 `Land_Cargo_House_V1_F`. `dir 300.7`, `ground`, `slope 0.46`,
  옆 전나무와 상자 겹침 1.67 m. 직접 잰 값과 같았다: 상자 바닥 357.16, 네 모서리 아래 지형 356.71~357.16(한 모서리가 닿음).
  위치 속성 z 는 1.95 로 `getPosATL` 과 같다(ATL). 크기 측정(`createSimpleObject`)은 에디터 엔티티의 `boundingBoxReal` 과 같았다.
- 11: `iso` 하나로 카메라가 옮겨지고 `labels` 가 `0.5, 0.5` 였다. 다만 카메라가 나무 속에 들어가 건물을 가렸다. 시점은 가림을 보지 않는다.
- 12: `B_MRAP_01` 은 만들지 않고 후보 `B_MRAP_01_F`, `B_MRAP_01_gmg_F`, `B_MRAP_01_hm`.
- RPT 의 스크립트 오류 0 줄.
- 6 대신: 건물 앞에 `beside:{ id:1, side:"front", gap:1.5 }` 로 `Land_CampingTable_F`. 건물 중심에서 6.3 m(반 길이 4.43 + 탁자 반 폭 0.4 + 1.5),
  같은 방향, `ground`, 겹침 없음. 에디터가 작은 물체를 지면 경사에 맞춰 `tilt 4.39` 로 기울였다.
- 7: 그 탁자 `on:2` 에 `Land_Laptop_unfolded_F`, `Land_Can_V3_F`, `Land_Map_F` 를 `offset` 으로 한 번에. 셋 다 `ground`(탁자 윗면),
  바닥 357.76~357.84, 위치 속성 z 0.82~0.84(탁자 높이), 탁자 기울기를 따랐다. 화면에서도 탁자 위에 놓였다.
  `arma_eden_look { views:["front"] }` 는 id 넷을 남쪽에서 4.7 m 로 담았다.
- 못 본 것: 6(벽 앞), 8, 9·10(실행 취소 묶음), 13~17(미리보기, 다른 미션, 회귀). HEMTT 빌드(lint, 바이너리화)도 아직이다.

2026-11-17 둘째 실행(Arma 3 2.22, Stratis, 0.5.15 후보). HEMTT 로 구운 PBO 와 0.5.15 DLL 이 든 `dist\release\@AHC_ArmaMCP` 하나만 실었다.
격리 데몬(별도 포트, 파이프, 스택 `eden`)을 저장소 번들로 띄웠다. 에디터는 첫 실행처럼 `mission.sqm` 경로를 실행 인자로 줘서 열었다.

- 1: `editor bridge starting on stratis (mcp_eden_test, gen 1)` 한 줄.
- 2 ~ 4: `mission.editor:true` 와 에디터 안내, `[is3DEN, isServer, isMultiplayer, hasInterface]` 는 `[true,true,false,true]`, `mode:"all"` 은 거절.
- 6: 동쪽(90도)을 보는 `Land_CncBarrier_F` 앞에 `beside:{ id:0, side:"front", gap:0 }`. x 가 벽 두께 두 번(0.36 m) 옮겨져 맞닿고 `ground`, 겹침 없음.
- 7: 탁자 위 `Land_Can_V3_F` 의 바닥이 지면 + 0.82(탁자 높이), `ground`.
- 9: 캔을 놓은 뒤 `undo:1` 하니 캔만 사라졌다.
- 10: 벽 `turn:90` 과 탁자 `by:[0,3]` 를 한 호출로. 둘 다 바뀌고 `overlaps` 에 돌린 벽과 옆 벽이 나왔다. `undo:1` 한 번에 둘 다 되돌아갔다.
- 마커: `hd_dot` 을 놓고 `arma_eden_edit` 로 `at` 을 바꿨다. 옮겨졌고 RPT 오류가 없다(0.5.15 에서 고친 `getPosATL` 오류).
- 11: `views:["iso"]` 이미지 속 탁자와 유닛 자리가 `labels` 비율과 맞고 카메라가 원래 자리로 돌아갔다.
- 13: `do3DENAction "MissionPreview"` 로 미리보기. `editor bridge stopped for preview` 뒤 `server bridge starting`, `mission.editor:false`.
- 14: 미리보기 결과 화면의 계속 버튼(`ctrlActivate ((findDisplay 50) displayCtrl 1)`) 뒤 `editor bridge starting ... gen 3`.
  그 뒤 exec 하나에 RPT 의 `[EXEC]` 줄과 `result` 줄이 하나씩이다. 미리보기의 처리기는 남지 않았다.
  결과 화면에서는 미션 시간이 멈춰 `spawn` 안의 `sleep` 이 끝나지 않는다. 버튼은 unscheduled 로 누른다.
- 16: `(findDisplay 313) closeDisplay 2` 로 메인 화면. 약 15초 뒤 `stale`, 이어 `pre-bridge`.
- 17: 같은 모드로 `arma-mcp play` 한 미션은 `server bridge starting` 이 전과 같다. `arma_eden_scene` 은 미션이라 거절, `arma_zeus_find` 는 동작, RPT 오류 0.
- 18, 19: `arma_eden_find { kind:"module", query:"ModuleHideTerrainObjects" }` 가 `is3DEN:true, zeus:false` 로 나오고 그 `place` 로 모듈을 만들었다.
  한국어 게임에서 `query:"Zeus"` 는 0건이다. 표시 이름이 번역돼 있어 클래스 조각이나 한국어 이름으로 찾는다.
- 21: 에디터에서 `arma_zeus_find` 는 `ok:false` 와 `arma_eden_find` 안내.
- 유닛(`B_Soldier_F`)은 모델 상자 바닥이 원점보다 0.1 m 아래라 `ground` 가 `sunk -0.1` 로 나온다. 깊이를 음수로 적는 표기다.
- 못 본 것: 8(경사면 건물), 15(다른 미션 열기), 20(원점이 치우친 모델).

## 실게임 E2E: 게임을 끄지 않는 함수 재컴파일 (`arma_recompile`)

이름 있는 스택에서 돌린다. 브리지 모드만 싣고 띄우면 빠르다(`modset:"explicit", mods:[]`).
고친 함수는 저장소 밖에 복사본을 만들어 쓴다. `$PBOPREFIX$` 를 `ahc\addons\arma_mcp` 로 둔 폴더에 `functions\fn_hasAce.sqf` 와 `script_component.hpp` 를 넣는다.

| # | 실행 | 기대 |
|---|---|---|
| 1 | `arma_scaffold_mission { launch:false }` 뒤 `arma_launch` | description.ext 에 `allowFunctionsRecompile = 1;` 이 있고 결과의 `functionsRecompile` 이 `on` 이다 |
| 2 | 복사본 `fn_hasAce.sqf` 를 `[4242, _fnc_scriptName]` 으로 고쳐 `arma_recompile { files:[그 파일] }` | `how:"path"`, `function:"AHC_ArmaMCP_fnc_hasAce"`. `arma_exec` 의 `call AHC_ArmaMCP_fnc_hasAce` 가 `[4242,"AHC_ArmaMCP_fnc_hasAce"]` 다 |
| 3 | 문법 오류 파일과 정상 파일을 함께 준다 | `ok:false`, `applied:0`. 오류 파일의 `errors` 에 원래 줄 번호가 있고 정상 파일의 함수도 바뀌지 않았다 |
| 4 | `#include "\z\없는\경로.hpp"` 가 든 파일 | 컴파일 전에 거절하고 게임이 꺼지지 않는다 |
| 5 | 저장소의 원래 `fn_hasAce.sqf` 로 다시 부른다 | `call AHC_ArmaMCP_fnc_hasAce` 가 원래 값이다. 폴더(`addon\addons\arma_mcp\functions`)를 주면 31개가 모두 `path` 로 바뀌고 브리지가 계속 답한다 |
| 6 | 같은 미션을 `arma_launch_mp { autoInit:true }` 로 띄워 2 를 다시 한다 | `machines` 에 server 와 클라가 모두 `matched:1` 이다. `mode:"all"` exec 가 두 기계에서 4242 를 돌려준다 |
| 7 | 줄을 지운 시험 미션을 띄운다 | `functionsRecompile:"added"` 이고 줄이 끝에 들어간다 |
| 8 | 시험 미션 폴더 밖에 표시 없는 미션을 띄워 2 를 한다 | `functionsRecompile:"not-test-mission"`, description.ext 는 그대로이고 `arma_recompile` 은 `hint` 와 함께 거절한다 |

2026-12-20 Arma 3 2.22 에서 격리 데몬과 이름 있는 스택으로 1~8 을 돌려 모두 기대대로였다.
SP 는 파일 하나에 0.3~0.9초, 31개 폴더에 15초 걸렸다. 미션이 도는 동안 게임이 복사본을 잠가 `leftover` 가 남았고 다음 실행이 지웠다.
같은 날 Codex 리뷰를 반영한 뒤 다시 돌렸다. `\ahc\addons\arma_mcp\script_component.hpp` 와 `\a3\ui_f\hpp\defineDIKCodes.inc` 를 include 한 파일은 게임 안 헤더를 따라가 통과했고,
없는 헤더는 거절했다. 남은 복사본에 표시 파일이 남았고 `arma_launch { killRunning:true }` 가 지웠다. MP 확인은 `expectN` 으로 끝났다.
게임은 미션이 도는 동안 `description.ext` 도 지우지 못하게 잡는다. 그래서 도는 미션과 같은 이름으로 다시 스캐폴드하면 실패한다(이번 변경 전부터 그렇다).

## 실게임 E2E: 시험 자리와 시험 묶음

격리 데몬(다른 파이프, 다른 포트, 다른 `testSlots.dir`)에서 돌린다. 싱글은 모드 없이(`modset:"none"`, `world:"VR"`) 띄우면 가볍다.
노는 게임을 빨리 보려면 `testSlots` 의 `idleMinutes` 와 `idleAloneMinutes` 를 1, `graceMinutes` 를 0.5 로 둔다.

| # | 실행 | 기대 |
|---|---|---|
| 1 | 800자가 넘는 한글을 `AMT_log` 로 적는 시험 | 결과의 값이 원래 글과 같다. 글자가 깨지지 않는다 |
| 2 | `AMT_shot` 을 두 번 부르고 그 사이 화면을 돌린다 | 사진 두 장의 화면이 다르다 |
| 3 | 2초 동안 돌고 한 프레임 까맣게 하는 시험에 `record` 와 `values` | 영상, 그림판, CSV 가 나오고 까만 장이 `odd` 에 있다. CSV 의 방향이 영상과 같은 때에 바뀐다 |
| 4 | `1 + "a"` 가 든 시험 | 틀린 시험이고 `errors` 에 그 줄이 있다 |
| 5 | 일을 `spawn` 으로 돌리고 `until` 을 준다 | `spawn` 안의 `AMT_log` 까지 담기고 끝난다 |
| 6 | 끝나지 않는 시험 뒤에 다른 시험 | 앞 시험은 시간 초과, 뒤 시험은 맞는다. 앞 시험이 늦게 적은 틀린 검사가 뒤 시험에 없다 |
| 7 | `fps:[25,45,60]` | 세 시험의 `fps.got` 이 시킨 값과 비슷하고 CSV 의 프레임 간격도 그렇다. 끝난 뒤 게임이 원래 빠르기로 돌아온다 |
| 8 | `keepOpen` 으로 켜 둔 채 `arma_measure` 의 `perf` | 40번 도는 코드가 10번 도는 코드보다 느리다고 나온다 |
| 9 | 켜 둔 게임을 그대로 둔다 | 1분 뒤 알리고 30초 뒤 꺼진다. 자리가 빈다. 다른 게임은 그대로다 |
| 10 | 게임이 떠 있을 때 다른 스택에서 `--exclusive` 로 `play` | 띄우지 않고 종료 코드 6 이다 |
| 11 | 도는 중에 `slot pause all --close`, 이어서 `slot resume all` | 게임이 꺼지고 묶음이 줄로 돌아간다. 풀면 처음부터 돈다 |
| 12 | 접속자 둘: `on:"all"`, `also` 로 둘이 다른 일, `record.others` | 모든 기계가 끝나야 끝난다. 영상이 둘이고 옆 사람이 보인다. 다 돌면 서버와 클라가 모두 꺼진다 |
| 13 | 시험 셋을 맞힌 뒤 그대로 다시 맡기고, 하나의 `covers` 파일을 고쳐 또 맡긴다 | 두 번째는 게임을 안 띄우고 끝난다. 세 번째는 고친 시험과 그것이 기대는 앞 시험만 돈다 |

2026-12-30 Arma 3 2.22 에서 격리 데몬으로 1~10 을 한 번에 돌렸다. 싱글 하나, 모드는 브리지뿐, 맵은 VR 이다. 다른 게임 둘이 함께 떠 있었다.
띄우라고 한 때부터 시험 9개가 끝날 때까지 70초쯤 걸렸다.

- 1: 한글 800자가 같다. `nil` 은 `<nil>`, 없는 물건은 `<NULL-object>` 로 온다.
- 2: 사진 두 장. VR 은 어느 쪽이나 비슷해 돌린 것은 3 의 그림판으로 봤다.
- 3: 까맣게 한 장이 3.28초에 `black` 2장으로 나왔다. 녹화가 켜지는 동안의 멈칫함도 `stall` 로 나와, 시험이 돈 동안만 살피게 고쳤다. 같은 영상으로 다시 보니 까만 장만 남았다.
- 4: `Error in expression <private _x = 1 + "a"` 블록이 `errors` 에 있다.
- 5: `spawn` 안의 값 7 이 담겼다.
- 6: 앞 시험은 "3초 안에 끝나지 않았다", 늦은 기록 1개를 뺐다고 적었다. 뒤 시험은 맞았다.
- 7: 24.6, 42.3, 57장이 나왔다. CSV 의 가운데 간격은 41, 23, 17 ms 다.
- 8: 가장 낮은 값이 0.0106 ms 에서 0.0030 ms 로, 빨라졌다고 나왔다.
- 9: 1분에 알리고 36초 뒤 제 게임만 꺼졌다. 다른 두 게임은 그대로였다.
- 10: 종료 코드 6, 까닭은 "다른 게임이 모두 끝나기를 기다린다".
- 13: 같은 날 22:40 에 봤다. 셋이 돌고 꺼졌고, 다시 맡기니 1초 만에 게임 없이 끝났다. 고친 뒤의 `batch plan` 은 두 시험만 골랐다. 그 둘을 게임에서 돌리지는 않았다. 그 뒤에 지문을 넓힌 것은 자동 시험으로만 봤다.
- 못 본 것: 11(도는 중에 모두 멈추기), 12(접속자 둘). 묶음 취소로 뜨는 중인 게임을 끄는 것은 봤다.

## 실게임 E2E: 키 입력, 녹화, UI 끄기, 그래픽 값

싱글 하나로 모두 본다. `arma.baseArgs` 에서 `-noSplash` 를 빼야 시작 화면 창이 뜬다. 앞 창이 무엇인지 따로 적으며 돌린다.

| # | 하는 일 | 기대 |
|---|---|---|
| 1 | `arma_record` 의 `start`, 이어서 `arma_play`, `stop` | `parts` 가 둘이다. 시작 화면, 로딩, 인게임이 한 영상에 있다. 조각 파일이 남지 않는다 |
| 2 | `graphics:"user"` 로 띄우고 `viewDistance`, `getObjectViewDistance` 를 읽는다. 다음에는 빼고 띄운다 | 처음은 사용자의 프로필 값, 다음은 원래 값이다. 사용자의 프로필 파일이 바뀌지 않는다 |
| 3 | `KeyDown` 을 적으며 `W` 1.5초, `Ctrl+Shift+H`, `Up`, `2` 를 누른다 | 번호와 조합이 맞고, 걷고, 무기가 바뀐다. `posted` 와 `read` 가 같다. 앞 창이 바뀌지 않는다 |
| 4 | 운전석에서 `W+D` 2초 | `animationSourcePhase "drivingWheel"` 이 움직인다 |
| 5 | 46번 컨트롤, `cutRsc` 창, 힌트, `cutText`, `titleText` 를 띄우고 `hideUi` 로 찍는다 | 그림에 아무것도 없다. 찍은 뒤 컨트롤과 HUD 가 돌아오고 원래 숨겨 둔 컨트롤은 숨은 채다 |
| 6 | 접속자 둘에서 `client:2` 로 키와 `hideUi` | 둘째 클라에서만 일어난다 |

2026-12-31 Arma 3 2.22 에서 격리 데몬으로 1~5 를 봤다. 모드는 CBA 와 브리지, 맵은 Stratis 다.

- 1: 시작 화면 2.7초, 게임 창은 3.8초부터다.
- 2: 시야 거리가 2008 에서 다음 실행에 3800 으로 돌아왔다. 사용자의 프로필은 여는 것이 읽기뿐이라 파일을 견주지는 않았다.
- 3: 6 m 걸었고 소총이 권총으로 바뀌었다. 앞 창은 40초 동안 게임으로 바뀌지 않았다.
- 4: 0 에서 1 까지 돌고 시속 25 km 로 달렸다.
- 5: 모두 꺼졌고 되돌아왔다. Steam FPS 숫자는 남는다.
- 녹화하는 도중에 띄운 `cutRsc` 창, 글, 힌트도 영상에 한 장도 나오지 않았다. 창을 찾는 데 한 번에 7 ms 걸리고, 화면 층이 바뀔 때만 찾는다.
- `disableUserInput true` 에서는 `warning` 이 나왔다.
- 못 본 것: 6(접속자 둘).

## 알려진 한계

- `<nil>` 은 정상 nil 과 엔진이 삼킨 soft error 를 인밴드로 구분할 수 없다 — RPT 가 유일한 진실(`rptErrors` 자동 첨부로 대응).
- 전술지도 뷰어의 화면을 특정 좌표로 이동시키는 SQF/WS API 가 없다 — 마커·자막으로만 유도할 수 있다.
- TacMap 치트는 전부 반환값이 없고 지휘관 좌석·쿨다운 게이트를 조용히 통과시키므로, 툴이 관측값(마커 수)으로 실효를 추정한다.
- `all` 모드의 결과 개수는 CBA 없이는 사전에 알 수 없다 — `timeoutMs` 가 수집 창(또는 `expectN` 지정).
- 동시 SQF 실행의 RPT 오류는 같은 엔진 로그 구간에 섞일 수 있다 — reqId·세션 태그로 상관하고 응답 note를 확인한다.
- 활성 미션 전 로비에서는 애드온 postInit이 실행되지 않으므로 프로세스/RPT 도구 외의 SQF 기능은 사용할 수 없다.
- `arma_play` 의 로비 역할 자동 배정은 2.22 의 서버 훅 `OnAutoSelectRole` 과 `getRoles` 에 기댄다. 그보다 오래된 서버는
  훅을 모르므로 `skipLobby` 기본 배정만 된다. 미션 `description.ext` 가 `skipLobby = 0;` 이면 로비에서 사람이 고른다.
  `skipLobby` 는 시험 서버에 들어오는 모든 사람에게 적용된다.
- 스캐폴드 미션의 `respawn = 2`(INSTANT)는 죽은 자리에서 부활한다. 물에서 죽으면 물에서 부활하며
  스폰 보정은 미션 시작 시점에만 돈다.
- 배포 시 Arma 가 실행 중이면 DLL 파일이 잠긴다. 게임을 끈 뒤 다시 넣는다.
