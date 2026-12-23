import { desktopBridge } from '../desktopBridge'
import { ui, useLanguage, locale } from '../i18n'
// Transcript and summary selections share the revisions pane.
import { AlertCircle, ArrowLeft, BookPlus, Bug, Check, CheckCheck, X, ChevronDown, Copy, Download, FileText, History, Loader2, MessageSquarePlus, MessagesSquare, Mic, Pencil, RefreshCw, Scissors, Send, Sparkles, Square, Strikethrough, Trash2, Undo2, Upload, Wand2 } from 'lucide-react'
import { marked } from 'marked'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { api, fmtTs, onWSMessage, speakerColor, type Comment, type Job, type Meeting, type Segment, type Speaker, type Summary, type Template } from '../api'
import { useApp } from '../App'
import Modal from '../components/Modal'
import MeetingContextButton from '../components/MeetingContextButton'
import RevisionDebugModal from '../components/RevisionDebugModal'
import VoiceprintDebug, { VoiceprintNotes } from '../components/VoiceprintDebug'
import ParticipantPicker from '../components/ParticipantPicker'
import SpeakerEnrollDialog from '../components/SpeakerEnrollDialog'
import { recorder, useRecorder } from '../recorder'
import { applySummaryRevisions, findBatchMatches, additionalSummaryMatches, locateCommentLines, normalizeBold, segmentAnchor, segmentPieces, type BatchMatch } from '../summaryRevisions'

type SelInfo = { target: 'transcript' | 'summary'; quote: string; anchor: string; x: number; y: number }
type DraftKind = 'rewrite' | 'comment'

const REWRITE_MARK = 'cursor-pointer underline decoration-amber-400 decoration-2 underline-offset-2'
const COMMENT_MARK = 'cursor-pointer underline decoration-sky-400 decoration-2 underline-offset-2'
const DELETE_MARK = 'cursor-pointer line-through decoration-red-400 decoration-2 text-gray-400'
const markClass = (kind: string) =>
  kind === 'comment' ? COMMENT_MARK : kind === 'delete' ? DELETE_MARK : REWRITE_MARK
const markTitle = (kind: string) =>
  kind === 'comment' ? ui("有评论,点击查看") : kind === 'delete' ? ui("已标记删除:复制/下载与纪要生成时会去掉") : ui("已按改写显示,点击查看原文")

// Selections and exports share occurrence numbers in the original summary.
function originalText(fragment: DocumentFragment): string {
  for (const mark of fragment.querySelectorAll<HTMLElement>('u[data-original]')) {
    mark.textContent = mark.dataset.original!
  }
  return fragment.textContent ?? ''
}

function occurrenceIndex(container: HTMLElement, range: Range, quote: string): number {
  const before = document.createRange()
  before.selectNodeContents(container)
  before.setEnd(range.startContainer, range.startOffset)
  return originalText(before.cloneContents()).split(quote).length - 1
}

function applySummaryMarks(el: HTMLElement, comments: Comment[]) {
  const text = el.textContent ?? ''
  const nodes: { node: Text; start: number; end: number }[] = []
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  let offset = 0
  while (walker.nextNode()) {
    const node = walker.currentNode as Text
    nodes.push({ node, start: offset, end: offset + node.length })
    offset += node.length
  }

  // Resolve every anchor before any deletion or replacement changes the DOM.
  const edits = []
  for (const c of comments) {
    if (c.target !== 'summary' || !c.quote) continue
    const want = c.anchor?.startsWith('occ:') ? Number(c.anchor.slice(4)) : 0
    let start = -1
    let from = 0
    for (let i = 0; i <= want; i++) {
      start = text.indexOf(c.quote, from)
      if (start < 0) break
      from = start + c.quote.length
    }
    if (start < 0) continue
    const end = start + c.quote.length
    const first = nodes.find(n => n.end > start)
    const last = nodes.find(n => n.end >= end)
    if (first && last) edits.push({ c, start, end, first, last })
  }
  let boundary = text.length
  for (const { c, start, end, first, last } of edits.sort((a, b) => b.start - a.start)) {
    if (end > boundary) continue
    const range = document.createRange()
    range.setStart(first.node, start - first.start)
    range.setEnd(last.node, end - last.start)
    const mark = document.createElement('u')
    mark.className = markClass(c.kind)
    mark.dataset.cid = c.id
    mark.dataset.original = c.quote
    mark.title = markTitle(c.kind)
    const fragment = range.extractContents()
    if (c.kind === 'rewrite') mark.textContent = c.body
    else mark.append(fragment)
    range.insertNode(mark)
    boundary = start
  }
}

export default function MeetingDetails() {
  const { id } = useParams<{ id: string }>()
  // A model request can outlive the current page. Isolate its state by meeting.
  return id ? <MeetingWorkspace key={id} id={id} /> : null
}

function MeetingWorkspace({ id }: { id: string }) {
  useLanguage()
  const navigate = useNavigate()
  const { refetchMeetings } = useApp()
  const [meeting, setMeeting] = useState<Meeting | null>(null)
  const [job, setJob] = useState<Job | null>(null)
  const [segments, setSegments] = useState<Segment[]>([])
  const [summary, setSummary] = useState<Summary | null>(null)
  const [templates, setTemplates] = useState<Template[]>([])
  const [speakers, setSpeakers] = useState<Speaker[]>([])
  const [comments, setComments] = useState<Comment[]>([])
  const [expandedRevisionGroups, setExpandedRevisionGroups] = useState<Set<string>>(new Set())
  const [selectedTpl, setSelectedTpl] = useState('standard')
  const [tplOpen, setTplOpen] = useState(false)
  const [promptOpen, setPromptOpen] = useState(false)
  const [customPrompt, setCustomPrompt] = useState('')
  const [promptDraft, setPromptDraft] = useState('')
  const [copied, setCopied] = useState<'transcript' | 'summary' | null>(null)
  const [downloadedNotice, setDownloadedNotice] = useState('')
  const downloadTimerRef = useRef<number | null>(null)
  const [actionErr, setActionErr] = useState('')
  const [stopping, setStopping] = useState(false)
  const [labeling, setLabeling] = useState<Segment | null>(null)
  const [naming, setNaming] = useState(false)
  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  // Escape closes the editor, which also fires blur; this tells the blur
  // handler the edit was abandoned rather than committed.
  const titleAbort = useRef(false)
  const [cancelling, setCancelling] = useState(false)
  const [nowTs, setNowTs] = useState(Date.now())
  const [trimAt, setTrimAt] = useState<number | null>(null) // seconds, null = dialog closed
  const [trimming, setTrimming] = useState(false)
  // 订阅全局录音器，确保无论在当前页还是工作台启停续录都能实时同步。
  const rec = useRecorder()
  const liveHere = Boolean(id && rec.meetingId === id && rec.state !== 'idle')
  const prevLiveHereRef = useRef(liveHere)
  const [resuming, setResuming] = useState(false)
  const [debugOpen, setDebugOpen] = useState(false)
  const [titleDebugOpen, setTitleDebugOpen] = useState(false)
  const [sDebugList, setSDebugList] = useState<Array<{ id: number; info: string; createdAt: string }>>([])
  const [sCancelling, setSCancelling] = useState(false)
  const [tDebugOpen, setTDebugOpen] = useState(false)
  const [tDebugList, setTDebugList] = useState<Array<{ id: number; info: string; createdAt: string }>>([])
  const [sel, setSel] = useState<SelInfo | null>(null)
  const [commentDraft, setCommentDraft] = useState<{ target: 'transcript' | 'summary'; kind: DraftKind; quote: string; anchor: string } | null>(null)
  const [commentBody, setCommentBody] = useState('')
  const [popover, setPopover] = useState<{ x: number; y: number; comment: Comment } | null>(null)
  const [popEdit, setPopEdit] = useState<string | null>(null)
  const [editing, setEditing] = useState<{ id: string; body: string } | null>(null)
  const [noteInput, setNoteInput] = useState('')
  const [flashSegId, setFlashSegId] = useState<number | null>(null)
  const [glossOpen, setGlossOpen] = useState(false)
  const [glossText, setGlossText] = useState('')
  const [glossDone, setGlossDone] = useState('')
  const [revisionsOpen, setRevisionsOpen] = useState(false)
  const [revisionDebugOpen, setRevisionDebugOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const applied = useMemo(() => comments.filter(c => c.applied), [comments])
  const [mobilePane, setMobilePane] = useState<'summary' | 'transcript'>('summary')
  const [applying, setApplying] = useState(false)
  const [undoing, setUndoing] = useState(false)
  const [savingRevision, setSavingRevision] = useState(false)
  const [applyError, setApplyError] = useState('')
  const canUndoRevision = (summary?.undoableRevisions ?? 0) > 0 && summary?.status === 'completed'
  const [matchOptions, setMatchOptions] = useState<Record<string, boolean>>({})
  const pending = useMemo(() => comments.filter(c => !c.applied), [comments])
  const extraMatches = useMemo(() => additionalSummaryMatches(summary?.content ?? '', pending), [summary?.content, pending])
  const enabledExtras = useMemo(() => extraMatches.filter(c => matchOptions[c.id] ?? c.kind === 'rewrite'), [extraMatches, matchOptions])
  const summaryMarks = useMemo(() => [...pending, ...enabledExtras], [pending, enabledExtras])
  const closePaneRef = useRef<HTMLButtonElement>(null)
  const paneButtonRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!revisionsOpen || revisionDebugOpen) return
    setSel(null)
    setPopover(null)
    closePaneRef.current?.focus()
    const close = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !glossOpen) {
        setRevisionsOpen(false)
        paneButtonRef.current?.focus()
      }
    }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [revisionsOpen, glossOpen, revisionDebugOpen])
  const [batch, setBatch] = useState<BatchMatch[]>([])
  const [batchChecked, setBatchChecked] = useState<Set<string>>(new Set())
  const tplRef = useRef<HTMLDivElement>(null)
  const audioRef = useRef<HTMLAudioElement>(null)
  const articleRef = useRef<HTMLDivElement>(null)
  const [activeSegId, setActiveSegId] = useState<number | null>(null)
  // Playback auto-follow yields to the user: any manual interaction with
  // the transcript area (wheel / touch / press) pauses following for 5s.
  const userScrollTsRef = useRef(0)
  const noteUserScroll = () => {
    userScrollTsRef.current = Date.now()
  }

  const load = useCallback(async () => {
    try {
      const d = await api<{ meeting: Meeting; job?: Job }>(`/meetings/${id}`)
      setMeeting(d.meeting)
      setJob(d.job ?? null)
      setSegments(await api<Segment[]>(`/meetings/${id}/transcript`))
      setComments(await api<Comment[]>(`/meetings/${id}/comments`))
    } catch (e) {
      console.error(e)
    }
    try {
      const loadedSummary = await api<Summary>(`/meetings/${id}/summary`)
      setSummary(loadedSummary)
      setCustomPrompt(loadedSummary.customPrompt ?? '')
    } catch {
      setSummary(null)
    }
  }, [id])

  useEffect(() => {
    load()
    api<Template[]>('/summary-templates').then(setTemplates).catch(console.error)
    api<Speaker[]>('/speakers').then(setSpeakers).catch(console.error)
  }, [load])

  useEffect(() => () => {
    if (downloadTimerRef.current) window.clearTimeout(downloadTimerRef.current)
  }, [])

  useEffect(
    () =>
      onWSMessage((msg) => {
        if (msg.meetingId !== id) return
        if (msg.type === 'summary-update') {
          setSCancelling(false)
          load()
        }
        if (msg.type === 'live-transcript') load()
        if (msg.type === 'meeting-updated') {
          load()
          refetchMeetings()
        }
        if (msg.type === 'job-progress') {
          if (msg.status === 'running') {
            // Summarize emits one running tick — pull the generating state
            // (the job may have been started globally, e.g. auto-summary).
            if (msg.jobType === 'summarize') load()
            else setJob((j) => (j ? { ...j, status: 'running', progress: msg.progress ?? j.progress } : j))
          } else {
            setCancelling(false)
            load()
          }
        }
      }),
    [id, load, refetchMeetings],
  )

  useEffect(() => {
    const h = (e: MouseEvent) => {
      if (tplRef.current && !tplRef.current.contains(e.target as Node)) setTplOpen(false)
      setPopover((p) => {
        if (!p) return p
        const t = e.target as HTMLElement
        return t.closest('#comment-popover') ? p : null
      })
    }
    document.addEventListener('mousedown', h)
    return () => document.removeEventListener('mousedown', h)
  }, [])

  // Render summary markdown into the ref'd article, then underline
  // commented spans (re-applied whenever content or comments change).
  useEffect(() => {
    const el = articleRef.current
    if (!el) return
    // Keep the previous version readable while a new one generates; only
    // the toolbar shows the in-progress state.
    if (summary?.content) {
      el.innerHTML = marked.parse(normalizeBold(summary.content)) as string
      applySummaryMarks(el, summaryMarks)
    } else {
      el.innerHTML = ''
    }
  }, [meeting?.id, summary?.status, summary?.content, summaryMarks])

  const seekTo = (ms: number) => {
    const el = audioRef.current
    if (!el) return
    el.currentTime = ms / 1000
    el.play().catch(() => {})
  }

  const onAudioTime = () => {
    const el = audioRef.current
    if (!el || el.paused) return
    const t = el.currentTime * 1000
    let cur: Segment | null = null
    for (const s of segments) {
      if (s.startMs <= t) cur = s
      else break
    }
    setActiveSegId(cur ? cur.id : null)
  }

  useEffect(() => {
    if (activeSegId == null) return
    if (Date.now() - userScrollTsRef.current < 5000) return // user is reading elsewhere
    document.getElementById(`seg-${activeSegId}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [activeSegId])

  const generate = async () => {
    setActionErr('')
    try {
      await api(`/meetings/${id}/summarize`, {
        method: 'POST',
        body: JSON.stringify({ template: selectedTpl, customPrompt, promptLanguage: locale() }),
      })
      setSCancelling(false)
      await load()
    } catch (e: any) {
      setActionErr(e.message)
    }
  }

  const saveCustomPrompt = async (value = promptDraft) => {
    const next = value.trim()
    try {
      await api(`/meetings/${id}/summary-prompt`, { method: 'PUT', body: JSON.stringify({ template: selectedTpl, customPrompt: next }) })
      setCustomPrompt(next)
      setPromptOpen(false)
    } catch (e: any) {
      setActionErr(e.message)
    }
  }

  const retranscribe = async () => {
    setActionErr('')
    try {
      await api(`/meetings/${id}/retranscribe`, { method: 'POST' })
      setJob({ id: '', meetingId: id!, type: 'retranscribe', status: 'running', progress: 0, startedAt: new Date().toISOString() } as Job)
      setCancelling(false)
      refetchMeetings()
    } catch (e: any) {
      setActionErr(e.message)
    }
  }

  const cancelTranscribe = async () => {
    setCancelling(true)
    try {
      await api(`/meetings/${id}/transcribe/cancel`, { method: 'POST' })
      // The worker aborts within a couple of seconds and pushes the final
      // job-progress over WS, which reloads this view.
    } catch (e: any) {
      setActionErr(e.message)
      setCancelling(false)
    }
  }

  // 本场续录结束时自动重载详情与会议列表（不覆写全局 onStopped，避免跨页切回时互相覆盖）。
  useEffect(() => {
    if (prevLiveHereRef.current && !liveHere) {
      load()
      refetchMeetings()
    }
    prevLiveHereRef.current = liveHere
  }, [liveHere, load, refetchMeetings])

  const resumeRecording = async () => {
    if (recorder.state !== 'idle') {
      setActionErr(ui("已有录音在进行中"))
      return
    }
    setResuming(true)
    setActionErr('')
    try {
      await recorder.start({ title: meeting?.title ?? '', language: '', tabAudio: false, resumeMeetingId: id })
      refetchMeetings()
    } catch (e: unknown) {
      setActionErr(ui("续录失败：") + (e instanceof Error ? e.message : String(e)))
    }
    setResuming(false)
  }

  // A meeting stays "recording" until its live WebSocket closes cleanly, so a
  // crash or a restart strands it there — and while stranded it cannot be
  // summarized, truncated or resumed. Only a person can say the recording is
  // really over: the server has no way to tell a dead session from a live one
  // it does not own.
  const stopStranded = async () => {
    setStopping(true)
    setActionErr('')
    try {
      const r = await api<{ status: string; untranscribedTailMs?: number }>(
        `/meetings/${id}/recording/stop`,
        { method: 'POST' },
      )
      if (r.status === 'failed') setActionErr(ui("这场录制没有录到音频,已标记为失败"))
      load()
      refetchMeetings()
    } catch (e: any) {
      setActionErr(ui("标记停止失败:") + e.message)
    }
    setStopping(false)
  }

  const doTruncate = async () => {
    if (trimAt == null) return
    setTrimming(true)
    setActionErr('')
    try {
      await api(`/meetings/${id}/audio/truncate`, { method: 'POST', body: JSON.stringify({ seconds: trimAt }) })
      setTrimAt(null)
      await load()
      refetchMeetings()
    } catch (e: any) {
      setActionErr(e.message)
    }
    setTrimming(false)
  }

  const openTranscribeDebug = async () => {
    try {
      setTDebugList(await api(`/meetings/${id}/transcribe-debug`))
      setTDebugOpen(true)
    } catch (e: any) {
      setActionErr(e.message)
    }
  }

  const openSummaryDebug = async () => {
    try {
      setSDebugList(await api(`/meetings/${id}/summary-debug`))
      setDebugOpen(true)
    } catch (e: any) {
      setActionErr(e.message)
    }
  }

  const openTitleDebug = async () => {
    try {
      setSDebugList(await api(`/meetings/${id}/summary-debug`))
      setTitleDebugOpen(true)
    } catch (e: any) {
      setActionErr(e.message)
    }
  }

  const cancelSummarize = async () => {
    setSCancelling(true)
    try {
      const result = await api<{status: string}>(`/meetings/${id}/summarize/cancel`, { method: 'POST' })
      if (result.status === 'idle') { setSCancelling(false); await load() }
    } catch (e: any) {
      setActionErr(e.message)
      setSCancelling(false)
    }
  }

  // Renaming happens in place on the title itself. Saving marks the meeting
  // title_customized, so later summaries stop auto-renaming it; the Wand
  // button hands it back to the AI.
  const saveTitle = async () => {
    const next = titleDraft.trim()
    setEditingTitle(false)
    if (titleAbort.current || !meeting || !next || next === meeting.title) return
    try {
      await api(`/meetings/${id}`, { method: 'PATCH', body: JSON.stringify({ title: next }) })
      await load()
      refetchMeetings()
    } catch (e: any) {
      setActionErr(ui("重命名失败:") + e.message)
    }
  }

  const startEditTitle = () => {
    if (!meeting) return
    titleAbort.current = false // clear a leftover Escape that skipped blur
    setTitleDraft(meeting.title)
    setEditingTitle(true)
  }

  const autoName = async () => {
    setNaming(true)
    setActionErr('')
    try {
      await api(`/meetings/${id}/autoname`, { method: 'POST' })
      await load()
      refetchMeetings()
    } catch (e: any) {
      setActionErr(ui("AI 命名失败:") + e.message)
    }
    setNaming(false)
  }

  const toggleParticipant = async (name: string) => {
    if (!meeting) return
    const cur = meeting.participants ?? []
    const next = cur.includes(name) ? cur.filter((n) => n !== name) : [...cur, name]
    setMeeting({ ...meeting, participants: next })
    try {
      await api(`/meetings/${id}/participants`, { method: 'PUT', body: JSON.stringify({ participants: next }) })
    } catch (e: any) {
      setActionErr(e.message)
    }
  }

  const onSelect = (target: 'transcript' | 'summary') => () => {
    setTimeout(() => {
      const s = window.getSelection()
      const text = s?.toString().trim() ?? ''
      if (!text) {
        setSel(null)
        return
      }
      const range = s!.getRangeAt(0)
      const quote = text.slice(0, 300)
      // Pin the selection to a position so identical text elsewhere is not
      // confused with it.
      let anchor = ''
      if (target === 'transcript') {
        const startEl = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement
        const segEl = startEl?.closest('[id^="seg-"]')
        const textEl = segEl?.querySelector<HTMLElement>('[data-segment-text]')
        if (segEl && textEl?.contains(range.startContainer)) {
          anchor = segmentAnchor(Number(segEl.id.slice(4)), occurrenceIndex(textEl, range, quote))
        }
      } else if (articleRef.current) {
        anchor = 'occ:' + occurrenceIndex(articleRef.current, range, quote)
      }
      const rect = range.getBoundingClientRect()
      setSel({ target, quote, anchor, x: rect.left + rect.width / 2, y: rect.top })
    }, 0)
  }

  const applyRevisions = async () => {
    if (applying || undoing || !pending.length || summary?.status !== 'completed') return
    setApplyError('')
    const { text, unapplied } = applySummaryRevisions(summary.content, summaryMarks)
    const locations = unapplied.length ? {} : locateCommentLines(summary.content, text, pending, segments)
    // Submit blocked attempts too so that missing anchors and overlapping edits
    // can be inspected. The server rejects them before any model call or write.
    const extraMatches: Record<string, string[]> = {}
    for (const c of enabledExtras) (extraMatches[c.id] ??= []).push(c.anchor)
    setApplying(true)
    try {
      await api(`/meetings/${id}/summary/apply-revisions`, {
        method: 'POST',
        body: JSON.stringify({
          original: summary.content, content: text, extraMatches, locations,
          unapplied: unapplied.map(c => c.id),
          revisions: Object.fromEntries(pending.map(c => [c.id, c.body])),
        }),
      })
      setPopover(null)
      setSel(null)
      setHistoryOpen(false)
      await load()
      setRevisionsOpen(false)
    } catch (err: any) {
      setApplyError(unapplied.length
        ? ui("以下修订重叠或找不到原文，请检查后重试：") + unapplied.map(c => c.quote.slice(0, 24)).join('、')
        : ui(err.message))
    } finally {
      setApplying(false)
    }
  }

  const undoRevision = async () => {
    if (undoing || applying || !canUndoRevision || !summary) return
    setApplyError('')
    setUndoing(true)
    try {
      await api(`/meetings/${id}/summary/undo-revision`, {
        method: 'POST',
        body: JSON.stringify({ content: summary.content }),
      })
      setPopover(null)
      setSel(null)
      await load()
    } catch (err: any) {
      setApplyError(ui(err.message))
    } finally {
      setUndoing(false)
    }
  }

  const saveComment = async () => {
    if (savingRevision || !commentDraft || !commentBody.trim()) return
    if (commentDraft.kind === 'rewrite' && commentBody.trim() === commentDraft.quote) {
      setActionErr(ui("改写内容与原文相同"))
      return
    }
    setSavingRevision(true)
    try {
      const matches = commentDraft.kind === 'rewrite'
        ? batch.filter(m => batchChecked.has(m.key)).map(({ target, anchor }) => ({ target, anchor }))
        : undefined
      await api(`/meetings/${id}/comments`, {
        method: 'POST',
        body: JSON.stringify({ ...commentDraft, body: commentBody.trim(), matches }),
      })
      setCommentDraft(null)
      setCommentBody('')
      setBatch([])
      setComments(await api<Comment[]>(`/meetings/${id}/comments`))
    } catch (e: any) {
      setActionErr(e.message)
    } finally {
      setSavingRevision(false)
    }
  }

  const deleteComment = async (c: Comment) => {
    try {
      await api(`/meetings/${id}/comments/${c.id}`, { method: 'DELETE' })
      setComments((prev) => prev.filter((x) => x.id !== c.id))
      setEditing(prev => prev?.id === c.id ? null : prev)
      setPopover(null)
    } catch (e: any) {
      setActionErr(e.message)
    }
  }

  const updateComment = async (cid: string, body: string) => {
    if (!body.trim()) return
    const existing = comments.find(c => c.id === cid)
    if (existing?.body === body.trim()) {
      setEditing(null)
      setPopover(null)
      return
    }
    try {
      const c = await api<Comment>(`/meetings/${id}/comments/${cid}`, { method: 'PUT', body: JSON.stringify({ body: body.trim() }) })
      setComments((prev) => prev.map((x) => (x.id === cid ? c : x)))
      setEditing(null)
      setPopover(null)
      setPopEdit(null)
    } catch (e: any) {
      setActionErr(e.message)
    }
  }

  // Free-standing note from the comments pane input (no quoted text).
  const addNote = async () => {
    if (!noteInput.trim()) return
    try {
      await api(`/meetings/${id}/comments`, {
        method: 'POST',
        body: JSON.stringify({ target: 'general', quote: '', body: noteInput.trim() }),
      })
      setNoteInput('')
      setComments(await api<Comment[]>(`/meetings/${id}/comments`))
    } catch (e: any) {
      setActionErr(e.message)
    }
  }

  // Turn rewrite comments (term corrections) into structured glossary
  // entries: one line per correct term, all its observed mis-transcriptions
  // merged into that line — `词(常被误转录为:错1、错2)`.
  const parseGlossLine = (line: string): { term: string; wrongs: string[] } | null => {
    const i = line.lastIndexOf('(常被误转录为:')
    if (i < 0 || !line.endsWith(')')) return null
    const term = line.slice(0, i).trim()
    const wrongs = line
      .slice(i + '(常被误转录为:'.length, -1)
      .split('、')
      .map((w) => w.trim())
      .filter(Boolean)
    return term ? { term, wrongs } : null
  }

  const glossLine = (term: string, wrongs: string[]) =>
    wrongs.length > 0 ? `${term}(常被误转录为:${wrongs.join('、')})` : term

  const openGlossary = () => {
    // Merge this meeting's rewrites by correct term before showing.
    const byTerm = new Map<string, Set<string>>()
    for (const c of comments) {
      if (c.kind !== 'rewrite' || !c.quote || c.target === 'general') continue
      const term = c.body.trim()
      const wrong = c.quote.length > 40 ? c.quote.slice(0, 40) + '…' : c.quote.trim()
      if (!term || term === wrong) continue
      if (!byTerm.has(term)) byTerm.set(term, new Set())
      byTerm.get(term)!.add(wrong)
    }
    setGlossText([...byTerm].map(([t, ws]) => glossLine(t, [...ws])).join('\n'))
    setGlossDone('')
    setGlossOpen(true)
  }

  const saveGlossary = async () => {
    try {
      const s = await api<{ context?: { background: string; glossary: string } }>('/settings')
      const existingLines = (s.context?.glossary ?? '').split('\n').map((l) => l.trim()).filter(Boolean)
      // Index existing structured entries; free-text lines stay untouched.
      const termAt = new Map<string, number>()
      const wrongsAt = new Map<number, Set<string>>()
      existingLines.forEach((l, i) => {
        const p = parseGlossLine(l)
        if (p) {
          termAt.set(p.term, i)
          wrongsAt.set(i, new Set(p.wrongs))
        }
      })
      let added = 0
      let mergedInto = 0
      for (const raw of glossText.split('\n')) {
        const line = raw.trim()
        if (!line) continue
        const p = parseGlossLine(line) ?? { term: line, wrongs: [] }
        const at = termAt.get(p.term)
        if (at !== undefined) {
          const set = wrongsAt.get(at)!
          const before = set.size
          p.wrongs.forEach((w) => w !== p.term && set.add(w))
          if (set.size > before) {
            existingLines[at] = glossLine(p.term, [...set])
            mergedInto++
          }
        } else {
          existingLines.push(glossLine(p.term, p.wrongs))
          termAt.set(p.term, existingLines.length - 1)
          wrongsAt.set(existingLines.length - 1, new Set(p.wrongs))
          added++
        }
      }
      if (added === 0 && mergedInto === 0) {
        setGlossDone(ui("没有新内容(词条与误识别形式都已在词表中)"))
        return
      }
      await api('/settings/context', {
        method: 'PUT',
        body: JSON.stringify({ background: s.context?.background ?? '', glossary: existingLines.join('\n') }),
      })
      setGlossDone(ui("已写入：新增 {0} 个词条，合并 {1} 个词条的误识别形式（可在 设置 → 名词表 查看）", added, mergedInto))
    } catch (e: any) {
      setGlossDone(ui("写入失败：") + e.message)
    }
  }

  // Click a comment card -> scroll its target into view (centered) and
  // flash a one-off highlight.
  const locateComment = (c: Comment) => {
    setRevisionsOpen(false)
    if (c.target !== 'general') setMobilePane(c.target)
    if (c.target === 'summary') {
      const el = articleRef.current?.querySelector(`u[data-cid="${c.id}"]`) as HTMLElement | null
      if (!el) return
      requestAnimationFrame(() => el.scrollIntoView({ block: 'center', behavior: 'smooth' }))
      el.classList.add('bg-amber-200', 'transition-colors', 'duration-700')
      setTimeout(() => el.classList.remove('bg-amber-200'), 1600)
    } else if (c.target === 'transcript' && c.quote) {
      let seg: Segment | undefined
      if (c.anchor.startsWith('seg:')) {
        const segId = parseInt(c.anchor.slice(4))
        seg = segments.find((s) => s.id === segId)
      }
      seg ??= segments.find((s) => s.text.includes(c.quote) || (c.quote.length > 8 && c.quote.includes(s.text)))
      if (!seg) return
      const target = document.getElementById(`seg-${seg.id}`)
      requestAnimationFrame(() => target?.scrollIntoView({ block: 'center', behavior: 'smooth' }))
      setFlashSegId(seg.id)
      setTimeout(() => setFlashSegId(null), 1600)
    }
  }

  // Copies carry the rewrites: what you see (corrected) is what you paste.
  const segmentHits = (s: Segment) => comments.filter(c => {
    if (c.target !== 'transcript' || !c.quote) return false
    if (c.anchor.startsWith('seg:')) return Number(c.anchor.split(':')[1]) === s.id
    return s.text.includes(c.quote) || (c.quote.length > 8 && c.quote.includes(s.text))
  })

  const appliedSegText = (s: Segment): string =>
    segmentPieces(s.text, segmentHits(s).filter(c => c.kind !== 'comment'))
      .map(p => typeof p === 'string' ? p : p.kind === 'delete' ? '' : p.body).join('').trim()

  const appliedSummary = (): { text: string; unapplied: Comment[] } => {
    const { text, unapplied } = applySummaryRevisions(summary?.content ?? '', summaryMarks)
    return { text: normalizeBold(text), unapplied }
  }

  // Revisions that could not be placed would otherwise vanish without a trace:
  // the file just comes out missing an edit the page shows as made.
  const reportUnapplied = (unapplied: Comment[]) => {
    if (unapplied.length === 0) {
      setActionErr('')
      return
    }
    setActionErr(
      ui("有 {0} 条修订相互重叠或无法定位，已停止复制和下载。请先处理这些修订后重试:", unapplied.length) +
        unapplied.map((c) => `「${c.quote.replace(/\s+/g, ' ').slice(0, 20)}」`).join('、'),
    )
  }

  // Download the summary as a Markdown file (rewrites applied, same as copy).
  const downloadSummary = async () => {
    const { text, unapplied } = appliedSummary()
    reportUnapplied(unapplied)
    if (unapplied.length > 0) return
    const notifyDownloaded = (filename: string, inDownloadsFolder: boolean) => {
      setDownloadedNotice(
        inDownloadsFolder
          ? ui("已下载到「下载」文件夹：{0}", filename)
          : ui("已开始下载：{0}", filename),
      )
      if (downloadTimerRef.current) window.clearTimeout(downloadTimerRef.current)
      downloadTimerRef.current = window.setTimeout(() => setDownloadedNotice(''), 3000)
    }
    if (desktopBridge) {
      try {
        const saved = await desktopBridge.postMessage({ action: 'downloadSummary', title: meeting?.title ?? ui("会议纪要"), text })
        const filename = typeof saved === 'string' && saved.trim()
          ? saved.trim()
          : `${(meeting?.title ?? ui("会议纪要")).replace(/[\\/:*?"<>|]/g, '_')}.md`
        notifyDownloaded(filename, true)
      } catch (err) { setActionErr(err instanceof Error ? err.message : String(err)) }
      return
    }
    const filename = `${(meeting?.title ?? ui("会议纪要")).replace(/[\\/:*?"<>|]/g, '_')}.md`
    const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    a.click()
    URL.revokeObjectURL(url)
    notifyDownloaded(filename, false)
  }

  const copy = (kind: 'transcript' | 'summary') => {
    let text: string
    if (kind === 'transcript') {
      text = segments.map((s) => `[${fmtTs(s.startMs)}] ${s.speaker ? s.speaker + ': ' : ''}${appliedSegText(s)}`).join('\n')
    } else {
      const applied = appliedSummary()
      reportUnapplied(applied.unapplied)
      if (applied.unapplied.length > 0) return
      text = applied.text
    }
    navigator.clipboard.writeText(text)
    setCopied(kind)
    setTimeout(() => setCopied(null), 1500)
  }

  // Underline the parts of a segment's text covered by transcript comments.
  // Anchored comments only light up their own segment; legacy un-anchored
  // ones fall back to text matching.
  const renderSegText = (s: Segment) => {
    const hits = segmentHits(s)
    if (hits.length === 0) return s.text

    const openPop = (c: Comment) => (e: React.MouseEvent) => {
      e.stopPropagation()
      setPopEdit(null)
      setPopover({ x: e.clientX, y: e.clientY, comment: c })
    }

    // Multi-segment selection: the whole line sits inside one longer quote;
    // underline it as-is (in-place substitution only works 1:1).
    if (hits.length === 1 && s.text.indexOf(hits[0].quote) < 0) {
      const c = hits[0]
      return (
        <u className={markClass(c.kind)} title={markTitle(c.kind)} onClick={openPop(c)}>
          {s.text}
        </u>
      )
    }

    const pieces = segmentPieces(s.text, hits)
    return (
      <>
        {pieces.map((p, i) =>
          typeof p === 'string' ? (
            <span key={i}>{p}</span>
          ) : (
            <u key={i} data-original={p.quote} className={markClass(p.kind)} title={markTitle(p.kind)} onClick={openPop(p)}>
              {p.kind === 'rewrite' ? p.body : p.quote}
            </u>
          ),
        )}
      </>
    )
  }

  const onSummaryClick = (e: React.MouseEvent) => {
    const mark = (e.target as HTMLElement).closest('[data-cid]') as HTMLElement | null
    if (!mark) return
    const c = comments.find((x) => x.id === mark.dataset.cid)
    if (c) {
      setPopEdit(null)
      setPopover({ x: e.clientX, y: e.clientY, comment: c })
    }
  }

  const transcribing = job && job.status === 'running' && job.type !== 'summarize'
  // A finished-but-failed transcribe job: the spinner simply disappears,
  // so without this the click looks like it did nothing. worker.go stores
  // the reason on the job and emits it with the final job-progress.
  const failedJob = job && job.status === 'failed' && job.type !== 'summarize' ? job : null
  // Cancel shares the failed status (ErrCancelled); it is a user action, not a fault.
  const transcribeCancelled = failedJob?.error === ui("已取消")
  const generating = summary?.status === 'generating'
  // While recording finalizes or transcription runs, the transcript is
  // still growing — generating now would miss the ending.
  const interrupted = meeting?.liveState === 'interrupted' && !liveHere
  const transcriptSettling = (meeting?.status === 'recording' && !interrupted) || meeting?.status === 'processing' || !!transcribing

  // Live elapsed / ETA readout while transcription or summarization runs.
  useEffect(() => {
    if (!transcribing && !generating) return
    const t = setInterval(() => setNowTs(Date.now()), 1000)
    return () => clearInterval(t)
  }, [transcribing, generating])

  const jobTiming = (() => {
    if (!transcribing || !job?.startedAt) return null
    const elapsed = Math.max(0, nowTs - new Date(job.startedAt).getTime())
    let text = ui("已用 {0}", fmtTs(elapsed))
    // Chunk progress runs 10→95; extrapolate the remainder from the pace.
    const p = job.progress
    if (p > 12 && p < 95) {
      const workDone = (p - 10) / 85
      const remaining = (elapsed * (1 - workDone)) / workDone
      text += ui(" · 预计还需 {0}", fmtTs(remaining))
    }
    return text
  })()

  // Summary generation elapsed (StartSummary stamps updatedAt; the LLM
  // gives no progress signal, so no ETA).
  const genTiming =
    generating && summary?.updatedAt ? ui("已用 {0}", fmtTs(Math.max(0, nowTs - new Date(summary.updatedAt).getTime()))) : null
  const tplName = templates.find((t) => t.id === (summary?.template ?? selectedTpl))?.name

  if (!meeting) return <div className="flex h-full items-center justify-center text-sm text-muted">{ui("加载中…")}</div>

  // Group within each section so a pending change never disappears into history.
  const renderRevisions = (rows: Comment[]) => {
    const revisionGroups = new Map<string, Comment[]>()
    for (const comment of rows) {
      if (comment.kind !== 'rewrite' || !comment.revisionGroupId) continue
      const members = revisionGroups.get(comment.revisionGroupId)
      if (members) members.push(comment)
      else revisionGroups.set(comment.revisionGroupId, [comment])
    }

    for (const [key, members] of revisionGroups) {
      if (members.length === 1) revisionGroups.delete(key)
    }

    return rows.map((c) => {
      const extras = extraMatches.filter(m => m.id === c.id).length
      const members = c.revisionGroupId ? revisionGroups.get(c.revisionGroupId) : undefined
      const groupKey = (c.applied ? 'history:' : 'pending:') + c.revisionGroupId
      const isGroupLeader = !!members && members[0].id === c.id
      const expanded = !!members && expandedRevisionGroups.has(groupKey)
      if (members && !isGroupLeader && !expanded) return null
      return (
        <div key={c.id}>
          {members && isGroupLeader && (
            <button
              onClick={() => setExpandedRevisionGroups((prev) => {
                const next = new Set(prev)
                expanded ? next.delete(groupKey) : next.add(groupKey)
                return next
              })}
              aria-expanded={expanded}
              disabled={expanded && members.some(m => m.id === editing?.id)}
              className={`relative mb-2 w-full text-left text-xs ${expanded ? '' : 'h-[76px]'}`}
            >
              {!expanded && members.length > 2 && <span aria-hidden className="absolute inset-x-2 bottom-0 h-[62px] rounded-md border border-warn-border/60 bg-warn-soft/70" />}
              {!expanded && members.length > 1 && <span aria-hidden className="absolute inset-x-1 bottom-1 h-[66px] rounded-md border border-warn-border bg-warn-soft/90" />}
              <span className={`relative flex w-full items-center gap-2 rounded-md border border-warn-border bg-surface px-2.5 text-warn shadow-control transition-transform hover:-translate-y-0.5 ${expanded ? 'py-2' : 'min-h-[66px] py-2'}`}>
                <ChevronDown size={14} className={`shrink-0 transition-transform ${expanded ? '' : '-rotate-90'}`} />
                <span className="shrink-0 font-medium">{ui("改写")}</span>
                <span className="ml-auto rounded-full bg-warn-soft px-1.5 py-0.5 font-medium text-warn">×{members.length}</span>
                {!expanded && <span className="absolute bottom-2 left-8 right-12 truncate text-[11px] text-warn">{members[0].quote} → {members[0].body}</span>}
                {expanded && <span className="min-w-0 flex-1 truncate text-warn">{ui("展开")} {members.length} {ui("条修订")}</span>}
              </span>
            </button>
          )}
          {(!members || expanded) && <div
            onClick={() => { if (c.quote && (!c.applied || c.target === 'transcript')) locateComment(c) }}
            className={`group mb-2 rounded-md border border-rule-soft bg-surface-raised/85 px-3 py-2.5 break-words ${c.quote && (!c.applied || c.target === 'transcript') ? 'cursor-pointer hover:border-accent-border' : ''}`}
            title={c.quote && (!c.applied || c.target === 'transcript') ? ui("点击定位到对应的内容") : undefined}
          >
            <div className="mb-1 flex items-center gap-1.5 whitespace-nowrap [&>span:not(.truncate)]:shrink-0">
              <span
                className={`rounded px-1 py-0.5 text-[10px] ${c.kind === 'rewrite' ? 'bg-warn-soft text-warn' : c.kind === 'comment' ? 'bg-accent-soft text-accent' : c.kind === 'delete' ? 'bg-danger-soft text-danger' : 'bg-paper text-ink-2'}`}
              >
                {c.kind === 'rewrite' ? ui("改写") : c.kind === 'comment' ? ui("评论") : c.kind === 'delete' ? ui("删除") : ui("备注")}
              </span>
              {c.quote && (
                <span className="rounded bg-paper px-1.5 py-0.5 text-[10px] text-muted">{c.target === 'summary' ? ui("纪要") : ui("转录")}</span>
              )}
              <span className="max-w-12 truncate text-[10px] font-medium text-ink-2">{c.author || ui("参会者")}</span>
              <span className="min-w-0 truncate text-[10px] text-muted" title={new Date(c.createdAt).toLocaleString(locale())}>{new Date(c.createdAt).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit', hour12: false })}</span>
              <span className="ml-auto flex gap-0.5 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
                {(!c.applied || c.kind === 'note' || c.kind === 'comment') && <button disabled={applying || undoing}
                  onClick={(e) => {
                    e.stopPropagation()
                    setEditing({ id: c.id, body: c.body })
                  }}
                  className="rounded p-0.5 text-muted hover:bg-paper hover:text-ink"
                >
                  <Pencil size={12} />
                </button>}
                <button disabled={applying || undoing} title={c.applied ? ui("移除记录，已应用的纪要内容不变") : ui("删除")}
                  onClick={(e) => {
                    e.stopPropagation()
                    deleteComment(c)
                  }}
                  className="rounded p-0.5 text-muted hover:bg-danger-soft hover:text-danger"
                >
                  <Trash2 size={12} />
                </button>
              </span>
            </div>
            {c.quote && (
              <div className="mb-1 border-l-2 border-warn-border pl-2 text-[11px] leading-snug text-muted">
                {c.quote.length > 60 ? c.quote.slice(0, 60) + '…' : c.quote}
              </div>
            )}
            {extras > 0 && (
              <label onClick={e => e.stopPropagation()} className="my-1.5 flex cursor-pointer items-center gap-1.5 text-[11px] text-ink-2">
                <input type="checkbox" className="accent-accent" checked={matchOptions[c.id] ?? c.kind === 'rewrite'} disabled={applying || undoing}
                  onChange={event => setMatchOptions({ ...matchOptions, [c.id]: event.target.checked })} />
                {c.kind === 'delete' ? ui("同时删除纪要中 {0} 处相同内容", extras) : ui("同时改写纪要中另 {0} 处", extras)}
              </label>
            )}
            {editing?.id === c.id ? (
              <div onClick={(e) => e.stopPropagation()}>
                <textarea
                  autoFocus
                  value={editing.body}
                  onChange={(e) => setEditing({ id: c.id, body: e.target.value })}
                  rows={2}
                  className="mr-field resize-none px-2 py-1 text-xs"
                />
                <div className="mt-1 flex justify-end gap-1">
                  <button onClick={() => setEditing(null)} className="rounded-full px-2.5 py-0.5 text-[11px] text-ink-2 hover:bg-paper">
                    {ui("取消")} </button>
                  <button onClick={() => updateComment(c.id, editing.body)} className="rounded-full bg-obsidian px-2.5 py-0.5 text-[11px] text-obsidian-ink hover:opacity-90">
                    {ui("保存")} </button>
                </div>
              </div>
            ) : (
              <div className="text-xs leading-relaxed text-ink">{c.body}</div>
            )}
          </div>}
        </div>
      )
    })
  }

  return (
    <div className="flex h-full flex-col gap-3 px-3 pb-5 pt-1 md:px-5">
      {/* Ciel 会议仪表头（白瓷浮条） */}
      <div className="mr-porcelain-pane mr-page-in flex shrink-0 items-center gap-1 px-2 py-2.5 sm:gap-2.5 sm:px-4">
        <button
          type="button"
          onClick={() => navigate('/history')}
          title={ui("返回历史纪要")}
          aria-label={ui("返回历史纪要")}
          className="mr-icon-btn h-8 w-8 shrink-0"
        >
          <ArrowLeft size={14} strokeWidth={1.8} className="mr-arrow-left-nudge" />
        </button>
        <span
          className="inline-flex shrink-0 items-center gap-1 rounded-full border border-rule-soft bg-paper px-2.5 py-0.5 text-[11px] font-medium text-ink-2"
          title={meeting.source === 'live' ? ui("来源：实时录音") : ui("来源：导入音频")}
        >
          {meeting.source === 'live' ? <Mic size={11} className="text-danger" /> : <Upload size={11} className="text-accent" />}
          {meeting.source === 'live' ? ui("实时") : ui("导入")}
        </span>
        {editingTitle ? (
          <input
            autoFocus
            value={titleDraft}
            onChange={(e) => setTitleDraft(e.target.value)}
            onBlur={saveTitle}
            onKeyDown={(e) => {
              if (e.key === 'Enter') saveTitle()
              if (e.key === 'Escape') {
                titleAbort.current = true
                setEditingTitle(false)
              }
            }}
            className="mr-field min-w-0 flex-1 py-1 text-base font-semibold"
          />
        ) : (
          <h1 className="flex min-w-0 flex-1 items-center gap-2 font-display text-[17px] font-semibold tracking-[-0.02em] text-ink">
            <span className="truncate">{meeting.title}</span>
            <button
              type="button"
              onClick={startEditTitle}
              title={ui("修改标题")}
              aria-label={ui("修改标题")}
              className="mr-pane-btn h-7 w-7 shrink-0 p-0"
            >
              <Pencil size={12} />
            </button>
          </h1>
        )}
        <MeetingContextButton
          meeting={meeting}
          onSaved={(context) => {
            setMeeting((m) => m && { ...m, context })
            refetchMeetings()
          }}
        />
        <button
          type="button"
          onClick={autoName}
          disabled={naming || segments.length === 0}
          title={ui("AI 根据会议内容重新命名")}
          aria-label={ui("AI 重新命名")}
          className="mr-pane-btn h-7 w-7 shrink-0 p-0"
        >
          {naming ? <Loader2 size={14} className="animate-spin text-accent" /> : <Wand2 size={14} />}
        </button>
        <button
          type="button"
          onClick={openTitleDebug}
          title={ui("查看 AI 命名提示词与历史")}
          aria-label={ui("命名调试记录")}
          className="mr-pane-btn h-7 w-7 shrink-0 p-0"
        >
          <Bug size={13} />
        </button>
        <button type="button" ref={paneButtonRef} aria-expanded={revisionsOpen} aria-controls="meeting-revisions"
          onClick={() => setRevisionsOpen(!revisionsOpen)}
          className="mr-btn-secondary h-8 shrink-0 gap-1.5 px-2.5 text-xs min-[1120px]:hidden">
          <MessagesSquare size={14} className="text-accent" />
          {ui("修订")}{pending.length > 0 && <span className="mr-tabular text-accent">{pending.length}</span>}
        </button>
        <div className="hidden shrink-0 items-baseline gap-2.5 border-l border-rule-soft pl-4 md:flex">
          {meeting.durationSeconds ? (
            <span className="mr-display-num text-[20px] leading-none text-ink">
              {Math.max(1, Math.round(meeting.durationSeconds / 60))}m
            </span>
          ) : null}
          <span className="mr-tabular text-xs text-muted">
            {new Date(meeting.createdAt).toLocaleString(locale(), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
          </span>
        </div>
      </div>

      {actionErr && <div className="rounded-md border border-danger-border bg-danger-soft px-4 py-2 text-sm text-danger">{actionErr}</div>}

      {interrupted && (
        <div className="flex items-center gap-3 rounded-md border border-warn-border bg-warn-soft px-4 py-2.5 text-sm text-warn">
          <AlertCircle size={16} className="shrink-0" />
          <span className="min-w-0 flex-1 text-ink">
            {ui("录制未正常结束。可以先查看已有转录并生成纪要，结尾可能不完整。选择「标记录制结束」可恢复已录音频并尝试补转尾段。")} </span>
          <button
            type="button"
            onClick={stopStranded}
            disabled={stopping}
            className="mr-btn-primary h-8 px-3 text-xs"
          >
            {stopping ? <Loader2 size={13} className="animate-spin" /> : ui("标记录制结束")}
          </button>
        </div>
      )}

      <div className="flex gap-2 md:hidden">
        {(['transcript', 'summary'] as const).map(p => (
          <button key={p} type="button" aria-pressed={mobilePane === p} onClick={() => setMobilePane(p)}
            className={`flex-1 rounded-full py-1.5 text-sm ${mobilePane === p ? 'bg-accent-soft text-accent' : 'bg-surface text-muted'}`}>
            {p === 'transcript' ? ui("转录") : ui("纪要")}
          </button>
        ))}
      </div>
      <div className="relative flex min-h-0 flex-1 gap-3.5 overflow-hidden">
        {/* LEFT: transcript porcelain card */}
        <div className={`mr-porcelain-pane mr-page-in w-full min-w-0 shrink-0 flex-col overflow-hidden md:flex md:w-[33%] ${mobilePane === 'transcript' ? 'flex' : 'hidden'}`}>
          <div className="flex items-center gap-2 border-b border-rule-soft px-4 py-3">
            <span className="font-display text-[14px] font-semibold tracking-[-0.01em] text-ink">{ui("转录")}</span>
            {transcribing && (
              <span className="mr-tabular inline-flex items-center gap-1 rounded-full bg-warn-soft px-2 py-0.5 text-xs text-warn">
                <Loader2 size={11} className="animate-spin" /> {job?.progress ?? 0}%
                {jobTiming && <span className="opacity-75">{jobTiming}</span>}
              </span>
            )}
            {failedJob && (
              <span className={`inline-flex items-center gap-1 text-xs ${transcribeCancelled ? 'text-muted' : 'text-danger'}`}>
                {transcribeCancelled ? <Square size={11} /> : <AlertCircle size={12} />}
                {transcribeCancelled ? ui("已取消") : ui("转录失败")}
              </span>
            )}
            <span className="ml-auto flex items-center gap-0.5">
              <button type="button" onClick={openTranscribeDebug} title={ui("查看转录请求记录")} className="mr-pane-btn h-7 w-7 p-0">
                <Bug size={13} />
              </button>
              <button type="button" onClick={() => copy('transcript')} title={ui("复制转录")} className="mr-pane-btn h-7 w-7 p-0">
                {copied === 'transcript' ? <Check size={14} className="text-success" /> : <Copy size={13} />}
              </button>
              {transcribing ? (
                <button
                  type="button"
                  onClick={cancelTranscribe}
                  disabled={cancelling}
                  title={ui("中止转录")}
                  className="mr-pane-btn h-7 w-7 p-0 text-danger hover:bg-danger-soft hover:text-danger"
                >
                  {cancelling ? <Loader2 size={13} className="animate-spin" /> : <Square size={13} />}
                </button>
              ) : (
                <button type="button" onClick={retranscribe} title={ui("重新转录")} className="mr-pane-btn h-7 w-7 p-0">
                  <RefreshCw size={13} />
                </button>
              )}
            </span>
          </div>

          {failedJob && !transcribeCancelled && (
            <div className="border-b border-danger-border bg-danger-soft px-3.5 py-2 text-xs text-danger">
              <p className="mb-1 font-medium">{ui("转录失败，原有转录内容保持不变")}</p>
              <p className="break-words">{failedJob.error || ui("未知错误")}</p>
            </div>
          )}

          {speakers.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 border-b border-rule-soft bg-paper/55 px-3.5 py-2">
              <span className="text-xs text-muted" title={ui("选中的人的声纹会随转录请求携带（本地最多 16 人）")}>
                {ui("参会人")} </span>
              <ParticipantPicker
                speakers={speakers}
                selected={meeting.participants ?? []}
                onToggle={toggleParticipant}
                compact
              />
            </div>
          )}

          <div
            className="custom-scrollbar min-h-0 flex-1 overflow-y-auto px-3 py-2.5"
            onMouseUp={onSelect('transcript')}
            onWheel={noteUserScroll}
            onTouchMove={noteUserScroll}
            onMouseDown={noteUserScroll}
          >
            {segments.length === 0 && (
              <div className="mt-10 text-center text-sm text-muted">{transcribing ? ui("转录进行中…") : ui("暂无转录内容")}</div>
            )}
            {segments.map((s) => (
              <div
                key={s.id}
                id={`seg-${s.id}`}
                className={`mb-1 flex gap-2 rounded-sm px-2 py-1 transition-colors ${
                  flashSegId === s.id
                    ? 'bg-warn-soft transition-colors duration-200'
                    : activeSegId === s.id
                      ? 'bg-accent-soft ring-1 ring-inset ring-accent-border transition-colors duration-200'
                      : 'transition-colors duration-150 hover:bg-paper/70'
                }`}
              >
                <button
                  type="button"
                  onClick={() => seekTo(s.startMs)}
                  disabled={!meeting.hasAudio && meeting.status !== 'recording'}
                  title={ui("播放这句的原始录音")}
                  className={`mr-tabular min-w-[44px] pt-0.5 text-left text-xs transition-colors duration-150 enabled:hover:text-accent ${
                    activeSegId === s.id ? 'font-semibold text-accent' : 'text-muted'
                  }`}
                >
                  {fmtTs(s.startMs)}
                </button>
                {s.speaker && (
                  <button
                    type="button"
                    onClick={() => setLabeling(s)}
                    title={ui("标注说话人并登记声纹")}
                    className="w-[52px] shrink-0 break-all pt-0.5 text-left text-xs font-semibold leading-tight hover:underline"
                    style={{ color: speakerColor(s.speaker) }}
                  >
                    {s.speaker}
                  </button>
                )}
                <span data-segment-text className="min-w-0 break-words text-[13.5px] leading-relaxed text-ink">{renderSegText(s)}</span>
              </div>
            ))}
          </div>

          {(meeting.hasAudio || meeting.status === 'recording') && (
            <div className="flex items-center gap-1.5 border-t border-rule-soft bg-surface-raised/80 px-3.5 py-2.5">
              <audio
                ref={audioRef}
                controls
                preload="none"
                src={`/api/v1/meetings/${id}/audio?v=${meeting.durationSeconds ?? 0}`}
                onTimeUpdate={onAudioTime}
                onEnded={() => setActiveSegId(null)}
                className="h-8 min-w-0 flex-1"
              />
              {liveHere ? (
                <span className="flex shrink-0 items-center gap-1.5 pl-1">
                  <span className={`h-2.5 w-2.5 rounded-full ${rec.state === 'stopping' ? 'bg-warn' : 'pulse-dot bg-danger'}`} />
                  <span className="text-xs font-medium text-danger">
                    {rec.state === 'stopping' ? ui("保存尾段…") : rec.state === 'paused' ? ui("续录暂停") : ui("续录中")}
                  </span>
                  {rec.state !== 'stopping' && (
                    <button
                      type="button"
                      onClick={() => recorder.stop()}
                      title={ui("停止录音")}
                      aria-label={ui("停止录音")}
                      className="mr-pane-btn h-7 w-7 p-0 text-danger hover:bg-danger-soft"
                    >
                      <Square size={13} />
                    </button>
                  )}
                </span>
              ) : (
                meeting.status !== 'recording' &&
                meeting.status !== 'processing' && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        const t = audioRef.current?.currentTime ?? 0
                        if (t >= 1) setTrimAt(t)
                        else setActionErr(ui("请先把播放器定位到要保留的结束位置（至少 1 秒）"))
                      }}
                      title={ui("在当前播放位置截断后续音频与转录")}
                      className="mr-pane-btn h-7 w-7 shrink-0 p-0 hover:bg-danger-soft hover:text-danger"
                    >
                      <Scissors size={13} />
                    </button>
                    {meeting.source === 'live' && (
                      <button
                        type="button"
                        onClick={resumeRecording}
                        disabled={resuming}
                        title={ui("在录音末尾继续追加录制")}
                        className="mr-btn-secondary h-7 shrink-0 gap-1 px-2.5 text-xs hover:border-danger-border hover:bg-danger-soft hover:text-danger"
                      >
                        {resuming ? <Loader2 size={12} className="animate-spin" /> : <Mic size={12} />}
                        {ui("续录")} </button>
                    )}
                  </>
                )
              )}
            </div>
          )}
        </div>

        {revisionsOpen && (
          <button type="button" aria-label={ui("关闭修订面板")} onClick={() => setRevisionsOpen(false)}
            className="absolute inset-0 z-10 rounded-lg bg-[var(--color-backdrop)] opacity-50 min-[1120px]:hidden" tabIndex={-1} />
        )}
        <aside id="meeting-revisions" aria-label={ui("修订")} className={`mr-porcelain-pane mr-page-in order-last shrink-0 flex-col overflow-hidden
            min-[1120px]:flex min-[1120px]:w-[268px] xl:w-[292px]
            ${revisionsOpen ? 'flex max-[1120px]:absolute max-[1120px]:inset-y-0 max-[1120px]:right-0 max-[1120px]:z-20 max-[1120px]:w-[min(352px,100%)] max-[1120px]:shadow-float' : 'hidden'}`}>
            <div className="flex shrink-0 items-center gap-1.5 border-b border-rule-soft px-4 py-3">
              <MessagesSquare size={14} className="shrink-0 text-accent" />
              <span className="text-sm font-semibold text-ink">{ui("修订")}</span>
              {pending.length > 0 && <span className="mr-tabular text-xs text-muted">({pending.length})</span>}
              <span className="ml-auto" />
              <button type="button" onClick={() => setRevisionDebugOpen(true)} title={ui("修订调试记录")} aria-label={ui("修订调试记录")}
                className="mr-pane-btn h-7 w-7 p-0">
                <Bug size={14} />
              </button>
              <button
                type="button"
                onClick={openGlossary}
                disabled={!comments.some((c) => c.kind === 'rewrite' && c.quote && c.target !== 'general')}
                title={ui("把「改写」类修订一键写入专属名词表")}
                className="mr-pane-btn h-7 w-7 p-0"
              >
                <BookPlus size={14} />
              </button>
              <button
                type="button"
                onClick={undoRevision}
                disabled={!canUndoRevision || applying || undoing || !!editing || transcriptSettling}
                title={ui("撤销上一次应用的修订")}
                aria-label={ui("撤销上一次应用的修订")}
                aria-busy={undoing}
                className="mr-pane-btn h-7 w-7 p-0"
              >
                {undoing ? <Loader2 size={14} className="animate-spin" /> : <Undo2 size={14} />}
              </button>
              <button type="button" title={ui("应用修订")} aria-label={ui("应用修订")} aria-busy={applying}
                onClick={applyRevisions}
                disabled={!pending.length || summary?.status !== 'completed' || !summary.content || applying || undoing || !!editing || transcriptSettling}
                className="mr-pane-btn h-7 w-7 p-0 enabled:bg-accent-soft enabled:text-accent enabled:hover:bg-accent-soft-hover">
                {applying ? <Loader2 size={15} className="animate-spin" /> : <CheckCheck size={16} />}
              </button>
              <button type="button" ref={closePaneRef} title={ui("关闭修订面板")} aria-label={ui("关闭修订面板")}
                className="mr-pane-btn h-7 w-7 p-0 min-[1120px]:hidden" onClick={() => { setRevisionsOpen(false); paneButtonRef.current?.focus() }}>
                <X size={15} />
              </button>
            </div>
            {(applying || undoing) && <div role="status" className="bg-accent-soft px-4 py-2 text-xs text-accent">{undoing ? ui("正在撤销上一次修订…") : ui("正在应用修订…")}</div>}
            {applyError && (
              <div role="alert" className="flex items-start gap-1 bg-danger-soft px-3 py-2 text-xs text-danger">
                <span className="min-w-0 flex-1 break-words">{applyError}</span>
                <button type="button" aria-label={ui("关闭提示")} onClick={() => setApplyError('')}><X size={14} /></button>
              </div>
            )}
            <div className="custom-scrollbar min-h-0 flex-1 overflow-y-auto p-3">
              {comments.length === 0 && (
                <div className="mt-10 px-4 text-center text-xs leading-relaxed text-muted">
                  <MessageSquarePlus size={20} strokeWidth={1.6} className="mx-auto mb-2 text-rule-strong" />
                  {ui("划选转录或纪要文本可「改写」(纠正原文)或「评论」;两者都会在生成纪要时作为上下文。")} </div>
              )}
              {renderRevisions(pending)}
              {applied.length > 0 && (
                <div className={pending.length ? 'mt-3 border-t border-rule-soft pt-2' : ''}>
                  <button type="button" aria-expanded={historyOpen} aria-controls="applied-revisions"
                    disabled={historyOpen && applied.some(c => c.id === editing?.id)}
                    onClick={() => setHistoryOpen(!historyOpen)}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-xs font-medium text-ink-2 hover:bg-paper hover:text-ink">
                    <History size={14} className="text-muted" />
                    {ui("已应用的修订")}
                    <span className="mr-tabular rounded-full bg-paper px-1.5 text-[11px] text-muted">{applied.length}</span>
                    <ChevronDown size={14} className={`ml-auto text-muted transition-transform ${historyOpen ? '' : '-rotate-90'}`} />
                  </button>
                  <div id="applied-revisions" hidden={!historyOpen} className="mt-2">
                    {historyOpen && renderRevisions(applied)}
                  </div>
                </div>
              )}
            </div>
            <div className="flex items-end gap-2 border-t border-rule-soft bg-surface-raised/60 p-3">
              <textarea
                value={noteInput}
                onChange={(e) => setNoteInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    addNote()
                  }
                }}
                placeholder={ui("直接写备注，Enter 发送…")}
                rows={1}
                className="mr-field max-h-20 min-h-[34px] flex-1 resize-none rounded-full bg-surface px-3.5 py-2 text-xs"
              />
              <button
                type="button"
                onClick={addNote}
                disabled={!noteInput.trim()}
                title={ui("添加备注")}
                aria-label={ui("添加备注")}
                className="flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-full bg-obsidian text-obsidian-ink shadow-obsidian transition-colors hover:opacity-90 disabled:opacity-35"
              >
                <Send size={13} />
              </button>
            </div>
        </aside>

        {/* MIDDLE: summary porcelain card */}
        <div className={`mr-porcelain-pane mr-page-in mr-stagger-1 min-w-0 flex-1 flex-col overflow-hidden md:flex ${mobilePane === 'summary' ? 'flex' : 'hidden'}`}>
          <div className="flex flex-wrap items-center gap-2 border-b border-rule-soft px-3 py-2.5 lg:px-5">
            <div ref={tplRef} className="relative">
              <button
                type="button"
                onClick={() => setTplOpen(!tplOpen)}
                className="mr-btn-secondary h-8 gap-1.5 px-3 text-xs"
              >
                <FileText size={13} className="text-accent" />
                <span>{ui(templates.find((t) => t.id === selectedTpl)?.name ?? "模板")}</span>
                <ChevronDown size={13} className="text-muted" />
              </button>
              {tplOpen && (
                <div className="absolute left-0 top-full z-[100] mt-1.5 w-64 overflow-hidden rounded-md bg-surface py-1 shadow-float">
                  {templates.map((t) => (
                    <button
                      type="button"
                      key={t.id}
                      title={t.builtin ? ui(t.description) : t.description}
                      onClick={() => {
                        setSelectedTpl(t.id)
                        setTplOpen(false)
                      }}
                      className="flex w-full items-center justify-between px-3 py-2 text-left text-xs hover:bg-accent-soft"
                    >
                      <span>
                        <span className="block font-medium text-ink">{t.builtin ? ui(t.name) : t.name}</span>
                        <span className="block text-[11px] text-muted">{t.builtin ? ui(t.description) : t.description}</span>
                      </span>
                      {selectedTpl === t.id && <Check size={13} className="shrink-0 text-accent" />}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={() => {
                setPromptDraft(customPrompt)
                setPromptOpen(true)
              }}
              title={customPrompt ? ui("编辑当前会议的补充提示词") : ui("添加当前会议的补充提示词")}
              className={`mr-pane-btn h-8 w-8 p-0 ${customPrompt ? 'border-accent-border bg-accent-soft text-accent' : ''}`}
            >
              <Pencil size={14} />
            </button>

            <span className="ml-auto flex items-center gap-1.5">
              <button type="button" onClick={openSummaryDebug} title={ui("查看生成提示词与耗时")} className="mr-pane-btn h-8 w-8 p-0">
                <Bug size={13} />
              </button>
              {generating ? (
                <>
                  <span className="mr-tabular flex items-center gap-1.5 rounded-full bg-accent-soft px-3 py-1 text-xs font-medium text-accent">
                    <Loader2 size={12} className="animate-spin" /> {ui("生成中…")} {genTiming && <span className="opacity-75">{genTiming}</span>}
                  </span>
                  <button
                    type="button"
                    onClick={cancelSummarize}
                    disabled={sCancelling}
                    title={ui("中止生成")}
                    className="mr-pane-btn h-8 w-8 p-0 text-danger hover:bg-danger-soft"
                  >
                    {sCancelling ? <Loader2 size={13} className="animate-spin" /> : <Square size={13} />}
                  </button>
                </>
              ) : summary?.status === 'completed' ? (
                <>
                  <button type="button" onClick={() => copy('summary')} title={ui("复制纪要")} className="mr-pane-btn h-8 w-8 p-0">
                    {copied === 'summary' ? <Check size={14} className="text-success" /> : <Copy size={14} />}
                  </button>
                  <button type="button" onClick={downloadSummary} title={ui("下载纪要（.md）")} className="mr-pane-btn h-8 w-8 p-0">
                    {downloadedNotice ? <Check size={14} className="text-success" /> : <Download size={14} />}
                  </button>
                  <button
                    type="button"
                    onClick={generate}
                    disabled={applying || undoing || segments.length === 0 || transcriptSettling}
                    title={transcriptSettling ? ui("转录尚未完成，现在生成会缺失结尾") : ui("重新生成（会带上批注与词表）")}
                    className="mr-pane-btn h-8 w-8 p-0"
                  >
                    <RefreshCw size={14} />
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={generate}
                  disabled={applying || undoing || segments.length === 0 || transcriptSettling}
                  title={transcriptSettling ? ui("转录尚未完成") : undefined}
                  className="mr-btn-primary h-8 px-3.5 text-xs"
                >
                  <Sparkles size={13} /> {transcriptSettling ? ui("待转录完成") : ui("生成总结")}
                </button>
              )}
            </span>
          </div>

          <div className="custom-scrollbar min-h-0 flex-1 overflow-y-auto" onMouseUp={onSelect('summary')}>
            {generating && !summary?.content && (
              <div className="mt-24 flex flex-col items-center gap-3 text-ink-2">
                <Loader2 size={26} className="animate-spin text-accent" />
                <p className="text-sm">
                  {ui("正在生成会议纪要")}{tplName ? `（${tplName}）` : ''}…
                  {genTiming && <span className="mr-tabular ml-1.5 text-muted">{genTiming}</span>}
                </p>
              </div>
            )}
            {!generating && summary?.status === 'failed' && (
              <div className="mx-auto mt-6 max-w-lg rounded-md border border-danger-border bg-danger-soft px-4 py-3 text-sm text-danger">
                {ui("总结生成失败：")}{summary.error}
                {summary.content ? ui("（下方保留了上一次生成结果）") : ''}
              </div>
            )}
            {!generating && !summary && (
              <div className="mt-28 text-center text-muted">
                <Sparkles size={28} className="mx-auto mb-3 text-accent/55" />
                <p className="font-medium text-ink-2">{ui("还没有会议纪要")}</p>
                <p className="mt-1 text-sm">{ui("选择模板后点击「生成总结」")}</p>
              </div>
            )}
            <div
              ref={articleRef}
              onClick={onSummaryClick}
              className={`mr-prose prose prose-sm px-8 py-8 prose-table:text-xs ${summary?.content ? '' : 'hidden'}`}
            />
          </div>
        </div>
      </div>

      {downloadedNotice && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-6 left-1/2 z-50 flex max-w-[min(90vw,460px)] -translate-x-1/2 items-center gap-2 rounded-full border border-success-border bg-surface px-4 py-2 text-xs font-medium text-ink shadow-float"
        >
          <Check size={14} className="shrink-0 text-success" />
          <span className="truncate">{downloadedNotice}</span>
        </div>
      )}

      {/* Floating actions at the text selection: rewrite or comment */}
      {sel && !applying && !undoing && (
        <div
          onMouseDown={() => window.getSelection()?.removeAllRanges()}
          style={{ left: sel.x, top: sel.y - 6 }}
          className="fixed z-40 flex -translate-x-1/2 -translate-y-full overflow-hidden rounded-full bg-obsidian px-1 text-xs text-obsidian-ink shadow-float"
        >
          <button
            onMouseDown={(e) => {
              e.preventDefault()
              const range = document.createRange()
              range.selectNodeContents(articleRef.current!)
              const matches = findBatchMatches(sel.quote, sel.target, sel.anchor, segments, originalText(range.cloneContents()), [...comments, ...enabledExtras])
              setBatch(matches)
              setBatchChecked(new Set(matches.map(m => m.key)))
              setCommentDraft({ target: sel.target, kind: 'rewrite', quote: sel.quote, anchor: sel.anchor })
              setCommentBody(sel.quote)
              setSel(null)
            }}
            className="flex items-center gap-1 px-2.5 py-1.5 hover:bg-surface/15"
          >
            <Pencil size={12} /> {ui("改写")} </button>
          <span className="my-1.5 w-px bg-surface/20" />
          <button
            onMouseDown={(e) => {
              e.preventDefault()
              setBatch([])
              setCommentDraft({ target: sel.target, kind: 'comment', quote: sel.quote, anchor: sel.anchor })
              setCommentBody('')
              setSel(null)
            }}
            className="flex items-center gap-1 px-2.5 py-1.5 hover:bg-surface/15"
          >
            <MessageSquarePlus size={13} /> {ui("评论")} </button>
          <span className="my-1.5 w-px bg-surface/20" />
          <button
            onMouseDown={(e) => {
              e.preventDefault()
              const s = sel
              setSel(null)
              api(`/meetings/${id}/comments`, {
                method: 'POST',
                body: JSON.stringify({ target: s.target, kind: 'delete', quote: s.quote, anchor: s.anchor, body: ui("删除此内容") }),
              })
                .then(async () => setComments(await api<Comment[]>(`/meetings/${id}/comments`)))
                .catch((e: any) => setActionErr(e.message))
            }}
            title={ui("标记删除:页面上划掉,复制/下载与生成纪要时去掉")}
            className="flex items-center gap-1 px-2.5 py-1.5 hover:bg-surface/15"
          >
            <Strikethrough size={13} /> {ui("删除")} </button>
        </div>
      )}

      {/* Comment popover on underlined spans */}
      {popover && (
        <div
          id="comment-popover"
          style={{ left: Math.min(popover.x, window.innerWidth - 280), top: popover.y + 10 }}
          className="fixed z-40 w-64 rounded-lg bg-surface p-3.5 shadow-float"
        >
          <div className="mb-1 flex items-center gap-1.5">
            <span className="text-[11px] font-medium text-ink-2">{popover.comment.author || ui("参会者")}</span>
            <span className="text-[10px] text-muted">{new Date(popover.comment.createdAt).toLocaleString(locale())}</span>
          </div>
          {popover.comment.quote && (
            <div className={`mb-1.5 border-l-2 pl-2 text-[11px] leading-snug text-muted ${popover.comment.kind === 'comment' ? 'border-accent-border' : 'border-warn-border'}`}>
              <span className="mr-1 rounded bg-paper px-1.5 text-[10px] text-muted">{popover.comment.kind === 'comment' ? ui("引用") : ui("原文")}</span>
              {popover.comment.quote.length > 80 ? popover.comment.quote.slice(0, 80) + '…' : popover.comment.quote}
            </div>
          )}
          {popEdit != null ? (
            <>
              <textarea
                autoFocus
                value={popEdit}
                onChange={(e) => setPopEdit(e.target.value)}
                rows={3}
                className="mr-field resize-none px-2 py-1 text-xs"
              />
              <div className="mt-1.5 flex justify-end gap-1">
                <button onClick={() => setPopEdit(null)} className="rounded-full px-2.5 py-0.5 text-[11px] text-ink-2 hover:bg-paper">
                  {ui("取消")} </button>
                <button onClick={() => updateComment(popover.comment.id, popEdit)} className="rounded-full bg-obsidian px-2.5 py-0.5 text-[11px] text-obsidian-ink hover:opacity-90">
                  {ui("保存")} </button>
              </div>
            </>
          ) : (
            <>
              <div className="text-sm leading-relaxed text-ink">{popover.comment.body}</div>
              <div className="mt-2 flex items-center justify-end gap-1">
                <button onClick={() => setPopEdit(popover.comment.body)} className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted hover:bg-paper hover:text-ink">
                  <Pencil size={11} /> {ui("编辑")} </button>
                <button onClick={() => deleteComment(popover.comment)} className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted hover:bg-danger-soft hover:text-danger">
                  <Trash2 size={11} /> {ui("删除")} </button>
              </div>
            </>
          )}
        </div>
      )}

      {trimAt != null && (
        <Modal
          title={ui("截断录音")}
          onClose={() => setTrimAt(null)}
          footer={
            <>
              <button onClick={() => setTrimAt(null)} className="rounded-md px-4 py-2 text-sm text-gray-600 hover:bg-gray-100">
                {ui("取消")} </button>
              <button
                onClick={doTruncate}
                disabled={trimming}
                className="flex items-center gap-1.5 rounded-md bg-red-600 px-4 py-2 text-sm text-white hover:bg-red-700 disabled:opacity-50"
              >
                {trimming && <Loader2 size={14} className="animate-spin" />} {ui("确认截断")} </button>
            </>
          }
        >
          <p className="text-sm leading-relaxed text-gray-600">
            {ui("将把录音在")} <span className="font-semibold text-gray-900">{fmtTs(trimAt * 1000)}</span> {ui("处截断:")} </p>
          <ul className="mt-2 list-disc pl-5 text-sm leading-relaxed text-gray-600">
            <li>
              {ui("保留前")} {fmtTs(trimAt * 1000)}{ui(",删除其后约")}{' '}
              {meeting.durationSeconds ? fmtTs(Math.max(0, meeting.durationSeconds - trimAt) * 1000) : '?'} {ui("的音频")} </li>
            <li>{ui("删除截断点之后的所有转录段落")}</li>
            <li>{ui("纪要不会自动变化,建议之后点「重新生成」")}</li>
          </ul>
          <p className="mt-2 text-xs text-gray-400">{ui("原始完整音频会在服务器上保留一份 .bak 备份,误操作可找回。")}</p>
        </Modal>
      )}

      {promptOpen && (
        <Modal
          title={ui("补充提示词")}
          onClose={() => setPromptOpen(false)}
          footer={
            <>
              <button onClick={() => { setPromptDraft(''); void saveCustomPrompt('') }} className="rounded-md px-3 py-2 text-sm text-gray-500 hover:bg-gray-100">
                {ui("清空")} </button>
              <button onClick={() => setPromptOpen(false)} className="rounded-md px-3 py-2 text-sm text-gray-600 hover:bg-gray-100">
                {ui("取消")} </button>
              <button onClick={() => void saveCustomPrompt()} className="rounded-md bg-blue-600 px-4 py-2 text-sm text-white hover:bg-blue-700">
                {ui("保存")} </button>
            </>
          }
        >
          <p className="mb-3 text-sm text-gray-500">{ui("此要求仅用于当前会议，会追加在所选纪要模板之后，并在下次生成时生效。")}</p>
          <textarea
            autoFocus
            value={promptDraft}
            onChange={(e) => setPromptDraft(e.target.value)}
            placeholder={ui("例如：请突出风险项，并在末尾列出待办负责人")}
            rows={6}
            className="w-full resize-y rounded-md border border-gray-200 px-3 py-2 text-sm outline-none focus:border-blue-400"
          />
        </Modal>
      )}

      {glossOpen && (
        <Modal
          title={ui("批注写入专属名词表")}
          onClose={() => setGlossOpen(false)}
          footer={
            <>
              <button type="button" onClick={() => setGlossOpen(false)} className="mr-btn-secondary">
                {(glossDone.startsWith('已写入') || glossDone.startsWith('Added')) ? ui("关闭") : ui("取消")}
              </button>
              {!(glossDone.startsWith('已写入') || glossDone.startsWith('Added')) && (
                <button type="button" onClick={saveGlossary} disabled={!glossText.trim()} className="mr-btn-primary">
                  {ui("写入词表")} </button>
              )}
            </>
          }
        >
          <p className="mb-2 text-xs leading-relaxed text-gray-500">
            {ui("以下条目根据本会议的批注生成(格式:正确词(常被误转录为:原文)),可先编辑再写入。写入后对所有会议生效:转录请求会携带词表做术语优先,生成纪要时也会按词表纠正。已在词表中的条目会自动跳过。")} </p>
          <textarea
            value={glossText}
            onChange={(e) => setGlossText(e.target.value)}
            rows={8}
            className="w-full resize-y rounded-md border border-gray-300 px-3 py-2 font-mono text-xs leading-relaxed outline-none focus:border-blue-400"
          />
          {glossDone && <p className="mt-2 text-sm text-gray-600">{glossDone}</p>}
        </Modal>
      )}

      {commentDraft && (
        <Modal
          title={commentDraft.kind === 'rewrite' ? ui("改写原文") : ui("添加评论")}
          onClose={() => setCommentDraft(null)}
          footer={
            <>
              <button onClick={() => setCommentDraft(null)} className="rounded-md px-4 py-2 text-sm text-gray-600 hover:bg-gray-100">
                {ui("取消")} </button>
              <button onClick={saveComment} disabled={savingRevision || !commentBody.trim()} className="rounded-md bg-blue-600 px-4 py-2 text-sm text-white hover:bg-blue-700 disabled:opacity-50">
                {commentDraft.kind === 'rewrite'
                  ? ui("保存改写{0}", batchChecked.size > 0 && batch.length > 0 ? ui("(共 {0} 处)", 1 + [...batchChecked].filter((k) => batch.some((b) => b.key === k)).length) : '')
                  : ui("保存评论")}
              </button>
            </>
          }
        >
          <div className="mb-3 rounded-md bg-gray-50 px-3 py-2 text-xs text-gray-500">
            <span className="mr-1 rounded bg-gray-200 px-1 text-[10px] text-gray-500">{ui("原文")}</span>“{commentDraft.quote}”
          </div>
          <textarea
            autoFocus
            value={commentBody}
            onChange={(e) => setCommentBody(e.target.value)}
            placeholder={
              commentDraft.kind === 'rewrite'
                ? ui("直接修改成正确的内容,例如把“SPUAT”改成“SPA UT”…")
                : ui("写下你的看法或补充,例如:此决定由王工负责跟进…")
            }
            rows={3}
            className="w-full resize-none rounded-md border border-gray-300 px-3 py-2 text-sm outline-none focus:border-blue-400"
          />
          {commentDraft.kind === 'rewrite' && batch.length > 0 && (
            <div className="mt-3">
              <div className="mb-1 flex items-center text-xs font-medium text-gray-500">
                {ui("转录/纪要中还有")} {batch.length} {ui("处相同内容，取消勾选可保留原文")} <button
                  onClick={() =>
                    setBatchChecked((prev) => (prev.size === batch.length ? new Set() : new Set(batch.map((m) => m.key))))
                  }
                  className="ml-auto text-[11px] text-blue-500 hover:underline"
                >
                  {batchChecked.size === batch.length ? ui("全不选") : ui("全选")}
                </button>
              </div>
              <div className="custom-scrollbar max-h-40 overflow-y-auto rounded-md border border-gray-200">
                {batch.map((m) => (
                  <label key={m.key} className="flex cursor-pointer items-start gap-2 border-b border-gray-100 px-2.5 py-1.5 text-xs last:border-b-0 hover:bg-gray-50">
                    <input
                      type="checkbox"
                      checked={batchChecked.has(m.key)}
                      onChange={(e) =>
                        setBatchChecked((prev) => {
                          const next = new Set(prev)
                          e.target.checked ? next.add(m.key) : next.delete(m.key)
                          return next
                        })
                      }
                      className="mt-0.5 shrink-0"
                    />
                    <span className={`mt-0.5 shrink-0 rounded px-1 py-0.5 text-[10px] ${m.target === 'summary' ? 'bg-blue-50 text-blue-500' : 'bg-amber-50 text-warn'}`}>
                      {m.target === 'summary' ? ui("纪要") : ui("转录")}
                    </span>
                    <span className="min-w-0 leading-relaxed text-gray-600">
                      {m.before}
                      <b className="text-gray-900 underline decoration-amber-400 decoration-2">{commentDraft.quote}</b>
                      {m.after}
                    </span>
                  </label>
                ))}
              </div>
            </div>
          )}
          <p className="mt-2 text-xs text-gray-400">
            {commentDraft.kind === 'rewrite'
              ? ui("改写会直接在页面上替换显示(下划线标识,浮层可看原文),生成纪要时按改写执行,并可一键沉淀到专属名词表。")
              : ui("评论不改变原文显示(蓝色下划线标识),生成纪要时作为参考上下文,不会写入名词表。")}
          </p>
        </Modal>
      )}

      {revisionDebugOpen && (
        <RevisionDebugModal meetingId={id} applying={applying || undoing} onClose={() => setRevisionDebugOpen(false)} />
      )}

      {tDebugOpen && (
        <Modal
          title={ui("转录调试记录")}
          onClose={() => setTDebugOpen(false)}
          wide
          footer={
            <>
              <button onClick={openTranscribeDebug} className="flex items-center gap-1.5 rounded-md border border-gray-200 px-4 py-2 text-sm text-gray-600 hover:bg-gray-50">
                <RefreshCw size={14} /> {ui("刷新")} </button>
              <button onClick={() => setTDebugOpen(false)} className="rounded-md bg-gray-100 px-4 py-2 text-sm text-gray-700 hover:bg-gray-200">
                {ui("关闭")} </button>
            </>
          }
        >
          {tDebugList.length === 0 && <p className="py-8 text-center text-sm text-gray-400">{ui("还没有转录请求记录(本次功能上线后的转录才会记录)")}</p>}
          {tDebugList.map((d) => {
            let p: any = null
            try {
              p = JSON.parse(d.info)
            } catch {}
            if (!p) return null
            // Job-level total: prominent summary card.
            if (p.kind === 'batch-total') {
              const cancelled = p.error === ui("已取消")
              return (
                <div key={d.id} className="mb-2 rounded-sm border border-accent-border bg-accent-soft/50 px-3 py-2 text-xs">
                  <div className="flex flex-wrap items-center gap-3 font-medium text-ink">
                    <span>{ui("转录任务")}{p.error ? (cancelled ? ui("已取消") : ui("失败")) : ui("完成")}</span>
                    <span className="mr-tabular text-accent">{ui("总耗时")} {((p.elapsedMs ?? 0) / 1000).toFixed(1)}s</span>
                    <span className="mr-tabular text-ink-2">{ui("共")} {p.requests} {ui("次请求")}</span>
                    <span className="mr-tabular ml-auto font-normal text-muted">{new Date(d.createdAt).toLocaleString(locale())}</span>
                  </div>
                  <p className="mt-1 flex flex-wrap gap-3 text-muted">
                    <span>{p.model}</span>
                    <span>{p.url}</span>
                    {p.error && !cancelled && <span className="text-danger">{p.error}</span>}
                  </p>
                </div>
              )
            }
            const label = `${p.kind === 'live' ? ui("实时 窗口#{0}", p.windowIdx) : ui("批量 请求#{0}", p.request)}  ${p.error ? ui("失败") : ui("{0} 段", p.segments)}  ${((p.elapsedMs ?? 0) / 1000).toFixed(1)}s`
            return (
              <details key={d.id} className="mb-2 rounded-md border border-gray-200">
                <summary className="flex cursor-pointer items-center gap-2 bg-gray-50 px-3 py-1.5 text-xs text-gray-600 hover:bg-gray-100">
                  <span className="font-medium">{label}</span>
                  <span className="ml-auto text-gray-400">{new Date(d.createdAt).toLocaleString(locale())}</span>
                </summary>
                <VoiceprintNotes notes={p.voiceprintNotes} />
                {p.speakerDebug?.clusters?.length > 0 && (
                  <VoiceprintDebug data={p.speakerDebug} offsetMs={p.offsetMs ?? 0} previous={p.fields?.previous_speaker}
                    names={p.fields?.['known_speaker_names[]']} sampleCounts={p.fields?.voiceprint_sample_counts} />
                )}
                <details open={!p.speakerDebug} className="border-t border-rule-soft">
                  <summary className="cursor-pointer px-3 py-1.5 text-xs text-ink-2 hover:text-accent">{ui('原始请求记录')}</summary>
                  <pre className="custom-scrollbar max-h-48 overflow-y-auto whitespace-pre-wrap px-3 py-2 font-mono text-[11px] leading-relaxed text-ink-2 [overflow-wrap:anywhere]">
                    {JSON.stringify(p, null, 2)}
                  </pre>
                </details>
              </details>
            )
          })}
        </Modal>
      )}

      {titleDebugOpen && (
        <Modal
          title={ui("AI 命名调试:提示词与历史记录")}
          onClose={() => setTitleDebugOpen(false)}
          wide
          footer={
            <>
              <button onClick={openTitleDebug} className="flex items-center gap-1.5 rounded-md border border-gray-200 px-4 py-2 text-sm text-gray-600 hover:bg-gray-50">
                <RefreshCw size={14} /> {ui("刷新")} </button>
              <button onClick={() => setTitleDebugOpen(false)} className="rounded-md bg-gray-100 px-4 py-2 text-sm text-gray-700 hover:bg-gray-200">
                {ui("关闭")} </button>
            </>
          }
        >
          {!sDebugList.some((d) => {
            try {
              return JSON.parse(d.info).kind === 'autoname'
            } catch {
              return false
            }
          }) && <p className="py-8 text-center text-sm text-gray-400">{ui("还没有 AI 命名记录(生成总结时自动触发,或点魔法棒手动触发)")}</p>}
          {sDebugList.map((d) => {
            let p: any = null
            try {
              p = JSON.parse(d.info)
            } catch {}
            if (!p || p.kind !== 'autoname') return null
            const ok = p.status === 'completed'
            return (
              <div key={d.id} className="mb-2 rounded-md border border-gray-200">
                <div className="flex items-center gap-2 border-b border-gray-100 bg-gray-50 px-3 py-1.5 text-xs text-gray-600">
                  <span className="font-medium">
                    {ok ? `✅「${p.title}」` : ui("❌ 失败:{0}", p.error ?? '')} ·{' '}
                    {p.source === 'context' ? ui("背景提取") : p.source === 'summary' ? ui("基于纪要") : ui("基于转录")} · {p.model} ·{' '}
                    {((p.elapsedMs ?? 0) / 1000).toFixed(1)}s ·{' '}
                    {p.force ? ui("手动触发") : ui("自动")}
                    {ok && p.applied === false ? ui("(未应用:标题已被手动修改)") : ''}
                  </span>
                  <span className="ml-auto text-gray-400">{new Date(d.createdAt).toLocaleString(locale())}</span>
                </div>
                <div className="px-3 py-2 text-xs">
                  <details className="mb-1" open={false}>
                    <summary className="cursor-pointer text-gray-500 hover:text-gray-700">{ui("系统提示词")}</summary>
                    <pre className="custom-scrollbar mt-1 max-h-[24vh] overflow-y-auto whitespace-pre-wrap rounded bg-gray-50 p-2 font-mono text-[11px] leading-relaxed text-gray-700">
                      {p.prompt}
                    </pre>
                  </details>
                  <details>
                    <summary className="cursor-pointer text-gray-500 hover:text-gray-700">{ui("用户消息(会议背景 + 转录节选,")}{(p.input ?? '').length} {ui("字)")}</summary>
                    <pre className="custom-scrollbar mt-1 max-h-[24vh] overflow-y-auto whitespace-pre-wrap rounded bg-gray-50 p-2 font-mono text-[11px] leading-relaxed text-gray-700">
                      {p.input}
                    </pre>
                  </details>
                </div>
              </div>
            )
          })}
        </Modal>
      )}

      {debugOpen && (
        <Modal
          title={ui("纪要调试:每次生成的提示词、参数与耗时")}
          onClose={() => setDebugOpen(false)}
          wide
          footer={
            <>
              <button onClick={openSummaryDebug} className="flex items-center gap-1.5 rounded-md border border-gray-200 px-4 py-2 text-sm text-gray-600 hover:bg-gray-50">
                <RefreshCw size={14} /> {ui("刷新")} </button>
              <button onClick={() => setDebugOpen(false)} className="rounded-md bg-gray-100 px-4 py-2 text-sm text-gray-700 hover:bg-gray-200">
                {ui("关闭")} </button>
            </>
          }
        >
          {sDebugList.length === 0 && <p className="py-8 text-center text-sm text-gray-400">{ui("还没有生成记录(本次功能上线后的生成才会记录)")}</p>}
          {sDebugList.map((d) => {
            let p: any = null
            try {
              p = JSON.parse(d.info)
            } catch {}
            if (!p || p.kind === 'autoname') return null
            const ok = p.status === 'completed'
            const cancelled = p.error === ui("已取消")
            return (
              <div key={d.id} className="mb-2 rounded-md border border-gray-200">
                <div className="flex flex-wrap items-center gap-3 border-b border-rule-soft bg-paper px-3 py-1.5 text-xs text-ink-2">
                  <span className="font-medium text-ink">{p.templateName ?? p.template}</span>
                  <span>{p.model}</span>
                  <span className={ok ? 'text-success' : cancelled ? 'text-muted' : 'text-danger'}>
                    {ok ? ui("成功") : cancelled ? ui("已取消") : ui("失败")}
                  </span>
                  <span className="mr-tabular">{((p.elapsedMs ?? 0) / 1000).toFixed(1)}s</span>
                  <span className="mr-tabular ml-auto text-muted">{new Date(d.createdAt).toLocaleString(locale())}</span>
                </div>
                <div className="px-3 py-2 text-xs">
                  {p.error && !cancelled && <p className="mb-1.5 text-danger">{ui("错误：")}{p.error}</p>}
                  <p className="mb-1.5 flex flex-wrap gap-3 text-muted">
                    <span>{ui("服务")} {p.baseUrl}</span>
                    <span className="mr-tabular">{ui("提示词")} {p.promptChars} {ui("字")}</span>
                    <span className="mr-tabular">{ui("转录输入")} {p.inputChars} {ui("字")}</span>
                  </p>
                  <details className="mb-1">
                    <summary className="cursor-pointer text-gray-500 hover:text-gray-700">{ui("系统提示词(模板 + 背景 + 词表 + 修订)")}</summary>
                    <pre className="custom-scrollbar mt-1 max-h-[32vh] overflow-y-auto whitespace-pre-wrap rounded bg-gray-50 p-2 font-mono text-[11px] leading-relaxed text-gray-700">
                      {p.prompt}
                    </pre>
                  </details>
                  <details>
                    <summary className="cursor-pointer text-gray-500 hover:text-gray-700">{ui("用户消息(完整转录)")}</summary>
                    <pre className="custom-scrollbar mt-1 max-h-[24vh] overflow-y-auto whitespace-pre-wrap rounded bg-gray-50 p-2 font-mono text-[11px] leading-relaxed text-gray-700">
                      {p.input}
                    </pre>
                  </details>
                </div>
              </div>
            )
          })}
        </Modal>
      )}

      {labeling && (
        <SpeakerEnrollDialog
          meetingId={id!}
          segment={labeling}
          counts={{
            all: segments.filter((s) => s.speaker === labeling.speaker).length,
            window: segments.filter((s) => s.speaker === labeling.speaker && s.windowIdx === labeling.windowIdx).length,
          }}
          onClose={() => setLabeling(null)}
          onEnrolled={() => {
            load()
            api<Speaker[]>('/speakers').then(setSpeakers).catch(console.error)
          }}
        />
      )}
    </div>
  )
}
