# 쓰레드 연결하기

쓰레드 통계는 쓰레드 전용 메타 앱으로 읽습니다. 메타 공식 문서 기준(2026-12)으로 페이스북 페이지, 비즈니스 포트폴리오, 앱 검수는 필요 없습니다.

- **권한은 읽기용 두 개만 씁니다.**
  - `threads_basic`: 프로필과 게시글 목록 (쓰레드 앱에 항상 들어가는 기본 권한)
  - `threads_manage_insights`: 조회수, 좋아요 같은 통계
- **수집기가 매번 토큰 권한을 확인합니다.** 이 밖의 권한(게시, 삭제, 답글 관리 등)이 있으면 그 토큰으로는 아무것도 하지 않고 실패로 알립니다.
- **토큰은 사장님 화면에 나오지 않습니다.** 연결 주소를 열어 "허용"을 누르면 수집기가 직접 받아 서버 금고(Vault)에 넣습니다.
- **토큰은 60일짜리이고, 수집기가 만료 전에 스스로 갱신합니다.** 갱신이 안 되면 만료 7일 전부터 대시보드에 경고가 뜹니다. 그때는 6번 연결 주소를 다시 열면 됩니다.
  - 쓰레드 프로필이 비공개이면 메타 규칙상 90일마다 다시 허용해야 합니다. 공개 프로필이면 갱신만으로 계속 씁니다.
- **앱 시크릿은 Supabase 화면에만 직접 입력하세요.** 채팅, 메모장, 사진에 남기지 마세요.
- **비용은 없습니다.** 결제 수단 등록이나 광고 화면이 나오면 거기서 멈추고 알려 주세요.

화면 이름이 아래와 다르거나 선택지가 없으면 진행하지 말고 그 화면에서 알려 주세요.

## 1. 쓰레드 전용 메타 앱 만들기 (컴퓨터 브라우저)

인스타그램용 앱(sns-analytics)과 섞지 않고 새 앱을 만듭니다. 메타 앱의 사용 사례는 한 번 넣으면 뺄 수 없어서, 나눠 두는 편이 깔끔합니다.

1. https://developers.facebook.com/apps 를 엽니다.
2. **앱 만들기**(Create App)를 누릅니다.
3. 앱 이름에 `sns-threads`를 넣고, 연락처 이메일은 그대로 둔 채 **다음**을 누릅니다.
4. 사용 사례 목록에서 **Threads API 액세스**(Access the Threads API) 하나만 고르고 **다음**을 누릅니다.
5. 비즈니스 포트폴리오를 묻는 화면에서 **아직 비즈니스 포트폴리오를 연결하지 않겠습니다**(I don't want to connect a business portfolio yet)를 고르고 **다음**을 누릅니다.
6. 마지막 화면에서 **앱 만들기**를 누릅니다. 페이스북 비밀번호를 다시 물으면 입력합니다.

## 2. 통계 권한 하나 추가

1. 앱 대시보드 왼쪽 메뉴에서 **사용 사례**(Use cases)를 누릅니다.
2. **Threads API 액세스** 줄의 **맞춤 설정**(Customize)을 누릅니다.
3. 권한 목록에서 `threads_manage_insights` 오른쪽의 **추가**(Add)를 누릅니다.
   - `threads_basic`은 이미 들어 있습니다.
   - 다른 권한은 추가하지 않습니다.

## 3. 연결 주소 등록

1. 같은 화면 왼쪽 메뉴에서 **설정**(Settings)을 누릅니다.
2. 아래 세 칸에 **모두 같은 주소**를 넣습니다.
   - 유효한 OAuth 리디렉션 URI (Valid OAuth redirect URIs)
   - 앱 삭제 콜백 URL (Deauthorize callback URL)
   - 데이터 삭제 요청 URL (Data Deletion Requests URL)

   ```
   https://yjnauikzzpcarcvpxhmv.supabase.co/functions/v1/collect/threads
   ```
3. **저장**(Save)을 누릅니다.
4. 저장 후 첫 칸의 주소 끝에 `/`가 붙었는지 봅니다. 붙었으면 알려 주세요.

## 4. 내 쓰레드 계정을 테스터로 등록하고 수락

개발 모드 앱은 테스터로 등록한 계정만 연결할 수 있습니다. 앱 검수 없이 나만 쓰는 방식입니다.

1. 같은 설정 화면의 **Threads 테스트 사용자 추가 또는 삭제**(Add or Remove Threads Test Users)를 누릅니다. **앱 역할 > 역할** 화면으로 바뀝니다.
2. **사람 추가**(Add People)를 누르고 **Threads 테스터**(Threads Tester)를 고릅니다.
3. 수집할 쓰레드 계정의 사용자 이름을 넣고 **추가**를 누릅니다.
4. 컴퓨터 브라우저에서 https://www.threads.com/settings/account 를 엽니다. 그 쓰레드 계정으로 로그인되어 있어야 합니다.
5. **웹사이트 권한**(Website permissions) > **초대**(Invites)에서 `sns-threads`의 **수락**(Accept)을 누릅니다.

## 5. 쓰레드 앱 ID와 시크릿을 Supabase에 넣기

쓰레드 앱에는 ID와 시크릿이 두 벌 있습니다. **"Threads" 가 붙은 값**을 써야 합니다.

1. 메타 앱 대시보드에서 **사용 사례 > Threads API 액세스 > 맞춤 설정 > 설정**을 엽니다.
   - **Threads 앱 ID**(Threads app ID)
   - **Threads 앱 시크릿**(Threads app secret): **보기**를 눌러야 보입니다.
2. https://supabase.com/dashboard/project/yjnauikzzpcarcvpxhmv/functions/secrets 를 엽니다.
3. 아래 두 값을 하나씩 추가하고 저장합니다.

   | 이름 (Key) | 값 (Value) |
   |---|---|
   | `THREADS_APP_ID` | Threads 앱 ID |
   | `THREADS_APP_SECRET` | Threads 앱 시크릿 |

## 6. 연결 주소 열고 "허용"

1. 아래 주소를 엽니다.

   ```
   https://yjnauikzzpcarcvpxhmv.supabase.co/functions/v1/collect/threads
   ```
2. 쓰레드 권한 창이 뜨면 요청 권한이 프로필·통계 읽기뿐인지 보고 **허용**을 누릅니다.
3. `쓰레드 연결 완료: @사용자이름` 이라는 글이 나오면 끝입니다. 창을 닫아도 됩니다.

그다음부터 매시간 10분에 자동으로 수집합니다. 아침 6시 10분에는 90일 안의 모든 글을 수집합니다.

## 7. 연결을 끊거나 다시 연결할 때

- **끊기:** https://www.threads.com/settings/account > **웹사이트 권한** > **활성**에서 `sns-threads`를 **삭제**합니다. 그 뒤 수집은 실패로 기록됩니다.
- **시크릿이 새어 나간 것 같을 때:** 메타 앱 **설정**에서 Threads 앱 시크릿을 **재설정**하고, Supabase의 `THREADS_APP_SECRET`을 새 값으로 바꾼 뒤 6번을 다시 합니다.
- **다시 연결:** 6번 주소를 다시 열면 새 토큰으로 바뀝니다.
