/* =========================================================
   Net 모듈 — 오프라인 목 구현
   Supabase 연결 전까지 같은 인터페이스로 동작한다.
   - 계정, 기록, 랭킹, 리플레이: localStorage (이 브라우저에만 저장)
   - 멀티 방: BroadcastChannel (같은 브라우저의 탭끼리 통신)
   서버 구현으로 바꿀 때는 이 파일 대신 같은 함수를 가진 파일을 불러오면 되고, 게임 코드는 그대로 둔다.

   인터페이스
     init()                         → {id, nickname}
     me()                           → {id, nickname} | null   (동기)
     setNickname(name)              → {id, nickname}
     startRun(mode)                 → {runId, seed}           서버가 시드를 발급
     submitRun({runId, score, patterns, sec, clk, ticks, hpLeft, inputLog})
                                    → {rank, best}
     leaderboard({mode, scope, limit})  scope: 'all' | 'daily'
                                    → [{rank, userId, name, patterns, sec, score, runId}]
     myRank({mode, scope})          → 위와 같은 한 줄 | null
     getReplay(runId)               → 입력 기록
     onBoardChange(cb)              랭킹이 바뀌면 cb 호출
     joinRoom(code, {name})         → room
       room.id, room.code
       room.list()                  → [{id, name, joinedAt, me}]  입장 순서대로, 첫 번째가 방장
       room.on('peers', list => {}) 참가자 변화
       room.on('msg', (fromId, data) => {})
       room.send(data)              다른 참가자 모두에게
       room.leave()
   ========================================================= */
(() => {
  if (window.Net) return;      // net-supabase.js가 이미 활성화되어 있으면 사용하지 않음
  const LS = {
    get(k, d){ try{ const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; }catch(e){ return d; } },
    set(k, v){ try{ localStorage.setItem(k, JSON.stringify(v)); return true; }catch(e){ return false; } },
  };
  const K = {profile:'td_profile', runs:'td_runs', replays:'td_replays'};
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
  const wait = ms => new Promise(r => setTimeout(r, ms));     // 네트워크 지연 흉내
  const today = () => new Date().toDateString();
  let profile = null;

  function bestRows(mode, scope){
    const runs = Object.values(LS.get(K.runs, {})).filter(r => r.mode === mode && r.status === 'submitted' && (scope !== 'daily' || new Date(r.submittedAt).toDateString() === today()));
    const best = new Map();
    for(const r of runs){
      const b = best.get(r.userId);
      if(!b || r.score > b.score || (r.score === b.score && r.clk > b.clk)) best.set(r.userId, r);
    }
    return [...best.values()]
      .sort((a, b) => b.score - a.score || b.clk - a.clk || a.submittedAt - b.submittedAt)
      .map((r, i) => ({rank:i+1, userId:r.userId, name:r.name, patterns:r.patterns, sec:r.sec, score:r.score, runId:r.id}));
  }
  function prune(runs){
    const now = Date.now();
    for(const [id, r] of Object.entries(runs)) if(r.status === 'started' && now - r.startedAt > 86400000) delete runs[id];
    return runs;
  }
  function saveReplay(runId, log, mode){
    const all = LS.get(K.replays, {});
    all[runId] = Object.assign({}, log, {savedAt:Date.now()});
    // 용량 관리: 각 사용자의 최고 기록 리플레이 + 최근 30개만 남김
    const keep = new Set(bestRows(mode, 'all').map(r => r.runId));
    Object.entries(all).sort((a, b) => b[1].savedAt - a[1].savedAt).slice(0, 30).forEach(([id]) => keep.add(id));
    for(const id of Object.keys(all)) if(!keep.has(id)) delete all[id];
    if(!LS.set(K.replays, all)){ delete all[runId]; LS.set(K.replays, all); }
  }

  class MockRoom {
    constructor(code, name){
      this.code = code; this.id = uid(); this.name = name; this.joinedAt = Date.now();
      this.h = {peers:[], msg:[]}; this.peers = new Map();
      this.ch = new BroadcastChannel('td-room-' + code);
      this.ch.onmessage = e => this._recv(e.data);
      this._hello();
      this.timer = setInterval(() => { this._hello(); this._sweep(); }, 1000);
    }
    on(ev, fn){ this.h[ev].push(fn); return this; }
    _emit(ev, ...a){ for(const f of this.h[ev]) try{ f(...a); }catch(e){ console.error(e); } }
    _hello(){ this.ch.postMessage({k:'hello', id:this.id, name:this.name, joinedAt:this.joinedAt}); }
    _recv(m){
      if(!m || m.id === this.id) return;
      if(m.k === 'hello'){
        const isNew = !this.peers.has(m.id);
        this.peers.set(m.id, {id:m.id, name:m.name, joinedAt:m.joinedAt, seen:Date.now()});
        if(isNew){ this._hello(); this._emit('peers', this.list()); }
      } else if(m.k === 'bye'){
        if(this.peers.delete(m.id)) this._emit('peers', this.list());
      } else if(m.k === 'msg'){
        const p = this.peers.get(m.id); if(!p) return;
        p.seen = Date.now(); this._emit('msg', m.id, m.data);
      }
    }
    _sweep(){
      const now = Date.now(); let changed = false;
      for(const [id, p] of this.peers) if(now - p.seen > 4000){ this.peers.delete(id); changed = true; }   // 4초 동안 소식 없으면 이탈
      if(changed) this._emit('peers', this.list());
    }
    list(){
      return [{id:this.id, name:this.name, joinedAt:this.joinedAt, me:true}, ...[...this.peers.values()].map(p => ({id:p.id, name:p.name, joinedAt:p.joinedAt}))]
        .sort((a, b) => a.joinedAt - b.joinedAt || (a.id < b.id ? -1 : 1));
    }
    send(data){ this.ch.postMessage({k:'msg', id:this.id, data}); }
    leave(){ clearInterval(this.timer); try{ this.ch.postMessage({k:'bye', id:this.id}); this.ch.close(); }catch(e){} }
  }

  window.Net = {
    kind: 'mock',
    async init(){
      profile = LS.get(K.profile, null);
      if(!profile || !profile.id){ profile = {id:uid(), nickname:''}; LS.set(K.profile, profile); }
      return Object.assign({}, profile);
    },
    me(){ return profile ? Object.assign({}, profile) : null; },
    async setNickname(name){
      name = String(name || '').trim().slice(0, 12);
      if(name.length < 2) throw new Error('닉네임은 2자 이상이어야 합니다');
      profile.nickname = name; LS.set(K.profile, profile);
      return Object.assign({}, profile);
    },
    async startRun(mode){
      await wait(60);
      const runs = prune(LS.get(K.runs, {})), id = uid();
      const seed = (crypto.getRandomValues(new Uint32Array(1))[0] >>> 0) || 1;
      runs[id] = {id, mode, seed, status:'started', userId:profile.id, startedAt:Date.now()};
      LS.set(K.runs, runs);
      return {runId:id, seed};
    },
    async submitRun(d){
      await wait(120);
      const runs = LS.get(K.runs, {}), r = runs[d.runId];
      // 서버 쪽 1차 검증을 흉내: 발급한 세션인지, 중복 제출인지, 실제 경과 시간보다 오래 플레이했다고 주장하는지
      if(!r || r.userId !== profile.id) throw new Error('발급되지 않은 세션입니다');
      if(r.status !== 'started') throw new Error('이미 제출된 기록입니다');
      const elapsed = (Date.now() - r.startedAt)/1000;
      if(d.ticks/60 > elapsed + 3) throw new Error('경과 시간이 맞지 않습니다');
      if(!d.inputLog || d.inputLog.seed !== r.seed) throw new Error('시드가 맞지 않습니다');
      const prev = bestRows(r.mode, 'all').find(x => x.userId === profile.id);
      Object.assign(r, {status:'submitted', score:d.score, patterns:d.patterns, sec:d.sec, clk:d.clk, ticks:d.ticks, name:profile.nickname || '익명', submittedAt:Date.now()});
      LS.set(K.runs, runs);
      saveReplay(r.id, d.inputLog, r.mode);
      const me = bestRows(r.mode, 'all').find(x => x.userId === profile.id);
      return {rank: me ? me.rank : null, best: !prev || d.score > prev.score};
    },
    async leaderboard({mode = 'endless', scope = 'all', limit = 10} = {}){
      await wait(40);
      return bestRows(mode, scope).slice(0, limit);
    },
    async myRank({mode = 'endless', scope = 'all'} = {}){
      return bestRows(mode, scope).find(r => r.userId === (profile && profile.id)) || null;
    },
    async getReplay(runId){
      const all = LS.get(K.replays, {});
      if(!all[runId]) throw new Error('리플레이가 남아 있지 않습니다');
      return all[runId];
    },
    onBoardChange(cb){ window.addEventListener('storage', e => { if(e.key === K.runs) cb(); }); },
    async joinRoom(code, {name}){
      if(typeof BroadcastChannel === 'undefined') throw new Error('이 브라우저는 테스트용 멀티를 지원하지 않습니다');
      await wait(60);
      return new MockRoom(code, name);
    },
  };
})();
