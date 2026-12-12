# SNS 통합 분석 도구

유튜브, 인스타그램, 쓰레드의 조회수와 게시글 성과를 모아 핸드폰 한 화면에서 보는 개인용 도구입니다.

## 수집 시간

- 매일 06:00~06:10 (한국 시간): 올린 지 90일 안의 모든 게시글을 읽어 하루 기록을 씁니다. 유튜브 0분, 인스타그램 5분, 쓰레드 10분입니다.
- 나머지 매시간 같은 분: 팔로워 수와 올린 지 7일 안의 게시글만 읽어 시간 기록만 씁니다.
- 대시보드의 "지금 수집" 버튼: 매시간 수집과 같은 범위입니다. 로그인한 소유자만 누를 수 있고, 같은 플랫폼은 10분에 한 번까지만 실행됩니다(예약 수집 포함).
- 매시 20분: 알림 함수(`notify`)가 급상승·고장·만료·첫 기록을 확인해 웹 푸시를 보냅니다. 월요일 08:00에는 주간 요약을 보냅니다. 밤 11시부터 아침 8시까지는 고장·복구만 보내고, 나머지는 아침 8시 이후 첫 확인 때 묶어 보냅니다.
- 매일 05:30: 30일 지난 시간 기록과 14일 지난 예약 실행 기록(`cron.job_run_details`)을 지웁니다. 하루 기록은 지우지 않습니다.

## 구성

- 대시보드 주소: https://lancekim1004.github.io/sns-analytics/
- `docs/` 대시보드 화면. GitHub Pages가 이 폴더를 그대로 배포합니다.
- `supabase/migrations/` 데이터베이스 표, 보안 규칙, 예약 실행. 파일 이름 순서대로 적용합니다.
- `supabase/functions/collect/` 수집기. 플랫폼마다 파일이 하나씩 있습니다.
- `supabase/functions/notify/` 알림 함수. `rules.ts`가 알림 조건, `webpush.ts`가 웹 푸시 암호화와 서명(RFC 8291, 8292)입니다. `npx -y deno@latest test supabase/functions/notify/`로 시험합니다.
- `docs/sw.js` 푸시를 받아 알림으로 보여 주는 서비스 워커. 파일을 저장해 두지 않습니다.
- `supabase/checks/rls_check.sql` 보안 규칙 점검. SQL 편집기에서 실행하면 오류 창에 "RLS-CHECK PASS"가 나옵니다. 데이터는 남지 않습니다.
- `tests/` 대시보드 숫자 계산과 파일 버전 시험. `node --test tests/*.test.mjs`로 실행합니다.
- `scripts/stamp-version.mjs` 대시보드 파일 주소에 내용 기준 버전(`?v=…`)을 붙입니다. `docs/`를 고친 뒤 배포 전에 `node scripts/stamp-version.mjs`를 실행합니다. 잊으면 시험이 실패합니다.
- `supabase/functions/collect/instagram_test.ts` 인스타그램 수집기 시험. `npx -y deno@latest test --allow-env supabase/functions/collect/instagram_test.ts`로 실행합니다. 메타 응답을 흉내 내서 네트워크를 쓰지 않습니다.
- `guides/` 사람이 직접 하는 설정 안내.

## 작업 대상

Supabase 프로젝트 `sns-analytics` (ID `yjnauikzzpcarcvpxhmv`) 하나만 사용합니다. 같은 계정의 다른 프로젝트에는 아무것도 실행하지 않습니다.

## 표

| 표 | 내용 | 중복 방지 기준 |
| --- | --- | --- |
| `account_daily` | 날짜별 플랫폼 팔로워 수, 누적 조회수, 하루 조회수 | 플랫폼 + 날짜 |
| `posts` | 게시글 목록 (제목, 링크, 게시 시각, 형식) | 플랫폼 + 플랫폼의 게시글 ID |
| `post_daily` | 날짜별 게시글 조회수, 좋아요, 댓글, 공유. 인스타그램은 저장, 도달, 평균 시청 시간(밀리초)도 | 게시글 + 날짜 |
| `account_hourly` | 수집 시각별 팔로워 수와 누적 조회수. 30일 뒤 지움 | 플랫폼 + 수집 시각 |
| `post_hourly` | 수집 시각별 게시글 수치(`post_daily`와 같은 칸). 올린 지 7일 안의 글만, 30일 뒤 지움 | 게시글 + 수집 시각 |
| `post_first_day` (보기) | 게시 후 24시간에 가장 가까운 시간 기록의 조회수(앞뒤 1시간 안). 계산하지 않은 원래 값과 받은 시각 | 게시글 |
| `collection_runs` | 수집 실행 기록 (시각, 플랫폼, 종류: 매일·매시간·지금 수집, 결과, 오류) | 실행마다 한 줄 |
| `token_status` | 자동 갱신하는 토큰(인스타그램, 쓰레드)의 만료 시각과 허용된 권한 (토큰 값은 없음) | 플랫폼 |
| `push_subscriptions` | 알림 받을 기기의 웹 푸시 구독. 대시보드는 읽을 수 없음. 푸시 서비스가 구독이 없어졌다고 답하면 그 줄을 지움 | 푸시 주소 |
| `notifications` | 보낸 알림 기록(같은 알림을 두 번 보내지 않으려고). 대시보드는 읽을 수 없음 | 알림 이름 |

빈 값(null)은 "플랫폼이 이 수치를 주지 않음"이라는 뜻이고 0과 다릅니다.

## 보안

- 로그인하지 않은 요청은 어떤 표도 읽지 못합니다.
- 로그인한 사용자도 `private.app_owner`에 등록된 소유자만 읽을 수 있습니다.
- 대시보드에는 쓰기 권한이 없습니다. 쓰기는 수집기만 합니다.
- API 키와 토큰은 Supabase 비밀 저장 공간에만 둡니다. 이 저장소에는 넣지 않습니다.
- 인스타그램은 Facebook 로그인 방식(페이스북 페이지 연결 필요)입니다. 그래프 API 탐색기에서 받은 토큰을 Supabase 비밀 값 `INSTAGRAM_TOKEN`에 한 번 넣으면, 수집기가 60일짜리로 바꿔 Vault에 두고 만료 전에 갱신합니다. 앱 ID·시크릿은 `INSTAGRAM_APP_ID`, `INSTAGRAM_APP_SECRET`입니다. 수집기는 매번 토큰 권한을 확인하고, 읽기 권한 네 개 외의 권한이 있으면 쓰지 않습니다. 폐기·재발급 방법은 `guides/setup-instagram.md`에 있습니다.
- 쓰레드는 쓰레드 전용 메타 앱(앱 ID·시크릿 `THREADS_APP_ID`, `THREADS_APP_SECRET`)을 씁니다. 연결 주소 `…/functions/v1/collect/threads`를 열어 "허용"을 누르면 수집기가 코드를 60일짜리 토큰으로 바꿔 Vault에 두고, 만료 전에 갱신합니다. 권한은 `threads_basic`, `threads_manage_insights` 두 개만 허용합니다. 쓰레드의 계정 단위 조회수는 프로필 조회수라서 저장하지 않고, 하루 조회수는 게시글 조회수 증가분으로 계산합니다. 설정 순서는 `guides/setup-threads.md`에 있습니다.
