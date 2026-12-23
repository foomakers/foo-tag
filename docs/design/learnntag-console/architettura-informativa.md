# LearnnTag · Architettura informativa della console e di Tune

**Proposta Astra per la revisione UX, 23 dicembre 2026. Nessuna nuova approvazione.**
Gli [otto frame originali](https://github.com/learnn-com/learnn-tag/tree/afc413f6bcc4fe1d6770cf8d9b5127e623f00cd6/docs/mockups) di [#148](https://github.com/learnn-com/learnn-tag/issues/148) sono già approvati dal proprietario dal 22 dicembre. Restano intatti. Una variante richiede un nuovo assenso esplicito. **Setup richiede approvazione separata su #174 prima dell’implementazione UI**, anche se la card è Ready.

[Apri il prototipo](index.html) con un browser, anche offline. [Mappa delle card, verifiche e lacune](prossimi-passi.md). Tutti i dati e gli esiti sono illustrativi. La striscia di prova permette di cambiare interprete e scena, inclusa la chat. È esterna alla console. Ricaricando si azzerano le prove.

## Piano di design prima del prototipo

Obiettivo della revisione è far riconoscere a colpo d’occhio **dove si lavora, a chi si applica un valore e chi lo può cambiare**. Da [Pair](https://github.com/foomakers/pair/tree/docs/903-fleet-design/docs/design/903-fleet-project) riprendiamo il metodo di confronto fra oggetti, percorsi, varianti, evidenze e card. Qui l’unità di lavoro è il thread. Una sola organizzazione, più istanze di chat possibili. Nessuna board, selezione globale di repository o seconda chat web.

```text
A · Inventario approvato (#148, schema ridotto)
 logo            | titolo                                 azione
 Dashboard       | servizio   thread   costo   errori
 Provider AI     | spesa                avvisi
 Ambienti        | sandbox
 Connectors      |
 Plugins e Agents|   ...modifica sotto la lista...
 Canali          |
 Utenti e ruoli  | Tune (dal thread)   prima / sandbox creata

B · Organizzazione proposta (desktop)
 [solo prova: dati illustrativi     ruolo     scenario     thread]
 LearnnTag         | Dashboard                         mese / fuso
 Dashboard         | servizio     thread       costo       errori
                   | attività nei thread                           |
 Canali            |  #eng     Revisione accesso        in corso    |
 Utenti e ruoli    |   └─ Slack    repo    ambiente     attività    |
                   | spesa per provider     | avvisi               |
 Provider AI       +-----------------------------------------------+
 Connectors        | Canali / #eng                      Salva
 Ambienti          | predefiniti chat       | accessi · ID chat
 Plugins e Agents  | repo e ambiente        | amministratori
 Setup             |
 tema · io · esci  | Tune arriva dal link personale nel thread

C · Larghezza ridotta (da validare)
 [prova: ruolo / scena]
 [logo             menu]
 [Canali / #eng        ]
 [predefiniti e fonte  ]
 [repo e ambiente      ]
 [accessi              ]
 [salva                ]

 chat Slack o Telegram          web                   chat d’origine
  ├─ tune  ── link firmato ──> identità → Tune ─────> nota se cambia
  └─ link  ── monouso ───────> conferma utente ─────> conferma account
```

**Autocritica.** Una serie di riquadri equivalenti rendeva difficile distinguere attività, regole e accessi. In B i quattro indicatori restano leggibili in una fascia unica. Prima di costi e avvisi si leggono le righe dei thread, anche quelli senza sandbox. Il rientro della risposta sotto la menzione riprende le due barre del marchio. L’ordine visivo è una proposta da confrontare con A, senza variazioni di priorità delle card. Le liste amministrative aprono un dettaglio con il nome dell’oggetto e un ritorno esplicito. In Tune si vede solo lo stato pertinente del thread. Nessuna scorciatoia dalla Dashboard aggira il link.

### Base visiva

- [Brand](../../../packages/brand/BRAND.md) e [token](../../../packages/brand/src/tokens/tokens.css). Viola primary #6D28D9 per selezione, focus e azione principale, verde secondary #047857 per esiti confermati, fondo #FAFAFC, testo #16131F, secondario #5B5670, bordo #E4E1EE. Tema scuro con gli equivalenti del kit. Simbolo originale e wordmark Manrope 800.
- Manrope per interfaccia e contenuti, IBM Plex Mono per comandi, ID tecnici e percorsi. Titolo 28–32 px, sezioni 18, corpo 14–16, metadati 13. Testi a sinistra, valori monetari tabulari a destra. Griglia su 1 rem, angoli Card 1 rem, Button 0,5 rem. Callout con bordo e messaggio testuale. Controlli HTML locali che riproducono la gerarchia del kit, senza estenderlo nel prodotto.
- Menu laterale di circa 15 rem, spazio centrale fluido, due colonne quando leggibili. Su mobile menu espandibile, dati per riga con etichette ripetute e azione vicina. Nessun movimento necessario alla comprensione.

## Confini e fonti

Il [PRD locale §5–9](../../../.pair/adoption/product/PRD.md) distingue il POC Slack e CLI dell’[adozione UX](../../../.pair/adoption/tech/ux-ui.md) dalla console prevista. Le regole di lingua, comandi deterministici in inglese, progress unico ed esito verificato restano valide. L’iniziativa #145 segue #129, prima #146 (P1), poi #147 (P2). Questa vista composita esplora gli incrementi previsti, senza attribuirli alla release corrente. In prodotto le pagine non consegnate restano nascoste (#154).

Per i comportamenti valgono gli AC delle issue e le [decisioni del 23 dicembre](../../../.pair/adoption/decision-log/). Dove l’appendice del PRD elenca ancora dubbi già risolti, vale la scelta del proprietario. I numeri, il catalogo esemplificativo e i testi di #148 non stabiliscono regole. Il prototipo non modifica PRD, decisioni, mockup o tracker.

## Oggetti e percorsi

1. **Accesso e setup**. Google aziendale verificato, sessione di 8 ore, rientro sulla pagina locale dopo l’accesso. Nessun ruolo amministrativo implicito. Primo accesso registrato, primi amministratori da configurazione una volta sola. Per l’admin org con installazione incompleta la home è il primo passo mancante. Slack da manifest, verifica del bot e degli scope, signing secret verificato inizialmente per formato, poi alla prima richiesta firmata. Primo provider con la stessa scheda di Provider AI, quindi riepilogo. La configurazione esistente conta, quella della console prevale per #174. Solo Telegram configurato via ambiente soddisfa il passo chat. Le altre pagine restano raggiungibili.
2. **Dashboard**. Lettura al caricamento. Stato di client e storage, thread in corso, in coda o bloccati, mese civile Europe/Rome in USD, soglia 80%, avvisi e operazioni fallite o incerte nelle ultime 24 ore. Niente selettore temporale, arresto sandbox o riconciliazione web. Dato mancante distinto da zero. Nessuna barra senza tetto. Abbonamento separato senza importo. Lo stato degradato nomina il client.
3. **Canali**. Istanza e canale identificano il contesto. Collegamento per ID con bot già presente, verifica del nome, conferma. Lista accessi inizialmente vuota, nessun repository obbligatorio. L’accesso esplicito è distinto dal ruolo admin. Nel dettaglio separare default delle risposte, scelte per il codice e accessi. Gli admin di canale sono mostrati qui e gestiti in Utenti e ruoli. Nessuna rimozione del collegamento canale.
4. **Utenti e ruoli**. Account Google e identità chat sono distinti. Un solo collegamento per lato nel workspace. Il comando `link` produce un link monouso di 10 minuti. Dopo Google, conferma web dell’identità chat e conferma in chat dell’account Google da parte del richiedente. Anche `unlink` si conferma in chat dal richiedente, invalida i tentativi pendenti e preserva ruoli e accessi. Per ricollegare si ripete l’intero percorso. Nessun invito o scollegamento dalla tabella.
5. **Provider AI e Connectors**. Chiavi centrali solo in sostituzione, al massimo ultime quattro cifre o caratteri per #157. Un rifiuto conserva il valore precedente. Modelli ammessi e tetto mensile per provider. Nessun ripiego automatico. Il limite considera anche il costo massimo della richiesta, uguaglianza consentita. I limiti run, job e giorno restano. Per ogni Connector scegliere strumenti e canali. Scritture spente inizialmente, abilitate esplicitamente per tool, registrate prima della chiamata senza conferma per azione. Una scrittura incerta non idempotente non si ripete. Niente cancellazione o archiviazione nel catalogo.
6. **Ambienti e Plugins e Agents**. Ambiente per le prossime sandbox, con agent, provider, modello, effort, script, variabili non segrete, rete e inattività. Default org unico. Solo agent attivi selezionabili, Managed Agents senza installazione. Marketplace git fissato a commit, aggiornamento manuale, plugin inizialmente spenti. Le skill del repo prevalgono. I grant dei Connector dipendono dal canale, ricontrollati a ogni chiamata. Le credenziali rimangono nel servizio.
7. **Tune**. In chat si scrive `tune`. Link personale riutilizzabile per 10 minuti solo per quel thread. Sessione, identità collegata e accesso ricontrollati anche al salvataggio. Se serve, completare `link` e riaprire il link. Rifiuto senza mostrare dati, ripartire da `tune`. Una modifica produce una nota con autore e differenze alla prossima risposta utile secondo l’ordine del thread. Nessuna nota a parità di valori. Ultimo salvataggio prevale.

### Visibilità e provenienza

| Superficie | Membro | Admin canale | Admin org |
| --- | --- | --- | --- |
| Stato, costi e avvisi generali | lettura | lettura | lettura |
| Lavoro e anomalie legate a thread | avviati o con input al bot | stessa regola | tutti |
| Canali, default e accessi | lettura | modifica solo i propri | modifica tutti e collega |
| Ruoli, setup, provider, Connector, ambienti, plugin e agent | escluso | escluso | gestione |
| Tune | link personale e accesso al canale | stessi controlli | stessi controlli |

Senza identità collegata il membro vede l’indicazione per `link` al posto delle righe personali. Il ruolo è verificato a ogni richiesta. Un account privo del collegamento sul client non può ricevere quel ruolo di canale. L’ultimo admin org resta protetto.

- **Chat**. Modello ed effort per campo, thread → canale → org. Triage sul default org. Effort assente segue il provider. Comandi `model` e `effort`, con `default` per azzerare. Connector del thread oppure selezione canale oppure tutti gli abilitati sul canale, sempre intersecati con gli abilitati. Lista esplicitamente vuota significa nessuno. Nessun default org di Connector.
- **Codice**. Stessa precedenza per l’ambiente. Provider dell’ambiente, override di modello ed effort del thread dove ammessi, altrimenti default ambiente. Un solo repo autorizzato per thread. Con sandbox creata, repo e ambiente fissi. Su pi modello ed effort cambiano dal prossimo run, su Managed Agents restano fissi. Un avvio fallito non blocca la scelta. Il solo abbonamento previsto è OpenCode Go per pi nell’ambiente, escluso da chat e override di modello.
- **Contesto chat**. Menzione autorizzata sempre gestita, rinnova il seguito per 24 ore di default (#122). Risposte ordinarie valutate solo se idonee, silenzio quando non c’è contributo utile. Note `//` escluse. Senza repo si può rispondere senza sandbox. Per backlog si chiede quale repo, poi il tracker se non dichiarato. Mai riusare la risposta di un altro repo. Per codice usare quello nominato o il default annunciato, altrimenti proposta da confermare dal richiedente o admin canale. Senza autorizzazione o GitHub App niente avvio.

## Percorso accessibile da validare

Con Tab raggiungere “Vai al contenuto”, poi il titolo e il primo controllo. Tornare al menu e aprire Canali, scegliere una riga, leggere origine e permessi, cambiare un valore consentito. Nel dialogo di collegamento provare Tab, Maiusc+Tab, Escape e ritorno al pulsante. Nella scena chat seguire il link Tune, verificare valori bloccati anche come testo e ascoltare l’esito. Controllare ordine dei titoli, nomi, focus evidente, contrasto AA nei due temi, zoom, larghezza 320 px e riduzione del movimento. Ripetere con membro, dati assenti e rifiuto. Scenari e limiti nella [scheda di revisione](prossimi-passi.md).
