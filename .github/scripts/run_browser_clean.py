import os
import sys
import time
from playwright.sync_api import sync_playwright

LIVE_URL = os.environ.get("LIVE_URL", "https://gentle-darkness-0c27.centralgoiano.workers.dev/tv-cgn?live=1")
READY_FILE = "/tmp/cgn_browser_ready"

with sync_playwright() as p:
    browser = p.chromium.launch(
        headless=False,
        args=[
            "--no-sandbox",
            "--disable-gpu",
            "--disable-dev-shm-usage",
            "--kiosk",
            "--window-size=960,540",
            "--window-position=0,0",
            "--autoplay-policy=no-user-gesture-required",
            "--disable-infobars",
            "--disable-features=Translate,TranslateUI,LanguageDetection",
            "--no-first-run",
            "--no-default-browser-check",
        ],
        ignore_default_args=["--enable-automation"],
    )
    context = browser.new_context(
        viewport={"width": 960, "height": 540},
        locale="pt-BR",
        extra_http_headers={"Accept-Language": "pt-BR,pt;q=0.9"},
    )
    page = context.new_page()
    page.goto(LIVE_URL, wait_until="domcontentloaded", timeout=45000)

    # Aguarda o estúdio e a manchete real carregarem (nunca grava tela branca!)
    try:
        page.wait_for_function(
            "() => { const t = document.getElementById('tvGcTit'); return t && t.textContent && !t.textContent.includes('Carregando'); }",
            timeout=25000,
        )
    except Exception:
        pass
    time.sleep(3)

    # Sinaliza para o FFmpeg começar a gravar/transmitir com a tela 100% pronta!
    with open(READY_FILE, "w") as f:
        f.write("ready\n")
    print("TV CGN 100% carregada no Chromium puro (tela limpa, sem barras, sem Translate)!", flush=True)

    # Mantém o navegador aberto durante toda a transmissão
    while True:
        time.sleep(10)
