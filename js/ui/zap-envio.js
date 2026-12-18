// "Enviar para o Zap" (técnico e administração): manda um teste guardado, com
// fotos, para um dos destinos que a administração liberou. O texto é montado
// no servidor; daqui só vão o teste, o destino, a observação e as fotos (cada
// uma com um texto opcional). Antes de enviar, a janela mostra a conferência:
// a prévia que o servidor montou, com Voltar e Enviar.
//
// As fotos são redesenhadas aqui antes de sair (no máximo 1600 px, JPEG): ficam
// leves para enviar pelo celular e perdem os dados escondidos da câmera, como
// a posição GPS (LGPD).

import { api } from '../core/auth.js';
import { ICON } from '../core/icons.js';
import { esc, evento, storage, store, toast } from '../core/util.js';

const MAX_FOTOS = 6;
const MAX_TEXTO_FOTO = 300; // mesmo limite do servidor (routes-zap.js)
const CHAVE_DESTINO = 'speedcjc.zap-destino'; // último grupo usado neste aparelho

function blobBase64(blob) {
    return new Promise((ok, falha) => {
        const r = new FileReader();
        r.onload = () => ok(String(r.result).split(',')[1]);
        r.onerror = () => falha(new Error('não foi possível ler a foto'));
        r.readAsDataURL(blob);
    });
}

async function redesenhar(bmp, lado, qualidade) {
    const escala = Math.min(1, lado / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(bmp.width * escala));
    c.height = Math.max(1, Math.round(bmp.height * escala));
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    return new Promise((ok) => c.toBlob(ok, 'image/jpeg', qualidade));
}

/** Foto pronta para enviar: JPEG reduzido (sem metadados) + miniatura + amostra para a tela. */
async function prepararFoto(arquivo) {
    const bmp = await createImageBitmap(arquivo, { imageOrientation: 'from-image' });
    let qualidade = 0.82;
    let grande = await redesenhar(bmp, 1600, qualidade);
    while (grande.size > 2.8 * 1024 * 1024 && qualidade > 0.4) { qualidade -= 0.15; grande = await redesenhar(bmp, 1600, qualidade); }
    const mini = await redesenhar(bmp, 96, 0.6);
    const amostra = await redesenhar(bmp, 480, 0.7); // só para a tela (lista e conferência)
    bmp.close && bmp.close();
    return { imagem: await blobBase64(grande), miniatura: await blobBase64(mini), previa: URL.createObjectURL(amostra), tamanho: grande.size };
}

/**
 * Texto do WhatsApp em HTML, para a prévia: *negrito*, _itálico_, ~riscado~,
 * `código` e linhas de citação (> ). Escapa tudo antes de formatar.
 */
function formatarZap(texto) {
    const linha = (l) => esc(l)
        .replace(/```([^`]+)```/g, '<code>$1</code>')
        .replace(/`([^`\n]+)`/g, '<code>$1</code>')
        .replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s.,;:!?)])/g, '$1<strong>$2</strong>')
        .replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s.,;:!?)])/g, '$1<em>$2</em>')
        .replace(/(^|[\s(])~([^~\n]+)~(?=$|[\s.,;:!?)])/g, '$1<s>$2</s>');
    return String(texto || '').split('\n').map((l) => (l.startsWith('&gt; ') || l.startsWith('> ')
        ? `<span class="zap-cita">${linha(l.replace(/^> /, ''))}</span>`
        : `<span>${linha(l) || '&nbsp;'}</span>`)).join('');
}

// Os destinos liberados mudam pouco: busca uma vez e reaproveita por 1 minuto,
// para a janela abrir na hora (o teste chama preparar() assim que termina).
let infoCache = null;
export function prepararEnvioZap() {
    if (!infoCache || Date.now() - infoCache.em > 60_000) {
        const p = api('/api/tecnico/zap');
        infoCache = { em: Date.now(), p };
        p.catch(() => { infoCache = null; });
    }
    return infoCache.p;
}

/** Abre a janela de envio para o teste `t` (precisa de id e protocolo). */
export async function abrirEnvioZap(t) {
    let info;
    try { info = await prepararEnvioZap(); } catch (e) { toast(e.message, 'ruim'); return; }
    const d = document.createElement('dialog');
    d.className = 'modal zap-modal';
    document.body.appendChild(d);
    const fotos = [];
    d.addEventListener('close', () => { fotos.forEach((f) => URL.revokeObjectURL(f.previa)); d.remove(); });

    if (!info.pronto) {
        d.innerHTML = `<div class="modal-corpo"><h2>Enviar para o Zap</h2>
            <p>${info.estado !== 'conectado' ? 'O WhatsApp da empresa não está conectado.' : 'Nenhum grupo ou contato foi liberado ainda.'} Um administrador resolve em <strong>Administração → WhatsApp</strong>.</p>
            <div class="modal-acoes"><button type="button" class="botao botao-primario" data-fechar>Entendi</button></div></div>`;
        d.querySelector('[data-fechar]').addEventListener('click', () => d.close());
        d.showModal();
        return;
    }

    const at = t.atendimento || {};
    const ultimo = storage(CHAVE_DESTINO, null);
    const escolhido = info.destinos.some((x) => x.jid === ultimo) ? ultimo : (info.padrao || info.destinos[0].jid);
    const comGps = t.place && t.place.source === 'aparelho';
    const semCliente = !at.cliente;
    d.innerHTML = `<div class="zap-tela" data-tela="editar">
        <div class="zap-topo">
            <h2>${ICON.whatsapp}Enviar para o Zap</h2>
            <button type="button" class="zap-x" data-fechar aria-label="Fechar">${ICON.x}</button>
        </div>
        <form class="zap-form" novalidate>
            <div class="zap-resumo">
                <div><strong id="zap-resumo-cliente">${esc(at.cliente || 'Cliente não informado')}</strong>
                    <span>${at.codigo != null ? `Código ${esc(String(at.codigo))} · ` : ''}<span id="zap-resumo-plano">${at.plano ? `${esc(String(at.plano))} Mbps · ` : ''}</span>${esc(t.protocol || '')}</span></div>
                <button type="button" class="zap-link" data-editar aria-expanded="${semCliente}" aria-controls="zap-editar">${semCliente ? 'Fechar' : 'Mudar'}</button>
            </div>
            <div class="zap-campos" id="zap-editar" ${semCliente ? '' : 'hidden'}>
                <div class="campo"><label for="zap-cliente">Cliente (nome, código ou contrato)</label>
                    <input class="entrada" id="zap-cliente" maxlength="80" autocomplete="off" value="${esc(at.cliente || '')}"></div>
                <div class="campo"><label for="zap-plano">Plano (Mbps)</label>
                    <input class="entrada" id="zap-plano" type="number" min="1" max="100000" inputmode="numeric" autocomplete="off" placeholder="Ex.: 500" value="${at.plano ? esc(String(at.plano)) : ''}"></div>
            </div>

            <fieldset class="zap-passo">
                <legend><span class="zap-num">1</span>Para onde vai?</legend>
                <div class="zap-opcoes">${info.destinos.map((x) => `<label class="zap-opcao" title="${esc(x.nome)}"><input type="radio" name="zap-destino" value="${esc(x.jid)}" ${x.jid === escolhido ? 'checked' : ''}><span>${x.tipo === 'grupo' ? ICON.users : ICON.user}<b>${esc(x.nome)}</b><i>${x.tipo === 'grupo' ? 'Grupo' : 'Contato'}</i></span></label>`).join('')}</div>
            </fieldset>

            <fieldset class="zap-passo">
                <legend><span class="zap-num">2</span>Fotos <small>(se quiser, até ${MAX_FOTOS})</small></legend>
                <p class="zap-dica" id="zap-dica-fotos" hidden>Cada foto vai numa mensagem com a contagem (Foto 1 de 3). Se quiser, escreva o que ela mostra.</p>
                <ol class="zap-fotos-lista" id="zap-fotos"></ol>
                <label class="zap-foto-botao" id="zap-foto-botao">${ICON.plus}<span>Tirar ou escolher foto</span>
                    <input type="file" accept="image/*" multiple id="zap-arquivos"></label>
            </fieldset>

            <fieldset class="zap-passo">
                <legend><span class="zap-num">3</span><label for="zap-obs">O que foi feito?</label> <small>(se quiser)</small></legend>
                <textarea class="entrada" id="zap-obs" rows="3" maxlength="500" placeholder="Escreva aqui. Ex.: troquei o conector, Wi-Fi 5 GHz na sala">${esc(at.obs || '')}</textarea>
            </fieldset>

            <div class="zap-rodape">
                <p class="zap-gps ${comGps ? 'ok' : ''}">${ICON.pin}<span>${comGps ? `Vai com a localização do aparelho (${esc(t.place.label)})` : 'Sem a localização do aparelho'}</span></p>
                <p class="erro-campo" role="alert" hidden></p>
                <button type="submit" class="botao zap-enviar-grande" id="zap-revisar">Revisar o envio${ICON.chevronRight}</button>
            </div>
        </form>
    </div>
    <div class="zap-tela" data-tela="conferir" hidden>
        <div class="zap-topo">
            <h2 tabindex="-1" id="zap-titulo-conferir">Confira antes de enviar</h2>
            <button type="button" class="zap-x" data-fechar aria-label="Fechar">${ICON.x}</button>
        </div>
        <p class="zap-para" id="zap-para"></p>
        <div class="zap-chat" id="zap-chat" tabindex="0" aria-label="Mensagens que vão ser enviadas"></div>
        <div class="zap-rodape">
            <p class="erro-campo" role="alert" hidden></p>
            <div class="zap-decidir">
                <button type="button" class="botao zap-voltar" data-voltar>${ICON.chevronLeft}Voltar e mudar</button>
                <button type="button" class="botao zap-enviar-grande" id="zap-enviar">${ICON.whatsapp}Enviar agora</button>
            </div>
        </div>
    </div>`;

    const telaEditar = d.querySelector('[data-tela="editar"]');
    const telaConferir = d.querySelector('[data-tela="conferir"]');
    const erroEditar = telaEditar.querySelector('.erro-campo');
    const erroConferir = telaConferir.querySelector('.erro-campo');
    const mostrarErro = (el, msg) => { el.textContent = msg; el.hidden = !msg; };

    // os textos de cada foto ficam guardados no próprio objeto da foto: tirar uma
    // foto ou voltar da conferência não apaga o que já foi escrito nas outras
    const desenharFotos = () => {
        d.querySelector('#zap-fotos').innerHTML = fotos.map((f, i) => `<li class="zap-foto">
            <img src="${f.previa}" alt="Foto ${i + 1}">
            <div class="zap-foto-texto">
                <label for="zap-foto-${i}">Foto ${i + 1} de ${fotos.length} <small>· texto opcional</small></label>
                <input class="entrada" id="zap-foto-${i}" data-texto="${i}" maxlength="${MAX_TEXTO_FOTO}" autocomplete="off" placeholder="Ex.: ONU nova instalada na sala" value="${esc(f.texto || '')}">
            </div>
            <button type="button" class="zap-foto-tirar" data-tirar="${i}" aria-label="Tirar a foto ${i + 1}" title="Tirar esta foto">${ICON.trash}</button>
        </li>`).join('');
        d.querySelector('#zap-dica-fotos').hidden = !fotos.length;
        d.querySelector('#zap-foto-botao span').textContent = fotos.length ? `Mais uma foto (${fotos.length} de ${MAX_FOTOS})` : 'Tirar ou escolher foto';
        d.querySelector('#zap-foto-botao').hidden = fotos.length >= MAX_FOTOS;
    };
    const dados = (comImagens) => ({
        teste: t.id,
        destino: (d.querySelector('input[name="zap-destino"]:checked') || {}).value,
        atendimento: { cliente: d.querySelector('#zap-cliente').value, plano: d.querySelector('#zap-plano').value ? Number(d.querySelector('#zap-plano').value) : null, obs: d.querySelector('#zap-obs').value, codigo: at.codigo ?? null },
        fotos: fotos.map((f) => (comImagens ? { imagem: f.imagem, miniatura: f.miniatura, texto: f.texto || '' } : { texto: f.texto || '' })),
    });
    // "Enviar agora" fica onde estava "Revisar": um clique duplo apressado não
    // pode virar envio sem conferir, então ele só vale um instante depois
    let conferenciaEm = 0;
    const trocarTela = (conferir) => {
        telaEditar.hidden = conferir;
        telaConferir.hidden = !conferir;
        d.scrollTop = 0;
        if (conferir) { conferenciaEm = performance.now(); d.querySelector('#zap-titulo-conferir').focus(); } else d.querySelector('#zap-revisar').focus();
    };

    d.querySelectorAll('[data-fechar]').forEach((b) => b.addEventListener('click', () => d.close()));
    d.querySelector('[data-editar]').addEventListener('click', (e) => {
        const caixa = d.querySelector('#zap-editar');
        caixa.hidden = !caixa.hidden;
        e.currentTarget.textContent = caixa.hidden ? 'Mudar' : 'Fechar';
        e.currentTarget.setAttribute('aria-expanded', String(!caixa.hidden));
        if (!caixa.hidden) d.querySelector('#zap-cliente').focus();
    });
    d.querySelector('#zap-cliente').addEventListener('input', (e) => { d.querySelector('#zap-resumo-cliente').textContent = e.target.value.trim() || 'Cliente não informado'; });
    d.querySelector('#zap-plano').addEventListener('input', (e) => { d.querySelector('#zap-resumo-plano').textContent = e.target.value ? `${e.target.value} Mbps · ` : ''; });
    d.querySelector('#zap-fotos').addEventListener('input', (e) => {
        const i = e.target.dataset.texto;
        if (i != null && fotos[i]) fotos[i].texto = e.target.value;
    });
    d.querySelector('#zap-fotos').addEventListener('click', (e) => {
        const b = e.target.closest('[data-tirar]');
        if (!b) return;
        const [f] = fotos.splice(Number(b.dataset.tirar), 1);
        if (f) URL.revokeObjectURL(f.previa);
        desenharFotos();
    });
    d.querySelector('#zap-arquivos').addEventListener('change', async (e) => {
        const arquivos = [...e.target.files].slice(0, MAX_FOTOS - fotos.length);
        e.target.value = '';
        if (!arquivos.length) { toast(`No máximo ${MAX_FOTOS} fotos.`, 'info'); return; }
        const rotulo = d.querySelector('#zap-foto-botao span');
        rotulo.textContent = 'Preparando a foto…';
        for (const a of arquivos) {
            try { fotos.push({ ...(await prepararFoto(a)), texto: '' }); } catch { toast(`Não deu para usar "${a.name}". Envie uma foto (JPEG, PNG ou similar).`, 'ruim'); }
        }
        desenharFotos();
    });

    // 1º passo: o servidor monta a prévia (o mesmo texto que vai sair), sem enviar nada
    d.querySelector('form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const corpo = dados(false);
        if (!corpo.destino) { mostrarErro(erroEditar, 'Escolha para onde vai.'); return; }
        const botao = d.querySelector('#zap-revisar');
        botao.disabled = true;
        botao.innerHTML = '<span class="giro" aria-hidden="true"></span>Montando a prévia…';
        mostrarErro(erroEditar, '');
        try {
            const r = await api('/api/tecnico/zap/previa', { method: 'POST', body: corpo });
            const total = 1 + r.legendas.length;
            d.querySelector('#zap-para').innerHTML = `Vai para <strong>${esc(r.destino)}</strong> · ${total} ${total === 1 ? 'mensagem' : 'mensagens'}`;
            d.querySelector('#zap-chat').innerHTML = `<div class="zap-balao zap-balao-texto recolhido"><div class="zap-balao-corpo">${formatarZap(r.mensagem)}</div><button type="button" class="zap-ver-tudo" data-ver-tudo aria-expanded="false">Ver a mensagem inteira</button></div>`
                + r.legendas.map((leg, i) => `<div class="zap-balao zap-balao-foto"><img src="${fotos[i].previa}" alt="Foto ${i + 1}"><div>${formatarZap(leg)}</div></div>`).join('');
            mostrarErro(erroConferir, '');
            trocarTela(true);
            // relatório curto: não precisa do "ver inteira"
            const balao = d.querySelector('.zap-balao-texto');
            if (balao.querySelector('.zap-balao-corpo').scrollHeight <= balao.querySelector('.zap-balao-corpo').clientHeight + 4) balao.classList.remove('recolhido'), balao.querySelector('[data-ver-tudo]').remove();
        } catch (err) {
            mostrarErro(erroEditar, err.message);
        } finally {
            botao.disabled = false;
            botao.innerHTML = `Revisar o envio${ICON.chevronRight}`;
        }
    });
    d.querySelector('[data-voltar]').addEventListener('click', () => trocarTela(false));
    d.querySelector('#zap-chat').addEventListener('click', (e) => {
        const b = e.target.closest('[data-ver-tudo]');
        if (!b) return;
        const aberto = b.closest('.zap-balao').classList.toggle('recolhido') === false;
        b.textContent = aberto ? 'Mostrar menos' : 'Ver a mensagem inteira';
        b.setAttribute('aria-expanded', String(aberto));
    });

    // 2º passo: enviar de verdade
    d.querySelector('#zap-enviar').addEventListener('click', async () => {
        if (performance.now() - conferenciaEm < 600) return;
        const corpo = dados(true);
        const botao = d.querySelector('#zap-enviar');
        const voltar = d.querySelector('[data-voltar]');
        botao.disabled = true;
        voltar.disabled = true;
        botao.innerHTML = `<span class="giro" aria-hidden="true"></span>${fotos.length ? `Enviando o teste e ${fotos.length === 1 ? 'a foto' : `${fotos.length} fotos`}…` : 'Enviando…'}`;
        mostrarErro(erroConferir, '');
        try {
            const r = await api('/api/tecnico/zap/enviar', { method: 'POST', body: corpo });
            store(CHAVE_DESTINO, corpo.destino);
            toast(`Enviado para ${r.destino}${r.fotos ? `, com ${r.fotos} foto(s)` : ''}.`, 'ok');
            evento('share', { method: 'whatsapp-empresa', content_type: 'teste-tecnico' });
            d.close();
        } catch (err) {
            mostrarErro(erroConferir, err.message);
            botao.disabled = false;
            voltar.disabled = false;
            botao.innerHTML = `${ICON.whatsapp}Tentar de novo`;
        }
    });
    d.showModal();
    if (semCliente && !matchMedia('(hover: none)').matches) d.querySelector('#zap-cliente').focus();
    else { d.tabIndex = -1; d.focus(); } // sem anel de foco no "fechar" ao abrir
}
