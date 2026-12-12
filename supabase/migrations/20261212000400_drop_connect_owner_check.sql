-- 인스타그램이 Unified Login(대시보드에서 발급한 토큰을 비밀 값에 직접 입력)으로 바뀌어
-- 브라우저 연결 절차와 그 소유자 확인 함수가 필요 없어졌다. 함수 하나만 지운다(데이터는 그대로).
drop function public.is_app_owner(uuid);
