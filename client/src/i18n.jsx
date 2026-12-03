// Chinese by default, English on request; the choice is remembered.
// t('section.key', { var }) fills {{var}}; a missing key falls back to
// English, then to the key itself so it is easy to spot.
import React, { createContext, useCallback, useContext, useMemo, useState } from 'react';
import { MESSAGES } from './messages';

const LANG_KEY = 'kol_agent_lang';
export const LANGS = ['zh', 'en'];

function lookup(dict, key) {
  let o = dict;
  for (const part of key.split('.')) {
    if (o == null || typeof o !== 'object') return undefined;
    o = o[part];
  }
  return typeof o === 'string' ? o : undefined;
}

export function translate(lang, key, vars) {
  const raw = lookup(MESSAGES[lang], key) ?? lookup(MESSAGES.en, key) ?? key;
  if (!vars) return raw;
  return raw.replace(/\{\{\s*(\w+)\s*\}\}/g, (m, name) => (vars[name] === undefined || vars[name] === null ? m : String(vars[name])));
}

function initialLang() {
  try {
    const saved = localStorage.getItem(LANG_KEY);
    if (LANGS.includes(saved)) return saved;
  } catch { /* storage unavailable */ }
  return 'zh';
}

const I18nContext = createContext({ lang: 'zh', setLang: () => {}, t: (k, v) => translate('zh', k, v) });

export function I18nProvider({ children }) {
  const [lang, setLangState] = useState(initialLang);
  const setLang = useCallback((next) => {
    if (!LANGS.includes(next)) return;
    setLangState(next);
    try { localStorage.setItem(LANG_KEY, next); } catch { /* storage unavailable */ }
    document.documentElement.lang = next === 'zh' ? 'zh-CN' : 'en';
  }, []);
  const t = useCallback((key, vars) => translate(lang, key, vars), [lang]);
  const value = useMemo(() => ({ lang, setLang, t }), [lang, setLang, t]);
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export const useI18n = () => useContext(I18nContext);
