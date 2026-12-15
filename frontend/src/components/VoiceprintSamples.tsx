import { Play, Square, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { api, fmtTs, type Speaker, type SpeakerClip } from '../api'
import { useApp } from '../App'
import { locale, ui, useLanguage } from '../i18n'
import Modal from './Modal'
import { sampleStatus } from '../voiceprint'

export default function VoiceprintSamples({ member, onClose, onChanged }: {
  member: Speaker
  onClose: () => void
  onChanged: () => void
}) {
  useLanguage()
  const { meetings } = useApp()
  const [clips, setClips] = useState<SpeakerClip[] | null>(null)
  const [error, setError] = useState('')
  const [playing, setPlaying] = useState('')
  const [confirmId, setConfirmId] = useState('')
  const [deleting, setDeleting] = useState(false)
  const player = useRef<HTMLAudioElement | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    api<SpeakerClip[]>(`/speakers/${member.id}/clips`, { signal: controller.signal })
      .then(setClips)
      .catch((e) => { if (!controller.signal.aborted) setError(e.message) })
    return () => {
      controller.abort()
      player.current?.pause()
      player.current = null
    }
  }, [member.id])

  const stop = () => {
    player.current?.pause()
    player.current = null
    setPlaying('')
  }

  const play = (clip: SpeakerClip) => {
    stop()
    setError('')
    if (playing === clip.id) return
    const audio = new Audio(`/api/v1/speakers/clips/${clip.id}/audio`)
    player.current = audio
    setPlaying(clip.id)
    audio.onended = () => { if (player.current === audio) stop() }
    audio.play().catch(() => {
      if (player.current !== audio) return
      stop()
      setError(ui("无法播放这条声纹样本"))
    })
  }

  const remove = async (clip: SpeakerClip) => {
    if (deleting) return
    if (playing === clip.id) stop()
    setDeleting(true)
    setError('')
    try {
      await api(`/speakers/clips/${clip.id}`, { method: 'DELETE' })
      setClips((list) => list?.filter((c) => c.id !== clip.id) ?? [])
      onChanged()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setConfirmId('')
      setDeleting(false)
    }
  }

  const hasClean = clips?.some((clip) => !clip.reason) ?? false

  return (
    <Modal title={ui("{0} 的声纹样本", member.name)} onClose={onClose}>
      {error && <p role="alert" className="mb-2 text-sm text-danger">{error}</p>}
      {!clips && !error && <p className="text-sm text-muted">{ui("加载中…")}</p>}
      {clips?.length === 0 && <p className="text-sm text-muted">{ui("未录入")}</p>}
      {!!clips?.length && (
        <>
          <div className="mb-2 flex items-center justify-between text-xs text-muted">
            <span>{ui("按录入时间排列，最多保留 5 条")}</span>
            <span className="mr-tabular">{clips.length} / 5</span>
          </div>
          <ul className="divide-y divide-rule-soft">
            {clips.map((clip, i) => {
              const title = meetings.find((m) => m.id === clip.sourceMeetingId)?.title
              const date = new Date(clip.createdAt).toLocaleString(locale(), { dateStyle: 'medium', timeStyle: 'short' })
              const active = playing === clip.id
              return (
                <li key={clip.id} className="flex flex-wrap items-center gap-3 py-3 last:pb-0">
                  <button type="button" disabled={clip.reason === 'missing' || clip.reason === 'unreadable'} onClick={() => play(clip)} title={active ? ui("停止") : ui("试听声纹")}
                    aria-label={active ? ui("停止") : ui("试听样本 {0}", i + 1)}
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent hover:bg-accent-soft-hover disabled:opacity-30">
                    {active ? <Square size={12} fill="currentColor" /> : <Play size={13} fill="currentColor" />}
                  </button>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-ink" title={title ?? date}>{title || date}</div>
                    <div className="mr-tabular mt-0.5 text-xs text-muted">
                      {title && date}
                      {title && clip.startMs != null && ' · ' + fmtTs(clip.startMs)}
                      {title && ' · '}{clip.seconds.toFixed(1)}s
                    </div>
                    {clip.reason && (
                      <p className={`mt-1 text-xs ${clip.reason === 'overlap' ? 'text-muted' : 'text-danger'}`}>
                        {sampleStatus(clip.reason, hasClean)}
                      </p>
                    )}
                  </div>
                  <button type="button" disabled={deleting} onClick={() => setConfirmId(clip.id)}
                    className="mr-pane-btn shrink-0 hover:text-danger" title={ui("删除")} aria-label={ui("删除样本 {0}", i + 1)}>
                    <Trash2 size={14} />
                  </button>
                  {confirmId === clip.id && (
                    <div className="w-full rounded-md bg-danger-soft p-3 text-xs text-ink-2">
                      {ui("删除这条声纹样本？原会议录音和转录将保留。")}
                      <div className="mt-2 flex justify-end gap-3">
                        <button type="button" disabled={deleting} onClick={() => setConfirmId('')}>{ui("取消")}</button>
                        <button type="button" disabled={deleting} className="font-medium text-danger" onClick={() => remove(clip)}>
                          {deleting ? ui("删除中…") : ui("删除")}
                        </button>
                      </div>
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        </>
      )}
    </Modal>
  )
}
