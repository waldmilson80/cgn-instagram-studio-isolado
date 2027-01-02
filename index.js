const express = require('express');
const puppeteer = require('puppeteer-core');
const chromium = require('@sparticuz/chromium');
const fs = require('fs');
const path = require('path');
const fetch = (...args) => import('node-fetch').then(({default: fetch}) => fetch(...args));
const crypto = require('crypto');

const { registrarRotasCgnMotion } = require('./cgn-motion-renderer');
const { registrarRotasMateriaTv } = require('./cgn-materia-tv-renderer');

const app = express();
app.use(express.json({ limit: '25mb' }));
app.use('/temp', express.static('/tmp'));
registrarRotasCgnMotion(app);
registrarRotasMateriaTv(app);

// ==================== FILA DE PROCESSAMENTO SEQUENCIAL ====================
const queue = [];
let isProcessingQueue = false;
// Jobs temporários dos Reels; não interferem na fila antiga de cards.
const reelJobs = new Map();

// ==================== CONTROLE DE VERSÃO REVERSÍVEL (25/12/2026) ====================
const MODO_VERSAO_FILE = '/tmp/cgn-modo-versao.json';
let modoLegado25122026 = false;
try {
  if (fs.existsSync(MODO_VERSAO_FILE)) {
    const saved = JSON.parse(fs.readFileSync(MODO_VERSAO_FILE, 'utf8'));
    if (typeof saved.modoLegado25122026 === 'boolean') {
      modoLegado25122026 = saved.modoLegado25122026;
    }
  }
} catch (e) {}

function salvarModoVersao(valor) {
  modoLegado25122026 = Boolean(valor);
  try {
    fs.writeFileSync(MODO_VERSAO_FILE, JSON.stringify({
      modoLegado25122026,
      atualizadoEm: new Date().toISOString()
    }));
  } catch (e) {}
  return modoLegado25122026;
}

function detectarEditoriaNoticia(titulo, texto, categoriaManual) {
  if (categoriaManual && String(categoriaManual).trim()) {
    return String(categoriaManual).trim().toUpperCase().slice(0, 26);
  }
  const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const tit = norm(titulo);
  const base = `${tit} ${norm((texto || '').substring(0, 750))}`;

  // 1) Plantão Urgente e Policial sempre têm prioridade máxima
  if (/\b(urgente|plantao|ultima hora|acaba de acontecer|emergencia maxima)\b/.test(tit)) return 'PLANTÃO URGENTE';
  if (/\b(policia|policial|pm|pmgo|pcgo|prf|preso|prisao|detido|homicidio|assassinato|acidente|br-050|br 050|go-330|roubo|furto|assalto|trafico|drogas|operacao policial|delegacia|bombeiros|ocorrencia|suspeito|flagrante|crime|tiroteio|colisao|capotamento|atropelamento|foragido|mandado|cpe|bope|arma|esfaqueado|baleado|abandonada|abandono)\b/.test(tit)) {
    return 'POLICIAL';
  }

  // 2) Cidades do Sudeste Goiano no título (exceto quando for puramente política partidária/eleitoral)
  const ehPoliticaPartidaria = /\b(eleicao|eleicoes|partido|pt|pl|mdb|psdb|bancada|plenario|mandato|cassacao|impeachment|tse|tre|primeiro escalao|coligacao|oposicao|base aliada|camara dos deputados|senado|stf|congresso|projeto de lei|voto|votacao|ministro|ministerio das|ministerio da|ministerio do)\b/.test(tit);
  if (!ehPoliticaPartidaria) {
    if (/\btres ranchos\b/.test(tit)) return 'TRÊS RANCHOS';
    if (/\bouvidor\b/.test(tit)) return 'OUVIDOR';
    if (/\bipameri\b/.test(tit)) return 'IPAMERI';
    if (/\bgoiandira\b/.test(tit)) return 'GOIANDIRA';
    if (/\bcampo alegre\b/.test(tit)) return 'CAMPO ALEGRE';
    if (/\b(cumari|nova aurora|anhanguera|davinopolis|corumbaiba|sudeste goiano)\b/.test(tit)) return 'SUDESTE GOIANO';
  }

  // 3) Editorias temáticas específicas analisando primeiro o TÍTULO (nunca marca Política só porque citou "prefeitura" ou "governo"!)
  const regrasTitulo = [
    { nome: 'ESPORTES', regex: /\b(crac|futebol|brasileirao|goianao|campeonato|selecao brasileira|atleta|esporte|esportes|estadio|jogador|libertadores|copa do brasil|vila nova|goias ec|atletico goianiense|copa do mundo|olimpiadas|basquete|volei|ufc|formula 1)\b/ },
    { nome: 'EDUCAÇÃO', regex: /\b(educacao|escola|escolar|calendario escolar|ufcat|ufg|faculdade|universidade|enem|vestibular|professor|alunos|estudantes|ensino|sisu|prouni|seduc|ifg|if goiano)\b/ },
    { nome: 'SAÚDE', regex: /\b(saude|hospital|upa|santa casa|sus|medico|medicos|dengue|doenca|vacina|vacinacao|cirurgia|clinica|epidemia|hu-ufcat|alerta sanitario|mais medicos|tratamento)\b/ },
    { nome: 'TECNOLOGIA', regex: /\b(big tech|big techs|inteligencia artificial|soberania digital|iphone|android|whatsapp|instagram|tiktok|aplicativo|google|apple|samsung|tecnologia|ciberseguranca|golpe digital|chips de ia|chatbot|chatbots|spacex)\b/ },
    { nome: 'HORÓSCOPO', regex: /\b(horoscopo|signo|signos|astrologia|zodiaco|previsao astral|aries|touro|gemeos|leao|virgem|libra|escorpiao|sagitario|capricornio|aquario|peixes)\b/ },
    { nome: 'AGRONEGÓCIO', regex: /\b(agronegocio|agro|soja|milho|pecuaria|arroba do boi|gado|boi gordo|safra|safrinha|lavoura|fazenda|fazendeiro|produtor rural|terras agricolas|hectare|trator|colheitadeira|leite|suinocultura|avicultura|cafe|cana-de-acucar|cerrado|expo catalao|sindicato rural|faeg|senar|embrapa)\b/ },
    { nome: 'ECONOMIA', regex: /\b(bolsa familia|inss|pis|pasep|auxilio|calendario de pagamento|salario minimo|combustivel|gasolina|inflacao|dolar|imposto|pix|mineracao|comercio|juros|selic|receita federal|imposto de renda|vagas de emprego|sine|concurso publico|emprego|empregos)\b/ },
    { nome: 'UTILIDADE PÚBLICA', regex: /\b(falta de agua|saneago|equatorial|falhas de energia|queda de energia|apagao|alerta laranja|alerta vermelho|previsao do tempo|onda de calor|calor extremo|interdicao|transito|iptu|ipva|ponto facultativo|feriado|feriados)\b/ },
    { nome: 'CINEMA & TV', regex: /\b(estreia|estreias|star wars|narnia|harry potter|marvel|disney|netflix|hbo|max|prime video|globoplay|streaming|cinema|filme|filmes|serie|series|novela|novelas|remake|remakes|franquia|franquias|cinebiografia|cinebiografias|documentario|temporada|episodio|televisao|teledramaturgia|oscar|anime|one piece|bridgerton|avenida brasil)\b/ },
    { nome: 'CULTURA', regex: /\b(show|shows|festival|teatro|livro|livros|musica|legiao urbana|renato russo|roupa nova|album|exposicao|cultura|cultural|patrimonio|museu|congadas)\b/ },
    { nome: 'FAMOSOS', regex: /\b(famoso|famosos|celebridade|cantor|cantora|sertanejo|influenciador|bbb|big brother|reality|virginia|ze felipe|gusttavo lima|anitta|neymar|apresentador|shakira|sabrina sato|leonardo|simone mendes)\b/ },
    { nome: 'CURIOSIDADES', regex: /\b(curiosidade|curiosidades|voce sabia|misterio|bizarro|raro|recorde|descoberta|astronomico|superlua|estrela|planeta|tubarao|bromelia|maquiagem|receita|dica|aprenda|saiba como)\b/ },
    { nome: 'POLÍTICA', regex: /\b(politica|politico|lula|bolsonaro|caiado|daniel vilela|gustavo sebba|eleicao|eleicoes|partido|pt|pl|bancada|camara|senado|stf|congresso|assembleia|alego|primeiro escalao|ministerio|ministro|deputado|senador|vereador|governador|presidente|prefeito|posse)\b/ },
    { nome: 'CATALÃO', regex: /\b(catalao|catalano)\b/ },
    { nome: 'GOIÁS', regex: /\b(goias|goiania|aparecida de goiania|anapolis|goiano|goiana|jatai|rio verde|itumbiara|caldas novas|quirinopolis)\b/ }
  ];

  for (const r of regrasTitulo) {
    if (r.regex.test(tit)) return r.nome;
  }

  // 4) Fallback pelo corpo do texto (somente se o título não definiu — cobre Cinema & TV, Cultura, Tecnologia, Utilidade, etc.)
  const regrasCorpo = [
    { nome: 'CINEMA & TV', regex: /\b(salas de cinema|plataformas de streaming|televisao aberta|teledramaturgia|netflix|hbo max|globoplay|disney|prime video|cinebiografia|franquia|remake|estreias|temporada|filme|serie|novela)\b/ },
    { nome: 'POLICIAL', regex: /\b(policia militar|policia civil|prf|corpo de bombeiros|homicidio|flagrante|mandado de prisao|operacao policial)\b/ },
    { nome: 'AGRONEGÓCIO', regex: /\b(agronegocio|produtor rural|safra de soja|safra de milho|pecuaria|arroba do boi|terras agricolas|sindicato rural|faeg|senar|embrapa)\b/ },
    { nome: 'ECONOMIA', regex: /\b(bolsa familia|inss|salario minimo|inflacao|receita federal|imposto de renda|vagas de emprego|concurso publico)\b/ },
    { nome: 'SAÚDE', regex: /\b(secretaria de saude|hospital|upa|sus|vacinacao|dengue|alerta sanitario)\b/ },
    { nome: 'EDUCAÇÃO', regex: /\b(secretaria da educacao|rede estadual de ensino|ufcat|ufg|enem|vestibular)\b/ },
    { nome: 'TECNOLOGIA', regex: /\b(inteligencia artificial|aplicativo|smartphone|ciberseguranca|streaming|tecnologia)\b/ },
    { nome: 'UTILIDADE PÚBLICA', regex: /\b(saneago|equatorial|onda de calor|previsao do tempo|inmet|defesa civil)\b/ },
    { nome: 'ESPORTES', regex: /\b(campeonato|futebol|estadio|crac|goianao|brasileirao)\b/ },
    { nome: 'CULTURA', regex: /\b(musica|show|festival|teatro|literatura|livro|exposicao)\b/ },
    { nome: 'FAMOSOS', regex: /\b(celebridade|influenciador|reality|cantor|cantora|atriz|ator)\b/ },
    { nome: 'CATALÃO', regex: /\b(catalao|sudeste goiano)\b/ },
    { nome: 'GOIÁS', regex: /\b(goias|goiania)\b/ },
    { nome: 'POLÍTICA', regex: /\b(camara dos deputados|senado federal|stf|eleicoes|partido politico|primeiro escalao)\b/ },
    { nome: 'BRASIL', regex: /\b(brasil|brasileiro|brasileiros|governo federal|brasilia)\b/ }
  ];

  for (const r of regrasCorpo) {
    if (r.regex.test(base)) return r.nome;
  }
  return 'NOTÍCIAS';
}

async function processQueue() {
  if (isProcessingQueue || queue.length === 0) return;
  isProcessingQueue = true;

  const item = queue.shift();
  try {
    await processarCardEInstagramEmSegundoPlano(item.body, item.protocol, item.host);
  } catch (err) {
    console.error("❌ Erro ao processar item da fila:", err);
  }

  isProcessingQueue = false;
  // Aguarda 3 segundos antes de processar o próximo card para evitar sobrecarga
  setTimeout(processQueue, 3000);
}
// ============================================================================

function limparTextoLixo(str) {
  if (!str) return "";
  let limpo = str
    .replace(/<!\[CDATA\[/gi, '') .replace(/\]\]>/gi, '')
    .replace(/<[^>]*>?/gm, ' ')
    .replace(/\b(Aparecida de Goiânia|Eleições APURAÇÃO \d+|Apuração ao Vivo|Candidatos por Goiás\d*|Apuração 2º turno\d*|Votação por ci[a-z]*|Veja o resultado|Confira a apuração)\b/gi, '')
    .replace(/\s*[-|–—]\s*(G1|Jornal Opção|Diário de Goiás|Badiinho|Zap Catalão|Portal Catalão|Blog da Verdade|Diante do Fato|SD News|TV Sudeste|Metrópoles|Poder360|O Antagonista).*$/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return limpo;
}

function formatarSubtituloInteligente(texto, limiteMax = 130) {
  if (!texto) return "Acompanhe os detalhes e os desdobramentos desta notícia";
  let textoLimpo = limparTextoLixo(texto);
  if (textoLimpo.length <= limiteMax) return textoLimpo;
  let subCortado = textoLimpo.substring(0, limiteMax);
  let ultimoEspaco = subCortado.lastIndexOf(' ');
  if (ultimoEspaco > 40) {
    subCortado = subCortado.substring(0, ultimoEspaco);
  }
  return subCortado.trim() + "...";
}

function extrairApenasLegenda(textoBruto) {
  if (!textoBruto) return "";
  // Pega o ÚLTIMO bloco completo <legenda>...</legenda> (evita qualquer rascunho anterior)
  const todos = [...textoBruto.matchAll(/<legenda>([\s\S]*?)<\/legenda>/gi)];
  let limpo = "";
  if (todos.length > 0) {
    limpo = todos[todos.length - 1][1].trim();
  } else {
    return ""; // Se não fechou </legenda>, estava cortado — rejeita para tentar próximo modelo/fallback completo!
  }
  // Bloqueia vazamento de contagem/pensamento de IA ou legenda cortada
  if (/\*Character counts|Para\s*1:|\*Constraint:|5\.\s*\*\*Final|```|^\s*Yes\b|<\/?legenda>/i.test(limpo)) return "";
  if (limpo.length < 180 || !limpo.includes("centralgoiano.com.br") || !limpo.includes("#CentralGoiano")) return "";
  // Nunca pode começar com letra minúscula (sinal de corte no início)
  if (/^[a-zà-ú]/.test(limpo)) return "";
  return limpo;
}

function removerConcorrentesBlogsRender(texto) {
  let s = String(texto || '');
  if (!s) return '';
  const nomesConc = 'zap\\s*catal[aã]o|blog\\s*do\\s*badiinho|badiinho|blog\\s*da\\s*verdade|portal\\s*catal[aã]o|catal[aã]o\\s*not[ií]cias|di[aá]rio\\s*de\\s*catal[aã]o|eu\\s*catal[aã]o|empregos\\s*vagas\\s*e\\s*utilidades\\s*catal[aã]o|mais\\s*goi[aá]s|o\\s*popular|jornal\\s*op[çc][aã]o|di[aá]rio\\s*de\\s*goi[aá]s|a\\s*reda[çc][aã]o|tv\\s*anhanguera|g1\\s*goi[aá]s|portal\\s*g1|metr[oó]poles|cnn\\s*brasil|portal\\s*leo\\s*dias|goionews|dm\\.com\\.br';
  s = s.replace(new RegExp(`(?:segundo|de\\s+acordo\\s+com|conforme(?:\\s+apurado|\\s+divulgado|\\s+informado)?\\s+pel[oa]|com\\s+informa[çc][õo]es\\s+d[oa]|noticiado\\s+pel[oa]|publicado\\s+pel[oa]|apurado\\s+pel[oa]|divulgado\\s+pel[oa])\\s+(?:o\\s+|a\\s+)?(?:portal\\s+|blog\\s+|site\\s+|jornal\\s+|p[aá]gina\\s+|perfil\\s+)?(?:${nomesConc})\\s*[,.:;-]*`, 'gi'), '');
  s = s.replace(new RegExp(`(?:fonte|via|cr[eé]ditos?|reprodu[çc][aã]o)\\s*[:\\-–]\\s*(?:(?:o|a)\\s+)?(?:portal\\s+|blog\\s+|site\\s+)?(?:${nomesConc})[^\\n.]*\\.?`, 'gi'), '');
  s = s.replace(new RegExp(`(?:portal\\s+|blog\\s+|site\\s+|p[aá]gina\\s+)?\\b(?:${nomesConc})\\b`, 'gi'), '');
  s = s.replace(/\bhttps?:\/\/(?!(?:www\.)?centralgoiano\.com\.br\b)\S+/gi, '');
  s = s.replace(/\b(?:www\.)?(?:zapcatalao|blogdobadiinho|blogdaverdade|portalcatalao|maisgoias|opopular|jornalopcao|diariodegoias|g1\.globo|metropoles|uol|r7|cnnbrasil)\.[a-z.]+\S*/gi, '');
  s = s.replace(/@(?!centralgoiano\b|alvesbuenoo\b)(?:zapcatalao|blogdobadiinho|blogdaverdade|portalcatalao|maisgoias|opopular|eucatalao|empregosvagasutilidadescatalao|g1goias|tvanhanguera)\b/gi, '');
  s = s.replace(/#(?:zapcatalao|blogdobadiinho|blogdaverdade|portalcatalao|maisgoias|opopular)\b/gi, '');
  return s
    .replace(/\(\s*[,;:\-\s]*\)/g, '')
    .replace(/(^|\n)\s*[,;:\-–]+\s*/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([.,!?;:])/g, '$1')
    .replace(/([.,])\s*,/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function gerarLegendaGeminiOficial(tituloLimpo, textoCompletoMateria, apiKeyGemini, opcoes = {}) {
  tituloLimpo = removerConcorrentesBlogsRender(tituloLimpo);
  textoCompletoMateria = removerConcorrentesBlogsRender(textoCompletoMateria);
  if (!apiKeyGemini) {
    console.error("⚠️ ERRO: GEMINI_API_KEY não configurada no Render!");
    return "";
  }

  const usarModoLegado = Boolean(opcoes.usarModoLegado);
  const editoria = opcoes.editoria || 'NOTÍCIAS';
  const hashtagEditoria = '#' + editoria
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]/g, '');

  // Usa os modelos ativos de 2026 em ordem de velocidade/estabilidade (sem thinkingConfig que pode dar 400 em alguns modelos)
  const modelos = ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash'];

  const promptLegado = `Escreva uma legenda em Português do Brasil com base estrita na matéria abaixo, sem inventar fatos.

DIRETRIZES DE ESTILO E ESTRUTURA:
1. Tom estritamente jornalístico, formal, sóbrio e informativo.
2. NÃO utilize emojis.
3. Divida o texto principal em parágrafos menores, dinâmicos e bem distribuídos para facilitar a leitura rápida no Instagram.
4. Adicione duas hashtags correspondentes ao tema específico da matéria logo após #Noticias.

ESTRUTURA OBRIGATÓRIA DO RODAPÉ (coloque exatamente este bloco ao final):
Para mais informações, acesse: www.centralgoiano.com.br

Tem uma informação ou vídeo exclusivo? Envie para o Central Goiano pelo WhatsApp (64) 9 8179-1016.

#CentralGoiano #Noticias [hashtag1] [hashtag2]

REGRA OBRIGATÓRIA DE SAÍDA:
Coloque o texto final da legenda ESTRITAMENTE dentro das tags <legenda> e </legenda>. Não escreva nada fora delas.

Título da Matéria: ${tituloLimpo}
Conteúdo da Matéria: ${textoCompletoMateria.substring(0, 4000)}`;

  const promptCrescimento = `Você é o editor-chefe do portal Central Goiano Notícias (CGN).
Escreva uma legenda completa, bem redigida e elegante em Português do Brasil para o Instagram, baseada ESTRITAMENTE na matéria abaixo, sem inventar fatos.

DIRETRIZES OBRIGATÓRIAS DE QUALIDADE E FORMATO:
1. Tom jornalístico sério, fluido, humano e bem escrito — SEM emojis, SEM gírias, SEM frases genéricas forçadas e PROIBIDO citar nomes de outros blogs, portais ou sites concorrentes (como Zap Catalão, Blog do Badiinho, Blog da Verdade, Portal Catalão, Mais Goiás, G1, O Popular etc.). Escreva sempre em nome próprio do Central Goiano Notícias.
2. Desenvolva bem a matéria preservando nomes, locais e detalhes relevantes: escreva de 4 a 6 parágrafos claros e equilibrados (entre 700 e 1.550 caracteres no corpo principal, mantendo o texto total sempre abaixo de 2.050 caracteres para nunca cortar no Instagram).
3. Separe OBRIGATORIAMENTE cada parágrafo com UMA linha em branco (duas quebras de linha) para a leitura ficar limpa e bonita no Instagram.
4. Na linha de hashtags, coloque #CentralGoiano #Noticias seguido de 3 hashtags dinâmicas e exatas correspondentes à CIDADE real da matéria (se houver) e ao TEMA específico. NUNCA coloque #Catalao se a matéria for de outra cidade.
5. Antes do rodapé obrigatório, quando o tema NÃO for trágico (morte, crime grave ou acidente fatal), inclua em uma linha separada UMA pergunta jornalística breve e sóbria relacionada ao tema para estimular a participação dos leitores nos comentários (sem emojis e sem tom apelativo).

ESTRUTURA OBRIGATÓRIA DO RODAPÉ (deixe uma linha em branco antes e entre cada bloco):
Para mais informações, acesse: www.centralgoiano.com.br

Tem uma informação ou vídeo exclusivo? Envie para o Central Goiano pelo WhatsApp (64) 9 8179-1016.

#CentralGoiano #Noticias [hashtagCidadeSeHouver] [hashtagTema1] [hashtagTema2]

REGRA OBRIGATÓRIA DE SAÍDA:
Coloque o texto final da legenda ESTRITAMENTE dentro das tags <legenda> e </legenda>. Não escreva nada fora delas.

Editoria: ${editoria}
Título da Matéria: ${tituloLimpo}
Conteúdo da Matéria: ${textoCompletoMateria.substring(0, 4500)}`;

  const prompt = usarModoLegado ? promptLegado : promptCrescimento;
  const sysText = usarModoLegado
    ? "Você é um jornalista e editor do portal Central Goiano. Sua escrita é jornalística, dividida em parágrafos menores, sem emojis. Sua única saída deve ser a legenda contida estritamente entre <legenda> e </legenda>."
    : "Você é um editor-chefe digital do portal Central Goiano. Sua escrita é jornalística, curta, impactante, sem emojis, focada em retenção e comentários no Instagram. Sua única saída deve ser a legenda contida estritamente entre <legenda> e </legenda>.";

  for (const modelo of modelos) {
    try {
      const URL_API = `https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent?key=${apiKeyGemini}`;

      const genCfg = {
        temperature: usarModoLegado ? 0.1 : 0.25,
        maxOutputTokens: 4096
      };

      const response = await fetch(URL_API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          system_instruction: {
            parts: [{
              text: sysText
            }]
          },
          contents: [{
            parts: [{ text: prompt }]
          }],
          generationConfig: genCfg
        })
      });

      const data = await response.json();
      const cand = data?.candidates?.[0];
      if (cand && cand.finishReason === 'STOP' && cand.content && Array.isArray(cand.content.parts)) {
        // Ignora qualquer bloco interno de pensamento (p.thought === true)
        const textoBruto = cand.content.parts
          .filter(p => !p.thought && typeof p.text === 'string')
          .map(p => p.text)
          .join('\n')
          .trim();
        const resultado = extrairApenasLegenda(textoBruto);
        if (resultado) {
          console.log(`✅ Legenda COMPLETA gerada via Gemini (${modelo}) [${usarModoLegado ? 'LEGADO 25/12/2026' : 'CRESCIMENTO'}]!`);
          return resultado;
        }
      }
    } catch (err) {}
  }

  return "";
}

function resolverContaInstagram(contaInput) {
  const conta = String(contaInput || "cgn").trim().toLowerCase().replace(/[^a-z0-9_]/g, "");
  if (!conta || conta === "cgn" || conta === "padrao") {
    return {
      nome: "CGN",
      id: process.env.INSTAGRAM_ACCOUNT_ID,
      token: process.env.INSTAGRAM_ACCESS_TOKEN
    };
  }
  const sufixo = conta.toUpperCase();
  const idEnv = process.env[`INSTAGRAM_ACCOUNT_ID_${sufixo}`];
  const tokenEnv = process.env[`INSTAGRAM_ACCESS_TOKEN_${sufixo}`];
  if (idEnv && tokenEnv) {
    return { nome: sufixo, id: idEnv, token: tokenEnv };
  }
  try {
    const mapa = JSON.parse(process.env.INSTAGRAM_ACCOUNTS_JSON || "{}");
    if (mapa[conta] && mapa[conta].id && mapa[conta].token) {
      return { nome: sufixo, id: mapa[conta].id, token: mapa[conta].token };
    }
  } catch (e) {}
  return {
    nome: "CGN (fallback)",
    id: process.env.INSTAGRAM_ACCOUNT_ID,
    token: process.env.INSTAGRAM_ACCESS_TOKEN
  };
}

function corrigirAcentuacaoEditorialPtBr(texto) {
  let s = String(texto || "");
  if (!s) return "";
  const mapa = [
    [/\bcatalao\b/gi, "Catalão"],
    [/\bgoias\b/gi, "Goiás"],
    [/\bgoiania\b/gi, "Goiânia"],
    [/\btres ranchos\b/gi, "Três Ranchos"],
    [/\bdavinopolis\b/gi, "Davinópolis"],
    [/\bcorumbaiba\b/gi, "Corumbaíba"],
    [/\banapolis\b/gi, "Anápolis"],
    [/\bbrasilia\b/gi, "Brasília"],
    [/\buberlandia\b/gi, "Uberlândia"],
    [/\bgoianao\b/gi, "Goianão"],
    [/\batletico\b/gi, "Atlético"],
    [/\bsao paulo\b/gi, "São Paulo"],
    [/\bel nino\b/gi, "El Niño"],
    [/\bla nina\b/gi, "La Niña"],
    [/\bagronegocio\b/gi, "agronegócio"],
    [/\bnoticia\b/gi, "notícia"],
    [/\bnoticias\b/gi, "notícias"],
    [/\bpolicia\b/gi, "polícia"],
    [/\bpolitica\b/gi, "política"],
    [/\bsaude\b/gi, "saúde"],
    [/\beducacao\b/gi, "educação"],
    [/\boperacao\b/gi, "operação"],
    [/\bsituacao\b/gi, "situação"],
    [/\bpopulacao\b/gi, "população"],
    [/\binformacao\b/gi, "informação"],
    [/\binformacoes\b/gi, "informações"],
    [/\bprevisao\b/gi, "previsão"],
    [/\btransito\b/gi, "trânsito"],
    [/\bmunicipio\b/gi, "município"],
    [/\bregiao\b/gi, "região"],
    [/\bhorario\b/gi, "horário"],
    [/\bhorarios\b/gi, "horários"],
    [/\bsalario\b/gi, "salário"],
    [/\bdolar\b/gi, "dólar"],
    [/\bvideo\b/gi, "vídeo"],
    [/\bpublico\b/gi, "público"],
    [/\bpublica\b/gi, "pública"],
    [/\bincendio\b/gi, "incêndio"],
    [/\bhomicidio\b/gi, "homicídio"],
    [/\bvitima\b/gi, "vítima"],
    [/\bvitimas\b/gi, "vítimas"],
    [/\bveiculo\b/gi, "veículo"],
    [/\bveiculos\b/gi, "veículos"],
    [/\bocorrencia\b/gi, "ocorrência"],
    [/\bhoroscopo\b/gi, "horóscopo"],
    [/\bradio\b/gi, "rádio"],
    [/\bfamilia\b/gi, "família"],
    [/\bcomercio\b/gi, "comércio"],
    [/\bservico\b/gi, "serviço"],
    [/\bservicos\b/gi, "serviços"],
    [/\bnao\b/gi, "não"],
    [/\btambem\b/gi, "também"],
    [/\bja\b/gi, "já"],
    [/\bvoce\b/gi, "você"],
    [/\bamanha\b/gi, "amanhã"]
  ];
  for (const [rx, rep] of mapa) {
    s = s.replace(rx, (m) => {
      if (m === m.toUpperCase()) return rep.toUpperCase();
      if (m[0] === m[0].toUpperCase()) return rep[0].toUpperCase() + rep.slice(1);
      return rep;
    });
  }
  return s;
}

async function processarCardEInstagramEmSegundoPlano(reqBody, protocol, host) {
  const { titulo, subtitulo, imagemUrl, textoMateria, conta, templateConfig, imagemProntaUrl, categoria } = reqBody;

  const tituloLimpo = corrigirAcentuacaoEditorialPtBr(limparTextoLixo(titulo).replace(/^["“'«]|["”'»]$/g, ''));
  const imagemFinalCard = imagemUrl;
  let subtituloBruto = subtitulo || textoMateria || "";
  let subtituloLimpo = corrigirAcentuacaoEditorialPtBr(formatarSubtituloInteligente(subtituloBruto, 130));
  let textoBaseMateria = corrigirAcentuacaoEditorialPtBr(limparTextoLixo(textoMateria || subtitulo || tituloLimpo));

  const usarModoLegado = (typeof reqBody.modoLegado25122026 === 'boolean')
    ? reqBody.modoLegado25122026
    : (templateConfig && typeof templateConfig.modoLegado25122026 === 'boolean'
      ? templateConfig.modoLegado25122026
      : modoLegado25122026);

  const categoriaManual = categoria || (templateConfig && templateConfig.categoria) || "";
  const editoriaFinal = detectarEditoriaNoticia(tituloLimpo, textoBaseMateria, categoriaManual);
  const editoriaEscapada = editoriaFinal.replace(/</g, "&lt;").replace(/>/g, "&gt;");

  const API_KEY_GEMINI = process.env.GEMINI_API_KEY;
  const igCreds = resolverContaInstagram(conta);
  const IG_ACCESS_TOKEN = igCreds.token;
  const IG_USER_ID = igCreds.id;

  // ============================================================================
  // BLINDAGEM ANTI-DUPLICAÇÃO RIGOROSA (Checa histórico em memória + últimos 35 posts reais do Instagram!)
  // ============================================================================
  const extrairTokensFortes = (txt) => {
    const stops = new Set([
      "para","pelo","pela","pelos","pelas","com","sem","uma","uns","umas","das","dos","nos","nas","que","como","mais","menos",
      "apos","sobre","entre","contra","desde","ate","aqui","onde","quando","porque","isso","esse","essa","este","esta","seu","sua",
      "novo","nova","novos","novas","hoje","ontem","amanha","dia","dias","ano","anos","mes","semana","agora","confira","veja",
      "saiba","entenda","central","goiano","noticias","cgn","portal","goias","brasil","segundo","afirma","diz","mostra","aponta"
    ]);
    return Array.from(new Set(
      String(txt || "")
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-z0-9\s]/g, " ")
        .split(/\s+/)
        .filter(w => w.length >= 4 && !stops.has(w))
    ));
  };

  const ehAssuntoDuplicado = (tokensNovo, textoAntigo) => {
    if (!tokensNovo.length) return false;
    const setAntigo = new Set(extrairTokensFortes(textoAntigo));
    if (!setAntigo.size) return false;
    let comuns = 0;
    for (const tk of tokensNovo) {
      if (setAntigo.has(tk)) comuns++;
    }
    const taxa = comuns / Math.min(tokensNovo.length, Math.max(tokensNovo.length, 4));
    return (comuns >= 4) || (comuns >= 3 && taxa >= 0.45);
  };

  if (!global._cgnDedupRecent) global._cgnDedupRecent = [];
  const tokensTituloNovo = extrairTokensFortes(tituloLimpo);
  const limite4Dias = Date.now() - 4 * 86400000;
  global._cgnDedupRecent = global._cgnDedupRecent.filter(it => it.ts > limite4Dias);

  if (tokensTituloNovo.length >= 3) {
    const dupMem = global._cgnDedupRecent.find(it => it.conta === igCreds.id && ehAssuntoDuplicado(tokensTituloNovo, it.titulo));
    if (dupMem) {
      console.log(`🚫 [DEDUP MEMÓRIA] Assunto já postado recentemente ("${dupMem.titulo}") — bloqueando repetição: "${tituloLimpo}"`);
      return;
    }
    if (IG_ACCESS_TOKEN && IG_USER_ID) {
      try {
        const rHist = await fetch(`https://graph.facebook.com/v21.0/${IG_USER_ID}/media?fields=id,caption,timestamp&limit=35&access_token=${encodeURIComponent(IG_ACCESS_TOKEN)}`);
        const jHist = await rHist.json().catch(() => ({}));
        const listaPosts = Array.isArray(jHist.data) ? jHist.data : [];
        // TRAVA DE SAÚDE & CADÊNCIA DO INSTAGRAM (com exceção total para NOTÍCIAS URGENTES / GRAVES e disparos manuais)
        const ehUrgenteGrave = Boolean(reqBody.urgente) ||
          /urgente|plant[aã]o|[uú]ltima hora|acaba de acontecer|grave|acidente|colis[aã]o|capotamento|atropelamento|homic[ií]dio|assassinato|feminic[ií]dio|facada|esfaqueado|tiroteio|baleado|morte|morre|morto|inc[eê]ndio|desabamento|resgate|alerta|tempestade|opera[cç][aã]o policial|bombeiros/i.test(`${tituloLimpo} ${catFinal || ""}`);
        const postsUltimas24h = listaPosts.filter(p => p.timestamp && (Date.now() - new Date(p.timestamp).getTime()) <= 86400000).length;
        if (!reqBody.imediato && !ehUrgenteGrave) {
          if (postsUltimas24h >= 18) {
            console.log(`🛡️ [GUARDIÃO IG] Limite saudável de ${postsUltimas24h} posts em 24h atingido — segurando pauta comum para proteger alcance orgânico: "${tituloLimpo}"`);
            return;
          }
          if (listaPosts.length > 0 && listaPosts[0].timestamp) {
            const diffMin = (Date.now() - new Date(listaPosts[0].timestamp).getTime()) / 60000;
            if (diffMin >= 0 && diffMin < 35) {
              console.log(`⏱️ [CADÊNCIA GUARDIÃO IG] Último post foi há ${diffMin.toFixed(1)} min (< 35 min) — evitando rajada colada para pauta comum: "${tituloLimpo}"`);
              return;
            }
          }
        } else if (ehUrgenteGrave) {
          console.log(`🚨 [URGENTE LIBERADO] Pauta urgente/grave liberada imediatamente sem espera de cadência: "${tituloLimpo}"`);
        }
        for (const post of listaPosts) {
          const tsPost = post.timestamp ? new Date(post.timestamp).getTime() : 0;
          if (tsPost && tsPost < limite4Dias) continue;
          const primeiraLinha = String(post.caption || "").split(/\n+/)[0] || String(post.caption || "").slice(0, 260);
          if (ehAssuntoDuplicado(tokensTituloNovo, primeiraLinha) || ehAssuntoDuplicado(tokensTituloNovo, String(post.caption || "").slice(0, 420))) {
            console.log(`🚫 [DEDUP INSTAGRAM] Assunto já publicado no feed @${igCreds.nome} (post ${post.id}) — bloqueando repetição: "${tituloLimpo}"`);
            return;
          }
        }
      } catch (eDup) {
        console.warn("⚠️ Aviso ao consultar histórico de deduplicação no Instagram:", eDup.message);
      }
    }
  }

  let browser = null;
  try {
    console.log(`🚀 [Fila] Iniciando processamento (${igCreds.nome} | ${usarModoLegado ? 'LEGADO 25/12/2026' : editoriaFinal}) para: "${tituloLimpo}"`);
    let publicImageUrl = "";

    if (imagemProntaUrl && /^https?:\/\//i.test(String(imagemProntaUrl))) {
      const urlPronta = String(imagemProntaUrl).trim();
      if (/favicon\.ico|s\.w\.org\/images\/core\/emoji|spacer\.gif|blank\.png|1x1\./i.test(urlPronta)) {
        console.error(`🚫 [BLOQUEIO TELA CINZA] imagemProntaUrl inválida/placeholder rejeitada: ${urlPronta}`);
        return;
      }
      const rPronta = await fetch(urlPronta).catch(() => null);
      const ctPronta = rPronta ? String(rPronta.headers.get("content-type") || "").toLowerCase() : "";
      const bPronta = (rPronta && rPronta.ok) ? await rPronta.arrayBuffer().catch(() => null) : null;
      if (!rPronta || !rPronta.ok || !ctPronta.startsWith("image/") || !bPronta || bPronta.byteLength < 12000) {
        console.error(`🚫 [BLOQUEIO TELA CINZA] imagemProntaUrl inacessível ou corrompida (${urlPronta}) — publicação abortada!`);
        return;
      }
      publicImageUrl = urlPronta;
    } else {
      if (!imagemFinalCard || !/^https?:\/\//i.test(String(imagemFinalCard)) || /favicon\.ico|s\.w\.org\/images\/core\/emoji|spacer\.gif|blank\.png|1x1\./i.test(String(imagemFinalCard))) {
        console.error(`🚫 [BLOQUEIO TELA CINZA] Post sem imagem válida ("${tituloLimpo}") — publicação ABORTADA!`);
        return;
      }
      const tpl = (templateConfig && typeof templateConfig === 'object') ? templateConfig : null;
      const accentColor = (tpl && /^#[0-9a-f]{3,8}$/i.test(tpl.accentColor || "")) ? tpl.accentColor : "#e30613";
      const textColor = (tpl && /^#[0-9a-f]{3,8}$/i.test(tpl.textColor || "")) ? tpl.textColor : "#ffffff";
      const fontFamily = (tpl && /^[a-z0-9\s]+$/i.test(tpl.fontFamily || "")) ? tpl.fontFamily : "Montserrat";
      const textAlign = (tpl && tpl.align === "center") ? "center" : "left";
      const domainText = (tpl && tpl.domainText) ? String(tpl.domainText).replace(/</g, "&lt;") : "www.centralgoiano.com.br";
      const badgeText = (tpl && tpl.badgeText) ? String(tpl.badgeText).replace(/</g, "&lt;") : "";
      const usarLogoCgn = !(tpl && tpl.hideCgnLogo);
      const fontQuery = encodeURIComponent(fontFamily).replace(/%20/g, "+") + ":ital,wght@0,700;0,800;0,900;1,700;1,800";

      const executablePath = await chromium.executablePath();
      browser = await puppeteer.launch({
        args: [...chromium.args, '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
        defaultViewport: { width: 1080, height: 1380, deviceScaleFactor: 1 },
        executablePath: executablePath,
        headless: chromium.headless,
      });

      const page = await browser.newPage();
      await page.setViewport({ width: 1080, height: 1380, deviceScaleFactor: 1 });

      const logoHtml = usarLogoCgn
        ? `<img class="cgn-final-logo-img" crossorigin="anonymous" src="https://blogger.googleusercontent.com/img/a/AVvXsEi4E2jKp6G8IUFdI5IlJdn0NQr1A_DlfyUe0r3RrlfS2AGJ73-6WGm65u81BwsXKg7bGVvGrysbpuTd6uiAppXhzWoPgCP89xanRbdSjUtttLCALl4PEzqbTrIxhe8c9tDwquZYMQj-pjK9ew7zRUF5qEaHoAIwgFW8Nn7mbhmuffn9JEbpqDtbqlugZIYy" />`
        : (badgeText ? `<div style="background:${accentColor};color:#fff;font-weight:900;font-size:32px;padding:12px 24px;border-radius:12px;letter-spacing:0.5px;box-shadow:0 4px 14px rgba(0,0,0,0.4)">${badgeText}</div>` : "");

      const seloEditoriaHtml = usarModoLegado
        ? ""
        : `<div class="cgn-final-category-row"><span class="cgn-final-category-pill"><span class="cgn-final-category-dot"></span>${editoriaEscapada}</span></div>`;

      const linkChamadaCard = usarModoLegado
        ? `materia completa em: ${domainText}`
        : `Leia mais em ${domainText}`;

      const htmlContent = `
      <!DOCTYPE html>
      <html lang="pt-BR">
      <head>
        <meta charset="UTF-8">
        <link href="https://fonts.googleapis.com/css2?family=${fontQuery}&display=swap" rel="stylesheet">
        <style>
          * { box-sizing: border-box; margin: 0; padding: 0; }
          body { width: 1080px; height: 1380px; background-color: #1a1a1a; font-family: '${fontFamily}', Arial, sans-serif; overflow: hidden; position: relative; -webkit-font-smoothing: antialiased; }
          #cgn-card { position: relative; width: 1080px; height: 1380px; background-color: #1a1a1a; overflow: hidden; }
          .cgn-final-bg-wrapper { position: absolute; top: 0; left: 0; width: 1080px; height: 1380px; overflow: hidden; z-index: 1; background-color: #111111; }
          .cgn-final-bg-wrapper img.bg-cover { width: 100%; height: 100%; object-fit: cover; object-position: center 22%; display: block; transform: scale(1.05); transform-origin: center center; filter: contrast(1.06) saturate(1.07); }
          .cgn-final-bg-wrapper.is-wide img.bg-cover { filter: blur(28px) brightness(0.42) saturate(1.15); transform: scale(1.12); }
          .cgn-wide-fg { display: none; position: absolute; top: 175px; left: 0; width: 1080px; height: 640px; z-index: 2; align-items: center; justify-content: center; }
          .cgn-final-bg-wrapper.is-wide + .cgn-wide-fg { display: flex; }
          .cgn-wide-fg img { width: 100%; height: 100%; object-fit: contain; filter: contrast(1.07) saturate(1.08); box-shadow: 0 12px 40px rgba(0,0,0,0.65); }
          .cgn-final-gradient-overlay { position: absolute; top: 0; left: 0; width: 1080px; height: 1380px; background: radial-gradient(circle at 12% 12%, rgba(0,0,0,0.15) 0%, rgba(0,0,0,0) 40%), linear-gradient(180deg, rgba(0,0,0,0.1) 0%, rgba(0,0,0,0) 15%, rgba(0,0,0,0) 60%, rgba(0,0,0,0.82) 82%, rgba(0,0,0,0.96) 100%); z-index: 3; }
          .cgn-final-logo-wrapper { position: absolute; top: 55px; left: 75px; z-index: 10; }
          .cgn-final-logo-img { width: 230px; height: auto; display: block; filter: drop-shadow(0px 3px 6px rgba(0, 0, 0, 0.4)); }
          .cgn-final-content-box { position: absolute; bottom: 0; left: 0; width: 1080px; padding: 0 75px 40px 75px; z-index: 5; display: flex; flex-direction: column; }
          .cgn-final-category-row { display: flex; justify-content: ${textAlign === 'center' ? 'center' : 'flex-start'}; margin-bottom: 14px; }
          .cgn-final-category-pill { display: inline-flex; align-items: center; gap: 10px; background-color: ${accentColor}; color: #ffffff; font-size: 20px; font-weight: 900; letter-spacing: 1.6px; text-transform: uppercase; padding: 8px 18px; border-radius: 6px; box-shadow: 0px 4px 14px rgba(0, 0, 0, 0.55); line-height: 1; }
          .cgn-final-category-dot { width: 8px; height: 8px; border-radius: 50%; background-color: #ffffff; display: inline-block; flex-shrink: 0; }
          .cgn-final-title { font-size: 42px; font-weight: 900; color: ${textColor}; line-height: 1.18; margin: 0 0 16px 0; letter-spacing: -0.2px; text-shadow: 0px 2px 8px rgba(0, 0, 0, 0.8); text-align: ${textAlign}; }
          .cgn-final-subtitle { font-size: 26px; font-style: italic; font-weight: 800; color: ${textColor}; line-height: 1.25; margin: 0 0 24px 0; letter-spacing: -0.2px; text-shadow: 0px 2px 8px rgba(0, 0, 0, 0.8); text-align: ${textAlign}; }
          .cgn-final-subtitle-link { color: ${accentColor}; font-style: italic; font-weight: 800; }
          .cgn-final-social-row { display: flex; align-items: center; width: 100%; margin-bottom: 18px; }
          .cgn-final-line { flex: 1; height: 2.5px; background-color: ${accentColor}; }
          .cgn-final-icons-group { display: flex; gap: 12px; padding: 0 16px; }
          .cgn-final-icon-circle { width: 30px; height: 30px; border-radius: 50%; background-color: #ffffff; display: flex; align-items: center; justify-content: center; }
          .cgn-final-icon-circle svg { fill: #000000; width: 16px; height: 16px; }
          .cgn-final-domain { text-align: center; width: 100%; font-size: 27px; font-weight: 800; color: ${textColor}; letter-spacing: 0.3px; }
        </style>
      </head>
      <body>
        <div id="cgn-card">
          <div class="cgn-final-bg-wrapper" id="bg-wrap"><img class="bg-cover" id="bg-image" src="${imagemFinalCard}" crossorigin="anonymous" /></div>
          <div class="cgn-wide-fg"><img id="fg-image" src="${imagemFinalCard}" crossorigin="anonymous" /></div>
          <div class="cgn-final-gradient-overlay"></div>
          <div class="cgn-final-logo-wrapper">${logoHtml}</div>
          <div class="cgn-final-content-box">
            ${seloEditoriaHtml}
            <h1 class="cgn-final-title">${tituloLimpo}</h1>
            <div class="cgn-final-subtitle">${subtituloLimpo} <span class="cgn-final-subtitle-link">${linkChamadaCard}</span></div>
            <div class="cgn-final-social-row">
              <div class="cgn-final-line"></div>
              <div class="cgn-final-icons-group">
                <div class="cgn-final-icon-circle"><svg viewBox="0 0 24 24"><path d="M12 2.163c3.204 0 3.584.012 4.85.07 3.252.148 4.771 1.691 4.919 4.919.058 1.265.069 1.645.069 4.849 0 3.205-.012 3.584-.069 4.849-.149 3.225-1.664 4.771-4.919 4.919-1.266.058-1.644.07-4.85.07-3.204 0-3.584-.012-4.849-.07-3.26-.149-4.771-1.699-4.919-4.92-.058-1.265-.07-1.644-.07-4.849 0-3.204.013-3.583.07-4.849.149-3.227 1.664-4.771 4.919-4.919 1.266-.057 1.645-.069 4.849-.069zm0-2.163c-3.259 0-3.667.014-4.947.072-4.358.2-6.78 2.618-6.98 6.98-.059 1.281-.073 1.689-.073 4.948 0 3.259.014 3.668.072 4.948.2 4.358 2.618 6.78 6.98 6.98 1.281.058 1.689.072 4.948.072 3.259 0 3.668-.014 4.948-.072 4.354-.2 6.782-2.618 6.979-6.98.059-1.28.073-1.689.073-4.948 0-3.259-.014-3.667-.072-4.947-.196-4.354-2.617-6.78-6.979-6.98-1.281-.059-1.69-.073-4.949-.073zm0 5.838c-3.403 0-6.162 2.759-6.162 6.162s2.759 6.163 6.162 6.163 6.162-2.759 6.162-6.163c0-3.403-2.759-6.162-6.162-6.162zm0 10.162c-2.209 0-4-1.79-4-4 0-2.209 1.791-4 4-4s4 1.791 4 4c0 2.21-1.791 4-4 4zm6.406-11.845c-.796 0-1.441.645-1.441 1.44s.645 1.44 1.441 1.44c.795 0 1.439-.645 1.439-1.44s-.644-1.44-1.439-1.44z"/></svg></div>
                <div class="cgn-final-icon-circle"><svg viewBox="0 0 24 24"><path d="M19.615 3.184c-3.604-.246-11.631-.245-15.23 0-3.897.266-4.356 2.62-4.385 8.816.029 6.185.484 8.549 4.385 8.816 3.6.245 11.626.246 15.23 0 3.897-.266 4.356-2.62 4.385-8.816-.029-6.185-.484-8.549-4.385-8.816zm-10.615 12.816v-8l8 3.993-8 4.007z"/></svg></div>
                <div class="cgn-final-icon-circle"><svg viewBox="0 0 24 24"><path d="M9 8H6v4h3v12h5V12h3.642L18 8h-4V6.333C14 5.374 14.5 5 15.5 5H18V0h-3.808C10.592 0 9 1.815 9 5.234V8z"/></svg></div>
              </div>
              <div class="cgn-final-line"></div>
            </div>
            <div class="cgn-final-domain">${domainText}</div>
          </div>
        </div>
      </body>
      </html>
      `;

      await page.setContent(htmlContent, { waitUntil: 'domcontentloaded', timeout: 25000 });

      let imagemCarregouReal = false;
      try {
        await page.waitForFunction(() => {
          const img = document.getElementById('bg-image');
          return img && img.complete && img.naturalWidth >= 250 && img.naturalHeight >= 180;
        }, { timeout: 12000 });
        imagemCarregouReal = await page.evaluate(() => {
          const img = document.getElementById('bg-image');
          const wrap = document.getElementById('bg-wrap');
          if (!img || !img.complete || img.naturalWidth < 250 || img.naturalHeight < 180) return false;
          if (wrap && img.naturalWidth && img.naturalHeight) {
            if ((img.naturalWidth / img.naturalHeight) >= 2.65) {
              wrap.classList.add('is-wide');
            }
          }
          return true;
        });
      } catch (e) {
        imagemCarregouReal = false;
      }

      if (!imagemCarregouReal) {
        console.error(`🚫 [BLOQUEIO TELA CINZA] Imagem de fundo não carregou no Puppeteer (${imagemFinalCard}) — publicação ABORTADA para não postar tela cinza!`);
        await browser.close();
        browser = null;
        return;
      }

      await new Promise(r => setTimeout(r, 1000));
      const imageBuffer = await page.screenshot({ type: 'png' });
      await browser.close();

      const fileName = `card-${Date.now()}.png`;
      const tempFilePath = path.join('/tmp', fileName);
      fs.writeFileSync(tempFilePath, imageBuffer);
      // Limpa cards antigos (>10 min) de /tmp para nunca estourar a RAM gratuita do Render!
      try {
        const agoraTmp = Date.now();
        for (const f of fs.readdirSync('/tmp')) {
          if (/^card-\d+\.png$/i.test(f) && f !== fileName) {
            const fp = path.join('/tmp', f);
            const st = fs.statSync(fp);
            if (agoraTmp - st.mtimeMs > 10 * 60000) fs.unlinkSync(fp);
          }
        }
      } catch (_) {}
      publicImageUrl = `${protocol}://${host}/temp/${fileName}`;
    }

    console.log("🤖 Gerando legenda com Gemini Oficial...");
    const textoBaseLimpo = removerConcorrentesBlogsRender(textoBaseMateria);
    let legendaFinal = await gerarLegendaGeminiOficial(removerConcorrentesBlogsRender(tituloLimpo), textoBaseLimpo, API_KEY_GEMINI, {
      usarModoLegado,
      editoria: editoriaFinal
    });

    if (!legendaFinal || legendaFinal.length < 180) {
      // Fallback jornalístico COMPLETO (3 a 4 parágrafos inteiros, NUNCA corta palavra no meio nem usa 240 chars!)
      const frases = String(textoBaseLimpo || "")
        .replace(/\s+/g, " ")
        .trim()
        .match(/[^.!?]+[.!?]+/g) || [];
      const paragrafos = [];
      let blocoAtual = "";
      let totalChars = 0;
      for (const fr of frases) {
        const fLimpa = fr.trim();
        if (!fLimpa) continue;
        if (totalChars + fLimpa.length > 1250 && paragrafos.length >= 2) break;
        blocoAtual = blocoAtual ? `${blocoAtual} ${fLimpa}` : fLimpa;
        totalChars += fLimpa.length;
        if (blocoAtual.length >= 260) {
          paragrafos.push(blocoAtual);
          blocoAtual = "";
        }
      }
      if (blocoAtual) paragrafos.push(blocoAtual);
      const corpoFallback = paragrafos.length
        ? paragrafos.join("\n\n")
        : String(textoBaseLimpo || "").slice(0, 1000).trim();
      const hashEd = '#' + String(editoriaFinal || 'Noticias').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9]/g, '');
      legendaFinal = `${corpoFallback}\n\nPara mais informações, acesse: www.centralgoiano.com.br\n\nTem uma informação ou vídeo exclusivo? Envie para o Central Goiano pelo WhatsApp (64) 9 8179-1016.\n\n#CentralGoiano #Noticias ${hashEd}`;
    }
    legendaFinal = removerConcorrentesBlogsRender(legendaFinal);

    if (IG_ACCESS_TOKEN && IG_USER_ID) {
      const mediaUrl = `https://graph.facebook.com/v21.0/${IG_USER_ID}/media`;
      const resMedia = await fetch(mediaUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          image_url: publicImageUrl,
          caption: legendaFinal,
          access_token: IG_ACCESS_TOKEN
        })
      });
      const dataMedia = await resMedia.json();

      if (dataMedia.id) {
        const creationId = dataMedia.id;
        let ready = false;
        for (let tent = 0; tent < 16; tent++) {
          await new Promise(r => setTimeout(r, 1500));
          const stR = await fetch(`https://graph.facebook.com/v21.0/${creationId}?fields=status_code&access_token=${encodeURIComponent(IG_ACCESS_TOKEN)}`);
          const stD = await stR.json().catch(() => ({}));
          if (stD.status_code === "FINISHED") { ready = true; break; }
          if (stD.status_code === "ERROR") {
            console.error("🚫 [INSTAGRAM] Container retornou ERROR — publicação abortada.");
            break;
          }
        }
        if (!ready) {
          console.error("🚫 [INSTAGRAM] Container não ficou FINISHED — publicação abortada para evitar tela cinza.");
          return;
        }

        const publishUrl = `https://graph.facebook.com/v21.0/${IG_USER_ID}/media_publish`;
        const pubRes = await fetch(publishUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ creation_id: creationId, access_token: IG_ACCESS_TOKEN })
        });
        const pubData = await pubRes.json().catch(() => ({}));
        if (pubRes.ok && pubData.id) {
          global._cgnDedupRecent.push({ conta: igCreds.id, titulo: tituloLimpo, ts: Date.now() });
          console.log("🎉 Publicado com Sucesso no Instagram! ID:", pubData.id);
        }
      }
    }
  } catch (err) {
    if (browser) await browser.close();
    console.error("❌ Erro no processamento em segundo plano:", err);
  }
}

// ============================================================================
// EXTENSÃO ADITIVA: PUBLICAÇÃO DE REELS A PARTIR DO EDITOR DE VÍDEO
// Não altera a rota /gerar-card nem a fila de publicação de cards.
// ============================================================================
const reelCors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Reel-Caption-Encoded, X-Reel-Job-Token'
};

function reelRespostaErro(res, status, error) {
  return res.status(status).set(reelCors).json({ sucesso: false, error });
}

function reelAutenticar(req, res) {
  const esperado = String(process.env.REEL_PUBLISH_SECRET || "");
  const recebido = String(req.get('X-Studio-Reel-Secret') || "");
  if (!esperado) {
    reelRespostaErro(res, 503, 'REEL_PUBLISH_SECRET não configurado no Render.');
    return false;
  }
  const a = Buffer.from(esperado);
  const b = Buffer.from(recebido);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    reelRespostaErro(res, 401, 'Autorização inválida para a rota de Reels.');
    return false;
  }
  return true;
}

function reelJobValido(req, containerId) {
  const job = reelJobs.get(String(containerId || ''));
  const supplied = String(req.get('X-Reel-Job-Token') || '');
  if (!job || !supplied || supplied !== job.token) return null;
  return job;
}

function reelLimparJobsAntigos() {
  const agora = Date.now();
  for (const [id, job] of reelJobs.entries()) {
    if (agora - job.createdAt > 60 * 60 * 1000) {
      try { if (job.filePath && fs.existsSync(job.filePath)) fs.unlinkSync(job.filePath); } catch (e) {}
      reelJobs.delete(id);
    }
  }
}

app.options('/postar-reel', (req, res) => res.status(204).set(reelCors).end());
app.options('/status-reel', (req, res) => res.status(204).set(reelCors).end());
app.options('/publicar-reel', (req, res) => res.status(204).set(reelCors).end());

app.post('/postar-reel', express.raw({ type: ['video/mp4', 'video/quicktime'], limit: '150mb' }), async (req, res) => {
  res.set(reelCors);
  if (!reelAutenticar(req, res)) return;
  reelLimparJobsAntigos();
  const token = process.env.INSTAGRAM_ACCESS_TOKEN;
  const igUserId = process.env.INSTAGRAM_ACCOUNT_ID;
  if (!token || !igUserId) return reelRespostaErro(res, 503, 'INSTAGRAM_ACCESS_TOKEN ou INSTAGRAM_ACCOUNT_ID não configurados no Render.');
  if (!Buffer.isBuffer(req.body) || req.body.length < 1024) return reelRespostaErro(res, 400, 'Envie o MP4 exportado como corpo binário da requisição.');
  if (req.body.length > 150 * 1024 * 1024) return reelRespostaErro(res, 413, 'O vídeo excede o limite de 150 MB desta rota.');
  const contentType = String(req.get('content-type') || '').split(';')[0].toLowerCase();
  if (!['video/mp4', 'video/quicktime'].includes(contentType)) return reelRespostaErro(res, 415, 'Formato não suportado. Exporte MP4 (H.264/AAC) ou MOV.');

  let caption = '';
  try { caption = decodeURIComponent(String(req.get('X-Reel-Caption-Encoded') || '')); }
  catch (e) { caption = String(req.get('X-Reel-Caption-Encoded') || ''); }
  caption = caption.slice(0, 2200);
  const extension = contentType === 'video/quicktime' ? 'mov' : 'mp4';
  const fileName = `studio-reel-${Date.now()}-${crypto.randomBytes(5).toString('hex')}.${extension}`;
  const filePath = path.join('/tmp', fileName);
  try {
    fs.writeFileSync(filePath, req.body);
    // Render publica /temp; o Meta precisa buscar o arquivo por URL HTTPS pública.
    const videoUrl = `https://${req.get('host')}/temp/${encodeURIComponent(fileName)}`;
    const version = String(process.env.META_GRAPH_API_VERSION || 'v26.0').replace(/^v?/, 'v');
    const graphForm = new URLSearchParams({
      media_type: 'REELS', video_url: videoUrl, caption, share_to_feed: 'true', access_token: token
    });
    const createResp = await fetch(`https://graph.facebook.com/${version}/${igUserId}/media`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: graphForm.toString()
    });
    const created = await createResp.json().catch(() => ({}));
    if (!createResp.ok || !created.id) {
      try { fs.unlinkSync(filePath); } catch (e) {}
      return reelRespostaErro(res, 502, created.error?.message || 'O Instagram não criou o contêiner do Reel. Verifique permissões, token e formato do vídeo.');
    }
    const jobToken = crypto.randomBytes(24).toString('hex');
    reelJobs.set(String(created.id), { token: jobToken, fileName, filePath, createdAt: Date.now(), version, igUserId });
    return res.status(202).json({ sucesso: true, containerId: String(created.id), jobToken, mensagem: 'Vídeo recebido; o Instagram está processando o Reel.' });
  } catch (err) {
    try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch (e) {}
    return reelRespostaErro(res, 502, 'Erro ao enviar o Reel: ' + (err && err.message ? err.message : 'erro desconhecido.'));
  }
});

app.get('/status-reel', async (req, res) => {
  res.set(reelCors);
  if (!reelAutenticar(req, res)) return;
  const containerId = String(req.query.containerId || '');
  const job = reelJobValido(req, containerId);
  if (!job) return reelRespostaErro(res, 404, 'Trabalho de Reel não encontrado ou token inválido/expirado.');
  const token = process.env.INSTAGRAM_ACCESS_TOKEN;
  try {
    const url = new URL(`https://graph.facebook.com/${job.version}/${encodeURIComponent(containerId)}`);
    url.searchParams.set('fields', 'status_code,status');
    url.searchParams.set('access_token', token || '');
    const statusResp = await fetch(url.toString());
    const data = await statusResp.json().catch(() => ({}));
    if (!statusResp.ok) return reelRespostaErro(res, 502, data.error?.message || 'Não foi possível consultar o processamento do Reel.');
    return res.json({ sucesso: true, status_code: data.status_code || 'IN_PROGRESS', status: data.status || '' });
  } catch (err) {
    return reelRespostaErro(res, 502, 'Erro ao consultar o status: ' + err.message);
  }
});

app.post('/publicar-reel', express.json({ limit: '20kb' }), async (req, res) => {
  res.set(reelCors);
  if (!reelAutenticar(req, res)) return;
  const containerId = String((req.body || {}).containerId || '');
  const job = reelJobValido(req, containerId);
  if (!job) return reelRespostaErro(res, 404, 'Trabalho de Reel não encontrado ou token inválido/expirado.');
  const token = process.env.INSTAGRAM_ACCESS_TOKEN;
  try {
    const statusUrl = new URL(`https://graph.facebook.com/${job.version}/${encodeURIComponent(containerId)}`);
    statusUrl.searchParams.set('fields', 'status_code,status');
    statusUrl.searchParams.set('access_token', token || '');
    const statusResp = await fetch(statusUrl.toString());
    const statusData = await statusResp.json().catch(() => ({}));
    if (!statusResp.ok) return reelRespostaErro(res, 502, statusData.error?.message || 'Não foi possível verificar o contêiner antes de publicar.');
    if (String(statusData.status_code || '').toUpperCase() !== 'FINISHED') {
      return res.status(409).json({ sucesso: false, status_code: statusData.status_code || 'IN_PROGRESS', error: 'O Instagram ainda está processando o vídeo.' });
    }
    const publishForm = new URLSearchParams({ creation_id: containerId, access_token: token || '' });
    const publishResp = await fetch(`https://graph.facebook.com/${job.version}/${job.igUserId}/media_publish`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: publishForm.toString()
    });
    const published = await publishResp.json().catch(() => ({}));
    if (!publishResp.ok || !published.id) return reelRespostaErro(res, 502, published.error?.message || 'O Instagram não confirmou a publicação do Reel.');
    try { if (job.filePath && fs.existsSync(job.filePath)) fs.unlinkSync(job.filePath); } catch (e) {}
    reelJobs.delete(containerId);
    return res.json({ sucesso: true, id: published.id, mensagem: 'Reel publicado com sucesso.' });
  } catch (err) {
    return reelRespostaErro(res, 502, 'Erro ao publicar o Reel: ' + (err && err.message ? err.message : 'erro desconhecido.'));
  }
});

app.post('/gerar-card', (req, res) => {
  const { titulo, imagemUrl } = req.body;

  if (!titulo) {
    return res.status(400).json({ error: 'Título é obrigatório' });
  }

  if (!imagemUrl || typeof imagemUrl !== 'string' || !imagemUrl.startsWith("http")) {
    return res.json({
      sucesso: false,
      mensagem: "Nenhuma imagem válida encontrada."
    });
  }

  // Responde IMEDIATAMENTE ao Apps Script
  res.json({
    sucesso: true,
    mensagem: "Processamento enfileirado com sucesso."
  });

  // Adiciona o pedido à fila de execução sequencial
  queue.push({
    body: req.body,
    protocol: req.protocol,
    host: req.get('host')
  });

  processQueue();
});

const { MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts');

const VOZES_NEURAIS_PTBR = new Set([
  'pt-BR-FranciscaNeural',
  'pt-BR-AntonioNeural',
  'pt-BR-ThalitaMultilingualNeural',
  'pt-BR-BrendaNeural',
  'pt-BR-DonatoNeural',
  'pt-BR-GiovannaNeural',
  'pt-BR-HumbertoNeural',
  'pt-BR-LeticiaNeural',
  'pt-BR-ManuelaNeural',
  'pt-BR-NicolauNeural',
  'pt-BR-ValerioNeural',
  'pt-BR-YaraNeural'
]);

app.options('/tts-neural', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.status(204).end();
});

app.post('/tts-neural', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  const texto = String((req.body && req.body.texto) || '').replace(/[*_#`<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 500);
  if (!texto) return res.status(400).json({ sucesso: false, error: 'Texto vazio.' });
  const vozReq = String((req.body && req.body.voz) || 'paulo-jovem').trim();
  const ehPauloJovem = vozReq === 'paulo-jovem';
  const voz = ehPauloJovem ? 'pt-BR-AntonioNeural' : (VOZES_NEURAIS_PTBR.has(vozReq) ? vozReq : 'pt-BR-FranciscaNeural');

  const tts = new MsEdgeTTS();
  try {
    await tts.setMetadata(voz, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const { audioStream } = tts.toStream(texto);
    const chunks = [];
    audioStream.on('data', (c) => chunks.push(c));
    audioStream.on('end', () => {
      try { tts.close(); } catch (e) {}
      const buf = Buffer.concat(chunks);
      res.json({ sucesso: true, provider: 'edge_neural', voz, mimeType: 'audio/mpeg', audioBase64: buf.toString('base64') });
    });
    audioStream.on('error', (err) => {
      try { tts.close(); } catch (e) {}
      res.status(500).json({ sucesso: false, error: err.message });
    });
  } catch (err) {
    try { tts.close(); } catch (e) {}
    res.status(500).json({ sucesso: false, error: err.message });
  }
});

// Rotas de controle de versão reversível (Backup 25/12/2026)
app.options('/modo-versao', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.status(204).end();
});

app.get('/modo-versao', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.json({
    sucesso: true,
    modoLegado25122026,
    versao: modoLegado25122026 ? '25/12/2026 (Original)' : 'Crescimento + Selo Editorial'
  });
});

app.post('/modo-versao', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const novoValor = Boolean(req.body && req.body.modoLegado25122026);
  salvarModoVersao(novoValor);
  res.json({
    sucesso: true,
    modoLegado25122026,
    versao: modoLegado25122026 ? '25/12/2026 (Original)' : 'Crescimento + Selo Editorial'
  });
});

// Apenas a rota GET adicionada para o UptimeRobot manter o Render acordado
app.get('/', (req, res) => {
  res.status(200).send("OK");
});

const PORT = process.env.PORT || 10000;
app.listen(PORT, () => {
  console.log(`Servidor rodando na porta ${PORT}`);
});
