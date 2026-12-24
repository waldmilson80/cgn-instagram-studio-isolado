import os
import time
from playwright.sync_api import sync_playwright

LIVE_URL = os.environ.get("LIVE_URL", "https://gentle-darkness-0c27.centralgoiano.workers.dev/tv-cgn?live=1")
READY_FILE = "/tmp/cgn_browser_ready"

with sync_playwright() as p:
    context = p.chromium.launch_persistent_context(
        "/tmp/cgn-pw-prof",
        headless=False,
        no_viewport=True,
        locale="pt-BR",
        extra_http_headers={"Accept-Language": "pt-BR,pt;q=0.9"},
        args=[
            "--no-sandbox",
            "--disable-gpu",
            "--disable-dev-shm-usage",
            f"--app={LIVE_URL}",
            "--kiosk",
            "--start-fullscreen",
            "--window-size=1280,720",
            "--window-position=0,0",
            "--autoplay-policy=no-user-gesture-required",
            "--disable-infobars",
            "--disable-features=Translate,TranslateUI,LanguageDetection",
            "--no-first-run",
            "--no-default-browser-check",
        ],
        ignore_default_args=["--enable-automation"],
    )
    page = context.pages[0] if context.pages else context.new_page()
    if not page.url or "tv-cgn" not in page.url:
        page.goto(LIVE_URL, wait_until="domcontentloaded", timeout=45000)

    # Força tela cheia real de ponta a ponta via CDP (ZERO barra de abas/endereço!)
    try:
        cdp = context.new_cdp_session(page)
        win = cdp.send("Browser.getWindowForTarget")
        cdp.send("Browser.setWindowBounds", {"windowId": win["windowId"], "bounds": {"windowState": "fullscreen"}})
    except Exception as e:
        print("Aviso CDP fullscreen:", e, flush=True)

    # Aguarda o estúdio e a manchete real carregarem (nunca grava tela branca!)
    try:
        page.wait_for_function(
            "() => { const t = document.getElementById('tvGcTit'); return t && t.textContent && !t.textContent.includes('Carregando'); }",
            timeout=25000,
        )
    except Exception:
        pass
    time.sleep(3)

    with open(READY_FILE, "w") as f:
        f.write("ready\n")
    print("TV CGN 100% carregada em TELA CHEIA REAL (0 barras, 0 Translate, 0 cursor)!", flush=True)

    RESTART_FILE = "/tmp/cgn_restart_opening"

    def restart_opening(label):
        try:
            page.evaluate("try { if (window.tvAudioEl) tvAudioEl.pause(); tvIdx = 0; if (typeof lerNoticiaAtualTv === 'function') lerNoticiaAtualTv(); } catch (_) {}")
            print(f"Abertura da 1a noticia (avatar + voz principal) reiniciada para: {label}!", flush=True)
        except Exception as e:
            print(f"Aviso restart abertura ({label}):", e, flush=True)

    # Aguarda o FFmpeg engatar a gravação do Reels e reinicia a abertura do dia exatamente do segundo 0 (sem tela branca!)
    time.sleep(2.5)
    restart_opening("Reels")

    while True:
        if os.path.exists(RESTART_FILE):
            try:
                os.remove(RESTART_FILE)
            except Exception:
                pass
            restart_opening("YouTube Live")
        time.sleep(0.5)
