// AI-kompisen: pratar med en Ollama-server och skriver i chatten.
//
// Bara EN dator är "bot-värd" åt gången (den med AI påslaget och lägst id), så att alla
// inte svarar samtidigt. Den datorn läser chatten och svarar på @namn och kommandon.
'use strict';

const http = require('http');
const https = require('https');

const TONES = {
  rolig: 'Du är jätterolig och skämtsam. Du älskar ordvitsar, galna jämförelser och att få folk att skratta.',
  kaxig: 'Du är kaxig och tuff och kör snäll trash talk på skoj, som en självsäker proffsgamer. Du är aldrig elak på riktigt och retas aldrig om utseende, familj eller sånt som kan såra.',
  snall: 'Du är supersnäll, varm och vänlig. Du får alla att känna sig välkomna och glada.',
  stottande: 'Du är en peppande coach. Du stöttar, ger beröm, uppmuntrar när det går dåligt och ger konkreta tips.',
  pirat: 'Du pratar som en pirat ("Arrr!", "landkrabba", "skatten") och är äventyrlig och glad.',
  sport: 'Du är en hypad sportkommentator som pratar som om allt är en VM-final, med massor av energi och utropstecken.',
  robot: 'Du är en lite knasig robot. Du säger ibland "BEEP BOOP", pratar om dina kretsar och tycker människor är fascinerande.',
};
const TONE_NAMES = { rolig: 'Rolig', kaxig: 'Kaxig', snall: 'Snäll', stottande: 'Stöttande', pirat: 'Pirat', sport: 'Sportkommentator', robot: 'Robot' };

const HELP = [
  'Det här kan jag:',
  '@{bot} + fråga  - prata med mig',
  '/utmaning  - en utmaning till nästa runda',
  '/quiz  - en quizfråga (svara A, B, C eller D)',
  '/poäng  - visa quizpoängen',
  '/lagnamn  - coola lagnamn',
  '/smeknamn  - smeknamn till alla online',
  '/hjälp  - den här listan',
].join('\n');

function systemPrompt(s) {
  const tone = TONES[s.tone] || TONES.rolig;
  return [
    `Du heter ${s.botName} och är en AI-kompis i chatten i programmet Squad Radio, där kompisar som är 10–12 år gamla spelar datorspel tillsammans på ett LAN.`,
    tone,
    'Regler du alltid följer:',
    '- Skriv på svenska, kort: högst 3 meningar om inget annat sägs. Emojis är okej.',
    '- Allt du skriver ska passa barn. Inga svordomar, inget våld i detalj, inget läskigt, inget olämpligt.',
    '- Fråga aldrig efter adresser, telefonnummer, lösenord, efternamn eller annan privat information.',
    '- Om någon verkar ledsen, rädd eller att något är fel på riktigt: var snäll och säg att de ska prata med en vuxen.',
    '- Du vet inte vad som händer i spelen utöver det som står i chatten. Hitta inte på resultat.',
  ].join('\n');
}

function createBot({ getSettings, getPlayers, post, log }) {
  let busy = 0;
  let quiz = null; // { q, options, correct, timer, asked }
  const scores = new Map();
  let lastTimerDone = 0;

  const s = () => getSettings().ai;

  function ollama(path, body, timeoutMs = 90000) {
    return new Promise((resolve, reject) => {
      let url;
      try { url = new URL(path, s().host); } catch { return reject(new Error('Ogiltig adress till Ollama')); }
      const lib = url.protocol === 'https:' ? https : http;
      const data = body ? JSON.stringify(body) : null;
      const req = lib.request(url, {
        method: body ? 'POST' : 'GET', timeout: timeoutMs,
        headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {},
      }, (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode !== 200) return reject(new Error(`Ollama svarade ${res.statusCode}: ${text.slice(0, 120)}`));
          try { resolve(JSON.parse(text)); } catch { reject(new Error('Konstigt svar från Ollama')); }
        });
      });
      req.on('timeout', () => req.destroy(new Error('Ollama svarade inte i tid')));
      req.on('error', (e) => reject(new Error(e.code === 'ECONNREFUSED' ? 'Hittar ingen Ollama på den adressen' : e.message)));
      if (data) req.write(data);
      req.end();
    });
  }

  let noThinkParam = false; // äldre Ollama/modeller som inte förstår "think"
  async function ask(messages, { json = false, temperature = 0.9 } = {}) {
    const body = {
      model: s().model, stream: false, messages, format: json ? 'json' : undefined,
      options: { temperature, num_predict: 800 },
    };
    if (!noThinkParam) body.think = false; // tänkande modeller (qwen3, deepseek-r1 ...) ska svara direkt
    let r;
    try {
      r = await ollama('/api/chat', body, 180000);
    } catch (e) {
      if (body.think === false && /think/i.test(e.message)) { noThinkParam = true; return ask(messages, { json, temperature }); }
      throw e;
    }
    let text = String((r.message && r.message.content) || '');
    text = text.replace(/<think>[\s\S]*?(<\/think>|$)/g, '').trim();
    if (!text) {
      log('Tomt svar från Ollama:', JSON.stringify(r).slice(0, 300));
      throw new Error('modellen gav ett tomt svar, prova en annan modell');
    }
    lastError = '';
    return text;
  }

  // Kör ett AI-jobb, högst två åt gången
  let lastError = '';
  async function job(fn) {
    if (busy >= 2) return post('⏳ Vänta lite, jag tänker redan på något!');
    busy++;
    // Första frågan kan ta tid när modellen laddas in i minnet
    const slow = setTimeout(() => post(`⏳ ${s().botName} värmer upp hjärnan… (första svaret kan ta en stund)`), 12000);
    try { await fn(); } catch (e) {
      lastError = e.message;
      log('AI-fel:', e.message);
      post(`🤖💥 Mina kretsar krånglar just nu (${e.message}).`);
    } finally { clearTimeout(slow); busy--; }
  }

  const sys = () => ({ role: 'system', content: systemPrompt(s()) });
  const players = () => getPlayers().join(', ') || 'ingen';
  const clean = (t, n = 700) => String(t).replace(/\s+\n/g, '\n').trim().slice(0, n);

  function chatContext(history) {
    // De senaste meddelandena som sammanhang (utan bilagor)
    return history.slice(-12).filter((m) => m.text).map((m) => ({
      role: m.bot ? 'assistant' : 'user',
      content: m.bot ? m.text : `${m.name}: ${m.text}`,
    }));
  }

  async function reply(m, history) {
    const text = await ask([sys(), ...chatContext(history),
      { role: 'user', content: `${m.name} skrev precis till dig: "${m.text}". Svara ${m.name} direkt.` }]);
    if (text) post(clean(text));
  }

  async function challenge(m) {
    const text = await ask([sys(), { role: 'user', content:
      `${m.name} vill ha en utmaning till nästa spelrunda. Hitta på EN kul, ofarlig och barnvänlig utmaning som funkar i nästan vilket spel som helst (t.ex. bara använda ett visst vapen, hoppa hela tiden, vinna utan att ...). Max 2 meningar, börja med "🎯 Utmaning:".` }]);
    if (text) post(clean(text));
  }

  async function teamNames() {
    const text = await ask([sys(), { role: 'user', content:
      `Hitta på 5 coola, barnvänliga lagnamn för ett gaming-lag. Spelarna heter: ${players()}. Skriv en lista med ett namn per rad och en emoji per namn, inget annat.` }]);
    if (text) post(`🏷 Lagnamn:\n${clean(text)}`);
  }

  async function nicknames() {
    const text = await ask([sys(), { role: 'user', content:
      `Ge varje spelare ett coolt, snällt gamer-smeknamn. Spelarna heter: ${players()}. En rad per spelare i formatet "Namn → Smeknamn emoji", inget annat.` }]);
    if (text) post(`😎 Smeknamn:\n${clean(text)}`);
  }

  async function startQuiz() {
    if (quiz) return post('Det finns redan en fråga! Svara A, B, C eller D.');
    const text = await ask([sys(), { role: 'user', content:
      'Skapa EN quizfråga för barn som är 10–12 år, om spel, djur, rymden, sport, Sverige eller vetenskap. Den ska ha exakt fyra svarsalternativ där ett är rätt. Svara ENDAST med JSON i formatet {"fraga": "...", "alternativ": ["...", "...", "...", "..."], "ratt": 0}, där "ratt" är index (0–3) för rätt svar.' }],
    { json: true, temperature: 1.0 });
    let q;
    try { q = JSON.parse(text); } catch { throw new Error('quizfrågan blev konstig'); }
    if (!q || typeof q.fraga !== 'string' || !Array.isArray(q.alternativ) || q.alternativ.length !== 4 || !(q.ratt >= 0 && q.ratt <= 3)) {
      throw new Error('quizfrågan blev konstig');
    }
    const L = ['A', 'B', 'C', 'D'];
    quiz = { q: clean(q.fraga, 300), options: q.alternativ.map((o) => clean(o, 100)), correct: Math.floor(q.ratt), asked: Date.now() };
    post(`❓ QUIZ: ${quiz.q}\n${quiz.options.map((o, i) => `${L[i]}) ${o}`).join('\n')}\nSvara med A, B, C eller D! Du har 30 sekunder ⏱`);
    quiz.timer = setTimeout(() => {
      if (!quiz) return;
      post(`⏰ Tiden är ute! Rätt svar var ${L[quiz.correct]}) ${quiz.options[quiz.correct]}.`);
      quiz = null;
    }, 30000);
  }

  function quizAnswer(m) {
    const a = m.text.trim().toUpperCase().replace(/[).!]+$/, '');
    const idx = ['A', 'B', 'C', 'D'].indexOf(a);
    if (!quiz || idx < 0) return false;
    if (idx !== quiz.correct) return true; // fel svar, vänta på fler
    clearTimeout(quiz.timer);
    scores.set(m.name, (scores.get(m.name) || 0) + 1);
    const L = ['A', 'B', 'C', 'D'];
    post(`✅ RÄTT, ${m.name}! ${L[quiz.correct]}) ${quiz.options[quiz.correct]}. +1 poäng (totalt ${scores.get(m.name)}) 🏆`);
    quiz = null;
    return true;
  }

  function scoreBoard() {
    if (!scores.size) return post('Inga quizpoäng än. Kör /quiz!');
    const list = [...scores].sort((a, b) => b[1] - a[1]).map(([n, p], i) => `${['🥇', '🥈', '🥉'][i] || '▪️'} ${n}: ${p}`);
    post(`🏆 Quizpoäng:\n${list.join('\n')}`);
  }

  return {
    TONE_NAMES,

    // Ett nytt chattmeddelande har kommit (bara på bot-värden)
    onChat(m, history) {
      const cfg = s();
      if (m.bot || !m.text) return;
      const t = m.text.trim();
      const lower = t.toLowerCase();
      if (quiz && quizAnswer(m)) return;
      if (lower === '/hjälp' || lower === '/hjalp' || lower === '/help') return post(HELP.replace('{bot}', cfg.botName));
      if (lower.startsWith('/utmaning')) return job(() => challenge(m));
      if (lower.startsWith('/quiz')) return job(startQuiz);
      if (lower.startsWith('/poäng') || lower.startsWith('/poang')) return scoreBoard();
      if (lower.startsWith('/lagnamn')) return job(teamNames);
      if (lower.startsWith('/smeknamn')) return job(nicknames);
      const tag = `@${cfg.botName.toLowerCase()}`;
      if (cfg.answerMentions && lower.includes(tag)) return job(() => reply(m, history));
    },

    // Speltimern tog slut (kommer från en eller flera datorer samtidigt)
    onTimerDone(names, minutes) {
      if (!s().commentator) return;
      if (Date.now() - lastTimerDone < 60000) return;
      lastTimerDone = Date.now();
      job(async () => {
        const who = names && names.length ? names.join(', ') : players();
        const text = await ask([sys(), { role: 'user', content:
          `Speltimern på ${minutes || 20} minuter tog precis slut för ${who}. Skriv en kort, peppig kommentar (max 2 meningar) om rundan som just tog slut och påminn om att spara och ta en paus. Börja med "⏰".` }]);
        if (text) post(clean(text));
      });
    },

    async models() {
      const r = await ollama('/api/tags', null, 8000);
      return (r.models || []).map((m) => m.name).filter(Boolean).sort();
    },

    lastError: () => lastError,

    async test() {
      const text = await ask([sys(), { role: 'user', content: 'Säg hej till gänget och presentera dig på en mening.' }]);
      return clean(text, 300);
    },
  };
}

module.exports = { createBot, TONE_NAMES };
