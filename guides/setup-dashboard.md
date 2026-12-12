# 대시보드 로그인 준비와 핸드폰 설치

대시보드 주소: https://lancekim1004.github.io/sns-analytics/

## 1. 로그인 계정 만들기 (Supabase)

1. https://supabase.com/dashboard/project/yjnauikzzpcarcvpxhmv/auth/users 로 갑니다.
   화면 위쪽 프로젝트 이름이 **sns-analytics**인지 확인합니다.
2. **Add user** > **Create new user**를 누릅니다.
3. 이메일과 비밀번호를 넣고, **Auto Confirm User**가 보이면 체크한 뒤 만듭니다.
   비밀번호는 다른 서비스에서 쓰지 않는 것으로 정합니다.
4. **Create new user**가 없고 **Send invitation**만 있으면 진행하지 말고 알려 주세요.

## 2. 회원가입 막기

1. https://supabase.com/dashboard/project/yjnauikzzpcarcvpxhmv/auth/providers 로 갑니다
   (왼쪽 메뉴 **Authentication** > **Sign In / Providers**).
2. **Allow new users to sign up**을 끄고 **Save**를 누릅니다.
   이 설정을 끄면 이미 있는 계정만 로그인할 수 있습니다.

## 3. 소유자 등록

계정이 하나뿐인지 확인한 뒤 그 계정을 소유자로 등록합니다. 이메일을 알려 줄 필요는 없습니다.
등록 전에는 로그인해도 데이터가 보이지 않습니다.

## 4. 핸드폰 홈 화면에 추가

- 아이폰: Safari로 대시보드 주소를 열고 로그인 > 아래 공유 버튼 > **홈 화면에 추가**.
  홈 화면 앱은 Safari와 로그인이 따로라서, 홈 화면 아이콘으로 연 뒤 한 번 더 로그인합니다.
- 안드로이드: Chrome으로 주소를 열고 로그인 > 오른쪽 위 ⋮ > **홈 화면에 추가** 또는 **앱 설치**.

## 5. GitHub 이메일 비공개 설정

https://github.com/settings/emails 에서 다음 두 가지를 켭니다.

- **Keep my email addresses private**
- **Block command line pushes that expose my email**

이 저장소의 커밋은 이미 GitHub 비공개 주소로 기록됩니다. 이 설정은 GitHub 웹 화면에서 직접 수정할 때와 실수로 다른 주소로 올릴 때를 막아 줍니다.
