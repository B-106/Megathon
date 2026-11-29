/* =========================================================
   Net 모듈 — Supabase 구현
   net-mock.js와 같은 인터페이스. net/config.js에 주소와 키가 있을 때만 활성화됨.
   - 계정: 익명 로그인 (브라우저마다 계정 하나, localStorage에 세션 유지)
   - 닉네임: profiles 테이블에 직접 upsert (RLS: 본인 행만)
   - 시드 발급·기록 제출: Edge Function 'run' (runs, replays는 브라우저가 직접 쓸 수 없음)
   - 랭킹: ranked() 함수 호출 / 리플레이: replays 테이블 조회
   - 랭킹 실시간 갱신: 'board' 비공개 채널 (기록 제출 시 DB 트리거가 알림)
   - 멀티 방: 'room:코드' 비공개 채널, 참가자는 Presence, 게임 메시지는 Broadcast
   ========================================================= */
(() => {
  const C = window.TD_CONFIG || {};
  if (!C.supabaseUrl || !C.supabaseKey) return;                 // 설정이 비어 있으면 net-mock.js가 대신 동작
  const SUPA_ESM = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
  let sb = null, profile = null, ready = null;

  if (/^sb_secret_/.test(C.supabaseKey)) {
    // 실수로 secret 키를 넣은 경우: 동작을 막고 화면에 알림
    const no = () => Promise.reject(new Error('설정 오류: config.js에 secret 키가 들어 있습니다. publishable 키로 바꿔 주세요'));
    window.Net = { kind:'supabase', init:no, me:() => null, setNickname:no, startRun:no, submitRun:no, leaderboard:no, myRank:no, getReplay:no, joinRoom:no };
    return;
  }

  // Edge Function 호출. 실패하면 함수가 돌려준 한국어 오류 메시지를 꺼내서 던짐
  async function callRun(body) {
    const { data, error } = await sb.functions.invoke('run', { body });
    if (error) {
      let msg = error.message;
      try { const j = await error.context.json(); if (j && j.error) msg = j.error; } catch (e) { /* 본문 없음 */ }
      throw new Error(msg);
    }
    if (data && data.error) throw new Error(data.error);
    return data;
  }
  const row = r => ({ rank:Number(r.rank), userId:r.user_id, name:r.name, patterns:r.patterns, sec:r.sec, score:r.score, runId:r.run_id });

  class SupaRoom {
    constructor(code, name) {
      this.code = code; this.name = name; this.joinedAt = Date.now();
      this.id = crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2);
      this.h = { peers:[], msg:[] }; this.peers = [];
      this.sendEvery = 12;     // 상태 전송 간격(틱): 초당 5회. 무료 요금제의 초당 메시지 한도를 고려함
    }
    on(ev, fn) { this.h[ev].push(fn); return this; }
    _emit(ev, ...a) { for (const f of this.h[ev]) try { f(...a); } catch (e) { console.error(e); } }
    async open() {
      await sb.realtime.setAuth();
      this.ch = sb.channel('room:' + this.code, { config: { private:true, broadcast:{ self:false }, presence:{ key:this.id } } });
      this.ch
        .on('presence', { event:'sync' }, () => this._sync())
        .on('broadcast', { event:'m' }, ({ payload }) => { if (payload && payload.f && payload.f !== this.id) this._emit('msg', payload.f, payload.d); });
      await new Promise((res, rej) => {
        let done = false;
        const fin = (fn, v) => { if (!done) { done = true; clearTimeout(to); fn(v); } };
        const to = setTimeout(() => fin(rej, new Error('방 접속 시간이 초과되었습니다')), 10000);
        this.ch.subscribe(async (status, err) => {
          if (status === 'SUBSCRIBED') {
            try { await this.ch.track({ name:this.name, joinedAt:this.joinedAt }); } catch (e) { /* 다음 sync에서 반영 */ }
            fin(res);
          } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
            fin(rej, new Error((err && err.message) || '방에 접속하지 못했습니다'));
          }
        });
      });
    }
    _sync() {
      const st = this.ch ? this.ch.presenceState() : {};
      this.peers = Object.entries(st).filter(([k]) => k !== this.id)
        .map(([k, m]) => ({ id:k, name:(m[0] && m[0].name) || '?', joinedAt:(m[0] && m[0].joinedAt) || 0 }));
      this._emit('peers', this.list());
    }
    list() {
      return [{ id:this.id, name:this.name, joinedAt:this.joinedAt, me:true }, ...this.peers]
        .sort((a, b) => a.joinedAt - b.joinedAt || (a.id < b.id ? -1 : 1));
    }
    send(d) { if (this.ch) this.ch.send({ type:'broadcast', event:'m', payload:{ f:this.id, d } }); }
    leave() {
      const ch = this.ch; this.ch = null;
      if (ch) { ch.untrack().catch(() => {}); sb.removeChannel(ch); }
    }
  }

  window.Net = {
    kind: 'supabase',
    init() {
      return ready || (ready = (async () => {
        const { createClient } = await import(SUPA_ESM);
        sb = createClient(C.supabaseUrl, C.supabaseKey, { auth: { persistSession:true, autoRefreshToken:true, storageKey:'td_auth' } });
        let { data: { session } } = await sb.auth.getSession();
        if (!session) {
          const { data, error } = await sb.auth.signInAnonymously();
          if (error) throw new Error('익명 로그인 실패: ' + error.message);
          session = data.session;
        }
        const uid = session.user.id;
        const { data: p } = await sb.from('profiles').select('nickname').eq('id', uid).maybeSingle();
        profile = { id:uid, nickname: p ? p.nickname : '' };
        return Object.assign({}, profile);
      })().catch(e => { ready = null; throw e; }));
    },
    me() { return profile ? Object.assign({}, profile) : null; },
    async setNickname(name) {
      await this.init();
      name = String(name || '').trim().slice(0, 12);
      if (name.length < 2) throw new Error('닉네임은 2자 이상이어야 합니다');
      const { error } = await sb.from('profiles').upsert({ id:profile.id, nickname:name });
      if (error) throw new Error('닉네임 저장 실패: ' + error.message);
      profile.nickname = name;
      return Object.assign({}, profile);
    },
    async startRun(mode) { await this.init(); return callRun({ action:'start', mode }); },
    async submitRun(d) { await this.init(); return callRun(Object.assign({ action:'submit' }, d)); },
    async leaderboard({ mode = 'endless', scope = 'all', limit = 10 } = {}) {
      await this.init();
      const { data, error } = await sb.rpc('ranked', { p_mode:mode, p_scope:scope }).order('rank').limit(limit);
      if (error) throw new Error(error.message);
      return (data || []).map(row);
    },
    async myRank({ mode = 'endless', scope = 'all' } = {}) {
      await this.init();
      const { data, error } = await sb.rpc('ranked', { p_mode:mode, p_scope:scope }).eq('user_id', profile.id).maybeSingle();
      if (error) throw new Error(error.message);
      return data ? row(data) : null;
    },
    async getReplay(runId) {
      await this.init();
      const { data, error } = await sb.from('replays').select('log').eq('run_id', runId).maybeSingle();
      if (error || !data) throw new Error('리플레이를 불러오지 못했습니다');
      return data.log;
    },
    onBoardChange(cb) {
      this.init().then(async () => {
        await sb.realtime.setAuth();
        let t = null;
        sb.channel('board', { config: { private:true } })
          .on('broadcast', { event:'submitted' }, () => { clearTimeout(t); t = setTimeout(cb, 400); })
          .subscribe();
      }).catch(() => {});
    },
    async joinRoom(code, { name }) {
      await this.init();
      const r = new SupaRoom(code, name);
      await r.open();
      return r;
    },
  };
})();
