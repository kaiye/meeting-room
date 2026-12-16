import { systemAudio, isWindowsDesktop } from '../desktopBridge'
import { ui, useLanguage } from '../i18n'
// Ciel 自解释会议工作台：左侧今日行程白瓷浮卡 + 右侧随会议生命周期自动切换的三态主卡（会议归档卡 / 待录日程卡 / 即时会议卡）。
import {
  ArrowUpRight,
  CalendarDays,
  Copy,
  Eye,
  FileText,
  Fingerprint,
  Loader2,
  Mic,
  MonitorSpeaker,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Square,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api, fmtTs, onWSMessage, speakerColor, type CalendarEvent, type Comment, type Meeting, type Segment, type Speaker, type Summary } from '../api'
import { useApp } from '../App'
import MeetingContextButton from '../components/MeetingContextButton'
import ParticipantPicker from '../components/ParticipantPicker'
import { useLiveMeeting } from './useLiveMeeting'
import SummaryPreviewModal from '../components/SummaryPreviewModal'
import SpeakerEnrollDialog from '../components/SpeakerEnrollDialog'
import { useSlidingIndicator } from '../components/useSlidingIndicator'
import { applySummaryRevisions } from '../summaryRevisions'
import { recorder, useRecorder } from '../recorder'

/** 把 Markdown 摘要剥离格式符号，提取前 180 字作为首页归档卡的简洁预览 */
function extractSummaryPreview(md?: string): string {
  if (!md) return ''
  const plain = md
    .replace(/^#{1,6}\s+.*$/gm, '')
    .replace(/[*_`>#~]/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  if (!plain) return ''
  return plain.length > 180 ? `${plain.slice(0, 180)}…` : plain
}

export default function RecordingView() {
  const language = useLanguage()
  const navigate = useNavigate()
  const { meetings, refetchMeetings } = useApp()
  const rec = useRecorder()
  const phase = rec.state
  const [segments, setSegments] = useState<Segment[]>([])
  const [elapsed, setElapsed] = useState(0)
  const [error, setError] = useState('')
  const [tabAudio, setTabAudio] = useState(false)
  const [bars, setBars] = useState([12, 20, 8])
  const [speakers, setSpeakers] = useState<Speaker[]>([])
  const [meetingNotes, setMeetingNotes] = useState('')
  const [calendar, setCalendar] = useState<{ configured: boolean; error?: string; events: CalendarEvent[] } | null>(null)
  const [selectedEventUid, setSelectedEventUid] = useState<string | null>(null)
  const [selectedMeetingId, setSelectedMeetingId] = useState<string | null>(null)
  // 当用户针对已录制日程显式点击「另开新录音」时，切到待录准备卡形态
  const [forceNewForEvent, setForceNewForEvent] = useState(false)
  const [calLoading, setCalLoading] = useState(false)
  const [archiveSummary, setArchiveSummary] = useState<Summary | null>(null)
  const [archiveLoading, setArchiveLoading] = useState(false)
  const [archiveModal, setArchiveModal] = useState<{ title: string; markdown: string } | null>(null)
  const [preparingPreview, setPreparingPreview] = useState(false)
  const autoPickedRef = useRef(false)
  const [participants, setParticipants] = useState<string[]>([])
  const [labeling, setLabeling] = useState<Segment | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)
  const meetingIdRef = useRef(recorder.meetingId)

  const loadCalendar = useCallback(async (force = false) => {
    setCalLoading(true)
    try {
      const data = await api<{ configured: boolean; error?: string; events: CalendarEvent[] }>(
        `/calendar/today${force ? '?force=1' : ''}`,
      )
      setCalendar(data)
      localStorage.setItem('meeting-room-calendar-today', JSON.stringify({ day: new Date().toDateString(), data }))
    } catch (e) {
      console.error(e)
    }
    setCalLoading(false)
  }, [])

  useEffect(() => {
    api<Speaker[]>('/speakers').then(setSpeakers).catch(console.error)
    try {
      const raw = localStorage.getItem('meeting-room-calendar-today')
      if (raw) {
        const cached = JSON.parse(raw)
        if (cached.day === new Date().toDateString()) setCalendar(cached.data)
      }
    } catch {
      // 忽略损坏缓存
    }
    loadCalendar()
  }, [loadCalendar])

  const fmtHM = (ms: number) => new Date(ms).toTimeString().slice(0, 5)

  // 将日历参会人匹配到已有成员库（还原原版约束：不从日历自动新建成员）
  const matchAttendeesToSpeakers = useCallback(
    (ev: CalendarEvent): string[] => {
      const names: string[] = []
      for (const sp of speakers) {
        const keys = [sp.name, sp.displayName, sp.email, ...(sp.aliases ?? [])]
          .filter(Boolean)
          .map((k) => k.toLowerCase())
        const hit = ev.attendees.some((a) => {
          const email = (a.email || '').toLowerCase()
          const name = (a.name || '').toLowerCase()
          return keys.some((k) => (email && k === email) || (name && k === name))
        })
        if (hit) names.push(sp.name)
      }
      return names
    },
    [speakers],
  )

  const timeline = useMemo(() => {
    const today = new Date().toDateString()
    const todays = meetings.filter((m) => new Date(m.createdAt).toDateString() === today)
    const used = new Set<string>()
    const items: Array<{ key: string; sortMs: number; event?: CalendarEvent; meeting?: Meeting }> = []
    for (const ev of calendar?.events ?? []) {
      const m =
        todays.find((x) => x.calendarUid && x.calendarUid === ev.uid) ??
        todays.find((x) => {
          if (x.calendarUid || used.has(x.id)) return false
          const t = new Date(x.createdAt).getTime()
          return x.title.trim() === ev.title.trim() && t >= ev.startMs - 30 * 60000 && t <= ev.endMs + 30 * 60000
        })
      if (m) used.add(m.id)
      items.push({ key: ev.uid || ev.title + ev.startMs, sortMs: ev.startMs, event: ev, meeting: m })
    }
    for (const m of todays) {
      if (!used.has(m.id)) items.push({ key: m.id, sortMs: new Date(m.createdAt).getTime(), meeting: m })
    }
    return items.sort((a, b) => a.sortMs - b.sortMs)
  }, [calendar, meetings])

  // 选中某个日程：已录制则展示归档卡，未录制则进入待录准备卡（输入框仅放日程描述，留空显示 placeholder）
  const selectEventItem = useCallback(
    (ev: CalendarEvent, linked?: Meeting, startFresh = false) => {
      setError('')
      setSelectedEventUid(ev.uid)
      setSelectedMeetingId(linked && !startFresh ? linked.id : null)
      setForceNewForEvent(startFresh)
      setMeetingNotes((ev.description ?? '').trim())
      // 仅在准备为该日程新开录音时，把日程参会人带入表单；查看已归档会议不改动表单状态
      if (!linked || startFresh) {
        setParticipants(ev.attendees.length > 0 ? matchAttendeesToSpeakers(ev) : [])
      }
    },
    [matchAttendeesToSpeakers],
  )

  const selectStandaloneMeeting = useCallback((m: Meeting) => {
    setError('')
    setSelectedEventUid(null)
    setSelectedMeetingId(m.id)
    setForceNewForEvent(false)
    setMeetingNotes('')
  }, [])

  // 打开首页时：仅自动选中「正在进行」或「尚未开始」且未录制的日程；若今日日程都已结束，保持空白即时会议态
  useEffect(() => {
    if (autoPickedRef.current || phase !== 'idle' || !calendar?.events?.length || speakers.length === 0) return
    const now = Date.now()
    const pending = timeline.find(
      (it) => it.event && !it.event.allDay && !it.meeting && (it.event.endMs > now),
    )
    if (!pending?.event) return
    autoPickedRef.current = true
    selectEventItem(pending.event, undefined, false)
  }, [calendar, phase, speakers, timeline, selectEventItem])

  const activeItem = useMemo(() => {
    if (selectedEventUid) return timeline.find((it) => it.event?.uid === selectedEventUid)
    if (selectedMeetingId) return timeline.find((it) => it.meeting?.id === selectedMeetingId)
    return undefined
  }, [timeline, selectedEventUid, selectedMeetingId])

  const activeEvent = activeItem?.event
  const archivedMeeting = !forceNewForEvent ? activeItem?.meeting : undefined
  const isArchivedCard = Boolean(archivedMeeting && archivedMeeting.status !== 'recording')
  const audioSlider = useSlidingIndicator(tabAudio ? 'tab' : 'mic', `${phase}-${isArchivedCard ? 'a' : 'r'}-${activeEvent?.uid ?? 'i'}`)

  // 当右侧处于「会议归档卡」形态时，异步拉取该会议的纪要用于简洁预览
  useEffect(() => {
    if (!archivedMeeting) {
      setArchiveSummary(null)
      setArchiveLoading(false)
      return
    }
    let cancelled = false
    setArchiveLoading(true)
    api<Summary>(`/meetings/${archivedMeeting.id}/summary`)
      .then((s) => {
        if (!cancelled) setArchiveSummary(s)
      })
      .catch(() => {
        if (!cancelled) setArchiveSummary(null)
      })
      .finally(() => {
        if (!cancelled) setArchiveLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [archivedMeeting?.id])

  const toggleParticipant = (name: string) => {
    setParticipants((ps) => (ps.includes(name) ? ps.filter((p) => p !== name) : [...ps, name]))
  }

  useEffect(() => {
    meetingIdRef.current = rec.meetingId
  }, [rec.meetingId])

  useEffect(() => {
    if (phase !== 'recording' && phase !== 'paused') {
      if (phase === 'idle') setElapsed(0)
      return
    }
    setElapsed(recorder.elapsedMs)
    const t = setInterval(() => {
      if (recorder.state === 'recording') {
        setBars([8 + Math.random() * 16, 8 + Math.random() * 16, 8 + Math.random() * 16])
      }
      setElapsed(recorder.elapsedMs)
    }, 300)
    return () => clearInterval(t)
  }, [phase])

  // 当页面挂载或重新切回工作台且录音仍在进行时，从正确接口恢复已有字幕，绝不因 undefined 崩溃。
  useEffect(() => {
    if (rec.state === 'idle' || !rec.meetingId) {
      if (rec.state === 'idle') setSegments([])
      return
    }
    let cancelled = false
    api<Segment[]>(`/meetings/${rec.meetingId}/transcript`)
      .then((list) => {
        if (!cancelled && Array.isArray(list)) setSegments(list)
      })
      .catch(() => {
        // 保留当前已有字幕，避免瞬时网络抖动清空界面
      })
    return () => {
      cancelled = true
    }
  }, [rec.meetingId, rec.state])

  useEffect(
    () =>
      onWSMessage((msg) => {
        const activeId = recorder.meetingId || meetingIdRef.current
        if (msg.type === 'live-transcript' && activeId && msg.meetingId === activeId && Array.isArray(msg.segments)) {
          const incoming = msg.segments
          setSegments((prev) => {
            const seen = new Set(prev.map((s) => s.id))
            const appended = incoming
              .map((seg, idx): Segment => ({
                id: seg.id ?? prev.length + idx,
                startMs: seg.startMs,
                endMs: seg.endMs,
                speaker: seg.speaker,
                text: seg.text,
                windowIdx: seg.windowIdx,
              }))
              .filter((s) => !seen.has(s.id))
            return appended.length > 0 ? [...prev, ...appended] : prev
          })
        }
        if (msg.type === 'live-error' && activeId && msg.meetingId === activeId) {
          setError(ui("转录出错(录音继续,可稍后重转): ") + (msg.error ?? ''))
        }
      }),
    [],
  )

  useEffect(() => {
    if (stickRef.current && scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight
  }, [segments])

  // A second row of participants can reduce the viewport even without new captions.
  useEffect(() => {
    const viewport = scrollRef.current
    if (!viewport) return
    const observer = new ResizeObserver(() => {
      if (stickRef.current) viewport.scrollTop = viewport.scrollHeight
    })
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [rec.meetingId])

  // 开录时自动拼装完整 AI 上下文：日程元数据（成员中文名映射）+ 用户补充议程
  const buildFullContext = useCallback(
    (ev: CalendarEvent | undefined, notes: string): string => {
      const parts: string[] = []
      if (ev) {
        parts.push(ev.title)
        if (!ev.allDay) parts.push(ui("时间: {0} – {1}", fmtHM(ev.startMs), fmtHM(ev.endMs)))
        if (ev.location) parts.push(ui("地点: {0}", ev.location))
        if (ev.attendees.length > 0) {
          const displayAttendees = ev.attendees.map((a) => {
            const email = (a.email || '').toLowerCase()
            const name = (a.name || '').toLowerCase()
            const hit = speakers.find((sp) => {
              const keys = [sp.name, sp.displayName, sp.email, ...(sp.aliases ?? [])]
                .filter(Boolean)
                .map((k) => k.toLowerCase())
              return keys.some((k) => (email && k === email) || (name && k === name))
            })
            return hit ? hit.name : a.name || a.email
          })
          parts.push(ui("参会人: {0}", displayAttendees.join('、')))
        }
      }
      const trimmedNotes = notes.trim()
      if (trimmedNotes) {
        if (parts.length > 0) parts.push('')
        parts.push(trimmedNotes)
      }
      return parts.join('\n')
    },
    [speakers],
  )

  const start = useCallback(
    async (ov?: { title: string; resumeMeetingId: string }) => {
      if (recorder.state !== 'idle') return
      setError('')
      try {
        const now = new Date()
        const p = (n: number) => String(n).padStart(2, '0')
        const title =
          ov?.title ||
          activeEvent?.title ||
          ui("会议 {0}-{1} {2}:{3}", p(now.getMonth() + 1), p(now.getDate()), p(now.getHours()), p(now.getMinutes()))
        const valid = new Set(speakers.map((s) => s.name))
        const id = await recorder.start({
          title,
          language: '',
          tabAudio,
          // A resume keeps the stored roster and context, including edits made during recording.
          participants: ov?.resumeMeetingId ? [] : participants.filter((pName) => valid.has(pName)),
          context: ov?.resumeMeetingId ? '' : buildFullContext(activeEvent, meetingNotes),
          calendarUid: ov?.resumeMeetingId ? '' : activeEvent?.uid ?? '',
          resumeMeetingId: ov?.resumeMeetingId,
        })
        meetingIdRef.current = id
        if (ov?.resumeMeetingId) {
          const existing = await api<Segment[]>(`/meetings/${ov.resumeMeetingId}/transcript`).catch(() => [])
          setSegments(Array.isArray(existing) ? existing : [])
        } else {
          setSegments([])
        }
        setMeetingNotes('')
        refetchMeetings()
      } catch (e: unknown) {
        setError(e instanceof Error ? e.message : String(e))
      }
    },
    [tabAudio, speakers, participants, meetingNotes, activeEvent, buildFullContext, refetchMeetings],
  )

  useEffect(() => {
    const h = () => start()
    window.addEventListener('meeting-room-start-recording', h)
    return () => window.removeEventListener('meeting-room-start-recording', h)
  }, [start])

  const stop = () => {
    recorder.stop()
  }

  const copyAll = () => {
    navigator.clipboard.writeText(
      segments.map((s) => `[${fmtTs(s.startMs)}] ${s.speaker ? s.speaker + ': ' : ''}${s.text}`).join('\n'),
    )
  }

  const onScroll = () => {
    const el = scrollRef.current
    if (!el) return
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 100
  }

  const resetToBlank = () => {
    setError('')
    setSelectedEventUid(null)
    setSelectedMeetingId(null)
    setForceNewForEvent(false)
    setMeetingNotes('')
    setParticipants([])
  }

  const recordingActive = phase === 'recording' || phase === 'paused'
  const live = useLiveMeeting(recordingActive ? rec.meetingId : '', refetchMeetings)
  const liveTitle = live.meeting?.title || rec.meetingTitle

  const nowHM = useMemo(() => {
    const d = new Date()
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  }, [])

  const todayHeader = useMemo(() => {
    const now = new Date()
    const wk = [ui("周日"), ui("周一"), ui("周二"), ui("周三"), ui("周四"), ui("周五"), ui("周六")][now.getDay()]
    return {
      md: `${now.getMonth() + 1}/${now.getDate()}`,
      wk,
    }
  }, [language])

  const eventDurationMin = useMemo(() => {
    if (!activeEvent || activeEvent.allDay) return null
    return Math.max(1, Math.round((activeEvent.endMs - activeEvent.startMs) / 60000))
  }, [activeEvent])

  const archivedDurationMin = useMemo(() => {
    if (!archivedMeeting?.durationSeconds) return null
    return Math.max(1, Math.round(archivedMeeting.durationSeconds / 60))
  }, [archivedMeeting])

  const archivedParticipants = useMemo(() => {
    if (!archivedMeeting?.participants?.length) return []
    return archivedMeeting.participants
      .map((name) => speakers.find((sp) => sp.name === name))
      .filter((sp): sp is Speaker => Boolean(sp))
  }, [archivedMeeting, speakers])

  const summaryPreview = useMemo(() => extractSummaryPreview(archiveSummary?.content), [archiveSummary?.content])

  const openArchivePreview = async () => {
    if (!archivedMeeting || !archiveSummary?.content || preparingPreview) return
    setPreparingPreview(true)
    try {
      const comments = await api<Comment[]>(`/meetings/${archivedMeeting.id}/comments`).catch(() => [])
      const { text } = applySummaryRevisions(archiveSummary.content, comments)
      setArchiveModal({ title: archivedMeeting.title, markdown: text })
    } finally {
      setPreparingPreview(false)
    }
  }

  const liveControlPill = (
    <div className="flex items-center gap-3 rounded-full border border-rule-soft bg-surface/95 px-5 py-2.5 shadow-float backdrop-blur-md">
      {phase === 'stopping' ? (
        <span className="flex items-center gap-2 px-2 text-sm text-ink-2">
          <Loader2 size={15} className="animate-spin text-accent" />
          {ui("正在保存并补全最后一段转录…")} </span>
      ) : phase === 'starting' ? (
        <div className="flex items-center gap-3 px-1">
          <span className="flex items-center gap-2 text-sm text-ink-2">
            <Loader2 size={15} className="animate-spin text-accent" />
            {ui("正在请求麦克风并连接服务…")} </span>
          <button type="button" onClick={stop} className="mr-btn-secondary h-9 px-3.5 text-xs">
            {ui("取消")} </button>
        </div>
      ) : (
        <>
          <button
            type="button"
            onClick={() => (phase === 'paused' ? void recorder.resume() : void recorder.pause())}
            title={phase === 'paused' ? ui("继续录音") : ui("暂停录音")}
            aria-label={phase === 'paused' ? ui("继续录音") : ui("暂停录音")}
            className="mr-icon-btn h-10 w-10"
          >
            {phase === 'paused' ? <Play size={16} /> : <Pause size={16} />}
          </button>
          <div className="flex h-7 items-center gap-1 px-1" aria-hidden="true">
            {bars.map((h, i) => (
              <span
                key={i}
                className={`h-7 w-1 origin-center rounded-full transition-transform duration-150 ${
                  phase === 'paused' ? 'bg-rule-strong' : 'bg-accent'
                }`}
                style={{ transform: `scaleY(${phase === 'paused' ? 0.22 : Math.max(0.22, Math.min(1, h / 28))})` }}
              />
            ))}
          </div>
          <span className="mr-display-num min-w-[68px] text-center text-xl text-ink">{fmtTs(elapsed)}</span>
          <button type="button" onClick={stop} className="mr-btn-primary h-10 px-5">
            <Square size={12} fill="currentColor" />
            {ui("结束并生成纪要")} </button>
        </>
      )}
    </div>
  )

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden px-5 pb-5 pt-1">
      {phase === 'idle' ? (
        <div className="flex min-h-0 flex-1 gap-4 overflow-hidden">
          {/* 左侧：今日行程白瓷浮卡 */}
          <aside className="mr-porcelain flex w-[312px] shrink-0 flex-col overflow-hidden">
            <div className="flex items-center justify-between px-5 pb-3 pt-5">
              <div className="flex items-baseline gap-2.5">
                <span className="mr-display-num text-[28px] leading-none text-ink">{todayHeader.md}</span>
                <span className="text-xs font-medium text-muted">{ui("今日日程")}</span>
                <span className="text-xs text-muted">{todayHeader.wk}</span>
              </div>
              <button
                type="button"
                onClick={() => loadCalendar(true)}
                disabled={calLoading}
                title={ui("刷新今日日历")}
                aria-label={ui("刷新今日日历")}
                className="mr-icon-btn h-8 w-8"
              >
                <RefreshCw size={13} strokeWidth={1.75} className={calLoading ? 'animate-spin' : 'mr-refresh-nudge'} />
              </button>
            </div>

            <div className="custom-scrollbar flex-1 space-y-2 overflow-y-auto px-3.5 pb-4">
              {calendar?.error && (
                <div className="rounded-md bg-warn-soft px-3.5 py-2.5 text-xs text-warn">
                  {ui("日历读取失败：")}{calendar.error}
                </div>
              )}

              {timeline.map(({ key, event: ev, meeting: m }) => {
                const now = Date.now()
                const ongoing = ev ? !ev.allDay && ev.startMs <= now && now < ev.endMs : false
                const isSelected = ev
                  ? selectedEventUid === ev.uid
                  : Boolean(m && selectedMeetingId === m.id && !selectedEventUid)

                if (ev) {
                  return (
                    <div
                      key={key}
                      onClick={() => selectEventItem(ev, m, false)}
                      className={`mr-schedule-item group relative cursor-pointer rounded-md px-3.5 py-3 ${
                        isSelected ? 'bg-accent-soft' : 'bg-surface-raised/65 hover:bg-paper'
                      }`}
                    >
                      {isSelected && (
                        <span aria-hidden="true" className="mr-bar-grow absolute bottom-3 left-0 top-3 w-[3px] rounded-r-full bg-accent" />
                      )}
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          {ongoing && <span className="h-2 w-2 rounded-full bg-success-dot pulse-dot" />}
                          <span className={`mr-tabular text-xs font-medium ${isSelected || ongoing ? 'text-accent' : 'text-muted'}`}>
                            {ev.allDay ? ui("全天") : `${fmtHM(ev.startMs)} – ${fmtHM(ev.endMs)}`}
                          </span>
                        </div>
                        {m && (
                          <span className="mr-tabular inline-flex items-center gap-1 rounded-full bg-surface px-2 py-0.5 text-[11px] font-medium text-accent shadow-control">
                            <FileText size={10} />
                            {Math.max(1, Math.round((m.durationSeconds ?? 0) / 60))}m
                          </span>
                        )}
                      </div>
                      <div className="mt-1.5 truncate text-[13.5px] font-medium text-ink">{ev.title}</div>
                      {(ev.attendees.length > 0 || ev.location) && (
                        <div className="mt-1.5 flex items-center gap-2.5 text-[11px] text-muted">
                          {ev.attendees.length > 0 && <span className="shrink-0">{ev.attendees.length} {ui("人")}</span>}
                          {ev.location && <span className="truncate">{ev.location}</span>}
                        </div>
                      )}
                    </div>
                  )
                }

                if (m) {
                  return (
                    <div
                      key={key}
                      onClick={() => selectStandaloneMeeting(m)}
                      className={`mr-schedule-item relative cursor-pointer rounded-md px-3.5 py-3 ${
                        isSelected ? 'bg-accent-soft' : 'bg-surface-raised/65 hover:bg-paper'
                      }`}
                    >
                      {isSelected && (
                        <span aria-hidden="true" className="mr-bar-grow absolute bottom-3 left-0 top-3 w-[3px] rounded-r-full bg-accent" />
                      )}
                      <div className="flex items-center justify-between gap-2">
                        <span className={`mr-tabular text-xs font-medium ${isSelected ? 'text-accent' : 'text-muted'}`}>
                          {fmtHM(new Date(m.createdAt).getTime())}
                        </span>
                        <span className="mr-tabular inline-flex items-center gap-1 rounded-full bg-surface px-2 py-0.5 text-[11px] font-medium text-accent shadow-control">
                          <FileText size={10} />
                          {Math.max(1, Math.round((m.durationSeconds ?? 0) / 60))}m
                        </span>
                      </div>
                      <div className="mt-1.5 truncate text-[13.5px] font-medium text-ink">{m.title}</div>
                    </div>
                  )
                }
                return null
              })}

              {calendar && timeline.length === 0 && !calendar.error && (
                <div className="flex flex-col items-center gap-2 py-12 text-center text-xs text-muted">
                  <CalendarDays size={20} strokeWidth={1.5} className="text-rule-strong" />
                  <span>{calendar.configured ? ui("今日暂无日程安排") : ui("未配置日历订阅")}</span>
                </div>
              )}
            </div>

            <div className="border-t border-rule-soft p-3.5">
              <button type="button" onClick={resetToBlank} className="mr-btn-secondary w-full text-xs">
                <Plus size={14} strokeWidth={1.75} />
                {ui("新建空白会议")} </button>
            </div>
          </aside>

          {/* 右侧：悬浮于云雾舞台中的 Ciel 三态自解释主卡 */}
          <section className="custom-scrollbar relative flex min-h-0 flex-1 overflow-y-auto px-4 py-2">
            {isArchivedCard && archivedMeeting ? (
              /* ========== 形态 A：已录制日程 → 会议归档卡（只读回顾 + 查看纪要 / 继续追加录音） ========== */
              <div
                key={`archived-${archivedMeeting.id}`}
                className="mr-porcelain mr-card-swap m-auto w-full max-w-[700px] space-y-6 p-7"
              >
                <div>
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5">
                      <span className="text-xs font-medium text-muted">{ui("会议归档")}</span>
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-success-soft px-2.5 py-0.5 text-[11px] font-medium text-success">
                        <span className="h-1.5 w-1.5 rounded-full bg-success-dot" />
                        {archivedMeeting.status === 'processing' ? ui("转录处理中") : ui("已完成录制")}
                      </span>
                    </div>
                    {activeEvent?.location && (
                      <span className="max-w-[260px] truncate text-xs text-muted">{activeEvent.location}</span>
                    )}
                  </div>

                  {/* 双端轻盈时刻 + 已完成声学弧线 */}
                  <div className="mt-5 grid grid-cols-[minmax(0,1fr)_minmax(180px,1.25fr)_minmax(0,1fr)] items-center gap-4">
                    <div className="min-w-0">
                      <div className="mr-display-num text-[40px] leading-none text-ink">
                        {activeEvent && !activeEvent.allDay
                          ? fmtHM(activeEvent.startMs)
                          : fmtHM(new Date(archivedMeeting.createdAt).getTime())}
                      </div>
                      <div className="mt-2 truncate text-xs font-medium text-ink-2">{ui("开始时刻")}</div>
                    </div>

                    <div className="flex flex-col items-center">
                      <span className="mr-tabular mb-1.5 inline-flex items-center gap-1.5 rounded-full bg-obsidian px-3 py-1 text-[11px] font-medium text-obsidian-ink shadow-obsidian">
                        <FileText size={11} strokeWidth={1.8} />
                        {archivedDurationMin ? ui("已录制 {0} 分钟", archivedDurationMin) : ui("已保存录音")}
                      </span>
                      <svg viewBox="0 0 240 52" className="h-[52px] w-full overflow-visible" aria-hidden="true">
                        <defs>
                          <linearGradient id="cielDoneFill" x1="0" y1="0" x2="0" y2="1">
                            <stop offset="0%" stopColor="var(--color-accent)" stopOpacity="0.22" />
                            <stop offset="100%" stopColor="var(--color-accent)" stopOpacity="0.02" />
                          </linearGradient>
                          <linearGradient id="cielDoneStroke" x1="0" y1="0" x2="1" y2="0">
                            <stop offset="0%" stopColor="var(--color-success-dot)" />
                            <stop offset="100%" stopColor="var(--color-accent)" />
                          </linearGradient>
                        </defs>
                        <path
                          d="M 10 42 C 42 42, 46 14, 120 14 C 194 14, 198 42, 230 42 L 230 48 L 10 48 Z"
                          fill="url(#cielDoneFill)"
                        />
                        <path
                          d="M 10 42 C 42 42, 46 14, 120 14 C 194 14, 198 42, 230 42"
                          fill="none"
                          stroke="url(#cielDoneStroke)"
                          strokeWidth="2.2"
                          strokeLinecap="round"
                          className="mr-arc-stroke"
                        />
                        <circle cx="10" cy="42" r="3.5" fill="var(--color-success-dot)" />
                        <circle cx="230" cy="42" r="3.5" fill="var(--color-accent)" />
                      </svg>
                    </div>

                    <div className="min-w-0 text-right">
                      <div className="mr-display-num text-[40px] leading-none text-ink">
                        {activeEvent && !activeEvent.allDay
                          ? fmtHM(activeEvent.endMs)
                          : fmtHM(new Date(archivedMeeting.createdAt).getTime() + (archivedMeeting.durationSeconds ?? 0) * 1000)}
                      </div>
                      <div className="mt-2 truncate text-xs font-medium text-muted">{ui("结束时刻")}</div>
                    </div>
                  </div>
                </div>

                {/* 只读回顾区：参会人声纹 + 纪要摘要预览（无表单输入框） */}
                <div className="space-y-4 border-t border-rule-soft pt-5">
                  {archivedParticipants.length > 0 && (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-medium text-muted">{ui("本场参会声纹")}</span>
                        <span className="mr-tabular text-xs text-muted">{archivedParticipants.length} {ui("人")}</span>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {archivedParticipants.map((sp) => (
                          <span
                            key={sp.id}
                            className="inline-flex items-center gap-1.5 rounded-full border border-accent-border bg-accent-soft px-3 py-1 text-[12.5px] font-medium text-accent"
                          >
                            {sp.usableCount > 0 && <Fingerprint size={11} />}
                            {sp.displayName || sp.name}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  <div
                    role={archiveSummary?.content ? 'button' : undefined}
                    tabIndex={archiveSummary?.content ? 0 : undefined}
                    onClick={archiveSummary?.content ? openArchivePreview : undefined}
                    onKeyDown={
                      archiveSummary?.content
                        ? (e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault()
                              void openArchivePreview()
                            }
                          }
                        : undefined
                    }
                    className={`rounded-md border px-4 py-3.5 ${
                      archiveSummary?.content
                        ? 'mr-row-card group cursor-pointer border-transparent bg-surface-raised/85 hover:border-accent-border hover:bg-surface'
                        : 'border-transparent bg-surface-raised/85'
                    }`}
                  >
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-medium text-muted">{ui("纪要摘要预览")}</span>
                        {archiveSummary?.status === 'completed' && (
                          <span className="rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent">
                            {ui("已就绪")} </span>
                        )}
                      </div>
                      {archiveSummary?.content && (
                        <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-muted transition-colors group-hover:text-accent">
                          {preparingPreview ? (
                            <Loader2 size={12} className="animate-spin text-accent" />
                          ) : (
                            <Eye size={12} strokeWidth={1.8} />
                          )}
                          {ui("预览完整 Markdown")} </span>
                      )}
                    </div>
                    {archiveLoading ? (
                      <div className="flex items-center gap-2 py-2 text-xs text-muted">
                        <Loader2 size={13} className="animate-spin text-accent" />
                        {ui("读取纪要摘要…")} </div>
                    ) : summaryPreview ? (
                      <p className="text-[13.5px] leading-relaxed text-ink-2">{summaryPreview}</p>
                    ) : (
                      <p className="text-xs text-muted">
                        {archiveSummary?.status === 'generating'
                          ? ui("AI 正在生成会议纪要，可点击下方进入详情查看进度。")
                          : ui("暂无纪要摘要，点击下方「查看完整纪要」可查看转录或生成纪要。")}
                      </p>
                    )}
                  </div>
                </div>

                {/* 标志性 Ciel 天蓝丝绒归档卡 */}
                <div className="mr-ciel-pass p-6">
                  <div className="flex items-start justify-between gap-4">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-medium text-pass-muted">{ui("会议归档卡")}</span>
                        <span className="rounded-full bg-surface/70 px-2.5 py-0.5 text-[11px] font-medium text-pass-ink">
                          {archivedMeeting.source === 'live' ? ui("实时录音") : ui("导入音频")}
                        </span>
                      </div>
                      <h1 className="mt-1.5 truncate font-display text-[21px] font-medium tracking-[-0.02em] text-pass-ink">
                        {archivedMeeting.title}
                      </h1>
                    </div>
                  </div>

                  <div className="mr-pass-divider mt-4 grid grid-cols-3 gap-4 py-4">
                    <div>
                      <div className="text-[11px] font-medium text-pass-muted">{ui("录制时长")}</div>
                      <div className="mt-1 flex items-baseline gap-1.5">
                        <span className="mr-display-num text-[24px] leading-none text-pass-ink">
                          {archivedDurationMin ? `${archivedDurationMin}m` : '—'}
                        </span>
                        <span className="text-xs text-pass-muted">{ui("有效音频")}</span>
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] font-medium text-pass-muted">{ui("参会声纹")}</div>
                      <div className="mt-1 flex items-baseline gap-1.5">
                        <span className="mr-display-num text-[24px] leading-none text-pass-ink">
                          {archivedMeeting.participants?.length ?? 0}
                        </span>
                        <span className="text-xs text-pass-muted">{ui("位成员")}</span>
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] font-medium text-pass-muted">{ui("智能纪要")}</div>
                      <div className="mt-1 flex items-baseline gap-1.5">
                        <span className="mr-display-num text-[24px] leading-none text-pass-ink">
                          {archiveSummary?.status === 'completed'
                            ? 'Ready'
                            : archiveSummary?.status === 'generating'
                              ? 'Run'
                              : 'Idle'}
                        </span>
                        <span className="text-xs text-pass-muted">
                          {archiveSummary?.status === 'completed'
                            ? ui("已生成")
                            : archiveSummary?.status === 'generating'
                              ? ui("生成中")
                              : ui("待生成")}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="mr-pass-divider flex flex-wrap items-center justify-between gap-3 pt-4">
                    <div className="flex flex-wrap items-center gap-2">
                      {archivedMeeting.source === 'live' && archivedMeeting.status !== 'processing' && (
                        <button
                          type="button"
                          onClick={() =>
                            start({
                              title: archivedMeeting.title,
                              resumeMeetingId: archivedMeeting.id,
                            })
                          }
                          className="mr-pass-seg mr-pass-seg-active h-10 px-4"
                        >
                          <Mic size={13} strokeWidth={1.8} />
                          {ui("继续追加录音")} </button>
                      )}
                      {activeEvent && (
                        <button
                          type="button"
                          onClick={() => selectEventItem(activeEvent, archivedMeeting, true)}
                          className="mr-pass-seg h-10 px-3.5 hover:bg-surface/45"
                        >
                          <RotateCcw size={13} strokeWidth={1.75} />
                          {ui("另开新录音")} </button>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={() => navigate(`/meeting/${archivedMeeting.id}`)}
                      className="mr-pass-cta"
                    >
                      {ui("查看完整纪要")} <ArrowUpRight size={15} strokeWidth={1.8} className="mr-arrow-nudge" />
                    </button>
                  </div>
                </div>

                {error && (
                  <div role="alert" className="rounded-md border border-danger-border bg-danger-soft px-4 py-2.5 text-sm text-danger">
                    {error}
                  </div>
                )}
              </div>
            ) : (
              /* ========== 形态 B & C：待录日程准备卡 / 空白即时会议卡 ========== */
              <div
                key={`ready-${activeEvent?.uid ?? 'instant'}-${forceNewForEvent ? 'fresh' : 'std'}`}
                className={`mr-porcelain mr-card-swap m-auto w-full max-w-[700px] space-y-6 p-7 ${isWindowsDesktop ? 'mr-win-ready' : ''}`}
              >
                <div>
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5">
                      <span className="text-xs font-medium text-muted">
                        {activeEvent ? ui("待录日程") : ui("即时会议")}
                      </span>
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-surface-raised px-2.5 py-0.5 text-[11px] font-medium text-ink-2">
                        <span className="h-1.5 w-1.5 rounded-full bg-success-dot" />
                        {activeEvent ? ui("行程已同步") : ui("随时开始")}
                      </span>
                    </div>

                    {activeEvent?.location && (
                      <span className="max-w-[260px] truncate text-xs text-muted">{activeEvent.location}</span>
                    )}
                  </div>

                  {/* 双端超大轻盈时刻 + 声学弧线 */}
                  <div className="mt-5 grid grid-cols-[minmax(0,1fr)_minmax(180px,1.25fr)_minmax(0,1fr)] items-center gap-4">
                    <div className="min-w-0">
                      <div className="mr-display-num text-[40px] leading-none text-ink">
                        {activeEvent && !activeEvent.allDay ? fmtHM(activeEvent.startMs) : nowHM}
                      </div>
                      <div className="mt-2 truncate text-xs font-medium text-ink-2">
                        {activeEvent ? ui("计划开始") : ui("当前时刻")}
                      </div>
                    </div>

                    <div className="flex flex-col items-center">
                      <span className="mr-tabular mb-1.5 inline-flex items-center gap-1.5 rounded-full bg-obsidian px-3 py-1 text-[11px] font-medium text-obsidian-ink shadow-obsidian">
                        <Mic size={11} strokeWidth={1.8} />
                        {eventDurationMin ? ui("{0} 分钟行程", eventDurationMin) : ui("实时监听就绪")}
                      </span>
                      <svg viewBox="0 0 240 52" className="h-[52px] w-full overflow-visible" aria-hidden="true">
                        <defs>
                          <linearGradient id="cielWaveFill" x1="0" y1="0" x2="0" y2="1">
                            <stop offset="0%" stopColor="var(--color-accent)" stopOpacity="0.18" />
                            <stop offset="100%" stopColor="var(--color-accent)" stopOpacity="0.01" />
                          </linearGradient>
                          <linearGradient id="cielWaveStroke" x1="0" y1="0" x2="1" y2="0">
                            <stop offset="0%" stopColor="var(--color-success-dot)" />
                            <stop offset="50%" stopColor="var(--color-accent)" />
                            <stop offset="100%" stopColor="var(--color-accent-border)" />
                          </linearGradient>
                        </defs>
                        <path
                          d="M 10 42 C 42 42, 46 14, 120 14 C 194 14, 198 42, 230 42 L 230 48 L 10 48 Z"
                          fill="url(#cielWaveFill)"
                        />
                        <path
                          d="M 10 42 C 42 42, 46 14, 120 14 C 194 14, 198 42, 230 42"
                          fill="none"
                          stroke="url(#cielWaveStroke)"
                          strokeWidth="2"
                          strokeLinecap="round"
                          className="mr-arc-stroke"
                        />
                        <circle cx="10" cy="42" r="3.5" fill="var(--color-surface)" stroke="var(--color-success-dot)" strokeWidth="2" />
                        <circle cx="120" cy="14" r="3.5" fill="var(--color-surface)" stroke="var(--color-accent)" strokeWidth="2" />
                        <circle cx="230" cy="42" r="3.5" fill="var(--color-surface)" stroke="var(--color-accent-border)" strokeWidth="2" />
                      </svg>
                    </div>

                    <div className="min-w-0 text-right">
                      <div className="mr-display-num text-[40px] leading-none text-ink">
                        {activeEvent && !activeEvent.allDay ? fmtHM(activeEvent.endMs) : '00:00'}
                      </div>
                      <div className="mt-2 truncate text-xs font-medium text-muted">
                        {activeEvent ? ui("计划结束") : ui("待命计时")}
                      </div>
                    </div>
                  </div>
                </div>

                {/* 中段：参会人声纹 + 纯净的补充议程框（不重复填充邮箱与时间，开录时自动拼接给 AI） */}
                <div className="space-y-4 border-t border-rule-soft pt-5">
                  <div className="flex flex-col gap-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium text-muted">{ui("参会人声纹识别名单")}</span>
                      <span className="mr-tabular text-xs text-muted">{ui("已选")} {participants.length} {ui("人")}</span>
                    </div>
                    <ParticipantPicker speakers={speakers} selected={participants} onToggle={toggleParticipant} />
                  </div>

                  <div>
                    <label htmlFor="meeting-context-input" className="mb-1.5 block text-xs font-medium text-muted">
                      {ui("补充议程与关键词（可选）")} </label>
                    <textarea
                      id="meeting-context-input"
                      value={meetingNotes}
                      onChange={(e) => setMeetingNotes(e.target.value)}
                      placeholder={
                        activeEvent
                          ? ui("可选填写本次会议议程、背景或专有名词（时间、地点与成员姓名已自动关联，开录时一并提供给 AI）")
                          : ui("可直接粘贴会议议程、背景信息、专有名词或相关链接，供 AI 纪要生成参考…")
                      }
                      rows={4}
                      className="mr-field resize-none rounded-md border-rule-soft bg-surface-raised/85 px-4 py-3 text-[13.5px] leading-relaxed"
                    />
                  </div>
                </div>

                {/* 标志性 Ciel 天蓝丝绒控制卡 */}
                <div className="mr-ciel-pass p-6">
                  <div className="flex items-start justify-between gap-4">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-medium text-pass-muted">{ui("会议声学卡")}</span>
                        <span className="rounded-full bg-surface/70 px-2.5 py-0.5 text-[11px] font-medium text-pass-ink">
                          {tabAudio ? ui("双轨收音") : ui("实时收音")}
                        </span>
                      </div>
                      <h1 className="mt-1.5 truncate font-display text-[21px] font-medium tracking-[-0.02em] text-pass-ink">
                        {activeEvent ? activeEvent.title : ui("准备开始新会议")}
                      </h1>
                    </div>
                  </div>

                  <div className="mr-pass-divider mt-4 grid grid-cols-3 gap-4 py-4">
                    <div>
                      <div className="text-[11px] font-medium text-pass-muted">{ui("参会声纹")}</div>
                      <div className="mt-1 flex items-baseline gap-1.5">
                        <span className="mr-display-num text-[24px] leading-none text-pass-ink">{participants.length}</span>
                        <span className="text-xs text-pass-muted">{ui("位成员")}</span>
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] font-medium text-pass-muted">{ui("收音模式")}</div>
                      <div key={tabAudio ? '2ch' : '1ch'} className="mr-tab-in mt-1 flex items-baseline gap-1.5">
                        <span className="mr-display-num text-[24px] leading-none text-pass-ink">
                          {tabAudio ? '2ch' : '1ch'}
                        </span>
                        <span className="text-xs text-pass-muted">{tabAudio ? ui(systemAudio ? "麦 + 系统" : "麦 + 标签页") : ui("仅麦克风")}</span>
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] font-medium text-pass-muted">{ui("智能纪要")}</div>
                      <div className="mt-1 flex items-baseline gap-1.5">
                        <span className="mr-display-num text-[24px] leading-none text-pass-ink">{ui("自动")}</span>
                        <span className="text-xs text-pass-muted">{ui("停录即生成")}</span>
                      </div>
                    </div>
                  </div>

                  <div className="mr-pass-divider flex flex-wrap items-center justify-between gap-3 pt-4">
                    <div ref={audioSlider.containerRef} className="mr-pass-rail" role="group" aria-label={ui("收音来源")}>
                      <span
                        aria-hidden="true"
                        className="mr-pass-seg-indicator"
                        style={{
                          width: audioSlider.indicator.w,
                          transform: `translateX(${audioSlider.indicator.x}px)`,
                          opacity: audioSlider.indicator.ready ? 1 : 0,
                        }}
                      />
                      <button
                        ref={audioSlider.registerItem('mic')}
                        type="button"
                        onClick={() => setTabAudio(false)}
                        aria-pressed={!tabAudio}
                        className={`mr-pass-seg ${!tabAudio ? 'mr-pass-seg-active' : ''}`}
                      >
                        <Mic size={13} strokeWidth={1.75} />
                        {ui("仅麦克风")} </button>
                      <button
                        ref={audioSlider.registerItem('tab')}
                        type="button"
                        onClick={() => setTabAudio(true)}
                        aria-pressed={tabAudio}
                        className={`mr-pass-seg ${tabAudio ? 'mr-pass-seg-active' : ''}`}
                      >
                        <MonitorSpeaker size={13} strokeWidth={1.75} />
                        {ui(systemAudio ? "麦克风 + 系统音频" : "麦克风 + 标签页音频")} </button>
                    </div>

                    <button
                      type="button"
                      onClick={() => start()}
                      disabled={phase !== 'idle'}
                      className="mr-pass-cta"
                    >
                      <span className="flex h-2.5 w-2.5 items-center justify-center rounded-full bg-danger" aria-hidden="true" />
                      {ui("开始监听录音")} </button>
                  </div>
                </div>

                {error && (
                  <div role="alert" className="rounded-md border border-danger-border bg-danger-soft px-4 py-2.5 text-sm text-danger">
                    {error}
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
      ) : (
        /* 录制中实时字幕视图 */
        <div className="mr-porcelain mr-page-in relative flex min-h-0 flex-1 flex-col overflow-hidden">
          <header className="shrink-0 space-y-2 border-b border-rule-soft px-6 py-3">
            <div className="flex items-center gap-3">
              <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${phase === 'paused' ? 'bg-warn' : 'bg-danger pulse-dot'}`} />
              <span className="shrink-0 font-display text-sm font-semibold text-ink">
                {phase === 'starting'
                  ? ui("正在启动实时转录引擎…")
                  : phase === 'paused'
                    ? ui("录音已暂停")
                    : phase === 'stopping'
                      ? ui("正在保存录音…")
                      : ui("实时转录中")}
              </span>
              {liveTitle && (
                <span className="truncate text-sm font-medium text-ink-2" title={liveTitle}>
                  · {liveTitle}
                </span>
              )}
              {rec.isResume && (
                <span className="shrink-0 rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent">
                  {ui("续录中")}
                </span>
              )}
              {recordingActive && (
                <span className="mr-tabular shrink-0 rounded-full bg-obsidian px-2.5 py-0.5 text-xs font-medium text-obsidian-ink">
                  {fmtTs(elapsed)}
                </span>
              )}
              <div className="ml-auto flex shrink-0 items-center gap-2">
                {live.meeting && (
                  <MeetingContextButton key={live.meeting.id} meeting={live.meeting} onSaved={live.saveContext} />
                )}
                {segments.length > 0 && (
                  <button type="button" onClick={copyAll} aria-label={ui("复制全文")} className="mr-btn-secondary h-8 px-3 text-xs">
                    <Copy size={13} />
                    <span className="hidden sm:inline">{ui("复制全文")}</span>
                  </button>
                )}
              </div>
            </div>
            {live.meeting && (
              <div className="flex items-start gap-3">
                <span className="mr-tabular shrink-0 text-xs leading-[26px] text-muted" title={ui("保存后，下一段转录将使用所选参会人的声纹（本地最多 16 人）")}>
                  {ui("参会人")} {live.meeting.participants?.length ?? 0}
                </span>
                <ParticipantPicker
                  key={live.meeting.id}
                  speakers={speakers}
                  selected={live.meeting.participants ?? []}
                  onToggle={live.toggle}
                  compact
                  live
                />
              </div>
            )}
            {recordingActive && live.error && (
              <div role="alert" className="flex items-center gap-2 text-xs text-danger">
                {live.error}
                {!live.meeting && <button type="button" className="underline" onClick={live.reload}>{ui("重试")}</button>}
              </div>
            )}
          </header>

          {error && (
            <div className="border-b border-danger-border bg-danger-soft px-6 py-2 text-xs text-danger">
              {error}
            </div>
          )}
          <div ref={scrollRef} onScroll={onScroll} className="custom-scrollbar flex-1 overflow-y-auto px-6 pb-28 pt-6">
            <div className="mx-auto max-w-3xl">
              {segments.length === 0 ? (
                <div className="flex flex-col items-center gap-3 py-24 text-center">
                  <div className="flex h-12 w-12 items-center justify-center rounded-full bg-accent-soft text-accent">
                    {phase === 'starting' ? <Loader2 size={20} className="animate-spin" /> : <Mic size={20} />}
                  </div>
                  <p className="text-sm font-medium text-ink">
                    {phase === 'starting' ? ui("正在启动麦克风并拉起语音模型…") : ui("正在聆听会议发言…")}
                  </p>
                  <p className="text-xs text-muted">{ui("系统将按分段实时输出说话人与字幕，点击说话人标签可随时更正姓名")}</p>
                </div>
              ) : (
                <div className="space-y-4">
                  {segments.map((s) => (
                    <div key={s.id} className="mr-seg-in flex items-baseline gap-4 rounded-md px-3 py-1.5 transition-colors hover:bg-surface-raised">
                      <span className="mr-tabular w-12 shrink-0 font-mono text-xs text-muted">{fmtTs(s.startMs)}</span>
                      {s.speaker && (
                        <button
                          type="button"
                          onClick={() => setLabeling(s)}
                          title={ui("点击标注说话人姓名")}
                          className={`min-w-[56px] shrink-0 text-left text-xs font-semibold hover:underline ${speakerColor(s.speaker)}`}
                        >
                          {s.speaker}
                        </button>
                      )}
                      <p className="flex-1 text-[14.5px] leading-relaxed text-ink">{s.text}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="pointer-events-none absolute inset-x-0 bottom-6 flex justify-center">
            <div className="mr-float-up pointer-events-auto">{liveControlPill}</div>
          </div>
        </div>
      )}

      {archiveModal && (
        <SummaryPreviewModal
          meetingTitle={archiveModal.title}
          markdown={archiveModal.markdown}
          onClose={() => setArchiveModal(null)}
        />
      )}

      {labeling && (rec.meetingId || meetingIdRef.current) && (
        <SpeakerEnrollDialog
          meetingId={rec.meetingId || meetingIdRef.current}
          segment={labeling}
          counts={{
            all: segments.filter((s) => s.speaker === labeling.speaker).length,
            window: segments.filter((s) => s.speaker === labeling.speaker && s.windowIdx === labeling.windowIdx).length,
          }}
          onClose={() => setLabeling(null)}
          beforeEnroll={live.waitForSaves}
          onEnrolled={(name, scope) => {
            live.reload()
            api<Speaker[]>('/speakers').then(setSpeakers).catch(console.error)
            setSegments((prev) =>
              prev.map((s) => {
                const hit =
                  scope === 'meeting'
                    ? s.speaker === labeling.speaker
                    : scope === 'window'
                      ? s.speaker === labeling.speaker && s.windowIdx === labeling.windowIdx
                      : s.id === labeling.id
                return hit ? { ...s, speaker: name } : s
              }),
            )
            setLabeling(null)
            refetchMeetings()
          }}
        />
      )}
    </div>
  )
}
