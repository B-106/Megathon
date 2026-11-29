/* =========================================================
   Supabase 연결 설정
   - 두 값을 비워 두면 오프라인 테스트 모드(net-mock.js)로 동작합니다.
   - 채우면 Supabase 서버 모드(net-supabase.js)로 동작합니다.

   supabaseUrl: Project URL           예) https://abcdefghijkl.supabase.co
   supabaseKey: Publishable key       예) sb_publishable_xxxxxxxx

   ※ secret 키(sb_secret_...)는 절대 넣지 마세요. 이 파일은 누구나 볼 수 있습니다.
     publishable 키는 공개되어도 괜찮도록 설계된 키이고, 실제 보호는 DB의 RLS 정책이 담당합니다.
   ========================================================= */
window.TD_CONFIG = {
  supabaseUrl: 'https://qnnppuprwycpfeaeqhke.supabase.co',
  supabaseKey: 'sb_publishable_0O-cDtLo4Q-A9GOj4CptJw_tWWHs43p',
};