// Scenari locali. Solo identificativi fittizi, nessuna chiave.
const $ = id => document.getElementById(id)
const scene = $('scene')
const dialog = document.querySelector('dialog')
const repos = ['catalogo', 'pagamenti', 'ricerca']
const names = { 81042: 'Atlante Demo', 81095: 'Faro Demo', 81016: 'Levante Demo' }
const errors = {
  '': 'Scegli un esito per la chiave di prova.',
  invalid:
    'App ID e chiave non corrispondono. Verifica che la chiave appartenga all’App selezionata e riprova.',
  timeout: 'Tempo scaduto durante l’autenticazione. Riprova tra poco.',
  failed: 'Salvataggio non riuscito. Riprova tra poco.',
}
const results = {
  ok: ['Verificato', 'good', 'Tutti i permessi richiesti sono presenti.'],
  blocked: ['Bloccato', '', 'Aggiungi il repository all’installazione su GitHub.'],
  permission: [
    'Bloccato',
    '',
    'Manca il permesso di scrittura per Issues. Controlla i permessi su GitHub.',
  ],
  unknown: ['Sconosciuto', 'neutral', 'Verifica non disponibile. Riprova tra poco.'],
}
let env, override, access, returned

function render(view = 'access', message = '') {
  const active = override || env
  const editing = !active || view === 'edit'
  const checking = active && view === 'access'
  const count = access.filter(status => status === 'ok').length
  $('notice').hidden = !message
  $('notice').textContent = message
  $('status').textContent = !active
    ? 'Non configurata'
    : count === 3
      ? 'Accesso verificato'
      : count
        ? 'Accesso parziale'
        : 'Accesso bloccato'
  $('status').className = 'badge ' + (!active ? 'neutral' : count === 3 ? 'good' : '')
  $('identity').hidden = !active
  $('name').textContent = names[active] || ''
  $('id').textContent = active
  $('source').textContent = override ? 'Console' : 'Ambiente'
  $('priority').textContent = !override
    ? 'Nessuna credenziale in console.'
    : env
      ? 'La console prevale sull’ambiente.'
      : 'Nessuna App nell’ambiente.'
  $('manage').hidden = !checking
  $('edit').textContent = override ? 'Sostituisci credenziali' : 'Configura in console'
  $('remove').hidden = !override
  $('editor').hidden = !editing
  $('error').hidden = true
  $('app').value = active || '81042'
  $('key').value = ''
  $('heading').textContent = override ? 'Sostituisci credenziali' : 'Configura in console'
  $('intro').textContent = active
    ? 'Una coppia valida sostituisce le credenziali attive anche con accesso parziale.'
    : 'Nessuna App in console o nell’ambiente. Salva App ID e chiave insieme. Se sono validi, puoi salvare anche senza accesso ai repository.'
  $('cancel').hidden = !active
  $('rollback').hidden = view !== 'remove'
  $('fallback').textContent = env
    ? 'Tornerai a usare Levante Demo (App ID 81016) dall’ambiente del servizio.'
    : 'Senza una GitHub App nell’ambiente, tornerai alla modalità precedente senza App.'
  $('access').hidden = !checking
  $('install').hidden = !checking || count === 3
  $('guide').hidden = view === 'remove' || (count === 3 && checking)
  const timing = document.querySelector('.timing')
  if (checking) $('main').append(timing)
  else document.querySelector(editing ? '#editor .actions' : '#rollback .actions').before(timing)
  $('count').textContent = count + ' su 3 con accesso verificato'
  $('repos').innerHTML = access
    .map((status, i) => {
      const [label, tone, detail] = results[status]
      return `<li><div class="row split"><code>officina-demo/${repos[i]}</code><strong class="badge ${tone}">${label}</strong></div><small>${detail}</small></li>`
    })
    .join('')
  if (message) $('notice').focus()
}

function rejection(reason) {
  $('key').value = ''
  $('error').hidden = false
  $('error').textContent =
    errors[reason] +
    (override || env
      ? ' La configurazione attiva resta invariata.'
      : ' Nessuna credenziale salvata.')
}

function reset() {
  const state = scene.value
  env = state === 'empty' ? '' : '81016'
  override = !env || state === 'env' ? '' : '81042'
  access = env ? ['ok', 'blocked', 'unknown'] : []
  returned = false
  render(state === 'error' ? 'edit' : state === 'remove' ? 'remove' : 'access')
  if (state === 'error') rejection('invalid')
}

$('edit').onclick = () => {
  render('edit')
  $('app').focus()
}
$('cancel').onclick = () => {
  render()
  $('edit').focus()
}
$('save').onclick = () => {
  const choice = $('key').value
  if (choice !== 'valid') {
    rejection(choice)
    $('error').focus()
    return
  }
  const next = $('app').value
  const rotating = next === override
  const sameApp = next === (override || env)
  if (!sameApp) {
    access = next === '81095' ? ['blocked', 'permission', 'blocked'] : ['ok', 'blocked', 'unknown']
    returned = false
  }
  if (returned) access = repos.map(() => 'ok')
  override = next
  render(
    'access',
    rotating
      ? 'Chiave sostituita. App ID invariato.'
      : 'Credenziali salvate in console. Controlla gli esiti per ciascun repository.',
  )
}
$('remove').onclick = () => {
  render('remove')
  document.querySelector('#rollback h2').focus()
}
$('keep').onclick = () => {
  render()
  $('remove').focus()
}
$('confirm').onclick = () => {
  override = ''
  returned = false
  access = env ? ['ok', 'blocked', 'unknown'] : []
  render(
    'access',
    env
      ? 'Credenziali rimosse dalla console. Fonte ripristinata dall’ambiente.'
      : 'Credenziali rimosse. Ripristinata la modalità precedente senza App.',
  )
}
$('install').onclick = () => dialog.showModal()
$('close').onclick = () => dialog.close()
$('back').onclick = () => {
  dialog.close()
  returned = true
  $('notice').hidden = false
  $('notice').textContent = 'Rientro simulato. Seleziona Riprova per controllare i repository.'
  $('retry').focus()
}
$('retry').onclick = () => {
  access = access.map(status => (returned || status === 'unknown' ? 'ok' : status))
  render(
    'access',
    access.every(status => status === 'ok')
      ? 'Verifica completata. Tutti i repository sono accessibili.'
      : 'Verifica completata. Controlla i repository ancora bloccati.',
  )
}
$('theme').onclick = () => {
  const dark = document.documentElement.classList.toggle('dark')
  document.querySelector('#theme span').textContent = dark ? 'Tema chiaro' : 'Tema scuro'
}
scene.onchange = reset
scene.value = new URLSearchParams(location.search).get('scenario') || 'partial'
if (!scene.value) scene.value = 'partial'
reset()
