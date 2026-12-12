-- 쓰레드 예약 실행. 매일 06:10 KST (cron 은 GMT 기준). 인스타그램과 5분 간격을 둔다.
-- 토큰은 연결 주소(GET /functions/v1/collect/threads)가 Vault 의 token_threads 에 넣는다.
select cron.schedule('collect-threads', '10 21 * * *', $$select private.invoke_collector('threads')$$);
