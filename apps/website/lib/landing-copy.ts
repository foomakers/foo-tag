import type { LocalizedLanguage } from './locales'

interface LandingCopy {
  title: string
  description: string
  start: string
  docs: string
  slack: string
  security: string
  run: string
  sections: readonly (readonly [string, string])[]
}

export const landingCopy: Record<LocalizedLanguage, LandingCopy> = {
  it: {
    title: 'Rifinisci il lavoro con il tuo team, in un thread Slack',
    description:
      'Menziona il bot in un canale collegato a un repository. L’agente esegue le skill di quel repository in una sandbox isolata; tutti lo guidano nel thread.',
    start: 'Per iniziare',
    docs: 'Documentazione',
    slack: 'Usarlo in Slack',
    security: 'Modello di sicurezza',
    run: 'Gestirlo',
    sections: [
      [
        'Cosa fa',
        'Più persone guidano la stessa sessione dell’agente in un thread. Le skill arrivano dal repository collegato e le storie rifinite finiscono sulla issue in Linear o GitHub Issues.',
      ],
      [
        'Come funziona in un thread Slack',
        'Menzioni il bot, il triage decide se serve un job, il job clona il repository in una sandbox, il team lavora nel thread e il risultato viene scritto sul tracker.',
      ],
      [
        'Sicuro per costruzione',
        'Niente rete e niente segreti nella sandbox. Gli strumenti passano da un credential proxy con permessi per skill e per utente, e ogni scrittura viene registrata prima di avvenire.',
      ],
      [
        'Stato e prezzi',
        'Gratuito e self-hosted: è uno strumento interno di Learnn. È un proof of concept (incremento 1), senza SLA.',
      ],
    ],
  },
  es: {
    title: 'Refina el trabajo con tu equipo, en un hilo de Slack',
    description:
      'Menciona al bot en un canal vinculado a un repositorio. El agente ejecuta las skills de ese repositorio en un sandbox aislado; todos lo guían en el hilo.',
    start: 'Primeros pasos',
    docs: 'Documentación',
    slack: 'Usarlo en Slack',
    security: 'Modelo de seguridad',
    run: 'Desplegarlo',
    sections: [
      [
        'Qué hace',
        'Varias personas guían la misma sesión del agente en un hilo. Las skills vienen del repositorio vinculado y las historias refinadas llegan a la incidencia en Linear o GitHub Issues.',
      ],
      [
        'Cómo funciona en un hilo de Slack',
        'Mencionas al bot, el triaje decide si hace falta un job, el job clona el repositorio en un sandbox, el equipo trabaja en el hilo y el resultado se escribe en el gestor de incidencias.',
      ],
      [
        'Seguro por diseño',
        'Sin red ni secretos en el sandbox. Las herramientas pasan por un credential proxy con permisos por skill y por usuario, y cada escritura se registra antes de producirse.',
      ],
      [
        'Estado y precio',
        'Gratuito y autoalojado: es una herramienta interna de Learnn. Es una prueba de concepto (incremento 1), sin SLA.',
      ],
    ],
  },
  de: {
    title: 'Verfeinere Arbeit mit deinem Team, in einem Slack-Thread',
    description:
      'Erwähne den Bot in einem Kanal, der mit einem Repository verbunden ist. Der Agent führt dessen Skills in einer isolierten Sandbox aus; alle steuern ihn im Thread.',
    start: 'Erste Schritte',
    docs: 'Dokumentation',
    slack: 'In Slack nutzen',
    security: 'Sicherheitsmodell',
    run: 'Selbst betreiben',
    sections: [
      [
        'Was es tut',
        'Mehrere Personen steuern dieselbe Agenten-Sitzung in einem Thread. Die Skills stammen aus dem verbundenen Repository, und verfeinerte Stories landen im Issue in Linear oder GitHub Issues.',
      ],
      [
        'So funktioniert es im Slack-Thread',
        'Du erwähnst den Bot, die Triage entscheidet, ob ein Job nötig ist, der Job klont das Repository in eine Sandbox, das Team arbeitet im Thread, und das Ergebnis wird in den Tracker geschrieben.',
      ],
      [
        'Sicher durch Konstruktion',
        'Kein Netzwerk und keine Secrets in der Sandbox. Werkzeuge laufen über einen Credential Proxy mit Berechtigungen pro Skill und Person, und jeder Schreibzugriff wird vorher protokolliert.',
      ],
      [
        'Status und Preis',
        'Kostenlos und selbst betrieben: ein internes Werkzeug von Learnn. Ein Proof of Concept (Inkrement 1), ohne SLA.',
      ],
    ],
  },
  fr: {
    title: 'Affinez le travail avec votre équipe, dans un fil Slack',
    description:
      'Mentionnez le bot dans un canal lié à un dépôt. L’agent exécute les skills de ce dépôt dans un sandbox isolé ; tout le monde le pilote dans le fil.',
    start: 'Premiers pas',
    docs: 'Documentation',
    slack: 'L’utiliser dans Slack',
    security: 'Modèle de sécurité',
    run: 'L’héberger',
    sections: [
      [
        'Ce qu’il fait',
        'Plusieurs personnes pilotent la même session de l’agent dans un fil. Les skills viennent du dépôt lié et les stories affinées arrivent sur le ticket dans Linear ou GitHub Issues.',
      ],
      [
        'Fonctionnement dans un fil Slack',
        'Vous mentionnez le bot, le triage décide si un job est nécessaire, le job clone le dépôt dans un sandbox, l’équipe travaille dans le fil et le résultat est écrit dans le gestionnaire de tickets.',
      ],
      [
        'Sûr par construction',
        'Ni réseau ni secrets dans le sandbox. Les outils passent par un credential proxy avec des droits par skill et par personne, et chaque écriture est enregistrée avant d’avoir lieu.',
      ],
      [
        'Statut et prix',
        'Gratuit et auto-hébergé : un outil interne de Learnn. Une preuve de concept (incrément 1), sans SLA.',
      ],
    ],
  },
}
