# 유튜브 연결하기 (채널 주인 본인 인증)

수집기는 채널 주인이 한 번 "허용"한 읽기 전용 권한 두 개로 수치를 읽습니다.

- `youtube.readonly`: 채널과 영상의 조회수·좋아요·댓글 수
- `yt-analytics.readonly`: 영상별 평균 시청 시간, 평균 시청 비율, 조회가 들어온 길(추천 영상, 탐색, 검색 등)

이 두 권한 말고 다른 권한이 섞여 있으면 수집기가 저장하지 않고, 쓰던 연결을 그대로 둡니다.
노출수와 클릭률은 유튜브 API가 주지 않아서 받지 않습니다.
API 키는 쓰지 않습니다. API 키로 받은 통계는 유튜브 정책상 30일까지만 보관할 수 있어서입니다.
키와 비밀 값은 채팅에 붙여 넣지 말고 Supabase 화면에 직접 입력하세요.

## 1. 구글 클라우드 프로젝트와 API

1. https://console.cloud.google.com 에서 프로젝트를 하나 만듭니다. 조직은 "조직 없음" 그대로 둡니다.
2. 무료 체험(Start free trial)이나 결제 계정 연결 안내가 나오면 누르지 않고 닫습니다. 이 작업에는 필요 없습니다.
3. API 라이브러리에서 `YouTube Data API v3`와 `YouTube Analytics API`를 각각 찾아 사용(Enable)을 누릅니다.

## 2. 앱 정보와 게시

구글 인증 화면(Google Auth Platform)에서 합니다.

1. 앱 정보(Branding): 앱 이름, 지원 이메일을 넣습니다. 아래 칸도 채웁니다.

| 칸 | 값 |
| --- | --- |
| 홈페이지(Application home page) | `https://lancekim1004.github.io/sns-analytics/about.html` |
| 개인정보처리방침(Application privacy policy link) | `https://lancekim1004.github.io/sns-analytics/privacy.html` |
| 이용약관(Application terms of service link) | `https://lancekim1004.github.io/sns-analytics/terms.html` |
| 승인된 도메인(Authorized domains) | `lancekim1004.github.io`, `yjnauikzzpcarcvpxhmv.supabase.co` |

2. 사용자 유형(Audience)은 일반(External)으로 둡니다. 개인 모드(Personal)는 앱을 만든 계정만 허용할 수 있어서, 브랜드 계정 채널은 거절됩니다.
3. 데이터 액세스(Data Access) 화면에서 범위 추가 또는 삭제(Add or remove scopes)를 눌러 `youtube.readonly`와 `yt-analytics.readonly` 두 개만 체크하고 업데이트(Update), 저장(Save)을 누릅니다.
4. 앱 게시 버튼(Publish app)을 눌러 게시 상태를 프로덕션(In production)으로 바꿉니다. 테스트(Testing) 상태에서는 7일마다 허용이 풀립니다. 검수 신청은 하지 않습니다.

## 3. 연결용 클라이언트

1. 클라이언트(Clients) 화면에서 클라이언트 만들기(Create client)를 누릅니다.
2. 앱 종류는 웹 애플리케이션(Web application), 이름은 `sns-collector`로 합니다.
3. 자바스크립트 출처(Authorized JavaScript origins)는 비워 둡니다.
4. 돌아올 주소(Authorized redirect URIs)에 아래 주소를 그대로 넣습니다. 끝에 `/`를 붙이지 않습니다.

```
https://yjnauikzzpcarcvpxhmv.supabase.co/functions/v1/collect/youtube
```

5. 만들기(Create)를 누르면 클라이언트 ID와 클라이언트 비밀 값이 나옵니다. 비밀 값은 이 창에서만 전부 보입니다.

## 4. Supabase에 입력하기

https://supabase.com/dashboard/project/yjnauikzzpcarcvpxhmv/functions/secrets 에서 프로젝트 이름이 **sns-analytics**인지 확인하고 입력합니다.

| 이름 | 값 |
| --- | --- |
| `YOUTUBE_CLIENT_ID` | 클라이언트 ID |
| `YOUTUBE_CLIENT_SECRET` | 클라이언트 비밀 값 |
| `YOUTUBE_CHANNEL` | 수집할 채널 핸들(예: `@mychannel`) 또는 `UC`로 시작하는 채널 ID |

## 5. 연결하기

1. 아래 연결 주소를 엽니다.

```
https://yjnauikzzpcarcvpxhmv.supabase.co/functions/v1/collect/youtube
```

2. 채널을 관리하는 구글 계정으로 로그인하고, 채널을 고르는 화면이 나오면 수집할 채널을 고릅니다.
3. "확인되지 않은 앱" 경고가 나오면 내가 만든 앱이므로 넘어갑니다. 이용자가 100명 미만인 앱은 검수 없이 쓸 수 있습니다.
4. 유튜브 읽기 권한 체크 상자 두 개를 모두 켜고 허용합니다. 분석 권한을 끄고 허용해도 조회수 수집은 되지만, 평균 시청 시간과 들어온 길은 비어 있습니다.
5. "유튜브 연결 완료: 채널 이름"이 나오면 끝입니다. 다른 채널을 고르면 수집기가 저장하지 않고 이유를 보여 줍니다.

## 연결이 끊겼을 때

대시보드에 "유튜브 연결이 끊겼음"이 나오면 5단계 연결 주소를 다시 열면 됩니다. 권한을 새로 추가할 때도 같은 주소로 다시 허용합니다. 다시 허용하는 동안에도 수집은 쓰던 연결로 계속됩니다. 이럴 때 끊깁니다.

- 구글 계정의 연결된 앱 화면에서 권한을 지웠을 때
- 6개월 동안 한 번도 쓰지 않았을 때
- 구글 클라우드에서 클라이언트나 프로젝트를 지웠을 때

권한을 영영 끊을 생각이라면 유튜브 정책상 저장한 유튜브 기록을 30일 안에 지워야 합니다.
