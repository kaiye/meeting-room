import { Info } from 'lucide-react'
import { useState } from 'react'
import { createPortal } from 'react-dom'
import { api, type Meeting } from '../api'
import { ui, useLanguage } from '../i18n'
import Modal from './Modal'

export default function MeetingContextButton({ meeting, onSaved }: {
  meeting: Meeting
  onSaved: (context: string) => void
}) {
  useLanguage()
  const [draft, setDraft] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const save = async () => {
    if (saving || draft === null) return
    const context = draft.trim()
    setSaving(true)
    setError('')
    try {
      await api('/meetings/' + meeting.id + '/context', { method: 'PUT', body: JSON.stringify({ context }) })
      setDraft(null)
      onSaved(context)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={() => {
          setError('')
          setDraft(meeting.context ?? '')
        }}
        title={meeting.context ? ui("查看/编辑会议背景信息") : ui("添加会议背景信息（日历邀请、议程等）")}
        aria-label={ui("会议背景信息")}
        className={'mr-pane-btn h-7 w-7 shrink-0 p-0' + (meeting.context ? ' bg-accent-soft text-accent' : '')}
      >
        <Info size={14} />
      </button>
      {draft !== null && createPortal(
        <Modal
          title={ui("会议背景信息")}
          onClose={() => setDraft(null)}
          wide
          footer={
            <>
              <button type="button" disabled={saving} onClick={() => setDraft(null)} className="mr-btn-secondary h-9 px-4 text-sm">
                {ui("取消")}
              </button>
              <button type="button" disabled={saving} onClick={save} className="mr-btn-primary h-9 px-4 text-sm">
                {ui("保存")}
              </button>
            </>
          }
        >
          <textarea
            autoFocus
            disabled={saving}
            aria-label={ui("会议背景信息")}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={ui("可直接粘贴日历邀请、议程、参会人名单、相关链接等,例如:\nAI UI Automation Weekly Meeting\nThursday, July 30 4:00 – 5:00pm\n1. version note  2. badcase review  3. new idea proposal")}
            rows={10}
            className="mr-field w-full resize-y px-3 py-2 text-sm leading-relaxed"
          />
          <p className="mt-2 text-xs text-muted">{ui("背景信息会在生成会议纪要和 AI 命名时作为上下文,帮助识别议程、参会人与专有名词;保存后立即生效于下一次生成。")}</p>
          {error && <p role="alert" className="mt-2 text-xs text-danger">{error}</p>}
        </Modal>,
        document.body,
      )}
    </>
  )
}
