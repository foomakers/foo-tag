const { chromium } = require(require.resolve('@playwright/test', { paths: ['./apps/website'] }))
const fs = require('node:fs')
const { pathToFileURL } = require('node:url')
const assert = require('node:assert/strict')
const root = 'docs/design/learnntag-console'
const output = root + '/screenshots'
fs.mkdirSync(output, { recursive: true })
const cases = [
  // PNG, vista iniziale, descrizione, scenario, ruolo, interazioni
  ['dashboard', 'dashboard', 'Stato e attività dei thread sopra costi e avvisi'],
  ['dashboard-member', 'dashboard', 'Vista personale del membro con spesa condivisa', 'base', 2],
  [
    'dashboard-empty',
    'dashboard',
    'Nessun thread attivo e spesa del mese ancora visibile',
    'empty',
    2,
  ],
  ['dashboard-partial', 'dashboard', 'Dati parziali e servizio degradato', 'error'],
  [
    'dashboard-link',
    'dashboard',
    'Invito a collegare l’identità per i thread personali',
    'guest',
    2,
  ],
  ['channels', 'channels', 'Canali Slack e Telegram con repository, ambienti e Connector'],
  ['channel', 'channels/0', 'Default di #eng, opzioni per il codice e lista accessi'],
  [
    'channel-custom',
    'channels/0',
    'Admin del canale con selezione personalizzata vuota',
    'base',
    1,
    'mode=Personalizza',
  ],
  ['channel-read', 'channels/0', 'Dettaglio del canale in sola lettura', 'base', 2],
  [
    'channel-verify',
    'channels',
    'Nome del canale Slack verificato prima della conferma',
    'base',
    0,
    'linkChannel lookup',
  ],
  [
    'channel-empty',
    'channels',
    'Nuovo canale senza accessi espliciti',
    'base',
    0,
    'linkChannel lookup confirmChannel',
  ],
  ['users', 'users', 'Account chat e ruoli assegnati agli utenti'],
  [
    'user-guard',
    'users/0',
    'Rifiuto della rimozione dell’ultimo amministratore',
    'base',
    0,
    '!org roles',
  ],
  ['providers', 'providers', 'Modelli, stato e tetti dei provider, abbonamento separato'],
  ['provider', 'providers/0', 'Modelli ammessi e tetto mensile di Anthropic'],
  [
    'provider-error',
    'providers/0',
    'Sostituzione della chiave rifiutata',
    'base',
    0,
    'key=Rifiutata provider',
  ],
  ['subscription', 'providers/3', 'OpenCode Go riservato agli ambienti pi'],
  ['connectors', 'connectors', 'Catalogo dei Connector e canali abilitati'],
  ['connector', 'connectors/0', 'Permessi di lettura e scrittura di Linear per canale'],
  ['envs', 'envs', 'Ambiente predefinito e spegnimento di pi e Managed Agents'],
  ['env', 'envs/0', 'Configurazione pi, rete e inattività'],
  [
    'env-network',
    'envs/0',
    'Errore di rete per allowlist senza domini',
    'base',
    0,
    'network=allowlist domains: env',
  ],
  [
    'env-subscription',
    'envs/new',
    'Selezione di OpenCode Go per un nuovo ambiente pi',
    'base',
    0,
    'provider=OpenCode_Go',
  ],
  ['plugins', 'plugins', 'Marketplace, plugin e riprova dopo la build fallita di Claude Code'],
  ['plugin', 'plugins/1', 'Attivazione del pacchetto sui canali scelti'],
  ['thread', 'thread', 'Scena Slack con risposta senza sandbox e link personale a Tune', 'chat', 2],
  ['thread-pi', 'thread', 'Scena Telegram con sandbox pi e link a Tune', 'pi', 2],
  [
    'identity',
    'thread',
    'Conferma web dell’identità Slack dopo lo scollegamento',
    'chat',
    2,
    'unlink confirmUnlink identity',
  ],
  [
    'identity-chat',
    'thread',
    'Seconda conferma in chat dell’account Google',
    'chat',
    2,
    'unlink confirmUnlink identity confirmWeb',
  ],
  [
    'tune',
    'thread',
    'Valori del thread prima della sandbox e relative fonti',
    'chat',
    2,
    'openTune',
  ],
  ['tune-pi', 'thread', 'Repository e ambiente bloccati su pi', 'pi', 2, 'openTune'],
  ['tune-managed', 'thread', 'Quattro campi bloccati su Managed Agents', 'managed', 2, 'openTune'],
  ['tune-expired', 'thread', 'Link scaduto senza dati del thread', 'expired', 2, 'openTune'],
  ['login', 'dashboard', 'Accesso Google simulato dopo la scadenza della sessione', 'login', 2],
  [
    'login-denied',
    'dashboard',
    'Dominio esterno rifiutato con possibilità di riprovare',
    'login',
    2,
    'domain=Dominio_esterno login',
  ],
  ['setup-slack', 'setup', 'Manifest Slack e verifica delle credenziali simulate', 'fresh'],
  [
    'setup-provider',
    'setup',
    'Primo provider con Slack già configurato',
    'fresh',
    0,
    'key=Valida secret=Formato_valido slack',
  ],
  [
    'setup-summary',
    'setup',
    'Riepilogo dopo i due salvataggi simulati',
    'fresh',
    0,
    'key=Valida secret=Formato_valido slack key=Valida firstProvider',
  ],
  ['setup-denied', 'setup', 'Rifiuto per un membro sul percorso riservato al setup', 'fresh', 2],
]
async function run() {
  const browser = await chromium.launch({
    args: [
      '--disable-gpu',
      '--disable-partial-raster',
      '--num-raster-threads=1',
      '--run-all-compositor-stages-before-draw',
    ],
  })
  try {
    const page = await browser.newPage({
      offline: true,
      viewport: { width: 1440, height: 960 },
      deviceScaleFactor: 1,
      locale: 'it-IT',
      timezoneId: 'Europe/Rome',
    })
    const errors = []
    page.on('pageerror', e => errors.push(String(e)))
    page.on('request', r => {
      if (/^https?:/.test(r.url())) errors.push(r.url())
    })
    page.on('console', m => {
      if (m.type() === 'error') errors.push(m.text())
    })
    page.setDefaultTimeout(3500)
    for (const [id, path, desc, scene = 'base', role = 0, steps = ''] of cases) {
      await page.goto('about:blank')
      await page.goto(pathToFileURL(root + '/index.html').href)
      if (role) await page.selectOption('#role', { index: role })
      if (scene !== 'base') await page.selectOption('#scene', scene)
      if ((await page.evaluate(() => location.hash)) !== '#' + path)
        await page.goto(pathToFileURL(root + '/index.html').href + '#' + path)
      for (const action of steps.split(' ').filter(Boolean)) {
        const [field, value] = action.split(/[=:]/)
        if (action.includes('='))
          await page.selectOption('[name="' + field + '"]', { label: value.replaceAll('_', ' ') })
        else if (action.includes(':')) await page.fill('[name="' + field + '"]', value)
        else if (action.startsWith('!')) await page.uncheck('[name="' + action.slice(1) + '"]')
        else await page.click('[data-act="' + action + '"]')
      }
      await page.mouse.move(0, 0)
      await page.evaluate(async () => {
        window.scrollTo(0, 0)
        await document.fonts.ready
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
      })
      const meta = await page.evaluate(() => {
        const $ = s => document.querySelector(s)
        const y = Math.ceil($('#review').getBoundingClientRect().bottom)
        return {
          sceneLabel: $('#scene option:checked').textContent,
          role: $('#role').value,
          view: location.hash,
          title: $('h1').innerText,
          status: $('dialog[open] h2')?.innerText || $('[role=status]')?.innerText,
          overflow: document.documentElement.scrollWidth - innerWidth,
          fonts: [...document.fonts].map(f => f.status),
          clip: { x: 0, y, width: innerWidth, height: document.documentElement.scrollHeight - y },
        }
      })
      assert.equal(meta.overflow, 0)
      assert(!meta.fonts.includes('error'))
      assert.deepEqual(errors, [])
      await page.screenshot({
        path: output + '/' + id + '.png',
        clip: meta.clip,
        fullPage: true,
        animations: 'disabled',
      })
      console.log(
        JSON.stringify({ id, path, desc, scene, steps, ...meta, chromium: browser.version() }),
      )
    }
  } finally {
    await browser.close()
  }
}
run().catch(e => {
  console.error(e)
  process.exitCode = 1
})
