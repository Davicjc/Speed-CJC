/**
 * Motor de medição — ponte entre a página e o Web Worker (net-worker.js).
 * Tudo que envolve tempo fino (ping, jitter, banda) roda no worker, longe da
 * animação da tela. Aqui ficam as chamadas HTTP simples e o teste de perda
 * por UDP (WebRTC não existe dentro de workers).
 */

const WORKER_URL = '/js/engine/net-worker.js?v=5';
let worker = null;
let config = null;
let conexao = null;
let proximo = 1;
const chamadas = new Map();
const ouvintes = new Set();

function garantirWorker() {
    if (worker) return worker;
    worker = new Worker(WORKER_URL);
    worker.onmessage = (ev) => {
        const { id, type, data, error, code } = ev.data;
        if (type === 'event') { ouvintes.forEach((h) => h(data)); return; }
        const c = chamadas.get(id);
        if (!c) return;
        if (type === 'progress') { if (c.progresso) c.progresso(data); return; }
        chamadas.delete(id);
        if (type === 'result') c.resolve(data); else c.reject(Object.assign(new Error(error), { code: code || null }));
    };
    worker.onerror = () => {
        chamadas.forEach((c) => c.reject(new Error('O motor de medição parou inesperadamente')));
        chamadas.clear();
        worker = null;
        conexao = null;
    };
    return worker;
}

function chamar(cmd, args, progresso) {
    const w = garantirWorker();
    const id = proximo++;
    return new Promise((resolve, reject) => {
        chamadas.set(id, { resolve, reject, progresso });
        w.postMessage({ id, cmd, args });
    });
}

async function getJson(caminho, opts) {
    const res = await fetch(caminho, { cache: 'no-store', ...opts });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `O servidor respondeu ${res.status}`);
    return data;
}

ouvintes.add((e) => { if (e.type === 'disconnected') conexao = null; });

/** Conecta (configuração + WebSocket do worker). Reaproveita a conexão se já existe. */
export async function preparar() {
    if (!config) config = await getJson('/api/config');
    if (!conexao) {
        const url = new URL('/ws', location.href);
        url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
        conexao = await chamar('connect', { url: url.href });
    }
    return { config, conexao };
}

export const ping = (opts, porAmostra) => chamar('ping', opts, porAmostra);
export const relogio = () => chamar('clock');
/** Id aleatório deste navegador, só para a cota diária de testes sem login (não identifica a pessoa). */
function idDoAparelho() {
    try {
        let id = localStorage.getItem('audicom.aparelho');
        if (!id || !/^[A-Za-z0-9_-]{16,64}$/.test(id)) {
            id = Array.from(crypto.getRandomValues(new Uint8Array(18)), (b) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'[b & 63]).join('');
            localStorage.setItem('audicom.aparelho', id);
        }
        return id;
    } catch { return null; }
}
export const pegarVaga = (naFila) => chamar('slot', { aparelho: idDoAparelho() }, naFila);
export const liberarVaga = (token) => chamar('release', { token });
export const download = (opts, progresso) => chamar('download', { base: location.origin, ...opts }, progresso);
export const upload = (opts, progresso) => chamar('upload', { base: location.origin, ...opts }, progresso);
export const abortar = () => (worker ? chamar('abort').catch(() => {}) : Promise.resolve());
export const quemSouEu = () => getJson('/api/whoami');
export const rota = () => getJson('/api/trace');
export const mtu = () => getJson('/api/mtu');
export const plataformas = () => getJson('/api/platforms');

function esperarIce(pc, ms) {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
        const t = setTimeout(resolve, ms);
        pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); resolve(); } });
    });
}

/**
 * Perda de pacotes: rajada de pacotes UDP numerados por um DataChannel sem
 * retransmissão; o servidor devolve cada um que chegar. Perda = o que não
 * voltou (ida + volta).
 */
export async function perdaUdp({ pacotes = 200, intervaloMs = 20, progresso } = {}) {
    if (!window.RTCPeerConnection) return { ok: false, motivo: 'navegador sem suporte a WebRTC' };
    const pc = new RTCPeerConnection({ iceServers: [] });
    try {
        const dc = pc.createDataChannel('loss', { ordered: false, maxRetransmits: 0 });
        await pc.setLocalDescription(await pc.createOffer());
        await esperarIce(pc, 2500);
        let resposta;
        try {
            resposta = await getJson('/api/rtc/offer', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'offer', sdp: pc.localDescription.sdp }) });
        } catch (e) { return { ok: false, motivo: e.message }; }
        await pc.setRemoteDescription(resposta);
        const aberto = await new Promise((resolve) => {
            if (dc.readyState === 'open') return resolve(true);
            const t = setTimeout(() => resolve(false), 7000);
            dc.onopen = () => { clearTimeout(t); resolve(true); };
        });
        if (!aberto) return { ok: false, motivo: 'UDP bloqueado ou filtrado na sua rede' };

        const enviadoEm = new Array(pacotes);
        const rtts = [];
        dc.onmessage = (ev) => {
            const i = Number(ev.data);
            if (Number.isInteger(i) && enviadoEm[i] != null && enviadoEm[i] >= 0) {
                rtts.push(performance.now() - enviadoEm[i]);
                enviadoEm[i] = -1;
            }
        };
        for (let i = 0; i < pacotes; i++) {
            enviadoEm[i] = performance.now();
            try { dc.send(String(i)); } catch { /* canal caiu: conta como perdido */ }
            if (progresso && i % 10 === 0) progresso({ enviados: i + 1, recebidos: rtts.length, total: pacotes });
            await new Promise((r) => setTimeout(r, intervaloMs));
        }
        await new Promise((r) => setTimeout(r, 1500));
        const recebidos = rtts.length;
        return { ok: true, enviados: pacotes, recebidos, perda: ((pacotes - recebidos) / pacotes) * 100 };
    } catch {
        return { ok: false, motivo: 'não foi possível abrir o canal UDP' };
    } finally {
        pc.close();
    }
}

/**
 * Tipo de NAT pelo STUN: pergunta o endereço visto de fora a dois servidores de
 * provedores diferentes (IPs de destino diferentes) pela MESMA porta local.
 * Porta ou IP diferentes nas respostas = NAT simétrico (quebra jogos, chamadas
 * e acesso remoto; típico de CGNAT/duplo NAT). O navegador descarta respostas
 * repetidas, então confirma à parte que cada servidor responde: sem isso, uma
 * resposta só poderia ser "um dos dois ficou mudo" e não "NAT normal".
 */
const STUN_A = 'stun:stun.l.google.com:19302';
const STUN_B = 'stun:stun.cloudflare.com:3478';

function coletarStun(urls, timeoutMs) {
    if (!window.RTCPeerConnection) return Promise.resolve(null);
    const pc = new RTCPeerConnection({ iceServers: urls.map((u) => ({ urls: u })) });
    const mapeados = [];
    return new Promise((resolve) => {
        const fim = () => { try { pc.close(); } catch { /* já fechado */ } resolve(mapeados); };
        const t = setTimeout(fim, timeoutMs);
        pc.onicecandidate = (e) => {
            if (!e.candidate) { clearTimeout(t); return fim(); }
            const c = e.candidate;
            if (c.type === 'srflx' && c.address) mapeados.push({ address: c.address.replace(/^\[|\]$/g, ''), port: c.port });
        };
        pc.createDataChannel('nat');
        pc.createOffer().then((o) => pc.setLocalDescription(o)).catch(() => { clearTimeout(t); fim(); });
    });
}

export async function tipoDeNat({ timeoutMs = 6000 } = {}) {
    if (!window.RTCPeerConnection) return { ok: false, motivo: 'navegador sem suporte a WebRTC' };
    try {
        const [juntos, soA, soB] = await Promise.all([coletarStun([STUN_A, STUN_B], timeoutMs), coletarStun([STUN_A], timeoutMs), coletarStun([STUN_B], timeoutMs)]);
        const v4 = (juntos || []).filter((m) => !m.address.includes(':'));
        const v6 = (juntos || []).filter((m) => m.address.includes(':'));
        if (!v4.length && !v6.length) return { ok: false, motivo: 'nenhum servidor STUN respondeu (UDP bloqueado?)' };
        if (!v4.length) return { ok: true, tipo: 'sem NAT (IPv6 direto)', ipv6: v6[0].address };
        const ips = [...new Set(v4.map((m) => m.address))];
        const unicos = [...new Set(v4.map((m) => m.address + ':' + m.port))];
        const base = { ipv4: v4[0].address, ipsStun: ips, ipv6: v6[0] && v6[0].address };
        if (unicos.length >= 2) return { ok: true, tipo: 'simétrico', ...base, ipMuda: ips.length >= 2 };
        const respondeA = (soA || []).some((m) => !m.address.includes(':'));
        const respondeB = (soB || []).some((m) => !m.address.includes(':'));
        if (!respondeA || !respondeB) return { ok: false, motivo: 'só um servidor STUN respondeu: não dá para comparar', ...base };
        return { ok: true, tipo: 'normal', ...base };
    } catch {
        return { ok: false, motivo: 'não foi possível consultar o STUN' };
    }
}

/** Diagnóstico do lado do servidor (TTL + rota + faixa do IP). Manda tráfego leve enquanto ele captura. */
export async function natNoServidor({ ruidoMs = 3200 } = {}) {
    let parar = false;
    const ruido = (async () => {
        while (!parar) {
            await fetch('/api/time', { cache: 'no-store' }).catch(() => {});
            await new Promise((r) => setTimeout(r, 150));
        }
    })();
    const limite = setTimeout(() => { parar = true; }, ruidoMs);
    try {
        return await getJson('/api/nat');
    } finally {
        parar = true;
        clearTimeout(limite);
        await ruido.catch(() => {});
    }
}

/**
 * Tempo até a borda (CDN) de uma plataforma: o 1º pedido paga DNS + TLS; os
 * seguintes reaproveitam a conexão e medem ida e volta. Fica o menor.
 * Sem parâmetro na URL de propósito (faria o CDN ir buscar na origem).
 */
function pedidoCronometrado(url, timeoutMs) {
    return new Promise((resolve) => {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), timeoutMs);
        const t0 = performance.now();
        fetch(url, { mode: 'no-cors', cache: 'no-store', credentials: 'omit', signal: ctrl.signal })
            .then(() => { clearTimeout(t); resolve(performance.now() - t0); })
            .catch(() => { clearTimeout(t); resolve(null); });
    });
}
export async function latenciaAte(url, timeoutMs = 4000) {
    if (!url) return { ms: null, indisponivel: true };
    const tempos = [];
    for (let i = 0; i < 4; i++) {
        const ms = await pedidoCronometrado(url, timeoutMs);
        if (ms == null) break;
        tempos.push(ms);
    }
    if (!tempos.length) return { ms: null };
    const quentes = tempos.length > 1 ? tempos.slice(1) : tempos;
    return { ms: Math.round(Math.min(...quentes)) };
}

/** Grava o resultado (com login, vai para a conta: o cookie de sessão segue junto). */
export async function salvarResultado(payload) {
    // Usa o connId capturado no início do teste: se o WebSocket caiu no meio do upload e
    // reconectou depois, o registro de conferência no servidor ainda está no connId original.
    let connId = payload && payload.connId;
    if (!connId) {
        const { conexao: c } = await preparar().catch(() => ({ conexao: null }));
        connId = c && c.connId;
    }
    const res = await fetch('/api/results', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Audicom': '1' },
        body: JSON.stringify({ ...payload, connId }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || 'não foi possível salvar'), { status: res.status, code: data.code });
    return data;
}
