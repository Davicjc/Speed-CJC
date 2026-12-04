import crypto from 'node:crypto';
import { sendJson } from './util.js';

// 8 MiB de bytes aleatórios gerados uma vez: incompressíveis (nenhum proxy ou
// modem "acelera" o teste comprimindo zeros) e sem custo de CPU por cliente.
const POOL = crypto.randomFillSync(Buffer.allocUnsafe(8 * 1024 * 1024));
const CHUNK = 1024 * 1024;

export const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '600',
};

const UPLOAD_IDLE_MS = 15_000;

export function handleDownload(req, res, url, slots, maxBytes) {
    const session = slots.get(url.searchParams.get('t'));
    if (!session) return sendJson(res, 403, { error: 'vaga de teste inválida ou expirada' }, CORS);

    req.socket?.setNoDelay(true);
    const requested = Number.parseInt(url.searchParams.get('bytes') || '', 10);
    const total = Number.isFinite(requested) ? Math.min(Math.max(requested, 1), maxBytes) : 25 * 1024 * 1024;

    res.writeHead(200, {
        ...CORS,
        'Content-Type': 'application/octet-stream',
        'Content-Length': total,
        'Cache-Control': 'no-store, no-transform',
        'X-Content-Type-Options': 'nosniff',
    });

    let remaining = total;
    let offset = crypto.randomInt(0, POOL.length - CHUNK);
    let closed = false;
    session.downloads.add(res);
    res.on('close', () => { closed = true; session.downloads.delete(res); });

    const pump = () => {
        while (remaining > 0 && !closed) {
            const n = Math.min(CHUNK, remaining);
            if (offset + n > POOL.length) offset = 0;
            const ok = res.write(POOL.subarray(offset, offset + n));
            offset += n;
            remaining -= n;
            session.dlBytes += n;
            if (!ok) { res.once('drain', pump); return; }
        }
        if (!closed) res.end();
    };
    pump();
}

export function handleUpload(req, res, url, slots, maxBytes) {
    const session = slots.get(url.searchParams.get('t'));
    if (!session) {
        req.on('error', () => {});
        sendJson(res, 403, { error: 'vaga de teste inválida ou expirada' }, { ...CORS, Connection: 'close' });
        res.once('finish', () => setTimeout(() => req.destroy(), 50).unref());
        return;
    }
    req.socket?.setNoDelay(true);

    // Se o upload desta geração já foi encerrado, responde de imediato e fecha
    // sem deixar pedido atrasado ocupando o limite de conexões do navegador.
    if (session.ul && session.ul.endAt != null) {
        req.on('error', () => {});
        sendJson(res, 200, { bytes: 0, ended: true }, { ...CORS, Connection: 'close' });
        res.once('finish', () => setTimeout(() => req.destroy(), 50).unref());
        return;
    }

    const gen = session.ulGen;
    let received = 0;
    let done = false;
    session.uploads.add(req);

    const idle = setTimeout(() => {
        if (!done) req.destroy();
    }, UPLOAD_IDLE_MS);
    idle.unref();

    const cleanup = () => {
        if (done) return;
        done = true;
        clearTimeout(idle);
        session.uploads.delete(req);
    };

    req.on('data', (chunk) => {
        idle.refresh();
        received += chunk.length;
        session.ulAdd(chunk.length, gen);
        if (received > maxBytes) { cleanup(); req.destroy(); }
    });
    req.on('end', () => {
        cleanup();
        if (!res.writableEnded) sendJson(res, 200, { bytes: received }, CORS);
    });
    req.on('close', cleanup);
    req.on('error', cleanup);
}

/**
 * Fallback HTTP para fechar o upload quando o WebSocket caiu ou atrasou no
 * bufferbloat. Autenticado pelo token secreto da vaga + mesmo IP do cliente;
 * devolve sempre a medida autoritativa do servidor.
 */
export function handleUploadFinish(req, res, url, slots, measurements, ip) {
    req.on('error', () => {});
    const token = url.searchParams.get('t');
    const grace = Math.min(Math.max(Number(url.searchParams.get('grace')) || 0, 0), 10_000);
    const session = slots.get(token);

    if (!session) {
        const cached = slots.getFinished(token, ip);
        if (cached) return sendJson(res, 200, { ...cached, recovered: true }, CORS);
        sendJson(res, 403, { error: 'vaga de teste inválida ou expirada' }, { ...CORS, Connection: 'close' });
        res.once('finish', () => setTimeout(() => req.destroy(), 50).unref());
        return;
    }
    if (!session.ip || session.ip !== ip) {
        sendJson(res, 403, { error: 'vaga de teste inválida ou expirada' }, { ...CORS, Connection: 'close' });
        res.once('finish', () => setTimeout(() => req.destroy(), 50).unref());
        return;
    }

    const result = session.ulFinish(grace);
    if (result && session.ulRecordedGen !== session.ulGen) {
        session.ulRecordedGen = session.ulGen;
        if (session.connId) measurements.addUpload(session.connId, result);
        slots.saveFinished(token, session.ip, result);
    }
    session.closeUploads();
    return sendJson(res, 200, result || { error: 'nenhum byte recebido' }, CORS);
}
