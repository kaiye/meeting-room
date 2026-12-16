import { storageBridge, isWindowsDesktop } from '../desktopBridge'
import { setLanguage, useLanguage, ui } from '../i18n'
import { Loader2, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { api, type Settings, type Template } from '../api'
import Modal from './Modal'
import AboutSettings from './AboutSettings'
import { useSlidingIndicator } from './useSlidingIndicator'

type Section = {
  baseUrl: string
  model: string
  apiKey: string
  reasoningEffort?: string
  mode?: 'local' | 'remote'
  language?: string
  chunkSeconds?: number
  liveChunkSeconds?: number
}
const empty: Section = { baseUrl: '', model: '', apiKey: '' }
type LocalModel = { id: string; name: string; source: string; available: boolean; state: string; error?: string; stage?: string; bytes?: number; total?: number; stalled?: boolean; step?: number; steps?: number }
type FullTemplate = Template & { prompt: string; builtin: boolean }

export default function SettingsModal({ onClose }: { onClose: () => void }) {
  const language = useLanguage()
  const tr = (english: string, chinese: string) => language === 'zh' ? chinese : english
  const [tab, setTab] = useState<'transcribe' | 'summary' | 'context' | 'templates' | 'calendar' | 'storage' | 'about'>('transcribe')
  const tabSlider = useSlidingIndicator(tab, language)
  const [calendarUrl, setCalendarUrl] = useState('')
  const [transcribe, setTranscribe] = useState<Section>(empty)
  const [localModels, setLocalModels] = useState<LocalModel[]>([])
  const [remote, setRemote] = useState<Section>({ ...empty, baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-transcribe' })
  const [localId, setLocalId] = useState(isWindowsDesktop ? 'sensevoice-int8-diarize' : 'qwen3-asr-diarize')
  const [savedTranscribe, setSavedTranscribe] = useState<Section>(empty)
  const savedLocal = savedTranscribe.mode === 'local' ? savedTranscribe.model : ''
  const local = transcribe.mode === 'local'
  useEffect(() => {
    if (!local || tab !== 'transcribe') return
    let active = true
    const refresh = () => api<LocalModel[]>('/asr/models').then(rows => { if (active) setLocalModels(rows) })
      .catch(error => { if (active) setHint(error.message) })
    refresh()
    const timer = window.setInterval(refresh, 2500)
    return () => { active = false; clearInterval(timer) }
  }, [local, tab])

  const install = async (id: string) => {
    try {
      await api('/asr/models/' + id + '/install', { method: 'POST' })
      setLocalModels(await api<LocalModel[]>('/asr/models'))
    } catch (error) { setHint(String(error)) }
  }

  const [summary, setSummary] = useState<Section>(empty)
  const [context, setContext] = useState({ background: '', glossary: '' })
  // Structured glossary rows: hotword (correct term, sent to the ASR as a
  // decoding-bias hotword) + its common mis-transcriptions.
  const [glossRows, setGlossRows] = useState<Array<{ term: string; wrongs: string }>>([])
  const [manualModel, setManualModel] = useState<Record<string, boolean>>({})

  const parseGloss = (text: string) =>
    text
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const i = l.lastIndexOf('(常被误转录为:')
        if (i >= 0 && l.endsWith(')')) return { term: l.slice(0, i).trim(), wrongs: l.slice(i + 8, -1).trim() }
        return { term: l, wrongs: '' }
      })

  const serializeGloss = () =>
    glossRows
      .filter((r) => r.term.trim())
      .map((r) => {
        const ws = r.wrongs.split(/[,,、]+/).map((w) => w.trim()).filter(Boolean)
        return ws.length > 0 ? `${r.term.trim()}(常被误转录为:${ws.join('、')})` : r.term.trim()
      })
      .join('\n')
  const [models, setModels] = useState<Record<string, string[]>>({})
  const [modelErr, setModelErr] = useState<Record<string, string>>({})
  const [fetching, setFetching] = useState(false)
  const [hint, setHint] = useState('')
  const [busy, setBusy] = useState(false)

  const [storage, setStorage] = useState<{ current: string; pending: string }>()
  const storageAction = useCallback(async (action: 'storage' | 'chooseStorage' | 'cancelStorage') => {
    if (!storageBridge) return
    setBusy(true)
    setHint('')
    try {
      const result = await storageBridge.postMessage({action}) as { current: string; pending: string }
      setStorage(result)
    } catch (error) {
      setHint(error instanceof Error ? error.message : String(error))
    } finally { setBusy(false) }
  }, [])
  useEffect(() => {
    if (tab === 'storage') void storageAction('storage')
  }, [tab, storageAction])

  // Templates tab state
  const [templates, setTemplates] = useState<FullTemplate[]>([])
  const [editing, setEditing] = useState<FullTemplate | null>(null)
  const [isNew, setIsNew] = useState(false)

  // Speakers tab state

  const loadTemplates = useCallback(() => {
    api<FullTemplate[]>('/summary-templates').then(setTemplates).catch(console.error)
  }, [])

  useEffect(() => {
    api<Settings>('/settings')
      .then((s) => {
        setTranscribe(s.transcribe)
        setSavedTranscribe(s.transcribe)
        setSummary(s.summary)
        setContext(s.context ?? { background: '', glossary: '' })
        setGlossRows(parseGloss(s.context?.glossary ?? ''))
        setCalendarUrl(s.calendar?.icsUrl ?? '')
        if (s.transcribe.mode === 'remote' && s.transcribe.baseUrl) fetchModels('transcribe', s.transcribe)
        if (s.summary.baseUrl) fetchModels('summary', s.summary)
      })
      .catch((e) => setHint(tr("Could not load settings: ", "读取失败：") + e.message))
    loadTemplates()
  }, [loadTemplates])

  const fetchModels = async (kind: string, section: Section) => {
    if (!section.baseUrl.trim()) return
    setFetching(true)
    setModelErr((m) => ({ ...m, [kind]: '' }))
    try {
      const r = await api<{ ok: boolean; models?: string[]; error?: string }>('/settings/models', {
        method: 'POST',
        body: JSON.stringify({ baseUrl: section.baseUrl.trim(), apiKey: section.apiKey }),
      })
      if (r.ok && r.models) setModels((m) => ({ ...m, [kind]: r.models! }))
      else setModelErr((m) => ({ ...m, [kind]: r.error || tr("Request failed", "获取失败") }))
    } catch (e: any) {
      setModelErr((m) => ({ ...m, [kind]: e.message }))
    }
    setFetching(false)
  }

  const test = async () => {
    setBusy(true)
    setHint(tr("Testing…", "测试中…"))
    try {
      const r = await api<{ ok: boolean; baseUrl?: string; error?: string }>('/settings/transcribe/test', {
        method: 'POST',
        body: JSON.stringify(transcribe),
      })
      setHint(r.ok ? tr('Connected', '连接成功') : tr('Connection failed: ', '连接失败：') + r.error)
    } catch (e: any) {
      setHint(tr("Connection failed: ", "连接失败：") + e.message)
    }
    setBusy(false)
  }

  const persistTranscription = async (next: Section) => {
    await api('/settings/transcribe', { method: 'PUT', body: JSON.stringify(next) })
    setSavedTranscribe(next)
    window.dispatchEvent(new Event('transcription-settings-saved'))
  }

  const activate = async (model: string) => {
    setBusy(true)
    try {
      const next = { ...savedTranscribe, mode: 'local' as const, baseUrl: transcribe.baseUrl, apiKey: '', model }
      await persistTranscription(next)
      setTranscribe(current => ({ ...current, model }))
      setHint('')
    } catch (error) { setHint(String(error)) }
    finally { setBusy(false) }
  }

  const save = async () => {
    setBusy(true)
    try {
      if (tab === 'transcribe') {
        await persistTranscription(transcribe)
      }
      else if (tab === 'summary') await api('/settings/summary', { method: 'PUT', body: JSON.stringify(summary) })
      else if (tab === 'context') {
        const glossary = serializeGloss()
        setContext({ ...context, glossary })
        await api('/settings/context', { method: 'PUT', body: JSON.stringify({ ...context, glossary }) })
      } else if (tab === 'calendar') {
        await api('/settings/calendar', { method: 'PUT', body: JSON.stringify({ icsUrl: calendarUrl.trim() }) })
      }
      setHint(tr("Saved", "已保存"))
    } catch (e: any) {
      setHint(tr("Could not save: ", "保存失败：") + e.message)
    }
    setBusy(false)
  }

  const saveTemplate = async () => {
    if (!editing) return
    setBusy(true)
    try {
      if (isNew) await api('/summary-templates', { method: 'POST', body: JSON.stringify(editing) })
      else await api(`/summary-templates/${editing.id}`, { method: 'PUT', body: JSON.stringify(editing) })
      setEditing(null)
      loadTemplates()
      setHint(tr("Template saved", "模板已保存"))
    } catch (e: any) {
      setHint(tr("Could not save: ", "保存失败：") + e.message)
    }
    setBusy(false)
  }

  const deleteTemplate = async (t: FullTemplate) => {
    if (!confirm(tr(`Delete “${t.builtin ? ui(t.name) : t.name}”?`, `删除「${t.builtin ? ui(t.name) : t.name}」？`))) return
    try {
      await api(`/summary-templates/${t.id}`, { method: 'DELETE' })
      loadTemplates()
    } catch (e: any) {
      setHint(tr("Could not delete: ", "删除失败：") + e.message)
    }
  }

  const sectionForm = (kind: 'transcribe' | 'summary') => {
    const section = kind === 'transcribe' ? transcribe : summary
    const setSection = kind === 'transcribe' ? setTranscribe : setSummary
    const list = models[kind] ?? []
    const err = modelErr[kind]
    const options = section.model && !list.includes(section.model) ? [section.model, ...list] : list
    return (
      <>
        {kind === 'transcribe' && (
          <fieldset className="mb-4">
            <legend className="mb-2 text-sm font-medium">{tr("Transcription service", "转录方式")}</legend>
            <div className="flex gap-4">
              {(['local', 'remote'] as const).map(mode => (
                <label className="flex items-center gap-2 text-sm" key={mode}>
                  <input type="radio" name="transcription-mode" checked={transcribe.mode === mode}
                    onChange={() => {
                      setHint('')
                      if (mode === 'local') {
                        setRemote(transcribe)
                        setTranscribe({ ...transcribe, mode, model: localId, baseUrl: 'http://127.0.0.1:8100/v1', apiKey: '' })
                      } else {
                        setLocalId(transcribe.model)
                        setTranscribe({ ...transcribe, mode, baseUrl: remote.baseUrl, model: remote.model, apiKey: remote.apiKey })
                      }
                    }} />
                  {mode === 'local' ? tr("On device", "本机模型") : tr("Remote service", "远程服务")}
                </label>
              ))}
            </div>
          </fieldset>
        )}
        {kind === 'transcribe' && local ? (
          <div className="mb-4 divide-y divide-rule rounded-md border border-rule px-3">
            {localModels.map(m => {
              const downloading = m.state === 'downloading'
              const inUse = m.state === 'installed' && m.id === savedLocal
              const percent = downloading && (m.stage === 'weights' || m.stage === 'runtime') && m.total
                ? Math.min(99, Math.floor(100 * (m.bytes || 0) / m.total)) : null
              let caption = tr('Download', '下载')
              if (downloading) {
                if (m.stalled) caption = tr('Waiting for data', '等待数据')
                else if (m.stage === 'runtime') caption = tr('Installing transcription engine…', '正在安装转录引擎…')
                else if (m.stage === 'dependencies') caption = tr('Installing dependencies', '安装依赖') + ' ' + m.step + '/' + m.steps
                else if (m.stage === 'weights') caption = tr('Downloading', '下载中')
                else caption = tr('Connecting…', '连接中…')
                if (percent != null) caption += ' ' + percent + '%'
              } else if (inUse) caption = tr('In use', '使用中')
              else if (!m.available) caption = tr('Runtime unavailable', '运行环境不可用')
              else if (m.state === 'installed') caption = tr('Use model', '切换使用')
              else if (m.state === 'failed') caption = tr('Retry download', '重试下载')
              return (
              <div key={m.id} className="flex items-center justify-between gap-3 py-3">
                <div className="min-w-0 text-sm">
                  <span>{m.id === "funasr-paraformer-diarize" ? tr("Paraformer (Chinese)", "Paraformer 中文") : m.name}{(m.id === 'qwen3-asr-diarize' || m.id === 'sensevoice-int8-diarize') && m.available && tr(" · Recommended", " · 推荐")}
                    <a href={m.source} target="_blank" rel="noreferrer" className="block text-xs text-accent">
                      {m.id === 'sensevoice-int8-diarize' ? 'GitHub · sherpa-onnx · 195 MB' : m.source.includes('huggingface.co') ? 'Hugging Face · MLX Community' : 'ModelScope · ' + m.source.split('/')[4]}
                    </a>
                    {m.error && <span className="block text-xs text-danger">{m.error}</span>}
                  </span>
                </div>
                <div className="ml-auto flex shrink-0 items-center gap-2">
                  {m.state === 'installed' && m.id !== savedLocal && <button type="button" title={tr("Remove model", "移除本机模型")} aria-label={tr('Remove ', '移除 ') + m.name}
                    onClick={async () => {
                      if (!window.confirm(tr(`Remove ${m.name} from this device?`, `移除本机的 ${m.name}？`))) return
                      try {
                        await api('/asr/models/' + m.id, { method: 'DELETE' })
                        setLocalModels(await api<LocalModel[]>('/asr/models'))
                      } catch (error) { setHint(String(error)) }
                    }} className="p-1 text-muted hover:text-danger"><Trash2 size={14} /></button>}
                  <button type="button" className="mr-btn-secondary relative isolate overflow-hidden"
                    disabled={busy || inUse || downloading || !m.available}
                    title={downloading && m.total ? ((m.bytes || 0) / 1048576).toFixed(1) + ' / ' + (m.total / 1048576).toFixed(1) + ' MiB' : undefined}
                    onClick={() => m.state === 'installed' ? activate(m.id) : install(m.id)}>
                    {percent != null && <span aria-hidden="true" className="absolute inset-y-0 left-0 bg-accent/25 transition-[width]" style={{ width: percent + '%' }} />}
                    <span className="relative">{caption}</span>
                  </button>
                </div>
              </div>
              )
            })}
          </div>
        ) : (
          <div className={kind === 'summary' ? 'grid gap-x-4 sm:grid-cols-2' : undefined}>
            <div className="mb-3">
              <label className="mb-1 block text-xs font-medium text-ink-2">
                {tr('Service URL', '服务地址')}
              </label>
              <input
                value={section.baseUrl}
                placeholder={kind === 'transcribe' ? 'http://127.0.0.1:7860/v1' : 'http://127.0.0.1:11434/v1'}
                onChange={(e) => setSection({ ...section, baseUrl: e.target.value })}
                onBlur={() => fetchModels(kind, section)}
                className="w-full rounded-md border border-rule px-3 py-2 text-sm outline-none focus:border-accent"
              />
            </div>
            <div className="mb-3">
              <label className="mb-1 block text-xs font-medium text-ink-2">{tr("API key", "接口密钥")}</label>
              <input
                type="password"
                value={section.apiKey}
                onChange={(e) => setSection({ ...section, apiKey: e.target.value })}
                onBlur={() => fetchModels(kind, section)}
                className="w-full rounded-md border border-rule px-3 py-2 text-sm outline-none focus:border-accent"
              />
            </div>
            <div className="mb-3">
              <label className="mb-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs font-medium text-ink-2">
                <span className="shrink-0 whitespace-nowrap">{tr("Model", "模型")}</span>
                <button onClick={() => fetchModels(kind, section)} title={tr("Refresh models", "刷新模型列表")} className="shrink-0 rounded p-0.5 text-muted hover:text-accent">
                  <RefreshCw size={12} className={fetching ? 'animate-spin' : ''} />
                </button>
                <button
                  onClick={() => setManualModel((m) => ({ ...m, [kind]: !m[kind] }))}
                  title={manualModel[kind] ? tr("Choose from list", "从列表选择") : tr("Enter model name", "输入模型名称")}
                  className={`shrink-0 rounded p-0.5 hover:text-accent ${manualModel[kind] ? 'text-accent' : 'text-muted'}`}
                >
                  <Pencil size={12} />
                </button>
                {err && <span className="min-w-0 font-normal text-danger">{err}</span>}
              </label>
              {options.length > 0 && !err && !manualModel[kind] ? (
                <select
                  value={section.model}
                  onChange={(e) => setSection({ ...section, model: e.target.value })}
                  className="w-full rounded-md border border-rule px-3 py-2 text-sm outline-none focus:border-accent"
                >
                  {!section.model && <option value="">{tr("Choose a model", "请选择模型")}</option>}
                  {options.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  value={section.model}
                  placeholder={err ? tr("Enter a model name", "手动输入模型名") : tr("Enter a service URL first", "先填写服务地址")}
                  onChange={(e) => setSection({ ...section, model: e.target.value })}
                  className="w-full rounded-md border border-rule px-3 py-2 text-sm outline-none focus:border-accent"
                />
              )}
            </div>
            {kind === 'summary' && (
              <div className="mb-3">
                <label className="mb-1 block text-xs font-medium text-ink-2">{tr("Reasoning effort", "推理强度")}</label>
                <select
                  value={section.reasoningEffort ?? ''}
                  onChange={(e) => setSection({ ...section, reasoningEffort: e.target.value })}
                  className="w-full rounded-md border border-rule px-3 py-2 text-sm outline-none focus:border-accent"
                >
                  <option value="">{tr("Default", "默认")}</option>
                  <option value="low">{tr('Low', '低')}</option>
                  <option value="medium">{tr('Medium', '中')}</option>
                  <option value="high">{tr('High', '高')}</option>
                  <option value="xhigh">{tr('Very high', '很高')}</option>
                  <option value="max">{tr('Maximum', '最高')}</option>
                  <option value="ultra">{tr('Ultra', '超高')}</option>
                </select>
              </div>
            )}
          </div>
        )}
        {kind === 'transcribe' && (
          <details className="mb-3"><summary className="cursor-pointer text-sm">{tr("Advanced settings", "高级设置")}</summary>
          <div className="mt-3 grid grid-cols-3 gap-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-ink-2">{tr("Transcription language", "转录语言")}</label>
              <select
                value={section.language || 'zh'}
                onChange={(e) => setSection({ ...section, language: e.target.value })}
                className="w-full rounded-md border border-rule px-3 py-2 text-sm outline-none focus:border-accent"
              >
                <option value="zh">{tr("Chinese", "中文")}</option>
                <option value="en">{tr("English", "英语")}</option>
                <option value="auto">{tr("Detect automatically", "自动检测")}</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-ink-2">{tr("File chunk length (seconds)", "文件分块时长（秒）")}</label>
              <input
                type="number"
                min={15}
                value={section.chunkSeconds || ''}
                onChange={(e) => setSection({ ...section, chunkSeconds: parseInt(e.target.value) || 0 })}
                className="w-full rounded-md border border-rule px-3 py-2 text-sm outline-none focus:border-accent"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-ink-2">{tr("Live chunk length (seconds)", "实时分块时长（秒）")}</label>
              <input
                type="number"
                min={15}
                value={section.liveChunkSeconds || ''}
                onChange={(e) => setSection({ ...section, liveChunkSeconds: parseInt(e.target.value) || 0 })}
                className="w-full rounded-md border border-rule px-3 py-2 text-sm outline-none focus:border-accent"
              />
            </div>
          </div></details>
        )}

      </>
    )
  }

  return (
    <Modal
      title={tr('Settings', '设置')}
      closeLabel={tr('Close', '关闭')}
      headerAction={<select aria-label={tr('Interface language', '界面语言')} value={language}
        onChange={e => {
          setLanguage(e.target.value === 'zh' ? 'zh' : 'en')
          setHint('')
        }} className="rounded-md border border-rule bg-surface px-2 py-1 text-xs">
        <option value="en">English</option><option value="zh">简体中文</option>
      </select>}
      onClose={onClose}
      wide
      footer={
        tab === 'storage' || tab === 'about' ? undefined : tab === 'templates' ? (
          editing ? (
            <>
              <button type="button" onClick={() => setEditing(null)} className="mr-btn-secondary">
                {tr("Cancel", "取消")}
              </button>
              <button type="button" onClick={saveTemplate} disabled={busy} className="mr-btn-primary">
                {tr("Save template", "保存模板")}
              </button>
            </>
          ) : undefined
        ) : (
          <>
            {tab === 'transcribe' && !local && (
              <button type="button" onClick={test} disabled={busy} className="mr-btn-secondary">
                {tr("Test connection", "测试连接")}
              </button>
            )}
            <button type="button" onClick={save} disabled={busy || (tab === 'transcribe' && (JSON.stringify(transcribe) === JSON.stringify(savedTranscribe) || (local && savedLocal !== transcribe.model)))} className="mr-btn-primary">
              {busy && <Loader2 size={14} className="animate-spin" />} {tr("Save", "保存")}
            </button>
          </>
        )
      }
    >
      <div ref={tabSlider.containerRef} className="mr-seg-dock mb-4 max-w-full gap-0.5 overflow-x-auto">
        <span
          aria-hidden="true"
          className="mr-seg-indicator"
          style={{
            width: tabSlider.indicator.w,
            transform: `translateX(${tabSlider.indicator.x}px)`,
            opacity: tabSlider.indicator.ready ? 1 : 0,
          }}
        />
        {(
          [
            ['transcribe', tr("Transcription", "转录服务")],
            ['summary', tr("Summary model", "纪要模型")],
            ['context', tr("Glossary", "名词表")],
            ['templates', tr("Templates", "纪要模板")],
            ['calendar', tr("Calendar", "日历")],
            ...(storageBridge ? [['storage', tr('Storage', '存储')] as const] : []),
            ['about', tr('About', '关于')],
          ] as const
        ).map(([k, label]) => (
          <button
            ref={tabSlider.registerItem(k)}
            type="button"
            key={k}
            onClick={() => {
              setTab(k)
              setHint('')
              setEditing(null)
            }}
            className={`mr-seg-btn h-8 shrink-0 px-2.5 text-xs ${tab === k ? 'text-accent' : 'text-ink-2 hover:text-ink'}`}
          >
            {label}
          </button>
        ))}
      </div>

      <div key={tab} className="mr-tab-in custom-scrollbar max-h-[60vh] overflow-y-auto pr-1">
        {tab === 'transcribe' && sectionForm('transcribe')}
        {tab === 'summary' && sectionForm('summary')}
        {tab === 'about' && <AboutSettings />}
        {tab === 'storage' && (
          <div className="space-y-3 text-sm">
            <div className="font-medium">{tr('Meeting data folder', '会议数据目录')}</div>
            <p className="break-all select-text">{storage?.current}</p>
            <p className="text-ink-2">{tr('Choose a location for a new “Meeting Room Data” folder. On next launch, the app copies the database, recordings and voice samples there and keeps the original as a backup.', '选择新位置后，下次启动时会将数据库、录音和声纹样本复制到该位置下的「Meeting Room Data」文件夹，原目录保留为备份。')}</p>
            {storage?.pending && <p className="break-all select-text">{tr('On next launch', '下次启动使用')} · {storage.pending}</p>}
            <div className="flex justify-end gap-2">
              {storage?.pending && <button className="mr-btn-secondary" disabled={busy} onClick={() => storageAction('cancelStorage')}>{tr('Cancel change', '取消更改')}</button>}
              <button className="mr-btn-secondary" disabled={busy || !storage} onClick={() => storageAction('chooseStorage')}>{tr('Choose folder…', '选择文件夹…')}</button>
            </div>
          </div>
        )}

        {tab === 'context' && (
          <>
            <div className="mb-2 flex items-center gap-3 px-1 text-xs font-medium text-ink-2">
              <span className="w-[38%]">{tr("Term", "术语")}</span>
              <span className="flex-1">{tr("Common variants (comma-separated)", "常见误写（逗号分隔）")}</span>
              <span className="w-6" />
            </div>
            {glossRows.map((r, i) => (
              <div key={i} className="mb-1.5 flex items-center gap-3">
                <input
                  value={r.term}
                  placeholder={tr("e.g. referral", "例如 referral")}
                  onChange={(e) => setGlossRows((rows) => rows.map((x, j) => (j === i ? { ...x, term: e.target.value } : x)))}
                  className="w-[38%] rounded-md border border-rule px-3 py-1.5 text-sm outline-none focus:border-accent"
                />
                <input
                  value={r.wrongs}
                  placeholder={tr("e.g. refeeral, referal", "例如 refeeral、referal")}
                  onChange={(e) => setGlossRows((rows) => rows.map((x, j) => (j === i ? { ...x, wrongs: e.target.value } : x)))}
                  className="flex-1 rounded-md border border-rule px-3 py-1.5 text-sm outline-none focus:border-accent"
                />
                <button
                  onClick={() => setGlossRows((rows) => rows.filter((_, j) => j !== i))}
                  title={tr("Remove term", "删除词条")}
                  className="w-6 shrink-0 rounded p-1 text-gray-300 hover:bg-danger-soft hover:text-danger"
                >
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
            <button
              onClick={() => setGlossRows((rows) => [...rows, { term: '', wrongs: '' }])}
              className="mt-1 flex w-full items-center justify-center gap-1.5 rounded-md border border-dashed border-rule py-2 text-sm text-ink-2 hover:border-blue-400 hover:text-accent"
            >
              <Plus size={14} /> {tr("Add term", "添加词条")}
            </button>
          </>
        )}

        {tab === 'calendar' && (
          <>
            <div className="mb-3">
              <label className="mb-1 block text-xs font-medium text-ink-2">{tr("Calendar subscription URL", "日历订阅地址")}</label>
              <input
                value={calendarUrl}
                placeholder="https://calendar.google.com/calendar/ical/…/basic.ics"
                onChange={(e) => setCalendarUrl(e.target.value)}
                className="w-full rounded-md border border-rule px-3 py-2 text-sm outline-none focus:border-accent"
              />
            </div>
            <div className="rounded-md bg-surface-raised px-3 py-2 text-xs leading-relaxed text-ink-2">
              <p>{tr('In Google Calendar settings, choose your calendar, then copy the secret iCal address under Integrate calendar.', '在 Google 日历设置中选择日历，再到「集成日历」复制私密订阅地址。')}</p>
            </div>
          </>
        )}

        {tab === 'templates' && !editing && (
          <>
            {templates.map((t) => (
              <div key={t.id} className="group mb-2 flex items-start gap-3 rounded-md border border-rule-soft px-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-sm font-medium">
                    {t.builtin ? ui(t.name) : t.name}
                    {t.builtin && <span className="rounded bg-paper px-1.5 py-0.5 text-[10px] text-ink-2">{tr("Built-in", "预设")}</span>}
                  </div>
                  <div className="truncate text-xs text-muted">{t.builtin ? ui(t.description) : t.description}</div>
                </div>
                <span className="flex shrink-0 gap-1 opacity-0 group-hover:opacity-100">
                  <button
                    onClick={() => {
                      setEditing({ ...t })
                      setIsNew(false)
                    }}
                    className="rounded p-1.5 text-muted hover:bg-paper hover:text-ink-2"
                  >
                    <Pencil size={14} />
                  </button>
                  <button onClick={() => deleteTemplate(t)} className="rounded p-1.5 text-muted hover:bg-danger-soft hover:text-danger">
                    <Trash2 size={14} />
                  </button>
                </span>
              </div>
            ))}
            <button
              onClick={() => {
                setEditing({ id: '', name: '', description: '', prompt: '', builtin: false })
                setIsNew(true)
              }}
              className="flex w-full items-center justify-center gap-1.5 rounded-md border border-dashed border-rule py-2.5 text-sm text-ink-2 hover:border-blue-400 hover:text-accent"
            >
              <Plus size={14} /> {tr("New template", "新建模板")}
            </button>
          </>
        )}

        {tab === 'templates' && editing && (
          <div className="space-y-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-ink-2">{tr("Template name", "模板名称")}</label>
              <input
                value={editing.builtin ? ui(editing.name) : editing.name}
                onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                className="w-full rounded-md border border-rule px-3 py-2 text-sm outline-none focus:border-accent"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-ink-2">{tr("Description", "描述")}</label>
              <input
                value={editing.builtin ? ui(editing.description) : editing.description}
                onChange={(e) => setEditing({ ...editing, description: e.target.value })}
                className="w-full rounded-md border border-rule px-3 py-2 text-sm outline-none focus:border-accent"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-ink-2">{tr("Prompt", "提示词")}</label>
              <textarea
                value={editing.builtin ? ui(editing.prompt) : editing.prompt}
                onChange={(e) => setEditing({ ...editing, prompt: e.target.value })}
                rows={12}
                className="w-full resize-y rounded-md border border-rule px-3 py-2 font-mono text-xs leading-relaxed outline-none focus:border-accent"
              />
            </div>
          </div>
        )}
      </div>

      {hint && <p className="mt-3 text-sm text-ink-2">{hint}</p>}
    </Modal>
  )
}
