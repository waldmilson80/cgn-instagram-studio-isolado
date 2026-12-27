import json
import os
import sys
import urllib.request

BASE = "https://gentle-darkness-0c27.centralgoiano.workers.dev"
HDR_JSON = {"Content-Type": "application/json", "User-Agent": "CGN-Cloud-Live/2.0"}


def post_json(payload, timeout=45):
    req = urllib.request.Request(
        BASE + "/",
        data=json.dumps(payload).encode("utf-8"),
        headers=HDR_JSON,
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def cmd_fetch_cfg():
    # Atualiza o feed da TV CGN para garantir as notícias mais recentes do dia atual (nunca cache de ontem!)
    try:
        urllib.request.urlopen(urllib.request.Request(BASE + "/tv-cgn/feed?refresh=1", headers={"User-Agent": "CGN-Cloud-Live/2.0"}), timeout=20).read()
        print("Feed da TV CGN atualizado para o dia atual.", flush=True)
    except Exception as e:
        print("Aviso refresh feed:", e, flush=True)

    cfg = post_json({"action": "tv_cgn_live_config_get", "incluirChaves": True}, timeout=25)
    live_url = cfg.get("liveUrlLimpa") or (BASE + "/tv-cgn?live=1")
    dests = []
    nomes = []
    for plat in ("youtube", "youtube2", "facebook", "instagram"):
        p = cfg.get(plat) or {}
        if p.get("ativo") and p.get("key"):
            rtmp = p["rtmp"].rstrip("/") + "/" + p["key"].lstrip("/")
            print(f"::add-mask::{p['key']}", flush=True)
            print(f"::add-mask::{rtmp}", flush=True)
            dests.append(f"[f=flv:onfail=ignore]{rtmp}")
            nomes.append(plat.upper())

    gh_out = os.environ.get("GITHUB_OUTPUT")
    if gh_out:
        with open(gh_out, "a", encoding="utf-8") as out:
            out.write(f"live_url={live_url}\n")
            out.write(f"ativo={'true' if dests else 'false'}\n")
            out.write(f"plataformas={','.join(nomes)}\n")

    with open("/tmp/cgn_tee_targets.txt", "w", encoding="utf-8") as f:
        f.write("|".join(dests))

    print("Plataformas ativas:", ", ".join(nomes) if nomes else "NENHUMA", flush=True)


def cmd_announce_live():
    res = post_json({"action": "anunciar_live_tv_cgn"}, timeout=60)
    print("Anúncio Live (Instagram + WhatsApp):", json.dumps(res, ensure_ascii=False), flush=True)


def cmd_upload_and_publish_reel():
    mp4_path = "/tmp/tv_cgn_live_reel.mp4"
    if not os.path.exists(mp4_path) or os.path.getsize(mp4_path) < 10000:
        print("Reels MP4 ausente ou vazio:", mp4_path, flush=True)
        return
    with open(mp4_path, "rb") as f:
        data = f.read()
    print(f"Subindo Reels da Live ({len(data)} bytes) para o Worker...", flush=True)
    req_up = urllib.request.Request(
        BASE + "/upload-live-reel",
        data=data,
        headers={"Content-Type": "video/mp4", "User-Agent": "CGN-Cloud-Live/2.0"},
    )
    with urllib.request.urlopen(req_up, timeout=90) as r:
        up = json.loads(r.read().decode("utf-8"))
    print("Upload Reels:", json.dumps(up, ensure_ascii=False), flush=True)
    if up.get("sucesso") and up.get("videoUrl"):
        pub = post_json({"action": "publicar_reel_live_cgn", "videoUrl": up["videoUrl"]}, timeout=180)
        print("Publicação Reels Live no Instagram:", json.dumps(pub, ensure_ascii=False), flush=True)


def cmd_prepare_yt_broadcasts():
    res = post_json({"action": "yt_preparar_live_diaria"}, timeout=45)
    print("Preparação oficial YouTube API (enableAutoStart + bind + título do dia):", json.dumps(res, ensure_ascii=False), flush=True)


def cmd_update_yt_titles():
    res = post_json({"action": "yt_atualizar_titulo_live"}, timeout=45)
    print("Atualização de Títulos Diários YouTube:", json.dumps(res, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "cfg":
        cmd_fetch_cfg()
    elif cmd == "announce":
        cmd_announce_live()
    elif cmd == "reel":
        cmd_upload_and_publish_reel()
    elif cmd == "prepare":
        cmd_prepare_yt_broadcasts()
    elif cmd == "title":
        cmd_update_yt_titles()
    else:
        print("Uso: cgn_live_helper.py [cfg|announce|reel|prepare|title]")
        sys.exit(1)
