import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';

// Vagas de medição de banda. Download/upload competem pelo mesmo link do
// servidor: se 30 pessoas medirem ao mesmo tempo, cada uma vê 1/30 da banda
// e o número dela fica errado (menor do que a conexão dela entrega). Por isso
// só N testes de banda rodam juntos; os demais esperam numa fila — com a
// posição mostrada na tela — em vez de receberem um resultado falso.
//
// O upload é medido AQUI, no lado que recebe os bytes (como fazem Ookla e
// afins): o progresso do XHR no navegador conta o que foi entregue ao sistema
// operacional do cliente, não o que chegou de fato — superestima no começo.

const BUCKET_MS = 50;
const now = () => performance.now();

class Session {
    constructor(token, owner, ttlMs, { ip = null, connId = null } = {}) {
        this.token = token;
        this.owner = owner;
        this.ip = ip;
        this.connId = connId;
        this.grantedAt = Date.now();
        this.expiresAt = Date.now() + ttlMs;
        this.ul = null;
        this.ulGen = 0;
        this.ulRecordedGen = -1;
        this.ulVia = 'fetch';
        this.dlBytes = 0;
        this.downloads = new Set(); // respostas de download ainda abertas
        this.uploads = new Set();   // pedidos de upload ainda abertos
    }

    /**
     * Derruba os downloads que sobraram quando o download termina ou o upload começa.
     * O navegador (sobretudo o WebKit do iPhone/iPad) nem sempre fecha a conexão ao
     * abortar a leitura: ela fica ocupando uma das poucas conexões por site e o envio
     * espera na fila, ou disputa a rede com o que sobrou do download.
     */
    closeDownloads() {
        for (const res of this.downloads) { try { res.destroy(); } catch { /* ok */ } }
        this.downloads.clear();
    }

    /**
     * Derruba os envios (POST /api/upload) ainda abertos quando o upload termina ou
     * recomeça. Sem isso, conexões presas em bufferbloat ficam drenando por segundos
     * no proxy/roteador e ocupam o limite de conexões do navegador na tentativa seguinte.
     */
    closeUploads() {
        for (const req of this.uploads) { try { req.destroy(); req.socket?.destroy(); } catch { /* ok */ } }
        this.uploads.clear();
    }

    ulReset() {
        this.closeUploads();
        this.ulGen++;
        this.ul = { start: null, last: null, total: 0, buckets: new Map(), endAt: null };
    }

    ulAdd(n, gen = this.ulGen) {
        if (gen !== this.ulGen) return;
        if (!this.ul) this.ul = { start: null, last: null, total: 0, buckets: new Map(), endAt: null };
        const ul = this.ul;
        if (ul.endAt != null) return;
        const t = now();
        if (ul.start == null) ul.start = t;
        ul.last = t;
        ul.total += n;
        const b = Math.floor((t - ul.start) / BUCKET_MS);
        ul.buckets.set(b, (ul.buckets.get(b) || 0) + n);
    }

    /** bytes/ms recebidos numa janela [fromMs, toMs] relativa ao 1º byte. */
    ulBytesBetween(fromMs, toMs) {
        let bytes = 0;
        for (const [b, n] of this.ul.buckets) {
            const t = b * BUCKET_MS;
            if (t >= fromMs && t < toMs) bytes += n;
        }
        return bytes;
    }

    ulSnapshot() {
        const ul = this.ul;
        if (!ul || ul.start == null) return { bytes: 0, elapsedMs: 0, mbpsNow: 0 };
        // usa o relógio atual (não ul.last): se o envio parar, a leitura cai para 0
        // em vez de congelar na última velocidade medida
        const elapsed = Math.max(0, (ul.endAt ?? now()) - ul.start);
        const win = 1000;
        const recent = this.ulBytesBetween(Math.max(0, elapsed - win), elapsed + BUCKET_MS);
        const span = Math.min(win, Math.max(BUCKET_MS, elapsed));
        return { bytes: ul.total, elapsedMs: elapsed, mbpsNow: span > 0 ? (recent * 8) / (span * 1000) : 0 };
    }

    ulFinish(graceMs) {
        const ul = this.ul;
        if (!ul || ul.start == null) return null;
        if (ul.endAt == null) ul.endAt = now();
        const end = Math.min(ul.last, ul.endAt) - ul.start;
        const rawFrom = Math.min(graceMs, Math.max(0, end - 1000)); // conexão curta: ainda mede algo honesto
        const from = Math.floor(rawFrom / BUCKET_MS) * BUCKET_MS;
        const windowMs = end - from;
        if (windowMs <= 0) return null;
        const bytes = this.ulBytesBetween(from, end + BUCKET_MS);
        return { mbps: (bytes * 8) / (windowMs * 1000), bytes, windowMs: Math.round(windowMs), totalBytes: ul.total, via: this.ulVia || 'fetch' };
    }
}

export function createSlotManager({ max, ttlMs, log = console }) {
    const active = new Map();   // token -> Session
    const queue = [];           // { owner, notify, meta }
    const finished = new Map(); // token -> { ip, result, expiresAt } (recuperação HTTP se o WS cair)
    const FINISHED_TTL_MS = 60_000;
    const FINISHED_MAX = 500;
    let served = 0;

    function broadcastQueue() {
        queue.forEach((q, i) => {
            q.notify({ type: 'slot-wait', position: i + 1, active: active.size, max });
        });
    }

    function grant(owner, notify, meta) {
        const token = crypto.randomBytes(18).toString('base64url');
        const s = new Session(token, owner, ttlMs, meta);
        active.set(token, s);
        served++;
        notify({ type: 'slot-granted', token, ttlMs });
        return s;
    }

    function pump() {
        while (active.size < max && queue.length) {
            const q = queue.shift();
            grant(q.owner, q.notify, q.meta);
        }
        broadcastQueue();
    }

    function release(token) {
        const s = active.get(token);
        if (s) {
            s.closeDownloads();
            s.closeUploads();
            active.delete(token);
            pump();
        }
    }

    const sweeper = setInterval(() => {
        const t = Date.now();
        for (const [token, s] of active) {
            if (s.expiresAt < t) { log.warn('[slots] vaga expirada sem liberar, recolhendo'); release(token); }
        }
        for (const [token, f] of finished) {
            if (f.expiresAt < t) finished.delete(token);
        }
    }, 5000);
    sweeper.unref();

    return {
        request(owner, notify, meta) {
            if (queue.some(q => q.owner === owner)) return;
            if (active.size < max && !queue.length) { grant(owner, notify, meta); return; }
            queue.push({ owner, notify, meta });
            broadcastQueue();
        },
        release(token, owner) {
            const s = active.get(token);
            if (s && (!owner || s.owner === owner)) release(token);
        },
        dropOwner(owner) {
            const qi = queue.findIndex(q => q.owner === owner);
            if (qi >= 0) queue.splice(qi, 1);
            for (const [token, s] of active) {
                if (s.owner === owner) {
                    s.closeDownloads();
                    s.closeUploads();
                    active.delete(token);
                }
            }
            pump();
        },
        hasActiveOwner(owner) {
            for (const s of active.values()) if (s.owner === owner) return true;
            return false;
        },
        saveFinished(token, ip, result) {
            if (!token || !result) return;
            if (finished.size >= FINISHED_MAX) finished.delete(finished.keys().next().value);
            finished.set(token, { ip: ip || null, result, expiresAt: Date.now() + FINISHED_TTL_MS });
        },
        getFinished(token, ip) {
            const f = token && finished.get(token);
            if (!f || f.expiresAt < Date.now()) { if (f) finished.delete(token); return null; }
            if (!f.ip || !ip || f.ip !== ip) return null;
            return f.result;
        },
        get(token) {
            const s = token && active.get(token);
            return s && s.expiresAt >= Date.now() ? s : null;
        },
        stats() { return { active: active.size, queued: queue.length, max, served }; },
    };
}
