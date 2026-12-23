// Scenari locali. Nessuna sessione, API, persistenza o credenziale reale.
const $ = q => document.querySelector(q),
  main = $('main'),
  dialog = $('dialog'),
  role = $('#role'),
  scene = $('#scene')
const esc = s =>
  String(s)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
const paths = {
  dashboard: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7h-7z M14 14h7v7h-7z',
  channels: 'M5 8h16M3 16h16M10 3L6 21M18 3l-4 18',
  users: 'M3 20v-2a6 5 0 0 1 12 0v2 M9 3a4 4 0 1 0 .1 0 M16 3a4 4 0 0 1 0 8 M18 14q4 1 4 6',
  providers: 'M10 3Q10 11 2 12Q10 13 10 21Q11 13 19 12Q11 11 10 3M19 2v6m-3-3h6',
  connectors: 'M9 5V2m6 3V2M6 6h12v4a6 6 0 0 1-12 0zM12 16v5',
  envs: 'M12 2l9 5v10l-9 5-9-5V7z M3 7l9 5 9-5 M12 12v10',
  plugins: 'M4 4h6a3 3 0 1 1 6 0h4v6a3 3 0 0 0 0 6v4h-6a3 3 0 0 0-6 0H4v-6a3 3 0 0 1 0-6z',
  setup: 'M4 5h16M4 12h16M4 19h16 M8 3v4M16 10v4M10 17v4',
  theme: 'M20 15A9 9 0 0 1 9 3a9 9 0 1 0 11 12',
  logout: 'M10 4H4v16h6M9 12h12m-5-5 5 5-5 5',
  alert: 'M12 3 2 21h20L12 3zm0 6v5m0 3v.2',
  cost: 'M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0M15 8h-4a2 2 0 0 0 0 4h2a2 2 0 0 1 0 4H9m3 0v2m0-12v2',
  clock: 'M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0M12 7v5l3 2',
}
const icon = k =>
  `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[k]}"/></svg>`
const pages = {
  dashboard: 'Dashboard',
  channels: 'Canali',
  users: 'Utenti e ruoli',
  providers: 'Provider AI',
  connectors: 'Connectors',
  envs: 'Ambienti',
  plugins: 'Plugins e Agents',
  setup: 'Setup',
}
const admin = () => orgRoles[role.selectedIndex]
const names = ['Elena Riva', 'Marco Villa', 'Sara Neri']
const me = () => names[role.selectedIndex]
const chatScenes = ['chat', 'pi', 'managed', 'expired']
const sim = () => scene.value
const btn = (a, t, c = '') => `<button type="button" class="${c}" data-act="${a}">${t}</button>`
const link = (k, s, c = '') => `<a href="#${k}" class="${c}">${s}</a>`
const tag = (s, c = '') => `<span class="tag ${c}">${s}</span>`
const note = (s, c = '') => `<div class="callout ${c}">${s}</div>`
const heading = (title, desc, action = '') =>
  `<div class="top between"><div><h1 tabindex="-1">${title}</h1><p>${desc}</p></div>${action}</div>`
const back = k => link(k, '‹ ' + pages[k], 'back')
const card = (t, body) => `<section class="card stack"><h2>${t}</h2>${body}</section>`
const blank = (t, s) => `<div class="blank"><h3>${t}</h3><p>${s}</p></div>`
const table = (cols, rows) =>
  `<table><thead><tr>${cols.map(c => `<th scope="col">${c}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map((v, i) => `<td data-label="${cols[i]}"><div>${v}</div></td>`).join('')}</tr>`).join('')}</tbody></table>`
const select = (key, label, values, current, locked = false) =>
  `<label>${label}<select name="${key}" ${locked ? 'disabled' : ''}>${values.map(v => `<option ${v === current ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select></label>`
const input = (key, label, value = '', attrs = '') =>
  `<label>${label}<input name="${key}" value="${esc(value)}" ${attrs}></label>`
const check = (key, t, on = false) =>
  `<label class="check"><input type="checkbox" name="${key}" ${on ? 'checked' : ''}>${t}</label>`
const val = k => $('[name="' + k + '"]')?.value.trim()
const on = k => $('[name="' + k + '"]')?.checked
const msg = () => '<div class="callout" role="status" tabindex="-1"></div>'
const save = (act = 'save', title = 'Salva') =>
  `<div class="actions">${btn(act, title, 'primary')}</div>${msg()}`
function say(s, success = false) {
  const box = $(dialog.open ? 'dialog [role=status]' : 'main [role=status]')
  box.textContent = s
  box.classList.toggle('good', success)
  box.focus()
}
const creds = (label = 'Chiave API', required = false) =>
  select(
    'key',
    label + ' · simulazione',
    required ? ['Scegli un esempio', 'Valida', 'Rifiutata'] : ['Invariata', 'Valida', 'Rifiutata'],
  )
let view,
  id,
  logged = true,
  returnTo = 'dashboard',
  tuneAccess = false,
  linked = true,
  chatStep = true,
  providerStep = true,
  setupPage = '',
  manifest = false
function go(k) {
  if (location.hash === '#' + k) render()
  else location.hash = k
}
function resetScene() {
  const s = sim()
  logged = s !== 'login'
  returnTo = 'dashboard'
  linked = s !== 'guest'
  tuneAccess = false
  setupPage = ''
  manifest = false
  configured.clear()
  chatStep = providerStep = s !== 'fresh'
  go(chatScenes.includes(s) ? 'thread' : s === 'fresh' ? 'setup' : 'dashboard')
}
function dashboard() {
  if (sim() === 'fresh' && (!chatStep || !providerStep))
    return (
      heading('Dashboard', 'Configurazione iniziale incompleta.') +
      note(admin() ? link('setup', 'Riprendi il setup') : 'Contatta un admin dell’organizzazione.')
    )
  const partial = sim() === 'error',
    empty = sim() === 'empty',
    mine = !admin()
  const threads = [
    ['Accesso con Google', '#eng · Slack', 'pi · EC2', 'learnn', '2 min', 'In corso', 'good'],
    ['Note di rilascio', 'Release · Telegram', 'Nessuna', '—', '4 min', 'In coda', ''],
    [
      'Report iscrizioni',
      '#data · Slack',
      'Managed Agents',
      'website',
      '9 min',
      'Bloccato',
      'accent',
    ],
  ]
  const visible = empty || (!linked && mine) ? [] : mine ? threads.slice(0, 1) : threads
  const stat = (label, value, info, c = '') =>
    `<div class="stat"><dt>${label}</dt><dd><strong class="${c}">${value}</strong><small>${info}</small></dd></div>`
  const spend = ({ name: n, cap }, amount) =>
    `<div class="row"><div class="between"><b>${n}</b><span>${cap ? `<b>${amount} / ${cap} USD</b>` : typeof amount === 'number' ? amount + ' USD · senza tetto' : amount}</span></div>${Number(cap) > 0 ? `<meter aria-label="${n}, USD" class="${amount / cap >= 0.8 ? 'hot' : ''}" value="${amount}" max="${cap}"></meter>` : ''}</div>`
  const alert = (k, t, s) =>
    `<div class="row person"><span class="symbol">${icon(k)}</span><div><b>${t}</b><small>${s}</small></div></div>`
  return (
    heading(
      'Dashboard',
      'Stato del servizio e lavoro nei thread',
      `<span class="muted small">${icon('clock')} &nbsp;23 dic 2026, 10:42 · Roma</span>`,
    ) +
    `<div class="stack">
 <dl class="stats">${stat('Servizio', partial ? 'Degradato' : 'Operativo', partial ? 'Telegram non risponde' : 'Slack e Telegram', partial ? 'accent dot' : 'good dot')}
 ${stat('Thread attivi', visible.length, mine ? 'Con tuoi interventi' : 'Tutta l’organizzazione')}
 ${stat('Costo del mese', partial ? 'N/D' : '184 USD', 'Dicembre 2026')}
 ${stat('Errori 24 ore', mine || empty ? '0' : '2', mine || empty ? 'Nessun errore' : '1 da controllare')}</dl>
 ${card(
   `<span class="between">Lavoro nei thread ${tag(mine ? 'I tuoi thread' : 'Tutti i thread')}</span>`,
   visible.length
     ? table(
         ['Thread', 'Sandbox', 'Repository', 'Ultima attività', 'Stato'],
         visible.map(([t, ch, env, repo, time, status, c]) => [
           `<b>${t}</b><small class="branch">${ch}</small>`,
           env,
           repo,
           time,
           tag(status, c),
         ]),
       )
     : !linked && mine
       ? blank(
           'Account chat non collegato',
           'Scrivi <code>link</code> al bot per vedere i tuoi thread.',
         )
       : blank('Nessun lavoro attivo', 'Qui vedrai i thread in corso, in coda o bloccati.'),
 )}
 <div class="grid dashboard">
 ${card('Spesa per provider', partial ? note('Costi non disponibili. Riapri la Dashboard più tardi.') : `<div>${providers.map((p, j) => spend(p, [123, 47, 14, 'Abbonamento'][j])).join('')}</div>`)}
 ${card('Avvisi', `<div>${alert('cost', 'Anthropic · soglia dell’80%', 'Avviso registrato a 123 USD su 150 USD') + (connectors[3].active ? alert('connectors', 'PostHog non disponibile', 'Il servizio non risponde') : '') + (!mine && !empty ? alert('alert', 'Report iscrizioni · #data', 'Run bloccato · 1 scrittura incerta, 1 fallita') : '')}</div>`)}
 </div></div>`
  )
}
const orgDefault = 'Default org',
  inherited = 'Default canale',
  all = 'Tutti gli abilitati',
  none = 'Nessuno'
const efforts = ['low', 'medium', 'high']
const channels = [
  {
    name: '#eng',
    client: 'Slack',
    users: ['U01', 'U02', 'U03'],
    repos: ['learnn', 'website'],
    repo: 'learnn',
    env: 'pi · EC2',
    model: 'Sonnet',
    effort: orgDefault,
    tools: all,
  },
  {
    name: '#data',
    client: 'Slack',
    users: ['U01', 'U02', 'U03'],
    repos: ['website'],
    repo: none,
    env: 'Managed Agents',
    model: orgDefault,
    effort: 'high',
    tools: all,
  },
  {
    name: 'Release',
    client: 'Telegram',
    users: ['101', '102', '103'],
    repos: ['learnn-tag'],
    repo: 'learnn-tag',
    env: orgDefault,
    model: orgDefault,
    effort: orgDefault,
    tools: all,
  },
]
const clients = ['Slack', 'Telegram']
const identities = [['Slack', 'Telegram'], ['Slack', 'Telegram'], ['Slack', 'Telegram'], []]
const people = [...names, 'Ada Mori']
const orgRoles = [true, false, false, false],
  grants = [[], [0], [], []]
const admins = i => people.filter((_, p) => grants[p].includes(i)).join(', ') || 'Nessuno'
const canEdit = i => admin() || (linked && grants[role.selectedIndex].includes(i))
const userId = i =>
  channels[i].client === 'Slack'
    ? 'U0' + (role.selectedIndex + 1)
    : String(101 + role.selectedIndex)
const eligible = i =>
  channels[i].users.includes(userId(i)) || grants[role.selectedIndex].includes(i)
function updateRoles() {
  Array.from(role.options).forEach((opt, i) => {
    opt.textContent =
      (orgRoles[i]
        ? 'Admin org'
        : grants[i].length
          ? 'Admin ' + channels[grants[i][0]].name
          : 'Membro') +
      ' · ' +
      names[i]
  })
}
const enabled = i => connectors.filter(c => c.active && c.channels.includes(i)).map(c => c.name)
const models = () => providers.filter(p => p.active && !p.sub).flatMap(p => p.models)
const effective = (c, i) =>
  c.tools === all ? enabled(i) : enabled(i).filter(t => c.tools.split(', ').includes(t))
function choices(i, current, def) {
  const list = enabled(i)
  return `<fieldset><legend>Connectors</legend>${select('mode', 'Selezione', [def, 'Personalizza'], current === def ? def : 'Personalizza')}
 <div id="options" ${current === def ? 'hidden' : ''}>${list.map((t, j) => check('tool' + j, esc(t), current.split(', ').includes(t))).join('') || '<p>Nessun Connector abilitato.</p>'}<small>Senza spunte scegli nessun Connector.</small></div></fieldset>`
}
const chosen = i =>
  val('mode') === 'Personalizza'
    ? enabled(i)
        .filter((_, j) => on('tool' + j))
        .join(', ') || none
    : val('mode')
function channelList() {
  return (
    heading(
      'Canali',
      'Default e accessi per ogni canale collegato.',
      admin() ? btn('linkChannel', '+ Collega canale', 'primary') : '',
    ) +
    card(
      'Canali collegati',
      table(
        ['Canale', 'Client', 'Repo ammessi', 'Ambiente', 'Connectors', 'Azioni'],
        channels.map((c, i) => [
          `<b>${c.name}</b>`,
          c.client,
          c.repos.map(r => (r === c.repo ? r + ' (default)' : r)).join(', ') || '—',
          esc(c.env),
          esc(effective(c, i).join(', ') || none),
          link('channels/' + i, canEdit(i) ? 'Modifica' : 'Dettagli', 'btn'),
        ]),
      ) + '<small>Il repository di default è facoltativo.</small>',
    )
  )
}
function channel(i) {
  const c = channels[i],
    edit = canEdit(i)
  const repoChoices = ['learnn', 'website', 'learnn-tag']
  return (
    back('channels') +
    heading(
      c.name,
      c.client + ' · Learnn',
      tag(edit ? 'Modifica consentita' : 'Sola lettura', edit ? 'good' : ''),
    ) +
    `<div class="grid">
 <div class="stack"><fieldset class="stack" ${edit ? '' : 'disabled'}>
 ${card('Risposte in chat', select('model', 'Modello', [orgDefault, ...models(), ...(!models().includes(c.model) && c.model !== orgDefault ? [c.model] : [])], c.model) + select('effort', 'Effort', [orgDefault, ...efforts], c.effort) + choices(i, c.tools, all) + '<small>Puoi scegliere solo tra i Connector già abilitati qui.</small>' + (!models().includes(c.model) && c.model !== orgDefault ? note('Modello non più ammesso. Scegline uno valido.') : ''))}
 ${card('Lavoro sul codice', `<fieldset><legend>Repository ammessi · esempi</legend>${repoChoices.map((r, j) => check('repo' + j, r, c.repos.includes(r))).join('')}</fieldset>` + select('repo', 'Repository di default', [none, ...repoChoices], c.repo) + select('env', 'Ambiente', [orgDefault, ...validEnvs()], c.env))}
 </fieldset>${edit ? save('saveChannel') : ''}</div>
 <div class="stack">${card(
   'Accessi',
   `<div><h3>Amministratori</h3><p>${admins(i)}</p>${admin() ? link('users', 'Gestisci i ruoli') : ''}</div>
 <div><h3>Utenti ammessi</h3><div id="members">${accessRows(i)}</div></div>
 ${edit ? `<div>${input('uid', 'ID utente ' + c.client, '', `placeholder="${c.client === 'Slack' ? 'U04' : '104'}"`)}${btn('addUser', 'Aggiungi alla lista', 'ghost')}</div>` : ''}<p>Gli amministratori del canale mantengono l’accesso anche fuori lista.</p>`,
 )}
 ${admin() ? card('Strumenti disponibili', link('connectors', 'Configura i Connector per canale')) : ''}</div></div>`
  )
}
function accessRows(i) {
  const c = channels[i]
  return (
    c.users
      .map((u, j) => {
        const index = (
          c.client === 'Slack' ? ['U01', 'U02', 'U03'] : ['101', '102', '103']
        ).indexOf(u)
        return `<div class="between row"><div>${people[index] || ''} <code>${esc(u)}</code></div>${canEdit(i) ? btn('remove-' + j, 'Rimuovi', 'ghost') : ''}</div>`
      })
      .join('') || '<p>Lista vuota. Possono intervenire solo gli admin del canale.</p>'
  )
}
function users() {
  const i = id
  const body = table(
    ['Utente', 'Account chat', 'Ruolo', 'Azioni'],
    people.map((p, j) => [
      `<b>${p}</b>`,
      identities[j].join(', ') || 'Non collegato',
      orgRoles[j]
        ? 'Admin org'
        : grants[j].map(x => 'Admin ' + channels[x].name).join(', ') || 'Membro',
      link('users/' + j, 'Modifica', 'btn'),
    ]),
  )
  if (i !== undefined)
    return (
      back('users') +
      heading(people[i], identities[i].join(', ') || 'Account chat non collegato') +
      card(
        'Ruoli',
        check('org', 'Admin org', orgRoles[i]) +
          channels
            .map((c, j) => check('grant' + j, 'Admin di ' + c.name, grants[i].includes(j)))
            .join('') +
          '<p>Il ruolo vale dalla prossima richiesta. Per amministrare un canale serve un’identità chat collegata su quel client.</p>' +
          save('roles'),
      )
    )
  return (
    heading('Utenti e ruoli', 'Account Google aziendali dal primo accesso.') +
    `<div class="stack">${card('Persone', body)}${card(
      'Cosa può fare ogni ruolo',
      table(
        ['Ambito', 'Membro', 'Admin canale', 'Admin org'],
        [
          ['Tune', 'Se ammesso', 'Se ammesso', 'Se ammesso'],
          ['Default e accessi canale', 'Legge', 'Modifica i propri', 'Modifica tutti'],
          ['Ruoli, chiavi e default org', 'No', 'No', 'Gestisce'],
        ],
      ) +
        '<p>Per collegare o scollegare un account scrivi <code>link</code> o <code>unlink</code> nella chat.</p>',
    )}</div>`
  )
}
const providers = [
  {
    name: 'Anthropic',
    models: ['Opus', 'Sonnet', 'Haiku'],
    cap: '150',
    active: true,
    hint: '7f2a',
  },
  { name: 'OpenAI', models: ['GPT'], cap: '150', active: true, hint: '19cd' },
  { name: 'OpenRouter', models: ['GLM'], cap: '', active: true, hint: '2ef4' },
  { name: 'OpenCode Go', models: ['GLM Go'], sub: true, active: true, hint: 'f410' },
]
const state = p => tag(p.active ? 'Attivo' : 'Spento', p.active ? 'good' : '')
function providerForm(p, setup = false) {
  return `<div class="stack">${
    setup
      ? select(
          'provider',
          'Provider AI',
          providers.filter(p => !p.sub && !configured.has(p.name)).map(p => p.name),
        )
      : ''
  }
 ${input('models', 'Modelli ammessi · separati da virgola', p.models.join(', '))}
 ${p.sub ? note('Abbonamento solo per ambienti pi. Nessun tetto o costo a consumo. Escluso dalla chat.') : input('cap', 'Tetto mensile in USD · vuoto per nessun tetto', p.cap, 'type="number" min="0" step="0.01"')}
 ${creds(p.sub ? 'Credenziale' : 'Chiave API', setup)}
 ${setup ? '' : check('active', 'Attivo', p.active)}
 <small>La chiave non è rileggibile. I worker ricevono la sostituzione entro 60 secondi.</small>
 ${save(setup ? 'firstProvider' : 'provider', setup && view === 'setup' ? 'Salva e continua' : 'Salva')}</div>`
}
const configured = new Set()
function providerList() {
  const fresh = sim() === 'fresh'
  const missing = providers.filter(p => !p.sub && !configured.has(p.name))
  if (fresh && id === 'new' && missing.length)
    return (
      back('providers') +
      heading('Aggiungi provider', 'Seleziona un provider supportato.') +
      card('Configurazione', providerForm(missing[0], true))
    )
  if (fresh && !configured.size)
    return (
      heading(
        'Provider AI',
        'Configurazione iniziale.',
        link('providers/new', '+ Aggiungi provider', 'btn primary'),
      ) +
      card(
        'Provider configurati',
        blank('Nessun provider', 'Configura il primo provider con una chiave e almeno un modello.'),
      )
    )
  if (providers[id])
    return (
      back('providers') +
      heading(providers[id].name, 'Credenziale salvata · ••••' + providers[id].hint) +
      card('Configurazione', providerForm(providers[id]))
    )
  return (
    heading(
      'Provider AI',
      'Modelli ammessi, credenziali e tetti di spesa.',
      fresh && missing.length ? link('providers/new', '+ Aggiungi provider', 'btn primary') : '',
    ) +
    card(
      'Provider configurati',
      table(
        ['Provider', 'Accesso', 'Modelli', 'Tetto mensile', 'Stato', 'Azioni'],
        providers
          .map((p, i) =>
            fresh && !configured.has(p.name)
              ? null
              : [
                  `<b>${p.name}</b>`,
                  (p.sub ? 'Abbonamento' : 'API key') + ' ••••' + p.hint,
                  esc(p.models.join(', ')),
                  p.sub ? '—' : p.cap ? p.cap + ' USD' : 'Nessuno',
                  state(p),
                  link('providers/' + i, 'Modifica', 'btn'),
                ],
          )
          .filter(Boolean),
      ) +
        '<p>Un provider può essere spento. OpenCode Go è riservato alle sandbox pi.</p>' +
        link('dashboard', 'Vedi la spesa in Dashboard'),
    )
  )
}
const connectors = ['Linear', 'GitHub', 'Notion', 'PostHog', 'Stripe'].map((name, i) => ({
  name,
  active: [0, 1, 3].includes(i),
  channels: [[0], [0, 2], [], [1], []][i],
  reads: [['list_issues', 'get_issue'], ['list_issues'], ['search'], ['query'], ['list_customers']][
    i
  ],
  writes: i < 2 ? ['create_issue'] : [],
  allowed: i < 2 ? ['list_issues'] : [],
  hint: ['9bc2', '134b', '', '91cd', ''][i],
}))
function connectorList() {
  const c = connectors[id]
  if (id === 'new')
    return (
      back('connectors') +
      heading('Server MCP', 'Server personalizzato · esempio locale') +
      card(
        'Collegamento',
        input('url', 'URL HTTPS', 'https://tools.example.test/mcp') +
          creds('Chiave', true) +
          note('I tool scoperti partono spenti e classificati come scrittura.') +
          save('mcp', 'Verifica e aggiungi'),
      )
    )
  if (c)
    return (
      back('connectors') +
      heading(esc(c.name), c.hint ? 'Chiave ••••' + c.hint : 'Chiave assente') +
      `<div class="stack"><div class="grid">${card('Configurazione', check('active', 'Attivo', c.active) + creds('Chiave di servizio', !c.hint) + `<fieldset><legend>Canali abilitati</legend>${channels.map((ch, j) => check('channel' + j, ch.name, c.channels.includes(j))).join('')}</fieldset>`)}
 ${card('Tool e permessi', `${c.custom ? select('toolType', 'Tipo di example_tool', ['scrittura', 'lettura'], c.reads.length ? 'lettura' : 'scrittura') : ''}<div>${[...c.reads, ...c.writes].map(t => check(t, `<code>${t}</code> · ${c.custom ? 'abilitato' : c.reads.includes(t) ? 'lettura' : 'scrittura'}`, c.allowed.includes(t))).join('')}</div>` + note('Le scritture abilitate sono registrate prima della chiamata e non richiedono conferma per azione.'))}</div>${save('connector')}</div>`
    )
  return (
    heading(
      'Connectors',
      'Servizi MCP e strumenti ammessi per canale.',
      link('connectors/new', '+ Server MCP', 'btn primary'),
    ) +
    card(
      'Catalogo',
      table(
        ['Connector', 'Canali', 'Tool abilitati', 'Stato', 'Azioni'],
        connectors.map((c, i) => [
          `<b>${esc(c.name)}</b>`,
          c.channels.map(j => channels[j].name).join(', ') || '—',
          c.allowed.length + ' di ' + (c.reads.length + c.writes.length),
          i === 3 && c.active ? tag('Non disponibile', 'accent') : state(c),
          link('connectors/' + i, 'Configura', 'btn'),
        ]),
      ) + link('channels', 'Vedi i default dei canali'),
    )
  )
}
const envs = [
  {
    name: 'pi · EC2',
    agent: 'pi.dev',
    provider: 'Anthropic',
    model: 'Sonnet',
    effort: 'medium',
    idle: 30,
    network: 'none',
    script: 'pnpm install --offline',
    vars: 'NODE_ENV=test',
  },
  {
    name: 'Managed Agents',
    agent: 'Managed Agents',
    provider: 'Anthropic',
    model: 'Opus',
    effort: 'high',
    network: 'allowlist',
    domains: 'github.com',
  },
]
let defaultEnv = 0,
  agentState = 'failed',
  pin = 'a1b2c3d',
  extraMarket = false
const validEnv = e =>
  providers.some(p => p.active && p.name === e.provider && p.models.includes(e.model)) &&
  (e.agent !== 'Claude Code' || agentState === 'active')
const validEnvs = () => envs.filter(validEnv).map(e => e.name)
const availableProviders = a =>
  providers.filter(p => p.active && (a === 'pi.dev' || p.name === 'Anthropic')).map(p => p.name)
function environments() {
  if (id === undefined)
    return (
      heading(
        'Ambienti',
        'Configurazioni per le prossime sandbox.',
        link('envs/new', '+ Nuovo ambiente', 'btn primary'),
      ) +
      `<div class="stack"><div class="grid">${envs.map((e, i) => card(esc(e.name), `<div class="flex">${i === defaultEnv ? tag('Default org', 'good') : ''}${!validEnv(e) ? tag('Configurazione non valida', 'accent') : ''}</div><p>${e.agent} · ${e.provider} · ${esc(e.model)} · ${e.effort}</p><p>Rete <b>${e.network}</b><br>Spegnimento ${e.agent === 'Managed Agents' ? 'automatico' : Number(e.idle) ? 'dopo ' + e.idle + ' min' : 'a fine run'}</p><div>${link('envs/' + i, 'Modifica', 'btn')}</div>`)).join('')}</div>${link('plugins', 'Controlla gli agent installati')}</div>`
    )
  const e = envs[id] || {
    agent: 'pi.dev',
    name: '',
    provider: 'Anthropic',
    idle: 30,
    effort: 'medium',
  }
  return (
    back('envs') +
    heading(esc(e.name) || 'Nuovo ambiente', 'Le modifiche valgono per le prossime sandbox.') +
    `<div class="stack"><div class="grid">
 ${card('Esecuzione', input('name', 'Nome', e.name) + select('agent', 'Agent', ['pi.dev', 'Managed Agents', ...(agentState === 'active' ? ['Claude Code'] : [])], e.agent) + `<div class="stack" id="envProvider">${select('provider', 'Provider', availableProviders(e.agent), e.provider)}</div><div id="envModel">${select('model', 'Modello di default', providers.find(p => p.name === e.provider).models, e.model)}</div>` + select('effort', 'Effort', efforts, e.effort) + check('default', 'Default org', id === defaultEnv))}
 ${card('Sandbox', `<div id="idle">${idleField(e.agent, e.idle)}</div>` + select('network', 'Rete', ['none', 'allowlist', 'open'], e.network) + input('domains', 'Domini per allowlist · separati da virgola', e.domains || '') + `<small>none blocca la rete esterna generale. open consente destinazioni pubbliche.</small><label>Script di setup<textarea name="script" maxlength="10000">${esc(e.script || '')}</textarea></label><label>Variabili non segrete · una per riga<textarea name="vars">${esc(e.vars || '')}</textarea></label>`)}
 </div>${save('env')}</div>`
  )
}
const idleField = (a, n = 30) =>
  a === 'Managed Agents'
    ? '<p>Spegnimento automatico</p>'
    : input(
        'idle',
        'Inattività in minuti · 0 termina a fine run',
        n,
        'type="number" min="0" max="240"',
      )
const plugins = [
  { name: 'pair-next', scope: 'Tutti i canali', ids: [] },
  { name: 'release-notes', scope: 'Canali scelti', ids: [2] },
  { name: 'data-analyst', scope: 'Spento', ids: [] },
]
function pluginList() {
  const p = plugins[id]
  if (p)
    return (
      back('plugins') +
      heading(p.name, 'Le skill del repository hanno precedenza in caso di conflitto.') +
      card(
        'Disponibilità',
        select('scope', 'Attivazione', ['Spento', 'Tutti i canali', 'Canali scelti'], p.scope) +
          `<fieldset id="scope" ${p.scope !== 'Canali scelti' ? 'hidden' : ''}><legend>Canali</legend>${channels.map((c, j) => check('ch' + j, c.name, p.ids.includes(j))).join('')}</fieldset>` +
          save('plugin'),
      )
    )
  return (
    heading(
      'Plugins e Agents',
      'Pacchetti di skill e coding agent.',
      btn('market', '+ Marketplace git', 'primary'),
    ) +
    `<div class="stack">
 ${card('Marketplace', `<div class="between"><div><b>learnn-com/skills</b><small>Commit fissato · <code>${pin}</code></small></div>${btn('update', 'Aggiorna')}</div>${extraMarket ? '<p>learnn-com/docs-skills · <code>3d522fc</code></p>' : ''}<p>Solo aggiornamenti manuali, validi per le prossime sandbox.</p>`)}
 ${card(
   'Plugins',
   table(
     ['Pacchetto', 'Disponibilità', 'Azioni'],
     plugins.map((p, j) => [
       `<code>${p.name}</code>`,
       p.scope === 'Canali scelti' ? p.ids.map(k => channels[k].name).join(', ') : p.scope,
       link('plugins/' + j, 'Configura', 'btn'),
     ]),
   ),
 )}
 ${card('Agents', `<div class="between"><b>pi.dev</b>${tag('Attivo · default', 'good')}</div><div class="between"><div><b>Claude Code</b><small>Chiave API Anthropic dell’organizzazione</small>${agentState === 'failed' ? '<p>Build fallita. Immagine non disponibile.</p>' : ''}</div>${tag({ failed: 'Errore', active: 'Attivo', off: 'Spento', installing: 'Installazione in corso' }[agentState], agentState === 'active' ? 'good' : 'accent')}${agentState === 'installing' ? '' : btn('agent', agentState === 'failed' ? 'Riprova' : agentState === 'active' ? 'Disattiva' : 'Installa')}</div><p>Managed Agents non richiede installazione.</p>${link('envs', 'Vai agli ambienti')}`)}</div>`
  )
}
function setup() {
  const step = setupPage || (!chatStep ? 'slack' : !providerStep ? 'provider' : 'end')
  return (
    heading('Setup', 'Proposta #174 · approvazione separata richiesta prima della UI.') +
    `<div class="stack narrow"><div class="between">${tag('1 · Slack' + (chatStep ? ' · configurato' : ''), step === 'slack' ? 'accent' : chatStep ? 'good' : '')}${tag('2 · Provider AI' + (providerStep ? ' · configurato' : ''), step === 'provider' ? 'accent' : providerStep ? 'good' : '')}${tag('Riepilogo', step === 'end' ? 'accent' : '')}</div>
 ${step === 'slack' ? card('Collega Slack', `<p>Apri il manifest precompilato con permessi, eventi e Request URL. Poi torna qui con le credenziali.</p>${btn('manifest', 'Crea app dal manifest ↗')}${manifest ? note('Anteprima locale del passaggio esterno. Nessuna app creata.') : ''}${creds('Bot token', !chatStep)}${select('secret', 'Signing secret · simulazione', ['Scegli un esempio', 'Formato valido', 'Formato errato'])}<small>Il primo evento firmato conferma il secret. Se Slack non ha verificato la Request URL, riprova dopo il salvataggio.</small>${save('slack', 'Salva e continua')}`) : step === 'provider' ? card('Primo provider AI', providerForm(providers.find(p => !p.sub && !configured.has(p.name)) || providers[0], true)) : card('Configurazione completata', `<div class="between"><b>Slack · Learnn</b>${btn('slackEdit', 'Sostituisci token')}</div><div class="between"><b>Provider AI</b>${link('providers', 'Gestisci provider')}</div>${link('dashboard', 'Vai alla Dashboard', 'btn primary')}`)}
 </div>`
  )
}
// Esempi di sandbox già avviate, indipendenti dalle modifiche successive agli ambienti.
const snapshots = structuredClone(envs)
const threadInfo = () =>
  sim() === 'pi'
    ? [2, 'Note di rilascio', 'pi · EC2']
    : sim() === 'managed'
      ? [1, 'Report iscrizioni', 'Managed Agents']
      : [0, 'Accesso con Google', '']
const overrides = {}
let lastNote = ''
function thread() {
  const [i, t] = threadInfo(),
    c = channels[i]
  if (!eligible(i)) return heading('Accesso negato', 'Utente non ammesso nel canale.')
  return (
    heading(
      c.client + ' · ' + c.name,
      'Scena di prova nel thread di origine. Nessun messaggio inviato.',
    ) +
    `<div class="narrow stack">${card(
      t,
      `<div><b>${me()}</b><p>${i === 0 ? 'Puoi riassumere i passaggi per accedere con Google?' : i === 1 ? 'Controlla il report sul repository website.' : 'Prepara le note per learnn-tag.'}</p></div><div class="branch">${i === 0 ? 'Risposta in chat · nessuna sandbox' : i === 1 ? 'Sandbox Managed Agents creata' : 'Sandbox pi creata'}</div>
 <div><b>${me()}</b><p><code>tune</code></p></div><div class="branch"><div>${btn('openTune', 'Apri Tune', 'primary')}<small>${sim() === 'expired' ? 'Link scaduto' : 'Link personale · valido 10 minuti'}</small></div></div>
 ${lastNote ? note(esc(lastNote), 'good') : ''}`,
    )}
 ${card('Identità chat', linked ? `<p>${me()} · account collegato</p>${btn('unlink', 'Prova il comando unlink')}` : btn('identity', 'Prova il comando link'))}</div>`
  )
}
function tune() {
  if (!tuneAccess || sim() === 'expired' || !eligible(threadInfo()[0]))
    return (
      heading('Link non valido', 'Accesso negato. Nessuna modifica.') +
      note('Scrivi di nuovo <code>tune</code> nel thread per ricevere un link personale.')
    )
  if (!linked) return identity()
  const [i, t, lock] = threadInfo(),
    c = channels[i],
    managed = i === 1
  const o = overrides[i] || {},
    env = snapshots.find(e => e.name === lock)
  const model = env ? env.model : c.model === orgDefault ? 'Sonnet' : c.model
  const effort = env ? env.effort : c.effort === orgDefault ? 'medium' : c.effort
  const available = env
    ? providers.find(p => p.name === env.provider && p.active)?.models || []
    : models()
  const source = env ? 'Ambiente' : inherited
  const stale =
    !managed &&
    (!available.includes(o.model || model) ||
      (!lock &&
        !validEnvs().includes(o.env || (c.env === orgDefault ? envs[defaultEnv].name : c.env))))
  return (
    heading(
      'Tune',
      c.client + ' · ' + c.name + ' / ' + t,
      tag(lock ? 'Sandbox creata' : 'Prima della sandbox', lock ? 'accent' : 'good'),
    ) +
    `<div class="stack">${stale ? note('Scelta non più disponibile. Verifica modello e ambiente prima di salvare.') : ''}${lock ? note(managed ? 'Repository, ambiente, modello ed effort bloccati su Managed Agents. Per cambiarli apri un nuovo thread.' : 'Repository e ambiente bloccati. Su pi modello ed effort cambiano dal prossimo run.') : ''}
 <div class="grid">${card('Solo questo thread', select('model', 'Modello', managed ? ['Opus'] : [source + ' · ' + model, ...available], o.model, managed) + select('effort', 'Effort', managed ? ['high'] : [source + ' · ' + effort, ...efforts], o.effort, managed) + choices(i, o.tools || inherited, inherited) + `<small>Default canale · ${esc(effective(c, i).join(', ') || none)}</small>`)}
 ${card('Lavoro sul codice', select('repo', 'Repository', lock ? [i === 1 ? 'website' : 'learnn-tag'] : [inherited + ' · ' + c.repo, none, ...c.repos], o.repo, !!lock) + select('env', 'Ambiente', lock ? [lock] : [inherited + ' · ' + (c.env === orgDefault ? envs[defaultEnv].name : c.env), ...validEnvs()], o.env, !!lock) + '<p>Le scelte di default rimuovono la personalizzazione del thread. Non modificano il canale.</p>')}
 </div><div class="between">${link('thread', 'Torna al thread')}${btn('tuneSave', 'Salva', 'primary')}</div>${msg()}</div>`
  )
}
const account = () => ['elena', 'marco', 'sara'][role.selectedIndex] + '@learnn.example'
function identity() {
  return (
    heading('Collega identità', 'Link personale monouso · 10 minuti') +
    card(
      'Conferma sul web',
      `<p>Hai effettuato l’accesso come ${account()}. Vuoi collegare l’utente ${me()} di ${channels[threadInfo()[0]].client}?</p>${btn('confirmWeb', 'Conferma utente chat', 'primary')}${link('thread', 'Annulla')}`,
    )
  )
}
function render(focus = true) {
  const route = location.hash.slice(1).split('/')
  view = route[0] || 'dashboard'
  id = route[1] === 'new' ? 'new' : route.length === 2 ? Number(route[1]) : undefined
  if (dialog.open) dialog.close()
  $('#rail').classList.remove('open')
  $('#menu').setAttribute('aria-expanded', 'false')
  const allowed = k => admin() || ['dashboard', 'channels'].includes(k)
  $('nav').innerHTML = logged
    ? Object.keys(pages)
        .filter(allowed)
        .map(
          k =>
            `<a href="#${k}" ${k === view ? 'aria-current="page"' : ''}>${icon(k)}${pages[k]}</a>`,
        )
        .join('')
    : ''
  $('#account').innerHTML =
    btn(
      'theme',
      icon('theme') +
        (document.documentElement.classList.contains('dark') ? 'Tema chiaro' : 'Tema scuro'),
      'ghost',
    ) +
    (logged
      ? `<div class="person"><span class="avatar" aria-hidden="true">${me()
          .split(' ')
          .map(s => s[0])
          .join(
            '',
          )}</span><div><b>${me()}</b><small>${role.value}</small></div></div>${btn('logout', icon('logout') + 'Esci', 'ghost')}`
      : '')
  const routes = {
    dashboard,
    channels: () => (id === undefined ? channelList() : channel(id)),
    users,
    providers: providerList,
    connectors: connectorList,
    envs: environments,
    plugins: pluginList,
    setup,
    thread,
    tune,
    identity,
  }
  const records = { channels, users: people, providers, connectors, envs, plugins }
  const validId =
    id === undefined ||
    (Number.isInteger(id) && records[view]?.[id]) ||
    (id === 'new' && ['providers', 'connectors', 'envs'].includes(view))
  if (!logged && Object.hasOwn(routes, view)) returnTo = location.hash.slice(1) || 'dashboard'
  if (!logged)
    main.innerHTML =
      heading(
        'Accedi alla console',
        sim() === 'login'
          ? 'Sessione scaduta. Accedi di nuovo.'
          : 'Usa il tuo account Google aziendale.',
      ) +
      card(
        'Accesso simulato',
        select('domain', 'Account Google', ['Dominio aziendale', 'Dominio esterno']) +
          save('login', 'Continua con Google'),
      )
  else if (!Object.hasOwn(routes, view) || !validId)
    main.innerHTML =
      heading('Pagina non trovata', 'Controlla il percorso.') + link('dashboard', 'Dashboard')
  else if (!allowed(view) && !['thread', 'tune', 'identity'].includes(view))
    main.innerHTML =
      heading('Accesso negato', 'Pagina riservata agli amministratori dell’organizzazione.') +
      link('dashboard', 'Torna alla Dashboard')
  else main.innerHTML = routes[view]()
  document.title = $('h1').textContent + ' · LearnnTag · Proposta'
  if (focus) {
    $('h1').focus({ preventScroll: true })
    window.scrollTo(0, 0)
  }
}
function openModal(title, body) {
  dialog.innerHTML = `<div class="stack"><div class="between"><h2 id="modal-title">${title}</h2>${btn('cancel', 'Annulla')}</div>${body}${msg()}</div>`
  if (!dialog.open) dialog.showModal()
}
const channelIds = ['C04', '-104']
let lookup
function channelDialog() {
  openModal(
    'Collega canale',
    select('client', 'Client', clients) +
      input('cid', 'ID canale', 'C04') +
      '<small>Prova Slack C04 o Telegram −104 con segno meno. Altri ID simulano un errore.</small>' +
      btn('lookup', 'Verifica nome', 'primary') +
      '<div id="result"></div>',
  )
}
const csv = s =>
  s
    .split(',')
    .map(x => x.trim())
    .filter(Boolean)
function storeProvider(first) {
  const p = first ? providers.find(p => p.name === val('provider')) : providers[id]
  if (!csv(val('models')).length || (!p.sub && !$('input[name=cap]').validity.valid))
    return say('Indica almeno un modello e un tetto valido, oppure lascialo vuoto.')
  if (['Rifiutata', 'Scegli un esempio'].includes(val('key')))
    return say('Chiave non accettata. Nessun valore sostituito.')
  p.models = csv(val('models'))
  p.cap = val('cap')
  p.active = first || on('active')
  if (val('key') === 'Valida') p.hint = '28ad'
  if (first) {
    configured.add(p.name)
    providerStep = true
    setupPage = ''
  }
  if (sim() === 'fresh') providerStep = providers.some(p => configured.has(p.name) && p.active)
  if (view === 'setup') render()
  else go('providers')
}
function storeEnv() {
  const name = val('name'),
    agent = val('agent'),
    network = val('network'),
    domains = csv(val('domains'))
  if (!name || envs.some((e, j) => j !== id && e.name === name))
    return say('Scegli un nome univoco.')
  if (!val('provider') || !val('model'))
    return say('Scegli un provider attivo e un modello ammesso.')
  if (id === defaultEnv && !on('default'))
    return say('Imposta prima un altro ambiente come default org.')
  if (val('idle') !== undefined && (!val('idle') || !$('input[name=idle]').validity.valid))
    return say('Indica minuti interi tra 0 e 240.')
  const vars = val('vars').split('\n').filter(Boolean)
  if (vars.length > 50) return say('Massimo 50 variabili.')
  for (const v of vars)
    if (!/^[a-z_][a-z0-9_]*=/i.test(v) || /(SECRET|TOKEN|PASSWORD|KEY|CREDENTIAL)/i.test(v))
      return say(
        'Variabile non ammessa alla riga ' +
          (vars.indexOf(v) + 1) +
          '. Usa solo dati di esempio non segreti.',
      )
  if (network === 'allowlist' && (!domains.length || domains.length > 50))
    return say('Specifica da 1 a 50 domini.')
  const bad = domains.find(d => !/^(\*\.)?([a-z0-9-]+\.)+[a-z]{2,}$/i.test(d))
  if (bad) return say('Dominio non valido: ' + bad)
  const index = id === 'new' ? envs.length : id
  const old = envs[index]?.name
  envs[index] = {
    name,
    agent,
    provider: val('provider'),
    model: val('model'),
    effort: val('effort'),
    idle: val('idle'),
    network,
    domains: domains.join(', '),
    script: val('script'),
    vars: val('vars'),
  }
  if (on('default')) defaultEnv = index
  for (const c of channels) if (c.env === old) c.env = name
  go('envs')
}
function saveTune() {
  const [i, , lock] = threadInfo()
  if (!linked || !eligible(i) || !tuneAccess) return render()
  const o = overrides[i] || {},
    diff = []
  const model = val('model').split(' · ').at(-1)
  const allowedModels = lock
    ? providers.find(p => p.name === snapshots.find(e => e.name === lock)?.provider && p.active)
        ?.models
    : models()
  if (!allowedModels?.includes(model))
    return say('Modello non ammesso. Scegli un valore disponibile.')
  if (!lock && !validEnvs().includes(val('env').replace(inherited + ' · ', '')))
    return say('Ambiente non valido. Scegli un altro ambiente.')
  for (const [k, label] of Object.entries({
    model: 'Modello',
    effort: 'Effort',
    tools: 'Connectors',
    repo: 'Repository',
    env: 'Ambiente',
  })) {
    const field = $('[name="' + k + '"]')
    if (field?.disabled) continue
    const next = k === 'tools' ? chosen(i) : field.value
    const old = o[k] || (k === 'tools' ? inherited : field.options[0].value)
    if (old !== next) diff.push(label + ' da ' + old + ' a ' + next)
    if (next === (k === 'tools' ? inherited : field.options[0].value)) delete o[k]
    else o[k] = next
  }
  overrides[i] = o
  lastNote = diff.length ? me() + ' ha modificato il thread. ' + diff.join('. ') : ''
  say(
    diff.length
      ? 'Modifiche simulate. Nota nel thread — ' + lastNote
      : 'Nessuna modifica. Nessuna nota nel thread.',
    true,
  )
}
function act(a) {
  switch (a) {
    case 'menu':
      $('#menu').setAttribute('aria-expanded', $('#rail').classList.toggle('open'))
      break
    case 'theme':
      document.documentElement.classList.toggle('dark')
      $('[data-act=theme]').innerHTML =
        icon('theme') +
        (document.documentElement.classList.contains('dark') ? 'Tema chiaro' : 'Tema scuro')
      break
    case 'chat': {
      const guest = !linked
      scene.value = 'chat'
      resetScene()
      linked = !guest
      break
    }
    case 'logout':
      logged = false
      returnTo = 'dashboard'
      tuneAccess = false
      go('dashboard')
      break
    case 'login':
      if (val('domain') === 'Dominio esterno')
        return say('Accesso rifiutato. Riprova con il dominio aziendale.')
      logged = true
      go(returnTo)
      break
    case 'cancel':
      dialog.close()
      break
    case 'openTune':
      tuneAccess = true
      go('tune')
      break
    case 'tuneSave':
      saveTune()
      break
    case 'identity':
      go('identity')
      break
    case 'confirmWeb':
      openModal(
        'Conferma nella chat',
        `<p>Sei ${me()}. Confermi il collegamento a ${account()}?</p>${btn('confirmLink', 'Conferma account', 'primary')}`,
      )
      break
    case 'confirmLink':
      linked = true
      go('thread')
      break
    case 'unlink':
      openModal(
        'Scollega in chat',
        `<p>Solo il richiedente può scollegare ${account()} in questo workspace. Ruoli e accessi restano invariati.</p>${btn('confirmUnlink', 'Conferma scollegamento', 'primary')}`,
      )
      break
    case 'confirmUnlink':
      linked = false
      tuneAccess = false
      go('thread')
      break
    case 'linkChannel':
      channelDialog()
      break
    case 'lookup': {
      const j = clients.indexOf(val('client'))
      lookup = channelIds[j]
      $('#result').innerHTML = ''
      if (val('cid') !== lookup) return say('Canale non trovato. Verifica ID e presenza del bot.')
      if (channels.some(c => c.cid === lookup)) return say('Canale già collegato.')
      $('dialog [role=status]').textContent = ''
      $('#result').innerHTML =
        `<div class="stack">${note(j ? 'Telegram · Contenuti' : 'Slack · #contenuti')}${btn('confirmChannel', 'Conferma collegamento', 'primary')}</div>`
      $('[data-act=confirmChannel]').focus()
      break
    }
    case 'confirmChannel': {
      const j = clients.indexOf(val('client'))
      if (lookup !== val('cid') || lookup !== channelIds[j])
        return say('Verifica di nuovo il nome.')
      channels.push({
        cid: lookup,
        name: j ? 'Contenuti' : '#contenuti',
        client: clients[j],
        model: orgDefault,
        effort: orgDefault,
        env: orgDefault,
        repo: none,
        repos: [],
        tools: all,
        users: [],
      })
      go('channels/' + (channels.length - 1))
      break
    }
    case 'saveChannel': {
      const c = channels[id],
        repos = ['learnn', 'website', 'learnn-tag'].filter((_, j) => on('repo' + j))
      if (val('model') !== orgDefault && !models().includes(val('model')))
        return say('Modello non ammesso. Scegli un valore disponibile.')
      if (val('repo') !== none && !repos.includes(val('repo')))
        return say('Il default deve essere tra i repository ammessi.')
      Object.assign(c, {
        model: val('model'),
        effort: val('effort'),
        tools: chosen(id),
        repos,
        repo: val('repo'),
        env: val('env'),
      })
      go('channels')
      break
    }
    case 'addUser': {
      const u = val('uid'),
        c = channels[id]
      if (!(c.client === 'Slack' ? /^U[A-Z0-9]+$/ : /^\d+$/).test(u) || c.users.includes(u))
        return say('ID non valido o già presente.')
      c.users.push(u)
      $('[name=uid]').value = ''
      $('#members').innerHTML = accessRows(id)
      say('Utente aggiunto alla lista di ' + c.name + '.', true)
      break
    }
    case 'roles': {
      if (!on('org') && !orgRoles.some((v, i) => v && i !== id))
        return say('Deve restare almeno un admin org.')
      const next = channels.map((_, j) => j).filter(j => on('grant' + j))
      if (next.some(j => !identities[id].includes(channels[j].client)))
        return say('Prima collega l’account chat con link.')
      orgRoles[id] = on('org')
      grants[id] = next
      updateRoles()
      go(admin() ? 'users' : 'dashboard')
      break
    }
    case 'provider':
    case 'firstProvider':
      storeProvider(a === 'firstProvider')
      break
    case 'connector': {
      const c = connectors[id]
      if (!['Valida', 'Invariata'].includes(val('key')))
        return say('Chiave non accettata. Nessuna modifica.')
      if (val('key') === 'Valida') c.hint = '08cd'
      if (c.custom) {
        const read = val('toolType') === 'lettura'
        c.reads = read ? ['example_tool'] : []
        c.writes = read ? [] : ['example_tool']
      }
      c.active = on('active')
      c.channels = channels.map((_, j) => j).filter(j => on('channel' + j))
      c.allowed = [...c.reads, ...c.writes].filter(on)
      go('connectors')
      break
    }
    case 'mcp': {
      let url
      try {
        url = new URL(val('url'))
      } catch {}
      if (url?.protocol !== 'https:' || val('key') !== 'Valida')
        return say('Verifica URL HTTPS e chiave.')
      connectors.push({
        name: url.hostname,
        custom: true,
        active: true,
        channels: [],
        hint: '8d70',
        reads: [],
        writes: ['example_tool'],
        allowed: [],
      })
      go('connectors/' + (connectors.length - 1))
      break
    }
    case 'env':
      storeEnv()
      break
    case 'plugin': {
      const ids = channels.map((_, j) => j).filter(j => on('ch' + j))
      if (val('scope') === 'Canali scelti' && !ids.length) return say('Seleziona almeno un canale.')
      Object.assign(plugins[id], { scope: val('scope'), ids })
      go('plugins')
      break
    }
    case 'market':
      openModal(
        'Marketplace git',
        select('market', 'Repository di esempio', ['learnn-com/docs-skills', 'Manifest assente']) +
          btn('addMarket', 'Aggiungi', 'primary'),
      )
      break
    case 'addMarket':
      if (val('market') === 'Manifest assente')
        return say('Manifest non trovato. Verifica il repository.')
      if (!extraMarket) plugins.push({ name: 'docs-check', scope: 'Spento', ids: [] })
      extraMarket = true
      render()
      break
    case 'update':
      pin = 'c8e42b1'
      render()
      break
    case 'agent':
      if (agentState === 'active') agentState = 'off'
      else {
        agentState = 'installing'
        setTimeout(() => {
          agentState = 'active'
          if (view === 'plugins' && logged && admin() && id === undefined && !dialog.open) render()
        }, 1600)
      }
      render()
      break
    case 'manifest':
      manifest = true
      render()
      break
    case 'slackEdit':
      setupPage = 'slack'
      render()
      break
    case 'slack':
      if (val('key') !== 'Valida' || val('secret') !== 'Formato valido')
        return say(
          'Controlla token, permessi e formato del signing secret. Nessun valore sostituito.',
        )
      chatStep = true
      setupPage = ''
      render()
      break
    default:
      if (a.startsWith('remove-')) {
        channels[id].users.splice(Number(a.slice(7)), 1)
        $('#members').innerHTML = accessRows(id)
        say('Utente rimosso dalla lista.', true)
      }
  }
}
document.addEventListener('click', e => {
  const action = e.target.closest('[data-act]')?.dataset.act
  if (action) act(action)
  const anchor = e.target.closest('a')
  if (anchor?.classList.contains('skip')) {
    e.preventDefault()
    main.focus()
  } else if (anchor?.hash === location.hash && anchor) {
    e.preventDefault()
    render()
  }
})
document.addEventListener('change', ({ target: t }) => {
  if (t === scene || t === role) {
    lastNote = ''
    resetScene()
    return
  }
  if (t.name === 'mode') $('#options').hidden = t.value !== 'Personalizza'
  if (t.name === 'scope') $('#scope').hidden = t.value !== 'Canali scelti'
  if (t.name === 'agent') {
    $('#idle').innerHTML = idleField(t.value)
    $('#envProvider').innerHTML = select('provider', 'Provider', availableProviders(t.value))
  }
  if (t.name === 'provider' || t.name === 'agent') {
    const p = providers.find(p => p.name === val('provider'))
    if (view === 'envs')
      $('#envModel').innerHTML = select('model', 'Modello di default', p?.models || [])
    if (view === 'setup' || view === 'providers') {
      $('[name=models]').value = p.models.join(', ')
      $('[name=cap]').value = p.cap
    }
  }
})
window.addEventListener('hashchange', () => render())
render(false)
