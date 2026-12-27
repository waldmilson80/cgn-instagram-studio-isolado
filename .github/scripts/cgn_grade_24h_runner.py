import json
import os
import subprocess
import sys
import time
import urllib.request

WORKER_URL = "https://gentle-darkness-0c27.centralgoiano.workers.dev/"


def post_worker(payload, timeout=25):
    req = urllib.request.Request(
        WORKER_URL,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "User-Agent": "CGN-Grade24h/1.0"},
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
        return [it for it in itens if it.get("url")]
    videos = [it for it in itens if it.get("tipo") != "intervalo" and it.get("url")]
    intervalos = [it for it in itens if it.get("tipo") == "intervalo" and it.get("url")]
    if not intervalos:
        return videos
    if not videos:
        return intervalos
    seq = []
    for idx, vid in enumerate(videos):
        seq.append(vid)
        seq.append(intervalos[idx % len(intervalos)])
    return seq


def baixar_e_normalizar(seq, pasta="/tmp/cgn_grade_clips"):
    os.makedirs(pasta, exist_ok=True)
    arquivos = []
    cache_vid = {}
    for idx, item in enumerate(seq):
        url = item["url"]
        vid_key = item.get("videoId") or f"clip_{idx}"
        if vid_key in cache_vid and os.path.exists(cache_vid[vid_key]):
            arquivos.append(cache_vid[vid_key])
            continue
        raw_tpl = os.path.join(pasta, f"raw_{vid_key}.%(ext)s")
        norm_mp4 = os.path.join(pasta, f"norm_{vid_key}.mp4")
        print(f"[{idx+1}/{len(seq)}] Baixando ({item.get('tipo','video')}): {url}", flush=True)
        cmd_dl = [
            "yt-dlp",
            "--no-playlist",
            "-f", "bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/best[height<=720][ext=mp4]/best[height<=720]/best",
            "--merge-output-format", "mp4",
            "-o", raw_tpl,
            url,
        ]
        r_dl = subprocess.run(cmd_dl, capture_output=True, text=True)
        raw_found = None
        for fn in os.listdir(pasta):
            if fn.startswith(f"raw_{vid_key}."):
                raw_found = os.path.join(pasta, fn)
                break
        if r_dl.returncode != 0 or not raw_found:
            print(f"AVISO: Falha ao baixar {url}: {r_dl.stderr[-200:]}", flush=True)
            continue

        # Normaliza todos os vídeos e intervalos para exatamente 1280x720 30fps H.264 + AAC 44100Hz
        # (garante troca suave e ZERO travamento no YouTube entre vídeo e intervalo!)
        cmd_ff = [
            "ffmpeg", "-y", "-hide_banner", "-loglevel", "warning",
            "-i", raw_found,
            "-vf", "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,fps=30,format=yuv420p",
            "-c:v", "libx264", "-preset", "veryfast", "-b:v", "2200k", "-maxrate", "2500k", "-bufsize", "5000k", "-g", "60",
            "-c:a", "aac", "-b:a", "128k", "-ar", "44100", "-ac", "2",
            norm_mp4,
        ]
        r_ff = subprocess.run(cmd_ff, capture_output=True, text=True)
        try:
            os.remove(raw_found)
        except Exception:
            pass
        if r_ff.returncode == 0 and os.path.exists(norm_mp4) and os.path.getsize(norm_mp4) > 50000:
            cache_vid[vid_key] = norm_mp4
            arquivos.append(norm_mp4)
        else:
            print(f"AVISO: Falha ao normalizar {url}: {r_ff.stderr[-200:]}", flush=True)
    return arquivos


def main():
    dur_min = int(os.environ.get("DUR_MIN", "310") or "310")
    cfg_resp = post_worker({"action": "tv_grade_24h_get"})
    cfg = cfg_resp.get("config") or {}
    if not cfg.get("ativo") or cfg.get("pararSolicitado"):
        print("Grade TV 24h está DESATIVADA no CGN Studio App. Encerrando sem transmitir.", flush=True)
        return 0

    itens = cfg.get("itens") or []
    seq = montar_sequencia(itens, bool(cfg.get("intercalarIntervalo")))
    if not seq:
        atualizar_status("erro", "Nenhum vídeo do YouTube cadastrado na Grade 24h.")
        print("Nenhum vídeo cadastrado na Grade 24h.", flush=True)
        return 0

    atualizar_status("preparando", f"Baixando {len(seq)} item(ns) da Grade TV 24h...")
    arquivos = baixar_e_normalizar(seq)
    if not arquivos:
        atualizar_status("erro", "Não foi possível baixar os links do YouTube informados.")
        print("ERRO: nenhum vídeo baixado com sucesso.", flush=True)
        return 1

    # Busca chaves RTMP salvas no CGN Studio App (mesma fonte da TV CGN!)
    live_cfg_resp = post_worker({"action": "obter_config_live_tv"})
    lcfg = live_cfg_resp.get("config") or {}
    targets = []
    canais_nomes = []
    if cfg.get("canalCgn") and lcfg.get("ytCgnKey"):
        targets.append(f"[f=flv:onfail=ignore]rtmp://a.rtmp.youtube.com/live2/{lcfg['ytCgnKey'].strip()}")
        canais_nomes.append("@centralgoiano")
    if cfg.get("canalAlves") and lcfg.get("ytAlvesKey"):
        targets.append(f"[f=flv:onfail=ignore]rtmp://a.rtmp.youtube.com/live2/{lcfg['ytAlvesKey'].strip()}")
        canais_nomes.append("@alvesbuenoo")

    if not targets:
        atualizar_status("erro", "Nenhuma chave RTMP ativa para os canais selecionados.")
        print("ERRO: Nenhuma chave RTMP configurada.", flush=True)
        return 1

    # Arma transmissão oficial via YouTube Data API v3 (enableAutoStart=true) sem precisar abrir YouTube Studio!
    try:
        prep = post_worker({"action": "yt_preparar_live_diaria", "tituloCustom": cfg.get("tituloLive") or ""})
        print("YT_PREPARE:", json.dumps(prep, ensure_ascii=False)[:300], flush=True)
    except Exception as e:
        print("AVISO yt_preparar_live_diaria:", e, flush=True)

    concat_path = "/tmp/cgn_grade_playlist.txt"
    with open(concat_path, "w", encoding="utf-8") as f:
        for arq in arquivos:
            f.write(f"file '{arq}'\n")

    tee_str = "|".join(targets)
    loop_args = ["-stream_loop", "-1"] if cfg.get("loop24h", True) else []
    cmd_stream = [
        "ffmpeg", "-hide_banner", "-loglevel", "warning",
        "-re",
        *loop_args,
        "-f", "concat", "-safe", "0", "-i", concat_path,
        "-c", "copy",
        "-f", "tee", "-map", "0:v", "-map", "0:a",
        tee_str,
    ]

    atualizar_status("ao_vivo", f"AO VIVO ({', '.join(canais_nomes)}) • {len(arquivos)} bloco(s) em loop!")
    print(f"Iniciando transmissão 24h para {', '.join(canais_nomes)} por até {dur_min} min...", flush=True)

    proc = subprocess.Popen(cmd_stream)
    inicio = time.time()
    limite_sec = dur_min * 60

    try:
        while proc.poll() is None:
            if (time.time() - inicio) >= limite_sec:
                print("Tempo do turno atingido. Encerrando este turno para revezamento 24h.", flush=True)
                proc.terminate()
                break
            time.sleep(45)
            # Checa se o usuário clicou em Parar Transmissão no CGN Studio App
            try:
                chk = post_worker({"action": "tv_grade_24h_get"}, timeout=10).get("config") or {}
                if not chk.get("ativo") or chk.get("pararSolicitado"):
                    print("Parada solicitada pelo CGN Studio App! Encerrando transmissão.", flush=True)
                    proc.terminate()
                    atualizar_status("parado", "Transmissão encerrada pelo usuário no CGN Studio App.")
                    break
            except Exception:
                pass
    finally:
        try:
            proc.wait(timeout=15)
        except Exception:
            proc.kill()

    return 0


if __name__ == "__main__":
    sys.exit(main())
