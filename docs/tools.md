# Arma-MCP 툴 레퍼런스

모든 툴은 JSON 텍스트 1개를 반환한다. 게임이 필요한 툴은 미접속 시 예외 없이
`{ok:false, error:...}` 형태로 응답하므로 에이전트가 상황에 맞게 대응할 수 있다.

셸에서 이 툴들을 이어 부르는 `arma-mcp` 명령은 [CLI 안내](cli.md)에 있다.

## 호출 취소

클라이언트가 `notifications/cancelled` 로 호출 하나를 취소하면 그 호출의 대기가 멈춘다. 세션은 그대로다.
cli 세션은 응답 전에 연결이 끊겨도 같다. 그때는 세션도 닫힌다.

- 멈추는 툴: `arma_exec`, `arma_watch`, `arma_status` 의 `waitFor`, `arma_rpt_wait`, `arma_launch`, `arma_launch_mp`, `arma_launch_server`, `arma_play`, `arma_scaffold_mission`, `arma_kill`, `arma_zeus_find`, `arma_zeus_module`, `arma_eden_scene`, `arma_eden_find`, `arma_eden_look`, `arma_eden_place`, `arma_eden_edit`.
- 취소된 `arma_zeus_module` 은 이미 만든 모듈을 지우지 않는다. 결과 관찰만 멈춘다.
- 취소된 `arma_eden_place`, `arma_eden_edit` 는 이미 보낸 편집을 되돌리지 않는다. 에디터의 실행 취소로 되돌린다.
  `arma_eden_look` 은 취소돼도 카메라를 원래 자리로 되돌리는 호출을 보낸다.
- 실행 lease 를 쥔 툴은 멈출 때 lease 를 푼다. 이미 띄운 게임 프로세스는 끄지 않는다.
- 취소된 `arma_exec` 는 `capture` 를 찍지 않는다.
- `arma_watch` 는 데몬 쪽 대기만 멈춘다. 게임 안의 루프는 제 `timeoutMs` 까지 돈다. 바로 멈추려면 `watchId` 를 정해 두고 `stop` 을 보낸다.
- 취소된 `arma_kill` 은 이미 보낸 종료 신호를 되돌리지 않는다. 프로세스 종료와 잠금 해제 대기만 멈춘다.
- `arma_capture` 는 취소해도 끝까지 돈다.

## 테스트 스택

스택은 전용 서버 1대와 클라이언트 N대를 묶은 단위다. 한 PC 에서 스택 여러 개를 동시에 돌릴 수 있다.
에이전트 A 가 스택 `a` 에서 애드온 X 를, 에이전트 B 가 스택 `b` 에서 애드온 Y 를 같은 때 시험하는 식이다.

- 게임 도구는 모두 `stack` 입력을 받는다. 없으면 `default` 스택이다.
- `default` 스택은 0.4 의 파이프(`\\.\pipe\arma_mcp`), 포트(`mp.port`), 서버 profiles(`mp.profilesDir`)를 그대로 쓴다.
  클라는 사용자 프로필이 아니라 데몬이 만든 에이전트 프로필로 뜬다. 클라 i 는 `stacks.root\default\client<i>\` 가 `-profiles` 이고
  `-name=default_c<i>`, `-window` 를 받는다. 데몬이 띄운 게임이 사용자 프로필의 설정, 키 배치, 창 크기, 화면 비율을 바꾸지 않게 하려는 것이다.
- 사람이 직접 켜서 메인 메뉴에서 붙인 게임은 사용자 프로필로 떠서 RPT 가 `%LOCALAPPDATA%\Arma 3` 에 쌓인다.
  그래서 default 스택은 클라 1 RPT 를 이 폴더와 `client1\` 중 가장 새 RPT 가 있는 쪽에서 읽는다. 떠 있는 게임의 RPT 가 가장 새것이다.
- default 스택에서 호출이 `extraArgs`, `clientExtraArgs` 로 `-profiles` 나 `-name` 을 주면 클라 1 은 그 인자대로 뜬다.
  데몬은 그 클라에 프로필, 이름, `-window` 를 붙이지 않는다. 사람이 자기 프로필로 띄워 달라고 할 때만 쓴다.
  `-profiles` 를 주면 그 폴더에서, 없으면 `%LOCALAPPDATA%\Arma 3` 에서 새 RPT 를 기다린다.
- 이름 있는 스택은 실행 계열 도구(`arma_launch`, `arma_launch_mp`, `arma_launch_server`, `arma_play`,
  `arma_scaffold_mission`)가 그 이름을 처음 받을 때 만든다. 이름은 소문자, 숫자, `_` 로 1~16자이고 소문자나 숫자로 시작한다.
  그 밖의 도구는 모르는 스택이면 `모르는 스택` 오류와 있는 스택 목록으로 답한다.
- 이름 있는 스택의 것은 모두 `stacks.root`(기본 `~/.arma-mcp/stacks`) 아래 `<id>\` 에 있다.

| 항목 | 이름 있는 스택 `<id>` |
|---|---|
| 게임 파이프 | `\\.\pipe\arma_mcp_s_<id>` |
| 게임 포트 | 만들 때 `mp.port + 10*k` 중 UDP 로 비어 있는 첫 자리. `stack.json` 에 적어 두고 계속 쓴다 |
| 서버 | `server\profiles`(RPT 가 여기 쌓인다), `server\server.cfg` |
| 클라 i | `client<i>\` 가 `-profiles` 이고 클라 RPT 도 여기 쌓인다. `-name=<id>_c<i>`, `-window`. 클라가 둘 이상이면 `-posX`, `-posY` |
| MPMissions 배치 | `<name>__<id>.<world>`. 다른 스택이 돌리는 같은 이름 미션을 지우지 않는다 |
| 즉석 미션 | `missions\` |
| 테스트 애드온 | `@arma_mcp_test\`, 겹친 기본 모드는 `overlay\<모드 폴더명>\` |

- 데몬은 자기가 띄우는 게임에 환경 변수 `ARMA_MCP_GAME_PIPE` 로 그 스택의 파이프를 준다. 0.5.0 DLL 은 그 파이프로 붙는다.
  배포된 DLL 이 0.5.0 보다 낮으면 이름 있는 스택 실행은 게임을 띄우기 전에 거절된다. 이전 DLL 은 기본 파이프로 붙어
  default 스택의 연결을 빼앗기 때문이다.
- 게임이 어느 스택 것인지는 명령줄의 `-profiles` 경로로 가린다. `stacks.root\<id>\` 아래면 그 스택, 그 밖(사람이 띄운 게임 포함)은
  default 다. 이름 있는 스택에서는 `-profiles`, `-name`, `-port`, `-config` 를 `clientExtraArgs` 나 `serverExtraArgs` 로 줄 수 없고,
  `arma.baseArgs` 와 `mp.serverBaseArgs` 에 있으면 빼고 쓴다. `port` 도 스택이 정한 값만 받는다.
- 실행 lease 는 스택마다 하나다. 스택 `a` 의 `arma_play` 가 도는 동안에도 스택 `b` 를 띄우고 끌 수 있다.
- `arma_kill` 은 그 스택의 프로세스만 pid 로 끈다. 다른 스택의 게임은 건드리지 않는다.
  `forget:true` 면 그 스택의 게임을 모두 끈 뒤 파이프를 닫고 스택 폴더를 지운다(default 는 지울 수 없다).
- 데몬이 다시 뜨면 `stack.json` 이 있는 스택의 파이프를 다시 연다. 돌던 서버가 제 파이프로 다시 붙는다.
- 함께 열어 두는 스택 수의 상한은 `stacks.max`(기본 4)다. 다 차면 게임이 없는 스택 가운데 가장 오래 안 쓴 것을 쉬게 하고, 그 이름을 다시 부르면 같은 폴더로 열린다. 모두 게임을 돌리고 있으면 새 스택을 거절한다. 스택당 클라 수 상한은 `stacks.maxClients`(기본 4)다.
- 세션의 `lastExecCursor`(`arma_rpt_errors` 의 `since:'lastExec'`)는 스택마다 따로다.

### 다중 클라(`clients`)

`arma_launch_mp` 와 `arma_play`(mp)는 `clients` 를 받는다(기본 1). 클라마다 제 profiles 폴더, 이름, RPT 폴더를 받고,
앞 클라가 서버 텔레메트리의 `clients` 나 `players` 에 제 이름으로 보인 뒤 다음 클라를 띄운다. `clientConnectTimeoutMs` 는 클라마다 적용된다.
서버 브리지가 없는 로비 대기(`arma_launch_mp` 의 `autoInit:false`)는 접속을 판정하지 않고, 앞 클라의 RPT 가 생기면 다음 클라를 띄운다.

- `server.cfg` 에 `kickDuplicate = 0;` 이 들어간다. 한 PC 의 로컬 클라는 모두 같은 Steam ID 다. `maxPlayers` 는 클라 수 이상으로 올린다.
- 클라가 둘 이상이면 `server.cfg` 에 `loopback = true;` 도 들어간다. 이것이 없으면 둘째 클라가
  `Steam ticket check failed: Same Steam user already in game` 으로 킥된다. 서버가 LAN 모드로 열려 이 PC 의 클라만 붙는다.
  클라가 하나거나 서버만 띄우면 넣지 않는다.
- 클라마다 프로필이 다르다. 제 profiles 폴더를 받는 클라(호출이 프로필을 정한 default 스택 클라 1 말고 모두)는
  `arma.baseArgs` 의 `-profiles`, `-name` 을 쓰지 않는다. 클라가 둘 이상이면 `clientExtraArgs` 의 `-profiles`, `-name` 은
  모든 클라에 붙어 프로필이 겹치므로 실행 전에 거절한다.
- `arma_play` 는 로비 역할을 서버에 맡긴다. 서버 훅이 클라 이름(`-name`)으로 클라마다 `roles` 의 지정을 찾는다
  (아래 `arma_play` 의 로비 역할 자동 배정). `expectPlayers` 기본값은 클라 수다.
- 미션을 주지 않으면 즉석 미션에 플레이 가능한 슬롯을 클라 수만큼 만든다(`mcp_slot_0` 부터, 3m 간격).
- 클라를 띄울 때마다 사용자 문서 폴더(OneDrive 로 옮겨졌으면 그 자리)의 `Arma 3\Arma3.cfg` 를
  `client<i>\Users\<Windows 사용자>\Arma3.cfg` 로 가져온다. `-profiles` 를 받은 Arma 는 화면 설정을 이 자리에서 읽는다.
  창과 렌더 크기는 `stacks.windowWidth`, `stacks.windowHeight`(기본 1600x900, 16:9)로 바꿔 적는다. 사용자 파일이 없으면 크기만 적는다.
- 같은 때 클라 프로필 `client<i>\Users\<이름>\<이름>.Arma3Profile` 의 화면 비율을 같은 비율(기본 16:9)로 고쳐 적는다.
  Arma 는 새 프로필의 화면 비율을 그때 창 크기로 정하고 그 뒤로 바꾸지 않는다. 다른 비율 창에서 만든 프로필은 화면이 늘어나 보인다.
  `fovTop`, `fovLeft` 와 인터페이스 영역(`uiTopLeftX` 부터 `uiBottomRightY`)을 바꾸고 인터페이스 크기(`IGUIScale`)와 다른 줄은 그대로 둔다.
  프로필이 없으면 `fovTop`, `fovLeft` 만 담아 만든다. 고쳤으면 데몬 로그에 `[launch] 프로필 화면 비율 고침` 이 남는다.
  호출이 프로필을 정한 default 스택 클라 1 은 건드리지 않는다.
- 같은 때 `client<i>\Users\<이름>\<이름>.vars.Arma3Profile` 에 게임의 환영 창(`BIS_welcomeScreenShown`)과 RHS 의 환영 창(`RHS_welcomeShown`)을 이미 본 것으로 적는다.
  새 프로필은 메인 메뉴에 이 창이 먼저 떠서 미션 없이 띄운 클라나 자동 접속이 풀린 클라의 화면을 막는다.
  RHS 창은 `-autotest` 실행에도 뜨고, 누가 CONTINUE 를 누를 때까지 미션이 시작되지 않는다.
  데몬 없이 스크립트로 띄운 시험 게임(`-window` 와 임시 폴더 아래 `-profiles`)에서는 애드온의 `fn_skipWelcome` 이 메인 메뉴가 열릴 때 같은 값을 넣는다. 사람이 켠 게임은 그대로 둔다.
  파일에 있던 다른 변수는 그대로 둔다. 적었으면 데몬 로그에 `[launch] 환영 창이 뜨지 않게 프로필에 적음` 이 남는다.
  읽지 못하는 파일이면 건드리지 않고 경고만 남긴다. 자동 접속(`-connect`)이 풀리는 일 자체는 이것으로 막지 못한다.
- 같은 때 `client<i>\Users\<이름>\<이름>.Arma3Profile` 에 게임 내장 웹 브라우저 사용을 허용으로 적는다.
  미션이나 모드가 웹 화면을 처음 열면 게임이 "본 시나리오는 내장 웹 브라우저를 사용합니다. 허용하시겠습니까?" 창을 화면 가운데에 띄운다. 이 값이 있으면 창이 뜨지 않는다.
  싱글과 메인 메뉴는 `wBrowserSP=1;`, 멀티는 `class wBrowserMP` 안의 서버 키로 정해진다. 키는 서버 주소와 포트마다 다르다.
  그 스택의 서버(`127.0.0.1` 과 스택 포트)와, 실행 인자 `-connect`, `-port` 가 가리키는 IPv4 서버를 적는다. 거부로 적혀 있던 값도 허용으로 바꾼다.
  다른 서버의 값과 다른 줄은 그대로 둔다. 적었으면 데몬 로그에 `[launch] 웹 브라우저 허용을 묻는 창이 뜨지 않게 프로필에 적음` 이 남는다.
  게임을 켠 뒤 서버 목록에서 들어간 다른 서버와 `localhost` 말고 이름으로 준 주소(`-connect=example.com`)는 키를 적지 않는다. 그 프로필에 답이 아직 없으면 창이 뜬다.
  두 항목이 게임이 쓰는 꼴이 아니면(손으로 고친 프로필) 건드리지 않고 경고만 남긴다.
  막 끈 게임이 프로필을 아직 잠그고 있으면 고칠 것이 있을 때만 최대 5초 기다린다.
  호출이 프로필을 정한 default 스택 클라 1 은 건드리지 않는다.
- 클라가 둘 이상이면 창 모드 클라마다 `-posX`, `-posY` 를 붙여 주 모니터 작업 영역(작업 표시줄을 뺀 자리) 안에 창을 겹치지 않는 격자로 놓는다.
  설정 크기로 다 안 들어가면 그 실행의 창을 설정 비율(기본 16:9)대로 들어갈 만큼 줄인다. 다 들어가면 설정 크기 그대로다.
  예: 2560x1440 화면(작업 영역 2560x1392)에 1600x900 둘은 1264x711 로 줄여 `-posX=8`, `-posX=1288` 에 놓는다.
  셋과 넷은 1168x657 로 2열 2행이고, 1920x1080 화면에 둘은 944x531 이다.
  줄인 폭이 640 보다 작아야 들어가면 줄이지 않는다. 그때는 설정 크기로 칸 간격을 좁혀 겹치되 화면 밖으로 나가지 않게 놓고 `warning` 에 적는다.
  `-posX`, `-posY` 는 클라이언트 영역의 자리라 바깥 창은 왼쪽 8, 위 31, 오른쪽과 아래 8 만큼 더 크다(Windows 11, 96 DPI 실측). 계산에 이 몫을 넣는다.
  Arma 는 DPI 를 인식하지 않아 배율이 100% 를 넘으면 논리 픽셀로 놓는다.
  `arma.baseArgs`, `clientExtraArgs` 에 `-x`, `-y`, `-posX`, `-posY` 중 하나라도 있으면 창 크기를 줄이지 않고, `-posX`, `-posY` 가 있으면 그 값을 따른다.
  호출이 프로필을 정한 default 스택 클라 1 은 창 모드가 아니라 크기와 자리를 받지 않는다.
- 창 4분할(`windowTiler.enabled`, 기본 켬)이 켜져 있으면 클라 둘에서 넷까지는 위 격자 대신 데몬의 창 타일러가 창을 놓는다.
  그때 클라는 칸 크기와 칸 자리(`-posX`, `-posY`)로 떠서 로딩하는 동안에도 다른 게임 창과 겹치지 않는다. 칸 크기는 칸에 들어가는 가장 큰 설정 비율(기본 16:9) 클라이언트 영역이다.
  2560x1392 작업 영역이면 칸 1280x696, 클라이언트 영역 1168x657 이다. 칸이 다른 모니터면 그 모니터 칸 크기다.
  클라가 하나여도 다른 대상 게임 창이 떠 있거나 `windowTiler.single` 을 켰으면 타일러가 놓으므로 칸에 뜬다. `arma_launch` 와 `arma_play` 의 SP 도 같다.
  Arma 는 로딩 중에 바뀐 창 크기를 렌더 해상도에 반영하지 않아, 설정 크기로 띄운 뒤 줄이면 그 해상도로 칸에 눌려 그려진다.
  사용자가 `-x`, `-y` 를 줬으면 그 크기로 뜨지만 타일러가 칸에 놓으면서 칸 크기로 바꾼다.
  로딩 중에 줄어든 창은 로딩이 끝난 뒤 데몬이 지금 창 크기를 다시 알려 렌더 해상도를 맞춘다([렌더 해상도 맞춤](daemon.md#렌더-해상도-맞춤)). 클라가 다섯 이상이면 위 격자로 뜨고,
  뜬 뒤 타일러가 주 모니터 네 칸과 다른 모니터 칸에 놓는다. `windowTiler.stacks` 가 그 스택을 빼면 위 격자 그대로다.
  타일러는 [daemon 문서의 창 4분할](daemon.md#창-4분할)에 있다.
- 결과의 `client` 는 첫 클라이고 클라가 둘 이상이면 `clients[]` 에 모두 있다. 각 항목은 `{ index, launched, pid, argString, rpt, lobby?, window? }` 다.
  `lobby` 는 서버 텔레메트리로 접속을 판정했을 때만 있다. `window` 는 데몬이 정한 `{ width, height, x?, y? }`(창 크기와 `-posX`, `-posY`)이고 dryRun 에도 있다.
  클라가 둘 이상이면 결과의 `windowLayout` 이 `{ area, configured, size, mode, userArgs? }` 다. `mode` 는 `configured`(설정 크기로 들어감),
  `shrunk`(줄임), `floor`(하한에 걸려 겹침), `userArgs`(사용자 창 인자가 있어 손대지 않음), `tiled`(창 타일러의 칸 크기) 중 하나다.
- 둘째 클라부터의 RPT 는 `arma_rpt_* { client: <i> }` 로, 창은 `arma_capture { client: <i> }` 로 본다.

### 테스트 애드온(`testMods`)

큰 기본 모드는 원래 자리에서 모든 스택이 읽기 전용으로 함께 로드한다. 새로 빌드한 것만 `testMods` 로 준다.
`arma_launch`, `arma_launch_mp`, `arma_launch_server`, `arma_play` 가 받는다. 항목은 PBO 파일, `addons` 가 있는 작은 모드 폴더,
PBO 가 든 `addons` 폴더 중 하나다.

1. 스택의 게임이 꺼진 뒤 `<스택>\@arma_mcp_test` 로 복사하고 `-mod` 맨 뒤에 붙인다. 모드 폴더면 루트 DLL 도 복사한다.
   게임은 복사본을 잠그므로 원본 빌드 출력은 게임이 도는 동안에도 다시 빌드할 수 있다.
2. 새 PBO 의 헤더 `prefix` 나 파일 이름이 어떤 기본 모드의 `addons\*.pbo` 와 같으면, 그 기본 모드를 `<스택>\overlay\<모드 폴더명>` 으로
   다시 엮는다. 폴더는 새로 만들고 파일은 하드링크로 잇되 겹친 PBO 와 그 `.bisign` 과 겹친 DLL 은 뺀다. `-mod` 의 그 자리를 오버레이로 바꾼다.
3. 하드링크는 같은 드라이브에서만 된다. 다른 드라이브면 그 모드가 `stacks.overlayCopyMaxMB`(기본 1024) 이하일 때는 스택 폴더로 복사한다.
   넘으면 그 모드의 드라이브에 `<드라이브>:\.arma-mcp\overlays` 폴더를 만들어 하드링크로 엮는다. 모드 폴더 안에는 아무것도 만들지 않는다.
   어디에 엮었는지는 스택 폴더의 `far-overlays.json` 에 남고, 다음 실행이 안 쓰는 것을, `forget` 이 모두를 치운다.
4. 테스트 애드온 전체가 `stacks.testModMaxMB`(기본 512)를 넘거나, 경로가 없거나, 같은 이름 파일이 둘이면 실행 전에 거절한다.
5. 결과의 `testMods` 는 `{ ok, dir, files[{source,name,bytes}], overlays[{base,path,excluded,method,files}] }` 다. dryRun 은 계획만 싣고 복사하지 않는다.

`modset:'rpt'` 가 RPT 헤더를 다시 읽을 때 오버레이는 원래 기본 모드로 되돌리고 스냅샷은 뺀다. 저장한 프로필도 같다.
`arma_play` 의 RPT 요약 `rpt.client` 와 `rpt.server` 에는 `conflictingAddons`(`Conflicting addon` 줄 수)가 붙는다.

```
arma_play { "stack": "a", "mode": "mp", "clients": 2, "testMods": ["E:\\src\\my_addon\\.hemttout\\build"] }
arma_play { "stack": "b", "mode": "sp", "testMods": ["E:\\src\\other\\.hemttout\\build\\addons\\other_main.pbo"] }
arma_exec { "stack": "a", "code": "count allPlayers" }
arma_kill { "stack": "b" }
arma_kill { "stack": "b", "forget": true }
```

## arma_exec — SQF 실행

라이브 미션에서 SQF 를 실행하고 결과를 반환한다.

| 입력 | 설명 |
|---|---|
| `code` (필수) | SQF 소스. 마지막 표현식이 성공 증거값이 되게 작성. |
| `mode` | `server`(기본) / `all` / `client` |
| `target` | `mode='client'` 일 때 대상 플레이어 이름 |
| `timeoutMs` | 결과 대기(ms). 기본 server/client=5000, all=3000. [500,600000] 클램프 |
| `expectN` | `all` 에서 N개 결과 수집 시 조기 완료. 미지정 시 텔레메트리로 유도(dedicated 는 `1+playerCount+hcCount`, listen/SP 는 `max(1, playerCount+hcCount)`). 캐시가 10s 이상 낡았으면 유도 실패 → `allQuietMs` 로 폴백 |
| `allQuietMs` | `all` 에서 마지막 결과 후 이 시간(ms) 무응답이면 조기 완료. 기본 800, 0=비활성(타임아웃까지 수집). [100,timeoutMs] 클램프 |
| `label` | 인게임 감사 로그 라벨(기본 `agent`, 최대 60자) |
| `comments` | `strip`(기본, 주석 제거) / `reject`(주석 발견 시 오류) |
| `checkRpt` | true 면 성공한 실행에서도 실행 구간 RPT 에러 블록을 스캔(기본 false). 결과가 `<nil>`/`ERROR` 이거나 결과 없이 타임아웃되면 이 값과 무관하게 항상 스캔한다 |
| `capture` | 실행이 끝난 뒤 게임 화면을 찍는다. `true` 면 기본값으로 찍는다. 객체면 `arma_capture` 와 같은 옵션(`target`, `scope`, `delayMs`, `format`, `quality`, `maxWidth`, `returnImage`)을 쓴다. `delayMs` 기본은 250 이다 |

출력: `{ ok, timedOut, completedBy?, durationMs, reqId, results:[{machine,result,parsed:{kind,type,value}}], rptErrors:[{line,block}], rptCursor, sanitized, note?, capture? }`

`rptCursor` 는 이 실행이 보내기 직전에 잡은 RPT 위치다. 모양은 `{ file, offset }` 이고 `file` 은 절대경로다.
RPT 파일이 없거나 빈 코드, 주석 거부, 크기 초과로 커서를 잡기 전에 멈췄으면 `null` 이다.
`arma_rpt_wait` 에 `file` 과 `fromOffset` 으로 넘기면 이 실행 뒤에 기록된 줄에서 패턴을 찾는다.
호출마다 세션을 새로 여는 클라이언트는 `since:'lastExec'` 가 이어지지 않으므로 이 값으로 잇는다.

`completedBy` 는 무엇이 대기를 끝냈는지: `first`(server/client 첫 결과) / `expectN`(목표 수 도달) /
`quiet`(정지 창) / `timeout` / `disconnect`. 유도는 HC(HeadlessClient)를 `hcCount` 로 포함하므로
보통은 `expectN` 을 직접 줄 필요가 없다 — 텔레메트리를 못 믿을 상황(구버전 PBO 라 `hcCount` 가
오지 않거나, 캐시가 10s 이상 낡은 경우)에만 명시한다.

`rptAttribution` 은 첨부된 `rptErrors` 가 있을 때만 실린다. 깨끗한 성공 결과에는 붙지 않는다.

`result` 문자열: `"TYPE: value"` 성공 | `"<nil> ..."` (정상 nil 또는 삼킨 soft error) |
`"ERROR: aborted (see RPT)"` | `"ERROR: parse failed (see RPT)"`. 500자 캡.
`parsed.kind` 이 `nil`/`error` 면 `rptErrors` 로 RPT 의 `Error in expression` 블록을 확인한다.
결과를 받은 뒤 RPT 를 훑을 때는 애드온 감사 줄(`[EXEC] result <- <machine> (reqId=...)`)이 RPT 에 보일 때까지
최대 1.5초 기다린다. 오류 블록이 그 줄보다 먼저 기록되므로 늦게 기록된 블록도 담긴다.
`nil`, `error` 결과와 `checkRpt:true` 가 모두 그렇다. 결과의 `machine` 은 가리지 않는다.
감사 줄은 늘 서버 쪽 RPT 에 남는다. sp 와 호스트 게임에서는 클라 RPT 가 곧 서버 RPT 이고 `machine` 은 플레이어 이름이다.
결과를 받은 시점에 RPT 가 아직 한 줄도 자라지 않았어도 기다린다. Arma 는 결과를 보낸 뒤에 RPT 를 쓰기 때문이다.
`-noLogs` 처럼 RPT 가 끝내 자라지 않으면 1.5초를 다 쓴다. 이 비용은 RPT 를 훑는 결과(`nil`, `error`, `checkRpt:true`)에만 든다.
결과 없이 타임아웃되면 하드 SQF 오류일 수 있어 실행 구간 블록을 담는다. 블록이 있으면 `note` 로 알린다.
그 `note` 는 `결과가 오지 않았다.` 로 시작한다. `mode:'all'` 에서 결과를 받은 뒤 끝난 타임아웃에는 붙지 않는다.

`capture` 를 주면 이미지 블록이 먼저 오고, 뒤의 JSON 에 `capture` 로 `arma_capture` 메타가 담긴다.
캡처가 실패해도 exec 결과는 그대로 오고 `capture` 는 `{ok:false, error}` 다.
게임이 연결되지 않았으면 찍지 않는다. `mcp.disableTools` 에 `arma_capture` 가 있어도 찍지 않는다.
주석 거부, 크기 초과, 빈 코드처럼 게임에 보내기 전에 멈춘 실행(`reqId` 가 빈 문자열)도 찍지 않는다.

```
arma_exec { "code": "count allUnits" }
arma_exec { "code": "_g = createGroup west; _g createUnit [\"B_Soldier_F\", position player, [], 0, \"FORM\"]; count units _g", "label": "spawn" }
arma_exec { "code": "systemChat \"hi\"", "mode": "all", "expectN": 2 }
arma_exec { "code": "openMap true; visibleMap", "capture": { "delayMs": 500 } }
```

### verify — 증거식을 격리 실행

변이와 확인을 두 번의 호출로 나누지 말고 `verify` 에 넣는다. 관측된 30초 타임아웃은 전부
**마지막 검증식의 타입 오류**가 원인이었다(`round <배열>`, `taskState "<문자열>"`). 그런 오류는
`fn_execRun` 의 `call` 가드를 뚫고 스폰된 스크립트 전체를 죽이므로 결과 프레임이 아예 나가지 않고,
서버는 변이가 이미 성공했는데도 전체 `timeoutMs` 를 태운다. `verify` 는 본문과 증거를 각각
자식 `spawn` 에서 돌리므로 죽는 것은 그 자식뿐이다.

- `results` 는 평소 모양 그대로 본문 값을 담는다 — 호출부가 분기할 필요가 없다.
- `verify: { result, parsed, truncated }` 가 증거 결과를 따로 보고한다. 증거가 실패해도 `ok` 는
  본문 기준을 유지한다(변이는 성공했으므로).
- **두 단계는 지역변수를 공유하지 않는다**(별개 스크립트). 교차 상태는 `missionNamespace setVariable` 로 넘긴다.
- 래핑된 본문 안에서 `_this` 는 `[]` 다. `verify` 를 쓰지 않으면 전송 코드는 종전과 바이트 동일하다.
- `mode=server` 에서만 적용된다. 본문 380자 / 증거 100자에서 잘린다(인게임 500자 캡).

```
arma_exec { "code": "missionNamespace setVariable [\"g\", createGroup west]; true",
            "verify": "count units (missionNamespace getVariable \"g\")" }
```

## arma_recompile: 게임을 끄지 않고 함수 바꿔 끼우기

고친 SQF 함수 파일을 실행 중인 미션에 다시 컴파일해 넣는다. PBO 를 다시 빌드하거나 게임을 다시 켜지 않는다.

```
{ stack?, files: string[], functions?: string[], timeoutMs?(5000) }
```
- **files**: 이 PC 의 `.sqf` 절대 경로. 폴더를 주면 바로 아래의 `fn_*.sqf` 를 모두 쓴다.
- **functions**: `files` 와 같은 순서의 함수 이름. 경로로 찾지 못하는 함수나 미션에 없던 새 함수에 준다. 주면 `files` 에 폴더를 넣지 않는다.
- **timeoutMs**: 게임 안 실행 한 번의 결과 대기. 파일마다 한 번 돈다. 이 PC 에서 파일 하나는 0.3~0.9초, 31개 폴더는 15초 걸렸다.
- 출력: `{ ok, error?, hint?, warning?, mission:{path, multiplayer}, functions:[{file, function, how, status, created?, candidates?, errors?}], applied, appliedUnknown?, machines?, leftover?, durationMs }`

미션이 description.ext 에 `allowFunctionsRecompile = 1;` 을 두고 시작해야 한다.
이 줄이 있으면 함수 라이브러리가 CfgFunctions 함수(애드온 함수 포함)를 미션 안에서 final 이 아닌 복사본으로 둔다.
값은 미션을 불러올 때 읽힌다. 데몬이 띄우는 시험 미션은 이 줄을 늘 갖는다([시험 미션의 함수 재컴파일](#시험-미션의-함수-재컴파일)).
꺼진 미션에 부르면 아무것도 바꾸지 않고 `hint` 로 미션을 다시 띄우라고 알린다. SP 시험 미션이면 그때 description.ext 에 줄을 넣어 둔다.

함수 이름은 이렇게 찾는다(`how`).

- `given`: `functions` 로 준 이름이다.
- `path`: 파일에서 위로 올라가며 `$PBOPREFIX$` 를 읽는다. 없으면 HEMTT `.hemtt/project.toml` 의 `mainprefix` 와 `prefix` 로 `\<mainprefix>\<prefix>\addons\...` 를 만든다. CfgFunctions 파일 경로가 이 게임 안 경로와 같은 함수다.
- `suffix`: 접두어를 모르면 경로 끝 조각이 가장 많이 같은 함수다. 같은 수의 후보가 둘 이상이면 `ambiguous` 와 `candidates` 를 준다.

순서는 이렇다.

1. 고친 파일과 그 파일이 상대 경로로 `#include` 하는 헤더를 같은 배치로 미션 폴더의 `arma_mcp_recompile\<id>\` 에 복사한다.
   게임은 디스크의 아무 경로나 읽지 못한다. 미션 폴더에 새로 넣은 파일은 미션이 도는 중에도 읽는다.
   SP 는 그 미션 폴더, MP 는 데디 서버가 읽는 MPMissions 사본이다.
2. `\` 로 시작하는 include 는 로드된 PBO 에서 읽는다. 게임에서 그 헤더가 다시 include 하는 것까지 따라가 하나라도 없으면 복사 전에 거절한다.
   디스크에 없는 상대 include 와 따옴표나 꺾쇠로 감싸지 않은 include(매크로 경로 등)도 거절한다. 없는 include 를 게임이 읽으면 게임이 꺼진다(0xDEAD).
   복사본은 include 를 검사할 때 읽은 그 바이트다.
3. 파일마다 서버(SP 는 그 게임)에서 함수 라이브러리와 같은 머리말(`_fnc_scriptName`)을 달아 `compileScript` 한다.
   문법 오류는 반환값에 드러나지 않고 RPT 에만 찍힌다. 이 실행의 결과 감사 줄까지 RPT 를 읽은 뒤, 복사본 경로가 든 오류 줄을 원래 파일과 줄 번호로 되돌려 `errors` 에 싣는다.
   결과 줄을 못 찾으면(`-noLogs`, 늦게 써진 RPT) 오류를 확인하지 못한 것이라 `unchecked` 로 바꾸지 않는다.
4. 하나라도 실패하면 아무 함수도 바꾸지 않는다(`applied: 0`). 함수끼리 서로 부르면 일부만 바뀐 상태가 더 헷갈리기 때문이다.
   두 파일이 같은 함수를 바꾸려 해도 `duplicate` 로 거절한다. 실패하면 게임 안 임시 변수를 비운다. 호출이 취소돼도 비운다.
5. 모두 통과하면 임시 코드가 그대로인지 본 뒤 함수 변수를 public 으로 바꾼다. 미션이 다시 시작돼 임시 코드가 사라졌으면 아무것도 쓰지 않는다.
   바꾼 답을 놓치면 서버의 함수 해시로 다시 센다. 그래도 모르면 `appliedUnknown:true` 다.
   MP 클라는 받아 둔 미션 사본만 읽어 새 파일을 못 읽는다. 그래서 서버가 컴파일한 코드를 보내고, `machines` 에 기계마다 같은 코드가 된 함수 수를 싣는다.
   모자란 기계가 있거나 확인이 시간 초과면 `ok:false` 다. 기대 기계 수를 몰라 답한 기계만 봤으면 `warning` 에 적는다. 확인은 그때 미션에 있던 기계만 본다.
6. 미션이 도는 동안 게임은 읽은 파일을 잠가 복사본을 지우지 못한다. 그 폴더는 `leftover` 에 남고,
   다음 실행(`arma_play`, `arma_launch*`)이 게임을 띄우기 전에 지운다. 같은 경로를 다시 쓰지 못해 호출마다 새 `<id>` 를 쓴다.
   데몬은 표시 파일(`.arma-mcp-stage`)이 있는 폴더만 지운다. MP 배치는 이 폴더를 싣지 않는다.
   보냈는데 끝난 것을 확인하지 못한 컴파일이 있으면 게임이 나중에 그 파일을 읽을 수 있어 복사본을 남긴다.

`status`: `ok` | `compile-error` | `unchecked` | `not-found` | `ambiguous` | `duplicate` | `final` | `no-file` | `skipped`(앞 파일이 실패해 보지 않았다).

바꾸지 못하는 것이 있다.

- config.cpp, 문자열표, 그림, 소리. PBO 를 다시 빌드하고 게임을 다시 띄운다.
- CBA `PREP` 처럼 `compileFinal` 로 넣은 함수(`final`). CBA_fnc_compileFunction 은 미션 안에도 final 로 넣는다.
- `preInit`, `postInit` 은 다시 돌지 않는다. 다시 돌릴 일이 있으면 `arma_exec` 로 부른다.
- uiNamespace 의 함수를 부르는 코드(메인 화면 UI 등)는 옛 함수를 계속 쓴다.

```
arma_recompile { "stack": "a", "files": ["E:\\src\\my_addon\\addons\\main\\functions\\fn_doThing.sqf"] }
arma_recompile { "stack": "a", "files": ["E:\\src\\my_addon\\addons\\main\\functions"] }    # 폴더의 fn_*.sqf 모두
arma_recompile { "stack": "a", "files": ["E:\\tmp\\fn_new.sqf"], "functions": ["TAG_fnc_new"] }  # 새 함수
arma_exec { "stack": "a", "code": "[] call TAG_fnc_doThing" }
```

## arma_watch — 인게임 조건 대기

조건이 참이 될 때까지 **게임 안에서** 폴링하고 충족 즉시(또는 타임아웃/정지에) 한 번만 반환한다.
`arma_exec` 를 반복 호출하거나 셸 `sleep` 으로 기다리지 않는다 — 실측으로 헬기 착륙 감시 하나에
4분간 13콜을 썼다.

| 파라미터 | 설명 |
|---|---|
| `condition` | 매 틱 평가할 SQF 불리언 식. `stop`/`stopAll` 이 아니면 필수 |
| `sample` | 매 틱 함께 기록할 SQF 식(`str` 직렬화). 조건 미충족 원인 추적용 |
| `intervalMs` | 평가 간격(ms). 기본 250, [50,5000] |
| `timeoutMs` | 최대 대기(ms). 기본 30000, [1000,300000] |
| `maxSamples` | 반환 샘플 최대 개수. 기본 8, 상한 8(인게임 500자 캡). 넘치면 앞의 개수-1 개와 마지막 값을 돌려주고 그 사이는 `samplesDropped` 로 개수만 센다. 충족 순간의 값이 마지막 샘플이다 |
| `watchId` | 워치 키를 호출자가 정한다. 영문, 숫자, `_`, `-` 로 1~64자. 응답을 받기 전에도 이 키로 `stop` 할 수 있다. 기본은 세션 태그와 시각으로 만든다 |
| `stop` / `stopAll` | 진행 중인 워치에 정지 신호. `condition` 없이 단독 사용 |

출력: `{ ok, met, reason, watchId, iterations, gameElapsedMs, sampleCount, samplesDropped, samples[], stopHint, exec, rptErrors }`

`reason`: `met` / `timeout` / `stopped` / `nil`(조건식이 nil 반환) / `type:<T>`(불리언이 아님) /
`threw:cond` · `threw:sample`(식이 예외로 종료) / `hung`.

**조건식은 매 틱 실행되므로 가볍게 유지한다.** 조건식이 죽어도 자식 `spawn` 격리 덕분에
전체 타임아웃을 태우지 않고 1~2틱 만에 `threw:` 로 돌아온다. 대기는 `sleep` 이 아니라 `uiSleep` 이라
`setAccTime` 변경에 영향받지 않는다.

```
arma_watch { "condition": "!alive HELI || (getPos HELI select 2) < 2",
             "sample": "[round (getPos HELI select 2), round (speed HELI)]",
             "intervalMs": 2000, "timeoutMs": 240000 }
arma_watch { "stop": "w_ab12cd_m1x2y3" }
```

## arma_mission_info — 미션 정보

캐시된 텔레메트리(즉답)를 반환한다. `fresh:true` 면 게임에 즉시 갱신을 요청해 push 도착 즉시 반환
(상한 1200ms — 프레임 프리즈 시에만 상한까지 대기). 미접속 시 `lastKnown`.

출력: `{ connected, world, mission, briefing, dedicated, multiplayer, cba, ace, aceVersion, aceComponents, tacmap, tacmapZeusTool, missionTime, date, fps, fpsMin, scripts, paused, focused, players:[{name,side,uid,isPlayer}], playerCount, cacheAgeMs }`

`fpsMin` 은 최근 프레임 중 가장 낮은 FPS(`diag_fpsmin`)다. `scripts` 는 지금 돌고 있는 스크립트 수
`{ spawn, execVM, exec, fsm }`(`diag_activeScripts`)다. 구버전 PBO 는 둘을 보내지 않아 `null` 이다.

`paused` 는 일시정지 메뉴(`isGamePaused`), `focused` 는 게임 창 포커스(`isGameFocused`)다.
창이 있는 쪽(SP, 플레이어가 연 서버)만 보내고 데디 서버와 구버전 PBO 는 `null` 이다.
SP 는 일시정지 메뉴가 열리면 `missionTime` 이 멈춘다. 이때 `sleep` 과 `waitUntil` 도 멈춘다.
브리지 하트비트는 실제 시간으로 돌아서 링크는 끊기지 않는다.
`focused:false` 는 창이 비활성이라는 뜻이다. `arma_play` 로 띄운 SP(`-autotest`)는 비활성이어도
게임 시간이 흐르고 FPS 가 60 아래로 묶였다(2026-10-15 실측).
`focused` 는 Windows 의 앞 창이 아니라 게임 창이 받은 활성 알림을 따른다. `focused:true` 인 창 모드 게임은 뒤에 있어도
사람이 다른 창에 치는 키를 받을 수 있다.
브리지 모드 0.5.23 부터는 시험 게임이 뒤에 있을 때 이 키를 받지 않는다. 그때도 `focused` 값은 바뀌지 않는다.
[포커스 가드](daemon.md#포커스-가드)는 기본으로 꺼져 있다.
켠 경우에도 뒤에 있는 동안 비활성 알림을 반복해서 보내지 않는다.

## arma_zeus_find: Zeus 이름으로 대상 찾기

사용자가 대상을 Zeus 화면에 보이는 이름으로 말하면 `arma_exec` 전에 이 툴로 찾는다.
유닛 종류명, 플레이어 이름, 그룹 콜사인, 차량, 모듈, 마커, 에디터 변수명이 모두 검색 대상이다.
결과 행의 `sqf` 식을 `arma_exec` 코드에 그대로 넣어 쓴다. 게임을 바꾸지 않는다.

| 파라미터 | 설명 |
|---|---|
| `source` | `mission`(기본): 맵에 있는 것. `selected`: 지금 Zeus 에서 선택한 것(`curatorSelected`). `palette`: Zeus 생성 패널(유닛 종류, 차량, 오브젝트, 모듈, 그룹 편성) |
| `query` | 이름 조각. 대소문자를 가리지 않는다. 공백으로 나눈 낱말이 모두 들어 있어도 맞는다. 비우면 목록 |
| `kind` | 하나나 배열. mission, selected: `unit`, `group`, `vehicle`, `module`, `object`, `marker`. palette: `unit`, `vehicle`, `object`, `module`, `groupTemplate` |
| `side` | `WEST`, `EAST`, `GUER`, `CIV` |
| `zeusOnly` | mission 에서 curator 편집 대상만 |
| `near` | `[x,y]` 또는 `"camera"`(Zeus 카메라). 같은 점수는 가까운 순이고 행에 `dist`(m)가 붙는다 |
| `limit` | 최대 결과 수. 기본 20, 최대 100 |
| `on` | 이름을 계산할 머신. `auto`(기본), `server`, 플레이어 이름 |

점수: 정확 일치 100, 앞부분 일치 60, 포함 40, 낱말이 모두 들어 있으면 25.

출력: `{ ok, source, machine, language, zeusOpen, hasCurator, total, returned, results[], note, exec:{count,durationMs} }`

mission, selected 행: `{ kind, label, ref, sqf, class, type, name, leader, var, group, role, side, grid, pos, zeus, local, player, units, crew, score, dist }`.
빈 필드는 빠진다. `label` 은 Zeus 엔티티 목록과 같다. 플레이어는 `소총수 (이름)`, AI 유닛과 차량과 모듈은 종류명, 그룹은 콜사인, 마커는 텍스트다. `type` 은 `label` 과 다를 때만 붙는다.
`ref` 는 netId(마커는 이름)다. `sqf` 는 그것을 되찾는 식이다.

- 객체: `("2:345" call BIS_fnc_objectFromNetId)`. 변수명이 있어도 이 식이다. `var` 는 이름을 계산한 머신에서 읽은 값이라 서버에는 없을 수 있다.
- 그룹: `("2:12" call BIS_fnc_groupFromNetId)`.
- 마커: `"marker_1"`.

`BIS_fnc_netId` 계열은 SP 에서도 동작한다. `local` 은 이름을 계산한 머신 기준이다.

palette 행: `{ kind, label, class, path, side, sqf, canAttach, attributeDialog, opensDialog, score }`.
`path` 는 진영과 하위 분류, 모듈은 카테고리다. groupTemplate 의 `sqf` 는 `configFile >> "CfgGroups" >> ...` 식이라 `BIS_fnc_spawnGroup` 에 바로 넣는다.
palette 색인은 Zeus 처럼 curator 의 `curatorAddons` 에 든 `CfgPatches >> units[]` 중 `scopeCurator == 2` 만 담는다. curator 가 없으면 전체 `CfgPatches` 를 본다. 색인은 그 머신에서 미션 동안 캐시되므로 첫 호출만 잠깐 멈출 수 있다.

머신(`on: auto`):

- 종류명과 모듈 이름은 계산한 머신의 게임 언어로 나온다. 그래서 Zeus 를 쓰는 플레이어의 클라이언트에서 계산한다.
- SP 는 그 한 대다.
- MP 에서 Zeus 플레이어가 하나면 그 클라이언트(`client` 모드)이고, 호스트면 서버다.
- 여럿이면 mission 과 palette 는 첫 사람의 머신을 쓰고 `note` 로 알린다. selected 는 `on` 을 요구한다.
- 없으면 mission 과 palette 는 서버에서 계산하고 서버 언어일 수 있다고 알린다. selected 는 오류다.

Eden 에디터 연결(`arma_status` 의 `mission.editor:true`, 게임의 `is3DEN`)이면 `arma_zeus_find` 와 `arma_zeus_module` 은 게임에 보내지 않고
`ok:false` 와 `arma_eden_find`, `arma_eden_place` 안내를 돌려준다. 에디터에는 Zeus 사용자가 없어 위 규칙대로면 서버에서 Zeus 기준 목록을 읽게 되는데,
그 목록(`scopeCurator == 2`)은 에디터 자산 패널(`scope == 2`)과 달라 에디터 전용 모듈이 빠지고 Zeus 전용 모듈이 섞인다.

결과는 인게임 500자 캡 안에서 행 단위 페이지로 나눠 받는다. 쪽마다 exec 가 한 번 더 돈다(`exec.count`).

```
arma_zeus_find { "query": "알파 1-2", "kind": "group" }
arma_zeus_find { "source": "selected" }
arma_zeus_find { "query": "소총수", "near": "camera", "limit": 5 }
arma_zeus_find { "source": "palette", "kind": "module", "query": "치료" }
arma_exec { "code": "(\"2:12\" call BIS_fnc_groupFromNetId) move [4500,1200,0]" }
```

## arma_zeus_module: Zeus 모듈 실행

Zeus 모듈을 Zeus 에서 놓은 것과 같은 경로로 실행한다. 사용자가 모듈 실행을 명시적으로 요청했을 때만 쓴다.

| 파라미터 | 설명 |
|---|---|
| `module` | 클래스명 또는 Zeus 에 보이는 모듈 이름 |
| `pos` | 월드 좌표 `[x,y]`. 생략하면 `target` 위치, 그것도 없으면 Zeus 화면 중앙(`screenToWorld [0.5,0.5]`) |
| `target` | `arma_zeus_find` 의 `ref`. 부착형 모듈(`curatorCanAttach`)의 대상이자 커서 아래 대상 |
| `on` | `auto`(기본, Zeus 를 쓰는 플레이어), `server`, 플레이어 이름 |
| `dryRun` | 이름 해석과 위치만 보고 만들지 않는다 |
| `observeMs` | 만든 뒤 결과를 보기까지 기다리는 시간. 기본 1500, 최대 10000 |

이름 해석: 클래스명이면 그대로 쓴다. 아니면 palette 의 module 검색에서 단독 최고점만 받는다.
여러 모듈이 같은 점수로 걸리면 만들지 않고 `candidates:[{class,label}]` 를 돌려준다.

출력: `{ ok, outcome, machine, module:{class,label,category,canAttach,attributeDialog,opensDialog}, pos, target, targetKind, logicRef, dialogOpened, zeusOpen, curatorAdded, note, rptErrors }`

`outcome`:

- `consumed`: 모듈 함수가 돌고 로직이 스스로 지워졌다.
- `persistent`: 로직이 남았다. 서버에서 그 플레이어의 curator 편집 대상에 넣는다(`curatorAdded`).
- `dialog`: 그 플레이어 화면에 창이 떴다. 입력은 그 사람이 한다.

흉내 내는 Zeus 배치 경로(BIS `fn_moduleInit`, `fn_curatorObjectPlaced`, `fn_curatorAttachObject` 기준):

1. `createGroup [sideLogic, true]` 의 그룹에 `isCuratorModuleGroup` 을 전역으로 둔다. `bis_fnc_moduleInit` 이 이 표시를 보고 Zeus 배치로 판단해 바로 활성화한다.
2. `createUnit` 으로 모듈을 만든다.
3. `bis_fnc_curatorObjectPlaced_mouseOver` 에 대상을 남긴다.
4. 부착형이고 대상이 객체면 `bis_fnc_curatorAttachObject_object` 를 두고 `attachTo` 한다.

이 넷을 `isNil` 안에서 한 번에 한다. `bis_fnc_moduleInit` 은 함수를 spawn 뒤에 부르므로 함수보다 먼저 끝난다.
모듈은 Zeus 를 쓰는 플레이어의 머신에서 만든다. 그래야 `local _Logic` 과 `player` 에 기대는 모듈이 Zeus 배치와 같게 돈다.

흉내 내지 못하는 것:

- Zeus 에서 놓을 때 뜨는 속성 창(`curatorInfoType`). 모듈은 기본값으로 돈다. `attributeDialog` 로 알린다.
- 엔진의 `CuratorObjectPlaced` 이벤트. 이 이벤트에 붙은 다른 모드 동작은 일어나지 않는다.
- 실시간 `curatorMouseOver` 를 직접 읽는 모듈은 대상을 못 볼 수 있다.

```
arma_zeus_module { "module": "주변 10m 완전 치료", "target": "2:345" }
arma_zeus_module { "module": "PH_Mission_VarName", "target": "2:9" }
arma_zeus_module { "module": "번개", "dryRun": true }
```

## Eden 에디터 툴: `arma_eden_scene`, `arma_eden_find`, `arma_eden_look`, `arma_eden_place`, `arma_eden_edit`

Eden 에디터를 연 게임에서 엔티티를 읽고, 자산 패널에서 찾고, 보고, 놓고, 고친다. 미션이 아니라 에디터에 붙은 브리지가 필요하다.
Zeus 툴과 나누는 기준은 게임의 `is3DEN`(`arma_status` 의 `mission.editor`)이다. 에디터에서는 `arma_eden_*` 만 되고 Zeus 툴은 거절한다.
애드온의 `Cfg3DEN >> EventHandlers` 가 에디터를 열 때 브리지를 켜고(`fn_initEditor`), 미리보기를 시작하면 끄고(`fn_stopEditor`),
미리보기가 끝나면 다시 켠다. 미리보기 동안은 보통 미션 브리지가 돈다. `arma_status` 의 `mission.editor` 가 `true` 면 에디터 연결이다.

에디터 연결의 제약:

- `arma_exec` 는 `mode: server` 만 된다. `all` 과 `client` 는 `ERROR: mode '...' is unavailable in the Eden editor` 로 끝난다.
- 플레이어가 없고 `missionTime` 이 흐르지 않는다. 저장하지 않은 새 미션은 `mission` 이 빈 문자열이다.
- 바뀐 내용은 사용자가 에디터에서 저장하기 전까지 미션 파일에 쓰이지 않는다. 툴은 저장하지 않는다.

좌표는 Arma 월드다. +X 동쪽, +Y 북쪽, 높이는 해수면 기준(ASL) m 이고 방위각은 북쪽에서 시계 방향 도다.
물체의 앞은 모델 +Y 다. 툴 설명에도 같은 문장을 넣어 LLM 이 블렌더 같은 다른 축과 섞지 않게 한다.

### 설계

블렌더 MCP(ahujasid/blender-mcp, Blender Lab 공식 MCP, blender-ai-mcp)와 장면 배치 연구(Holodeck, LayoutVLM, VULCAN)에서 가져왔다.

- 판정은 잰 값으로 한다. 엔티티 줄마다 지면 판정(`ground`)을, 결과마다 상자 겹침(`overlaps`)을 붙인다.
  화면(`arma_eden_look`)은 확인용이다. VULCAN 은 판정 없는 Blender-MCP 배치에서 단계의 46%에 겹침, 77%에 뜸을 쟀다.
- 좌표보다 관계를 받는다. `on`, `beside`, `face`, `alignWith` 를 받아 게임에서 잰 크기로 서버가 좌표를 푼다.
  LayoutVLM 은 관계를 풀지 않고 LLM 이 자세를 바로 찍게 하자 점수가 58.8 에서 6.7 로 떨어졌다.
- 고친 뒤 바로 다시 재서 돌려준다. 확인 호출을 따로 하지 않아도 된다.
- 호출 한 번이 에디터 실행 취소 한 단계다(`collect3DENHistory`, BI 의 `fn_3den_onKeyDown` 과 같은 방식).
- 클래스가 틀리면 아무것도 만들지 않고 후보를 돌려준다. 후보는 `arma_eden_find` 와 같은 자산 색인에서 찾는다.
- 좌표 `at` 은 모든 툴에서 상자 중심이다. 위치 속성은 모델 원점이라, 만들거나 옮긴 뒤 상자 중심을 재서 그 자리로 맞춘다.
  원점이 상자 중심에서 벗어난 모델(컨테이너 숙소 `Land_Cargo_House_V1_F` 는 약 1 m)도 `beside` 와 `on` 이 어긋나지 않는다.

잰 값은 게임이 `toFixed 2` 로 찍은 문자열로 온다. `str` 은 유효숫자 6자리라 Altis 좌표 `12345.67` 이 `12345.7` 이 된다.
결과는 Zeus 툴과 같은 쪽 나누기(`AHC_MCP_pg`)로 500자 캡을 넘는다.

### 엔티티 줄

`arma_eden_scene` 의 `entities`, `arma_eden_place` 의 `created`, `arma_eden_edit` 의 `changed` 가 같은 모양이다.

| 필드 | 설명 |
|---|---|
| `id` | Eden 엔티티 id(`get3DENEntityID`). 다른 툴에 이 값을 준다 |
| `kind` | `unit`, `vehicle`, `object`, `logic`(모듈), `trigger`, `marker` |
| `class`, `name`, `layer` | 클래스, 변수 이름(마커는 마커 이름), 레이어 이름 |
| `at`, `dir` | 상자 중심 `[x, y]` 와 방위각 |
| `size` | `[폭, 길이, 높이]` m. `boundingBoxReal` 의 모델 축 상자다(폭은 오른쪽, 길이는 앞) |
| `z.bottom`, `z.attr` | 상자 바닥 높이(ASL), 에디터 위치 속성의 z(에디터 화면에 보이는 높이) |
| `ground` | `ground`, `floating <틈 m>`, `sunk <깊이 m>` |
| `slope` | 네 모서리 틈이 0.3 m 이상 벌어지면 그 폭. 경사면이다 |
| `tilt`, `water`, `selected` | 1도 이상 기울면 각, 물 위, 에디터에서 선택됨 |

지면 판정: 상자 아래 네 모서리마다 상자 위에서 아래로 선을 쏴(`lineIntersectsSurfaces`, 자기는 뺀다) 처음 닿은 표면까지 잰다.
표면은 지형(`getTerrainHeightASL`)보다 낮지 않다. 가장 작은 틈이 0.05 m 를 넘으면 `floating`, 어느 모서리든 0.05 m 보다 들어가 있으면 `sunk` 다.
경사면에 똑바로 선 건물은 오르막 쪽이 묻혀 `sunk` 와 `slope` 가 함께 나온다. 게임에서도 흔한 배치다.
다른 물체가 모서리 위로 겹쳐 있으면 그 물체 윗면에 닿아 `sunk` 가 된다.

겹침: 방향이 다른 상자끼리 분리축으로 수평 겹침 깊이를 잰다. 높이가 0.05 m 이하로 겹치면(위에 올려 둔 것) 치지 않는다.
상자끼리의 판정이라 실제 메시가 닿았는지는 아니다. 맵 물체는 `b` 가 `map:<클래스>` 다(나무는 모델 이름).

### arma_eden_scene

| 파라미터 | 설명 |
|---|---|
| `ids` | 이 id 들만 |
| `kind` | 하나나 배열 |
| `query` | 클래스, 변수 이름, 레이어, 표시 이름 조각(대소문자 무시) |
| `layer` | 이 레이어 이름만(대소문자 무시, 정확히 같은 이름) |
| `near`, `radius` | `[x, y]` 둘레 반경(기본 50 m) 안의 것만 가까운 순으로 |
| `selected` | 에디터에서 지금 선택한 것만 |
| `limit` | 기본 30, 최대 100 |

출력: `{ ok, world, mission, matched, returned, selectedCount, entities, overlaps, note, exec }`. `overlaps` 는 돌려준 엔티티끼리만 본다.

### arma_eden_find

에디터 오른쪽 자산 패널(유닛, 차량, 빈 물체, 모듈, 그룹 편성, 마커)에서 표시 이름이나 클래스 조각으로 찾는다.
사용자가 물체를 화면에 보이는 이름("캠핑 테이블", "지형 물체 숨기기")으로 말하면 `arma_eden_place` 전에 부른다. 게임을 바꾸지 않는다.

| 파라미터 | 설명 |
|---|---|
| `query` | 표시 이름, 클래스, 경로 조각(대소문자 무시). 낱말이 모두 들어 있어도 맞는다. 비우면 목록 |
| `kind` | 하나나 배열. `unit`, `vehicle`, `object`, `module`, `group`, `marker` |
| `side` | `WEST`, `EAST`, `GUER`, `CIV`, `EMPTY`(빈 물체) |
| `limit` | 기본 20, 최대 100 |

출력: `{ ok, language, total, returned, results, note, exec }`. 행: `{ kind, label, class, path, side, place, is3DEN, zeus, sqf, score }`.

- `place` 는 `arma_eden_place` 의 항목에 그대로 넣는 `class` 와 `type` 이다(모듈은 `type:'logic'`, 마커는 `type:'marker'`).
- 모듈의 `is3DEN` 은 에디터 속성 창을 쓰는 모듈(config `is3DEN = 1`), `zeus` 는 Zeus 목록에도 있는 것(`scopeCurator == 2`)이다.
- 그룹 편성은 `place` 가 없고 `sqf` 가 `configFile >> "CfgGroups" >> ...` 식이다. `create3DENComposition` 에 쓴다.
- 점수는 `arma_zeus_find` palette 와 같다. 정확 일치 100, 앞부분 60, 포함 40, 낱말이 모두 들어 있으면 25.

색인 기준이 Zeus palette 와 다르다.

| | Zeus palette | `arma_eden_find` |
|---|---|---|
| 담는 것 | curator 의 `CfgPatches >> units[]` 중 `scopeCurator == 2` | `CfgVehicles` 중 `scope == 2`, `CfgGroups`, `CfgMarkers` 중 `scope == 2` |
| 경로 | 세력 > 하위 분류, 모듈은 카테고리 | 유닛과 차량은 세력 > `editorSubcategory`, 빈 물체는 `editorCategory` > `editorSubcategory`, 모듈은 카테고리 |
| 캐시 | 그 머신의 `missionNamespace`(미션 동안) | `uiNamespace` 의 `AHC_MCP_ea`(게임 동안. 모드 구성은 게임을 다시 켜야 바뀐다) |

에디터 패널의 분류 기준은 BI 위키의 [Eden Editor: Object Categorization](https://community.bistudio.com/wiki/Eden_Editor:_Object_Categorization) 이다.
첫 호출은 색인을 만드느라 한 프레임 멈출 수 있다. 실제 패널 목록과 같은지는 `docs/testing.md` 에서 본다.

### arma_eden_look

대상이 화면에 들어오게 에디터 카메라(`get3DENCamera`)를 옮겨 찍는다. 이미지가 먼저 오고 JSON 이 뒤에 온다.

| 파라미터 | 설명 |
|---|---|
| `ids` 또는 `at`, `radius` | 담을 엔티티, 또는 점과 반경(기본 15 m) |
| `views` | `top`, `front`(대상의 앞에서), `side`(대상의 오른쪽에서), `iso`(앞 오른쪽 위 35도). 기본 `["iso","top"]` |
| `restore` | 끝나고 카메라를 원래 자리로. 기본 true |
| `delayMs`, `maxWidth` | 옮긴 뒤 찍기 전 대기(기본 400), 이미지 폭(기본 1024) |

`shots[].labels` 는 엔티티 상자 중심이 화면 어디에 있는지다(`worldToScreen`, 폭과 높이에 대한 0~1 비율). 화면 밖이면 `onScreen:false`.
id 를 여럿 주면 front 는 남쪽에서 북쪽을 본다. 카메라는 지형 위 1.5 m 아래로 내려가지 않는다.
에디터 패널이 화면 가장자리를 가린다. 판정은 이미지가 아니라 `ground` 와 `overlaps` 로 한다.

### arma_eden_place

사용자가 배치를 요청했을 때만 쓴다. `items` 는 20개까지다.

| 항목 필드 | 설명 |
|---|---|
| `class` | CfgVehicles 클래스. 마커는 CfgMarkers |
| `type` | `object`(기본, 물체, 차량, 유닛), `logic`(모듈), `trigger`, `marker` |
| `at` | 상자 중심. `[x, y]` 는 지면에, `[x, y, z]` 는 바닥을 그 높이(ASL)에 |
| `on`, `offset` | 그 엔티티 위에. 높이는 물체 중심 아래로 쏜 선이 그 엔티티에 닿은 곳(없으면 상자 윗면). `offset` 은 그 엔티티 축 기준 `[오른쪽, 앞]` m |
| `beside` | `{ id, side, gap, offset }`. 그 엔티티의 `front`, `back`, `left`, `right` 에 상자끼리 맞닿게(`gap` m 띄워) 놓는다 |
| `dir`, `face`, `alignWith` | 방위각, 그 id 나 `[x, y]` 를 바라보게, 그 엔티티와 같은 방향으로. 없으면 0, `beside` 는 그 엔티티 방향 |
| `ground` | false 면 높이를 건드리지 않는다(에디터 스냅 그대로) |
| `name` | 변수 이름 |

`at`, `on`, `beside` 중 하나가 필요하다. 순서:

1. `on`, `beside`, `face`, `alignWith` 의 엔티티를 잰다. 없는 id 가 있으면 멈춘다.
2. 클래스가 있는지 보고 크기를 잰다. 크기는 지역 단순 물체(`createSimpleObject`)를 높이 2000 m 에 잠깐 만들어 재고 바로 지운다.
   에디터 엔티티가 아니라 실행 취소 기록에 남지 않는다. 없는 클래스가 있으면 아무것도 만들지 않고 `unknown[].candidates` 를 돌려준다.
   후보는 `arma_eden_find` 의 색인에서 `type` 에 맞는 종류로(물체는 유닛, 차량, 빈 물체) 클래스 이름을 찾은 다섯이다.
3. 서버가 상자 중심과 방향을 푼다(`src/eden/edenRuntime.ts` 의 `solvePlacement`).
4. `collect3DENHistory` 안에서 `create3DENEntity` 로 만들고, 방향을 맞추고, 상자 중심을 3의 자리로 옮기고, 높이를 맞춘다.
   지면이면 가장 가까운 모서리가 표면에 닿게 내린다.
   유닛의 지면은 에디터 스냅에 맡긴다. 사람 상자 바닥이 발바닥과 같지 않다.
5. 만든 것과 둘레(상자 반지름 + 8 m 안의 맵 물체와 엔티티, 12개까지)를 다시 잰다.

출력: `{ ok, created, failed, overlaps, note, exec }`. 기본으로 만든 것을 에디터에서 선택해 사용자에게 보여 준다(`select:false` 로 끈다).

### arma_eden_edit

| 연산 필드 | 설명 |
|---|---|
| `id` | 고칠 엔티티 |
| `at`, `by`, `on`, `beside` | 새 자리. `by` 는 지금 자리에서 `[dx, dy(, dz)]` m(월드 축) |
| `dir`, `turn`, `face`, `alignWith` | 새 방향. `turn` 은 지금 방향에 더한다 |
| `ground`, `z` | 위치가 바뀌면 지면에 내린다. `ground:false` 는 그대로, `ground:true` 는 위치가 그대로여도 내린다. `z` 는 위치를 두고 바닥만 그 높이(ASL)에 |
| `name` | 새 변수 이름. 빈 문자열이면 지운다 |
| `delete` | 지운다(`delete3DENEntities`) |

`ops` 는 30개까지다. `undo: n` 은 에디터 실행 취소(`do3DENAction "Undo"`)를 n 번 누르고, `ops` 와 함께 주지 않는다.
출력: `{ ok, changed, deleted, missing, overlaps, note, exec }`.

```
arma_eden_scene { "near": [3520, 4380], "radius": 30 }
arma_eden_find { "query": "캠핑 테이블", "kind": "object" }
arma_eden_find { "kind": "module", "query": "지형" }
arma_eden_place { "items": [{ "class": "Land_CncBarrier_F", "beside": { "id": 41, "side": "front", "gap": 0.2 } }] }
arma_eden_place { "items": [{ "class": "Land_Can_V3_F", "on": 52, "offset": [0.3, 0] }] }
arma_eden_edit { "ops": [{ "id": 60, "face": 41 }, { "id": 61, "by": [0, 2] }] }
arma_eden_look { "ids": [41, 60, 61], "views": ["iso", "top"] }
arma_eden_edit { "undo": 1 }
```

## arma_status — 상태

입력: `{ stack?, waitFor?: 'none'|'game'|'dedicated', timeoutMs? }`. `waitFor`를 지정하면 현재 HTTP 세션만
해당 준비 상태를 기다리며, 다른 세션이나 데몬 수명에는 영향을 주지 않는다.

`stack` 을 주면 아래 게임 쪽 필드(연결, 미션, 프로세스, RPT, `operation`)가 그 스택의 것이다. 출력의 `stack` 이 고른 스택이다.
`stacks` 는 모든 스택의 요약이다. 항목은 `{ id, port, pipe, root, listener, linkPhase, dllPid, dllVersion, mission,
processes[{pid,image,role,index}], operation, testMods, overlays }` 다. `processes` 는 목록을 읽지 못했으면 `null` 이다.
상태 조회는 창 헬퍼가 1초 안에 관찰한 프로세스 목록을 쓴다. 시작 시각, 이미지명, 명령줄을 모두 확인한 목록만 사용한다.
관찰이 없으면 모든 스택이 Windows 조회 한 번을 공유하고 결과를 3초간 재사용한다.
실행 전 검사, 창 캡처, 종료는 매번 새 목록으로 대상을 확인한다.
`dllPid` 는 hello 가 알린 게임 프로세스 pid 이고 0.5.0 이전 DLL 이면 `null` 이다.
`windowTiler` 는 창 4분할이 보는 게임 창 목록 `[{ pid, stack, label, slot, manual, windowed, external?, hold?, retryAt? }]` 이다. 데몬을 거치지 않고 직접 띄운 시험 게임은 `external` 이 `true` 이고 `stack` 이 `~external` 이다. `slot` 은 0(주 모니터 왼쪽 위)부터이고
0 에서 3 이 주 모니터, 4 에서 7 이 다음 모니터(주 모니터 밖에서 가장 왼쪽)다. 칸이 없으면 `null`, `manual` 은 사람이 옮겨 타일러가 손대지 않는 창이다.
`hold` 는 [`arma_window`](#arma_window-게임-창-크기-잠깐-바꾸기) 로 잠깐 정한 크기 `{ width, height, until }` 이다. `retryAt` 은 자꾸 밀려나는 창을 다시 칸에 맞출 시각이다.
창 4분할, 포커스 가드, 앞 창 되돌리기, 키 놓기, 메시지 창 처리가 모두 꺼져 있으면 `windowTiler` 가 `null` 이다.
포커스 가드만 켜져 있으면 같은 목록이 나오고 `slot` 은 늘 `null` 이다.

`gameDialogs` 는 최근 30분 동안 데몬이 띄운 클라와 전용 서버(모든 스택)에 뜬 Windows 메시지 창이다. 오래된 것이 앞이다.
서버 창의 `label` 은 `<스택> 서버` 다.
항목은 `{ stack, label, pid, title, text, buttons, state, pressed?, missingAddon?, seenAt, closedAt }` 이다.
`state` 는 아래 중 하나다. 열린 창은 30분이 지나도 나온다. 창 헬퍼가 돌지 않으면 `gameDialogs` 가 `null` 이다.

| state | 뜻 |
|---|---|
| `dismissing` | 데몬이 누르는 중 |
| `dismissed` | 데몬이 `pressed` 버튼을 눌러 닫힘 |
| `closed` | 데몬이 누르지 않았는데 닫힘(사람이 눌렀거나 게임이 꺼짐) |
| `open` | 데몬이 누르지 않는 창(버튼이 여럿, `windowTiler.dismissDialogs:false`). 게임이 멈춰 있다 |
| `failed` | 데몬이 4번 눌러도 안 닫힘. 게임이 멈춰 있다 |

`missingAddon` 은 본문이 `Addon 'a' requires addon 'b'` 꼴일 때의 b 다. b 가 든 모드가 모드 목록에 없다.
이 스택의 창은 `hints` 에도 한 줄씩(최근 5개) 오른다.
`waitFor` 는 이 스택의 클라나 서버가 `open` 이나 `failed` 창에 멈추면 바로 끝나고 `wait.blockedByDialog` 에 그 창을 싣는다.
규칙은 [daemon 문서의 게임 메시지 창](daemon.md#게임-메시지-창)에 있다.

`gameCrashes` 는 최근 30분 동안 크래시한 시험 게임(모든 스택)이다. 오래된 것이 앞이고, 창 헬퍼가 돌지 않으면 `null` 이다.
항목은 `{ id, stack, label, role, pid, crashedAt, window, summary?, rpt?, mdmp? }` 이다. `id` 로 [`arma_crash`](#arma_crash-크래시한-게임-보기) 를 부르면 호출 스택까지 나온다.
데몬 없이 띄운 시험 게임과 다른 데몬의 시험 게임은 `stack` 이 `~external` 이다.
`window` 는 Crash Reporter 창의 상태다. 값은 위 표와 같고 `dismissed` 는 데몬이 보고서를 보내지 않고 닫은 것이다. `none` 은 창이 없었다는 뜻이다(전용 서버).
이 스택의 크래시는 `hints` 에도 오른다.
`waitFor` 는 이 스택의 게임이 죽었으면 바로 끝나고 `wait.crash` 에 그 크래시를 싣는다. 부르기 60초 전에 난 크래시까지 보고, 그 뒤에 다시 띄운 게임이 있으면 계속 기다린다.

출력에는 기존 필드와 함께 `daemonVersion`, `daemonUptimeMs`, `sessions`, `operation`,
`gameConnectionGeneration`, `rawConnected`, `bridgeReady`가 포함된다.

`rawConnected`는 DLL 소켓 연결, `bridgeReady`는 hello/sessionInfo와 미션 텔레메트리까지 받은 상태다.
`waitFor:'dedicated'`는 여기에 `mission.dedicated=true`와 비어 있지 않은 world/mission까지 요구한다.
`serverProcessRunning`/`newestServerRpt` 는 데디 서버 상태. 프로세스 탐지는 설정된
`arma.serverExePath` 의 파일명을 먼저 보고, 없으면 알려진 대체 이미지(`arma3serverprofiling_x64.exe`,
`arma3server.exe`)까지 확인한다 — 실제로 실행 중인 이름은 `serverProcessImage` 로 나온다.

`linkPhase` 는 게임 링크 단계다: `none`(소켓 없음) / `pre-bridge`(DLL 은 붙었지만 미션이 없어
SQF 브리지가 없음 — 로비다, 연결 실패가 아니다) / `live` / `stale`(살아 있었는데 조용해짐).
`pre-bridge` 상태에서는 SQF 툴을 쓸 수 없고, 미션이 뜨면 자동으로 `live` 가 된다.
`bridgeCompatible` 은 배포된 DLL 과 데몬의 major.minor 가 같은지다 — patch 차이만으로는
DLL/PBO 를 재배포할 이유가 없다(exec 경로가 호환된다).

`sessions` 는 `{ total, byTransport, sessions[] }` 다. `byTransport` 는 `relay`, `remote-http`, `standalone`, `cli` 별 세션 수다.
`cli` 는 셸의 `arma-mcp` 명령이 연 세션이고 명령이 끝나면 닫힌다.

`operation` 은 실행 lease 를 쥔 작업이다. 모양은 `{ operation, startedAt, elapsedMs, owner? }` 이고,
lease 가 비어 있으면 `null` 이다. `operation.owner` 는 그 lease 를 잡은 세션이다.
모양은 `{ session, transport }` 이고, `session` 은 `sessions[].shortId` 와 같다.
실행 계열 도구(`arma_launch`, `arma_launch_mp`, `arma_launch_server`, `arma_play`,
`arma_scaffold_mission`, `arma_kill`)가 lease 를 못 잡으면 `busy` 에 같은 스냅샷을 싣는다.
그 lease 가 호출한 세션의 것이면 `busy.mine: true` 가 붙는다. 에러 문장은 전과 같다.
`arma_launch`, `arma_launch_mp`, `arma_launch_server` 의 `dryRun` 은 lease 를 잡지 않아 `busy` 가 오지 않는다.
`arma_play` 는 `dryRun` 에서도 lease 를 잡는다.

```
{ "ok": false, "error": "another launch operation is already in progress",
  "busy": { "operation": "arma_play", "startedAt": 1790000000000, "elapsedMs": 41250,
            "owner": { "session": "a1b2c3d4", "transport": "relay" } } }
```

`profiles` 는 `arma_play` 의 `profile` 로 부를 수 있는 저장된 프로필 이름이다.
프로필 파일이 깨졌으면 목록은 비고 `profilesError` 에 파일 경로와 이유가 담긴다.

`web: { state, url, host, port, sseClients, webRoot, note? }` — 웹 게시 서버 상태.
`state: 'port-busy'` 는 다른 세션이 웹 포트를 쥔 상태(5s 재시도; webroot 공유라 publish 는 그 세션이 서빙·리로드를 대행).

운영 daemon은 게임 파이프를 독점한다. 이미 다른 daemon이 파이프를 쥐고 있으면 시작 자체가 실패한다.
여러 MCP 세션은 각자 파이프를 열지 않고 같은 daemon을 공유한다.
이름 있는 스택의 파이프도 이 daemon 이 연다. 스택 파이프가 이미 쓰이고 있으면 그 스택만 열리지 않고(`listener:'pipe-unavailable'`) daemon 은 계속 돈다.
`lastFrameAgeMs` 는 DLL 로부터 마지막 프레임을 받은 후 경과(ms, 미접속 -1). `link.staleAfterMs`(기본 15000)
이상 무수신이면 half-open 으로 간주해 연결을 끊는다(죽은 링크에서 exec 가 풀 타임아웃을 소모하지 않도록).
`armaProcessRunning` 은 3s TTL 캐시(비동기 tasklist).

`game` 은 최근 텔레메트리의 `{ missionTime, fps, fpsMin, paused, focused }` 다. 연결이 없거나 텔레메트리를
아직 못 받았으면 `null` 이다. 각 값의 뜻은 `arma_mission_info` 와 같다. SP 에서 `paused:true` 면
게임 시간이 멈춰 있어 `sleep` 과 `waitUntil` 을 쓰는 SQF 가 진행하지 않는다.

**모드 감지 (CBA / ACE / TacMap)**: `cba`/`ace` 는 각 모드 로드 여부. ACE 로드 시 `aceVersion`(예 "3.21.0.110")과
`aceComponents`(감지된 ACE 컴포넌트 CfgPatches 클래스 배열)를 보고하고, `hints` 로 능동 활용을 유도한다.
**에이전트는 `ace=true` 면 `arma_exec` 로 `ace_*` 함수를 적극 활용하되, 서브시스템 함수는 `aceComponents` 에
해당 컴포넌트가 있는지 확인 후 호출한다** (예: `ace_medical_treatment` 있으면 `ace_medical_treatment_fnc_*`).
CBA/ACE 는 게임 안 애드온이 접속해야 채워진다.

`tacmap`/`tacmapZeusTool` 은 **AHC_TacticalMap** / **AHC_ZeusTool** 로드 여부다(`true`/`false`/`null`=미상 3-state,
`null` 은 구버전 `@arma_mcp` PBO 가 필드를 보내지 않은 경우). `tacmap=true` 면 `hints` 가 `arma_tacmap_*` 툴로
유도한다. `tacmapZeusTool` 은 **무전 자막의 동작 여부가 아니라 사운드 유무만** 결정한다 — `docs/tacmap.md` 참조.

**자동 업데이트 대기**: 세션 시작 자동 업데이트가 받아둔 버전이 실행 중인 데몬보다 높으면 `hints` 에
"세션을 새로 열면 적용됩니다" 한 줄이 실린다. 적용되고 나면 저절로 사라진다. SessionStart 훅이 없는
호스트에서는 이것이 유일한 가시 채널이다 — `docs/daemon.md` 의 "자동 업데이트" 절 참조.

## RPT 툴

| 툴 | 입력 | 용도 |
|---|---|---|
| `arma_rpt_list` | `limit?`, `source?`, `client?` | RPT 파일 목록(최신=파일명 정렬 최대) |
| `arma_rpt_read` | `file?`(newest), `tailLines?`(80), `fromOffset?`, `maxBytes?`(65536), `source?` | tail/오프셋 커서 읽기. `endOffset`→`fromOffset` 재전달로 증분 폴링 |
| `arma_rpt_search` | `pattern`, `file?`, `fromOffset?`, `maxMatches?`(50), `contextLines?`(2), `caseSensitive?`, `source?` | 정규식 검색(스트리밍, 대용량 안전) |
| `arma_rpt_errors` | `since?`(lastExec/missionStart/fileStart), `file?`, `fromOffset?`, `source?` | SQF 오류 블록 그룹핑 |
| `arma_rpt_wait` | `pattern`, `file?`(newest/next/이름), `timeoutMs?`(30000), `fromEnd?`(true), `fromOffset?`, `source?` | 패턴 대기(250ms 폴링). `file:'next'`=런치 후 새 RPT 대기 |

모든 RPT 툴은 `stack` 과 `client` 도 받는다. `client` 는 client 소스의 클라 순번(기본 1)이다.

`source`: `'auto'`(기본) | `'client'` | `'server'`. `auto`는 현재 라이브 텔레메트리가
`dedicated:true`이면 서버 `-profiles`의 `arma3server_x64_*.rpt`, 그 외에는
`%LOCALAPPDATA%\Arma 3`의 `Arma3_x64_*.rpt`를 선택한다. 프로파일링 exe 의 RPT(`arma3profiling_x64_*.rpt`,
`arma3serverprofiling_x64_*.rpt`)도 같은 쪽에서 찾는다. 이름 앞부분이 exe 마다 달라서 최신 판정은 이름 뒤의 시각으로 한다.
모든 응답은 실제 선택값인
`resolvedSource`를 반환한다. 연결 전 외부 서버를 진단할 때는 `source:'server'`를 명시한다.

`lastExec` 커서는 MCP 세션별로 분리된다. 병렬 SQF가 같은 RPT 구간에 오류를 기록하면 엔진 로그 자체에는
세션 식별자가 없으므로, 서로의 오류 블록이 겹칠 가능성이 있다는 `note`가 응답에 포함될 수 있다.

`arma_rpt_search`/`arma_rpt_errors(fileStart)` 는 `fromOffset` 미지정 시 파일 처음부터 스캔한다 —
수백 MB RPT 에선 `arma_rpt_list` 의 `sizeBytes` 나 이전 응답의 `endOffset` 으로 `fromOffset` 을 주는 것을 권장.

`arma_rpt_wait` 의 `fromOffset` 은 그 바이트 위치부터 감시한다. 대기 전에 이미 기록된 줄도 그 위치 뒤면 찾는다.
`file` 에 파일명이나 절대경로를 함께 준다. `newest` 와 `next` 는 가리키는 파일이 바뀔 수 있어 쓸 수 없다.
그런 `file` 과 함께 주거나 `file` 없이 주면 기다리지 않고 `{found:false, error}` 로 돌아온다.
`fromOffset` 을 주면 `fromEnd` 와 프리스캔은 쓰지 않는다.
`arma_exec` 결과의 `rptCursor` 를 그대로 넘기는 것이 주된 쓰임이다.

```
arma_rpt_wait { "pattern": "MY_MARKER", "file": "<rptCursor.file>", "fromOffset": <rptCursor.offset>, "timeoutMs": 60000 }
```

`arma_rpt_wait` 는 애드온의 exec 감사 줄(`"[ArmaMCP] [EXEC] ...`)에 맞추지 않는다. 커서 뒤에는 exec 한 코드를 그대로 실은 감사 줄과
결과 감사 줄이 먼저 기록된다. 코드 속 `MY_MARKER` 나 nil 결과 줄의 `Error in expression` 이 거기서 먼저 맞으면
기다리던 일이 일어나기 전에 답하게 된다. `[EXEC]` 가 아닌 `[ArmaMCP]` 줄(예: `server bridge` 준비 마커)은 그대로 맞는다.
애드온은 여러 줄 코드와 결과를 감사 줄 한 줄에 찍는다. 줄바꿈은 공백으로 바뀐다.

## arma_crash: 크래시한 게임 보기

크래시한 시험 게임의 덤프(mdmp)와 RPT 를 데몬이 푼 결과를 본다. 디버거나 심볼 파일이 없어도 된다.

```text
arma_crash { "stack": "a" }
arma_crash { "id": "20261230-095712-a_c1" }
arma_crash { "mdmp": "C:\\Users\\me\\AppData\\Local\\Arma 3\\Arma3_x64_2026-12-30_09-53-50.mdmp" }
```

| 입력 | 뜻 |
|---|---|
| `stack` | 이 스택의 마지막 크래시를 본다. 기본은 `default` 다 |
| `id` | 크래시 하나를 고른다. 어느 스택의 것이든 된다 |
| `mdmp` | 기록에 없는 덤프를 푼다. `.mdmp` 파일의 절대 경로다. 옆에 놓인 같은 실행의 RPT 도 읽는다 |
| `full` | `true` 면 레지스터와 모든 모듈의 경로까지 싣는다 |

| 출력 | 내용 |
|---|---|
| `crash` | `arma_status` 의 `gameCrashes` 항목과 같다. 본 크래시가 없으면 `null` 이다 |
| `summary` | 한 문장 요약. 예: `ACCESS_VIOLATION(0xc0000005): demo_x64.dll+0x154b 에서 0x7ff665da4bbc 쓰기` |
| `findings` | 확인한 사실들. 모드 DLL 이 호출 스택에 있는지, 스레드, 켠 뒤 지난 시간, 미션, 마지막 exec, 마지막 SQF 오류 |
| `dump.stack` | 크래시한 스레드의 호출 스택. 맨 앞이 멈춘 자리다. 항목은 `{ at, kind, symbol?, guessed? }` 이다 |
| `dump.modModules`, `dump.otherModules` | 불러와 있던 모드 DLL(경로와 버전)과, 게임도 Windows 도 아닌 DLL 의 이름 |
| `rpt` | 엔진이 적은 예외와 `errorMessage`, `lastExec`, 마지막 SQF 오류 셋, 크래시 앞 마지막 30줄 |
| `problems` | 못 읽은 파일과 그 까닭 |
| `deletedFiles` | 지금은 지워진 원본 파일. 푼 결과는 데몬이 따로 남겨 그대로 나온다 |
| `recent` | 최근 크래시 10개(모든 스택). `id` 를 주지 않았을 때만 있다 |

- `kind` 는 `mod`(`-mod` 폴더의 DLL), `game`, `system`(Windows), `other`(오버레이 등), `unknown`(모듈 밖 주소)이다.
- 예외가 난 모듈이나 스택에 든 모드 DLL 이 곧 원인은 아니다. 다른 코드가 먼저 망친 메모리를 건드렸을 수도 있다.
- 예외 `0xdead` 는 엔진이 치명 오류를 내고 스스로 멈춘 것이다. 까닭은 RPT 의 `ErrorMessage` 줄에만 있어 `summary` 가 그 줄을 쓴다.
- `symbol` 은 DLL 이 내보낸 함수의 이름이다. Arma 실행 파일은 이름을 내보내지 않아 오프셋만 나온다.
- `guessed` 는 디스크의 DLL 이 바뀌었거나 없어 정확히 못 푼 칸이다. 이미 끝난 호출이 섞일 수 있다.

### 크래시 알림

데몬은 에이전트를 먼저 부를 수 없다. 그래서 크래시 뒤에 온 도구 호출의 결과에 `gameCrash` 를 붙인다.

```json
{ "ok": false, "error": "game not connected",
  "gameCrash": { "id": "20261230-095712-a_c1", "label": "a_c1", "crashedAt": "...", "summary": "...", "next": "arma_crash ..." } }
```

- 떠 있는 세션에는 그 스택의 크래시마다 한 번, 어느 도구를 부르든 다음 호출에 붙는다.
- 게임이 죽어 실패한 호출에는 매번 붙는다(크래시 뒤 30분까지, 다시 띄운 게임이 없을 때).
- 기다리던 호출은 시간 제한까지 기다리지 않고 끝난다. `arma_play` 의 인게임, `ready`, `then` 대기, `arma_launch_mp` 와 `arma_launch_server` 의 부팅과 접속 대기,
  `arma_status` 의 `waitFor`, 그 게임의 RPT 를 보던 `arma_rpt_wait` 가 그렇다. `error` 에 크래시 요약이 들어간다.

어느 게임의 크래시를 보는지와 Crash Reporter 창을 닫는 규칙은 [daemon 문서의 게임 크래시](daemon.md#게임-크래시)에 있다.

## Launch 툴

### 사용자의 그래픽 값(`graphics`)

시험 클라는 데몬이 만든 프로필로 떠서 텍스처, 그림자, 시야 거리가 게임 기본값이다.
화질을 보거나 대표 그림을 찍을 때는 `arma_play`, `arma_launch`, `arma_launch_mp` 에 `graphics` 를 준다. `"user"` 는 사용자가 마지막으로 쓴 프로필이고, 프로필 이름을 줘도 된다.

- 텍스처, 그림자, 지형, 물체, 시야 거리, 밝기와 색을 옮긴다. 화면 비율과 UI 크기는 옮기지 않는다.
- 사용자의 프로필은 읽기만 한다. 읽은 이름과 값은 결과의 `graphics` 에 나온다.
- 이번 실행에만 쓴다. 다음 실행이 `graphics` 를 주지 않으면 원래 값으로 돌아간다. `saveProfile` 은 이 값도 저장한다.
- 그래픽 메모리를 더 쓴다. 기능만 보는 시험에는 주지 않는다.
- 모드가 `profileNamespace` 에 따로 저장하는 그래픽 설정은 옮기지 않는다.

데몬이 띄우는 클라(`arma_launch`, `arma_launch_mp`, `arma_play` 의 SP 와 MP, 모든 스택)는 `-noPause` 를 늘 받는다.
`arma.baseArgs` 나 호출 인자에 이미 있으면 한 번만 들어간다. 엔진은 창이 포커스를 잃으면 SP 게임 시간을 멈추고
프레임을 약 20 FPS 로 늦춘다. `-noPause` 는 창 모드 인게임(클라 상태 10)에서 이것을 풀고 60 FPS 로 묶는다.
로비와 브리핑의 배경 창은 `-noPause` 가 있어도 20 FPS 다. `-noPauseAudio` 는 넣지 않으니 필요하면 `arma.baseArgs` 에 둔다.

### 시험 미션의 함수 재컴파일

`arma_launch`, `arma_launch_mp`, `arma_launch_server`, `arma_play` 는 미션을 띄우기 전에 description.ext 에
`allowFunctionsRecompile = 1;` 이 있는지 본다. 데몬의 시험 미션이면 없을 때 끝에 넣는다. description.ext 가 없으면 만든다.
그래서 [`arma_recompile`](#arma_recompile-게임을-끄지-않고-함수-바꿔-끼우기) 로 게임을 다시 켜지 않고 함수를 바꿔 끼울 수 있다.
MP 는 MPMissions 로 배치하기 전에 넣는다.

시험 미션은 데몬의 미션 폴더(`~/.arma-mcp/missions`, `stacks.root\<스택>\missions`) 아래 미션과,
스캐폴드가 쓴 `author = "arma-mcp";` 표시가 description.ext 나 mission.sqm 에 있는 미션이다. 정션은 풀어 실제 자리로 보고,
`<스택>` 은 스택 이름 규칙(영소문자, 숫자, `_`)에 맞는 폴더만 친다. 주석 속 표시는 치지 않는다.
미션 안에서 include 한 파일(여러 단)이 값을 정했으면 그 값을 따른다.
사람이 만든 미션은 고치지 않는다. 그대로 서버에 올라가면 누구나 함수를 덮어쓸 수 있기 때문이다.
미션이 값을 0 으로 정해 두었으면 그대로 둔다.

결과의 `functionsRecompile` 은 이 중 하나다. `dryRun` 은 파일을 고치지 않아 이 값이 없다.

- `on`: 이미 켜져 있다.
- `added`: 이번에 넣었다.
- `off`: 미션이 0 으로 정해 두었다.
- `not-test-mission`: 꺼져 있고 시험 미션이 아니라 고치지 않았다.
- `error`: 넣으려다 쓰지 못했다. 이유는 `warning` 에 있다.

같은 때에 앞선 `arma_recompile` 이 미션 폴더에 남긴 복사본(`arma_mcp_recompile` 아래 표시 파일이 있는 폴더)을 지운다.

### arma_launch
```
{ stack?, mission?, modset?('rpt'|'explicit'|'none'), mods?, testMods?, worldEmpty?, killRunning?, extraArgs?, dryRun?, waitForNewRptMs? }
```
- `modset='rpt'`(기본): 최신 RPT 헤더의 `-mod=` 재사용(`-noLogs` 제거). 실패 시 `fallbackMods`.
  어느 스택이든 `%LOCALAPPDATA%\Arma 3`(사람이 띄운 게임)와 `stacks.root\default\client1`(데몬이 띄운 default 게임) 중 가장 새 RPT 를 읽는다.
- `modSwaps`(워크샵→로컬)와 `selfModPath`(@arma_mcp) 자동 적용 — MCP 애드온이 항상 로드.
- `mission` 지정 시 `-autotest` cfg 로 자동 로드.
- 출력: `{ ok, launched, pid, modSource, modCount, mods, argString, prevNewestRpt, newRpt?, warning?, warnings?, gameDialogs?, functionsRecompile? }`
- `gameDialogs` 와 `warnings` 는 이 호출 동안 게임에 Windows 메시지 창이 떴을 때만 있다(`arma_status` 의 `gameDialogs` 와 같은 항목).
  결과는 새 RPT 가 생기면 나가므로 그 뒤 시작 화면에서 뜬 창은 `arma_status` 에서 본다.
- `dryRun:true` 로 실행 없이 최종 인자 확인 권장(첫 사용 시).

### arma_launch_mp — 멀티플레이 테스트 (데디 서버 + 클라 자동 접속)

"멀티플레이에서 테스트해보자" 워크플로우: 데디 서버(`arma3server_x64.exe`)를 미션·모드셋과 함께
실행하고, 클라이언트를 `-connect=127.0.0.1` 로 자동 접속시킨다.
`autoInit:true` 면 서버가 로비 역할을 배정해 클라가 슬롯 선택 없이 미션에 들어간다.
`autoInit:false` 는 로비(슬롯 선택 화면)에서 멈추고, 슬롯 선택과 미션 시작은 수동이다(CLI 로 불가).
인게임 판정까지 한 번에 하려면 `arma_play`(`mode:"mp"`)를 쓴다.

```
{ stack?, mission(필수), modset?('rpt'|'explicit'|'none'), mods?, testMods?, clients?(1), port?(2302), password?,
  autoInit?(false), autoSlot?(autoInit), roles?, serverOnly?, killRunning?, serverExtraArgs?, clientExtraArgs?,
  dryRun?, serverReadyTimeoutMs?(60000), clientConnectTimeoutMs?(180000, 클라마다) }
```

- **자동 처리**: 미션 폴더를 `<서버 exe 폴더>\MPMissions` 로 복사(권한 실패 시 정션 폴백),
  `server.cfg` 자동 생성(`verifySignatures=0`, `BattlEye=0` — 테스트 전용), `-profiles` 디렉토리 준비.
- **BattlEye**: 데몬이 띄우는 서버와 클라는 BattlEye 를 늘 끈다. 서버는 MCP 가 만든 `server.cfg` 만 읽는다.
  `serverExtraArgs` 의 `-config` 는 거절하고, `mp.serverBaseArgs` 의 `-config` 와 `mp.extraCfgLines` 의 `BattlEye` 줄은
  빼고 띄운 뒤 `warning` 에 적는다. 클라는 `arma.exePath` 의 게임 exe 를 바로 띄운다.
  `arma.exePath` 가 `arma3battleye.exe` 같은 BattlEye 실행기면 `arma_launch` 와 클라를 띄우는 실행을 거절한다.
- **모드셋**: `arma_launch` 와 동일 규칙(기본 rpt 헤더 재사용 + modSwaps + selfModPath) —
  서버·클라에 **동일한** `-mod=` 적용. `@arma_mcp` 브리지가 서버에도 로드된다.
- **서버 부팅 감지**: 서버 RPT(`source:'server'`)의 `Initializing Steam server - Game Port` 나 `Connected to Steam servers`,
  또는 `autoInit` 서버 브리지 준비 중 먼저 오는 쪽이다. 클라가 둘 이상인 LAN 모드(`loopback = true;`) 서버는
  Steam 초기화를 건너뛰어 이 두 줄이 없으니 브리지로 판정된다(`readyLine` 이 `MCP 서버 브리지 준비(...)`).
- **클라 접속 감지**: 서버 텔레메트리 하나다. `clients` 나 `players` 에 그 클라 이름(모르는 이름이면 띄우기 전에 없던 새 이름)이
  보이면 접속으로 치고 `lobby.line` 은 `telemetry: <이름> 접속` 이다. 엔진은 `Host identity created`,
  `Player <이름> connecting`, `Player <이름> connected` 를 서버 콘솔에만 쓰고 RPT 에는 쓰지 않는다.
- 브리지 DLL 은 미션 시작 후에야 접속하므로 `autoInit:false` 로비 대기에서는 `arma_exec` 를 쓸 수 없고 접속도 판정하지 않는다.
  그때 결과에 `lobby` 가 없고 `nextSteps` 가 그 사실을 적는다.
- `autoInit:true` 면 `persistent=1` + `-autoInit` 로 로비 대기 없이 미션 즉시 시작.
- **로비 역할 자동 배정**: `autoInit:true` 면 `autoSlot` 이 기본 true 다. `arma_play` 와 같은 `skipLobby = 1;` 과
  `OnAutoSelectRole` 훅을 `server.cfg` 에 넣는다(아래 `arma_play` 의 로비 역할 자동 배정).
  `roles` 를 주면 클라마다 그 역할을 고르고, 지정이 없는 클라는 서버 기본 배정이다.
  `autoSlot:false` 면 두 줄을 넣지 않아 로비에서 사람이 고른다.
  로비 대기(`autoInit:false`)에 `autoSlot:true` 나 `roles` 를 주면 띄우지 않고 오류를 돌려준다.
  미션 `description.ext` 의 `skipLobby = 0;` 과 설정 `mp.extraCfgLines` 의 배정 줄은 `arma_play` 와 같이 다룬다.
- 출력: `{ ok, mission:{source,template,deployedPath,deployMethod}, modSource, mods,
  server:{pid,port,argString,cfgPath,profilesDir,rpt,ready,readyLine}, client:{pid,argString,rpt},
  clients?[], lobby?:{reached,line,elapsedMs}, autoSlot?:{entries,cfgLines,userCfgLines?,missionSkipLobby?},
  testMods?, nextSteps, warning?, warnings?, gameDialogs? }`. `clients` 는 클라가 둘 이상일 때만 있다.
  `gameDialogs` 와 `warnings` 는 이 호출 동안 서버나 클라에 Windows 메시지 창이 떴을 때만 있다.
  서버나 클라가 데몬이 누르지 않는 창(`open`, `failed`)에 멈추면 서버 부팅이나 클라 접속 대기를 바로 끝내고 `error` 에 그 창을 적는다.
  `autoSlot` 은 서버가 역할을 배정할 때만 있다. 들어간 역할은 판정하지 않는다. 서버 RPT 의
  `[ArmaMCP] autoSelectRole` 줄로 보거나 `arma_play` 를 쓴다.
- 첫 사용 시 `dryRun:true` 로 서버/클라 인자와 server.cfg 본문 확인 권장.

```
arma_launch_mp { "mission": "E:\\...\\mcp_test.VR", "killRunning": true }
arma_launch_mp { "mission": "mcp_test.VR", "serverOnly": true }     # 서버만(수동 접속 테스트)
arma_launch_mp { "mission": "mcp_test.VR", "autoInit": true }       # 미션 즉시 시작, 서버가 역할 배정
arma_launch_mp { "mission": "op.Altis", "autoInit": true, "clients": 2, "roles": ["Squad Leader", null] }
arma_launch_mp { "mission": "mcp_test.VR", "autoInit": true, "autoSlot": false }   # 로비에서 사람이
```

미션 시작 → 서버 브리지가 pipe 접속 → `arma_status`(`dedicated:true`)·`arma_exec` 사용 가능.
정리는 `arma_kill { "target": "all" }`.

### arma_launch_server — 클라이언트 없는 전용 서버

서버 컴퓨터에서 `arma3server_x64.exe`만 실행하고 `persistent=1`과 `-autoInit`으로 미션을 시작한다.
Arma 클라이언트나 게임 접속 없이 새 서버 RPT, 새 DLL 연결, sessionInfo, dedicated 텔레메트리까지 확인한 뒤
성공을 반환한다.

```
{ stack?, mission(필수), modset?('rpt'|'explicit'|'none'), mods?, testMods?, port?, password?,
  killRunning?, serverExtraArgs?, dryRun?, autoSlot?(true),
  serverReadyTimeoutMs?(60000), bridgeReadyTimeoutMs?(120000) }
```

- `serverOnly`와 `autoInit`은 입력받지 않고 항상 true다.
- `autoSlot` 이 기본 true 라 `server.cfg` 에 `skipLobby = 1;` 과 지정 없는 `OnAutoSelectRole` 훅이 들어간다.
  나중에 붙는 클라(`arma_launch` 의 `-connect`, 사람)는 로비 없이 서버 기본 배정으로 들어간다. `autoSlot:false` 면 로비에서 고른다.
- 실행 전 서버 실행 파일, `selfModPath`, 게임 파이프 소유 상태를 검사한다.
- 이전 게임 연결 generation은 성공으로 인정하지 않는다.
- timeout은 서버를 종료하지 않고 프로세스 생존·listener·RPT 진단과 `ok:false`를 반환한다.
- 출력에는 `missionStarted`, `bridgeReady`, 준비 경과 시간, 서버 PID/인자/profiles/RPT와 실제 텔레메트리가 포함된다.

```
arma_launch_server { "mission": "mcp_test.VR", "killRunning": true }
arma_status { "waitFor": "dedicated", "timeoutMs": 120000 }
arma_exec { "code": "1 + 1", "mode": "server" }
```

외부에서 이미 시작한 서버도 애드온이 같은 파이프로 재접속한다. 데몬의 `mp.profilesDir`를 그 서버의
`-profiles` 경로와 맞춘 뒤 `arma_status { "waitFor":"dedicated" }`로 준비를 확인한다.
활성 미션 전 로비에서는 postInit 브리지가 없으므로 SQF 도구는 사용할 수 없다.

### arma_kill
그 스택의 Arma 프로세스를 pid 로 강제 종료한다. 다른 스택의 게임은 건드리지 않는다. `target: 'all'(기본, 클라+서버) | 'client' | 'server'`.

```
{ stack?, target?('all'), waitMs?(15000, 0~60000), unlockPaths?(최대 32개), preempt?(true), forget? }
```

- 죽이기 직전에 프로세스 목록을 다시 읽고 그 스택의 `-profiles` 를 가진 pid 만 끈다. 목록을 읽지 못하면 default 스택만,
  다른 스택이 조용할 때만 이미지 이름 종료로 물러선다.
- `forget:true` 는 이름 있는 스택에만 쓴다. 서버와 클라를 모두 끈 뒤 파이프를 닫고 스택 폴더를 지운다. 결과에 `forgot` 이 붙는다.
- 다른 스택이 로드 중인 기본 모드 폴더를 `unlockPaths` 로 기다리면 그 스택이 끝날 때까지 잠금이 풀리지 않는다.
  공유 기본 모드는 다시 빌드하지 말고 새로 빌드한 것을 `testMods` 로 넘긴다.

- `preempt` 기본 `true` 는 실행 중인 launch, play 작업을 끊고 종료한다. 끊긴 작업은 `interruptedOperation` 에 실린다.
- `preempt:false` 면 다른 세션의 작업이 lease 를 쥐고 있을 때 종료하지 않는다.
  결과는 다른 실행 계열 도구가 lease 를 못 잡았을 때와 같은 모양이다. `{ ok:false, error, busy:{operation, startedAt, elapsedMs, owner} }` 로 온다.
  lease 가 비었거나 호출한 세션의 것이면 평소처럼 종료한다.

- 종료 뒤 프로세스가 사라질 때까지 최대 `waitMs` 동안 기다린다. 사라지는 즉시 돌아온다. `0` 이면 기다리지 않는다.
- taskkill 이 실패해도 프로세스가 남아 있으면 같은 `waitMs` 동안 기다린다. 이미 끝나는 중인 프로세스에는 taskkill 이 실패하기 때문이다.
- `unlockPaths` 를 주면 그 뒤 쓰기 가능해질 때까지도 기다린다. 대기 시간은 `waitMs` 하나를 나눠 쓴다.
  폴더는 그 안과 `addons` 안의 `*.pbo`, `*.dll` 로 펼친다. 파일은 `r+` 로 열었다 닫기만 하고 쓰지 않는다.
- 잠금(EBUSY)만 다시 시도한다. 권한 오류(EPERM, EACCES)는 바로 `쓰기 불가` 로 실패한다. 없는 경로는 `ENOENT` 실패다.
- 호출이 취소되거나 세션이 닫히면 대기를 멈추고 lease 를 푼다. 확인하지 못한 프로세스는 `gone:false`, 아직 잠긴 경로는 `code:'ABORTED'` 다.
- 출력 `{ ok, client?:{killed,gone?,waitedMs,detail}, server?:{...}, unlock?:[{path,ok,waitedMs,code?,reason?}], interruptedOperation }`.
  `ok` 는 프로세스가 남아 있거나 `unlock` 중 하나라도 `ok:false` 면 false 다.
  `gone` 은 `waitMs:0` 으로 종료한 뒤 확인하지 않았을 때만 빠진다.
  taskkill 이 실패했는데 프로세스가 남아 있으면 `waitMs:0` 이어도 `gone:false` 이고 `ok` 는 false 다.

```
arma_kill { "target": "all", "unlockPaths": ["D:\\mods\\@my_mod\\addons"] }   # 재빌드 전에 PBO 잠금까지 기다림
```

### arma_play — 한 번의 호출로 인게임 진입

`arma_launch` 는 게임을 띄우고 `arma_launch_mp` 는 클라 접속까지 본다. 인게임 확인은 매번 따로 했다.
`arma_play` 는 미션 준비부터 인게임 진입 확인까지를 한 흐름으로 묶는다.

```
{ stack?, slot?, mode?('sp'|'mp', 'sp' 기본), mission?, modset?, mods?, testMods?, sameAs?, killRunning?, clientExtraArgs?,
  dryRun?, inGameTimeoutMs?(180000),
  world?, name?('mcp_play'), playerType?, position?, safeSpawn?, initSqf?,   # mission 미지정 시
  waitForNewRptMs?,                                                          # sp
  port?, password?, serverExtraArgs?, serverReadyTimeoutMs?, bridgeReadyTimeoutMs?,
  clientConnectTimeoutMs?, autoSlot?(true), roles?, clients?(roles 수, 없으면 1), expectPlayers?(clients),  # mp
  profile?, saveProfile?,                                                     # 실행 프로필
  ready?: { rpt, source?('client'), timeoutMs?(60000) },                      # 준비 마커
  then?: { code, mode?('server'), target?, timeoutMs?(10000) } }              # 셋업 SQF
```
- **slot**: 시험 자리에 적을 것(`who`, `title`, `minutes`, `priority`, `blocking`, `exclusive`, `waitMs`, `force`). 안 줘도 자리는 스스로 받는다. 자리가 없으면 띄우지 않고 `queued:true` 로 답한다. [시험 자리 문서](slots.md)
- **sameAs**: 띄우기 전에 시험 모드의 PBO 와 DLL 을 배포본과 견준다. `[{ mod, as, except? }]`. 다르면 띄우지 않고 다른 파일을 알려 준다.
- **mode='sp'**: `-autotest` 로 미션을 바로 로드한다. 진입 판정은 시뮬레이션 진행(`missionTime` 증가)이다.
- **mode='mp'**: 데디 서버를 `-autoInit` 으로 띄워 미션을 먼저 시작하고, 클라이언트를 `-connect` 로
  붙인 뒤 로비 슬롯까지 넘긴다. `autoInit` 과 `serverOnly` 는 입력받지 않고 고정한다.
- **mission**: 주면 그 미션을 쓴다. 안 주면 `arma_scaffold_mission` 과 같은 인자로 최소 테스트 미션을
  즉석에서 만든다(바다와 공중 스폰 보정이 기본으로 켜진다).
- 출력의 `steps` 가 어디까지 갔는지 순서대로 담는다. `phase` 는 도달한 가장 먼 단계다.
  sp 는 `mission → launched → bridge → in-game`, mp 는
  `mission → server → serverBridge → client → lobby → autoSlot → in-game`.
- 실패해도 프로세스를 죽이지 않는다. `arma_launch_server` 와 같은 규칙이다.
- 이 호출 동안 게임에 Windows 메시지 창(시작 화면의 애드온 경고 등)이 뜨면 출력에 `gameDialogs` 가 붙고 `warnings` 에 창마다 한 줄이 들어간다.
  데몬이 누르지 않는 창(`open`, `failed`)에 게임이 멈추면 인게임 대기를 바로 끝내고 `error` 에 그 창을 적는다.
- **긴 호출이다.** 기본 대기값이면 실행 자체가 실행 lease 를 최악 8분까지 점유한다.
  `ready` 와 `then` 도 같은 lease 안에서 돌아 각자의 `timeoutMs` 가 더해진다.
  둘 다 상한으로 주면 최악 23분(실행 8분, `ready` 5분, `then` 10분)이다.
  다른 세션은 `arma_status` 의 `operation` 으로 이유를 볼 수 있고, `arma_kill` 이 선점해 끊을 수 있다.
  `elapsedMs` 가 8분을 넘었다고 멈춘 작업으로 단정하지 않는다.
- `dryRun` 은 인자만 계산하지만 **미션 폴더는 실제로 만든다**. 런처가 dryRun 분기보다 먼저 미션 경로를
  검사하기 때문이며, `arma_scaffold_mission` 의 dryRun 도 같은 동작이다.

성공 판정은 항상 서버 텔레메트리다. 자동 배정이 지정한 역할을 못 찾아도 서버 기본 배정으로 들어가고,
미션이 로비를 강제하면 사람이 고를 때 같은 신호가 온다. 도구는 `inGameTimeoutMs` 까지 기다렸다가 무슨 일이
있었는지 그대로 보고한다(`autoSlot.state`, `autoSlot.clients`, `autoSlot.log`, `humanWait.waited`).

**로비 역할 자동 배정**은 서버가 한다. 클라와 애드온은 로비에서 아무것도 하지 않는다.
2.22 엔진에서 로비 역할 배정 요청은 역할 목록 더블클릭과 Space 키에서만 나가고, SQF 의 `lbSetCurSel` 과
`ctrlActivate` 로는 닿지 않는다(실측과 엔진 분석). 그래서 `autoSlot`(기본 true)이면 데몬이 만드는 `server.cfg` 에
두 줄을 넣는다.

- `skipLobby = 1;` 서버가 접속한 클라를 로비 없이 바로 역할에 넣는다. 클라는 로딩 화면을 보다가 배정되면 스스로 넘어가고,
  `-autoInit` 미션은 이미 돌고 있어 브리핑 화면 없이 들어간다.
- `OnAutoSelectRole = "...";` 2.22 의 서버 훅이다. 서버가 클라를 배정할 때 부른다. 훅은 클라 이름(`-name`)으로 그 클라의
  지정을 찾아 역할 번호를 돌려주고, 못 찾으면 아무 값도 돌려주지 않아 서버 기본 배정에 맡긴다. 매 호출을 서버 RPT 에
  `[ArmaMCP] autoSelectRole|pick=..|match=..|role=..|who=..|name=..` 한 줄로 남긴다. 못 찾으면 비교한 역할 목록도 남긴다.

`roles` 는 클라마다의 지정이다. `roles[0]` 이 클라 1 이다.

| 지정 | 고르는 역할 |
|---|---|
| 수 `n` | 역할 번호 n. 로비 목록의 역할 순서이고 진영을 가로질러 0부터 센다(서버 `getRoles` 순서, 로비 행의 `lbValue`) |
| 글자 | 유닛 변수 이름이 같은 빈 슬롯. 없으면 역할 설명(`description`)에 대소문자 무시 부분 일치하는 첫 빈 슬롯 |
| `null`, 빈 칸 | 서버 기본 배정. 사람이 가장 적은 진영의 첫 빈 슬롯이다 |

- 다른 진영 역할도 그대로 고른다. 역할 번호가 진영을 가로지르므로 진영 탭이 따로 없다.
- 지정한 역할이 이미 찼거나 없는 번호면 엔진이 서버 RPT 에 `Error, OnSelectRole ...` 를 남기고 기본 배정으로 보낸다.
  글자 지정은 빈 슬롯만 찾으므로 못 찾으면 기본 배정이다. 이때 `autoSlot.clients[].state` 는 `fallback` 이다.
- 클라는 이름으로 가린다. 한 PC 의 클라는 Steam ID 가 같기 때문이다. 클라 i 는 `<스택>_c<i>` 다(default 스택은 `default_c<i>`).
  호출이 `-name` 없이 `-profiles` 만 준 default 스택 클라 1 은 이름을 모른다. 그 클라의 지정은 훅에서 "다른 지정에 없는 이름" 항목이 된다.
- 같은 시험 서버에 사람이 직접 들어와도 `skipLobby` 때문에 로비를 건너뛰고 서버가 배정한다. 이름이 지정에 없으면 기본 배정이다.
  이름을 모르는 클라에 지정을 주면 그 지정은 이름 모르는 사람에게도 적용될 수 있다.
- 미션 `description.ext` 가 `skipLobby` 를 정하면 그 값이 `server.cfg` 보다 앞선다. `skipLobby = 0;` 이면 훅이 불리지 않아
  로비에서 사람이 고른다. 데몬은 실행 전에 그 파일을 읽어 경고하고 `autoSlot.state` 를 `mission-lobby` 로 둔다.
- 설정의 `mp.extraCfgLines` 가 `skipLobby` 나 `OnAutoSelectRole` 을 이미 정했으면 데몬 줄은 넣지 않고 경고한다.
  `server.cfg` 에 같은 키가 둘이면 서버가 읽지 못한다.
- `autoSlot:false` 면 두 줄을 넣지 않는다. 로비에서 사람이 고른다.
- `lobbyProbe` 는 더 쓰지 않는다. 주면 무시하고 경고한다. 클라 로비 덤프 대신 서버 RPT 의 훅 줄을 본다.

결과의 `autoSlot` 은 이렇다.

```
autoSlot: {
  requested, state: 'assigned'|'fallback'|'no-evidence'|'mission-lobby'|'disabled', humanNeeded,
  clients: [{ index, name?, requested: 'auto'|'#n'|<글자>, state, roleIndex?, match?: 'number'|'var'|'desc'|'nomatch'|'none',
              role?, type?, side?, varName? }],
  log: [<서버 RPT 의 훅 줄과 OnSelectRole 오류 줄>], serverRpt? }
```

- `role`, `type`, `side`, `varName` 은 인게임 뒤 서버에서 읽은 실제 값이다(`roleDescription`, `typeOf`, `side`, `vehicleVarName`).
- `assigned` 는 훅이 고른 역할과 실제 역할이 같은 것이다. 지정이 없는 클라는 인게임이면 `assigned` 다.
- `state` 는 모든 클라가 `assigned` 면 `assigned`, 아니면 처음 어긋난 클라의 상태다.

```
arma_play { "mode": "sp", "world": "Altis", "position": [3000,4000] }
arma_play { "mode": "mp", "mission": "mcp_test.VR" }
arma_play { "mode": "mp", "mission": "op.Altis", "roles": ["Squad Leader", "opf_rifle"] }  # 클라 2개, 역할 지정
arma_play { "mode": "mp", "mission": "mcp_test.VR", "autoSlot": false }   # 로비에서 사람이
arma_play { "mode": "mp", "dryRun": true }                               # 인자만 확인
```

#### 프로필, 준비 마커, 셋업 SQF

재실행 사이클의 반복 입력과 뒤처리를 한 호출에 담는다.

- **saveProfile**: 실행이 인게임까지 가고 `ready` 도 성공하면 그 이름으로 프로필을 저장한다.
  `then` 의 실패는 저장을 막지 않는다. 이름은 `^[A-Za-z0-9_-]{1,40}$` 다.
- 저장하는 값은 해석이 끝난 값이다. 미션은 절대경로로, 모드는 실제로 쓴 목록으로 적는다.
  `modset:'rpt'` 로 띄웠어도 그때 RPT 헤더에서 읽은 목록이 들어간다.
  런처가 늘 붙이는 `selfModPath` 는 빼고 적는다.
- 즉석 생성 미션은 경로 대신 스캐폴드 인자(`world`, `name`, `playerType`, `position`, `safeSpawn`,
  `initSqf`)를 적는다. 공유 스캐폴드 폴더는 다음 호출이 덮어쓰기 때문이다.
- `killRunning`, `password`, `then` 은 저장하지 않는다.
- **profile**: 저장된 프로필을 불러온다. 명시한 인자가 프로필보다 우선하고, 프로필이 기본값보다 우선한다.
  프로필에 모드 목록이 있으면 `modset` 은 `explicit` 이다. 모르는 이름이면 실행 전에 있는 이름을 알려 주며 실패한다.
  `dryRun` 과 함께 쓰면 `profile.merged` 에 합친 인자를 보여 주고 저장은 하지 않는다.
  mp 프로필을 `mode:'sp'` 로 부르면 mp 전용 값은 얹지 않는다.
  `serverExtraArgs`, `port`, `autoSlot`, `roles` 와 `source:'server'` 인 `ready` 가 여기에 든다.
- 프로필 파일은 `arma.profilesFile` 이고, 비어 있으면 `~/.arma-mcp/launch-profiles.json` 이다.
  모양은 `{ v: 1, profiles: { <이름>: { mode, mission | scaffold, mods?, modset?, clientExtraArgs?,
  serverExtraArgs?, port?, autoSlot?, roles?, clients?, testMods?, ready?, savedAt } } }` 다.
  `testMods` 는 준 원본 경로로, `clients` 는 2 이상일 때만 적는다. 이름 있는 스택에서 부르면 프로필의 `port` 는 쓰지 않는다. 임시 파일에 쓴 뒤 rename 으로 바꾼다.
- **ready**: 인게임 진입 뒤 이번 실행이 만든 새 RPT 에서 `rpt` 정규식을 기다린다(대소문자 무시).
  `source` 는 `client`(기본) 또는 `server`(mp 전용)다. 파일의 처음부터 찾는다.
  새 RPT 가 없으면 기다리지 않고 `reason: 'newRpt 없음'` 으로 실패한다.
  이전 실행의 RPT 에 남은 같은 마커를 준비 완료로 오인하지 않기 위해서다.
- **then**: `ready` 가 끝난 뒤 SQF 를 `arma_exec` 와 같은 경로로 실행한다. 주석 제거와 RPT 오류 첨부가
  그대로 적용되고, 결과는 `then.exec` 에 담긴다. 결과가 없거나, `ERROR` 이거나, 실행 구간 RPT 에
  오류 블록이 남으면 실패다.
  RPT 오류 블록으로 실패하는 것은 결과가 `<nil>` 일 때뿐이다. 그 구간에는 같은 때 돈 모드나 미션 스크립트의 오류도 섞일 수 있다.
  셋업 코드는 끝에 `; true` 처럼 값을 두어 `<nil>` 이 나오지 않게 쓴다.
  `mode:'client'` 에 `target` 이 없으면 게임을 띄우기 전에 거절한다.
- 실제 실행이면 결과에 `rpt: { client?, server? }` 가 붙는다. 이번 실행 RPT 마다
  `{ file, errorBlocks, first(앞 3개 블록), warningMessages }` 다. 인게임 진입에 실패해도 붙는다.
- `ready` 나 `then` 이 실패하면 `ok` 는 false 이고 `error` 가 `ready 실패:` 나 `then 실패:` 로 시작한다.
  게임은 끄지 않는다. 인게임 진입에 실패한 실행에서는 둘 다 건너뛴다(`skipped: true`).
  `ready` 가 실패하면 `then` 도 건너뛴다.
- 결과에 더해지는 필드는 아래와 같다. `totalMs` 는 뒤처리 시간까지 센다.

```
ready?:   { ok, source, pattern, file?, line?, lineNumber?, elapsedMs, skipped?, aborted?, reason? }
then?:    { ok, skipped?, reason?, exec?(arma_exec 결과) }
rpt?:     { client?, server? }                                  # 각 { file, errorBlocks, first, warningMessages, error? }
profile?: { file, name?, merged?(dryRun), saved?, notSaved? }   # profile 이나 saveProfile 을 줬을 때
```

- `saveProfile` 을 줬는데 저장하지 않았으면 `profile.notSaved` 에 이유가 담긴다.
- 모르는 프로필이면 실행 전에 `{ ok:false, error, profiles, profilesFile }` 로 답한다.
- `profile` 을 줬는데 프로필 파일이 깨졌으면 실행 전에 파일 경로와 이유를 담아 실패한다.
  깨진 파일은 `saveProfile` 로도 덮어쓰지 않는다. 그때는 `profile.notSaved` 에 이유가 담긴다.

```
arma_play { "mission": "D:/missions/wc_test.Altis", "saveProfile": "wc",
            "ready": { "rpt": "\\[WC\\] init done" } }
arma_play { "profile": "wc", "killRunning": true,
            "then": { "code": "[] call WC_fnc_testSetup; true" } }
arma_play { "profile": "wc", "dryRun": true }                            # 합친 인자만 확인
```

## arma_scaffold_mission — 테스트 미션 생성·실행

최소 테스트 미션(빈 씬 또는 `initSqf` 로 셋업된 씬)을 즉석에서 생성하고, 기본으로 바로 실행한다.
손으로 mission.sqm 을 작성하지 않고 신선한 테스트 환경을 띄운다.

```
{ world?('VR' 기본), name?('mcp_test' 기본), playerType?('B_Soldier_F'),
  position?([동,북,높이]), safeSpawn?('land' 기본),
  initSqf?, launch?(true 기본), killRunning?, waitForNewRptMs?, dryRun?, overwrite?(true) }
```
- **world**: terrain 클래스명(폴더 확장자). 자유 지정 — `VR`, `Altis`, `Stratis`, `Malden`, `Tanoa`,
  `Enoch`(Livonia), 모드 맵 클래스명. VR 은 편의 기본값일 뿐 강제 아님.
- **position**: `[동, 북]` 또는 `[동, 북, 높이]`. **SQF `getPos` 와 같은 순서이며 mission.sqm 의
  `[동, 고도, 북]` 이 아니다.** 생성기가 변환한다. 높이를 생략하거나 0 이면 지면이다.
  미지정 시 `safeSpawn` 이 맵 중앙 근처 육지를 찾는다.
  **0.4.0 파괴적 변경**: 이전에는 이 값이 sqm 순서로 그대로 들어가, `[3000,4000,0]` 이 고도 4000m
  공중 스폰이 되었다. 옛 순서로 부르던 호출은 값을 바꿔야 한다.
- **safeSpawn**: 바다와 공중 스폰 보정.
  `'land'`(기본) 물 위면 가까운 육지로 옮기고 지면에 놓는다. 공중이면 내리고 지하면 올린다.
  `'ground'` 수직만 보정하고 가로 좌표를 유지한다.
  `'off'` 보정하지 않는다. init.sqf 가 `initSqf` 와 바이트 동일이 된다.
  켜져 있으면 **최종 고도는 항상 지면이다**. 공중 시작을 원하면 `'off'` 를 쓴다.
- **initSqf**: 미션 init.sqf 내용(엔진이 preprocess 하므로 주석 OK). "특정 미션" 은 여기에 셋업 SQF 를 넣어 만든다.
- **launch=true**: 생성 후 `arma_launch` 로 바로 로드(`-autotest`). `dryRun` 으로 인자만 확인 가능.
- 생성 미션에는 playable 슬롯과 `respawn=2`가 포함되어 플레이어 0명인 전용 서버에서도 미션이 유지된다.
- 생성 미션 description.ext 에는 `allowFunctionsRecompile = 1;` 이 있다. 게임을 다시 켜지 않고 `arma_recompile` 로 함수를 바꿔 끼울 수 있다.
- 출력: `{ ok, missionPath, world, name, files, safeSpawn,
  position:{requested,sqm}, warnings, launch?: <arma_launch 결과> }`

생성 위치: `arma.missionsDir` 설정 시 그 하위, 없으면 `~/.arma-mcp/missions/`. 산출물은 특정 조직 브랜딩 없이 중립.

```
arma_scaffold_mission { "world": "VR" }                        # 빈 VR 씬 만들어 바로 실행
arma_scaffold_mission { "world": "Altis", "position": [14000,16000], "initSqf": "player allowDamage false;" }
arma_scaffold_mission { "world": "Stratis", "launch": false }  # 생성만
```

### 바다와 공중 스폰 방지

`safeSpawn` 이 켜져 있으면 생성기가 init.sqf 앞에 보정 프렐류드를 넣는다. 미션이 시작되면
이 기계에서 local 인 플레이어 유닛이 물 위나 공중이나 지하에 있는지 보고 육지 지면으로 옮긴다.
지형별 좌표 테이블을 쓰지 않고 `worldSize`, `surfaceIsWater`, `getTerrainHeightASL`,
`BIS_fnc_findSafePos` 만 쓰므로 모드 맵에서도 같게 동작한다. 애드온에도 의존하지 않아
`@arma_mcp` 없는 바닐라 클라이언트에서도 미션이 자립한다.

낙하 피해는 되돌릴 수 있는 `HandleDamage` 이벤트로 막고 착지 후 뗀다. `allowDamage` 를 쓰지 않는
이유는 `initSqf` 의 `player allowDamage false` 를 되돌려 놓지 않기 위해서다.

검증은 RPT 한 줄로 한다. 판정 사유와 출발점과 도착점이 모두 들어 있다.

```
[arma-mcp][safeSpawn] result=moved reason=air mode=land world=Altis worldSize=30720
  from=[3000,4000,4000] to=[3000,4000,0.2] land=true water=false damage=0 elapsed=3.4
```
```
arma_rpt_wait   { "pattern": "\\[arma-mcp\\]\\[safeSpawn\\] result=", "fromEnd": true }
arma_rpt_search { "pattern": "\\[arma-mcp\\]\\[safeSpawn\\]" }
```
- `result`: `ok`(옮길 필요 없었음) | `moved` | `skip`(대상 유닛 없음, 항공기) | `failed`.
- 미션 변수 `arma_mcp_safeSpawn` 이 `"pending"` 에서 위 값 중 하나로 바뀐다. 보정 완료를 기다릴 때
  `waitUntil { (missionNamespace getVariable ["arma_mcp_safeSpawn", "pending"]) != "pending" };` 를 쓴다.
  최종 좌표는 `arma_mcp_safeSpawnPos` 에 들어간다.
- 데디케이트 서버에서는 `player` 가 없으므로 서버가 자기에게 local 인 playable 유닛을 보정한다.
  사람이 잡은 슬롯은 그 클라이언트에 local 이라 서버가 건드리지 않는다.

## 웹 게시 툴 — 전 인원 브라우저 동시 표시

에이전트가 생성한 HTML(브리핑, 미션 정보 등)을 MCP 서버 내장 LAN 웹 서버에 게시하고,
게임 내 전파로 **모든 플레이어의 기본 브라우저를 자동으로 연다**. 재게시하면 접속 중인
브라우저가 SSE 로 **동시에 자동 리로드**된다 — 리로드 스크립트는 서빙 시 자동 주입되므로
HTML 에 넣을 필요 없다. webroot(기본 `~/.arma-mcp/web`)의 파일을 Edit 로 직접 수정해도
같은 방식으로 리로드된다.

전제: 자동 오픈은 `@arma_mcp` 모드(DLL 포함)가 설치된 머신에서만 동작한다. 모드 없는
클라이언트는 열리지 않으므로 `opened.machines` 에 빠진 이름으로 감지하고 url 을 수동
안내한다. 데디케이티드 서버/HC 는 no-op(`opened.skipped` 에 나타남). 웹 서버는 신뢰
기본값 `web.host: "127.0.0.1"` 은 이 PC 전용이다. 이때 멀티플레이 미션에서는 `arma_web_publish` 가 전체 자동 오픈을 건너뛰고 `arma_web_open` 은 거절한다. `0.0.0.0` 으로 바꾸면 LAN 에 열리고 인증이 없으므로 외부에 노출하지 않는다.

### arma_web_publish

| 입력 | 설명 |
|---|---|
| `html` (필수) | 완전한 HTML 문서(4 MiB 캡) |
| `page` | 페이지 슬러그 `^[a-z0-9][a-z0-9_-]{0,63}$`. 기본 `index` → 루트 URL |
| `open` | `auto`(기본: 이 슬러그 **첫 게시일 때만** 전 클라 오픈 — 재게시는 SSE 리로드가 처리해 중복 팝업 없음) / `always` / `never` |

출력: `{ ok, page, url, file, bytes, isNew, webState, sseClients, opened: null|{execOk,completedBy,durationMs,machines,skipped}, note? }`

게임 미접속이어도 게시는 성공한다(`opened:null` + note) — url 을 수동 안내하면 된다.

### arma_web_open

이미 게시된 페이지(또는 임의 http/https URL)를 다시 연다. 늦게 접속한 플레이어 재오픈,
특정 플레이어 타게팅, webroot 에 직접 쓴 파일 열기에 사용.

| 입력 | 설명 |
|---|---|
| `page` | 열 페이지 슬러그. `url` 과 택일, 둘 다 없으면 `index` |
| `url` | 임의 http/https 절대 URL(스킴은 SQF/DLL 이중 검증) |
| `mode` | `all`(기본) / `client` |
| `target` | `mode='client'` 대상 플레이어 이름 |

출력: `{ ok, url, mode, opened:{...}, note? }`

```
arma_web_publish { "page": "brief", "html": "<html>...</html>" }        # 첫 게시 → 전원 자동 오픈
arma_web_publish { "page": "brief", "html": "<html>...v2</html>" }      # 재게시 → 팝업 없이 전원 리로드
arma_web_open { "page": "brief", "mode": "client", "target": "Bornsoul" }  # 늦참 플레이어에게만
```

## AHC_TacticalMap 연동 툴 — 무전 자막 / 전술지도

별도 모드 **AHC_TacticalMap**(브라우저 전술지도 + 인게임 데이터 익스포터)이 로드된 런타임에서 쓴다.

> **세 툴 모두 게임 중인 전원에게 보이는 방송이다.** 사용자가 "게임에 띄워라/알려라"라고 명시했을
> 때만 호출한다. 지시 확인·진행 보고·완료 알림·질문 답변은 툴 결과 텍스트로만 하고 인게임으로
> 방송하지 않는다(`arma_web_open` 도 같다).

`arma_status` 의 `tacmap` 이 `true` 고 그런 요청을 받았다면 **원시 SQF 로 재구현하지 말고 이 툴들을 쓴다.**
전체 배경·치트 카탈로그 27종·게이트 목록은 **`docs/tacmap.md`**.

세 툴 모두 와이어 프로토콜을 바꾸지 않는다 — 서버가 조립·검증한 SQF 를 기존 `exec` 프레임으로
`mode=server` 전송할 뿐이다(`arma_web_open` → `fn_openUrl` 과 같은 구조).

> **전술지도 화면을 특정 좌표로 포커스하는 SQF API 는 존재하지 않는다.** 포커싱은 브라우저 UI 동작뿐이다.
> "그 위치 띄워줘" 는 `arma_tacmap_mark` 로 마커를 찍는 것이 최선이고, 뷰어의 시점은 옮길 수 없다 —
> 에이전트는 이 한계를 사용자에게 그대로 전달한다. 자막으로 따로 알릴지는 사용자가 요청했을 때만 정한다.

### arma_tacmap_subtitle — 무전 자막

TacMap 의 zeusTitle 경로(화면 하단 레이어 911, 7초, `PH_radio_on/off` 무전 사운드)로 자막을 띄운다.

| 입력 | 설명 |
|---|---|
| `text` (필수) | 자막 본문. 제어문자·개행은 공백으로 접히고 300자 캡 |
| `speaker` | 발화자 라벨(32자 캡). 지정하면 `<발화자> : <본문>`, 생략하면 본문만 |
| `color` | `red`/`green`/`blue`/`yellow`(기본)/`hq`/`enemy` 또는 `#rrggbb`. 그 외는 거부 |
| `audience` | `all`(기본, 전원) / `side`(진영) / `players`(개인 지정) |
| `side` | `audience='side'` 대상 — `WEST`/`EAST`/`GUER`/`CIV`. 그룹 side 기준 |
| `players` | `audience='players'` 대상 이름 배열. 매칭 실패분은 출력 `missing` 에 |
| `timeoutMs` | 결과 대기(ms). 기본 5000 |

출력: `{ ok, audience, recipients(전원이면 null), missing, speaker, text, color, ack, zeusToolSfx, webChatMirrored, exec:{...}, rptErrors, note? }`

`audience='all'` 만 `fn_cheatZeusTitle` 을 거치므로 **웹 전술지도 채팅 로그에도 한 줄이 남는다**(`webChatMirrored`).
`side`/`players` 는 클라 로컬 효과라 `CBA_fnc_targetEvent` 로 플레이어 유닛을 직접 타게팅한다.
`AHC_ZeusTool` 이 없어도 자막은 정상 표시되고 **사운드만** 빠진다(웹 UI 경로와 달리 무시되지 않는다).

### arma_tacmap_mark — 전술지도 위치 표시

좌표에 마커를 만든다. 인게임 지도에는 즉시, 웹 전술지도에는 수집(harvest)으로 반영된다.
마커 이름은 항상 `mcp_mark_*` 라 TacMap 예약 프리픽스(`ahc_web_`/`ahc_text_`/`ahc_heli`/`ahc_ping_`)와 겹치지 않는다.

| 입력 | 설명 |
|---|---|
| `action` | `add`(기본) / `remove`(id 필수) / `clearAll`(이 툴이 만든 `mcp_mark_*` 만 삭제) |
| `pos` | 월드 좌표 `[x,y]` 또는 `[x,y,z]`(m). `add` 필수 |
| `text` | 마커 라벨(64자 캡) |
| `kind` | `icon`(기본) / `ellipse` / `rectangle` |
| `iconType` | `kind='icon'` 마커 타입(CfgMarkers). 기본 `mil_objective` |
| `color` | 마커 색 클래스(CfgMarkerColors). 기본 `ColorRed` |
| `size` | 영역 마커 `[a,b]` — **반축** 길이(m). 기본 `[200,200]` |
| `dir` / `brush` | 회전(도, 기본 0) / 채움 패턴(기본 `Border`) |
| `ttlSec` | 자동 삭제까지 초. `0`(기본)=미션 종료까지 유지 |
| `id` | 마커 식별자 → `mcp_mark_<id>`. 같은 id 재호출 시 덮어씀. 생략 시 자동 |
| `ping` | `true` 면 `fn_cheatPing`(지휘관 지시 핑 + 자막 + 20초 마커)도 호출 |
| `pingType` / `pingSide` | `rally`/`move`(기본)/`attack`/`warn`/`recon` · `''`(전체)/`WEST`/`EAST`/`GUER`/`CIV` |
| `commanderOverride` | 기본 false. 지휘관 좌석이 **비어 있을 때만** 임시 점유해 게이트를 통과하고 즉시 복원 |
| `resync` | 기본 true. TacMap `resync` 로 웹 지도에 즉시 반영(false 면 최대 5초 지연) |

출력: `{ ok, action, marker, grid, pos, kind, text, ttlSec, resynced, ping:{requested,delivered,status,reason,cooldownSec,commanderOverride}, ack, exec:{...}, rptErrors, focusNote, removeHint, note? }`

`ping.status` 는 `ok` / `skip`(미요청) / `no-tacmap` / `no-commander` / `no-effect`(쿨다운 등).
**TacMap 은 좌석이 비면 조용히 무시**하므로 이 툴이 호출 전후의 `ahc_ping_*` 마커 수를 실측해 이유를 돌려준다.
쿨다운(1.5초)은 `commanderOverride` 로도 우회되지 않는다.

### arma_tacmap_open — 웹 전술지도 열기

전술지도 페이지를 플레이어들의 기본 브라우저에 연다. 주소는 게임의 CBA 설정
`AHC_TacticalMap_host`/`_port` 를 프로브해 자동 해석한다.

| 입력 | 설명 |
|---|---|
| `mode` | `all`(기본) / `client` |
| `target` | `mode='client'` 대상 플레이어 이름 |
| `baseUrl` | 주소 직접 지정(http/https). 자동 해석이 틀릴 때만 |
| `path` | 루트 이후 경로. 기본 `/` |

출력: `{ ok, url, source, tacmapHost, tacmapPort, mode, opened:{execOk,completedBy,durationMs,machines,skipped}, note? }`

`source` 는 `override`(baseUrl) / `setting`(Host 설정값) / `lan-fallback`(Host 가 빈칸 = 웹서버가 게임 서버와
같은 머신 → 데몬 머신의 LAN IP 로 추정. 다르면 `baseUrl` 로 지정). `arma_web_open` 과 같은 전파 경로라
`@arma_mcp` 모드가 없는 클라이언트에서는 열리지 않는다(`opened.machines` 로 확인).

```
arma_tacmap_subtitle { "text": "적 기갑 접근중", "speaker": "지휘부", "color": "hq" }
arma_tacmap_subtitle { "text": "이동 개시", "audience": "side", "side": "WEST" }
arma_tacmap_mark { "pos": [4211,7302], "text": "적 집결지", "iconType": "mil_destroy", "ttlSec": 300 }
arma_tacmap_mark { "pos": [4211,7302], "ping": true, "pingType": "attack", "commanderOverride": true }
arma_tacmap_mark { "action": "clearAll" }
arma_tacmap_open {}
# 툴이 감싸지 않는 기능은 카탈로그(docs/tacmap.md)를 보고 arma_exec 로 — 반환값이 없으니 검증식 필수
arma_exec { "mode": "server", "code": "[12,30] call AHC_TacticalMap_fnc_cheatSetTime; str date" }
```

## arma_capture — 게임 화면 캡처

Arma 창을 스크린샷으로 찍어 **이미지로 반환**한다(MCP image content + 메타 JSON). 게임 브리지(exec)와
무관한 **서버 측 독립 경로**라 메인메뉴/로딩/에디터 등 DLL 미접속 상태에서도 동작한다 — 에이전트가
UI 표시·씬 상태를 직접 눈으로 검증하는 용도.

| 입력 | 설명 |
|---|---|
| `stack` | 찍을 스택(기본 `default`). 그 스택의 프로세스 창만 찍는다 |
| `target` | `client`(기본, `arma3_x64`) / `server`(데디 서버 콘솔 창) |
| `client` | `target='client'` 일 때 클라 순번(기본 1) |
| `scope` | `window`(기본, 게임 창만) / `screen`(주 모니터 전체 — 크래시 다이얼로그·런처 등 창 밖 확인용) |
| `delayMs` | 캡처 전 대기(ms). 씬 전환/UI 표시 대기. 기본 0. [0,10000] |
| `format` | `jpeg`(기본, 작음) / `png`(무손실) |
| `quality` | jpeg 품질. 기본 80. [1,100] |
| `maxWidth` | 이 폭 초과 시 다운스케일. 기본 1568(비전 토큰 최적). [320,3840] |
| `hideUi` | 찍는 동안 UI 를 모두 끈다. `true` 나 `{ "keep": [46, "RscTitleDisplayEmpty"] }`. [아래](#ui-끄고-찍기) |

출력(메타): `{ ok, file, method:'printwindow'|'screen', windowRect:{x,y,w,h}|null, imageW, imageH, bytes, elapsedMs, note?, pruned? }`

`method` 는 실제 사용된 캡처 방식이다. `window` 요청이라도 PrintWindow 가 검은 프레임을 주면(독점
전체화면일 때 흔함) 화면에서 직접 캡처하며 `method:'screen'` + `note` 로 알린다 — 이 경우 게임 창이
다른 창에 가려져 있으면 그 내용이 찍힌다. 게임 최소화 시엔 `stage:'minimized'` 로 실패한다(바탕화면을
게임 화면으로 오인시키지 않기 위해). 창모드로 캡처가 안정적이려면 `arma.baseArgs` 에 `-window` 를 권장.

구현: 캡처 로직은 C# 헬퍼 exe(`~/.arma-mcp/bin/`, 최초 1회 `csc.exe` 로 컴파일·캐시)로 실행한다.
PowerShell 인라인은 창 탐색+PrintWindow+CopyFromScreen 조합이 Windows Defender AMSI 에 스크린 그래버로
오탐되어 차단되기 때문(.NET Framework 4 내장 `csc.exe` 필요 — 모든 최신 Windows 기본 제공).
저장 경로는 `capture.dir`(기본 `~/.arma-mcp/captures`), `capture.keepMax`(기본 100) 초과분은 자동 정리.

```
arma_capture {}                                              # 게임 창 캡처(jpeg)
arma_capture { "scope": "screen" }                           # 주 모니터 전체(다이얼로그 등)
arma_capture { "delayMs": 500, "format": "png" }             # 0.5s 대기 후 png
arma_capture { "target": "server", "scope": "screen" }       # 데디 서버 화면
arma_capture { "hideUi": true }                              # HUD 와 알림 없이
```

### UI 끄고 찍기

`arma_capture` 와 `arma_record` 의 `hideUi` 는 찍는 동안 게임과 모드의 HUD, 대화창, 알림 띠, 채팅, 3D 아이콘을 끈다.
모드가 다시 켜도 프레임마다 끈다. 끝나면 끈 컨트롤만 다시 켜고 HUD 와 채팅을 원래 값으로 되돌린다. 데몬이 죽어도 정한 시간이 지나면 되돌아온다.

- 남길 창은 `keep` 에 준다. 숫자는 IDD, 글은 그 창이 든 `uiNamespace` 변수 이름이다.
- 힌트와 `cutText`, `titleText` 글은 엔진이 그려서 숨길 수 없다. 지우고 되돌리지 않는다.
- 열린 지도와 메뉴도 꺼진다. 지도를 찍으려면 `"keep": [12]` 를 준다.
- Steam FPS 숫자처럼 게임 밖의 오버레이는 남는다. 그 프로그램에서 끈다.
- 미션 안에서만 된다. 로딩과 메인 화면에서는 오류로 답한다.

## arma_window: 게임 창 크기 잠깐 바꾸기

시험에 특정 해상도가 꼭 필요할 때만 게임 창을 정한 시간 동안 그 크기로 둔다. 시간이 되면 [4분할 칸](daemon.md#창-4분할)으로 돌아간다.
화면 확인, 캡처, 기능 시험은 칸 크기(2560x1392 작업 영역이면 1168x657) 그대로 한다.

스크립트(`SetWindowPos`, `MoveWindow`)로 게임 창을 직접 옮기거나 키우지 않는다. 데몬이 칸으로 되돌려 창 크기가 계속 바뀐다.

| 입력 | 설명 |
|---|---|
| `stack`, `client` | 창을 고를 스택(기본 `default`)과 클라 순번(기본 1) |
| `pid` | 데몬 없이 직접 띄운 시험 게임의 pid. `arma_status` 의 `windowTiler` 에 나온다. 주면 `stack` 과 `client` 는 보지 않는다 |
| `width`, `height` | 게임 화면(클라이언트 영역) 크기. 함께 준다. 640x480 부터 |
| `seconds` | 그 크기로 둘 시간. 그 크기에 닿은 때부터 센다. 기본 300. [5,3600] |
| `release` | `true` 면 지금 끝내고 칸으로 되돌린다 |
| `waitMs` | 그 크기나 칸에 닿기를 기다리는 시간. 기본 20000. [0,180000] |

출력: `{ ok, pid, label, client:{width,height}, hold:{width,height,until}|null, manual?, settled?, error? }`

- 크기도 `release` 도 주지 않으면 지금 상태만 본다. 이때 `settled` 는 창이 요청한 크기나 칸에 닿았는지다.
- 창은 제 칸 쪽 모서리에 붙어 커진다. 다른 창 위로 올라오거나 포커스를 빼앗지 않는다. 다른 칸을 덮을 수 있으니 시험이 끝나면 `release` 로 바로 돌려놓는다.
- 그 모니터에 안 들어가는 크기면 다른 모니터에 놓는다. 어디에도 안 들어가면 거절하고 모니터마다 들어가는 최대 크기를 알린다.
- 사람이 옮긴 창은 바꾸지 않는다. 요청한 동안 사람이 창을 만지면 요청이 끝나고 그 자리에 둔다.
- 로딩 중인 게임은 창 메시지를 늦게 처리한다. `waitMs` 안에 못 바뀌면 `ok:false` 지만 요청은 남아 있어 로딩이 끝나면 바뀐다.
- 렌더 해상도가 바뀌었는지는 인게임 `getResolution` 앞 두 값으로 본다.
- 3D 화면 비율은 프로필의 비율(기본 16:9) 그대로다. 21:9 처럼 비율이 다른 크기는 3D 화면이 늘어나 보인다.

```
arma_window { "stack": "a", "width": 1920, "height": 1080, "seconds": 120 }   # 2분 동안 1920x1080
arma_window { "stack": "a", "release": true }                                 # 시험이 끝나 칸으로
arma_window { "pid": 44288, "width": 1280, "height": 720 }                    # 직접 띄운 시험 게임, 5분
```

셸에서는 `arma-mcp call arma_window pid=44288 width=1920 height=1080 seconds=120` 처럼 부른다. 스택은 `--stack` 으로 준다.

## arma_slot: 시험 자리 보기와 옮기기

이 PC 의 여러 세션이 시험 게임을 차례대로 띄우게 하는 자리를 본다. 규칙은 [시험 자리 문서](slots.md)에 있다.
`arma_play` 와 `arma_launch*` 는 스스로 자리를 받으므로 먼저 부를 필요가 없다.

| `action` | 하는 일 |
|---|---|
| `status`(기본) | 도는 시험, 기다리는 시험과 까닭과 어림한 시작, 컴퓨터 상태, 자리 없이 뜬 게임, 방금 끝난 시험 |
| `take` | 게임을 직접 띄울 자리를 청한다. `clients`, `servers`, `waitMs` 와 자리에 적을 것을 준다. 답의 `ports` 는 이 자리만 쓰는 포트의 처음과 끝이다 |
| `wait` | `id` 의 차례를 `waitMs` 동안 기다린다. `granted` 가 true 면 차례가 왔다 |
| `done`, `cancel` | 자리를 비운다. `cancel` 은 아직 안 띄운 자리만 된다 |
| `keep`, `extend` | 쉬는 게임을 `minutes`(기본 10) 동안 끄지 않게 한다. 시험 시간을 늘린다 |
| `front`, `back`, `pause`, `resume` | 순서를 옮긴다. 사람이 정할 때만 쓴다. `pause` 와 `resume` 의 `id` 에 `all` 을 주면 모든 시험을 멈추고 다시 돌린다 |
| `quiet` | `seconds`(기본 60) 동안 새 게임을 띄우지 않게 한다. 키와 마우스 입력을 시험할 때 쓴다 |

도구 결과에 `slotNotice` 가 붙으면 자리의 주인이 알아야 할 일이다. 차례가 왔거나, 노는 게임이라 곧 끄거나, 말한 시간이 지났다.

## arma_batch: 시험 묶음 맡기기

볼 것을 한 번에 맡기면 차례가 왔을 때 띄우고, 돌리고, 결과를 모으고, 끈다. 시험 코드에서 쓰는 함수와 결과는 [시험 묶음 문서](slots.md#시험-묶음)에 있다.

| `action` | 하는 일 |
|---|---|
| `run`(기본) | `tests` 를 맡긴다. 바로 돌아온다. `play` 는 `arma_play` 와 같은 인자다 |
| `plan` | 게임을 띄우지 않고 무엇을 왜 돌리고 무엇을 건너뛸지(`run`, `unchanged`)와 걸릴 시간(`minutes`)을 답한다 |
| `status` | 맡은 묶음들 |
| `result`, `wait` | 결과를 본다. `wait` 은 `waitMs`(기본 60000) 동안 끝나기를 기다린다 |
| `cancel` | 그만두고 띄운 게임을 끈다 |

맡기기 전에 파일이 있는지, 괄호와 따옴표의 짝, 정규식, 클라 번호, `sameAs` 를 보고 잘못을 모두 모아 한 번에 답한다.
`state` 는 `waiting`, `launching`, `running`, `closing`(판정이 나서 게임을 끄는 중), `done`, `failed`, `cancelled`, `interrupted` 다. 뒤의 넷이면 `over` 가 true 다.
결과의 `tests[]` 는 `{ name, ok, why?, seconds, value?, checks?, wrong?, logs?, shots?, videos?, frames?, fps?, errors?, lines?, notes? }` 다.
긴 값은 400자까지만 싣고 전체는 결과 폴더의 `result.json` 에 있다. `warnings` 는 안 꺼진 게임처럼 시험과 따로 알아야 할 것이다.
바뀐 것이 없어 돌리지 않은 시험은 `unchanged` 에 있고 `passed` 에 세지 않는다. `all` 을 주면 모두 돌린다. 고르는 규칙은 [필요한 시험만 돌리기](slots.md#필요한-시험만-돌리기)에 있다.
말한 `minutes` 가 지나 시작하지 않은 시험은 `skipped` 에 있고 `timeUp` 이 true 다.

## arma_addon_audit

게임을 켜지 않고 PBO나 소스 폴더를 검사한다.
전체 크기, 파일 수, P3D, 텍스처 해상도, 예상 메모리, 해상도 상한별 절감량을 반환한다.
원본 파일을 바꾸지 않는다.

```json
{"input":"D:/Mods/@Example/addons","match":"example_","top":8}
```

`input`과 선택 항목 `out`은 절대 경로다.
`out`을 생략하면 임시 폴더에 HTML, JSON, CSV를 만든다.
[파일 집계 기준과 결과 읽는 방법](addon-audit.md)에 소스 검사와 축소 후보 선정 예제가 있다.

## arma_profile

Arma가 기록한 엔진 구간과 SQF 함수별 시간을 읽는다.
`inspect`는 저장된 파일을 읽는다.
`sample`은 시험 미션의 현재 상태를 조회한다.
`capture`는 분석용 게임에서 프레임도 기록한다.
게임을 시작하거나 종료하지 않는다.

```json
{"action":"capture","stack":"bench","frames":3,"radius":30,"audit":"D:/Reports/Example-01/audit.json"}
```

[엔진 프로파일링](profiling.md)에 실행 파일, 캡처 조건, 경로 대조와 결과 해석을 정리했다.

## arma_measure: 동작과 비용 재기

떠 있는 게임에서 잰다. 게임을 띄우거나 끄지 않는다.

- `frames`: `code` 나 `file` 을 돌리는 동안 녹화하고 `record.values` 의 식을 프레임마다 적는다. 영상, 그림판, CSV, 가장 크게 튄 때를 답한다. `fps` 를 주면 화면을 그 장수로 늦춰 잰다.
- `perf`: `before` 와 `after` 를 `diag_codePerformance` 로 이전, 새것, 새것, 이전 차례로 `rounds` 번 잰다. 가장 낮은 값과 가운데 값, 차이, `verdict`, 떠 있던 다른 게임 수를 답한다. `shake` 는 같은 셈의 값이 재는 동안 벌어진 배수다.

## arma_record: 게임 화면 녹화

게임 창을 녹화한다. 다른 창에 가려도 게임만 찍힌다. 소리는 찍지 않는다. ffmpeg 가 있어야 한다.
게임을 띄우기 전에 `start` 를 부르면 시작 화면과 로딩부터 찍는다. 시작 화면이 닫히고 게임 창이 새로 떠도 한 파일로 잇는다.

| 입력 | 설명 |
|---|---|
| `action` | `start` 는 바로 돌아온다. `stop` 은 영상을 마무리하고 파일을 돌려준다. `status` 는 상태를 본다 |
| `stack`, `client` | 찍을 클라. 클라마다 하나씩 찍는다. 없는 스택이면 만든다 |
| `seconds` | 이 시간이 지나면 저절로 끝난다. 기본 300, 최대 1800 |
| `width`, `height` | 영상 크기. 기본 1280x720. 창 크기가 바뀌어도 이 크기로 찍고, 비율이 다르면 검은 띠가 붙는다 |
| `fps` | 초당 최대 장수. 기본 60 |
| `hideUi` | 찍는 동안 [UI 를 끈다](#ui-끄고-찍기). 미션에 들어간 뒤에 `start` 할 때만 된다 |
| `out` | 결과 mp4 의 절대경로. 기본은 캡처 폴더다 |

`stop` 은 `file`, 첫 장의 시각 `startedAt`(epoch ms), `seconds`, 창마다의 `parts`(영상에서 시작하는 때 `at`), `endedBy` 를 답한다.
다음 창이 뜰 때까지 비는 동안은 앞의 마지막 장이 멈춰 보인다. 그래서 영상의 시각이 실제 시각과 맞는다.
게임이 꺼지면 저절로 끝난다(`endedBy: "gameExit"`). 끝난 녹화의 결과는 `stop` 이나 `status` 로 다시 읽는다.

```
arma_record { "stack": "a", "action": "start" }
arma_play   { "stack": "a", "profile": "loading" }
arma_record { "stack": "a", "action": "stop" }
```

코드를 돌리며 프레임마다 값을 적으려면 `arma_measure` 를 쓴다.

## arma_key: 시험 게임에 키 입력

데몬이 띄운 시험 게임 안에서만 키를 누른다. 게임에는 진짜 키로 보인다. `KeyDown`, CBA 키 설정, 걷기, 무기 바꾸기, 핸들이 모두 움직인다.
창을 앞으로 가져오지 않고 사람의 키보드와 마우스를 건드리지 않는다. 다 누르고 뗀 뒤에 돌아온다.

| 입력 | 설명 |
|---|---|
| `keys` | 차례로 누를 키. `"H"`, `"Ctrl+Shift+F"`, `{ "key": "W+A", "ms": 2000, "times": 2, "gapMs": 300 }` |
| `client` | 클라 순번(기본 1) |

- 이름은 글자, 숫자, `F1`~`F12`, `Esc`, `Tab`, `Space`, `Enter`, `Backspace`, `Ctrl`, `Shift`, `Alt`(오른쪽은 `RCtrl`, `RShift`, `RAlt`), `Up`, `Down`, `Left`, `Right`, `Home`, `End`, `PageUp`, `PageDown`, `Insert`, `Delete`, `Numpad0`~`Numpad9`, `NumpadAdd`, `NumpadEnter` 다. DIK 번호(`35`, `"0x23"`)도 받는다. 숫자 하나는 숫자 키다.
- 기본은 0.1초 누르고 0.1초 쉰다. 조합 키 뒤에는 0.25초 쉰다. 엔진이 Ctrl 을 뗀 뒤에도 0.1초쯤 다음 키를 Ctrl 조합으로 보기 때문이다.
- 한 번에 60초까지다. 취소하면 멈추고 누른 키를 모두 뗀다.
- `ok` 는 게임이 키를 읽었다는 뜻이다. 무엇이 일어났는지는 `arma_exec` 나 `arma_capture` 로 본다.
- `disableUserInput true` 인 동안에는 게임이 키를 버린다. 결과의 `warning` 이 알린다.
- 누르는 동안 게임은 앞에 있는 창처럼 돈다. 그동안 사람이 친 키와 마우스 움직임은 그 게임에 들어가지 않는다.

키는 별도 DLL `server/native/arma_mcp_key_x64.dll` 이 누른다. 이 DLL 은 브리지 모드에 없다.
데몬이 만든 프로필로 띄운 클라만 스택 폴더의 빈 모드 폴더 `@arma_mcp_keys` 를 싣고, `arma_key` 를 부를 때 거기에 DLL 이 놓인다.
사람이 직접 켠 게임, 자기 프로필(`-profiles`, `-name`)로 띄운 게임, 전용 서버에서는 되지 않는다.

```
arma_key { "keys": ["Ctrl+H"] }
arma_key { "stack": "a", "keys": [{ "key": "W+D", "ms": 2000 }] }   # 운전석에서 오른쪽으로 돈다
```

## arma_video: 시험 영상 살피기

찍어 둔 영상을 살핀다. 게임이 떠 있지 않아도 된다. ffmpeg 가 있어야 한다.

| `action` | 하는 일 |
|---|---|
| `sheet` | `from` 부터 `to` 까지 `everyMs`(기본 50) 간격의 장을 시각과 함께 한 장에 늘어놓는다. 0 이면 모든 프레임이다. 칸은 120개까지다 |
| `check` | 까만 장(`black`), 깜빡임(`flicker`), 화면 일부의 깜빡임(`partial`), 자홍색 덩어리(`magenta`, 깨진 셰이더나 텍스처), 멈칫(`stall`), 갑자기 바뀐 때(`change`)를 찾는다. 찾은 장을 앞뒤와 함께 그림판으로 보여 준다 |
| `compare` | `file`(고치기 전)과 `after` 를 나란히 놓은 영상과 위아래로 짝지은 그림판을 만든다. `from` 과 `afterFrom` 으로 같은 동작의 시작을 맞춘다 |
| `clip` | 잘라서 H.264 mp4 로 만든다. `slow` 를 주면 뒤에 느린 재생을 붙인다 |

`check` 가 본 구간은 `from` 과 `to` 에 적힌다. 긴 영상은 나눠 읽어 끝까지 본다.
`check` 는 줄인 그림으로 앞뒤 장을 견준다. 못 찾았다고 흠이 없는 것은 아니다. 작은 물건 하나의 튐은 `arma_measure` 의 값으로 본다.
