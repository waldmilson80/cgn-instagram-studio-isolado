const fs = require('fs');

// 54 Trilhas Jornalísticas & Broadcast Profissionais (síntese estéreo 44.1kHz livre de direitos autorais)
// Cada trilha tem andamento (bpm), tonalidade (rootHz), escala/acordes, textura (pad/pulse/piano/strings/tech/beat) e energia.
const TRILHAS_BROADCAST = {
  // 1. PLANTÃO & URGENTE (6)
  'plantao-classico':      { bpm: 118, root: 146.83, mode: 'minor', style: 'news_pulse',   chords: [0, 7, 5, 3],   bright: 0.72 },
  'plantao-ultima-hora':   { bpm: 126, root: 164.81, mode: 'minor', style: 'urgent_tick',  chords: [0, 3, 7, 5],   bright: 0.80 },
  'radar-policial':        { bpm: 112, root: 130.81, mode: 'minor', style: 'investigative',chords: [0, 5, 3, 7],   bright: 0.55 },
  'tensao-investigativa':  { bpm: 100, root: 123.47, mode: 'minor', style: 'investigative',chords: [0, 1, 5, 7],   bright: 0.45 },
  'alerta-vermelho':       { bpm: 128, root: 138.59, mode: 'minor', style: 'urgent_tick',  chords: [0, 7, 8, 5],   bright: 0.85 },
  'cronometro-ao-vivo':    { bpm: 122, root: 155.56, mode: 'minor', style: 'news_pulse',   chords: [0, 5, 7, 3],   bright: 0.78 },

  // 2. POLÍTICA & BRASÍLIA (6)
  'plenario-oficial':      { bpm: 104, root: 130.81, mode: 'minor', style: 'editorial',    chords: [0, 5, 7, 0],   bright: 0.62 },
  'bastidores-poder':      { bpm: 98,  root: 146.83, mode: 'minor', style: 'investigative',chords: [0, 3, 5, 7],   bright: 0.58 },
  'analise-economica':     { bpm: 110, root: 164.81, mode: 'major', style: 'corporate',    chords: [0, 5, 7, 9],   bright: 0.68 },
  'palacio-gestao':        { bpm: 106, root: 174.61, mode: 'major', style: 'editorial',    chords: [0, 7, 9, 5],   bright: 0.65 },
  'debate-editorial':      { bpm: 114, root: 138.59, mode: 'minor', style: 'news_pulse',   chords: [0, 7, 3, 5],   bright: 0.66 },
  'manchete-nacional':     { bpm: 120, root: 146.83, mode: 'major', style: 'news_pulse',   chords: [0, 5, 7, 5],   bright: 0.74 },

  // 3. CIDADES & REPORTAGEM LOCAL (6)
  'manha-goias':           { bpm: 108, root: 196.00, mode: 'major', style: 'morning',      chords: [0, 7, 9, 5],   bright: 0.70 },
  'bom-dia-cidade':        { bpm: 112, root: 164.81, mode: 'major', style: 'morning',      chords: [0, 5, 9, 7],   bright: 0.72 },
  'reportagem-rua':        { bpm: 116, root: 146.83, mode: 'major', style: 'corporate',    chords: [0, 7, 5, 7],   bright: 0.68 },
  'conexao-regional':      { bpm: 104, root: 174.61, mode: 'major', style: 'editorial',    chords: [0, 4, 7, 5],   bright: 0.64 },
  'giro-interior':         { bpm: 110, root: 130.81, mode: 'major', style: 'morning',      chords: [0, 5, 7, 0],   bright: 0.66 },
  'por-do-sol-cerrado':    { bpm: 94,  root: 146.83, mode: 'major', style: 'piano_warm',   chords: [0, 9, 5, 7],   bright: 0.56 },

  // 4. ECONOMIA & AGRONEGÓCIO (6)
  'mercado-financeiro':    { bpm: 116, root: 164.81, mode: 'major', style: 'tech_arp',     chords: [0, 7, 5, 9],   bright: 0.74 },
  'agronegocio-forte':     { bpm: 112, root: 146.83, mode: 'major', style: 'morning',      chords: [0, 5, 7, 9],   bright: 0.70 },
  'industria-trabalho':    { bpm: 114, root: 130.81, mode: 'major', style: 'corporate',    chords: [0, 7, 9, 5],   bright: 0.68 },
  'bolso-impostos':        { bpm: 108, root: 155.56, mode: 'minor', style: 'editorial',    chords: [0, 5, 3, 7],   bright: 0.60 },
  'safra-campo':           { bpm: 102, root: 174.61, mode: 'major', style: 'piano_warm',   chords: [0, 5, 7, 0],   bright: 0.62 },
  'empreendedorismo':      { bpm: 118, root: 196.00, mode: 'major', style: 'corporate',    chords: [0, 9, 5, 7],   bright: 0.76 },

  // 5. ESPORTES & ENERGIA (6)
  'arena-esportiva':       { bpm: 128, root: 146.83, mode: 'minor', style: 'sports_drive', chords: [0, 3, 5, 7],   bright: 0.86 },
  'gol-de-placa':          { bpm: 132, root: 164.81, mode: 'major', style: 'sports_drive', chords: [0, 7, 9, 5],   bright: 0.88 },
  'aquecimento-jogo':      { bpm: 124, root: 130.81, mode: 'minor', style: 'sports_drive', chords: [0, 7, 5, 3],   bright: 0.82 },
  'velocidade-motor':      { bpm: 134, root: 138.59, mode: 'minor', style: 'urgent_tick',  chords: [0, 5, 7, 10],  bright: 0.90 },
  'campeao-campo':         { bpm: 122, root: 174.61, mode: 'major', style: 'sports_drive', chords: [0, 5, 7, 9],   bright: 0.84 },
  'giro-rodada':           { bpm: 126, root: 196.00, mode: 'major', style: 'news_pulse',   chords: [0, 7, 5, 7],   bright: 0.80 },

  // 6. CULTURA, FAMOSOS & CURIOSIDADES (6)
  'bastidores-pop':        { bpm: 116, root: 164.81, mode: 'major', style: 'modern_lofi',  chords: [0, 9, 5, 7],   bright: 0.72 },
  'curiosidade-moderna':   { bpm: 112, root: 146.83, mode: 'major', style: 'tech_arp',     chords: [0, 5, 9, 7],   bright: 0.70 },
  'cinema-tv':             { bpm: 100, root: 130.81, mode: 'minor', style: 'editorial',    chords: [0, 8, 3, 7],   bright: 0.64 },
  'tapete-vermelho':       { bpm: 114, root: 174.61, mode: 'major', style: 'modern_lofi',  chords: [0, 4, 9, 7],   bright: 0.74 },
  'vibe-descontraida':     { bpm: 104, root: 196.00, mode: 'major', style: 'modern_lofi',  chords: [0, 5, 9, 5],   bright: 0.64 },
  'tendencia-viral':       { bpm: 122, root: 155.56, mode: 'minor', style: 'tech_arp',     chords: [0, 3, 7, 5],   bright: 0.80 },

  // 7. CIÊNCIA, SAÚDE & TECH (6)
  'inovacao-digital':      { bpm: 118, root: 146.83, mode: 'minor', style: 'tech_arp',     chords: [0, 7, 3, 5],   bright: 0.78 },
  'futuro-ia':             { bpm: 120, root: 130.81, mode: 'minor', style: 'tech_arp',     chords: [0, 5, 7, 3],   bright: 0.82 },
  'saude-bem-estar':       { bpm: 96,  root: 174.61, mode: 'major', style: 'piano_warm',   chords: [0, 5, 9, 7],   bright: 0.58 },
  'laboratorio-tech':      { bpm: 114, root: 164.81, mode: 'minor', style: 'tech_arp',     chords: [0, 3, 5, 7],   bright: 0.74 },
  'descoberta-cientifica': { bpm: 106, root: 138.59, mode: 'major', style: 'editorial',    chords: [0, 7, 9, 5],   bright: 0.68 },
  'conexao-global':        { bpm: 116, root: 196.00, mode: 'major', style: 'corporate',    chords: [0, 5, 7, 9],   bright: 0.74 },

  // 8. EMOÇÃO, HOMENAGEM & DOCUMENTÁRIO (6)
  'piano-emocionante':     { bpm: 78,  root: 130.81, mode: 'major', style: 'piano_warm',   chords: [0, 9, 5, 7],   bright: 0.48 },
  'memoria-historia':      { bpm: 84,  root: 146.83, mode: 'minor', style: 'piano_warm',   chords: [0, 8, 3, 7],   bright: 0.46 },
  'homenagem-especial':    { bpm: 82,  root: 174.61, mode: 'major', style: 'piano_warm',   chords: [0, 7, 9, 5],   bright: 0.52 },
  'cronica-sensivel':      { bpm: 88,  root: 164.81, mode: 'minor', style: 'piano_warm',   chords: [0, 5, 3, 7],   bright: 0.50 },
  'superacao-real':        { bpm: 92,  root: 146.83, mode: 'major', style: 'editorial',    chords: [0, 5, 9, 7],   bright: 0.60 },
  'olhar-humano':          { bpm: 86,  root: 196.00, mode: 'major', style: 'piano_warm',   chords: [0, 4, 5, 7],   bright: 0.54 },

  // 9. CRIADOR, COMERCIAL & MOTIVACIONAL (6)
  'comercial-premium':     { bpm: 120, root: 164.81, mode: 'major', style: 'corporate',    chords: [0, 7, 9, 5],   bright: 0.78 },
  'ritmo-motivacional':    { bpm: 116, root: 146.83, mode: 'major', style: 'sports_drive', chords: [0, 9, 5, 7],   bright: 0.80 },
  'oferta-impacto':        { bpm: 124, root: 174.61, mode: 'major', style: 'corporate',    chords: [0, 5, 7, 9],   bright: 0.82 },
  'dica-rapida-lofi':      { bpm: 102, root: 130.81, mode: 'major', style: 'modern_lofi',  chords: [0, 9, 5, 7],   bright: 0.62 },
  'lifestyle-moderno':     { bpm: 110, root: 196.00, mode: 'major', style: 'modern_lofi',  chords: [0, 7, 9, 5],   bright: 0.70 },
  'virada-de-chave':       { bpm: 118, root: 138.59, mode: 'minor', style: 'tech_arp',     chords: [0, 3, 5, 7],   bright: 0.76 }
};

function escolherTrilhaAutomatica(editoria, template) {
  const txt = `${editoria || ''} ${template || ''}`.toUpperCase();
  if (/POLICIAL|URGENTE|PLANT[AÃ]O|CRIME|ACIDENTE/.test(txt)) return 'plantao-ultima-hora';
  if (/POL[IÍ]TICA|PREFEITURA|C[AÂ]MARA|GOVERNO|ELEI[CÇ]/.test(txt)) return 'plenario-oficial';
  if (/ESPORTE|FUTEBOL|CRAC|CAMPEONATO/.test(txt)) return 'arena-esportiva';
  if (/ECONOMIA|AGRO|EMPREGO|CONCURSO|DINHEIRO/.test(txt)) return 'mercado-financeiro';
  if (/SA[UÚ]DE|HOSPITAL|M[EÉ]DICO|EDUCA[CÇ]/.test(txt)) return 'saude-bem-estar';
  if (/TECNOLOGIA|IA|CI[EÊ]NCIA|DIGITAL/.test(txt)) return 'inovacao-digital';
  if (/FAMOSO|CINEMA|TV|CURIOSIDADE|CULTURA/.test(txt)) return 'curiosidade-moderna';
  if (/HOMENAGEM|LUTO|MEM[OÓ]RIA|CR[OÔ]NICA/.test(txt)) return 'piano-emocionante';
  if (/COMERCIAL|OFERTA|LEAD|DICA/.test(txt)) return 'comercial-premium';
  return 'plantao-classico';
}

function semiToHz(root, semis) {
  return root * Math.pow(2, semis / 12);
}

// Gera WAV estéreo 44.1kHz de alta qualidade musical para fundo de telejornal/Reels
function gerarTrilhaJornalisticaWav(trackId, durationSec, outPath, editoria, template) {
  const idReal = (!trackId || trackId === 'auto')
    ? escolherTrilhaAutomatica(editoria, template)
    : (TRILHAS_BROADCAST[trackId] ? trackId : 'plantao-classico');

  const cfg = TRILHAS_BROADCAST[idReal] || TRILHAS_BROADCAST['plantao-classico'];
  const sr = 44100;
  const dur = Math.max(4, Math.min(180, Number(durationSec) || 30));
  const totalSamples = Math.floor(sr * dur);
  const beatDur = 60 / cfg.bpm;
  const barDur = beatDur * 4;
  const third = cfg.mode === 'minor' ? 3 : 4;
  const seventh = cfg.mode === 'minor' ? 10 : 11;

  const dataBytes = totalSamples * 4; // 16-bit stereo = 4 bytes/sample
  const buf = Buffer.alloc(44 + dataBytes);

  // WAV Header
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(2, 22); // Stereo
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);

  // Estado do filtro passa-baixa suave (warm broadcast analog tone)
  let lpL = 0, lpR = 0;
  const alpha = Math.min(0.45, Math.max(0.12, 0.14 + cfg.bright * 0.24));
  let noiseSeed = 1337 + idReal.length * 97;

  for (let i = 0; i < totalSamples; i++) {
    const t = i / sr;
    const barIdx = Math.floor(t / barDur);
    const barPos = (t % barDur) / barDur;
    const beatPos = (t % beatDur) / beatDur;
    const eighthPos = (t % (beatDur * 0.5)) / (beatDur * 0.5);
    const sixteenthPos = (t % (beatDur * 0.25)) / (beatDur * 0.25);

    const chordSemi = cfg.chords[barIdx % cfg.chords.length];
    const fRoot = semiToHz(cfg.root, chordSemi);
    const fBass = fRoot * 0.5;
    const fThird = semiToHz(fRoot, third);
    const fFifth = semiToHz(fRoot, 7);
    const fSev = semiToHz(fRoot, seventh);
    const fOct = fRoot * 2;

    const twoPi = 6.28318530718;

    // 1) Warm Pad (estéreo sutil com detune orgânico)
    const padEnv = 0.72 + 0.28 * Math.sin(twoPi * 0.25 * t);
    const padL = (
      Math.sin(twoPi * fRoot * t) * 0.42 +
      Math.sin(twoPi * fThird * 1.002 * t) * 0.28 +
      Math.sin(twoPi * fFifth * 0.998 * t) * 0.26 +
      Math.sin(twoPi * fSev * t) * 0.14
    ) * padEnv * 0.28;
    const padR = (
      Math.sin(twoPi * fRoot * 0.999 * t) * 0.42 +
      Math.sin(twoPi * fThird * 0.998 * t) * 0.28 +
      Math.sin(twoPi * fFifth * 1.002 * t) * 0.26 +
      Math.sin(twoPi * fSev * 1.001 * t) * 0.14
    ) * padEnv * 0.28;

    // 2) Bassline sólida de telejornal / editorial
    let bass = 0;
    if (cfg.style === 'news_pulse' || cfg.style === 'urgent_tick' || cfg.style === 'sports_drive') {
      const bEnv = Math.exp(-eighthPos * 4.5);
      bass = (Math.sin(twoPi * fBass * t) * 0.8 + Math.sin(twoPi * fBass * 2 * t) * 0.2) * bEnv * 0.34;
    } else if (cfg.style === 'investigative' || cfg.style === 'editorial') {
      const bEnv = Math.exp(-beatPos * 2.2);
      bass = Math.sin(twoPi * fBass * t) * bEnv * 0.30;
    } else {
      const bEnv = Math.exp(-barPos * 1.8);
      bass = Math.sin(twoPi * fBass * t) * bEnv * 0.26;
    }

    // 3) Motivo rítmico / melódico (arpejo, piano ou pulse broadcast)
    let motifL = 0, motifR = 0;
    const step8 = Math.floor(t / (beatDur * 0.5)) % 8;
    const arpNotes = [fRoot * 2, fFifth * 2, fThird * 2, fOct * 2, fFifth * 2, fSev, fThird * 2, fRoot * 2];
    const fArp = arpNotes[step8];

    if (cfg.style === 'news_pulse' || cfg.style === 'tech_arp' || cfg.style === 'corporate') {
      const aEnv = Math.exp(-eighthPos * 7.5);
      const tone = (Math.sin(twoPi * fArp * t) + 0.3 * Math.sin(twoPi * fArp * 2 * t)) * aEnv * 0.16;
      motifL = tone * (step8 % 2 === 0 ? 1.15 : 0.75);
      motifR = tone * (step8 % 2 === 0 ? 0.75 : 1.15);
    } else if (cfg.style === 'piano_warm' || cfg.style === 'morning' || cfg.style === 'modern_lofi') {
      const pEnv = Math.exp(-beatPos * 3.8);
      const fP = arpNotes[Math.floor(t / beatDur) % 4];
      const tone = (Math.sin(twoPi * fP * t) * 0.75 + Math.sin(twoPi * fP * 2 * t) * 0.25) * pEnv * 0.22;
      motifL = tone * 1.05;
      motifR = tone * 0.95;
    } else if (cfg.style === 'urgent_tick') {
      const tickEnv = Math.exp(-sixteenthPos * 18);
      const tone = Math.sin(twoPi * fFifth * 4 * t) * tickEnv * 0.11;
      motifL = tone;
      motifR = tone * 0.85;
    }

    // 4) Percussão sutil de estúdio (kick macio + shaker filtrado)
    let perc = 0;
    if (cfg.style !== 'piano_warm') {
      const beatNum = Math.floor(t / beatDur) % 4;
      if (beatNum === 0 || (beatNum === 2 && (cfg.style === 'sports_drive' || cfg.style === 'news_pulse' || cfg.style === 'corporate'))) {
        const kEnv = Math.exp(-beatPos * 14);
        const kFreq = 52 + 75 * Math.exp(-beatPos * 28);
        perc += Math.sin(twoPi * kFreq * beatPos * beatDur) * kEnv * 0.26;
      }
      // Shaker sutil no contratempo
      noiseSeed = (noiseSeed * 1664525 + 1013904223) & 0x7fffffff;
      const white = (noiseSeed / 0x7fffffff) * 2 - 1;
      const hiEnv = Math.exp(-eighthPos * 22);
      perc += white * hiEnv * (cfg.style === 'urgent_tick' ? 0.065 : 0.032);
    }

    // Soma estéreo + filtro analógico quente
    const rawL = padL + bass + motifL + perc;
    const rawR = padR + bass + motifR + perc;
    lpL = lpL + alpha * (rawL - lpL);
    lpR = lpR + alpha * (rawR - lpR);

    // Fade-in (0.8s) e Fade-out (1.6s) suaves
    let envMaster = 1.0;
    if (t < 0.8) envMaster = t / 0.8;
    else if (t > dur - 1.6) envMaster = Math.max(0, (dur - t) / 1.6);

    const outL = Math.max(-0.92, Math.min(0.92, lpL * envMaster));
    const outR = Math.max(-0.92, Math.min(0.92, lpR * envMaster));

    const off = 44 + i * 4;
    buf.writeInt16LE(Math.round(outL * 32767), off);
    buf.writeInt16LE(Math.round(outR * 32767), off + 2);
  }

  fs.writeFileSync(outPath, buf);
  return idReal;
}

module.exports = { TRILHAS_BROADCAST, escolherTrilhaAutomatica, gerarTrilhaJornalisticaWav };
