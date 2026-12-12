# 인스타그램 연결하기

토큰은 사람이 복사할 일이 없습니다. 마지막 단계에서 대시보드의 연결하기를 누르고 인스타그램에 로그인하면, 수집기가 토큰을 받아 Supabase 비밀 저장소(Vault)에 바로 넣습니다.
앱 ID와 앱 시크릿도 채팅에 붙여 넣지 말고 Supabase 화면에 직접 입력하세요.

요청하는 권한은 읽기용 두 개뿐입니다.

- `instagram_business_basic`: 프로필, 팔로워 수, 게시글 목록
- `instagram_business_manage_insights`: 조회수 같은 통계

게시, 댓글 관리, 메시지 권한은 요청하지 않습니다. 이 밖의 권한이 함께 허용되면 수집기가 토큰을 저장하지 않고 거절합니다.

## 1. 인스타그램을 프로페셔널 계정으로 (이미 그렇다면 건너뜀)

1. 인스타그램 앱 > 프로필 > 오른쪽 위 ☰ > **계정 유형 및 도구** > **프로페셔널 계정으로 전환**.
2. **크리에이터**나 **비즈니스** 중 하나를 고릅니다. 둘 다 됩니다.
3. 계정은 **공개**여야 합니다. ☰ > **계정 공개 범위**에서 **비공개 계정**이 꺼져 있는지 확인합니다.

페이스북 페이지는 연결하지 않아도 됩니다.

## 2. 메타 개발자 앱 만들기

1. https://developers.facebook.com/apps 에 접속해 로그인합니다. 처음이면 개발자 등록(이름, 휴대폰 인증) 화면이 나옵니다. 그대로 진행합니다.
2. **앱 만들기**(Create app)를 누릅니다.
3. 앱 이름에 `sns-analytics`처럼 알아보기 쉬운 이름을 넣습니다.
4. 사용 사례(Use case)에서 **기타**(Other)를 고릅니다.
5. 앱 유형에서 **비즈니스**(Business)를 고릅니다.
6. 비즈니스 포트폴리오를 연결하라고 하면 "지금은 연결 안 함"을 고릅니다. 앱을 공개(라이브)하지 않고 **개발 모드**로만 쓰기 때문에 비즈니스 인증이나 앱 검수는 필요 없습니다.
7. 앱 대시보드에서 **Instagram** 상품의 **설정**(Set up)을 누릅니다. 그러면 **API setup with Instagram login** 화면이 생깁니다.

결제 수단을 등록하라는 화면이 나오면 거기서 멈추고 알려 주세요. 이 작업에는 결제가 필요 없습니다.

## 3. 로그인 돌아올 주소 등록

1. 왼쪽 메뉴 **Instagram** > **API setup with Instagram login**으로 갑니다.
2. **3. Set up Instagram business login** > **Business login settings**를 엽니다.
3. **OAuth redirect URIs**에 아래 주소를 그대로 넣고 저장합니다.

   ```
   https://yjnauikzzpcarcvpxhmv.supabase.co/functions/v1/collect/instagram/connect
   ```

   주소 끝에 `/`가 자동으로 붙으면 지우고 저장합니다. 글자 하나라도 다르면 연결할 때 오류가 납니다.

**2. Generate access tokens** 단계의 **Add account** 버튼은 누르지 마세요. 이 버튼은 게시, 댓글, 메시지 권한까지 함께 허용합니다.

## 4. 앱 ID와 앱 시크릿을 Supabase에 넣기

1. 같은 **Business login settings** 화면(또는 API setup 화면 위쪽)에서 **Instagram App ID**와 **Instagram App Secret**을 찾습니다. 시크릿은 **표시**(Show)를 눌러야 보입니다.
   **Instagram** 이름이 붙은 값을 써야 합니다. 앱 설정 > 기본 설정의 "앱 ID/앱 시크릿 코드"(페이스북용)와 다릅니다.
2. https://supabase.com/dashboard/project/yjnauikzzpcarcvpxhmv/functions/secrets 로 갑니다. 위쪽 프로젝트 이름이 **sns-analytics**인지 확인합니다.
3. 아래 두 개를 추가하고 저장합니다.

   | Name | Value |
   |---|---|
   | `INSTAGRAM_APP_ID` | Instagram App ID |
   | `INSTAGRAM_APP_SECRET` | Instagram App Secret |

## 5. 연결하기

1. 인스타그램 계정에 로그인할 수 있는 핸드폰에서 대시보드(https://lancekim1004.github.io/sns-analytics/)를 열고 로그인합니다.
2. 홈 화면 플랫폼별 목록의 인스타그램 줄에 있는 **연결하기**를 누릅니다. 연결은 대시보드에 로그인한 소유자만 시작할 수 있습니다.
3. 인스타그램 로그인 화면이 나오면 수집할 계정으로 로그인하고, 권한 두 개를 허용합니다.
4. "인스타그램 연결 완료"라는 글자가 나오면 끝입니다. 이 창은 닫고 대시보드로 돌아가면 됩니다.

**"Insufficient developer role"**처럼 권한이 없다는 오류가 나오면 아래를 하고 5번을 다시 합니다.

1. 메타 앱 대시보드 > **앱 역할**(App roles) > **역할**(Roles)에서 **Instagram 테스터**(Instagram Tester)를 추가하고 인스타그램 사용자 이름을 넣습니다.
2. 인스타그램 앱 > ☰ > **웹사이트 권한**(또는 **앱 및 웹사이트**) > **테스터 초대**에서 초대를 수락합니다.

## 그다음

- 연결이 끝나면 수집기가 매일 오전 6시 5분에 인스타그램을 수집합니다.
- 토큰은 60일짜리이고, 수집기가 약 열흘마다 자동으로 새 토큰으로 바꿉니다.
- 자동 갱신이 계속 실패해 만료가 7일 안으로 다가오면 대시보드에 경고와 **다시 연결하기** 링크가 나옵니다.
