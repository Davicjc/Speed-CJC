// Avisos sobre a rede por onde o teste saiu. Evitam diagnóstico errado quando o número
// não representa a conexão do cliente: relay/VPN (o iPhone com Relay Privado do iCloud
// aparece como Fastly/Akamai/Cloudflare) ou medição instável (upload muito abaixo do
// download, comum em 4G/5G e Wi-Fi fraco).

const RELAY_NOME = /fastly|akamai|cloudflare/i;
const RELAY_ASN = new Set([54113, 36183, 20940, 13335]); // Fastly, Akamai (relay da Apple), Akamai, Cloudflare

/** Devolve { tipo, titulo, texto, curto } ou null. Entrada: { download, upload, latUpload, isp, asn } */
export function avisoDeRede({ download, upload, latUpload, isp, asn } = {}) {
    const nome = String(isp || '').trim();
    const num = Number(String(asn ?? '').replace(/\D/g, '')) || null;
    const audicom = /audicom/i.test(nome);
    const rapido = Number.isFinite(download) && download >= 20 && Number.isFinite(upload);
    const instavel = rapido && (upload < download * 0.15 || (Number.isFinite(latUpload) && latUpload > 500 && upload < download * 0.3));

    if (RELAY_NOME.test(nome) || (num && RELAY_ASN.has(num))) {
        return {
            tipo: 'relay',
            titulo: 'Teste feito por relay ou VPN.',
            texto: `A rede identificada é ${nome || 'um relay'}, típica do Relay Privado do iCloud. O resultado mede o relay, não a conexão. Desligue o Relay Privado (Ajustes › seu nome › iCloud › Relay Privado) ou a VPN e repita.`,
            curto: `teste via relay/VPN (${nome || 'relay'}): não representa a conexão`,
        };
    }
    if (instavel && nome && !audicom) {
        return {
            tipo: 'instavel-fora',
            titulo: 'Medição instável.',
            texto: `O teste saiu pela rede ${nome}, que não é a da Audicom, e o upload ficou muito abaixo do download. Em 4G/5G ou Wi-Fi fraco isso é comum: repita no Wi-Fi, perto do roteador, antes de concluir que há problema.`,
            curto: `upload instável em rede fora da Audicom (${nome}): repetir no Wi-Fi`,
        };
    }
    if (instavel) {
        return {
            tipo: 'instavel',
            titulo: 'Medição instável.',
            texto: 'O upload ficou muito abaixo do download e a latência subiu durante o envio. Repita perto do roteador, ou por cabo, antes de concluir que há problema.',
            curto: 'upload instável: repetir perto do roteador antes de concluir',
        };
    }
    return null;
}
