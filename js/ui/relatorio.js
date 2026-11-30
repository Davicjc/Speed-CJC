// Relatório de um teste: o mesmo desenho do diagnóstico na página do teste e
// na gaveta do painel/administração, e o texto completo que vai para o
// WhatsApp ou para a área de transferência.

import { MARCA } from '../core/marca.js';
import { NOMES_CONEXAO } from '../core/device.js';
import { ICON } from '../core/icons.js';
import { esc, fmtDataHora, fmtMbps, fmtMs, fmtNum, fmtPct } from '../core/util.js';
import { barrasHorizontais } from './graficos.js';
import { classificar, planoParaCliente, usos } from './qualidade.js';
import { avisoDeRede } from './rede.js';

export const NOME_MODO = { rapido: 'Teste rápido', completo: 'Diagnóstico completo' };

const selo = (nivel, texto) => `<span class="selo ${nivel}">${esc(texto)}</span>`;
const nivelMs = (ms) => (ms == null ? null : ms < 50 ? { nivel: 'ok', rotulo: 'Rápido' } : ms < 120 ? { nivel: 'ok', rotulo: 'Bom' } : { nivel: 'atencao', rotulo: 'Lento' });
// tom do cliente: descreve o tempo sem chamar de lento
const nivelMsCliente = (ms) => (ms == null ? null : ms < 50 ? { nivel: 'ok', rotulo: 'Rápido' } : ms < 120 ? { nivel: 'ok', rotulo: 'Bom' } : { nivel: '', rotulo: 'Mais demorado' });

function aparelhoTexto(d) {
    if (!d) return null;
    const tipo = d.model ? `${d.type || 'Aparelho'} ${d.model}` : d.type;
    return [tipo, [d.os, d.osVersion].filter(Boolean).join(' '), [d.browser, d.browserVersion].filter(Boolean).join(' ')].filter(Boolean).join(', ') || null;
}

function relogioTexto(r) {
    const abs = Math.abs(r.offsetS);
    if (abs < 2) return 'certo';
    return `${r.offsetS > 0 ? 'adiantado' : 'atrasado'} ${fmtNum(abs, abs < 10 ? 1 : 0)} s`;
}

// ---------------------------------------------------------------- desenho

const DIAG = {
    protocolos: {
        titulo: 'IPv4 e IPv6',
        descricao: 'Download medido separadamente em cada versão do protocolo da internet.',
        corpo(d, tom) {
            const linha = (nome, x = {}) => {
                const estado = x.alcance === null || x.alcance === undefined ? selo('', 'Não verificável') : x.alcance ? selo('ok', 'Funciona')
                    : tom === 'tecnico' ? selo('ruim', 'Sem acesso') : selo('', 'Não utilizado');
                const valor = x.mbps != null ? fmtMbps(x.mbps) + ' <small class="suave">Mbps</small>'
                    : x.alcance === null || x.alcance === undefined ? '<small class="suave">não testado</small>' : '–';
                const nota = [x.ip ? `Endereço: ${esc(x.ip)}` : null, x.principal ? 'a conexão deste teste' : null,
                    x.deduzido === 'conexao' ? 'a conexão foi por IPv6, e quem tem IPv6 também chega pelo IPv4'
                        : x.deduzido === 'stun' ? (x.alcance ? 'confirmado pelo STUN (sem medir a velocidade)' : 'o aparelho só saiu por IPv4 até o STUN') : null].filter(Boolean).join(' · ');
                return `<div class="diag-linha"><strong>${nome} ${estado}</strong><span class="valor">${valor}</span>
                    ${nota ? `<p>${nota}</p>` : ''}</div>`;
            };
            return `<div class="diag-linhas">${linha('IPv4', d.ipv4)}${linha('IPv6', d.ipv6)}</div>
                <p class="diag-explica">${d.ipv6 && d.ipv6.alcance ? 'A conexão já usa IPv6, o protocolo novo da internet.'
                    : d.ipv6 && d.ipv6.alcance === false ? (tom === 'tecnico' ? 'Sem IPv6, alguns serviços ficam dependentes de NAT. Não costuma ser um problema no dia a dia.' : 'A conexão está usando o IPv4, que atende normalmente todos os sites e aplicativos.')
                    : 'O IPv6 não pôde ser testado por este endereço do site.'}</p>`;
        },
    },
    nat: {
        titulo: 'Roteador e NAT',
        descricao: 'NAT é como o roteador divide um endereço da internet entre os aparelhos da casa.',
        corpo(d) {
            const t = TIPO_NAT[d.tipo];
            const nivelDuplo = d.duploNat === 'não' ? 'ok' : /^sim|provável|possível/.test(d.duploNat || '') ? 'atencao' : '';
            const textoDuplo = d.duploNat ? d.duploNat.charAt(0).toUpperCase() + d.duploNat.slice(1) : 'Não medido';
            const metodo = { ping: 'Contados pelo TTL dos pacotes do aparelho comparado com o ping no roteador do cliente.', rota: 'Contados pelo TTL dos pacotes do aparelho comparado com a rota até o roteador do cliente.', 'rota estimada': 'Estimado pela rota, porque o roteador do cliente não responde ping.' }[d.metodo] || 'Contados pelo caminho dos pacotes até o aparelho.';
            return `<div class="diag-linhas">
                <div class="diag-linha"><strong>Tipo de NAT</strong><span>${t ? selo(t.nivel, t.nome) : selo('', 'Não medido')}</span><p>${t ? esc(t.explica + (d.ipMuda ? ' O IP de saída muda conforme o destino.' : '')) : esc(d.motivoTipo || '')}</p></div>
                <div class="diag-linha"><strong>Duplo NAT</strong><span>${selo(nivelDuplo, textoDuplo)}</span>${d.motivo ? `<p>${esc(d.motivo)}</p>` : ''}</div>
                ${d.roteadoresInternos != null && d.roteadoresInternos >= 0 && !d.ipPrivado ? `<div class="diag-linha"><strong>Roteadores dentro da casa</strong><span class="valor">${fmtNum(d.roteadoresInternos, 0)}</span><p>O normal é 1. ${esc(metodo)}</p></div>` : ''}
                <div class="diag-linha"><strong>IP compartilhado (CGNAT)</strong><span>${d.cgnat ? selo('atencao', 'Sim') : selo('ok', 'Não')}</span></div>
                ${d.ipsDiferentes ? `<div class="diag-linha"><strong>IP visto pela internet</strong><span class="valor">${esc(d.ipStun)}</span><p>O servidor vê ${esc(d.ipServidor)}: ${d.ipPrivado || d.cgnat ? 'o aparelho chegou por dentro da rede e sai para a internet por outro IP.' : 'o NAT usa IPs diferentes conforme o destino.'}</p></div>` : ''}
                ${d.ipPrivado ? '<div class="diag-linha"><strong>Teste pela rede interna</strong><span>' + selo('', 'Rede da operadora') + '</span><p>O aparelho chegou ao servidor por dentro da rede da operadora (IP interno), sem sair para a internet.</p></div>' : ''}
            </div>`;
        },
    },
    mtu: {
        titulo: 'MTU e MSS',
        descricao: 'Tamanho máximo de pacote que passa no caminho até o cliente (MTU) e o que a conexão dele anuncia (MSS).',
        corpo(d) {
            const a = avaliarMtu(d);
            const seloMtu = d.mtuCaminho == null ? selo('', 'Não medido') : d.mtuCaminho === 1500 ? selo('ok', 'Padrão') : d.mtuCaminho === 1492 ? selo('ok', 'PPPoE') : selo('atencao', 'Reduzido');
            return `<div class="diag-linhas">
                <div class="diag-linha"><strong>MTU do caminho ${seloMtu}</strong><span class="valor">${d.mtuCaminho != null ? fmtNum(d.mtuCaminho, 0) : '–'} <small class="suave">bytes</small></span>
                    <p>${d.mtuCaminho == null ? esc(d.motivo || 'Não foi possível medir.')
                        : d.metodo === 'aviso durante o teste' ? 'O roteador do cliente não responde ping: tamanho avisado por um roteador durante o download.'
                        : `Ping sem fragmentar até o IP do cliente (${esc(d.familia || '')})${d.metodo === 'aviso do roteador' ? ', pelo aviso de um roteador no caminho' : ''}.`}</p></div>
                <div class="diag-linha"><strong>MSS anunciado (TCP) ${d.mss == null ? selo('', 'Não medido') : a.nivel === 'ruim' || (a.nivel === 'atencao' && d.mtuPeloMss > d.mtuCaminho) ? selo(a.nivel, 'Maior que o caminho') : selo('ok', 'Certo')}</strong><span class="valor">${d.mss != null ? fmtNum(d.mss, 0) : '–'} <small class="suave">bytes</small></span>
                    <p>${d.mss != null && d.mssLimitado ? `O servidor já se ajustou ao caminho (MTU ${fmtNum(d.mtuPeloMss, 0)}); o MSS do aparelho pode ser maior. Confira o ajuste de MSS no roteador.`
                        : d.mss != null ? `Equivale a MTU ${fmtNum(d.mtuPeloMss, 0)} na rede do cliente.` : esc(d.motivo === 'teste feito no próprio servidor' ? 'Teste feito no próprio servidor: não se aplica.' : 'A conexão TCP do cliente não foi encontrada.')}</p></div>
                ${a.texto ? `<p class="diag-explica">${esc(a.texto)}</p>` : ''}
            </div>`;
        },
    },
    servicos: { titulo: 'Tempo até os aplicativos', descricao: 'Ida e volta até o servidor mais próximo de cada serviço.', barras: true },
    streaming: { titulo: 'Tempo até os streamings', descricao: 'Filmes, séries, vídeos e música. Quanto menor, mais rápido o vídeo começa.', barras: true },
    iptv: { titulo: 'Tempo até a TV ao vivo (IPTV)', descricao: 'Plataformas oficiais de TV pela internet. Pesa na troca de canal e nos travamentos.', barras: true },
    bancos: { titulo: 'Tempo até bancos e PIX', descricao: 'Ida e volta até os servidores de cada banco. É o que pesa quando o app do banco demora a abrir.', barras: true },
    relogio: {
        titulo: 'Relógio do aparelho',
        descricao: 'Comparado com a hora oficial do Brasil (NTP.br).',
        corpo(d, tom) {
            if (!d) return '<p class="suave">Não foi possível comparar com a hora oficial.</p>';
            const s = d.offsetS;
            const abs = Math.abs(s);
            const est = abs < 2 ? selo('ok', 'Certo') : abs < 60 || tom !== 'tecnico' ? selo('atencao', s > 0 ? 'Adiantado' : 'Atrasado') : selo('ruim', s > 0 ? 'Muito adiantado' : 'Muito atrasado');
            return `<div class="diag-linhas"><div class="diag-linha"><strong>Diferença ${est}</strong><span class="valor">${s > 0 ? '+' : s < 0 ? '−' : ''}${fmtNum(abs, abs < 10 ? 2 : 0)} <small class="suave">s</small></span>
                <p>${abs < 2 ? 'Tudo certo.' : 'Relógio errado faz aplicativos de banco e sites seguros recusarem a conexão. Ative a data e hora automáticas no aparelho.'}${d.incertezaS != null ? ` Margem da medida: ${fmtNum(d.incertezaS * 1000, 0)} ms.` : ''}</p></div></div>`;
        },
    },
    rota: {
        titulo: 'Rota até você',
        descricao: 'O caminho dos pacotes do servidor até a conexão, salto a salto.',
        corpo(d) {
            if (!d || !d.length) return '<p class="suave">O rastreamento da rota não respondeu desta vez.</p>';
            return `<div class="tabela-wrap"><table class="tabela rota"><thead><tr><th>Salto</th><th>Endereço</th><th class="n">Perda</th><th class="n">Tempo médio</th></tr></thead><tbody>
                ${d.map((h) => `<tr><td>${h.hop}</td><td>${esc(h.host || 'não responde')}</td><td class="n">${h.perda != null ? fmtPct(h.perda) + '%' : '–'}</td><td class="n">${h.media != null ? fmtMs(h.media) + ' ms' : '–'}</td></tr>`).join('')}
                </tbody></table></div><p class="diag-explica">Saltos que "não respondem" são normais: muitos roteadores não respondem a esse tipo de consulta e seguem passando o tráfego.</p>`;
        },
    },
};

/** Ordem em que o diagnóstico completo aparece. NAT e rota são só do técnico (o cliente não vê, mas são coletados). */
/** Tipo de NAT medido pelo STUN, com o equivalente dos consoles (o que o cliente gamer conhece). */
const TIPO_NAT = {
    normal: { nivel: 'ok', nome: 'Moderado (cone)', curto: 'moderado (cone)', explica: 'Equivale ao NAT tipo 2 dos consoles: jogos, chamadas e câmeras funcionam. Para abrir de vez, UPnP ou DMZ no roteador.' },
    'simétrico': { nivel: 'atencao', nome: 'Estrito (simétrico)', curto: 'estrito (simétrico)', explica: 'Equivale ao NAT tipo 3 dos consoles: atrapalha jogos online, chamadas e acesso remoto a câmeras.' },
    'sem NAT (IPv6 direto)': { nivel: 'ok', nome: 'Sem NAT (IPv6)', curto: 'sem NAT (IPv6)', explica: 'O aparelho fala direto com a internet pelo IPv6.' },
};

export const PARTES_DIAG = ['protocolos', 'nat', 'mtu', 'servicos', 'streaming', 'iptv', 'bancos', 'relogio', 'rota'];
const SO_TECNICO = new Set(['nat', 'mtu', 'rota']);

/** MSS maior que o caminho = pacotes grandes somem (sites e VPN travando no meio). */
export function avaliarMtu(d) {
    if (!d || (d.mss == null && d.mtuCaminho == null)) return { nivel: '', texto: '' };
    if (d.mtuPeloMss != null && d.mtuCaminho != null && d.mtuPeloMss > d.mtuCaminho) {
        // pacotes grandes somem sem aviso (busca por ping) = buraco negro de MTU; com aviso de
        // um roteador (Frag needed), o TCP se ajusta sozinho e só fica mais lento no começo
        if (d.metodo === 'ping') return { nivel: 'ruim', texto: `O MSS anunciado (${d.mss}) passa do que o caminho aguenta (MTU ${d.mtuCaminho}) e os pacotes grandes somem sem aviso (buraco negro de MTU). Ative o ajuste de MSS (MSS clamping) no roteador do cliente ou no concentrador: sem isso, sites, bancos e VPN travam no meio.` };
        return { nivel: 'atencao', texto: `O MSS anunciado (${d.mss}) passa do que o caminho aguenta (MTU ${d.mtuCaminho}). Funciona porque um roteador avisa o tamanho, mas o ideal é ativar o ajuste de MSS (MSS clamping) no roteador do cliente ou no concentrador.` };
    }
    if (d.mtuCaminho != null && d.mtuCaminho < 1492) return { nivel: 'atencao', texto: `MTU ${d.mtuCaminho} é baixo. Confira túneis, VLAN ou PPPoE no caminho.` };
    return { nivel: 'ok', texto: d.mtuCaminho == null ? 'O MTU do caminho não respondeu ao ping; o MSS da conexão está coerente.' : '' };
}
export const partesDiag = (tom = 'cliente') => (tom === 'tecnico' ? PARTES_DIAG : PARTES_DIAG.filter((k) => !SO_TECNICO.has(k)));

/**
 * Desenha uma parte do diagnóstico dentro de `el`.
 * estilo 'painel': cabeçalho de cartão (página do teste); 'secao': título simples (gaveta).
 */
export function desenharDiag(el, chave, d, { estilo = 'painel', tom = 'cliente' } = {}) {
    const p = DIAG[chave];
    if (!p || (tom !== 'tecnico' && SO_TECNICO.has(chave))) return;
    const cabeca = estilo === 'painel'
        ? `<div class="painel-cabeca"><div><h3>${esc(p.titulo)}</h3>${p.descricao ? `<p>${esc(p.descricao)}</p>` : ''}</div></div>`
        : `<h3>${esc(p.titulo)}</h3>${p.descricao ? `<p class="suave det-desc">${esc(p.descricao)}</p>` : ''}`;
    if (p.barras) {
        el.innerHTML = `${cabeca}<div class="lista-barras"></div>`;
        barrasHorizontais(el.querySelector('.lista-barras'), (d || []).map((s) => ({ nome: s.label, valor: s.ms, vazio: s.indisponivel ? 'n/d' : s.ms === null ? '…' : 'falhou' })), {
            formato: (v) => `${v} ms`, maximo: 250, cor: 'var(--serie-download)', nivel: tom === 'tecnico' ? nivelMs : nivelMsCliente,
        });
    } else {
        el.innerHTML = cabeca + p.corpo(d || {}, tom);
    }
    el.hidden = false;
}

const ICONE_ESTADO = { ok: ICON.checkCircle, atencao: ICON.alert, ruim: ICON.xCircle, neutro: ICON.clock };
const TEXTO_ESTADO = { ok: 'atende', atencao: 'no limite', ruim: 'não atende', neutro: 'pode variar neste momento' };

/** Lista "o que a conexão aguenta" (4K, jogos, chamadas…). */
export function usosHtml(t, { tom = 'cliente' } = {}) {
    return usos(t, { tom }).map((u) => `<li class="${u.estado}">${ICONE_ESTADO[u.estado]}<strong>${esc(u.titulo)}<span class="sr-only">: ${TEXTO_ESTADO[u.estado]}</span></strong><span>${esc(u.detalhe)}</span></li>`).join('');
}

// ---------------------------------------------------------------- texto

const mbps = (v) => (v == null ? 'não medido' : `${fmtMbps(v)} Mbps`);
const ms = (v) => (v == null ? 'não medido' : `${fmtMs(v)} ms`);

/**
 * Bolinha de cada medida no texto: verde, amarela e vermelha para o técnico;
 * para o cliente, só verde, azul e branca (nunca vermelho: mesmo critério da tela).
 */
// Bolinha no fim do dado ruim: 🔴 ruim, 🟠 atenção; o que está bom fica sem nada.
// No tom do cliente a régua não usa "ruim" nem "atenção", então quase nada é marcado.
const BOLA = { ruim: ' 🔴', atencao: ' 🟠' };
const bola = (nivel) => BOLA[nivel] || '';
const bolaDe = (tipo, valor, tom) => bola((classificar(tipo, valor, { tom }) || {}).nivel);
// tempo até aplicativos, streaming, TV e bancos (só o técnico vê bolinha)
const bolaTempo = (ms, tecnico) => (!tecnico || ms == null ? '' : ms >= 150 ? ' 🔴' : ms >= 60 ? ' 🟠' : '');
const RECUO = '    ';
const coord = (v) => v.toFixed(5).replace('.', ',');

const SEM_COORD = 'Sem coordenadas: o aparelho não liberou a localização';

/** Link do Google Maps, coordenada crua (-18,76295, -48,39476) e precisão; null sem posição. */
function coordenadas(loc) {
    if (!loc || !Number.isFinite(loc.lat) || !Number.isFinite(loc.lng)) return null;
    return {
        maps: `https://www.google.com/maps/search/?api=1&query=${loc.lat.toFixed(5)},${loc.lng.toFixed(5)}`,
        crua: `${coord(loc.lat)}, ${coord(loc.lng)}`,
        prec: Number.isFinite(loc.accuracy) && loc.accuracy > 0 ? ` (precisão de ${fmtNum(Math.round(loc.accuracy), 0)} m)` : '',
    };
}

/** Linhas da seção de coordenadas: link do Google Maps e a coordenada crua. */
export function linhasCoordenadas(loc) {
    const c = coordenadas(loc);
    return c ? [`Google Maps: ${c.maps}`, `${c.crua}${c.prec}`] : [SEM_COORD];
}

/**
 * Texto completo do teste para o WhatsApp e para copiar: título e seções com
 * emoji, dados recuados embaixo de cada seção (um serviço por linha) e uma
 * bolinha vermelha ou laranja no fim do dado ruim. Leva tudo o que o teste
 * mediu (no modo completo, também o diagnóstico; a rota e o NAT só para o
 * técnico). A seção de coordenadas vai sempre (link do Google Maps e a
 * coordenada crua), mesmo quando o aparelho não liberou a localização.
 */
/** Partes da mensagem que a administração pode tirar do envio pelo WhatsApp (Administração → WhatsApp). */
export const PARTES_MSG = [
    ['quem', 'Quem enviou e conta do teste'], ['atendimento', 'Atendimento (cliente, plano, observação)'],
    ['velocidade', 'Download e upload'], ['plano', 'Porcentagem do plano'], ['latencia', 'Ping, jitter, perda e linha cheia'],
    ['operadora', 'Operadora e IP'], ['local', 'Localização'], ['aparelho', 'Aparelho, tipo de conexão e servidor'],
    ['protocolos', 'IPv4 e IPv6'], ['nat', 'NAT, CGNAT e roteadores'], ['mtu', 'MTU e MSS'], ['relogio', 'Relógio do aparelho'],
    ['servicos', 'Aplicativos'], ['streaming', 'Streaming'], ['iptv', 'IPTV (TV ao vivo)'], ['bancos', 'Bancos e PIX'],
    ['rota', 'Rota salto a salto'], ['link', 'Link do resultado'],
];

export function textoCompleto(t, { link, plano, empresa = MARCA, tom = 'cliente', ocultar = [] } = {}) {
    const L = [];
    const ver = (k) => !ocultar.includes(k);
    const tecnico = tom === 'tecnico';
    const adv = t.advanced || {};
    const ll = t.loadedLatency || {};
    const at = t.atendimento || {};
    const secao = (titulo, linhas) => { if (linhas.length) L.push('', titulo, ...linhas.map((x) => RECUO + x)); };

    L.push(`📶 Teste de velocidade · ${empresa}`);
    const quando = [t.protocol ? `Protocolo ${t.protocol}` : null, t.createdAt ? fmtDataHora(t.createdAt) : null].filter(Boolean).join(' · ');
    if (quando) L.push(`🧾 ${quando}`);
    // sem veredito geral aqui: ele não sabe o plano contratado e chamava de ruim
    // uma conexão de 20 Mbps entregando os 20 Mbps
    if (tecnico && t.verified === false) L.push('Não conferido pelo servidor 🟠');

    if (tecnico && ver('atendimento')) secao('🏠 Atendimento', [at.cliente ? `Cliente: ${at.cliente}` : null, at.codigo != null ? `Código do cliente: ${at.codigo}` : null, at.plano ? `Plano: ${at.plano} Mbps` : null, at.obs ? `Obs.: ${at.obs}` : null].filter(Boolean));

    const pct = tecnico ? (plano && t.download != null ? Math.round((t.download / plano) * 100) : null) : planoParaCliente(t.download, plano);
    const vel = [];
    // com o plano informado, quem diz se está bom é a porcentagem do plano, não um número fixo
    const bolaVel = (tipo, valor) => (plano ? '' : bolaDe(tipo, valor, tom));
    if (ver('velocidade')) vel.push(`Download: ${mbps(t.download)}${bolaVel('download', t.download)}`, `Upload: ${mbps(t.upload)}${bolaVel('upload', t.upload)}`);
    if (ver('plano') && pct != null) vel.push(`Plano de ${plano} Mbps: ${pct}% no download${tecnico && pct < 60 ? ' 🔴' : tecnico && pct < 80 ? ' 🟠' : ''}`);
    secao('🚀 Velocidade', vel);

    if (ver('latencia')) {
        const lat = [
            `Ping: ${ms(t.ping)}${t.pingMin != null && t.pingMax != null ? ` (mín. ${fmtMs(t.pingMin)} · máx. ${fmtMs(t.pingMax)})` : ''}${bolaDe('ping', t.ping, tom)}`,
            `Jitter: ${ms(t.jitter)}${bolaDe('jitter', t.jitter, tom)}`,
            `Perda de pacotes: ${t.loss != null ? fmtPct(t.loss) + '%' : 'não medida'}${bolaDe('perda', t.loss, tom)}`,
        ];
        if (t.bufferbloat != null) {
            const det = [ll.download != null ? `${fmtMs(ll.download)} ms no download` : null, ll.upload != null ? `${fmtMs(ll.upload)} ms no upload` : null].filter(Boolean).join(' · ');
            lat.push(`Ping com a linha cheia: +${fmtMs(t.bufferbloat)} ms${det ? ` (${det})` : ''}${bolaDe('bufferbloat', t.bufferbloat, tom)}`);
        }
        secao('⏱️ Latência e estabilidade', lat);
    }

    const con = [];
    if (ver('operadora')) {
        con.push(`Operadora: ${t.isp || 'não identificada'}`);
        if (t.ip) con.push(`IP: ${t.ip}${t.ipFamily ? ` (${t.ipFamily})` : ''}`);
        const av = avisoDeRede({ download: t.download, upload: t.upload, latUpload: ll.upload, isp: t.isp, asn: t.asn });
        if (av) con.push(`Atenção: ${av.curto}`);
    }
    if (ver('local')) con.push(t.place && t.place.label ? `Local: ${t.place.label}${t.place.source === 'aparelho' ? ' (GPS do aparelho)' : ' (aproximado pelo IP)'}` : 'Local: sem localização');
    if (ver('aparelho')) {
        const ap = aparelhoTexto(t.device);
        if (ap) con.push(`Aparelho: ${ap}`);
        if (t.connection && t.connection.type) con.push(`Conexão do aparelho: ${NOMES_CONEXAO[t.connection.type] || t.connection.type}`);
        if (t.server && t.server.name) con.push(`Servidor: ${t.server.name}${t.server.location ? `, ${t.server.location}` : ''}`);
    }
    secao('🌐 Conexão', con);
    secao('📍 Coordenadas', linhasCoordenadas(t.location));

    if (t.mode === 'completo') {
        const diag = [];
        const pr = adv.protocolos;
        if (pr && ver('protocolos')) {
            for (const [nome, x] of [['IPv4', pr.ipv4], ['IPv6', pr.ipv6]]) {
                if (!x) continue;
                const est = x.alcance == null ? 'não testado' : x.alcance ? `funciona${x.mbps != null ? ` · ${fmtMbps(x.mbps)} Mbps` : ''}` : tecnico ? 'sem acesso' : 'não utilizado';
                const como = x.deduzido === 'conexao' ? ' (pela conexão em IPv6)' : x.deduzido === 'stun' ? (x.alcance ? ' (confirmado por STUN)' : ' (só saiu por IPv4)') : '';
                diag.push(`${nome}: ${est}${x.ip ? ` (${x.ip})` : ''}${como}${tecnico && x.alcance === false ? ' 🔴' : ''}`);
            }
        }
        if (tecnico && adv.nat && ver('nat')) {
            const n = adv.nat;
            const duplo = /^sim|provável|possível/.test(n.duploNat || '');
            diag.push(`NAT: ${(TIPO_NAT[n.tipo] || {}).curto || n.tipo || 'não medido'} · Duplo NAT: ${n.duploNat || 'não medido'} · CGNAT: ${n.cgnat ? 'sim' : 'não'}${n.tipo === 'simétrico' || duplo ? ' 🟠' : ''}`);
            if (n.roteadoresInternos != null && n.roteadoresInternos >= 0) diag.push(`Roteadores dentro da casa: ${n.roteadoresInternos}${n.metodo === 'rota estimada' ? ' (estimado)' : ''}${n.roteadoresInternos >= 2 ? ' 🟠' : ''}`);
            if (n.ipsDiferentes) diag.push(`A internet vê o IP ${n.ipStun} (o servidor vê ${n.ipServidor})`);
        }
        if (tecnico && adv.mtu && ver('mtu') && (adv.mtu.mss != null || adv.mtu.mtuCaminho != null)) {
            const a = avaliarMtu(adv.mtu);
            const mssMaior = adv.mtu.mtuPeloMss != null && adv.mtu.mtuCaminho != null && adv.mtu.mtuPeloMss > adv.mtu.mtuCaminho;
            const nota = a.nivel === 'ruim' ? ' · MSS maior que o caminho (buraco negro)' : mssMaior ? ' · MSS maior que o caminho' : a.nivel === 'atencao' ? ' · MTU baixo' : '';
            diag.push(`MTU: ${adv.mtu.mtuCaminho != null ? adv.mtu.mtuCaminho : 'sem resposta ao ping'} · MSS: ${adv.mtu.mss != null ? adv.mtu.mss : '–'}${nota}${a.nivel === 'ruim' ? ' 🔴' : mssMaior || a.nivel === 'atencao' ? ' 🟠' : ''}`);
        }
        if (adv.relogio && ver('relogio')) diag.push(Math.abs(adv.relogio.offsetS) < 2 ? 'Relógio do aparelho: certo' : `Relógio do aparelho: ${relogioTexto(adv.relogio)} 🟠`);
        secao('🔬 Diagnóstico', diag);
        const lista = (arr) => arr.map((s) => (s.ms != null ? `${s.label} ${s.ms}${bolaTempo(s.ms, tecnico)}` : s.indisponivel ? `${s.label} n/d` : s.label));
        for (const [k, titulo] of [['servicos', '📲 Aplicativos (ms)'], ['streaming', '🎬 Streaming (ms)'], ['iptv', '📺 IPTV (TV ao vivo) (ms)'], ['bancos', '🏦 Bancos e PIX (ms)']]) {
            if (ver(k) && adv[k] && adv[k].length) secao(titulo, lista(adv[k]));
        }
        if (tecnico && ver('rota') && adv.rota && adv.rota.length) {
            secao(`🛣️ Rota até a conexão (${adv.rota.length} saltos)`, adv.rota.map((h) => {
                const extra = [h.media != null ? `${fmtMs(h.media)} ms` : null, h.perda ? `${fmtPct(h.perda)}% perda` : null].filter(Boolean).join(' · ');
                const b2 = h.perda >= 10 ? ' 🔴' : h.perda > 0 ? ' 🟠' : '';
                return `${h.hop}. ${h.host || '* não responde'}${extra ? ` · ${extra}` : ''}${b2}`;
            }));
        } else if (tecnico && ver('rota') && adv.rotaErro) secao('🛣️ Rota até a conexão', [`não respondeu (${adv.rotaErro})`]);
    }

    if (link && ver('link')) L.push('', `Resultado completo: ${link}`);
    return L.join('\n');
}

/**
 * A mesma mensagem com a formatação do WhatsApp (negrito, citação, monoespaçado
 * e itálico). Vai no envio automático (Enviar para o Zap) e no botão Enviar no
 * WhatsApp; o Copiar resultado continua com o texto simples (textoCompleto).
 * envio = { por, conta, fotos }: quem mandou e as fotos, só no envio automático.
 */
export function textoZap(t, { link, plano, empresa = MARCA, tom = 'cliente', ocultar = [], envio = null } = {}) {
    const L = [];
    const ver = (k) => !ocultar.includes(k);
    const tecnico = tom === 'tecnico';
    const adv = t.advanced || {};
    const ll = t.loadedLatency || {};
    const at = t.atendimento || {};
    const cod = (v) => `\`${v}\``;
    const obs = (v) => ` _(${v})_`;
    const num = (v, f, un) => (v == null ? 'não medido' : cod(`${f(v)} ${un}`));
    const secao = (titulo, linhas) => {
        const l = linhas.filter(Boolean);
        if (l.length) L.push('', titulo, ...l.map((x) => '> ' + x));
    };

    L.push(`📶 *Teste de velocidade · ${empresa}*`);
    L.push(...[
        t.protocol ? `🧾 *Protocolo:* ${cod(t.protocol)}` : null,
        t.createdAt ? `🗓️ *Realizado em:* ${fmtDataHora(t.createdAt)}` : null,
        `🧪 *Tipo:* ${NOME_MODO[t.mode] || 'Teste'}`,
        tecnico && t.verified === false ? '🟠 *Não conferido pelo servidor*' : null,
        envio && envio.fotos ? `📸 *Mídia:* _${envio.fotos === 1 ? '1 foto' : `${envio.fotos} fotos`} logo abaixo_` : null,
    ].filter(Boolean).map((x) => '> ' + x));

    if (envio && ver('quem')) secao('🪪 *Identificação*', [`👷 *Enviado por:* ${envio.por}`, `👤 *Conta do teste:* ${envio.conta || 'feito sem conta'}`]);
    if (tecnico && ver('atendimento')) secao('🏠 *Atendimento*', [at.cliente && `*Cliente:* ${at.cliente}`, at.codigo != null && `*Código:* ${cod(at.codigo)}`, at.plano && `*Plano:* ${cod(`${at.plano} Mbps`)}`, at.obs && `*Obs.:* ${at.obs}`]);

    // com o plano informado, quem diz se está bom é a porcentagem do plano
    const pct = tecnico ? (plano && t.download != null ? Math.round((t.download / plano) * 100) : null) : planoParaCliente(t.download, plano);
    const bolaPct = tecnico && pct != null ? (pct < 60 ? ' 🔴' : pct < 80 ? ' 🟠' : '') : '';
    const notaPct = ver('plano') && pct != null ? `${obs(`${pct}% do plano`)}${bolaPct}` : '';
    const bolaVel = (tipo, v) => (plano ? '' : bolaDe(tipo, v, tom));
    secao('🚀 *Velocidade*', ver('velocidade')
        ? [`*Download:* ${num(t.download, fmtMbps, 'Mbps')}${bolaVel('download', t.download)}${notaPct}`, `*Upload:* ${num(t.upload, fmtMbps, 'Mbps')}${bolaVel('upload', t.upload)}`]
        : [notaPct && `*Plano:* ${pct}% no download${bolaPct}`]);

    if (ver('latencia')) {
        const faixa = t.pingMin != null && t.pingMax != null ? obs(`${fmtMs(t.pingMin)} a ${fmtMs(t.pingMax)}`) : '';
        const cheia = [ll.download != null ? `↓${fmtMs(ll.download)}` : null, ll.upload != null ? `↑${fmtMs(ll.upload)}` : null].filter(Boolean).join(' · ');
        secao('⏱️ *Latência e estabilidade*', [
            `*Ping:* ${num(t.ping, fmtMs, 'ms')}${faixa}${bolaDe('ping', t.ping, tom)}`,
            `*Jitter:* ${num(t.jitter, fmtMs, 'ms')}${bolaDe('jitter', t.jitter, tom)} · *Perda:* ${t.loss != null ? cod(fmtPct(t.loss) + '%') : 'não medida'}${bolaDe('perda', t.loss, tom)}`,
            t.bufferbloat != null ? `*Linha cheia:* ${cod(`+${fmtMs(t.bufferbloat)} ms`)}${cheia ? obs(cheia + ' ms') : ''}${bolaDe('bufferbloat', t.bufferbloat, tom)}` : null,
        ]);
    }

    const avRede = avisoDeRede({ download: t.download, upload: t.upload, latUpload: ll.upload, isp: t.isp, asn: t.asn });
    const tipoCon = ver('aparelho') && t.connection && t.connection.type ? NOMES_CONEXAO[t.connection.type] || t.connection.type : null;
    const ipLinha = ver('operadora') && t.ip;
    const ap = ver('aparelho') ? aparelhoTexto(t.device) : null;
    secao('🌐 *Conexão*', [
        ver('operadora') && `*Operadora:* ${t.isp || 'não identificada'}`,
        ver('operadora') && avRede && `⚠️ *Atenção:* ${avRede.curto}`,
        ipLinha && `*IP:* ${cod(t.ip)}${t.ipFamily ? ` (${t.ipFamily})` : ''}${tipoCon ? ` · *Conexão:* ${tipoCon}` : ''}`,
        ver('local') && (t.place && t.place.label ? `*Local:* ${t.place.label}${obs(t.place.source === 'aparelho' ? 'GPS' : 'pelo IP')}` : '*Local:* sem localização'),
        ap && `*Aparelho:* ${ap}`,
        tipoCon && !ipLinha && `*Conexão:* ${tipoCon}`,
        ver('aparelho') && t.server && t.server.name && `*Servidor:* ${t.server.name}${t.server.location ? `, ${t.server.location}` : ''}`,
    ]);

    const c = coordenadas(t.location);
    secao('📍 *Coordenadas*', c ? [`*Google Maps:* ${c.maps}`, `${cod(c.crua)}${c.prec}`] : [`_${SEM_COORD}_`]);

    if (t.mode === 'completo') {
        const diag = [];
        const pr = adv.protocolos;
        if (pr && ver('protocolos')) {
            for (const [nome, x] of [['IPv4', pr.ipv4], ['IPv6', pr.ipv6]]) {
                if (!x) continue;
                const est = x.alcance == null ? 'não testado' : x.alcance ? `funciona${x.mbps != null ? ` · ${cod(`${fmtMbps(x.mbps)} Mbps`)}` : ''}` : tecnico ? 'sem acesso' : 'não utilizado';
                const como = x.deduzido === 'conexao' ? obs('pela conexão') : x.deduzido === 'stun' ? obs('STUN') : '';
                diag.push(`*${nome}:* ${est}${x.ip ? ` ${cod(x.ip)}` : ''}${como}${tecnico && x.alcance === false ? ' 🔴' : ''}`);
            }
        }
        if (tecnico && adv.nat && ver('nat')) {
            const n = adv.nat;
            const duplo = /^sim|provável|possível/.test(n.duploNat || '');
            diag.push(`*NAT:* ${(TIPO_NAT[n.tipo] || {}).curto || n.tipo || 'não medido'} · *Duplo NAT:* ${n.duploNat || 'não medido'} · *CGNAT:* ${n.cgnat ? 'sim' : 'não'}${n.tipo === 'simétrico' || duplo ? ' 🟠' : ''}`);
            if (n.roteadoresInternos != null && n.roteadoresInternos >= 0) diag.push(`*Roteadores na casa:* ${n.roteadoresInternos}${n.metodo === 'rota estimada' ? obs('estimado') : ''}${n.roteadoresInternos >= 2 ? ' 🟠' : ''}`);
            if (n.ipsDiferentes) diag.push(`*IP na internet:* ${cod(n.ipStun)}${obs(`o servidor vê ${n.ipServidor}`)}`);
        }
        if (tecnico && adv.mtu && ver('mtu') && (adv.mtu.mss != null || adv.mtu.mtuCaminho != null)) {
            const a = avaliarMtu(adv.mtu);
            const mssMaior = adv.mtu.mtuPeloMss != null && adv.mtu.mtuCaminho != null && adv.mtu.mtuPeloMss > adv.mtu.mtuCaminho;
            const nota = a.nivel === 'ruim' ? 'buraco negro' : mssMaior ? 'MSS maior que o caminho' : a.nivel === 'atencao' ? 'MTU baixo' : '';
            diag.push(`*MTU:* ${adv.mtu.mtuCaminho != null ? cod(adv.mtu.mtuCaminho) : 'sem resposta ao ping'} · *MSS:* ${adv.mtu.mss != null ? cod(adv.mtu.mss) : '–'}${nota ? obs(nota) : ''}${a.nivel === 'ruim' ? ' 🔴' : mssMaior || a.nivel === 'atencao' ? ' 🟠' : ''}`);
        }
        if (adv.relogio && ver('relogio')) diag.push(Math.abs(adv.relogio.offsetS) < 2 ? '*Relógio:* certo' : `*Relógio:* ${relogioTexto(adv.relogio)} 🟠`);
        secao('🔬 *Diagnóstico*', diag);
        const lista = (arr) => arr.map((s) => (s.ms != null ? `${s.label}: ${cod(s.ms)}${bolaTempo(s.ms, tecnico)}` : s.indisponivel ? `${s.label}: n/d` : s.label));
        for (const [k, titulo] of [['servicos', '📲 *Aplicativos (ms)*'], ['streaming', '🎬 *Streaming (ms)*'], ['iptv', '📺 *IPTV (ms)*'], ['bancos', '🏦 *Bancos e PIX (ms)*']]) {
            if (ver(k) && adv[k] && adv[k].length) secao(titulo, lista(adv[k]));
        }
        if (tecnico && ver('rota') && adv.rota && adv.rota.length) {
            secao(`🛣️ *Rota (${adv.rota.length} saltos)*`, adv.rota.map((h) => {
                const extra = [h.media != null ? `${fmtMs(h.media)} ms` : null, h.perda ? `${fmtPct(h.perda)}% perda` : null].filter(Boolean).join(' · ');
                return `${h.hop}. ${h.host || '_não responde_'}${extra ? ` · ${extra}` : ''}${h.perda >= 10 ? ' 🔴' : h.perda > 0 ? ' 🟠' : ''}`;
            }));
        } else if (tecnico && ver('rota') && adv.rotaErro) secao('🛣️ *Rota*', [`não respondeu${obs(adv.rotaErro)}`]);
    }

    if (link && ver('link')) secao('🔗 *Resultado completo*', [link]);
    return L.join('\n');
}
