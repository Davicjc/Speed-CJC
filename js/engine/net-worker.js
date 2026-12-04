/* Motor de medição — roda num Web Worker (thread própria).
 *
 * Por que num worker: o ping é medido com performance.now() no momento em
 * que o eco chega. Na thread principal, esse momento atrasa sempre que a
 * interface está ocupada (animação de fase, partículas, layout) — e esse
 * atraso viraria "ping" e "jitter" falsos. Aqui dentro nada disputa o tempo.
 *
 * Metodologia (referências: LibreSpeed speedtest_worker.js, metodologia
 * pública do teste da Cloudflare e RFC 3550 §6.4.1 para jitter):
 *  - Ping: WebSocket persistente (sem custo de handshake HTTP por amostra),
 *    aquecimento descartado, amostras sequenciais; ping = mediana.
 *  - Jitter: média das diferenças absolutas entre pings consecutivos.
 *  - Download: vários fluxos HTTP em paralelo, bytes contados à medida que
 *    CHEGAM ao navegador; os primeiros segundos (rampa do TCP) não entram
 *    na conta final.
 *  - Upload: vários envios em paralelo, mas a velocidade vem do SERVIDOR,
 *    que conta o que de fato chegou (o progresso do XHR conta o que saiu da
 *    aplicação pro sistema operacional, e superestima no começo).
 *  - Latência sob carga: pings contínuos durante download e upload —
 *    a diferença pro ping em repouso é o bufferbloat.
 */
'use strict';

let ws = null;
let wsReady = null;
let seq = 0;
const pendingPings = new Map();
const jsonWaiters = [];
const listeners = new Set();
const now = () => performance.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function median(a) {
    if (!a.length) return null;
    const s = [...a].sort((x, y) => x - y);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
function jitterOf(a) {
    if (a.length < 2) return null;
    let sum = 0;
    for (let i = 1; i < a.length; i++) sum += Math.abs(a[i] - a[i - 1]);
    return sum / (a.length - 1);
}

// ---------------- WebSocket ----------------
function connect(url) {
    if (wsReady) return wsReady;
    wsReady = new Promise((resolve, reject) => {
        const sock = new WebSocket(url);
        const fail = setTimeout(() => { sock.close(); wsReady = null; reject(new Error('O servidor de teste não respondeu')); }, 8000);
        sock.onopen = () => {
            clearTimeout(fail);
            ws = sock;
            sendJson({ type: 'hello' });
            waitJson('hello', 5000).then(resolve, reject);
        };
        sock.onerror = () => { clearTimeout(fail); wsReady = null; reject(new Error('Não foi possível conectar ao servidor de teste')); };
        sock.onclose = () => {
            ws = null;
            wsReady = null;
            for (const p of pendingPings.values()) { clearTimeout(p.timer); p.resolve(null); }
            pendingPings.clear();
            while (jsonWaiters.length) {
                const w = jsonWaiters.shift();
                clearTimeout(w.timer);
                w.reject(new Error('Conexão com o servidor perdida'));
            }
            emitEvent({ type: 'disconnected' });
        };
        sock.onmessage = (ev) => {
            const t = now();
            const d = ev.data;
            if (typeof d === 'string' && d.charCodeAt(0) === 112 /* p */) {
                const p = pendingPings.get(d);
                if (p) { pendingPings.delete(d); clearTimeout(p.timer); p.resolve(t - p.t0); }
                return;
            }
            let msg;
            try { msg = JSON.parse(d); } catch { return; }
            for (let i = 0; i < jsonWaiters.length; i++) {
                if (jsonWaiters[i].type === msg.type) { const w = jsonWaiters.splice(i, 1)[0]; clearTimeout(w.timer); w.resolve(msg); break; }
            }
            for (const l of listeners) l(msg);
        };
    });
    return wsReady;
}

function sendJson(obj) {
    if (!ws || ws.readyState !== 1) throw new Error('Conexão com o servidor perdida');
    ws.send(JSON.stringify(obj));
}
function waitJson(type, timeoutMs) {
    return new Promise((resolve, reject) => {
        const w = { type, resolve, timer: setTimeout(() => { jsonWaiters.splice(jsonWaiters.indexOf(w), 1); reject(new Error('O servidor demorou para responder')); }, timeoutMs) };
        jsonWaiters.push(w);
    });
}

/** Um ping: resolve com o RTT em ms, ou null se não voltou em timeoutMs. */
function pingOnce(timeoutMs = 2000) {
    if (!ws || ws.readyState !== 1) return Promise.resolve(null);
    const key = 'p' + (++seq);
    return new Promise((resolve) => {
        const timer = setTimeout(() => { pendingPings.delete(key); resolve(null); }, timeoutMs);
        pendingPings.set(key, { t0: now(), resolve, timer });
        ws.send(key);
    });
}

// ---------------- comandos ----------------
async function cmdPing({ count = 25, warmup = 5, gapMs = 40 }, progress) {
    const samples = [];
    let lost = 0;
    for (let i = 0; i < warmup; i++) { await pingOnce(); await sleep(gapMs); }
    for (let i = 0; i < count; i++) {
        const rtt = await pingOnce();
        if (rtt == null) lost++;
        else {
            samples.push(rtt);
            progress({ rtt, ping: median(samples), jitter: jitterOf(samples), done: i + 1, total: count });
        }
        await sleep(gapMs);
    }
    if (!samples.length) throw new Error('Nenhum ping voltou do servidor');
    return { ping: median(samples), min: Math.min(...samples), max: Math.max(...samples), jitter: jitterOf(samples) ?? 0, samples, lost };
}

async function cmdPingBurst({ count = 5, gapMs = 100, timeoutMs = 2000 }) {
    const rtts = [];
    let timeouts = 0;
    for (let i = 0; i < count; i++) {
        const rtt = await pingOnce(timeoutMs);
        if (rtt == null) timeouts++; else rtts.push(rtt);
        if (i < count - 1) await sleep(gapMs);
    }
    return { rtts, timeouts };
}

/** Relógio: 8 trocas estilo NTP, fica a de menor RTT (menos incerteza). */
async function cmdClock() {
    let best = null;
    for (let i = 0; i < 8; i++) {
        // Date.now() de propósito: é o relógio que os apps do aparelho usam
        // (banco, autenticação), inclusive se alguém o mudou com a página aberta.
        const c = Date.now();
        const t0 = now();
        sendJson({ type: 'time', c });
        const r = await waitJson('time', 3000);
        const rtt = now() - t0;
        if (!r.synced || r.s == null) return { synced: false };
        const offset = (c + rtt / 2) - r.s; // positivo = aparelho adiantado
        if (!best || rtt < best.rtt) best = { rtt, offset };
        await sleep(30);
    }
    return { synced: true, offsetMs: best.offset, uncertaintyMs: best.rtt / 2 };
}

async function cmdSlot({ aparelho } = {}, progress) {
    let denied = null;
    const onQueue = (m) => {
        if (m.type === 'slot-wait') progress({ position: m.position, active: m.active, max: m.max });
        if (m.type === 'slot-denied') denied = m;
    };
    listeners.add(onQueue);
    try {
        sendJson({ type: 'slot-request', aparelho });
        const g = await Promise.race([
            waitJson('slot-granted', 10 * 60_000),
            // o servidor pode recusar (limite de vagas por conexão): não adianta esperar
            new Promise((_r, reject) => {
                const t = setInterval(() => {
                    if (!denied) return;
                    clearInterval(t);
                    reject(Object.assign(new Error(denied.reason || 'Limite de testes nesta sessão'), { code: denied.code || null }));
                }, 100);
                setTimeout(() => clearInterval(t), 10 * 60_000);
            }),
        ]);
        return { token: g.token, ttlMs: g.ttlMs };
    } finally {
        listeners.delete(onQueue);
    }
}

function cmdRelease({ token }) {
    try { sendJson({ type: 'slot-release', token }); } catch { /* conexão já caiu: o servidor libera sozinho */ }
    return {};
}

/** Pings contínuos em paralelo a um teste de banda (latência sob carga). */
function startLoadedPings(intervalMs = 200, onSample = null) {
    const samples = [];
    let running = true;
    (async () => {
        while (running) {
            const rtt = await pingOnce(3000);
            if (!running) break;
            if (rtt != null) {
                samples.push(rtt);
                if (onSample) onSample(rtt);
            }
            await sleep(intervalMs);
        }
    })();
    return { stop() { running = false; return samples; } };
}

let activeAbort = null;

async function cmdDownload({ base, token, durationMs = 10000, graceMs = 2000, streams = 6, loaded = true, firstByteTimeoutMs = 6000 }, progress) {
    const ctrl = new AbortController();
    activeAbort = ctrl;
    const t0 = now();
    let total = 0;
    let firstByteAt = null;
    const marks = [];  // [t, total]
    const lp = loaded ? startLoadedPings() : null;
    const url = () => `${base}/api/download?bytes=${64 * 1024 * 1024}&t=${encodeURIComponent(token)}&r=${Math.random().toString(36).slice(2)}`;

    const stream = async () => {
        while (!ctrl.signal.aborted) {
            const res = await fetch(url(), { cache: 'no-store', signal: ctrl.signal, credentials: 'omit' });
            if (!res.ok) throw new Error(res.status === 403 ? 'A vaga de teste expirou' : `Servidor respondeu ${res.status}`);
            const reader = res.body.getReader();
            try {
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (firstByteAt == null) firstByteAt = now();
                    total += value.byteLength;
                }
            } finally {
                // fecha a conexão já ao terminar: o WebKit nem sempre derruba o que o abort deixou aberto,
                // e a conexão presa atrasa o início do upload
                reader.cancel().catch(() => {});
            }
        }
    };
    const workers = Array.from({ length: streams }, () => stream().catch((e) => { if (!ctrl.signal.aborted) throw e; }));

    let failure = null;
    Promise.all(workers).catch((e) => { failure = e; ctrl.abort(); });

    // amostragem de 100 ms para o velocímetro e para o cálculo final
    while (!ctrl.signal.aborted) {
        await sleep(100);
        const t = now() - t0;
        marks.push([t, total]);
        if (firstByteAt == null && t > firstByteTimeoutMs) { failure = new Error('O servidor não enviou dados'); break; }
        const win = marks.filter((m) => m[0] >= t - 1000);
        const inst = win.length > 1 ? ((win[win.length - 1][1] - win[0][1]) * 8) / ((win[win.length - 1][0] - win[0][0]) * 1000) : 0;
        progress({ mbps: inst, progress: Math.min(1, t / durationMs) });
        if (t >= durationMs) break;
    }
    ctrl.abort();
    activeAbort = null;
    // avisa o servidor de imediato para derrubar eventuais sockets pendentes do download
    // antes da pausa de acomodação pro upload (sobretudo no Safari/WebKit)
    try { sendJson({ type: 'dl-end', token }); } catch { /* ok */ }
    const loadedSamples = lp ? lp.stop() : [];
    if (failure && total === 0) throw failure;

    // janela de medição: do fim do período de aquecimento até o fim
    const end = marks[marks.length - 1];
    const startIdx = marks.findIndex((m) => m[0] >= graceMs);
    const start = startIdx > 0 ? marks[startIdx] : marks[0];
    const bytes = end[1] - start[1];
    const ms = end[0] - start[0];
    return {
        mbps: ms > 0 ? (bytes * 8) / (ms * 1000) : 0,
        bytes: total,
        windowMs: Math.round(ms),
        loadedPing: median(loadedSamples),
        loadedSamples: loadedSamples.length,
    };
}

// Envio contínuo estilo OpenSpeedTest, medido no servidor:
//  - Cada fluxo manda um POST contínuo grande (4, 8 ou 16 MiB conforme a faixa da conexão,
//    ou 2 MiB na repetição branda) com Content-Type: application/octet-stream, em vez de
//    dezenas de blocos minúsculos (256/512 KiB) que estouram rampa/burst no 1º segundo.
//  - Primário usa XMLHttpRequest + Blob de parte única (evita cópia por IPC no Chromium e
//    atinge múltiplos Gbps, com fallback automático para Uint8Array contíguo se algum WebKit
//    mandar corpo vazio; e dá xhr.upload.onprogress em tempo real para detectar socket travado
//    e liberar novos fluxos só depois que o 1º realmente escoou dados).
//  - Abertura escalonada (300 ms, como no OpenSpeedTest) controlada pela latência sob carga:
//    se o bufferbloat já passou de 150 ms, não empilha mais conexões (evita colapso TCP em
//    roteadores/Wi-Fi congestionados) e nunca passa de 4–5 fluxos (preserva folga no limite
//    de 6 conexões HTTP/1.1 por origem do navegador).
//  - Se o WebSocket cair ou atrasar no fim do upload, recupera a medida autoritativa do
//    servidor por HTTP (/api/upload-finish).
const UPLOAD_STREAM_SIZES = [2 * 1024 * 1024, 4 * 1024 * 1024, 8 * 1024 * 1024, 16 * 1024 * 1024];
let uploadSeedBlock = null;
const uploadRawChunks = new Map();
const uploadBlobChunks = new Map();

function seedBlock1M() {
    if (uploadSeedBlock) return uploadSeedBlock;
    const b = new Uint8Array(1024 * 1024);
    for (let i = 0; i < b.length; i += 65536) crypto.getRandomValues(b.subarray(i, i + 65536));
    uploadSeedBlock = b;
    return b;
}

function uploadChunk(size, raw = true) {
    if (!raw) {
        const cached = uploadBlobChunks.get(size);
        if (cached) return cached;
    }
    let buf = uploadRawChunks.get(size);
    if (!buf) {
        const seed = seedBlock1M();
        buf = new Uint8Array(size);
        const slices = Math.ceil(size / seed.length);
        for (let s = 0; s < slices; s++) {
            const off = s * seed.length;
            const len = Math.min(seed.length, size - off);
            buf.set(seed.subarray(0, len), off);
            if (s > 0) {
                // perturba cada fatia de 1 MiB com XOR rápido de 32 bits: mantém incompressível
                // em qualquer navegador, sem travar a CPU de celulares simples gerando 16 MiB de entropia
                const maskByte = (s * 73) & 255;
                const mask32 = (maskByte * 0x01010101) >>> 0;
                const view32 = new Uint32Array(buf.buffer, off, len >> 2);
                for (let j = 0; j < view32.length; j++) view32[j] ^= mask32;
            }
        }
        uploadRawChunks.set(size, buf);
    }
    if (raw) return buf;
    const blob = new Blob([buf], { type: 'application/octet-stream' });
    uploadBlobChunks.set(size, blob);
    return blob;
}

function initialUploadTier({ hintMbps, safe }) {
    if (safe) return 0; // 2 MiB
    if (Number.isFinite(hintMbps) && hintMbps > 0 && hintMbps < 25) return 1; // 4 MiB
    if (Number.isFinite(hintMbps) && hintMbps >= 120) return 3; // 16 MiB
    return 2; // 8 MiB
}

async function postFetchStream(url, body, signal) {
    const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body,
        cache: 'no-store',
        credentials: 'omit',
        signal,
    });
    return { status: res.status, ok: res.ok, data: res.ok ? await res.json().catch(() => null) : null };
}

function postXhrStream(url, body, signal, { onProgress, stallMs = 4000 } = {}) {
    return new Promise((resolve, reject) => {
        const x = new XMLHttpRequest();
        let lastLoaded = 0;
        let lastTick = now();
        let stalled = false;
        const watchdog = setInterval(() => {
            if (now() - lastTick >= stallMs) {
                stalled = true;
                x.abort();
            }
        }, 500);
        const abortar = () => x.abort();
        signal.addEventListener('abort', abortar, { once: true });
        const limpar = () => {
            clearInterval(watchdog);
            signal.removeEventListener('abort', abortar);
        };
        x.open('POST', url, true);
        x.setRequestHeader('Content-Type', 'application/octet-stream');
        x.upload.onprogress = (ev) => {
            const delta = ev.loaded > lastLoaded ? ev.loaded - lastLoaded : 0;
            if (delta > 0) {
                lastLoaded = ev.loaded;
                lastTick = now();
                if (onProgress) onProgress(delta, ev.loaded);
            }
        };
        x.onload = () => {
            limpar();
            let data = null;
            try { data = JSON.parse(x.responseText); } catch { /* sem corpo */ }
            resolve({ status: x.status, ok: x.status >= 200 && x.status < 300, data, uploaded: lastLoaded });
        };
        x.onerror = () => { limpar(); reject(new Error('falha de rede no envio')); };
        x.onabort = () => {
            limpar();
            if (stalled && !signal.aborted) resolve({ status: 0, ok: false, stalled: true, uploaded: lastLoaded });
            else reject(new DOMException('Aborted', 'AbortError'));
        };
        x.send(body);
    });
}

async function cmdUpload({ base, token, durationMs = 10000, graceMs = 3000, streams = 4, loaded = true, safe = false, transport = 'xhr', baselinePing = null, hintMbps = null }, progress) {
    const ctrl = new AbortController();
    activeAbort = ctrl;
    let serverMbpsNow = 0;
    let serverBytes = 0;
    let clientBytes = 0;
    let wsDropped = false;
    const onProg = (m) => { if (m.type === 'ul-progress') { serverMbpsNow = m.mbpsNow; serverBytes = m.bytes; } };
    listeners.add(onProg);

    const activeTransportInitial = transport === 'fetch' ? 'fetch' : 'xhr';
    // Espera o servidor zerar os contadores e fechar envios/downloads pendentes antes do 1º POST.
    sendJson({ type: 'ul-begin', token, durationMs, via: activeTransportInitial });
    await waitJson('ul-ready', 1500).catch(() => {});

    const recentRtts = [];
    const lp = loaded ? startLoadedPings(200, (rtt) => {
        recentRtts.push(rtt);
        if (recentRtts.length > 4) recentRtts.shift();
    }) : null;
    const extraRtt = () => {
        if (!Number.isFinite(baselinePing) || recentRtts.length < 2) return 0;
        const m = median(recentRtts);
        return m != null ? Math.max(0, m - baselinePing) : 0;
    };
    const bloated = () => extraRtt() > 150;
    const severelyBloated = () => extraRtt() > 250;

    let failure = null;
    let stopping = false;
    let tier = initialUploadTier({ hintMbps, safe });
    let activeStreams = 0;
    let activeTransport = activeTransportInitial;
    let useBlobBody = true;
    let zeroBodyHits = 0;
    const ceiling = safe ? Math.max(1, Math.min(streams, 2)) : Math.max(1, Math.min(streams, 4));
    let targetStreams = ceiling;
    const timers = [];

    const runStream = async () => {
        try {
            while (!stopping && !ctrl.signal.aborted) {
                const size = UPLOAD_STREAM_SIZES[tier];
                const useXhr = activeTransport === 'xhr';
                const body = uploadChunk(size, !useBlobBody);
                const url = `${base}/api/upload?t=${encodeURIComponent(token)}&r=${Math.random().toString(36).slice(2)}`;
                const reqT0 = now();
                try {
                    const res = useXhr
                        ? await postXhrStream(url, body, ctrl.signal, {
                            stallMs: 4000,
                            onProgress: (delta) => { clientBytes += delta; },
                        })
                        : await postFetchStream(url, body, ctrl.signal);

                    if (res.status === 403) {
                        if (!wsDropped) {
                            failure = new Error('A vaga de teste expirou');
                            stopping = true;
                            ctrl.abort();
                        }
                        return;
                    }
                    if (res.stalled) {
                        // Se travou sem enviar nada com Blob (bug de Blob em Worker em alguns WebKit),
                        // troca na hora para Uint8Array contíguo.
                        if (useBlobBody && res.uploaded === 0 && serverBytes === 0) {
                            useBlobBody = false;
                            continue;
                        }
                        // Um socket isolado travou (comum no Safari/iOS): se já há congestão alta,
                        // aproveita para baixar a concorrência; senão abre um socket limpo.
                        if (activeStreams > targetStreams) return;
                        await sleep(150);
                        continue;
                    }
                    if (!res.ok) { await sleep(200); continue; }
                    const data = res.data;
                    if (data && data.ended) return;
                    if (data && data.bytes === 0) {
                        zeroBodyHits++;
                        if (useBlobBody) { useBlobBody = false; continue; }
                        if (activeTransport === 'xhr') { activeTransport = 'fetch'; continue; }
                        await sleep(200);
                        continue;
                    }
                    if (!useXhr) clientBytes += (data && data.bytes) || size;
                    const dt = now() - reqT0;
                    // Só sobe o tamanho contínuo se o bloco realmente terminou muito rápido (< 350 ms)
                    // (ex.: upload simétrico/rápido após download menor). Evita micro-rajadas.
                    if (!safe && size === UPLOAD_STREAM_SIZES[tier] && dt < 350 && tier < UPLOAD_STREAM_SIZES.length - 1) tier++;
                    // Se o controle de congestão reduziu targetStreams, encerra o fluxo excedente.
                    if (activeStreams > targetStreams) return;
                } catch {
                    if (ctrl.signal.aborted || stopping) return;
                    if (wsDropped) return;
                    await sleep(200);
                }
            }
        } finally {
            activeStreams--;
        }
    };

    const spawnStream = () => {
        if (stopping || ctrl.signal.aborted || activeStreams >= targetStreams) return;
        activeStreams++;
        runStream();
    };

    // Abertura escalonada estilo OpenSpeedTest (300 ms) com trava de progresso e bufferbloat:
    //  - Fluxo 1 começa já;
    //  - Fluxo 2 só entra quando o 1º realmente movimentou dados (> 16 KiB), evitando empilhar
    //    conexões sobre um enlace travado;
    //  - Fluxos 3 e 4 entram em 700 ms e 1100 ms SE não houver bufferbloat severo (> 150 ms);
    //  - Em 2,5 s: se o enlace tem alta latência SEM bufferbloat e < 20 Mbps, abre até 5º fluxo
    //    (mantendo 1 vaga livre no limite de 6 do navegador); se está em colapso de bufferbloat
    //    (> 250 ms), reduz o alvo para 2 fluxos suaves.
    spawnStream();

    if (ceiling >= 2) {
        const waitGate = (startedAt) => {
            if (stopping || ctrl.signal.aborted || activeStreams >= 2) return;
            if (clientBytes > 16384 || serverBytes > 0 || now() - startedAt >= 1800) {
                spawnStream();
                return;
            }
            timers.push(setTimeout(() => waitGate(startedAt), 100));
        };
        timers.push(setTimeout(() => waitGate(now()), 300));
    }
    if (!safe && ceiling >= 3) {
        timers.push(setTimeout(() => {
            if (stopping || ctrl.signal.aborted || bloated() || activeStreams >= 3) return;
            if (clientBytes > 32768 || serverBytes > 0) spawnStream();
        }, 700));
    }
    if (!safe && ceiling >= 4) {
        timers.push(setTimeout(() => {
            if (stopping || ctrl.signal.aborted || bloated() || activeStreams >= 4) return;
            if (clientBytes > 65536 || serverBytes > 0) spawnStream();
        }, 1100));
    }
    if (!safe) {
        timers.push(setTimeout(() => {
            if (stopping || ctrl.signal.aborted) return;
            if (severelyBloated() && activeStreams > 2) {
                targetStreams = 2;
                return;
            }
            if (activeStreams < 3 && !bloated() && serverMbpsNow >= 15) spawnStream();
            if (serverMbpsNow < 20 && extraRtt() <= 120 && activeStreams < 5) {
                targetStreams = Math.max(targetStreams, 5);
                spawnStream();
            }
        }, 2500));
    }

    const t0 = now();
    while (!ctrl.signal.aborted) {
        await sleep(200);
        const t = now() - t0;
        if (!ws || ws.readyState !== 1) wsDropped = true;
        progress({ mbps: serverMbpsNow, progress: Math.min(1, t / durationMs) });
        // Se o WS caiu depois de já haver bytes medidos (o servidor já congelou e guardou a medida),
        // encerra logo para recuperar por HTTP sem esperar o resto do relógio em vazio.
        if (wsDropped && t >= 3500 && (serverBytes > 0 || clientBytes > 0)) break;
        if (t > 6000 && serverBytes === 0 && clientBytes === 0) {
            failure = new Error(zeroBodyHits > 0
                ? 'O navegador enviou os pacotes vazios ao servidor'
                : 'O servidor não recebeu dados do envio');
            break;
        }
        if (t >= durationMs) break;
    }

    for (const id of timers) clearTimeout(id);
    const abortedExternally = ctrl.signal.aborted && !failure;
    stopping = true;
    activeAbort = null;
    const loadedSamples = lp ? lp.stop() : [];
    listeners.delete(onProg);

    if (failure || abortedExternally) {
        ctrl.abort();
        try { sendJson({ type: 'ul-end', token, graceMs }); } catch { /* ok */ }
        throw failure || new DOMException('Teste interrompido', 'AbortError');
    }

    // 1. Pede o fechamento no servidor ANTES de abortar os POSTs: congela o relógio em fluxo
    //    cheio e o servidor derruba os uploads pendentes de imediato. Se o WS não responder em
    //    600 ms (bufferbloat), aborta localmente para destravar o canal.
    const abortFallback = setTimeout(() => ctrl.abort(), 600);
    let r = null;
    try {
        if (ws && ws.readyState === 1) {
            sendJson({ type: 'ul-end', token, graceMs });
            r = await waitJson('ul-result', 5000);
        }
    } catch {
        wsDropped = true;
    } finally {
        clearTimeout(abortFallback);
        ctrl.abort();
    }

    // 2. Fallback HTTP: se o WebSocket caiu ou atrasou no bufferbloat, recupera a medida
    //    autoritativa do servidor pelo token da vaga.
    if (!r || r.error) {
        try {
            const fRes = await fetch(`${base}/api/upload-finish?t=${encodeURIComponent(token)}&grace=${encodeURIComponent(graceMs)}`, {
                method: 'POST', cache: 'no-store', credentials: 'omit',
            });
            if (fRes.ok) {
                const fd = await fRes.json().catch(() => null);
                if (fd && !fd.error && fd.mbps != null) r = fd;
            }
        } catch { /* sem resposta */ }
    }

    if (!r || r.error) throw new Error('O servidor não conseguiu medir o envio');
    return {
        mbps: r.mbps,
        bytes: r.totalBytes,
        windowMs: r.windowMs,
        loadedPing: median(loadedSamples),
        loadedSamples: loadedSamples.length,
        wsDropped,
    };
}

function emitEvent(data) { postMessage({ id: null, type: 'event', data }); }

const COMMANDS = {
    connect: ({ url }) => connect(url),
    ping: cmdPing,
    pingBurst: cmdPingBurst,
    clock: cmdClock,
    slot: cmdSlot,
    release: cmdRelease,
    download: cmdDownload,
    upload: cmdUpload,
    abort: () => { if (activeAbort) activeAbort.abort(); return {}; },
};

onmessage = async (ev) => {
    const { id, cmd, args } = ev.data;
    const fn = COMMANDS[cmd];
    if (!fn) return postMessage({ id, type: 'error', error: `comando desconhecido: ${cmd}` });
    try {
        const data = await fn(args || {}, (p) => postMessage({ id, type: 'progress', data: p }));
        postMessage({ id, type: 'result', data });
    } catch (e) {
        postMessage({ id, type: 'error', error: e && e.message ? e.message : String(e), code: (e && e.code) || null });
    }
};
