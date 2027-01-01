# 애드온 성능 측정

전체 용량과 텍스처 메모리를 먼저 확인하려면 [애드온 파일 분석](addon-audit.md)을 쓴다.
파일 분석에는 실행 중인 게임이 필요 없다.
장면별로 실제 자원 사용량을 비교하려면 아래 방법을 쓴다.

같은 미션을 전용 서버 하나와 클라이언트 하나로 돌린다.
전용 시험 자리를 받으면 게임을 켠다.
다른 시험이 끝날 때까지 기다린다.
본게임은 켜 둬도 된다.
애드온별 부하 증감을 판정할 때는 본게임을 끄고 잰다.
서버와 클라이언트가 모두 시험 시작을 기록해야 측정에 들어간다.
구성 하나를 마칠 때마다 해당 시험이 띄운 게임을 끈다.

## 시작

Windows에서 Arma-MCP 데몬에 연결할 수 있어야 한다.
저장소 루트에서 실행한다.
기본 예제는 Stratis에서 일반 장면 27회와 10분짜리 장기 측정 6회를 실행한다.
처음에는 시험 파일을 복사해 장면을 줄여도 된다.

```powershell
node build/performance/run.mjs plan build/performance/example.json dist/bench
node build/performance/run.mjs run build/performance/example.json dist/bench
node build/performance/report.mjs dist/bench build/performance/example.json
node --test build/performance/performance.test.mjs
```

`plan`은 게임을 켜지 않고 시험 설정을 검사한다.
`run`은 모든 구성을 순서대로 실행하고 보고서를 생성한다.
마지막에 있는 `report.mjs`는 측정한 파일로 보고서만 다시 만든다.
새 실행은 새 결과 폴더에 저장한다.
미리 보기 파일은 같은 폴더에서 갱신할 수 있다.
여러 구성을 기다리는 동안에는 `node build/performance/report.mjs dist/bench build/performance/example.json --watch`를 쓴다.
시험이 끝날 때마다 `dist/bench/report/index.html`을 갱신한다.
지정한 모든 구성에서 결과를 받으면 종료한다.

전용 스택 이름은 `stack`에 적는다.
`play`는 [시험 게임 실행](tools.md#arma_play)과 같은 인자다.
데몬의 브리지 모드는 항상 남는다.
기존 실행 프로필을 불러올 때는 연결된 예전 시험용 PBO 경로도 확인한다.
`play.testMods`에 빈 배열을 주면 해당 실행에서만 예전 시험본을 뺀다.

진행 중에는 `launch.json`에 시험 번호가 있다.
`node server/bundle/index.mjs cli batch result ID`로 상태를 본다.
측정 프로그램을 닫아도 이미 맡긴 묶음은 계속 돈다.
중단하려면 같은 데몬에서 `node server/bundle/index.mjs cli batch cancel ID`를 쓴다.
측정 프로그램이 꺼지면 Windows 자원 표본 수집과 후속 구성 실행도 멈춘다.

## 구성 비교

개인 경로를 넣은 파일은 저장소의 `dist` 아래에 둔다.
아래 예제에서는 공통 모드 가운데 한 기능을 뺀 사본과 전체 모드를 비교한다.
`omit`은 해당 모드 폴더를 결과 폴더에 복사한다.
선택한 PBO와 서명만 빼고 나머지는 유지한다.
원본을 수정하지 않는다.
사본을 만들 공간이 필요하다.

```json
{
  "stack": "bench",
  "play": {
    "world": "Stratis",
    "position": [1950, 5600],
    "modset": "explicit",
    "mods": ["D:/Mods/@Example"]
  },
  "scenes": [{"name": "idle"}],
  "variants": [
    {"id": "base", "omit": [{"mod": "D:/Mods/@Example", "files": ["example_display*"]}]},
    {"id": "full"}
  ],
  "comparisons": [{"name": "장비 표시", "base": "base", "active": "full"}]
}
```

- `variants[].play`는 그 구성에서만 공통 실행 인자를 덮어쓴다.
  폴더 단위로 바꾸려면 `mods` 전체 목록을 적는다.
  새로 빌드한 애드온은 `testMods`에 넣는다.
- `omit[].files`는 PBO 파일 이름이나 별표로 끝나는 접두어다.
  앞에서 지정한 모드 폴더를 정확히 적는다.
  브리지가 있는 모드 폴더는 제외할 수 없다.
  의존하는 애드온은 같은 그룹으로 시험한다.
- `comparisons`는 같은 이름의 장면을 견준다.
  한 번에 한 가지 조건만 바꾼다.
  각 구성의 실행 순서를 바꿔 한 번 더 재면 파일 캐시와 시간대의 영향을 확인할 수 있다.

## 시험 장면

`scenes`는 위에서부터 차례로 실행한다.
`variants[].scenes`로 특정 구성만 다른 시험을 돌릴 수 있다.
준비 시간 `warmup`은 기본 30초다.
한 회차의 `seconds`는 기본 60초다.
`repeat`는 기본 3회다.
준비 시간과 측정 시간의 합은 최대 810초다.
시험 한 회의 제한 시간 900초에서 나머지 90초를 장면 준비와 기록에 쓴다.

| kind | 내용 |
|---|---|
| idle | 주변에 시험 AI를 두지 않는다 |
| ai | `units`명에게 정지 명령을 내리고 3m 간격으로 배치한다 |
| crowd | 기본 소총수를 1.5m 간격으로 배치한다 |
| combat | 짝수 인원을 두 진영으로 나눠 배치한다. 측정 중 발사를 확인한다 |
| map | 지도가 열린 상태로 측정한다 |
| cycle | 지도를 50번 열고 닫는다. 60초 이상을 권한다 |
| soak | 같은 미션을 유지한다. 첫 구간만 초기 장면과 준비 시간을 적용한다 |

시험용 AI는 최대 120명이다.
첫 클라이언트 앞에 배치하므로 지형이 평평하고 앞이 트인 지점을 고른다.
`setup`에 시험 파일 기준 SQF 경로를 넣으면 회차마다 측정 전에 양쪽에서 실행한다.
특정 장비나 기능에 필요한 설정을 넣을 수 있다.
준비 코드 끝에는 세미콜론을 붙인다.
밀집 장면의 기본 장비가 실제 사용자 장비와 같은지는 별도로 검증한다.

## 원인 찾기

- `pfh: true`를 장면에 지정하면 측정을 시작할 때 등록된 CBA 반복 핸들러를 임시로 감싼다.
  측정 뒤 원래 코드를 복원한다.
  CBA 내부 배열에 의존하므로 버전이 달라지면 표본 수를 확인한다.
  이름은 콜백 코드 앞부분에서 확인한 첫 함수다.
  비용은 콜백 전체에 해당한다.
  새로 등록된 콜백, 다른 이벤트 핸들러, 별도로 실행한 스크립트는 포함하지 않는다.
  이 장면에는 일반 측정과 구별할 이름을 준다.
- `profiling: true`는 구성 단위로 지정한다.
  [분석용 실행 파일](https://community.bohemia.net/wiki/Performance_Profiling)을 쓰는 시험 데몬에서 실행한다.
  일반 실행 파일을 바꾸지 않는다.
  [네트워크 진단 인자](https://community.bohemia.net/wiki/Arma_3%3A_Startup_Parameters#networkDiagInterval)를 양쪽에 붙인다.
  마지막 장면이 끝나고 각 기계에서 기본 세 프레임을 기록한다.
  [엔진 프로파일링](profiling.md)에 캡처 수와 느린 프레임 기준을 바꾸는 방법이 있다.
  구성별 결과 폴더의 `profile/index.html`에서 클라이언트와 서버를 전환한다.
  서버와 클라이언트의 RPT에 해당하는 파일만 가져온다.
  분석용 실행은 일반 실행과 비교하지 않는다.
- 함수를 수정한 뒤 같은 입력으로 이전 코드와 새 코드를 비교하려면 [arma_measure](tools.md#arma_measure-동작과-비용-재기)의 `perf`를 쓴다.
  여러 번 실행해도 상태가 달라지지 않는 코드에만 쓴다.
  멀티플레이에서는 [실제로 실행한 횟수](https://community.bohemia.net/wiki/diag_codePerformance)도 확인한다.

## 저장된 엔진 캡처 읽기

두 형식을 대조하고 함수와 모델을 확인하려면 [엔진 프로파일링](profiling.md)을 쓴다.
아래 명령은 텍스트 로그에서 구간별 CSV만 만든다.

이미 캡처한 세션은 게임을 다시 켜지 않고 확인할 수 있다.
RPT와 같은 폴더에 원본 `captureFrame-*.log` 파일이 있어야 한다.

```powershell
node build/performance/inspect.mjs GAME.rpt dist/captures
```

`captures.csv`는 파일별 구간을 담는다.
`scopes.csv`는 구간이 보인 캡처 수와 전체 캡처 수를 구분한다.
중앙값과 최댓값은 해당 구간이 보인 캡처에서만 계산한다.
엔진이 `gsEva`에 직접 호출한 함수 이름을 기록한 경우에는 `call` 행도 남긴다.
이 행은 해당 함수가 부른 다른 코드의 시간도 포함한다.
`gsEva`와 `call`을 더하면 같은 시간을 중복 계산한다.

## 결과 해석

`index.html`은 인터넷 연결 없이 열린다.
표 머리글을 누르면 정렬된다.
원본 RPT와 시험 설정에는 로컬 경로나 사용자 정보가 있을 수 있다.

| 파일 | 내용 |
|---|---|
| summary.json | 측정 결과, 반복별 통계, 검증 경고 |
| comparison.csv | 대상에서 기준을 뺀 차이와 관찰한 편차 |
| runs.csv, groups.csv | 회차별 수치와 회차 중앙값 |
| frames.csv | 회차별 프레임 시간(마이크로초)과 경과 시간(ms) |
| hardware.csv | 프로세스별 CPU, 작업 집합, 전용 메모리, 클라이언트 GPU와 VRAM, 다른 게임 수 |
| handlers.csv | CBA 핸들러별 호출 수, 평균 시간, 최대 시간과 초당 비용 |
| engine.csv | 캡처 파일 안의 스레드별 구간과 소요 시간 |
| soak.csv | 장기 측정에서 첫 구간과 비교한 메모리와 프레임 시간 변화, 측정 시작 이후 객체와 스크립트와 핸들러 수 변화 |

장기 측정의 메모리 변화는 구간별 중앙값을 비교한다.
프레임 시간은 구간별 평균과 P95를 비교한다.
누락된 구간이 있으면 그 앞까지만 변화량을 표시한다.
메모리가 늘었다는 사실만으로 누수가 생겼다고 판단할 수 없다.

프레임 시간은 [diag_deltaTime](https://community.bohemia.net/wiki/diag_deltaTime)에서 가져온다.
프레임 표본은 메모리에 모았다가 측정이 끝난 뒤 나눠서 기록한다.
P95와 P99는 시간을 정렬한 뒤 올림한 순위에서 고른다.
CPU는 해당 프로세스가 사용한 시간을 모든 논리 프로세서의 시간으로 나눈 값이다.
GPU는 해당 클라이언트에서 가장 바쁜 3D 엔진을 본다.
하드웨어 표본이 없으면 빈칸으로 남긴다.
회차별 '다른 게임 수'는 측정 구간에서 동시에 실행 중이던 다른 Arma 3 클라이언트 수의 최댓값이다.
한쪽 구성에라도 다른 게임이 감지되면 비교 표에 '다른 게임 동시 실행'으로 표시한다.
이때는 차이만 표시하고 부하 증가와 감소를 판정하지 않는다.
서버에서 가져온 [접속 정보](https://community.bohemia.net/wiki/getUserInfo)의 bandwidth는 엔진이 보고한 값이다.
실제 전송량과 구분한다.
분석용 서버가 남긴 5초 간격의 네트워크 기록에서는 클라이언트 행의 송수신 바이트만 읽는다.
서버 내부 메시지는 제외한다.
측정 시간에 들어온 구간의 중앙값을 서버 기준 KB/s로 표시한다.

같은 구성의 회차 중앙값에서 가장 멀리 떨어진 값까지의 거리를 구한다.
양쪽 거리의 합을 비교 오차로 표시한다.
회차가 3회보다 적거나 장면 조건이 다르면 증가와 감소를 판정하지 않는다.
프레임 제한이 걸리면 실제로 처리 시간이 달라져도 FPS는 비슷할 수 있다.
한 PC에서 AI로 재현한 부하는 실제 접속자 수에 따른 네트워크 부하와 다르다.
