const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const puppeteer = require('puppeteer-core');
const chromium = require('@sparticuz/chromium');
const ffmpegPath = require('ffmpeg-static');
const { gerarTrilhaJornalisticaWav } = require('./cgn-music-engine');
const fetch = (...args) => import('node-fetch').then(({ default: fetch }) => fetch(...args));

const WIDTH = 720;
const HEIGHT = 1280;
const FPS = 15;
const TV_CGN_ORIGIN = 'https://gentle-darkness-0c27.centralgoiano.workers.dev';
const TV_CGN_CAMADAS = {
  corpo: TV_CGN_ORIGIN + '/img/tv-cgn-corpo-limpo.png',
  cabeca: TV_CGN_ORIGIN + '/img/tv-cgn-cabeca.png',
  bocaMeio: TV_CGN_ORIGIN + '/img/tv-cgn-boca-meio.png',
  bocaFalando: TV_CGN_ORIGIN + '/img/tv-cgn-boca-falando.png',
  olhos: TV_CGN_ORIGIN + '/img/tv-cgn-olhos-piscando.png'
};

const motionJobs = new Map();

function limparJobsAntigos() {
  const agora = Date.now();
  for (const [id, job] of motionJobs.entries()) {
    if (agora - (job.createdAt || 0) > 60 * 60 * 1000) {
      if (job.mp4Path && fs.existsSync(job.mp4Path)) {
        try { fs.unlinkSync(job.mp4Path); } catch (_) {}
      }
      motionJobs.delete(id);
    }
  }
}

async function baixarImagemDataUri(url) {
  if (!url || typeof url !== 'string' || !/^https?:\/\//i.test(url.trim())) return '';
  try {
    const resp = await fetch(url.trim(), {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'image/*,*/*'
      },
      redirect: 'follow',
      timeout: 12000
    });
    if (!resp.ok) return '';
    const ct = (resp.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
    if (!ct.startsWith('image/')) return '';
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length < 500 || buf.length > 8 * 1024 * 1024) return '';
    return `data:${ct};base64,${buf.toString('base64')}`;
  } catch (_) {
    return '';
  }
}

function medirDuracaoAudioSec(audioPath) {
  return new Promise((resolve) => {
    const proc = spawn(ffmpegPath, ['-i', audioPath, '-f', 'null', '-']);
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.on('close', () => {
      const m = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      if (m) {
        const sec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
        if (Number.isFinite(sec) && sec > 1) return resolve(sec);
      }
      resolve(22);
    });
    proc.on('error', () => resolve(22));
  });
}

function extrairPalavrasDeAlignment(alignment, textoFallback, duracaoSec) {
  // ElevenLabs /with-timestamps format: { characters: [], character_start_times_seconds: [], character_end_times_seconds: [] }
  if (
    alignment &&
    Array.isArray(alignment.characters) &&
    Array.isArray(alignment.character_start_times_seconds) &&
    Array.isArray(alignment.character_end_times_seconds) &&
    alignment.characters.length > 0
  ) {
    const chars = alignment.characters;
    const starts = alignment.character_start_times_seconds;
    const ends = alignment.character_end_times_seconds;
    const words = [];
    let cur = '';
    let wStart = null;
    let wEnd = null;
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      if (/\s/.test(ch)) {
        if (cur.trim()) {
          words.push({ text: cur.trim(), start: wStart ?? 0, end: wEnd ?? (wStart ?? 0) + 0.25 });
        }
        cur = '';
        wStart = null;
        wEnd = null;
      } else {
        if (wStart === null) wStart = Number(starts[i] || 0);
        wEnd = Number(ends[i] || wStart + 0.1);
        cur += ch;
      }
    }
    if (cur.trim()) {
      words.push({ text: cur.trim(), start: wStart ?? 0, end: wEnd ?? (wStart ?? 0) + 0.25 });
    }
    if (words.length > 0) return words;
  }

  // Proportional fallback
  const tokens = String(textoFallback || '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  if (!tokens.length) return [];
  const totalChars = tokens.reduce((acc, t) => acc + Math.max(2, t.length), 0);
  const words = [];
  let cursor = 0.15;
  const usable = Math.max(2, duracaoSec - 0.5);
  for (const tk of tokens) {
    const wDur = (Math.max(2, tk.length) / totalChars) * usable;
    words.push({ text: tk, start: cursor, end: cursor + wDur });
    cursor += wDur;
  }
  return words;
}

function montarCenasComTempos(cenasRaw, duracaoSec, payload) {
  const lista = Array.isArray(cenasRaw) && cenasRaw.length >= 2 ? cenasRaw : [
    {
      tipo: 'gancho',
      rotulo: payload.editoria || 'PLANTÃO CGN',
      titulo: payload.titulo || 'Notícia em destaque',
      palavraChave: (payload.titulo || 'URGENTE').split(/\s+/).slice(0, 3).join(' '),
      apoio: payload.subtitulo || '',
      fala: payload.roteiro || payload.titulo || ''
    }
  ];

  const pesos = lista.map((c) => Math.max(15, String(c.fala || c.titulo || '').length));
  const somaPesos = pesos.reduce((a, b) => a + b, 0) || 1;
  let cursor = 0;
  return lista.map((c, idx) => {
    const dur = idx === lista.length - 1
      ? Math.max(2.2, duracaoSec - cursor)
      : Math.max(2.0, (pesos[idx] / somaPesos) * duracaoSec);
    const start = cursor;
    const end = idx === lista.length - 1 ? duracaoSec : Math.min(duracaoSec, cursor + dur);
    cursor = end;
    return {
      idx,
      total: lista.length,
      start,
      end,
      tipo: String(c.tipo || (idx === 0 ? 'gancho' : idx === lista.length - 1 ? 'fecho' : 'fato')),
      rotulo: String(c.rotulo || payload.editoria || 'CENTRAL GOIANO').toUpperCase().slice(0, 34),
      titulo: String(c.titulo || payload.titulo || '').slice(0, 110),
      palavraChave: String(c.palavraChave || '').toUpperCase().slice(0, 36),
      apoio: String(c.apoio || '').slice(0, 130),
      numero: String(c.numero || '').slice(0, 24),
      numeroLabel: String(c.numeroLabel || '').slice(0, 48),
      carimbo: String(c.carimbo || (idx === lista.length - 1 ? 'PLANTÃO CGN' : '')).toUpperCase().slice(0, 24),
      barras: Array.isArray(c.barras) ? c.barras.slice(0, 3) : [],
      campos: Array.isArray(c.campos) ? c.campos.slice(0, 3) : [],
      fonte: String(c.fonte || payload.fonte || 'Central Goiano').slice(0, 50)
    };
  });
}

function construirHtmlRenderer(config) {
  const safeJson = JSON.stringify(config).replace(/<\/script/gi, '<\\/script');
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8" />
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=Anton&family=Caveat:wght@700&family=Courier+Prime:wght@700&family=Inter:wght@600;700;800;900&family=Playfair+Display:wght@700;800;900&display=swap" rel="stylesheet" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${WIDTH}px;
    height: ${HEIGHT}px;
    overflow: hidden;
    background: #111;
    font-family: 'Inter', -apple-system, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  #stage {
    position: relative;
    width: ${WIDTH}px;
    height: ${HEIGHT}px;
    overflow: hidden;
  }
  .layer { position: absolute; inset: 0; }
  /* Film grain overlay */
  .grain {
    position: absolute; inset: 0; pointer-events: none; z-index: 90;
    opacity: 0.06;
    background-image: radial-gradient(rgba(0,0,0,0.6) 1px, transparent 0);
    background-size: 4px 4px;
  }
  .vignette {
    position: absolute; inset: 0; pointer-events: none; z-index: 80;
    background: radial-gradient(ellipse at center, transparent 52%, rgba(0,0,0,0.42) 100%);
  }
  /* Top CGN Brand Header */
  .brand-bar {
    position: absolute; top: 44px; left: 42px; right: 42px; z-index: 70;
    display: flex; align-items: center; justify-content: space-between;
  }
  .brand-pill {
    display: inline-flex; align-items: center; gap: 10px;
    padding: 8px 16px; border-radius: 6px;
    font-family: 'Inter', sans-serif; font-weight: 900; font-size: 18px;
    letter-spacing: 0.08em; text-transform: uppercase;
    box-shadow: 0 6px 18px rgba(0,0,0,0.22);
  }
  .brand-dot {
    width: 10px; height: 10px; border-radius: 50%; background: #ef4444;
    box-shadow: 0 0 10px #ef4444;
  }
  .scene-counter {
    font-family: 'Courier Prime', monospace; font-weight: 700; font-size: 20px;
    padding: 6px 14px; border-radius: 6px;
    letter-spacing: 0.06em;
  }
  /* Progress bar */
  .progress-wrap {
    position: absolute; top: 0; left: 0; right: 0; height: 7px; z-index: 95;
    background: rgba(255,255,255,0.14);
  }
  .progress-fill { height: 100%; width: 0%; background: #dc2626; }

  /* Synchronized Captions (safe zone y ~ 980-1140) */
  .caption-zone {
    position: absolute; left: 44px; right: 44px; bottom: 138px; z-index: 85;
    display: flex; justify-content: center; align-items: center;
    min-height: 92px; text-align: center;
  }
  .caption-box {
    display: inline-flex; flex-wrap: wrap; justify-content: center; gap: 8px 10px;
    padding: 12px 22px; border-radius: 14px;
    max-width: 632px;
    box-shadow: 0 10px 28px rgba(0,0,0,0.34);
  }
  .cap-word {
    font-family: 'Inter', sans-serif; font-weight: 900; font-size: 30px;
    line-height: 1.18; letter-spacing: -0.01em;
    padding: 2px 6px; border-radius: 7px;
    transition: none;
  }
  /* Footer source bar */
  .source-bar {
    position: absolute; left: 42px; right: 42px; bottom: 56px; z-index: 85;
    display: flex; justify-content: center; align-items: center; gap: 18px;
    font-family: 'Courier Prime', monospace; font-size: 17px; font-weight: 700;
    text-align: center; opacity: 0.9;
  }

  /* Torn paper clip-path */
  .torn-paper {
    clip-path: polygon(
      0% 4%, 4% 1%, 9% 5%, 15% 1%, 22% 4%, 28% 0%, 35% 4%, 42% 1%, 49% 5%, 56% 1%, 63% 4%, 70% 0%, 77% 4%, 84% 1%, 91% 5%, 96% 1%, 100% 4%,
      100% 96%, 95% 99%, 89% 95%, 82% 99%, 75% 96%, 68% 100%, 61% 96%, 54% 99%, 47% 95%, 40% 99%, 33% 96%, 26% 100%, 19% 96%, 12% 99%, 6% 95%, 0% 98%
    );
  }

  /* Tape piece */
  .tape {
    position: absolute; width: 126px; height: 34px;
    background: rgba(242, 231, 185, 0.76);
    box-shadow: 0 2px 6px rgba(0,0,0,0.16);
    z-index: 25;
  }
</style>
</head>
<body>
<div id="stage">
  <div class="progress-wrap"><div class="progress-fill" id="progressFill"></div></div>
  <div id="bgLayer" class="layer"></div>
  <div id="heroLayer" class="layer"></div>
  <div id="svgLayer" class="layer" style="z-index:55;pointer-events:none"></div>
  <div id="textLayer" class="layer" style="z-index:60;pointer-events:none"></div>

  <div class="brand-bar" id="brandBar">
    <div class="brand-pill" id="brandPill"><span class="brand-dot" id="brandDot"></span><span id="brandText">CENTRAL GOIANO</span></div>
    <div class="scene-counter" id="sceneCounter">01 / 04</div>
  </div>

  <div class="caption-zone">
    <div class="caption-box" id="captionBox"></div>
  </div>

  <div class="source-bar" id="sourceBar">
    <span id="sourceLeft">CENTRAL GOIANO</span>
    <span id="sourceRight">@CENTRALGOIANO</span>
  </div>

  <div class="vignette" id="vignette"></div>
  <div class="grain"></div>
</div>

<script>
const CFG = ${safeJson};
const WIDTH = ${WIDTH};
const HEIGHT = ${HEIGHT};
const FPS = ${FPS};

const THEMES = {
  'jornal-anotado': {
    bg: '#8C7A68', paper: '#F3EBDC', ink: '#181818', accent: '#1D4ED8', accentText: '#FFFFFF',
    badgeBg: '#181818', badgeText: '#F3EBDC', capBg: 'rgba(20, 20, 20, 0.88)', capText: '#F8FAFC',
    capActiveBg: '#1D4ED8', capActiveText: '#FFFFFF', sourceColor: '#F3EBDC', photoFilter: 'sepia(0.28) contrast(1.08) brightness(0.95)',
    dark: false
  },
  'arquivo-escuro': {
    bg: '#16171B', paper: '#23252C', ink: '#F4EDE0', accent: '#E11D48', accentText: '#FFFFFF',
    badgeBg: '#E11D48', badgeText: '#FFFFFF', capBg: 'rgba(10, 10, 14, 0.90)', capText: '#F1F5F9',
    capActiveBg: '#E11D48', capActiveText: '#FFFFFF', sourceColor: '#CBD5E1', photoFilter: 'contrast(1.18) brightness(0.84) saturate(0.75)',
    dark: true
  },
  'dossie': {
    bg: '#DFD5C0', paper: '#FAF5E8', ink: '#1A1714', accent: '#B91C1C', accentText: '#FFFFFF',
    badgeBg: '#B91C1C', badgeText: '#FFFFFF', capBg: 'rgba(24, 20, 16, 0.90)', capText: '#FAF5E8',
    capActiveBg: '#DC2626', capActiveText: '#FFFFFF', sourceColor: '#292524', photoFilter: 'sepia(0.18) contrast(1.06)',
    dark: false
  },
  'em-numeros': {
    bg: '#EFECE3', paper: '#FFFFFF', ink: '#141414', accent: '#DC2626', accentText: '#FFFFFF',
    badgeBg: '#141414', badgeText: '#FFFFFF', capBg: 'rgba(18, 18, 18, 0.90)', capText: '#FFFFFF',
    capActiveBg: '#DC2626', capActiveText: '#FFFFFF', sourceColor: '#334155', photoFilter: 'grayscale(0.2) contrast(1.08)',
    dark: false
  },
  'caderno': {
    bg: '#F7F3E6', paper: '#FFFDF7', ink: '#1E293B', accent: '#DC2626', accentText: '#FFFFFF',
    badgeBg: '#DC2626', badgeText: '#FFFFFF', capBg: 'rgba(15, 23, 42, 0.92)', capText: '#F8FAFC',
    capActiveBg: '#FACC15', capActiveText: '#111827', sourceColor: '#334155', photoFilter: 'contrast(1.06)',
    dark: false
  },
  'editorial': {
    bg: '#F2EFE7', paper: '#FFFFFF', ink: '#151515', accent: '#DC2626', accentText: '#FFFFFF',
    badgeBg: '#DC2626', badgeText: '#FFFFFF', capBg: 'rgba(17, 17, 17, 0.90)', capText: '#FFFFFF',
    capActiveBg: '#DC2626', capActiveText: '#FFFFFF', sourceColor: '#334155', photoFilter: 'contrast(1.05) saturate(1.08)',
    dark: false
  },
  // ==================== 8 ESTILOS CRIATIVOS (CRIADOR PRO) ====================
  'apresentador-2d': {
    bg: '#0F172A', paper: '#1E293B', ink: '#F8FAFC', accent: '#38BDF8', accentText: '#0B1120',
    badgeBg: '#0284C7', badgeText: '#FFFFFF', capBg: 'rgba(15, 23, 42, 0.92)', capText: '#F8FAFC',
    capActiveBg: '#38BDF8', capActiveText: '#0B1120', sourceColor: '#94A3B8', photoFilter: 'contrast(1.06)',
    dark: true, criativo: true
  },
  'antes-depois': {
    bg: '#18181B', paper: '#27272A', ink: '#FAFAFA', accent: '#F97316', accentText: '#FFFFFF',
    badgeBg: '#F97316', badgeText: '#FFFFFF', capBg: 'rgba(12, 12, 14, 0.92)', capText: '#FFFFFF',
    capActiveBg: '#F97316', capActiveText: '#FFFFFF', sourceColor: '#D4D4D8', photoFilter: 'contrast(1.08)',
    dark: true, criativo: true
  },
  'cinematico-escuro': {
    bg: '#090707', paper: '#171210', ink: '#FBF1E6', accent: '#F59E0B', accentText: '#140C05',
    badgeBg: '#B45309', badgeText: '#FFFBEB', capBg: 'rgba(9, 7, 7, 0.88)', capText: '#FBF1E6',
    capActiveBg: '#F59E0B', capActiveText: '#140C05', sourceColor: '#D6C7B2', photoFilter: 'contrast(1.18) brightness(0.76) sepia(0.18)',
    dark: true, criativo: true
  },
  'comercial-vitrine': {
    bg: '#2A0A14', paper: '#FFF7ED', ink: '#FFF7ED', accent: '#FBBF24', accentText: '#2A0A14',
    badgeBg: '#FBBF24', badgeText: '#2A0A14', capBg: 'rgba(30, 6, 14, 0.92)', capText: '#FFF7ED',
    capActiveBg: '#FBBF24', capActiveText: '#2A0A14', sourceColor: '#FDE68A', photoFilter: 'contrast(1.08) saturate(1.12)',
    dark: true, criativo: true
  },
  'lista-placar': {
    bg: '#1B0F33', paper: '#29174B', ink: '#FFF6EC', accent: '#FF5B3A', accentText: '#FFFFFF',
    badgeBg: '#FF5B3A', badgeText: '#FFFFFF', capBg: 'rgba(18, 9, 36, 0.92)', capText: '#FFF6EC',
    capActiveBg: '#FFD23F', capActiveText: '#1B0F33', sourceColor: '#E9D5FF', photoFilter: 'contrast(1.08)',
    dark: true, criativo: true
  },
  'lousa-desenho': {
    bg: '#143D36', paper: '#1B4D44', ink: '#F5F1E4', accent: '#FFD966', accentText: '#143D36',
    badgeBg: '#FFD966', badgeText: '#143D36', capBg: 'rgba(10, 34, 30, 0.92)', capText: '#F5F1E4',
    capActiveBg: '#FFD966', capActiveText: '#143D36', sourceColor: '#D1FAE5', photoFilter: 'grayscale(0.3) contrast(1.12)',
    dark: true, criativo: true
  },
  'poster-manifesto': {
    bg: '#F3EAD6', paper: '#181818', ink: '#181818', accent: '#E11D48', accentText: '#FFFFFF',
    badgeBg: '#181818', badgeText: '#F3EAD6', capBg: 'rgba(20, 20, 20, 0.92)', capText: '#F3EAD6',
    capActiveBg: '#E11D48', capActiveText: '#FFFFFF', sourceColor: '#181818', photoFilter: 'grayscale(1) contrast(1.25)',
    dark: false, criativo: true
  },
  'retro-vhs': {
    bg: '#090916', paper: '#13132B', ink: '#E2E8F0', accent: '#22D3EE', accentText: '#090916',
    badgeBg: '#EC4899', badgeText: '#FFFFFF', capBg: 'rgba(8, 8, 22, 0.92)', capText: '#E2E8F0',
    capActiveBg: '#22D3EE', capActiveText: '#090916', sourceColor: '#67E8F9', photoFilter: 'contrast(1.18) saturate(1.28)',
    dark: true, criativo: true
  },
  'apresentador-cgn': {
    bg: '#090D16', paper: '#111827', ink: '#F8FAFC', accent: '#DC2626', accentText: '#FFFFFF',
    badgeBg: '#DC2626', badgeText: '#FFFFFF', capBg: 'rgba(9, 13, 22, 0.92)', capText: '#F8FAFC',
    capActiveBg: '#DC2626', capActiveText: '#FFFFFF', sourceColor: '#CBD5E1', photoFilter: 'contrast(1.06)',
    dark: true
  },
  'recorte-jornal': {
    bg: '#C8BFA9', paper: '#FAF6EC', ink: '#141414', accent: '#DC2626', accentText: '#FFFFFF',
    badgeBg: '#141414', badgeText: '#FAF6EC', capBg: 'rgba(18, 18, 18, 0.92)', capText: '#FAF6EC',
    capActiveBg: '#FDE047', capActiveText: '#111111', sourceColor: '#1E293B', photoFilter: 'sepia(0.18) contrast(1.1)',
    dark: false
  },
  'esporte-placar': {
    bg: '#022C22', paper: '#064E3B', ink: '#F8FAFC', accent: '#FACC15', accentText: '#052E16',
    badgeBg: '#16A34A', badgeText: '#FFFFFF', capBg: 'rgba(2, 20, 14, 0.92)', capText: '#F8FAFC',
    capActiveBg: '#FACC15', capActiveText: '#052E16', sourceColor: '#BBF7D0', photoFilter: 'contrast(1.08) saturate(1.12)',
    dark: true
  },
  'plantao-urgente': {
    bg: '#120406', paper: '#1C090C', ink: '#FFFFFF', accent: '#EF4444', accentText: '#FFFFFF',
    badgeBg: '#DC2626', badgeText: '#FFFFFF', capBg: 'rgba(20, 4, 6, 0.94)', capText: '#FFFFFF',
    capActiveBg: '#EF4444', capActiveText: '#FFFFFF', sourceColor: '#FECACA', photoFilter: 'contrast(1.1)',
    dark: true
  },
  'dialogo-dupla': {
    bg: '#0F172A', paper: '#1E1B4B', ink: '#F8FAFC', accent: '#A855F7', accentText: '#FFFFFF',
    badgeBg: '#7C3AED', badgeText: '#FFFFFF', capBg: 'rgba(15, 12, 36, 0.92)', capText: '#F8FAFC',
    capActiveBg: '#A855F7', capActiveText: '#FFFFFF', sourceColor: '#DDD6FE', photoFilter: 'contrast(1.06)',
    dark: true, criativo: true
  },
  'chat-conversa': {
    bg: '#0B141A', paper: '#202C33', ink: '#E9EDEF', accent: '#25D366', accentText: '#0B141A',
    badgeBg: '#00A884', badgeText: '#FFFFFF', capBg: 'rgba(11, 20, 26, 0.94)', capText: '#E9EDEF',
    capActiveBg: '#25D366', capActiveText: '#0B141A', sourceColor: '#8696A0', photoFilter: 'contrast(1.05)',
    dark: true, criativo: true
  },
  'quiz-palco': {
    bg: '#09071A', paper: '#2E1065', ink: '#FAF5FF', accent: '#22C55E', accentText: '#052E16',
    badgeBg: '#7C3AED', badgeText: '#FFFFFF', capBg: 'rgba(12, 8, 30, 0.94)', capText: '#FAF5FF',
    capActiveBg: '#22C55E', capActiveText: '#052E16', sourceColor: '#DDD6FE', photoFilter: 'contrast(1.08)',
    dark: true, criativo: true
  },
  // 10 NOVOS ESTILOS LEVES ARTESANAIS DA GALERIA
  'telejornal': {
    bg: '#0A192F', paper: '#0F2544', ink: '#FFFFFF', accent: '#DC2626', accentText: '#FFFFFF',
    badgeBg: '#DC2626', badgeText: '#FFFFFF', capBg: 'rgba(10, 25, 47, 0.94)', capText: '#FFFFFF',
    capActiveBg: '#DC2626', capActiveText: '#FFFFFF', sourceColor: '#93C5FD', photoFilter: 'contrast(1.06)',
    dark: true
  },
  'cinejornal-20': {
    bg: '#1A1612', paper: '#241F1A', ink: '#EFE5D1', accent: '#C8A96E', accentText: '#1A1612',
    badgeBg: '#C8A96E', badgeText: '#1A1612', capBg: 'rgba(20, 16, 12, 0.94)', capText: '#EFE5D1',
    capActiveBg: '#C8A96E', capActiveText: '#1A1612', sourceColor: '#D6C5A5', photoFilter: 'grayscale(1) sepia(0.35) contrast(1.25)',
    dark: true
  },
  'noticia-legendada': {
    bg: '#09090B', paper: '#18181B', ink: '#FFFFFF', accent: '#FACC15', accentText: '#111111',
    badgeBg: '#DC2626', badgeText: '#FFFFFF', capBg: 'rgba(0, 0, 0, 0.86)', capText: '#FFFFFF',
    capActiveBg: '#FACC15', capActiveText: '#111111', sourceColor: '#E4E4E7', photoFilter: 'contrast(1.08)',
    dark: true
  },
  'quadro-branco': {
    bg: '#FAFAFA', paper: '#FFFFFF', ink: '#18181B', accent: '#2563EB', accentText: '#FFFFFF',
    badgeBg: '#DC2626', badgeText: '#FFFFFF', capBg: 'rgba(24, 24, 27, 0.92)', capText: '#FFFFFF',
    capActiveBg: '#2563EB', capActiveText: '#FFFFFF', sourceColor: '#3F3F46', photoFilter: 'contrast(1.05)',
    dark: false, criativo: true
  },
  'app-notas': {
    bg: '#12101A', paper: '#1C1929', ink: '#F3F0FF', accent: '#8B5CF6', accentText: '#FFFFFF',
    badgeBg: '#7C3AED', badgeText: '#FFFFFF', capBg: 'rgba(18, 16, 26, 0.94)', capText: '#F3F0FF',
    capActiveBg: '#A78BFA', capActiveText: '#12101A', sourceColor: '#C4B5FD', photoFilter: 'contrast(1.06)',
    dark: true, criativo: true
  },
  'janelinhas-pixel': {
    bg: '#F4EDE0', paper: '#FFFDF8', ink: '#18181B', accent: '#2563EB', accentText: '#FFFFFF',
    badgeBg: '#18181B', badgeText: '#F4EDE0', capBg: 'rgba(24, 24, 27, 0.94)', capText: '#FFFDF8',
    capActiveBg: '#38BDF8', capActiveText: '#18181B', sourceColor: '#27272A', photoFilter: 'contrast(1.12)',
    dark: false, criativo: true
  },
  'gibi-pop': {
    bg: '#FEF08A', paper: '#FFFFFF', ink: '#111111', accent: '#EF4444', accentText: '#FFFFFF',
    badgeBg: '#EF4444', badgeText: '#FFFFFF', capBg: 'rgba(17, 17, 17, 0.95)', capText: '#FFFFFF',
    capActiveBg: '#FACC15', capActiveText: '#111111', sourceColor: '#111111', photoFilter: 'contrast(1.22) saturate(1.25)',
    dark: false, criativo: true
  },
  'trilha-pontilhada': {
    bg: '#F8F7F4', paper: '#FFFFFF', ink: '#1E293B', accent: '#6366F1', accentText: '#FFFFFF',
    badgeBg: '#4F46E5', badgeText: '#FFFFFF', capBg: 'rgba(15, 23, 42, 0.92)', capText: '#FFFFFF',
    capActiveBg: '#818CF8', capActiveText: '#FFFFFF', sourceColor: '#475569', photoFilter: 'contrast(1.05)',
    dark: false, criativo: true
  },
  'celular-painel': {
    bg: '#062019', paper: '#0A2E24', ink: '#ECFDF5', accent: '#10B981', accentText: '#022C22',
    badgeBg: '#10B981', badgeText: '#022C22', capBg: 'rgba(4, 24, 18, 0.94)', capText: '#ECFDF5',
    capActiveBg: '#34D399', capActiveText: '#022C22', sourceColor: '#6EE7B7', photoFilter: 'contrast(1.08)',
    dark: true, criativo: true
  },
  'brutalista-mono': {
    bg: '#FFFFFF', paper: '#FFFFFF', ink: '#000000', accent: '#000000', accentText: '#FFFFFF',
    badgeBg: '#000000', badgeText: '#FFFFFF', capBg: '#000000', capText: '#FFFFFF',
    capActiveBg: '#FFFFFF', capActiveText: '#000000', sourceColor: '#000000', photoFilter: 'grayscale(1) contrast(1.35)',
    dark: false, criativo: true
  },
  // 5 ESTILOS FAVORITOS PEDIDOS PELO PRINT DA GALERIA
  'apagao-amarelo': {
    bg: '#050507', paper: '#111116', ink: '#FFFFFF', accent: '#FACC15', accentText: '#050507',
    badgeBg: '#FACC15', badgeText: '#050507', capBg: 'rgba(5,5,7,0.94)', capText: '#FFFFFF',
    capActiveBg: '#FACC15', capActiveText: '#050507', sourceColor: '#FDE047', photoFilter: 'contrast(1.15)',
    dark: true, criativo: true
  },
  'caderno-raios': {
    bg: '#0A1929', paper: '#13263A', ink: '#FFFBEB', accent: '#FBBF24', accentText: '#0A1929',
    badgeBg: '#FBBF24', badgeText: '#0A1929', capBg: 'rgba(10,25,41,0.94)', capText: '#FFFBEB',
    capActiveBg: '#FBBF24', capActiveText: '#0A1929', sourceColor: '#FDE68A', photoFilter: 'contrast(1.08)',
    dark: true, criativo: true
  },
  'pao-editorial': {
    bg: '#EFE4D2', paper: '#F9F3E9', ink: '#2B1B12', accent: '#B45309', accentText: '#FFFFFF',
    badgeBg: '#2B1B12', badgeText: '#EFE4D2', capBg: 'rgba(43,27,18,0.92)', capText: '#FFF7ED',
    capActiveBg: '#D97706', capActiveText: '#FFFFFF', sourceColor: '#573A28', photoFilter: 'sepia(0.15) contrast(1.05)',
    dark: false, criativo: true
  },
  'micro-progresso': {
    bg: '#EAECEF', paper: '#FFFFFF', ink: '#111827', accent: '#2563EB', accentText: '#FFFFFF',
    badgeBg: '#2563EB', badgeText: '#FFFFFF', capBg: 'rgba(17,24,39,0.92)', capText: '#FFFFFF',
    capActiveBg: '#3B82F6', capActiveText: '#FFFFFF', sourceColor: '#4B5563', photoFilter: 'contrast(1.04)',
    dark: false, criativo: true
  },
  'acumulo-frase': {
    bg: '#EDF0F5', paper: '#FFFFFF', ink: '#0F172A', accent: '#2563EB', accentText: '#FFFFFF',
    badgeBg: '#0F172A', badgeText: '#FFFFFF', capBg: 'rgba(15,23,42,0.92)', capText: '#FFFFFF',
    capActiveBg: '#2563EB', capActiveText: '#FFFFFF', sourceColor: '#334155', photoFilter: 'contrast(1.05)',
    dark: false, criativo: true
  },
  // +10 ESTILOS LEVES DOS PRINTS DA GALERIA
  'grafico-linha': {
    bg: '#FAFAFA', paper: '#FFFFFF', ink: '#111111', accent: '#111111', accentText: '#FFFFFF',
    badgeBg: '#111111', badgeText: '#FFFFFF', capBg: 'rgba(17,17,17,0.92)', capText: '#FFFFFF',
    capActiveBg: '#2563EB', capActiveText: '#FFFFFF', sourceColor: '#374151', photoFilter: 'contrast(1.05)',
    dark: false, criativo: true
  },
  'impacto-vermelho': {
    bg: '#08080A', paper: '#111114', ink: '#FFFFFF', accent: '#EF4444', accentText: '#FFFFFF',
    badgeBg: '#EF4444', badgeText: '#FFFFFF', capBg: 'rgba(8,8,10,0.94)', capText: '#FFFFFF',
    capActiveBg: '#EF4444', capActiveText: '#FFFFFF', sourceColor: '#A1A1AA', photoFilter: 'contrast(1.15)',
    dark: true, criativo: true
  },
  'gancho-neon': {
    bg: '#070809', paper: '#111317', ink: '#FFFFFF', accent: '#C6FF00', accentText: '#070809',
    badgeBg: '#C6FF00', badgeText: '#070809', capBg: 'rgba(7,8,9,0.94)', capText: '#FFFFFF',
    capActiveBg: '#C6FF00', capActiveText: '#070809', sourceColor: '#D9F99D', photoFilter: 'contrast(1.15)',
    dark: true, criativo: true
  },
  'desfoque-laranja': {
    bg: '#E83B1A', paper: '#C82D10', ink: '#FFFFFF', accent: '#FDE047', accentText: '#7C1D09',
    badgeBg: '#7C1D09', badgeText: '#FDE047', capBg: 'rgba(124,29,9,0.92)', capText: '#FFFFFF',
    capActiveBg: '#FDE047', capActiveText: '#7C1D09', sourceColor: '#FED7AA', photoFilter: 'contrast(1.08)',
    dark: true, criativo: true
  },
  'fundo-vivo-roxo': {
    bg: '#1A103D', paper: '#261856', ink: '#FFFFFF', accent: '#F43F5E', accentText: '#FFFFFF',
    badgeBg: '#F43F5E', badgeText: '#FFFFFF', capBg: 'rgba(20,12,48,0.94)', capText: '#FFFFFF',
    capActiveBg: '#F43F5E', capActiveText: '#FFFFFF', sourceColor: '#E9D5FF', photoFilter: 'contrast(1.08)',
    dark: true, criativo: true
  },
  'variedades-pop': {
    bg: '#EC4899', paper: '#FFFDF5', ink: '#111111', accent: '#FACC15', accentText: '#111111',
    badgeBg: '#111111', badgeText: '#FACC15', capBg: 'rgba(17,17,17,0.94)', capText: '#FFFFFF',
    capActiveBg: '#FACC15', capActiveText: '#111111', sourceColor: '#111111', photoFilter: 'contrast(1.15) saturate(1.2)',
    dark: false, criativo: true
  },
  'combo-oferta': {
    bg: '#F05A1A', paper: '#18181B', ink: '#FFFFFF', accent: '#18181B', accentText: '#FFFFFF',
    badgeBg: '#18181B', badgeText: '#FFFFFF', capBg: 'rgba(24,24,27,0.94)', capText: '#FFFFFF',
    capActiveBg: '#FACC15', capActiveText: '#18181B', sourceColor: '#FFF7ED', photoFilter: 'contrast(1.1)',
    dark: true, criativo: true
  },
  'visor-camera': {
    bg: '#D84A1B', paper: '#B63A12', ink: '#111111', accent: '#F8FAFC', accentText: '#111111',
    badgeBg: '#111111', badgeText: '#FFFFFF', capBg: 'rgba(17,17,17,0.92)', capText: '#FFFFFF',
    capActiveBg: '#FACC15', capActiveText: '#111111', sourceColor: '#FFF7ED', photoFilter: 'contrast(1.1)',
    dark: true, criativo: true
  },
  'esferografica': {
    bg: '#F5F2E8', paper: '#FFFDF7', ink: '#1E3A8A', accent: '#1E40AF', accentText: '#FFFFFF',
    badgeBg: '#1E3A8A', badgeText: '#FFFDF7', capBg: 'rgba(30,58,138,0.94)', capText: '#FFFFFF',
    capActiveBg: '#93C5FD', capActiveText: '#1E3A8A', sourceColor: '#1E3A8A', photoFilter: 'contrast(1.06)',
    dark: false, criativo: true
  },
  'mapa-rota': {
    bg: '#E8EEF5', paper: '#FFFFFF', ink: '#0F172A', accent: '#2563EB', accentText: '#FFFFFF',
    badgeBg: '#2563EB', badgeText: '#FFFFFF', capBg: 'rgba(15,23,42,0.92)', capText: '#FFFFFF',
    capActiveBg: '#3B82F6', capActiveText: '#FFFFFF', sourceColor: '#334155', photoFilter: 'contrast(1.05)',
    dark: false, criativo: true
  },
  'colagem-investigativa': {
    bg: '#E6DFD3', paper: '#FAF6EE', ink: '#1A1612', accent: '#DC2626', accentText: '#FFFFFF',
    badgeBg: '#FACC15', badgeText: '#111111', capBg: 'rgba(17,17,17,0.94)', capText: '#FACC15',
    capActiveBg: '#DC2626', capActiveText: '#FFFFFF', sourceColor: '#3F3A34', photoFilter: 'grayscale(0.55) contrast(1.15)',
    dark: false, criativo: true
  },
  'tabela-periodica': {
    bg: '#EFF4F8', paper: '#FFFFFF', ink: '#0F172A', accent: '#EF4444', accentText: '#FFFFFF',
    badgeBg: '#0F172A', badgeText: '#FFFFFF', capBg: 'rgba(15,23,42,0.92)', capText: '#FFFFFF',
    capActiveBg: '#EF4444', capActiveText: '#FFFFFF', sourceColor: '#475569', photoFilter: 'contrast(1.05)',
    dark: false, criativo: true
  },
  'fio-estacoes': {
    bg: '#081021', paper: '#FFFDF7', ink: '#FFFFFF', accent: '#F97316', accentText: '#FFFFFF',
    badgeBg: '#F97316', badgeText: '#FFFFFF', capBg: 'rgba(8,16,33,0.92)', capText: '#FFFFFF',
    capActiveBg: '#F97316', capActiveText: '#FFFFFF', sourceColor: '#94A3B8', photoFilter: 'contrast(1.08)',
    dark: true, criativo: true
  },
  'mergulho-roxo': {
    bg: '#2A1878', paper: '#3A229E', ink: '#FFFFFF', accent: '#B8FF2E', accentText: '#1A1040',
    badgeBg: '#B8FF2E', badgeText: '#1A1040', capBg: 'rgba(20,10,60,0.92)', capText: '#FFFFFF',
    capActiveBg: '#B8FF2E', capActiveText: '#1A1040', sourceColor: '#C4B5FD', photoFilter: 'contrast(1.08)',
    dark: true, criativo: true
  },
  'esteira-maquina': {
    bg: '#07110B', paper: '#0E1F15', ink: '#E2FCE9', accent: '#A3E635', accentText: '#07110B',
    badgeBg: '#EF4444', badgeText: '#FFFFFF', capBg: 'rgba(7,17,11,0.94)', capText: '#A3E635',
    capActiveBg: '#A3E635', capActiveText: '#07110B', sourceColor: '#86EFAC', photoFilter: 'contrast(1.1)',
    dark: true, criativo: true
  },
  'lista-mercado-clique': {
    bg: '#F8FAFC', paper: '#FFFFFF', ink: '#0F172A', accent: '#16A34A', accentText: '#FFFFFF',
    badgeBg: '#16A34A', badgeText: '#FFFFFF', capBg: 'rgba(15,23,42,0.9)', capText: '#FFFFFF',
    capActiveBg: '#16A34A', capActiveText: '#FFFFFF', sourceColor: '#475569', photoFilter: 'contrast(1.04)',
    dark: false, criativo: true
  },
  'imobiliario-aereo': {
    bg: '#0B192C', paper: '#FFFFFF', ink: '#FFFFFF', accent: '#F59E0B', accentText: '#111827',
    badgeBg: '#F59E0B', badgeText: '#111827', capBg: 'rgba(11,25,44,0.9)', capText: '#FFFFFF',
    capActiveBg: '#F59E0B', capActiveText: '#111827', sourceColor: '#CBD5E1', photoFilter: 'saturate(1.12) contrast(1.06)',
    dark: true, criativo: true
  },
  'passo-leve-card': {
    bg: '#E2E4E8', paper: '#2B4BFF', ink: '#111111', accent: '#2B4BFF', accentText: '#FFFFFF',
    badgeBg: '#111111', badgeText: '#FFFFFF', capBg: 'rgba(17,17,17,0.92)', capText: '#FFFFFF',
    capActiveBg: '#2B4BFF', capActiveText: '#FFFFFF', sourceColor: '#374151', photoFilter: 'contrast(1.06)',
    dark: false, criativo: true
  },
  'liquido-gota': {
    bg: '#1E0B2E', paper: '#2E1147', ink: '#FFFFFF', accent: '#F472B6', accentText: '#1E0B2E',
    badgeBg: '#FB923C', badgeText: '#1E0B2E', capBg: 'rgba(30,11,46,0.9)', capText: '#FFFFFF',
    capActiveBg: '#F472B6', capActiveText: '#1E0B2E', sourceColor: '#D8B4FE', photoFilter: 'saturate(1.15)',
    dark: true, criativo: true
  },
  'blocos-montar': {
    bg: '#F4F3EC', paper: '#FFFFFF', ink: '#18181B', accent: '#06B6D4', accentText: '#FFFFFF',
    badgeBg: '#8B5CF6', badgeText: '#FFFFFF', capBg: 'rgba(24,24,27,0.92)', capText: '#FFFFFF',
    capActiveBg: '#06B6D4', capActiveText: '#FFFFFF', sourceColor: '#52525B', photoFilter: 'contrast(1.04)',
    dark: false, criativo: true
  },
  'numero-vivo': {
    bg: '#09090B', paper: '#18181B', ink: '#FFFFFF', accent: '#38BDF8', accentText: '#09090B',
    badgeBg: '#38BDF8', badgeText: '#09090B', capBg: 'rgba(9,9,11,0.92)', capText: '#FFFFFF',
    capActiveBg: '#38BDF8', capActiveText: '#09090B', sourceColor: '#A1A1AA', photoFilter: 'contrast(1.1)',
    dark: true, criativo: true
  },
  'ecossistema-postit': {
    bg: '#E8E6F2', paper: '#FFFFFF', ink: '#1E1B4B', accent: '#FACC15', accentText: '#1E1B4B',
    badgeBg: '#4F46E5', badgeText: '#FFFFFF', capBg: 'rgba(30,27,75,0.92)', capText: '#FFFFFF',
    capActiveBg: '#FACC15', capActiveText: '#1E1B4B', sourceColor: '#4338CA', photoFilter: 'contrast(1.04)',
    dark: false, criativo: true
  },
  'desenho-anos-30': {
    bg: '#E5D8BC', paper: '#F3E9D2', ink: '#231912', accent: '#7C2D12', accentText: '#F3E9D2',
    badgeBg: '#231912', badgeText: '#F3E9D2', capBg: 'rgba(35,25,18,0.94)', capText: '#F3E9D2',
    capActiveBg: '#D97706', capActiveText: '#1A110B', sourceColor: '#574636', photoFilter: 'sepia(0.65) contrast(1.18)',
    dark: false, criativo: true
  },
  'nanquim-pontilhismo': {
    bg: '#F7F3E9', paper: '#FFFDF8', ink: '#111111', accent: '#B91C1C', accentText: '#FFFFFF',
    badgeBg: '#B91C1C', badgeText: '#FFFFFF', capBg: 'rgba(17,17,17,0.92)', capText: '#FFFFFF',
    capActiveBg: '#B91C1C', capActiveText: '#FFFFFF', sourceColor: '#44403C', photoFilter: 'grayscale(1) contrast(1.3)',
    dark: false, criativo: true
  },
  'varrida-cor': {
    bg: '#18181B', paper: '#FFFFFF', ink: '#FFFFFF', accent: '#EC4899', accentText: '#FFFFFF',
    badgeBg: '#EC4899', badgeText: '#FFFFFF', capBg: 'rgba(24,24,27,0.92)', capText: '#FFFFFF',
    capActiveBg: '#EC4899', capActiveText: '#FFFFFF', sourceColor: '#A1A1AA', photoFilter: 'contrast(1.08)',
    dark: true, criativo: true
  },
  'ilha-isometrica': {
    bg: '#DBEAFE', paper: '#FFFFFF', ink: '#1E293B', accent: '#6366F1', accentText: '#FFFFFF',
    badgeBg: '#6366F1', badgeText: '#FFFFFF', capBg: 'rgba(30,41,59,0.92)', capText: '#FFFFFF',
    capActiveBg: '#6366F1', capActiveText: '#FFFFFF', sourceColor: '#475569', photoFilter: 'contrast(1.04)',
    dark: false, criativo: true
  },
  'palco-lancamento': {
    bg: '#03050A', paper: '#0B1120', ink: '#FFFFFF', accent: '#60A5FA', accentText: '#03050A',
    badgeBg: '#3B82F6', badgeText: '#FFFFFF', capBg: 'rgba(3,5,10,0.92)', capText: '#FFFFFF',
    capActiveBg: '#60A5FA', capActiveText: '#03050A', sourceColor: '#93C5FD', photoFilter: 'contrast(1.12)',
    dark: true, criativo: true
  },
  // === +5 ESTILOS DE JORNAL ===
  'jornalismo-visual': {
    bg: '#F7F3EA', paper: '#FFFFFF', ink: '#141414', accent: '#DC2626', accentText: '#FFFFFF',
    badgeBg: '#DC2626', badgeText: '#FFFFFF', capBg: 'rgba(20,20,20,0.92)', capText: '#FFFFFF',
    capActiveBg: '#FACC15', capActiveText: '#141414', sourceColor: '#44403C', photoFilter: 'contrast(1.06)',
    dark: false, criativo: false
  },
  'papel-impressao': {
    bg: '#EAE2D0', paper: '#F5EFE0', ink: '#171512', accent: '#171512', accentText: '#F5EFE0',
    badgeBg: '#171512', badgeText: '#F5EFE0', capBg: 'rgba(23,21,18,0.94)', capText: '#F5EFE0',
    capActiveBg: '#B91C1C', capActiveText: '#FFFFFF', sourceColor: '#44403C', photoFilter: 'grayscale(0.75) contrast(1.2)',
    dark: false, criativo: false
  },
  'documentario-dividido': {
    bg: '#0B0F17', paper: '#111827', ink: '#FFFFFF', accent: '#EAB308', accentText: '#111827',
    badgeBg: '#EAB308', badgeText: '#111827', capBg: 'rgba(11,15,23,0.92)', capText: '#FFFFFF',
    capActiveBg: '#EAB308', capActiveText: '#111827', sourceColor: '#94A3B8', photoFilter: 'contrast(1.12) saturate(0.85)',
    dark: true, criativo: false
  },
  'editorial-claro': {
    bg: '#FFFFFF', paper: '#F8FAFC', ink: '#0F172A', accent: '#E11D48', accentText: '#FFFFFF',
    badgeBg: '#E11D48', badgeText: '#FFFFFF', capBg: 'rgba(15,23,42,0.92)', capText: '#FFFFFF',
    capActiveBg: '#E11D48', capActiveText: '#FFFFFF', sourceColor: '#475569', photoFilter: 'contrast(1.05)',
    dark: false, criativo: false
  },
  'anotacao-visual': {
    bg: '#FAF9F5', paper: '#FFFFFF', ink: '#111827', accent: '#FDE047', accentText: '#111827',
    badgeBg: '#DC2626', badgeText: '#FFFFFF', capBg: 'rgba(17,24,39,0.92)', capText: '#FFFFFF',
    capActiveBg: '#FDE047', capActiveText: '#111827', sourceColor: '#374151', photoFilter: 'contrast(1.06)',
    dark: false, criativo: false
  },
  // === +25 ESTILOS CRIATIVOS ICÔNICOS ===
  'quadro-negro': {
    bg: '#163022', paper: '#1D3B2B', ink: '#F8FAFC', accent: '#FDE047', accentText: '#163022',
    badgeBg: '#FDE047', badgeText: '#163022', capBg: 'rgba(12,26,18,0.92)', capText: '#F8FAFC',
    capActiveBg: '#FDE047', capActiveText: '#163022', sourceColor: '#CBD5E1', photoFilter: 'contrast(1.05)',
    dark: true, criativo: true
  },
  'planta-tecnica': {
    bg: '#0B3D91', paper: '#1049A8', ink: '#FFFFFF', accent: '#38BDF8', accentText: '#082F49',
    badgeBg: '#FFFFFF', badgeText: '#0B3D91', capBg: 'rgba(7,34,82,0.92)', capText: '#FFFFFF',
    capActiveBg: '#38BDF8', capActiveText: '#082F49', sourceColor: '#BAE6FD', photoFilter: 'contrast(1.1)',
    dark: true, criativo: true
  },
  'camera-termica': {
    bg: '#1A0536', paper: '#2D0A4E', ink: '#FFFFFF', accent: '#FACC15', accentText: '#1A0536',
    badgeBg: '#EF4444', badgeText: '#FFFFFF', capBg: 'rgba(20,4,42,0.92)', capText: '#FDE047',
    capActiveBg: '#F97316', capActiveText: '#FFFFFF', sourceColor: '#FDE047', photoFilter: 'hue-rotate(180deg) saturate(2.5) contrast(1.3)',
    dark: true, criativo: true
  },
  'holograma-scifi': {
    bg: '#020B14', paper: '#051A2E', ink: '#67E8F9', accent: '#22D3EE', accentText: '#020B14',
    badgeBg: '#22D3EE', badgeText: '#020B14', capBg: 'rgba(2,11,20,0.92)', capText: '#CFFAFE',
    capActiveBg: '#22D3EE', capActiveText: '#020B14', sourceColor: '#22D3EE', photoFilter: 'contrast(1.15) saturate(1.2)',
    dark: true, criativo: true
  },
  'osciloscopio': {
    bg: '#03140A', paper: '#062413', ink: '#4ADE80', accent: '#22C55E', accentText: '#03140A',
    badgeBg: '#22C55E', badgeText: '#03140A', capBg: 'rgba(3,20,10,0.94)', capText: '#86EFAC',
    capActiveBg: '#4ADE80', capActiveText: '#03140A', sourceColor: '#4ADE80', photoFilter: 'contrast(1.1)',
    dark: true, criativo: true
  },
  'letreiro-neon': {
    bg: '#090612', paper: '#120C24', ink: '#FFFFFF', accent: '#F43F5E', accentText: '#FFFFFF',
    badgeBg: '#06B6D4', badgeText: '#090612', capBg: 'rgba(9,6,18,0.94)', capText: '#FFFFFF',
    capActiveBg: '#F43F5E', capActiveText: '#FFFFFF', sourceColor: '#FDA4AF', photoFilter: 'contrast(1.15)',
    dark: true, criativo: true
  },
  'por-do-sol-80s': {
    bg: '#19082E', paper: '#2A0F4A', ink: '#FFFFFF', accent: '#F472B6', accentText: '#19082E',
    badgeBg: '#FB923C', badgeText: '#19082E', capBg: 'rgba(25,8,46,0.92)', capText: '#FFFFFF',
    capActiveBg: '#F472B6', capActiveText: '#19082E', sourceColor: '#FDE047', photoFilter: 'saturate(1.25)',
    dark: true, criativo: true
  },
  'vidro-aurora': {
    bg: '#0F172A', paper: 'rgba(255,255,255,0.14)', ink: '#FFFFFF', accent: '#34D399', accentText: '#0F172A',
    badgeBg: '#34D399', badgeText: '#0F172A', capBg: 'rgba(15,23,42,0.88)', capText: '#FFFFFF',
    capActiveBg: '#34D399', capActiveText: '#0F172A', sourceColor: '#A7F3D0', photoFilter: 'contrast(1.06)',
    dark: true, criativo: true
  },
  'fliperama-8bit': {
    bg: '#000000', paper: '#111122', ink: '#FFFFFF', accent: '#FACC15', accentText: '#000000',
    badgeBg: '#EF4444', badgeText: '#FFFFFF', capBg: 'rgba(0,0,0,0.95)', capText: '#FACC15',
    capActiveBg: '#22D3EE', capActiveText: '#000000', sourceColor: '#22D3EE', photoFilter: 'contrast(1.2)',
    dark: true, criativo: true
  },
  'rpg-16bit': {
    bg: '#0C1445', paper: '#1E3A8A', ink: '#FFFFFF', accent: '#FDE047', accentText: '#0C1445',
    badgeBg: '#FDE047', badgeText: '#0C1445', capBg: 'rgba(12,20,69,0.94)', capText: '#FFFFFF',
    capActiveBg: '#FDE047', capActiveText: '#0C1445', sourceColor: '#93C5FD', photoFilter: 'contrast(1.1)',
    dark: true, criativo: true
  },
  'raio-x-azul': {
    bg: '#031926', paper: '#072A3E', ink: '#E0F7FA', accent: '#38BDF8', accentText: '#031926',
    badgeBg: '#38BDF8', badgeText: '#031926', capBg: 'rgba(3,25,38,0.92)', capText: '#E0F7FA',
    capActiveBg: '#38BDF8', capActiveText: '#031926', sourceColor: '#7DD3FC', photoFilter: 'invert(0.85) hue-rotate(180deg) contrast(1.2)',
    dark: true, criativo: true
  },
  'radio-antigo': {
    bg: '#2B1B12', paper: '#3E271A', ink: '#FEF3C7', accent: '#F59E0B', accentText: '#2B1B12',
    badgeBg: '#F59E0B', badgeText: '#2B1B12', capBg: 'rgba(43,27,18,0.94)', capText: '#FEF3C7',
    capActiveBg: '#F59E0B', capActiveText: '#2B1B12', sourceColor: '#FCD34D', photoFilter: 'sepia(0.45)',
    dark: true, criativo: true
  },
  'adesivos-cupom': {
    bg: '#FEF3C7', paper: '#FFFFFF', ink: '#18181B', accent: '#EA580C', accentText: '#FFFFFF',
    badgeBg: '#EA580C', badgeText: '#FFFFFF', capBg: 'rgba(24,24,27,0.92)', capText: '#FFFFFF',
    capActiveBg: '#EA580C', capActiveText: '#FFFFFF', sourceColor: '#78350F', photoFilter: 'contrast(1.06)',
    dark: false, criativo: true
  },
  'caderno-laboratorio': {
    bg: '#F0FDF4', paper: '#FFFFFF', ink: '#064E3B', accent: '#059669', accentText: '#FFFFFF',
    badgeBg: '#059669', badgeText: '#FFFFFF', capBg: 'rgba(6,78,59,0.92)', capText: '#FFFFFF',
    capActiveBg: '#10B981', capActiveText: '#FFFFFF', sourceColor: '#047857', photoFilter: 'contrast(1.05)',
    dark: false, criativo: true
  },
  'linha-dourada': {
    bg: '#09090B', paper: '#121215', ink: '#FAF5E8', accent: '#D4AF37', accentText: '#09090B',
    badgeBg: '#D4AF37', badgeText: '#09090B', capBg: 'rgba(9,9,11,0.94)', capText: '#FAF5E8',
    capActiveBg: '#D4AF37', capActiveText: '#09090B', sourceColor: '#D4AF37', photoFilter: 'contrast(1.1)',
    dark: true, criativo: true
  },
  'art-deco': {
    bg: '#0C0F14', paper: '#151A22', ink: '#F5E6C4', accent: '#C9A227', accentText: '#0C0F14',
    badgeBg: '#C9A227', badgeText: '#0C0F14', capBg: 'rgba(12,15,20,0.94)', capText: '#F5E6C4',
    capActiveBg: '#C9A227', capActiveText: '#0C0F14', sourceColor: '#E5C76B', photoFilter: 'contrast(1.15)',
    dark: true, criativo: true
  },
  'manuscrito-medieval': {
    bg: '#E8D5B0', paper: '#F4E7CA', ink: '#2B1810', accent: '#991B1B', accentText: '#F4E7CA',
    badgeBg: '#991B1B', badgeText: '#F4E7CA', capBg: 'rgba(43,24,16,0.94)', capText: '#F4E7CA',
    capActiveBg: '#B45309', capActiveText: '#FFFFFF', sourceColor: '#5C3A21', photoFilter: 'sepia(0.55)',
    dark: false, criativo: true
  },
  'inventor-renascentista': {
    bg: '#DFCFAF', paper: '#EDE1C7', ink: '#2C2117', accent: '#7C2D12', accentText: '#EDE1C7',
    badgeBg: '#2C2117', badgeText: '#EDE1C7', capBg: 'rgba(44,33,23,0.94)', capText: '#EDE1C7',
    capActiveBg: '#B45309', capActiveText: '#FFFFFF', sourceColor: '#574636', photoFilter: 'sepia(0.6)',
    dark: false, criativo: true
  },
  'gravura-cobre': {
    bg: '#1F120D', paper: '#2E1B14', ink: '#F3D2B3', accent: '#D97742', accentText: '#1F120D',
    badgeBg: '#D97742', badgeText: '#1F120D', capBg: 'rgba(31,18,13,0.94)', capText: '#F3D2B3',
    capActiveBg: '#D97742', capActiveText: '#1F120D', sourceColor: '#D97742', photoFilter: 'sepia(0.5) contrast(1.15)',
    dark: true, criativo: true
  },
  'vaso-grego': {
    bg: '#C85A28', paper: '#D96B38', ink: '#14110F', accent: '#14110F', accentText: '#F5D6B8',
    badgeBg: '#14110F', badgeText: '#F5D6B8', capBg: 'rgba(20,17,15,0.94)', capText: '#F5D6B8',
    capActiveBg: '#C85A28', capActiveText: '#FFFFFF', sourceColor: '#291D16', photoFilter: 'sepia(0.4) contrast(1.2)',
    dark: false, criativo: true
  },
  'tumba-egipcia': {
    bg: '#D9B978', paper: '#E8CC92', ink: '#1D2951', accent: '#1D4ED8', accentText: '#FFFFFF',
    badgeBg: '#1D2951', badgeText: '#FDE047', capBg: 'rgba(29,41,81,0.94)', capText: '#FDE047',
    capActiveBg: '#B45309', capActiveText: '#FFFFFF', sourceColor: '#3B2F1E', photoFilter: 'sepia(0.35)',
    dark: false, criativo: true
  },
  'pop-art-warhol': {
    bg: '#FACC15', paper: '#FFFFFF', ink: '#111111', accent: '#EC4899', accentText: '#FFFFFF',
    badgeBg: '#EC4899', badgeText: '#FFFFFF', capBg: 'rgba(17,17,17,0.94)', capText: '#FACC15',
    capActiveBg: '#EC4899', capActiveText: '#FFFFFF', sourceColor: '#111111', photoFilter: 'saturate(1.6) contrast(1.25)',
    dark: false, criativo: true
  },
  'gibi-anos-40': {
    bg: '#F5E4B3', paper: '#FFF8DF', ink: '#18181B', accent: '#DC2626', accentText: '#FFFFFF',
    badgeBg: '#DC2626', badgeText: '#FFFFFF', capBg: 'rgba(24,24,27,0.94)', capText: '#FDE047',
    capActiveBg: '#DC2626', capActiveText: '#FFFFFF', sourceColor: '#3F3F46', photoFilter: 'sepia(0.25) contrast(1.18)',
    dark: false, criativo: true
  },
  'noite-chuvosa-pixel': {
    bg: '#0F172A', paper: '#1E293B', ink: '#E2E8F0', accent: '#38BDF8', accentText: '#0F172A',
    badgeBg: '#F59E0B', badgeText: '#0F172A', capBg: 'rgba(15,23,42,0.94)', capText: '#E2E8F0',
    capActiveBg: '#38BDF8', capActiveText: '#0F172A', sourceColor: '#94A3B8', photoFilter: 'contrast(1.08)',
    dark: true, criativo: true
  },
  'auditorio-duelo': {
    bg: '#12081A', paper: '#200F2E', ink: '#FFFFFF', accent: '#F59E0B', accentText: '#12081A',
    badgeBg: '#EF4444', badgeText: '#FFFFFF', capBg: 'rgba(18,8,26,0.94)', capText: '#FDE047',
    capActiveBg: '#F59E0B', capActiveText: '#12081A', sourceColor: '#FDE047', photoFilter: 'contrast(1.12)',
    dark: true, criativo: true
  },
  // === +35 ESTILOS RESTANTES DA GALERIA (TOTAL 110 CRIADOR + 18 NOTÍCIAS = 128!) ===
  'tribunal-madeira': { bg: '#2C1810', paper: '#3E2216', ink: '#FEF3C7', accent: '#D97706', accentText: '#1C0F0A', badgeBg: '#D97706', badgeText: '#1C0F0A', capBg: 'rgba(28,15,10,0.94)', capText: '#FEF3C7', capActiveBg: '#D97706', capActiveText: '#1C0F0A', sourceColor: '#FCD34D', photoFilter: 'contrast(1.08)', dark: true, criativo: true },
  'sitcom-balcao': { bg: '#0F766E', paper: '#FFFBEB', ink: '#134E4A', accent: '#F43F5E', accentText: '#FFFFFF', badgeBg: '#F43F5E', badgeText: '#FFFFFF', capBg: 'rgba(19,78,74,0.94)', capText: '#FFFFFF', capActiveBg: '#FACC15', capActiveText: '#134E4A', sourceColor: '#99F6E4', photoFilter: 'saturate(1.15)', dark: true, criativo: true },
  'computador-retro': { bg: '#008080', paper: '#C0C0C0', ink: '#000000', accent: '#000080', accentText: '#FFFFFF', badgeBg: '#000080', badgeText: '#FFFFFF', capBg: 'rgba(0,0,0,0.94)', capText: '#FFFFFF', capActiveBg: '#000080', capActiveText: '#FFFFFF', sourceColor: '#E2E8F0', photoFilter: 'contrast(1.06)', dark: true, criativo: true },
  'galpao-neon': { bg: '#111318', paper: '#1B1F27', ink: '#FFFFFF', accent: '#E879F9', accentText: '#111318', badgeBg: '#22D3EE', badgeText: '#111318', capBg: 'rgba(17,19,24,0.94)', capText: '#FFFFFF', capActiveBg: '#E879F9', capActiveText: '#111318', sourceColor: '#67E8F9', photoFilter: 'contrast(1.12)', dark: true, criativo: true },
  'livro-popup': { bg: '#E7E0D3', paper: '#FFFDF7', ink: '#1C1917', accent: '#EA580C', accentText: '#FFFFFF', badgeBg: '#EA580C', badgeText: '#FFFFFF', capBg: 'rgba(28,25,23,0.92)', capText: '#FFFFFF', capActiveBg: '#EA580C', capActiveText: '#FFFFFF', sourceColor: '#57534E', photoFilter: 'contrast(1.04)', dark: false, criativo: true },
  'ceu-anime': { bg: '#1E1B4B', paper: '#FFF7ED', ink: '#FFFFFF', accent: '#FB923C', accentText: '#1E1B4B', badgeBg: '#FB923C', badgeText: '#1E1B4B', capBg: 'rgba(30,27,75,0.9)', capText: '#FFFFFF', capActiveBg: '#FDE047', capActiveText: '#1E1B4B', sourceColor: '#FED7AA', photoFilter: 'saturate(1.2)', dark: true, criativo: true },
  'luz-tarde': { bg: '#F5EFE6', paper: '#FFFBF5', ink: '#3B2F2F', accent: '#D97706', accentText: '#FFFFFF', badgeBg: '#D97706', badgeText: '#FFFFFF', capBg: 'rgba(59,47,47,0.92)', capText: '#FFFBF5', capActiveBg: '#F59E0B', capActiveText: '#FFFFFF', sourceColor: '#78716C', photoFilter: 'sepia(0.18)', dark: false, criativo: true },
  'relogios-derretem': { bg: '#1E3A5F', paper: '#F3E5AB', ink: '#FFFFFF', accent: '#F59E0B', accentText: '#1E3A5F', badgeBg: '#F59E0B', badgeText: '#1E3A5F', capBg: 'rgba(30,58,95,0.92)', capText: '#FEF3C7', capActiveBg: '#F59E0B', capActiveText: '#1E3A5F', sourceColor: '#FDE68A', photoFilter: 'contrast(1.08)', dark: true, criativo: true },
  'aguada-nanquim': { bg: '#F8F7F4', paper: '#FFFFFF', ink: '#18181B', accent: '#18181B', accentText: '#FFFFFF', badgeBg: '#18181B', badgeText: '#FFFFFF', capBg: 'rgba(24,24,27,0.92)', capText: '#FFFFFF', capActiveBg: '#DC2626', capActiveText: '#FFFFFF', sourceColor: '#52525B', photoFilter: 'grayscale(1) contrast(1.2)', dark: false, criativo: true },
  'micangas-pixel': { bg: '#18181B', paper: '#27272A', ink: '#FFFFFF', accent: '#A855F7', accentText: '#FFFFFF', badgeBg: '#EC4899', badgeText: '#FFFFFF', capBg: 'rgba(24,24,27,0.94)', capText: '#FFFFFF', capActiveBg: '#A855F7', capActiveText: '#FFFFFF', sourceColor: '#D8B4FE', photoFilter: 'contrast(1.1)', dark: true, criativo: true },
  'analise-esportiva': { bg: '#14532D', paper: '#166534', ink: '#FFFFFF', accent: '#FACC15', accentText: '#14532D', badgeBg: '#FACC15', badgeText: '#14532D', capBg: 'rgba(20,83,45,0.94)', capText: '#FFFFFF', capActiveBg: '#FACC15', capActiveText: '#14532D', sourceColor: '#BBF7D0', photoFilter: 'contrast(1.08)', dark: true, criativo: true },
  'explicativo-matematico': { bg: '#0A0E17', paper: '#111827', ink: '#FFFFFF', accent: '#38BDF8', accentText: '#0A0E17', badgeBg: '#38BDF8', badgeText: '#0A0E17', capBg: 'rgba(10,14,23,0.94)', capText: '#FFFFFF', capActiveBg: '#38BDF8', capActiveText: '#0A0E17', sourceColor: '#7DD3FC', photoFilter: 'contrast(1.08)', dark: true, criativo: true },
  'ciencia-escalas': { bg: '#0F172A', paper: '#1E293B', ink: '#FFFFFF', accent: '#10B981', accentText: '#0F172A', badgeBg: '#10B981', badgeText: '#0F172A', capBg: 'rgba(15,23,42,0.94)', capText: '#FFFFFF', capActiveBg: '#10B981', capActiveText: '#0F172A', sourceColor: '#6EE7B7', photoFilter: 'contrast(1.08)', dark: true, criativo: true },
  'corte-tecnico': { bg: '#F8FAFC', paper: '#FFFFFF', ink: '#0F172A', accent: '#2563EB', accentText: '#FFFFFF', badgeBg: '#0F172A', badgeText: '#FFFFFF', capBg: 'rgba(15,23,42,0.92)', capText: '#FFFFFF', capActiveBg: '#2563EB', capActiveText: '#FFFFFF', sourceColor: '#475569', photoFilter: 'contrast(1.06)', dark: false, criativo: true },
  'produto-vidro': { bg: '#E2E8F0', paper: 'rgba(255,255,255,0.65)', ink: '#0F172A', accent: '#6366F1', accentText: '#FFFFFF', badgeBg: '#6366F1', badgeText: '#FFFFFF', capBg: 'rgba(15,23,42,0.9)', capText: '#FFFFFF', capActiveBg: '#6366F1', capActiveText: '#FFFFFF', sourceColor: '#475569', photoFilter: 'contrast(1.04)', dark: false, criativo: true },
  'catalogo-branco': { bg: '#FFFFFF', paper: '#F8FAFC', ink: '#09090B', accent: '#09090B', accentText: '#FFFFFF', badgeBg: '#09090B', badgeText: '#FFFFFF', capBg: 'rgba(9,9,11,0.92)', capText: '#FFFFFF', capActiveBg: '#18181B', capActiveText: '#FFFFFF', sourceColor: '#52525B', photoFilter: 'contrast(1.04)', dark: false, criativo: true },
  'quadro-infinito': { bg: '#F8FAFC', paper: '#FFFFFF', ink: '#0F172A', accent: '#6366F1', accentText: '#FFFFFF', badgeBg: '#F59E0B', badgeText: '#0F172A', capBg: 'rgba(15,23,42,0.92)', capText: '#FFFFFF', capActiveBg: '#6366F1', capActiveText: '#FFFFFF', sourceColor: '#475569', photoFilter: 'contrast(1.04)', dark: false, criativo: true },
  'silhuetas-ritmo': { bg: '#EC4899', paper: '#111111', ink: '#111111', accent: '#FFFFFF', accentText: '#111111', badgeBg: '#111111', badgeText: '#FFFFFF', capBg: 'rgba(17,17,17,0.94)', capText: '#FFFFFF', capActiveBg: '#FACC15', capActiveText: '#111111', sourceColor: '#111111', photoFilter: 'contrast(1.15)', dark: false, criativo: true },
  'sinfonia-cidade': { bg: '#090D1F', paper: '#141B38', ink: '#FFFFFF', accent: '#F59E0B', accentText: '#090D1F', badgeBg: '#F59E0B', badgeText: '#090D1F', capBg: 'rgba(9,13,31,0.94)', capText: '#FFFFFF', capActiveBg: '#F59E0B', capActiveText: '#090D1F', sourceColor: '#FDE68A', photoFilter: 'contrast(1.1)', dark: true, criativo: true },
  'pergunta-resposta': { bg: '#3B0764', paper: '#064E3B', ink: '#FFFFFF', accent: '#34D399', accentText: '#064E3B', badgeBg: '#A855F7', badgeText: '#FFFFFF', capBg: 'rgba(15,23,42,0.92)', capText: '#FFFFFF', capActiveBg: '#34D399', capActiveText: '#064E3B', sourceColor: '#D8B4FE', photoFilter: 'contrast(1.06)', dark: true, criativo: true },
  'problema-some': { bg: '#18181B', paper: '#27272A', ink: '#FFFFFF', accent: '#22C55E', accentText: '#052E16', badgeBg: '#EF4444', badgeText: '#FFFFFF', capBg: 'rgba(24,24,27,0.94)', capText: '#FFFFFF', capActiveBg: '#22C55E', capActiveText: '#052E16', sourceColor: '#A1A1AA', photoFilter: 'contrast(1.08)', dark: true, criativo: true },
  'vitrine-marca': { bg: '#F4F4F5', paper: '#FFFFFF', ink: '#18181B', accent: '#4F46E5', accentText: '#FFFFFF', badgeBg: '#4F46E5', badgeText: '#FFFFFF', capBg: 'rgba(24,24,27,0.92)', capText: '#FFFFFF', capActiveBg: '#4F46E5', capActiveText: '#FFFFFF', sourceColor: '#52525B', photoFilter: 'contrast(1.04)', dark: false, criativo: true },
  'poster-colorblock': { bg: '#EF4444', paper: '#FACC15', ink: '#111111', accent: '#2563EB', accentText: '#FFFFFF', badgeBg: '#111111', badgeText: '#FFFFFF', capBg: 'rgba(17,17,17,0.94)', capText: '#FFFFFF', capActiveBg: '#FACC15', capActiveText: '#111111', sourceColor: '#111111', photoFilter: 'contrast(1.15)', dark: false, criativo: true },
  'demo-calmo': { bg: '#EEF2EE', paper: '#FFFFFF', ink: '#1F2937', accent: '#4D7C0F', accentText: '#FFFFFF', badgeBg: '#4D7C0F', badgeText: '#FFFFFF', capBg: 'rgba(31,41,55,0.9)', capText: '#FFFFFF', capActiveBg: '#65A30D', capActiveText: '#FFFFFF', sourceColor: '#4B5563', photoFilter: 'contrast(1.02)', dark: false, criativo: true },
  'promo-alta-energia': { bg: '#FACC15', paper: '#111111', ink: '#111111', accent: '#EF4444', accentText: '#FFFFFF', badgeBg: '#111111', badgeText: '#FACC15', capBg: 'rgba(17,17,17,0.95)', capText: '#FACC15', capActiveBg: '#EF4444', capActiveText: '#FFFFFF', sourceColor: '#111111', photoFilter: 'contrast(1.18)', dark: false, criativo: true },
  'pastel-alegre': { bg: '#FCE7F3', paper: '#FFFFFF', ink: '#3B0764', accent: '#EC4899', accentText: '#FFFFFF', badgeBg: '#14B8A6', badgeText: '#FFFFFF', capBg: 'rgba(59,7,100,0.9)', capText: '#FFFFFF', capActiveBg: '#F472B6', capActiveText: '#FFFFFF', sourceColor: '#6B21A8', photoFilter: 'contrast(1.04)', dark: false, criativo: true },
  'tipografia-cinetica': { bg: '#09090B', paper: '#18181B', ink: '#FFFFFF', accent: '#F43F5E', accentText: '#FFFFFF', badgeBg: '#F43F5E', badgeText: '#FFFFFF', capBg: 'rgba(9,9,11,0.94)', capText: '#FFFFFF', capActiveBg: '#F43F5E', capActiveText: '#FFFFFF', sourceColor: '#A1A1AA', photoFilter: 'contrast(1.1)', dark: true, criativo: true },
  'papel-antes-depois': { bg: '#F5F0E6', paper: '#FFFFFF', ink: '#1F2937', accent: '#059669', accentText: '#FFFFFF', badgeBg: '#059669', badgeText: '#FFFFFF', capBg: 'rgba(31,41,55,0.92)', capText: '#FFFFFF', capActiveBg: '#059669', capActiveText: '#FFFFFF', sourceColor: '#57534E', photoFilter: 'contrast(1.05)', dark: false, criativo: true },
  'colagem-ritmica': { bg: '#1E293B', paper: '#FEF08A', ink: '#0F172A', accent: '#F97316', accentText: '#FFFFFF', badgeBg: '#F97316', badgeText: '#FFFFFF', capBg: 'rgba(15,23,42,0.94)', capText: '#FFFFFF', capActiveBg: '#FACC15', capActiveText: '#0F172A', sourceColor: '#CBD5E1', photoFilter: 'contrast(1.08)', dark: true, criativo: true },
  'frase-uso-resultado': { bg: '#F8F6F2', paper: '#FFFFFF', ink: '#18181B', accent: '#2563EB', accentText: '#FFFFFF', badgeBg: '#2563EB', badgeText: '#FFFFFF', capBg: 'rgba(24,24,27,0.92)', capText: '#FFFFFF', capActiveBg: '#2563EB', capActiveText: '#FFFFFF', sourceColor: '#52525B', photoFilter: 'contrast(1.04)', dark: false, criativo: true },
  'trinca-cinetica': { bg: '#09090B', paper: '#FFFFFF', ink: '#FFFFFF', accent: '#EAB308', accentText: '#09090B', badgeBg: '#EAB308', badgeText: '#09090B', capBg: 'rgba(9,9,11,0.94)', capText: '#FFFFFF', capActiveBg: '#EAB308', capActiveText: '#09090B', sourceColor: '#A1A1AA', photoFilter: 'contrast(1.1)', dark: true, criativo: true },
  'objeto-cor-traco': { bg: '#FAFAFA', paper: '#FFFFFF', ink: '#111111', accent: '#DC2626', accentText: '#FFFFFF', badgeBg: '#DC2626', badgeText: '#FFFFFF', capBg: 'rgba(17,17,17,0.94)', capText: '#FFFFFF', capActiveBg: '#DC2626', capActiveText: '#FFFFFF', sourceColor: '#404040', photoFilter: 'grayscale(1) contrast(1.25)', dark: false, criativo: true },
  'charge-diagonal': { bg: '#FACC15', paper: '#111111', ink: '#111111', accent: '#DC2626', accentText: '#FFFFFF', badgeBg: '#111111', badgeText: '#FACC15', capBg: 'rgba(17,17,17,0.94)', capText: '#FACC15', capActiveBg: '#DC2626', capActiveText: '#FFFFFF', sourceColor: '#111111', photoFilter: 'contrast(1.15)', dark: false, criativo: true },
  'mecanismo-colorido': { bg: '#0F172A', paper: '#1E293B', ink: '#FFFFFF', accent: '#38BDF8', accentText: '#0F172A', badgeBg: '#F97316', badgeText: '#FFFFFF', capBg: 'rgba(15,23,42,0.94)', capText: '#FFFFFF', capActiveBg: '#38BDF8', capActiveText: '#0F172A', sourceColor: '#94A3B8', photoFilter: 'contrast(1.08)', dark: true, criativo: true },
  'simulador-bolinhas': { bg: '#0B1120', paper: '#1E293B', ink: '#FFFFFF', accent: '#EC4899', accentText: '#FFFFFF', badgeBg: '#38BDF8', badgeText: '#0B1120', capBg: 'rgba(11,17,32,0.92)', capText: '#FFFFFF', capActiveBg: '#EC4899', capActiveText: '#FFFFFF', sourceColor: '#94A3B8', photoFilter: 'contrast(1.06)', dark: true, criativo: true },
  // === +12 ESTILOS DE NOTÍCIAS (FLUXOVIRAL COMPLETO — TOTAL 30 NOTÍCIAS + 110 CRIADOR = 140!) ===
  'impacto-noticias': { bg: '#09090B', paper: '#18181B', ink: '#FFFFFF', accent: '#EF4444', accentText: '#FFFFFF', badgeBg: '#EF4444', badgeText: '#FFFFFF', capBg: 'rgba(9,9,11,0.95)', capText: '#FFFFFF', capActiveBg: '#FACC15', capActiveText: '#09090B', sourceColor: '#A1A1AA', photoFilter: 'contrast(1.18)', dark: true, criativo: false },
  'minimal-noticias': { bg: '#FAFAFA', paper: '#FFFFFF', ink: '#111827', accent: '#111827', accentText: '#FFFFFF', badgeBg: '#111827', badgeText: '#FFFFFF', capBg: 'rgba(17,24,39,0.92)', capText: '#FFFFFF', capActiveBg: '#3B82F6', capActiveText: '#FFFFFF', sourceColor: '#6B7280', photoFilter: 'contrast(1.04)', dark: false, criativo: false },
  'noite-noticias': { bg: '#060B19', paper: '#0F172A', ink: '#F8FAFC', accent: '#38BDF8', accentText: '#060B19', badgeBg: '#1D4ED8', badgeText: '#FFFFFF', capBg: 'rgba(6,11,25,0.94)', capText: '#F8FAFC', capActiveBg: '#38BDF8', capActiveText: '#060B19', sourceColor: '#94A3B8', photoFilter: 'contrast(1.1)', dark: true, criativo: false },
  'arquivo-vivo': { bg: '#E5DCCB', paper: '#F3ECE0', ink: '#1C1917', accent: '#B91C1C', accentText: '#FFFFFF', badgeBg: '#1C1917', badgeText: '#F3ECE0', capBg: 'rgba(28,25,23,0.94)', capText: '#F3ECE0', capActiveBg: '#B91C1C', capActiveText: '#FFFFFF', sourceColor: '#57534E', photoFilter: 'sepia(0.55) contrast(1.15)', dark: false, criativo: false },
  'lupa-curiosidade': { bg: '#F8F6F0', paper: '#FFFFFF', ink: '#111827', accent: '#2563EB', accentText: '#FFFFFF', badgeBg: '#2563EB', badgeText: '#FFFFFF', capBg: 'rgba(17,24,39,0.92)', capText: '#FFFFFF', capActiveBg: '#2563EB', capActiveText: '#FFFFFF', sourceColor: '#4B5563', photoFilter: 'contrast(1.06)', dark: false, criativo: false },
  'aspas-declaracao': { bg: '#111827', paper: '#1F2937', ink: '#FFFFFF', accent: '#F59E0B', accentText: '#111827', badgeBg: '#F59E0B', badgeText: '#111827', capBg: 'rgba(17,24,39,0.94)', capText: '#FFFFFF', capActiveBg: '#F59E0B', capActiveText: '#111827', sourceColor: '#9CA3AF', photoFilter: 'contrast(1.08)', dark: true, criativo: false },
  'prazo-alerta': { bg: '#111111', paper: '#1C1C1E', ink: '#FFFFFF', accent: '#FACC15', accentText: '#111111', badgeBg: '#FACC15', badgeText: '#111111', capBg: 'rgba(17,17,17,0.95)', capText: '#FACC15', capActiveBg: '#EF4444', capActiveText: '#FFFFFF', sourceColor: '#D4D4D8', photoFilter: 'contrast(1.12)', dark: true, criativo: false },
  'capitulo-historia': { bg: '#14110F', paper: '#221D19', ink: '#F5EFE6', accent: '#D4AF37', accentText: '#14110F', badgeBg: '#D4AF37', badgeText: '#14110F', capBg: 'rgba(20,17,15,0.94)', capText: '#F5EFE6', capActiveBg: '#D4AF37', capActiveText: '#14110F', sourceColor: '#A8A29E', photoFilter: 'sepia(0.35) contrast(1.12)', dark: true, criativo: false },
  'palco-fases': { bg: '#0F172A', paper: '#1E293B', ink: '#FFFFFF', accent: '#22C55E', accentText: '#052E16', badgeBg: '#22C55E', badgeText: '#052E16', capBg: 'rgba(15,23,42,0.94)', capText: '#FFFFFF', capActiveBg: '#22C55E', capActiveText: '#052E16', sourceColor: '#94A3B8', photoFilter: 'contrast(1.06)', dark: true, criativo: false },
  'duas-faixas-noticia': { bg: '#09090B', paper: '#18181B', ink: '#FFFFFF', accent: '#F97316', accentText: '#FFFFFF', badgeBg: '#F97316', badgeText: '#FFFFFF', capBg: 'rgba(9,9,11,0.94)', capText: '#FFFFFF', capActiveBg: '#F97316', capActiveText: '#FFFFFF', sourceColor: '#A1A1AA', photoFilter: 'contrast(1.1)', dark: true, criativo: false },
  'cartao-ciencia': { bg: '#F0F9FF', paper: '#FFFFFF', ink: '#0C4A6E', accent: '#0284C7', accentText: '#FFFFFF', badgeBg: '#0284C7', badgeText: '#FFFFFF', capBg: 'rgba(12,74,110,0.92)', capText: '#FFFFFF', capActiveBg: '#38BDF8', capActiveText: '#0C4A6E', sourceColor: '#0369A1', photoFilter: 'contrast(1.05)', dark: false, criativo: false },
  'colagem-sussurro': { bg: '#181412', paper: '#29221E', ink: '#FAF6F0', accent: '#EAB308', accentText: '#181412', badgeBg: '#EAB308', badgeText: '#181412', capBg: 'rgba(24,20,18,0.94)', capText: '#FAF6F0', capActiveBg: '#EAB308', capActiveText: '#181412', sourceColor: '#D6CFC2', photoFilter: 'grayscale(0.4) contrast(1.15)', dark: true, criativo: false },
  // === +40 ÚLTIMOS ESTILOS (2.5D / PALITOS / DIA PASSANDO / TECH — TOTAL 150 CRIADOR + 30 NOTÍCIAS = 180!) ===
  'quintal-3d-sabado': { bg: '#7DD3FC', paper: '#FFFFFF', ink: '#14532D', accent: '#16A34A', accentText: '#FFFFFF', badgeBg: '#F59E0B', badgeText: '#14532D', capBg: 'rgba(20,83,45,0.92)', capText: '#FFFFFF', capActiveBg: '#FACC15', capActiveText: '#14532D', sourceColor: '#14532D', photoFilter: 'saturate(1.15)', dark: false, criativo: true },
  'diorama-papel': { bg: '#E7D8C0', paper: '#FAF3E7', ink: '#292018', accent: '#B45309', accentText: '#FFFFFF', badgeBg: '#B45309', badgeText: '#FFFFFF', capBg: 'rgba(41,32,24,0.92)', capText: '#FAF3E7', capActiveBg: '#D97706', capActiveText: '#FFFFFF', sourceColor: '#574636', photoFilter: 'sepia(0.2)', dark: false, criativo: true },
  'maquete-terra': { bg: '#BAE6FD', paper: '#FFFFFF', ink: '#1E293B', accent: '#92400E', accentText: '#FFFFFF', badgeBg: '#15803D', badgeText: '#FFFFFF', capBg: 'rgba(41,32,24,0.92)', capText: '#FFFFFF', capActiveBg: '#22C55E', capActiveText: '#14532D', sourceColor: '#334155', photoFilter: 'contrast(1.06)', dark: false, criativo: true },
  'cidade-3d-pintada': { bg: '#FDE68A', paper: '#FFFFFF', ink: '#3B0764', accent: '#E11D48', accentText: '#FFFFFF', badgeBg: '#E11D48', badgeText: '#FFFFFF', capBg: 'rgba(59,7,100,0.92)', capText: '#FFFFFF', capActiveBg: '#F43F5E', capActiveText: '#FFFFFF', sourceColor: '#581C87', photoFilter: 'saturate(1.2)', dark: false, criativo: true },
  'casa-boneca-estrada': { bg: '#38BDF8', paper: '#FFFFFF', ink: '#0F172A', accent: '#FACC15', accentText: '#0F172A', badgeBg: '#0F172A', badgeText: '#FACC15', capBg: 'rgba(15,23,42,0.92)', capText: '#FFFFFF', capActiveBg: '#FACC15', capActiveText: '#0F172A', sourceColor: '#1E293B', photoFilter: 'saturate(1.1)', dark: false, criativo: true },
  'ilha-lowpoly': { bg: '#0EA5E9', paper: '#FFFFFF', ink: '#0F172A', accent: '#10B981', accentText: '#FFFFFF', badgeBg: '#0F172A', badgeText: '#34D399', capBg: 'rgba(15,23,42,0.92)', capText: '#FFFFFF', capActiveBg: '#10B981', capActiveText: '#FFFFFF', sourceColor: '#0C4A6E', photoFilter: 'contrast(1.08)', dark: false, criativo: true },
  'comercial-3d-produto': { bg: '#09090B', paper: '#18181B', ink: '#FFFFFF', accent: '#A855F7', accentText: '#FFFFFF', badgeBg: '#A855F7', badgeText: '#FFFFFF', capBg: 'rgba(9,9,11,0.94)', capText: '#FFFFFF', capActiveBg: '#A855F7', capActiveText: '#FFFFFF', sourceColor: '#D8B4FE', photoFilter: 'contrast(1.12)', dark: true, criativo: true },
  'vista-explodida': { bg: '#0F172A', paper: '#1E293B', ink: '#FFFFFF', accent: '#38BDF8', accentText: '#0F172A', badgeBg: '#38BDF8', badgeText: '#0F172A', capBg: 'rgba(15,23,42,0.94)', capText: '#FFFFFF', capActiveBg: '#38BDF8', capActiveText: '#0F172A', sourceColor: '#94A3B8', photoFilter: 'contrast(1.08)', dark: true, criativo: true },
  'cartoon-3d-e-se': { bg: '#4C1D95', paper: '#FFFFFF', ink: '#FFFFFF', accent: '#FACC15', accentText: '#4C1D95', badgeBg: '#FACC15', badgeText: '#4C1D95', capBg: 'rgba(46,16,101,0.94)', capText: '#FFFFFF', capActiveBg: '#FACC15', capActiveText: '#4C1D95', sourceColor: '#DDD6FE', photoFilter: 'saturate(1.2)', dark: true, criativo: true },
  'miniatura-tiltshift': { bg: '#1E293B', paper: '#FFFFFF', ink: '#FFFFFF', accent: '#F97316', accentText: '#FFFFFF', badgeBg: '#F97316', badgeText: '#FFFFFF', capBg: 'rgba(15,23,42,0.92)', capText: '#FFFFFF', capActiveBg: '#F97316', capActiveText: '#FFFFFF', sourceColor: '#CBD5E1', photoFilter: 'saturate(1.4) contrast(1.15)', dark: true, criativo: true },
  'vitrine-mesa-noite': { bg: '#0C0A09', paper: '#1C1917', ink: '#FEF3C7', accent: '#F59E0B', accentText: '#0C0A09', badgeBg: '#F59E0B', badgeText: '#0C0A09', capBg: 'rgba(12,10,9,0.94)', capText: '#FEF3C7', capActiveBg: '#F59E0B', capActiveText: '#0C0A09', sourceColor: '#D6D3D1', photoFilter: 'contrast(1.1)', dark: true, criativo: true },
  'corte-corpo-pixel': { bg: '#111827', paper: '#1F2937', ink: '#FFFFFF', accent: '#F43F5E', accentText: '#FFFFFF', badgeBg: '#F43F5E', badgeText: '#FFFFFF', capBg: 'rgba(17,24,39,0.94)', capText: '#FFFFFF', capActiveBg: '#F43F5E', capActiveText: '#FFFFFF', sourceColor: '#FDA4AF', photoFilter: 'contrast(1.1)', dark: true, criativo: true },
  'palito-faz-tudo': { bg: '#F8FAFC', paper: '#FFFFFF', ink: '#0F172A', accent: '#EF4444', accentText: '#FFFFFF', badgeBg: '#0F172A', badgeText: '#FFFFFF', capBg: 'rgba(15,23,42,0.92)', capText: '#FFFFFF', capActiveBg: '#EF4444', capActiveText: '#FFFFFF', sourceColor: '#475569', photoFilter: 'contrast(1.04)', dark: false, criativo: true },
  'palito-comodo-quente': { bg: '#7C2D12', paper: '#FFF7ED', ink: '#FFFFFF', accent: '#F97316', accentText: '#FFFFFF', badgeBg: '#EF4444', badgeText: '#FFFFFF', capBg: 'rgba(67,20,7,0.94)', capText: '#FFFFFF', capActiveBg: '#FACC15', capActiveText: '#7C2D12', sourceColor: '#FED7AA', photoFilter: 'contrast(1.1)', dark: true, criativo: true },
  'gameshow-palitos': { bg: '#1E1B4B', paper: '#312E81', ink: '#FFFFFF', accent: '#FACC15', accentText: '#1E1B4B', badgeBg: '#EC4899', badgeText: '#FFFFFF', capBg: 'rgba(30,27,75,0.94)', capText: '#FFFFFF', capActiveBg: '#FACC15', capActiveText: '#1E1B4B', sourceColor: '#C7D2FE', photoFilter: 'contrast(1.1)', dark: true, criativo: true },
  'palco-papel-palito': { bg: '#F5EFE6', paper: '#FFFFFF', ink: '#1C1917', accent: '#DC2626', accentText: '#FFFFFF', badgeBg: '#DC2626', badgeText: '#FFFFFF', capBg: 'rgba(28,25,23,0.92)', capText: '#FFFFFF', capActiveBg: '#DC2626', capActiveText: '#FFFFFF', sourceColor: '#57534E', photoFilter: 'contrast(1.05)', dark: false, criativo: true },
  'quarto-lilas-redondo': { bg: '#DDD6FE', paper: '#FFFFFF', ink: '#3B0764', accent: '#7C3AED', accentText: '#FFFFFF', badgeBg: '#7C3AED', badgeText: '#FFFFFF', capBg: 'rgba(59,7,100,0.92)', capText: '#FFFFFF', capActiveBg: '#A855F7', capActiveText: '#FFFFFF', sourceColor: '#5B21B6', photoFilter: 'contrast(1.04)', dark: false, criativo: true },
  'cabecas-cinzas-cama': { bg: '#0F172A', paper: '#1E293B', ink: '#E2E8F0', accent: '#94A3B8', accentText: '#0F172A', badgeBg: '#334155', badgeText: '#E2E8F0', capBg: 'rgba(15,23,42,0.94)', capText: '#E2E8F0', capActiveBg: '#64748B', capActiveText: '#FFFFFF', sourceColor: '#94A3B8', photoFilter: 'contrast(1.08)', dark: true, criativo: true },
  'boneco-2d-versatil': { bg: '#EFF6FF', paper: '#FFFFFF', ink: '#1E3A8A', accent: '#2563EB', accentText: '#FFFFFF', badgeBg: '#2563EB', badgeText: '#FFFFFF', capBg: 'rgba(30,58,138,0.92)', capText: '#FFFFFF', capActiveBg: '#3B82F6', capActiveText: '#FFFFFF', sourceColor: '#1D4ED8', photoFilter: 'contrast(1.04)', dark: false, criativo: true },
  'um-lugar-dia-passando': { bg: '#0C4A6E', paper: '#FFFFFF', ink: '#FFFFFF', accent: '#F59E0B', accentText: '#0C4A6E', badgeBg: '#F59E0B', badgeText: '#0C4A6E', capBg: 'rgba(12,74,110,0.9)', capText: '#FFFFFF', capActiveBg: '#F59E0B', capActiveText: '#0C4A6E', sourceColor: '#BAE6FD', photoFilter: 'contrast(1.06)', dark: true, criativo: true },
  'produto-vazio-sepia': { bg: '#1C1612', paper: '#2E241E', ink: '#F3E5D0', accent: '#C29B61', accentText: '#1C1612', badgeBg: '#C29B61', badgeText: '#1C1612', capBg: 'rgba(28,22,18,0.94)', capText: '#F3E5D0', capActiveBg: '#C29B61', capActiveText: '#1C1612', sourceColor: '#C29B61', photoFilter: 'sepia(0.65)', dark: true, criativo: true },
  'metafora-objeto': { bg: '#FEF9C3', paper: '#FFFFFF', ink: '#18181B', accent: '#EA580C', accentText: '#FFFFFF', badgeBg: '#18181B', badgeText: '#FEF08A', capBg: 'rgba(24,24,27,0.92)', capText: '#FFFFFF', capActiveBg: '#EA580C', capActiveText: '#FFFFFF', sourceColor: '#52525B', photoFilter: 'contrast(1.05)', dark: false, criativo: true },
  'logo-como-palco': { bg: '#09090B', paper: '#18181B', ink: '#FFFFFF', accent: '#10B981', accentText: '#09090B', badgeBg: '#10B981', badgeText: '#09090B', capBg: 'rgba(9,9,11,0.94)', capText: '#FFFFFF', capActiveBg: '#10B981', capActiveText: '#09090B', sourceColor: '#6EE7B7', photoFilter: 'contrast(1.1)', dark: true, criativo: true },
  'pop-flat-fotos': { bg: '#3B82F6', paper: '#FFFFFF', ink: '#0F172A', accent: '#FACC15', accentText: '#0F172A', badgeBg: '#FACC15', badgeText: '#0F172A', capBg: 'rgba(15,23,42,0.92)', capText: '#FFFFFF', capActiveBg: '#FACC15', capActiveText: '#0F172A', sourceColor: '#EFF6FF', photoFilter: 'saturate(1.15)', dark: true, criativo: true },
  'interface-pastel': { bg: '#ECFDF5', paper: '#FFFFFF', ink: '#064E3B', accent: '#8B5CF6', accentText: '#FFFFFF', badgeBg: '#8B5CF6', badgeText: '#FFFFFF', capBg: 'rgba(6,78,59,0.9)', capText: '#FFFFFF', capActiveBg: '#8B5CF6', capActiveText: '#FFFFFF', sourceColor: '#047857', photoFilter: 'contrast(1.04)', dark: false, criativo: true },
  'tour-produto-claims': { bg: '#0B1120', paper: '#1E293B', ink: '#FFFFFF', accent: '#38BDF8', accentText: '#0B1120', badgeBg: '#38BDF8', badgeText: '#0B1120', capBg: 'rgba(11,17,32,0.94)', capText: '#FFFFFF', capActiveBg: '#38BDF8', capActiveText: '#0B1120', sourceColor: '#94A3B8', photoFilter: 'contrast(1.08)', dark: true, criativo: true },
  'viagem-interface': { bg: '#0F172A', paper: '#1E293B', ink: '#FFFFFF', accent: '#6366F1', accentText: '#FFFFFF', badgeBg: '#6366F1', badgeText: '#FFFFFF', capBg: 'rgba(15,23,42,0.94)', capText: '#FFFFFF', capActiveBg: '#6366F1', capActiveText: '#FFFFFF', sourceColor: '#A5B4FC', photoFilter: 'contrast(1.08)', dark: true, criativo: true },
  'recurso-inteiro': { bg: '#F8FAFC', paper: '#FFFFFF', ink: '#0F172A', accent: '#4F46E5', accentText: '#FFFFFF', badgeBg: '#4F46E5', badgeText: '#FFFFFF', capBg: 'rgba(15,23,42,0.92)', capText: '#FFFFFF', capActiveBg: '#4F46E5', capActiveText: '#FFFFFF', sourceColor: '#475569', photoFilter: 'contrast(1.04)', dark: false, criativo: true },
  'painel-ao-lado': { bg: '#0F172A', paper: '#FFFFFF', ink: '#FFFFFF', accent: '#14B8A6', accentText: '#0F172A', badgeBg: '#14B8A6', badgeText: '#0F172A', capBg: 'rgba(15,23,42,0.94)', capText: '#FFFFFF', capActiveBg: '#14B8A6', capActiveText: '#0F172A', sourceColor: '#94A3B8', photoFilter: 'contrast(1.06)', dark: true, criativo: true },
  'particulas-3d': { bg: '#030712', paper: '#111827', ink: '#FFFFFF', accent: '#818CF8', accentText: '#030712', badgeBg: '#818CF8', badgeText: '#030712', capBg: 'rgba(3,7,18,0.94)', capText: '#FFFFFF', capActiveBg: '#818CF8', capActiveText: '#030712', sourceColor: '#C7D2FE', photoFilter: 'contrast(1.1)', dark: true, criativo: true },
  'desfile-risco-diagonal': { bg: '#18181B', paper: '#FFFFFF', ink: '#FFFFFF', accent: '#F43F5E', accentText: '#FFFFFF', badgeBg: '#F43F5E', badgeText: '#FFFFFF', capBg: 'rgba(24,24,27,0.94)', capText: '#FFFFFF', capActiveBg: '#F43F5E', capActiveText: '#FFFFFF', sourceColor: '#FDA4AF', photoFilter: 'contrast(1.1)', dark: true, criativo: true },
  'catalogo-escuro-peles': { bg: '#09090B', paper: '#18181B', ink: '#FFFFFF', accent: '#EAB308', accentText: '#09090B', badgeBg: '#EAB308', badgeText: '#09090B', capBg: 'rgba(9,9,11,0.94)', capText: '#FFFFFF', capActiveBg: '#EAB308', capActiveText: '#09090B', sourceColor: '#A1A1AA', photoFilter: 'contrast(1.1)', dark: true, criativo: true },
  'plano-continuo': { bg: '#F1F5F9', paper: '#FFFFFF', ink: '#0F172A', accent: '#0EA5E9', accentText: '#FFFFFF', badgeBg: '#0EA5E9', badgeText: '#FFFFFF', capBg: 'rgba(15,23,42,0.92)', capText: '#FFFFFF', capActiveBg: '#0EA5E9', capActiveText: '#FFFFFF', sourceColor: '#475569', photoFilter: 'contrast(1.04)', dark: false, criativo: true },
  'tipografia-pura': { bg: '#FFFFFF', paper: '#FFFFFF', ink: '#000000', accent: '#000000', accentText: '#FFFFFF', badgeBg: '#000000', badgeText: '#FFFFFF', capBg: 'rgba(0,0,0,0.94)', capText: '#FFFFFF', capActiveBg: '#EF4444', capActiveText: '#FFFFFF', sourceColor: '#52525B', photoFilter: 'contrast(1.1)', dark: false, criativo: true },
  'graficos-animados': { bg: '#0F172A', paper: '#1E293B', ink: '#FFFFFF', accent: '#22C55E', accentText: '#0F172A', badgeBg: '#22C55E', badgeText: '#0F172A', capBg: 'rgba(15,23,42,0.94)', capText: '#FFFFFF', capActiveBg: '#22C55E', capActiveText: '#0F172A', sourceColor: '#94A3B8', photoFilter: 'contrast(1.06)', dark: true, criativo: true },
  'historinha-boneco': { bg: '#FEF3C7', paper: '#FFFFFF', ink: '#78350F', accent: '#F59E0B', accentText: '#FFFFFF', badgeBg: '#D97706', badgeText: '#FFFFFF', capBg: 'rgba(120,53,15,0.92)', capText: '#FFFFFF', capActiveBg: '#F59E0B', capActiveText: '#FFFFFF', sourceColor: '#92400E', photoFilter: 'saturate(1.1)', dark: false, criativo: true },
  'aula-animada': { bg: '#0F4C5C', paper: '#FFFFFF', ink: '#FFFFFF', accent: '#FACC15', accentText: '#0F4C5C', badgeBg: '#FACC15', badgeText: '#0F4C5C', capBg: 'rgba(15,76,92,0.94)', capText: '#FFFFFF', capActiveBg: '#FACC15', capActiveText: '#0F4C5C', sourceColor: '#BAE6FD', photoFilter: 'contrast(1.06)', dark: true, criativo: true },
  'tela-mascote': { bg: '#1E1B4B', paper: '#312E81', ink: '#FFFFFF', accent: '#34D399', accentText: '#1E1B4B', badgeBg: '#34D399', badgeText: '#1E1B4B', capBg: 'rgba(30,27,75,0.94)', capText: '#FFFFFF', capActiveBg: '#34D399', capActiveText: '#1E1B4B', sourceColor: '#A5B4FC', photoFilter: 'contrast(1.08)', dark: true, criativo: true },
  'isometrico-25d': { bg: '#0B1021', paper: '#17203A', ink: '#FFFFFF', accent: '#A855F7', accentText: '#FFFFFF', badgeBg: '#A855F7', badgeText: '#FFFFFF', capBg: 'rgba(11,16,33,0.94)', capText: '#FFFFFF', capActiveBg: '#A855F7', capActiveText: '#FFFFFF', sourceColor: '#C4B5FD', photoFilter: 'contrast(1.1)', dark: true, criativo: true },
  'sitcom-ficcao': { bg: '#090B1A', paper: '#1A1F3D', ink: '#FFFFFF', accent: '#22D3EE', accentText: '#090B1A', badgeBg: '#F43F5E', badgeText: '#FFFFFF', capBg: 'rgba(9,11,26,0.94)', capText: '#FFFFFF', capActiveBg: '#22D3EE', capActiveText: '#090B1A', sourceColor: '#67E8F9', photoFilter: 'contrast(1.12)', dark: true, criativo: true }
};

const T = THEMES[CFG.template] || THEMES['jornal-anotado'];

function clamp(v, min = 0, max = 1) { return Math.max(min, Math.min(max, v)); }
function easeOutCubic(x) { return 1 - Math.pow(1 - clamp(x), 3); }
function easeOutBack(x) {
  const c1 = 1.70158, c3 = c1 + 1, t = clamp(x);
  return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
}
function esc(s) {
  return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// Group words into 3-4 word subtitle chunks
const CAP_CHUNKS = [];
(function buildChunks() {
  const words = CFG.words || [];
  let i = 0;
  while (i < words.length) {
    const group = [];
    let chars = 0;
    while (i < words.length && group.length < 4 && (chars + words[i].text.length <= 24 || group.length === 0)) {
      group.push(words[i]);
      chars += words[i].text.length + 1;
      i++;
    }
    CAP_CHUNKS.push({
      start: group[0].start,
      end: group[group.length - 1].end,
      words: group
    });
  }
})();

function desenharCenarioCgn(tipo, t) {
  var bob = Math.sin(t * 4.5) * 4;
  var wave = Math.sin(t * 6.5) * 14;
  var mouthH = (Math.sin(t * 14) > 0) ? 7 : 2.5;
  var blink = (Math.floor(t * 2.2) % 7 === 0) ? 1 : 4.5;
  var cloudX = (t * 18) % 60;
  var wheelR = (t * 180) % 360;

  if (tipo === 'cidade-3d-pintada') {
    return '<svg viewBox="0 0 300 220" style="width:100%;height:100%;display:block">'
      + '<circle cx="48" cy="42" r="24" fill="#FBBF24" opacity="0.9"/>'
      + '<rect x="12" y="88" width="64" height="100" rx="4" fill="#F97316"/>'
      + '<polygon points="8,88 44,58 80,88" fill="#DC2626"/>'
      + '<rect x="24" y="104" width="14" height="16" rx="2" fill="#FEF08A"/><rect x="48" y="104" width="14" height="16" rx="2" fill="#FEF08A"/>'
      + '<rect x="86" y="64" width="76" height="124" rx="4" fill="#8B5CF6"/>'
      + '<polygon points="80,64 124,34 168,64" fill="#5B21B6"/>'
      + '<rect x="102" y="84" width="16" height="18" rx="2" fill="#FDE047"/><rect x="130" y="84" width="16" height="18" rx="2" fill="#FDE047"/>'
      + '<rect x="174" y="96" width="66" height="92" rx="4" fill="#0EA5E9"/>'
      + '<polygon points="170,96 207,68 244,96" fill="#0369A1"/>'
      + '<rect x="190" y="114" width="14" height="16" rx="2" fill="#FEF08A"/><rect x="212" y="114" width="14" height="16" rx="2" fill="#FEF08A"/>'
      + '<path d="M0 185 Q150 165 300 185 L300 220 L0 220 Z" fill="#A855F7" opacity="0.35"/>'
      + '<g transform="translate(150,' + (122 + bob).toFixed(1) + ')">'
      + '<line x1="28" y1="12" x2="48" y2="-44" stroke="#1E1B4B" stroke-width="2"/>'
      + '<ellipse cx="48" cy="-54" rx="16" ry="20" fill="#EF4444" stroke="#1E1B4B" stroke-width="2.5"/>'
      + '<circle cx="43" cy="-60" r="3" fill="#FCA5A5"/>'
      + '<line x1="-10" y1="54" x2="-12" y2="82" stroke="#1E1B4B" stroke-width="4" stroke-linecap="round"/>'
      + '<line x1="10" y1="54" x2="12" y2="82" stroke="#1E1B4B" stroke-width="4" stroke-linecap="round"/>'
      + '<path d="M-18 22 L18 22 L24 58 L-24 58 Z" fill="#EF4444" stroke="#1E1B4B" stroke-width="3"/>'
      + '<line x1="-18" y1="28" x2="-36" y2="' + (12 + wave * 0.5).toFixed(1) + '" stroke="#1E1B4B" stroke-width="4" stroke-linecap="round"/>'
      + '<line x1="18" y1="28" x2="30" y2="12" stroke="#1E1B4B" stroke-width="4" stroke-linecap="round"/>'
      + '<circle cx="0" cy="-6" r="24" fill="#A16207" stroke="#1E1B4B" stroke-width="3"/>'
      + '<path d="M-24 -10 Q0 -38 24 -10 Q14 -24 0 -22 Q-14 -24 -24 -10 Z" fill="#1E1B4B"/>'
      + '<ellipse cx="-8" cy="-6" rx="3" ry="' + blink + '" fill="#1E1B4B"/><ellipse cx="8" cy="-6" rx="3" ry="' + blink + '" fill="#1E1B4B"/>'
      + '<ellipse cx="0" cy="6" rx="6" ry="' + (mouthH * 0.65).toFixed(1) + '" fill="#1E1B4B"/>'
      + '</g></svg>';
  }
  if (tipo === 'casa-boneca-estrada') {
    return '<svg viewBox="0 0 300 200" style="width:100%;height:100%;display:block">'
      + '<g transform="translate(' + cloudX.toFixed(1) + ',0)"><circle cx="52" cy="36" r="16" fill="#FFF" opacity="0.9"/><circle cx="70" cy="32" r="20" fill="#FFF" opacity="0.9"/><circle cx="90" cy="38" r="14" fill="#FFF" opacity="0.9"/></g>'
      + '<rect x="0" y="138" width="300" height="62" fill="#16A34A"/>'
      + '<rect x="0" y="132" width="300" height="26" fill="#334155"/>'
      + '<line x1="0" y1="145" x2="300" y2="145" stroke="#FACC15" stroke-width="3" stroke-dasharray="18 14"/>'
      + '<g transform="translate(46,' + (68 + Math.sin(t * 9) * 1.5).toFixed(1) + ')">'
      + '<rect x="0" y="0" width="208" height="70" rx="14" fill="#FACC15" stroke="#0F172A" stroke-width="4"/>'
      + '<rect x="14" y="12" width="32" height="24" rx="4" fill="#BAE6FD" stroke="#0F172A" stroke-width="2.5"/>'
      + '<rect x="54" y="12" width="32" height="24" rx="4" fill="#BAE6FD" stroke="#0F172A" stroke-width="2.5"/>'
      + '<rect x="94" y="12" width="32" height="24" rx="4" fill="#BAE6FD" stroke="#0F172A" stroke-width="2.5"/>'
      + '<rect x="134" y="12" width="32" height="24" rx="4" fill="#BAE6FD" stroke="#0F172A" stroke-width="2.5"/>'
      + '<rect x="174" y="14" width="24" height="32" rx="4" fill="#7DD3FC" stroke="#0F172A" stroke-width="2.5"/>'
      + '<rect x="0" y="46" width="208" height="8" fill="#0F172A"/>'
      + '<circle cx="44" cy="70" r="16" fill="#1E293B" stroke="#0F172A" stroke-width="3"/><circle cx="44" cy="70" r="6" fill="#CBD5E1"/>'
      + '<circle cx="164" cy="70" r="16" fill="#1E293B" stroke="#0F172A" stroke-width="3"/><circle cx="164" cy="70" r="6" fill="#CBD5E1"/>'
      + '</g></svg>';
  }
  if (tipo === 'quintal-3d-sabado') {
    return '<svg viewBox="0 0 300 200" style="width:100%;height:100%;display:block">'
      + '<circle cx="252" cy="38" r="22" fill="#FDE047"/>'
      + '<rect x="0" y="125" width="300" height="75" fill="#22C55E"/>'
      + '<rect x="28" y="82" width="84" height="62" rx="4" fill="#FFF7ED" stroke="#78350F" stroke-width="3"/>'
      + '<polygon points="20,84 70,44 120,84" fill="#DC2626" stroke="#78350F" stroke-width="3"/>'
      + '<rect x="58" y="106" width="22" height="38" fill="#92400E"/>'
      + '<rect x="218" y="96" width="14" height="46" fill="#78350F"/>'
      + '<circle cx="225" cy="82" r="28" fill="#15803D"/><circle cx="208" cy="92" r="18" fill="#16A34A"/>'
      + '<g transform="translate(154,' + (108 + bob).toFixed(1) + ')">'
      + '<line x1="-8" y1="42" x2="-10" y2="66" stroke="#14532D" stroke-width="4" stroke-linecap="round"/>'
      + '<line x1="8" y1="42" x2="10" y2="66" stroke="#14532D" stroke-width="4" stroke-linecap="round"/>'
      + '<rect x="-14" y="14" width="28" height="30" rx="8" fill="#2563EB" stroke="#14532D" stroke-width="2.5"/>'
      + '<line x1="14" y1="20" x2="32" y2="' + (4 + wave * 0.5).toFixed(1) + '" stroke="#14532D" stroke-width="4" stroke-linecap="round"/>'
      + '<circle cx="0" cy="-6" r="18" fill="#FDBA74" stroke="#14532D" stroke-width="2.5"/>'
      + '<ellipse cx="-6" cy="-7" rx="2.5" ry="' + (blink * 0.8).toFixed(1) + '" fill="#14532D"/><ellipse cx="6" cy="-7" rx="2.5" ry="' + (blink * 0.8).toFixed(1) + '" fill="#14532D"/>'
      + '<ellipse cx="0" cy="3" rx="4.5" ry="' + (mouthH * 0.5).toFixed(1) + '" fill="#14532D"/>'
      + '</g></svg>';
  }
  if (tipo === 'diorama-papel') {
    return '<svg viewBox="0 0 300 180" style="width:100%;height:100%;display:block">'
      + '<path d="M0 115 Q75 55 150 95 T300 85 L300 180 L0 180 Z" fill="#D6B588"/>'
      + '<path d="M0 135 Q90 85 180 125 T300 110 L300 180 L0 180 Z" fill="#B47B38"/>'
      + '<path d="M0 155 Q120 118 220 148 T300 138 L300 180 L0 180 Z" fill="#78350F"/>'
      + '<polygon points="62,126 78,86 94,126" fill="#15803D"/><polygon points="212,134 230,90 248,134" fill="#166534"/>'
      + '<rect x="130" y="96" width="42" height="36" fill="#FAF3E7" stroke="#574636" stroke-width="2"/>'
      + '<polygon points="124,96 151,72 178,96" fill="#DC2626"/>'
      + '</svg>';
  }
  if (tipo === 'ilha-isometrica' || tipo === 'ilha-lowpoly') {
    return '<svg viewBox="0 0 300 210" style="width:100%;height:100%;display:block">'
      + '<g transform="translate(0,' + (bob * 0.8).toFixed(1) + ')">'
      + '<polygon points="150,48 265,108 150,168 35,108" fill="#86EFAC" stroke="#15803D" stroke-width="3"/>'
      + '<polygon points="35,108 150,168 150,192 35,132" fill="#6366F1"/>'
      + '<polygon points="265,108 150,168 150,192 265,132" fill="#4338CA"/>'
      + '<polygon points="118,92 150,76 182,92 150,108" fill="#C4B5FD"/>'
      + '<polygon points="118,92 150,108 150,144 118,128" fill="#818CF8"/>'
      + '<polygon points="182,92 150,108 150,144 182,128" fill="#4F46E5"/>'
      + '<polygon points="74,104 94,94 114,104 94,114" fill="#FDE68A"/>'
      + '<polygon points="74,104 94,114 94,134 74,124" fill="#F59E0B"/>'
      + '<polygon points="196,104 214,76 232,104" fill="#10B981"/>'
      + '</g></svg>';
  }
  if (tipo === 'esferografica') {
    return '<svg viewBox="0 0 260 220" style="width:100%;height:100%;display:block">'
      + '<g stroke="#1E40AF" fill="none" stroke-linecap="round" stroke-linejoin="round">'
      + '<path d="M130 34 C92 34 74 64 74 92 C74 116 94 132 102 152 L158 152 C166 132 186 116 186 92 C186 64 168 34 130 34 Z" stroke-width="3.5" fill="rgba(30,64,175,0.06)"/>'
      + '<path d="M110 152 L110 176 Q130 188 150 176 L150 152" stroke-width="3.5"/>'
      + '<line x1="108" y1="162" x2="152" y2="162" stroke-width="2.5"/><line x1="110" y1="170" x2="150" y2="170" stroke-width="2.5"/>'
      + '<path d="M116 150 L122 104 Q130 92 138 104 L144 150" stroke-width="2.2"/>'
      + '<line x1="130" y1="10" x2="130" y2="22" stroke-width="2.5"/><line x1="60" y1="54" x2="48" y2="46" stroke-width="2.5"/><line x1="200" y1="54" x2="212" y2="46" stroke-width="2.5"/><line x1="48" y1="96" x2="34" y2="96" stroke-width="2.5"/><line x1="212" y1="96" x2="226" y2="96" stroke-width="2.5"/>'
      + '</g></svg>';
  }
  if (tipo === 'pao-editorial') {
    return '<svg viewBox="0 0 280 170" style="width:100%;height:100%;display:block">'
      + '<ellipse cx="140" cy="134" rx="108" ry="14" fill="rgba(120,53,15,0.16)"/>'
      + '<path d="M46 126 C46 66 90 48 140 48 C190 48 234 66 234 126 Z" fill="#C26D27" stroke="#78350F" stroke-width="3.5"/>'
      + '<path d="M90 64 Q102 82 94 102 M132 56 Q146 78 138 100 M176 64 Q188 82 182 102" fill="none" stroke="#FEF3C7" stroke-width="5" stroke-linecap="round"/>'
      + '<path d="M110 ' + (34 - Math.abs(bob)).toFixed(1) + ' Q104 20 112 10 M142 ' + (30 - Math.abs(bob)).toFixed(1) + ' Q136 16 144 6 M172 ' + (34 - Math.abs(bob)).toFixed(1) + ' Q166 20 174 10" fill="none" stroke="#B45309" stroke-width="3" stroke-linecap="round" opacity="0.55"/>'
      + '</svg>';
  }
  if (tipo === 'passo-leve-card') {
    return '<svg viewBox="0 0 260 150" style="width:100%;height:100%;display:block">'
      + '<g transform="translate(0,' + (bob * 1.2).toFixed(1) + ')">'
      + '<path d="M36 96 L84 44 L126 68 L216 80 C230 82 234 104 218 110 L42 110 C30 110 28 102 36 96 Z" fill="#FFF" stroke="#111" stroke-width="4.5" stroke-linejoin="round"/>'
      + '<path d="M38 104 L224 104 L220 116 L40 116 Z" fill="#111"/>'
      + '<line x1="94" y1="62" x2="112" y2="54" stroke="#2B4BFF" stroke-width="4" stroke-linecap="round"/>'
      + '<line x1="108" y1="70" x2="126" y2="62" stroke="#2B4BFF" stroke-width="4" stroke-linecap="round"/>'
      + '</g></svg>';
  }
  if (tipo === 'palito-faz-tudo' || tipo === 'palco-papel-palito' || tipo === 'palito-comodo-quente') {
    var col = (tipo === 'palito-comodo-quente') ? '#FEF08A' : '#0F172A';
    var acc = (tipo === 'palito-comodo-quente') ? '#EF4444' : '#DC2626';
    return '<svg viewBox="0 0 220 200" style="width:100%;height:100%;display:block">'
      + '<g transform="translate(110,' + (36 + bob).toFixed(1) + ')" stroke="' + col + '" stroke-width="6" fill="none" stroke-linecap="round">'
      + '<circle cx="0" cy="22" r="24" fill="#FFF"/>'
      + '<circle cx="-8" cy="18" r="2.5" fill="' + col + '" stroke="none"/><circle cx="8" cy="18" r="2.5" fill="' + col + '" stroke="none"/>'
      + '<ellipse cx="0" cy="30" rx="5" ry="' + (mouthH * 0.6).toFixed(1) + '" fill="' + acc + '" stroke="none"/>'
      + '<line x1="0" y1="46" x2="0" y2="108"/>'
      + '<line x1="0" y1="66" x2="-40" y2="' + (52 - wave).toFixed(1) + '"/>'
      + '<line x1="0" y1="66" x2="44" y2="' + (46 + wave).toFixed(1) + '" stroke="' + acc + '"/>'
      + '<line x1="0" y1="108" x2="-26" y2="152"/><line x1="0" y1="108" x2="26" y2="152"/>'
      + '</g></svg>';
  }
  if (tipo === 'gameshow-palitos' || tipo === 'sitcom-balcao' || tipo === 'tribunal-madeira') {
    var c1 = (tipo === 'tribunal-madeira') ? '#D97706' : '#38BDF8';
    var c2 = (tipo === 'tribunal-madeira') ? '#FEF3C7' : '#F43F5E';
    return '<svg viewBox="0 0 300 170" style="width:100%;height:100%;display:block">'
      + '<g transform="translate(80,' + (24 + bob).toFixed(1) + ')">'
      + '<circle cx="0" cy="24" r="20" fill="#FDBA74" stroke="#111" stroke-width="3"/>'
      + '<circle cx="-6" cy="21" r="2.5" fill="#111"/><circle cx="6" cy="21" r="2.5" fill="#111"/>'
      + '<ellipse cx="0" cy="32" rx="4.5" ry="' + (mouthH * 0.55).toFixed(1) + '" fill="#111"/>'
      + '<rect x="-20" y="46" width="40" height="44" rx="10" fill="' + c1 + '" stroke="#111" stroke-width="3"/>'
      + '</g>'
      + '<g transform="translate(220,' + (24 - bob).toFixed(1) + ')">'
      + '<circle cx="0" cy="24" r="20" fill="#FDE68A" stroke="#111" stroke-width="3"/>'
      + '<circle cx="-6" cy="21" r="2.5" fill="#111"/><circle cx="6" cy="21" r="2.5" fill="#111"/>'
      + '<path d="M-6 31 Q0 37 6 31" fill="none" stroke="#111" stroke-width="2.5"/>'
      + '<rect x="-20" y="46" width="40" height="44" rx="10" fill="' + c2 + '" stroke="#111" stroke-width="3"/>'
      + '</g>'
      + '<rect x="18" y="108" width="264" height="50" rx="8" fill="#78350F" stroke="#111" stroke-width="3"/>'
      + '</svg>';
  }
  if (tipo === 'tela-mascote') {
    return '<svg viewBox="0 0 220 180" style="width:100%;height:100%;display:block">'
      + '<g transform="translate(110,' + (24 + bob).toFixed(1) + ')">'
      + '<line x1="0" y1="0" x2="0" y2="20" stroke="#34D399" stroke-width="4"/><circle cx="0" cy="0" r="7" fill="#34D399"/>'
      + '<rect x="-42" y="20" width="84" height="62" rx="16" fill="#E2E8F0" stroke="#0F172A" stroke-width="4"/>'
      + '<rect x="-30" y="32" width="60" height="36" rx="8" fill="#0F172A"/>'
      + '<ellipse cx="-14" cy="48" rx="6" ry="' + blink + '" fill="#34D399"/><ellipse cx="14" cy="48" rx="6" ry="' + blink + '" fill="#34D399"/>'
      + '<path d="M-10 58 Q0 ' + (62 + mouthH).toFixed(1) + ' 10 58" fill="none" stroke="#34D399" stroke-width="3" stroke-linecap="round"/>'
      + '<rect x="-30" y="86" width="60" height="44" rx="12" fill="#38BDF8" stroke="#0F172A" stroke-width="4"/>'
      + '<line x1="30" y1="96" x2="58" y2="' + (76 + wave * 0.6).toFixed(1) + '" stroke="#0F172A" stroke-width="6" stroke-linecap="round"/>'
      + '</g></svg>';
  }
  if (tipo === 'variedades-pop') {
    return '<svg viewBox="0 0 260 190" style="width:100%;height:100%;display:block">'
      + '<g transform="translate(130,' + (92 + bob).toFixed(1) + ')">'
      + '<circle cx="0" cy="0" r="54" fill="#FFF"/>'
      + '<polygon points="-38,-36 -48,-68 -16,-48" fill="#FFF"/><polygon points="38,-36 48,-68 16,-48" fill="#FFF"/>'
      + '<circle cx="0" cy="2" r="46" fill="#E2E8F0" stroke="#111" stroke-width="3"/>'
      + '<polygon points="-32,-32 -40,-58 -14,-42" fill="#94A3B8" stroke="#111" stroke-width="2.5"/><polygon points="32,-32 40,-58 14,-42" fill="#94A3B8" stroke="#111" stroke-width="2.5"/>'
      + '<ellipse cx="-15" cy="-4" rx="5" ry="' + (blink + 1) + '" fill="#111"/><ellipse cx="15" cy="-4" rx="5" ry="' + (blink + 1) + '" fill="#111"/>'
      + '<polygon points="-6,10 6,10 0,17" fill="#F43F5E"/>'
      + '<ellipse cx="0" cy="24" rx="8" ry="' + (mouthH * 0.7).toFixed(1) + '" fill="#111"/>'
      + '</g></svg>';
  }
  if (tipo === 'acumulo-frase') {
    return '<svg viewBox="0 0 240 160" style="width:100%;height:100%;display:block">'
      + '<g transform="translate(120,' + (24 + bob * 0.6).toFixed(1) + ')">'
      + '<rect x="-42" y="42" width="84" height="68" rx="4" fill="#FFF" stroke="#1E293B" stroke-width="4"/>'
      + '<polygon points="-54,44 0,0 54,44" fill="#EF4444" stroke="#1E293B" stroke-width="4" stroke-linejoin="round"/>'
      + '<rect x="-14" y="68" width="28" height="42" fill="#3B82F6" stroke="#1E293B" stroke-width="3"/>'
      + '<rect x="-32" y="54" width="14" height="14" fill="#FDE047" stroke="#1E293B" stroke-width="2.5"/>'
      + '<rect x="18" y="54" width="14" height="14" fill="#FDE047" stroke="#1E293B" stroke-width="2.5"/>'
      + '</g></svg>';
  }
  if (tipo === 'caderno-raios') {
    return '<svg viewBox="0 0 240 180" style="width:100%;height:100%;display:block">'
      + '<g transform="translate(120,90)">'
      + '<rect x="-54" y="-62" width="108" height="126" rx="8" fill="#1E293B" stroke="#E2E8F0" stroke-width="4" transform="rotate(-4)"/>'
      + '<circle cx="0" cy="-16" r="22" fill="#FFF"/>'
      + '<path d="M-24 -34 C-28 -52 28 -52 24 -34 Z" fill="#FFF"/>'
      + '<path d="M-32 48 C-30 14 30 14 32 48 Z" fill="#FFF"/>'
      + '<polygon points="0,12 10,22 0,32 -10,22" fill="#DC2626"/>'
      + '</g></svg>';
  }
  if (tipo === 'micro-progresso') {
    var pw = 60 + Math.round(((t * 35) % 90));
    return '<svg viewBox="0 0 260 140" style="width:100%;height:100%;display:block">'
      + '<rect x="24" y="42" width="212" height="42" rx="21" fill="#1E293B"/>'
      + '<rect x="24" y="42" width="' + pw + '" height="42" rx="21" fill="#3B82F6"/>'
      + '<polygon points="174,82 174,116 184,106 194,122 200,118 190,102 204,100" fill="#111" stroke="#FFF" stroke-width="2"/>'
      + '</svg>';
  }
  if (tipo === 'apagao-amarelo') {
    return '<svg viewBox="0 0 260 160" style="width:100%;height:100%;display:block">'
      + '<rect x="26" y="34" width="88" height="74" rx="10" fill="#18181B" stroke="#FACC15" stroke-width="2.5" transform="rotate(-6 70 71)"/>'
      + '<rect x="142" y="28" width="88" height="74" rx="10" fill="#18181B" stroke="#A855F7" stroke-width="2.5" transform="rotate(6 186 65)"/>'
      + '<polygon points="136,14 108,82 132,82 118,144 156,68 132,68" fill="#FACC15"/>'
      + '</svg>';
  }
  if (tipo === 'mecanismo-colorido') {
    var r1 = (t * 50).toFixed(0), r2 = (-t * 50).toFixed(0);
    return '<svg viewBox="0 0 260 160" style="width:100%;height:100%;display:block">'
      + '<g transform="translate(92,82) rotate(' + r1 + ')"><circle cx="0" cy="0" r="38" fill="none" stroke="#F97316" stroke-width="14" stroke-dasharray="14 10"/><circle cx="0" cy="0" r="16" fill="#0F172A" stroke="#F97316" stroke-width="4"/></g>'
      + '<g transform="translate(172,96) rotate(' + r2 + ')"><circle cx="0" cy="0" r="30" fill="none" stroke="#38BDF8" stroke-width="12" stroke-dasharray="12 8"/><circle cx="0" cy="0" r="12" fill="#0F172A" stroke="#38BDF8" stroke-width="4"/></g>'
      + '</svg>';
  }
  if (tipo === 'analise-esportiva') {
    return '<svg viewBox="0 0 260 160" style="width:100%;height:100%;display:block">'
      + '<rect x="14" y="14" width="232" height="132" rx="8" fill="#15803D" stroke="#FFF" stroke-width="3"/>'
      + '<line x1="130" y1="14" x2="130" y2="146" stroke="#FFF" stroke-width="2"/><circle cx="130" cy="80" r="26" fill="none" stroke="#FFF" stroke-width="2"/>'
      + '<path d="M56 112 Q128 38 204 54" fill="none" stroke="#FACC15" stroke-width="4" stroke-dasharray="8 6"/>'
      + '<circle cx="56" cy="112" r="10" fill="#FACC15"/><circle cx="204" cy="54" r="10" fill="#EF4444" stroke="#FFF" stroke-width="2"/>'
      + '</svg>';
  }
  if (tipo === 'quadro-negro') {
    return '<svg viewBox="0 0 260 140" style="width:100%;height:100%;display:block">'
      + '<path d="M36 96 Q84 36 146 68 T224 42" fill="none" stroke="#FDE047" stroke-width="4" stroke-linecap="round" stroke-dasharray="6 4"/>'
      + '<circle cx="224" cy="42" r="10" fill="none" stroke="#F8FAFC" stroke-width="3"/>'
      + '<path d="M56 116 L204 116" stroke="#F8FAFC" stroke-width="3" stroke-linecap="round"/>'
      + '</svg>';
  }
  if (tipo === 'planta-tecnica') {
    return '<svg viewBox="0 0 260 150" style="width:100%;height:100%;display:block">'
      + '<polygon points="130,22 204,58 130,94 56,58" fill="none" stroke="#FFF" stroke-width="2.5"/>'
      + '<polygon points="56,58 130,94 130,134 56,98" fill="none" stroke="#38BDF8" stroke-width="2.5"/>'
      + '<polygon points="204,58 130,94 130,134 204,98" fill="none" stroke="#38BDF8" stroke-width="2.5"/>'
      + '</svg>';
  }
  // Boneco 2D padrão (quarto-lilas, boneco-2d-versatil, aula-animada, historinha-boneco, cabecas-cinzas, variedades-pop)
  var shirt = (tipo === 'quarto-lilas-redondo') ? '#7C3AED' : (tipo === 'aula-animada') ? '#FACC15' : (tipo === 'historinha-boneco') ? '#F97316' : (tipo === 'cabecas-cinzas-cama') ? '#64748B' : '#2563EB';
  var skin = (tipo === 'cabecas-cinzas-cama') ? '#CBD5E1' : '#FDBA74';
  return '<svg viewBox="0 0 220 190" style="width:100%;height:100%;display:block">'
    + '<g transform="translate(110,' + (30 + bob).toFixed(1) + ')">'
    + '<line x1="-12" y1="96" x2="-14" y2="132" stroke="#1E293B" stroke-width="6" stroke-linecap="round"/>'
    + '<line x1="12" y1="96" x2="14" y2="132" stroke="#1E293B" stroke-width="6" stroke-linecap="round"/>'
    + '<rect x="-24" y="48" width="48" height="52" rx="14" fill="' + shirt + '" stroke="#1E293B" stroke-width="4"/>'
    + '<line x1="-24" y1="60" x2="-48" y2="' + (74 - wave * 0.4).toFixed(1) + '" stroke="#1E293B" stroke-width="6" stroke-linecap="round"/>'
    + '<line x1="24" y1="60" x2="52" y2="' + (40 + wave * 0.6).toFixed(1) + '" stroke="#1E293B" stroke-width="6" stroke-linecap="round"/>'
    + '<circle cx="0" cy="18" r="28" fill="' + skin + '" stroke="#1E293B" stroke-width="4"/>'
    + '<path d="M-26 10 Q0 -20 26 10 Q14 -6 0 -4 Q-14 -6 -26 10 Z" fill="#1E293B"/>'
    + '<ellipse cx="-9" cy="16" rx="3.5" ry="' + blink + '" fill="#1E293B"/><ellipse cx="9" cy="16" rx="3.5" ry="' + blink + '" fill="#1E293B"/>'
    + '<ellipse cx="0" cy="30" rx="6" ry="' + (mouthH * 0.65).toFixed(1) + '" fill="#1E293B"/>'
    + '</g></svg>';
}

function renderCaptions(t) {
  const box = document.getElementById('captionBox');
  if (!CAP_CHUNKS.length) { box.style.display = 'none'; return; }
  let active = CAP_CHUNKS.find(c => t >= c.start - 0.08 && t <= c.end + 0.25);
  if (!active && t < CAP_CHUNKS[0].start) active = CAP_CHUNKS[0];
  if (!active) {
    box.style.display = 'none';
    return;
  }
  box.style.display = 'inline-flex';
  box.style.background = T.capBg;
  box.innerHTML = active.words.map((w) => {
    const isNow = t >= w.start - 0.05 && t <= w.end + 0.08;
    const style = isNow
      ? \`background:\${T.capActiveBg};color:\${T.capActiveText};transform:scale(1.06)\`
      : \`color:\${T.capText};opacity:0.88\`;
    return \`<span class="cap-word" style="\${style}">\${esc(w.text)}</span>\`;
  }).join('');
}

function getSceneAt(t) {
  const cenas = CFG.cenas || [];
  for (let i = 0; i < cenas.length; i++) {
    if (t >= cenas[i].start && t < cenas[i].end) return cenas[i];
  }
  return cenas[cenas.length - 1];
}

function parseNumeric(str) {
  const s = String(str || '').trim();
  const m = s.match(/^([^0-9-]*)(-?\d+(?:[.,]\d+)?)(.*)$/);
  if (!m) return null;
  const raw = m[2];
  const hasComma = raw.includes(',');
  const num = parseFloat(raw.replace(/\./g, '').replace(',', '.'));
  if (!Number.isFinite(num)) return null;
  return { prefix: m[1], value: num, suffix: m[3], decimals: hasComma ? (raw.split(',')[1] || '').length : 0, hasComma };
}

function formatNumeric(parsed, progress) {
  const cur = parsed.value * easeOutCubic(progress);
  let txt = parsed.decimals > 0 ? cur.toFixed(parsed.decimals) : String(Math.round(cur));
  if (parsed.hasComma) txt = txt.replace('.', ',');
  return parsed.prefix + txt + parsed.suffix;
}

function renderBackground(t, cena, localT) {
  const bg = document.getElementById('bgLayer');
  const tpl = CFG.template;
  if (tpl === 'caderno') {
    const panY = -localT * 12;
    bg.style.background = T.bg;
    bg.innerHTML = \`
      <div style="position:absolute;inset:-40px;transform:translateY(\${panY}px);
        background-image: repeating-linear-gradient(to bottom, transparent 0px, transparent 46px, rgba(59,130,246,0.22) 46px, rgba(59,130,246,0.22) 48px);
      "></div>
      <div style="position:absolute;top:0;bottom:0;left:72px;width:3px;background:rgba(220,38,38,0.42)"></div>
    \`;
  } else if (tpl === 'dossie') {
    bg.style.background = \`radial-gradient(circle at 50% 35%, #EFE7D4 0%, #D5C7AE 100%)\`;
    bg.innerHTML = \`<div style="position:absolute;inset:0;background-image:radial-gradient(rgba(0,0,0,0.06) 1px,transparent 0);background-size:18px 18px"></div>\`;
  } else if (tpl === 'arquivo-escuro') {
    bg.style.background = \`radial-gradient(circle at 50% 30%, #262934 0%, #111216 100%)\`;
    bg.innerHTML = \`<div style="position:absolute;inset:0;background-image:linear-gradient(rgba(255,255,255,0.03) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,0.03) 1px,transparent 1px);background-size:48px 48px"></div>\`;
  } else if (tpl === 'em-numeros') {
    bg.style.background = '#F4F1EA';
    bg.innerHTML = \`<div style="position:absolute;inset:0;background-image:radial-gradient(rgba(20,20,20,0.07) 1.2px,transparent 0);background-size:24px 24px"></div>\`;
  } else if (tpl === 'editorial') {
    bg.style.background = '#F2EFE7';
    bg.innerHTML = \`<div style="position:absolute;top:0;left:0;right:0;height:14px;background:#DC2626"></div>\`;
  } else if (tpl === 'apresentador-2d') {
    bg.style.background = 'radial-gradient(circle at 30% 25%, #1E3A5F 0%, #0B1120 100%)';
    bg.innerHTML = \`<div style="position:absolute;inset:0;background-image:radial-gradient(rgba(56,189,248,0.12) 1.5px,transparent 0);background-size:28px 28px"></div>\`;
  } else if (tpl === 'antes-depois') {
    bg.style.background = '#18181B';
    bg.innerHTML = \`<div style="position:absolute;inset:0;background:linear-gradient(180deg,#1F1F23 0%,#1F1F23 48%,#29160B 52%,#18181B 100%)"></div>\`;
  } else if (tpl === 'cinematico-escuro') {
    bg.style.background = 'radial-gradient(circle at 50% 85%, #451A03 0%, #090707 62%)';
    bg.innerHTML = \`<div style="position:absolute;top:0;left:0;right:0;height:78px;background:#000;z-index:4"></div><div style="position:absolute;bottom:0;left:0;right:0;height:78px;background:#000;z-index:4"></div>\`;
  } else if (tpl === 'comercial-vitrine') {
    bg.style.background = 'radial-gradient(ellipse at 50% 18%, #7F1D1D 0%, #2A0A14 58%, #13040A 100%)';
    bg.innerHTML = \`<div style="position:absolute;top:0;left:50%;transform:translateX(-50%);width:560px;height:680px;background:radial-gradient(ellipse at top, rgba(251,191,36,0.28), transparent 70%)"></div>\`;
  } else if (tpl === 'lista-placar') {
    const shift = (cena.idx % 2 === 0 ? -10 : 10);
    bg.style.background = '#1B0F33';
    bg.innerHTML = \`<div style="position:absolute;left:-120px;right:-120px;top:\${340 + cena.idx * 45}px;height:220px;background:#FF5B3A;opacity:0.22;transform:rotate(\${shift}deg)"></div>\`;
  } else if (tpl === 'lousa-desenho') {
    bg.style.background = 'radial-gradient(circle at 50% 40%, #1B5248 0%, #10332D 100%)';
    bg.innerHTML = \`<div style="position:absolute;inset:18px;border:10px solid #6B4423;border-radius:10px;opacity:0.75"></div>\`;
  } else if (tpl === 'poster-manifesto') {
    const inv = cena.idx % 2 === 1;
    bg.style.background = inv ? '#E11D48' : '#F3EAD6';
    bg.innerHTML = \`<div style="position:absolute;inset:0;background-image:radial-gradient(rgba(0,0,0,0.09) 1.2px,transparent 0);background-size:14px 14px"></div>\`;
  } else if (tpl === 'retro-vhs') {
    bg.style.background = 'radial-gradient(circle at 50% 35%, #1E1B4B 0%, #090916 100%)';
    bg.innerHTML = \`<div style="position:absolute;inset:0;background-image:repeating-linear-gradient(to bottom,rgba(255,255,255,0.04) 0px,rgba(255,255,255,0.04) 2px,transparent 2px,transparent 6px)"></div>\`;
  } else {
    // jornal-anotado
    bg.style.background = \`radial-gradient(circle at 50% 40%, #9E8C79 0%, #6D5D4E 100%)\`;
    bg.innerHTML = \`<div style="position:absolute;inset:0;background-image:radial-gradient(rgba(0,0,0,0.08) 1px,transparent 0);background-size:14px 14px"></div>\`;
  }
}

window.__renderAt = function(t) {
  const dur = CFG.duration || 20;
  document.getElementById('progressFill').style.width = (clamp(t / dur) * 100).toFixed(2) + '%';
  document.getElementById('progressFill').style.background = T.accent;

  const cena = getSceneAt(t);
  const localT = Math.max(0, t - cena.start);
  const sceneDur = Math.max(1, cena.end - cena.start);
  const localP = clamp(localT / sceneDur);

  // Header & Footer styling
  const brandPill = document.getElementById('brandPill');
  brandPill.style.background = T.badgeBg;
  brandPill.style.color = T.badgeText;
  document.getElementById('brandText').textContent = cena.rotulo || CFG.editoria || 'CENTRAL GOIANO';

  const counter = document.getElementById('sceneCounter');
  counter.textContent = String(cena.idx + 1).padStart(2, '0') + ' / ' + String(cena.total).padStart(2, '0');
  counter.style.background = T.dark ? 'rgba(255,255,255,0.12)' : 'rgba(24,24,24,0.10)';
  counter.style.color = T.dark ? '#F8FAFC' : '#181818';

  const sourceBar = document.getElementById('sourceBar');
  sourceBar.style.color = T.sourceColor;
  document.getElementById('sourceLeft').textContent = CFG.palavraDirect ? ('COMENTE: ' + CFG.palavraDirect.toUpperCase()) : '';
  document.getElementById('sourceRight').textContent = CFG.perfilHandle || '@CENTRALGOIANO';

  renderBackground(t, cena, localT);

  const hero = document.getElementById('heroLayer');
  const svg = document.getElementById('svgLayer');
  const txt = document.getElementById('textLayer');
  hero.innerHTML = '';
  svg.innerHTML = '';
  txt.innerHTML = '';

  const imgs = CFG.imageDataUris || [];
  const imgUri = imgs.length ? imgs[cena.idx % imgs.length] : (CFG.imageDataUri || '');
  const av = CFG.avatarCamadas || null;
  const tpl = CFG.template;

  function renderAncoraRecortado(tNow, rightPx, bottomPx, scalePx) {
    if (!av || !av.corpo || !av.cabeca) return '';
    const pausa = Math.sin(tNow * 1.35) > -0.58 ? 1 : 0;
    const silaba = Math.max(0, Math.sin(tNow * 7.2) * 0.55 + Math.sin(tNow * 4.1 + 1.2) * 0.45);
    const boca = pausa * clamp(silaba * 1.15, 0, 1);
    const opMeio = boca > 0.12 ? clamp((boca - 0.12) * 2.2, 0, 1) * (1 - clamp((boca - 0.58) * 2.4, 0, 1)) : 0;
    const opAberta = boca > 0.48 ? clamp((boca - 0.48) * 2.2, 0, 1) : 0;
    const blinkCycle = tNow % 3.6;
    const opOlhos = (blinkCycle > 3.38 && blinkCycle < 3.55) ? Math.sin(((blinkCycle - 3.38) / 0.17) * Math.PI) : 0;
    const rotDeg = (Math.sin(tNow * 0.85) * 2.1 + Math.sin(tNow * 1.65) * 0.8).toFixed(2);
    const tx = (Math.sin(tNow * 0.72) * 2.4).toFixed(1);
    const ty = (Math.sin(tNow * 1.15) * 1.8).toFixed(1);
    // As camadas PNG da TV CGN têm ambos os ombros em x = 42.3%..100% e pivô do pescoço em 74.2%, 57.5%
    const wFull = Math.round(scalePx * 1.95);
    const hFull = Math.round(wFull * 0.5625);
    const cropLeft = Math.round(-wFull * 0.405);
    const boxW = Math.round(wFull * 0.595);
    const boxH = hFull;
    const imgStyle = 'position:absolute;left:' + cropLeft + 'px;top:0;width:' + wFull + 'px;height:' + hFull + 'px;max-width:none;pointer-events:none;';
    const headTransform = 'transform-origin:' + (wFull * 0.742 + cropLeft).toFixed(1) + 'px ' + (hFull * 0.575).toFixed(1) + 'px;transform:translate(' + tx + 'px,' + ty + 'px) rotate(' + rotDeg + 'deg);';
    return \`
      <div style="position:absolute;right:\${rightPx}px;bottom:\${bottomPx}px;width:\${boxW}px;height:\${boxH}px;overflow:hidden;z-index:68;pointer-events:none;filter:drop-shadow(0 10px 22px rgba(0,0,0,0.45))">
        <img src="\${av.corpo}" style="\${imgStyle}" />
        <div style="position:absolute;inset:0;\${headTransform}">
          <img src="\${av.cabeca}" style="\${imgStyle}" />
          \${av.bocaMeio && opMeio > 0.02 ? \`<img src="\${av.bocaMeio}" style="\${imgStyle}opacity:\${opMeio.toFixed(2)}" />\` : ''}
          \${av.bocaFalando && opAberta > 0.02 ? \`<img src="\${av.bocaFalando}" style="\${imgStyle}opacity:\${opAberta.toFixed(2)}" />\` : ''}
          \${av.olhos && opOlhos > 0.02 ? \`<img src="\${av.olhos}" style="\${imgStyle}opacity:\${opOlhos.toFixed(2)}" />\` : ''}
        </div>
      </div>\`;
  }
  const enterP = easeOutCubic(localT / 0.45);
  const popP = easeOutBack(localT / 0.50);

  // Subtle camera shake on stamp impact in final scene
  let shakeX = 0, shakeY = 0;
  if (cena.carimbo && localT >= 0.42 && localT <= 0.68) {
    const s = (1 - (localT - 0.42) / 0.26) * 7;
    shakeX = Math.sin(localT * 120) * s;
    shakeY = Math.cos(localT * 95) * s;
  }
  document.getElementById('stage').style.transform = \`translate(\${shakeX.toFixed(1)}px,\${shakeY.toFixed(1)}px)\`;

  // ===================== TEMPLATE 1 & 2: JORNAL ANOTADO & ARQUIVO ESCURO =====================
  if (tpl === 'jornal-anotado' || tpl === 'arquivo-escuro') {
    // Step-zoom cinematográfico na foto real (1.0 -> 1.16 -> 1.30)
    const step1 = easeOutCubic((localT - 0.1) / 0.35);
    const step2 = easeOutCubic((localT - sceneDur * 0.48) / 0.32);
    const zoom = 1.02 + step1 * 0.11 + step2 * 0.12 + localP * 0.04;
    const panX = (cena.idx % 2 === 0 ? -1 : 1) * (step2 * 18);
    const cardY = 128 + (1 - enterP) * 40;

    if (imgUri) {
      hero.innerHTML = \`
        <div style="position:absolute;left:36px;right:36px;top:\${cardY}px;height:520px;border-radius:8px;overflow:hidden;
          box-shadow:0 22px 48px rgba(0,0,0,0.42);border:6px solid \${T.paper};background:#111;opacity:\${enterP}">
          <img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover;filter:\${T.photoFilter};
            transform:scale(\${zoom.toFixed(3)}) translateX(\${panX.toFixed(1)}px);transform-origin:center center;" />
          <div style="position:absolute;inset:0;background:linear-gradient(to top, rgba(0,0,0,0.55) 0%, transparent 45%)"></div>
          <div style="position:absolute;bottom:14px;left:18px;right:18px;color:#fff;font-family:'Courier Prime',monospace;font-size:15px;opacity:0.9">
            REGISTRO • \${esc(cena.rotulo)}
          </div>
        </div>
      \`;
    }

    // Hand-drawn SVG circle + arrow pointing to photo
    const drawP = easeOutCubic((localT - 0.32) / 0.55);
    const dashLen = 680;
    const arrowLen = 220;
    const strokeCol = T.accent;
    svg.innerHTML = \`
      <svg width="\${WIDTH}" height="\${HEIGHT}" viewBox="0 0 \${WIDTH} \${HEIGHT}">
        <ellipse cx="360" cy="370" rx="145" ry="92" fill="none" stroke="\${strokeCol}" stroke-width="6"
          stroke-linecap="round" stroke-dasharray="\${dashLen}" stroke-dashoffset="\${(dashLen * (1 - drawP)).toFixed(1)}"
          transform="rotate(-5 360 370)" opacity="0.92" />
        <path d="M 190 675 Q 230 560 285 465" fill="none" stroke="\${strokeCol}" stroke-width="5.5"
          stroke-linecap="round" stroke-dasharray="\${arrowLen}" stroke-dashoffset="\${(arrowLen * (1 - easeOutCubic((localT - 0.52)/0.4))).toFixed(1)}" />
        <path d="M 262 475 L 288 462 L 292 490" fill="none" stroke="\${strokeCol}" stroke-width="5.5"
          stroke-linecap="round" stroke-linejoin="round" opacity="\${easeOutCubic((localT - 0.78)/0.18)}" />
      </svg>
    \`;

    // Torn paper banner with headline & keyword
    const bannerY = 665 + (1 - enterP) * 55;
    txt.innerHTML = \`
      <div class="torn-paper" style="position:absolute;left:34px;right:34px;top:\${bannerY}px;padding:30px 28px 34px;
        background:\${T.paper};color:\${T.ink};box-shadow:0 18px 40px rgba(0,0,0,0.34);opacity:\${enterP}">
        \${cena.palavraChave ? \`
          <div style="display:inline-block;background:\${T.accent};color:\${T.accentText};
            font-family:'Anton',sans-serif;font-size:38px;letter-spacing:0.03em;
            padding:4px 16px;margin-bottom:12px;transform:scale(\${(0.92 + popP * 0.08).toFixed(3)})">
            \${esc(cena.palavraChave)}
          </div>\` : ''}
        <div style="font-family:'Playfair Display',serif;font-weight:900;font-size:34px;line-height:1.18;color:\${T.ink}">
          \${esc(cena.titulo)}
        </div>
        \${cena.apoio ? \`<div style="margin-top:10px;font-family:'Inter',sans-serif;font-weight:700;font-size:21px;line-height:1.3;opacity:0.84">\${esc(cena.apoio)}</div>\` : ''}
      </div>
    \`;
  }

  // ===================== TEMPLATE 3: DOSSIÊ INVESTIGATIVO =====================
  else if (tpl === 'dossie') {
    const tilt = cena.idx % 2 === 0 ? -1.8 : 1.8;
    const photoScale = 1.0 + localP * 0.12;
    hero.innerHTML = \`
      <div style="position:absolute;left:46px;right:46px;top:\${132 + (1 - enterP) * 45}px;transform:rotate(\${tilt}deg);opacity:\${enterP}">
        <div class="tape" style="top:-16px;left:46px;transform:rotate(-8deg)"></div>
        <div class="tape" style="top:-16px;right:46px;transform:rotate(7deg)"></div>
        <div style="background:#FFFDF8;padding:14px 14px 38px;box-shadow:0 20px 44px rgba(0,0,0,0.26);border:1px solid rgba(0,0,0,0.12)">
          <div style="height:410px;overflow:hidden;background:#1c1917">
            \${imgUri ? \`<img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover;filter:\${T.photoFilter};transform:scale(\${photoScale.toFixed(3)})" />\` : ''}
          </div>
          <div style="margin-top:10px;display:flex;justify-content:space-between;font-family:'Courier Prime',monospace;font-size:16px;color:#44403c;font-weight:700">
            <span>PROVA \${cena.idx + 1} DE \${cena.total}</span>
            <span>CENTRAL GOIANO</span>
          </div>
        </div>
      </div>
    \`;

    // Red investigation thread SVG
    const threadP = easeOutCubic((localT - 0.25) / 0.5);
    svg.innerHTML = \`
      <svg width="\${WIDTH}" height="\${HEIGHT}" viewBox="0 0 \${WIDTH} \${HEIGHT}">
        <circle cx="92" cy="146" r="10" fill="#B91C1C" stroke="#FFF" stroke-width="3" />
        <circle cx="628" cy="642" r="10" fill="#B91C1C" stroke="#FFF" stroke-width="3" />
        <path d="M 92 146 C 240 280, 480 460, 628 642" fill="none" stroke="#B91C1C" stroke-width="4"
          stroke-dasharray="850" stroke-dashoffset="\${(850 * (1 - threadP)).toFixed(1)}" opacity="0.82" />
      </svg>
    \`;

    // Typewriter evidence card
    const cardTop = 628 + (1 - enterP) * 50;
    const camposHtml = (cena.campos && cena.campos.length)
      ? cena.campos.map((cp, ci) => {
          const cpP = easeOutCubic((localT - (0.25 + ci * 0.25)) / 0.3);
          return \`<div style="margin-top:8px;opacity:\${cpP};transform:translateX(\${((1-cpP)*-18).toFixed(1)}px);
            font-family:'Courier Prime',monospace;font-size:20px;display:flex;gap:8px">
            <span style="color:#B91C1C;font-weight:700">▸ \${esc(cp.rotulo || '')}:</span>
            <span style="color:#181818;font-weight:700">\${esc(cp.valor || '')}</span>
          </div>\`;
        }).join('')
      : (cena.apoio ? \`<div style="margin-top:10px;font-family:'Courier Prime',monospace;font-size:21px;line-height:1.35;color:#292524">\${esc(cena.apoio)}</div>\` : '');

    const stampP = cena.carimbo ? easeOutBack((localT - 0.42) / 0.24) : 0;
    txt.innerHTML = \`
      <div style="position:absolute;left:40px;right:40px;top:\${cardTop}px;background:#FAF5E8;
        border:2px solid #1C1917;border-top:8px solid #B91C1C;padding:24px 26px;
        box-shadow:0 16px 36px rgba(0,0,0,0.22);opacity:\${enterP}">
        <div style="font-family:'Anton',sans-serif;font-size:40px;line-height:1.06;color:#181818;text-transform:uppercase">
          \${esc(cena.palavraChave || cena.titulo)}
        </div>
        \${cena.palavraChave && cena.titulo ? \`<div style="margin-top:8px;font-family:'Inter',sans-serif;font-weight:800;font-size:24px;line-height:1.25;color:#292524">\${esc(cena.titulo)}</div>\` : ''}
        \${camposHtml}
      </div>
      \${cena.carimbo && localT >= 0.40 ? \`
        <div style="position:absolute;right:54px;top:520px;z-index:75;
          border:7px solid #B91C1C;color:#B91C1C;padding:8px 20px;border-radius:8px;
          font-family:'Anton',sans-serif;font-size:40px;letter-spacing:0.08em;
          background:rgba(250,245,232,0.92);
          transform:rotate(-11deg) scale(\${(1.5 - 0.5 * clamp(stampP, 0, 1.15)).toFixed(3)});opacity:\${clamp(stampP)}">
          \${esc(cena.carimbo)}
        </div>\` : ''}
    \`;
  }

  // ===================== TEMPLATE 4: NOTÍCIA EM NÚMEROS =====================
  else if (tpl === 'em-numeros') {
    const parsedNum = parseNumeric(cena.numero);
    const numDisplay = parsedNum ? formatNumeric(parsedNum, (localT - 0.1) / 0.85) : (cena.numero || String(cena.idx + 1));
    const hasBars = cena.barras && cena.barras.length >= 2;
    const maxVal = hasBars ? Math.max(...cena.barras.map(b => Number(b.valor) || 1), 1) : 1;

    hero.innerHTML = imgUri ? \`
      <div style="position:absolute;left:42px;right:42px;top:124px;height:300px;border-radius:16px;overflow:hidden;
        box-shadow:0 16px 34px rgba(0,0,0,0.18);opacity:\${enterP}">
        <img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover;filter:\${T.photoFilter};transform:scale(\${(1 + localP*0.1).toFixed(3)})" />
        <div style="position:absolute;inset:0;background:linear-gradient(to top, rgba(0,0,0,0.6), transparent 60%)"></div>
      </div>
    \` : '';

    const topBox = imgUri ? 448 : 220;
    const barsHtml = hasBars ? \`
      <div style="margin-top:20px;display:flex;flex-direction:column;gap:14px">
        \${cena.barras.map((b, bi) => {
          const bp = easeOutCubic((localT - (0.3 + bi * 0.18)) / 0.55);
          const pct = clamp((Number(b.valor) || 0) / maxVal) * 100 * bp;
          const col = bi === 0 ? '#DC2626' : '#1E293B';
          return \`<div>
            <div style="display:flex;justify-content:space-between;font-size:19px;font-weight:800;margin-bottom:5px;color:#181818">
              <span>\${esc(b.rotulo || '')}</span>
              <span style="color:\${col}">\${esc(b.texto || b.valor || '')}</span>
            </div>
            <div style="height:22px;background:#E2E8F0;border-radius:8px;overflow:hidden">
              <div style="height:100%;width:\${pct.toFixed(1)}%;background:\${col};border-radius:8px"></div>
            </div>
          </div>\`;
        }).join('')}
      </div>
    \` : '';

    txt.innerHTML = \`
      <div style="position:absolute;left:42px;right:42px;top:\${topBox + (1 - enterP) * 35}px;
        background:#FFFFFF;border-radius:20px;padding:28px 28px 30px;
        border:2px solid #E2E8F0;border-left:10px solid #DC2626;
        box-shadow:0 18px 40px rgba(0,0,0,0.12);opacity:\${enterP}">
        \${cena.numero ? \`
          <div style="font-family:'Anton',sans-serif;font-size:92px;line-height:0.95;color:#DC2626;letter-spacing:-0.01em">
            \${esc(numDisplay)}
          </div>
          \${cena.numeroLabel ? \`<div style="font-family:'Courier Prime',monospace;font-size:19px;font-weight:700;color:#475569;text-transform:uppercase;margin:6px 0 12px">\${esc(cena.numeroLabel)}</div>\` : ''}
        \` : ''}
        <div style="font-family:'Inter',sans-serif;font-weight:900;font-size:30px;line-height:1.18;color:#0F172A">
          \${esc(cena.titulo)}
        </div>
        \${cena.apoio ? \`<div style="margin-top:8px;font-size:21px;font-weight:600;color:#334155;line-height:1.3">\${esc(cena.apoio)}</div>\` : ''}
        \${barsHtml}
      </div>
    \`;
  }

  // ===================== TEMPLATE 5: CADERNO CORRIGIDO =====================
  else if (tpl === 'caderno') {
    const hiP = easeOutCubic((localT - 0.30) / 0.55);
    const stampP = cena.carimbo ? easeOutBack((localT - 0.45) / 0.25) : 0;

    if (imgUri) {
      hero.innerHTML = \`
        <div style="position:absolute;left:88px;right:44px;top:\${132 + (1 - enterP) * 35}px;transform:rotate(-1.2deg);opacity:\${enterP}">
          <div class="tape" style="top:-14px;left:38%;transform:rotate(3deg)"></div>
          <div style="background:#FFF;padding:12px;border:2px solid #CBD5E1;box-shadow:0 14px 32px rgba(0,0,0,0.18)">
            <div style="height:375px;overflow:hidden">
              <img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover;transform:scale(\${(1 + localP*0.1).toFixed(3)})" />
            </div>
          </div>
        </div>
      \`;
    }

    const lineLen = 520;
    const penP = easeOutCubic((localT - 0.42) / 0.45);
    svg.innerHTML = \`
      <svg width="\${WIDTH}" height="\${HEIGHT}" viewBox="0 0 \${WIDTH} \${HEIGHT}">
        <path d="M 92 720 Q 340 710 640 722" fill="none" stroke="#DC2626" stroke-width="5"
          stroke-linecap="round" stroke-dasharray="\${lineLen}" stroke-dashoffset="\${(lineLen * (1 - penP)).toFixed(1)}" />
      </svg>
    \`;

    txt.innerHTML = \`
      <div style="position:absolute;left:90px;right:42px;top:\${560 + (1 - enterP) * 35}px;opacity:\${enterP}">
        \${cena.palavraChave ? \`
          <div style="position:relative;display:inline-block;margin-bottom:14px">
            <div style="position:absolute;inset:6px -6px 2px -6px;background:#FDE047;width:\${(hiP * 105).toFixed(1)}%;z-index:-1;transform:rotate(-1deg)"></div>
            <span style="font-family:'Anton',sans-serif;font-size:44px;color:#0F172A;letter-spacing:0.02em">\${esc(cena.palavraChave)}</span>
          </div>
        \` : ''}
        <div style="font-family:'Inter',sans-serif;font-weight:900;font-size:31px;line-height:1.22;color:#0F172A">
          \${esc(cena.titulo)}
        </div>
        \${cena.apoio ? \`<div style="margin-top:14px;font-family:'Caveat',cursive;font-weight:700;font-size:34px;line-height:1.15;color:#B91C1C">\${esc(cena.apoio)}</div>\` : ''}
      </div>
      \${cena.carimbo && localT >= 0.42 ? \`
        <div style="position:absolute;right:46px;top:460px;border:6px solid #DC2626;color:#DC2626;
          padding:6px 18px;border-radius:8px;font-family:'Anton',sans-serif;font-size:36px;
          background:rgba(255,253,247,0.92);transform:rotate(8deg) scale(\${(1.4 - 0.4 * clamp(stampP, 0, 1.1)).toFixed(3)});opacity:\${clamp(stampP)}">
          \${esc(cena.carimbo)}
        </div>\` : ''}
    \`;
  }

  // ===================== TEMPLATE 6: REPORTAGEM EDITORIAL (CGN PRIME) =====================
  else if (tpl === 'editorial') {
    const zoom = 1.03 + localP * 0.14;
    if (imgUri) {
      hero.innerHTML = \`
        <div style="position:absolute;left:0;right:0;top:116px;height:560px;overflow:hidden;opacity:\${enterP}">
          <img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover;filter:\${T.photoFilter};transform:scale(\${zoom.toFixed(3)})" />
          <div style="position:absolute;inset:0;background:linear-gradient(to top, #F2EFE7 0%, rgba(242,239,231,0.18) 38%, transparent 100%)"></div>
        </div>
      \`;
    }
    txt.innerHTML = \`
      <div style="position:absolute;left:42px;right:42px;top:\${605 + (1 - enterP) * 42}px;opacity:\${enterP}">
        <div style="display:inline-block;background:#DC2626;color:#FFF;padding:6px 16px;border-radius:4px;
          font-family:'Inter',sans-serif;font-weight:900;font-size:18px;letter-spacing:0.08em;margin-bottom:14px">
          \${esc(cena.palavraChave || cena.rotulo)}
        </div>
        <div style="font-family:'Playfair Display',serif;font-weight:900;font-size:40px;line-height:1.12;color:#111111">
          \${esc(cena.titulo)}
        </div>
        \${cena.apoio ? \`<div style="margin-top:12px;font-family:'Inter',sans-serif;font-weight:700;font-size:22px;line-height:1.32;color:#334155">\${esc(cena.apoio)}</div>\` : ''}
      </div>
    \`;
  }

  // ===================== CRIATIVO 1 & ÂNCORA TV CGN: SEU AVATAR RECORTADO (CORPO + CABEÇA + BOCA) =====================
  else if (tpl === 'apresentador-2d' || tpl === 'apresentador-cgn') {
    const boardY = 124 + (1 - enterP) * 35;
    hero.innerHTML = \`
      <div style="position:absolute;left:34px;right:34px;top:\${boardY}px;background:\${T.paper};border:3px solid \${T.accent};
        border-radius:22px;padding:22px;box-shadow:0 22px 48px rgba(0,0,0,0.45);opacity:\${enterP}">
        \${imgUri ? \`<div style="height:325px;border-radius:14px;overflow:hidden;margin-bottom:16px"><img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover;transform:scale(\${(1+localP*0.1).toFixed(3)})" /></div>\` : ''}
        <div style="display:inline-block;background:\${T.accent};color:\${T.accentText};font-family:'Anton',sans-serif;font-size:34px;padding:4px 16px;border-radius:8px;margin-bottom:10px">
          \${esc(cena.palavraChave || cena.rotulo)}
        </div>
        <div style="font-family:'Inter',sans-serif;font-weight:900;font-size:33px;line-height:1.18;color:#F8FAFC;max-width:74%">
          \${esc(cena.titulo)}
        </div>
        \${cena.apoio ? \`<div style="margin-top:10px;font-size:21px;font-weight:600;color:#CBD5E1;line-height:1.3">\${esc(cena.apoio)}</div>\` : ''}
      </div>
      \${renderAncoraRecortado(t, 0, 0, 390)}
    \`;
  }

  // ===================== RECORTE DE JORNAL (FOLHA CORTADA) =====================
  else if (tpl === 'recorte-jornal') {
    const hiP = easeOutCubic((localT - 0.3) / 0.55);
    hero.innerHTML = \`
      <div class="torn-paper" style="position:absolute;left:30px;right:30px;top:\${122 + (1 - enterP) * 35}px;background:#FAF6EC;padding:26px 24px 30px;
        box-shadow:0 22px 48px rgba(0,0,0,0.34);opacity:\${enterP};transform:rotate(\${cena.idx % 2 === 0 ? -0.9 : 0.9}deg)">
        <div style="border-bottom:4px double #181818;padding-bottom:8px;margin-bottom:16px;display:flex;justify-content:space-between;font-family:'Playfair Display',serif;font-weight:900;font-size:20px;color:#181818">
          <span>EDIÇÃO ESPECIAL</span><span>\${esc(cena.rotulo)}</span>
        </div>
        \${imgUri ? \`<div style="height:365px;overflow:hidden;border:2px solid #181818;margin-bottom:16px"><img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover;filter:contrast(1.1) sepia(0.14);transform:scale(\${(1.02 + localP*0.12).toFixed(3)})" /></div>\` : ''}
        <div style="position:relative;display:inline-block;margin-bottom:10px">
          <div style="position:absolute;inset:4px -6px 0 -6px;background:#FDE047;width:\${(hiP * 105).toFixed(1)}%;z-index:0"></div>
          <span style="position:relative;z-index:1;font-family:'Anton',sans-serif;font-size:40px;color:#111">\${esc(cena.palavraChave || 'MANCHETE')}</span>
        </div>
        <div style="font-family:'Playfair Display',serif;font-weight:900;font-size:35px;line-height:1.14;color:#111">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:10px;font-size:21px;font-weight:600;color:#334155;line-height:1.3">\${esc(cena.apoio)}</div>\` : ''}
      </div>
    \`;
  }

  // ===================== ESPORTE / PLACAR CRAC =====================
  else if (tpl === 'esporte-placar') {
    hero.innerHTML = imgUri ? \`
      <div style="position:absolute;left:32px;right:32px;top:126px;height:440px;border-radius:16px;overflow:hidden;border:4px solid #FACC15;box-shadow:0 20px 44px rgba(0,0,0,0.5);opacity:\${enterP}">
        <img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover;transform:scale(\${(1.02 + localP*0.12).toFixed(3)})" />
        <div style="position:absolute;inset:0;background:linear-gradient(to top,rgba(2,44,34,0.82),transparent 52%)"></div>
      </div>\` : '';
    txt.innerHTML = \`
      <div style="position:absolute;left:34px;right:34px;top:\${imgUri ? 592 : 290}px;background:#064E3B;border:3px solid #FACC15;
        border-radius:18px;padding:26px;box-shadow:0 18px 40px rgba(0,0,0,0.45);opacity:\${enterP}">
        <div style="display:inline-block;background:#FACC15;color:#052E16;font-family:'Anton',sans-serif;font-size:36px;padding:4px 16px;border-radius:6px;margin-bottom:10px">
          ⚽ \${esc(cena.numero || cena.palavraChave || 'PLACAR')}
        </div>
        <div style="font-family:'Anton',sans-serif;font-size:44px;line-height:1.08;color:#FFFFFF;text-transform:uppercase">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:10px;font-size:22px;font-weight:700;color:#BBF7D0">\${esc(cena.apoio)}</div>\` : ''}
      </div>
    \`;
  }

  // ===================== PLANTÃO URGENTE =====================
  else if (tpl === 'plantao-urgente') {
    const pulse = 0.68 + Math.abs(Math.sin(t * 7)) * 0.32;
    hero.innerHTML = imgUri ? \`
      <div style="position:absolute;left:0;right:0;top:114px;height:520px;overflow:hidden;opacity:\${enterP}">
        <img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover;transform:scale(\${(1.02 + localP*0.12).toFixed(3)})" />
        <div style="position:absolute;inset:0;background:linear-gradient(to top,#120406 0%,transparent 55%)"></div>
      </div>\` : '';
    txt.innerHTML = \`
      <div style="position:absolute;left:36px;right:36px;top:565px;background:#DC2626;color:#FFF;padding:10px 20px;border-radius:8px 8px 0 0;
        font-family:'Anton',sans-serif;font-size:32px;letter-spacing:0.06em;opacity:\${pulse.toFixed(2)}">🚨 PLANTÃO URGENTE</div>
      <div style="position:absolute;left:36px;right:36px;top:625px;background:#1C090C;border:3px solid #DC2626;border-top:none;
        padding:24px;border-radius:0 0 14px 14px;color:#FFF;opacity:\${enterP}">
        <div style="font-weight:900;font-size:36px;line-height:1.14">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:10px;font-size:22px;color:#FECACA;font-weight:600">\${esc(cena.apoio)}</div>\` : ''}
      </div>
    \`;
  }

  // ===================== 2 PESSOAS / PODCAST (COM FOTO PESSOA 1 E FOTO PESSOA 2) =====================
  else if (tpl === 'dialogo-dupla') {
    const vezA = cena.idx % 2 === 0;
    const pA = vezA ? (1 + Math.abs(Math.sin(t * 11)) * 0.04) : 0.93;
    const pB = !vezA ? (1 + Math.abs(Math.sin(t * 11)) * 0.04) : 0.93;
    const f1 = CFG.fotoPessoa1Uri || '';
    const f2 = CFG.fotoPessoa2Uri || '';
    txt.innerHTML = \`
      <div style="position:absolute;left:38px;right:38px;top:138px;display:flex;justify-content:space-around;align-items:center;gap:20px">
        <div style="text-align:center;transform:scale(\${pA.toFixed(3)});opacity:\${vezA ? 1 : 0.55}">
          <div style="width:215px;height:215px;border-radius:50%;border:6px solid \${vezA ? '#A855F7' : '#475569'};overflow:hidden;background:#1e293b;display:flex;align-items:center;justify-content:center;font-size:78px;box-shadow:0 16px 34px rgba(0,0,0,0.45)">
            \${f1 ? \`<img src="\${f1}" style="width:100%;height:100%;object-fit:cover;object-position:center 20%" />\` : '🎙️'}
          </div>
          <div style="margin-top:10px;font-weight:900;font-size:20px;color:#fff">\${vezA ? '🔊 FALANDO' : 'OUVINDO'}</div>
        </div>
        <div style="text-align:center;transform:scale(\${pB.toFixed(3)});opacity:\${!vezA ? 1 : 0.55}">
          <div style="width:215px;height:215px;border-radius:50%;border:6px solid \${!vezA ? '#38BDF8' : '#475569'};overflow:hidden;background:linear-gradient(135deg,#0284C7,#7C3AED);display:flex;align-items:center;justify-content:center;font-size:78px;box-shadow:0 16px 34px rgba(0,0,0,0.45)">
            \${f2 ? \`<img src="\${f2}" style="width:100%;height:100%;object-fit:cover;object-position:center 20%" />\` : '🗣️'}
          </div>
          <div style="margin-top:10px;font-weight:900;font-size:20px;color:#fff">\${!vezA ? '🔊 RESPONDENDO' : 'CONVIDADO'}</div>
        </div>
      </div>
      <div style="position:absolute;left:38px;right:38px;top:\${430 + (1 - enterP) * 30}px;background:#1E1B4B;border:3px solid \${vezA ? '#A855F7' : '#38BDF8'};
        border-radius:22px;padding:28px;color:#fff;opacity:\${enterP}">
        <div style="display:inline-block;background:\${vezA ? '#A855F7' : '#38BDF8'};color:#fff;padding:5px 16px;border-radius:8px;font-weight:900;font-size:20px;margin-bottom:14px">
          \${esc(cena.palavraChave || (vezA ? 'PERGUNTA' : 'RESPOSTA'))}
        </div>
        <div style="font-weight:900;font-size:36px;line-height:1.18">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:12px;font-size:23px;color:#DDD6FE;line-height:1.3">\${esc(cena.apoio)}</div>\` : ''}
      </div>
    \`;
  }

  // ===================== CHAT / CONVERSA WHATSAPP =====================
  else if (tpl === 'chat-conversa') {
    const b1 = easeOutCubic((localT - 0.1) / 0.35);
    const b2 = easeOutCubic((localT - 0.7) / 0.35);
    txt.innerHTML = \`
      <div style="position:absolute;left:36px;right:36px;top:138px;display:flex;flex-direction:column;gap:22px">
        <div style="align-self:flex-start;max-width:85%;background:#202C33;color:#E9EDEF;padding:22px 24px;border-radius:0 22px 22px 22px;
          font-size:28px;font-weight:700;line-height:1.25;opacity:\${b1};transform:translateY(\${((1 - b1) * 24).toFixed(1)}px)">
          <div style="font-size:15px;color:#25D366;font-weight:900;margin-bottom:6px">\${esc(cena.rotulo)}</div>\${esc(cena.titulo)}
        </div>
        <div style="align-self:flex-end;max-width:85%;background:#005C4B;color:#FFF;padding:22px 24px;border-radius:22px 0 22px 22px;
          font-size:27px;font-weight:700;line-height:1.25;opacity:\${b2};transform:translateY(\${((1 - b2) * 24).toFixed(1)}px)">
          <div style="font-size:15px;color:#86EFAC;font-weight:900;margin-bottom:6px">\${esc(cena.palavraChave || 'RESPOSTA')}</div>\${esc(cena.apoio || 'Olha esse detalhe importante!')}
        </div>
      </div>
    \`;
  }

  // ===================== TELEJORNAL BROADCAST =====================
  else if (tpl === 'telejornal') {
    const tickX = -((t * 140) % 900);
    hero.innerHTML = imgUri ? \`
      <div style="position:absolute;inset:0;overflow:hidden"><img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover;transform:scale(\${(1.03+localP*0.12).toFixed(3)})" />
      <div style="position:absolute;inset:0;background:linear-gradient(to top,rgba(10,25,47,0.95) 26%,rgba(10,25,47,0.22) 60%,rgba(10,25,47,0.5) 100%)"></div></div>\` : '';
    txt.innerHTML = \`
      <div style="position:absolute;left:34px;right:34px;bottom:250px;opacity:\${enterP};transform:translateY(\${((1-enterP)*30).toFixed(1)}px)">
        <div style="display:inline-flex;align-items:center;gap:10px;background:#DC2626;color:#FFF;padding:6px 18px;font-family:'Anton',sans-serif;font-size:26px;letter-spacing:0.06em">
          ● AO VIVO · \${esc(cena.rotulo)}
        </div>
        <div style="background:rgba(10,25,47,0.94);border-left:10px solid #DC2626;padding:24px;color:#FFF;box-shadow:0 16px 36px rgba(0,0,0,0.5)">
          <div style="font-weight:900;font-size:38px;line-height:1.14">\${esc(cena.titulo)}</div>
          \${cena.apoio ? \`<div style="margin-top:10px;font-size:22px;color:#93C5FD;font-weight:700">\${esc(cena.apoio)}</div>\` : ''}
        </div>
        <div style="background:#1E3A8A;color:#FFF;padding:8px 0;overflow:hidden;white-space:nowrap;font-family:'Courier Prime',monospace;font-size:18px;font-weight:700">
          <div style="display:inline-block;transform:translateX(\${tickX.toFixed(0)}px)">PLANTÃO DE NOTÍCIAS • ACOMPANHE AS ATUALIZAÇÕES EM TEMPO REAL • \${esc(CFG.perfilHandle || '@CENTRALGOIANO')} • PLANTÃO DE NOTÍCIAS •</div>
        </div>
      </div>\`;
  }

  // ===================== CINEJORNAL ANOS 20 =====================
  else if (tpl === 'cinejornal-20') {
    const flick = 0.92 + Math.sin(t * 47) * 0.08;
    hero.innerHTML = imgUri ? \`
      <div style="position:absolute;left:54px;right:54px;top:150px;height:430px;border:6px double #C8A96E;overflow:hidden;opacity:\${(enterP*flick).toFixed(2)}">
        <img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover;filter:grayscale(1) sepia(0.38) contrast(1.28);transform:scale(\${(1.02+localP*0.1).toFixed(3)})" />
      </div>\` : '';
    txt.innerHTML = \`
      <div style="position:absolute;inset:24px;border:4px double #C8A96E;pointer-events:none;opacity:0.7"></div>
      <div style="position:absolute;left:56px;right:56px;top:\${imgUri ? 615 : 320}px;text-align:center;color:#EFE5D1;opacity:\${(enterP*flick).toFixed(2)}">
        <div style="font-family:'Playfair Display',serif;font-size:24px;letter-spacing:0.22em;color:#C8A96E;margin-bottom:14px">✦ \${esc(cena.palavraChave || 'EDIÇÃO HISTÓRICA')} ✦</div>
        <div style="font-family:'Playfair Display',serif;font-weight:900;font-size:40px;line-height:1.15">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:14px;font-family:'Playfair Display',serif;font-style:italic;font-size:24px;color:#D6C5A5">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }

  // ===================== NOTÍCIA TELA CHEIA LEGENDADA =====================
  else if (tpl === 'noticia-legendada') {
    hero.innerHTML = imgUri ? \`
      <div style="position:absolute;inset:0;overflow:hidden"><img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover;transform:scale(\${(1.04+localP*0.15).toFixed(3)})" />
      <div style="position:absolute;inset:0;background:linear-gradient(to bottom,rgba(0,0,0,0.75) 0%,rgba(0,0,0,0.12) 40%,rgba(0,0,0,0.82) 100%)"></div></div>\` : '';
    txt.innerHTML = \`
      <div style="position:absolute;left:36px;right:36px;top:142px;text-align:center;opacity:\${enterP};transform:scale(\${(0.95+enterP*0.05).toFixed(3)})">
        <div style="display:inline-block;background:#FACC15;color:#111;font-family:'Anton',sans-serif;font-size:32px;padding:4px 18px;border-radius:6px;margin-bottom:12px">\${esc(cena.palavraChave || cena.rotulo)}</div>
        <div style="font-family:'Anton',sans-serif;font-size:48px;line-height:1.06;color:#FFF;text-shadow:0 6px 24px rgba(0,0,0,0.95);text-transform:uppercase">\${esc(cena.titulo)}</div>
      </div>\`;
  }

  // ===================== QUADRO BRANCO (CANETA) =====================
  else if (tpl === 'quadro-branco') {
    const dp = easeOutCubic((localT - 0.2) / 0.65);
    svg.innerHTML = \`<svg width="\${WIDTH}" height="\${HEIGHT}" viewBox="0 0 \${WIDTH} \${HEIGHT}">
      <rect x="24" y="96" width="672" height="920" rx="16" fill="#FFFFFF" stroke="#CBD5E1" stroke-width="6" />
      <path d="M 70 430 Q 360 416 650 434" fill="none" stroke="#2563EB" stroke-width="6" stroke-linecap="round" stroke-dasharray="600" stroke-dashoffset="\${(600*(1-dp)).toFixed(1)}" />
      <circle cx="96" cy="510" r="24" fill="none" stroke="#DC2626" stroke-width="5" stroke-dasharray="160" stroke-dashoffset="\${(160*(1-dp)).toFixed(1)}" />
    </svg>\`;
    txt.innerHTML = \`
      \${imgUri ? \`<div style="position:absolute;left:80px;right:80px;top:132px;height:260px;border-radius:10px;overflow:hidden;border:3px solid #2563EB;opacity:\${enterP}"><img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover" /></div>\` : ''}
      <div style="position:absolute;left:70px;right:70px;top:\${imgUri ? 460 : 260}px;opacity:\${enterP}">
        <div style="font-family:'Caveat',cursive;font-weight:700;font-size:54px;color:#DC2626;line-height:1.05;margin-bottom:14px">\${esc(cena.palavraChave || ('PASSO ' + (cena.idx+1)))}</div>
        <div style="font-family:'Inter',sans-serif;font-weight:900;font-size:36px;color:#18181B;line-height:1.18">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:16px;font-family:'Caveat',cursive;font-size:38px;color:#2563EB;line-height:1.15">→ \${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }

  // ===================== APP DE NOTAS VIOLETA =====================
  else if (tpl === 'app-notas') {
    const chkP = localP > 0.35;
    txt.innerHTML = \`
      <div style="position:absolute;left:36px;right:36px;top:134px;bottom:245px;background:#1C1929;border:2px solid rgba(139,92,246,0.55);
        border-radius:22px;padding:26px;box-shadow:0 0 60px rgba(139,92,246,0.22);opacity:\${enterP}">
        <div style="display:flex;gap:8px;margin-bottom:20px"><span style="width:14px;height:14px;border-radius:50%;background:#EF4444"></span><span style="width:14px;height:14px;border-radius:50%;background:#F59E0B"></span><span style="width:14px;height:14px;border-radius:50%;background:#22C55E"></span><span style="margin-left:auto;font-family:'Courier Prime',monospace;font-size:16px;color:#A78BFA">notas.md</span></div>
        <div style="font-weight:900;font-size:40px;color:#C4B5FD;line-height:1.12;margin-bottom:18px"># \${esc(cena.palavraChave || cena.rotulo)}</div>
        <div style="display:flex;align-items:flex-start;gap:14px;background:rgba(139,92,246,0.14);border-left:5px solid #8B5CF6;padding:20px;border-radius:12px;margin-bottom:18px">
          <div style="width:32px;height:32px;border-radius:8px;background:\${chkP ? '#8B5CF6' : 'transparent'};border:3px solid #A78BFA;display:flex;align-items:center;justify-content:center;color:#fff;font-weight:900;flex-shrink:0">\${chkP ? '✓' : ''}</div>
          <div style="font-size:30px;font-weight:800;color:#F3F0FF;line-height:1.2">\${esc(cena.titulo)}</div>
        </div>
        \${cena.apoio ? \`<div style="font-size:24px;color:#DDD6FE;line-height:1.35;padding:0 6px">• \${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }

  // ===================== JANELINHAS PIXEL RETRÔ =====================
  else if (tpl === 'janelinhas-pixel') {
    txt.innerHTML = \`
      <div style="position:absolute;left:40px;right:40px;top:\${150 + (1-enterP)*30}px;background:#FFFDF8;border:4px solid #18181B;box-shadow:12px 12px 0px #18181B;opacity:\${enterP}">
        <div style="background:#2563EB;color:#FFF;padding:10px 16px;border-bottom:4px solid #18181B;display:flex;justify-content:space-between;align-items:center;font-family:'Courier Prime',monospace;font-weight:700;font-size:20px">
          <span>■ \${esc(cena.rotulo)}.EXE</span><span>[ _ ] [ □ ] [ X ]</span>
        </div>
        <div style="padding:26px">
          \${imgUri ? \`<div style="height:310px;border:3px solid #18181B;margin-bottom:18px;overflow:hidden"><img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover" /></div>\` : ''}
          <div style="display:inline-block;background:#FDE047;border:3px solid #18181B;padding:4px 14px;font-family:'Courier Prime',monospace;font-weight:700;font-size:26px;color:#18181B;margin-bottom:12px">\${esc(cena.palavraChave || 'ALERTA')}</div>
          <div style="font-family:'Courier Prime',monospace;font-weight:700;font-size:32px;line-height:1.18;color:#18181B">\${esc(cena.titulo)}</div>
          \${cena.apoio ? \`<div style="margin-top:12px;font-family:'Inter',sans-serif;font-weight:700;font-size:22px;color:#3F3F46">\${esc(cena.apoio)}</div>\` : ''}
        </div>
      </div>\`;
  }

  // ===================== GIBI POP / RETÍCULA =====================
  else if (tpl === 'gibi-pop') {
    txt.innerHTML = \`
      <div style="position:absolute;inset:0;background-image:radial-gradient(rgba(239,68,68,0.22) 2.5px,transparent 0);background-size:16px 16px;pointer-events:none"></div>
      <div style="position:absolute;left:36px;right:36px;top:145px;background:#FFF;border:6px solid #111;box-shadow:14px 14px 0 #111;padding:26px;transform:rotate(\${cena.idx%2===0?-1.5:1.5}deg);opacity:\${enterP}">
        <div style="display:inline-block;background:#EF4444;color:#FFF;border:4px solid #111;padding:6px 18px;font-family:'Anton',sans-serif;font-size:38px;transform:rotate(-3deg);margin-bottom:14px">\${esc(cena.palavraChave || 'POW!')}</div>
        \${imgUri ? \`<div style="height:310px;border:5px solid #111;margin-bottom:16px;overflow:hidden"><img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover;filter:contrast(1.2) saturate(1.3)" /></div>\` : ''}
        <div style="font-family:'Anton',sans-serif;font-size:44px;line-height:1.06;color:#111;text-transform:uppercase">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:14px;background:#FEF08A;border:3px solid #111;border-radius:18px;padding:12px 16px;font-weight:900;font-size:22px;color:#111">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }

  // ===================== TRILHA DE PASSOS PONTILHADA =====================
  else if (tpl === 'trilha-pontilhada') {
    const stepsHtml = [0, 1, 2, 3].map(si => {
      const done = si < cena.idx;
      const cur = si === cena.idx;
      return \`<div style="display:flex;align-items:center;gap:16px;opacity:\${cur ? 1 : (done ? 0.72 : 0.35)}">
        <div style="width:52px;height:52px;border-radius:50%;background:\${cur ? '#4F46E5' : (done ? '#10B981' : '#E2E8F0')};color:\${cur||done?'#FFF':'#475569'};display:flex;align-items:center;justify-content:center;font-weight:900;font-size:24px;flex-shrink:0">\${done ? '✓' : (si + 1)}</div>
        <div style="font-weight:800;font-size:24px;color:#1E293B">\${cur ? esc(cena.palavraChave || ('ETAPA ' + (si+1))) : (done ? 'Concluído' : 'Próximo passo')}</div>
      </div>\`;
    }).join('');
    txt.innerHTML = \`
      <div style="position:absolute;inset:0;background-image:radial-gradient(rgba(99,102,241,0.22) 1.5px,transparent 0);background-size:22px 22px"></div>
      <div style="position:absolute;left:42px;right:42px;top:145px;display:flex;flex-direction:column;gap:16px;background:#FFF;padding:24px;border-radius:20px;border:2px solid #E2E8F0;box-shadow:0 12px 28px rgba(0,0,0,0.08)">\${stepsHtml}</div>
      <div style="position:absolute;left:42px;right:42px;top:\${520+(1-enterP)*30}px;background:#4F46E5;color:#FFF;padding:28px;border-radius:20px;box-shadow:0 18px 36px rgba(79,70,229,0.3);opacity:\${enterP}">
        <div style="font-weight:900;font-size:36px;line-height:1.15">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:12px;font-size:23px;color:#E0E7FF;font-weight:600">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }

  // ===================== PAINEL + MEDIDOR VERDE =====================
  else if (tpl === 'celular-painel') {
    const ang = -75 + easeOutCubic(localT / 0.8) * 140;
    svg.innerHTML = \`<svg width="320" height="190" viewBox="0 0 320 190" style="position:absolute;left:200px;top:145px">
      <path d="M 30 165 A 130 130 0 0 1 290 165" fill="none" stroke="#134E4A" stroke-width="24" stroke-linecap="round" />
      <path d="M 30 165 A 130 130 0 0 1 290 165" fill="none" stroke="#10B981" stroke-width="24" stroke-linecap="round" stroke-dasharray="410" stroke-dashoffset="\${(410*(1-easeOutCubic(localT/0.8)*0.82)).toFixed(1)}" />
      <g transform="rotate(\${ang.toFixed(1)} 160 165)"><line x1="160" y1="165" x2="160" y2="56" stroke="#FACC15" stroke-width="8" stroke-linecap="round" /><circle cx="160" cy="165" r="14" fill="#FACC15" /></g>
    </svg>\`;
    txt.innerHTML = \`
      <div style="position:absolute;left:40px;right:40px;top:350px;background:#0A2E24;border:3px solid #10B981;border-radius:22px;padding:28px;color:#ECFDF5;opacity:\${enterP}">
        <div style="font-family:'Courier Prime',monospace;font-size:24px;color:#34D399;font-weight:700;margin-bottom:8px">▲ \${esc(cena.numero || cena.palavraChave || 'INDICADOR')}</div>
        <div style="font-weight:900;font-size:38px;line-height:1.15">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:12px;font-size:23px;color:#A7F3D0">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }

  // ===================== BRUTALISTA MONO =====================
  else if (tpl === 'brutalista-mono') {
    txt.innerHTML = \`
      <div style="position:absolute;left:36px;right:36px;top:150px;border:5px solid #000;padding:28px;background:#FFF;opacity:\${enterP}">
        <div style="font-family:'Courier Prime',monospace;font-size:22px;font-weight:700;border-bottom:4px solid #000;padding-bottom:10px;margin-bottom:18px">0\${cena.idx+1} // \${esc(cena.rotulo)}</div>
        <div style="background:#000;color:#FFF;display:inline-block;padding:6px 16px;font-family:'Courier Prime',monospace;font-size:34px;font-weight:700;margin-bottom:18px">\${esc(cena.palavraChave || 'DIRETO')}</div>
        <div style="font-family:'Anton',sans-serif;font-size:56px;line-height:1.02;color:#000;text-transform:uppercase">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:18px;font-family:'Courier Prime',monospace;font-size:23px;color:#000;font-weight:700;border-top:3px solid #000;padding-top:14px">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }

  // ===================== APAGÃO & ENERGIA EM AMARELO =====================
  else if (tpl === 'apagao-amarelo') {
    const glow = 0.7 + Math.abs(Math.sin(t * 6)) * 0.3;
    txt.innerHTML = \`
      <div style="position:absolute;left:40px;right:40px;top:155px;text-align:center;opacity:\${enterP}">
        <div style="font-family:'Inter',sans-serif;font-weight:700;font-size:24px;color:#FDE047;opacity:0.85;margin-bottom:12px">\${esc(cena.rotulo)}</div>
        <div style="font-family:'Anton',sans-serif;font-size:66px;line-height:1.02;color:#FACC15;text-shadow:0 0 36px rgba(250,204,21,\${(0.55*glow).toFixed(2)});text-transform:uppercase">\${esc(cena.palavraChave || cena.titulo)}</div>
        <div style="margin-top:16px;font-weight:800;font-size:28px;color:#F8FAFC;line-height:1.22">\${esc(cena.titulo)}</div>
      </div>
      \${imgUri ? \`<div style="position:absolute;left:70px;right:70px;top:560px;height:360px;border-radius:18px;border:2px solid rgba(250,204,21,0.45);overflow:hidden;box-shadow:0 0 40px rgba(250,204,21,0.18);opacity:\${enterP}"><img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover" /></div>\` : ''}
    \`;
  }

  // ===================== RAIOS DOURADOS & RETRATO =====================
  else if (tpl === 'caderno-raios') {
    txt.innerHTML = \`
      <div style="position:absolute;inset:0;background:repeating-conic-gradient(from \${(t*6).toFixed(1)}deg at 50% 45%, rgba(251,191,36,0.09) 0deg 10deg, transparent 10deg 22deg);pointer-events:none"></div>
      <div style="position:absolute;left:42px;right:42px;top:138px;text-align:center;opacity:\${enterP}">
        <div style="font-family:'Anton',sans-serif;font-size:56px;color:#FBBF24;text-shadow:0 6px 24px rgba(251,191,36,0.35)">\${esc(cena.palavraChave || cena.rotulo)}</div>
      </div>
      <div style="position:absolute;left:95px;right:95px;top:255px;height:400px;background:#FFFDF8;border-radius:16px;padding:14px;transform:rotate(\${cena.idx%2===0?-2:2}deg);box-shadow:0 24px 50px rgba(0,0,0,0.5);opacity:\${enterP}">
        <div style="width:100%;height:100%;border-radius:10px;overflow:hidden;background:#1e293b">\${imgUri ? \`<img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover" />\` : ''}</div>
      </div>
      <div style="position:absolute;left:44px;right:44px;top:695px;text-align:center;color:#FFFBEB;opacity:\${enterP}">
        <div style="font-family:'Playfair Display',serif;font-weight:900;font-size:34px;line-height:1.18">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:10px;font-size:21px;color:#FDE68A">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }

  // ===================== EDITORIAL QUENTE / ARTESANAL =====================
  else if (tpl === 'pao-editorial') {
    txt.innerHTML = \`
      <div style="position:absolute;left:44px;right:44px;top:145px;text-align:center;opacity:\${enterP}">
        <div style="display:inline-block;background:#2B1B12;color:#EFE4D2;padding:5px 16px;border-radius:999px;font-weight:800;font-size:17px;letter-spacing:0.1em;margin-bottom:16px">\${esc(cena.rotulo)}</div>
        <div style="font-family:'Playfair Display',serif;font-weight:900;font-size:58px;line-height:1.06;color:#2B1B12">\${esc(cena.titulo)}</div>
      </div>
      \${imgUri ? \`<div style="position:absolute;left:70px;right:70px;top:430px;height:360px;border-radius:26px;overflow:hidden;box-shadow:0 22px 46px rgba(43,27,18,0.22);opacity:\${enterP}"><img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover;transform:scale(\${(1.02+localP*0.1).toFixed(3)})" /></div>\` : ''}
      \${cena.apoio ? \`<div style="position:absolute;left:52px;right:52px;top:825px;text-align:center;font-family:'Inter',sans-serif;font-weight:700;font-size:24px;color:#573A28;line-height:1.3;opacity:\${enterP}">\${esc(cena.apoio)}</div>\` : ''}\`;
  }

  // ===================== MICRO-INTERAÇÃO / PROGRESSO =====================
  else if (tpl === 'micro-progresso') {
    const pctBar = Math.round(clamp((localT / (sceneDur * 0.75))) * 100);
    txt.innerHTML = \`
      <div style="position:absolute;left:48px;right:48px;top:240px;text-align:center;opacity:\${enterP}">
        <div style="font-size:20px;font-weight:700;color:#6B7280;letter-spacing:0.12em;text-transform:uppercase;margin-bottom:18px">\${esc(cena.rotulo)}</div>
        <div style="height:82px;background:#D1D5DB;border-radius:999px;overflow:hidden;box-shadow:inset 0 4px 12px rgba(0,0,0,0.12);position:relative">
          <div style="height:100%;width:\${pctBar}%;background:linear-gradient(90deg,#2563EB,#4F46E5);border-radius:999px"></div>
          <div style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-weight:900;font-size:28px;color:\${pctBar>45?'#FFF':'#111827'}">\${esc(cena.palavraChave || 'Processando')}... \${pctBar}%</div>
        </div>
        <div style="margin-top:46px;font-weight:900;font-size:38px;color:#111827;line-height:1.18">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:16px;font-size:23px;color:#4B5563;font-weight:600">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }

  // ===================== ACÚMULO POR FRASE =====================
  else if (tpl === 'acumulo-frase') {
    const linhas = [cena.palavraChave || cena.rotulo, cena.titulo, cena.apoio].filter(Boolean);
    txt.innerHTML = \`
      <div style="position:absolute;left:44px;right:44px;top:185px;display:flex;flex-direction:column;gap:22px">
        \${linhas.map((ln, li) => {
          const lp = easeOutCubic((localT - li * 0.45) / 0.4);
          return \`<div style="background:\${li===0?'#2563EB':'#FFFFFF'};color:\${li===0?'#FFF':'#0F172A'};padding:24px 26px;border-radius:18px;
            font-weight:900;font-size:\${li===1?36:28}px;line-height:1.18;box-shadow:0 12px 30px rgba(15,23,42,0.09);
            opacity:\${lp};transform:translateY(\${((1-lp)*28).toFixed(1)}px)">\${esc(ln)}</div>\`;
        }).join('')}
      </div>\`;
  }

  // ===================== GRÁFICO DE LINHA + CONTADOR =====================
  else if (tpl === 'grafico-linha') {
    const dp = easeOutCubic((localT - 0.15) / 0.85);
    const valStr = cena.numero || (cena.idx === 0 ? '100.000' : '+' + ((cena.idx + 1) * 34) + '%');
    svg.innerHTML = \`<svg width="\${WIDTH}" height="\${HEIGHT}" viewBox="0 0 \${WIDTH} \${HEIGHT}">
      <line x1="70" y1="680" x2="650" y2="680" stroke="#D1D5DB" stroke-width="3" />
      <path d="M 80 670 Q 260 660 390 540 T 630 340" fill="none" stroke="#111111" stroke-width="7" stroke-linecap="round"
        stroke-dasharray="750" stroke-dashoffset="\${(750*(1-dp)).toFixed(1)}" />
      <circle cx="630" cy="340" r="12" fill="#2563EB" opacity="\${dp>0.85?1:0}" />
    </svg>\`;
    txt.innerHTML = \`
      <div style="position:absolute;left:54px;right:54px;top:145px;opacity:\${enterP}">
        <div style="font-size:20px;font-weight:700;color:#6B7280;margin-bottom:6px">\${esc(cena.rotulo)}</div>
        <div style="font-family:'Inter',sans-serif;font-weight:900;font-size:88px;line-height:0.95;color:#111;letter-spacing:-0.03em">\${esc(valStr)}</div>
      </div>
      <div style="position:absolute;left:54px;right:54px;top:730px;opacity:\${enterP}">
        <div style="font-weight:900;font-size:36px;color:#111;line-height:1.15">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:10px;font-size:22px;color:#4B5563;font-weight:600">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }

  // ===================== LEGENDAS DE IMPACTO (PRETO + VERMELHO) =====================
  else if (tpl === 'impacto-vermelho') {
    const ws = String(cena.titulo || '').split(/\s+/);
    const mid = Math.max(1, Math.floor(ws.length * 0.6));
    const topW = ws.slice(0, mid).join(' ');
    const redW = ws.slice(mid).join(' ') || cena.palavraChave || 'AGORA';
    txt.innerHTML = \`
      <div style="position:absolute;left:44px;right:44px;top:290px;text-align:center;opacity:\${enterP};transform:scale(\${(0.92+popP*0.08).toFixed(3)})">
        <div style="font-family:'Anton',sans-serif;font-size:82px;line-height:0.98;color:#FFFFFF;text-transform:uppercase">\${esc(topW)}</div>
        <div style="font-family:'Anton',sans-serif;font-size:90px;line-height:0.98;color:#EF4444;text-transform:uppercase;margin-top:6px">\${esc(redW)}</div>
        \${cena.apoio ? \`<div style="margin-top:26px;font-size:24px;color:#A1A1AA;font-weight:700">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }

  // ===================== GANCHO 3 SEGUNDOS VERDE NEON =====================
  else if (tpl === 'gancho-neon') {
    txt.innerHTML = \`
      <div style="position:absolute;left:44px;right:44px;top:300px;text-align:center;opacity:\${enterP}">
        <div style="font-size:34px;font-weight:800;color:#E5E7EB;margin-bottom:8px">\${esc(cena.rotulo)}</div>
        <div style="font-family:'Anton',sans-serif;font-size:102px;line-height:0.95;color:#C6FF00;text-transform:uppercase;transform:scale(\${popP.toFixed(3)})">\${esc(cena.palavraChave || 'AGORA')}</div>
        <div style="margin-top:16px;font-weight:900;font-size:38px;color:#FFFFFF;line-height:1.15">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:18px;font-family:'Courier Prime',monospace;font-size:20px;color:#A3E635;letter-spacing:0.12em">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }

  // ===================== LARANJA DINÂMICO (PEDIU, CHEGOU) =====================
  else if (tpl === 'desfoque-laranja') {
    txt.innerHTML = \`
      <div style="position:absolute;inset:0;background:radial-gradient(circle at 50% 42%,#FF5E3A 0%,#D92B0C 100%)"></div>
      <div style="position:absolute;left:48px;right:48px;top:290px;opacity:\${enterP};transform:translateX(\${((1-enterP)*-40).toFixed(1)}px)">
        <div style="font-weight:900;font-size:74px;line-height:1.0;color:#FFFFFF">\${esc(cena.palavraChave || cena.rotulo)}</div>
        <div style="font-weight:900;font-size:66px;line-height:1.04;color:#FDE047;margin-top:10px">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:22px;font-size:26px;font-weight:700;color:#FFF7ED">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }

  // ===================== FUNDO VIVO ROXO & PULSO =====================
  else if (tpl === 'fundo-vivo-roxo') {
    const pRing = 1 + Math.abs(Math.sin(t * 5)) * 0.15;
    txt.innerHTML = \`
      <div style="position:absolute;inset:0;background:radial-gradient(circle at 50% 72%,rgba(244,63,94,0.45),transparent 55%),linear-gradient(180deg,#120B2E,#24124D)"></div>
      <div style="position:absolute;left:48px;right:48px;top:230px;text-align:center;opacity:\${enterP}">
        <div style="font-weight:900;font-size:48px;line-height:1.12;color:#FFFFFF">\${esc(cena.titulo)}</div>
        <div style="margin-top:12px;font-weight:900;font-size:52px;color:#FB7185">\${esc(cena.palavraChave || '')}</div>
      </div>
      <div style="position:absolute;left:50%;top:640px;transform:translate(-50%,-50%) scale(\${pRing.toFixed(2)});width:118px;height:118px;border-radius:50%;background:#F43F5E;box-shadow:0 0 50px rgba(244,63,94,0.7);display:flex;align-items:center;justify-content:center;font-size:48px">⚡</div>\`;
  }

  // ===================== VARIEDADES POP (CHOCADO!!) =====================
  else if (tpl === 'variedades-pop') {
    txt.innerHTML = \`
      <div style="position:absolute;inset:0;background:repeating-conic-gradient(from \${(t*18).toFixed(1)}deg at 50% 45%,#FACC15 0deg 15deg,#EC4899 15deg 30deg)"></div>
      \${imgUri ? \`<div style="position:absolute;left:130px;right:130px;top:165px;height:360px;border-radius:26px;border:8px solid #FFF;box-shadow:0 18px 36px rgba(0,0,0,0.45);overflow:hidden;transform:rotate(-2deg);opacity:\${enterP}"><img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover" /></div>\` : ''}
      <div style="position:absolute;left:36px;right:36px;top:565px;text-align:center;opacity:\${enterP};transform:scale(\${popP.toFixed(3)})">
        <div style="font-family:'Anton',sans-serif;font-size:74px;line-height:1.0;color:#FACC15;-webkit-text-stroke:4px #111;text-shadow:6px 6px 0 #111;text-transform:uppercase">\${esc(cena.palavraChave || 'CHOCADO!!')}</div>
        <div style="margin-top:14px;display:inline-block;background:#2563EB;color:#FFF;padding:10px 22px;border-radius:14px;border:4px solid #111;font-weight:900;font-size:28px">\${esc(cena.titulo)}</div>
      </div>\`;
  }

  // ===================== COMBO / OFERTA PREÇO GIGANTE =====================
  else if (tpl === 'combo-oferta') {
    const precoBig = CFG.preco || cena.numero || 'R$ 29';
    txt.innerHTML = \`
      <div style="position:absolute;inset:0;background:radial-gradient(circle at 50% 35%,#FF7426,#D94309)"></div>
      <div style="position:absolute;left:44px;right:44px;top:150px;opacity:\${enterP}">
        <div style="display:inline-block;background:#18181B;color:#FFF;padding:8px 20px;border-radius:999px;font-weight:900;font-size:22px;margin-bottom:20px">\${esc(cena.rotulo)}</div>
        <div style="font-family:'Anton',sans-serif;font-size:175px;line-height:0.88;color:#FFF;text-shadow:0 14px 30px rgba(0,0,0,0.28);transform:scale(\${popP.toFixed(3)})">\${esc(precoBig)}</div>
        <div style="margin-top:26px;font-weight:900;font-size:38px;color:#18181B;line-height:1.15">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:12px;font-size:24px;font-weight:800;color:#FFF7ED">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }

  // ===================== VISOR DE CÂMERA / REC =====================
  else if (tpl === 'visor-camera') {
    svg.innerHTML = \`<svg width="\${WIDTH}" height="\${HEIGHT}" viewBox="0 0 \${WIDTH} \${HEIGHT}">
      <path d="M 48 160 L 48 110 L 100 110 M 672 160 L 672 110 L 620 110 M 48 920 L 48 970 L 100 970 M 672 920 L 672 970 L 620 970" fill="none" stroke="#FFF" stroke-width="5" opacity="0.8" />
      <circle cx="360" cy="490" r="155" fill="rgba(255,255,255,0.9)" />
    </svg>\`;
    txt.innerHTML = \`
      <div style="position:absolute;left:56px;right:56px;top:130px;display:flex;justify-content:space-between;font-family:'Courier Prime',monospace;font-size:20px;color:#FFF;font-weight:700"><span>● REC</span><span>ISO 400 · 24FPS</span></div>
      <div style="position:absolute;left:48px;right:48px;top:415px;text-align:center;color:#111;z-index:65;opacity:\${enterP}">
        <div style="font-family:'Anton',sans-serif;font-size:48px;line-height:1.05;text-transform:uppercase">\${esc(cena.palavraChave || cena.rotulo)}</div>
      </div>
      <div style="position:absolute;left:52px;right:52px;top:700px;text-align:center;color:#FFF;opacity:\${enterP}">
        <div style="font-weight:900;font-size:34px;line-height:1.18">\${esc(cena.titulo)}</div>
      </div>\`;
  }

  // ===================== CANETA ESFEROGRÁFICA AZUL =====================
  else if (tpl === 'esferografica') {
    const dp = easeOutCubic((localT - 0.2) / 0.7);
    svg.innerHTML = \`<svg width="\${WIDTH}" height="\${HEIGHT}" viewBox="0 0 \${WIDTH} \${HEIGHT}">
      <rect x="64" y="340" width="592" height="390" rx="18" fill="none" stroke="#1E40AF" stroke-width="4" stroke-dasharray="1980" stroke-dashoffset="\${(1980*(1-dp)).toFixed(1)}" />
    </svg>\`;
    txt.innerHTML = \`
      <div style="position:absolute;left:56px;right:56px;top:150px;text-align:center;opacity:\${enterP}">
        <div style="font-family:'Caveat',cursive;font-weight:700;font-size:58px;line-height:1.05;color:#1E3A8A">\${esc(cena.palavraChave || cena.rotulo)}</div>
      </div>
      <div style="position:absolute;left:90px;right:90px;top:395px;text-align:center;opacity:\${enterP}">
        <div style="font-family:'Playfair Display',serif;font-weight:800;font-size:36px;line-height:1.2;color:#1E3A8A">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:16px;font-family:'Caveat',cursive;font-size:38px;color:#2563EB">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }

  // ===================== MAPA COM ROTA AZUL =====================
  else if (tpl === 'mapa-rota') {
    const dp = easeOutCubic((localT - 0.15) / 0.8);
    svg.innerHTML = \`<svg width="\${WIDTH}" height="\${HEIGHT}" viewBox="0 0 \${WIDTH} \${HEIGHT}">
      <path d="M 180 860 L 180 620 L 420 620 L 420 340 L 520 340" fill="none" stroke="#2563EB" stroke-width="14" stroke-linecap="round" stroke-linejoin="round"
        stroke-dasharray="900" stroke-dashoffset="\${(900*(1-dp)).toFixed(1)}" />
      <circle cx="520" cy="340" r="22" fill="#DC2626" stroke="#FFF" stroke-width="6" />
    </svg>\`;
    txt.innerHTML = \`
      <div style="position:absolute;inset:0;background-image:linear-gradient(rgba(148,163,184,0.28) 2px,transparent 2px),linear-gradient(90deg,rgba(148,163,184,0.28) 2px,transparent 2px);background-size:64px 64px;z-index:-1"></div>
      <div style="position:absolute;left:42px;right:42px;top:140px;background:#FFF;border-radius:18px;padding:24px;box-shadow:0 16px 36px rgba(15,23,42,0.14);border-left:8px solid #2563EB;opacity:\${enterP}">
        <div style="font-size:18px;font-weight:900;color:#2563EB;margin-bottom:6px">📍 \${esc(cena.palavraChave || cena.rotulo)}</div>
        <div style="font-weight:900;font-size:34px;color:#0F172A;line-height:1.16">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:8px;font-size:21px;color:#475569;font-weight:600">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }

  // ===================== COLAGEM INVESTIGATIVA =====================
  else if (tpl === 'colagem-investigativa') {
    const lineP = easeOutCubic((localT - 0.15) / 0.7);
    svg.innerHTML = \`<svg width="\${WIDTH}" height="\${HEIGHT}" viewBox="0 0 \${WIDTH} \${HEIGHT}">
      <line x1="190" y1="300" x2="530" y2="420" stroke="#DC2626" stroke-width="4" stroke-dasharray="420" stroke-dashoffset="\${(420*(1-lineP)).toFixed(1)}" />
      <line x1="530" y1="420" x2="280" y2="660" stroke="#DC2626" stroke-width="4" stroke-dasharray="420" stroke-dashoffset="\${(420*(1-lineP)).toFixed(1)}" />
      <circle cx="190" cy="300" r="10" fill="#DC2626"/><circle cx="530" cy="420" r="10" fill="#DC2626"/><circle cx="280" cy="660" r="10" fill="#DC2626"/>
    </svg>\`;
    const imgHtml = imgUrl ? \`<img src="\${esc(imgUrl)}" style="width:100%;height:100%;object-fit:cover;filter:grayscale(0.4) contrast(1.15)">\` : \`<div style="width:100%;height:100%;background:#D6CFC2;display:flex;align-items:center;justify-content:center;font-size:48px">🕵️</div>\`;
    txt.innerHTML = \`
      <div style="position:absolute;left:54px;top:150px;width:270px;background:#FFF;padding:12px 12px 34px;box-shadow:0 16px 32px rgba(0,0,0,0.22);transform:rotate(-5deg) scale(\${0.9+0.1*enterP});opacity:\${enterP}">
        <div style="width:100%;height:200px;overflow:hidden">\${imgHtml}</div>
        <div style="margin-top:10px;font-family:monospace;font-size:15px;font-weight:900;color:#111">EVIDÊNCIA #0\${sceneIdx+1}</div>
      </div>
      <div style="position:absolute;right:48px;top:310px;width:270px;background:#FFFDF5;padding:18px;box-shadow:0 16px 32px rgba(0,0,0,0.2);transform:rotate(4deg);opacity:\${enterP};border-top:6px solid #DC2626">
        <div style="font-size:16px;font-weight:900;color:#DC2626;letter-spacing:1.5px">\${esc(cena.rotulo)}</div>
        <div style="margin-top:8px;font-size:26px;font-weight:900;color:#1A1612;line-height:1.15">\${esc(cena.titulo)}</div>
      </div>
      <div style="position:absolute;left:46px;right:46px;top:690px;background:#111;color:#FACC15;padding:16px 22px;transform:rotate(-1.5deg);font-weight:900;font-size:26px;letter-spacing:1px;box-shadow:0 12px 28px rgba(0,0,0,0.3);opacity:\${enterP}">
        \${esc(cena.apoio || cena.palavraChave || 'ARQUIVO CONFIDENCIAL')}
      </div>\`;
  }

  // ===================== FOTOS-ADESIVO & TABELA PERIÓDICA =====================
  else if (tpl === 'tabela-periodica') {
    const num = Math.round((sceneIdx + 1) * 28 * easeOutCubic(localT / 0.65));
    const cells = Array.from({length: 24}, (_, k) => {
      const ativo = (k % 7 === sceneIdx % 7) || (k >= 16 && k <= 20);
      return \`<div style="height:46px;border-radius:6px;background:\${ativo ? '#EF4444' : '#1E293B'};color:#FFF;display:flex;align-items:center;justify-content:center;font-weight:900;font-size:14px;opacity:\${ativo ? 1 : 0.85}">\${k+1}</div>\`;
    }).join('');
    txt.innerHTML = \`
      <div style="position:absolute;left:46px;top:125px;opacity:\${enterP}">
        <div style="font-size:16px;font-weight:800;color:#EF4444;letter-spacing:2px;text-transform:uppercase">● \${esc(cena.rotulo)}</div>
        <div style="font-size:88px;font-weight:900;color:#0F172A;line-height:0.95;margin-top:6px">\${num}<span style="font-size:36px;color:#64748B">/118</span></div>
      </div>
      <div style="position:absolute;left:46px;right:46px;top:310px;display:grid;grid-template-columns:repeat(6,1fr);gap:8px;opacity:\${enterP}">\${cells}</div>
      <div style="position:absolute;left:46px;right:46px;top:610px;background:#FFF;border:3px solid #0F172A;border-radius:20px;padding:24px;box-shadow:0 14px 30px rgba(15,23,42,0.12);transform:rotate(-1deg);opacity:\${enterP}">
        <div style="font-weight:900;font-size:34px;color:#0F172A;line-height:1.15">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:8px;font-size:21px;color:#475569;font-weight:600">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }

  // ===================== FIO QUE LEVA O NARRADOR (ESTAÇÕES) =====================
  else if (tpl === 'fio-estacoes') {
    const dp = easeOutCubic((localT - 0.1) / 0.75);
    svg.innerHTML = \`<svg width="\${WIDTH}" height="\${HEIGHT}" viewBox="0 0 \${WIDTH} \${HEIGHT}">
      <path d="M 120 120 C 320 260, 80 500, 360 660 C 560 770, 220 920, 420 1060" fill="none" stroke="#F97316" stroke-width="6" stroke-dasharray="1400" stroke-dashoffset="\${(1400*(1-dp)).toFixed(1)}" />
      <circle cx="360" cy="660" r="14" fill="#F97316" stroke="#FFF" stroke-width="4" />
    </svg>\`;
    txt.innerHTML = \`
      <div style="position:absolute;left:76px;right:76px;top:160px;background:#FFFDF7;border-radius:10px;padding:28px 26px;box-shadow:0 24px 50px rgba(0,0,0,0.45);transform:rotate(-2deg) translateY(\${(1-enterP)*30}px);opacity:\${enterP};background-image:repeating-linear-gradient(transparent,transparent 35px,#E2E8F0 36px)">
        <div style="font-size:17px;font-weight:900;color:#F97316;letter-spacing:2px;text-transform:uppercase;margin-bottom:10px">ESTAÇÃO 0\${sceneIdx+1} · \${esc(cena.rotulo)}</div>
        <div style="font-weight:900;font-size:36px;color:#0F172A;line-height:1.2">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:14px;font-size:22px;color:#334155;font-weight:600;line-height:1.3">\${esc(cena.apoio)}</div>\` : ''}
      </div>
      <div style="position:absolute;left:64px;top:620px;width:96px;height:96px;border-radius:999px;background:#F97316;border:5px solid #FFF;display:flex;align-items:center;justify-content:center;font-size:44px;box-shadow:0 12px 30px rgba(249,115,22,0.5);opacity:\${enterP}">🎙️</div>\`;
  }

  // ===================== MERGULHO DE CÂMERA ROXO NEON =====================
  else if (tpl === 'mergulho-roxo') {
    const pulse = 1 + Math.sin(t * 5) * 0.08;
    const zoom = 0.85 + 0.15 * enterP;
    txt.innerHTML = \`
      <div style="position:absolute;top:120px;right:56px;width:90px;height:90px;border-radius:999px;background:#B8FF2E;opacity:0.9;transform:scale(\${pulse})"></div>
      <div style="position:absolute;bottom:230px;left:42px;width:130px;height:130px;border-radius:999px;background:#B8FF2E;opacity:0.85;transform:scale(\${1 + Math.cos(t*4)*0.08})"></div>
      <div style="position:absolute;bottom:290px;right:70px;width:54px;height:54px;border-radius:999px;background:#B8FF2E;opacity:0.75"></div>
      <div style="position:absolute;left:44px;right:44px;top:300px;text-align:center;transform:scale(\${zoom});opacity:\${enterP}">
        <div style="display:inline-block;background:rgba(255,255,255,0.14);border:2px solid #B8FF2E;color:#B8FF2E;padding:8px 20px;border-radius:999px;font-size:18px;font-weight:900;letter-spacing:2px;text-transform:uppercase">\${esc(cena.rotulo)}</div>
        <div style="margin-top:22px;font-weight:900;font-size:62px;color:#FFF;line-height:1.02;letter-spacing:-1.5px">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:18px;font-size:25px;color:#E9D5FF;font-weight:700">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }

  // ===================== MÁQUINA NA ESTEIRA =====================
  else if (tpl === 'esteira-maquina') {
    const beltX = (t * 140) % 60;
    txt.innerHTML = \`
      <div style="position:absolute;left:40px;right:40px;top:145px;text-align:center;opacity:\${enterP}">
        <div style="font-size:22px;font-weight:900;color:#A3E635;letter-spacing:2px;text-transform:uppercase">\${esc(cena.rotulo)}</div>
        <div style="margin-top:10px;font-size:48px;font-weight:900;color:#FFF;line-height:1.08">\${esc(cena.titulo)}</div>
      </div>
      <div style="position:absolute;left:44px;right:44px;top:430px;background:#0E1F15;border:2px solid rgba(163,230,53,0.35);border-radius:16px;padding:24px;box-shadow:0 20px 44px rgba(0,0,0,0.5);opacity:\${enterP}">
        <div style="display:flex;gap:10px;margin-bottom:14px">
          <div style="flex:1;height:28px;border-radius:6px;background:rgba(163,230,53,0.22);border:1px solid #A3E635"></div>
          <div style="flex:1.4;height:28px;border-radius:6px;background:rgba(239,68,68,0.22);border:1px solid #EF4444"></div>
        </div>
        <div style="text-align:center;font-size:78px;font-weight:900;color:#EF4444;line-height:1">✕</div>
        <div style="margin-top:14px;height:14px;border-radius:4px;background:repeating-linear-gradient(90deg,#A3E635 0 18px,#07110B 18px 36px);background-position:\${beltX}px 0"></div>
      </div>
      <div style="position:absolute;left:44px;right:44px;top:730px;text-align:center;font-size:32px;font-weight:900;color:#A3E635;letter-spacing:2px;opacity:\${enterP}">\${esc(cena.apoio || cena.palavraChave)}</div>\`;
  }

  // ===================== INTERFACE VIVA COM CLIQUE =====================
  else if (tpl === 'lista-mercado-clique') {
    const clickIdx = Math.min(2, Math.floor(localT * 1.4));
    const itens = [
      { n: cena.palavraChave || 'Etapa 01', v: '100%' },
      { n: cena.rotulo || 'Etapa 02', v: 'ATIVO' },
      { n: (cena.apoio || 'Resultado final').slice(0, 26), v: 'OK' }
    ];
    const rows = itens.map((it, idx) => {
      const ativo = idx <= clickIdx;
      return \`<div style="display:flex;align-items:center;justify-content:space-between;background:#FFF;border-radius:16px;padding:18px 20px;margin-bottom:14px;box-shadow:0 8px 22px rgba(15,23,42,0.08);border:2px solid \${ativo ? '#16A34A' : '#E2E8F0'}">
        <div style="font-size:24px;font-weight:800;color:#0F172A">\${esc(it.n)}</div>
        <div style="display:flex;align-items:center;gap:12px"><span style="font-size:20px;font-weight:900;color:#334155">\${esc(it.v)}</span><span style="width:36px;height:36px;border-radius:999px;background:\${ativo ? '#16A34A' : '#CBD5E1'};color:#FFF;display:inline-flex;align-items:center;justify-content:center;font-weight:900;font-size:20px">\${ativo ? '✓' : '+'}</span></div>
      </div>\`;
    }).join('');
    txt.innerHTML = \`
      <div style="position:absolute;left:42px;right:42px;top:125px;opacity:\${enterP}">
        <div style="display:flex;gap:8px;margin-bottom:18px">
          <span style="background:#0F172A;color:#FFF;padding:8px 18px;border-radius:999px;font-size:16px;font-weight:800">Todos</span>
          <span style="background:#E2E8F0;color:#334155;padding:8px 18px;border-radius:999px;font-size:16px;font-weight:800">Favoritos</span>
          <span style="background:#DCFCE7;color:#166534;padding:8px 18px;border-radius:999px;font-size:16px;font-weight:800">Concluídos</span>
        </div>
        <div style="font-size:36px;font-weight:900;color:#0F172A;line-height:1.15;margin-bottom:22px">\${esc(cena.titulo)}</div>
        \${rows}
      </div>\`;
  }

  // ===================== LANÇAMENTO IMOBILIÁRIO AÉREO =====================
  else if (tpl === 'imobiliario-aereo') {
    const bgPhoto = imgUrl ? \`<img src="\${esc(imgUrl)}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;transform:scale(\${1.02 + localT*0.04})">\` : \`<div style="position:absolute;inset:0;background:linear-gradient(160deg,#0C4A6E,#0F172A 55%,#78350F)"></div>\`;
    txt.innerHTML = \`
      \${bgPhoto}
      <div style="position:absolute;inset:0;background:linear-gradient(180deg,rgba(11,25,44,0.35),rgba(11,25,44,0.72))"></div>
      <div style="position:absolute;left:42px;right:42px;top:145px;background:rgba(255,255,255,0.96);border-radius:18px;padding:26px 28px;transform:rotate(-1.2deg) translateY(\${(1-enterP)*24}px);box-shadow:0 24px 50px rgba(0,0,0,0.38);opacity:\${enterP}">
        <div style="display:inline-block;background:#F59E0B;color:#111827;padding:5px 14px;border-radius:6px;font-size:15px;font-weight:900;letter-spacing:1.5px;text-transform:uppercase">\${esc(cena.rotulo)}</div>
        <div style="margin-top:12px;font-size:38px;font-weight:900;color:#0F172A;line-height:1.12">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:10px;font-size:21px;color:#334155;font-weight:600;border-top:2px solid #E2E8F0;padding-top:10px">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }

  // ===================== CARTÃO ELÁSTICO / MOLAS =====================
  else if (tpl === 'passo-leve-card') {
    const bounce = easeOutBack(localT / 0.55);
    txt.innerHTML = \`
      <div style="position:absolute;left:40px;right:40px;top:135px;text-align:center;opacity:\${enterP}">
        <div style="font-size:17px;font-weight:800;color:#64748B;letter-spacing:3px;text-transform:uppercase">\${esc(cena.rotulo)}</div>
        <div style="margin-top:6px;font-size:50px;font-weight:900;color:#111;line-height:1.05;letter-spacing:-1px">\${esc(cena.titulo)}</div>
      </div>
      <div style="position:absolute;left:86px;right:86px;top:370px;height:360px;background:#2B4BFF;border-radius:30px;padding:24px;box-shadow:0 28px 56px rgba(43,75,255,0.34);transform:scale(\${0.75 + 0.25*bounce});opacity:\${enterP};display:flex;flex-direction:column;justify-content:space-between">
        <div style="display:flex;justify-content:flex-end"><span style="background:#111;color:#FFF;padding:8px 16px;border-radius:999px;font-size:20px;font-weight:900">\${esc(cena.palavraChave || 'NOVO')}</span></div>
        <div style="height:175px">\${desenharCenarioCgn('passo-leve-card', t)}</div>
        <div style="font-size:24px;font-weight:800;color:#FFF;line-height:1.2">\${esc(cena.apoio || cena.titulo)}</div>
      </div>
      <div style="position:absolute;left:0;right:0;top:768px;display:flex;justify-content:center;gap:14px;opacity:\${enterP}">
        <span style="width:24px;height:24px;border-radius:999px;background:#EF4444;border:3px solid #111"></span>
        <span style="width:24px;height:24px;border-radius:999px;background:#2B4BFF;border:3px solid #111"></span>
        <span style="width:24px;height:24px;border-radius:999px;background:#FACC15;border:3px solid #111"></span>
      </div>\`;
  }

  // ===================== LÍQUIDO QUE VIRA LOGO =====================
  else if (tpl === 'liquido-gota') {
    const wave = Math.sin(t * 3.5) * 8;
    txt.innerHTML = \`
      <div style="position:absolute;inset:0;background:radial-gradient(circle at 50% 42%,rgba(244,114,182,0.32),rgba(30,11,46,0.96) 65%)"></div>
      <div style="position:absolute;left:44px;right:44px;top:330px;text-align:center;transform:translateY(\${wave}px) scale(\${0.88 + 0.12*enterP});opacity:\${enterP}">
        <div style="font-size:19px;font-weight:800;color:#FB923C;letter-spacing:3px;text-transform:uppercase;margin-bottom:16px">💧 \${esc(cena.rotulo)}</div>
        <div style="font-size:66px;font-weight:900;line-height:1.02;background:linear-gradient(120deg,#FDE047,#FB923C,#EC4899,#A855F7);-webkit-background-clip:text;-webkit-text-fill-color:transparent;filter:drop-shadow(0 14px 28px rgba(236,72,153,0.4))">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:24px;font-size:24px;color:#F3E8FF;font-weight:600;letter-spacing:0.5px">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }

  // ===================== LEGENDAS EM BLOCOS COLORIDOS =====================
  else if (tpl === 'blocos-montar') {
    const word = String(cena.palavraChave || cena.rotulo || 'MONTE').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 7) || 'MONTE';
    const cores = ['#06B6D4', '#3B82F6', '#8B5CF6', '#EC4899', '#F59E0B', '#10B981', '#EF4444'];
    const blocos = word.split('').map((ch, idx) => {
      const yOff = Math.sin(t * 5 + idx * 0.7) * 6;
      return \`<div style="width:74px;height:78px;border-radius:12px;background:\${cores[idx % cores.length]};color:#FFF;display:flex;align-items:center;justify-content:center;font-size:42px;font-weight:900;box-shadow:0 8px 0 rgba(0,0,0,0.16);transform:translateY(\${yOff}px)">\${esc(ch)}</div>\`;
    }).join('');
    txt.innerHTML = \`
      <div style="position:absolute;left:36px;right:36px;top:310px;display:flex;justify-content:center;gap:8px;flex-wrap:wrap;opacity:\${enterP}">\${blocos}</div>
      <div style="position:absolute;left:46px;right:46px;top:460px;text-align:center;opacity:\${enterP}">
        <div style="font-size:44px;font-weight:900;color:#18181B;line-height:1.12">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:16px;font-size:24px;color:#52525B;font-weight:700">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }

  // ===================== NÚMERO VIVO GIGANTE =====================
  else if (tpl === 'numero-vivo') {
    const val = Math.round((sceneIdx + 1) * 250 * easeOutCubic(localT / 0.7));
    const barW = Math.round(clamp(localT / 0.85) * 100);
    txt.innerHTML = \`
      <div style="position:absolute;left:44px;right:44px;top:240px;text-align:center;opacity:\${enterP}">
        <div style="font-size:20px;font-weight:900;color:#38BDF8;letter-spacing:3px;text-transform:uppercase">\${esc(cena.rotulo)}</div>
        <div style="font-size:150px;font-weight:900;color:#FFF;line-height:0.95;letter-spacing:-5px;text-shadow:0 0 42px rgba(56,189,248,0.45);margin:14px 0">\${val}+</div>
        <div style="height:8px;background:rgba(255,255,255,0.14);border-radius:999px;overflow:hidden;margin:18px 40px"><div style="width:\${barW}%;height:100%;background:linear-gradient(90deg,#38BDF8,#818CF8)"></div></div>
        <div style="margin-top:26px;font-size:38px;font-weight:900;color:#F8FAFC;line-height:1.15">\${esc(cena.titulo)}</div>
      </div>\`;
  }

  // ===================== ECOSSISTEMA POST-IT & INTERFACE =====================
  else if (tpl === 'ecossistema-postit') {
    txt.innerHTML = \`
      <div style="position:absolute;left:46px;top:155px;width:290px;background:#FEF08A;padding:22px;border-radius:6px;box-shadow:0 16px 32px rgba(30,27,75,0.14);transform:rotate(-4deg);opacity:\${enterP}">
        <div style="font-size:15px;font-weight:900;color:#854D0E;letter-spacing:1.5px">📌 \${esc(cena.rotulo)}</div>
        <div style="margin-top:8px;font-size:26px;font-weight:900;color:#1E1B4B;line-height:1.18">\${esc(cena.titulo)}</div>
      </div>
      <div style="position:absolute;right:46px;top:400px;width:300px;background:#FFF;padding:22px;border-radius:18px;box-shadow:0 18px 36px rgba(30,27,75,0.14);border-top:8px solid #4F46E5;transform:rotate(3deg);opacity:\${enterP}">
        <div style="font-size:16px;font-weight:900;color:#4F46E5">✓ CHECKLIST ATIVO</div>
        <div style="margin-top:10px;font-size:22px;font-weight:700;color:#334155;line-height:1.25">\${esc(cena.apoio || cena.palavraChave)}</div>
      </div>
      <div style="position:absolute;left:70px;top:650px;background:#A7F3D0;color:#064E3B;padding:14px 22px;border-radius:8px;font-size:22px;font-weight:900;transform:rotate(-2deg);box-shadow:0 12px 24px rgba(0,0,0,0.1);opacity:\${enterP}">
        ✨ \${esc(cena.palavraChave || 'PRONTO!')}
      </div>\`;
  }

  // ===================== DESENHO ANOS 30 VINTAGE =====================
  else if (tpl === 'desenho-anos-30') {
    const jitter = Math.sin(t * 28) * 1.2;
    txt.innerHTML = \`
      <div style="position:absolute;inset:28px;border:6px double #231912;border-radius:32px;pointer-events:none"></div>
      <div style="position:absolute;inset:0;background:radial-gradient(circle,transparent 48%,rgba(35,25,18,0.42) 100%);pointer-events:none"></div>
      <div style="position:absolute;left:56px;right:56px;top:250px;text-align:center;transform:translateY(\${jitter}px);opacity:\${enterP}">
        <div style="display:inline-block;border:3px solid #231912;padding:6px 20px;font-family:Georgia,serif;font-style:italic;font-size:20px;font-weight:900;color:#231912;letter-spacing:2px">★ \${esc(cena.rotulo)} ★</div>
        <div style="margin-top:24px;font-family:Georgia,serif;font-weight:900;font-size:54px;color:#231912;line-height:1.08;text-shadow:3px 3px 0 rgba(124,45,18,0.2)">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:20px;font-family:Georgia,serif;font-style:italic;font-size:25px;color:#574636;font-weight:700">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }

  // ===================== PONTILHISMO A NANQUIM =====================
  else if (tpl === 'nanquim-pontilhismo') {
    txt.innerHTML = \`
      <div style="position:absolute;inset:0;background-image:radial-gradient(rgba(17,17,17,0.18) 1.5px,transparent 1.5px);background-size:10px 10px;opacity:0.65;z-index:-1"></div>
      <div style="position:absolute;left:46px;right:46px;top:210px;background:#FFFDF8;border:3px solid #111;padding:32px 28px;box-shadow:10px 10px 0 #111;opacity:\${enterP}">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px">
          <span style="font-family:Georgia,serif;font-size:18px;font-weight:900;color:#111;letter-spacing:2px;text-transform:uppercase">\${esc(cena.rotulo)}</span>
          <span style="background:#B91C1C;color:#FFF;padding:6px 12px;font-size:15px;font-weight:900;letter-spacing:1px">ED. 0\${sceneIdx+1}</span>
        </div>
        <div style="font-family:Georgia,serif;font-weight:900;font-size:44px;color:#111;line-height:1.12">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:16px;font-size:22px;color:#44403C;font-weight:600;border-top:2px dotted #111;padding-top:12px">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }

  // ===================== VARRIDA DE COR (LIMPA CAOS) =====================
  else if (tpl === 'varrida-cor') {
    const sweep = Math.round(easeOutCubic(localT / 0.75) * 100);
    txt.innerHTML = \`
      <div style="position:absolute;inset:0;background:#18181B"></div>
      <div style="position:absolute;inset:0;background:linear-gradient(135deg,#EC4899,#8B5CF6 55%,#3B82F6);clip-path:polygon(0 0, \${sweep}% 0, \${Math.max(0,sweep-18)}% 100%, 0 100%)"></div>
      <div style="position:absolute;left:44px;right:44px;top:280px;text-align:center;opacity:\${enterP}">
        <div style="display:inline-block;background:#FFF;color:#18181B;padding:8px 20px;border-radius:999px;font-size:18px;font-weight:900;letter-spacing:2px;text-transform:uppercase">\${esc(cena.rotulo)}</div>
        <div style="margin-top:24px;font-size:54px;font-weight:900;color:#FFF;line-height:1.06;text-shadow:0 8px 28px rgba(0,0,0,0.35)">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:18px;font-size:24px;color:rgba(255,255,255,0.92);font-weight:700">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }

  // ===================== ILHA ISOMÉTRICA (BLOCOS 3D) =====================
  else if (tpl === 'ilha-isometrica') {
    txt.innerHTML = \`
      <div style="position:absolute;left:0;right:0;bottom:205px;height:480px;opacity:\${enterP}">\${desenharCenarioCgn('ilha-isometrica', t)}</div>
      <div style="position:absolute;left:46px;right:46px;top:135px;background:#FFF;border-radius:22px;padding:26px;box-shadow:0 18px 40px rgba(30,41,59,0.14);border-bottom:6px solid #6366F1;opacity:\${enterP}">
        <div style="font-size:18px;font-weight:900;color:#6366F1;letter-spacing:1.5px">🏙️ \${esc(cena.palavraChave || cena.rotulo)}</div>
        <div style="margin-top:8px;font-size:38px;font-weight:900;color:#0F172A;line-height:1.14">\${esc(cena.titulo)}</div>
      </div>\`;
  }

  // ===================== PALCO DE LANÇAMENTO (KEYNOTE) =====================
  else if (tpl === 'palco-lancamento') {
    const beam = 0.75 + Math.sin(t * 2.5) * 0.15;
    txt.innerHTML = \`
      <div style="position:absolute;left:50%;top:-40px;width:540px;height:780px;transform:translateX(-50%);background:conic-gradient(from 180deg at 50% 0%, transparent 150deg, rgba(96,165,250,\${beam.toFixed(2)}) 180deg, transparent 210deg);filter:blur(18px);pointer-events:none"></div>
      <div style="position:absolute;left:44px;right:44px;top:310px;text-align:center;opacity:\${enterP}">
        <div style="display:inline-block;background:rgba(96,165,250,0.16);border:1px solid rgba(96,165,250,0.5);color:#93C5FD;padding:7px 20px;border-radius:999px;font-size:17px;font-weight:800;letter-spacing:2.5px;text-transform:uppercase">\${esc(cena.rotulo)}</div>
        <div style="margin-top:22px;font-size:56px;font-weight:900;color:#FFF;line-height:1.05;letter-spacing:-1.5px;text-shadow:0 0 40px rgba(59,130,246,0.5)">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:18px;font-size:24px;color:#BFDBFE;font-weight:600">\${esc(cena.apoio)}</div>\` : ''}
      </div>
      <div style="position:absolute;left:80px;right:80px;bottom:235px;height:3px;background:linear-gradient(90deg,transparent,#60A5FA,transparent)"></div>\`;
  }

  // ===================== +5 JORNALÍSTICOS EXCLUSIVOS =====================
  else if (tpl === 'jornalismo-visual') {
    const lineH = Math.round(easeOutCubic(localT / 0.7) * 560);
    const foto = imgUrl ? \`<img src="\${esc(imgUrl)}" style="width:100%;height:100%;object-fit:cover">\` : \`<div style="width:100%;height:100%;background:#E5DFD2;display:flex;align-items:center;justify-content:center;font-size:48px">🗞️</div>\`;
    txt.innerHTML = \`
      <div style="position:absolute;left:56px;top:145px;width:4px;height:\${lineH}px;background:#DC2626"></div>
      <div style="position:absolute;left:46px;top:138px;width:24px;height:24px;border-radius:999px;background:#DC2626;border:4px solid #F7F3EA"></div>
      <div style="position:absolute;left:88px;right:42px;top:132px;opacity:\${enterP}">
        <div style="font-size:16px;font-weight:900;color:#DC2626;letter-spacing:2px;text-transform:uppercase">\${esc(cena.rotulo)} · PARTE 0\${sceneIdx+1}</div>
        <div style="margin-top:8px;font-family:Georgia,serif;font-weight:900;font-size:40px;color:#141414;line-height:1.12">\${esc(cena.titulo)}</div>
        <div style="margin-top:18px;height:320px;border-radius:10px;overflow:hidden;border:2px solid #141414;box-shadow:8px 8px 0 rgba(20,20,20,0.12)">\${foto}</div>
        \${cena.apoio ? \`<div style="margin-top:16px;font-size:22px;color:#334155;font-weight:600;line-height:1.3">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }
  else if (tpl === 'papel-impressao') {
    const foto = imgUrl ? \`<img src="\${esc(imgUrl)}" style="width:100%;height:100%;object-fit:cover;filter:grayscale(0.75) contrast(1.2)">\` : \`<div style="width:100%;height:100%;background:#D6CDB8"></div>\`;
    txt.innerHTML = \`
      <div style="position:absolute;left:38px;right:38px;top:115px;border-top:5px solid #171512;border-bottom:2px solid #171512;padding:10px 0;display:flex;justify-content:space-between;font-family:Georgia,serif;font-size:16px;font-weight:900;color:#171512;letter-spacing:1.5px;opacity:\${enterP}">
        <span>EDIÇÃO IMPRESSA</span><span>\${esc(cena.rotulo)}</span><span>PÁG. 0\${sceneIdx+1}</span>
      </div>
      <div style="position:absolute;left:38px;right:38px;top:185px;opacity:\${enterP}">
        <div style="font-family:Georgia,serif;font-weight:900;font-size:46px;color:#171512;line-height:1.06;text-align:center;border-bottom:1px solid #171512;padding-bottom:14px">\${esc(cena.titulo)}</div>
        <div style="margin-top:16px;height:340px;border:2px solid #171512;padding:6px;background:#F5EFE0">\${foto}</div>
        \${cena.apoio ? \`<div style="margin-top:14px;font-family:Georgia,serif;font-size:22px;color:#292524;line-height:1.3;column-count:2;column-gap:18px">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }
  else if (tpl === 'documentario-dividido') {
    const foto = imgUrl ? \`<img src="\${esc(imgUrl)}" style="width:100%;height:100%;object-fit:cover;filter:contrast(1.12) saturate(0.85)">\` : \`<div style="width:100%;height:100%;background:#1E293B"></div>\`;
    txt.innerHTML = \`
      <div style="position:absolute;left:0;top:0;width:48%;height:100%;overflow:hidden;opacity:\${enterP}">\${foto}<div style="position:absolute;inset:0;background:linear-gradient(90deg,transparent 65%,#0B0F17)"></div></div>
      <div style="position:absolute;left:48%;top:120px;bottom:220px;width:4px;background:#EAB308"></div>
      <div style="position:absolute;left:51%;right:36px;top:210px;opacity:\${enterP}">
        <div style="font-size:16px;font-weight:900;color:#EAB308;letter-spacing:2.5px;text-transform:uppercase">\${esc(cena.rotulo)}</div>
        <div style="margin-top:14px;font-size:38px;font-weight:900;color:#FFF;line-height:1.12">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:16px;font-size:21px;color:#CBD5E1;line-height:1.35">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }
  else if (tpl === 'editorial-claro') {
    const foto = imgUrl ? \`<img src="\${esc(imgUrl)}" style="width:100%;height:100%;object-fit:cover">\` : \`<div style="width:100%;height:100%;background:#E2E8F0"></div>\`;
    txt.innerHTML = \`
      <div style="position:absolute;left:44px;right:44px;top:120px;opacity:\${enterP}">
        <div style="display:flex;align-items:center;gap:12px"><span style="width:36px;height:4px;background:#E11D48"></span><span style="font-size:17px;font-weight:900;color:#E11D48;letter-spacing:2px;text-transform:uppercase">\${esc(cena.rotulo)}</span></div>
        <div style="margin-top:12px;font-family:Georgia,serif;font-weight:900;font-size:46px;color:#0F172A;line-height:1.08">\${esc(cena.titulo)}</div>
        <div style="margin-top:20px;height:360px;border-radius:14px;overflow:hidden;box-shadow:0 18px 40px rgba(15,23,42,0.12)">\${foto}</div>
        \${cena.apoio ? \`<div style="margin-top:16px;font-size:22px;color:#475569;font-weight:600">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }
  else if (tpl === 'anotacao-visual') {
    const hiW = Math.round(easeOutCubic((localT - 0.1) / 0.65) * 100);
    const foto = imgUrl ? \`<img src="\${esc(imgUrl)}" style="width:100%;height:100%;object-fit:cover">\` : \`<div style="width:100%;height:100%;background:#E5E7EB"></div>\`;
    txt.innerHTML = \`
      <div style="position:absolute;left:44px;right:44px;top:135px;background:#FFF;border-radius:16px;padding:28px;box-shadow:0 14px 34px rgba(0,0,0,0.08);border:2px solid #E5E7EB;opacity:\${enterP}">
        <div style="display:inline-block;background:#DC2626;color:#FFF;padding:5px 14px;border-radius:6px;font-size:15px;font-weight:900;letter-spacing:1.5px;margin-bottom:14px">🖍️ \${esc(cena.rotulo)}</div>
        <div style="font-size:40px;font-weight:900;color:#111827;line-height:1.15;position:relative">
          <span style="background:linear-gradient(90deg,#FDE047 \${hiW}%,transparent \${hiW}%);padding:2px 6px">\${esc(cena.titulo)}</span>
        </div>
        <div style="margin-top:18px;height:280px;border-radius:12px;overflow:hidden;border:3px solid #DC2626">\${foto}</div>
        \${cena.apoio ? \`<div style="margin-top:14px;font-size:21px;color:#374151;font-weight:600">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }

  // ===================== +25 ESTILOS CRIATIVOS ICÔNICOS =====================
  else if (tpl === 'quadro-negro') {
    txt.innerHTML = \`
      <div style="position:absolute;inset:26px;border:16px solid #78350F;border-radius:14px;box-shadow:inset 0 0 60px rgba(0,0,0,0.45);pointer-events:none"></div>
      <div style="position:absolute;left:64px;right:64px;top:210px;opacity:\${enterP}">
        <div style="font-family:Georgia,serif;font-style:italic;font-size:24px;color:#FDE047;margin-bottom:14px">✏️ \${esc(cena.rotulo)}</div>
        <div style="font-family:Georgia,serif;font-weight:900;font-size:48px;color:#F8FAFC;line-height:1.15;text-shadow:0 0 8px rgba(255,255,255,0.25)">\${esc(cena.titulo)}</div>
        <div style="margin-top:18px;height:4px;width:\${Math.round(enterP*100)}%;background:rgba(253,224,71,0.75);border-radius:99px"></div>
        \${cena.apoio ? \`<div style="margin-top:20px;font-size:25px;color:#E2E8F0;line-height:1.35">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }
  else if (tpl === 'planta-tecnica') {
    txt.innerHTML = \`
      <div style="position:absolute;inset:0;background-image:linear-gradient(rgba(255,255,255,0.16) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,0.16) 1px,transparent 1px);background-size:44px 44px;z-index:-1"></div>
      <div style="position:absolute;left:42px;right:42px;top:170px;border:2px dashed rgba(255,255,255,0.75);padding:30px;opacity:\${enterP}">
        <div style="font-family:monospace;font-size:18px;color:#38BDF8;letter-spacing:2px">SPEC // 0\${sceneIdx+1} · \${esc(cena.rotulo)}</div>
        <div style="margin-top:14px;font-family:monospace;font-weight:900;font-size:42px;color:#FFF;line-height:1.15">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:16px;font-family:monospace;font-size:22px;color:#BAE6FD">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }
  else if (tpl === 'camera-termica') {
    txt.innerHTML = \`
      <div style="position:absolute;inset:0;background:radial-gradient(circle at 50% 44%,#FEF08A 0%,#F97316 25%,#DC2626 48%,#581C87 76%,#1A0536 100%);opacity:0.85"></div>
      <div style="position:absolute;left:40px;right:40px;top:115px;display:flex;justify-content:space-between;font-family:monospace;font-size:20px;font-weight:900;color:#FEF08A"><span>FLIR THERMAL</span><span>38.4°C</span></div>
      <div style="position:absolute;left:44px;right:44px;top:300px;background:rgba(26,5,54,0.72);border:2px solid #FEF08A;border-radius:14px;padding:28px;text-align:center;opacity:\${enterP}">
        <div style="font-family:monospace;font-size:18px;color:#FACC15;font-weight:900">\${esc(cena.rotulo)}</div>
        <div style="margin-top:12px;font-size:46px;font-weight:900;color:#FFF;line-height:1.08">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:14px;font-size:23px;color:#FEF08A">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }
  else if (tpl === 'holograma-scifi') {
    txt.innerHTML = \`
      <div style="position:absolute;inset:0;background:repeating-linear-gradient(0deg,rgba(34,211,238,0.08) 0 2px,transparent 2px 6px);pointer-events:none"></div>
      <div style="position:absolute;left:44px;right:44px;top:240px;border:2px solid #22D3EE;background:rgba(6,40,61,0.55);border-radius:16px;padding:30px;box-shadow:0 0 36px rgba(34,211,238,0.35),inset 0 0 24px rgba(34,211,238,0.2);opacity:\${enterP}">
        <div style="font-family:monospace;font-size:18px;color:#67E8F9;letter-spacing:3px">◈ HUD // \${esc(cena.rotulo)}</div>
        <div style="margin-top:14px;font-size:44px;font-weight:900;color:#ECFEFF;line-height:1.12;text-shadow:0 0 18px #22D3EE">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:14px;font-size:22px;color:#A5F3FC">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }
  else if (tpl === 'osciloscopio') {
    const pts = Array.from({length: 36}, (_, k) => {
      const x = 40 + k * ((WIDTH - 80) / 35);
      const y = 720 + Math.sin(t * 7 + k * 0.55) * 65 * Math.sin(k / 35 * Math.PI);
      return \`\${x.toFixed(0)},\${y.toFixed(0)}\`;
    }).join(' ');
    svg.innerHTML = \`<svg width="\${WIDTH}" height="\${HEIGHT}" viewBox="0 0 \${WIDTH} \${HEIGHT}"><polyline points="\${pts}" fill="none" stroke="#4ADE80" stroke-width="5" style="filter:drop-shadow(0 0 10px #22C55E)"/></svg>\`;
    txt.innerHTML = \`
      <div style="position:absolute;inset:0;background-image:linear-gradient(rgba(74,222,128,0.12) 1px,transparent 1px),linear-gradient(90deg,rgba(74,222,128,0.12) 1px,transparent 1px);background-size:48px 48px;z-index:-1"></div>
      <div style="position:absolute;left:46px;right:46px;top:190px;opacity:\${enterP}">
        <div style="font-family:monospace;font-size:19px;color:#4ADE80;letter-spacing:2px">CH1 · 60Hz · \${esc(cena.rotulo)}</div>
        <div style="margin-top:14px;font-family:monospace;font-weight:900;font-size:44px;color:#DCFCE7;line-height:1.15;text-shadow:0 0 14px rgba(74,222,128,0.5)">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:14px;font-family:monospace;font-size:22px;color:#86EFAC">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }
  else if (tpl === 'letreiro-neon') {
    const flick = 0.88 + Math.sin(t * 19) * 0.12;
    txt.innerHTML = \`
      <div style="position:absolute;left:44px;right:44px;top:240px;border:4px solid #06B6D4;border-radius:22px;padding:34px 26px;text-align:center;box-shadow:0 0 30px #06B6D4,inset 0 0 24px rgba(6,182,212,0.35);opacity:\${(enterP*flick).toFixed(2)}">
        <div style="font-size:20px;font-weight:900;color:#22D3EE;letter-spacing:3px;text-shadow:0 0 12px #06B6D4">\${esc(cena.rotulo)}</div>
        <div style="margin-top:16px;font-size:50px;font-weight:900;color:#FFF;line-height:1.08;text-shadow:0 0 12px #F43F5E,0 0 34px #F43F5E">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:16px;font-size:24px;color:#FDA4AF">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }
  else if (tpl === 'por-do-sol-80s') {
    txt.innerHTML = \`
      <div style="position:absolute;inset:0;background:linear-gradient(180deg,#19082E 0%,#4C1D95 45%,#BE185D 68%,#0F0720 68%)"></div>
      <div style="position:absolute;left:50%;top:280px;width:280px;height:280px;transform:translateX(-50%);border-radius:999px;background:repeating-linear-gradient(180deg,#FDE047 0 22px,#FB923C 22px 44px,#EC4899 44px 66px,transparent 66px 74px)"></div>
      <div style="position:absolute;left:40px;right:40px;top:360px;text-align:center;opacity:\${enterP}">
        <div style="font-size:52px;font-weight:900;font-style:italic;color:#FFF;line-height:1.05;text-shadow:0 4px 0 #EC4899,0 0 28px #F472B6">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:16px;font-size:24px;color:#FDE047;font-weight:800">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }
  else if (tpl === 'vidro-aurora') {
    txt.innerHTML = \`
      <div style="position:absolute;top:110px;left:30px;width:300px;height:300px;border-radius:999px;background:#34D399;filter:blur(70px);opacity:0.45"></div>
      <div style="position:absolute;bottom:220px;right:20px;width:320px;height:320px;border-radius:999px;background:#818CF8;filter:blur(75px);opacity:0.5"></div>
      <div style="position:absolute;left:44px;right:44px;top:250px;background:rgba(255,255,255,0.12);border:1.5px solid rgba(255,255,255,0.32);border-radius:28px;padding:34px 28px;backdrop-filter:blur(16px);opacity:\${enterP}">
        <div style="font-size:18px;font-weight:800;color:#6EE7B7;letter-spacing:2px;text-transform:uppercase">✨ \${esc(cena.rotulo)}</div>
        <div style="margin-top:14px;font-size:44px;font-weight:900;color:#FFF;line-height:1.12">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:16px;font-size:23px;color:#E2E8F0;line-height:1.3">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }
  else if (tpl === 'fliperama-8bit') {
    txt.innerHTML = \`
      <div style="position:absolute;left:36px;right:36px;top:110px;display:flex;justify-content:space-between;font-family:monospace;font-size:20px;font-weight:900;color:#FACC15"><span>1UP 00\${(sceneIdx+1)*250}</span><span>HIGH SCORE</span></div>
      <div style="position:absolute;left:40px;right:40px;top:240px;border:6px solid #22D3EE;background:#09091A;padding:30px;box-shadow:0 0 0 6px #FACC15;opacity:\${enterP}">
        <div style="font-family:monospace;font-size:19px;font-weight:900;color:#EF4444;margin-bottom:12px">▶ STAGE 0\${sceneIdx+1} · \${esc(cena.rotulo)}</div>
        <div style="font-family:monospace;font-size:40px;font-weight:900;color:#FFF;line-height:1.15">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:16px;font-family:monospace;font-size:21px;color:#FACC15">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }
  else if (tpl === 'rpg-16bit') {
    txt.innerHTML = \`
      <div style="position:absolute;left:40px;right:40px;top:150px;background:#1E3A8A;border:6px solid #FFF;border-radius:14px;padding:24px;box-shadow:0 0 0 4px #0C1445;opacity:\${enterP}">
        <div style="display:flex;justify-content:space-between;font-family:monospace;font-size:18px;font-weight:900;color:#FDE047;margin-bottom:12px"><span>⚔️ LV.99 \${esc(cena.rotulo)}</span><span>HP 999/999</span></div>
        <div style="height:10px;background:#0F172A;border-radius:4px;overflow:hidden;margin-bottom:18px"><div style="width:88%;height:100%;background:#22C55E"></div></div>
        <div style="font-family:monospace;font-size:38px;font-weight:900;color:#FFF;line-height:1.18">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:14px;font-family:monospace;font-size:21px;color:#BFDBFE">▸ \${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }
  else if (tpl === 'raio-x-azul') {
    const scanY = 160 + ((t * 160) % 520);
    txt.innerHTML = \`
      <div style="position:absolute;left:40px;right:40px;top:\${scanY.toFixed(0)}px;height:4px;background:#38BDF8;box-shadow:0 0 22px #38BDF8"></div>
      <div style="position:absolute;left:44px;right:44px;top:240px;border:2px solid rgba(56,189,248,0.6);background:rgba(7,42,62,0.72);border-radius:16px;padding:30px;opacity:\${enterP}">
        <div style="font-family:monospace;font-size:18px;color:#7DD3FC;letter-spacing:2px">🩻 SCANNER RAIO-X · \${esc(cena.rotulo)}</div>
        <div style="margin-top:14px;font-size:44px;font-weight:900;color:#E0F7FA;line-height:1.12;text-shadow:0 0 16px rgba(56,189,248,0.6)">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:14px;font-size:22px;color:#BAE6FD">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }
  else if (tpl === 'radio-antigo') {
    const dialX = 15 + ((sceneIdx * 24 + localT * 10) % 70);
    txt.innerHTML = \`
      <div style="position:absolute;left:40px;right:40px;top:170px;background:#3E271A;border:8px solid #78350F;border-radius:22px;padding:26px;box-shadow:0 20px 44px rgba(0,0,0,0.5);opacity:\${enterP}">
        <div style="position:relative;height:66px;background:#FEF3C7;border-radius:10px;border:3px solid #2B1B12;display:flex;align-items:center;justify-content:space-around;font-family:monospace;font-weight:900;color:#78350F;font-size:18px;margin-bottom:22px">
          <span>88</span><span>94</span><span>98.5</span><span>104</span><span>108</span>
          <div style="position:absolute;top:0;bottom:0;left:\${dialX.toFixed(0)}%;width:4px;background:#DC2626"></div>
        </div>
        <div style="font-size:18px;font-weight:900;color:#F59E0B;letter-spacing:2px">📻 \${esc(cena.rotulo)}</div>
        <div style="margin-top:10px;font-family:Georgia,serif;font-size:42px;font-weight:900;color:#FEF3C7;line-height:1.12">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:14px;font-size:22px;color:#FDE68A">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }
  else if (tpl === 'adesivos-cupom') {
    txt.innerHTML = \`
      <div style="position:absolute;left:46px;right:46px;top:220px;background:#FFF;border:4px dashed #EA580C;border-radius:20px;padding:30px;transform:rotate(-1.5deg);box-shadow:0 18px 40px rgba(234,88,12,0.18);opacity:\${enterP}">
        <div style="display:inline-block;background:#EA580C;color:#FFF;padding:6px 16px;border-radius:999px;font-size:17px;font-weight:900">🎟️ \${esc(cena.rotulo)}</div>
        <div style="margin-top:16px;font-size:44px;font-weight:900;color:#18181B;line-height:1.1">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:14px;font-size:22px;color:#52525B;font-weight:700">\${esc(cena.apoio)}</div>\` : ''}
        <div style="margin-top:20px;height:28px;background:repeating-linear-gradient(90deg,#18181B 0 4px,transparent 4px 8px,#18181B 8px 10px,transparent 10px 15px)"></div>
      </div>\`;
  }
  else if (tpl === 'caderno-laboratorio') {
    txt.innerHTML = \`
      <div style="position:absolute;inset:0;background-image:linear-gradient(rgba(5,150,105,0.14) 1px,transparent 1px),linear-gradient(90deg,rgba(5,150,105,0.14) 1px,transparent 1px);background-size:32px 32px;z-index:-1"></div>
      <div style="position:absolute;left:44px;right:44px;top:200px;background:#FFF;border-left:10px solid #059669;border-radius:12px;padding:28px;box-shadow:0 14px 30px rgba(6,78,59,0.12);opacity:\${enterP}">
        <div style="font-family:monospace;font-size:17px;font-weight:900;color:#059669;letter-spacing:2px">🔬 LAB NOTE #0\${sceneIdx+1} · \${esc(cena.rotulo)}</div>
        <div style="margin-top:12px;font-size:42px;font-weight:900;color:#064E3B;line-height:1.14">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:14px;font-size:22px;color:#047857;font-weight:600">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }
  else if (tpl === 'linha-dourada') {
    const dp = easeOutCubic(localT / 0.75);
    svg.innerHTML = \`<svg width="\${WIDTH}" height="\${HEIGHT}" viewBox="0 0 \${WIDTH} \${HEIGHT}"><rect x="44" y="160" width="\${WIDTH-88}" height="560" rx="22" fill="none" stroke="#D4AF37" stroke-width="3" stroke-dasharray="2400" stroke-dashoffset="\${(2400*(1-dp)).toFixed(0)}"/></svg>\`;
    txt.innerHTML = \`
      <div style="position:absolute;left:76px;right:76px;top:250px;text-align:center;opacity:\${enterP}">
        <div style="font-size:18px;font-weight:800;color:#D4AF37;letter-spacing:4px;text-transform:uppercase">\${esc(cena.rotulo)}</div>
        <div style="margin-top:20px;font-family:Georgia,serif;font-weight:900;font-size:48px;color:#FAF5E8;line-height:1.12">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:20px;font-size:23px;color:#D4AF37;font-style:italic">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }
  else if (tpl === 'art-deco') {
    txt.innerHTML = \`
      <div style="position:absolute;inset:32px;border:4px solid #C9A227;pointer-events:none"></div>
      <div style="position:absolute;inset:46px;border:2px solid rgba(201,162,39,0.55);pointer-events:none"></div>
      <div style="position:absolute;left:72px;right:72px;top:240px;text-align:center;opacity:\${enterP}">
        <div style="font-size:19px;font-weight:900;color:#C9A227;letter-spacing:5px;text-transform:uppercase">◆ \${esc(cena.rotulo)} ◆</div>
        <div style="margin-top:20px;font-family:Georgia,serif;font-weight:900;font-size:48px;color:#F5E6C4;line-height:1.1;letter-spacing:1px">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:18px;font-size:23px;color:#E5C76B">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }
  else if (tpl === 'manuscrito-medieval') {
    txt.innerHTML = \`
      <div style="position:absolute;inset:34px;border:8px double #991B1B;border-radius:10px;pointer-events:none"></div>
      <div style="position:absolute;left:64px;right:64px;top:210px;opacity:\${enterP}">
        <div style="font-family:Georgia,serif;font-size:20px;font-weight:900;color:#991B1B;letter-spacing:2px;text-transform:uppercase">📜 \${esc(cena.rotulo)}</div>
        <div style="margin-top:16px;font-family:Georgia,serif;font-weight:900;font-size:46px;color:#2B1810;line-height:1.14">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:18px;font-family:Georgia,serif;font-style:italic;font-size:24px;color:#5C3A21">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }
  else if (tpl === 'inventor-renascentista') {
    svg.innerHTML = \`<svg width="\${WIDTH}" height="\${HEIGHT}" viewBox="0 0 \${WIDTH} \${HEIGHT}"><circle cx="\${WIDTH/2}" cy="460" r="220" fill="none" stroke="rgba(44,33,23,0.22)" stroke-width="2" stroke-dasharray="8 6"/><rect x="\${WIDTH/2-180}" y="280" width="360" height="360" fill="none" stroke="rgba(44,33,23,0.18)" stroke-width="2"/></svg>\`;
    txt.innerHTML = \`
      <div style="position:absolute;left:56px;right:56px;top:220px;text-align:center;opacity:\${enterP}">
        <div style="font-family:Georgia,serif;font-style:italic;font-size:20px;color:#7C2D12;font-weight:900">CODEX · 0\${sceneIdx+1} · \${esc(cena.rotulo)}</div>
        <div style="margin-top:16px;font-family:Georgia,serif;font-weight:900;font-size:46px;color:#2C2117;line-height:1.12">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:16px;font-family:Georgia,serif;font-style:italic;font-size:23px;color:#574636">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }
  else if (tpl === 'gravura-cobre') {
    txt.innerHTML = \`
      <div style="position:absolute;inset:0;background-image:repeating-linear-gradient(45deg,rgba(217,119,66,0.08) 0 2px,transparent 2px 8px);z-index:-1"></div>
      <div style="position:absolute;left:48px;right:48px;top:220px;border:3px solid #D97742;background:rgba(46,27,20,0.85);padding:32px;text-align:center;opacity:\${enterP}">
        <div style="font-family:Georgia,serif;font-size:19px;color:#D97742;letter-spacing:3px;text-transform:uppercase">\${esc(cena.rotulo)}</div>
        <div style="margin-top:16px;font-family:Georgia,serif;font-weight:900;font-size:46px;color:#F3D2B3;line-height:1.12">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:16px;font-size:23px;color:#E2B893">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }
  else if (tpl === 'vaso-grego') {
    txt.innerHTML = \`
      <div style="position:absolute;left:0;right:0;top:95px;height:28px;background:repeating-linear-gradient(90deg,#14110F 0 24px,#C85A28 24px 36px)"></div>
      <div style="position:absolute;left:0;right:0;bottom:215px;height:28px;background:repeating-linear-gradient(90deg,#14110F 0 24px,#C85A28 24px 36px)"></div>
      <div style="position:absolute;left:48px;right:48px;top:240px;text-align:center;opacity:\${enterP}">
        <div style="display:inline-block;background:#14110F;color:#F5D6B8;padding:8px 22px;font-family:Georgia,serif;font-size:19px;font-weight:900;letter-spacing:3px">🏺 \${esc(cena.rotulo)}</div>
        <div style="margin-top:20px;font-family:Georgia,serif;font-weight:900;font-size:48px;color:#14110F;line-height:1.1">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:16px;font-size:24px;color:#291D16;font-weight:700">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }
  else if (tpl === 'tumba-egipcia') {
    txt.innerHTML = \`
      <div style="position:absolute;left:0;right:0;top:96px;height:22px;background:linear-gradient(90deg,#1D4ED8,#FACC15,#B91C1C,#1D4ED8)"></div>
      <div style="position:absolute;left:54px;right:54px;top:210px;border:6px solid #1D2951;border-radius:120px;background:#E8CC92;padding:42px 30px;text-align:center;box-shadow:0 16px 36px rgba(29,41,81,0.22);opacity:\${enterP}">
        <div style="font-size:19px;font-weight:900;color:#1D4ED8;letter-spacing:3px">👁️ \${esc(cena.rotulo)}</div>
        <div style="margin-top:14px;font-family:Georgia,serif;font-weight:900;font-size:44px;color:#1D2951;line-height:1.12">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:14px;font-size:22px;color:#3B2F1E;font-weight:700">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }
  else if (tpl === 'pop-art-warhol') {
    txt.innerHTML = \`
      <div style="position:absolute;inset:0;display:grid;grid-template-columns:1fr 1fr;grid-template-rows:1fr 1fr;z-index:-1">
        <div style="background:#FACC15"></div><div style="background:#EC4899"></div><div style="background:#06B6D4"></div><div style="background:#FB923C"></div>
      </div>
      <div style="position:absolute;left:42px;right:42px;top:250px;background:#FFF;border:7px solid #111;padding:28px;box-shadow:14px 14px 0 #111;transform:rotate(-2deg);opacity:\${enterP}">
        <div style="display:inline-block;background:#EC4899;color:#FFF;padding:5px 14px;font-size:18px;font-weight:900;border:3px solid #111">\${esc(cena.rotulo)}</div>
        <div style="margin-top:14px;font-size:46px;font-weight:900;color:#111;line-height:1.06;text-transform:uppercase">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:12px;font-size:22px;font-weight:800;color:#334155">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }
  else if (tpl === 'gibi-anos-40') {
    txt.innerHTML = \`
      <div style="position:absolute;left:34px;right:34px;top:115px;border:5px solid #18181B;background:#FFF8DF;padding:12px 18px;display:flex;justify-content:space-between;align-items:center;font-weight:900;color:#18181B;opacity:\${enterP}">
        <span style="font-size:22px">EDIÇÃO #0\${sceneIdx+1}</span><span style="background:#DC2626;color:#FDE047;padding:4px 12px;border-radius:999px;font-size:20px">10¢</span>
      </div>
      <div style="position:absolute;left:34px;right:34px;top:210px;border:5px solid #18181B;background:#DC2626;padding:30px;box-shadow:10px 10px 0 #18181B;opacity:\${enterP}">
        <div style="font-size:48px;font-weight:900;color:#FDE047;line-height:1.06;text-shadow:4px 4px 0 #18181B;text-transform:uppercase">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:16px;background:#FFF8DF;border:3px solid #18181B;padding:12px 16px;font-size:22px;font-weight:900;color:#18181B">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }
  else if (tpl === 'noite-chuvosa-pixel') {
    const drops = Array.from({length: 14}, (_, k) => {
      const rx = 40 + ((k * 53) % (WIDTH - 80));
      const ry = ((t * 360 + k * 95) % HEIGHT);
      return \`<div style="position:absolute;left:\${rx}px;top:\${ry.toFixed(0)}px;width:4px;height:22px;background:rgba(56,189,248,0.55)"></div>\`;
    }).join('');
    txt.innerHTML = \`
      \${drops}
      <div style="position:absolute;left:46px;right:46px;top:240px;background:rgba(30,41,59,0.88);border:4px solid #38BDF8;padding:28px;box-shadow:0 18px 40px rgba(0,0,0,0.5);opacity:\${enterP}">
        <div style="font-family:monospace;font-size:18px;color:#F59E0B;font-weight:900">🌧️ \${esc(cena.rotulo)}</div>
        <div style="margin-top:14px;font-family:monospace;font-size:40px;font-weight:900;color:#F8FAFC;line-height:1.16">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:14px;font-family:monospace;font-size:21px;color:#94A3B8">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }
  else if (tpl === 'auditorio-duelo') {
    const bulbs = Array.from({length: 10}, (_, k) => {
      const on = ((Math.floor(t * 6) + k) % 2) === 0;
      return \`<span style="width:22px;height:22px;border-radius:999px;background:\${on ? '#FDE047' : '#78350F'};box-shadow:\${on ? '0 0 16px #FACC15' : 'none'}"></span>\`;
    }).join('');
    txt.innerHTML = \`
      <div style="position:absolute;left:40px;right:40px;top:140px;display:flex;justify-content:space-between;padding:14px 20px;background:#200F2E;border:3px solid #F59E0B;border-radius:999px">\${bulbs}</div>
      <div style="position:absolute;left:42px;right:42px;top:250px;background:#200F2E;border:4px solid #F59E0B;border-radius:22px;padding:30px;text-align:center;box-shadow:0 0 40px rgba(245,158,11,0.3);opacity:\${enterP}">
        <div style="display:inline-block;background:#EF4444;color:#FFF;padding:6px 18px;border-radius:999px;font-size:18px;font-weight:900;letter-spacing:2px">💡 DUELO · \${esc(cena.rotulo)}</div>
        <div style="margin-top:18px;font-size:46px;font-weight:900;color:#FFF;line-height:1.1">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:16px;font-size:23px;color:#FDE047;font-weight:700">\${esc(cena.apoio)}</div>\` : ''}
      </div>\`;
  }

  // ===================== +35 ESTILOS RESTANTES DA GALERIA =====================
  else if (tpl === 'tribunal-madeira') {
    txt.innerHTML = \`<div style="position:absolute;inset:24px;border:10px solid #78350F;border-radius:12px;pointer-events:none"></div><div style="position:absolute;left:0;right:0;bottom:215px;height:340px;opacity:\${enterP}">\${desenharCenarioCgn('tribunal-madeira', t)}</div><div style="position:absolute;left:56px;right:56px;top:145px;background:#3E2216;border:3px solid #D97706;border-radius:16px;padding:26px;text-align:center;box-shadow:0 18px 40px rgba(0,0,0,0.45);opacity:\${enterP}"><div style="display:inline-block;background:#D97706;color:#1C0F0A;padding:6px 18px;border-radius:6px;font-weight:900;font-size:18px;letter-spacing:2px">⚖️ CASO #0\${sceneIdx+1} · \${esc(cena.rotulo)}</div><div style="margin-top:14px;font-family:Georgia,serif;font-size:38px;font-weight:900;color:#FEF3C7;line-height:1.12">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'sitcom-balcao') {
    txt.innerHTML = \`<div style="position:absolute;inset:0;background-image:linear-gradient(rgba(255,255,255,0.08) 2px,transparent 2px),linear-gradient(90deg,rgba(255,255,255,0.08) 2px,transparent 2px);background-size:46px 46px;z-index:-1"></div><div style="position:absolute;left:0;right:0;bottom:215px;height:350px;opacity:\${enterP}">\${desenharCenarioCgn('sitcom-balcao', t)}</div><div style="position:absolute;left:46px;right:46px;top:140px;background:#FFFBEB;border:6px solid #134E4A;border-radius:20px;padding:26px;box-shadow:12px 12px 0 #F43F5E;opacity:\${enterP}"><span style="background:#F43F5E;color:#FFF;padding:5px 14px;border-radius:99px;font-weight:900;font-size:17px">☕ ON AIR · \${esc(cena.rotulo)}</span><div style="margin-top:12px;font-size:38px;font-weight:900;color:#134E4A;line-height:1.1">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'computador-retro') {
    txt.innerHTML = \`<div style="position:absolute;left:40px;right:40px;top:185px;background:#C0C0C0;border:4px solid #FFF;border-right-color:#404040;border-bottom-color:#404040;box-shadow:10px 10px 0 rgba(0,0,0,0.35);opacity:\${enterP}"><div style="background:#000080;color:#FFF;padding:10px 14px;display:flex;justify-content:space-between;font-family:monospace;font-weight:900;font-size:18px"><span>🖥️ C:\\CGN\\\${esc(cena.rotulo)}.EXE</span><span>_ □ ✕</span></div><div style="padding:26px"><div style="font-family:monospace;font-size:38px;font-weight:900;color:#000;line-height:1.15">\${esc(cena.titulo)}</div>\${cena.apoio ? \`<div style="margin-top:14px;font-family:monospace;font-size:21px;color:#262626">\${esc(cena.apoio)}</div>\` : ''}</div></div>\`;
  }
  else if (tpl === 'galpao-neon') {
    txt.innerHTML = \`<div style="position:absolute;left:40px;right:40px;top:120px;height:8px;background:linear-gradient(90deg,#22D3EE,#E879F9);box-shadow:0 0 24px #E879F9"></div><div style="position:absolute;left:44px;right:44px;top:220px;background:#1B1F27;border-left:8px solid #22D3EE;border-right:8px solid #E879F9;padding:30px;opacity:\${enterP}"><div style="font-family:monospace;font-size:18px;color:#67E8F9;letter-spacing:2px">🏭 SETOR 0\${sceneIdx+1} · \${esc(cena.rotulo)}</div><div style="margin-top:14px;font-size:44px;font-weight:900;color:#FFF;line-height:1.1">\${esc(cena.titulo)}</div>\${cena.apoio ? \`<div style="margin-top:14px;font-size:22px;color:#F0ABFC">\${esc(cena.apoio)}</div>\` : ''}</div>\`;
  }
  else if (tpl === 'livro-popup') {
    txt.innerHTML = \`<div style="position:absolute;left:40px;right:40px;top:200px;background:#FFFDF7;border-radius:16px;padding:32px;box-shadow:0 24px 48px rgba(0,0,0,0.22);border-bottom:14px solid #D6CFC2;transform:perspective(800px) rotateX(6deg);opacity:\${enterP}"><div style="position:absolute;left:50%;top:0;bottom:0;width:2px;background:rgba(0,0,0,0.08)"></div><span style="background:#EA580C;color:#FFF;padding:5px 14px;border-radius:6px;font-size:16px;font-weight:900">📖 CAP. 0\${sceneIdx+1} · \${esc(cena.rotulo)}</span><div style="margin-top:16px;font-family:Georgia,serif;font-size:42px;font-weight:900;color:#1C1917;line-height:1.12">\${esc(cena.titulo)}</div>\${cena.apoio ? \`<div style="margin-top:14px;font-size:22px;color:#57534E">\${esc(cena.apoio)}</div>\` : ''}</div>\`;
  }
  else if (tpl === 'ceu-anime') {
    txt.innerHTML = \`<div style="position:absolute;inset:0;background:linear-gradient(180deg,#1E1B4B 0%,#6D28D9 35%,#F97316 72%,#FDE047 100%)"></div><div style="position:absolute;left:44px;right:44px;top:260px;text-align:center;opacity:\${enterP}"><span style="background:rgba(255,255,255,0.22);backdrop-filter:blur(8px);color:#FFF;padding:7px 18px;border-radius:99px;font-size:18px;font-weight:900">🌅 \${esc(cena.rotulo)}</span><div style="margin-top:18px;font-size:50px;font-weight:900;color:#FFF;line-height:1.08;text-shadow:0 6px 24px rgba(30,27,75,0.55)">\${esc(cena.titulo)}</div>\${cena.apoio ? \`<div style="margin-top:16px;font-size:24px;color:#FFF7ED;font-weight:700">\${esc(cena.apoio)}</div>\` : ''}</div>\`;
  }
  else if (tpl === 'luz-tarde') {
    txt.innerHTML = \`<div style="position:absolute;inset:0;background:linear-gradient(125deg,rgba(251,191,36,0.28) 0%,transparent 45%,rgba(251,191,36,0.18) 70%,transparent 100%)"></div><div style="position:absolute;left:52px;right:52px;top:230px;background:rgba(255,251,245,0.92);border-radius:22px;padding:34px;box-shadow:0 20px 44px rgba(120,53,15,0.12);opacity:\${enterP}"><div style="font-size:18px;font-weight:800;color:#D97706;letter-spacing:2px">🌤️ \${esc(cena.rotulo)}</div><div style="margin-top:14px;font-family:Georgia,serif;font-size:44px;font-weight:900;color:#3B2F2F;line-height:1.14">\${esc(cena.titulo)}</div>\${cena.apoio ? \`<div style="margin-top:16px;font-size:23px;color:#78716C">\${esc(cena.apoio)}</div>\` : ''}</div>\`;
  }
  else if (tpl === 'relogios-derretem') {
    txt.innerHTML = \`<div style="position:absolute;inset:0;background:linear-gradient(180deg,#1E3A5F 58%,#D9B978 58%)"></div><div style="position:absolute;left:46px;right:46px;top:210px;background:rgba(30,58,95,0.88);border:3px solid #F59E0B;border-radius:40px 40px 18px 60px;padding:32px;text-align:center;opacity:\${enterP}"><div style="font-size:20px;font-weight:900;color:#F59E0B">🕰️ \${esc(cena.rotulo)}</div><div style="margin-top:14px;font-family:Georgia,serif;font-style:italic;font-size:46px;font-weight:900;color:#FEF3C7;line-height:1.1">\${esc(cena.titulo)}</div>\${cena.apoio ? \`<div style="margin-top:14px;font-size:23px;color:#FDE68A">\${esc(cena.apoio)}</div>\` : ''}</div>\`;
  }
  else if (tpl === 'aguada-nanquim') {
    txt.innerHTML = \`<div style="position:absolute;top:140px;right:-40px;width:300px;height:300px;border-radius:999px;background:radial-gradient(circle,rgba(24,24,27,0.18),transparent 70%)"></div><div style="position:absolute;left:50px;right:50px;top:230px;border-left:6px solid #18181B;padding-left:26px;opacity:\${enterP}"><div style="font-family:Georgia,serif;font-size:19px;font-weight:900;color:#DC2626;letter-spacing:2px">🖌️ \${esc(cena.rotulo)}</div><div style="margin-top:14px;font-family:Georgia,serif;font-size:48px;font-weight:900;color:#18181B;line-height:1.1">\${esc(cena.titulo)}</div>\${cena.apoio ? \`<div style="margin-top:16px;font-size:23px;color:#52525B">\${esc(cena.apoio)}</div>\` : ''}</div>\`;
  }
  else if (tpl === 'micangas-pixel') {
    txt.innerHTML = \`<div style="position:absolute;inset:0;background-image:radial-gradient(rgba(168,85,247,0.35) 4px,transparent 4px);background-size:22px 22px;z-index:-1"></div><div style="position:absolute;left:44px;right:44px;top:230px;background:#27272A;border:5px dotted #EC4899;border-radius:20px;padding:30px;text-align:center;opacity:\${enterP}"><div style="font-family:monospace;font-size:18px;color:#F472B6;font-weight:900">🟣 \${esc(cena.rotulo)}</div><div style="margin-top:14px;font-family:monospace;font-size:42px;font-weight:900;color:#FFF;line-height:1.12">\${esc(cena.titulo)}</div>\${cena.apoio ? \`<div style="margin-top:14px;font-size:22px;color:#D8B4FE">\${esc(cena.apoio)}</div>\` : ''}</div>\`;
  }
  else if (tpl === 'analise-esportiva') {
    svg.innerHTML = \`<svg width="\${WIDTH}" height="\${HEIGHT}" viewBox="0 0 \${WIDTH} \${HEIGHT}"><rect x="36" y="120" width="\${WIDTH-72}" height="680" fill="none" stroke="rgba(255,255,255,0.35)" stroke-width="4"/><circle cx="\${WIDTH/2}" cy="460" r="110" fill="none" stroke="rgba(255,255,255,0.35)" stroke-width="4"/><line x1="36" y1="460" x2="\${WIDTH-36}" y2="460" stroke="rgba(255,255,255,0.35)" stroke-width="4"/></svg>\`;
    txt.innerHTML = \`<div style="position:absolute;left:52px;right:52px;top:240px;background:rgba(20,83,45,0.9);border:3px solid #FACC15;border-radius:18px;padding:28px;text-align:center;opacity:\${enterP}"><span style="background:#FACC15;color:#14532D;padding:5px 16px;border-radius:99px;font-weight:900;font-size:18px">⚽ TÁTICA · \${esc(cena.rotulo)}</span><div style="margin-top:16px;font-size:44px;font-weight:900;color:#FFF;line-height:1.1">\${esc(cena.titulo)}</div>\${cena.apoio ? \`<div style="margin-top:14px;font-size:22px;color:#BBF7D0">\${esc(cena.apoio)}</div>\` : ''}</div>\`;
  }
  else if (tpl === 'explicativo-matematico') {
    const dp = easeOutCubic(localT / 0.75);
    svg.innerHTML = \`<svg width="\${WIDTH}" height="\${HEIGHT}" viewBox="0 0 \${WIDTH} \${HEIGHT}"><line x1="60" y1="740" x2="\${WIDTH-60}" y2="740" stroke="#475569" stroke-width="3"/><line x1="120" y1="540" x2="120" y2="780" stroke="#475569" stroke-width="3"/><path d="M 120 730 Q 280 710, 420 620 T 640 550" fill="none" stroke="#38BDF8" stroke-width="6" stroke-dasharray="700" stroke-dashoffset="\${(700*(1-dp)).toFixed(0)}"/></svg>\`;
    txt.innerHTML = \`<div style="position:absolute;left:48px;right:48px;top:170px;opacity:\${enterP}"><div style="font-family:Georgia,serif;font-style:italic;font-size:22px;color:#38BDF8">f(x) · \${esc(cena.rotulo)}</div><div style="margin-top:12px;font-size:46px;font-weight:900;color:#FFF;line-height:1.12">\${esc(cena.titulo)}</div>\${cena.apoio ? \`<div style="margin-top:14px;font-size:23px;color:#94A3B8">\${esc(cena.apoio)}</div>\` : ''}</div>\`;
  }
  else if (tpl === 'ciencia-escalas') {
    txt.innerHTML = \`<div style="position:absolute;left:42px;top:140px;bottom:240px;width:4px;background:#10B981"></div><div style="position:absolute;left:74px;right:44px;top:200px;opacity:\${enterP}"><div style="font-family:monospace;font-size:20px;color:#10B981;font-weight:900">🔭 ESCALA 10^\${sceneIdx+3} · \${esc(cena.rotulo)}</div><div style="margin-top:14px;font-size:46px;font-weight:900;color:#FFF;line-height:1.1">\${esc(cena.titulo)}</div>\${cena.apoio ? \`<div style="margin-top:16px;font-size:23px;color:#A7F3D0">\${esc(cena.apoio)}</div>\` : ''}</div>\`;
  }
  else if (tpl === 'corte-tecnico') {
    txt.innerHTML = \`<div style="position:absolute;left:44px;right:44px;top:210px;background:#FFF;border:2px solid #0F172A;padding:30px;opacity:\${enterP}"><div style="display:flex;justify-content:space-between;border-bottom:2px solid #0F172A;padding-bottom:10px;font-family:monospace;font-size:17px;font-weight:900;color:#2563EB"><span>✂️ CORTE A-A</span><span>\${esc(cena.rotulo)}</span></div><div style="margin-top:18px;font-size:42px;font-weight:900;color:#0F172A;line-height:1.14">\${esc(cena.titulo)}</div>\${cena.apoio ? \`<div style="margin-top:14px;font-size:22px;color:#475569">\${esc(cena.apoio)}</div>\` : ''}</div>\`;
  }
  else if (tpl === 'produto-vidro') {
    txt.innerHTML = \`<div style="position:absolute;left:46px;right:46px;top:220px;background:rgba(255,255,255,0.72);border:2px solid #FFF;border-radius:30px;padding:34px;box-shadow:0 24px 50px rgba(99,102,241,0.18);opacity:\${enterP}"><div style="font-size:18px;font-weight:900;color:#6366F1;letter-spacing:2px">💎 \${esc(cena.rotulo)}</div><div style="margin-top:14px;font-size:44px;font-weight:900;color:#0F172A;line-height:1.12">\${esc(cena.titulo)}</div>\${cena.apoio ? \`<div style="margin-top:14px;font-size:22px;color:#475569">\${esc(cena.apoio)}</div>\` : ''}</div>\`;
  }
  else if (tpl === 'catalogo-branco') {
    txt.innerHTML = \`<div style="position:absolute;left:48px;right:48px;top:160px;border-top:2px solid #09090B;padding-top:16px;opacity:\${enterP}"><div style="display:flex;justify-content:space-between;font-family:monospace;font-size:16px;color:#52525B"><span>SKU #00\${sceneIdx+1}</span><span>\${esc(cena.rotulo)}</span></div><div style="margin-top:24px;font-size:50px;font-weight:900;color:#09090B;line-height:1.06;letter-spacing:-1.5px">\${esc(cena.titulo)}</div>\${cena.apoio ? \`<div style="margin-top:18px;font-size:23px;color:#52525B">\${esc(cena.apoio)}</div>\` : ''}</div>\`;
  }
  else if (tpl === 'quadro-infinito') {
    txt.innerHTML = \`<div style="position:absolute;inset:0;background-image:radial-gradient(#94A3B8 1.5px,transparent 1.5px);background-size:26px 26px;z-index:-1"></div><div style="position:absolute;left:48px;right:48px;top:210px;background:#FFF;border:2px solid #6366F1;border-radius:18px;padding:28px;box-shadow:0 18px 36px rgba(99,102,241,0.16);opacity:\${enterP}"><span style="background:#6366F1;color:#FFF;padding:5px 14px;border-radius:99px;font-size:16px;font-weight:900">🗂️ \${esc(cena.rotulo)}</span><div style="margin-top:14px;font-size:42px;font-weight:900;color:#0F172A;line-height:1.12">\${esc(cena.titulo)}</div>\${cena.apoio ? \`<div style="margin-top:14px;font-size:22px;color:#475569">\${esc(cena.apoio)}</div>\` : ''}</div>\`;
  }
  else if (tpl === 'silhuetas-ritmo') {
    const bars = Array.from({length: 12}, (_, k) => \`<div style="flex:1;height:\${Math.round(35 + Math.abs(Math.sin(t*6+k))*95)}px;background:#111;border-radius:6px 6px 0 0"></div>\`).join('');
    txt.innerHTML = \`<div style="position:absolute;left:44px;right:44px;top:180px;opacity:\${enterP}"><span style="background:#111;color:#FFF;padding:6px 16px;border-radius:99px;font-size:18px;font-weight:900">🎵 \${esc(cena.rotulo)}</span><div style="margin-top:18px;font-size:52px;font-weight:900;color:#111;line-height:1.05">\${esc(cena.titulo)}</div>\${cena.apoio ? \`<div style="margin-top:14px;font-size:24px;color:#FFF;font-weight:800">\${esc(cena.apoio)}</div>\` : ''}</div><div style="position:absolute;left:44px;right:44px;bottom:225px;height:140px;display:flex;align-items:flex-end;gap:10px">\${bars}</div>\`;
  }
  else if (tpl === 'sinfonia-cidade') {
    txt.innerHTML = \`<div style="position:absolute;left:44px;right:44px;top:210px;opacity:\${enterP}"><div style="font-size:18px;font-weight:900;color:#F59E0B;letter-spacing:3px">🌆 \${esc(cena.rotulo)}</div><div style="margin-top:14px;font-size:48px;font-weight:900;color:#FFF;line-height:1.08">\${esc(cena.titulo)}</div>\${cena.apoio ? \`<div style="margin-top:16px;font-size:23px;color:#FDE68A">\${esc(cena.apoio)}</div>\` : ''}</div><div style="position:absolute;left:0;right:0;bottom:215px;height:120px;display:flex;align-items:flex-end;gap:8px;padding:0 24px"><div style="flex:1;height:80px;background:#1E293B;border-top:4px solid #F59E0B"></div><div style="flex:1.2;height:120px;background:#1E293B;border-top:4px solid #38BDF8"></div><div style="flex:1;height:65px;background:#1E293B;border-top:4px solid #F59E0B"></div><div style="flex:1.4;height:105px;background:#1E293B;border-top:4px solid #A855F7"></div></div>\`;
  }
  else if (tpl === 'pergunta-resposta') {
    txt.innerHTML = \`<div style="position:absolute;left:40px;right:40px;top:160px;background:#581C87;border:3px solid #D8B4FE;border-radius:20px;padding:26px;opacity:\${enterP}"><div style="font-size:17px;font-weight:900;color:#E9D5FF">❓ PERGUNTA · \${esc(cena.rotulo)}</div><div style="margin-top:10px;font-size:38px;font-weight:900;color:#FFF;line-height:1.12">\${esc(cena.titulo)}</div></div><div style="position:absolute;left:40px;right:40px;top:490px;background:#065F46;border:3px solid #34D399;border-radius:20px;padding:26px;opacity:\${enterP}"><div style="font-size:17px;font-weight:900;color:#6EE7B7">✅ RESPOSTA</div><div style="margin-top:10px;font-size:30px;font-weight:800;color:#FFF;line-height:1.2">\${esc(cena.apoio || cena.palavraChave)}</div></div>\`;
  }
  else if (tpl === 'problema-some') {
    const fade = clamp(1 - localT * 0.7, 0.25, 1);
    txt.innerHTML = \`<div style="position:absolute;left:44px;right:44px;top:170px;opacity:\${fade.toFixed(2)}"><span style="background:#EF4444;color:#FFF;padding:5px 14px;border-radius:6px;font-size:16px;font-weight:900">✕ PROBLEMA</span><div style="margin-top:10px;font-size:34px;font-weight:800;color:#A1A1AA;text-decoration:line-through">\${esc(cena.rotulo)}</div></div><div style="position:absolute;left:44px;right:44px;top:370px;background:#052E16;border:3px solid #22C55E;border-radius:20px;padding:30px;opacity:\${enterP}"><span style="background:#22C55E;color:#052E16;padding:5px 14px;border-radius:6px;font-size:17px;font-weight:900">✓ SOLUÇÃO</span><div style="margin-top:14px;font-size:44px;font-weight:900;color:#FFF;line-height:1.1">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'vitrine-marca') {
    txt.innerHTML = \`<div style="position:absolute;left:44px;right:44px;top:135px;display:flex;gap:10px"><div style="flex:1;height:44px;border-radius:10px;background:#4F46E5"></div><div style="flex:1;height:44px;border-radius:10px;background:#06B6D4"></div><div style="flex:1;height:44px;border-radius:10px;background:#F59E0B"></div><div style="flex:1;height:44px;border-radius:10px;background:#18181B"></div></div><div style="position:absolute;left:44px;right:44px;top:220px;background:#FFF;border-radius:22px;padding:32px;box-shadow:0 18px 38px rgba(0,0,0,0.08);opacity:\${enterP}"><div style="font-size:17px;font-weight:900;color:#4F46E5;letter-spacing:2px">🎨 BRANDBOOK · \${esc(cena.rotulo)}</div><div style="margin-top:14px;font-size:46px;font-weight:900;color:#18181B;line-height:1.08">\${esc(cena.titulo)}</div>\${cena.apoio ? \`<div style="margin-top:14px;font-size:22px;color:#52525B">\${esc(cena.apoio)}</div>\` : ''}</div>\`;
  }
  else if (tpl === 'poster-colorblock') {
    txt.innerHTML = \`<div style="position:absolute;top:0;left:0;width:55%;height:42%;background:#2563EB"></div><div style="position:absolute;bottom:0;right:0;width:50%;height:35%;background:#FACC15"></div><div style="position:absolute;left:40px;right:40px;top:240px;background:#111;padding:32px;opacity:\${enterP}"><div style="font-size:18px;font-weight:900;color:#FACC15;letter-spacing:3px">\${esc(cena.rotulo)}</div><div style="margin-top:14px;font-size:48px;font-weight:900;color:#FFF;line-height:1.06;text-transform:uppercase">\${esc(cena.titulo)}</div>\${cena.apoio ? \`<div style="margin-top:14px;font-size:22px;color:#E5E7EB">\${esc(cena.apoio)}</div>\` : ''}</div>\`;
  }
  else if (tpl === 'demo-calmo') {
    txt.innerHTML = \`<div style="position:absolute;left:48px;right:48px;top:220px;background:#FFF;border-radius:28px;padding:36px;box-shadow:0 18px 40px rgba(77,124,15,0.1);opacity:\${enterP}"><span style="background:#ECFCCB;color:#3F6212;padding:6px 16px;border-radius:99px;font-size:17px;font-weight:800">🌿 \${esc(cena.rotulo)}</span><div style="margin-top:16px;font-size:44px;font-weight:900;color:#1F2937;line-height:1.14">\${esc(cena.titulo)}</div>\${cena.apoio ? \`<div style="margin-top:14px;font-size:22px;color:#4B5563">\${esc(cena.apoio)}</div>\` : ''}</div>\`;
  }
  else if (tpl === 'promo-alta-energia') {
    txt.innerHTML = \`<div style="position:absolute;left:-20px;right:-20px;top:110px;height:36px;background:repeating-linear-gradient(-45deg,#111 0 20px,#FACC15 20px 40px)"></div><div style="position:absolute;left:38px;right:38px;top:220px;background:#111;border:6px solid #EF4444;padding:30px;transform:rotate(-2.5deg);box-shadow:14px 14px 0 #EF4444;opacity:\${enterP}"><div style="font-size:20px;font-weight:900;color:#FACC15;letter-spacing:2px">⚡ \${esc(cena.rotulo)}</div><div style="margin-top:12px;font-size:50px;font-weight:900;color:#FFF;line-height:1.05;text-transform:uppercase">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'pastel-alegre') {
    txt.innerHTML = \`<div style="position:absolute;top:110px;left:36px;width:120px;height:120px;border-radius:99px;background:#A7F3D0"></div><div style="position:absolute;bottom:230px;right:36px;width:140px;height:140px;border-radius:99px;background:#FDE68A"></div><div style="position:absolute;left:46px;right:46px;top:230px;background:#FFF;border-radius:32px;padding:34px;box-shadow:0 16px 36px rgba(236,72,153,0.16);opacity:\${enterP}"><span style="background:#14B8A6;color:#FFF;padding:6px 16px;border-radius:99px;font-size:17px;font-weight:900">🧁 \${esc(cena.rotulo)}</span><div style="margin-top:16px;font-size:44px;font-weight:900;color:#3B0764;line-height:1.12">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'tipografia-cinetica') {
    const slide = Math.round((1 - enterP) * 80);
    txt.innerHTML = \`<div style="position:absolute;left:36px;right:36px;top:210px;transform:translateX(\${slide}px);opacity:\${enterP}"><div style="font-size:74px;font-weight:900;color:transparent;-webkit-text-stroke:2px rgba(255,255,255,0.28);line-height:0.95;text-transform:uppercase">\${esc(cena.rotulo)}</div><div style="margin:12px 0;font-size:60px;font-weight:900;color:#FFF;line-height:1.02;text-transform:uppercase">\${esc(cena.titulo)}</div><div style="font-size:32px;font-weight:900;color:#F43F5E;text-transform:uppercase">\${esc(cena.apoio || cena.palavraChave)}</div></div>\`;
  }
  else if (tpl === 'papel-antes-depois') {
    txt.innerHTML = \`<div style="position:absolute;left:50%;top:140px;bottom:230px;border-left:4px dashed #94A3B8"></div><div style="position:absolute;left:36px;width:43%;top:240px;background:#E5E7EB;border-radius:16px;padding:22px;opacity:\${enterP}"><div style="font-size:16px;font-weight:900;color:#6B7280">ANTES</div><div style="margin-top:10px;font-size:26px;font-weight:800;color:#374151">\${esc(cena.rotulo)}</div></div><div style="position:absolute;right:36px;width:43%;top:240px;background:#059669;border-radius:16px;padding:22px;box-shadow:0 16px 32px rgba(5,150,105,0.28);opacity:\${enterP}"><div style="font-size:16px;font-weight:900;color:#A7F3D0">DEPOIS</div><div style="margin-top:10px;font-size:28px;font-weight:900;color:#FFF">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'colagem-ritmica') {
    txt.innerHTML = \`<div style="position:absolute;left:44px;right:64px;top:190px;background:#FEF08A;padding:26px;transform:rotate(-3deg);box-shadow:0 14px 30px rgba(0,0,0,0.3);opacity:\${enterP}"><div style="font-size:17px;font-weight:900;color:#EA580C">✂️ \${esc(cena.rotulo)}</div><div style="margin-top:8px;font-size:42px;font-weight:900;color:#0F172A;line-height:1.1">\${esc(cena.titulo)}</div></div><div style="position:absolute;left:64px;right:44px;top:490px;background:#F97316;color:#FFF;padding:22px;transform:rotate(2.5deg);font-size:26px;font-weight:900;box-shadow:0 14px 30px rgba(0,0,0,0.3);opacity:\${enterP}">\${esc(cena.apoio || cena.palavraChave)}</div>\`;
  }
  else if (tpl === 'frase-uso-resultado') {
    txt.innerHTML = \`<div style="position:absolute;left:44px;right:44px;top:160px;display:flex;flex-direction:column;gap:18px;opacity:\${enterP}"><div style="background:#FFF;border-left:8px solid #2563EB;border-radius:14px;padding:22px;box-shadow:0 8px 22px rgba(0,0,0,0.06)"><div style="font-size:15px;font-weight:900;color:#2563EB">1. FRASE</div><div style="font-size:32px;font-weight:900;color:#18181B;margin-top:4px">\${esc(cena.titulo)}</div></div><div style="background:#2563EB;border-radius:14px;padding:22px;color:#FFF"><div style="font-size:15px;font-weight:900;color:#BFDBFE">2. RESULTADO</div><div style="font-size:26px;font-weight:800;margin-top:4px">\${esc(cena.apoio || cena.rotulo)}</div></div></div>\`;
  }
  else if (tpl === 'trinca-cinetica') {
    const s1 = Math.round((1 - enterP) * -100), s2 = Math.round((1 - enterP) * 100);
    txt.innerHTML = \`<div style="position:absolute;left:36px;right:36px;top:210px;display:flex;flex-direction:column;gap:16px"><div style="background:#EAB308;color:#09090B;padding:18px 22px;font-size:28px;font-weight:900;transform:translateX(\${s1}px)">\${esc(cena.rotulo)}</div><div style="background:#FFF;color:#09090B;padding:24px 22px;font-size:44px;font-weight:900;line-height:1.08;transform:translateX(\${s2}px)">\${esc(cena.titulo)}</div><div style="background:#27272A;color:#EAB308;padding:18px 22px;font-size:24px;font-weight:800;transform:translateX(\${s1}px)">\${esc(cena.apoio || cena.palavraChave)}</div></div>\`;
  }
  else if (tpl === 'objeto-cor-traco') {
    txt.innerHTML = \`<div style="position:absolute;left:46px;right:46px;top:210px;border:3px solid #111;background:#FFF;padding:32px;opacity:\${enterP}"><div style="width:64px;height:64px;border-radius:99px;background:#DC2626;margin-bottom:18px"></div><div style="font-size:17px;font-weight:900;color:#111;letter-spacing:2px;text-transform:uppercase">\${esc(cena.rotulo)}</div><div style="margin-top:12px;font-size:44px;font-weight:900;color:#111;line-height:1.1">\${esc(cena.titulo)}</div>\${cena.apoio ? \`<div style="margin-top:14px;font-size:22px;color:#404040">\${esc(cena.apoio)}</div>\` : ''}</div>\`;
  }
  else if (tpl === 'charge-diagonal') {
    txt.innerHTML = \`<div style="position:absolute;inset:0;background:#111;clip-path:polygon(0 58%,100% 42%,100% 100%,0 100%)"></div><div style="position:absolute;left:44px;right:44px;top:170px;background:#FFF;border:5px solid #111;border-radius:24px;padding:28px;box-shadow:10px 10px 0 #DC2626;opacity:\${enterP}"><span style="background:#DC2626;color:#FFF;padding:4px 12px;font-size:16px;font-weight:900">📰 \${esc(cena.rotulo)}</span><div style="margin-top:12px;font-size:42px;font-weight:900;color:#111;line-height:1.1">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'mecanismo-colorido') {
    const rot = (t * 45).toFixed(0);
    txt.innerHTML = \`<div style="position:absolute;top:110px;right:42px;width:120px;height:120px;border-radius:99px;border:16px dashed #F97316;transform:rotate(\${rot}deg)"></div><div style="position:absolute;bottom:235px;left:42px;width:100px;height:100px;border-radius:99px;border:14px dashed #38BDF8;transform:rotate(-\${rot}deg)"></div><div style="position:absolute;left:46px;right:46px;top:250px;background:#1E293B;border:3px solid #38BDF8;border-radius:22px;padding:30px;opacity:\${enterP}"><div style="font-size:18px;font-weight:900;color:#F97316">⚙️ \${esc(cena.rotulo)}</div><div style="margin-top:12px;font-size:44px;font-weight:900;color:#FFF;line-height:1.1">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'simulador-bolinhas') {
    const balls = [[60,160,'#EC4899',56],[540,220,'#38BDF8',70],[110,720,'#FACC15',48],[520,690,'#A855F7',62]].map(([bx,by,bc,bs],k)=>\`<div style="position:absolute;left:\${bx}px;top:\${Math.round(by+Math.sin(t*4+k)*26)}px;width:\${bs}px;height:\${bs}px;border-radius:99px;background:\${bc};opacity:0.85"></div>\`).join('');
    txt.innerHTML = \`\${balls}<div style="position:absolute;left:48px;right:48px;top:270px;background:rgba(30,41,59,0.88);border:2px solid rgba(255,255,255,0.2);border-radius:24px;padding:32px;text-align:center;opacity:\${enterP}"><div style="font-size:18px;font-weight:900;color:#38BDF8">🫧 \${esc(cena.rotulo)}</div><div style="margin-top:12px;font-size:44px;font-weight:900;color:#FFF;line-height:1.1">\${esc(cena.titulo)}</div></div>\`;
  }

  // ===================== +12 ESTILOS DE NOTÍCIAS (FLUXOVIRAL COMPLETO) =====================
  else if (tpl === 'impacto-noticias') {
    const foto = imgUrl ? \`<img src="\${esc(imgUrl)}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:0.45">\` : '';
    txt.innerHTML = \`\${foto}<div style="position:absolute;inset:0;background:linear-gradient(180deg,rgba(9,9,11,0.4),rgba(9,9,11,0.95) 75%)"></div><div style="position:absolute;left:40px;right:40px;top:240px;border-left:10px solid #EF4444;padding-left:24px;opacity:\${enterP}"><span style="background:#EF4444;color:#FFF;padding:6px 16px;font-size:18px;font-weight:900;letter-spacing:2px">🔥 \${esc(cena.rotulo)}</span><div style="margin-top:16px;font-size:52px;font-weight:900;color:#FFF;line-height:1.05;text-transform:uppercase">\${esc(cena.titulo)}</div>\${cena.apoio ? \`<div style="margin-top:16px;font-size:24px;color:#FACC15;font-weight:700">\${esc(cena.apoio)}</div>\` : ''}</div>\`;
  }
  else if (tpl === 'minimal-noticias') {
    const foto = imgUrl ? \`<img src="\${esc(imgUrl)}" style="width:100%;height:100%;object-fit:cover">\` : \`<div style="width:100%;height:100%;background:#E5E7EB"></div>\`;
    txt.innerHTML = \`<div style="position:absolute;left:48px;right:48px;top:130px;opacity:\${enterP}"><div style="font-size:15px;font-weight:800;color:#6B7280;letter-spacing:3px;text-transform:uppercase">\${esc(cena.rotulo)}</div><div style="margin-top:12px;font-size:42px;font-weight:900;color:#111827;line-height:1.12;letter-spacing:-1px">\${esc(cena.titulo)}</div><div style="margin-top:22px;height:360px;border-radius:16px;overflow:hidden;border:1px solid #E5E7EB">\${foto}</div>\${cena.apoio ? \`<div style="margin-top:16px;font-size:21px;color:#4B5563">\${esc(cena.apoio)}</div>\` : ''}</div>\`;
  }
  else if (tpl === 'noite-noticias') {
    const foto = imgUrl ? \`<img src="\${esc(imgUrl)}" style="width:100%;height:100%;object-fit:cover">\` : \`<div style="width:100%;height:100%;background:#1E293B"></div>\`;
    txt.innerHTML = \`<div style="position:absolute;left:42px;right:42px;top:125px;opacity:\${enterP}"><div style="display:flex;align-items:center;gap:10px"><span style="width:12px;height:12px;border-radius:99px;background:#38BDF8;box-shadow:0 0 12px #38BDF8"></span><span style="font-size:17px;font-weight:900;color:#38BDF8;letter-spacing:2.5px">🌙 EDIÇÃO DA NOITE · \${esc(cena.rotulo)}</span></div><div style="margin-top:14px;height:340px;border-radius:16px;overflow:hidden;border:2px solid rgba(56,189,248,0.4)">\${foto}</div><div style="margin-top:18px;font-size:40px;font-weight:900;color:#F8FAFC;line-height:1.12">\${esc(cena.titulo)}</div>\${cena.apoio ? \`<div style="margin-top:10px;font-size:21px;color:#94A3B8">\${esc(cena.apoio)}</div>\` : ''}</div>\`;
  }
  else if (tpl === 'arquivo-vivo') {
    const foto = imgUrl ? \`<img src="\${esc(imgUrl)}" style="width:100%;height:100%;object-fit:cover;filter:sepia(0.55) contrast(1.15)">\` : \`<div style="width:100%;height:100%;background:#D6CFC2"></div>\`;
    txt.innerHTML = \`<div style="position:absolute;left:44px;right:44px;top:130px;background:#F3ECE0;border:3px solid #1C1917;padding:24px;box-shadow:10px 10px 0 rgba(28,25,23,0.22);opacity:\${enterP}"><div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px"><span style="font-family:monospace;font-size:17px;font-weight:900;color:#1C1917">🏛️ ARQUIVO VIVO</span><span style="border:2px solid #B91C1C;color:#B91C1C;padding:3px 10px;font-family:monospace;font-size:15px;font-weight:900;transform:rotate(-3deg)">\${esc(cena.rotulo)}</span></div><div style="height:310px;border:2px solid #1C1917;overflow:hidden">\${foto}</div><div style="margin-top:16px;font-family:Georgia,serif;font-size:38px;font-weight:900;color:#1C1917;line-height:1.12">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'lupa-curiosidade') {
    const foto = imgUrl ? \`<img src="\${esc(imgUrl)}" style="width:100%;height:100%;object-fit:cover">\` : \`<div style="width:100%;height:100%;background:#DBEAFE"></div>\`;
    txt.innerHTML = \`<div style="position:absolute;left:50%;top:135px;width:340px;height:340px;transform:translateX(-50%);border-radius:999px;border:10px solid #2563EB;overflow:hidden;box-shadow:0 20px 44px rgba(37,99,235,0.25);opacity:\${enterP}">\${foto}</div><div style="position:absolute;left:46px;right:46px;top:510px;text-align:center;opacity:\${enterP}"><span style="background:#2563EB;color:#FFF;padding:6px 16px;border-radius:99px;font-size:17px;font-weight:900">🔍 \${esc(cena.rotulo)}</span><div style="margin-top:14px;font-size:40px;font-weight:900;color:#111827;line-height:1.12">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'aspas-declaracao') {
    txt.innerHTML = \`<div style="position:absolute;left:44px;right:44px;top:170px;background:#1F2937;border-top:8px solid #F59E0B;border-radius:18px;padding:34px 30px;box-shadow:0 20px 46px rgba(0,0,0,0.4);opacity:\${enterP}"><div style="font-family:Georgia,serif;font-size:96px;color:#F59E0B;line-height:0.6;margin-bottom:14px">“</div><div style="font-family:Georgia,serif;font-size:42px;font-weight:900;color:#FFF;line-height:1.16">\${esc(cena.titulo)}</div>\${cena.apoio ? \`<div style="margin-top:20px;font-size:22px;color:#F59E0B;font-weight:800">— \${esc(cena.apoio)}</div>\` : ''}</div>\`;
  }
  else if (tpl === 'prazo-alerta') {
    txt.innerHTML = \`<div style="position:absolute;left:0;right:0;top:105px;height:32px;background:repeating-linear-gradient(-45deg,#FACC15 0 20px,#111 20px 40px)"></div><div style="position:absolute;left:42px;right:42px;top:195px;background:#1C1C1E;border:4px solid #FACC15;border-radius:18px;padding:30px;opacity:\${enterP}"><span style="background:#FACC15;color:#111;padding:6px 16px;border-radius:6px;font-size:18px;font-weight:900">⏳ PRAZO · \${esc(cena.rotulo)}</span><div style="margin-top:18px;font-size:44px;font-weight:900;color:#FFF;line-height:1.1">\${esc(cena.titulo)}</div>\${cena.apoio ? \`<div style="margin-top:16px;font-size:23px;color:#FDE047;font-weight:700">\${esc(cena.apoio)}</div>\` : ''}</div>\`;
  }
  else if (tpl === 'capitulo-historia') {
    const rom = ['I','II','III','IV'][sceneIdx] || 'I';
    txt.innerHTML = \`<div style="position:absolute;left:50px;right:50px;top:210px;text-align:center;opacity:\${enterP}"><div style="font-family:Georgia,serif;font-size:22px;color:#D4AF37;letter-spacing:5px">CAPÍTULO \${rom}</div><div style="margin:14px auto;width:90px;height:2px;background:#D4AF37"></div><div style="font-family:Georgia,serif;font-size:46px;font-weight:900;color:#F5EFE6;line-height:1.12">\${esc(cena.titulo)}</div>\${cena.apoio ? \`<div style="margin-top:18px;font-family:Georgia,serif;font-style:italic;font-size:24px;color:#D6CFC2">\${esc(cena.apoio)}</div>\` : ''}</div>\`;
  }
  else if (tpl === 'palco-fases') {
    const steps = [0,1,2,3].map(k => \`<div style="flex:1;height:12px;border-radius:99px;background:\${k <= sceneIdx ? '#22C55E' : 'rgba(255,255,255,0.18)'}"></div>\`).join('');
    txt.innerHTML = \`<div style="position:absolute;left:44px;right:44px;top:125px;display:flex;gap:10px">\${steps}</div><div style="position:absolute;left:44px;right:44px;top:185px;background:#1E293B;border:2px solid #22C55E;border-radius:20px;padding:30px;opacity:\${enterP}"><span style="background:#22C55E;color:#052E16;padding:6px 16px;border-radius:99px;font-size:17px;font-weight:900">FASE 0\${sceneIdx+1} / 04 · \${esc(cena.rotulo)}</span><div style="margin-top:16px;font-size:44px;font-weight:900;color:#FFF;line-height:1.1">\${esc(cena.titulo)}</div>\${cena.apoio ? \`<div style="margin-top:14px;font-size:22px;color:#CBD5E1">\${esc(cena.apoio)}</div>\` : ''}</div>\`;
  }
  else if (tpl === 'duas-faixas-noticia') {
    txt.innerHTML = \`<div style="position:absolute;left:36px;right:36px;top:190px;background:#18181B;border-left:10px solid #F97316;padding:26px;opacity:\${enterP}"><div style="font-size:17px;font-weight:900;color:#F97316;letter-spacing:2px">⚡ \${esc(cena.rotulo)}</div><div style="margin-top:10px;font-size:44px;font-weight:900;color:#FFF;line-height:1.08">\${esc(cena.titulo)}</div></div><div style="position:absolute;left:36px;right:36px;top:490px;background:#F97316;padding:24px;opacity:\${enterP}"><div style="font-size:26px;font-weight:900;color:#FFF;line-height:1.2">\${esc(cena.apoio || cena.palavraChave)}</div></div>\`;
  }
  else if (tpl === 'cartao-ciencia') {
    const foto = imgUrl ? \`<img src="\${esc(imgUrl)}" style="width:100%;height:100%;object-fit:cover">\` : \`<div style="width:100%;height:100%;background:#E0F2FE"></div>\`;
    txt.innerHTML = \`<div style="position:absolute;left:44px;right:44px;top:130px;background:#FFF;border-radius:22px;padding:26px;box-shadow:0 16px 38px rgba(2,132,199,0.14);border-top:8px solid #0284C7;opacity:\${enterP}"><span style="background:#E0F2FE;color:#0369A1;padding:6px 14px;border-radius:99px;font-size:16px;font-weight:900">🧬 \${esc(cena.rotulo)}</span><div style="margin-top:14px;font-size:38px;font-weight:900;color:#0C4A6E;line-height:1.14">\${esc(cena.titulo)}</div><div style="margin-top:16px;height:300px;border-radius:14px;overflow:hidden">\${foto}</div></div>\`;
  }
  else if (tpl === 'colagem-sussurro') {
    const foto = imgUrl ? \`<img src="\${esc(imgUrl)}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:0.35;filter:grayscale(0.5)">\` : '';
    txt.innerHTML = \`\${foto}<div style="position:absolute;left:48px;right:48px;top:240px;text-align:center;opacity:\${enterP}"><div style="font-family:Georgia,serif;font-style:italic;font-size:22px;color:#EAB308">\${esc(cena.rotulo)}</div><div style="margin-top:14px;font-family:Georgia,serif;font-size:48px;font-weight:900;color:#FAF6F0;line-height:1.1">\${esc(cena.titulo)}</div>\${cena.apoio ? \`<div style="margin-top:18px;font-size:23px;color:#D6CFC2">\${esc(cena.apoio)}</div>\` : ''}</div>\`;
  }

  // ===================== +40 ÚLTIMOS ESTILOS (VERSÕES 2.5D / SVG LEVES COM BONEQUINHOS!) =====================
  else if (tpl === 'quintal-3d-sabado') {
    txt.innerHTML = \`<div style="position:absolute;inset:0;top:440px;opacity:\${enterP}">\${desenharCenarioCgn('quintal-3d-sabado', t)}</div><div style="position:absolute;left:42px;right:42px;top:125px;background:#FFF;border-radius:24px;padding:28px;box-shadow:0 20px 44px rgba(20,83,45,0.22);border-bottom:8px solid #16A34A;opacity:\${enterP}"><span style="background:#F59E0B;color:#FFF;padding:5px 14px;border-radius:99px;font-size:16px;font-weight:900">🌳 \${esc(cena.rotulo)}</span><div style="margin-top:12px;font-size:38px;font-weight:900;color:#14532D;line-height:1.1">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'diorama-papel') {
    txt.innerHTML = \`<div style="position:absolute;left:0;right:0;bottom:205px;height:420px;opacity:\${enterP}">\${desenharCenarioCgn('diorama-papel', t)}</div><div style="position:absolute;left:44px;right:44px;top:135px;background:#FAF3E7;border-radius:16px;padding:28px;box-shadow:0 16px 0 #D6C3A5,0 24px 40px rgba(0,0,0,0.2);opacity:\${enterP}"><div style="font-size:17px;font-weight:900;color:#B45309">✂️ DIORAMA · \${esc(cena.rotulo)}</div><div style="margin-top:10px;font-family:Georgia,serif;font-size:38px;font-weight:900;color:#292018;line-height:1.12">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'maquete-terra') {
    txt.innerHTML = \`<div style="position:absolute;left:0;right:0;bottom:205px;height:420px;opacity:\${enterP}">\${desenharCenarioCgn('diorama-papel', t)}</div><div style="position:absolute;left:44px;right:44px;top:140px;background:#FFF;border-radius:20px;padding:28px;box-shadow:0 18px 36px rgba(0,0,0,0.16);opacity:\${enterP}"><span style="background:#15803D;color:#FFF;padding:5px 14px;border-radius:99px;font-size:16px;font-weight:900">🏔️ \${esc(cena.rotulo)}</span><div style="margin-top:12px;font-size:38px;font-weight:900;color:#1E293B;line-height:1.12">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'cidade-3d-pintada') {
    txt.innerHTML = \`<div style="position:absolute;left:0;right:0;bottom:205px;height:520px;opacity:\${enterP}">\${desenharCenarioCgn('cidade-3d-pintada', t)}</div><div style="position:absolute;left:42px;right:42px;top:125px;background:#FFF;border-radius:22px;padding:26px;box-shadow:0 16px 36px rgba(59,7,100,0.18);opacity:\${enterP}"><span style="background:#E11D48;color:#FFF;padding:5px 14px;border-radius:99px;font-size:16px;font-weight:900">🏘️ \${esc(cena.rotulo)}</span><div style="margin-top:10px;font-size:38px;font-weight:900;color:#3B0764;line-height:1.12">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'casa-boneca-estrada') {
    txt.innerHTML = \`<div style="position:absolute;left:0;right:0;bottom:205px;height:480px;opacity:\${enterP}">\${desenharCenarioCgn('casa-boneca-estrada', t)}</div><div style="position:absolute;left:42px;right:42px;top:135px;background:#0F172A;color:#FACC15;border-radius:18px;padding:26px;text-align:center;opacity:\${enterP}"><div style="font-size:40px;font-weight:900;line-height:1.1">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'ilha-lowpoly') {
    txt.innerHTML = \`<div style="position:absolute;left:0;right:0;bottom:205px;height:460px;opacity:\${enterP}">\${desenharCenarioCgn('ilha-lowpoly', t)}</div><div style="position:absolute;left:44px;right:44px;top:140px;background:#FFF;border-radius:20px;padding:28px;box-shadow:0 16px 36px rgba(15,23,42,0.16);opacity:\${enterP}"><span style="background:#0F172A;color:#34D399;padding:5px 14px;border-radius:99px;font-size:16px;font-weight:900">🏝️ LOW-POLY · \${esc(cena.rotulo)}</span><div style="margin-top:12px;font-size:38px;font-weight:900;color:#0F172A;line-height:1.1">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'comercial-3d-produto') {
    txt.innerHTML = \`<div style="position:absolute;left:50%;bottom:235px;width:360px;height:90px;transform:translateX(-50%);border-radius:999px;background:radial-gradient(ellipse,#A855F7,transparent 70%);opacity:0.65"></div><div style="position:absolute;left:46px;right:46px;top:220px;background:#18181B;border:2px solid #A855F7;border-radius:24px;padding:34px;text-align:center;box-shadow:0 0 50px rgba(168,85,247,0.3);opacity:\${enterP}"><span style="background:#A855F7;color:#FFF;padding:6px 16px;border-radius:99px;font-size:17px;font-weight:900">📦 \${esc(cena.rotulo)}</span><div style="margin-top:16px;font-size:46px;font-weight:900;color:#FFF;line-height:1.1">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'vista-explodida') {
    const gap = Math.round(14 + enterP * 22);
    txt.innerHTML = \`<div style="position:absolute;left:46px;right:46px;top:170px;display:flex;flex-direction:column;gap:\${gap}px;opacity:\${enterP}"><div style="background:#1E293B;border:2px solid #38BDF8;border-radius:14px;padding:20px;color:#38BDF8;font-family:monospace;font-size:19px;font-weight:900">CAMADA 01 · \${esc(cena.rotulo)}</div><div style="background:#0EA5E9;border-radius:14px;padding:26px;color:#FFF;font-size:38px;font-weight:900;line-height:1.1">\${esc(cena.titulo)}</div><div style="background:#1E293B;border:2px dashed #38BDF8;border-radius:14px;padding:20px;color:#CBD5E1;font-size:21px;font-weight:700">\${esc(cena.apoio || 'NÚCLEO INTERNO')}</div></div>\`;
  }
  else if (tpl === 'cartoon-3d-e-se') {
    txt.innerHTML = \`<div style="position:absolute;top:110px;right:44px;font-size:140px;font-weight:900;color:rgba(250,204,21,0.22)">?</div><div style="position:absolute;left:44px;right:44px;top:240px;text-align:center;opacity:\${enterP}"><span style="background:#FACC15;color:#4C1D95;padding:7px 20px;border-radius:99px;font-size:20px;font-weight:900">🤔 E SE...?</span><div style="margin-top:20px;font-size:50px;font-weight:900;color:#FFF;line-height:1.08;text-shadow:0 6px 0 rgba(0,0,0,0.3)">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'miniatura-tiltshift') {
    const foto = imgUrl ? \`<img src="\${esc(imgUrl)}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;filter:saturate(1.4) contrast(1.15)">\` : '';
    txt.innerHTML = \`\${foto}<div style="position:absolute;top:0;left:0;right:0;height:22%;backdrop-filter:blur(8px);background:rgba(15,23,42,0.35)"></div><div style="position:absolute;bottom:0;left:0;right:0;height:22%;backdrop-filter:blur(8px);background:rgba(15,23,42,0.45)"></div><div style="position:absolute;left:44px;right:44px;top:280px;background:rgba(15,23,42,0.86);border-left:8px solid #F97316;border-radius:14px;padding:28px;opacity:\${enterP}"><div style="font-size:17px;font-weight:900;color:#F97316">📸 TILT-SHIFT · \${esc(cena.rotulo)}</div><div style="margin-top:10px;font-size:42px;font-weight:900;color:#FFF;line-height:1.12">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'vitrine-mesa-noite') {
    txt.innerHTML = \`<div style="position:absolute;inset:0;background:radial-gradient(circle at 50% 25%,rgba(245,158,11,0.32),#0C0A09 68%)"></div><div style="position:absolute;left:46px;right:46px;top:230px;background:#1C1917;border:2px solid #F59E0B;border-radius:20px;padding:32px;text-align:center;opacity:\${enterP}"><div style="font-size:18px;font-weight:900;color:#F59E0B">🌙 \${esc(cena.rotulo)}</div><div style="margin-top:14px;font-family:Georgia,serif;font-size:44px;font-weight:900;color:#FEF3C7;line-height:1.12">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'corte-corpo-pixel') {
    txt.innerHTML = \`<div style="position:absolute;left:44px;right:44px;top:170px;background:#1F2937;border:5px solid #F43F5E;padding:28px;box-shadow:8px 8px 0 #F43F5E;opacity:\${enterP}"><div style="font-family:monospace;font-size:18px;color:#FDA4AF;font-weight:900">🧬 PIXEL SCAN · \${esc(cena.rotulo)}</div><div style="margin-top:14px;font-family:monospace;font-size:40px;font-weight:900;color:#FFF;line-height:1.14">\${esc(cena.titulo)}</div><div style="margin-top:16px;display:flex;gap:8px"><div style="flex:1;height:14px;background:#F43F5E"></div><div style="flex:1;height:14px;background:#38BDF8"></div><div style="flex:1;height:14px;background:#FACC15"></div></div></div>\`;
  }
  else if (tpl === 'palito-faz-tudo') {
    txt.innerHTML = \`<div style="position:absolute;left:50%;bottom:215px;width:360px;height:360px;transform:translateX(-50%);opacity:\${enterP}">\${desenharCenarioCgn('palito-faz-tudo', t)}</div><div style="position:absolute;left:46px;right:46px;top:140px;background:#FFF;border:4px solid #0F172A;border-radius:20px;padding:26px;box-shadow:10px 10px 0 #0F172A;opacity:\${enterP}"><span style="background:#EF4444;color:#FFF;padding:5px 14px;border-radius:99px;font-size:17px;font-weight:900">🏃 \${esc(cena.rotulo)}</span><div style="margin-top:12px;font-size:38px;font-weight:900;color:#0F172A;line-height:1.12">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'palito-comodo-quente') {
    const temp = 28 + Math.round(enterP * 18);
    txt.innerHTML = \`<div style="position:absolute;inset:0;background:linear-gradient(180deg,#7C2D12,#EA580C 60%,#FACC15)"></div><div style="position:absolute;left:50%;bottom:215px;width:360px;height:360px;transform:translateX(-50%);opacity:\${enterP}">\${desenharCenarioCgn('palito-comodo-quente', t)}</div><div style="position:absolute;left:46px;right:46px;top:145px;background:rgba(28,15,10,0.85);border:4px solid #FACC15;border-radius:20px;padding:26px;opacity:\${enterP}"><div style="font-size:20px;font-weight:900;color:#FACC15">🔥 \${temp}°C · \${esc(cena.rotulo)}</div><div style="margin-top:12px;font-size:40px;font-weight:900;color:#FFF;line-height:1.1">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'gameshow-palitos') {
    txt.innerHTML = \`<div style="position:absolute;left:0;right:0;bottom:210px;height:360px;opacity:\${enterP}">\${desenharCenarioCgn('gameshow-palitos', t)}</div><div style="position:absolute;left:44px;right:44px;top:135px;background:#312E81;border:5px solid #FACC15;border-radius:22px;padding:26px;text-align:center;box-shadow:0 0 40px rgba(250,204,21,0.3);opacity:\${enterP}"><span style="background:#EC4899;color:#FFF;padding:6px 18px;border-radius:99px;font-size:18px;font-weight:900">🏆 ROUND 0\${sceneIdx+1}</span><div style="margin-top:14px;font-size:40px;font-weight:900;color:#FFF;line-height:1.1">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'palco-papel-palito') {
    txt.innerHTML = \`<div style="position:absolute;top:0;left:0;right:0;height:80px;background:#DC2626;border-bottom:8px solid #991B1B"></div><div style="position:absolute;left:50%;bottom:215px;width:360px;height:350px;transform:translateX(-50%);opacity:\${enterP}">\${desenharCenarioCgn('palco-papel-palito', t)}</div><div style="position:absolute;left:46px;right:46px;top:145px;background:#FFF;border:3px solid #1C1917;border-radius:16px;padding:26px;box-shadow:0 16px 32px rgba(0,0,0,0.12);opacity:\${enterP}"><div style="font-size:18px;font-weight:900;color:#DC2626">🎭 \${esc(cena.rotulo)}</div><div style="margin-top:10px;font-size:38px;font-weight:900;color:#1C1917;line-height:1.12">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'quarto-lilas-redondo') {
    txt.innerHTML = \`<div style="position:absolute;left:50%;bottom:210px;width:380px;height:360px;transform:translateX(-50%);opacity:\${enterP}">\${desenharCenarioCgn('quarto-lilas-redondo', t)}</div><div style="position:absolute;left:48px;right:48px;top:145px;background:#FFF;border-radius:30px;padding:28px;box-shadow:0 18px 36px rgba(124,58,237,0.18);opacity:\${enterP}"><div style="font-size:18px;font-weight:900;color:#7C3AED">💜 \${esc(cena.rotulo)}</div><div style="margin-top:10px;font-size:38px;font-weight:900;color:#3B0764;line-height:1.12">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'cabecas-cinzas-cama') {
    txt.innerHTML = \`<div style="position:absolute;left:50%;bottom:210px;width:360px;height:350px;transform:translateX(-50%);opacity:\${enterP}">\${desenharCenarioCgn('cabecas-cinzas-cama', t)}</div><div style="position:absolute;left:48px;right:48px;top:145px;background:#1E293B;border:2px solid #475569;border-radius:28px;padding:28px;text-align:center;opacity:\${enterP}"><div style="font-size:18px;color:#94A3B8;font-weight:800">🛏️ 03:00 AM · \${esc(cena.rotulo)}</div><div style="margin-top:10px;font-size:38px;font-weight:900;color:#E2E8F0;line-height:1.14">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'boneco-2d-versatil') {
    txt.innerHTML = \`<div style="position:absolute;left:50%;bottom:210px;width:380px;height:360px;transform:translateX(-50%);opacity:\${enterP}">\${desenharCenarioCgn('boneco-2d-versatil', t)}</div><div style="position:absolute;left:46px;right:46px;top:140px;background:#FFF;border-left:10px solid #2563EB;border-radius:18px;padding:26px;box-shadow:0 16px 34px rgba(37,99,235,0.14);opacity:\${enterP}"><span style="background:#DBEAFE;color:#1D4ED8;padding:5px 14px;border-radius:99px;font-size:17px;font-weight:900">🧍 \${esc(cena.rotulo)}</span><div style="margin-top:12px;font-size:38px;font-weight:900;color:#1E3A8A;line-height:1.12">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'um-lugar-dia-passando') {
    const skys = ['linear-gradient(180deg,#F59E0B,#FDE68A)','linear-gradient(180deg,#0284C7,#7DD3FC)','linear-gradient(180deg,#7C2D12,#FB923C)','linear-gradient(180deg,#090D1F,#1E1B4B)'];
    txt.innerHTML = \`<div style="position:absolute;inset:0;background:\${skys[sceneIdx % 4]}"></div><div style="position:absolute;left:46px;right:46px;top:240px;background:rgba(15,23,42,0.72);backdrop-filter:blur(8px);border-radius:22px;padding:32px;text-align:center;opacity:\${enterP}"><div style="font-size:18px;font-weight:900;color:#FDE047">☀️ \${['AMANHECER','MEIO-DIA','PÔR DO SOL','NOITE'][sceneIdx % 4]}</div><div style="margin-top:14px;font-size:46px;font-weight:900;color:#FFF;line-height:1.1">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'produto-vazio-sepia') {
    txt.innerHTML = \`<div style="position:absolute;left:48px;right:48px;top:220px;border:3px solid #C29B61;background:rgba(46,36,30,0.9);padding:34px;text-align:center;opacity:\${enterP}"><div style="font-family:Georgia,serif;font-style:italic;font-size:20px;color:#C29B61">🕰️ \${esc(cena.rotulo)}</div><div style="margin-top:14px;font-family:Georgia,serif;font-size:44px;font-weight:900;color:#F3E5D0;line-height:1.12">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'metafora-objeto') {
    txt.innerHTML = \`<div style="position:absolute;left:46px;right:46px;top:200px;background:#FFF;border:4px solid #18181B;border-radius:24px;padding:34px;text-align:center;box-shadow:10px 10px 0 #EA580C;opacity:\${enterP}"><div style="font-size:74px;line-height:1">💡</div><div style="margin-top:14px;font-size:44px;font-weight:900;color:#18181B;line-height:1.1">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'logo-como-palco') {
    txt.innerHTML = \`<div style="position:absolute;left:48px;right:48px;top:230px;border:3px solid #10B981;border-radius:24px;padding:36px;text-align:center;box-shadow:0 0 40px rgba(16,185,129,0.28);opacity:\${enterP}"><div style="font-size:18px;font-weight:900;color:#10B981;letter-spacing:3px">🎯 \${esc(cena.rotulo)}</div><div style="margin-top:14px;font-size:48px;font-weight:900;color:#FFF;line-height:1.08">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'pop-flat-fotos') {
    const foto = imgUrl ? \`<img src="\${esc(imgUrl)}" style="width:100%;height:100%;object-fit:cover">\` : \`<div style="width:100%;height:100%;background:#DBEAFE"></div>\`;
    txt.innerHTML = \`<div style="position:absolute;left:44px;right:44px;top:145px;background:#FFF;padding:16px;border-radius:18px;box-shadow:12px 12px 0 #FACC15;opacity:\${enterP}"><div style="height:310px;border-radius:12px;overflow:hidden">\${foto}</div><div style="margin-top:16px;font-size:38px;font-weight:900;color:#0F172A;line-height:1.12">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'interface-pastel') {
    txt.innerHTML = \`<div style="position:absolute;left:44px;right:44px;top:190px;background:#FFF;border-radius:24px;overflow:hidden;box-shadow:0 18px 40px rgba(139,92,246,0.16);opacity:\${enterP}"><div style="background:#EDE9FE;padding:14px 20px;display:flex;gap:8px"><span style="width:12px;height:12px;border-radius:99px;background:#F43F5E"></span><span style="width:12px;height:12px;border-radius:99px;background:#FACC15"></span><span style="width:12px;height:12px;border-radius:99px;background:#22C55E"></span></div><div style="padding:28px"><div style="font-size:17px;font-weight:900;color:#8B5CF6">\${esc(cena.rotulo)}</div><div style="margin-top:10px;font-size:42px;font-weight:900;color:#064E3B;line-height:1.12">\${esc(cena.titulo)}</div></div></div>\`;
  }
  else if (tpl === 'tour-produto-claims') {
    txt.innerHTML = \`<div style="position:absolute;left:44px;right:44px;top:190px;background:#1E293B;border:2px solid #38BDF8;border-radius:22px;padding:30px;opacity:\${enterP}"><span style="background:#38BDF8;color:#0B1120;padding:5px 14px;border-radius:99px;font-size:16px;font-weight:900">✨ \${esc(cena.rotulo)}</span><div style="margin-top:14px;font-size:44px;font-weight:900;color:#FFF;line-height:1.1">\${esc(cena.titulo)}</div><div style="margin-top:16px;font-size:21px;color:#7DD3FC;font-weight:700">✓ Rápido · ✓ Simples · ✓ Prático</div></div>\`;
  }
  else if (tpl === 'viagem-interface') {
    txt.innerHTML = \`<div style="position:absolute;left:40px;right:40px;top:185px;background:#1E293B;border:2px solid #6366F1;border-radius:22px;padding:28px;transform:scale(\${(0.92+0.08*enterP).toFixed(2)});opacity:\${enterP}"><div style="font-family:monospace;font-size:17px;color:#A5B4FC">🧭 DASHBOARD · \${esc(cena.rotulo)}</div><div style="margin-top:14px;font-size:42px;font-weight:900;color:#FFF;line-height:1.12">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'recurso-inteiro') {
    txt.innerHTML = \`<div style="position:absolute;left:46px;right:46px;top:220px;background:#FFF;border:3px solid #4F46E5;border-radius:26px;padding:34px;text-align:center;box-shadow:0 20px 44px rgba(79,70,229,0.18);opacity:\${enterP}"><div style="display:inline-block;background:#4F46E5;color:#FFF;padding:10px 26px;border-radius:99px;font-size:20px;font-weight:900">🔍 \${esc(cena.rotulo)}</div><div style="margin-top:18px;font-size:42px;font-weight:900;color:#0F172A;line-height:1.12">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'painel-ao-lado') {
    txt.innerHTML = \`<div style="position:absolute;left:0;top:0;width:46%;bottom:0;background:#0F172A"></div><div style="position:absolute;right:0;top:0;width:54%;bottom:0;background:#F8FAFC"></div><div style="position:absolute;left:28px;width:40%;top:260px;opacity:\${enterP}"><div style="font-size:17px;font-weight:900;color:#14B8A6">\${esc(cena.rotulo)}</div><div style="margin-top:10px;font-size:32px;font-weight:900;color:#FFF;line-height:1.12">\${esc(cena.titulo)}</div></div><div style="position:absolute;right:28px;width:48%;top:270px;opacity:\${enterP}"><div style="font-size:26px;font-weight:800;color:#0F172A;line-height:1.25">\${esc(cena.apoio || cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'particulas-3d') {
    const stars = Array.from({length: 18}, (_, k) => \`<div style="position:absolute;left:\${(k*41)%95}%;top:\${((k*67+Math.round(t*20))%95)}%;width:6px;height:6px;border-radius:99px;background:#818CF8;opacity:0.7"></div>\`).join('');
    txt.innerHTML = \`\${stars}<div style="position:absolute;left:46px;right:46px;top:250px;text-align:center;opacity:\${enterP}"><div style="font-size:18px;font-weight:900;color:#818CF8;letter-spacing:3px">✨ \${esc(cena.rotulo)}</div><div style="margin-top:14px;font-size:48px;font-weight:900;color:#FFF;line-height:1.08;text-shadow:0 0 30px #818CF8">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'desfile-risco-diagonal') {
    txt.innerHTML = \`<div style="position:absolute;inset:0;background:#F43F5E;clip-path:polygon(0 0,100% 0,100% 44%,0 60%)"></div><div style="position:absolute;left:44px;right:44px;top:240px;background:#18181B;border:4px solid #FFF;padding:30px;opacity:\${enterP}"><div style="font-size:18px;font-weight:900;color:#F43F5E">\${esc(cena.rotulo)}</div><div style="margin-top:12px;font-size:46px;font-weight:900;color:#FFF;line-height:1.08">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'catalogo-escuro-peles') {
    txt.innerHTML = \`<div style="position:absolute;left:44px;right:44px;top:145px;display:flex;gap:8px"><span style="background:#EAB308;color:#09090B;padding:6px 14px;border-radius:99px;font-size:15px;font-weight:900">ESTILO 01</span><span style="background:#27272A;color:#A1A1AA;padding:6px 14px;border-radius:99px;font-size:15px;font-weight:800">ESTILO 02</span></div><div style="position:absolute;left:44px;right:44px;top:220px;background:#18181B;border:2px solid #EAB308;border-radius:20px;padding:32px;opacity:\${enterP}"><div style="font-size:46px;font-weight:900;color:#FFF;line-height:1.1">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'plano-continuo') {
    txt.innerHTML = \`<div style="position:absolute;left:0;right:0;top:460px;height:4px;background:#0EA5E9"></div><div style="position:absolute;left:46px;right:46px;top:210px;background:#FFF;border-radius:20px;padding:30px;box-shadow:0 16px 34px rgba(14,165,233,0.16);opacity:\${enterP}"><div style="font-size:17px;font-weight:900;color:#0EA5E9">🎥 CENA 0\${sceneIdx+1} · \${esc(cena.rotulo)}</div><div style="margin-top:12px;font-size:42px;font-weight:900;color:#0F172A;line-height:1.12">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'tipografia-pura') {
    txt.innerHTML = \`<div style="position:absolute;left:44px;right:44px;top:230px;opacity:\${enterP}"><div style="font-size:18px;font-weight:900;color:#EF4444;letter-spacing:3px;text-transform:uppercase">\${esc(cena.rotulo)}</div><div style="margin-top:16px;font-size:62px;font-weight:900;color:#000;line-height:0.98;letter-spacing:-2px">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'graficos-animados') {
    const hs = [40, 68, 52, 92].map(v => Math.round(v * enterP));
    txt.innerHTML = \`<div style="position:absolute;left:46px;right:46px;top:155px;opacity:\${enterP}"><div style="font-size:18px;font-weight:900;color:#22C55E">📊 \${esc(cena.rotulo)}</div><div style="margin-top:10px;font-size:42px;font-weight:900;color:#FFF;line-height:1.1">\${esc(cena.titulo)}</div></div><div style="position:absolute;left:56px;right:56px;bottom:235px;height:240px;display:flex;align-items:flex-end;gap:18px">\${hs.map((h,k)=>\`<div style="flex:1;height:\${h*2.2}px;background:\${['#38BDF8','#818CF8','#F59E0B','#22C55E'][k]};border-radius:10px 10px 0 0"></div>\`).join('')}</div>\`;
  }
  else if (tpl === 'historinha-boneco') {
    txt.innerHTML = \`<div style="position:absolute;bottom:0;left:0;right:0;height:24%;background:#86EFAC"></div><div style="position:absolute;left:50%;bottom:205px;width:360px;height:350px;transform:translateX(-50%);opacity:\${enterP}">\${desenharCenarioCgn('historinha-boneco', t)}</div><div style="position:absolute;left:46px;right:46px;top:140px;background:#FFF;border:4px solid #D97706;border-radius:28px;padding:26px;box-shadow:0 16px 32px rgba(120,53,15,0.14);opacity:\${enterP}"><div style="font-size:18px;font-weight:900;color:#D97706">📚 ERA UMA VEZ · \${esc(cena.rotulo)}</div><div style="margin-top:10px;font-family:Georgia,serif;font-size:38px;font-weight:900;color:#78350F;line-height:1.14">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'aula-animada') {
    txt.innerHTML = \`<div style="position:absolute;left:50%;bottom:205px;width:360px;height:350px;transform:translateX(-50%);opacity:\${enterP}">\${desenharCenarioCgn('aula-animada', t)}</div><div style="position:absolute;left:46px;right:46px;top:140px;border:3px solid #FACC15;border-radius:20px;padding:28px;background:rgba(255,255,255,0.08);opacity:\${enterP}"><span style="background:#FACC15;color:#0F4C5C;padding:5px 14px;border-radius:99px;font-size:17px;font-weight:900">🎓 AULA 0\${sceneIdx+1}</span><div style="margin-top:14px;font-size:38px;font-weight:900;color:#FFF;line-height:1.12">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'tela-mascote') {
    txt.innerHTML = \`<div style="position:absolute;left:50%;bottom:210px;width:360px;height:340px;transform:translateX(-50%);opacity:\${enterP}">\${desenharCenarioCgn('tela-mascote', t)}</div><div style="position:absolute;left:46px;right:46px;top:140px;background:#312E81;border:3px solid #34D399;border-radius:24px;padding:26px;opacity:\${enterP}"><div style="font-size:17px;font-weight:900;color:#34D399">🤖 \${esc(cena.rotulo)}</div><div style="margin-top:10px;font-size:38px;font-weight:900;color:#FFF;line-height:1.12">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'isometrico-25d') {
    txt.innerHTML = \`<div style="position:absolute;left:54px;right:54px;top:220px;background:#17203A;border:3px solid #A855F7;border-radius:22px;padding:32px;transform:perspective(700px) rotateY(-10deg) rotateX(6deg);box-shadow:18px 18px 0 rgba(168,85,247,0.35);opacity:\${enterP}"><div style="font-size:17px;font-weight:900;color:#C4B5FD">🧊 2.5D · \${esc(cena.rotulo)}</div><div style="margin-top:12px;font-size:42px;font-weight:900;color:#FFF;line-height:1.12">\${esc(cena.titulo)}</div></div>\`;
  }
  else if (tpl === 'sitcom-ficcao') {
    txt.innerHTML = \`<div style="position:absolute;left:44px;right:44px;top:190px;background:#1A1F3D;border:4px solid #22D3EE;border-radius:26px;padding:32px;box-shadow:0 0 36px rgba(34,211,238,0.3);opacity:\${enterP}"><span style="background:#F43F5E;color:#FFF;padding:5px 14px;border-radius:99px;font-size:17px;font-weight:900">🚀 EP. 0\${sceneIdx+1} · \${esc(cena.rotulo)}</span><div style="margin-top:16px;font-size:44px;font-weight:900;color:#FFF;line-height:1.1">\${esc(cena.titulo)}</div></div>\`;
  }

  // ===================== QUIZ / PALCO HOLOFOTES =====================
  else if (tpl === 'quiz-palco') {
    const rev = localP > 0.55;
    txt.innerHTML = \`
      <div style="position:absolute;left:38px;right:38px;top:145px;background:#2E1065;border:3px solid #A855F7;border-radius:22px;padding:28px;text-align:center;color:#FFF;opacity:\${enterP}">
        <div style="font-family:'Anton',sans-serif;font-size:32px;color:#FDE047;margin-bottom:10px">🎯 \${esc(cena.palavraChave || 'DESAFIO QUIZ')}</div>
        <div style="font-weight:900;font-size:36px;line-height:1.16">\${esc(cena.titulo)}</div>
      </div>
      <div style="position:absolute;left:38px;right:38px;top:475px;display:flex;flex-direction:column;gap:16px">
        <div style="background:\${rev ? '#16A34A' : '#1E1B4B'};border:3px solid \${rev ? '#86EFAC' : '#6366F1'};color:#FFF;padding:22px 24px;border-radius:16px;font-size:26px;font-weight:800">
          A) \${esc(cena.apoio || 'A resposta certa!')} \${rev ? ' ✓' : ''}
        </div>
        <div style="background:#1E1B4B;border:2px solid #4338CA;color:#CBD5E1;padding:20px 24px;border-radius:16px;font-size:24px;font-weight:700;opacity:\${rev ? 0.45 : 0.95}">
          B) Mito comum que quase todos acreditam
        </div>
      </div>
    \`;
  }

  // ===================== CRIATIVO 2: ANTES & DEPOIS / TELA DIVIDIDA =====================
  else if (tpl === 'antes-depois') {
    const sweepP = easeOutCubic((localT - 0.35) / 0.55);
    txt.innerHTML = \`
      <div style="position:absolute;left:38px;right:38px;top:138px;height:360px;background:#27272A;border-radius:20px;
        padding:28px;border:2px solid #3F3F46;opacity:\${enterP};display:flex;flex-direction:column;justify-content:center">
        <div style="display:inline-block;align-self:flex-start;background:#52525B;color:#E4E4E7;padding:5px 14px;border-radius:6px;font-weight:900;font-size:18px;margin-bottom:14px">
          ✕ ANTES / ERRO COMUM
        </div>
        <div style="font-family:'Inter',sans-serif;font-weight:800;font-size:32px;line-height:1.2;color:#A1A1AA;text-decoration:line-through">
          \${esc(cena.apoio || cena.titulo)}
        </div>
      </div>
      <div style="position:absolute;left:38px;right:38px;top:528px;height:410px;background:linear-gradient(135deg,#EA580C,#F97316);
        border-radius:20px;padding:28px;box-shadow:0 22px 48px rgba(234,88,12,0.35);
        transform:translateX(\${((1 - sweepP) * -680).toFixed(1)}px);display:flex;flex-direction:column;justify-content:center">
        <div style="display:inline-block;align-self:flex-start;background:#18181B;color:#FDBA74;padding:5px 14px;border-radius:6px;font-weight:900;font-size:18px;margin-bottom:14px">
          ✓ DEPOIS / JEITO CERTO
        </div>
        <div style="font-family:'Anton',sans-serif;font-size:48px;line-height:1.06;color:#FFFFFF;text-transform:uppercase">
          \${esc(cena.palavraChave || 'A VIRADA')}
        </div>
        <div style="margin-top:12px;font-family:'Inter',sans-serif;font-weight:800;font-size:28px;line-height:1.22;color:#FFF7ED">
          \${esc(cena.titulo)}
        </div>
      </div>
    \`;
  }

  // ===================== CRIATIVO 3: CINEMÁTICO ESCURO =====================
  else if (tpl === 'cinematico-escuro') {
    if (imgUri) {
      hero.innerHTML = \`
        <div style="position:absolute;inset:78px 0;overflow:hidden;opacity:\${(0.42 * enterP).toFixed(2)}">
          <img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover;filter:\${T.photoFilter};transform:scale(\${(1.04 + localP * 0.14).toFixed(3)})" />
        </div>
      \`;
    }
    // Floating amber embers
    let sparks = '';
    for (let s = 0; s < 14; s++) {
      const sx = (s * 57 + 40) % 680;
      const sy = 1150 - (((t * (45 + (s % 5) * 18)) + s * 90) % 980);
      const sr = 2 + (s % 3) * 1.6;
      sparks += \`<circle cx="\${sx}" cy="\${sy.toFixed(1)}" r="\${sr}" fill="#F59E0B" opacity="0.55" />\`;
    }
    svg.innerHTML = \`<svg width="\${WIDTH}" height="\${HEIGHT}" viewBox="0 0 \${WIDTH} \${HEIGHT}">\${sparks}</svg>\`;
    txt.innerHTML = \`
      <div style="position:absolute;left:52px;right:52px;top:360px;text-align:center;opacity:\${enterP};transform:translateY(\${((1-enterP)*28).toFixed(1)}px)">
        <div style="font-family:'Courier Prime',monospace;font-size:20px;letter-spacing:0.25em;color:#F59E0B;margin-bottom:22px;text-transform:uppercase">
          — \${esc(cena.palavraChave || cena.rotulo)} —
        </div>
        <div style="font-family:'Playfair Display',serif;font-weight:900;font-size:50px;line-height:1.16;color:#FBF1E6;text-shadow:0 10px 30px rgba(0,0,0,0.75)">
          \${esc(cena.titulo)}
        </div>
        \${cena.apoio ? \`<div style="margin-top:22px;font-family:'Inter',sans-serif;font-weight:600;font-size:24px;line-height:1.35;color:#FDE68A;opacity:0.9">\${esc(cena.apoio)}</div>\` : ''}
      </div>
    \`;
  }

  // ===================== CRIATIVO 4: COMERCIAL / VITRINE =====================
  else if (tpl === 'comercial-vitrine') {
    const floatY = Math.sin(t * 3.5) * 10;
    const badgeRot = Math.sin(t * 5) * 5;
    hero.innerHTML = imgUri ? \`
      <div style="position:absolute;left:70px;right:70px;top:\${155 + floatY}px;height:440px;border-radius:24px;overflow:hidden;
        border:4px solid #FBBF24;box-shadow:0 30px 60px rgba(0,0,0,0.65);opacity:\${enterP}">
        <img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover;filter:\${T.photoFilter};transform:scale(\${(1.02 + localP*0.1).toFixed(3)})" />
      </div>
    \` : '';
    const precoTxt = CFG.preco || cena.numero || (cena.idx === cena.total - 1 ? 'APROVEITE!' : '');
    txt.innerHTML = \`
      \${precoTxt ? \`
        <div style="position:absolute;right:48px;top:128px;background:#FBBF24;color:#2A0A14;padding:12px 22px;border-radius:14px;
          font-family:'Anton',sans-serif;font-size:38px;box-shadow:0 14px 30px rgba(0,0,0,0.45);
          transform:rotate(\${(-6 + badgeRot).toFixed(1)}deg) scale(\${popP.toFixed(3)})">
          \${esc(precoTxt)}
        </div>\` : ''}
      <div style="position:absolute;left:44px;right:44px;top:\${imgUri ? 635 : 340}px;text-align:center;opacity:\${enterP}">
        <div style="font-family:'Anton',sans-serif;font-size:52px;line-height:1.05;color:#FBBF24;text-transform:uppercase">
          \${esc(cena.palavraChave || cena.rotulo)}
        </div>
        <div style="margin-top:12px;font-family:'Playfair Display',serif;font-weight:800;font-size:34px;line-height:1.18;color:#FFF7ED">
          \${esc(cena.titulo)}
        </div>
        \${cena.apoio ? \`<div style="margin-top:10px;font-size:22px;font-weight:600;color:#FDE68A">\${esc(cena.apoio)}</div>\` : ''}
      </div>
    \`;
  }

  // ===================== CRIATIVO 5: LISTA / PLACAR DINÂMICO =====================
  else if (tpl === 'lista-placar') {
    const numStr = String(cena.idx + 1).padStart(2, '0');
    txt.innerHTML = \`
      <div style="position:absolute;left:36px;top:125px;font-family:'Anton',sans-serif;font-size:190px;line-height:0.85;
        color:#FFD23F;text-shadow:10px 10px 0px #FF5B3A;opacity:\${enterP};transform:scale(\${popP.toFixed(3)})">
        \${numStr}
      </div>
      \${imgUri ? \`<div style="position:absolute;right:38px;top:145px;width:270px;height:220px;border-radius:18px;overflow:hidden;border:4px solid #FFD23F;box-shadow:0 16px 34px rgba(0,0,0,0.4);opacity:\${enterP}"><img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover" /></div>\` : ''}
      <div style="position:absolute;left:38px;right:38px;top:\${415 + (1 - enterP) * 40}px;background:#29174B;border:3px solid #FF5B3A;
        border-radius:22px;padding:30px;box-shadow:0 20px 44px rgba(0,0,0,0.45);opacity:\${enterP}">
        <div style="display:inline-block;background:#FF5B3A;color:#FFF;padding:5px 16px;border-radius:8px;font-weight:900;font-size:20px;margin-bottom:14px">
          \${esc(cena.palavraChave || ('ITEM ' + numStr))}
        </div>
        <div style="font-family:'Inter',sans-serif;font-weight:900;font-size:38px;line-height:1.16;color:#FFF6EC">
          \${esc(cena.titulo)}
        </div>
        \${cena.apoio ? \`<div style="margin-top:14px;font-size:24px;font-weight:600;color:#E9D5FF;line-height:1.3">\${esc(cena.apoio)}</div>\` : ''}
      </div>
    \`;
  }

  // ===================== CRIATIVO 6: LOUSA / DESENHO À MÃO =====================
  else if (tpl === 'lousa-desenho') {
    const drawP = easeOutCubic((localT - 0.2) / 0.65);
    svg.innerHTML = \`
      <svg width="\${WIDTH}" height="\${HEIGHT}" viewBox="0 0 \${WIDTH} \${HEIGHT}">
        <path d="M 76 520 Q 360 505 644 524" fill="none" stroke="#FFD966" stroke-width="6" stroke-linecap="round"
          stroke-dasharray="580" stroke-dashoffset="\${(580 * (1 - drawP)).toFixed(1)}" />
        <rect x="64" y="555" width="592" height="330" rx="18" fill="none" stroke="rgba(245,241,228,0.5)" stroke-width="4" stroke-dasharray="14 10" />
      </svg>
    \`;
    txt.innerHTML = \`
      \${imgUri ? \`<div style="position:absolute;left:110px;right:110px;top:142px;height:255px;border-radius:12px;overflow:hidden;border:4px dashed #FFD966;opacity:\${enterP}"><img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover;filter:\${T.photoFilter}" /></div>\` : ''}
      <div style="position:absolute;left:70px;right:70px;top:\${imgUri ? 420 : 280}px;text-align:center;opacity:\${enterP}">
        <div style="font-family:'Anton',sans-serif;font-size:52px;color:#FFD966;letter-spacing:0.03em">
          \${esc(cena.palavraChave || cena.rotulo)}
        </div>
      </div>
      <div style="position:absolute;left:92px;right:92px;top:585px;opacity:\${enterP}">
        <div style="font-family:'Caveat',cursive;font-weight:700;font-size:48px;line-height:1.12;color:#F5F1E4">
          \${esc(cena.titulo)}
        </div>
        \${cena.apoio ? \`<div style="margin-top:16px;font-family:'Inter',sans-serif;font-weight:700;font-size:23px;color:#A7F3D0;line-height:1.3">\${esc(cena.apoio)}</div>\` : ''}
      </div>
    \`;
  }

  // ===================== CRIATIVO 7: PÔSTER / MANIFESTO =====================
  else if (tpl === 'poster-manifesto') {
    const inv = cena.idx % 2 === 1;
    const fg = inv ? '#F3EAD6' : '#181818';
    const hiBg = inv ? '#181818' : '#E11D48';
    const hiFg = '#F3EAD6';
    txt.innerHTML = \`
      <div style="position:absolute;left:36px;right:36px;top:145px;opacity:\${enterP};transform:scale(\${(0.95 + enterP * 0.05).toFixed(3)})">
        <div style="display:inline-block;background:\${hiBg};color:\${hiFg};font-family:'Anton',sans-serif;font-size:58px;line-height:1.0;padding:8px 20px;margin-bottom:18px;text-transform:uppercase">
          \${esc(cena.palavraChave || cena.rotulo)}
        </div>
        <div style="font-family:'Anton',sans-serif;font-size:66px;line-height:1.02;color:\${fg};text-transform:uppercase;letter-spacing:-0.01em">
          \${esc(cena.titulo)}
        </div>
        \${imgUri ? \`<div style="margin-top:22px;height:250px;overflow:hidden;border:5px solid \${fg}"><img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover;filter:\${T.photoFilter}" /></div>\` : ''}
        \${cena.apoio ? \`<div style="margin-top:18px;font-family:'Inter',sans-serif;font-weight:900;font-size:25px;color:\${fg};opacity:0.9">\${esc(cena.apoio)}</div>\` : ''}
      </div>
    \`;
  }

  // ===================== CRIATIVO 8: RETRÔ VHS / 8-BITS =====================
  else {
    const secStr = String(Math.floor(t)).padStart(2, '0');
    const frmStr = String(Math.floor((t % 1) * 24)).padStart(2, '0');
    txt.innerHTML = \`
      <div style="position:absolute;left:42px;top:116px;font-family:'Courier Prime',monospace;font-size:22px;color:#22D3EE;font-weight:700">
        ● REC 00:\${secStr}:\${frmStr}
      </div>
      \${imgUri ? \`<div style="position:absolute;left:42px;right:42px;top:162px;height:370px;border:4px solid #22D3EE;box-shadow:8px 8px 0px #EC4899;overflow:hidden;opacity:\${enterP}"><img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover;filter:\${T.photoFilter};transform:scale(\${(1.03+localP*0.1).toFixed(3)})" /></div>\` : ''}
      <div style="position:absolute;left:42px;right:42px;top:\${imgUri ? 570 : 310}px;background:#13132B;border:3px solid #EC4899;
        box-shadow:8px 8px 0px #22D3EE;padding:26px;opacity:\${enterP}">
        <div style="font-family:'Courier Prime',monospace;font-size:24px;color:#22D3EE;font-weight:700;margin-bottom:10px">
          &gt; \${esc(cena.palavraChave || cena.rotulo)}
        </div>
        <div style="font-family:'Anton',sans-serif;font-size:44px;line-height:1.08;color:#FFFFFF;text-shadow:3px 0 #EC4899, -3px 0 #22D3EE">
          \${esc(cena.titulo)}
        </div>
        \${cena.apoio ? \`<div style="margin-top:12px;font-family:'Courier Prime',monospace;font-size:21px;color:#E2E8F0;line-height:1.3">\${esc(cena.apoio)}</div>\` : ''}
      </div>
    \`;
  }

function desenharPropExtraCgn(tipo, t) {
  var bob = Math.sin(t * 4.2) * 5;
  var rot = (t * 45) % 360;
  var pulse = (1 + Math.sin(t * 5) * 0.08).toFixed(2);
  var scanY = 18 + Math.round(((t * 60) % 100));
  if (tipo === 'camera-termica') return '<svg viewBox="0 0 240 140" style="width:100%;height:100%"><circle cx="120" cy="70" r="46" fill="none" stroke="#FEF08A" stroke-width="2" stroke-dasharray="8 6" transform="rotate(' + rot.toFixed(0) + ' 120 70)"/><circle cx="120" cy="70" r="18" fill="rgba(254,240,138,0.35)" stroke="#EF4444" stroke-width="2.5"/><line x1="60" y1="70" x2="180" y2="70" stroke="#FEF08A" stroke-width="1.5"/><line x1="120" y1="18" x2="120" y2="122" stroke="#FEF08A" stroke-width="1.5"/></svg>';
  if (tipo === 'holograma-scifi' || tipo === 'isometrico-25d' || tipo === 'sitcom-ficcao') return '<svg viewBox="0 0 240 140" style="width:100%;height:100%"><ellipse cx="120" cy="112" rx="68" ry="14" fill="none" stroke="#22D3EE" stroke-width="2.5"/><polygon points="120,' + (24 + bob).toFixed(1) + ' 166,' + (54 + bob).toFixed(1) + ' 120,' + (84 + bob).toFixed(1) + ' 74,' + (54 + bob).toFixed(1) + '" fill="rgba(34,211,238,0.22)" stroke="#67E8F9" stroke-width="2.5"/><line x1="74" y1="' + (54 + bob).toFixed(1) + '" x2="74" y2="112" stroke="#22D3EE" stroke-dasharray="4 4"/><line x1="166" y1="' + (54 + bob).toFixed(1) + '" x2="166" y2="112" stroke="#22D3EE" stroke-dasharray="4 4"/></svg>';
  if (tipo === 'fliperama-8bit' || tipo === 'corte-corpo-pixel') return '<svg viewBox="0 0 240 140" style="width:100%;height:100%"><g transform="translate(' + (120 + Math.sin(t * 4) * 26).toFixed(1) + ',' + (48 + bob).toFixed(1) + ')"><rect x="-24" y="-8" width="48" height="24" fill="#22D3EE"/><rect x="-32" y="0" width="64" height="16" fill="#22D3EE"/><rect x="-16" y="-16" width="10" height="8" fill="#FACC15"/><rect x="6" y="-16" width="10" height="8" fill="#FACC15"/><rect x="-14" y="0" width="8" height="8" fill="#000"/><rect x="6" y="0" width="8" height="8" fill="#000"/><rect x="-4" y="24" width="8" height="14" fill="#EF4444"/></g></svg>';
  if (tipo === 'rpg-16bit') return '<svg viewBox="0 0 240 140" style="width:100%;height:100%"><g transform="translate(120,' + (68 + bob).toFixed(1) + ')"><polygon points="-4,-42 4,-42 6,12 -6,12" fill="#E2E8F0" stroke="#0F172A" stroke-width="2"/><rect x="-20" y="10" width="40" height="8" rx="3" fill="#FDE047" stroke="#0F172A" stroke-width="2"/><rect x="-5" y="18" width="10" height="20" fill="#78350F"/><circle cx="-48" cy="0" r="12" fill="#EF4444"/><circle cx="48" cy="0" r="12" fill="#3B82F6"/></g></svg>';
  if (tipo === 'raio-x-azul') return '<svg viewBox="0 0 240 140" style="width:100%;height:100%"><g stroke="#7DD3FC" fill="none" stroke-width="3"><ellipse cx="120" cy="40" rx="22" ry="18"/><line x1="120" y1="58" x2="120" y2="116"/><path d="M90 70 Q120 82 150 70 M86 86 Q120 98 154 86 M92 102 Q120 112 148 102"/></g><line x1="40" y1="' + scanY + '" x2="200" y2="' + scanY + '" stroke="#38BDF8" stroke-width="3"/></svg>';
  if (tipo === 'relogios-derretem') return '<svg viewBox="0 0 240 140" style="width:100%;height:100%"><g transform="translate(120,' + (64 + bob * 0.5).toFixed(1) + ')"><path d="M-44 -20 C-44 -48 44 -48 44 -20 C44 12 24 52 0 54 C-24 52 -44 12 -44 -20 Z" fill="#FEF3C7" stroke="#F59E0B" stroke-width="4"/><line x1="0" y1="-10" x2="0" y2="-32" stroke="#1E3A5F" stroke-width="3" stroke-linecap="round"/><line x1="0" y1="-10" x2="' + (Math.cos(t * 2) * 20).toFixed(1) + '" y2="' + (-10 + Math.sin(t * 2) * 20).toFixed(1) + '" stroke="#DC2626" stroke-width="2.5" stroke-linecap="round"/></g></svg>';
  if (tipo === 'desenho-anos-30') return '<svg viewBox="0 0 240 140" style="width:100%;height:100%"><g transform="translate(120,' + (70 + bob).toFixed(1) + ')"><circle cx="0" cy="0" r="36" fill="#231912"/><circle cx="-26" cy="-30" r="16" fill="#231912"/><circle cx="26" cy="-30" r="16" fill="#231912"/><ellipse cx="0" cy="8" rx="28" ry="22" fill="#F3E9D2"/><ellipse cx="-9" cy="-4" rx="6" ry="10" fill="#FFF"/><ellipse cx="9" cy="-4" rx="6" ry="10" fill="#FFF"/><circle cx="-8" cy="-3" r="3" fill="#231912"/><circle cx="8" cy="-3" r="3" fill="#231912"/><path d="M-12 14 Q0 24 12 14" fill="none" stroke="#231912" stroke-width="3" stroke-linecap="round"/></g></svg>';
  if (tipo === 'inventor-renascentista' || tipo === 'manuscrito-medieval' || tipo === 'gravura-cobre') return '<svg viewBox="0 0 240 140" style="width:100%;height:100%"><g stroke="#7C2D12" fill="none" stroke-width="2" transform="rotate(' + (rot * 0.25).toFixed(0) + ' 120 70)"><circle cx="120" cy="70" r="46" stroke-dasharray="6 4"/><rect x="86" y="36" width="68" height="68"/><line x1="74" y1="70" x2="166" y2="70"/><line x1="120" y1="24" x2="120" y2="116"/></g></svg>';
  if (tipo === 'tumba-egipcia') return '<svg viewBox="0 0 240 140" style="width:100%;height:100%"><polygon points="36,120 96,34 156,120" fill="#B45309" stroke="#1D2951" stroke-width="3"/><polygon points="116,120 164,52 212,120" fill="#D97706" stroke="#1D2951" stroke-width="3"/><circle cx="190" cy="34" r="14" fill="#FDE047"/></svg>';
  if (tipo === 'vaso-grego') return '<svg viewBox="0 0 240 140" style="width:100%;height:100%"><path d="M98 22 L142 22 L134 42 C156 54 156 96 134 114 L142 128 L98 128 L106 114 C84 96 84 54 106 42 Z" fill="#14110F"/><path d="M88 52 C70 52 70 82 90 82 M152 52 C170 52 170 82 150 82" fill="none" stroke="#14110F" stroke-width="5"/></svg>';
  if (tipo === 'pop-art-warhol' || tipo === 'gibi-anos-40' || tipo === 'charge-diagonal') return '<svg viewBox="0 0 240 140" style="width:100%;height:100%"><g transform="translate(120,70) scale(' + pulse + ')"><polygon points="0,-54 14,-20 52,-34 26,-4 58,18 20,20 34,54 0,28 -34,54 -20,20 -58,18 -26,-4 -52,-34 -14,-20" fill="#FACC15" stroke="#111" stroke-width="4"/><text x="0" y="9" text-anchor="middle" font-size="22" font-weight="900" fill="#DC2626">POW!</text></g></svg>';
  if (tipo === 'caderno-laboratorio' || tipo === 'ciencia-escalas') return '<svg viewBox="0 0 240 140" style="width:100%;height:100%"><path d="M106 24 L134 24 L134 52 L162 114 C166 122 160 128 152 128 L88 128 C80 128 74 122 78 114 L106 52 Z" fill="rgba(16,185,129,0.22)" stroke="#059669" stroke-width="3.5"/><circle cx="112" cy="' + (94 + bob).toFixed(1) + '" r="6" fill="#10B981"/><circle cx="132" cy="' + (82 - bob).toFixed(1) + '" r="4.5" fill="#34D399"/></svg>';
  if (tipo === 'noite-chuvosa-pixel') return '<svg viewBox="0 0 240 140" style="width:100%;height:100%"><rect x="76" y="24" width="88" height="92" rx="6" fill="#1E293B" stroke="#38BDF8" stroke-width="3"/><rect x="86" y="34" width="30" height="32" fill="#F59E0B" opacity="0.85"/><rect x="124" y="34" width="30" height="32" fill="#FDE047" opacity="0.75"/><line x1="42" y1="' + scanY + '" x2="36" y2="' + (scanY + 18) + '" stroke="#38BDF8" stroke-width="3"/><line x1="198" y1="' + (120 - scanY) + '" x2="192" y2="' + (138 - scanY) + '" stroke="#38BDF8" stroke-width="3"/></svg>';
  if (tipo === 'livro-popup') return '<svg viewBox="0 0 240 140" style="width:100%;height:100%"><path d="M26 106 L120 88 L214 106 L214 124 L120 108 L26 124 Z" fill="#FFFDF7" stroke="#57534E" stroke-width="3"/><polygon points="74,94 120,' + (24 + bob).toFixed(1) + ' 166,94" fill="#EA580C" stroke="#1C1917" stroke-width="3"/></svg>';
  if (tipo === 'comercial-3d-produto' || tipo === 'produto-vidro' || tipo === 'vidro-aurora') return '<svg viewBox="0 0 240 140" style="width:100%;height:100%"><ellipse cx="120" cy="114" rx="64" ry="12" fill="rgba(168,85,247,0.35)"/><rect x="86" y="' + (28 + bob).toFixed(1) + '" width="68" height="68" rx="16" fill="rgba(255,255,255,0.22)" stroke="#A855F7" stroke-width="3"/></svg>';
  if (tipo === 'cartoon-3d-e-se') return '<svg viewBox="0 0 240 140" style="width:100%;height:100%"><text x="120" y="' + (104 + bob).toFixed(1) + '" text-anchor="middle" font-size="96" font-weight="900" fill="#FACC15" stroke="#1E1B4B" stroke-width="4">?</text></svg>';
  if (tipo === 'liquido-gota') return '<svg viewBox="0 0 240 140" style="width:100%;height:100%"><path d="M120 ' + (18 + bob).toFixed(1) + ' C154 62 162 96 120 116 C78 96 86 62 120 ' + (18 + bob).toFixed(1) + ' Z" fill="#EC4899" stroke="#FDE047" stroke-width="3"/><circle cx="108" cy="' + (76 + bob).toFixed(1) + '" r="7" fill="#FFF" opacity="0.55"/></svg>';
  if (tipo === 'adesivos-cupom' || tipo === 'combo-oferta') return '<svg viewBox="0 0 240 140" style="width:100%;height:100%"><g transform="translate(120,70) scale(' + pulse + ')"><circle cx="0" cy="0" r="46" fill="#EA580C" stroke="#FFF" stroke-width="3" stroke-dasharray="10 6"/><text x="0" y="10" text-anchor="middle" font-size="26" font-weight="900" fill="#FFF">OFF!</text></g></svg>';
  if (tipo === 'visor-camera' || tipo === 'miniatura-tiltshift') return '<svg viewBox="0 0 240 140" style="width:100%;height:100%"><path d="M36 44 L36 22 L64 22 M176 22 L204 22 L204 44 M36 96 L36 118 L64 118 M176 118 L204 118 L204 96" fill="none" stroke="#FFF" stroke-width="3.5"/><circle cx="120" cy="70" r="24" fill="none" stroke="#EF4444" stroke-width="2.5"/><circle cx="62" cy="40" r="6" fill="#EF4444" opacity="' + ((Math.floor(t * 2) % 2) ? '1' : '0.2') + '"/></svg>';
  if (tipo === 'computador-retro' || tipo === 'interface-pastel' || tipo === 'viagem-interface' || tipo === 'recurso-inteiro') return '<svg viewBox="0 0 240 140" style="width:100%;height:100%"><rect x="44" y="22" width="152" height="92" rx="8" fill="#1E293B" stroke="#38BDF8" stroke-width="3"/><rect x="54" y="34" width="132" height="14" rx="3" fill="#38BDF8" opacity="0.5"/><rect x="54" y="56" width="60" height="44" rx="4" fill="#6366F1" opacity="0.7"/><polygon points="' + (146 + bob).toFixed(1) + ',76 ' + (146 + bob).toFixed(1) + ',108 ' + (156 + bob).toFixed(1) + ',98 ' + (170 + bob).toFixed(1) + ',98" fill="#FFF" stroke="#111" stroke-width="2"/></svg>';
  if (tipo === 'linha-dourada' || tipo === 'art-deco' || tipo === 'produto-vazio-sepia') return '<svg viewBox="0 0 240 140" style="width:100%;height:100%"><polygon points="120,16 174,70 120,124 66,70" fill="none" stroke="#D4AF37" stroke-width="2.5" transform="scale(' + pulse + ') translate(0,0)"/><circle cx="120" cy="70" r="14" fill="none" stroke="#D4AF37" stroke-width="2"/></svg>';
  // Animação vetorial viva universal para todos os demais estilos tipográficos/editoriais
  return '<svg viewBox="0 0 240 120" style="width:100%;height:100%"><g opacity="0.7"><circle cx="' + (68 + bob * 2).toFixed(1) + '" cy="60" r="18" fill="none" stroke="currentColor" stroke-width="2.5"/><rect x="104" y="' + (42 - bob).toFixed(1) + '" width="32" height="32" rx="6" fill="none" stroke="currentColor" stroke-width="2.5" transform="rotate(' + (rot * 0.5).toFixed(0) + ' 120 58)"/><polygon points="172,42 192,76 152,76" fill="none" stroke="currentColor" stroke-width="2.5"/></g></svg>';
}

  const _EXTRA_SVG_TPLS = ['variedades-pop','acumulo-frase','caderno-raios','micro-progresso','apagao-amarelo','mecanismo-colorido','analise-esportiva','quadro-negro','planta-tecnica','esferografica','pao-editorial'];
  const _JA_TEM_SVG = ['quintal-3d-sabado','diorama-papel','maquete-terra','cidade-3d-pintada','casa-boneca-estrada','ilha-lowpoly','ilha-isometrica','palito-faz-tudo','palito-comodo-quente','gameshow-palitos','palco-papel-palito','quarto-lilas-redondo','cabecas-cinzas-cama','boneco-2d-versatil','historinha-boneco','aula-animada','tela-mascote','tribunal-madeira','sitcom-balcao','passo-leve-card'];
  if (_EXTRA_SVG_TPLS.includes(tpl)) {
    txt.innerHTML += \`<div style="position:absolute;left:50%;bottom:215px;width:460px;height:310px;transform:translateX(-50%);pointer-events:none;z-index:2;opacity:\${enterP}">\${desenharCenarioCgn(tpl, t)}</div>\`;
  } else if (T.criativo && !_JA_TEM_SVG.includes(tpl) && tpl !== 'apresentador-2d' && tpl !== 'dialogo-dupla') {
    txt.innerHTML += \`<div style="position:absolute;left:50%;bottom:215px;width:380px;height:210px;transform:translateX(-50%);pointer-events:none;z-index:2;color:\${T.accent};opacity:\${(enterP * 0.92).toFixed(2)}">\${desenharPropExtraCgn(tpl, t)}</div>\`;
  }

  renderCaptions(t);
};
</script>
</body>
</html>`;
}

async function notificarWorkerStatus(workerUrl, jobId, payload) {
  if (!workerUrl) return;
  try {
    await fetch(workerUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'CGN-Motion-Cloud/1.0' },
      body: JSON.stringify({ action: 'cgn_motion_atualizar_status', jobId, ...payload }),
      timeout: 15000
    });
  } catch (_) {}
}

async function subirMp4ParaWorker(workerUrl, jobId, mp4Path) {
  if (!workerUrl || !fs.existsSync(mp4Path)) return null;
  const buf = fs.readFileSync(mp4Path);
  const base = workerUrl.replace(/\/+$/, '');
  const r = await fetch(`${base}/upload-cgn-motion/${encodeURIComponent(jobId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'video/mp4', 'User-Agent': 'CGN-Motion-Cloud/1.0' },
    body: buf,
    timeout: 90000
  });
  return r.json().catch(() => null);
}

async function executarRenderMotion(job) {
  const { jobId, payload, workerUrl } = job;
  const tmpPrefix = path.join('/tmp', `cgn-motion-${jobId}-${crypto.randomBytes(3).toString('hex')}`);
  const audioPath = `${tmpPrefix}.mp3`;
  const mp4Path = `${tmpPrefix}.mp4`;
  const bgmPath = `${tmpPrefix}_bgm.wav`;
  let browser = null;

  try {
    job.status = 'preparando';
    job.progresso = 12;
    await notificarWorkerStatus(workerUrl, jobId, { status: 'renderizando', progresso: 15, etapa: 'Preparando áudio e imagens...' });

    if (!payload.audioBase64) {
      throw new Error('Áudio da narração não foi recebido pelo motor de vídeo.');
    }
    fs.writeFileSync(audioPath, Buffer.from(payload.audioBase64, 'base64'));

    const audioDur = await medirDuracaoAudioSec(audioPath);
    const totalDuration = Math.min(58, Math.max(8, audioDur + 0.7));
    const totalFrames = Math.ceil(totalDuration * FPS);

    const urlsImgs = [payload.imagemUrl, ...(Array.isArray(payload.imagensExtra) ? payload.imagensExtra : [])]
      .filter(u => u && typeof u === 'string' && /^https?:\/\//i.test(u.trim())).slice(0, 4);
    const imageDataUris = [];
    for (const u of urlsImgs) {
      const uri = await baixarImagemDataUri(u);
      if (uri) imageDataUris.push(uri);
    }
    const precisaAvatar = ['apresentador-cgn', 'apresentador-2d'].includes(payload.template);
    let avatarCamadas = null;
    if (precisaAvatar) {
      const [corpo, cabeca, bocaMeio, bocaFalando, olhos] = await Promise.all([
        baixarImagemDataUri(TV_CGN_CAMADAS.corpo),
        baixarImagemDataUri(TV_CGN_CAMADAS.cabeca),
        baixarImagemDataUri(TV_CGN_CAMADAS.bocaMeio),
        baixarImagemDataUri(TV_CGN_CAMADAS.bocaFalando),
        baixarImagemDataUri(TV_CGN_CAMADAS.olhos)
      ]);
      if (corpo && cabeca) avatarCamadas = { corpo, cabeca, bocaMeio, bocaFalando, olhos };
    }
    const fotoPessoa1Uri = payload.fotoPessoa1 ? await baixarImagemDataUri(payload.fotoPessoa1) : '';
    const fotoPessoa2Uri = payload.fotoPessoa2 ? await baixarImagemDataUri(payload.fotoPessoa2) : '';
    const words = extrairPalavrasDeAlignment(payload.alignment, payload.roteiro, audioDur);
    const cenas = montarCenasComTempos(payload.cenas, totalDuration, payload);

    const html = construirHtmlRenderer({
      template: payload.template || 'jornal-anotado',
      editoria: payload.editoria || 'CENTRAL GOIANO',
      fonte: payload.fonte || 'Central Goiano',
      preco: payload.preco || '',
      palavraDirect: payload.palavraDirect || '',
      perfilHandle: payload.perfilHandle || '@CENTRALGOIANO',
      duration: totalDuration,
      imageDataUri: imageDataUris[0] || '',
      imageDataUris,
      avatarCamadas,
      fotoPessoa1Uri,
      fotoPessoa2Uri,
      words,
      cenas
    });

    job.progresso = 25;
    await notificarWorkerStatus(workerUrl, jobId, { status: 'renderizando', progresso: 25, etapa: 'Abrindo estúdio gráfico na nuvem...' });

    browser = await puppeteer.launch({
      args: [
        ...chromium.args,
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--font-render-hinting=none'
      ],
      defaultViewport: { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1 },
      executablePath: await chromium.executablePath(),
      headless: chromium.headless
    });

    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'networkidle0', timeout: 30000 }).catch(() => {});
    await page.evaluate(() => document.fonts ? document.fonts.ready : Promise.resolve()).catch(() => {});

    // Gera trilha sonora jornalística de fundo (respeitando a narração com EQ de bolso vocal + volume suave)
    const musicaFundo = String(payload.musicaFundo || 'auto').trim();
    let temBgm = false;
    if (musicaFundo !== 'none' && musicaFundo !== 'sem') {
      try {
        gerarTrilhaJornalisticaWav(musicaFundo, totalDuration + 1.5, bgmPath, payload.editoria, payload.template);
        if (fs.existsSync(bgmPath)) temBgm = true;
      } catch (eBgm) {
        console.warn('⚠️ Falha ao gerar trilha de fundo:', eBgm.message);
      }
    }

    // Spawn FFmpeg receiving raw JPEG frames + audio MP3 (+ trilha sonora opcional)
    const durStr = totalDuration.toFixed(2);
    const ffArgs = temBgm ? [
      '-y',
      '-hide_banner',
      '-loglevel', 'error',
      '-f', 'image2pipe',
      '-vcodec', 'mjpeg',
      '-framerate', String(FPS),
      '-i', '-',
      '-i', audioPath,
      '-i', bgmPath,
      '-filter_complex', `[1:a]dynaudnorm=f=150:g=15,volume=1.08,apad=whole_dur=${durStr}[vox];[2:a]equalizer=f=2200:t=q:w=1.2:g=-7,volume=0.17[bgm];[vox][bgm]amix=inputs=2:duration=first:dropout_transition=2:normalize=0[aout]`,
      '-map', '0:v:0',
      '-map', '[aout]',
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-crf', '22',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', '128k',
      '-ar', '44100',
      '-t', durStr,
      '-movflags', '+faststart',
      mp4Path
    ] : [
      '-y',
      '-hide_banner',
      '-loglevel', 'error',
      '-f', 'image2pipe',
      '-vcodec', 'mjpeg',
      '-framerate', String(FPS),
      '-i', '-',
      '-i', audioPath,
      '-map', '0:v:0',
      '-map', '1:a:0',
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-crf', '22',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', '128k',
      '-ar', '44100',
      '-af', `dynaudnorm=f=150:g=15,apad=whole_dur=${durStr}`,
      '-t', durStr,
      '-movflags', '+faststart',
      mp4Path
    ];

    const ff = spawn(ffmpegPath, ffArgs);
    let ffErr = '';
    let ffClosed = false;
    ff.stdin.on('error', () => { ffClosed = true; });
    ff.stdin.on('close', () => { ffClosed = true; });
    ff.stderr.on('data', (d) => { ffErr += d.toString(); });
    const ffDone = new Promise((resolve, reject) => {
      ff.on('close', (code) => {
        ffClosed = true;
        if (code === 0) resolve();
        else reject(new Error(`FFmpeg falhou (código ${code}): ${ffErr.slice(0, 300)}`));
      });
      ff.on('error', (e) => { ffClosed = true; reject(e); });
    });

    let ultimoReport = 25;
    for (let f = 0; f < totalFrames; f++) {
      if (ffClosed || ff.stdin.destroyed) break;
      const tSec = f / FPS;
      await page.evaluate((ts) => window.__renderAt(ts), tSec);
      const jpegBuf = await page.screenshot({ type: 'jpeg', quality: 80 });
      if (ffClosed || ff.stdin.destroyed) break;
      if (!ff.stdin.write(jpegBuf)) {
        await new Promise((resolve) => {
          const onDone = () => {
            ff.stdin.removeListener('drain', onDone);
            ff.stdin.removeListener('close', onDone);
            ff.stdin.removeListener('error', onDone);
            resolve();
          };
          ff.stdin.once('drain', onDone);
          ff.stdin.once('close', onDone);
          ff.stdin.once('error', onDone);
          setTimeout(onDone, 15000);
        });
      }
      const pct = 25 + Math.round((f / totalFrames) * 62);
      if (pct > job.progresso) {
        job.progresso = pct;
        job.etapa = `Renderizando vídeo (${f}/${totalFrames} quadros)...`;
      }
      if (pct >= ultimoReport + 12) {
        ultimoReport = pct;
        notificarWorkerStatus(workerUrl, jobId, {
          status: 'renderizando',
          progresso: pct,
          etapa: job.etapa
        }).catch(() => {});
      }
    }

    ff.stdin.end();
    await ffDone;
    await browser.close();
    browser = null;

    job.progresso = 92;
    job.etapa = 'Salvando vídeo final na nuvem...';
    await notificarWorkerStatus(workerUrl, jobId, { status: 'renderizando', progresso: 92, etapa: job.etapa });

    // Tenta subir para o Cloudflare KV; se o KV atingir o limite diário (1000/dia), usa o próprio Render /temp (ILIMITADO!)
    let finalVideoUrl = '';
    try {
      const up = await subirMp4ParaWorker(workerUrl, jobId, mp4Path);
      if (up && up.sucesso && up.videoUrl) finalVideoUrl = up.videoUrl;
    } catch (_) {}
    if (!finalVideoUrl && fs.existsSync(mp4Path)) {
      const baseName = path.basename(mp4Path);
      finalVideoUrl = `https://cgn-instagram-studio-isolado.onrender.com/temp/${encodeURIComponent(baseName)}`;
    }
    if (!finalVideoUrl) {
      throw new Error('Não foi possível gerar o arquivo MP4 final.');
    }

    job.status = 'done';
    job.progresso = 100;
    job.etapa = 'Vídeo pronto!';
    job.videoUrl = finalVideoUrl;
    job.mp4Path = mp4Path;
    await notificarWorkerStatus(workerUrl, jobId, { status: 'done', progresso: 100, etapa: 'Vídeo pronto!', videoUrl: finalVideoUrl }).catch(() => {});
    try { fs.unlinkSync(audioPath); } catch (_) {}
    try { if (fs.existsSync(bgmPath)) fs.unlinkSync(bgmPath); } catch (_) {}
  } catch (err) {
    console.error('❌ Erro CGN Motion Render:', err);
    job.status = 'error';
    job.error = err && err.message ? err.message : 'Erro desconhecido ao renderizar vídeo.';
    await notificarWorkerStatus(workerUrl, jobId, { status: 'error', error: job.error });
    try { if (browser) await browser.close(); } catch (_) {}
    try { if (fs.existsSync(audioPath)) fs.unlinkSync(audioPath); } catch (_) {}
    try { if (fs.existsSync(mp4Path)) fs.unlinkSync(mp4Path); } catch (_) {}
  }
}

function registrarRotasCgnMotion(app) {
  app.post('/render-cgn-motion', (req, res) => {
    limparJobsAntigos();
    const body = req.body || {};
    const jobId = String(body.jobId || `vid_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`);
    const workerUrl = String(body.workerUrl || 'https://gentle-darkness-0c27.centralgoiano.workers.dev/').trim();
    const job = {
      jobId,
      status: 'queued',
      progresso: 5,
      etapa: 'Iniciando estúdio na nuvem...',
      createdAt: Date.now(),
      payload: body,
      workerUrl
    };
    motionJobs.set(jobId, job);
    res.status(202).json({ sucesso: true, jobId, status: 'queued' });
    setImmediate(() => executarRenderMotion(job));
  });

  app.get('/status-cgn-motion/:jobId', (req, res) => {
    const job = motionJobs.get(String(req.params.jobId || ''));
    if (!job) return res.status(404).json({ sucesso: false, error: 'Job não encontrado no Render.' });
    res.json({
      sucesso: true,
      jobId: job.jobId,
      status: job.status,
      progresso: job.progresso,
      etapa: job.etapa || '',
      videoUrl: job.videoUrl || '',
      error: job.error || ''
    });
  });
}

module.exports = { registrarRotasCgnMotion };
