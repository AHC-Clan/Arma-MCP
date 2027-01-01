# 애드온 파일 분석

배포할 때는 PBO를 검사한다.
편집할 원본을 찾을 때는 같은 애드온의 소스 폴더를 따로 검사한다.
두 보고서의 텍스처 수와 파일별 데이터를 대조하면 빌드 과정에서 빠지거나 바뀐 파일을 찾을 수 있다.
도구는 입력 파일을 읽고 새 폴더에만 결과를 쓴다.
텍스처를 변환하거나 배포하지 않는다.

## 바로 실행하기

저장소 루트에서 다음 세 가지 중 하나를 실행한다.
이 명령은 게임이나 데몬을 띄우지 않는다.

```powershell
node server/bundle/index.mjs audit "D:\Mods\@Example\addons\example_gear.pbo" --out dist/audit-gear
node server/bundle/index.mjs audit "D:\Mods\@Example\addons" --match example_ --out dist/audit-release
node server/bundle/index.mjs audit "D:\Source\Example\addons" --mode source --out dist/audit-source
```

표준 출력은 요약 JSON이다.
종료 코드 0은 검사 완료, 1은 실행 실패, 2는 보고서를 만들었지만 일부 파일을 읽지 못한 경우다.
결과 폴더는 검사 대상 밖에 새로 만든다.
같은 폴더에 다시 쓰지 않는다.

## 에이전트에서 호출하기

이 버전의 데몬에서 `arma_addon_audit`을 호출한다.
시험 자리나 실행 중인 미션은 필요 없다.

```json
{
  "input": "D:/Mods/@Example/addons",
  "mode": "pbo",
  "match": "example_",
  "top": 8,
  "out": "D:/Reports/Example-01"
}
```

| 인자 | 동작 |
|---|---|
| input | 검사할 PBO 한 개 또는 폴더의 절대 경로 |
| mode | 기본값 auto는 폴더에서 PBO를 찾으면 PBO만 검사한다. 없으면 소스를 검사한다. pbo와 source로 직접 지정할 수 있다 |
| match | PBO 파일 이름 앞부분으로 대상을 좁힌다. 대소문자를 구분하지 않는다. 별표를 붙이지 않는다 |
| top | 요약 목록별 개수다. 기본 8개이며 1개부터 50개까지 지정할 수 있다. 전체 보고서는 제한하지 않는다 |
| out | 새 결과 폴더의 절대 경로다. 생략하면 운영체제 임시 폴더에 만든다 |

에이전트는 먼저 `ok`, `complete`, `totals.parsed`, `totals.textures`, `warnings`를 확인한다.
`complete`가 거짓이면 누락 사유를 확인한 뒤 합계를 해석한다.
`report`는 사람이 읽는 보고서의 경로다.
`json`은 파일별 결과를 담은 JSON의 경로다.

1. `heaviestPackages`에서 예상 메모리가 큰 구성과 상한별 절감량을 확인한다.
2. `highestResolution`은 긴 변, 픽셀 수, 예상 메모리 순으로 정렬한다.
   `highestMemory`는 실제로 들어 있는 밉맵의 예상 바이트 합으로 정렬한다.
   두 순위는 다를 수 있다.
3. `audit.json`의 `files[id]`에서 `virtual`, `texture.levels`, `usage`, `models`, `referencedBy`와 `scenarios`를 읽는다.
   같은 검사 안에서는 파일 번호로 이동한다.
   서로 다른 검사끼리는 가상 경로와 파일 내용의 SHA-256을 대조한다.
4. `scenarios["1024"].saved`가 크고 참조 경로를 확인할 수 있는 파일부터 고른다.
   노멀맵은 가까운 거리의 표면과 조명 변화를 본다.
   아이콘은 실제 표시 크기에서 가독성과 경계를 확인한다.
   크기만으로 화질 손실의 허용 여부를 결정할 수 없다.

다음 예제는 편집 없이 1024 상한에서 메모리가 줄어드는 파일을 찾는다.

```powershell
$audit = Get-Content dist/audit-release/audit.json -Raw -Encoding UTF8 | ConvertFrom-Json
$audit.files | Where-Object { $_.scenarios.'1024'.saved -gt 0 } |
    Sort-Object { $_.scenarios.'1024'.saved } -Descending |
    Select-Object virtual, usage, @{n='MiB';e={$_.scenarios.'1024'.saved / 1MB}},
        @{n='models';e={@($_.models | Where-Object { $null -ne $_ }).Count}}
```

## 결과 파일

| 파일 | 내용 |
|---|---|
| index.html | 구성, 용도와 경로 검색, 상한별 절감량 계산, 파일을 눌러 여는 밉맵과 참조 경로 |
| audit.json | 스키마 1의 전체 결과와 파일 번호로 연결한 참조 관계 |
| packages.csv | PBO 또는 소스 구성별 크기, 파일 수, 상한별 절감량 |
| files.csv | 모든 파일의 저장 크기, 포장을 풀었을 때의 크기, 가상 경로, 해상도, 검사 오류 |
| textures.csv | 형식, 밉맵 수, 최상위 밉과 전체 예상 메모리, 중복, 참조 수, 상한별 절감량 |
| mips.csv | 텍스처의 단계별 해상도와 데이터 크기. 0이 가장 큰 밉이다 |
| models.csv | P3D 형식과 버전, 크기, 내부 텍스처 수와 예상 메모리 |
| references.csv | 참조한 파일, 찾은 경로, 연결 상태와 대상 파일 번호 |

## 계산 범위

PBO 모드의 전체 크기는 선택한 포장 파일의 헤더와 끝부분까지 포함한다.
소스 모드는 선택한 폴더의 일반 파일을 센다.
PBO, 서명, 공개 키, 링크와 일부 개발 도구 폴더는 소스 집계에서 제외한다.
소스 가상 경로는 가까운 `$PBOPREFIX$` 파일을 기준으로 정한다.
보고서의 크기 단위는 MiB이고 JSON과 CSV는 바이트다.

[PAA 형식](https://wiki.arma3.io/topics/PAA_File_Format.html)의 DXT1부터 DXT5, RGBA4444, RGBA5551, RGBA8888과 LA88을 읽는다.
같은 헤더를 쓰는 PAC와 [DDS](https://learn.microsoft.com/en-us/windows/win32/direct3ddds/dx-graphics-dds-pguide)의 일반 2D 형식과 BC 압축도 지원한다.
팔레트 형식과 지원하지 않는 헤더는 사유를 남긴다.
PNG, JPEG, TGA, BMP, PSD 원본의 해상도는 따로 표시한다.
원본 이미지와 외부 참조는 텍스처 메모리 합계에서 제외한다.
128 MiB를 넘는 개별 파일은 크기만 집계하고 세부 분석 생략을 기록한다.

공간을 차지하는 크기와 메모리 추정치는 다르다.
예를 들어 [블록 압축](https://learn.microsoft.com/en-us/windows/win32/direct3d10/d3d10-graphics-programming-guide-resources-block-compression)을 쓰는 DXT5는 가로와 세로를 각각 4로 나누고 올림한 블록 수에 16바이트를 곱한다.
2048×2048 DXT5의 최상위 밉은 4 MiB다.
같은 압축 형식으로 1024부터 남기면 파일 하나당 이 4 MiB가 줄어든다.
긴 변이 상한에 들어올 때까지 두 변을 같이 절반씩 줄인다.
필요한 첫 단계가 없으면 같은 형식으로 그 단계만 추정한다.
전체 예상 메모리는 파일마다 저장된 모든 밉맵을 한 벌씩 올린 값이다.
동일한 파일의 중복을 뺀 값은 별도로 표시한다.
스트리밍과 드라이버의 추가 할당 때문에 실제 메모리 사용량은 달라진다.
[게임 실행 중 성능 측정](performance.md)에서는 클라이언트 전체의 VRAM 사용량을 비교할 수 있다.
개별 파일의 밉맵이 올라왔는지는 이 값으로 알 수 없다.
[엔진 프로파일링](profiling.md)에 이 보고서의 `audit.json`을 주면 프레임과 주변 객체에 기록된 경로를 연결할 수 있다.

모델 참조는 P3D, 재질, 설정 파일 등에 남은 경로 문자열에서 찾는다.
모델에 직접 연결된 텍스처와 재질을 한 번 거쳐 연결된 텍스처를 한 모델 안에서 한 번씩 센다.
`texHeaders.bin` 목록은 참조로 세지 않는다.
게임 중에 조합하는 경로와 압축된 내부 데이터는 보이지 않을 수 있다.
`externalOrMissing`은 입력 범위에서 못 찾은 경로다.
`ambiguous`는 같은 경로의 대상이 여럿이라는 뜻이다.
참조 수가 0인 파일도 게임 안에서 쓰일 수 있다.
