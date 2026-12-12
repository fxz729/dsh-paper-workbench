const sleepDefault = (ms) => new Promise(r => setTimeout(r, ms));

function summary(value) {
  const s = value instanceof Error ? value.message : String(value ?? '');
  return s.replace(/https?:\/\/\S+/gi, '[url]').replace(/authorization|api[-_]?key|token|secret/gi, '[redacted]').slice(0, 240);
}
function error(code, message, extra = {}) { const e = new Error(message); e.code = code; Object.assign(e, extra); return e; }
function retryAfter(value, now, cap) {
  if (!value) return 0;
  const n = Number(value);
  if (Number.isFinite(n) && n >= 0) return Math.min(cap, n * 1000);
  const d = Date.parse(value);
  return Number.isFinite(d) ? Math.min(cap, Math.max(0, d - now)) : 0;
}

export class TranslationRouter {
  constructor(options = {}) {
    this.getProviders = options.getProviders || (() => options.providers || []);
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.clock = options.clock || (() => Date.now());
    this.sleep = options.sleep || sleepDefault;
    this.onHealthChange = options.onHealthChange || (() => {});
    this.onAttempt = options.onAttempt || options.telemetry || (() => {});
    this.timeoutMs = options.timeoutMs ?? 30000;
    this.maxRetryAfterMs = options.maxRetryAfterMs ?? 120000;
    this.backoffBaseMs = options.backoffBaseMs ?? 500;
    this.backoffMaxMs = options.backoffMaxMs ?? 30000;
    this.maxAttempts = options.maxAttempts ?? 8;
    this.states = new Map();
  }
  state(p) { if (!this.states.has(p.id)) this.states.set(p.id, {active: 0, waiters: [], health: 'ok', cooldownUntil: 0, failures: 0}); return this.states.get(p.id); }
  resetHealth(id) {
    const state = this.states.get(id);
    if (state) {
      state.health = 'ok';
      state.cooldownUntil = 0;
      state.failures = 0;
    }
  }
  async acquire(p, signal) {
    const s = this.state(p), limit = Math.max(1, p.concurrency || 1);
    if (signal?.aborted) throw error('aborted', 'Request aborted');
    if (s.active < limit) { s.active++; return () => { s.active--; this.drain(s, limit); }; }
    return new Promise((resolve, reject) => {
      const w = {resolve, reject, signal};
      const cleanup = () => signal?.removeEventListener('abort', onAbort);
      const onAbort = () => { w.cancelled = true; const i=s.waiters.indexOf(w); if (i >= 0) s.waiters.splice(i, 1); cleanup(); reject(error('aborted', 'Request aborted')); };
      w.cleanup = cleanup;
      signal?.addEventListener('abort', onAbort, {once:true}); s.waiters.push(w);
    });
  }
  drain(s, limit) { while (s.active < limit && s.waiters.length) { const w=s.waiters.shift(); if (w.cancelled || w.signal?.aborted) { w.cleanup?.(); continue; } w.cleanup?.(); s.active++; w.resolve(() => { s.active--; this.drain(s, limit); }); } }
  providers() { return [...this.getProviders()].filter(p => p && p.enabled !== false).sort((a,b)=>(a.priority??0)-(b.priority??0)); }
  async request({body, signal, kind} = {}) {
    const ps = this.providers(), attempted = new Set(), failures = [];
    if (!ps.length) throw error('all-providers-unavailable', 'No enabled translation providers');
    for (let attempt=0; attempt<this.maxAttempts; attempt++) {
      let now=this.clock();
      let p=ps.find(x=>!attempted.has(x.id) && this.state(x).health !== 'config-error' && this.state(x).cooldownUntil <= now && this.state(x).active < Math.max(1,x.concurrency||1));
      if (!p && attempted.size) { attempted.clear(); p=ps.find(x=>this.state(x).health !== 'config-error' && this.state(x).cooldownUntil <= now && this.state(x).active < Math.max(1,x.concurrency||1)); }
      if (!p) {
        const waiting=ps.filter(x=>this.state(x).health !== 'config-error' && this.state(x).cooldownUntil > now);
        if (!waiting.length) break;
        const wait=Math.min(this.maxRetryAfterMs, Math.max(1, Math.min(...waiting.map(x=>this.state(x).cooldownUntil-now))));
        await this.sleep(wait); continue;
      }
      attempted.add(p.id); const started=this.clock(); let release;
      try {
        release=await this.acquire(p, signal); const controller=new AbortController(); const timer=setTimeout(()=>controller.abort(), this.timeoutMs); const abort=()=>controller.abort(); signal?.addEventListener('abort',abort,{once:true});
        const base=String(p.baseUrl||p.url||'').replace(/\/+$/,''); const url=base + (p.path || '/chat/completions'); const payload={...(body||{}),model:p.model};
        let res; try { res=await this.fetchImpl(url,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${p.apiKey}`},body:JSON.stringify(payload),signal:controller.signal}); } catch (e) { if (e?.name==='AbortError' && signal?.aborted) throw error('aborted','Request aborted'); this.cooldown(p, this.backoff(attempt)); throw e; } finally { clearTimeout(timer); signal?.removeEventListener('abort',abort); }
        const duration=this.clock()-started, status=res.status; this.onAttempt({providerId:p.id,status,duration,category: status>=200&&status<300?'success':'http'});
        if (status>=200&&status<300) return await res.json();
        if (status===401||status===403) { this.state(p).health='config-error'; this.onHealthChange(p.id,'config-error',summary(`HTTP ${status}`)); failures.push(error('config-error',`Provider ${p.id} configuration error`)); continue; }
        if (status===429) { this.cooldown(p,retryAfter(res.headers.get('retry-after'),this.clock(),this.maxRetryAfterMs)||this.backoff(attempt)); continue; }
        if (status===400) throw error('upstream-invalid-request',`Provider ${p.id} rejected request`);
        if (status===408||status===425||status>=500) { this.cooldown(p,this.backoff(attempt)); continue; }
        throw error('upstream-unavailable',`Provider ${p.id} returned HTTP ${status}`);
      } catch(e) { if (e.code==='aborted') throw e; failures.push(e); if (e.code==='upstream-invalid-request') throw e; this.cooldown(p,this.backoff(attempt)); }
      finally { release?.(); }
    }
    throw error('all-providers-unavailable','All translation providers are unavailable',{failures:failures.map(e=>summary(e))});
  }
  backoff(i) { return Math.min(this.backoffMaxMs, this.backoffBaseMs * (2 ** Math.min(i, 10))); }
  cooldown(p, ms) { const s=this.state(p); s.cooldownUntil=this.clock()+Math.max(1,ms); }
}

export default TranslationRouter;
