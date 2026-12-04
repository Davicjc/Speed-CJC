// Teste de ponta a ponta do protocolo de medição (sem navegador).
// Sobe um servidor próprio (banco temporário):  npm test
// Cobre: eco de ping via WebSocket, hora NTP, fila de vagas, download,
// upload medido no servidor, perda UDP (WebRTC) e conferência do resultado.
import assert from 'node:assert/strict';
import net from 'node:net';
import { after, before, test } from 'node:test';
import { performance } from 'node:perf_hooks';
import ndc from 'node-datachannel';
import WebSocket from 'ws';
import { subirServidor } from './servidor.mjs';
import { verifyAgainstServer } from '../src/results.js';

let srv, BASE, WS_URL;

function abrirWs() {
    return new Promise((res, rej) => {
        const ws = new WebSocket(WS_URL);
        ws.once('open', () => res(ws));
        ws.once('error', rej);
    });
}
const proximoJson = (ws, type) => new Promise((res) => {
    const on = (d) => {
        const s = d.toString();
        if (s[0] === 'p') return;
        const m = JSON.parse(s);
        if (m.type === type) { ws.off('message', on); res(m); }
    };
    ws.on('message', on);
});

let ws, connId, vaga, uploadServidor;
before(async () => {
    srv = await subirServidor();
    BASE = srv.base;
    WS_URL = BASE.replace(/^http/, 'ws') + '/ws';
    ws = await abrirWs();
    ws.send(JSON.stringify({ type: 'hello' }));
    connId = (await proximoJson(ws, 'hello')).connId;
});
after(() => { ws && ws.close(); ndc.cleanup(); srv && srv.parar(); });

test('hello devolve o id da conexão', () => assert.ok(connId));

test('ping por WebSocket ecoa na hora', async () => {
    const rtts = [];
    for (let i = 0; i < 20; i++) {
        const t0 = performance.now();
        await new Promise((res) => {
            const on = (d) => { if (d.toString() === 'p' + i) { ws.off('message', on); res(); } };
            ws.on('message', on);
            ws.send('p' + i);
        });
        rtts.push(performance.now() - t0);
    }
    assert.ok(Math.min(...rtts) < 50);
});

test('hora do servidor vem do NTP', async () => {
    ws.send(JSON.stringify({ type: 'time', c: Date.now() }));
    const t = await proximoJson(ws, 'time');
    assert.ok(t.synced && t.s > 0);
});

test('download entrega bytes sem compressão e upload é medido no servidor', async () => {
    ws.send(JSON.stringify({ type: 'slot-request' }));
    vaga = await proximoJson(ws, 'slot-granted');
    const r = await fetch(`${BASE}/api/download?bytes=${20 * 1024 * 1024}&t=${vaga.token}`);
    assert.equal(r.headers.get('content-encoding'), null);
    let n = 0;
    for await (const c of r.body) n += c.length;
    assert.equal(n, 20 * 1024 * 1024);

    ws.send(JSON.stringify({ type: 'ul-begin', token: vaga.token }));
    const pronto = await proximoJson(ws, 'ul-ready');
    assert.equal(pronto.token, vaga.token);
    const corpo = Buffer.alloc(16 * 1024 * 1024, 7);
    const up = await fetch(`${BASE}/api/upload?t=${vaga.token}`, { method: 'POST', body: corpo });
    assert.equal((await up.json()).bytes, corpo.length);
    ws.send(JSON.stringify({ type: 'ul-end', token: vaga.token, graceMs: 0 }));
    const ul = await proximoJson(ws, 'ul-result');
    assert.ok(ul.mbps > 0 && ul.totalBytes === corpo.length);
    uploadServidor = ul.mbps;
    ws.send(JSON.stringify({ type: 'slot-release', token: vaga.token }));
    const depois = await fetch(`${BASE}/api/download?bytes=10&t=${vaga.token}`);
    assert.equal(depois.status, 403, 'vaga liberada não serve mais');
});

test('upload progressivo mede vários blocos, cai para 0 em pausa e recupera se o cliente perder ul-result', async () => {
    const s = await abrirWs();
    try {
        s.send(JSON.stringify({ type: 'hello' }));
        const { connId: cid } = await proximoJson(s, 'hello');
        s.send(JSON.stringify({ type: 'slot-request' }));
        const { token } = await proximoJson(s, 'slot-granted');

        const snaps = [];
        const ouvir = (d) => {
            const txt = d.toString();
            if (txt[0] === 'p') return;
            const m = JSON.parse(txt);
            if (m.type === 'ul-progress') snaps.push(m);
        };
        s.on('message', ouvir);

        s.send(JSON.stringify({ type: 'ul-begin', token }));
        await proximoJson(s, 'ul-ready');

        const tamanhos = [256 * 1024, 512 * 1024, 1024 * 1024];
        let esperado = 0;
        for (const tam of tamanhos) {
            const r = await fetch(`${BASE}/api/upload?t=${token}`, { method: 'POST', body: Buffer.alloc(tam, 3) });
            const j = await r.json();
            assert.equal(j.bytes, tam);
            esperado += tam;
            await new Promise((res) => setTimeout(res, 120));
        }

        // pausa > 1s sem enviar bytes: o progresso ao vivo precisa cair para 0 em vez de congelar
        await new Promise((res) => setTimeout(res, 1250));
        s.off('message', ouvir);
        assert.ok(snaps.some((x) => x.mbpsNow > 0), 'teve leitura positiva durante o envio');
        assert.equal(snaps[snaps.length - 1].mbpsNow, 0, 'leitura ao vivo cai para 0 quando o envio para');

        s.send(JSON.stringify({ type: 'ul-end', token, graceMs: 0 }));
        const r1 = await proximoJson(s, 'ul-result');
        assert.ok(r1.mbps > 0 && r1.totalBytes === esperado);

        // ul-end repetido não duplica medição
        s.send(JSON.stringify({ type: 'ul-end', token, graceMs: 0 }));
        const r2 = await proximoJson(s, 'ul-result');
        assert.equal(r2.totalBytes, esperado);

        s.send(JSON.stringify({ type: 'slot-release', token }));

        // simula cliente que deu timeout no ul-result e mandou upload: null — servidor recupera a medida real
        const save = await fetch(`${BASE}/api/results`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode: 'rapido', connId: cid, download: null, upload: null, ping: 5, jitter: 0.5 }),
        });
        assert.equal(save.status, 201);
        const saved = await save.json();
        assert.equal(saved.verified, true);
        assert.ok(Math.abs(saved.upload - r1.mbps) < 1e-6, 'servidor recupera o upload real quando o cliente perde ul-result');
    } finally {
        s.close();
    }
});

test('perda de pacotes por UDP (WebRTC) responde', async () => {
    const pc = new ndc.PeerConnection('cliente', { iceServers: [] });
    const coletou = new Promise((res) => pc.onGatheringStateChange((s) => { if (s === 'complete') res(pc.localDescription()); }));
    const dc = pc.createDataChannel('loss', { unordered: true, maxRetransmits: 0 });
    const oferta = await coletou;
    const resp = await (await fetch(`${BASE}/api/rtc/offer`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'offer', sdp: oferta.sdp }) })).json();
    pc.setRemoteDescription(resp.sdp, 'answer');
    await new Promise((res, rej) => { dc.onOpen(res); setTimeout(() => rej(new Error('canal não abriu')), 5000); });
    let ecos = 0;
    dc.onMessage(() => { ecos++; });
    for (let i = 0; i < 60; i++) { dc.sendMessage(String(i)); await new Promise((r) => setTimeout(r, 5)); }
    await new Promise((r) => setTimeout(r, 800));
    pc.close();
    assert.ok(ecos > 50, `${ecos}/60 voltaram`);
});

test('resultado real é conferido e o upload do servidor prevalece', async () => {
    const r = await fetch(`${BASE}/api/results`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'rapido', connId, download: 100.5, upload: 50.2, ping: 8.1, jitter: 1.2, loss: 0, dlWindowMs: 1000 }),
    });
    const d = await r.json();
    assert.equal(r.status, 201, JSON.stringify(d));
    assert.equal(d.verified, true);
    assert.ok(Math.abs(d.upload - uploadServidor) < 1e-6);
    assert.equal(d.saved, 'anonymous');
    assert.ok(d.claimToken && d.claimToken.length > 20);
    const pub = await (await fetch(`${BASE}/api/results/${d.id}`)).json();
    assert.equal(pub.ip, undefined, 'link público não expõe IP');
    assert.equal(pub.location, undefined, 'link público não expõe coordenadas');
    const html = await (await fetch(`${BASE}${d.path}`)).text();
    assert.ok(html.includes('og:title'));
    assert.ok(html.includes('footer.davicjc.com/projetos/footer-terceiros/paulog&amp;davi.js'), 'página de resultado com o footer novo');
});

test('resultado forjado (sem teste) fica marcado como não conferido', async () => {
    const d = await (await fetch(`${BASE}/api/results`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'rapido', download: 900, upload: 900, ping: 1, jitter: 0 }),
    })).json();
    assert.equal(d.verified, false);
});

test('fila: com o limite cheio, os seguintes esperam e sobem quando abre vaga', async () => {
    const cfg = await (await fetch(`${BASE}/api/config`)).json();
    const max = cfg.maxConcurrentTests;
    const socks = await Promise.all(Array.from({ length: max + 2 }, abrirWs));
    const estados = await Promise.all(socks.map((s) => new Promise((res) => {
        s.on('message', (d) => { const m = JSON.parse(d.toString()); if (m.type === 'slot-granted' || m.type === 'slot-wait') res(m.type); });
        s.send(JSON.stringify({ type: 'slot-request' }));
    })));
    assert.equal(estados.filter((s) => s === 'slot-granted').length, max);
    const esperando = socks[estados.indexOf('slot-wait')];
    const promovido = proximoJson(esperando, 'slot-granted');
    socks[estados.indexOf('slot-granted')].close();
    await promovido;
    socks.forEach((s) => s.close());
});

test('sem login: cota diária de testes por aparelho, com teto por IP', async () => {
    const outro = await subirServidor({ ANON_TESTS_PER_DAY: '2', ANON_TESTS_PER_IP_DAY: '3' });
    const url = outro.base.replace(/^http/, 'ws') + '/ws';
    const abrir = () => new Promise((res, rej) => { const s = new WebSocket(url); s.once('open', () => res(s)); s.once('error', rej); });
    const pedir = async (aparelho) => {
        const s = await abrir();
        const resposta = new Promise((res) => s.on('message', (d) => {
            const t = d.toString();
            if (t[0] === 'p') return;
            const m = JSON.parse(t);
            if (m.type === 'slot-granted' || m.type === 'slot-denied') res(m);
        }));
        s.send(JSON.stringify({ type: 'slot-request', aparelho }));
        const m = await resposta;
        if (m.type === 'slot-granted') s.send(JSON.stringify({ type: 'slot-release', token: m.token }));
        s.close();
        return m;
    };
    try {
        const a = 'aparelho-A-1234567890', b = 'aparelho-B-1234567890';
        assert.equal((await pedir(a)).type, 'slot-granted');
        assert.equal((await pedir(a)).type, 'slot-granted');
        const negado = await pedir(a);
        assert.equal(negado.type, 'slot-denied', 'o 3º teste do mesmo aparelho no dia é recusado');
        assert.equal(negado.code, 'limite');
        assert.match(negado.reason, /2 testes hoje sem conta/);
        assert.equal((await pedir(b)).type, 'slot-granted', 'outro aparelho no mesmo IP (CGNAT) ainda testa');
        assert.equal((await pedir('aparelho-C-1234567890')).type, 'slot-denied', 'o teto por IP segura quem troca de id');
    } finally { outro.parar(); }
});

test('ul-begin derruba download que ficou aberto (não prende conexão do navegador nem disputa a rede)', async () => {
    const s = await abrirWs();
    const total = 200 * 1024 * 1024;
    let sock;
    try {
        s.send(JSON.stringify({ type: 'slot-request' }));
        const v = await proximoJson(s, 'slot-granted');
        // socket cru e pausado: não lê nada, então os buffers enchem e o servidor fica esperando "drain"
        const { hostname, port } = new URL(BASE);
        sock = net.connect(Number(port), hostname);
        sock.on('error', () => {});
        await new Promise((res) => sock.once('connect', res));
        sock.write(`GET /api/download?bytes=${total}&t=${v.token} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
        sock.pause();
        await new Promise((r) => setTimeout(r, 500));
        s.send(JSON.stringify({ type: 'ul-begin', token: v.token }));
        await proximoJson(s, 'ul-ready');
        let n = 0;
        sock.on('data', (c) => { n += c.length; });
        const fechou = new Promise((res) => sock.once('close', () => res('fechou')));
        sock.resume();
        const fim = await Promise.race([fechou, new Promise((res) => setTimeout(() => res('aberto'), 8000))]);
        assert.equal(fim, 'fechou');
        assert.ok(n < total / 2, `o servidor devia ter cortado o download pendente, mas entregou ${n} de ${total} bytes`);
    } finally { if (sock) sock.destroy(); s.close(); }
});

test('upload repetido: vale a medida do servidor mais próxima da informada, nunca o número do cliente', () => {
    const m = () => ({ dlServed: 1e9, uploads: [{ mbps: 3 }, { mbps: 42 }, { mbps: 7 }] });
    // cliente repetiu o upload e mandou a melhor tentativa (a do meio)
    const a = { upload: 42, download: null, ping: 5 };
    verifyAgainstServer(a, m());
    assert.equal(a.upload, 42);
    // cliente forjou um valor alto: cai na medida real mais próxima, a maior que o servidor viu
    const b = { upload: 900, download: null, ping: 5 };
    const v = verifyAgainstServer(b, m());
    assert.equal(b.upload, 42);
    assert.equal(v.uploadFromClient, 900);
    // cliente perdeu os dois ul-result: recupera a melhor medida do servidor
    const c = { upload: null, download: null, ping: 5 };
    const vc = verifyAgainstServer(c, m());
    assert.equal(c.upload, 42);
    assert.equal(vc.uploadRecovered, true);
});

test('o servidor registra por qual mecanismo (fetch ou XHR) cada upload foi enviado', async () => {
    const s = await abrirWs();
    try {
        s.send(JSON.stringify({ type: 'slot-request' }));
        const v = await proximoJson(s, 'slot-granted');
        s.send(JSON.stringify({ type: 'ul-begin', token: v.token, via: 'xhr' }));
        await proximoJson(s, 'ul-ready');
        for (let i = 0; i < 4; i++) await fetch(`${BASE}/api/upload?t=${v.token}`, { method: 'POST', body: new Uint8Array(512 * 1024) });
        s.send(JSON.stringify({ type: 'ul-end', token: v.token, graceMs: 0 }));
        const r = await proximoJson(s, 'ul-result');
        assert.equal(r.via, 'xhr');
        assert.ok(r.totalBytes >= 2 * 1024 * 1024);
        // via desconhecida cai para fetch (nunca grava texto livre do cliente)
        s.send(JSON.stringify({ type: 'ul-begin', token: v.token, via: '<script>' }));
        await proximoJson(s, 'ul-ready');
        await fetch(`${BASE}/api/upload?t=${v.token}`, { method: 'POST', body: new Uint8Array(64 * 1024) });
        s.send(JSON.stringify({ type: 'ul-end', token: v.token, graceMs: 0 }));
        assert.equal((await proximoJson(s, 'ul-result')).via, 'fetch');
    } finally { s.close(); }
});

test('conferência guarda as tentativas de upload (mbps e mecanismo) para diagnóstico', () => {
    const v = verifyAgainstServer({ upload: 7, download: null, ping: 5 }, { dlServed: 1e9, uploads: [{ mbps: 1.84, via: 'fetch' }, { mbps: 7.04, via: 'xhr' }] });
    assert.deepEqual(v.uploadAttempts, [{ mbps: 1.8, via: 'fetch' }, { mbps: 7, via: 'xhr' }]);
});

test('ul-end derruba uploads pendentes na hora e dl-end corta downloads antes da pausa', async () => {
    const s = await abrirWs();
    let dlSock, ulSock;
    try {
        s.send(JSON.stringify({ type: 'slot-request' }));
        const v = await proximoJson(s, 'slot-granted');
        const { hostname, port } = new URL(BASE);

        // 1) dl-end derruba download preso imediatamente
        dlSock = net.connect(Number(port), hostname);
        dlSock.on('error', () => {});
        await new Promise((res) => dlSock.once('connect', res));
        dlSock.write(`GET /api/download?bytes=${100 * 1024 * 1024}&t=${v.token} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
        dlSock.pause();
        await new Promise((r) => setTimeout(r, 250));
        const dlFechou = new Promise((res) => dlSock.once('close', () => res('fechou')));
        s.send(JSON.stringify({ type: 'dl-end', token: v.token }));
        dlSock.resume();
        const dlFim = await Promise.race([
            dlFechou,
            new Promise((res) => setTimeout(() => res('aberto'), 4000)),
        ]);
        assert.equal(dlFim, 'fechou', 'dl-end deve cortar o download pendente');

        // 2) ul-end derruba POST de upload que ficou pela metade sem deixar conexão zumbi
        s.send(JSON.stringify({ type: 'ul-begin', token: v.token, via: 'xhr' }));
        await proximoJson(s, 'ul-ready');
        ulSock = net.connect(Number(port), hostname);
        ulSock.on('error', () => {});
        await new Promise((res) => ulSock.once('connect', res));
        const totalBody = 16 * 1024 * 1024;
        ulSock.write(`POST /api/upload?t=${v.token} HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: ${totalBody}\r\n\r\n`);
        ulSock.write(Buffer.alloc(256 * 1024, 9));
        await new Promise((r) => setTimeout(r, 200));
        const ulFechou = new Promise((res) => ulSock.once('close', () => res('fechou')));
        s.send(JSON.stringify({ type: 'ul-end', token: v.token, graceMs: 0 }));
        const ulRes = await proximoJson(s, 'ul-result');
        assert.ok(ulRes.totalBytes >= 256 * 1024, 'contou os bytes que chegaram antes de ul-end');
        const ulFim = await Promise.race([
            ulFechou,
            new Promise((res) => setTimeout(() => res('aberto'), 4000)),
        ]);
        assert.equal(ulFim, 'fechou', 'ul-end deve derrubar o upload pendente imediatamente');
    } finally {
        if (dlSock) dlSock.destroy();
        if (ulSock) ulSock.destroy();
        s.close();
    }
});

test('queda do WebSocket no meio do upload preserva a medição e /api/upload-finish recupera por HTTP', async () => {
    const s = await abrirWs();
    try {
        s.send(JSON.stringify({ type: 'hello' }));
        const { connId: cid } = await proximoJson(s, 'hello');
        s.send(JSON.stringify({ type: 'slot-request' }));
        const { token } = await proximoJson(s, 'slot-granted');

        // download rápido + dl-end
        const dl = await fetch(`${BASE}/api/download?bytes=${2 * 1024 * 1024}&t=${token}`);
        for await (const _ of dl.body) { /* consome */ }
        s.send(JSON.stringify({ type: 'dl-end', token }));

        // upload envia alguns blocos e o WS cai antes de ul-end
        s.send(JSON.stringify({ type: 'ul-begin', token, via: 'xhr' }));
        await proximoJson(s, 'ul-ready');
        for (let i = 0; i < 3; i++) {
            await fetch(`${BASE}/api/upload?t=${token}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/octet-stream' },
                body: Buffer.alloc(512 * 1024, 5),
            });
            await new Promise((r) => setTimeout(r, 80));
        }

        // derruba o WS abruptamente
        const fechado = new Promise((res) => s.once('close', res));
        s.terminate();
        await fechado;
        await new Promise((r) => setTimeout(r, 100));

        // fallback HTTP recupera a medida exata que o servidor congelou ao fechar o WS
        const rec = await fetch(`${BASE}/api/upload-finish?t=${encodeURIComponent(token)}&grace=0`, { method: 'POST' });
        assert.equal(rec.status, 200);
        const recData = await rec.json();
        assert.ok(recData.mbps > 0 && recData.totalBytes >= 3 * 512 * 1024, 'recupera mbps e bytes do servidor');
        assert.equal(recData.recovered, true);

        // token inválido no /api/upload-finish é recusado com 403
        const inv = await fetch(`${BASE}/api/upload-finish?t=token-inventado`, { method: 'POST' });
        assert.equal(inv.status, 403);

        // salvar o resultado com o connId original confere download E upload
        const save = await fetch(`${BASE}/api/results`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode: 'rapido', connId: cid, download: 50, dlWindowMs: 100, upload: recData.mbps, ping: 8, jitter: 1 }),
        });
        assert.equal(save.status, 201);
        const saved = await save.json();
        assert.equal(saved.verified, true, 'resultado continua conferido mesmo após queda do WS no upload');
        assert.ok(Math.abs(saved.upload - recData.mbps) < 1e-6);
    } finally {
        try { s.close(); } catch { /* já fechado */ }
    }
});

test('/api/upload-finish exige o mesmo IP do dono da vaga', async () => {
    const outro = await subirServidor({ TRUST_PROXY: '1' });
    const url = outro.base.replace(/^http/, 'ws') + '/ws';
    const s = await new Promise((res, rej) => {
        const w = new WebSocket(url, { headers: { 'X-Forwarded-For': '203.0.113.10' } });
        w.once('open', () => res(w));
        w.once('error', rej);
    });
    try {
        s.send(JSON.stringify({ type: 'slot-request' }));
        const { token } = await proximoJson(s, 'slot-granted');
        s.send(JSON.stringify({ type: 'ul-begin', token, via: 'xhr' }));
        await proximoJson(s, 'ul-ready');
        await fetch(`${outro.base}/api/upload?t=${token}`, {
            method: 'POST',
            headers: { 'X-Forwarded-For': '203.0.113.10', 'Content-Type': 'application/octet-stream' },
            body: Buffer.alloc(256 * 1024, 1),
        });
        await new Promise((r) => setTimeout(r, 80));
        await fetch(`${outro.base}/api/upload?t=${token}`, {
            method: 'POST',
            headers: { 'X-Forwarded-For': '203.0.113.10', 'Content-Type': 'application/octet-stream' },
            body: Buffer.alloc(256 * 1024, 1),
        });

        // outro IP tentando fechar/ler a vaga: 403
        const outroIp = await fetch(`${outro.base}/api/upload-finish?t=${token}&grace=0`, {
            method: 'POST', headers: { 'X-Forwarded-For': '203.0.113.99' },
        });
        assert.equal(outroIp.status, 403, 'outro IP não pode finalizar a vaga alheia');

        // mesmo IP consegue finalizar e ler a medida
        const mesmoIp = await fetch(`${outro.base}/api/upload-finish?t=${token}&grace=0`, {
            method: 'POST', headers: { 'X-Forwarded-For': '203.0.113.10' },
        });
        assert.equal(mesmoIp.status, 200);
        const body = await mesmoIp.json();
        assert.ok(body.mbps > 0 && body.totalBytes >= 512 * 1024);
    } finally {
        s.close();
        outro.parar();
    }
});

test('rodapé: todas as páginas usam o footer novo e a CSP libera só o domínio dele', async () => {
    const TAG = 'https://footer.davicjc.com/projetos/footer-terceiros/paulog&amp;davi.js';
    for (const p of ['/', '/privacidade.html', '/termos.html', '/como-medimos.html', '/entrar.html']) {
        const r = await fetch(`${BASE}${p}`);
        const t = await r.text();
        assert.equal(r.status, 200, p);
        assert.ok(t.includes(TAG), `${p} sem o footer novo`);
        assert.ok(!t.includes('recursos.cjc.pics'), `${p} ainda cita o footer antigo`);
    }
    const csp = (await fetch(`${BASE}/`)).headers.get('content-security-policy') || '';
    const scripts = (csp.match(/script-src ([^;]*)/) || [])[1] || '';
    assert.ok(scripts.includes('https://footer.davicjc.com'), 'CSP precisa liberar o script do footer novo');
    assert.ok(!csp.includes('recursos.cjc.pics'), 'CSP não deve mais liberar o domínio antigo');
});
