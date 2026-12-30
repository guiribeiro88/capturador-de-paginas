/* Capturador de Páginas — painel de controle.
 * Ao abrir, procura o botão "próxima" e a área do documento e os mostra na página.
 * Fluxo: captura a página atual -> clica em "próxima" -> espera o conteúdo
 * trocar -> repete. No fim, junta tudo num PDF (ou salva um por página). */

const params = new URLSearchParams(location.search);
const tabId = Number(params.get('tab'));
const winId = Number(params.get('win'));
const $ = (id) => document.getElementById(id);

let origem = '';
// next e area são seletores; quadros guarda em que quadro (iframe) cada um está
let cfg = { next: null, area: null, quadros: {} };
let parar = false;
let rodando = false;

// ---------------------------------------------------------------- utilidades
function log(msg) {
  const hora = new Date().toLocaleTimeString('pt-BR');
  $('log').textContent += `[${hora}] ${msg}\n`;
  $('log').scrollTop = $('log').scrollHeight;
}
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

function base64ParaBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function nomeSeguro(s) {
  return (s || '').replace(/[\\/:*?"<>|~%\u0000-\u001f\u200b-\u200f\u2028-\u202e]+/g, '-').replace(/\s+/g, ' ')
    .slice(0, 100).replace(/^[\s.-]+|[\s.-]+$/g, '') || 'paginas';
}

async function baixar(bytes, filename, tipo = 'application/pdf') {
  const url = URL.createObjectURL(new Blob([bytes], { type: tipo }));
  // se o sistema recusar o nome (vem do título da página), tenta sem acentos e, por
  // fim, um nome neutro: a captura não pode se perder por causa disso
  const simples = filename.normalize('NFD').replace(/[^\x20-\x7e]/g, '');
  const neutro = filename.replace(/[^/]+(?=(-\d+)?\.\w+$)/, 'paginas').replace(/^[^/]+\//, 'paginas/');
  let salvo = null, erro = null;
  for (const nome of new Set([filename, simples, neutro])) {
    try {
      await chrome.downloads.download({ url, filename: nome, conflictAction: 'uniquify', saveAs: false });
      salvo = nome; break;
    } catch (e) { erro = e; }
  }
  if (!salvo) throw erro;
  setTimeout(() => URL.revokeObjectURL(url), 120000);
  return salvo;
}

async function exec(func, args = [], frameId = 0) {
  const [r] = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    func,
    args,
  });
  return r ? r.result : undefined;
}

// Entre os quadros em que o seletor existe, prefere o que foi escolhido (mesmo
// endereço, sem contar os parâmetros); sem essa informação, a página principal.
function escolherQuadro(lista, dica) {
  if (!lista.length) return null;
  const principal = lista.find((r) => r.frameId === 0);
  if (dica && !dica.principal) {
    return lista.find((r) => r.frameId !== 0 && r.caminho === dica.caminho) ||
      lista.find((r) => r.frameId !== 0) || principal;
  }
  return principal || lista[0];
}

// Procura em qual frame (página principal ou iframe) está o botão ou a área.
async function acharFrame(qual) {
  if (!cfg[qual]) return null;
  const res = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: (s) => { try { return document.querySelector(s) ? location.origin + location.pathname : null; } catch (e) { return null; } },
    args: [cfg[qual]],
  });
  const q = escolherQuadro(res.filter((r) => r.result).map((r) => ({ frameId: r.frameId, caminho: r.result })), (cfg.quadros || {})[qual]);
  return q ? q.frameId : null;
}

// ---------------------------------------------------------- configuração
const OPCOES = ['modo', 'escala', 'saida', 'folha', 'formatoTexto', 'unidade', 'maxPag', 'espera', 'limite'];

async function salvarOpcoes() {
  await chrome.storage.local.set({ opcoes: Object.fromEntries(OPCOES.map((id) => [id, $(id).value])) });
}

async function salvarCfg() {
  await chrome.storage.local.set({ ['sel:' + origem]: cfg });
}

async function carregarOpcoes() {
  const { opcoes = {} } = await chrome.storage.local.get('opcoes');
  for (const [k, v] of Object.entries(opcoes)) if ($(k)) $(k).value = v;
}

// Como cada escolha foi feita: 'guardado' | 'achado' | 'duvida' | 'marcado' | null
const fonte = { next: null, area: null };

function mostrarCfg() {
  const dizer = (el, seletor, texto, estado) => {
    el.textContent = texto; el.title = seletor || ''; el.dataset.estado = estado;
  };
  const frase = { guardado: 'usado da última vez neste site', achado: 'encontrado', duvida: 'acho que é este; confira a moldura', marcado: 'marcado por você' };
  dizer($('selNext'), cfg.next, cfg.next ? frase[fonte.next] || 'marcado' : 'não encontrei; clique em Apontar',
    !cfg.next ? 'falta' : fonte.next === 'duvida' ? 'duvida' : 'ok');
  dizer($('selArea'), cfg.area, cfg.area ? frase[fonte.area] || 'marcada' : 'página inteira', cfg.area ? 'ok' : 'neutro');
  $('iniciar').disabled = rodando || !cfg.next;
}

function mostrarResultado(texto, estado) {
  $('resultado').textContent = texto;
  $('resultado').dataset.estado = estado;
  $('resultado').hidden = !texto;
}

// ------------------------------------------------------ busca automática
// Injetada em cada quadro: procura o botão "próxima" e a área do documento.
function procurarNaPagina() {
  if (!document.body) return null;
  const semAcento = (t) => (t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
  const caixa = (e) => e.getBoundingClientRect();
  const visivel = (e) => {
    const r = caixa(e);
    if (r.width < 4 || r.height < 4) return false;
    const cs = getComputedStyle(e);
    return cs.visibility !== 'hidden' && Number(cs.opacity) > 0.05;
  };

  // texto curto em volta do campo, mesmo que ele esteja embrulhado em várias caixas
  const textoEmVolta = (i) => {
    for (let p = i.parentElement, k = 0; p && k < 4; p = p.parentElement, k++) {
      const t = (p.innerText || '').trim();
      if (t) return t.length <= 60 ? t : '';
    }
    return '';
  };

  // ---- onde o site mostra o número da página ("[3] de 10", "3 / 10")
  const PAG = /pag|page|folha|\bfl\b/;
  const indicadores = [];
  for (const i of document.querySelectorAll('input')) {
    if (!/^(text|number|tel|search|)$/i.test(i.type) || !/^\s*\d{1,6}\s*$/.test(i.value) || !visivel(i)) continue;
    const dizeres = semAcento(['aria-label', 'name', 'id', 'placeholder', 'title', 'class'].map((a) => i.getAttribute(a) || '').join(' ') +
      ' ' + [...(i.labels || [])].map((l) => l.innerText).join(' ') + ' ' + textoEmVolta(i));
    if (PAG.test(dizeres) || /(\bde\b|\bof\b|\/)\s*\d/.test(dizeres)) indicadores.push(i);
  }
  for (const e of document.querySelectorAll('span,div,p,li,label,b,strong,small')) {
    if (e.children.length > 3) continue;
    const t = semAcento(e.textContent);
    if (t.length <= 30 && /^(?:pag(?:ina)?s?\.?|page)?\s*:?\s*\d{1,6}\s*(?:de|of|\/)\s*\d{1,6}$/.test(t) && visivel(e)) indicadores.push(e);
  }

  // ---- botão "próxima"
  const CLICAVEIS = 'button,a,[role="button"],[onclick],input[type="button"],input[type="image"],input[type="submit"]';
  const SEMPRE_FORA = /ultim|\blast\b|anterior|\bprev|voltar|\bback\b|ocorrenc|\bfind|localizar/;
  const OUTRA_COISA = /documento|document\b|process|julgado|result|capitulo|chapter|artigo|article|\bmes\b|month|\bano\b|\byear|slide|carrossel|carousel|video|faixa|track|passo|\bstep|etapa|noticia/;
  const candidatos = [], semNome = [];
  // setas que não são botões de verdade: desenho pequeno com o cursor de "mãozinha"
  const setas = new Set();
  for (const d of document.querySelectorAll('svg,i,img')) {
    if (d.closest(CLICAVEIS) || caixa(d).width > 64 || getComputedStyle(d).cursor !== 'pointer') continue;
    let e = d;
    while (e.parentElement && caixa(e.parentElement).width <= 100 && getComputedStyle(e.parentElement).cursor === 'pointer') e = e.parentElement;
    setas.add(e);
  }
  for (const e of [...document.querySelectorAll(CLICAVEIS), ...setas]) {
    if (!visivel(e)) continue;
    const r = caixa(e);
    if (r.width * r.height > 60000) continue;
    const dentro = [...e.querySelectorAll('img,svg,i,span,use,title')].slice(0, 12);
    const nome = semAcento([
      e.getAttribute('aria-label'), e.title, e.tagName === 'INPUT' ? e.value || e.alt : (e.innerText || '').slice(0, 60),
      ...dentro.map((d) => [d.getAttribute('aria-label'), d.getAttribute('alt'), d.getAttribute('title'), /^title$/i.test(d.tagName) ? d.textContent : ''].join(' ')),
    ].filter(Boolean).join(' '));
    // nomes técnicos, separados em palavras: "btnNextPage" -> "btn-next-page"
    const tecnico = semAcento([e, ...dentro].map((d) => [d.id, d.getAttribute('class'), d.getAttribute('data-testid'), d.getAttribute('href') && /^use$/i.test(d.tagName) ? d.getAttribute('href') : ''].join(' '))
      .join(' ').replace(/([a-z])([A-Z])/g, '$1-$2')).replace(/[_\s]+/g, '-');
    if (SEMPRE_FORA.test(nome) || /(^|-)(last|prev|previous|anterior|ultima|find|search|slick|swiper|carousel|datepicker|calendar)(-|$)/.test(tecnico)) continue;
    if (OUTRA_COISA.test(nome) && !/pagina|page|folha/.test(nome)) continue;

    const perto = indicadores.some((i) => {
      let p = i.parentElement;
      for (let k = 0; k < 3 && p && p !== document.body; k++, p = p.parentElement) if (p.contains(e)) return true;
      const c = caixa(i);
      return Math.abs((c.top + c.bottom) - (r.top + r.bottom)) <= 80; // na mesma linha
    });
    let pontos = 0;
    const vale = (n) => { pontos = Math.max(pontos, n); };
    if (/\b(proxim[ao]|next|seguinte|avancar)\b.{0,6}\b(pagina|page|folha|pag)|pagina seguinte/.test(nome)) vale(12);
    else if (/^\W*(proxim[ao]|next|seguinte|avancar)\W*((proxim[ao]|next|seguinte|avancar)\W*)*$/.test(nome)) vale(9);
    else if (/\b(proxim[ao]|next|seguinte)\b/.test(nome)) vale(5);
    if (e.getAttribute('rel') === 'next') vale(8);
    if (/(^|-)(next|proxim[ao]|seguinte|avancar)(-|$)/.test(tecnico)) vale(6);
    if (/^(>|›|→|❯|▶|►)$/.test(nome) || /navigate_next|chevron_right|arrow_forward|arrow_right/.test(nome)) vale(4);
    if (/(chevron|arrow|angle|caret|seta)-?(right|forward|direita)/.test(tecnico)) vale(4);
    if (pontos && perto) pontos += 3;
    const form = e.closest('form');
    if (form && form.querySelector('textarea,input[type="password"]')) pontos -= 6; // "avançar" de formulário
    if (pontos >= 5) candidatos.push({ e, pontos, perto });
    else if (!pontos && !nome && perto) semNome.push(e);
  }
  // só ícones, sem nome nenhum: vale a posição em relação ao número da página
  if (!candidatos.length && semNome.length) {
    const meio = (e) => { const r = caixa(e); return (r.left + r.right) / 2; };
    for (const i of indicadores) {
      const direita = semNome.filter((e) => meio(e) > meio(i)).sort((a, b) => meio(a) - meio(b));
      const temEsquerda = semNome.some((e) => meio(e) < meio(i));
      // "1 / 5 [<] [>]": os dois à direita, o primeiro é o de voltar
      const e = !temEsquerda && direita.length > 1 ? direita[1] : direita[0];
      if (e) { candidatos.push({ e, pontos: 5, perto: true }); break; }
    }
  }
  candidatos.sort((a, b) => b.pontos - a.pontos);
  const melhor = candidatos[0];
  const empate = melhor && candidatos.some((c) => c !== melhor && c.pontos === melhor.pontos && !melhor.e.contains(c.e) && !c.e.contains(melhor.e));

  // ---- área do documento: quanto conteúdo há em cada elemento
  const peso = new Map();
  let total = 0;
  const somar = (e, n) => { total += n; for (let a = e; a && a !== document.documentElement; a = a.parentElement) peso.set(a, (peso.get(a) || 0) + n); };
  const andar = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let t = andar.nextNode(); t; t = andar.nextNode()) {
    const n = t.data.trim().length, pai = t.parentElement;
    if (n && pai && !pai.closest('body > header,body > footer,button,select,nav,script,style,noscript,label,[role="toolbar"],[role="navigation"]') && pai.getClientRects().length) somar(pai, n);
  }
  for (const m of document.querySelectorAll('img,canvas,svg,embed,object,*')) {
    const figura = /^(img|canvas|svg|embed|object)$/i.test(m.tagName);
    if (!figura && !m.shadowRoot && !(m.tagName.includes('-') && !m.childNodes.length)) continue;
    const r = caixa(m);
    if (r.width > 100 && r.height > 100 && m.parentElement) somar(m.parentElement === document.body ? m : m.parentElement, r.width * r.height / 100);
  }
  const limpo = (e) => !(melhor && e.contains(melhor.e)) && !indicadores.some((i) => i.tagName === 'INPUT' && e.contains(i)) &&
    ![...e.querySelectorAll('nav,[role="navigation"],[role="toolbar"],[role="banner"]')].some(visivel) &&
    !(e === document.body && document.querySelector('body > header,body > footer'));
  let area = null;
  if (total) {
    // o painel que rola e ocupa mais espaço na tela; índices e miniaturas ao lado são estreitos
    let base = null, maior = 0;
    for (const e of document.body.querySelectorAll('*')) {
      if (!peso.get(e) || e.clientWidth < innerWidth * 0.4 || e.clientWidth * e.clientHeight < innerWidth * innerHeight * 0.25) continue;
      if (!/(auto|scroll|overlay)/.test(getComputedStyle(e).overflowY)) continue;
      const t = e.clientWidth * e.clientHeight;
      if (t > maior) { maior = t; base = e; }
    }
    // desce até deixar de fora o botão e os menus, sem largar conteúdo
    const alvo = peso.get(base || document.body);
    for (let e = base || document.body; e;) {
      if (limpo(e)) { area = e; break; }
      e = [...e.children].find((f) => /^(DIV|MAIN|SECTION|ARTICLE)$|-/.test(f.tagName) && (peso.get(f) || 0) >= alvo * 0.8);
    }
  }

  const css = window.__ipsCaminhoCss;
  return {
    caminho: location.origin + location.pathname, w: innerWidth, h: innerHeight, conteudo: total,
    botao: melhor ? { seletor: css(melhor.e), marca: { tag: melhor.e.tagName.toLowerCase(), ...window.__ipsMarca(melhor.e) }, pontos: melhor.pontos, certeza: melhor.pontos >= 8 && !empate } : null,
    area: area ? css(area) : null,
  };
}

async function procurar() {
  await emTodos(instalarAjudantes);
  const res = (await emTodos(procurarNaPagina)).filter((r) => r.result).map((r) => ({ frameId: r.frameId, ...r.result }));
  const topo = res.find((r) => r.frameId === 0);
  if (!topo) return { next: null, area: null };
  const quadro = (r) => ({ principal: r.frameId === 0, caminho: r.caminho });
  const comBotao = res.filter((r) => r.botao).sort((a, b) => b.botao.pontos - a.botao.pontos)[0];
  // documento num quadro grande (iframe)?
  const tela = topo.w * topo.h;
  const interno = res.filter((r) => r.frameId !== 0 && r.conteudo && r.w * r.h >= 0.3 * tela).sort((a, b) => b.conteudo - a.conteudo)[0];
  const doc = interno && (interno.w * interno.h >= 0.5 * tela || interno.conteudo > topo.conteudo) ? interno : topo;
  const area = doc.area || (doc === topo ? null : 'body');
  return {
    next: comBotao ? { seletor: comBotao.botao.seletor, certeza: comBotao.botao.certeza, marca: comBotao.botao.marca, quadro: quadro(comBotao) } : null,
    area: area ? { seletor: area, quadro: quadro(doc) } : null,
  };
}

const emTodos = (func, args = []) => chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func, args });

// Desenha as molduras (vermelha no botão, azul no documento) por alguns segundos.
function desenharMolduras(itens, ms) {
  if (window.__ipsMolduras) window.__ipsMolduras();
  const partes = [];
  const achar = (i) => (i.botao && window.__ipsBotao && window.__ipsBotao.isConnected ? window.__ipsBotao : document.querySelector(i.seletor));
  for (const item of itens) {
    const { cor, nome } = item;
    const alvo = achar(item);
    if (!alvo) continue;
    const m = document.createElement('div'), r = document.createElement('div');
    m.style.cssText = `position:fixed;z-index:2147483647;pointer-events:none;box-sizing:border-box;border:3px solid ${cor};border-radius:4px`;
    r.style.cssText = `position:fixed;z-index:2147483647;pointer-events:none;background:${cor};color:#fff;font:bold 12px system-ui,sans-serif;padding:2px 8px;border-radius:3px`;
    r.textContent = nome;
    document.documentElement.append(m, r);
    partes.push({ item, m, r });
  }
  if (!partes.length) return;
  const posicionar = () => {
    for (const { item, m, r } of partes) {
      const e = achar(item);
      if (!e) { m.style.display = r.style.display = 'none'; continue; }
      const b = e.getBoundingClientRect();
      const x0 = Math.max(0, b.left - 3), y0 = Math.max(0, b.top - 3), x1 = Math.min(innerWidth, b.right + 3), y1 = Math.min(innerHeight, b.bottom + 3);
      Object.assign(m.style, { display: 'block', left: x0 + 'px', top: y0 + 'px', width: Math.max(0, x1 - x0) + 'px', height: Math.max(0, y1 - y0) + 'px' });
      r.style.display = 'block';
      r.style.left = Math.max(0, Math.min(x0, innerWidth - r.offsetWidth)) + 'px';
      r.style.top = (y0 >= r.offsetHeight ? y0 - r.offsetHeight : y0) + 'px';
    }
  };
  posicionar();
  const relogio = setInterval(posicionar, 150);
  const fim = setTimeout(() => window.__ipsMolduras && window.__ipsMolduras(), ms);
  window.__ipsMolduras = () => {
    clearInterval(relogio); clearTimeout(fim);
    partes.forEach(({ m, r }) => { m.remove(); r.remove(); });
    window.__ipsMolduras = null;
  };
}

async function tirarMolduras() {
  await emTodos(() => { if (window.__ipsMolduras) window.__ipsMolduras(); }).catch(() => {});
}

async function mostrarMolduras() {
  await tirarMolduras();
  const porQuadro = new Map();
  for (const [qual, cor, nome] of [['area', '#1f6feb', 'Documento'], ['next', '#d1242f', 'Botão de avançar']]) {
    const f = qual === 'next' ? (await lerBotao()).frame : await acharFrame(qual);
    if (f != null) porQuadro.set(f, [...(porQuadro.get(f) || []), { seletor: cfg[qual], cor, nome, botao: qual === 'next' }]);
  }
  for (const [f, itens] of porQuadro) if (!rodando) await exec(desenharMolduras, [itens, 20000], f);
}

// Prepara tudo para a captura: usa o que foi guardado para o site, se ainda existir
// nesta página; o resto, procura. Páginas que demoram a montar são tentadas de novo.
let preparo = 0;
async function preparar(ignorarGuardado = false) {
  const vez = ++preparo;
  const tab = await chrome.tabs.get(tabId);
  let nova = tab.url || '';
  try { nova = new URL(tab.url).origin; } catch (e) { /* endereço sem origem */ }
  origem = nova;
  $('aba').textContent = tab.title || tab.url;
  if (!$('nome').dataset.mexido) $('nome').value = nomeSeguro(tab.title);
  const guardado = (await chrome.storage.local.get('sel:' + origem))['sel:' + origem];
  cfg = guardado && !ignorarGuardado ? { quadros: {}, ...guardado } : { next: null, area: null, quadros: {} };
  fonte.next = cfg.next ? 'guardado' : null; fonte.area = cfg.area ? 'guardado' : null;
  mostrarCfg();
  $('dica').textContent = 'Procurando o botão de avançar e o documento…';

  const temNext = cfg.next && (await lerBotao()).existe;
  const temArea = cfg.area ? (await acharFrame('area')) != null : temNext; // "página inteira" também foi uma escolha
  for (let k = 0; k < 7 && !(temNext && temArea); k++) {
    if (k) await dormir(1000);
    if (vez !== preparo || rodando) return;
    const a = await procurar();
    if (vez !== preparo || rodando) return;
    if (!temNext) { cfg.next = a.next && a.next.seletor; cfg.quadros.next = a.next && a.next.quadro; cfg.marca = a.next && a.next.marca; fonte.next = a.next && (a.next.certeza ? 'achado' : 'duvida'); }
    if (!temArea) { cfg.area = a.area && a.area.seletor; cfg.quadros.area = a.area && a.area.quadro; fonte.area = a.area && 'achado'; }
    if (cfg.next && (temArea || a.area || k >= 1)) break; // sem área, vale a página inteira
  }
  if (vez !== preparo || rodando) return;
  mostrarCfg();
  const pv = await lerNumeroPagina([0, await acharFrame('next'), await acharFrame('area')]);
  $('dica').textContent = !cfg.next
    ? 'Não encontrei o botão de avançar. Clique em "Apontar" e depois no botão da página.'
    : 'Confira as molduras na página: vermelha no botão de avançar, azul no documento. Se estiverem certas, clique em Capturar.' +
      (pv && pv.valor > 1 ? ` Atenção: o site está na página ${pv.valor}${pv.total ? ' de ' + pv.total : ''}; a captura começa daí.` : '');
  await mostrarMolduras();
}

// ------------------------------------------------------ seletor visual
// Injetada antes das outras. __ipsCaminhoCss monta o seletor que reencontra um
// elemento; __ipsMarca descreve a aparência do botão (desenho, nome e posição), porque
// o mesmo seletor pode passar a apontar para a seta de voltar quando ela surge.
function instalarAjudantes() {
  window.__ipsMarca = (el) => {
    const r = el.getBoundingClientRect();
    const icones = [...el.querySelectorAll('svg,path,polyline,polygon,use,img,i')].slice(0, 12);
    const nome = [el.getAttribute('aria-label'), el.title, el.value, (el.innerText || '').slice(0, 60)].join(' ').replace(/\d+/g, '').replace(/\s+/g, ' ').trim();
    const giro = [el, ...icones.slice(0, 1)].map((e) => { const t = getComputedStyle(e); return [t.transform, t.rotate, t.scale].join(); }).join('/');
    const desenho = icones.map((e) => ['d', 'points', 'href', 'xlink:href', 'src'].map((a) => e.getAttribute(a) || '').join('') +
      (e.tagName === 'I' ? e.className + e.textContent : '')).join('|');
    return { conteudo: [nome, giro, desenho].join('§'), x: (r.left + r.right) / 2 / innerWidth };
  };
  window.__ipsCaminhoCss = (el) => {
    const unico = (s) => { try { return document.querySelectorAll(s).length === 1; } catch (e) { return false; } };
    const idEstavel = (n) => n.id && !/\d/.test(n.id) && unico('#' + CSS.escape(n.id));
    if (idEstavel(el)) return '#' + CSS.escape(el.id);
    const tag = el.tagName.toLowerCase();
    for (const at of ['aria-label', 'data-testid', 'data-test-id', 'title', 'name']) {
      const v = el.getAttribute(at);
      if (v && !/\d/.test(v)) { // com número, pode mudar a cada página
        const s = `${tag}[${at}="${CSS.escape(v)}"]`;
        if (unico(s)) return s;
      }
    }
    const partes = [];
    let n = el;
    while (n && n.nodeType === 1 && n !== document.documentElement) {
      if (idEstavel(n)) { partes.unshift('#' + CSS.escape(n.id)); break; }
      let p = n.tagName.toLowerCase();
      const pai = n.parentElement;
      if (pai) {
        const iguais = [...pai.children].filter((c) => c.tagName === n.tagName);
        if (iguais.length > 1) p += `:nth-of-type(${iguais.indexOf(n) + 1})`;
      }
      partes.unshift(p);
      n = pai;
    }
    return partes.join(' > ');
  };
}

// Função injetada na página (em todos os frames) para escolher um elemento.
function seletorVisual(tipo) {
  if (window.__ipsPicker) window.__ipsPicker.cancelar(true);

  const caixa = document.createElement('div');
  caixa.style.cssText =
    'position:fixed;z-index:2147483647;pointer-events:none;border:2px solid #e5534b;' +
    'background:rgba(229,83,75,.12);border-radius:3px;transition:all .05s;display:none';
  const rotulo = document.createElement('div');
  rotulo.style.cssText =
    'position:fixed;z-index:2147483647;pointer-events:none;background:#e5534b;color:#fff;' +
    'font:12px system-ui,sans-serif;padding:2px 6px;border-radius:3px;display:none';
  document.documentElement.append(caixa, rotulo);

  let atual = null;
  let pilha = [];

  const desenhar = () => {
    if (!atual) return;
    const r = atual.getBoundingClientRect();
    Object.assign(caixa.style, {
      display: 'block', left: r.left + 'px', top: r.top + 'px',
      width: r.width + 'px', height: r.height + 'px',
    });
    rotulo.textContent =
      (tipo === 'next' ? 'Botão próxima: ' : 'Área: ') +
      atual.tagName.toLowerCase() + ` (${Math.round(r.width)}×${Math.round(r.height)})`;
    Object.assign(rotulo.style, {
      display: 'block', left: Math.max(0, r.left) + 'px',
      top: Math.max(0, r.top - 22) + 'px',
    });
  };

  const caminhoCss = window.__ipsCaminhoCss;

  const bloquear = (e) => { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); };

  const aoMover = (e) => {
    let alvo = e.target;
    if (alvo === caixa || alvo === rotulo) return;
    if (tipo === 'next') alvo = alvo.closest('button,a,[role="button"],[onclick]') || alvo;
    if (alvo !== atual) { atual = alvo; pilha = []; desenhar(); }
    if (!document.hasFocus()) { try { window.focus(); } catch (er) { /* ignora */ } }
  };

  const confirmar = () => {
    if (!atual) return;
    const selector = caminhoCss(atual);
    const marca = { tag: atual.tagName.toLowerCase(), ...window.__ipsMarca(atual) };
    limpar();
    chrome.runtime.sendMessage({ tipo: 'escolhido', qual: tipo, selector, caminho: location.origin + location.pathname, marca });
  };

  const aoClicar = (e) => { bloquear(e); confirmar(); };

  const aoTeclar = (e) => {
    if (e.key === 'Escape') { bloquear(e); limpar(); chrome.runtime.sendMessage({ tipo: 'cancelado' }); }
    else if (e.key === 'Enter') { bloquear(e); confirmar(); }
    else if (e.key === 'ArrowUp' && atual && atual.parentElement && atual.parentElement !== document.documentElement) {
      bloquear(e); pilha.push(atual); atual = atual.parentElement; desenhar();
    } else if (e.key === 'ArrowDown' && pilha.length) {
      bloquear(e); atual = pilha.pop(); desenhar();
    }
  };

  const eventosBloqueados = ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'dblclick'];
  const limpar = () => {
    window.removeEventListener('mousemove', aoMover, true);
    window.removeEventListener('click', aoClicar, true);
    window.removeEventListener('keydown', aoTeclar, true);
    window.removeEventListener('scroll', desenhar, true);
    eventosBloqueados.forEach((ev) => window.removeEventListener(ev, bloquear, true));
    caixa.remove(); rotulo.remove();
    window.__ipsPicker = null;
  };

  window.addEventListener('mousemove', aoMover, true);
  window.addEventListener('click', aoClicar, true);
  window.addEventListener('keydown', aoTeclar, true);
  window.addEventListener('scroll', desenhar, true);
  eventosBloqueados.forEach((ev) => window.addEventListener(ev, bloquear, true));
  window.__ipsPicker = { cancelar: limpar };
}

async function escolher(tipo) {
  if (rodando) return;
  preparo++; // cancela a busca automática em andamento
  await tirarMolduras();
  await emTodos(instalarAjudantes);
  await chrome.windows.update(winId, { focused: true });
  await chrome.tabs.update(tabId, { active: true });
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: seletorVisual,
    args: [tipo],
  });
  log(tipo === 'next'
    ? 'Clique na seta "próxima" da página.'
    : 'Passe o mouse sobre o documento; use ↑ para ampliar e clique para confirmar.');
}

chrome.runtime.onMessage.addListener(async (msg, sender) => {
  if (!sender.tab || sender.tab.id !== tabId) return;
  // encerra o seletor nos demais frames
  chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: () => { if (window.__ipsPicker) window.__ipsPicker.cancelar(); },
  }).catch(() => {});
  if (msg.tipo === 'escolhido') {
    cfg[msg.qual] = msg.selector;
    cfg.quadros = { ...cfg.quadros, [msg.qual]: { principal: sender.frameId === 0, caminho: msg.caminho } };
    if (msg.qual === 'next') cfg.marca = msg.marca;
    fonte[msg.qual] = 'marcado';
    await salvarCfg();
    mostrarCfg();
    if (cfg.next) $('dica').textContent = 'Tudo pronto. Clique em Capturar.';
    log(`${msg.qual === 'next' ? 'Botão escolhido' : 'Área escolhida'}: ${msg.selector}`);
    chrome.windows.getCurrent().then((w) => chrome.windows.update(w.id, { focused: true }));
  } else if (msg.tipo === 'cancelado') {
    log('Escolha cancelada.');
  }
});

// ---------------------------------------------- funções injetadas na página
// Reencontra o botão "próxima" e confere se ainda é ele, e não a seta de voltar.
function infoBotao(sel, marca) {
  window.__ipsBotao = null;
  let el = null;
  try { el = document.querySelector(sel); } catch (e) { return { existe: false }; }
  if (marca) {
    const dist = (e) => Math.abs(window.__ipsMarca(e).x - marca.x);
    const mostra = (e) => e.getBoundingClientRect().width > 0;
    const iguais = [...document.querySelectorAll(marca.tag)].filter((e) => mostra(e) && window.__ipsMarca(e).conteudo === marca.conteudo)
      .sort((a, b) => dist(a) - dist(b));
    if (el && iguais.includes(el) && dist(el) <= dist(iguais[0]) + 0.02) { /* é o mesmo */ } else if (iguais.length) el = iguais[0];
    // mudou de aparência (nome novo a cada página, por exemplo): só vale no mesmo lugar
    else if (el && mostra(el) && dist(el) > 0.02) el = null;
    if (el && mostra(el) && dist(el) > 0.25) el = null; // foi parar do outro lado da tela: é outro botão
  }
  if (!el) return { existe: false };
  window.__ipsBotao = el;
  const r = el.getBoundingClientRect();
  const cs = getComputedStyle(el);
  const classe = el.getAttribute('class') || '';
  const desabilitado =
    el.disabled === true ||
    el.getAttribute('aria-disabled') === 'true' ||
    /(^|[\s_-])disabled($|[\s_-])/i.test(classe) ||
    cs.pointerEvents === 'none' || cs.visibility === 'hidden' || cs.display === 'none' ||
    (r.width === 0 && r.height === 0);
  return { existe: true, desabilitado, caminho: location.origin + location.pathname, marca: { tag: el.tagName.toLowerCase(), ...window.__ipsMarca(el) } };
}

function prepararClique(sel, sintetico) {
  const el = window.__ipsBotao && window.__ipsBotao.isConnected ? window.__ipsBotao : document.querySelector(sel);
  if (!el) return null;
  let r = el.getBoundingClientRect();
  if (r.top < 0 || r.left < 0 || r.bottom > innerHeight || r.right > innerWidth) {
    el.scrollIntoView({ block: 'center', inline: 'center' });
    r = el.getBoundingClientRect();
  }
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  if (sintetico) {
    const base = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0, view: window };
    el.dispatchEvent(new PointerEvent('pointerdown', { ...base, pointerType: 'mouse', isPrimary: true }));
    el.dispatchEvent(new MouseEvent('mousedown', base));
    el.dispatchEvent(new PointerEvent('pointerup', { ...base, pointerType: 'mouse', isPrimary: true }));
    el.dispatchEvent(new MouseEvent('mouseup', base));
    el.dispatchEvent(new MouseEvent('click', base));
  }
  return { x, y };
}

// Retrato do que está na tela, para saber se a página trocou. Separa o CONTEÚDO
// (texto, imagens, desenhos em canvas) dos INDÍCIOS (endereço, campos, número da
// página), que muitos sites atualizam antes de o conteúdo novo chegar.
function assinatura(areaSel) {
  if (!document.body) return { semCorpo: true, w: innerWidth, h: innerHeight };
  const area = areaSel ? document.querySelector(areaSel) : null;
  const raiz = area || document.body;
  const hash = (t) => { let h = 5381; for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) | 0; return h; };
  const visivel = (r) => r.width > 0 && r.height > 0;

  // inclui o que está dentro de componentes (shadow DOM), que innerText não vê
  let texto = raiz.innerText || '';
  const elementos = [];
  const juntar = (no) => {
    for (const e of no.querySelectorAll('*')) {
      elementos.push(e);
      if (!e.shadowRoot) continue;
      for (const f of e.shadowRoot.children) if (!/^(STYLE|SCRIPT|LINK)$/.test(f.tagName)) texto += '\n' + (f.innerText || '');
      juntar(e.shadowRoot);
    }
  };
  if (raiz.shadowRoot) {
    for (const f of raiz.shadowRoot.children) if (!/^(STYLE|SCRIPT|LINK)$/.test(f.tagName)) texto += '\n' + (f.innerText || '');
    juntar(raiz.shadowRoot);
  }
  juntar(raiz);

  // sem área escolhida, o texto inclui as barras do site: o número da página
  // e o relógio não contam como conteúdo
  // ("Página 3", "Página 3 de 10", "3 / 10", "3"; mas não "conforme a página 3")
  const RX_NUM = new RegExp([
    '(?:p[áa]g(?:ina)?s?\\.?|page)\\s*:?\\s*\\d+\\s*(?:de|of|/)\\s*\\d+',
    '^[^\\p{L}\\d]*(?:p[áa]g(?:ina)?s?\\.?|page)\\s*:?\\s*\\d+',
    '^[^\\p{L}\\d]*\\d+\\s*(?:de|of|/)\\s*\\d+[^\\p{L}\\d]*$',
    '^\\s*\\d{1,6}\\s*$',
  ].join('|'), 'giu');
  const curta = (l) => l.length <= 40;
  const conteudoTexto = area ? texto : texto.split('\n')
    .map((l) => (curta(l) ? l.replace(RX_NUM, '#').replace(/\d{1,2}:\d{2}(?::\d{2})?/g, '#') : l)).join('\n');
  const numerosNaTela = (area ? document.body.innerText || '' : texto).split('\n')
    .filter(curta).flatMap((l) => l.match(RX_NUM) || []).join('|');

  let carregando = document.readyState === 'loading';
  const imgs = [], fundos = [], telas = [], opacos = [];
  // o que não dá para ler, o painel compara por foto da parte visível
  const fotografarDepois = (r) => {
    const x0 = Math.max(0, r.left), y0 = Math.max(0, r.top);
    const x1 = Math.min(innerWidth, r.right), y1 = Math.min(innerHeight, r.bottom);
    if (x1 - x0 > 4 && y1 - y0 > 4) opacos.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
  };
  for (const e of raiz === document.body ? elementos : [raiz, ...elementos]) {
    if (e.getAttribute('aria-busy') === 'true' && visivel(e.getBoundingClientRect())) carregando = true;
    if (e.style && e.style.backgroundImage) fundos.push(e.style.backgroundImage);
    if (e.tagName === 'IMG') {
      const r = e.getBoundingClientRect();
      if (!visivel(r)) continue;
      imgs.push(e.currentSrc || e.src);
      if (!e.complete && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth) carregando = true;
    } else if (e.tagName === 'CANVAS' && e.width && e.height && telas.length < 30) {
      const r = e.getBoundingClientRect();
      if (!visivel(r)) continue;
      // compara o desenho, numa cópia reduzida para não pesar
      let marca = null;
      try {
        const k = Math.min(1, 400 / Math.max(e.width, e.height));
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(e.width * k)); c.height = Math.max(1, Math.round(e.height * k));
        const x = c.getContext('2d', { willReadFrequently: true });
        x.imageSmoothingQuality = 'high';
        x.drawImage(e, 0, 0, c.width, c.height);
        const d = new Uint32Array(x.getImageData(0, 0, c.width, c.height).data.buffer);
        let h = 5381, liso = true;
        for (let i = 0; i < d.length; i++) { h = ((h << 5) + h + d[i]) | 0; if (d[i] !== d[0]) liso = false; }
        if (!liso) marca = h;
      } catch (er) { /* desenho com imagem de outro site: o navegador não deixa ler */ }
      telas.push(e.width + 'x' + e.height + ':' + marca);
      if (marca == null) fotografarDepois(r); // ilegível, ou liso como em WebGL
    } else if (/^svg$/i.test(e.tagName)) {
      const r = e.getBoundingClientRect();
      if (r.width > 100 && r.height > 100) telas.push('svg:' + hash(e.outerHTML));
    } else if (/^(EMBED|OBJECT)$/.test(e.tagName) ||
        (e.tagName.includes('-') && !e.shadowRoot && !e.childElementCount && !(e.innerText || '').trim())) {
      // conteúdo que a extensão não enxerga por dentro (plugin, componente fechado)
      const r = e.getBoundingClientRect();
      if (r.width > 100 && r.height > 100) { telas.push('opaco'); fotografarDepois(r); }
    }
  }
  const limpo = texto.trim();
  if (limpo.length < 200 && /carregando|aguarde|loading|please wait/i.test(limpo)) carregando = true;
  const campos = [...document.querySelectorAll('input:not([type=hidden]),select')].map((i) => i.value).join('|');
  return {
    temArea: !!area, caminho: location.origin + location.pathname, w: innerWidth, h: innerHeight,
    conteudo: [conteudoTexto.length, hash(conteudoTexto), hash(imgs.join('|')), telas.join(','), hash(fundos.join('|'))].join('§'),
    indicio: [location.href, campos, numerosNaTela].join('§'),
    tamanho: limpo.length,
    figuras: imgs.length + telas.length + fundos.length,
    carregando,
    opacos,
  };
}

// Rolagem: acha o elemento que rola (o próprio documento ou um painel interno),
// leva o conteúdo ao topo, mede o trecho visível e avança.
function rolagem(acao, areaSel, janela) {
  const doc = document.scrollingElement || document.documentElement;
  const rola = (e) => {
    if (e === doc) return doc.scrollHeight > innerHeight + 4;
    const cs = getComputedStyle(e);
    return /(auto|scroll|overlay)/.test(cs.overflowY) && e.scrollHeight > e.clientHeight + 4;
  };
  const tamanho = (e) => e.clientWidth * e.clientHeight;
  const area = areaSel ? document.querySelector(areaSel) : null;

  const acharRolador = () => {
    if (area) {
      if (rola(area)) return area;
      let melhor = null;
      for (const d of area.querySelectorAll('*')) {
        if (d.clientHeight > 40 && rola(d) && (!melhor || tamanho(d) > tamanho(melhor))) melhor = d;
      }
      if (melhor && tamanho(melhor) >= 0.4 * tamanho(area)) return melhor;
      for (let a = area.parentElement; a && a !== document.documentElement; a = a.parentElement) {
        if (a !== document.body && rola(a)) return a;
      }
      return rola(doc) ? doc : null;
    }
    let melhor = null;
    for (const d of document.body.querySelectorAll('*')) {
      if (d.clientHeight > innerHeight * 0.4 && rola(d) && (!melhor || tamanho(d) > tamanho(melhor))) melhor = d;
    }
    if (melhor) return melhor;
    return rola(doc) ? doc : null;
  };

  if (acao === 'inicio' || !window.__ipsRol || !window.__ipsRol.isConnected) {
    window.__ipsRol = acharRolador() || doc;
  }
  const rol = window.__ipsRol;
  const ehDoc = rol === doc;

  // janela visível do rolador, em coordenadas da janela
  const J = janela || { top: 0, bottom: innerHeight, left: 0, right: innerWidth };
  const vista = () => {
    let v;
    if (ehDoc) v = { top: 0, bottom: innerHeight, left: 0, right: innerWidth };
    else {
      const r = rol.getBoundingClientRect();
      const top = r.top + rol.clientTop, left = r.left + rol.clientLeft;
      v = {
        top: Math.max(0, top), bottom: Math.min(innerHeight, top + rol.clientHeight),
        left: Math.max(0, left), right: Math.min(innerWidth, left + rol.clientWidth),
      };
    }
    // só o que aparece de fato na janela do navegador
    return {
      top: Math.max(v.top, J.top), bottom: Math.min(v.bottom, J.bottom),
      left: Math.max(v.left, J.left), right: Math.min(v.right, J.right),
    };
  };
  // conteúdo a capturar: a área escolhida, se estiver dentro do rolador;
  // senão, todo o conteúdo rolável
  const conteudo = () => {
    if (area && area !== rol && rol.contains(area)) {
      const r = area.getBoundingClientRect();
      return { top: r.top, height: r.height, left: r.left, right: r.right };
    }
    if (ehDoc) {
      const base = area ? area.getBoundingClientRect() : null;
      if (base) return { top: base.top, height: base.height, left: base.left, right: base.right };
      return { top: -doc.scrollTop, height: doc.scrollHeight, left: 0, right: innerWidth };
    }
    const v = rol.getBoundingClientRect();
    const top = v.top + rol.clientTop - rol.scrollTop;
    return { top, height: rol.scrollHeight, left: v.left + rol.clientLeft, right: v.left + rol.clientLeft + rol.clientWidth };
  };

  if (acao === 'inicio') {
    const delta = conteudo().top - vista().top;
    rol.scrollTop = Math.max(0, rol.scrollTop + delta);
  } else if (acao === 'avancar') {
    const antes = rol.scrollTop;
    const v = vista();
    rol.scrollTop = antes + Math.max(40, Math.floor((v.bottom - v.top) * 0.85));
    return { moveu: rol.scrollTop !== antes };
  }

  const v = vista(), c = conteudo();
  const y0 = Math.max(v.top, c.top), y1 = Math.min(v.bottom, c.top + c.height);
  const x0 = Math.max(v.left, c.left), x1 = Math.min(v.right, c.right);
  return {
    clip: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 },
    desde: y0 - c.top,             // onde este trecho começa dentro do conteúdo
    altura: c.height,               // altura total do conteúdo
    fim: c.top + c.height <= v.bottom + 1,
  };
}

// Posição do frame (iframe) dentro da janela principal.
function posicaoDoFrame() {
  try {
    let x = 0, y = 0, w = window;
    while (w !== w.top) {
      const fe = w.frameElement;
      if (!fe) return { url: location.href };
      const r = fe.getBoundingClientRect();
      x += r.left + fe.clientLeft; y += r.top + fe.clientTop;
      w = w.parent;
    }
    return { x, y };
  } catch (e) {
    return { url: location.href };
  }
}

function acharIframePorUrl(url) {
  for (const f of document.querySelectorAll('iframe,frame')) {
    if (f.src && (f.src === url || url.startsWith(f.src))) {
      const r = f.getBoundingClientRect();
      return { x: r.left + f.clientLeft, y: r.top + f.clientTop };
    }
  }
  return null;
}

function rolagemPrincipal() { return { sx: scrollX, sy: scrollY, w: innerWidth, h: innerHeight, dpr: devicePixelRatio || 1 }; }
function rolarPrincipal(dx, dy) { scrollBy(dx, dy); return { sx: scrollX, sy: scrollY }; }
function alturaDoFrame() { return { w: innerWidth, h: innerHeight }; }

// Para um iframe: rola a página externa para mostrar o quadro e devolve
// a parte visível dele (em coordenadas do próprio quadro).
async function prepararFrame(frame) {
  let off = await offsetFrame(frame);
  if (!off) return null;
  if (frame) {
    const topo = await exec(rolagemPrincipal, [], 0);
    const fr = await exec(alturaDoFrame, [], frame);
    if (off.y < 0 || off.y + fr.h > topo.h) {
      await exec(rolarPrincipal, [0, off.y], 0);
      await dormir(200);
      off = await offsetFrame(frame);
    }
  }
  const topo = await exec(rolagemPrincipal, [], 0);
  return { off, janela: { top: -off.y, bottom: topo.h - off.y, left: -off.x, right: topo.w - off.x } };
}

// ------------------------------------------------------------ captura
const alvo = { tabId };
const cdp = (metodo, p = {}) => chrome.debugger.sendCommand(alvo, metodo, p);

async function offsetFrame(frameId) {
  if (!frameId) return { x: 0, y: 0 };
  const p = await exec(posicaoDoFrame, [], frameId);
  if (p && p.x != null) return p;
  const q = p && p.url ? await exec(acharIframePorUrl, [p.url], 0) : null;
  return q;
}

// O recorte é medido em pixels da página, mas o Chrome o espera sem o zoom do
// navegador e devolve a imagem multiplicada pela escala da tela (125%, 200%…).
// As duas coisas são compensadas aqui, para sair sempre "escala" px por px da página.
async function tirarFoto(clipJanela, escala) {
  const { sx, sy, dpr } = await exec(rolagemPrincipal, [], 0);
  const zoom = await chrome.tabs.getZoom(tabId);
  const { data } = await cdp('Page.captureScreenshot', {
    format: 'png', fromSurface: true,
    clip: {
      x: (clipJanela.x + sx) * zoom, y: (clipJanela.y + sy) * zoom,
      width: clipJanela.w * zoom, height: clipJanela.h * zoom, scale: escala / dpr,
    },
  });
  return data;
}

async function fotografar(clipJanela, escala) {
  const data = await tirarFoto(clipJanela, escala);
  return createImageBitmap(new Blob([base64ParaBytes(data)], { type: 'image/png' }));
}

// Captura o conteúdo inteiro, rolando e emendando os trechos.
async function capturarImagem(opc, frameArea) {
  const areaSel = cfg.area && frameArea != null ? cfg.area : null;
  const frame = areaSel ? frameArea : 0;
  const pf = await prepararFrame(frame);
  if (!pf) throw new Error('Não consegui localizar o quadro (iframe) do documento.');
  const { off, janela } = pf;

  let m = await exec(rolagem, ['inicio', areaSel, janela], frame);
  await dormir(400);
  m = await exec(rolagem, ['medir', areaSel, janela], frame);

  let escala = Number(opc.escala) || 1;
  const LIMITE_PX = 30000; // limite de altura de imagem do navegador
  if (m.altura * escala > LIMITE_PX) escala = Math.max(0.5, LIMITE_PX / m.altura);

  const largura = Math.round(m.clip.w * escala);
  const tela = new OffscreenCanvas(largura, Math.max(1, Math.round(m.altura * escala)));
  const ctx = tela.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, tela.width, tela.height);

  let alcancado = 0, trechos = 0;
  for (let guarda = 0; guarda < 400 && !parar; guarda++) {
    if (m.clip.w > 0 && m.clip.h > 0) {
      const bmp = await fotografar(
        { x: m.clip.x + off.x, y: m.clip.y + off.y, w: m.clip.w, h: m.clip.h }, escala);
      // tamanho de destino explícito: arredondamentos do Chrome não podem desalinhar a emenda
      const y = Math.round(m.desde * escala), w = Math.round(m.clip.w * escala), h = Math.round(m.clip.h * escala);
      // o começo do trecho repete o fim do anterior: emenda numa faixa sem texto dessa
      // sobra, porque as letras podem variar 1 pixel de um trecho para o outro
      const jaTem = Math.min(tela.height, Math.round(alcancado * escala));
      const corte = trechos && jaTem - y > 3 ? melhorCorte(tela, jaTem - 1, jaTem - 1 - y, true) : y;
      ctx.save();
      ctx.beginPath(); ctx.rect(0, corte, w, y + h - corte); ctx.clip();
      ctx.drawImage(bmp, 0, y, w, h);
      ctx.restore();
      bmp.close();
      alcancado = Math.max(alcancado, m.desde + m.clip.h);
      trechos++;
    }
    if (m.fim) break;
    const r = await exec(rolagem, ['avancar', areaSel, janela], frame);
    if (!r || !r.moveu) break;
    await dormir(400);
    m = await exec(rolagem, ['medir', areaSel, janela], frame);
  }

  // se não deu para rolar até o fim, corta o que ficou em branco
  const alturaFinal = Math.min(tela.height, Math.round(alcancado * escala));
  let final = tela;
  if (alturaFinal > 0 && alturaFinal < tela.height) {
    final = new OffscreenCanvas(tela.width, alturaFinal);
    final.getContext('2d').drawImage(tela, 0, 0);
  }
  return { tela: final, cssW: final.width / escala, trechos, parcial: parar && !m.fim };
}

// Extrai o texto da área escolhida (ou da página) em três formas:
// texto puro, Markdown e HTML limpo. A formatação (negrito, itálico,
// sublinhado, tachado, sobrescrito, títulos, listas, tabelas, alinhamento)
// é lida do estilo que aparece na tela, e não só das tags.
function extrairTexto(areaSel) {
  const raiz = (areaSel && document.querySelector(areaSel)) || document.body;
  const INVISIVEIS = /[\u200B-\u200D\u2060\uFEFF\u00AD\u180E]/g;
  // elementos de interface que não fazem parte do conteúdo
  const PAPEIS_UI = /^(button|navigation|toolbar|menu|menubar|menuitem|dialog|alertdialog|alert|status|tooltip|banner|search|tablist|tab|progressbar|slider|scrollbar|log|marquee|timer|switch)$/;
  const CLASSES_UI = /(^|[\s_-])(toolbar|navbar|nav-?bar|menu|breadcrumbs?|cookie|toast|snackbar|modal|popup|popover|tooltip|survey|pesquisa|feedback|paginat\w*|pager|spinner|loader|loading|skeleton|sr-only|visually-hidden|offline|connection)($|[\s_-])/i;
  // Só descarta como interface o que é pequeno: barras, botões e avisos têm pouco
  // texto e ocupam pouco espaço; o documento, mesmo dentro de um painel fixo, não.
  const descartados = { interface: 0 };
  const pouco = (el) => (el.innerText || el.textContent || '').length < 400;
  const ehInterface = (el, cs) => {
    if (el === raiz) return false;
    let r = false;
    if (el.getAttribute('aria-hidden') === 'true' && pouco(el)) r = true;
    else {
      const papel = el.getAttribute('role');
      if (papel && PAPEIS_UI.test(papel) && pouco(el)) r = true;
      else if (cs.position === 'fixed' || cs.position === 'sticky') {
        const b = el.getBoundingClientRect();
        const vw = (el.ownerDocument.defaultView || window).innerWidth, vh = (el.ownerDocument.defaultView || window).innerHeight;
        if ((b.height < 200 || b.width * b.height < vw * vh * 0.25) && pouco(el)) r = true;
      } else {
        const cls = (typeof el.className === 'string' ? el.className : el.getAttribute('class') || '') + ' ' + (el.id || '');
        if (CLASSES_UI.test(cls) && pouco(el)) r = true;
      }
    }
    if (r) descartados.interface++;
    return r;
  };
  const estilo = (el) => (el.ownerDocument.defaultView || window).getComputedStyle(el);
  // filhos "de verdade": entra em componentes (shadow DOM), slots e iframes do mesmo site
  const filhosDe = (el) => {
    if (el.tagName === 'SLOT') {
      const a = el.assignedNodes({ flatten: true });
      return a.length ? a : el.childNodes;
    }
    if (el.shadowRoot) return el.shadowRoot.childNodes;
    if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
      try { const d = el.contentDocument; if (d && d.body) return d.body.childNodes; } catch (e) { /* outro site */ }
      return [];
    }
    return el.childNodes;
  };

  const IGNORAR = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'NAV', 'DIALOG', 'OBJECT', 'EMBED', 'LABEL']);
  const BLOCOS = new Set(['IFRAME', 'FRAME', 'P', 'DIV', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'MAIN', 'ASIDE', 'NAV',
    'BLOCKQUOTE', 'PRE', 'FIGURE', 'FIGCAPTION', 'ADDRESS', 'DL', 'DT', 'DD', 'CENTER', 'UL', 'OL', 'FORM', 'FIELDSET']);

  const marcas = (el, pai) => {
    const cs = estilo(el);
    const peso = cs.fontWeight === 'bold' ? 700 : parseInt(cs.fontWeight, 10) || 400;
    const deco = cs.textDecorationLine || cs.textDecoration || '';
    return {
      b: peso >= 600,
      i: /italic|oblique/.test(cs.fontStyle),
      u: pai.u || /underline/.test(deco),
      s: pai.s || /line-through/.test(deco),
      sup: pai.sup || el.tagName === 'SUP' || cs.verticalAlign === 'super',
      sub: pai.sub || el.tagName === 'SUB' || cs.verticalAlign === 'sub',
    };
  };

  // Percorre o conteúdo e monta uma lista de blocos com trechos formatados.
  // Notas de rodapé: a chamada é um link interno curto (1, 2, *, a) ou um elemento
  // com papel/classe de nota; o corpo é o elemento de destino do link.
  const notas = [];            // { numero, texto }
  const corposDeNota = new Set();
  const chamadaDe = (el) => {
    if (el.tagName !== 'A') return null;
    const href = el.getAttribute('href') || '';
    const txt = (el.innerText || '').replace(/[\[\]()\s]/g, '');
    if (!/^#./.test(href) || !/^[\dA-Za-z*†‡]{1,4}$/.test(txt)) return null;
    const doc = el.ownerDocument;
    const alvo = doc.getElementById(decodeURIComponent(href.slice(1))) ||
      doc.querySelector(`a[name="${CSS.escape(href.slice(1))}"]`);
    if (!alvo) return null;
    const corpo = alvo.closest('li,p,div,aside,[role="doc-footnote"],[role="doc-endnote"]') || alvo;
    if (corpo.contains(el)) return null;
    return { numero: txt, corpo };
  };
  for (const a of raiz.querySelectorAll('a[href^="#"]')) {
    const c = chamadaDe(a);
    if (c) corposDeNota.add(c.corpo);
  }
  for (const n of raiz.querySelectorAll('[role="doc-footnote"],[role="doc-endnote"],[role="doc-endnotes"],aside.footnote,.footnotes,.notas-rodape')) {
    corposDeNota.add(n);
  }

  function percorrer(inicio, flagsIniciais, emCelula) {
    const blocos = [];
    let atual = null;
    const fechar = () => { atual = null; };
    const abrir = (ctx) => {
      atual = { tipo: ctx.tipo || 'p', runs: [], ...ctx.extra, alinhamento: ctx.alinhamento, citacao: ctx.citacao };
      blocos.push(atual);
    };

    const visitar = (no, flags, ctx) => {
      if (no.nodeType === 3) {
        const t = no.data.replace(INVISIVEIS, '').replace(/[\s\u00a0]+/g, ' ');
        if (!t.trim() && (!atual || !atual.runs.length)) return;
        if (!atual) abrir(ctx);
        atual.runs.push({ t, ...flags });
        return;
      }
      if (no.nodeType !== 1) return;
      const el = no;
      const tag = el.tagName.toUpperCase();
      if (IGNORAR.has(tag)) return;
      const cs = estilo(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return;
      if (ehInterface(el, cs)) return;

      if (corposDeNota.has(el) && el !== inicio) {
        // guarda o corpo da nota à parte
        const t = (el.innerText || '').replace(INVISIVEIS, '').replace(/\s+/g, ' ').trim();
        const m = /^\[?\(?([\dA-Za-z*†‡]{1,4})[\])\.]?\s+([\s\S]*)$/.exec(t);
        if (t) notas.push(m ? { numero: m[1], texto: m[2] } : { numero: null, texto: t });
        return;
      }
      const ch = chamadaDe(el);
      if (ch) {
        if (!atual) abrir(ctx);
        atual.runs.push({ t: ch.numero, nota: ch.numero });
        return;
      }
      if (tag === 'BR') {
        if (!atual) abrir(ctx);
        atual.runs.push({ t: '\n' });
        return;
      }
      if (tag === 'IMG') {
        // figuras: deixa uma indicação no lugar em que aparecem
        const r = el.getBoundingClientRect();
        if (r.width < 48 || r.height < 48) return;
        const leg = (el.closest('figure') && el.closest('figure').querySelector('figcaption'));
        const desc = (el.alt || el.title || (leg && leg.innerText) || '').replace(INVISIVEIS, '').trim();
        fechar();
        blocos.push({ tipo: 'figura', descricao: desc, src: el.currentSrc || el.src });
        fechar();
        return;
      }
      if (tag === 'FIGCAPTION') return;
      const f = marcas(el, flags);
      const alinh = ['center', 'right', 'justify'].includes(cs.textAlign) ? cs.textAlign : null;

      if (tag === 'TABLE') {
        fechar();
        const linhas = [...el.rows].map((tr) => [...tr.cells].map((td) => {
          const fc = marcas(td, f);
          if (td.tagName === 'TH') fc.b = false; // cabeçalho já é destacado
          const bls = percorrer(td, fc, true);
          bls.th = td.tagName === 'TH';
          return bls;
        }));
        blocos.push({ tipo: 'tabela', linhas });
        fechar();
        return;
      }
      const h = /^H([1-6])$/.exec(tag);
      if (h) {
        fechar();
        const c = { ...ctx, tipo: 'h', extra: { nivel: Number(h[1]) }, alinhamento: alinh };
        for (const filho of filhosDe(el)) visitar(filho, f, c);
        fechar();
        return;
      }
      if (tag === 'LI' || cs.display === 'list-item') {
        fechar();
        let nivel = 0;
        for (let a = el.parentElement; a && a !== inicio; a = a.parentElement) {
          if (a.tagName === 'UL' || a.tagName === 'OL') nivel++;
        }
        const lista = el.parentElement;
        const ordenada = !!lista && lista.tagName === 'OL';
        const num = ordenada ? [...lista.children].filter((c) => c.tagName === 'LI').indexOf(el) + (Number(lista.getAttribute('start')) || 1) : null;
        const c = { ...ctx, tipo: 'li', extra: { ordenada, num, nivel: Math.max(0, nivel - 1) } };
        for (const filho of filhosDe(el)) visitar(filho, f, c);
        fechar();
        return;
      }
      const ehBloco = BLOCOS.has(tag) || /^(block|flex|grid|table|table-row|table-cell|flow-root)$/.test(cs.display);
      if (ehBloco) {
        fechar();
        const c = {
          ...ctx, tipo: 'p', extra: {},
          alinhamento: alinh || ctx.alinhamento,
          citacao: ctx.citacao || tag === 'BLOCKQUOTE',
        };
        for (const filho of filhosDe(el)) visitar(filho, f, c);
        fechar();
        return;
      }
      for (const filho of filhosDe(el)) visitar(filho, f, ctx);
    };

    const f0 = flagsIniciais || { b: false, i: false, u: false, s: false, sup: false, sub: false };
    for (const filho of filhosDe(inicio)) visitar(filho, f0, { tipo: 'p', extra: {} });

    // junta trechos iguais e limpa espaços
    const mesmo = (a, b) => a.b === b.b && a.i === b.i && a.u === b.u && a.s === b.s && a.sup === b.sup && a.sub === b.sub;
    for (const bl of blocos) {
      if (!bl.runs) continue;
      const juntos = [];
      for (const r of bl.runs) {
        const ult = juntos[juntos.length - 1];
        if (ult && r.t !== '\n' && ult.t !== '\n' && !r.nota && !ult.nota && mesmo(ult, r)) ult.t += r.t;
        else juntos.push({ ...r });
      }
      for (const r of juntos) if (r.t !== '\n') r.t = r.t.replace(/ {2,}/g, ' ');
      while (juntos.length && juntos[0].t !== '\n' && !(juntos[0].t = juntos[0].t.replace(/^ +/, ''))) juntos.shift();
      while (juntos.length && juntos[juntos.length - 1].t === '\n') juntos.pop();
      const fim = juntos[juntos.length - 1];
      if (fim) fim.t = fim.t.replace(/ +$/, '');
      bl.runs = juntos.filter((r) => r.t);
    }
    const finais = blocos.filter((bl) => bl.tipo === 'tabela' || bl.tipo === 'figura' || bl.runs.length);
    // parágrafo curto todo em negrito, sem pontuação final, é título
    if (!emCelula) {
      for (const bl of finais) {
        if (bl.tipo !== 'p' || bl.citacao) continue;
        const txt = bl.runs.map((r) => r.t).join('').trim();
        const todoNegrito = bl.runs.every((r) => r.t === '\n' || !r.t.trim() || r.b);
        if (todoNegrito && txt.length >= 2 && txt.length <= 100 && /\p{L}/u.test(txt) &&
            !/[.;,:]$/.test(txt) && !bl.runs.some((r) => r.t === '\n')) {
          bl.tipo = 'h';
          bl.nivel = bl.alinhamento === 'center' ? 2 : 3;
          bl.deduzido = true;
        }
      }
    }
    return finais;
  }

  // ---------- Markdown
  const escMd = (t) => t.replace(/([\\*_`[\]|])/g, '\\$1');
  const runsMd = (runs, semNegrito) => runs.map((r) => {
    if (r.t === '\n') return '  \n';
    if (r.nota) return `[^${r.nota}]`;
    const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(r.t);
    let core = escMd(m[2]);
    if (!core) return r.t;
    if (r.sup) core = `<sup>${core}</sup>`;
    if (r.sub) core = `<sub>${core}</sub>`;
    if (r.u) core = `<u>${core}</u>`;
    if (r.s) core = `~~${core}~~`;
    if (r.i) core = `*${core}*`;
    if (r.b && !semNegrito) core = `**${core}**`;
    return m[1] + core + m[3];
  }).join('');
  const blocosMd = (bls) => {
    const partes = [];
    let tipoRaiz = null;
    bls.forEach((bl, k) => {
      let s;
      if (bl.tipo === 'h') s = '#'.repeat(bl.nivel) + ' ' + runsMd(bl.runs, true);
      else if (bl.tipo === 'figura') s = `[Figura${bl.descricao ? ': ' + escMd(bl.descricao) : ''}]`;
      else if (bl.tipo === 'li') s = '   '.repeat(bl.nivel) + (bl.ordenada ? `${bl.num}. ` : '- ') + runsMd(bl.runs);
      else if (bl.tipo === 'tabela') {
        const cel = (c) => blocosMd(c).replace(/\n+/g, '<br>').replace(/\|/g, '\\|') || ' ';
        const linhas = bl.linhas.map((l) => '| ' + l.map(cel).join(' | ') + ' |');
        const cols = Math.max(...bl.linhas.map((l) => l.length), 1);
        linhas.splice(1, 0, '|' + ' --- |'.repeat(cols));
        s = linhas.join('\n');
      } else {
        s = runsMd(bl.runs);
        if (bl.citacao) s = s.split('\n').map((x) => '> ' + x).join('\n');
      }
      const ant = bls[k - 1];
      const mesmaLista = bl.tipo === 'li' && ant && ant.tipo === 'li' && (bl.nivel > 0 || bl.ordenada === tipoRaiz);
      if (bl.tipo === 'li' && bl.nivel === 0) tipoRaiz = bl.ordenada;
      partes.push((k === 0 ? '' : (mesmaLista ? '\n' : '\n\n')) + s);
    });
    return partes.join('');
  };

  // ---------- HTML limpo
  const escHtml = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const runsHtml = (runs, semNegrito) => runs.map((r) => {
    if (r.t === '\n') return '<br>';
    if (r.nota) return `<sup><a href="#nota-${escHtml(r.nota)}">${escHtml(r.nota)}</a></sup>`;
    let s = escHtml(r.t);
    if (r.sup) s = `<sup>${s}</sup>`;
    if (r.sub) s = `<sub>${s}</sub>`;
    if (r.u) s = `<u>${s}</u>`;
    if (r.s) s = `<s>${s}</s>`;
    if (r.i) s = `<em>${s}</em>`;
    if (r.b && !semNegrito) s = `<strong>${s}</strong>`;
    return s;
  }).join('');
  const blocosHtml = (bls) => {
    const out = [];
    let lista = null;
    const fecharLista = () => { if (lista) { out.push(`</${lista}>`); lista = null; } };
    for (const bl of bls) {
      const al = bl.alinhamento ? ` style="text-align:${bl.alinhamento}"` : '';
      if (bl.tipo === 'li') {
        const tipo = bl.ordenada ? 'ol' : 'ul';
        if (lista !== tipo) { fecharLista(); out.push(`<${tipo}>`); lista = tipo; }
        const rec = bl.nivel ? ` style="margin-left:${bl.nivel * 2}em"` : '';
        const val = bl.ordenada ? ` value="${bl.num}"` : '';
        out.push(`<li${val}${rec}>${runsHtml(bl.runs)}</li>`);
        continue;
      }
      fecharLista();
      if (bl.tipo === 'h') out.push(`<h${bl.nivel}${al}>${runsHtml(bl.runs, true)}</h${bl.nivel}>`);
      else if (bl.tipo === 'figura') out.push(`<figure><figcaption>[Figura${bl.descricao ? ': ' + escHtml(bl.descricao) : ''}]</figcaption></figure>`);
      else if (bl.tipo === 'tabela') {
        const celula = (c) => {
          const tag = c.th ? 'th' : 'td';
          const dentro = c.length === 1 && c[0].tipo === 'p' && !c[0].alinhamento && !c[0].citacao
            ? runsHtml(c[0].runs) : blocosHtml(c);
          return `<${tag}>${dentro}</${tag}>`;
        };
        out.push('<table>\n' + bl.linhas.map((l) => '<tr>' + l.map(celula).join('') + '</tr>').join('\n') + '\n</table>');
      } else {
        const p = `<p${al}>${runsHtml(bl.runs)}</p>`;
        out.push(bl.citacao ? `<blockquote>${p}</blockquote>` : p);
      }
    }
    fecharLista();
    return out.join('\n');
  };

  const blocosTexto = (bls) => {
    const partes = [];
    bls.forEach((bl, k) => {
      let s;
      if (bl.tipo === 'figura') s = `[Figura${bl.descricao ? ': ' + bl.descricao : ''}]`;
      else if (bl.tipo === 'tabela') {
        s = bl.linhas.map((l) => l.map((c) => blocosTexto(c).replace(/\s*\n+\s*/g, ' ')).join(' | ')).join('\n');
      } else {
        s = bl.runs.map((r) => (r.nota ? `[${r.t}]` : r.t)).join('');
        if (bl.tipo === 'li') s = '   '.repeat(bl.nivel) + (bl.ordenada ? `${bl.num}. ` : '- ') + s;
      }
      const ant = bls[k - 1];
      partes.push((k === 0 ? '' : (bl.tipo === 'li' && ant && ant.tipo === 'li' ? '\n' : '\n\n')) + s);
    });
    return partes.join('');
  };

  // Divide os blocos em partes, uma por artigo (a primeira pode ser o preâmbulo).
  // Texto e Markdown de cada parte saem dos mesmos blocos, e por isso nunca se
  // desencontram, mesmo que "Art. 2º" seja título, item de lista ou citação.
  const dividirPorArtigo = (bls) => {
    const RX_ART = /^\s*Art\.?\s*\d/;
    const cru = (runs) => runs.map((r) => r.t).join('');
    const grupos = [];
    const por = (bl, novo) => { if (novo || !grupos.length) grupos.push([]); grupos[grupos.length - 1].push(bl); };
    for (const bl of bls) {
      if (!bl.runs) { por(bl, false); continue; }
      let inicio = 0, primeiro = true;
      const fechar = (fim) => {
        const runs = bl.runs.slice(inicio, fim);
        if (runs.length) por({ ...bl, runs, tipo: !primeiro && bl.tipo === 'li' ? 'p' : bl.tipo }, RX_ART.test(cru(runs)));
        primeiro = false;
      };
      bl.runs.forEach((r, k) => {
        // artigo que começa depois de uma quebra de linha, no meio do bloco
        if (r.t === '\n' && RX_ART.test(cru(bl.runs.slice(k + 1)))) { fechar(k); inicio = k + 1; }
      });
      fechar(bl.runs.length);
    }
    return grupos.map((g) => ({ texto: blocosTexto(g), markdown: blocosMd(g) }));
  };

  const blocos = percorrer(raiz);
  let partes = dividirPorArtigo(blocos);
  let texto = blocosTexto(blocos);
  let markdown = blocosMd(blocos);
  let html = blocosHtml(blocos);
  let aviso = areaSel && !document.querySelector(areaSel)
    ? 'a área escolhida não existe nesta tela; li a página inteira (escolha de novo a área, um nível acima)' : null;
  const simples = (raiz.innerText || '').replace(INVISIVEIS, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  // se a leitura estruturada perdeu quase tudo, usa o texto visível simples
  if (simples.length > 40 && texto.length < simples.length * 0.3) {
    aviso = (aviso ? aviso + '; ' : '') + 'formatação não pôde ser lida nesta tela; usei o texto simples';
    texto = simples;
    markdown = escMd(simples);
    partes = simples.split(/^(?=[ \t]*Art\.?\s*\d)/m).map((t) => ({ texto: t.trim(), markdown: escMd(t.trim()) }));
    html = '<p>' + simples.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n\n+/g, '</p><p>').replace(/\n/g, '<br>') + '</p>';
  }
  const diag = {
    area_encontrada: !areaSel || !!document.querySelector(areaSel),
    texto_visivel: simples.length,
    texto_lido: texto.length,
    descartados_como_interface: descartados.interface,
    canvas: raiz.querySelectorAll('canvas').length,
    imagens: raiz.querySelectorAll('img').length,
    iframes: raiz.querySelectorAll('iframe,frame').length,
    componentes: [...raiz.querySelectorAll('*')].filter((e) => e.shadowRoot).length,
  };
  if (notas.length) {
    const notasTexto = 'NOTAS\n' + notas.map((n) => `[${n.numero ?? '-'}] ${n.texto}`).join('\n');
    const notasMd = notas.map((n) => (n.numero ? `[^${n.numero}]: ${escMd(n.texto)}` : `- ${escMd(n.texto)}`)).join('\n');
    texto += '\n\n' + notasTexto;
    markdown += '\n\n' + notasMd;
    if (!partes.length) partes.push({ texto: '', markdown: '' });
    const ultima = partes[partes.length - 1];
    ultima.texto += '\n\n' + notasTexto;
    ultima.markdown += '\n\n' + notasMd;
    html += '\n<section class="notas"><ol>' + notas.map((n) =>
      `<li${n.numero ? ` id="nota-${escHtml(n.numero)}"` : ''}>${n.numero ? escHtml(n.numero) + '. ' : ''}${escHtml(n.texto)}</li>`).join('') + '</ol></section>';
  }
  const textoDe = (b) => blocosTexto([b]).trim();
  let ementa = null;
  for (let k = 0; k < blocos.length && !ementa; k++) {
    const t = textoDe(blocos[k]);
    if (blocos[k].tipo === 'h' && /^ementa\b/i.test(t)) {
      const partes = [];
      for (let j = k + 1; j < blocos.length && blocos[j].tipo !== 'h'; j++) partes.push(textoDe(blocos[j]));
      if (partes.length) ementa = partes.join('\n\n');
    } else if (/^ementa\s*[:.–—-]/i.test(t)) {
      ementa = t.replace(/^ementa\s*[:.–—-]\s*/i, '');
    }
  }
  const titulos = blocos.filter((b) => b.tipo === 'h')
    .map((b) => ({ nivel: b.nivel, texto: b.runs.map((r) => r.t).join('').trim() }));
  return {
    texto,
    partes,
    aviso,
    diag,
    titulos,
    notas,
    ementa,
    markdown,
    html,
    url: location.href,
    titulo: document.title,
  };
}

// Lê o número da página mostrado pelo próprio visualizador
// (ex.: caixa "Page [3]", "Página 3 de 10", "3 / 10").
function lerPaginaVisualizador() {
  const PAG = /p[áa]g|page|folha|\bfl\b|\bpg\b/i;
  const visivel = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const totalPerto = (el) => {
    const t = (el.parentElement && el.parentElement.innerText || '').slice(0, 80);
    const m = /(?:\bde\b|\bof\b|\/)\s*(\d{1,6})/i.exec(t);
    return m ? Number(m[1]) : null;
  };
  let melhor = null, nota = 0;
  for (const i of document.querySelectorAll('input')) {
    if (!/^(text|number|tel|search|)$/i.test(i.type) || !/^\s*\d{1,6}\s*$/.test(i.value) || !visivel(i)) continue;
    const attrs = ['aria-label', 'name', 'id', 'placeholder', 'title', 'class'].map((a) => i.getAttribute(a) || '').join(' ');
    const rotulos = [...(i.labels || [])].map((l) => l.innerText).join(' ');
    const vizinho = ((i.previousSibling && i.previousSibling.textContent) || '') + ' ' +
      ((i.previousElementSibling && i.previousElementSibling.innerText) || '');
    // o rótulo pode estar algumas caixas acima do campo
    let pai = '';
    for (let p = i.parentElement, k = 0; p && k < 4 && !pai; p = p.parentElement, k++) pai = (p.innerText || '').trim();
    if (pai.length > 60) pai = '';
    const n = (PAG.test(attrs) ? 3 : 0) + (PAG.test(rotulos + vizinho) ? 3 : 0) + (PAG.test(pai) ? 1 : 0);
    if (n > nota) { nota = n; melhor = { valor: Number(i.value.trim()), total: totalPerto(i) }; }
  }
  if (melhor) return melhor;
  const RX = /^\s*(?:p[áa]g(?:ina)?\.?|page)?\s*(\d{1,6})\s*(?:de|of|\/)\s*(\d{1,6})\s*$/i;
  for (const el of document.querySelectorAll('span,div,p,li,label,b,strong,small')) {
    if (el.children.length > 3) continue;
    const t = el.innerText || '';
    if (t.length > 30 || !visivel(el)) continue;
    const m = RX.exec(t);
    if (m && (PAG.test(t) || el.closest('[class*="pag" i],[class*="page" i],[aria-label*="pag" i]'))) {
      return { valor: Number(m[1]), total: Number(m[2]) };
    }
  }
  return null;
}

function dadosDaOrigem() {
  const meta = (n) => {
    const m = document.querySelector(`meta[name="${n}"],meta[property="${n}"]`);
    return m ? m.content : null;
  };
  return {
    url: location.href,
    dominio: location.hostname,
    titulo_da_pagina: document.title,
    descricao: meta('description') || meta('og:description'),
    titulo_og: meta('og:title'),
  };
}

async function capturar(opc, frameArea) {
  if (opc.modo === 'texto') {
    const frame = cfg.area && frameArea != null ? frameArea : 0;
    const r = await exec(extrairTexto, [cfg.area && frameArea != null ? cfg.area : null], frame);
    return { tipo: 'texto', ...r };
  }
  if (opc.modo === 'pdf') {
    const { data } = await cdp('Page.printToPDF', {
      printBackground: true,
      preferCSSPageSize: true,
      marginTop: 0.4, marginBottom: 0.4, marginLeft: 0.4, marginRight: 0.4,
    });
    return { tipo: 'pdf', bytes: base64ParaBytes(data) };
  }
  const { tela, cssW, trechos, parcial } = await capturarImagem(opc, frameArea);
  const folhas = await paginar(tela, cssW, opc.folha);
  return { tipo: 'img', folhas, trechos, parcial };
}

// Junta o retrato de todos os quadros: o documento pode estar num iframe e o
// botão "próxima", fora dele. Com área escolhida, vale só o quadro da área; sem ela,
// a página principal e os quadros grandes (os pequenos são anúncios e afins).
async function lerEstado() {
  const res = (await chrome.scripting.executeScript({
    target: { tabId, allFrames: true }, func: assinatura, args: [cfg.area], injectImmediately: true,
  })).filter((r) => r.result).map((r) => ({ frameId: r.frameId, ...r.result }));
  const topo = res.find((r) => r.frameId === 0);
  if (!topo) throw new Error('a página principal não respondeu');
  const comArea = res.filter((r) => r.temArea);
  const grandes = res.filter((r) => r.frameId === 0 || r.w * r.h >= 0.2 * topo.w * topo.h);
  const usados = comArea.length ? [escolherQuadro(comArea, (cfg.quadros || {}).area)] : grandes;
  const conteudo = [];
  for (const r of usados) {
    conteudo.push(r.conteudo || '');
    for (const o of (r.opacos || []).slice(0, 3)) {
      const off = await offsetFrame(r.frameId);
      if (!off) continue;
      conteudo.push(await tirarFoto({ x: o.x + off.x, y: o.y + off.y, w: o.w, h: o.h }, Math.min(1, 400 / Math.max(o.w, o.h))));
    }
  }
  const tamanho = usados.reduce((n, r) => n + (r.tamanho || 0), 0);
  const figuras = usados.reduce((n, r) => n + (r.figuras || 0), 0);
  return {
    conteudo: conteudo.join('¶'),
    indicio: [...new Set([...grandes, ...usados])].map((r) => r.indicio || '').join('¶'),
    tamanho, figuras,
    vazio: !tamanho && !figuras,
    carregando: usados.some((r) => r.semCorpo || r.carregando),
  };
}

// Espera o conteúdo trocar e ficar parado por "espera" ms. Devolve:
//   'mudou'      conteúdo novo e estável
//   'curta'      conteúdo novo, mas bem menor que o anterior (pode estar pela metade)
//   'indicio'    só o número da página ou o endereço mudou; o conteúdo, não
//   'carregando' / 'vazio'   a página nova não terminou de aparecer
//   'nada'       nada mudou            'parado'   o usuário mandou parar
// Se há sinal de que a página está a caminho, o prazo é dobrado.
async function esperarTroca(antes, limite, espera) {
  const inicio = Date.now(), estavel = Math.max(250, espera);
  let prazo = limite, situacao = 'nada', ultima = null, desde = 0, mexendoDesde = 0;
  for (;;) {
    if (Date.now() - inicio >= prazo) {
      if (prazo > limite || !['indicio', 'carregando', 'vazio'].includes(situacao)) break;
      prazo = 2 * limite;
      log('A página nova está demorando a aparecer; esperando mais um pouco…');
    }
    if (parar) return 'parado';
    await dormir(250);
    let agora;
    try { agora = await lerEstado(); } catch (e) { situacao = 'carregando'; ultima = null; continue; } // navegando
    if (agora.conteudo === antes.conteudo) {
      ultima = null; mexendoDesde = 0;
      situacao = agora.indicio !== antes.indicio ? 'indicio' : 'nada';
    } else if ((agora.carregando && !antes.carregando) || (agora.vazio && !antes.vazio)) {
      ultima = null; mexendoDesde = 0;
      situacao = agora.vazio ? 'vazio' : 'carregando';
    } else {
      const t = Date.now();
      if (!mexendoDesde) mexendoDesde = t;
      if (agora.conteudo !== ultima) { ultima = agora.conteudo; desde = t; }
      const encolheu = antes.tamanho > 200 && agora.tamanho < antes.tamanho * 0.2 && !agora.figuras;
      situacao = encolheu ? 'curta' : 'mudou';
      // página com algo que nunca para (animação, contador): não espera para sempre
      if (!encolheu && (t - desde >= estavel || t - mexendoDesde >= 4 * estavel)) return 'mudou';
    }
  }
  if (situacao === 'mudou') await dormir(espera); // trocou no fim do prazo
  return situacao;
}

async function lerNumeroPagina(frames) {
  for (const f of new Set(frames.filter((x) => x != null))) {
    const pv = await exec(lerPaginaVisualizador, [], f).catch(() => null);
    if (pv) return pv;
  }
  return null;
}

// O quadro do botão ou da área pode ser recriado a cada página.
async function lerBotao() {
  if (!cfg.next) return { existe: false, frame: null };
  await emTodos(instalarAjudantes).catch(() => {});
  const res = await emTodos(infoBotao, [cfg.next, cfg.marca || null]).catch(() => []);
  const achados = res.filter((r) => r.result && r.result.existe).map((r) => ({ frameId: r.frameId, ...r.result }));
  const b = escolherQuadro(achados, (cfg.quadros || {}).next);
  return b ? { ...b, frame: b.frameId } : { existe: false, frame: null };
}

async function localizarArea(anterior) {
  if (!cfg.area) return 0;
  const f = await acharFrame('area');
  if (f != null || anterior == null) return f;
  return (await exec(() => true, [], anterior).catch(() => false)) ? anterior : null;
}

// ---------------------------------------------------- conferência final
// Compara as páginas capturadas com a numeração do visualizador.
// numeros: número mostrado em cada página capturada (null se não mostrado).
// completo: true, false ou null (não dá para saber).
function conferir({ numeros, total, suspeitas, interrompido, parada }) {
  const vistos = numeros.filter((n) => n != null);
  const emOrdem = vistos.length > 0 && vistos.length === numeros.length && vistos.every((n, i) => !i || n > vistos[i - 1]);
  const faltantes = [];
  let ateOFim = false;
  if (emOrdem) {
    // visualizador de duas páginas por vez anda de 2 em 2
    const passo = vistos.length > 1 ? Math.min(...vistos.slice(1).map((n, i) => n - vistos[i])) : 1;
    const fim = total != null && total >= vistos[vistos.length - 1] ? total : null;
    ateOFim = fim != null;
    vistos.forEach((n, i) => {
      const prox = i + 1 < vistos.length ? vistos[i + 1] : (fim != null ? fim + 1 : n);
      for (let k = n + passo; k < prox; k++) faltantes.push(k);
    });
  }
  let completo = null;
  if (faltantes.length || suspeitas.length) completo = false;
  else if (ateOFim) completo = true;
  else if (interrompido) completo = false;
  return { completo, parada, total_no_visualizador: total ?? null, faltantes, conferir: suspeitas };
}

function faixas(nums) {
  const out = [];
  for (const n of nums) {
    const u = out[out.length - 1];
    if (u && n === u[1] + 1) u[1] = n; else out.push([n, n]);
  }
  return out.map(([a, b]) => (a === b ? `${a}` : `${a} a ${b}`)).join(', ');
}

function resumoConferencia(c) {
  if (c.completo) return 'Conferência: todas as páginas até a última do visualizador foram capturadas.';
  if (c.completo == null) {
    return 'Conferência: não deu para comparar com o total de páginas do visualizador. Confira se a última página capturada é mesmo a última do documento.';
  }
  return 'ATENÇÃO: o arquivo pode estar INCOMPLETO. Motivo da parada: ' + c.parada + '.' +
    (c.faltantes.length ? ` Páginas que faltam: ${faixas(c.faltantes)}.` : '') +
    (c.conferir.length ? ` Confira também: ${c.conferir.join('; ')}.` : '');
}

// ---------------------------------------------------- montagem do PDF
const A4 = [595.28, 841.89];
const MARGEM = 28.35; // 1 cm

async function pngDe(tela, y, h) {
  const c = new OffscreenCanvas(tela.width, h);
  c.getContext('2d').drawImage(tela, 0, y, tela.width, h, 0, 0, tela.width, h);
  const blob = await c.convertToBlob({ type: 'image/png' });
  return new Uint8Array(await blob.arrayBuffer());
}

// Procura, um pouco acima do ponto de corte, uma faixa sem texto, para não
// cortar uma linha ao meio. Uma faixa vazia é igual à faixa de cima e à de baixo
// (vale também com fundo de duas cores, como página branca sobre cinza).
// Com doAlto, procura de cima para baixo e, se não achar, devolve o alto do trecho.
function melhorCorte(tela, alvoY, folga, doAlto = false) {
  const ini = Math.max(1, Math.floor(alvoY - folga));
  const fimY = Math.min(tela.height - 1, Math.floor(alvoY) + 1);
  const alt = fimY - ini + 1;
  if (alt <= 3) return doAlto ? ini : Math.floor(alvoY);
  const larg = tela.width;
  const dados = tela.getContext('2d').getImageData(0, ini, larg, alt).data;
  const passo = Math.max(1, Math.floor(larg / 500));
  const igual = (l1, l2) => {
    const b1 = l1 * larg * 4, b2 = l2 * larg * 4;
    for (let x = 0; x < larg; x += passo) {
      const i = x * 4;
      if (Math.abs(dados[b1 + i] - dados[b2 + i]) + Math.abs(dados[b1 + i + 1] - dados[b2 + i + 1]) +
          Math.abs(dados[b1 + i + 2] - dados[b2 + i + 2]) > 24) return false;
    }
    return true;
  };
  for (let k = 1; k <= alt - 2; k++) {
    const lin = doAlto ? k : alt - 1 - k;
    if (igual(lin, lin - 1) && igual(lin, lin + 1)) return ini + lin;
  }
  return doAlto ? ini : Math.floor(alvoY);
}

// Quando a folha do documento aparece sobre um fundo de outra cor (o cinza dos
// visualizadores), descobre onde ela começa e termina na horizontal. Só tira colunas
// que são inteiramente da cor do fundo, e por isso nunca corta conteúdo.
function semFundoLateral(tela) {
  const W = tela.width, H = tela.height, ctx = tela.getContext('2d');
  const difere = new Uint32Array(W);
  let fe = null, fd = null;
  for (let y = 0; y < H; y += 512) {
    const h = Math.min(512, H - y), d = ctx.getImageData(0, y, W, h).data;
    if (!fe) { fe = [d[0], d[1], d[2]]; fd = [d[(W - 1) * 4], d[(W - 1) * 4 + 1], d[(W - 1) * 4 + 2]]; }
    for (let i = 0, p = 0; p < d.length; p += 4) {
      if (Math.abs(d[p] - fe[0]) + Math.abs(d[p + 1] - fe[1]) + Math.abs(d[p + 2] - fe[2]) > 6) difere[i]++;
      if (++i === W) i = 0;
    }
  }
  const inteira = { x: 0, w: W };
  if (fe.some((v, k) => v !== fd[k])) return inteira;
  let a = 0, b = W - 1;
  while (a < W && !difere[a]) a++;
  while (b > a && !difere[b]) b--;
  if (a >= b || (a === 0 && b === W - 1)) return inteira;
  // é mesmo a borda de uma folha? logo adiante, quase toda a coluna tem outra cor
  const borda = (x, passo) => { for (let k = 0; k < 24; k++) if (difere[x + k * passo] > H * 0.5) return true; return false; };
  return borda(a, 1) && borda(b, -1) ? { x: a, w: b - a + 1 } : inteira;
}

// Divide a imagem em folhas. Em A4, ajusta à largura e corta entre as linhas.
async function paginar(tela, cssW, folha) {
  const pxPorPt = tela.width / (cssW * 0.75);
  const folhas = [];
  if (folha === 'original') {
    const maxPx = Math.floor(14000 * pxPorPt); // limite de tamanho de página do PDF
    for (let y = 0; y < tela.height;) {
      let fim = Math.min(tela.height, y + maxPx);
      if (fim < tela.height) fim = melhorCorte(tela, fim, maxPx * 0.1);
      const h = fim - y;
      folhas.push({ png: await pngDe(tela, y, h), W: cssW * 0.75, H: h / pxPorPt, x: 0, y: 0, w: cssW * 0.75, h: h / pxPorPt });
      y = fim;
    }
    return folhas;
  }
  const util = semFundoLateral(tela);
  if (util.w < tela.width) {
    const c = new OffscreenCanvas(util.w, tela.height);
    c.getContext('2d').drawImage(tela, -util.x, 0);
    cssW *= util.w / tela.width; tela = c;
  }
  const wPt = cssW * 0.75, hPt = tela.height / pxPorPt;
  // cabe inteira numa folha, ajustada à largura? (paisagem se for mais larga que alta)
  {
    const [W, H] = wPt > hPt * 1.05 ? [A4[1], A4[0]] : A4;
    const uW = W - 2 * MARGEM, uH = H - 2 * MARGEM;
    const k = Math.min(1.6, uW / wPt, uH / hPt);
    if (k >= Math.min(1.6, uW / wPt) * 0.98) {
      folhas.push({ png: await pngDe(tela, 0, tela.height), W, H, x: (W - wPt * k) / 2, y: H - MARGEM - hPt * k, w: wPt * k, h: hPt * k });
      return folhas;
    }
  }
  // mais alta que uma folha: A4 em pé, ajustada à largura, dividida entre as linhas
  const [W, H] = A4;
  const uW = W - 2 * MARGEM, uH = H - 2 * MARGEM;
  const k = Math.min(1.6, uW / wPt); // não amplia demais conteúdo estreito
  const alturaFolhaPx = (uH / k) * pxPorPt;
  for (let y = 0; y < tela.height;) {
    let fim = Math.min(tela.height, Math.floor(y + alturaFolhaPx));
    if (fim < tela.height) fim = melhorCorte(tela, fim, alturaFolhaPx * 0.15);
    if (fim <= y) fim = Math.min(tela.height, Math.floor(y + alturaFolhaPx));
    const h = fim - y;
    const wDes = wPt * k, hDes = (h / pxPorPt) * k;
    folhas.push({ png: await pngDe(tela, y, h), W, H, x: (W - wDes) / 2, y: H - MARGEM - hDes, w: wDes, h: hDes });
    y = fim;
  }
  return folhas;
}

async function adicionarPaginas(doc, item) {
  if (item.tipo === 'pdf') {
    const src = await PDFLib.PDFDocument.load(item.bytes);
    const pags = await doc.copyPages(src, src.getPageIndices());
    pags.forEach((p) => doc.addPage(p));
    return;
  }
  for (const f of item.folhas) {
    const img = await doc.embedPng(f.png);
    const pg = doc.addPage([f.W, f.H]);
    pg.drawImage(img, { x: f.x, y: f.y, width: f.w, height: f.h });
  }
}

// ------------------------------------------- identificação e estrutura
const RX_DATA = '(\\d{1,2}[\\/.]\\d{1,2}[\\/.]\\d{2,4})';
const CAMPOS = [
  ['tribunal', /\b(Supremo Tribunal Federal|Superior Tribunal de Justi[çc]a|Tribunal Superior do Trabalho|Tribunal de Justi[çc]a d[oae] [A-ZÀ-Ú][A-Za-zÀ-ú ]{2,30}?|Tribunal Regional (?:Federal|do Trabalho|Eleitoral)(?: d[ao] \d+ª Regi[ãa]o)?)(?=[\s,.;:)\n]|$)/],
  ['orgao_julgador', /^(?:[ÓO]rg[ãa]o\s+julgador|Colegiado)\s*[:–—-]\s*(.{3,120})$/im],
  ['classe', /^Classe(?:\s+processual)?\s*[:–—-]\s*(.{3,120})$/im],
  ['processo', /\b(\d{7}-\d{2}\.\d{4}\.\d\.\d{2}\.\d{4})\b/],
  ['relator', /^(?:Relator(?:a|\(a\))?|Rel\.)\s*[:–—-]?\s*((?:Des(?:embargador)?a?\.?|Min(?:istro|istra)?\.?|Juiz(?:a)?|Dr\.?|Dra\.?)?[^\n]{3,100})$/im],
  ['data_julgamento', new RegExp('(?:Data\\s+(?:do|de)\\s+julgamento|Julgad[oa]\\s+em|\\bJ\\.)\\s*[:–—-]?\\s*' + RX_DATA, 'i')],
  ['data_publicacao', new RegExp('(?:Data\\s+(?:da|de)\\s+publica[çc][ãa]o|Publicad[oa]\\s+em|\\bDJe?\\b)\\s*[:–—-]?\\s*' + RX_DATA, 'i')],
  ['comarca', /^Comarca\s*[:–—-]\s*(.{3,80})$/im],
  ['norma', /\b((?:Lei Complementar|Lei|Decreto-Lei|Decreto|Medida Provis[óo]ria|Resolu[çc][ãa]o Normativa|Resolu[çc][ãa]o|Portaria|Instru[çc][ãa]o Normativa|Emenda Constitucional)\s+(?:[A-Z]{2,8}\s+)?n[º°o.]\s*[\d.]+(?:\/\d{2,4})?(?:,\s*de\s+\d{1,2}º?\s+de\s+[a-zç]+\s+de\s+\d{4})?)/i],
  ['versao_do_texto', /\b(texto\s+(?:compilado|original|vigente|consolidado|atualizado)(?:\s+(?:em|at[ée])\s+\d{1,2}[\/.]\d{1,2}[\/.]\d{2,4})?)/i],
];

function detectarCampos(texto) {
  const out = {};
  for (const [nome, rx] of CAMPOS) {
    const m = rx.exec(texto);
    if (m) out[nome] = m[1].replace(/\s+/g, ' ').trim().slice(0, 150);
  }
  return out;
}

// Legislação: identifica artigo, parágrafo, inciso e alínea de cada linha.
function estruturaLegal(texto, estado) {
  const itens = [];
  for (let linha of texto.split(/\n+/)) {
    linha = linha.replace(/^\s*[-•]\s+/, '').trim();
    let m;
    if ((m = /^Art\.?\s*(\d+(?:\.\d+)?\s*[º°o]?(?:-[A-Z])?)(?=[\s.–—-])/i.exec(linha))) {
      estado.art = 'Art. ' + m[1].replace(/\s+/g, '').replace(/o$/, 'º'); estado.par = estado.inc = estado.al = null;
    } else if ((m = /^(§\s*\d+\s*[º°o]?(?:-[A-Z])?|Par[áa]grafo\s+[úu]nico)/i.exec(linha))) {
      estado.par = m[1].replace(/\s+/g, ' ').replace(/^§ ?/, '§ '); estado.inc = estado.al = null;
    } else if (estado.art && (m = /^([IVXLCDM]{1,7})\s*[-–—]\s+/.exec(linha))) {
      estado.inc = m[1]; estado.al = null;
    } else if (estado.art && (m = /^([a-z])\)\s+/.exec(linha))) {
      estado.al = m[1];
    } else continue;
    itens.push({
      dispositivo: [estado.art, estado.par, estado.inc && 'inciso ' + estado.inc, estado.al && 'alínea ' + estado.al]
        .filter(Boolean).join(', '),
      inicio: linha.slice(0, 160),
    });
  }
  return itens;
}

// A identificação do documento NÃO é deduzida do texto: um texto pode citar
// outros documentos (ementas, normas), e o palpite viraria dado falso.
// Os campos ficam vazios para serem preenchidos por quem conhece a fonte.
function montarIdentificacao() {
  return {
    titulo: null, autores: null, tipo: null, data: null, referencia_oficial: null,
    observacao: 'Não preenchida automaticamente: confira e complete a partir da fonte.',
  };
}

// Monta os trechos de saída: por página, por artigo (legislação) ou o documento inteiro.
function montarTrechos(capturas, unidade) {
  const citavelPag = (c) => (c.pagina_visualizador != null
    ? `página ${c.pagina_visualizador}${c.total_visualizador ? ' de ' + c.total_visualizador : ''} no visualizador`
    : null);
  const extras = (c) => ({
    notas: c.notas && c.notas.length ? c.notas : undefined,
  });

  if (unidade === 'documento') {
    const pv = capturas.map((c) => c.pagina_visualizador).filter((v) => v != null);
    return [{
      trecho: 1,
      localizacao: {
        citavel: pv.length ? `páginas ${pv[0]} a ${pv[pv.length - 1]} no visualizador` : 'documento inteiro',
        paginas_visualizador: pv.length ? pv : undefined,
        secao: [],
        url: capturas[0].url,
      },
      texto: capturas.map((c) => c.texto).join('\n\n'),
      markdown: capturas.map((c) => c.markdown).join('\n\n'),
      notas: capturas.flatMap((c) => c.notas || []).length ? capturas.flatMap((c) => c.notas || []) : undefined,
    }];
  }

  if (unidade === 'artigo') {
    const nomeArt = (t) => {
      // a marca de lista ou de numeração pode vir antes ("- Art. 1º", "1. Art. 1º")
      const m = /^(?:- |\d+\. )?Art\.?\s*(\d+(?:\.\d+)?\s*[º°o]?(?:-[A-Z])?)/i.exec(t);
      return m ? 'Art. ' + m[1].replace(/\s+/g, '').replace(/o$/, 'º') : null;
    };
    const saida = [];
    let atual = null;
    for (const c of capturas) {
      for (const parte of c.partes) {
        const art = nomeArt(parte.texto.trim());
        if (art || !atual) {
          atual = {
            dispositivo: art || 'preâmbulo / ementa da norma',
            paginas: [], secao: c.secao, url: c.url, texto: [], markdown: [], notas: [],
          };
          saida.push(atual);
        }
        if (c.pagina_visualizador != null && !atual.paginas.includes(c.pagina_visualizador)) atual.paginas.push(c.pagina_visualizador);
        if (parte.texto.trim()) atual.texto.push(parte.texto.trim());
        if (parte.markdown.trim()) atual.markdown.push(parte.markdown.trim());
      }
      if (atual && c.notas) atual.notas.push(...c.notas);
    }
    return saida.map((a, i) => ({
      trecho: i + 1,
      localizacao: {
        citavel: a.dispositivo + (a.paginas.length ? ` (página ${a.paginas.join('–')} no visualizador)` : ''),
        dispositivo: a.dispositivo,
        paginas_visualizador: a.paginas.length ? a.paginas : undefined,
        secao: a.secao,
        url: a.url,
      },
      texto: a.texto.join('\n\n'),
      markdown: a.markdown.join('\n\n'),
      notas: a.notas.length ? a.notas : undefined,
    }));
  }

  return capturas.map((c, i) => ({
    trecho: i + 1,
    localizacao: {
      citavel: citavelPag(c),
      ordem_na_extracao: c.pagina,
      pagina_visualizador: c.pagina_visualizador,
      total_visualizador: c.total_visualizador,
      secao: c.secao,
      titulos_no_trecho: c.titulos.map((t) => t.texto),
      url: c.url,
    },
    texto: c.texto,
    markdown: c.markdown,
    ...extras(c),
  }));
}

function explicarVazio(d) {
  if (!d) return;
  log('Diagnóstico: ' + JSON.stringify(d));
  if (!d.area_encontrada) {
    log('→ A área escolhida não existe nesta tela (o site recria o documento a cada página). ' +
      'Clique em "Limpar" na área, ou escolha uma área mais externa (use ↑ ao escolher).');
  } else if (d.texto_visivel === 0 && (d.canvas || d.imagens)) {
    log('→ O documento parece ser imagem (canvas/figura), sem texto na página. ' +
      'Nesse caso só o modo "Imagem da tela" funciona; o texto exigiria OCR.');
  } else if (d.texto_visivel === 0 && d.iframes) {
    log('→ O texto está dentro de um quadro (iframe) de outro endereço. Escolha a área clicando ' +
      'dentro do documento, para a extensão ler direto do quadro.');
  } else if (d.texto_visivel === 0) {
    log('→ A área escolhida não tem texto visível. Escolha de novo a área, sobre o texto do documento.');
  }
}

// ------------------------------------------------------------ execução
async function iniciar() {
  if (rodando) return;
  if (!cfg.next) { log('Escolha primeiro o botão "próxima".'); return; }
  const opc = {
    modo: $('modo').value,
    escala: $('escala').value,
    saida: $('saida').value,
    folha: $('folha').value,
    formatoTexto: $('formatoTexto').value,
    unidade: $('unidade').value,
    max: Math.max(1, Number($('maxPag').value) || 1),
    espera: Math.max(0, Number($('espera').value) || 0),
    limite: Math.max(1000, Number($('limite').value) || 15000),
    nome: nomeSeguro($('nome').value),
  };
  rodando = true; parar = false;
  const TRAVAR = ['iniciar', 'pickNext', 'pickArea', 'clearArea', 'procurar', 'mostrar'];
  TRAVAR.forEach((id) => { $(id).disabled = true; });
  $('parar').disabled = false;
  mostrarResultado('Capturando… deixe a página do documento aberta e visível.', 'andamento');
  await salvarCfg(); await salvarOpcoes();
  await tirarMolduras(); // não podem sair na imagem

  // encerra algum seletor que tenha ficado aberto
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: () => { if (window.__ipsPicker) window.__ipsPicker.cancelar(); },
  }).catch(() => {});

  const capturas = [];
  const caminho = [null, null, null, null, null, null];
  let ultimoTexto = null, vazias = 0, origemDados = null, diagMostrado = false;
  const estadoLegal = { art: null, par: null, inc: null, al: null };
  let anexado = false;
  let pagina = 0;
  const numeros = [], suspeitas = [];
  let pv = null, total = null, duvida = null;
  let parada = '', interrompido = false;
  const faltaPagina = () => !!pv && pv.total != null && pv.valor < pv.total;
  try {
    await chrome.tabs.update(tabId, { active: true });
    const inicial = await lerBotao();
    let frameBotao = inicial.frame;
    if (inicial.existe && !cfg.marca) { cfg.marca = inicial.marca; await salvarCfg(); }
    if (frameBotao == null) throw new Error('Não achei o botão "próxima" na página. Escolha-o de novo.');
    let frameArea = cfg.area ? await acharFrame('area') : 0;
    if (cfg.area && frameArea == null) log('Aviso: não achei a área escolhida; vou capturar a tela inteira.');
    if (cfg.area && opc.modo === 'pdf') log('Obs.: no modo PDF a página inteira é impressa; a área é usada só para detectar a troca.');

    await chrome.debugger.attach(alvo, '1.3');
    anexado = true;
    await dormir(1000); // a barra "depurando" do Chrome muda o tamanho da janela

    while (!parar) {
      pagina++;
      const item = await capturar(opc, frameArea);
      pv = await lerNumeroPagina([frameBotao, 0, frameArea]);
      if (pv && pv.total != null) total = pv.total;
      if (duvida) {
        const qual = pv ? `página ${pv.valor}` : `${pagina}ª tela`;
        suspeitas.push(`${qual} (${duvida})`);
        log(`Aviso (${qual}): ${duvida}.`);
        duvida = null;
      }
      if (item.parcial) suspeitas.push(`${pv ? `página ${pv.valor}` : `${pagina}ª tela`} (captura interrompida no meio)`);
      if (item.tipo === 'texto') {
        if (!item.texto.trim()) {
          log(`Tela ${pagina}: sem conteúdo, ignorada.`);
          if (!diagMostrado) { diagMostrado = true; explicarVazio(item.diag); }
          pagina--; vazias++;
          if (vazias >= 5) { log('Cinco telas seguidas sem conteúdo: parei.'); parada = 'cinco telas seguidas sem conteúdo'; interrompido = true; break; }
          item.ignorar = true;
        } else if (ultimoTexto === item.texto) {
          log(`Tela ${pagina}: igual à anterior, ignorada.`);
          pagina--; item.ignorar = true;
        }
      }
      if (!item.ignorar) numeros.push(pv ? pv.valor : null);
      if (item.tipo === 'texto' && !item.ignorar) {
        vazias = 0; ultimoTexto = item.texto;
        item.pagina = pagina;
        item.pagina_visualizador = pv ? pv.valor : null;
        item.total_visualizador = pv ? pv.total : null;
        // seção em que a página começa (títulos herdados das páginas anteriores)
        item.secao = caminho.filter(Boolean).map((t) => t.texto);
        for (const t of item.titulos) {
          caminho[t.nivel - 1] = t;
          for (let k = t.nivel; k < 6; k++) caminho[k] = null;
        }
        if (!origemDados) origemDados = await exec(dadosDaOrigem, [], frameArea || 0).catch(() => null);
        item.dispositivos = estruturaLegal(item.texto, estadoLegal);
        if (opc.saida === 'separado') {
          const num = String(pagina).padStart(3, '0');
          await baixar(new TextEncoder().encode(item.texto), `${opc.nome}/${opc.nome}-${num}.txt`, 'text/plain;charset=utf-8');
        } else {
          capturas.push(item);
        }
        if (item.aviso) log(`Aviso (página ${pagina}): ${item.aviso}.`);
        log(`Página ${pagina}${item.pagina_visualizador != null ? ` (no visualizador: ${item.pagina_visualizador}${item.total_visualizador ? ' de ' + item.total_visualizador : ''})` : ''}: ` +
          `${item.texto.length.toLocaleString('pt-BR')} caracteres.`);
      } else if (item.ignorar) {
        // nada a salvar
      } else if (opc.saida === 'separado') {
        const doc = await PDFLib.PDFDocument.create();
        await adicionarPaginas(doc, item);
        const num = String(pagina).padStart(3, '0');
        await baixar(await doc.save(), `${opc.nome}/${opc.nome}-${num}.pdf`);
      } else {
        capturas.push(item);
      }
      if (item.tipo !== 'texto') log(`Página ${pagina} capturada` + (item.trechos > 1 ? ` (${item.trechos} trechos, ${item.folhas.length} folha(s)).` : '.'));

      if (pagina >= opc.max) {
        log(`Cheguei ao máximo de ${opc.max} páginas.`);
        parada = `máximo de ${opc.max} páginas`; interrompido = true; break;
      }
      let botao = await lerBotao();
      if ((!botao.existe || botao.desabilitado) && (faltaPagina() || total == null)) {
        // muitos sites desativam ou escondem o botão enquanto carregam; sem o total
        // na tela, espera um pouco antes de concluir que acabou
        if (faltaPagina()) log(`O botão "próxima" está indisponível, mas o visualizador mostra página ${pv.valor} de ${pv.total}; esperando…`);
        const ate = Date.now() + (faltaPagina() ? opc.limite : Math.min(3000, opc.limite));
        while (!parar && Date.now() < ate && (!botao.existe || botao.desabilitado)) { await dormir(300); botao = await lerBotao(); }
        if (parar) break;
      }
      if (!botao.existe) { log('O botão "próxima" sumiu: fim do documento.'); parada = 'o botão "próxima" sumiu'; break; }
      if (botao.desabilitado) { log('O botão "próxima" está desativado: fim do documento.'); parada = 'o botão "próxima" ficou desativado'; break; }
      frameBotao = botao.frame;

      const antes = await lerEstado();
      const offBotao = await offsetFrame(frameBotao);
      if (offBotao) {
        const pos = await exec(prepararClique, [cfg.next, false], frameBotao);
        if (!pos) { log('Não consegui localizar o botão para clicar.'); parada = 'não achei o botão para clicar'; interrompido = true; break; }
        let x = pos.x + offBotao.x, y = pos.y + offBotao.y;
        const topo = await exec(rolagemPrincipal, [], 0);
        if (y < 0 || y >= topo.h || x < 0 || x >= topo.w) {
          await exec(rolarPrincipal, [x < 0 || x >= topo.w ? x - topo.w / 2 : 0, y < 0 || y >= topo.h ? y - topo.h / 2 : 0], 0);
          await dormir(200);
          const o2 = await offsetFrame(frameBotao);
          x = pos.x + o2.x; y = pos.y + o2.y;
        }
        await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
        await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      } else {
        await exec(prepararClique, [cfg.next, true], frameBotao);
      }

      let troca = await esperarTroca(antes, opc.limite, opc.espera);
      if (troca === 'nada' && faltaPagina()) {
        log(`A página não mudou, mas o visualizador mostra ${pv.valor} de ${pv.total}; esperando mais…`);
        troca = await esperarTroca(antes, opc.limite, opc.espera);
      }
      if (parar) break;
      if (troca === 'nada') {
        log('A página não mudou depois do clique' + (faltaPagina() ? '.' : ': considerei que era a última.'));
        parada = 'a página não mudou depois do clique'; break;
      }
      duvida = {
        indicio: 'o número mudou, mas o conteúdo continuou igual ao da página anterior; confira esta e a seguinte',
        carregando: 'ainda estava carregando quando foi capturada',
        vazio: 'apareceu em branco',
      }[troca] || null;
      // rede de segurança: nunca segue em frente se o site andou para trás
      const agoraPv = await lerNumeroPagina([frameBotao, 0, frameArea]);
      if (pv && agoraPv && agoraPv.valor < pv.valor) {
        log(`O site voltou da página ${pv.valor} para a ${agoraPv.valor}: parei. Aponte de novo o botão de avançar.`);
        parada = `o site voltou da página ${pv.valor} para a ${agoraPv.valor}`; interrompido = true; break;
      }
      if (troca === 'curta') log('Obs.: a próxima página tem bem menos texto que a anterior; confira se está inteira.');
      frameArea = await localizarArea(frameArea);
    }
    if (parar) { log('Interrompido por você.'); parada = 'interrompido por você'; interrompido = true; }
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    log('Erro: ' + msg);
    parada = 'erro: ' + msg; interrompido = true;
  } finally {
    if (anexado) { try { await chrome.debugger.detach(alvo); } catch (e) { /* já solto */ } }
  }

  let falhouAoSalvar = false;
  const conferencia = conferir({ numeros, total, suspeitas, interrompido, parada });
  try {
    if (opc.modo === 'texto' && opc.saida === 'unico' && capturas.length) {
      const agora = new Date();
      const cab = {
        origem: (origemDados && origemDados.url) || capturas[0].url,
        dominio: origemDados && origemDados.dominio,
        titulo: (origemDados && (origemDados.titulo_og || origemDados.titulo_da_pagina)) || capturas[0].titulo,
        descricao: (origemDados && origemDados.descricao) || null,
        extraido_em: agora.toISOString(),
        total_paginas: capturas.length,
        conferencia,
        identificacao: montarIdentificacao(),
        nota_de_citacao: 'Cite só pelo campo "localizacao.citavel", que usa a numeração mostrada pelo próprio ' +
          'sistema de origem. Quando ele vier vazio, o sistema não mostrou número de página e o trecho não tem ' +
          'localização citável; "trecho" e "ordem_na_extracao" são só a ordem da extração e não servem para citar.',
      };
      const sec = (c) => (c.secao && c.secao.length ? c.secao.join(' > ') : '');
      const trechos = montarTrechos(capturas, opc.unidade);
      let conteudo, ext, tipo;
      if (opc.formatoTexto === 'txt') {
        const linhaCab = (k, v) => `${k.toUpperCase().replace(/_/g, ' ')}: ${v}`;
        const ident = Object.entries(cab.identificacao).filter(([, v]) => v != null).map(([k, v]) => linhaCab(k, v));
        const geral = Object.entries(cab).filter(([k, v]) => k !== 'identificacao' && k !== 'conferencia' && v != null).map(([k, v]) => linhaCab(k, v));
        conteudo = [...geral, resumoConferencia(conferencia), ...ident].join('\n') + '\n\n' +
          trechos.map((t) => `===== TRECHO ${t.trecho} | ${t.localizacao.citavel ? t.localizacao.citavel.toUpperCase() : 'SEM LOCALIZAÇÃO CITÁVEL'}` +
            `${t.localizacao.secao.length ? ' | SEÇÃO: ' + t.localizacao.secao.join(' > ') : ''} =====\n\n${t.texto}`).join('\n\n') + '\n';
        ext = 'txt'; tipo = 'text/plain;charset=utf-8';
      } else {
        conteudo = JSON.stringify({ ...cab, unidade_do_trecho: opc.unidade, trechos }, null, 2);
        ext = 'json'; tipo = 'application/json';
      }
      const salvo = await baixar(new TextEncoder().encode(conteudo), `${opc.nome}.${ext}`, tipo);
      log(`Pronto: ${salvo} foi para a pasta de downloads.`);
    } else if (opc.saida === 'unico' && capturas.length) {
      log(`Montando o PDF com ${capturas.length} página(s)…`);
      const doc = await PDFLib.PDFDocument.create();
      for (const item of capturas) await adicionarPaginas(doc, item);
      const salvo = await baixar(await doc.save(), `${opc.nome}.pdf`);
      log(`Pronto: ${salvo} foi para a pasta de downloads.`);
    } else if (opc.saida === 'separado' && pagina) {
      log(`Pronto: os arquivos estão na pasta "${opc.nome}" dentro de downloads.`);
    }
  } catch (e) {
    falhouAoSalvar = true;
    log('Erro ao salvar: ' + (e && e.message ? e.message : e));
    mostrarResultado('Não consegui salvar o arquivo: ' + (e && e.message ? e.message : e), 'alerta');
  }
  if (numeros.length) {
    log(resumoConferencia(conferencia));
    if (!falhouAoSalvar) mostrarResultado('O arquivo está na pasta Downloads. ' + resumoConferencia(conferencia), conferencia.completo ? 'ok' : conferencia.completo === false ? 'alerta' : 'duvida');
  } else mostrarResultado('Nada foi capturado. Veja o motivo no registro abaixo.', 'alerta');

  rodando = false;
  TRAVAR.forEach((id) => { $(id).disabled = false; });
  $('parar').disabled = true;
}

// ------------------------------------------------------------ eventos
$('pickNext').addEventListener('click', () => escolher('next').catch((e) => log('Erro: ' + e.message)));
$('pickArea').addEventListener('click', () => escolher('area').catch((e) => log('Erro: ' + e.message)));
$('clearArea').addEventListener('click', async () => {
  preparo++; cfg.area = null; fonte.area = null;
  if (cfg.next) await salvarCfg();
  mostrarCfg(); await mostrarMolduras();
});
$('procurar').addEventListener('click', () => preparar(true).catch((e) => log('Erro: ' + e.message)));
$('mostrar').addEventListener('click', () => mostrarMolduras().catch((e) => log('Erro: ' + e.message)));
$('nome').addEventListener('input', () => { $('nome').dataset.mexido = $('nome').value ? '1' : ''; });
$('iniciar').addEventListener('click', iniciar);
$('parar').addEventListener('click', () => { parar = true; log('Parando…'); });
for (const id of OPCOES) $(id).addEventListener('change', salvarOpcoes);
// abriu outro documento na mesma aba: procura de novo
chrome.tabs.onUpdated.addListener((id, mudou) => {
  if (id !== tabId || rodando) return;
  if (mudou.status === 'complete') preparar().catch((e) => log('Erro: ' + e.message));
  else if (mudou.title) {
    $('aba').textContent = mudou.title;
    if (!$('nome').dataset.mexido) $('nome').value = nomeSeguro(mudou.title);
  }
});
chrome.debugger.onDetach.addListener((src, motivo) => {
  if (src.tabId === tabId && rodando && motivo === 'canceled_by_user') {
    parar = true;
    log('A depuração foi cancelada pela barra do Chrome; parando.');
  }
});

function ajustarTela() {
  const modo = $('modo').value;
  const mostrar = (id, sim) => { $(id).closest('label').hidden = !sim; };
  mostrar('escala', modo === 'imagem');
  mostrar('folha', modo === 'imagem');
  mostrar('formatoTexto', modo === 'texto');
  mostrar('unidade', modo === 'texto');
  const [o1, o2] = $('saida').options;
  if (modo === 'texto') { o1.text = 'Um arquivo único com todas as páginas'; o2.text = 'Um arquivo .txt por página'; }
  else { o1.text = 'Um PDF único com todas as páginas'; o2.text = 'Um PDF por página'; }
}
$('modo').addEventListener('change', ajustarTela);

carregarOpcoes().then(ajustarTela).then(() => preparar()).catch((e) => log('Erro ao abrir: ' + e.message));
