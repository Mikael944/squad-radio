# Squad Radio 🎮📡

Ring varandra på LAN:et. Samma program på alla datorer, de hittar varandra själva.

- **Samtal och gruppsamtal** (upp till 8), volym per person, ljudet går direkt mellan datorerna
- **Speltimer** (20 min från början) som kan gälla alla i samtalet
- **Klocka** och **speltid** sedan programmet startade
- **Chatt** som sparas på varje dator och synkas, med **skärmbilder och videoklipp**
- **AI-kompis** via Ollama (`app/bot.js`), standard best_dad (sträng pappa), tar eget initiativ: @namn, /utmaning, /quiz, /lagnamn, /smeknamn, kommentar när timern tar slut, valbar personlighet. Minns spelarna (`app/memory.js`: speltid, rundor, korta anteckningar, kvällssammanfattning), varierar svaren, `/vadvetdu`. Förstår emojis. 15 personligheter inklusive en egen
- **Röstförvrängare** (AudioWorklet-tonhöjd, ljusare/mörkare) i samtal och inspelning
- **Profilbild** från datorn med zoom/flytt, delas mellan datorerna
- **Privata meddelanden** med @namn, `/clear` rensar den egna chatten, emojiväljare
- **Automatiska uppdateringar** från GitHub Releases (kontrolleras med SHA-256)
- **Röstinspelning** till WAV, bara din röst eller alla, att lägga ovanpå filmer

## Ladda ner

Gå till **[Releases](../../releases/latest)** och ladda ner `SquadRadio.zip`.
Packa upp och starta `SquadRadio.exe`. Läs `LÄS MIG.txt` första gången.

## Hur det fungerar

Varje dator kör en liten lokal server (`app/main.js`) som
- visar appen (`app/ui.html`) i ett eget Edge/Chrome-fönster på `http://localhost:47800`,
- ropar ut sig med UDP-broadcast på port 47801 och hittar de andra,
- skickar vidare meddelanden (ring, svara, lägg på, timer) till de andras program,
- sparar inspelningar som WAV i `Dokument\Squad Radio inspelningar`.

Ljudet går med WebRTC direkt mellan fönstren.

`app/updater.js` frågar `releases/latest` vid start och varje timme. En nyare `SquadRadio.exe`
laddas ner till `%LOCALAPPDATA%\Squad Radio\uppdatering`, kontrolleras mot `SquadRadio.exe.sha256`
och byts in vid nästa start eller med knappen "Uppdatera nu".

## Utveckla

```sh
npm install
npm start                    # startar och öppnar fönstret
LT_PORT=47811 LT_NO_WINDOW=1 npm start   # extra instans för test
```

Bygga exe: `node scripts/build-exe.js <node.exe för Windows i samma version>`.
En ny release byggs automatiskt vid varje push till `main`. Taggen tas från `version` i `package.json`; höj den för att få en ny version (samma version skrivs över).
