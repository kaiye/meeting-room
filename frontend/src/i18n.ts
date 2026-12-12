import { desktopBridge } from './desktopBridge'
import { useSyncExternalStore } from 'react'
import interfaceMessages from './messages.json'
import templateMessages from '../../internal/summarize/template_en.json'
const messages = { ...interfaceMessages, ...templateMessages }

type Language = 'en' | 'zh'
const key = 'meeting-room.language'
function readLanguage(): Language {
  return (localStorage.getItem(key) ?? localStorage.getItem('meeting-room.settings-language')) === 'zh' ? 'zh' : 'en'
}
let language = readLanguage()
const listeners = new Set<() => void>()
function apply(next: Language) {
  language = next
  document.documentElement.lang = locale()
  void desktopBridge?.postMessage({action: "language", language}).catch(() => {})
  listeners.forEach(listener => listener())
}
export function setLanguage(next: Language) {
  localStorage.setItem(key, next)
  apply(next)
}
window.addEventListener('storage', event => {
  if (event.key === key || event.key === null) apply(readLanguage())
})
export function locale() { return language === 'zh' ? 'zh-CN' : 'en-US' }
apply(language)
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
export function useLanguage() { return useSyncExternalStore(subscribe, () => language) }
export function ui(source: string, ...values: unknown[]): string {
  const pattern = language === 'zh' ? source : (messages as Record<string,string>)[source] ?? source
  return values.length ? pattern.replace(/\{(\d+)\}/g, (_, i) => String(values[Number(i)])) : pattern
}
