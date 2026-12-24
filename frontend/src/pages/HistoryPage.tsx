import { ui, useLanguage } from '../i18n'
// Ciel 历史纪要页：按日期分组展示全部会议记录，支持搜索、按来源筛选与删除管理。
import { ArrowUpRight, FileText, Loader2, Mic, Search, Trash2, Upload, X } from 'lucide-react'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { api, type Meeting } from '../api'
import { useApp } from '../App'
import Modal from '../components/Modal'
import { useSlidingIndicator } from '../components/useSlidingIndicator'

type SourceFilter = 'all' | 'live' | 'import'

function highlightMatches(text: string, query: string): ReactNode {
  const tokens = [...new Set(query.trim().toLowerCase().split(/\s+/).filter(Boolean))]
  if (!tokens.length || !text) return text
  const lower = text.toLowerCase()
  const ranges: Array<[number, number]> = []
  for (const tok of tokens) {
    let pos = 0
    while (pos < lower.length) {
      const idx = lower.indexOf(tok, pos)
      if (idx === -1) break
      ranges.push([idx, idx + tok.length])
      pos = idx + tok.length
    }
  }
  if (!ranges.length) return text
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1])
  const merged: Array<[number, number]> = []
  for (const [s, e] of ranges) {
    const last = merged[merged.length - 1]
    if (last && s <= last[1]) last[1] = Math.max(last[1], e)
    else merged.push([s, e])
  }
  const parts: ReactNode[] = []
  let cur = 0
  merged.forEach(([s, e], i) => {
    if (s > cur) parts.push(text.slice(cur, s))
    parts.push(
      <mark key={i} className="rounded-sm bg-warn-soft px-0.5 text-ink">
        {text.slice(s, e)}
      </mark>,
    )
    cur = e
  })
  if (cur < text.length) parts.push(text.slice(cur))
  return parts
}

const statusBadge: Record<string, { label: string; dot: string; cls: string }> = {
  recording: { label: "录制中", dot: 'bg-danger pulse-dot', cls: 'bg-danger-soft text-danger' },
  interrupted: { label: "录制中断", dot: 'bg-warn', cls: 'bg-warn-soft text-warn' },
  processing: { label: "处理中", dot: 'bg-warn pulse-dot', cls: 'bg-warn-soft text-warn' },
  failed: { label: "处理失败", dot: 'bg-danger', cls: 'bg-danger-soft text-danger' },
}

export default function HistoryPage() {
  const language = useLanguage()
  const { meetings, refetchMeetings, openImport } = useApp()
  const navigate = useNavigate()
  const [search, setSearch] = useState('')
  const [searchResults, setSearchResults] = useState<Meeting[] | null>(null)
  const [searching, setSearching] = useState(false)
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all')
  const filterSlider = useSlidingIndicator(sourceFilter, language)
  const [deleting, setDeleting] = useState<Meeting | null>(null)
  const [busy, setBusy] = useState(false)
  const [deleteErr, setDeleteErr] = useState('')

  const trimmedSearch = search.trim()

  useEffect(() => {
    if (!trimmedSearch) {
      setSearchResults(null)
      setSearching(false)
      return
    }
    const controller = new AbortController()
    setSearching(true)
    const timer = window.setTimeout(async () => {
      try {
        const rows = await api<Meeting[]>(`/meetings?q=${encodeURIComponent(trimmedSearch)}`, {
          signal: controller.signal,
        })
        if (!controller.signal.aborted) {
          setSearchResults(rows)
          setSearching(false)
        }
      } catch (e) {
        if (!controller.signal.aborted) {
          console.error(e)
          setSearching(false)
        }
      }
    }, 180)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [trimmedSearch, meetings])

  const filtered = useMemo(() => {
    const base = trimmedSearch
      ? (searchResults ?? meetings.filter((m) => m.title.toLowerCase().includes(trimmedSearch.toLowerCase())))
      : meetings
    return base.filter((m) => sourceFilter === 'all' || m.source === sourceFilter)
  }, [meetings, searchResults, trimmedSearch, sourceFilter])

  // 按天分组，保持原有时间倒序
  const groups = useMemo(() => {
    const map = new Map<string, { label: string; items: Meeting[] }>()
    const today = new Date()
    const yesterday = new Date(today)
    yesterday.setDate(today.getDate() - 1)
    const todayKey = today.toDateString()
    const yestKey = yesterday.toDateString()
    const weekdays = [ui("周日"), ui("周一"), ui("周二"), ui("周三"), ui("周四"), ui("周五"), ui("周六")]

    for (const m of filtered) {
      const d = new Date(m.createdAt)
      const key = d.toDateString()
      let group = map.get(key)
      if (!group) {
        const md = ui("{0}月{1}日", d.getMonth() + 1, d.getDate())
        const label =
          key === todayKey
            ? ui("今天  {0}", md)
            : key === yestKey
              ? ui("昨天  {0}", md)
              : `${d.getFullYear() === today.getFullYear() ? '' : ui("{0}年", d.getFullYear())}${md} ${weekdays[d.getDay()]}`
        group = { label, items: [] }
        map.set(key, group)
      }
      group.items.push(m)
    }
    return [...map.values()]
  }, [filtered, language])

  const doDelete = async () => {
    if (!deleting || busy) return
    setBusy(true)
    setDeleteErr('')
    try {
      await api(`/meetings/${deleting.id}`, { method: 'DELETE' })
      setDeleting(null)
      await refetchMeetings()
    } catch (e: unknown) {
      setDeleteErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex h-full flex-col px-5 pb-5 pt-1">
      <div className="mr-porcelain mr-page-in flex min-h-0 flex-1 flex-col overflow-hidden">
        {/* 顶部工具栏 */}
        <div className="flex flex-wrap items-center gap-3 border-b border-rule-soft px-6 py-4">
          <div className="flex items-baseline gap-2.5">
            <h1 className="font-display text-[18px] font-semibold tracking-[-0.02em] text-ink">{ui("历史纪要")}</h1>
            <span className="mr-display-num text-[24px] leading-none text-accent">
              {trimmedSearch || sourceFilter !== 'all' ? filtered.length : meetings.length}
            </span>
            <span className="text-xs text-muted">{ui("场会议")}</span>
          </div>

          <div className="relative ml-2 w-72">
            {searching ? (
              <Loader2 size={14} className="pointer-events-none absolute left-3 top-2.5 animate-spin text-accent" />
            ) : (
              <Search size={14} className="pointer-events-none absolute left-3 top-2.5 text-muted" />
            )}
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={ui("搜索会议标题或纪要…")}
              aria-label={ui("搜索历史会议")}
              className="mr-field rounded-full py-1.5 pl-8 pr-7 text-xs"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                aria-label={ui("清空搜索")}
                className="mr-chip-in absolute right-2.5 top-2 text-muted transition-colors hover:text-ink"
              >
                <X size={13} />
              </button>
            )}
          </div>

          {/* 来源分段筛选（滑动胶囊指示器） */}
          <div ref={filterSlider.containerRef} className="mr-seg-dock gap-0.5 text-xs" role="group" aria-label={ui("按来源筛选")}>
            <span
              aria-hidden="true"
              className="mr-seg-indicator"
              style={{
                width: filterSlider.indicator.w,
                transform: `translateX(${filterSlider.indicator.x}px)`,
                opacity: filterSlider.indicator.ready ? 1 : 0,
              }}
            />
            {(
              [
                ['all', ui("全部")],
                ['live', ui("实时录音")],
                ['import', ui("导入音频")],
              ] as const
            ).map(([k, label]) => (
              <button
                ref={filterSlider.registerItem(k)}
                key={k}
                type="button"
                onClick={() => setSourceFilter(k)}
                className={`mr-seg-btn px-3 py-1 ${sourceFilter === k ? 'text-accent' : 'text-muted hover:text-ink'}`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="ml-auto flex items-center gap-2">
            <button type="button" onClick={openImport} className="mr-btn-secondary h-8 px-3.5 text-xs">
              <Upload size={13} />
              {ui("导入音视频")} </button>
            <button type="button" onClick={() => navigate('/')} className="mr-btn-primary h-8 px-3.5 text-xs">
              <Mic size={13} />
              {ui("新建录音")} </button>
          </div>
        </div>

        {/* 会议列表主体 */}
        <div className="custom-scrollbar min-h-0 flex-1 overflow-y-auto px-6 py-5">
          {groups.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-3 py-24 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-full bg-accent-soft text-accent">
                <FileText size={20} strokeWidth={1.6} />
              </div>
              <p className="text-sm font-medium text-ink">
                {meetings.length === 0 ? ui("还没有会议记录") : ui("没有匹配的会议纪要")}
              </p>
              <p className="text-xs text-muted">
                {meetings.length === 0 ? ui("去工作台开始录音，或导入已有音视频生成纪要") : ui("尝试更换搜索关键词或筛选条件")}
              </p>
            </div>
          ) : (
            <div className="mx-auto max-w-4xl space-y-6">
              {groups.map((group) => (
                <section key={group.label}>
                  <h2 className="mb-2.5 px-2 text-xs font-medium text-muted">{group.label}</h2>
                  <div className="space-y-2">
                    {group.items.map((m) => {
                      const badge = statusBadge[m.liveState === 'interrupted' ? 'interrupted' : m.liveState === 'finalizing' ? 'processing' : m.status]
                      const d = new Date(m.createdAt)
                      const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
                      const mins = m.durationSeconds && m.durationSeconds > 0 ? Math.max(1, Math.round(m.durationSeconds / 60)) : null
                      return (
                        <div
                          key={m.id}
                          onClick={() => navigate(`/meeting/${m.id}`)}
                          className="mr-row-card group flex cursor-pointer items-center gap-4 rounded-md border border-rule-soft bg-surface-raised/65 px-4 py-3.5 hover:border-accent-border hover:bg-accent-soft/45"
                        >
                          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-surface text-accent shadow-control transition-transform duration-200 group-hover:scale-105">
                            {m.source === 'live' ? <Mic size={16} strokeWidth={1.7} /> : <FileText size={16} strokeWidth={1.7} />}
                          </div>

                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span className="truncate text-[14.5px] font-medium text-ink transition-colors duration-150 group-hover:text-accent">
                                {trimmedSearch ? highlightMatches(m.title, trimmedSearch) : m.title}
                              </span>
                              {badge && (
                                <span className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${badge.cls}`}>
                                  <span className={`h-1.5 w-1.5 rounded-full ${badge.dot}`} />
                                  {ui(badge.label)}
                                </span>
                              )}
                            </div>
                            {trimmedSearch && m.summarySnippet && (
                              <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-ink-2">
                                <span className="mr-1.5 rounded bg-paper px-1.5 py-0.5 text-[10px] font-medium text-muted">
                                  {ui("纪要")}
                                </span>
                                {highlightMatches(m.summarySnippet, trimmedSearch)}
                              </p>
                            )}
                            <div className="mr-tabular mt-1 flex flex-wrap items-center gap-3 text-xs text-muted">
                              <span>{hm}</span>
                              <span>{m.source === 'live' ? ui("实时录音") : ui("导入音频")}</span>
                              {m.participants && m.participants.length > 0 && (
                                <span>{m.participants.length} {ui("位参会人")}</span>
                              )}
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-3">
                            {mins !== null && (
                              <div className="text-right">
                                <span className="mr-display-num text-[22px] leading-none text-ink">{mins}m</span>
                              </div>
                            )}
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation()
                                setDeleting(m)
                              }}
                              aria-label={ui("删除 {0}", m.title)}
                              title={ui("删除会议")}
                              className="mr-pane-btn h-8 w-8 scale-90 p-0 opacity-0 hover:bg-danger-soft hover:text-danger group-hover:scale-100 group-hover:opacity-100 focus-visible:scale-100 focus-visible:opacity-100"
                            >
                              <Trash2 size={14} />
                            </button>
                            <span
                              aria-hidden="true"
                              className="flex h-8 w-8 items-center justify-center rounded-full text-muted transition-colors group-hover:bg-surface group-hover:text-accent"
                            >
                              <ArrowUpRight size={15} strokeWidth={1.75} className="mr-arrow-nudge" />
                            </span>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </section>
              ))}
            </div>
          )}
        </div>
      </div>

      {deleting && (
        <Modal
          title={ui("删除会议")}
          onClose={() => setDeleting(null)}
          footer={
            <>
              <button type="button" onClick={() => setDeleting(null)} className="mr-btn-secondary">
                {ui("取消")} </button>
              <button type="button" onClick={doDelete} disabled={busy} className="mr-btn-danger">
                {busy ? ui("删除中…") : ui("删除")}
              </button>
            </>
          }
        >
          <p className="text-sm text-ink-2">
            {ui("确定永久删除")} <strong className="font-semibold text-ink">{deleting.title}</strong> {ui("及其录音与纪要？此操作不可撤销。")} </p>
          {deleteErr && (
            <p className="mt-3 rounded-md bg-danger-soft px-3 py-2 text-xs text-danger">{deleteErr}</p>
          )}
        </Modal>
      )}
    </div>
  )
}
