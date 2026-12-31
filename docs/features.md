# 기능

도구마다의 인자와 결과는 [도구 레퍼런스](tools.md)에 있다.

## 게임 실행

| 기능 | 도구 | 설명 |
|---|---|---|
| 한 번에 인게임 진입 | `arma_play` | 미션 준비, 실행, 접속, 로비 슬롯, 인게임 확인까지 한 흐름이다. 싱글과 멀티 모두 된다. 사용자의 그래픽 값으로도 띄운다 |
| 게임 실행과 종료 | `arma_launch`, `arma_kill` | 최근 모드셋을 다시 쓰고 미션을 자동으로 불러온다 |
| 멀티플레이 시험 | `arma_launch_mp` | 전용 서버를 미션, 모드셋과 함께 띄우고 클라이언트를 로비까지 접속시킨다. `server.cfg` 와 MPMissions 배치도 자동이다 |
| 클라이언트 없는 전용 서버 | `arma_launch_server` | 미션을 자동으로 시작하고 브리지 준비까지 확인한다 |
| 시험 미션 즉석 생성 | `arma_scaffold_mission` | 어떤 맵이든 빈 씬이나 셋업 씬을 만들어 바로 불러온다. 물 위나 공중에서 시작하면 육지 지면으로 옮긴다 |
| 차례대로 시험하기 | `arma_slot` | 여러 세션의 시험 게임을 그래픽 메모리와 램에 맞춰 차례대로 띄우고, 잊고 둔 게임을 거둔다. 누가 왜 기다리는지 화면으로 본다. [자세히](slots.md) |
| 시험 묶음 맡기기 | `arma_batch` | 볼 것을 한 번에 맡기면 차례가 왔을 때 띄우고, 돌리고, 결과를 모으고, 끈다. [자세히](slots.md#시험-묶음) |
| 시험 스택 동시 실행 | 모든 게임 도구의 `stack` | 한 PC 에서 스택마다 서버 1대와 클라이언트 여러 대를 따로 띄운다. 새로 빌드한 PBO 는 `testMods` 로 복사본을 실어 빌드 출력이 잠기지 않는다. [자세히](tools.md#테스트-스택) |

## 게임 안 작업

| 기능 | 도구 | 설명 |
|---|---|---|
| SQF 실행 | `arma_exec` | 서버, 전체, 특정 클라이언트에서 실행하고 결과를 모은다. 주석은 자동으로 지운다 |
| 함수 바꿔 끼우기 | `arma_recompile` | 고친 SQF 함수 파일을 실행 중인 미션에 다시 컴파일해 넣는다. PBO 를 다시 빌드하거나 게임을 다시 켜지 않는다. 시험 미션은 이를 위해 `allowFunctionsRecompile = 1` 로 뜬다. [자세히](tools.md#arma_recompile-게임을-끄지-않고-함수-바꿔-끼우기) |
| 키 입력 | `arma_key` | 데몬이 띄운 시험 게임 안에서만 진짜 키를 누른다. 창을 앞으로 가져오지 않고 사람의 키보드를 건드리지 않는다. [자세히](tools.md#arma_key-시험-게임에-키-입력) |
| 미션 정보 | `arma_mission_info`, `arma_status` | 맵, 미션, 플레이어, 시간, fps 와 CBA, ACE, 전술지도 로드 여부를 본다 |
| Zeus | `arma_zeus_find`, `arma_zeus_module` | Zeus 화면의 이름으로 대상을 찾고, 모듈을 Zeus 배치와 같은 경로로 실행한다 |
| Eden 에디터 | `arma_eden_scene`, `arma_eden_find`, `arma_eden_look`, `arma_eden_place`, `arma_eden_edit` | 에디터 엔티티를 재서 읽고, 자산 패널(유닛, 모듈 등)에서 표시 이름으로 찾고, 카메라를 옮겨 보고, "옆에", "위에" 같은 관계로 놓고 고친다. 결과마다 지면과 겹침 판정이 붙고 호출 한 번이 실행 취소 한 단계다. 에디터에서는 Zeus 툴 대신 이 툴을 쓴다. [자세히](tools.md#eden-에디터-툴-arma_eden_scene-arma_eden_find-arma_eden_look-arma_eden_place-arma_eden_edit) |

## 결과 확인

| 기능 | 도구 | 설명 |
|---|---|---|
| RPT 로그 | `arma_rpt_read`, `arma_rpt_search`, `arma_rpt_errors`, `arma_rpt_wait` | 읽기, 검색, 오류 블록, 패턴 대기를 한다 |
| 크래시 | `arma_crash` | 게임이 크래시하면 데몬이 덤프와 RPT 를 풀어 두고 다음 호출에서 알린다. 멈춘 모듈, 호출 스택, 직전 SQF 를 본다. 남은 Crash Reporter 창은 보고서를 보내지 않고 닫는다. [자세히](tools.md#arma_crash-크래시한-게임-보기) |
| 화면 캡처 | `arma_capture` | 게임 창을 이미지로 돌려준다. 메인 화면과 로딩처럼 SQF 를 못 쓰는 상태에서도 된다 |
| 녹화 | `arma_record` | 게임을 띄우기 전부터 찍고, 시작 화면에서 게임 창으로 바뀌어도 한 파일로 잇는다. HUD 와 알림을 끄고 찍을 수 있다. [자세히](tools.md#arma_record-게임-화면-녹화) |
| 창 크기 | `arma_window` | 게임 창은 4분할 칸에 둔다. 특정 해상도가 필요한 시험은 정한 시간만 그 크기로 두고 칸으로 되돌린다. [자세히](tools.md#arma_window-게임-창-크기-잠깐-바꾸기) |
| 영상 살피기 | `arma_video` | 0.05초 간격 그림판, 고치기 전과 뒤 나란히 놓기, 까만 장, 깜빡임, 깨진 텍스처 찾기. [자세히](tools.md#arma_video-시험-영상-살피기) |
| 동작과 비용 재기 | `arma_measure` | 녹화하며 프레임마다 값을 적고, 고치기 전과 뒤의 비용을 번갈아 재서 견준다. [자세히](tools.md#arma_measure-동작과-비용-재기) |
| 조건 대기 | `arma_watch` | 게임 안 조건이 찰 때까지 기다린다 |

## 공유

| 기능 | 도구 | 설명 |
|---|---|---|
| 웹 게시 | `arma_web_publish`, `arma_web_open` | 에이전트가 만든 HTML 을 게시하고, 다시 게시하면 열린 브라우저가 함께 새로 고친다. [설정](configuration.md#웹-게시) |
| 여러 세션 동시 연결 | 데몬 | 세션마다 독립 MCP 세션을 만들고 게임 브리지와 런타임은 하나를 함께 쓴다 |

## 사용 흐름

싱글플레이:

```
arma_launch { mission, killRunning: true }
arma_rpt_wait { file: "next", pattern: "\\[ArmaMCP\\].*server bridge" }
arma_status                       # dllConnected: true 확인
arma_exec { code: "1 + 1" }       # -> SCALAR: 2
arma_mission_info                 # 맵, 미션, 플레이어
```

전용 서버와 클라이언트 자동 접속:

```
arma_launch_mp { mission, killRunning: true }   # 서버 실행, 클라이언트 접속, 로비까지 자동
# 사람이 슬롯을 고르면 미션이 시작된다
arma_status                       # dllConnected: true, dedicated 확인
arma_exec { code: "count allPlayers" }
arma_rpt_read { source: "server" }
arma_kill { target: "all" }
```

클라이언트 없이 서버 컴퓨터에서 미션 자동 시작:

```
arma_launch_server { mission, killRunning: true }
arma_status { waitFor: "dedicated", timeoutMs: 120000 }
arma_exec { code: "1 + 1", mode: "server" }
arma_rpt_read { source: "auto" }
```

브리지는 활성 미션의 postInit 뒤에 연결된다. 로비에만 있으면 RPT 와 프로세스 진단은 되지만 SQF 는 실행할 수 없다.
플레이어가 0명이어도 시작된 전용 서버 미션의 서버 SQF 와 텔레메트리는 동작한다.

셸 한 줄에서 종료, 빌드, 실행을 잇는 방법은 [CLI 안내](cli.md)에 있다.
