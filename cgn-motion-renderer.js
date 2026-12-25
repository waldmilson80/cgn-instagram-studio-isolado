const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const puppeteer = require('puppeteer-core');
const chromium = require('@sparticuz/chromium');
const ffmpegPath = require('ffmpeg-static');
const fetch = (...args) => import('node-fetch').then(({ default: fetch }) => fetch(...args));

const FPS = 20;
const TV_CGN_AVATAR_URL = 'https://gentle-darkness-0c27.centralgoiano.workers.dev/img/tv-cgn-ancora-catalao.jpg';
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
        if (cur.trim()) words.push({ text: cur.trim(), start: wStart ?? 0, end: wEnd ?? (wStart ?? 0) + 0.25 });
        cur = ''; wStart = null; wEnd = null;
      } else {
        if (wStart === null) wStart = Number(starts[i] || 0);
        wEnd = Number(ends[i] || wStart + 0.1);
        cur += ch;
      }
    }
    if (cur.trim()) words.push({ text: cur.trim(), start: wStart ?? 0, end: wEnd ?? (wStart ?? 0) + 0.25 });
    if (words.length > 0) return words;
  }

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
      rotulo: payload.editoria || 'PLANTÃO',
      titulo: payload.titulo || 'Destaque do dia',
      palavraChave: (payload.titulo || 'DESTAQUE').split(/\s+/).slice(0, 3).join(' '),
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
      rotulo: String(c.rotulo || payload.editoria || 'DESTAQUE').toUpperCase().slice(0, 34),
      titulo: String(c.titulo || payload.titulo || '').slice(0, 110),
      palavraChave: String(c.palavraChave || '').toUpperCase().slice(0, 36),
      apoio: String(c.apoio || '').slice(0, 130),
      numero: String(c.numero || '').slice(0, 24),
      numeroLabel: String(c.numeroLabel || '').slice(0, 48),
      carimbo: String(c.carimbo || (idx === lista.length - 1 ? 'CONFIRMADO' : '')).toUpperCase().slice(0, 24),
      barras: Array.isArray(c.barras) ? c.barras.slice(0, 3) : [],
      campos: Array.isArray(c.campos) ? c.campos.slice(0, 3) : []
    };
  });
}

function construirHtmlRenderer(config) {
  const W = config.width || 720;
  const H = config.height || 1280;
  const isHoriz = W > H;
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
  html, body { width: ${W}px; height: ${H}px; overflow: hidden; background: #111; font-family: 'Inter', -apple-system, sans-serif; -webkit-font-smoothing: antialiased; }
  #stage { position: relative; width: ${W}px; height: ${H}px; overflow: hidden; }
  .layer { position: absolute; inset: 0; }
  .grain { position: absolute; inset: 0; pointer-events: none; z-index: 90; opacity: 0.055; background-image: radial-gradient(rgba(0,0,0,0.6) 1px, transparent 0); background-size: 4px 4px; }
  .vignette { position: absolute; inset: 0; pointer-events: none; z-index: 80; background: radial-gradient(ellipse at center, transparent 54%, rgba(0,0,0,0.40) 100%); }
  .brand-bar { position: absolute; top: ${isHoriz ? 24 : 44}px; left: 40px; right: 40px; z-index: 70; display: flex; align-items: center; justify-content: space-between; }
  .brand-pill { display: inline-flex; align-items: center; gap: 10px; padding: 7px 16px; border-radius: 6px; font-weight: 900; font-size: ${isHoriz ? 17 : 18}px; letter-spacing: 0.08em; text-transform: uppercase; box-shadow: 0 6px 18px rgba(0,0,0,0.22); }
  .brand-dot { width: 10px; height: 10px; border-radius: 50%; background: #ef4444; box-shadow: 0 0 10px #ef4444; }
  .scene-counter { font-family: 'Courier Prime', monospace; font-weight: 700; font-size: 19px; padding: 5px 13px; border-radius: 6px; letter-spacing: 0.06em; }
  .progress-wrap { position: absolute; top: 0; left: 0; right: 0; height: 7px; z-index: 95; background: rgba(255,255,255,0.14); }
  .progress-fill { height: 100%; width: 0%; background: #dc2626; }
  .caption-zone { position: absolute; left: 44px; right: 44px; bottom: ${isHoriz ? 56 : 132}px; z-index: 85; display: flex; justify-content: center; align-items: center; min-height: 76px; text-align: center; }
  .caption-box { display: inline-flex; flex-wrap: wrap; justify-content: center; gap: 7px 9px; padding: 10px 20px; border-radius: 14px; max-width: ${isHoriz ? 980 : 632}px; box-shadow: 0 10px 28px rgba(0,0,0,0.34); }
  .cap-word { font-weight: 900; font-size: ${isHoriz ? 28 : 30}px; line-height: 1.18; padding: 2px 6px; border-radius: 7px; }
  .source-bar { position: absolute; left: 42px; right: 42px; bottom: ${isHoriz ? 18 : 52}px; z-index: 85; display: flex; justify-content: space-between; align-items: center; font-family: 'Courier Prime', monospace; font-size: 16px; font-weight: 700; opacity: 0.9; }
  .torn-paper { clip-path: polygon(0% 4%,4% 1%,9% 5%,15% 1%,22% 4%,28% 0%,35% 4%,42% 1%,49% 5%,56% 1%,63% 4%,70% 0%,77% 4%,84% 1%,91% 5%,96% 1%,100% 4%,100% 96%,95% 99%,89% 95%,82% 99%,75% 96%,68% 100%,61% 96%,54% 99%,47% 95%,40% 99%,33% 96%,26% 100%,19% 96%,12% 99%,6% 95%,0% 98%); }
  .tape { position: absolute; width: 120px; height: 32px; background: rgba(242, 231, 185, 0.78); box-shadow: 0 2px 6px rgba(0,0,0,0.16); z-index: 25; }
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
    <div class="brand-pill" id="brandPill"><span class="brand-dot"></span><span id="brandText">DESTAQUE</span></div>
    <div class="scene-counter" id="sceneCounter">01 / 04</div>
  </div>
  <div class="caption-zone"><div class="caption-box" id="captionBox"></div></div>
  <div class="source-bar" id="sourceBar">
    <span id="sourceLeft"></span>
    <span id="sourceRight">@CENTRALGOIANO</span>
  </div>
  <div class="vignette"></div>
  <div class="grain"></div>
</div>

<script>
const CFG = ${safeJson};
const W = CFG.width || 720;
const H = CFG.height || 1280;
const HORIZ = W > H;

const THEMES = {
  // 16 NOTÍCIAS
  'jornal-anotado':   { bg:'radial-gradient(circle at 50% 40%,#9E8C79,#6D5D4E)', paper:'#F3EBDC', ink:'#181818', accent:'#1D4ED8', badgeBg:'#181818', badgeText:'#F3EBDC', capBg:'rgba(20,20,20,0.9)', capActBg:'#1D4ED8', capActTxt:'#FFF', srcCol:'#F3EBDC', dark:false },
  'arquivo-escuro':   { bg:'radial-gradient(circle at 50% 30%,#262934,#111216)', paper:'#23252C', ink:'#F4EDE0', accent:'#E11D48', badgeBg:'#E11D48', badgeText:'#FFF', capBg:'rgba(10,10,14,0.92)', capActBg:'#E11D48', capActTxt:'#FFF', srcCol:'#CBD5E1', dark:true },
  'dossie':           { bg:'radial-gradient(circle at 50% 35%,#EFE7D4,#D5C7AE)', paper:'#FAF5E8', ink:'#1A1714', accent:'#B91C1C', badgeBg:'#B91C1C', badgeText:'#FFF', capBg:'rgba(24,20,16,0.92)', capActBg:'#DC2626', capActTxt:'#FFF', srcCol:'#292524', dark:false },
  'em-numeros':       { bg:'#F4F1EA', paper:'#FFFFFF', ink:'#141414', accent:'#DC2626', badgeBg:'#141414', badgeText:'#FFF', capBg:'rgba(18,18,18,0.92)', capActBg:'#DC2626', capActTxt:'#FFF', srcCol:'#334155', dark:false },
  'caderno':          { bg:'#F7F3E6', paper:'#FFFDF7', ink:'#1E293B', accent:'#DC2626', badgeBg:'#DC2626', badgeText:'#FFF', capBg:'rgba(15,23,42,0.92)', capActBg:'#FACC15', capActTxt:'#111827', srcCol:'#334155', dark:false },
  'editorial':        { bg:'#F2EFE7', paper:'#FFFFFF', ink:'#151515', accent:'#DC2626', badgeBg:'#DC2626', badgeText:'#FFF', capBg:'rgba(17,17,17,0.92)', capActBg:'#DC2626', capActTxt:'#FFF', srcCol:'#334155', dark:false },
  'apresentador-cgn': { bg:'radial-gradient(circle at 30% 25%,#1E293B,#090D16)', paper:'#111827', ink:'#F8FAFC', accent:'#DC2626', badgeBg:'#DC2626', badgeText:'#FFF', capBg:'rgba(9,13,22,0.92)', capActBg:'#DC2626', capActTxt:'#FFF', srcCol:'#CBD5E1', dark:true },
  'recorte-jornal':   { bg:'radial-gradient(circle at 50% 40%,#D6CEBE,#B8AE9B)', paper:'#FAF6EC', ink:'#141414', accent:'#DC2626', badgeBg:'#141414', badgeText:'#FAF6EC', capBg:'rgba(18,18,18,0.92)', capActBg:'#FDE047', capActTxt:'#111', srcCol:'#1E293B', dark:false },
  'esporte-placar':   { bg:'radial-gradient(circle at 50% 20%,#064E3B,#022C22 60%,#04110E)', paper:'#0B1F1A', ink:'#F8FAFC', accent:'#FACC15', badgeBg:'#16A34A', badgeText:'#FFF', capBg:'rgba(2,20,14,0.92)', capActBg:'#FACC15', capActTxt:'#052E16', srcCol:'#BBF7D0', dark:true },
  'plantao-urgente':  { bg:'radial-gradient(circle at 50% 25%,#450A0A,#120406 65%,#090203)', paper:'#1C090C', ink:'#FFF', accent:'#EF4444', badgeBg:'#DC2626', badgeText:'#FFF', capBg:'rgba(20,4,6,0.94)', capActBg:'#EF4444', capActTxt:'#FFF', srcCol:'#FECACA', dark:true },
  'linha-tempo':      { bg:'linear-gradient(160deg,#0F172A,#1E293B)', paper:'#1E293B', ink:'#F8FAFC', accent:'#38BDF8', badgeBg:'#0284C7', badgeText:'#FFF', capBg:'rgba(15,23,42,0.92)', capActBg:'#38BDF8', capActTxt:'#0B1120', srcCol:'#BAE6FD', dark:true },
  'comparativo-duplo':{ bg:'#111827', paper:'#1F2937', ink:'#F9FAFB', accent:'#F59E0B', badgeBg:'#F59E0B', badgeText:'#111827', capBg:'rgba(10,14,22,0.92)', capActBg:'#F59E0B', capActTxt:'#111', srcCol:'#E5E7EB', dark:true },
  'entrevista-aspas': { bg:'radial-gradient(circle at 50% 30%,#7C2D12,#271009)', paper:'#FFF7ED', ink:'#FFF7ED', accent:'#FB923C', badgeBg:'#EA580C', badgeText:'#FFF', capBg:'rgba(24,10,6,0.92)', capActBg:'#FB923C', capActTxt:'#271009', srcCol:'#FED7AA', dark:true },
  'mapa-cidade':      { bg:'radial-gradient(circle at 50% 40%,#172554,#091128)', paper:'#0F1C3F', ink:'#F8FAFC', accent:'#EF4444', badgeBg:'#EF4444', badgeText:'#FFF', capBg:'rgba(9,17,40,0.92)', capActBg:'#38BDF8', capActTxt:'#091128', srcCol:'#BFDBFE', dark:true },
  'policial-alerta':  { bg:'linear-gradient(135deg,#0B1120 0%,#1E1B4B 48%,#2A0A12 100%)', paper:'#111827', ink:'#F8FAFC', accent:'#3B82F6', badgeBg:'#DC2626', badgeText:'#FFF', capBg:'rgba(8,10,18,0.94)', capActBg:'#EF4444', capActTxt:'#FFF', srcCol:'#93C5FD', dark:true },
  'mini-doc':         { bg:'#EAE4D7', paper:'#FBF8F1', ink:'#1C1917', accent:'#B45309', badgeBg:'#1C1917', badgeText:'#FBF8F1', capBg:'rgba(28,25,23,0.92)', capActBg:'#D97706', capActTxt:'#FFF', srcCol:'#44403C', dark:false },

  // 18 CRIADOR
  'apresentador-2d':  { bg:'radial-gradient(circle at 30% 25%,#1E3A5F,#0B1120)', paper:'#1E293B', ink:'#F8FAFC', accent:'#38BDF8', badgeBg:'#0284C7', badgeText:'#FFF', capBg:'rgba(15,23,42,0.92)', capActBg:'#38BDF8', capActTxt:'#0B1120', srcCol:'#94A3B8', dark:true },
  'dialogo-dupla':    { bg:'radial-gradient(circle at 50% 30%,#312E81,#0F172A)', paper:'#1E1B4B', ink:'#F8FAFC', accent:'#A855F7', badgeBg:'#7C3AED', badgeText:'#FFF', capBg:'rgba(15,12,36,0.92)', capActBg:'#A855F7', capActTxt:'#FFF', srcCol:'#DDD6FE', dark:true },
  'historinha':       { bg:'radial-gradient(circle at 50% 35%,#FEF3C7,#FDE68A 40%,#D97706 100%)', paper:'#FFFBEB', ink:'#292524', accent:'#B45309', badgeBg:'#78350F', badgeText:'#FEF3C7', capBg:'rgba(41,25,14,0.92)', capActBg:'#F59E0B', capActTxt:'#1C1917', srcCol:'#451A03', dark:false },
  'curiosidade-lupa': { bg:'radial-gradient(circle at 50% 35%,#FDE047,#EAB308)', paper:'#FFFDF5', ink:'#17130E', accent:'#E11D48', badgeBg:'#17130E', badgeText:'#FDE047', capBg:'rgba(23,19,14,0.92)', capActBg:'#FDE047', capActTxt:'#17130E', srcCol:'#17130E', dark:false },
  'quiz-palco':       { bg:'radial-gradient(ellipse at 50% 15%,#4C1D95,#1E1B4B 55%,#09071A)', paper:'#2E1065', ink:'#FAF5FF', accent:'#22C55E', badgeBg:'#7C3AED', badgeText:'#FFF', capBg:'rgba(12,8,30,0.94)', capActBg:'#22C55E', capActTxt:'#052E16', srcCol:'#DDD6FE', dark:true },
  'chat-conversa':    { bg:'linear-gradient(160deg,#0B141A,#111B21)', paper:'#202C33', ink:'#E9EDEF', accent:'#25D366', badgeBg:'#00A884', badgeText:'#FFF', capBg:'rgba(11,20,26,0.94)', capActBg:'#25D366', capActTxt:'#0B141A', srcCol:'#8696A0', dark:true },
  'antes-depois':     { bg:'#18181B', paper:'#27272A', ink:'#FAFAFA', accent:'#F97316', badgeBg:'#F97316', badgeText:'#FFF', capBg:'rgba(12,12,14,0.92)', capActBg:'#F97316', capActTxt:'#FFF', srcCol:'#D4D4D8', dark:true },
  'cinematico-escuro':{ bg:'radial-gradient(circle at 50% 85%,#451A03,#090707 62%)', paper:'#171210', ink:'#FBF1E6', accent:'#F59E0B', badgeBg:'#B45309', badgeText:'#FFFBEB', capBg:'rgba(9,7,7,0.9)', capActBg:'#F59E0B', capActTxt:'#140C05', srcCol:'#D6C7B2', dark:true },
  'comercial-vitrine':{ bg:'radial-gradient(ellipse at 50% 18%,#7F1D1D,#2A0A14 58%,#13040A)', paper:'#FFF7ED', ink:'#FFF7ED', accent:'#FBBF24', badgeBg:'#FBBF24', badgeText:'#2A0A14', capBg:'rgba(30,6,14,0.92)', capActBg:'#FBBF24', capActTxt:'#2A0A14', srcCol:'#FDE68A', dark:true },
  'lista-placar':     { bg:'#1B0F33', paper:'#29174B', ink:'#FFF6EC', accent:'#FF5B3A', badgeBg:'#FF5B3A', badgeText:'#FFF', capBg:'rgba(18,9,36,0.92)', capActBg:'#FFD23F', capActTxt:'#1B0F33', srcCol:'#E9D5FF', dark:true },
  'lousa-desenho':    { bg:'radial-gradient(circle at 50% 40%,#1B5248,#10332D)', paper:'#1B4D44', ink:'#F5F1E4', accent:'#FFD966', badgeBg:'#FFD966', badgeText:'#143D36', capBg:'rgba(10,34,30,0.92)', capActBg:'#FFD966', capActTxt:'#143D36', srcCol:'#D1FAE5', dark:true },
  'poster-manifesto': { bg:'#F3EAD6', paper:'#181818', ink:'#181818', accent:'#E11D48', badgeBg:'#181818', badgeText:'#F3EAD6', capBg:'rgba(20,20,20,0.92)', capActBg:'#E11D48', capActTxt:'#FFF', srcCol:'#181818', dark:false },
  'retro-vhs':        { bg:'radial-gradient(circle at 50% 35%,#1E1B4B,#090916)', paper:'#13132B', ink:'#E2E8F0', accent:'#22D3EE', badgeBg:'#EC4899', badgeText:'#FFF', capBg:'rgba(8,8,22,0.92)', capActBg:'#22D3EE', capActTxt:'#090916', srcCol:'#67E8F9', dark:true },
  'celular-app':      { bg:'linear-gradient(155deg,#DBEAFE,#FCE7F3)', paper:'#FFFFFF', ink:'#0F172A', accent:'#2563EB', badgeBg:'#2563EB', badgeText:'#FFF', capBg:'rgba(15,23,42,0.92)', capActBg:'#38BDF8', capActTxt:'#0F172A', srcCol:'#334155', dark:false },
  'gibi-hq':          { bg:'#FEF08A', paper:'#FFFFFF', ink:'#111111', accent:'#EF4444', badgeBg:'#EF4444', badgeText:'#FFF', capBg:'rgba(17,17,17,0.94)', capActBg:'#FACC15', capActTxt:'#111', srcCol:'#111', dark:false },
  'cyberpunk-neon':   { bg:'radial-gradient(circle at 50% 30%,#2E1065,#090414 70%)', paper:'#110826', ink:'#F0FDFA', accent:'#06B6D4', badgeBg:'#EC4899', badgeText:'#FFF', capBg:'rgba(9,4,20,0.94)', capActBg:'#06B6D4', capActTxt:'#090414', srcCol:'#67E8F9', dark:true },
  'cardapio-food':    { bg:'radial-gradient(circle at 50% 25%,#9A3412,#431407)', paper:'#FFF7ED', ink:'#FFF7ED', accent:'#F97316', badgeBg:'#FACC15', badgeText:'#431407', capBg:'rgba(40,12,4,0.92)', capActBg:'#FACC15', capActTxt:'#431407', srcCol:'#FED7AA', dark:true },
  'terminal-code':    { bg:'#0D1117', paper:'#161B22', ink:'#E6EDF3', accent:'#3FB950', badgeBg:'#238636', badgeText:'#FFF', capBg:'rgba(13,17,23,0.95)', capActBg:'#3FB950', capActTxt:'#0D1117', srcCol:'#7EE787', dark:true }
};

const T = THEMES[CFG.template] || THEMES['jornal-anotado'];
function clamp(v, a = 0, b = 1) { return Math.max(a, Math.min(b, v)); }
function ease(x) { return 1 - Math.pow(1 - clamp(x), 3); }
function easeBack(x) { const c1 = 1.70158, c3 = c1 + 1, t = clamp(x); return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2); }
function esc(s) { return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }

const CAP_CHUNKS = [];
(function() {
  const words = CFG.words || [];
  let i = 0;
  while (i < words.length) {
    const g = []; let ch = 0;
    while (i < words.length && g.length < (HORIZ ? 6 : 4) && (ch + words[i].text.length <= (HORIZ ? 40 : 24) || !g.length)) {
      g.push(words[i]); ch += words[i].text.length + 1; i++;
    }
    CAP_CHUNKS.push({ start: g[0].start, end: g[g.length - 1].end, words: g });
  }
})();

function renderCaptions(t) {
  const box = document.getElementById('captionBox');
  if (!CAP_CHUNKS.length) { box.style.display = 'none'; return; }
  let active = CAP_CHUNKS.find(c => t >= c.start - 0.08 && t <= c.end + 0.25);
  if (!active && t < CAP_CHUNKS[0].start) active = CAP_CHUNKS[0];
  if (!active) { box.style.display = 'none'; return; }
  box.style.display = 'inline-flex';
  box.style.background = T.capBg;
  box.innerHTML = active.words.map((w) => {
    const now = t >= w.start - 0.05 && t <= w.end + 0.08;
    return \`<span class="cap-word" style="\${now ? \`background:\${T.capActBg};color:\${T.capActTxt};transform:scale(1.06)\` : 'color:#fff;opacity:0.88'}">\${esc(w.text)}</span>\`;
  }).join('');
}

function getSceneAt(t) {
  const cs = CFG.cenas || [];
  for (let i = 0; i < cs.length; i++) if (t >= cs[i].start && t < cs[i].end) return cs[i];
  return cs[cs.length - 1];
}

function renderAvatarBox(t, avatarUri, rightPx, bottomPx, sizePx) {
  const pulse = 1 + Math.abs(Math.sin(t * 11)) * 0.04;
  const bar1 = 8 + Math.abs(Math.sin(t * 14)) * 22;
  const bar2 = 8 + Math.abs(Math.sin(t * 19 + 1)) * 26;
  const bar3 = 8 + Math.abs(Math.sin(t * 16 + 2)) * 20;
  if (avatarUri) {
    return \`
      <div style="position:absolute;right:\${rightPx}px;bottom:\${bottomPx}px;width:\${sizePx}px;height:\${sizePx}px;border-radius:50%;
        border:5px solid \${T.accent};overflow:hidden;box-shadow:0 16px 36px rgba(0,0,0,0.55);z-index:68;background:#0f172a;
        transform:scale(\${pulse.toFixed(3)})">
        <img src="\${avatarUri}" style="width:100%;height:100%;object-fit:cover;object-position:center 20%" />
      </div>
      <div style="position:absolute;right:\${rightPx + sizePx/2 - 28}px;bottom:\${bottomPx - 12}px;z-index:69;
        background:\${T.accent};padding:4px 10px;border-radius:999px;display:flex;align-items:flex-end;gap:4px;height:28px;box-shadow:0 6px 14px rgba(0,0,0,0.4)">
        <span style="width:4px;height:\${(bar1*0.65).toFixed(0)}px;background:#fff;border-radius:3px"></span>
        <span style="width:4px;height:\${(bar2*0.65).toFixed(0)}px;background:#fff;border-radius:3px"></span>
        <span style="width:4px;height:\${(bar3*0.65).toFixed(0)}px;background:#fff;border-radius:3px"></span>
      </div>
    \`;
  }
  return '';
}

window.__renderAt = function(t) {
  const dur = CFG.duration || 20;
  document.getElementById('progressFill').style.width = (clamp(t / dur) * 100).toFixed(2) + '%';
  document.getElementById('progressFill').style.background = T.accent;

  const cena = getSceneAt(t);
  const localT = Math.max(0, t - cena.start);
  const sceneDur = Math.max(1, cena.end - cena.start);
  const localP = clamp(localT / sceneDur);
  const enterP = ease(localT / 0.45);
  const popP = easeBack(localT / 0.50);

  const brandPill = document.getElementById('brandPill');
  brandPill.style.background = T.badgeBg;
  brandPill.style.color = T.badgeText;
  document.getElementById('brandText').textContent = cena.rotulo || CFG.editoria || 'DESTAQUE';

  const counter = document.getElementById('sceneCounter');
  counter.textContent = String(cena.idx + 1).padStart(2, '0') + ' / ' + String(cena.total).padStart(2, '0');
  counter.style.background = T.dark ? 'rgba(255,255,255,0.14)' : 'rgba(24,24,24,0.10)';
  counter.style.color = T.dark ? '#F8FAFC' : '#181818';

  // Clean single-signature footer (NO duplicate Central Goiano!)
  const sourceBar = document.getElementById('sourceBar');
  sourceBar.style.color = T.srcCol;
  document.getElementById('sourceLeft').textContent = CFG.palavraDirect ? ('COMENTE: ' + CFG.palavraDirect.toUpperCase()) : '';
  document.getElementById('sourceRight').textContent = CFG.perfilHandle || '@CENTRALGOIANO';

  const bg = document.getElementById('bgLayer');
  const hero = document.getElementById('heroLayer');
  const svg = document.getElementById('svgLayer');
  const txt = document.getElementById('textLayer');
  hero.innerHTML = ''; svg.innerHTML = ''; txt.innerHTML = '';

  const imgs = CFG.imageDataUris || [];
  const imgUri = imgs.length ? imgs[cena.idx % imgs.length] : (CFG.imageDataUri || '');
  const img2Uri = imgs.length > 1 ? imgs[(cena.idx + 1) % imgs.length] : imgUri;
  const avatarUri = CFG.avatarDataUri || '';
  const tpl = CFG.template;

  // Background
  bg.style.background = T.bg;
  bg.innerHTML = '';
  if (tpl === 'caderno') {
    bg.innerHTML = \`<div style="position:absolute;inset:-40px;transform:translateY(\${(-localT*12).toFixed(1)}px);background-image:repeating-linear-gradient(to bottom,transparent 0,transparent 46px,rgba(59,130,246,0.22) 46px,rgba(59,130,246,0.22) 48px)"></div><div style="position:absolute;top:0;bottom:0;left:72px;width:3px;background:rgba(220,38,38,0.42)"></div>\`;
  } else if (tpl === 'retro-vhs' || tpl === 'cyberpunk-neon') {
    bg.innerHTML = \`<div style="position:absolute;inset:0;background-image:repeating-linear-gradient(to bottom,rgba(255,255,255,0.04) 0,rgba(255,255,255,0.04) 2px,transparent 2px,transparent 6px)"></div>\`;
  } else if (tpl === 'gibi-hq') {
    bg.innerHTML = \`<div style="position:absolute;inset:0;background-image:radial-gradient(rgba(239,68,68,0.18) 2px,transparent 0);background-size:16px 16px"></div>\`;
  } else if (tpl === 'poster-manifesto' && cena.idx % 2 === 1) {
    bg.style.background = '#E11D48';
  } else if (tpl === 'cinematico-escuro') {
    bg.innerHTML = \`<div style="position:absolute;top:0;left:0;right:0;height:\${HORIZ?48:76}px;background:#000;z-index:4"></div><div style="position:absolute;bottom:0;left:0;right:0;height:\${HORIZ?48:76}px;background:#000;z-index:4"></div>\`;
  } else if (tpl === 'lousa-desenho') {
    bg.innerHTML = \`<div style="position:absolute;inset:16px;border:10px solid #6B4423;border-radius:10px;opacity:0.75"></div>\`;
  }

  // ===================== HORIZONTAL 16:9 YOUTUBE BROADCAST MODE =====================
  if (HORIZ) {
    const zoom = 1.02 + localP * 0.12;
    const leftW = imgUri ? 640 : 0;
    if (imgUri) {
      hero.innerHTML = \`
        <div style="position:absolute;left:42px;top:92px;width:620px;height:460px;border-radius:14px;overflow:hidden;
          border:4px solid \${T.accent};box-shadow:0 20px 44px rgba(0,0,0,0.45);opacity:\${enterP}">
          <img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover;transform:scale(\${zoom.toFixed(3)})" />
        </div>\`;
    }
    const txLeft = imgUri ? 696 : 80;
    const txRight = 44;
    txt.innerHTML = \`
      <div style="position:absolute;left:\${txLeft}px;right:\${txRight}px;top:\${106 + (1-enterP)*28}px;
        background:\${T.paper};color:\${T.ink};padding:28px 30px;border-radius:16px;border-left:8px solid \${T.accent};
        box-shadow:0 18px 40px rgba(0,0,0,0.35);opacity:\${enterP}">
        \${cena.palavraChave ? \`<div style="display:inline-block;background:\${T.accent};color:\${T.capActTxt};font-family:'Anton',sans-serif;font-size:32px;padding:4px 16px;border-radius:6px;margin-bottom:14px">\${esc(cena.palavraChave)}</div>\` : ''}
        \${cena.numero ? \`<div style="font-family:'Anton',sans-serif;font-size:66px;line-height:0.95;color:\${T.accent};margin-bottom:8px">\${esc(cena.numero)}</div>\` : ''}
        <div style="font-family:'Playfair Display',serif;font-weight:900;font-size:34px;line-height:1.16">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:12px;font-size:21px;font-weight:600;opacity:0.86;line-height:1.3">\${esc(cena.apoio)}</div>\` : ''}
      </div>
      \${(tpl === 'apresentador-cgn' || tpl === 'apresentador-2d' || tpl === 'dialogo-dupla') ? renderAvatarBox(t, avatarUri, 36, 90, 155) : ''}
    \`;
    renderCaptions(t);
    return;
  }

  // ===================== VERTICAL 9:16 REELS / SHORTS MODE =====================
  const zoom = 1.02 + ease(localT / 0.4) * 0.08 + ease((localT - sceneDur * 0.48) / 0.35) * 0.10 + localP * 0.04;

  // 1) AVATAR TEMPLATES (Âncora TV CGN & Apresentador 2D)
  if (tpl === 'apresentador-cgn' || tpl === 'apresentador-2d') {
    hero.innerHTML = \`
      <div style="position:absolute;left:36px;right:36px;top:\${128 + (1-enterP)*34}px;background:\${T.paper};border:3px solid \${T.accent};
        border-radius:20px;padding:22px;box-shadow:0 22px 48px rgba(0,0,0,0.48);opacity:\${enterP}">
        \${imgUri ? \`<div style="height:355px;border-radius:12px;overflow:hidden;margin-bottom:16px"><img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover;transform:scale(\${zoom.toFixed(3)})" /></div>\` : ''}
        <div style="display:inline-block;background:\${T.accent};color:\${T.capActTxt};font-family:'Anton',sans-serif;font-size:34px;padding:4px 16px;border-radius:6px;margin-bottom:10px">\${esc(cena.palavraChave || cena.rotulo)}</div>
        <div style="font-weight:900;font-size:34px;line-height:1.16;color:\${T.ink}">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:10px;font-size:22px;font-weight:600;color:#CBD5E1;line-height:1.3">\${esc(cena.apoio)}</div>\` : ''}
      </div>
      \${renderAvatarBox(t, avatarUri, 26, 224, 196)}
    \`;
  }
  // 2) DIÁLOGO / 2 PESSOAS FALANDO (PODCAST / DEBATE)
  else if (tpl === 'dialogo-dupla') {
    const vezA = cena.idx % 2 === 0;
    const pA = vezA ? (1 + Math.abs(Math.sin(t * 11)) * 0.05) : 0.92;
    const pB = !vezA ? (1 + Math.abs(Math.sin(t * 11)) * 0.05) : 0.92;
    txt.innerHTML = \`
      <div style="position:absolute;left:38px;right:38px;top:138px;display:flex;justify-content:space-around;align-items:center;gap:20px">
        <div style="text-align:center;transform:scale(\${pA.toFixed(3)});opacity:\${vezA ? 1 : 0.55}">
          <div style="width:210px;height:210px;border-radius:50%;border:6px solid \${vezA ? '#A855F7' : '#475569'};overflow:hidden;background:#1e293b;box-shadow:0 16px 34px rgba(0,0,0,0.45)">
            \${avatarUri ? \`<img src="\${avatarUri}" style="width:100%;height:100%;object-fit:cover;object-position:center 20%" />\` : '<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;font-size:80px">🎙️</div>'}
          </div>
          <div style="margin-top:10px;font-weight:900;font-size:20px;color:#fff">\${vezA ? '🔊 FALANDO' : 'OUVINDO'}</div>
        </div>
        <div style="text-align:center;transform:scale(\${pB.toFixed(3)});opacity:\${!vezA ? 1 : 0.55}">
          <div style="width:210px;height:210px;border-radius:50%;border:6px solid \${!vezA ? '#38BDF8' : '#475569'};overflow:hidden;background:linear-gradient(135deg,#0284C7,#7C3AED);display:flex;align-items:center;justify-content:center;font-size:84px;box-shadow:0 16px 34px rgba(0,0,0,0.45)">🗣️</div>
          <div style="margin-top:10px;font-weight:900;font-size:20px;color:#fff">\${!vezA ? '🔊 RESPONDENDO' : 'CONVIDADO'}</div>
        </div>
      </div>
      <div style="position:absolute;left:38px;right:38px;top:\${430 + (1-enterP)*30}px;background:#1E1B4B;border:3px solid \${vezA ? '#A855F7' : '#38BDF8'};
        border-radius:22px;padding:28px;color:#fff;box-shadow:0 20px 44px rgba(0,0,0,0.45);opacity:\${enterP}">
        <div style="display:inline-block;background:\${vezA ? '#A855F7' : '#38BDF8'};color:#fff;padding:5px 16px;border-radius:8px;font-weight:900;font-size:20px;margin-bottom:14px">
          \${esc(cena.palavraChave || (vezA ? 'PERGUNTA' : 'RESPOSTA'))}
        </div>
        <div style="font-weight:900;font-size:36px;line-height:1.18">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:12px;font-size:23px;color:#DDD6FE;line-height:1.3">\${esc(cena.apoio)}</div>\` : ''}
      </div>
    \`;
  }
  // 3) RECORTE DE JORNAL (FOLHA CORTADA + MÚLTIPLAS FOTOS)
  else if (tpl === 'recorte-jornal') {
    const hiP = ease((localT - 0.3) / 0.55);
    hero.innerHTML = \`
      <div class="torn-paper" style="position:absolute;left:30px;right:30px;top:\${120 + (1-enterP)*35}px;background:#FAF6EC;padding:26px 24px 30px;
        box-shadow:0 22px 48px rgba(0,0,0,0.34);opacity:\${enterP};transform:rotate(\${cena.idx%2===0 ? -0.9 : 0.9}deg)">
        <div style="border-bottom:4px double #181818;padding-bottom:8px;margin-bottom:16px;display:flex;justify-content:space-between;font-family:'Playfair Display',serif;font-weight:900;font-size:20px;color:#181818">
          <span>EDIÇÃO ESPECIAL</span><span>\${esc(cena.rotulo)}</span>
        </div>
        \${imgUri ? \`<div style="height:365px;overflow:hidden;border:2px solid #181818;margin-bottom:16px"><img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover;filter:contrast(1.1) sepia(0.14);transform:scale(\${zoom.toFixed(3)})" /></div>\` : ''}
        <div style="position:relative;display:inline-block;margin-bottom:10px">
          <div style="position:absolute;inset:4px -6px 0 -6px;background:#FDE047;width:\${(hiP*105).toFixed(1)}%;z-index:0"></div>
          <span style="position:relative;z-index:1;font-family:'Anton',sans-serif;font-size:40px;color:#111">\${esc(cena.palavraChave || 'MANCHETE')}</span>
        </div>
        <div style="font-family:'Playfair Display',serif;font-weight:900;font-size:35px;line-height:1.14;color:#111">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:10px;font-size:21px;font-weight:600;color:#334155;line-height:1.3">\${esc(cena.apoio)}</div>\` : ''}
      </div>
    \`;
  }
  // 4) ESPORTE / PLACAR CRAC
  else if (tpl === 'esporte-placar') {
    hero.innerHTML = imgUri ? \`
      <div style="position:absolute;left:32px;right:32px;top:126px;height:440px;border-radius:16px;overflow:hidden;border:4px solid #FACC15;box-shadow:0 20px 44px rgba(0,0,0,0.5);opacity:\${enterP}">
        <img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover;transform:scale(\${zoom.toFixed(3)})" />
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
  // 5) PLANTÃO URGENTE / BREAKING NEWS
  else if (tpl === 'plantao-urgente') {
    const pulse = 0.65 + Math.abs(Math.sin(t * 7)) * 0.35;
    hero.innerHTML = imgUri ? \`
      <div style="position:absolute;left:0;right:0;top:114px;height:520px;overflow:hidden;opacity:\${enterP}">
        <img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover;transform:scale(\${zoom.toFixed(3)})" />
        <div style="position:absolute;inset:0;background:linear-gradient(to top,#120406 0%,transparent 55%)"></div>
      </div>\` : '';
    txt.innerHTML = \`
      <div style="position:absolute;left:36px;right:36px;top:565px;background:#DC2626;color:#FFF;padding:10px 20px;border-radius:8px 8px 0 0;
        font-family:'Anton',sans-serif;font-size:32px;letter-spacing:0.06em;display:flex;align-items:center;gap:12px;opacity:\${pulse.toFixed(2)}">
        <span>🚨 PLANTÃO URGENTE</span>
      </div>
      <div style="position:absolute;left:36px;right:36px;top:625px;background:#1C090C;border:3px solid #DC2626;border-top:none;
        padding:24px;border-radius:0 0 14px 14px;color:#FFF;opacity:\${enterP}">
        <div style="font-weight:900;font-size:36px;line-height:1.14">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:10px;font-size:22px;color:#FECACA;font-weight:600">\${esc(cena.apoio)}</div>\` : ''}
      </div>
    \`;
  }
  // 6) CHAT / CONVERSA DE WHATSAPP
  else if (tpl === 'chat-conversa') {
    const b1 = ease((localT - 0.1) / 0.35);
    const b2 = ease((localT - 0.7) / 0.35);
    txt.innerHTML = \`
      <div style="position:absolute;left:36px;right:36px;top:138px;display:flex;flex-direction:column;gap:22px">
        <div style="align-self:flex-start;max-width:85%;background:#202C33;color:#E9EDEF;padding:22px 24px;border-radius:0 22px 22px 22px;
          font-size:28px;font-weight:700;line-height:1.25;opacity:\${b1};transform:translateY(\${((1-b1)*24).toFixed(1)}px);box-shadow:0 10px 24px rgba(0,0,0,0.3)">
          <div style="font-size:15px;color:#25D366;font-weight:900;margin-bottom:6px">\${esc(cena.rotulo)}</div>
          \${esc(cena.titulo)}
        </div>
        <div style="align-self:flex-end;max-width:85%;background:#005C4B;color:#FFF;padding:22px 24px;border-radius:22px 0 22px 22px;
          font-size:27px;font-weight:700;line-height:1.25;opacity:\${b2};transform:translateY(\${((1-b2)*24).toFixed(1)}px);box-shadow:0 10px 24px rgba(0,0,0,0.3)">
          <div style="font-size:15px;color:#86EFAC;font-weight:900;margin-bottom:6px">\${esc(cena.palavraChave || 'RESPOSTA')}</div>
          \${esc(cena.apoio || 'Olha esse detalhe importante!')}
        </div>
        \${imgUri ? \`<div style="height:310px;border-radius:18px;overflow:hidden;border:3px solid #00A884;opacity:\${b2}"><img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover" /></div>\` : ''}
      </div>
    \`;
  }
  // 7) QUIZ / PALCO HOLOFOTES
  else if (tpl === 'quiz-palco') {
    const rev = localP > 0.55;
    txt.innerHTML = \`
      <div style="position:absolute;left:38px;right:38px;top:145px;background:#2E1065;border:3px solid #A855F7;border-radius:22px;padding:28px;text-align:center;color:#FFF;opacity:\${enterP}">
        <div style="font-family:'Anton',sans-serif;font-size:32px;color:#FDE047;margin-bottom:10px">🎯 \${esc(cena.palavraChave || 'DESAFIO QUIZ')}</div>
        <div style="font-weight:900;font-size:36px;line-height:1.16">\${esc(cena.titulo)}</div>
      </div>
      <div style="position:absolute;left:38px;right:38px;top:475px;display:flex;flex-direction:column;gap:16px">
        <div style="background:\${rev ? '#16A34A' : '#1E1B4B'};border:3px solid \${rev ? '#86EFAC' : '#6366F1'};color:#FFF;padding:22px 24px;border-radius:16px;font-size:26px;font-weight:800">
          A) \${esc(cena.apoio || 'A resposta certa está aqui!')} \${rev ? ' ✓' : ''}
        </div>
        <div style="background:#1E1B4B;border:2px solid #4338CA;color:#CBD5E1;padding:20px 24px;border-radius:16px;font-size:24px;font-weight:700;opacity:\${rev ? 0.45 : 0.95}">
          B) Mito comum que quase todos acreditam
        </div>
      </div>
    \`;
  }
  // 8) COMPARATIVO DUPLO / ANTES & DEPOIS
  else if (tpl === 'comparativo-duplo' || tpl === 'antes-depois') {
    const sw = ease((localT - 0.32) / 0.52);
    txt.innerHTML = \`
      <div style="position:absolute;left:36px;right:36px;top:132px;height:365px;background:#1F2937;border-radius:20px;overflow:hidden;border:2px solid #374151;opacity:\${enterP};display:flex;flex-direction:column;justify-content:center;padding:24px">
        \${imgUri && tpl === 'comparativo-duplo' ? \`<img src="\${imgUri}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:0.42" />\` : ''}
        <div style="position:relative;z-index:2">
          <span style="background:#52525B;color:#fff;padding:5px 14px;border-radius:6px;font-weight:900;font-size:18px">\${tpl==='antes-depois' ? '✕ ANTES' : 'LADO A'}</span>
          <div style="margin-top:12px;font-weight:800;font-size:32px;line-height:1.18;color:#E5E7EB;\${tpl==='antes-depois'?'text-decoration:line-through;opacity:0.75':''}">\${esc(cena.apoio || cena.titulo)}</div>
        </div>
      </div>
      <div style="position:absolute;left:36px;right:36px;top:522px;height:405px;background:linear-gradient(135deg,#EA580C,#F97316);border-radius:20px;overflow:hidden;padding:26px;transform:translateX(\${((1-sw)*-680).toFixed(1)}px);display:flex;flex-direction:column;justify-content:center">
        \${img2Uri && tpl === 'comparativo-duplo' ? \`<img src="\${img2Uri}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:0.32" />\` : ''}
        <div style="position:relative;z-index:2">
          <span style="background:#18181B;color:#FDBA74;padding:5px 14px;border-radius:6px;font-weight:900;font-size:18px">\${tpl==='antes-depois' ? '✓ DEPOIS' : 'LADO B'}</span>
          <div style="margin-top:10px;font-family:'Anton',sans-serif;font-size:48px;line-height:1.05;color:#FFF">\${esc(cena.palavraChave || 'A VIRADA')}</div>
          <div style="margin-top:10px;font-weight:800;font-size:28px;color:#FFF7ED;line-height:1.2">\${esc(cena.titulo)}</div>
        </div>
      </div>
    \`;
  }
  // 9) DOSSIÊ INVESTIGATIVO
  else if (tpl === 'dossie') {
    const tilt = cena.idx % 2 === 0 ? -1.8 : 1.8;
    const threadP = ease((localT - 0.25) / 0.5);
    const stampP = cena.carimbo ? easeBack((localT - 0.42) / 0.24) : 0;
    hero.innerHTML = \`
      <div style="position:absolute;left:46px;right:46px;top:\${132 + (1-enterP)*40}px;transform:rotate(\${tilt}deg);opacity:\${enterP}">
        <div class="tape" style="top:-14px;left:44px;transform:rotate(-8deg)"></div>
        <div style="background:#FFFDF8;padding:14px 14px 36px;box-shadow:0 20px 44px rgba(0,0,0,0.26);border:1px solid rgba(0,0,0,0.12)">
          <div style="height:400px;overflow:hidden;background:#1c1917">\${imgUri ? \`<img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover;transform:scale(\${zoom.toFixed(3)})" />\` : ''}</div>
          <div style="margin-top:10px;display:flex;justify-content:space-between;font-family:'Courier Prime',monospace;font-size:16px;color:#44403c;font-weight:700"><span>PROVA \${cena.idx+1} DE \${cena.total}</span><span>\${esc(CFG.perfilHandle || '@CENTRALGOIANO')}</span></div>
        </div>
      </div>\`;
    svg.innerHTML = \`<svg width="\${W}" height="\${H}" viewBox="0 0 \${W} \${H}"><circle cx="92" cy="146" r="10" fill="#B91C1C" stroke="#FFF" stroke-width="3"/><circle cx="628" cy="632" r="10" fill="#B91C1C" stroke="#FFF" stroke-width="3"/><path d="M 92 146 C 240 280,480 460,628 632" fill="none" stroke="#B91C1C" stroke-width="4" stroke-dasharray="850" stroke-dashoffset="\${(850*(1-threadP)).toFixed(1)}"/></svg>\`;
    txt.innerHTML = \`
      <div style="position:absolute;left:40px;right:40px;top:\${622+(1-enterP)*44}px;background:#FAF5E8;border:2px solid #1C1917;border-top:8px solid #B91C1C;padding:24px;opacity:\${enterP}">
        <div style="font-family:'Anton',sans-serif;font-size:40px;color:#181818">\${esc(cena.palavraChave || cena.titulo)}</div>
        <div style="margin-top:8px;font-weight:800;font-size:25px;color:#292524">\${esc(cena.titulo)}</div>
        \${cena.apoio ? \`<div style="margin-top:8px;font-family:'Courier Prime',monospace;font-size:20px;color:#B91C1C;font-weight:700">▸ \${esc(cena.apoio)}</div>\` : ''}
      </div>
      \${cena.carimbo && localT >= 0.40 ? \`<div style="position:absolute;right:52px;top:510px;border:7px solid #B91C1C;color:#B91C1C;padding:8px 18px;border-radius:8px;font-family:'Anton',sans-serif;font-size:38px;background:rgba(250,245,232,0.94);transform:rotate(-11deg) scale(\${(1.45-0.45*clamp(stampP,0,1.1)).toFixed(3)});opacity:\${clamp(stampP)}">\${esc(cena.carimbo)}</div>\` : ''}\`;
  }
  // 10) UNIVERSAL PREMIUM LAYOUT FOR ALL OTHER 24 STYLES (Anotado, Arquivo Escuro, Em Números, Caderno, Editorial, Linha do Tempo, Entrevista, Mapa, Policial, Mini-Doc, Historinha, Curiosidade Lupa, Cinemático, Vitrine, Lista Placar, Lousa, Pôster, Retrô VHS, Celular App, Gibi HQ, Cyberpunk, Cardápio, Terminal)
  else {
    const isPoster = tpl === 'poster-manifesto';
    const isPlacar = tpl === 'lista-placar';
    const isPhone = tpl === 'celular-app';
    const isQuote = tpl === 'entrevista-aspas';
    const isTerm = tpl === 'terminal-code';
    const inv = isPoster && cena.idx % 2 === 1;
    const fg = inv ? '#F3EAD6' : T.ink;

    if (imgUri && !isPoster) {
      const boxH = isPhone ? 460 : (tpl === 'em-numeros' ? 310 : 460);
      const boxLeft = isPhone ? 150 : 38;
      const boxRight = isPhone ? 150 : 38;
      const boxRad = isPhone ? 36 : 12;
      hero.innerHTML = \`
        <div style="position:absolute;left:\${boxLeft}px;right:\${boxRight}px;top:\${126 + (1-enterP)*34}px;height:\${boxH}px;border-radius:\${boxRad}px;overflow:hidden;
          border:\${isPhone ? '10px solid #0F172A' : ('5px solid ' + T.accent)};box-shadow:0 22px 48px rgba(0,0,0,0.42);opacity:\${enterP}">
          <img src="\${imgUri}" style="width:100%;height:100%;object-fit:cover;transform:scale(\${zoom.toFixed(3)})" />
        </div>\`;
    }

    if (tpl === 'jornal-anotado' || tpl === 'arquivo-escuro' || tpl === 'curiosidade-lupa' || tpl === 'mapa-cidade') {
      const dp = ease((localT - 0.3) / 0.55);
      svg.innerHTML = \`<svg width="\${W}" height="\${H}" viewBox="0 0 \${W} \${H}">
        <ellipse cx="360" cy="340" rx="145" ry="90" fill="none" stroke="\${T.accent}" stroke-width="6" stroke-dasharray="680" stroke-dashoffset="\${(680*(1-dp)).toFixed(1)}" />
        \${tpl === 'mapa-cidade' ? \`<circle cx="360" cy="340" r="\${(18 + Math.sin(t*8)*6).toFixed(1)}" fill="\${T.accent}" opacity="0.85"/>\` : ''}
      </svg>\`;
    }

    const cardTop = (imgUri && !isPoster) ? (tpl === 'em-numeros' ? 462 : 616) : 260;
    const numBig = (isPlacar ? String(cena.idx + 1).padStart(2, '0') : (cena.numero || (tpl === 'comercial-vitrine' || tpl === 'cardapio-food' ? CFG.preco : '')));
    const barsHtml = (tpl === 'em-numeros' && cena.barras && cena.barras.length)
      ? \`<div style="margin-top:16px;display:flex;flex-direction:column;gap:10px">\${cena.barras.map((b,bi) => {
          const bp = ease((localT - (0.3 + bi*0.18))/0.55);
          return \`<div style="height:20px;background:rgba(148,163,184,0.28);border-radius:8px;overflow:hidden"><div style="height:100%;width:\${(clamp((Number(b.valor)||60)/100)*100*bp).toFixed(1)}%;background:\${bi===0?T.accent:'#1E293B'}"></div></div>\`;
        }).join('')}</div>\` : '';

    txt.innerHTML = \`
      <div class="\${(tpl==='jornal-anotado'||tpl==='arquivo-escuro') ? 'torn-paper' : ''}"
        style="position:absolute;left:36px;right:36px;top:\${cardTop + (1-enterP)*38}px;
        background:\${isPoster ? 'transparent' : T.paper};color:\${fg};padding:\${isPoster ? '12px 4px' : '26px 26px 30px'};
        border-radius:\${isPoster ? '0' : '16px'};border:\${isTerm ? '2px solid #3FB950' : (isPoster ? 'none' : ('3px solid ' + T.accent))};
        box-shadow:\${isPoster ? 'none' : '0 18px 40px rgba(0,0,0,0.30)'};opacity:\${enterP}">
        \${isQuote ? '<div style="font-family:\'Playfair Display\',serif;font-size:90px;line-height:0.5;color:#FB923C;margin-bottom:10px">“</div>' : ''}
        \${numBig ? \`<div style="font-family:'Anton',sans-serif;font-size:\${isPlacar ? 92 : 76}px;line-height:0.92;color:\${T.accent};margin-bottom:10px">\${esc(numBig)}</div>\` : ''}
        \${cena.palavraChave ? \`<div style="display:inline-block;background:\${inv ? '#181818' : T.accent};color:\${inv ? '#F3EAD6' : T.capActTxt};font-family:'Anton',sans-serif;font-size:36px;padding:4px 16px;border-radius:6px;margin-bottom:12px">\${isTerm ? '> ' : ''}\${esc(cena.palavraChave)}</div>\` : ''}
        <div style="font-family:\${isPoster ? "'Anton',sans-serif" : (tpl==='lousa-desenho' ? "'Caveat',cursive" : "'Playfair Display',serif")};font-weight:900;font-size:\${isPoster ? 56 : (tpl==='lousa-desenho' ? 46 : 36)}px;line-height:1.12;color:\${fg}">
          \${esc(cena.titulo)}
        </div>
        \${cena.apoio ? \`<div style="margin-top:12px;font-family:\${isTerm ? "'Courier Prime',monospace" : "'Inter',sans-serif"};font-weight:700;font-size:22px;line-height:1.3;opacity:0.86">\${esc(cena.apoio)}</div>\` : ''}
        \${barsHtml}
      </div>\`;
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
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'CGN-Motion-Cloud/2.0' },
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
    headers: { 'Content-Type': 'video/mp4', 'User-Agent': 'CGN-Motion-Cloud/2.0' },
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
  let browser = null;

  try {
    const isHoriz = payload.formato === 'youtube' || payload.formato === '16:9';
    const WIDTH = isHoriz ? 1280 : 720;
    const HEIGHT = isHoriz ? 720 : 1280;

    job.status = 'preparando';
    job.progresso = 12;
    await notificarWorkerStatus(workerUrl, jobId, { status: 'renderizando', progresso: 15, etapa: 'Preparando áudio, fotos e avatar...' });

    if (!payload.audioBase64) throw new Error('Áudio da narração não foi recebido pelo motor de vídeo.');
    fs.writeFileSync(audioPath, Buffer.from(payload.audioBase64, 'base64'));

    const audioDur = await medirDuracaoAudioSec(audioPath);
    const totalDuration = Math.min(58, Math.max(8, audioDur + 0.7));
    const totalFrames = Math.ceil(totalDuration * FPS);

    // Download primary + extra images (up to 4)
    const urlsImgs = [payload.imagemUrl, ...(Array.isArray(payload.imagensExtra) ? payload.imagensExtra : [])]
      .filter(u => u && typeof u === 'string' && /^https?:\/\//i.test(u.trim()))
      .slice(0, 4);
    const imageDataUris = [];
    for (const u of urlsImgs) {
      const uri = await baixarImagemDataUri(u);
      if (uri) imageDataUris.push(uri);
    }

    // Download TV CGN real presenter avatar when needed
    const precisaAvatar = ['apresentador-cgn', 'apresentador-2d', 'dialogo-dupla'].includes(payload.template);
    const avatarDataUri = precisaAvatar ? await baixarImagemDataUri(payload.avatarUrl || TV_CGN_AVATAR_URL) : '';

    const words = extrairPalavrasDeAlignment(payload.alignment, payload.roteiro, audioDur);
    const cenas = montarCenasComTempos(payload.cenas, totalDuration, payload);

    const html = construirHtmlRenderer({
      width: WIDTH,
      height: HEIGHT,
      template: payload.template || 'jornal-anotado',
      editoria: payload.editoria || 'DESTAQUE',
      preco: payload.preco || '',
      palavraDirect: payload.palavraDirect || '',
      perfilHandle: payload.perfilHandle || '@CENTRALGOIANO',
      duration: totalDuration,
      imageDataUri: imageDataUris[0] || '',
      imageDataUris,
      avatarDataUri,
      words,
      cenas
    });

    job.progresso = 25;
    await notificarWorkerStatus(workerUrl, jobId, { status: 'renderizando', progresso: 25, etapa: `Abrindo estúdio ${isHoriz ? '16:9 YouTube' : '9:16 Reels'} na nuvem...` });

    browser = await puppeteer.launch({
      args: [...chromium.args, '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--font-render-hinting=none'],
      defaultViewport: { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1 },
      executablePath: await chromium.executablePath(),
      headless: chromium.headless
    });

    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'networkidle0', timeout: 30000 }).catch(() => {});
    await page.evaluate(() => document.fonts ? document.fonts.ready : Promise.resolve()).catch(() => {});

    const ff = spawn(ffmpegPath, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'image2pipe', '-vcodec', 'mjpeg', '-framerate', String(FPS), '-i', '-',
      '-i', audioPath,
      '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-af', 'dynaudnorm=f=150:g=15',
      '-movflags', '+faststart', '-shortest',
      mp4Path
    ]);
    let ffErr = '';
    ff.stderr.on('data', (d) => { ffErr += d.toString(); });
    const ffDone = new Promise((resolve, reject) => {
      ff.on('close', (code) => code === 0 ? resolve() : reject(new Error(`FFmpeg falhou (${code}): ${ffErr.slice(0, 260)}`)));
      ff.on('error', reject);
    });

    let ultimoReport = 25;
    for (let f = 0; f < totalFrames; f++) {
      await page.evaluate((ts) => window.__renderAt(ts), f / FPS);
      const jpegBuf = await page.screenshot({ type: 'jpeg', quality: 86 });
      if (!ff.stdin.write(jpegBuf)) await new Promise((r) => ff.stdin.once('drain', r));
      const pct = 25 + Math.round((f / totalFrames) * 62);
      if (pct >= ultimoReport + 12) {
        ultimoReport = pct;
        job.progresso = pct;
        notificarWorkerStatus(workerUrl, jobId, { status: 'renderizando', progresso: pct, etapa: `Renderizando quadros (${f}/${totalFrames})...` }).catch(() => {});
      }
    }

    ff.stdin.end();
    await ffDone;
    await browser.close();
    browser = null;

    job.progresso = 92;
    await notificarWorkerStatus(workerUrl, jobId, { status: 'renderizando', progresso: 92, etapa: 'Salvando vídeo final na nuvem...' });

    const up = await subirMp4ParaWorker(workerUrl, jobId, mp4Path);
    if (!up || !up.sucesso || !up.videoUrl) throw new Error((up && up.error) || 'Não foi possível salvar o MP4 final no Cloudflare.');

    job.status = 'done';
    job.progresso = 100;
    job.videoUrl = up.videoUrl;
    job.mp4Path = mp4Path;
    try { fs.unlinkSync(audioPath); } catch (_) {}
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
    const job = { jobId, status: 'queued', progresso: 5, createdAt: Date.now(), payload: body, workerUrl };
    motionJobs.set(jobId, job);
    res.status(202).json({ sucesso: true, jobId, status: 'queued' });
    setImmediate(() => executarRenderMotion(job));
  });

  app.get('/status-cgn-motion/:jobId', (req, res) => {
    const job = motionJobs.get(String(req.params.jobId || ''));
    if (!job) return res.status(404).json({ sucesso: false, error: 'Job não encontrado no Render.' });
    res.json({ sucesso: true, jobId: job.jobId, status: job.status, progresso: job.progresso, videoUrl: job.videoUrl || '', error: job.error || '' });
  });
}

module.exports = { registrarRotasCgnMotion };
