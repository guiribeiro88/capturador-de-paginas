// Testes automáticos: abrem a extensão num Chromium de verdade, percorrem páginas de
// teste e falham se algum conteúdo se perder. Uso, dentro da pasta "testes":
//   npm install && npx playwright install chromium && npm test
// CHROME=/caminho/do/chromium usa outro navegador (o Chrome comum não aceita
// mais carregar extensões pela linha de comando; use o Chromium).
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');

const EXT = path.join(__dirname, '..', 'extensao');
const PAGINAS = path.join(__dirname, 'paginas');
let servidor, base;

before(async () => {
  servidor = http.createServer((req, res) => {
    const arq = path.join(PAGINAS, path.basename(new URL(req.url, 'http://x').pathname));
    fs.readFile(arq, (e, dados) => {
      res.writeHead(e ? 404 : 200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(e ? '' : dados);
    });
  });
  await new Promise((r) => servidor.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${servidor.address().port}`;
});
after(() => { servidor.closeAllConnections(); servidor.close(); });

// Roda uma captura completa pelo painel e devolve o registro, o JSON e as imagens.
async function capturar(pagina, { modo = 'texto', unidade = 'pagina', formato = 'json', area = null, dpr = 1, zoom = 1, limite = 4000, espera = 300, max = 50, pararApos = 0, amostra = null } = {}) {
  const perfil = fs.mkdtempSync(path.join(os.tmpdir(), 'capturador-'));
  const ctx = await chromium.launchPersistentContext(perfil, {
    executablePath: process.env.CHROME || chromium.executablePath(),
    headless: false, viewport: null, acceptDownloads: true,
    args: ['--headless=new', '--no-sandbox', `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`,
      `--force-device-scale-factor=${dpr}`, '--window-size=1280,900'],
  });
  try {
    const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
    const visor = await ctx.newPage();
    await visor.goto(`${base}/${pagina}`);
    const [aba, janela] = await sw.evaluate(async ([zoom, origem, area]) => {
      const [t] = await chrome.tabs.query({ url: 'http://127.0.0.1/*' });
      await chrome.tabs.setZoom(t.id, zoom);
      await chrome.storage.local.set({ ['sel:' + origem]: { next: '.x9f2', area } });
      return [t.id, t.windowId];
    }, [zoom, base, area]);
    const painel = await ctx.newPage();
    const erros = [], downloads = [];
    painel.on('pageerror', (e) => erros.push(e.message));
    for (const p of [painel, visor]) p.on('download', (d) => downloads.push(d));
    await painel.goto(`chrome-extension://${sw.url().split('/')[2]}/painel.html?tab=${aba}&win=${janela}`);
    await painel.waitForFunction(() => document.getElementById('selNext').textContent === '.x9f2');
    await painel.selectOption('#modo', modo);
    if (modo === 'texto') { await painel.selectOption('#unidade', unidade); await painel.selectOption('#formatoTexto', formato); }
    if (modo === 'imagem') { await painel.selectOption('#escala', '1'); await painel.selectOption('#folha', 'original'); }
    await painel.fill('#espera', String(espera));
    await painel.fill('#limite', String(limite));
    await painel.fill('#maxPag', String(max));
    // guarda pontos de cada imagem montada, antes de virar PDF
    await painel.evaluate((pontos) => {
      window.__imagens = [];
      const original = window.paginar;
      window.paginar = (tela, ...resto) => {
        const c = tela.getContext('2d');
        // altura de cada linha de texto: conta as fileiras seguidas com algum pixel escuro
        const px = c.getImageData(0, 0, tela.width, tela.height).data, linhas = [];
        for (let y = 0, alt = 0; y < tela.height; y++) {
          let tinta = false;
          for (let x = 0; x < tela.width && !tinta; x++) tinta = px[(y * tela.width + x) * 4] < 110;
          if (tinta) alt++; else if (alt) { linhas.push(alt); alt = 0; }
        }
        window.__imagens.push({ w: tela.width, h: tela.height, linhas, cores: (pontos || [[20, 20]]).map(([x, y]) => [...c.getImageData(x < 0 ? tela.width + x : x, y, 1, 1).data].slice(0, 3)) });
        return original(tela, ...resto);
      };
    }, amostra);
    await painel.click('#iniciar');
    if (pararApos) { await painel.waitForTimeout(pararApos); await painel.click('#parar'); }
    await painel.waitForFunction(() => !document.getElementById('iniciar').disabled, null, { timeout: 90000 });
    const registro = await painel.textContent('#log');
    for (let i = 0; i < 20 && !downloads.length; i++) await painel.waitForTimeout(100);
    assert.deepEqual(erros, []);
    assert.equal(downloads.length, 1, registro);
    const arquivo = fs.readFileSync(await downloads[0].path());
    return {
      registro, arquivo,
      json: modo === 'texto' && formato === 'json' ? JSON.parse(arquivo) : null,
      imagens: await painel.evaluate(() => window.__imagens),
    };
  } finally {
    await ctx.close();
    fs.rmSync(perfil, { recursive: true, force: true });
  }
}

const folhas = (r) => r.json.trechos.map((t) => Number(/Conteúdo da folha (\d+)/.exec(t.texto)?.[1]));
const paralelo = { concurrency: Number(process.env.PARALELO) || Math.max(2, Math.ceil(os.cpus().length * 1.5)) };

describe('captura', paralelo, () => {
  // ---- 1. escala da tela e zoom
  const pontos = [];
  for (let i = 0; i < 60; i++) pontos.push([20, i * 40 + 20], [-20, i * 40 + 20]);
  for (const [dpr, zoom, m] of [[1, 1, 'int'], [1.25, 1, 'int'], [1.5, 1, 'page'], [2, 1, 'int'], [1, 1.25, 'int'], [1, 0.8, 'page'], [1.25, 1.5, 'page']]) {
    test(`imagem sem perda: tela ${dpr * 100}%, zoom ${zoom * 100}%, ${m}`, async () => {
      const r = await capturar(`faixas.html?m=${m}`, { modo: 'imagem', dpr, zoom, amostra: pontos });
      const [img] = r.imagens;
      assert.ok(Math.abs(img.h - 2400) <= 2, `altura ${img.h}`);
      for (let i = 0; i < 60; i++) {
        const perto = (cor, esperada, onde) => assert.ok(cor.every((v, k) => Math.abs(v - esperada[k]) <= 2), `faixa ${i} (${onde}): ${cor}, esperava ${esperada}`);
        perto(img.cores[2 * i], [i * 4, 255 - i * 4, 100], 'esquerda');
        perto(img.cores[2 * i + 1], [0, 0, 255], 'direita');
      }
    });
  }

  for (const dpr of [1, 1.25, 1.5]) {
    test(`emenda não corta linha de texto: tela ${dpr * 100}%`, async () => {
      const r = await capturar('v2.html?m=int', { modo: 'imagem', dpr, area: '#pg-doc' });
      assert.equal(r.imagens.length, 3);
      for (const img of r.imagens) {
        assert.equal(img.linhas.length, 94, img.linhas.join(' '));
        // no título e no "FIM DA PÁGINA", o acento conta como faixa à parte: 2 + 90 + 2
        const l = img.linhas.slice(2, 92);
        assert.ok(Math.max(...l) - Math.min(...l) <= 1, `alturas das linhas: ${l.join(' ')}`);
      }
    });
  }

  // ---- 2. artigos
  test('divisão por artigo não perde nem troca texto', async () => {
    const r = await capturar('artigos.html', { unidade: 'artigo', area: '#d' });
    const t = r.json.trechos;
    assert.deepEqual(t.map((x) => x.localizacao.dispositivo),
      ['preâmbulo / ementa da norma', 'Art. 1º', 'Art. 2º', 'Art. 3º', 'Art. 4º', 'Art. 5º', 'Art. 6º', 'Art. 7º-A']);
    ['LEI DE TESTE', 'primeiro', 'segundo', 'terceiro', 'quarto', 'quinto', 'sexto', 'sétimo'].forEach((palavra, i) => {
      t.forEach((x, k) => {
        assert.equal(x.texto.includes(palavra), i === k, `texto, trecho ${k}, "${palavra}"`);
        assert.equal(x.markdown.includes(palavra), i === k, `markdown, trecho ${k}, "${palavra}"`);
      });
    });
  });
  test('divisão por artigo mantém as notas', async () => {
    const r = await capturar('v5.html', { unidade: 'artigo', area: '#pg-doc' });
    const tudo = r.json.trechos.map((x) => x.texto).join('\n');
    for (const s of ['Texto do voto com nota', 'Conforme Tema 1.082/STJ', 'Art. 10. É instituído', 'Parágrafo único', 'Art. 10-A. Cabe']) assert.ok(tudo.includes(s), s);
  });

  // ---- 3. página lenta
  for (const q of ['m=velho', 'm=aviso', 'm=branco', 'm=velho&relogio=1', 'm=velho&travado=1', 'm=velho&atraso=6000']) {
    for (const area of [null, '#d']) {
      test(`página lenta não é pulada: ${q}, área ${area}`, async () => {
        const r = await capturar(`lento.html?${q}`, { area });
        assert.deepEqual(folhas(r), [1, 2, 3, 4], r.registro);
        assert.deepEqual(r.json.trechos.map((t) => t.localizacao.pagina_visualizador), [1, 2, 3, 4]);
        assert.equal(r.json.conferencia.completo, true, r.registro);
      });
    }
  }
  test('página que nunca chega é apontada', async () => {
    const r = await capturar('lento.html?m=velho&atraso=600000', { area: '#d', limite: 1000 });
    assert.equal(r.json.conferencia.completo, false);
    assert.deepEqual(r.json.conferencia.faltantes, [2, 3, 4]);
  });

  // ---- 4. fim falso
  for (const formato of ['json', 'txt']) {
    test(`site que cai no meio não vira fim do documento (${formato})`, async () => {
      const r = await capturar('queda.html', { area: '#d', formato, limite: 1500 });
      assert.match(r.registro, /ATENÇÃO: o arquivo pode estar INCOMPLETO.*faltam: 4 a 10/);
      if (r.json) { assert.deepEqual(folhas(r), [1, 2, 3]); assert.deepEqual(r.json.conferencia.faltantes, [4, 5, 6, 7, 8, 9, 10]); } else assert.match(r.arquivo.toString(), /INCOMPLETO.*4 a 10/);
    });
  }
  test('sem total, para no fim (mesmo com relógio na tela) e pede conferência', async () => {
    const r = await capturar('queda.html?semtotal=1&relogio=1', { limite: 1500 });
    assert.deepEqual(folhas(r), [1, 2, 3], r.registro);
    assert.equal(r.json.conferencia.completo, null);
    assert.match(r.registro, /não deu para comparar com o total/);
  });
  test('máximo de páginas avisa o que ficou de fora', async () => {
    const r = await capturar('queda.html', { area: '#d', max: 2 });
    assert.deepEqual(r.json.conferencia.faltantes, [3, 4, 5, 6, 7, 8, 9, 10]);
  });
  test('parar no meio avisa que está incompleto', async () => {
    const r = await capturar('lento.html?m=velho&atraso=60000', { area: '#d', pararApos: 3500 });
    assert.match(r.registro, /INCOMPLETO. Motivo da parada: interrompido por você/);
  });

  // ---- 5. quadro separado e documento desenhado
  for (const [q, area] of [['', '#d'], ['', null], ['?m=recria', '#d']]) {
    test(`documento em quadro separado do botão: ${q || 'fixo'}, área ${area}`, async () => {
      const r = await capturar(`quadro.html${q}`, { area });
      assert.deepEqual(folhas(r), [1, 2, 3, 4], r.registro);
    });
  }
  for (const m of ['canvas', 'webgl', 'svg', 'fechado']) {
    test(`documento desenhado: ${m}`, async () => {
      const r = await capturar(`desenho.html?m=${m}`, { modo: 'imagem' });
      assert.deepEqual(r.imagens.map((i) => i.cores[0][0]), [50, 100, 150, 200], r.registro);
    });
  }

  // ---- visualizadores que já funcionavam
  for (const [pagina, area, n] of [['v2.html?m=int', '#pg-doc', 3], ['v2.html?m=page', null, 3], ['v3.html', '#pg-doc', 3], ['v4.html', '#pg-doc', 2],
    ['v5.html', '#pg-doc', 2], ['v6.html?m=fixo', null, 3], ['v6.html?m=shadow', null, 3], ['v6.html?m=id', '#page-1', 3], ['v7.html', null, 2], ['viewer.html', '#doc', 5]]) {
    test(`segue funcionando: ${pagina}`, async () => {
      const r = await capturar(pagina, { area });
      assert.equal(r.json.trechos.length, n, r.registro);
      assert.doesNotMatch(r.registro, /INCOMPLETO|Erro/);
    });
  }
  test('segue funcionando: PDF de impressão', async () => {
    const r = await capturar('v2.html?m=page', { modo: 'pdf' });
    assert.equal(r.arquivo.subarray(0, 5).toString(), '%PDF-');
    assert.match(r.registro, /Página 3 capturada/);
  });
});
