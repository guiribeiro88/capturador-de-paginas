import asyncio, os, shutil, sys, subprocess, glob, tempfile
from playwright.async_api import async_playwright

# Testes de ponta a ponta da extensão, com Playwright e Chrome.
# Uso:
#   python -m http.server 8765 -d testes/paginas      (em outro terminal)
#   MODO=texto python testes/testar.py interno juris
# Casos: veja o dicionário "casos" no fim do arquivo.
EXT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', 'extensao'))
CHROME = os.environ.get('CHROME', '/usr/bin/google-chrome')
TMP = tempfile.gettempdir()

async def rodar(nome, url, area_hover, iframe=False, folha='a4'):
    perfil = os.path.join(TMP, f'perfil-{nome}'); saida = os.path.join(TMP, f'saida-{nome}')
    shutil.rmtree(perfil, ignore_errors=True); shutil.rmtree(saida, ignore_errors=True); os.makedirs(saida)
    async with async_playwright() as p:
        ctx = await p.chromium.launch_persistent_context(
            perfil, executable_path=CHROME, headless=False,
            accept_downloads=True, downloads_path=saida, viewport={'width': 1280, 'height': 800},
            args=['--headless=new', f'--disable-extensions-except={EXT}', f'--load-extension={EXT}', '--no-sandbox'])
        sw = ctx.service_workers[0] if ctx.service_workers else await ctx.wait_for_event('serviceworker')
        ext_id = sw.url.split('/')[2]
        viewer = await ctx.new_page()
        await viewer.goto(url)
        alvo = viewer.frames[1] if iframe else viewer.main_frame
        await viewer.wait_for_timeout(500)
        alvo = viewer.frames[-1] if iframe else viewer.main_frame
        info = await sw.evaluate("""async () => { const [t] = await chrome.tabs.query({url:'http://localhost:8765/*'}); return [t.id, t.windowId]; }""")
        painel = await ctx.new_page()
        painel.on('pageerror', lambda e: print('PAINEL ERRO:', e))
        await painel.goto(f'chrome-extension://{ext_id}/painel.html?tab={info[0]}&win={info[1]}')
        await painel.wait_for_timeout(400)
        await painel.click('#pickNext'); await painel.wait_for_timeout(400)
        await viewer.bring_to_front()
        await alvo.hover('.x9f2 svg'); await alvo.click('.x9f2 svg')
        await painel.wait_for_timeout(400)
        if area_hover:
            await painel.click('#pickArea'); await painel.wait_for_timeout(400)
            await viewer.bring_to_front()
            await alvo.hover(area_hover)
            await viewer.keyboard.press('ArrowUp'); await viewer.keyboard.press('Enter')
            await painel.wait_for_timeout(400)
        await painel.evaluate("document.getElementById('ajustes').open = true")
        await painel.select_option('#folha', folha); await painel.select_option('#modo', os.environ.get('MODO','imagem')); await painel.wait_for_timeout(100)
        if os.environ.get('MODO')=='texto':
            await painel.select_option('#formatoTexto', os.environ.get('FMT','json')); await painel.select_option('#unidade', os.environ.get('UNI','pagina'))
            print('visiveis:', await painel.evaluate("[...document.querySelectorAll('label')].filter(l=>!l.hidden).map(l=>l.firstChild.textContent.trim())"))
        await painel.fill('#espera', '300')
        downloads = []
        painel.on('download', lambda d: downloads.append(d)); viewer.on('download', lambda d: downloads.append(d))
        await painel.click('#iniciar')
        for _ in range(240):
            await painel.wait_for_timeout(500)
            if not await painel.is_disabled('#iniciar'): break
        await painel.wait_for_timeout(1500)
        print(f'===== {nome}\n' + await painel.text_content('#log'))
        for d in downloads:
            dest = os.path.join(saida, d.suggested_filename); await d.save_as(dest); print('arquivo', dest)
            if not dest.endswith('.pdf'): continue
            n = subprocess.run(['pdfinfo', dest], capture_output=True, text=True).stdout
            print([l for l in n.splitlines() if l.startswith(('Pages', 'Page size'))])
            subprocess.run(['pdftoppm', '-r', '110', '-png', dest, os.path.join(saida, 'f')])
            textos = []
            for f in sorted(glob.glob(os.path.join(saida, 'f*.png'))):
                t = subprocess.run(['tesseract', f, '-', '-l', 'eng'], capture_output=True, text=True).stdout
                linhas = [l for l in t.splitlines() if 'linha' in l or 'FIM' in l or 'PAGINA' in l.upper()]
                textos.append((os.path.basename(f), linhas[:1] + linhas[-1:]))
            for t in textos: print(t)
        await ctx.close()

casos = {
    'interno': ('http://localhost:8765/v2.html?m=int', '#pg-doc h2', False),
    'semarea': ('http://localhost:8765/v2.html?m=int', None, False),
    'pagina': ('http://localhost:8765/v2.html?m=page', '#pg-doc h2', False),
    'formato': ('http://localhost:8765/v4.html', '#pg-doc h3', False),
    'juris': ('http://localhost:8765/v5.html', '#pg-doc p:nth-of-type(2)', False),
    'fixo': ('http://localhost:8765/v6.html?m=fixo', None, False),
    'shadow': ('http://localhost:8765/v6.html?m=shadow', None, False),
    'idmuda': ('http://localhost:8765/v6.html?m=id', '#vis h2', False),
    'semnum': ('http://localhost:8765/v7.html', None, False),
    'iframe': ('http://localhost:8765/v3.html', '#pg-doc h2', True),
}
for n in sys.argv[1:]:
    asyncio.run(rodar(n, *casos[n]))
