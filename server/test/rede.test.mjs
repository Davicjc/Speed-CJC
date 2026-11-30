// Avisos de rede da tela de resultado: relay/VPN e medição instável (sem navegador).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { avisoDeRede } from '../../js/ui/rede.js';

test('Relay Privado do iCloud (Fastly/Akamai/Cloudflare) é avisado, pelo nome ou pelo ASN', () => {
    assert.equal(avisoDeRede({ download: 126, upload: 3.4, isp: 'Fastly, Inc.', asn: 54113 }).tipo, 'relay');
    assert.equal(avisoDeRede({ download: 100, upload: 90, isp: 'Akamai Technologies, Inc.' }).tipo, 'relay');
    assert.equal(avisoDeRede({ download: 100, upload: 90, isp: null, asn: 'AS13335' }).tipo, 'relay');
    assert.match(avisoDeRede({ isp: 'Fastly, Inc.' }).texto, /Relay Privado/);
});

test('upload muito abaixo do download = medição instável, com texto diferente dentro e fora da Audicom', () => {
    const fora = avisoDeRede({ download: 276, upload: 1.9, latUpload: 1218, isp: 'TELEFÔNICA BRASIL S.A', asn: 26599 });
    assert.equal(fora.tipo, 'instavel-fora');
    assert.match(fora.texto, /TELEFÔNICA BRASIL/);
    const dentro = avisoDeRede({ download: 50, upload: 3, isp: 'AUDICOM TELECOM LTDA' });
    assert.equal(dentro.tipo, 'instavel');
    assert.doesNotMatch(dentro.texto, /não é a da Audicom/);
    // latência alta no upload também conta, mesmo acima de 15% do download
    assert.equal(avisoDeRede({ download: 100, upload: 25, latUpload: 900, isp: 'AUDICOM TELECOM LTDA' }).tipo, 'instavel');
});

test('resultado normal, lento por natureza ou incompleto não gera aviso', () => {
    assert.equal(avisoDeRede({ download: 300, upload: 150, latUpload: 30, isp: 'AUDICOM TELECOM LTDA' }), null);
    assert.equal(avisoDeRede({ download: 300, upload: 150, isp: 'TELEFÔNICA BRASIL S.A', asn: 26599 }), null, 'fora da Audicom mas medição boa');
    assert.equal(avisoDeRede({ download: 8, upload: 0.5, isp: 'AUDICOM TELECOM LTDA' }), null, 'download baixo: não é caso de instabilidade');
    assert.equal(avisoDeRede({ download: 100, upload: null }), null);
    assert.equal(avisoDeRede(), null);
});
