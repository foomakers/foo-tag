# FooTag · Scheda di revisione UX

23 dicembre 2026 · [Piano e fonti](architettura-informativa.md) · [Prototipo offline](index.html)

**Solo proposta.** Conservare l’intera cartella e aprire `index.html`. I frame [#148](https://github.com/foomakers/foo-tag/issues/148) del 22 dicembre sono già approvati dal proprietario. Questa proposta non li modifica e non eredita l’approvazione. Nessuna modifica a issue, board, adoption o applicazioni.

## Ordine di revisione

L’ordine qui sotto serve al confronto grafico. Restano valide priorità, dipendenze, sequencing e stati delle card.

1. **Confronto con l’originale.** Affiancare gli [otto frame fissati da #148](https://github.com/foomakers/foo-tag/tree/afc413f6bcc4fe1d6770cf8d9b5127e623f00cd6/docs/mockups) e le destinazioni sotto. Verificare con il proprietario leggibilità della fascia di stato, posizione dei thread prima dei costi, vicinanza di Canali a Utenti e ruoli, riconoscibilità del ritorno lista/dettaglio e delle fonti in Tune. Se un frame cambia, servono nuovo riferimento immutabile e nuova approvazione. Alcune card citano ancora il commit `066399d`, #148 cita `afc413f`. Verificare gli SHA prima di usare i link per la consegna.
2. **Eccezione #174.** Ready consentito. T-1 deve produrre i frame dedicati di Slack, provider, riepilogo e rifiuto ruolo. Il proprietario deve approvarli esplicitamente **su #174 prima di qualsiasi implementazione UI del setup**. Il prototipo qui serve soltanto per discuterli. Nessun passaggio da Ready ad approvato è implicito.
3. **Copertura e accessibilità.** Mobile è una proposta separata non coperta da #148. Per una pagina scoperta vale il requisito del frame approvato prima di Ready, salvo eccezioni esplicite. Per #154 il proprietario ha già previsto i componenti brand per accesso, rifiuto e uscita. Verificare vuoti ed errori nelle rispettive card. Controllare le primitive previste nel kit (campi, dialogo, checkbox, select, indicatori, tabelle) prima della UI reale.
4. **Dati senza evidenza conclusiva.** Il catalogo degli ID modello, il modello iniziale dell’organizzazione e la coppia modello/effort per ciascun ambiente dipendono dalla configurazione. Le etichette nel prototipo sono esempi. La collocazione puntuale dei default chat org non emerge in modo univoco dai frame e dagli AC di #157. Nessun editor aggiuntivo proposto. #177 ha decisioni dell’owner (2026-12-23) su precedenza e fallback delle credenziali, rotazione e stato per repository, e un [frame approvato](https://github.com/foomakers/foo-tag/blob/7d40063adc173d629cbeb81c7d55201d4e7fbc46/docs/design/github-app-177/README.md) proprio, fuori da questa proposta. Mantenere #126 via ambiente, senza bloccarlo su #177.
5. **Verifica con persone.** Ripetere i percorsi sotto senza suggerimenti con un membro, un amministratore di canale e uno di organizzazione. Registrare primo clic, ritorni, esitazioni e risposta alla domanda “chi subirà la modifica?”. Evidenziare le differenze di interpretazione prima di accettare qualsiasi variante.

## Mappa di tracciabilità

Fonti lette con `gh` su `foomakers/foo-tag`. #122 è contesto chat P1. #148–160, #174 e #176 appartengono al lavoro P1. #161–170 e il seguito #177 restano P2. “Chat” indica un comportamento nel client, anche quando il prototipo ne mostra soltanto il contesto. I collegamenti interni alle viste amministrative presuppongono il ruolo corretto.

| Card | Dove si riconosce | Vincolo da conservare o limite della scena |
| --- | --- | --- |
| [#122](https://github.com/foomakers/foo-tag/issues/122) | Chat Slack | Ogni menzione autorizzata rinnova 24 h di default. Valutazione delle repliche con fino a 10 input precedenti, anche silenzio. Nessun controllo web. |
| [#148](https://github.com/foomakers/foo-tag/issues/148) | Tutte le viste | Otto originali approvati. Nessuna equivalenza fra esempio grafico e specifica funzionale. |
| [#149](https://github.com/foomakers/foo-tag/issues/149) | Scena Slack prima della sandbox | Chat senza repo. Per backlog chiedere il repo, attendere autorizzazione. Comandi di skill senza repo ricevono istruzioni. |
| [#150](https://github.com/foomakers/foo-tag/issues/150) | [Provider AI](index.html#providers), chat, Tune | Anthropic, OpenAI, OpenRouter. Comandi model ed effort, valori ammessi e reset. Nessun ripiego. |
| [#151](https://github.com/foomakers/foo-tag/issues/151) | [Dashboard](index.html#dashboard), Provider AI | Soglia registrata una volta all’80%. Rifiuto se la richiesta supererebbe il tetto, con data di reset. Nessun calcolo di budget nella demo. |
| [#152](https://github.com/foomakers/foo-tag/issues/152) | [Connectors](index.html#connectors) | Catalogo e letture concesse per canale. Revoca per 401 distinta da servizio indisponibile. |
| [#153](https://github.com/foomakers/foo-tag/issues/153) | [Linear](index.html#connectors/0), avvisi | Scritture esplicite, nessuna conferma per chiamata. Esito incerto visibile, risoluzione da CLI. Nessuna pagina Audit. |
| [#154](https://github.com/foomakers/foo-tag/issues/154) | Sessione scaduta, Esci, menu | Google aziendale, rifiuto dominio, tema, accesso di ritorno. Simulazione senza OAuth. |
| [#155](https://github.com/foomakers/foo-tag/issues/155) | Prova Tune → Identità chat | link, doppia conferma, unlink del richiedente e nuovo link. Nessuna concessione automatica. |
| [#156](https://github.com/foomakers/foo-tag/issues/156) | [Utenti e ruoli](index.html#users) | Solo admin org. Protezione ultimo admin, collegamento richiesto per ruolo canale. |
| [#157](https://github.com/foomakers/foo-tag/issues/157) | Provider AI, Connectors | Modifica, sostituzione con esito simulato, tetto vuoto, server HTTPS, tool e canali. Aggiunta provider nella scena Prima configurazione. |
| [#158](https://github.com/foomakers/foo-tag/issues/158) | [Canali](index.html#channels) → default | Modello, effort, sottoinsieme dei Connector. Distinguere tutti gli abilitati da lista vuota. |
| [#159](https://github.com/foomakers/foo-tag/issues/159) | Prova Tune → Apri Tune | Modello, effort e Connector del thread. Scadenza, ripristino default e nota solo se cambia qualcosa. |
| [#160](https://github.com/foomakers/foo-tag/issues/160) | Dashboard | Tutti vedono costi e avvisi generali. Solo admin org vede tutti i thread. Mese corrente in USD, senza “Spegni” né cambio periodo. |
| [#161](https://github.com/foomakers/foo-tag/issues/161) | [Canale](index.html#channels/0), Tune e chat | Repo ammessi e default facoltativo. Repo proposto richiede conferma. Tracker per repo, chiedere se incerto. |
| [#162](https://github.com/foomakers/foo-tag/issues/162) | [Ambienti](index.html#envs), Canali, Tune | Un default org. Solo configurazioni valide per nuove sandbox. Variabili non segrete. |
| [#163](https://github.com/foomakers/foo-tag/issues/163) | Scene pi e Managed Agents | Avvio su richiesta di codice. Repo e ambiente fissi, modello ed effort fissi su Managed Agents. Proxy pi di #163. |
| [#164](https://github.com/foomakers/foo-tag/issues/164) | Connectors → tool e canali | Stesse operazioni concesse in sandbox, verificate a ogni chiamata. Il prototipo non esegue tool. |
| [#165](https://github.com/foomakers/foo-tag/issues/165) | [Ambiente pi](index.html#envs/0) e chat | 0–240 minuti, default 30, 0 a fine run. Managed Agents automatico. In chat distinguere stessa sessione da nuovo commit con contesto. Timer runner separato. |
| [#166](https://github.com/foomakers/foo-tag/issues/166) | Solo chat | Patch verificata con nome e scadenza, 30 giorni di default. restore nel canale originario. Nessuna azione web. |
| [#167](https://github.com/foomakers/foo-tag/issues/167) | Ambienti → rete | none per i nuovi ambienti, allowlist con domini o open verso destinazioni pubbliche. Regole legacy invariate. |
| [#168](https://github.com/foomakers/foo-tag/issues/168) | [Plugins e Agents](index.html#plugins) | Commit fissato, aggiornamento manuale, attivazione globale o per canale. Collisioni e rimozione dal manifest da provare separatamente. |
| [#169](https://github.com/foomakers/foo-tag/issues/169) | Agents → Ambienti | pi attivo di default. Claude Code tramite API Anthropic org, build fallita e riprova. Solo attivi selezionabili. |
| [#170](https://github.com/foomakers/foo-tag/issues/170) | Provider AI → Ambienti | Riga di abbonamento gestita solo con #170. OpenCode Go per pi, nessun tetto o spesa. Esclusi piani personali Claude e ChatGPT. |
| [#174](https://github.com/foomakers/foo-tag/issues/174) | Prima configurazione → [Setup](index.html#setup) | Slack e primo provider, ripresa dal passo mancante, riepilogo, rifiuto. Consenso separato prima della UI. |
| [#176](https://github.com/foomakers/foo-tag/issues/176) | Canali → Collega canale, Accessi | Verificare nome e ID, bot presente, nuova lista vuota, attivazione entro 60 s. Accessi dal messaggio successivo. Nessuno scollegamento canale. |
| [#177](https://github.com/foomakers/foo-tag/issues/177) | Nessun comando in questa proposta | Seguito di #126 e #157, con frame approvato separato. Distinguere GitHub App per repo da GitHub Connector. Nessuna nuova gestione autorizzata qui. |

## Percorsi ripetibili

Ricaricare fra casi indipendenti. La striscia di prova cambia ruolo e scenario. Le viste amministrative sono esempi compositi degli incrementi 2 e 3.

| Prova | Passi | Esito da osservare |
| --- | --- | --- |
| Visibilità | Dashboard, poi Admin #eng e Membro. Scegliere Nessun lavoro, Dati parziali, Identità da collegare | Costo generale ancora visibile quando noto. Righe personali filtrate, zero distinto da indisponibile, invito a usare link. |
| Collegamento e accessi | Admin org → Canali → Collega canale. Provare ID errato, quindi Slack C04 o Telegram -104. Confermare il nome e aggiungere U04 o 104 | Lista inizialmente vuota. Rimozione indipendente dai ruoli. Admin #eng legge gli altri canali. |
| Ruoli | Provare a rimuovere l’unico admin e ad assegnare un canale ad Ada. Poi promuovere Marco e togliere il ruolo a Elena | Primi due casi rifiutati. Dopo la revoca Elena perde le pagine riservate, anche da URL. |
| Default e grant | Connectors → Linear → tool e canali. Canali → #eng → Personalizza senza spunte. Rientrare e scegliere Tutti gli abilitati | Nessuno e default danno risultati diversi. Il canale non rende disponibile un tool vietato. |
| Tune | Prova Tune → Apri Tune → cambiare effort, salvare, tornare al thread. Salvare senza modifiche. Ripetere con pi, Managed Agents e link scaduto | Nota con differenze solo al cambio. Due campi bloccati su pi, quattro su Managed Agents. Rifiuto senza valori se scaduto. |
| Identità | Prova Tune → unlink, conferma. Poi link, conferma web e chat. Sessione scaduta → dominio esterno → aziendale | Nessun collegamento unilaterale. Rifiuto visibile e possibilità di riprovare. |
| Configurazione | Prima configurazione → manifest → credenziali di prova. Uscire su Canali, tornare a Setup e provare una chiave rifiutata, poi valida | Ripresa al provider e riepilogo. Con Membro si vede il rifiuto. Nessuna chiamata a Slack. |
| Sandbox | Ambienti → pi → allowlist vuota, poi github.com. Plugins e Agents → Riprova. Creare un ambiente pi con OpenCode Go | Errore leggibile, correzione, stato di installazione, disponibilità in base all’agent. |

## Verifiche e limiti

- Sintassi con `node --check console.js`. Apertura via `file://` con Chromium e Playwright in modalità offline. Font locali Manrope variabile e IBM Plex Mono Latin di Fontsource, licenze OFL nella cartella fonts. Nessuna richiesta HTTP osservata. La CSP blocca connessioni e invii.
- Ispezione visiva di Dashboard, canale scuro, Tune e setup mobile. Controllo dell’ingombro orizzontale su 19 percorsi a 320, 390, 768, 1060 e 1360 px. Prove da tastiera per salto al contenuto e chiusura del dialogo con ripristino del focus. Percorsi interattivi verificati con dati fittizi, inclusi revoca, errori, salvataggi, collegamenti e stati bloccati.
- Axe con regole WCAG 2 A/AA e 2.1 A/AA in Chromium, temi chiaro e scuro, precaricamento delle risorse esterne disattivato. Nessuna violazione segnalata nelle viste controllate. Da completare con lettore di schermo, zoom, dispositivi fisici e revisione del contrasto in ogni stato. WebKit locale 2311 incompatibile con il protocollo di Playwright che richiede 2336. Nessuna certificazione WCAG o verifica Safari.
- Si tratta di scene illustrate in memoria. Cambiare scenario ricrea i presupposti della scena, ricaricare azzera i dati. Le altre pagine possono mostrare gli esempi di un’installazione già configurata durante il percorso di setup. Importi, orari, avvisi storici, eventi chat e snapshot delle sandbox sono campioni, senza sincronizzazione con un servizio. Nessun vero OAuth, firma, scadenza temporizzata, controllo server, verifica di credenziali, esecuzione o invio. Non usare dati reali. I controlli locali illustrano alcuni rifiuti, senza riprodurre le validazioni complete delle card.
- Nessun test di usabilità con utenti reali o collaudo di prodotto. Le schermate dello scenario chat espongono i passaggi tra client e web, senza proporre una replica del client nella console.
