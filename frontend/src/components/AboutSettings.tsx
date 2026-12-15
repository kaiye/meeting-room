import { ArrowUpRight, AudioLines, RefreshCw } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { version as webVersion } from '../../package.json'
import { desktopBridge } from '../desktopBridge'
import { locale, useLanguage } from '../i18n'

type UpdateStatus = {
  version: string
  build: string
  checks: boolean
  install: boolean
  canInstall: boolean
  canCheck: boolean
  lastCheck: number
  current: boolean
  available: string
  waiting: boolean
  installPending: boolean
}

const project = 'https://github.com/kaiye/meeting-room'

export default function AboutSettings() {
  const language = useLanguage()
  const tr = (en: string, zh: string) => language === 'zh' ? zh : en
  const [status, setStatus] = useState<UpdateStatus>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const sequence = useRef(0)

  async function update(action: 'updateStatus' | 'automaticChecks' | 'automaticInstall' | 'checkForUpdates', enabled?: boolean) {
    if (!desktopBridge) return
    const request = ++sequence.current
    if (action !== 'updateStatus') setBusy(true)
    try {
      const result = await desktopBridge.postMessage(enabled === undefined ? { action } : { action, enabled }) as UpdateStatus
      if (request === sequence.current) {
        setStatus(result)
        setError('')
      }
    } catch (e) {
      if (request === sequence.current) setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (request === sequence.current) setBusy(false)
    }
  }

  useEffect(() => {
    if (!desktopBridge || busy) return
    // Read Sparkle's local state only. The scheduler owns network checks.
    const refresh = () => void update('updateStatus')
    refresh()
    const timer = window.setInterval(refresh, 2000)
    return () => window.clearInterval(timer)
  }, [busy])

  const message = status?.waiting ? tr('Waiting for active tasks to finish', '等待当前任务完成后安装')
    : status?.installPending ? tr('Update ready to install on quit', '更新已就绪，退出时安装')
    : status?.available ? tr(`Version ${status.available} is available`, `有新版本 ${status.available}`)
    : status?.current ? tr('You’re up to date', '已是最新版本')
    : status?.lastCheck ? tr('Last checked ', '上次检查 ') + new Date(status.lastCheck * 1000).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' })
    : ''

  const toggle = (action: 'automaticChecks' | 'automaticInstall', title: string, checked = false, disabled = false) => (
    <button type="button" role="switch" aria-checked={checked} disabled={busy || !status || disabled}
      onClick={() => update(action, !checked)}
      className="flex w-full items-center justify-between gap-4 py-3 text-left text-sm disabled:opacity-50">
      {title}
      <span aria-hidden className={`flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors ${checked ? 'bg-accent' : 'bg-rule-strong'}`}>
        <span className={`h-4 w-4 rounded-full bg-white shadow-sm transition-transform ${checked ? 'translate-x-4' : ''}`} />
      </span>
    </button>
  )

  return (
    <section className="px-1 pb-1">
      <div className="flex flex-wrap items-center gap-3 pb-4 pt-2">
        <span className="grid h-11 w-11 place-items-center rounded-full bg-surface text-accent shadow-control"><AudioLines size={24} /></span>
        <div className="min-w-0 flex-1 select-text">
          <h3 className="font-display text-base font-semibold tracking-tight">Meeting Room</h3>
          <p className="mr-tabular text-xs text-muted">
            {tr('Version', '版本')} {desktopBridge ? (status ? `${status.version} (${status.build})` : '…') : webVersion}
          </p>
        </div>
        {desktopBridge && (
          <button type="button" disabled={busy || !status?.canCheck || status?.waiting}
            onClick={() => update('checkForUpdates')} className="mr-btn-secondary gap-1.5">
            <RefreshCw size={14} className={status && !status.canCheck && !status.waiting ? 'animate-spin' : ''} />
            {tr('Check for updates', '检查更新')}
          </button>
        )}
      </div>
      {error && <p role="alert" className="pb-3 text-xs text-danger">{error}</p>}
      {message && <p role="status" className="pb-3 text-right text-xs text-ink-2">{message}</p>}
      {desktopBridge && (
        <div className="divide-y divide-rule-soft border-y border-rule-soft">
          {toggle('automaticChecks', tr('Automatically check for updates', '自动检查更新'), status?.checks)}
          {toggle('automaticInstall', tr('Automatically download and install on quit', '自动下载并在退出时安装'), status?.install, !status?.canInstall)}
        </div>
      )}
      <div className="flex items-center gap-5 pt-4 text-xs font-medium text-accent">
        <a href={project + '/releases'} target="_blank" rel="noreferrer" className="flex items-center gap-1">{tr('Release notes', '更新日志')}<ArrowUpRight size={13} /></a>
        <a href={project} target="_blank" rel="noreferrer" className="flex items-center gap-1">{tr('Project on GitHub', '项目主页')}<ArrowUpRight size={13} /></a>
      </div>
    </section>
  )
}
