// Rotas do WhatsApp.
//
// Administração (/api/admin/zap…): conectar por QR code, desconectar, escolher
// os grupos e contatos permitidos e o destino padrão. Conectar, desconectar e
// mudar destinos pedem a senha de novo (o QR dá acesso à conta do WhatsApp).
//
// Técnico (/api/tecnico/zap…): ver a prévia e enviar um teste guardado, com fotos
// (cada uma pode levar um texto curto do técnico), para um dos
// destinos permitidos. O texto é montado AQUI, a partir do teste no banco
// (nunca um texto livre do navegador), e o técnico só escolhe entre os
// destinos que a administração liberou: o WhatsApp da empresa não vira
// disparador de mensagens. As fotos não são gravadas: vão da memória para o
// WhatsApp. A auditoria registra quem enviou o quê para onde (sem as fotos).

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readJsonBody, sendJson } from './util.js';
import { jidValido } from './zap.js';

const err = (status, message, code) => Object.assign(new Error(message), { status, code });
const MAX_FOTOS = 6;
const MAX_FOTO = 3 * 1024 * 1024;
const MAX_MINIATURA = 24 * 1024;
const MAX_TEXTO_FOTO = 300;
// texto digitado pelo técnico: sem espaços nas pontas e cortado no limite; `umaLinha`
// junta quebras de linha (a legenda da foto fica com a contagem em cima e o texto embaixo)
const textoLivre = (v, max, umaLinha = false) => {
    if (typeof v !== 'string') return null;
    const limpo = (umaLinha ? v.replace(/\s+/g, ' ') : v).trim().slice(0, max);
    return limpo || null;
};
const ehJpeg = (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;

function base64(valor, max) {
    if (typeof valor !== 'string') return null;
    const limpo = valor.replace(/^data:image\/jpeg;base64,/, '');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(limpo) || limpo.length > Math.ceil(max * 4 / 3) + 4) return null;
    const b = Buffer.from(limpo, 'base64');
    return b.length && b.length <= max && ehJpeg(b) ? b : null;
}

export function createZapRoutes({ authn, users, store, zap, config, siteOrigin, createRateLimiter, log = console }) {
    const envios = createRateLimiter({ max: 30, windowMs: 60 * 60_000 });
    const previas = createRateLimiter({ max: 120, windowMs: 60 * 60_000 });
    let relatorio = null;
    const modulo = async () => (relatorio = relatorio || await import(pathToFileURL(path.join(config.staticDir, 'js/ui/relatorio.js')).href));
    const quem = (p) => ({ uid: p.id, email: p.email, name: p.name });

    /**
     * Monta o envio (texto principal + legendas das fotos) a partir do teste no
     * banco. Usada pela prévia e pelo envio, para a prévia mostrar exatamente o
     * que vai sair. Não grava nada: quem envia é que guarda o atendimento.
     * Na prévia as fotos vêm sem imagem (só a quantidade e o texto de cada uma).
     */
    async function montarEnvio(body, profile, req, previa) {
        const t = typeof body.teste === 'string' && /^[0-9A-Za-z]{15}$/.test(body.teste) ? store.get(body.teste) : null;
        if (!t) throw err(404, 'Teste não encontrado.');
        const { destinos } = zap.destinos();
        const destino = destinos.find((d) => d.jid === body.destino);
        if (!destino) throw err(400, 'Escolha um dos destinos liberados pela administração.');
        const fotos = Array.isArray(body.fotos) ? body.fotos : [];
        if (fotos.length > MAX_FOTOS) throw err(400, `No máximo ${MAX_FOTOS} fotos por envio.`);
        // dados do atendimento: os da janela de envio valem (e ficam guardados no teste)
        const veio = body.atendimento && typeof body.atendimento === 'object' ? body.atendimento : {};
        const planoVeio = Number(veio.plano);
        const salvo = t.atendimento || {};
        const at = {
            cliente: textoLivre(veio.cliente, 80) ?? salvo.cliente ?? null,
            plano: Number.isFinite(planoVeio) && planoVeio > 0 && planoVeio <= 100_000 ? Math.round(planoVeio) : salvo.plano ?? null,
            obs: textoLivre(veio.obs, 500) ?? textoLivre(body.obs, 500) ?? salvo.obs ?? null,
            codigo: /^\d{1,9}$/.test(String(veio.codigo ?? '')) ? Number(veio.codigo) : salvo.codigo ?? null,
        };
        const temAt = at.cliente || at.plano || at.obs || at.codigo != null;
        const mudouAt = temAt && JSON.stringify(at) !== JSON.stringify(t.atendimento || null);
        const teste = { ...t, atendimento: temAt ? at : null };
        const ocultar = zap.ocultar();
        const imagens = fotos.map((f, i) => {
            // texto opcional do técnico para esta foto: vai abaixo da contagem, numa linha só
            const texto = textoLivre(f && f.texto, MAX_TEXTO_FOTO, true);
            const legenda = `📸 *Foto ${i + 1} de ${fotos.length}* · \`${t.protocol}\`${at.cliente && !ocultar.includes('atendimento') ? ` · ${at.cliente}` : ''}${texto ? `\n${texto}` : ''}`;
            if (previa) return { legenda, texto };
            const imagem = base64(f && f.imagem, MAX_FOTO);
            if (!imagem) throw err(400, `A foto ${i + 1} não é uma imagem JPEG válida (ou passa de 3 MB).`);
            const mini = base64(f && f.miniatura, MAX_MINIATURA);
            return { imagem: imagem.toString('base64'), miniatura: mini ? mini.toString('base64') : null, legenda, texto };
        });
        const link = `${siteOrigin(req)}/r/${t.id}`;
        const mensagem = (await modulo()).textoZap(teste, {
            link, plano: at.plano || null, empresa: config.serverName || 'Audicom Telecom', tom: 'tecnico', ocultar,
            envio: { por: `${profile.name} (${profile.email})`, conta: t.user ? `${t.user.name || '–'} (${t.user.email || '–'})` : null, fotos: imagens.length },
        });
        return { t, destino, at, mudouAt, imagens, mensagem };
    }

    return async function handleZap(req, res, url, ip) {
        const p = url.pathname;
        const m = req.method;

        // ---------- administração ----------
        if (p === '/api/admin/zap' || p.startsWith('/api/admin/zap/')) {
            const { sess, profile } = authn.requireAdmin(req, ip);
            if (p === '/api/admin/zap' && m === 'GET') return sendJson(res, 200, { ...zap.estado(), ...zap.destinos(), ocultar: zap.ocultar(), partes: (await modulo()).PARTES_MSG, senhaAtiva: zap.senhaAtiva() }), true;
            if (p === '/api/admin/zap/senha' && m === 'POST') {
                const body = await readJsonBody(req, 1024);
                const ativa = body.ativa === true;
                if (ativa) authn.requireRecentLogin(sess); // desligar é imediato; ligar pede a senha
                zap.salvarSenhaAtiva(ativa);
                users.audit({ actor: quem(profile), action: ativa ? 'ligou a recuperação de senha pelo WhatsApp' : 'desligou a recuperação de senha pelo WhatsApp', ip });
                return sendJson(res, 200, { senhaAtiva: zap.senhaAtiva() }), true;
            }
            if (p === '/api/admin/zap/mensagem' && m === 'POST') {
                const body = await readJsonBody(req, 4 * 1024);
                const validas = new Set((await modulo()).PARTES_MSG.map(([k]) => k));
                const ocultar = [...new Set((Array.isArray(body.ocultar) ? body.ocultar : []).filter((k) => validas.has(k)))];
                zap.salvarOcultar(ocultar);
                users.audit({ actor: quem(profile), action: 'alterou o que vai na mensagem do WhatsApp', detail: { ocultar }, ip });
                return sendJson(res, 200, { ocultar }), true;
            }
            if (p === '/api/admin/zap/conectar' && m === 'POST') {
                authn.requireRecentLogin(sess);
                zap.conectar();
                users.audit({ actor: quem(profile), action: 'iniciou a conexão do WhatsApp', ip });
                return sendJson(res, 200, zap.estado()), true;
            }
            if (p === '/api/admin/zap/desconectar' && m === 'POST') {
                authn.requireRecentLogin(sess);
                await zap.desconectar();
                users.audit({ actor: quem(profile), action: 'desconectou o WhatsApp', ip });
                return sendJson(res, 200, zap.estado()), true;
            }
            if (p === '/api/admin/zap/grupos' && m === 'GET') return sendJson(res, 200, { grupos: await zap.grupos() }), true;
            if (p === '/api/admin/zap/contato' && m === 'POST') {
                const body = await readJsonBody(req, 1024);
                let numero = String(body.numero || '').replace(/\D/g, '');
                if (numero.length === 10 || numero.length === 11) numero = '55' + numero; // número brasileiro sem o 55
                if (numero.length < 12 || numero.length > 15) throw err(400, 'Número inválido. Use DDD + número, por exemplo (34) 99999-9999.');
                const r = await zap.contato(numero);
                if (!r) throw err(404, 'Esse número não tem WhatsApp.');
                return sendJson(res, 200, { jid: r.jid }), true;
            }
            if (p === '/api/admin/zap/destinos' && m === 'POST') {
                authn.requireRecentLogin(sess);
                const body = await readJsonBody(req, 16 * 1024);
                const lista = Array.isArray(body.destinos) ? body.destinos.slice(0, 20) : [];
                const destinos = [];
                for (const d of lista) {
                    if (!d || !jidValido(d.jid)) throw err(400, 'Destino inválido.');
                    const nome = String(d.nome || '').trim().slice(0, 80) || 'Sem nome';
                    if (!destinos.some((x) => x.jid === d.jid)) destinos.push({ jid: d.jid, nome, tipo: d.jid.endsWith('@g.us') ? 'grupo' : 'contato' });
                }
                const padrao = destinos.some((d) => d.jid === body.padrao) ? body.padrao : (destinos[0] ? destinos[0].jid : null);
                zap.salvarDestinos(destinos, padrao);
                users.audit({ actor: quem(profile), action: 'alterou os destinos do WhatsApp', detail: { destinos: destinos.map((d) => d.nome), padrao: (destinos.find((d) => d.jid === padrao) || {}).nome || null }, ip });
                return sendJson(res, 200, zap.destinos()), true;
            }
            if (p === '/api/admin/zap/teste' && m === 'POST') {
                const { padrao, destinos } = zap.destinos();
                if (!padrao) throw err(400, 'Escolha um destino padrão primeiro.');
                await zap.enviar(padrao, `✅ Speed Teste Audicom conectado. Mensagem de teste enviada por ${profile.name}.`);
                users.audit({ actor: quem(profile), action: 'enviou mensagem de teste no WhatsApp', detail: { destino: (destinos.find((d) => d.jid === padrao) || {}).nome }, ip });
                return sendJson(res, 200, { ok: true }), true;
            }
            throw err(404, 'rota não encontrada');
        }

        // ---------- técnico ----------
        if (p === '/api/tecnico/zap' && m === 'GET') {
            authn.requireTecnico(req, ip);
            const { destinos, padrao } = zap.destinos();
            return sendJson(res, 200, { pronto: zap.pronto(), estado: zap.estado().estado, destinos, padrao }), true;
        }
        if ((p === '/api/tecnico/zap/enviar' || p === '/api/tecnico/zap/previa') && m === 'POST') {
            const { profile } = authn.requireTecnico(req, ip);
            const previa = p.endsWith('/previa');
            if (!(previa ? previas : envios).take(profile.id)) throw err(429, previa ? 'Muitas prévias seguidas. Aguarde um pouco.' : 'Muitos envios na última hora. Aguarde um pouco.');
            const body = await readJsonBody(req, previa ? 64 * 1024 : 26 * 1024 * 1024);
            const e = await montarEnvio(body, profile, req, previa);
            // prévia: o mesmo texto e as mesmas legendas que vão sair, sem enviar nem guardar nada
            if (previa) return sendJson(res, 200, { destino: e.destino.nome, mensagem: e.mensagem, legendas: e.imagens.map((f) => f.legenda) }), true;
            if (e.mudouAt) store.setAtendimento(e.t.id, e.at);
            await zap.enviar(e.destino.jid, e.mensagem, e.imagens);
            const comTexto = e.imagens.filter((f) => f.texto).length;
            users.audit({ actor: quem(profile), action: 'enviou teste para o WhatsApp', detail: { protocolo: e.t.protocol, destino: e.destino.nome, fotos: e.imagens.length, fotosComTexto: comTexto, cliente: e.at.cliente || null }, ip });
            log.info(`[whatsapp] ${e.t.protocol} enviado para "${e.destino.nome}" por ${profile.email} (${e.imagens.length} foto(s)${comTexto ? `, ${comTexto} com texto` : ''})`);
            return sendJson(res, 200, { ok: true, destino: e.destino.nome, fotos: e.imagens.length }), true;
        }
        return false;
    };
}
