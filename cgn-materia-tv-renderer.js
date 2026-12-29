const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ffmpegPath = require('ffmpeg-static');
const { gerarTrilhaJornalisticaWav } = require('./cgn-music-engine');
const fetch = (...args) => import('node-fetch').then(({ default: fetch }) => fetch(...args));

const materiaTvJobs = new Map();

function limparJobsMateriaTvAntigos() {
  const agora = Date.now();
  for (const [id, job] of materiaTvJobs.entries()) {
    if (agora - (job.createdAt || 0) > 60 * 60 * 1000) {
      if (job.mp4Path && fs.existsSync(job.mp4Path)) {
        try { fs.unlinkSync(job.mp4Path); } catch (_) {}
      }
      materiaTvJobs.delete(id);
    }
  }
}

function rodarFfmpeg(args, timeoutMs = 240000) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, args);
    let stderr = '';
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      try { proc.kill('SIGKILL'); } catch (_) {}
      reject(new Error('Tempo limite do FFmpeg excedido.'));
    }, timeoutMs);
    proc.stderr.on('data', (d) => {
      stderr += d.toString();
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (killed) return;
      if (code === 0) resolve(stderr);
      else reject(new Error(`FFmpeg erro (${code}): ${stderr.slice(-500)}`));
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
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
      resolve(25);
    });
    proc.on('error', () => resolve(25));
  });
}

async function baixarArquivo(url, destPath, maxBytes = 45 * 1024 * 1024) {
  if (!url || typeof url !== 'string') return false;
  const u = url.trim();
  if (u.startsWith('data:')) {
    const m = u.match(/^data:([^;]+);base64,(.+)$/);
    if (!m) return false;
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length < 300 || buf.length > maxBytes) return false;
    fs.writeFileSync(destPath, buf);
    return true;
  }
  if (!/^https?:\/\//i.test(u)) return false;
  try {
    const resp = await fetch(u, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
        'Accept': '*/*'
      },
      redirect: 'follow',
      timeout: 18000
    });
    if (!resp.ok) return false;
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length < 500 || buf.length > maxBytes) return false;
    fs.writeFileSync(destPath, buf);
    return true;
  } catch (_) {
    return false;
  }
}

// Gera efeito sonoro (SFX) de transição cristalino em WAV 44.1kHz estéreo (whoosh, swoosh, impact, chime)
function gerarSfxTransicaoWav(tipoSfx, outPath) {
  const sr = 44100;
  const dur = tipoSfx === 'chime' ? 0.85 : (tipoSfx === 'impact' ? 0.55 : 0.48);
  const totalSamples = Math.floor(sr * dur);
  const numChannels = 2;
  const bytesPerSample = 2;
  const dataSize = totalSamples * numChannels * bytesPerSample;
  const buf = Buffer.alloc(44 + dataSize);

  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * numChannels * bytesPerSample, 28);
  buf.writeUInt16LE(numChannels * bytesPerSample, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);

  let lpL = 0, lpR = 0;
  let bpL = 0, bpR = 0;
  let seed = 1337;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return ((seed - 1) / 2147483646) * 2 - 1;
  };

  for (let i = 0; i < totalSamples; i++) {
    const t = i / sr;
    const p = t / dur;
    let sL = 0, sR = 0;

    if (tipoSfx === 'chime') {
      // Brilho suave de premiação / homenagem
      const env = Math.pow(Math.sin(Math.min(1, p * 4) * Math.PI * 0.5), 1.5) * Math.exp(-t * 4.2);
      const tone = Math.sin(2 * Math.PI * 880 * t) * 0.45
        + Math.sin(2 * Math.PI * 1318.5 * t) * 0.35
        + Math.sin(2 * Math.PI * 1760 * t) * 0.25;
      const n = rand() * 0.08 * Math.sin(Math.PI * p);
      sL = (tone * env + n) * 0.6;
      sR = (tone * env * 0.95 + n * 1.1) * 0.6;
    } else if (tipoSfx === 'impact') {
      // Impacto jornalístico / policial + whoosh seco
      const subFreq = 115 * Math.exp(-t * 8.5) + 38;
      const sub = Math.sin(2 * Math.PI * subFreq * t) * Math.exp(-t * 6.5) * 0.72;
      const nEnv = Math.sin(Math.PI * Math.pow(p, 0.75)) * Math.exp(-t * 3.0);
      const alpha = 0.04 + 0.24 * Math.sin(Math.PI * p);
      lpL += alpha * (rand() - lpL);
      lpR += alpha * (rand() - lpR);
      sL = (sub + lpL * nEnv * 0.65) * 0.8;
      sR = (sub + lpR * nEnv * 0.65) * 0.8;
    } else {
      // Whoosh / Swoosh de TV (varredura de filtro estéreo esquerda -> direita)
      const env = Math.pow(Math.sin(Math.PI * p), 1.45);
      const cutoff = 0.025 + 0.34 * Math.sin(Math.PI * p);
      const n1 = rand();
      const n2 = rand();
      lpL += cutoff * (n1 - lpL);
      lpR += cutoff * (n2 - lpR);
      bpL += 0.14 * (lpL - bpL);
      bpR += 0.14 * (lpR - bpR);
      const airL = (lpL - bpL * 0.45) * env;
      const airR = (lpR - bpR * 0.45) * env;
      const panL = 1.0 - p * 0.45;
      const panR = 0.55 + p * 0.45;
      const body = Math.sin(2 * Math.PI * (90 + 180 * Math.sin(Math.PI * p)) * t) * env * 0.18;
      sL = (airL * panL * 0.95 + body) * 0.85;
      sR = (airR * panR * 0.95 + body) * 0.85;
    }

    const vL = Math.max(-1, Math.min(1, sL));
    const vR = Math.max(-1, Math.min(1, sR));
    const off = 44 + i * 4;
    buf.writeInt16LE(Math.round(vL * 32767), off);
    buf.writeInt16LE(Math.round(vR * 32767), off + 2);
  }

  fs.writeFileSync(outPath, buf);
  return outPath;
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

  const tokens = String(textoFallback || '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  if (!tokens.length) return [];
  const totalChars = tokens.reduce((acc, t) => acc + Math.max(2, t.length), 0);
  const words = [];
  let cursor = 0.12;
  const usable = Math.max(2, duracaoSec - 0.35);
  for (const tk of tokens) {
    const dur = (Math.max(2, tk.length) / totalChars) * usable;
    words.push({ text: tk, start: cursor, end: cursor + dur });
    cursor += dur;
  }
  return words;
}

function fmtAssTime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = Math.floor(s % 60);
  const cs = Math.floor((s - Math.floor(s)) * 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function escAss(txt) {
  return String(txt || '')
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}')
    .replace(/\r?\n/g, ' ');
}

function resolverEstiloLegenda(estiloLegenda, tipoMateria) {
  const e = String(estiloLegenda || 'auto').toLowerCase();
  if (e && e !== 'auto') return e;
  const t = String(tipoMateria || 'jornalistica').toLowerCase();
  if (t.includes('policial')) return 'policial_urgente';
  if (t.includes('tempo') || t.includes('clima')) return 'previsao_tempo';
  if (t.includes('homenagem') || t.includes('premiacao')) return 'homenagem_elegante';
  if (t.includes('dia')) return 'reels_viral';
  return 'telejornal_tv';
}

function hexParaAss(hex, fallback) {
  const m = String(hex || '').trim().match(/^#?([0-9a-f]{6})$/i);
  if (!m) return fallback;
  const h = m[1];
  const r = h.slice(0, 2).toUpperCase();
  const g = h.slice(2, 4).toUpperCase();
  const b = h.slice(4, 6).toUpperCase();
  return `&H00${b}${g}${r}`;
}

function gerarArquivoAss({
  outPath,
  width,
  height,
  words,
  estiloLegenda,
  legendaConfig,
  tipoMateria,
  editoria,
  titulo,
  perfilHandle,
  duracaoSec
}) {
  const estilo = resolverEstiloLegenda(estiloLegenda, tipoMateria);
  const cfgCustom = (legendaConfig && typeof legendaConfig === 'object') ? legendaConfig : {};
  const isVert = height > width;
  const scaleK = isVert ? (width / 1080) : (width / 1920);
  const sz = (n) => Math.max(18, Math.round(n * scaleK));
  // Posição vertical FIXA da legenda (usando \pos(X,Y) com Alignment=5 centro absoluto -> NUNCA MAIS sobe nem desce!)
  const legYPct = Number(cfgCustom.legendaY);
  const posY = (Number.isFinite(legYPct) && legYPct >= 10 && legYPct <= 92)
    ? Math.round((legYPct / 100) * height)
    : Math.round((isVert ? 0.77 : 0.86) * height);
  const posX = Math.round(width / 2);
  const marginV = Math.max(20, height - posY);
  const marginLR = sz(isVert ? 54 : 120);

  // 12 modelos profissionais de legenda GRANDES e bem legíveis (em PlayRes 720x1280, tamanho 58-82px é grande e nítido igual CapCut!)
  const paletas = {
    cgn_vermelho:       { font: 'Poppins',    size: 62, primary: '&H00FFFFFF', highlight: '&H002626EF', box: 'none',  upper: false, maxW: 3 },
    caixa_vermelha:     { font: 'Poppins',    size: 58, primary: '&H00FFFFFF', highlight: '&H0080F0FF', box: 'red',   upper: false, maxW: 3 },
    reels_viral:        { font: 'Poppins',    size: 66, primary: '&H00FFFFFF', highlight: '&H003030FF', box: 'none',  upper: true,  maxW: 3, pop: true },
    bebas_impacto:      { font: 'Bebas Neue', size: 80, primary: '&H00FFFFFF', highlight: '&H002626EF', box: 'none',  upper: true,  maxW: 3, pop: true },
    opensans_tv:        { font: 'Open Sans',  size: 58, primary: '&H00FFFFFF', highlight: '&H002626EF', box: 'none',  upper: false, maxW: 4 },
    tarja_preta_red:    { font: 'Poppins',    size: 58, primary: '&H00FFFFFF', highlight: '&H003838FF', box: 'dark',  upper: false, maxW: 3 },
    policial_urgente:   { font: 'Bebas Neue', size: 78, primary: '&H00FFFFFF', highlight: '&H002020EE', box: 'dark',  upper: true,  maxW: 3 },
    homenagem_elegante: { font: 'Montserrat', size: 60, primary: '&H00FFFFFF', highlight: '&H003B3BFF', box: 'none',  upper: false, maxW: 3 },
    destaque_amarelo:   { font: 'Poppins',    size: 66, primary: '&H00FFFFFF', highlight: '&H0000D7FF', box: 'none',  upper: true,  maxW: 3, pop: true },
    palavra_unica:      { font: 'Poppins',    size: 74, primary: '&H00FFFFFF', highlight: '&H002626EF', box: 'none',  upper: true,  maxW: 2, pop: true },
    vermelho_puro:      { font: 'Poppins',    size: 64, primary: '&H003838FF', highlight: '&H00FFFFFF', box: 'none',  upper: true,  maxW: 3 },
    minimal_clean:      { font: 'Open Sans',  size: 54, primary: '&H00FFFFFF', highlight: '&H002626EF', box: 'none',  upper: false, maxW: 4 },
    telejornal_tv:      { font: 'Poppins',    size: 62, primary: '&H00FFFFFF', highlight: '&H002626EF', box: 'none',  upper: false, maxW: 3 },
    previsao_tempo:     { font: 'Poppins',    size: 62, primary: '&H00FFFFFF', highlight: '&H002626EF', box: 'none',  upper: false, maxW: 3 },
    vermelho_ouro:      { font: 'Montserrat', size: 62, primary: '&H00FFFFFF', highlight: '&H002626EF', box: 'red',   upper: true,  maxW: 3 }
  };

  const baseP = paletas[estilo] || paletas.cgn_vermelho;
  const usarFundoVermelho = cfgCustom.fundoVermelho === true || baseP.box === 'red';
  const usarFundoEscuro = !usarFundoVermelho && baseP.box === 'dark';
  const rawSz = Number(cfgCustom.tamanho);
  const finalSize = (rawSz >= 40 && rawSz <= 115) ? Math.round(rawSz * (isVert ? 1.0 : 0.90)) : (isVert ? baseP.size : Math.round(baseP.size * 0.90));
  const p = {
    font: String(cfgCustom.fonte || baseP.font).trim() || 'Poppins',
    size: finalSize,
    primary: cfgCustom.corTexto ? hexParaAss(cfgCustom.corTexto, baseP.primary) : baseP.primary,
    highlight: usarFundoVermelho ? '&H0080F0FF' : (cfgCustom.corDestaque ? hexParaAss(cfgCustom.corDestaque, baseP.highlight) : baseP.highlight),
    borderStyle: (usarFundoVermelho || usarFundoEscuro) ? 3 : 1,
    outlineCol: usarFundoVermelho ? '&H182626DC' : (usarFundoEscuro ? '&H44080C14' : '&H45000000'),
    backCol: usarFundoVermelho ? '&H182626DC' : (usarFundoEscuro ? '&H44080C14' : '&H99000000'),
    outline: (usarFundoVermelho || usarFundoEscuro) ? 10 : 1.4,
    shadow: (usarFundoVermelho || usarFundoEscuro) ? 0 : 1.2,
    upper: typeof cfgCustom.caixaAlta === 'boolean' ? cfgCustom.caixaAlta : baseP.upper,
    maxW: isVert ? (baseP.maxW || 3) : 6,
    pop: Boolean(baseP.pop)
  };
  const maxWordsPerGroup = p.maxW;

  // Agrupa em blocos curtos e uniformes (máx 18 chars no vertical) -> SEMPRE 1 única linha cravada, ZERO pulo pra cima/baixo!
  const groups = [];
  let cur = [];
  const maxCharsLine = isVert ? 19 : 36;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const nextLen = cur.reduce((acc, x) => acc + x.text.length + 1, 0) + w.text.length;
    if (cur.length > 0 && (cur.length >= maxWordsPerGroup || nextLen > maxCharsLine)) {
      groups.push(cur);
      cur = [w];
    } else {
      cur.push(w);
    }
    if (/[.!?]$/.test(w.text) && cur.length > 0) {
      groups.push(cur);
      cur = [];
    }
  }
  if (cur.length) groups.push(cur);

  const lines = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Caption,${p.font},${p.size},${p.primary},${p.highlight},${p.outlineCol},${p.backCol},-1,0,0,0,100,100,0,0,${p.borderStyle},${p.outline},${p.shadow},5,${marginLR},${marginLR},20,1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'
  ];

  // Gera eventos sincronizados palavra por palavra em posição FIXA \pos(posX,posY) (ZERO tremulação vertical!)
  for (const grp of groups) {
    for (let wi = 0; wi < grp.length; wi++) {
      const wStart = grp[wi].start;
      const wEnd = wi < grp.length - 1 ? Math.max(grp[wi].end, grp[wi + 1].start) : grp[wi].end + 0.08;
      if (wEnd <= wStart) continue;
      const rendered = grp.map((item, idx) => {
        const txt = escAss(p.upper ? item.text.toUpperCase() : item.text);
        if (idx === wi) {
          return `{\\c${p.highlight}}${txt}{\\c${p.primary}}`;
        }
        return txt;
      }).join(' ');
      lines.push(`Dialogue: 3,${fmtAssTime(wStart)},${fmtAssTime(wEnd)},Caption,,0,0,0,,{\\an5\\pos(${posX},${posY})}${rendered}`);
    }
  }

  fs.writeFileSync(outPath, lines.join('\n'), 'utf8');
  return outPath;
}

function escolherTransicoesPorTipo(tipoMateria) {
  const t = String(tipoMateria || 'jornalistica').toLowerCase();
  if (t.includes('policial')) return { lista: ['wipeleft', 'slideleft', 'wiperight', 'fadeblack'], dur: 0.40, sfxPadrao: 'impact', sfxVol: 0.28 };
  if (t.includes('tempo') || t.includes('clima')) return { lista: ['dissolve', 'smoothright', 'fade', 'smoothleft'], dur: 0.50, sfxPadrao: 'whoosh', sfxVol: 0.22 };
  if (t.includes('homenagem') || t.includes('premiacao')) return { lista: ['dissolve', 'fade', 'smoothleft', 'smoothright'], dur: 0.65, sfxPadrao: 'chime', sfxVol: 0.20 };
  if (t.includes('dia')) return { lista: ['smoothright', 'dissolve', 'slideleft', 'smoothleft'], dur: 0.45, sfxPadrao: 'whoosh', sfxVol: 0.22 };
  return { lista: ['smoothleft', 'dissolve', 'wipeleft', 'smoothright'], dur: 0.45, sfxPadrao: 'whoosh', sfxVol: 0.24 };
}

function filtroMovimentoFoto(movimento, width, height, frames, fps, tipoMateria) {
  // Pré-escala 2x (1440x2560 Reels / 2560x1440 YT) mantém movimento sub-pixel 100% suave (sem tremedeira) e renderiza 2.2x mais rápido!
  const ehHomenagem = /homenagem|premiacao/.test(String(tipoMateria || '').toLowerCase());
  const mult = 2;
  const wSrc = Math.round(width * mult);
  const hSrc = Math.round(height * mult);
  const grade = ehHomenagem
    ? ',eq=contrast=1.05:brightness=0.01:saturation=1.08,vignette=PI/6'
    : ',eq=contrast=1.04:saturation=1.05,vignette=PI/7';
  const f = Math.max(25, frames);
  const p = `(on/${f})`;

  let zp = `zoompan=z='1.0+0.12*${p}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${f}:s=${width}x${height}:fps=${fps}`;
  if (movimento === 'zoom_out') {
    zp = `zoompan=z='1.12-0.12*${p}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${f}:s=${width}x${height}:fps=${fps}`;
  } else if (movimento === 'pan_right') {
    zp = `zoompan=z='1.10':x='(iw-iw/zoom)*(0.15+0.70*${p})':y='(ih-ih/zoom)*0.35':d=${f}:s=${width}x${height}:fps=${fps}`;
  } else if (movimento === 'pan_left') {
    zp = `zoompan=z='1.10':x='(iw-iw/zoom)*(0.85-0.70*${p})':y='(ih-ih/zoom)*0.35':d=${f}:s=${width}x${height}:fps=${fps}`;
  } else if (movimento === 'tilt_up') {
    zp = `zoompan=z='1.10':x='(iw-iw/zoom)*0.50':y='(ih-ih/zoom)*(0.75-0.55*${p})':d=${f}:s=${width}x${height}:fps=${fps}`;
  } else if (movimento === 'pan_diag') {
    zp = `zoompan=z='1.03+0.08*${p}':x='(iw-iw/zoom)*(0.20+0.60*${p})':y='(ih-ih/zoom)*0.35':d=${f}:s=${width}x${height}:fps=${fps}`;
  }

  return `scale=${wSrc}:${hSrc}:force_original_aspect_ratio=increase:flags=lanczos,crop=${wSrc}:${hSrc},${zp}${grade},setsar=1,format=yuv420p`;
}

async function notificarWorkerStatus(workerUrl, jobId, data) {
  if (!workerUrl || !jobId) return;
  try {
    await fetch(workerUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'cgn_motion_atualizar_status', jobId, ...data }),
      timeout: 8000
    });
  } catch (_) {}
}

async function subirMp4ParaWorker(workerUrl, jobId, mp4Path) {
  const base = workerUrl.replace(/\/+$/, '');
  const uploadUrl = `${base}/upload-cgn-motion/${encodeURIComponent(jobId)}`;
  const buf = fs.readFileSync(mp4Path);
  const resp = await fetch(uploadUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'video/mp4' },
    body: buf,
    timeout: 60000
  });
  const text = await resp.text();
  try { return JSON.parse(text); } catch (_) { return { sucesso: false, error: text.slice(0, 200) }; }
}

async function executarRenderMateriaTv(job) {
  const { jobId, payload, workerUrl } = job;
  const workDir = `/tmp/cgn-tv-${jobId}`;
  const mp4Path = `/tmp/cgn-materia-tv-${jobId}.mp4`;

  try {
    fs.mkdirSync(workDir, { recursive: true });
    job.status = 'renderizando';
    job.progresso = 12;
    job.etapa = 'Preparando voz, trilha e cenas da matéria...';
    await notificarWorkerStatus(workerUrl, jobId, { status: 'renderizando', progresso: 12, etapa: job.etapa });

    const formato = String(payload.formato || 'reels').toLowerCase();
    // 720x1280 / 1280x720 a 24fps (movimento de cinema fluido, zero travamento!)
    const width = formato === 'youtube' ? 1280 : 720;
    const height = formato === 'youtube' ? 720 : 1280;
    const fps = 24;

    const tipoMateria = String(payload.tipoMateria || 'jornalistica');
    const editoria = String(payload.editoria || 'CENTRAL GOIANO').toUpperCase();
    const titulo = String(payload.titulo || 'Central Goiano');
    const perfilHandle = String(payload.perfilHandle || '@centralgoiano');
    const estiloLegenda = String(payload.estiloLegenda || 'auto');
    const roteiro = String(payload.roteiro || '');
    const audioBase64 = String(payload.audioBase64 || '');
    const alignment = payload.alignment || null;

    if (!audioBase64) throw new Error('Áudio da narração não recebido pelo servidor.');

    // 1) Salvar narração e medir duração real
    const voicePath = path.join(workDir, 'voice.mp3');
    fs.writeFileSync(voicePath, Buffer.from(audioBase64, 'base64'));
    const voiceDur = await medirDuracaoAudioSec(voicePath);
    const duracaoTotal = Math.max(6, Math.min(180, voiceDur + 0.7));

    // 2) Preparar lista de cenas com mídia (vídeo B-roll ou imagem)
    const cenasIn = Array.isArray(payload.cenas) && payload.cenas.length ? payload.cenas : [
      { tipoMidia: 'imagem', midiaUrl: payload.imagemPrincipal || '', movimento: 'zoom_in', texto: roteiro }
    ];

    const transCfg = escolherTransicoesPorTipo(tipoMateria);
    const transDur = cenasIn.length > 1 ? Math.min(0.65, Math.max(0.45, transCfg.dur)) : 0;
    const durTotalComOverlap = duracaoTotal + transDur * Math.max(0, cenasIn.length - 1);

    // Distribui duração proporcional ao tamanho da fala de cada cena
    const pesos = cenasIn.map((c) => Math.max(12, String(c.fala || c.texto || '').length));
    const somaPesos = pesos.reduce((a, b) => a + b, 0) || 1;
    const durCenas = pesos.map((w) => Math.max(2.6, (w / somaPesos) * durTotalComOverlap));
    // Ajusta última cena para fechar exato
    const somaAtual = durCenas.reduce((a, b) => a + b, 0);
    durCenas[durCenas.length - 1] = Math.max(2.2, durCenas[durCenas.length - 1] + (durTotalComOverlap - somaAtual));

    job.progresso = 24;
    job.etapa = `Baixando e montando ${cenasIn.length} cenas (vídeos B-Roll + fotos)...`;
    await notificarWorkerStatus(workerUrl, jobId, { status: 'renderizando', progresso: 24, etapa: job.etapa });

    const movimentosCiclo = ['pan_right', 'zoom_in', 'pan_left', 'tilt_up', 'zoom_out', 'pan_diag'];
    const clipPaths = [];

    for (let i = 0; i < cenasIn.length; i++) {
      const c = cenasIn[i] || {};
      const pctCena = 24 + Math.round(((i + 1) / cenasIn.length) * 30);
      job.progresso = pctCena;
      job.etapa = `Montando cena ${i + 1}/${cenasIn.length}...`;
      notificarWorkerStatus(workerUrl, jobId, { status: 'renderizando', progresso: pctCena, etapa: job.etapa }).catch(() => {});
      const dur = Number(durCenas[i].toFixed(3));
      const frames = Math.max(25, Math.round(dur * fps));
      const clipOut = path.join(workDir, `clip_${i}.mp4`);
      const urlMidia = String(c.midiaUrl || c.videoUrl || c.imagemUrl || '').trim();
      const ehVideo = c.tipoMidia === 'video' || /\.(mp4|webm|mov)(\?|$)/i.test(urlMidia);

      let baixou = false;
      const rawPath = path.join(workDir, `raw_${i}.${ehVideo ? 'mp4' : 'img'}`);
      if (urlMidia) {
        baixou = await baixarArquivo(urlMidia, rawPath);
      }

      // Fallback para imagem principal se cena específica falhou
      if (!baixou && payload.imagemPrincipal && urlMidia !== payload.imagemPrincipal) {
        baixou = await baixarArquivo(payload.imagemPrincipal, path.join(workDir, `raw_${i}.img`));
      }

      // Sem fade para tela preta! Usaremos xfade dissolve real 2-a-2 (transição manteiga de cinema!)
      if (baixou && ehVideo && fs.existsSync(rawPath)) {
        try {
          await rodarFfmpeg([
            '-y',
            '-stream_loop', '-1',
            '-i', rawPath,
            '-t', String(dur),
            '-vf', `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},eq=contrast=1.05:saturation=1.08,setsar=1,fps=${fps},format=yuv420p`,
            '-an',
            '-c:v', 'libx264',
            '-preset', 'ultrafast',
            '-crf', '23',
            '-threads', '2',
            '-pix_fmt', 'yuv420p',
            clipOut
          ], 90000);
          clipPaths.push(clipOut);
          try { fs.unlinkSync(rawPath); } catch (_) {}
          continue;
        } catch (_) {
          // cai para fallback imagem/cor
        }
      }

      const imgFile = fs.existsSync(path.join(workDir, `raw_${i}.img`))
        ? path.join(workDir, `raw_${i}.img`)
        : (fs.existsSync(rawPath) && !ehVideo ? rawPath : '');

      if (imgFile) {
        const mov = c.movimento || movimentosCiclo[i % movimentosCiclo.length];
        const vf = filtroMovimentoFoto(mov, width, height, frames, fps, tipoMateria);
        try {
          await rodarFfmpeg([
            '-y',
            '-i', imgFile,
            '-t', String(dur),
            '-vf', vf,
            '-an',
            '-c:v', 'libx264',
            '-preset', 'ultrafast',
            '-crf', '23',
            '-threads', '2',
            '-pix_fmt', 'yuv420p',
            clipOut
          ], 110000);
          clipPaths.push(clipOut);
          try { fs.unlinkSync(imgFile); } catch (_) {}
          continue;
        } catch (_) {}
      }

      // Último fallback visual elegante (fundo telejornal escuro com gradiente)
      await rodarFfmpeg([
        '-y',
        '-f', 'lavfi',
        '-i', `color=c=#0f172a:s=${width}x${height}:d=${dur}:r=${fps}`,
        '-vf', 'format=yuv420p',
        '-an',
        '-c:v', 'libx264',
        '-preset', 'ultrafast',
        '-crf', '24',
        clipOut
      ], 40000);
      clipPaths.push(clipOut);
    }

    job.progresso = 56;
    job.etapa = 'Aplicando transições jornalísticas e legendas sem erro...';
    await notificarWorkerStatus(workerUrl, jobId, { status: 'renderizando', progresso: 56, etapa: job.etapa });

    // 3) Montar legendas .ass sincronizadas com ElevenLabs
    const words = extrairPalavrasDeAlignment(alignment, roteiro, voiceDur);
    const assPath = path.join(workDir, 'legendas.ass');
    gerarArquivoAss({
      outPath: assPath,
      width,
      height,
      words,
      estiloLegenda,
      legendaConfig: payload.legendaConfig || null,
      tipoMateria,
      editoria,
      titulo,
      perfilHandle,
      duracaoSec: duracaoTotal
    });

    // 4) Preparar trilha de fundo (Freesound URL escolhida/automática -> fallback cgn-music-engine)
    let bgmPath = path.join(workDir, 'bgm.mp3');
    let temBgm = false;
    if (payload.trilhaUrl && /^https?:\/\//i.test(String(payload.trilhaUrl))) {
      temBgm = await baixarArquivo(String(payload.trilhaUrl), bgmPath, 20 * 1024 * 1024);
    }
    if (!temBgm && payload.semTrilha !== true) {
      bgmPath = path.join(workDir, 'bgm.wav');
      const mapaTrilha = {
        policial: 'plantao-ultima-hora',
        jornalistica: 'plantao-classico',
        dia_a_dia: 'bom-dia-cidade',
        previsao_tempo: 'manha-goias',
        homenagem: 'piano-emocionante',
        premiacao: 'homenagem-especial'
      };
      const tid = payload.trilhaInterna || mapaTrilha[tipoMateria] || 'plantao-classico';
      gerarTrilhaJornalisticaWav(tid, duracaoTotal + 1, bgmPath, editoria, tipoMateria);
      temBgm = true;
    }

    // 5) Preparar SFX de transição (Freesound whoosh URL -> fallback síntese WAV whoosh/impact/chime)
    let sfxPath = path.join(workDir, 'sfx.mp3');
    let temSfx = false;
    if (payload.sfxUrl && /^https?:\/\//i.test(String(payload.sfxUrl))) {
      temSfx = await baixarArquivo(String(payload.sfxUrl), sfxPath, 6 * 1024 * 1024);
    }
    if (!temSfx && payload.semSfx !== true) {
      sfxPath = path.join(workDir, 'sfx.wav');
      gerarSfxTransicaoWav(transCfg.sfxPadrao, sfxPath);
      temSfx = true;
    }

    // 6) Crossfade REAL suave (xfade dissolve/smooth 2 clipes por vez -> <130MB RAM, ZERO tela preta, transição manteiga!)
    let joinedPath = clipPaths[0];
    let curJoinedDur = durCenas[0];
    const pontosTransicaoSec = [];
    if (clipPaths.length > 1) {
      for (let i = 1; i < clipPaths.length; i++) {
        const nextOut = path.join(workDir, `xf_${i}.mp4`);
        const off = Math.max(0.2, curJoinedDur - transDur);
        pontosTransicaoSec.push(off);
        const tName = transCfg.lista[(i - 1) % transCfg.lista.length];
        await rodarFfmpeg([
          '-y',
          '-i', joinedPath,
          '-i', clipPaths[i],
          '-filter_complex', `[0:v][1:v]xfade=transition=${tName}:duration=${transDur.toFixed(3)}:offset=${off.toFixed(3)},format=yuv420p[v]`,
          '-map', '[v]',
          '-an',
          '-c:v', 'libx264',
          '-preset', 'ultrafast',
          '-crf', '22',
          '-threads', '2',
          '-pix_fmt', 'yuv420p',
          nextOut
        ], 90000);
        try { if (joinedPath !== clipPaths[0]) fs.unlinkSync(joinedPath); } catch (_) {}
        try { fs.unlinkSync(clipPaths[i]); } catch (_) {}
        joinedPath = nextOut;
        curJoinedDur = off + durCenas[i];
      }
      try { fs.unlinkSync(clipPaths[0]); } catch (_) {}
    }

    const ffInputs = ['-i', joinedPath, '-i', voicePath];
    const voiceIdx = 1;

    let bgmIdx = -1;
    if (temBgm) {
      bgmIdx = 2;
      ffInputs.push('-stream_loop', '-1', '-i', bgmPath);
    }

    let sfxIdx = -1;
    if (temSfx && pontosTransicaoSec.length > 0) {
      sfxIdx = (bgmIdx >= 0 ? bgmIdx : voiceIdx) + 1;
      ffInputs.push('-i', sfxPath);
    }

    // Logo CGN oficial (Padrão: Estática intacta desenhada à mão; Animada opcional quando logoAnimada === true)
    const lCfgTop = (payload.legendaConfig && typeof payload.legendaConfig === 'object') ? payload.legendaConfig : {};
    const usarLogoAnimada = lCfgTop.logoAnimada === true;
    const logoAnimPath = path.join(__dirname, 'assets', 'logo_cgn_animada.mov');
    const logoStaticPath = path.join(__dirname, 'assets', 'logo_cgn.png');
    const logoEhAnim = usarLogoAnimada && fs.existsSync(logoAnimPath);
    const logoPath = logoEhAnim ? logoAnimPath : logoStaticPath;
    const temLogo = fs.existsSync(logoPath);
    let logoIdx = -1;
    if (temLogo) {
      logoIdx = (sfxIdx >= 0 ? sfxIdx : (bgmIdx >= 0 ? bgmIdx : voiceIdx)) + 1;
      if (logoEhAnim) ffInputs.push('-stream_loop', '-1', '-i', logoPath);
      else ffInputs.push('-i', logoPath);
    }

    const filterParts = [];
    const assEscaped = assPath.replace(/\\/g, '/').replace(/:/g, '\\:');
    const fontsDirPath = path.join(__dirname, 'assets', 'fonts');
    const fontsOpt = fs.existsSync(fontsDirPath)
      ? `:fontsdir='${fontsDirPath.replace(/\\/g, '/').replace(/:/g, '\\:')}'`
      : '';
    if (temLogo && logoIdx >= 0) {
      const lCfg = lCfgTop;
      const logoEscala = (Number(lCfg.logoEscala) >= 50 && Number(lCfg.logoEscala) <= 180) ? Number(lCfg.logoEscala) / 100 : 1;
      // Logo CGN discreta e bem legível no canto superior esquerdo (na versão animada o canvas tem 280px vs 204px da estática -> proporção exata!)
      const baseW = logoEhAnim
        ? (formato === 'youtube' ? 230 : 186)
        : (formato === 'youtube' ? 168 : 136);
      const logoW = Math.max(64, Math.round(baseW * logoEscala));
      const logoXPct = Number(lCfg.logoX);
      const logoYPct = Number(lCfg.logoY);
      const logoX = (Number.isFinite(logoXPct) && logoXPct >= 0 && logoXPct <= 92)
        ? Math.round((logoXPct / 100) * width)
        : (formato === 'youtube' ? 42 : 34);
      const logoY = (Number.isFinite(logoYPct) && logoYPct >= 0 && logoYPct <= 92)
        ? Math.round((logoYPct / 100) * height)
        : (formato === 'youtube' ? 34 : 74);
      filterParts.push(`[${logoIdx}:v]scale=${logoW}:-1,format=rgba[logo_s]`);
      filterParts.push(`[0:v]ass='${assEscaped}'${fontsOpt}[vcap]`);
      // CRÍTICO: PNG estático tem apenas 1 frame — usar shortest=1 encerrava o vídeo no frame 0!
      // eof_action=repeat mantém a logo estática em TODOS os frames; shortest=1 só vale para o MOV animado em loop.
      const overlayOpts = logoEhAnim
        ? `overlay=${logoX}:${logoY}:shortest=1:format=auto`
        : `overlay=${logoX}:${logoY}:eof_action=repeat:format=auto`;
      filterParts.push(`[vcap][logo_s]${overlayOpts},format=yuv420p[vout]`);
    } else {
      filterParts.push(`[0:v]ass='${assEscaped}'${fontsOpt},format=yuv420p[vout]`);
    }

    // Cadeia de Áudio: Voz pura e natural da ElevenLabs (SEM dynaudnorm robótico!) + Trilha suave + SFX leve
    filterParts.push(`[${voiceIdx}:a]volume=1.08,apad=whole_dur=${duracaoTotal.toFixed(3)}[avoice]`);
    const mixInputs = ['[avoice]'];

    if (bgmIdx >= 0) {
      const fadeOutStart = Math.max(0.5, duracaoTotal - 1.2).toFixed(2);
      const volBgm = Number(payload.volumeTrilha) > 0 ? Math.min(0.45, Number(payload.volumeTrilha)) : 0.16;
      filterParts.push(`[${bgmIdx}:a]atrim=0:${duracaoTotal.toFixed(3)},afade=t=in:st=0:d=0.6,afade=t=out:st=${fadeOutStart}:d=1.2,volume=${volBgm.toFixed(2)}[abgm]`);
      mixInputs.push('[abgm]');
    }

    if (sfxIdx >= 0 && pontosTransicaoSec.length > 0) {
      const sfxSplits = pontosTransicaoSec.map((_, idx) => `[sfx_s${idx}]`).join('');
      const sfxVol = Number(transCfg.sfxVol || 0.24).toFixed(2);
      filterParts.push(`[${sfxIdx}:a]atrim=0:0.85,afade=t=in:st=0:d=0.05,afade=t=out:st=0.55:d=0.30,volume=${sfxVol},asplit=${pontosTransicaoSec.length}${sfxSplits}`);
      pontosTransicaoSec.forEach((sec, idx) => {
        const ms = Math.max(0, Math.round((sec - 0.08) * 1000));
        filterParts.push(`[sfx_s${idx}]adelay=${ms}|${ms}[sfx_d${idx}]`);
        mixInputs.push(`[sfx_d${idx}]`);
      });
    }

    if (mixInputs.length > 1) {
      filterParts.push(`${mixInputs.join('')}amix=inputs=${mixInputs.length}:duration=first:dropout_transition=2:normalize=0,alimiter=limit=0.95[aout]`);
    } else {
      filterParts.push(`[avoice]alimiter=limit=0.95[aout]`);
    }

    job.progresso = 74;
    job.etapa = 'Renderizando vídeo final em Full HD com mixagem de áudio...';
    await notificarWorkerStatus(workerUrl, jobId, { status: 'renderizando', progresso: 74, etapa: job.etapa });

    const bodyMp4Path = path.join(workDir, 'body_final.mp4');
    const outroSrc = path.join(__dirname, 'assets', 'outro_reels_cgn.mp4');
    const usarOutroReels = formato !== 'youtube' && fs.existsSync(outroSrc);

    await rodarFfmpeg([
      '-y',
      ...ffInputs,
      '-filter_complex', filterParts.join(';'),
      '-map', '[vout]',
      '-map', '[aout]',
      '-r', String(fps),
      '-video_track_timescale', '12288',
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-crf', '23',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', '128k',
      '-ar', '44100',
      '-ac', '2',
      '-t', duracaoTotal.toFixed(3),
      '-movflags', '+faststart',
      usarOutroReels ? bodyMp4Path : mp4Path
    ], 240000);

    if (usarOutroReels) {
      job.progresso = 88;
      job.etapa = 'Anexando vinheta final oficial do Central Goiano...';
      await notificarWorkerStatus(workerUrl, jobId, { status: 'renderizando', progresso: 88, etapa: job.etapa });
      const outroNormPath = path.join(workDir, 'outro_norm.mp4');
      await rodarFfmpeg([
        '-y',
        '-i', outroSrc,
        '-vf', `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1,fps=${fps},format=yuv420p`,
        '-r', String(fps),
        '-video_track_timescale', '12288',
        '-c:v', 'libx264',
        '-preset', 'ultrafast',
        '-crf', '22',
        '-pix_fmt', 'yuv420p',
        '-c:a', 'aac',
        '-b:a', '128k',
        '-ar', '44100',
        '-ac', '2',
        outroNormPath
      ], 60000);
      const finalConcatTxt = path.join(workDir, 'final_concat.txt');
      fs.writeFileSync(
        finalConcatTxt,
        `file '${bodyMp4Path.replace(/\\/g, '/').replace(/'/g, "'\\''")}'\nfile '${outroNormPath.replace(/\\/g, '/').replace(/'/g, "'\\''")}'\n`,
        'utf8'
      );
      await rodarFfmpeg([
        '-y',
        '-f', 'concat',
        '-safe', '0',
        '-i', finalConcatTxt,
        '-c', 'copy',
        '-movflags', '+faststart',
        mp4Path
      ], 45000);
    }

    job.progresso = 92;
    job.etapa = 'Salvando matéria pronta na nuvem...';
    await notificarWorkerStatus(workerUrl, jobId, { status: 'renderizando', progresso: 92, etapa: job.etapa });

    let finalVideoUrl = '';
    try {
      const up = await subirMp4ParaWorker(workerUrl, jobId, mp4Path);
      if (up && up.sucesso && up.videoUrl) finalVideoUrl = up.videoUrl;
    } catch (_) {}
    if (!finalVideoUrl && fs.existsSync(mp4Path)) {
      finalVideoUrl = `https://cgn-instagram-studio-isolado.onrender.com/temp/${encodeURIComponent(path.basename(mp4Path))}`;
    }
    if (!finalVideoUrl) throw new Error('Falha ao publicar o MP4 final.');

    job.status = 'done';
    job.progresso = 100;
    job.etapa = 'Matéria em vídeo pronta!';
    job.videoUrl = finalVideoUrl;
    job.mp4Path = mp4Path;
    await notificarWorkerStatus(workerUrl, jobId, { status: 'done', progresso: 100, etapa: 'Matéria em vídeo pronta!', videoUrl: finalVideoUrl }).catch(() => {});
  } catch (err) {
    console.error('❌ Erro CGN Matéria TV Render:', err);
    job.status = 'error';
    job.error = err && err.message ? err.message : 'Erro ao renderizar vídeo-matéria.';
    await notificarWorkerStatus(workerUrl, jobId, { status: 'error', error: job.error }).catch(() => {});
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) {}
  }
}

function registrarRotasMateriaTv(app) {
  app.post('/render-materia-tv', (req, res) => {
    limparJobsMateriaTvAntigos();
    const body = req.body || {};
    const jobId = String(body.jobId || `mtv_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`);
    const workerUrl = String(body.workerUrl || 'https://gentle-darkness-0c27.centralgoiano.workers.dev/').trim();
    const job = {
      jobId,
      status: 'queued',
      progresso: 6,
      etapa: 'Na fila do estúdio de TV na nuvem...',
      createdAt: Date.now(),
      payload: body,
      workerUrl
    };
    materiaTvJobs.set(jobId, job);
    res.status(202).json({ sucesso: true, jobId, status: 'queued' });
    setImmediate(() => executarRenderMateriaTv(job));
  });

  app.get('/buscar-fotos-web', async (req, res) => {
    try {
      const q = String(req.query.q || '').trim().slice(0, 100);
      if (!q) return res.json({ sucesso: true, fotos: [] });
      const urls = [];
      const seen = new Set();
      const hdrs = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept-Language': 'pt-BR,pt;q=0.9'
      };
      const add = (u) => {
        const clean = String(u || '').replace(/\\u002f/gi, '/').replace(/&amp;/g, '&').trim();
        if (clean && /^https?:\/\//i.test(clean) && !seen.has(clean) && !/logo|favicon|icon|avatar|placeholder|sprite|banner|ads|\.svg/i.test(clean)) {
          seen.add(clean);
          urls.push(clean);
        }
      };

      const buscarDDG = async () => {
        try {
          const r1 = await fetch(`https://duckduckgo.com/?q=${encodeURIComponent(q)}&iax=images&ia=images`, { headers: hdrs, timeout: 7000 });
          if (!r1.ok) return;
          const h1 = await r1.text();
          const mv = h1.match(/vqd=["']?([\d-]+)["']?/i) || h1.match(/vqd=([\d-]+)/i);
          if (!mv) return;
          const r2 = await fetch(`https://duckduckgo.com/i.js?l=br-pt&o=json&q=${encodeURIComponent(q)}&vqd=${encodeURIComponent(mv[1])}&f=,,,,,&p=1`, {
            headers: { ...hdrs, Referer: 'https://duckduckgo.com/' },
            timeout: 7000
          });
          if (!r2.ok) return;
          const d2 = await r2.json().catch(() => ({}));
          for (const it of (Array.isArray(d2.results) ? d2.results : []).slice(0, 20)) {
            if (it.image) add(it.image);
          }
        } catch (_) {}
      };

      const buscarMateriasReais = async () => {
        try {
          const rb = await fetch(`https://www.bing.com/news/search?q=${encodeURIComponent(q)}&format=rss&mkt=pt-BR&setlang=pt-BR`, { headers: hdrs, timeout: 6000 });
          if (!rb.ok) return;
          const xb = await rb.text();
          const links = [...xb.matchAll(/url=([^&<]+)/gi)]
            .map((x) => { try { return decodeURIComponent(x[1]); } catch (_) { return ''; } })
            .filter((u) => /^https?:\/\//i.test(u))
            .slice(0, 6);
          await Promise.all(links.map(async (u) => {
            try {
              const rp = await fetch(u, { headers: hdrs, redirect: 'follow', timeout: 5000 });
              if (!rp.ok) return;
              const hp = await rp.text();
              const og = hp.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)
                || hp.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
              if (og && og[1]) add(og[1]);
              const wpImgs = [...hp.matchAll(/https?:\/\/[^"'\s<>]+\/wp-content\/uploads\/[^"'\s<>]+\.(?:jpg|jpeg|png|webp)/gi)]
                .map((x) => x[0])
                .filter((x) => !/-\d+x\d+\./.test(x));
              for (const wi of wpImgs.slice(0, 3)) add(wi);
            } catch (_) {}
          }));
        } catch (_) {}
      };

      const buscarWiki = async () => {
        try {
          const rw = await fetch(`https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(q)}&gsrnamespace=6&gsrlimit=6&prop=imageinfo&iiprop=url|mime&iiurlwidth=1280&format=json`, {
            headers: { 'User-Agent': 'CGNStudio/1.0' },
            timeout: 6000
          });
          if (!rw.ok) return;
          const dw = await rw.json().catch(() => ({}));
          Object.values(dw?.query?.pages || {}).forEach((pg) => {
            const ii = pg?.imageinfo?.[0];
            if (ii && /^image\/(jpeg|png|webp)/i.test(ii.mime || '')) add(ii.thumburl || ii.url);
          });
        } catch (_) {}
      };

      await Promise.all([buscarDDG(), buscarMateriasReais(), buscarWiki()]);
      res.json({ sucesso: true, total: urls.length, fotos: urls.slice(0, 24) });
    } catch (e) {
      res.json({ sucesso: false, fotos: [] });
    }
  });

  app.get('/status-materia-tv/:jobId', (req, res) => {
    const job = materiaTvJobs.get(String(req.params.jobId || ''));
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

module.exports = { registrarRotasMateriaTv };
