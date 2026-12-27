import json
import os
import subprocess
import sys
import time
import urllib.request
from http.server import HTTPServer, BaseHTTPRequestHandler
import threading

WORKER_URL = "https://gentle-darkness-0c27.centralgoiano.workers.dev/"


def post_worker(payload, timeout=25):
    req = urllib.request.Request(
        WORKER_URL,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "User-Agent": "CGN-Programacao24h/2.0"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def atualizar_status(status_txt, log_txt):
    try:
        post_worker({
            "action": "tv_grade_24h_save",
            "statusExecucao": status_txt,
            "ultimoLog": log_txt,
        }, timeout=12)
    except Exception:
        pass


def montar_sequencia(itens, intercalar):
    if not intercalar:
        return [it for it in itens if it.get("videoId")]
    videos = [it for it in itens if it.get("tipo") != "intervalo" and it.get("videoId")]
    intervalos = [it for it in itens if it.get("tipo") == "intervalo" and it.get("videoId")]
    if not intervalos:
        return videos
    if not videos:
        return intervalos
    seq = []
    for idx, vid in enumerate(videos):
        seq.append(vid)
        seq.append(intervalos[idx % len(intervalos)])
    return seq


def gerar_html_player_tv(seq, loop24h=True):
    seq_json = json.dumps(seq, ensure_ascii=False)
    return f"""<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8" />
<title>Programação CGN 24h</title>
<style>
  html, body {{
    margin: 0; padding: 0; width: 1280px; height: 720px;
    background: #000; overflow: hidden; cursor: none !important;
    font-family: Arial, sans-serif;
  }}
  #playerWrap {{
    position: fixed; inset: 0; width: 1280px; height: 720px; background: #000;
  }}
  #ytPlayer {{
    width: 1280px; height: 720px; border: 0; display: block;
  }}
  #badgeAoVivo {{
    position: fixed; top: 18px; left: 22px; z-index: 99;
    display: flex; align-items: center; gap: 8px;
    background: rgba(15, 23, 42, 0.78); color: #fff;
    padding: 6px 14px; border-radius: 999px;
    border: 1px solid rgba(255,255,255,0.22);
    font-size: 14px; font-weight: 900; letter-spacing: 0.4px;
    pointer-events: none;
  }}
  .dot-live {{
    width: 10px; height: 10px; border-radius: 50%; background: #ef4444;
    box-shadow: 0 0 10px #ef4444;
  }}
</style>
</head>
<body>
<div id="playerWrap"><div id="ytPlayer"></div></div>
<div id="badgeAoVivo"><span class="dot-live"></span><span id="lblNoAr">PROGRAMAÇÃO CGN • AO VIVO</span></div>
<script src="https://www.youtube.com/iframe_api"></script>
<script>
  const SEQ = {seq_json};
  const LOOP_24H = {"true" if loop24h else "false"};
  let idx = 0;
  let player = null;
  let lastStateTime = Date.now();
  let curState = -1;

  function atualizarBadge(it) {{
    const el = document.getElementById("lblNoAr");
    if (!el || !it) return;
    el.textContent = it.tipo === "intervalo"
      ? "INTERVALO COMERCIAL • PROGRAMAÇÃO CGN"
      : "PROGRAMAÇÃO CGN • AO VIVO 24H";
  }}

  function tocarIndice(novoIdx) {{
    if (!SEQ.length || !player) return;
    if (novoIdx >= SEQ.length) {{
      if (!LOOP_24H) return;
      novoIdx = 0;
    }}
    idx = novoIdx;
    const it = SEQ[idx];
    atualizarBadge(it);
    lastStateTime = Date.now();
    try {{
      player.loadVideoById({{ videoId: it.videoId, startSeconds: 0, suggestedQuality: "hd720" }});
      player.unMute();
      player.setVolume(100);
      player.playVideo();
    }} catch (e) {{}}
  }}

  function onYouTubeIframeAPIReady() {{
    const primeiro = SEQ[0];
    atualizarBadge(primeiro);
    player = new YT.Player("ytPlayer", {{
      width: "1280",
      height: "720",
      videoId: primeiro.videoId,
      playerVars: {{
        autoplay: 1,
        controls: 0,
        disablekb: 1,
        fs: 0,
        iv_load_policy: 3,
        modestbranding: 1,
        playsinline: 1,
        rel: 0,
        showinfo: 0,
        cc_load_policy: 0
      }},
      events: {{
        onReady: function(ev) {{
          try {{
            ev.target.unMute();
            ev.target.setVolume(100);
            ev.target.playVideo();
          }} catch (e) {{}}
          window.__CGN_PLAYER_READY = true;
        }},
        onStateChange: function(ev) {{
          curState = ev.data;
          lastStateTime = Date.now();
          if (ev.data === YT.PlayerState.ENDED) {{
            tocarIndice(idx + 1);
          }} else if (ev.data === YT.PlayerState.PAUSED) {{
            setTimeout(() => {{ try {{ ev.target.playVideo(); }} catch(e) {{}} }}, 1500);
          }}
        }},
        onError: function() {{
          setTimeout(() => tocarIndice(idx + 1), 1500);
        }}
      }}
    }});
  }}

  // Watchdog: se algum vídeo travar em buffering/unstarted por > 20s, pula automaticamente pro próximo
  setInterval(() => {{
    if (!player) return;
    if (curState !== 1 && (Date.now() - lastStateTime) > 22000) {{
      tocarIndice(idx + 1);
    }}
  }}, 5000);
</script>
</body>
</html>"""


def iniciar_servidor_local(html_str, port=8765):
    body_bytes = html_str.encode("utf-8")

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body_bytes)))
            self.end_headers()
            self.wfile.write(body_bytes)

        def log_message(self, format, *args):
            pass

    srv = HTTPServer(("127.0.0.1", port), Handler)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv


def rodar_navegador_playwright(url_local):
    from playwright.sync_api import sync_playwright
    with sync_playwright() as p:
        browser = p.chromium.launch(
            headless=False,
            args=[
                "--kiosk",
                "--start-fullscreen",
                "--window-position=0,0",
                "--window-size=1280,720",
                "--autoplay-policy=no-user-gesture-required",
                "--no-sandbox",
                "--disable-infobars",
                "--disable-notifications",
                "--disable-translate",
                "--lang=pt-BR",
            ],
        )
        ctx = browser.new_context(viewport={"width": 1280, "height": 720}, locale="pt-BR")
        page = ctx.new_page()
        page.goto(url_local, wait_until="domcontentloaded", timeout=30000)
        # Dá um clique central para garantir desbloqueio de áudio no Chromium
        for _ in range(10):
            try:
                ready = page.evaluate("Boolean(window.__CGN_PLAYER_READY)")
                if ready:
                    break
            except Exception:
                pass
            time.sleep(1)
        try:
            page.mouse.click(640, 360)
        except Exception:
            pass
        open("/tmp/cgn_prog_ready", "w").write("ok")
        while not os.path.exists("/tmp/cgn_prog_stop"):
            time.sleep(2)
        try:
            browser.close()
        except Exception:
            pass


def main():
    dur_min = int(os.environ.get("DUR_MIN", "305") or "305")
    cfg = (post_worker({"action": "tv_grade_24h_get"}).get("config")) or {}
    if not cfg.get("ativo") or cfg.get("pararSolicitado"):
        print("Programação CGN 24h está DESATIVADA no app. Encerrando.", flush=True)
        return 0

    seq = montar_sequencia(cfg.get("itens") or [], bool(cfg.get("intercalarIntervalo")))
    if not seq:
        atualizar_status("erro", "Nenhum vídeo do YouTube cadastrado na Programação CGN.")
        return 0

    # Busca chaves RTMP oficiais salvas no CGN Studio App (mesma fonte da TV CGN!)
    lcfg = post_worker({"action": "tv_cgn_live_config_get", "incluirChaves": True})
    targets = []
    canais_nomes = []
    yt1 = lcfg.get("youtube") or {}
    yt2 = lcfg.get("youtube2") or {}
    if cfg.get("canalCgn") and yt1.get("key"):
        rtmp1 = (yt1.get("rtmp") or "rtmp://a.rtmp.youtube.com/live2").rstrip("/") + "/" + yt1["key"].lstrip("/")
        print(f"::add-mask::{yt1['key']}", flush=True)
        print(f"::add-mask::{rtmp1}", flush=True)
        targets.append(f"[f=flv:onfail=ignore]{rtmp1}")
        canais_nomes.append("@centralgoiano")
    if cfg.get("canalAlves") and yt2.get("key"):
        rtmp2 = (yt2.get("rtmp") or "rtmp://a.rtmp.youtube.com/live2").rstrip("/") + "/" + yt2["key"].lstrip("/")
        print(f"::add-mask::{yt2['key']}", flush=True)
        print(f"::add-mask::{rtmp2}", flush=True)
        targets.append(f"[f=flv:onfail=ignore]{rtmp2}")
        canais_nomes.append("@alvesbuenoo")

    if not targets:
        atualizar_status("erro", "Nenhuma chave RTMP ativa para os canais selecionados.")
        return 1

    # 1) Sobe player HTML local com YouTube IFrame API (Vídeo -> Intervalo -> Vídeo -> Loop 24h!)
    html = gerar_html_player_tv(seq, bool(cfg.get("loop24h", True)))
    iniciar_servidor_local(html, 8765)

    # 2) Inicia áudio virtual (PulseAudio) + tela virtual limpa (Xvfb + Openbox)
    subprocess.run("pulseaudio --start --exit-idle-time=-1 || true", shell=True)
    subprocess.run("pactl load-module module-null-sink sink_name=cgn_sink sink_properties=device.description=CGN_Prog_Audio || true", shell=True)
    subprocess.run("pactl set-default-sink cgn_sink || true", shell=True)
    subprocess.Popen(["Xvfb", ":99", "-screen", "0", "1280x720x24", "-ac", "-nocursor", "+extension", "GLX", "+render", "-noreset"])
    time.sleep(2)
    os.environ["DISPLAY"] = ":99"
    os.environ["PULSE_SINK"] = "cgn_sink"
    subprocess.Popen(["openbox"])
    time.sleep(1)

    for ftmp in ("/tmp/cgn_prog_ready", "/tmp/cgn_prog_stop"):
        try:
            os.remove(ftmp)
        except Exception:
            pass

    # 3) Abre Chromium limpo em tela cheia reproduzindo a grade oficial do YouTube
    t_br = threading.Thread(target=rodar_navegador_playwright, args=("http://127.0.0.1:8765/",), daemon=True)
    t_br.start()
    for _ in range(30):
        if os.path.exists("/tmp/cgn_prog_ready"):
            break
        time.sleep(1)
    time.sleep(3)

    # 4) Arma salas oficiais ao vivo via YouTube Data API v3 nos 2 canais (enableAutoStart=true!)
    try:
        prep = post_worker({"action": "yt_preparar_live_diaria", "tituloCustom": cfg.get("tituloLive") or ""})
        print("YT_PREPARE:", json.dumps(prep, ensure_ascii=False)[:350], flush=True)
    except Exception as e:
        print("AVISO yt_preparar_live_diaria:", e, flush=True)
    time.sleep(4)

    # 5) Inicia transmissão HD 1280x720 30fps via FFmpeg para ambos os canais simultaneamente!
    tee_str = "|".join(targets)
    cmd_ff = [
        "ffmpeg", "-hide_banner", "-loglevel", "warning",
        "-thread_queue_size", "1024", "-f", "x11grab", "-draw_mouse", "0", "-video_size", "1280x720", "-framerate", "30", "-i", ":99.0",
        "-thread_queue_size", "1024", "-f", "pulse", "-i", "cgn_sink.monitor",
        "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency",
        "-b:v", "2400k", "-maxrate", "2600k", "-bufsize", "5200k", "-pix_fmt", "yuv420p", "-g", "60",
        "-c:a", "aac", "-b:a", "128k", "-ar", "44100", "-ac", "2",
        "-f", "tee", "-map", "0:v", "-map", "1:a",
        tee_str,
    ]

    atualizar_status("ao_vivo", f"AO VIVO ({', '.join(canais_nomes)}) • {len(seq)} blocos (Vídeos + Intervalo) em loop 24h!")
    print(f"TRANSMITINDO PROGRAMAÇÃO CGN AO VIVO para {', '.join(canais_nomes)} por até {dur_min} min...", flush=True)

    proc = subprocess.Popen(cmd_ff)
    inicio = time.time()
    limite_sec = dur_min * 60

    try:
        while proc.poll() is None:
            if (time.time() - inicio) >= limite_sec:
                print("Turno de 5h concluído — aguardando próximo ciclo automático 24h.", flush=True)
                proc.terminate()
                break
            time.sleep(45)
            try:
                chk = (post_worker({"action": "tv_grade_24h_get"}, timeout=10).get("config")) or {}
                if not chk.get("ativo") or chk.get("pararSolicitado"):
                    print("Parada solicitada pelo CGN Studio App!", flush=True)
                    proc.terminate()
                    atualizar_status("parado", "Programação CGN encerrada pelo usuário no app.")
                    break
            except Exception:
                pass
    finally:
        open("/tmp/cgn_prog_stop", "w").write("1")
        try:
            proc.wait(timeout=15)
        except Exception:
            proc.kill()

    return 0


if __name__ == "__main__":
    sys.exit(main())
