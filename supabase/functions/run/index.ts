// =========================================================
// CHALK DODGE — Edge Function "run"
// 브라우저가 직접 쓸 수 없는 runs, replays 테이블에 기록을 만드는 유일한 통로.
//   POST {action:'start', mode}          → {runId, seed}       시드 발급
//   POST {action:'submit', runId, ...}   → {rank, best}        기록 제출 + 1차 검증
// 배포 시 'Verify JWT'는 끄고, 사용자 확인은 아래 코드에서 직접 함
// (publishable 키 체계에서는 플랫폼의 자동 JWT 검증을 끄고 함수 안에서 확인하도록 안내되어 있음)
// =========================================================
import { createClient } from 'npm:@supabase/supabase-js@2';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

// secret 키: 새 키 체계(SUPABASE_SECRET_KEYS의 default)를 우선 사용하고, 없으면 기존 service_role 키
function secretKey() {
  try { const k = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') ?? '{}'); if (k.default) return k.default; } catch (_) { /* 무시 */ }
  return Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
}
const admin = createClient(Deno.env.get('SUPABASE_URL') ?? '', secretKey(), { auth: { persistSession: false, autoRefreshToken: false } });

const MODES = ['endless'];
const START_LIMIT_PER_MIN = 15;      // 사용자당 1분에 시드 발급 횟수 제한
const MAX_LOG_BYTES = 300_000;       // 입력 기록 최대 크기

/* ---------- 제출 검증 (순수 함수: DB 없이 테스트 가능) ----------
   run: DB의 started 기록 / b: 제출 내용 / nowMs: 현재 시각
   통과하면 null, 아니면 거부 사유 문자열 */
export function checkSubmission(run, b, nowMs) {
  const int = (v) => Number.isInteger(v) && v >= 0;
  if (!['patterns', 'sec', 'clk', 'ticks', 'score', 'hpLeft'].every((k) => int(b[k]))) return '숫자 형식이 올바르지 않습니다';
  // 점수 공식: 버틴 패턴 수 × 1000 + 버틴 초(최대 999)
  if (b.sec !== Math.floor(b.clk / 1000)) return '버틴 시간이 맞지 않습니다';
  if (b.score !== b.patterns * 1000 + Math.min(999, b.sec)) return '점수 계산이 맞지 않습니다';
  // 실제 경과 시간보다 오래 플레이했다고 주장할 수 없음 (틱은 1/60초, 여유 3초)
  const elapsed = (nowMs - new Date(run.started_at).getTime()) / 1000;
  if (b.ticks / 60 > elapsed + 3) return '경과 시간이 맞지 않습니다';
  // 게임 시계는 실제 틱보다 최대 1.9배 빠르게 흐름 (여유를 두고 2배)
  if (b.clk > (b.ticks * 1000 / 60) * 2) return '게임 시간이 맞지 않습니다';
  // 패턴 하나는 게임 시간으로 보통 3.5~4.5초 걸림. 하한을 넉넉하게 2.5초로 잡음
  // (재시뮬레이션이 없으므로 이 범위 안에서 공식에 맞춘 조작까지는 구분하지 못함)
  if (b.patterns * 2.5 > b.sec + 5) return '패턴 수가 비정상적입니다';
  if (b.hpLeft > 30) return '체력 값이 비정상적입니다';
  // 입력 기록: 같은 시드, 형식, 그리고 기록된 틱 수의 합 = ticks + 1 (게임오버가 난 틱까지 포함)
  const log = b.inputLog;
  if (!log || typeof log !== 'object' || !Array.isArray(log.runs) || !Array.isArray(log.ev)) return '입력 기록 형식이 올바르지 않습니다';
  if (Number(log.seed) !== Number(run.seed)) return '시드가 맞지 않습니다';
  let sum = 0;
  for (const r of log.runs) {
    if (!Array.isArray(r) || (r.length !== 2 && r.length !== 4) || !int(r[0]) || r[0] === 0 || !int(r[1]) || r[1] > 15) return '입력 기록 형식이 올바르지 않습니다';
    sum += r[0];
  }
  if (sum !== b.ticks + 1) return '입력 기록 길이가 맞지 않습니다';
  for (const e of log.ev) if (!Array.isArray(e) || !int(e[0]) || !int(e[1]) || e[0] > b.ticks) return '입력 기록 형식이 올바르지 않습니다';
  if (log.score !== b.score || log.ticks !== b.ticks || log.clk !== b.clk || log.patterns !== b.patterns) return '입력 기록과 결과가 다릅니다';
  if (JSON.stringify(log).length > MAX_LOG_BYTES) return '입력 기록이 너무 큽니다';
  return null;
}

async function start(uid, body) {
  const mode = MODES.includes(body.mode) ? body.mode : 'endless';
  const { data: prof } = await admin.from('profiles').select('nickname').eq('id', uid).maybeSingle();
  if (!prof) return json({ error: '닉네임을 먼저 정해 주세요' }, 400);
  const since = new Date(Date.now() - 60_000).toISOString();
  const { count } = await admin.from('runs').select('id', { count: 'exact', head: true }).eq('user_id', uid).gte('started_at', since);
  if ((count ?? 0) >= START_LIMIT_PER_MIN) return json({ error: '요청이 너무 잦습니다. 잠시 후 다시 시도해 주세요' }, 429);
  // 하루 넘게 제출되지 않은 세션 정리
  await admin.from('runs').delete().eq('user_id', uid).eq('status', 'started').lt('started_at', new Date(Date.now() - 86_400_000).toISOString());
  const seed = crypto.getRandomValues(new Uint32Array(1))[0] || 1;
  const { data, error } = await admin.from('runs').insert({ user_id: uid, mode, seed }).select('id, seed').single();
  if (error) return json({ error: '기록을 만들지 못했습니다' }, 500);
  return json({ runId: data.id, seed: Number(data.seed) });
}

async function submit(uid, b) {
  if (typeof b.runId !== 'string') return json({ error: '잘못된 요청입니다' }, 400);
  const { data: run } = await admin.from('runs').select('*').eq('id', b.runId).eq('user_id', uid).maybeSingle();
  if (!run) return json({ error: '발급되지 않은 세션입니다' }, 404);
  if (run.status !== 'started') return json({ error: '이미 제출된 기록입니다' }, 409);

  const reason = checkSubmission(run, b, Date.now());
  if (reason) {
    await admin.from('runs').update({ status: 'rejected', reject_reason: reason, submitted_at: new Date().toISOString() }).eq('id', run.id);
    return json({ error: '기록이 거부되었습니다: ' + reason }, 422);
  }

  const { data: prev } = await admin.rpc('ranked', { p_mode: run.mode, p_scope: 'all' }).eq('user_id', uid).maybeSingle();
  const { error: e1 } = await admin.from('replays').insert({ run_id: run.id, log: b.inputLog });
  if (e1) return json({ error: '리플레이를 저장하지 못했습니다' }, 500);
  const { error: e2 } = await admin.from('runs').update({
    status: 'submitted', score: b.score, patterns: b.patterns, sec: b.sec, clk: b.clk, ticks: b.ticks,
    hp_left: b.hpLeft, submitted_at: new Date().toISOString(),
  }).eq('id', run.id).eq('status', 'started');
  if (e2) return json({ error: '기록을 저장하지 못했습니다' }, 500);

  const { data: now } = await admin.rpc('ranked', { p_mode: run.mode, p_scope: 'all' }).eq('user_id', uid).maybeSingle();
  return json({ rank: now ? Number(now.rank) : null, best: !prev || b.score > prev.score });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'POST만 허용됩니다' }, 405);
  // 사용자 확인: 브라우저가 보낸 로그인 토큰을 Auth 서버에 직접 물어봄
  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
  const { data: auth, error: authErr } = await admin.auth.getUser(token);
  if (authErr || !auth?.user) return json({ error: '로그인이 필요합니다' }, 401);
  let body;
  try { body = await req.json(); } catch (_) { return json({ error: '잘못된 요청입니다' }, 400); }
  try {
    if (body.action === 'start') return await start(auth.user.id, body);
    if (body.action === 'submit') return await submit(auth.user.id, body);
    return json({ error: '알 수 없는 요청입니다' }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: '서버 오류' }, 500);
  }
});
