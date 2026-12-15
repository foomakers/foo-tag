import type { Translations } from 'fumadocs-ui/i18n'

export const localizedLanguages = ['it', 'es', 'de', 'fr'] as const
export const languages = ['en', ...localizedLanguages] as const
export type Language = (typeof languages)[number]
export type LocalizedLanguage = (typeof localizedLanguages)[number]

export const languageNames: Record<Language, string> = {
  en: 'English',
  it: 'Italiano',
  es: 'Español',
  de: 'Deutsch',
  fr: 'Français',
}

export function isLocalizedLanguage(value: string): value is LocalizedLanguage {
  return localizedLanguages.some(language => language === value)
}

export function languageForPath(path: string): Language {
  const language = path.split('/')[1] ?? ''
  return isLocalizedLanguage(language) ? language : 'en'
}

export function localizedPath(language: Language, path: string): string {
  return language === 'en' ? path : '/' + language + (path === '/' ? '' : path)
}

export const interfaceCopy: Record<LocalizedLanguage, Translations & { fallback: string }> = {
  it: {
    search: 'Cerca',
    searchNoResult: 'Nessun risultato',
    toc: 'In questa pagina',
    tocNoHeadings: 'Nessuna sezione',
    lastUpdate: 'Ultimo aggiornamento',
    chooseLanguage: 'Lingua',
    nextPage: 'Pagina successiva',
    previousPage: 'Pagina precedente',
    chooseTheme: 'Tema',
    editOnGithub: 'Modifica su GitHub',
    fallback: 'Questa pagina è attualmente disponibile in inglese.',
  },
  es: {
    search: 'Buscar',
    searchNoResult: 'Sin resultados',
    toc: 'En esta página',
    tocNoHeadings: 'Sin secciones',
    lastUpdate: 'Última actualización',
    chooseLanguage: 'Idioma',
    nextPage: 'Página siguiente',
    previousPage: 'Página anterior',
    chooseTheme: 'Tema',
    editOnGithub: 'Editar en GitHub',
    fallback: 'Esta página está disponible actualmente en inglés.',
  },
  de: {
    search: 'Suchen',
    searchNoResult: 'Keine Ergebnisse',
    toc: 'Auf dieser Seite',
    tocNoHeadings: 'Keine Abschnitte',
    lastUpdate: 'Zuletzt aktualisiert',
    chooseLanguage: 'Sprache',
    nextPage: 'Nächste Seite',
    previousPage: 'Vorherige Seite',
    chooseTheme: 'Design',
    editOnGithub: 'Auf GitHub bearbeiten',
    fallback: 'Diese Seite ist derzeit auf Englisch verfügbar.',
  },
  fr: {
    search: 'Rechercher',
    searchNoResult: 'Aucun résultat',
    toc: 'Sur cette page',
    tocNoHeadings: 'Aucune section',
    lastUpdate: 'Dernière mise à jour',
    chooseLanguage: 'Langue',
    nextPage: 'Page suivante',
    previousPage: 'Page précédente',
    chooseTheme: 'Thème',
    editOnGithub: 'Modifier sur GitHub',
    fallback: 'Cette page est actuellement disponible en anglais.',
  },
}
