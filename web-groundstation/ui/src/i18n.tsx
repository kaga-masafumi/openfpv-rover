import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from 'react'
import catalog from './catalog.json'

export const languages = {
  en: 'English', ja: '日本語', 'zh-CN': '简体中文', ko: '한국어',
  es: 'Español', fr: 'Français', de: 'Deutsch', 'pt-BR': 'Português (Brasil)',
}
type Locale = keyof typeof languages
const preference = 'openfpv-language'
const Language = createContext<{locale: Locale; select: (code: Locale) => void}>({locale: 'en', select: () => {}})

function initial(): Locale {
  try {
    const key = localStorage.getItem(preference)
    if (key && Object.hasOwn(languages, key)) return key as Locale
  } catch { /* Storage can be blocked. */ }
  return 'en'
}

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [locale, setLocale] = useState(initial)
  useLayoutEffect(() => { document.documentElement.lang = locale }, [locale])
  function select(code: Locale) {
    setLocale(code)
    try { localStorage.setItem(preference, code) } catch { /* Keep this tab's choice. */ }
  }
  return <Language.Provider value={{ locale, select }}>{children}</Language.Provider>
}

// Keep server notices and asynchronous recording events in their source form.
// Translate at render time so messages already on screen follow a language change.
export function useLanguage() {
  const { locale, select } = useContext(Language)
  function t(source: string, value?: string) {
    const row: Partial<Record<Locale, string>> | undefined = Object.hasOwn(catalog, source) ? catalog[source as keyof typeof catalog] : undefined
    const text = locale === 'ja' || !row ? source : row[locale] ?? row.en ?? source
    return value === undefined ? text : text.replace('{n}', () => value)
  }
  const decimal = (n: number) => n.toLocaleString(locale, {minimumFractionDigits: 1, maximumFractionDigits: 1})
  return { locale, select, t, decimal }
}

export function LanguagePicker() {
  const { locale, select, t } = useLanguage()
  return <label className="language">{t('言語')}
    <select value={locale} onChange={e => select(e.currentTarget.value as Locale)}>
      {Object.entries(languages).map(([code, name]) => <option key={code} lang={code} value={code}>{name}</option>)}
    </select>
  </label>
}
