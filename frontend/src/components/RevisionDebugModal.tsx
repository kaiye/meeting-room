import { RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api, type Comment } from '../api'
import { locale, ui, useLanguage } from '../i18n'
import Modal from './Modal'

const stages = {
  check: '核对修订', script: '应用脚本修改', settings: '读取模型配置',
  model: '请求纪要模型', patch: '校验模型回复', save: '保存纪要', undo: '撤销修订',
}

type Trace = {
  action?: 'undo'
  count: number
  elapsedMs: number
  stage: keyof typeof stages
  status: 'completed' | 'failed'
  error?: string
  revisions?: Comment[]
  extraMatches?: Record<string, string[]>
  unapplied?: string[]
  baseUrl?: string
  model?: string
  reasoningEffort?: string
  prompt?: string
  input?: string
  response?: string
}

type Entry = { id: number; createdAt: string; info: string }

function position(anchor: string) {
  const match = /^(?:seg:(\d+)(?::occ:(\d+))?|occ:(\d+))$/.exec(anchor)
  if (!match) return anchor
  const nth = ui("第 {0} 处", Number(match[2] ?? match[3] ?? 0) + 1)
  return match[1] ? ui("片段 #{0}", match[1]) + ' · ' + nth : nth
}

function Message({ label, text }: { label: string; text: string }) {
  const [open, setOpen] = useState(false)
  return (
    <details onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer py-1 text-ink-2 hover:text-accent">{label}</summary>
      {open && <pre className="custom-scrollbar my-1 max-h-[32vh] overflow-y-auto whitespace-pre-wrap rounded bg-paper p-2 font-mono text-[11px] leading-relaxed text-ink [overflow-wrap:anywhere]">{text}</pre>}
    </details>
  )
}

function RevisionAttempt({ entry }: { entry: Entry }) {
  let log: Trace
  try {
    log = JSON.parse(entry.info)
  } catch {
    return <p className="text-xs text-danger">{ui("无法读取调试记录")}</p>
  }
  const ok = log.status === 'completed'
  const scripted = log.revisions?.some(c => c.kind === 'rewrite' || c.kind === 'delete')
  const method = log.action === 'undo'
    ? ui("撤销修订")
    : log.model
      ? (scripted ? ui("本地脚本 + 纪要模型") : ui("纪要模型"))
      : (ok ? ui("本地脚本") : ui("未调用模型"))
  return (
    <article className="mb-3 overflow-hidden rounded-md border border-rule-soft text-xs last:mb-0">
      <header className="flex flex-wrap items-center gap-x-3 gap-y-1 bg-paper px-3 py-2">
        <span className="font-medium text-ink">{method}</span>
        <span className={ok ? 'text-success' : 'text-danger'}>{ok ? ui("成功") : ui("失败")}</span>
        <span className="mr-tabular text-ink-2">{log.elapsedMs === 0 ? '<1 ms' : log.elapsedMs < 1000 ? log.elapsedMs + ' ms' : (log.elapsedMs / 1000).toFixed(1) + ' s'}</span>
        <span className="mr-tabular ml-auto text-muted">{new Date(entry.createdAt).toLocaleString(locale())}</span>
      </header>
      <div className="px-3 py-2 [overflow-wrap:anywhere]">
        {log.error && <p className="mb-1.5 text-danger">{ui(stages[log.stage])} · {ui(log.error)}</p>}
        {log.model && (
          <p className="mb-1.5 flex flex-wrap gap-x-3 gap-y-1 text-muted">
            <span className="text-ink">{log.model}</span>
            {log.reasoningEffort && <span>{ui("推理强度")} {log.reasoningEffort}</span>}
            {log.baseUrl && <span>{ui("服务")} {log.baseUrl}</span>}
          </p>
        )}
        {log.revisions?.length ? (
          <details>
            <summary className="cursor-pointer py-1 text-ink-2 hover:text-accent">{ui("本次修订")} ({log.count})</summary>
            <ol className="custom-scrollbar my-1 max-h-[32vh] divide-y divide-rule-soft overflow-y-auto rounded bg-paper px-2">
              {log.revisions.map(c => (
                <li key={c.id} className="py-2">
                  <div className="mb-1 flex flex-wrap gap-x-2 text-[11px] text-muted">
                    <span>{ui({ rewrite: '改写', delete: '删除', comment: '评论', note: '备注' }[c.kind])}</span>
                    {c.target !== 'general' && <span>{c.target === 'summary' ? ui("纪要") : ui("转录")}</span>}
                    {c.anchor && <span title={c.anchor}>{position(c.anchor)}</span>}
                    {log.extraMatches?.[c.id] && <span title={log.extraMatches[c.id].join(', ')}>{ui("同步至纪要")} · {log.extraMatches[c.id].map(position).join(', ')}</span>}
                    {log.unapplied?.includes(c.id) && <span className="text-danger">{ui("修订重叠或找不到原文")}</span>}
                  </div>
                  {c.quote && <span className="text-ink-2">{c.quote}</span>}
                  {c.kind !== 'delete' && <span className="whitespace-pre-wrap text-ink">{c.quote && ' → '}{c.body}</span>}
                </li>
              ))}
            </ol>
          </details>
        ) : null}
        {log.prompt && <Message label={ui("系统提示词")} text={log.prompt} />}
        {log.input && <Message label={ui("用户消息（当前纪要与修订建议）")} text={log.input} />}
        {log.prompt && <Message label={ui("模型回复")} text={log.response || ui("没有收到回复内容")} />}
      </div>
    </article>
  )
}

export default function RevisionDebugModal({ meetingId, applying, onClose }: {
  meetingId: string
  applying: boolean
  onClose: () => void
}) {
  useLanguage()
  const [entries, setEntries] = useState<Entry[]>([])
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError('')
    api<Entry[]>(`/meetings/${meetingId}/revision-debug`, { signal: controller.signal })
      .then(setEntries)
      .catch(e => { if (!controller.signal.aborted) setError(e.message) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [meetingId, refresh, applying])

  return (
    <Modal title={ui("修订调试记录")} onClose={onClose} wide footer={
      <>
        <button onClick={() => setRefresh(v => v + 1)} disabled={loading} className="mr-btn-secondary gap-1.5 px-4 py-2 text-sm">
          <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />{ui("刷新")}
        </button>
        <button onClick={onClose} className="mr-btn-secondary px-4 py-2 text-sm">{ui("关闭")}</button>
      </>
    }>
      {applying && <p role="status" className="mb-2 text-xs text-accent">{ui("正在应用修订…")}</p>}
      {error && <p role="alert" className="mb-2 text-sm text-danger">{ui(error)}</p>}
      {!entries.length && !error && !applying && (
        <p className="py-8 text-center text-sm text-muted">{loading ? ui("加载中…") : ui("还没有修订调试记录，应用修订后可在这里查看")}</p>
      )}
      {entries.map(entry => <RevisionAttempt key={entry.id} entry={entry} />)}
    </Modal>
  )
}
