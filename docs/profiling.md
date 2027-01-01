# Arma 엔진 프로파일링

게임이 기록한 프레임에서 어느 구간이 길었는지 확인한다.
시간이 많이 든 장면을 찾은 뒤 [애드온 파일 분석](addon-audit.md)의 경로와 대조할 수 있다.
같은 조건에서 애드온을 켜고 끈 차이는 [반복 측정](performance.md)으로 확인한다.

## 저장한 프레임 읽기

게임을 다시 켜지 않고 저장소 루트에서 실행할 수 있다.
첫 번째 명령은 세션 전체를 읽는다.
두 번째 명령은 한 프레임을 애드온 분석 결과와 대조한다.

```powershell
node server/bundle/index.mjs profile "D:\Frames\client.rpt" --out dist/profile-mission
node server/bundle/index.mjs profile "D:\Frames\captureFrame-10-2026-01-01_12-00-00.42.trace" --audit dist/audit-release/audit.json --filter example_fnc --out dist/profile-frame
```

같은 작업을 MCP 도구 `arma_profile`로도 할 수 있다.

```json
{"action":"inspect","input":"D:/Frames/client.rpt","audit":"D:/Reports/Example-01/audit.json"}
```

RPT를 주면 해당 로그에서 저장을 확인한 파일만 같은 폴더에서 읽는다.
파일 이름이 `captureFrame-`으로 시작하는 `.trace`나 `.log`를 직접 지정해도 된다.
두 형식에서 같은 이름의 프레임은 한 번만 센다.
두 파일의 같은 기준 구간이 0.02ms 넘게 차이 나면 경고를 남기고 그 프레임을 제외한다.
둘 중 하나만 읽을 수 있으면 읽은 쪽을 사용한다.

성능 시험에서 만든 `result.json`을 주면 같은 폴더의 `client1.rpt`와 `server.rpt`를 읽는다.
캡처 파일은 `engine/client1`과 `engine/server`에서 찾는다.
저장된 시험이 가리키는 외부 RPT는 따라가지 않는다.
한 번에 한 기계당 최대 300프레임을 읽는다.
개별 캡처는 96 MiB까지 읽는다.

## 실행 중인 미션에서 측정하기

이 버전의 데몬에서 클라이언트 한 대가 연결된 이름 있는 시험 스택을 사용한다.
전용 서버가 있으면 양쪽에 같은 명령을 보내고 결과를 분리한다.
이 도구로 게임을 새로 띄우거나 기본 스택의 세션을 변경하지 않는다.

```json
{"action":"sample","stack":"bench","radius":30}
```

`sample`은 현재 FPS, 최근 최저 FPS, 프레임 번호, 미션 정보와 실행 중인 스크립트를 기록한다.
[diag_activeSQFScripts](https://community.bohemia.net/wiki/diag_activeSQFScripts)에서 처음 256개의 함수 이름과 파일명, 실행 상태, 줄 번호를 확인한다.
코드 조각과 이름을 확인할 수 없는 항목은 보고서에서 뺀다.
활성 목록에 있다는 사실만으로 실행 시간이 길다고 판정할 수 없다.

클라이언트는 플레이어, 탑승 차량, 조준 대상, 부착물, 주변 인원과 차량, 단순 객체를 최대 64개까지 확인한다.
`radius`는 미터 단위로 1부터 200까지 지정한다.
[getModelInfo](https://community.bohemia.net/wiki/getModelInfo)로 모델 경로를 확인한다.
[getObjectTextures](https://community.bohemia.net/wiki/getObjectTextures)와 [getObjectMaterials](https://community.bohemia.net/wiki/getObjectMaterials)로 객체에 지정한 텍스처와 재질을 각각 최대 32개까지 읽는다.
모델 내부의 모든 표면이나 화면에 실제로 보이는 픽셀을 조사하는 기능은 아니다.

```json
{"action":"capture","stack":"bench","frames":3,"filter":"example_fnc","audit":"D:/Reports/Example-01/audit.json"}
```

`capture`는 상태 조회 후 [diag_captureFrameToFile](https://community.bohemia.net/wiki/diag_captureFrameToFile)로 기본 세 프레임을 찍는다.
해당 명령의 숫자 3은 명령을 내린 뒤 세 번째 프레임을 뜻한다.
도구의 `frames`는 명령을 반복하는 횟수이며 1부터 6까지 지정한다.
캡처 사이에 약 1초를 둔다.
게임 로그에 고유한 시작과 종료 표시를 남겨 같은 미션에서 먼저 찍은 프레임을 거른다.
캡처가 지원되지 않으면 미션 상태를 남기고 경고한다.

[Bohemia의 프로파일링 안내](https://community.bohemia.net/wiki/Performance_Profiling)에 맞춰 프로파일링 실행 파일을 사용한다.
멀티플레이에서 양쪽 프레임이 필요하면 클라이언트와 전용 서버 모두 해당 명령을 지원해야 한다.
캡처 자체에도 비용이 든다.
일반 빌드에서 잰 FPS와 프로파일링 빌드의 FPS를 직접 비교하지 않는다.

## 느린 프레임을 따로 기록하기

[성능 시험 설정](performance.md)의 `variants` 항목 예제다.

```json
{
  "id": "slow",
  "profiling": true,
  "profileFrames": 2,
  "slowMs": 50,
  "radius": 30,
  "audit": "../audit-release/audit.json",
  "scenes": [{"name": "ai30", "kind": "ai", "units": 30, "repeat": 1}]
}
```

`slowMs`를 생략하면 지정한 횟수만큼 일반 프레임을 캡처한다.
0보다 큰 값을 주면 마지막 측정이 끝난 뒤 약 10초 동안 [diag_captureSlowFrame](https://community.bohemia.net/wiki/diag_captureSlowFrame)을 사용한다.
명령에 전달할 때는 밀리초를 초로 바꾼다.
예제는 `total`이 0.05초를 넘는 프레임 두 개를 요청한다.
2.20 이상에서 파일로 저장하는 형식을 사용한다.
느린 프레임이 드물면 요청한 수만큼 찍히지 않을 수 있다.
이때는 기록된 수와 경고를 확인한다.
이전 측정 중에 발생한 끊김을 소급해서 찍을 수는 없다.
지도나 일시적인 화면이 닫히는 장면은 해당 화면을 유지한 상태에서 `capture`를 쓰는 편이 좋다.
느린 프레임 대기는 시험 직후 닫는 게임에서만 쓴다.
`audit` 상대 경로는 시험 설정 파일이 있는 폴더를 기준으로 한다.

## 보고서 해석

`out`을 생략하면 임시 폴더를 만든다.
직접 지정할 때는 새 폴더를 쓴다.
MCP 경로 인자는 절대 경로다.
명령줄은 상대 경로도 받는다.
명령줄 종료 코드 0은 정상 완료, 1은 실행 오류, 2는 보고서에 경고가 있거나 표본이 없는 경우다.

| 파일 | 내용 |
|---|---|
| index.html | 프레임 선택, 함수 검색, 클라이언트와 서버 전환 |
| profile.json | 프레임별 구간, 전체 집계, 상태, 경로와 경고 |
| frames.csv | 미션과 월드, 프레임 시간, 원본 형식과 대조 오차 |
| scopes.csv | 프레임별 스레드, 구간 이름, 호출 수, 소요 시간과 최장 호출 |
| scripts.csv | 조회 시점의 SQF 파일, 함수명과 줄 번호 |
| assets.csv | 엔진에 남은 경로와 애드온 파일에서 확인한 경로 |
| candidates.csv | 연결된 텍스처의 예상 메모리와 긴 변을 1024로 제한했을 때의 절감량 |

- `engine`은 엔진이 붙인 구간이다.
  `call`은 `gsEva`에 직접 호출한 함수 이름이 남은 경우다.
  `scheduled`는 `scrVM`에 함수 이름이 기록된 경우다.
  이름이 잘렸거나 여러 문장이 섞인 코드는 특정 함수에 배정하지 않는다.
- 같은 프레임과 스레드에서 같은 이름으로 겹친 시간은 한 번만 센다.
  상위 구간은 하위 호출 시간을 포함한다.
  여러 스레드의 시간이나 부모와 자식의 시간을 합치지 않는다.
- `seen`은 해당 구간을 관찰한 프레임 수다.
  중앙값과 최댓값은 그 프레임들에서만 구한다.
  `filter`는 표시할 함수나 구간을 좁힌다.
  원본 JSON과 CSV는 전체 결과를 유지한다.
- `audit.json`은 경로를 연결하는 자료다.
  모델과 재질의 내부 참조는 애드온 파일에서 가져온다.
  게임에서 읽은 경로와 연결된 후보를 분리한다.
  합계는 중복 파일 번호를 제외한 예상 바이트다.
  캡처 당시 빌드가 다를 수 있다.
  파일이 읽혔다는 사실만으로 해당 텍스처가 VRAM에 계속 남아 있다고 볼 수 없다.
