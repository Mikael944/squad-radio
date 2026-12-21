// AI-kompisens minne: statistik och korta anteckningar om varje spelare,
// plus en löpande sammanfattning av kvällen. Sparas i en fil på bot-värdens dator.
'use strict';

const fs = require('fs');

const MAX_NOTES = 8;
const today = () => new Date().toLocaleDateString('sv-SE'); // 2026-12-21
// Sånt som inte får sparas: siffror som ser ut som telefonnummer, adresser, lösenord m.m.
const PRIVATE = /\d{4,}|@|adress|gatan|vägen|telefon|mobilnummer|lösen|password|personnummer|efternamn|bor på|skolan heter/i;

function createMemory(file, log) {
  let data = { players: {}, summary: { date: '', text: '' } };
  try { data = { ...data, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch { /* nytt minne */ }

  let saveTimer = null;
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try { fs.writeFileSync(file, JSON.stringify(data, null, 1)); } catch (e) { log('Kunde inte spara minnet:', e.message); }
    }, 1000);
  }

  const key = (name) => String(name || '').trim().toLowerCase();
  function player(name) {
    const k = key(name);
    if (!k) return null;
    if (!data.players[k]) {
      data.players[k] = { name, firstSeen: Date.now(), lastSeen: Date.now(), days: {}, totalMin: 0, msgs: 0, rounds: 0, quiz: 0, notes: [], sinceNotes: 0 };
    }
    data.players[k].name = name;
    return data.players[k];
  }

  // Senaste meddelanden per spelare (bara i minnet), används när anteckningarna uppdateras
  const recent = new Map();

  function fmtMin(min) {
    if (min < 60) return `${min} min`;
    const h = Math.floor(min / 60), m = min % 60;
    return m ? `${h} h ${m} min` : `${h} h`;
  }
  function since(ts) {
    const d = Math.round((Date.now() - ts) / 86400000);
    return d <= 0 ? 'idag' : d === 1 ? 'igår' : `för ${d} dagar sedan`;
  }

  return {
    // Varje minut: räkna speltid för dem som är online
    tickPresence(names) {
      const d = today();
      for (const n of names) {
        const p = player(n);
        if (!p) continue;
        p.days[d] = (p.days[d] || 0) + 1;
        p.totalMin += 1;
        p.lastSeen = Date.now();
        // Spara bara de senaste 60 dagarna
        const keys = Object.keys(p.days);
        if (keys.length > 60) for (const k of keys.sort().slice(0, keys.length - 60)) delete p.days[k];
      }
      if (names.length) save();
    },

    onMessage(name, text) {
      const p = player(name);
      if (!p) return 0;
      p.msgs += 1;
      p.sinceNotes += 1;
      const list = recent.get(key(name)) || [];
      list.push(String(text).slice(0, 200));
      if (list.length > 30) list.shift();
      recent.set(key(name), list);
      save();
      return p.sinceNotes;
    },
    recentOf(name) { return recent.get(key(name)) || []; },

    addRound(name) { const p = player(name); if (p) { p.rounds += 1; save(); } },
    addQuiz(name) { const p = player(name); if (p) { p.quiz += 1; save(); return p.quiz; } return 0; },

    notesOf(name) { const p = data.players[key(name)]; return p ? p.notes : []; },
    setNotes(name, notes) {
      const p = player(name);
      if (!p) return;
      p.notes = (notes || [])
        .map((n) => String(n).replace(/\s+/g, ' ').trim().slice(0, 90))
        .filter((n) => n.length > 2 && !PRIVATE.test(n))
        .slice(0, MAX_NOTES);
      p.sinceNotes = 0;
      save();
    },

    // Kort beskrivning av en spelare för AI:n
    describe(name) {
      const p = data.players[key(name)];
      if (!p) return `${name}: ny spelare, vet inget än.`;
      const daysPlayed = Object.keys(p.days).length;
      const parts = [
        `spelat ${fmtMin(p.days[today()] || 0)} idag`,
        `${fmtMin(p.totalMin)} totalt under ${daysPlayed} dag${daysPlayed === 1 ? '' : 'ar'}`,
        p.rounds ? `${p.rounds} timerrundor` : '',
        p.quiz ? `${p.quiz} rätta quizsvar` : '',
      ].filter(Boolean);
      const notes = p.notes.length ? ` Det du vet: ${p.notes.join('; ')}.` : '';
      return `${p.name}: ${parts.join(', ')}.${notes}`;
    },

    // Till /vadvetdu och inställningarna
    report(name) {
      const p = data.players[key(name)];
      if (!p) return null;
      const daysPlayed = Object.keys(p.days).length;
      return {
        name: p.name,
        stats: `${fmtMin(p.days[today()] || 0)} idag · ${fmtMin(p.totalMin)} totalt · ${daysPlayed} dag${daysPlayed === 1 ? '' : 'ar'} · ${p.rounds} rund${p.rounds === 1 ? 'a' : 'or'} · ${p.quiz} quizpoäng · senast ${since(p.lastSeen)}`,
        notes: p.notes.slice(),
      };
    },
    list() {
      return Object.values(data.players).sort((a, b) => b.lastSeen - a.lastSeen).map((p) => this.report(p.name));
    },
    forget(name) {
      delete data.players[key(name)];
      recent.delete(key(name));
      save();
    },

    // Kvällens sammanfattning (nollställs varje ny dag)
    summary() { return data.summary.date === today() ? data.summary.text : ''; },
    setSummary(text) { data.summary = { date: today(), text: String(text).slice(0, 900) }; save(); },
  };
}

module.exports = { createMemory };
