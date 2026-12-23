# LearnnTag · Connectors → GitHub App · #177

**Proposta da approvare · Admin org · 23 dicembre 2026.** Apri [index.html](index.html) direttamente dal disco con JavaScript attivo. Mantieni insieme HTML, CSS, JS e `fonts/`. La barra in alto cambia scenario. Ricaricare ripristina la scena iniziale. La navigazione laterale è solo contesto.

Testi, dati ed esiti sono fittizi. Nessun campo accetta chiavi reali. Nessun invio, persistenza o collegamento a GitHub. La sezione riguarda solo i repository. Gli strumenti aziendali restano nel Connector GitHub del catalogo.

## Frame e testo alternativo

| Scena locale                                             | PNG e testo alternativo                                                                                                                                                                                                           |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Accesso parziale](index.html?scenario=partial)          | [<img src="screenshots/partial.png" width="220" alt="Atlante Demo, ID 81042, fonte console. Un repository verificato, uno bloccato e uno con esito sconosciuto. A destra, permessi e installazione." />](screenshots/partial.png) |
| [Non configurata](index.html?scenario=empty)             | [<img src="screenshots/empty.png" width="220" alt="Nessuna App attiva. Primo salvataggio con ID ed esito della chiave di prova, accanto alla guida GitHub." />](screenshots/empty.png)                                            |
| [Sostituzione rifiutata](index.html?scenario=error)      | [<img src="screenshots/error.png" width="220" alt="ID e chiave non corrispondono. Le credenziali precedenti restano attive e la chiave non è mostrata." />](screenshots/error.png)                                                |
| [Ritorno all’ambiente](index.html?scenario=remove)       | [<img src="screenshots/remove.png" width="220" alt="Conferma di rimozione dalla console con ritorno a Levante Demo e tempi di cambio per i lavori." />](screenshots/remove.png)                                                   |
| [Fonte ambiente](index.html?scenario=env)                | [<img src="screenshots/env.png" width="220" alt="Levante Demo, ID 81016, usa le credenziali dell’ambiente. È possibile configurare la console." />](screenshots/env.png)                                                          |
| [Accesso parziale a 390 px](index.html?scenario=partial) | [<img src="screenshots/mobile.png" width="110" alt="Su mobile, fonte e azioni precedono gli esiti per repository e la guida all’installazione in colonna." />](screenshots/mobile.png)                                            |

## Prove simulate

- **Salvataggio.** Da Non configurata, scegli Coppia valida → Salva e verifica. Con 81042 ottieni accesso parziale, con 81095 zero accessi. Entrambe le coppie si salvano. La console prevale sull’ambiente se presente.
- **Installazione.** Da Accesso parziale, Installa su GitHub → Simula il rientro lascia invariati gli esiti. Riprova mostra tre accessi verificati. Senza il passaggio simulato su GitHub il blocco resta. Esc chiude il dialogo e restituisce il focus.
- **Rotazione.** Sostituisci credenziali → mantieni l’ID → prova rifiuto, timeout o errore di salvataggio. La fonte resta invariata. Riprova con Coppia valida. Entro 60 s i nuovi lavori useranno solo le nuove credenziali. Quelli attivi possono finire con le precedenti. Il mockup illustra i tempi senza eseguire lavori.
- **Ripristino.** Da Accesso parziale, Rimuovi → Conferma rimozione ripristina l’ambiente. Ripeti dopo il primo salvataggio da Non configurata per tornare alla modalità senza App di #126. Nessuna disinstallazione o modifica delle variabili.

## Revisione richiesta

Chiedere all’owner l’approvazione esplicita e datata dei nuovi frame desktop e mobile su **#148**. Prima di Ready, collegare su **#177** i frame fissati allo SHA approvato e la relativa approvazione. La conferma dei comportamenti e l’approvazione del catalogo originale non coprono questi frame. L’eccezione di #174 riguarda solo Setup.

Base visiva del 23 dicembre in `docs/design/learnntag-console/`, token e marchio da `packages/brand/`. Manrope e IBM Plex Mono locali con licenze OFL. PNG a pagina intera con Playwright e Chromium offline, tema chiaro, scala 1, viewport 1440 × 960 e 390 × 844. Verifiche automatiche su Chromium. Restano da validare lettore di schermo, altri browser e comportamento del servizio reale.
