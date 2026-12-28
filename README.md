# Capturador de Páginas

Extensão para Chrome e Edge que percorre um visualizador de documentos página por página: captura a página atual, clica no botão "próxima", espera o conteúdo trocar e repete até o fim. O resultado sai como PDF (imagem da tela ou impressão) ou como texto estruturado para importar em outros sistemas.

Funciona com a sessão já aberta no navegador, então serve também para sistemas que exigem login.

## Instalação

1. Baixe este repositório (botão **Code > Download ZIP**) e descompacte numa pasta fixa.
2. Abra `chrome://extensions` (no Edge, `edge://extensions`).
3. Ligue o **Modo do desenvolvedor**.
4. Clique em **Carregar sem compactação** e escolha a pasta `extensao`.
5. Fixe o ícone da extensão na barra.

Para atualizar, substitua os arquivos e clique em **Recarregar** no cartão da extensão.

## Uso

1. Abra o documento na primeira página.
2. Clique no ícone da extensão. O painel abre numa janela pequena.
3. Em **Botão "próxima"**, clique em **Escolher** e depois no botão de avançar da página. O clique só marca o botão; a página não avança.
4. Opcional: em **Área do documento**, escolha só a parte com o conteúdo. Enquanto escolhe, <kbd>↑</kbd> amplia para o elemento de fora, <kbd>↓</kbd> volta, <kbd>Enter</kbd> ou clique confirma e <kbd>Esc</kbd> cancela.
5. Escolha o modo e clique em **Iniciar**. **Parar e salvar** interrompe e salva o que já foi capturado.

A extensão para sozinha quando o botão "próxima" fica desativado, some ou deixa de mudar a página. Se só o número da página mudar e o conteúdo ainda não tiver chegado, ela espera até o dobro do **Tempo-limite da troca**; em sites lentos, aumente esse valor.

No fim, o registro traz uma **conferência**: compara as páginas capturadas com o total que o visualizador mostra e, se faltar alguma, avisa que o arquivo pode estar incompleto e diz quais. Quando o visualizador não mostra o total, confira você mesmo a última página.

Os arquivos vão para a pasta de downloads.

Durante a execução, o Chrome mostra a faixa "… começou a depurar este navegador". É assim que a extensão captura e clica; não clique em **Cancelar** nela.

## Modos

| Modo | O que gera |
| --- | --- |
| Imagem da tela | PDF fiel ao que aparece. Rola o documento até o fim, emenda os trechos e divide em folhas A4, cortando entre as linhas. |
| PDF de impressão | PDF com texto selecionável, como o Ctrl+P. Depende de a página imprimir bem. |
| Texto para importar em sistema | JSON (recomendado) ou TXT, com um trecho por página, por artigo ou o documento inteiro. |

### Saída em JSON

```json
{
  "origem": "endereço do documento",
  "titulo": "título da página",
  "extraido_em": "2026-12-28T12:00:00.000Z",
  "total_paginas": 2,
  "conferencia": { "completo": true, "parada": "o botão \"próxima\" ficou desativado", "total_no_visualizador": 8, "faltantes": [], "conferir": [] },
  "identificacao": { "titulo": null, "autores": null, "tipo": null, "data": null, "referencia_oficial": null },
  "unidade_do_trecho": "pagina",
  "trechos": [
    {
      "trecho": 1,
      "localizacao": {
        "citavel": "página 7 de 8 no visualizador",
        "ordem_na_extracao": 1,
        "pagina_visualizador": 7,
        "total_visualizador": 8,
        "secao": [],
        "titulos_no_trecho": ["Relatório"],
        "url": "..."
      },
      "texto": "texto puro",
      "markdown": "texto com **negrito**, *itálico*, títulos, listas, tabelas e notas [^1]",
      "notas": [{ "numero": "1", "texto": "..." }]
    }
  ]
}
```

- `localizacao.citavel` usa só a numeração que o próprio sistema mostra. Se o sistema não mostra número de página, o campo fica vazio; `trecho` e `ordem_na_extracao` são só a ordem da extração e não servem para citar.
- `conferencia.completo` é `true`, `false` ou `null` (o visualizador não mostra o total, então não dá para saber). `faltantes` lista as páginas que faltam a partir da primeira capturada, e `conferir`, as que foram capturadas com alguma dúvida.
- `identificacao` não é deduzida do texto, porque um documento pode citar outros e o palpite viraria dado falso. Os campos saem vazios para preenchimento por quem conhece a fonte.
- Menus, botões, avisos, telas vazias, telas repetidas e caracteres invisíveis são descartados. Tabelas saem como tabelas e imagens viram `[Figura: legenda]`.

## Uso responsável

Use a extensão só em conteúdo que você tem direito de copiar. Livros, revistas e bases assinadas costumam ter termos de uso e contratos de licença que proíbem extração automatizada; nesses casos, peça o arquivo ou a exportação ao fornecedor.

## Limitações

- Documentos que o site mostra como imagem (canvas) não têm texto para extrair; só o modo imagem funciona.
- Visualizadores que montam na tela apenas o trecho visível podem gerar texto incompleto.
- Se a área escolhida mudar de nome a cada página, o painel avisa no registro; escolha uma área mais externa.

## Testes

Os testes automáticos abrem a extensão num Chromium, percorrem as páginas de `testes/paginas` e falham se algum conteúdo se perder. Precisam do Node.js 20 ou mais novo.

```bash
cd testes
npm install
npx playwright install chromium
npm test
```

O `testar.py` é um roteiro para conferir o resultado a olho: imprime o registro e o texto reconhecido nos PDFs, sem acusar falha. Usa Playwright para Python, `pdftoppm` e `tesseract`.

```bash
pip install playwright
python -m http.server 8765 -d testes/paginas &
MODO=imagem python testes/testar.py interno pagina iframe
MODO=texto python testes/testar.py juris fixo shadow
```

## Créditos

Usa a biblioteca [pdf-lib](https://github.com/Hopding/pdf-lib) (licença MIT) para montar os PDFs. Veja `THIRD_PARTY_NOTICES.md`.
