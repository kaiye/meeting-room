import { ui, useLanguage } from '../i18n'
// Speaker enrollment dialog: click a segment's speaker label, type the real
// name, and the server cuts that utterance (2-10s) from the recording as the
// voiceprint reference. From then on diarized transcription requests carry
// it, so this voice gets the real name across chunks — including the next
// rolling pass of a live meeting.
import { Loader2, Play, Square } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { api, fmtTs, type Segment, type Speaker } from '../api'
import Modal from './Modal'

export type EnrollScope = 'one' | 'window' | 'meeting'

export default function SpeakerEnrollDialog({
  meetingId,
  segment,
  counts,
  onClose,
  beforeEnroll,
  onEnrolled,
}: {
  meetingId: string
  segment: Segment
  // Same-label segment counts: whole meeting / within this segment's
  // transcription window (raw cluster labels are only stable per window).
  counts: { all: number; window: number }
  onClose: () => void
  beforeEnroll?: () => Promise<void>
  onEnrolled: (name: string, scope: EnrollScope) => void
}) {
  useLanguage()
  const [name, setName] = useState('')
  const [speakers, setSpeakers] = useState<Speaker[]>([])
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [rejection, setRejection] = useState(segment.endMs - segment.startMs < 2000 ? 'voiceprint:short' : '')
  const reasons = {
    'voiceprint:short': ui("发言不足 2 秒，无法录入声纹。"),
    'voiceprint:silence': ui("有效语音太少，无法录入声纹。"),
    'voiceprint:noise': ui("噪声过大或录音失真，无法录入声纹。"),
  }
  const [playing, setPlaying] = useState(false)
  const audioRef = useRef<HTMLAudioElement>(null)

  useEffect(() => {
    api<Speaker[]>('/speakers').then(setSpeakers).catch(console.error)
    return () => audioRef.current?.pause()
  }, [])

  // Play exactly this utterance so the user can confirm whose voice it is
  // before attaching the name.
  const togglePlay = () => {
    const el = audioRef.current
    if (!el) return
    if (playing) {
      el.pause()
      setPlaying(false)
      return
    }
    el.currentTime = segment.startMs / 1000
    el.play().then(() => setPlaying(true)).catch(() => {})
  }

  const onTimeUpdate = () => {
    const el = audioRef.current
    if (el && el.currentTime >= segment.endMs / 1000) {
      el.pause()
      setPlaying(false)
    }
  }

  // Real names come from voiceprints (globally stable); raw cluster labels
  // (A/B/C) are only "the same person" within one transcription window.
  const isRealName = speakers.some((sp) => sp.name === segment.speaker || sp.displayName === segment.speaker || sp.aliases.includes(segment.speaker ?? ''))
  const batchCount = isRealName || segment.windowIdx < 0 ? counts.all : counts.window

  const submit = async () => {
    if (!name.trim() || busy) return
    setBusy(true)
    setErr('')
    try {
      // Enrollment adds a participant. Finish pending whole-roster edits first.
      await beforeEnroll?.()
      // Relabeling happens automatically: the server scopes it to the whole
      // meeting for voiceprint real names, or to this transcription window
      // for raw cluster labels.
      const r = await api<{ speaker: Speaker; scope: EnrollScope }>('/speakers/enroll', {
        method: 'POST',
        body: JSON.stringify({ meetingId, segmentId: segment.id, name: name.trim(), applyAll: true, labelOnly: !!rejection }),
      })
      onEnrolled(r.speaker.displayName || r.speaker.name, r.scope)
      onClose()
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : String(e)
      if (Object.prototype.hasOwnProperty.call(reasons, message)) setRejection(message)
      else setErr(message)
      setBusy(false)
    }
  }

  return (
    <Modal
      title={ui("标注说话人")}
      onClose={onClose}
      footer={
        <>
          <button type="button" onClick={onClose} className="mr-btn-secondary">
            {ui("取消")} </button>
          <button
            type="button"
            onClick={submit}
            disabled={!name.trim() || busy}
            className="mr-btn-primary"
          >
            {busy && <Loader2 size={14} className="animate-spin" />} {rejection ? ui("仅标注姓名") : ui("确认标注")} </button>
        </>
      }
    >
      <div className="mb-3 flex items-start gap-2.5 rounded-sm bg-paper px-3 py-2.5 text-sm text-ink-2">
        <button
          type="button"
          onClick={togglePlay}
          title={playing ? ui("停止") : ui("试听这句原始录音")}
          className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-accent text-accent-ink hover:bg-accent-hover"
        >
          {playing ? <Square size={10} /> : <Play size={10} className="ml-0.5" />}
        </button>
        <span className="min-w-0">
          <span className="mr-tabular mr-2 text-xs text-muted">[{fmtTs(segment.startMs)}]</span>
          {segment.text.length > 80 ? segment.text.slice(0, 80) + '…' : segment.text}
        </span>
        <audio ref={audioRef} preload="none" src={`/api/v1/meetings/${meetingId}/audio`} onTimeUpdate={onTimeUpdate} onEnded={() => setPlaying(false)} />
      </div>
      <label className="mb-1 block text-xs font-medium text-ink-2">{ui("这句话是谁说的？")}</label>
      <input
        autoFocus
        value={name}
        list="speaker-names"
        placeholder={ui("输入姓名，如：王工")}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && submit()}
        className="mr-field text-sm"
      />
      <datalist id="speaker-names">
        {speakers.map((s) => (
          <option key={s.id} value={s.name} label={s.displayName || s.name} />
        ))}
      </datalist>
      {speakers.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {speakers.map((s) => (
            <button
              type="button"
              key={s.id}
              onClick={() => setName(s.name)}
              title={[s.name, s.email].filter(Boolean).join('  ')}
              className={`rounded-full border px-2.5 py-0.5 text-xs transition-colors ${name === (s.displayName || s.name) || name === s.name ? 'border-accent-border bg-accent-soft text-accent' : 'border-rule text-ink-2 hover:border-rule-strong'}`}
            >
              {s.displayName || s.name}
            </button>
          ))}
        </div>
      )}
      {batchCount > 1 && segment.speaker && (
        <div className="mt-3 rounded-md bg-accent-soft/60 px-3 py-2 text-xs text-ink-2">
          {isRealName ? (
            <span>
              {ui("确认后,本会议所有「")}{segment.speaker}{ui("」的发言(")}{counts.all} {ui("句)将改为该姓名")} <span className="block text-[11px] text-muted">「{segment.speaker}{ui("」是声纹识别的真名,全场同名即同人")}</span>
            </span>
          ) : segment.windowIdx >= 0 ? (
            <span>
              {ui("确认后,同一转录窗口内「")}{segment.speaker}{ui("」的发言(")}{counts.window} {ui("句)将改为该姓名")} <span className="block text-[11px] text-muted">
                「{segment.speaker}{ui("」是窗口内的临时标签,其他窗口不受影响;标注声纹后点「重新转录」可全场按声纹归名")} </span>
            </span>
          ) : (
            <span>
              {ui("确认后,本会议所有「")}{segment.speaker}{ui("」的发言(")}{counts.all} {ui("句)将改为该姓名")} <span className="block text-[11px] text-muted">{ui("历史数据无窗口信息;字母标签跨分块可能不是同一个人,请抽查确认")}</span>
            </span>
          )}
        </div>
      )}
      {rejection ? (
        <p role="alert" className="mt-3 rounded-md bg-danger-soft px-3 py-2 text-xs text-danger">
          {reasons[rejection]} {ui("可仅标注姓名，已有声纹不会改变。")}
        </p>
      ) : (
        <p className="mt-3 text-xs leading-relaxed text-muted">
          {ui("标注后自动加入本次参会人。取前 2–10 秒登记声纹，每人保留最近 5 条合格样本。")}
        </p>
      )}
      {err && <p className="mt-2 text-sm text-danger">{err}</p>}
    </Modal>
  )
}
