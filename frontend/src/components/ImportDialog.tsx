// Import audio — desktop ImportAudioDialog port: select file -> title /
// language -> upload -> live progress bar (WS job-progress) -> done.
import { AlertCircle, CheckCircle2, FileAudio, Loader2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api, onWSMessage } from '../api'
import { useApp } from '../App'
import Modal from './Modal'

type Phase = 'select' | 'uploading' | 'progress' | 'error' | 'done'

export default function ImportDialog({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate()
  const { refetchMeetings } = useApp()
  const [phase, setPhase] = useState<Phase>('select')
  const [file, setFile] = useState<File | null>(null)
  const [title, setTitle] = useState('')
  // '' = follow the default language in 设置 → 转录服务.
  const [language, setLanguage] = useState('')
  const [progress, setProgress] = useState(0)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const meetingIdRef = useRef('')

  useEffect(
    () =>
      onWSMessage((msg) => {
        if (msg.type !== 'job-progress' || msg.meetingId !== meetingIdRef.current) return
        if (msg.status === 'running') {
          setPhase('progress')
          setProgress(msg.progress ?? 0)
          setMessage(msg.message ?? '')
        } else if (msg.status === 'completed') {
          setPhase('done')
          refetchMeetings()
        } else if (msg.status === 'failed') {
          setError(msg.message || '转录失败')
          setPhase('error')
        }
      }),
    [refetchMeetings],
  )

  const pick = (f: File | null) => {
    if (!f) return
    setFile(f)
    setTitle(f.name.replace(/\.[^.]+$/, ''))
  }

  const upload = async () => {
    if (!file) return
    setPhase('uploading')
    setError('')
    try {
      const fd = new FormData()
      fd.append('file', file)
      fd.append('title', title || file.name)
      fd.append('language', language)
      const r = await api<{ meeting: { id: string } }>('/meetings/import', { method: 'POST', body: fd })
      meetingIdRef.current = r.meeting.id
      setPhase('progress')
      setMessage('已入队,等待转录…')
      refetchMeetings()
    } catch (e: any) {
      setError(e.message)
      setPhase('error')
    }
  }

  const uploading = phase === 'uploading'

  return (
    <Modal
      title={
        phase === 'done' ? '导入完成' : phase === 'error' ? '导入失败' : phase === 'progress' ? '正在转录…' : '导入音频'
      }
      onClose={() => {
        if (!uploading) onClose()
      }}
      footer={
        phase === 'select' ? (
          <>
            <button type="button" onClick={onClose} className="mr-btn-secondary">
              取消
            </button>
            <button type="button" onClick={upload} disabled={!file} className="mr-btn-primary">
              上传并转录
            </button>
          </>
        ) : phase === 'error' ? (
          <>
            <button type="button" onClick={onClose} className="mr-btn-secondary">
              关闭
            </button>
            <button type="button" onClick={() => setPhase('select')} className="mr-btn-primary">
              重试
            </button>
          </>
        ) : phase === 'done' ? (
          <button
            type="button"
            onClick={() => {
              onClose()
              navigate(`/meeting/${meetingIdRef.current}`)
            }}
            className="mr-btn-primary"
          >
            查看会议
          </button>
        ) : (
          <span className="text-xs text-muted">转录在后台进行，关闭窗口不会中断</span>
        )
      }
    >
      {phase === 'select' && (
        <>
          <label className="mr-row-card flex cursor-pointer flex-col items-center gap-2 rounded-md border-2 border-dashed border-rule-strong bg-paper/60 py-8 text-ink-2 hover:border-accent hover:bg-accent-soft/45 hover:text-accent">
            <FileAudio size={28} />
            <span className="text-sm font-medium">{file ? file.name : '点击选择音频或视频文件'}</span>
            <span className="text-xs text-muted">支持 MP4、WAV、MP3、FLAC、OGG、M4A、WebM</span>
            <input type="file" accept="audio/*,video/*" className="hidden" onChange={(e) => pick(e.target.files?.[0] ?? null)} />
          </label>
          {file && (
            <div className="mr-tab-in mt-4 space-y-3">
              <div>
                <label className="mb-1 block text-xs font-medium text-ink-2">会议标题</label>
                <input value={title} onChange={(e) => setTitle(e.target.value)} className="mr-field" />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-ink-2">语言（默认跟随设置，可单次覆盖）</label>
                <select value={language} onChange={(e) => setLanguage(e.target.value)} className="mr-field">
                  <option value="">默认（跟随设置）</option>
                  <option value="zh">中文</option>
                  <option value="en">English</option>
                  <option value="auto">自动检测</option>
                </select>
              </div>
            </div>
          )}
        </>
      )}

      {(phase === 'uploading' || phase === 'progress') && (
        <div className="mr-tab-in py-2">
          <div className="mb-2 flex items-center justify-between text-sm text-ink-2">
            <span className="flex items-center gap-2">
              <Loader2 size={14} className="animate-spin text-accent" /> {phase === 'uploading' ? '上传中…' : '转录中'}
            </span>
            <span className="mr-tabular font-medium text-accent">{progress}%</span>
          </div>
          <div className="h-2.5 w-full overflow-hidden rounded-full bg-paper-2">
            <div
              className="h-full w-full origin-left rounded-full bg-accent transition-transform duration-300"
              style={{ transform: `scaleX(${Math.max(0, Math.min(100, progress)) / 100})` }}
            />
          </div>
          {message && <p className="mt-2 text-center text-xs text-muted">{message}</p>}
        </div>
      )}

      {phase === 'error' && (
        <div className="flex items-start gap-2 rounded-sm border border-danger-border bg-danger-soft px-3 py-2 text-sm text-danger">
          <AlertCircle size={16} className="mt-0.5 shrink-0" /> {error}
        </div>
      )}

      {phase === 'done' && (
        <div className="flex flex-col items-center gap-2 py-4 text-ink-2">
          <CheckCircle2 size={32} className="text-success" />
          <p className="text-sm">转录完成，可以查看会议详情并生成总结。</p>
        </div>
      )}
    </Modal>
  )
}
