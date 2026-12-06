import canvas from './locales/en/canvas.json' with { type: 'json' }
import collaboration from './locales/en/collaboration.json' with { type: 'json' }
import experiments from './locales/en/experiments.json' with { type: 'json' }
import management from './locales/en/management.json' with { type: 'json' }
import inspector from './locales/en/inspector.json' with { type: 'json' }
import shared from './locales/en/shared.json' with { type: 'json' }

export const languageKey = 'workbench:language'
export const languageChoices = Object.freeze(['auto', 'zh-CN', 'en'])
export const englishMessages = Object.freeze({ ...canvas, ...collaboration, ...experiments, ...management, ...inspector, ...shared })

export function readLanguagePreference(storage = globalThis.localStorage) {
  try {
    const preference = storage?.getItem(languageKey)
    return languageChoices.includes(preference) ? preference : 'auto'
  } catch { return 'auto' }
}

export function resolveLanguage(preference = 'auto', browserLanguage = 'zh-CN') {
  if (preference === 'zh-CN' || preference === 'en') return preference
  return /^zh(?:-|$)/i.test(browserLanguage || 'zh-CN') ? 'zh-CN' : 'en'
}

export function writeLanguagePreference(preference, storage = globalThis.localStorage) {
  if (!languageChoices.includes(preference)) throw new Error('Invalid language preference')
  storage?.setItem(languageKey, preference)
}

// One locale per application load. This also supports labels initialized at module scope.
// Server-side and test imports do not change the canonical project language.
export const uiLocale = typeof window === 'undefined' ? 'zh-CN'
  : resolveLanguage(readLanguagePreference(), globalThis.navigator?.language)

export function translateUi(locale, source, ...values) {
  if (Array.isArray(source) && Object.hasOwn(source, 'raw')) {
    const key = source.join('{#}')
    if (locale === 'en' && Object.hasOwn(englishMessages, key)) {
      let index = 0
      return englishMessages[key].replace(/\{(#|\d+)\}/g, (_, position) =>
        String(values[position === '#' ? index++ : Number(position)] ?? ''))
    }
    return source.reduce((text, part, i) => text + (i ? String(values[i - 1]) : '') + part, '')
  }
  return locale === 'en' && typeof source === 'string' && Object.hasOwn(englishMessages, source)
    ? englishMessages[source] : source
}

// Only pass app-authored UI messages here; never pass user project text or evidence.
export function uiText(source, ...values) {
  return translateUi(uiLocale, source, ...values)
}

export function localizeLabels(labels) {
  return Object.fromEntries(Object.entries(labels).map(([key, label]) => [key, uiText(label)]))
}
