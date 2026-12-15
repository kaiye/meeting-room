import { ui, useLanguage } from '../i18n'
// Member management: one row per person (Chinese name / nicknames /
// english name / email / voiceprint), with multi-select merge for the
// same person recognized as several entries.
import { Check, Loader2, Merge, Pencil, Play, Plus, Search, Square, Trash2, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, type Speaker } from '../api'
import Modal from '../components/Modal'
import VoiceprintSamples from '../components/VoiceprintSamples'
import { sampleReason, sampleStatus } from '../voiceprint'

type Draft = { id: string; name: string; aliases: string; email: string }

export default function MembersPage() {
  useLanguage()
  const [members, setMembers] = useState<Speaker[]>([])
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [editing, setEditing] = useState<Draft | null>(null)
  const [sampleOwner, setSampleOwner] = useState<Speaker | null>(null)
  const [mergeOpen, setMergeOpen] = useState(false)
  const [mergeTarget, setMergeTarget] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [playing, setPlaying] = useState<string | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)

  // Keep one-click playback of the newest sample alongside the full list.
  const playSample = (m: Speaker) => {
    audioRef.current?.pause()
    if (playing === m.id) {
      audioRef.current = null
      setPlaying(null)
      return
    }
    const a = new Audio(`/api/v1/speakers/${m.id}/sample/audio?v=${m.updatedAt}-${m.clipCount}`)
    audioRef.current = a
    setPlaying(m.id)
    a.onended = () => { if (audioRef.current === a) setPlaying(null) }
    a.play().catch(() => {
      if (audioRef.current !== a) return
      setPlaying(null)
      setErr(ui("无法播放这条声纹样本"))
    })
  }

  useEffect(() => () => audioRef.current?.pause(), [])

  const load = useCallback(async () => {
    try {
      setMembers(await api<Speaker[]>('/speakers'))
    } catch (e: any) {
      setErr(e.message)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return members
    return members.filter((m) =>
      [m.name, m.email, ...(m.aliases ?? [])].some((v) => (v ?? '').toLowerCase().includes(q)),
    )
  }, [members, search])

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev)
      next.has(id) ? next.delete(id) : next.add(id)
      return next
    })

  const save = async () => {
    if (!editing || !editing.name.trim()) return
    setBusy(true)
    try {
      const isNew = editing.id === ''
      await api(isNew ? '/speakers' : `/speakers/${editing.id}`, {
        method: isNew ? 'POST' : 'PUT',
        body: JSON.stringify({
          name: editing.name.trim(),
          aliases: editing.aliases.split(/[,，、\s]+/).filter(Boolean),
          email: editing.email.trim(),
        }),
      })
      setEditing(null)
      load()
    } catch (e: any) {
      setErr(e.message)
    }
    setBusy(false)
  }

  const remove = async (m: Speaker) => {
    if (!confirm(ui("确认删除成员「{0}」及其声纹样本?", m.name))) return
    try {
      await api(`/speakers/${m.id}`, { method: 'DELETE' })
      setSelected((prev) => {
        const next = new Set(prev)
        next.delete(m.id)
        return next
      })
      load()
    } catch (e: any) {
      setErr(e.message)
    }
  }

  const removeSelected = async () => {
    const victims = members.filter((m) => selected.has(m.id))
    const withVoice = victims.filter((m) => m.clipCount > 0).length
    if (
      !confirm(
        ui("确认删除选中的 {0} 位成员?{1}", victims.length, withVoice > 0 ? ui("其中 {0} 位有声纹样本,一并删除。", withVoice) : ''),
      )
    )
      return
    setBusy(true)
    try {
      for (const m of victims) await api(`/speakers/${m.id}`, { method: 'DELETE' })
      setSelected(new Set())
      load()
    } catch (e: any) {
      setErr(e.message)
    }
    setBusy(false)
  }

  const doMerge = async () => {
    if (!mergeTarget) return
    setBusy(true)
    try {
      await api('/speakers/merge', {
        method: 'POST',
        body: JSON.stringify({ targetId: mergeTarget, sourceIds: [...selected].filter((id) => id !== mergeTarget) }),
      })
      setMergeOpen(false)
      setSelected(new Set())
      load()
    } catch (e: any) {
      setErr(e.message)
    }
    setBusy(false)
  }

  const selectedMembers = members.filter((m) => selected.has(m.id))

  return (
    <div className="flex h-full flex-col px-5 pb-5 pt-1">
      <div className="mr-porcelain mr-page-in flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex flex-wrap items-center gap-3 border-b border-rule-soft px-6 py-4">
        <div className="flex items-baseline gap-2.5">
          <h1 className="font-display text-[18px] font-semibold tracking-[-0.02em] text-ink">{ui("成员声纹")}</h1>
          <span className="mr-display-num text-[24px] leading-none text-accent">{members.length}</span>
          <span className="text-xs text-muted">{ui("位成员")}</span>
        </div>
        <div className="relative ml-1 w-64">
          <Search size={14} className="pointer-events-none absolute left-3 top-2.5 text-muted" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={ui("搜索姓名、昵称或邮箱")}
            aria-label={ui("搜索成员")}
            className="mr-field py-1.5 pl-8 pr-7 text-xs"
          />
          {search && (
            <button type="button" onClick={() => setSearch('')} aria-label={ui("清空搜索")} className="absolute right-2.5 top-2 text-muted hover:text-ink">
              <X size={13} />
            </button>
          )}
        </div>
        <span className="ml-auto flex items-center gap-2">
          <button
            type="button"
            onClick={() => setEditing({ id: '', name: '', aliases: '', email: '' })}
            className="mr-btn-primary h-8 px-3.5 text-xs"
          >
            <Plus size={13} /> {ui("新建成员")} </button>
          {selected.size > 0 && <span className="mr-tabular text-xs text-muted">{ui("已选")} {selected.size} {ui("人")}</span>}
          <button
            type="button"
            onClick={() => {
              setMergeTarget([...selected][0] ?? '')
              setMergeOpen(true)
            }}
            disabled={selected.size < 2}
            title={selected.size < 2 ? ui("选中 2 位及以上成员后可合并") : ui("合并所选成员")}
            className="mr-btn-secondary h-8 px-3 text-xs"
          >
            <Merge size={13} /> {ui("合并")} </button>
          <button
            type="button"
            onClick={removeSelected}
            disabled={selected.size === 0 || busy}
            title={ui("批量删除所选成员")}
            className="mr-btn-secondary h-8 px-3 text-xs hover:border-danger-border hover:bg-danger-soft hover:text-danger"
          >
            <Trash2 size={13} /> {ui("删除")} </button>
        </span>
      </div>

      {err && <div className="border-b border-danger-border bg-danger-soft px-5 py-2 text-sm text-danger">{err}</div>}

      <div className="custom-scrollbar min-h-0 flex-1 overflow-y-auto">
        <table className="w-full text-sm">
          <thead className="sticky top-0 z-10 border-b border-rule-soft bg-surface-raised/90 text-left text-xs text-muted">
            <tr>
              <th className="w-10 px-4 py-2.5">
                <input
                  type="checkbox"
                  checked={filtered.length > 0 && filtered.every((m) => selected.has(m.id))}
                  onChange={(e) =>
                    setSelected(e.target.checked ? new Set(filtered.map((m) => m.id)) : new Set())
                  }
                  title={ui("全选 / 全不选")}
                />
              </th>
              <th className="px-3 py-2.5 font-medium">{ui("姓名")}</th>
              <th className="px-3 py-2.5 font-medium">{ui("常用昵称")}</th>
              <th className="px-3 py-2.5 font-medium">{ui("邮箱")}</th>
              <th className="w-56 px-3 py-2.5 font-medium">{ui("声纹")}</th>
              <th className="w-20 px-3 py-2.5"></th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((m) => (
              <tr key={m.id} className={`group border-b border-rule-soft transition-colors duration-150 ${selected.has(m.id) ? 'bg-accent-soft/60' : 'hover:bg-paper/65'}`}>
                <td className="px-4 py-2.5">
                  <input type="checkbox" checked={selected.has(m.id)} onChange={() => toggle(m.id)} />
                </td>
                <td className="px-3 py-2.5 font-medium text-ink">{m.name}</td>
                <td className="px-3 py-2.5 text-ink-2">{(m.aliases ?? []).join(' / ') || '—'}</td>
                <td className="px-3 py-2.5 text-muted">{m.email || '—'}</td>
                <td className="px-3 py-2.5">
                  {m.clipCount > 0 ? (
                    <div className="flex items-center gap-1.5">
                      {m.usableCount > 0 && <button
                        type="button"
                        onClick={() => playSample(m)}
                        title={playing === m.id ? ui("停止") : ui("试听声纹")}
                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-accent text-accent-ink hover:bg-accent-hover"
                      >
                        {playing === m.id ? <Square size={9} /> : <Play size={10} className="ml-0.5" />}
                      </button>}
                      <button
                        type="button"
                        aria-label={ui("{0} 的声纹样本", m.name)}
                        onClick={() => {
                          audioRef.current?.pause()
                          audioRef.current = null
                          setPlaying(null)
                          setSampleOwner(m)
                        }}
                        className={`mr-tabular rounded-md px-1.5 py-1 text-left text-xs font-medium hover:bg-accent-soft hover:underline ${m.usableCount ? 'text-accent' : 'text-muted'}`}
                      >
                        {m.usableCount === 0 ? ui("无可用声纹")
                          : m.usableCount < m.clipCount ? ui("可用 {0} 条，已过滤 {1} 条", m.usableCount, m.clipCount - m.usableCount)
                          : m.usableCount === 1 ? ui("1 条样本") : ui("{0} 条样本", m.usableCount)}
                        {!!m.filteredReasons?.length && (
                          <span className="mt-0.5 block text-[11px] font-normal text-muted">
                            {m.usableCount ? m.filteredReasons.map(sampleReason).join(' / ') : ui("已过滤 · {0}", m.filteredReasons.map(sampleReason).join(' / '))}
                          </span>
                        )}
                        {m.overlapCount > 0 && (
                          <span className="mt-0.5 block text-[11px] font-normal text-muted">
                            {sampleStatus('overlap', m.usableCount > m.overlapCount)}
                          </span>
                        )}
                      </button>
                    </div>
                  ) : (
                    <span className="text-xs text-muted/60">{ui("未录入")}</span>
                  )}
                </td>
                <td className="px-3 py-2.5">
                  <span className="flex gap-1 opacity-0 group-hover:opacity-100">
                    <button
                      type="button"
                      onClick={() =>
                        setEditing({
                          id: m.id,
                          name: m.name,
                          aliases: (m.aliases ?? []).join(', '),
                          email: m.email ?? '',
                        })
                      }
                      title={ui("编辑")}
                      className="mr-pane-btn h-7 w-7 p-0"
                    >
                      <Pencil size={13} />
                    </button>
                    <button type="button" onClick={() => remove(m)} title={ui("删除成员")} className="mr-pane-btn h-7 w-7 p-0 hover:bg-danger-soft hover:text-danger">
                      <Trash2 size={13} />
                    </button>
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {filtered.length === 0 && (
          <p className="py-16 text-center text-sm text-muted">
            {search ? ui("没有匹配的成员") : ui("还没有成员，可在会议转录中标注说话人或新建成员。")}
          </p>
        )}
      </div>
      </div>

      {sampleOwner && <VoiceprintSamples member={sampleOwner} onClose={() => setSampleOwner(null)} onChanged={load} />}

      {editing && (
        <Modal
          title={editing.id === '' ? ui("新建成员") : ui("编辑成员")}
          onClose={() => setEditing(null)}
          wide
          footer={
            <>
              <button type="button" onClick={() => setEditing(null)} className="mr-btn-secondary">
                {ui("取消")} </button>
              <button type="button" onClick={save} disabled={busy} className="mr-btn-primary">
                {busy && <Loader2 size={14} className="animate-spin" />} {ui("保存")} </button>
            </>
          }
        >
          <div className="grid grid-cols-2 gap-3">
            {(
              [
                ['name', ui("姓名"), ui("例如：张三")],
                ['aliases', ui("常用昵称（逗号分隔）"), ui("例如：老张, zhangsan")],
                ['email', ui("邮箱"), 'name@company.com'],
              ] as const
            ).map(([key, label, ph]) => (
              <div key={key}>
                <label className="mb-1 block text-xs font-medium text-ink-2">{label}</label>
                <input
                  value={editing[key]}
                  placeholder={ph}
                  onChange={(e) => setEditing({ ...editing, [key]: e.target.value })}
                  className="mr-field text-sm"
                />
              </div>
            ))}
          </div>
          <p className="mt-3 text-xs text-muted">
            {ui("姓名、昵称、邮箱均会用于标注说话人与日历参会人自动匹配。")} </p>
        </Modal>
      )}

      {mergeOpen && (
        <Modal
          title={ui("合并 {0} 位成员", selected.size)}
          onClose={() => setMergeOpen(false)}
          wide
          footer={
            <>
              <button type="button" onClick={() => setMergeOpen(false)} className="mr-btn-secondary">
                {ui("取消")} </button>
              <button type="button" onClick={doMerge} disabled={busy || !mergeTarget} className="mr-btn-primary">
                {busy && <Loader2 size={14} className="animate-spin" />} {ui("确认合并")} </button>
            </>
          }
        >
          <p className="mb-2.5 text-sm text-ink-2">{ui("选择保留的主记录（其显示名将作为合并后的姓名）：")}</p>
          {selectedMembers.map((m) => (
            <label
              key={m.id}
              className={`mb-1.5 flex cursor-pointer items-center gap-2 rounded-sm border px-3 py-2 ${mergeTarget === m.id ? 'border-accent-border bg-accent-soft' : 'border-rule'}`}
            >
              <input type="radio" checked={mergeTarget === m.id} onChange={() => setMergeTarget(m.id)} />
              <span className="text-sm font-medium text-ink">{m.name}</span>
              <span className="text-xs text-muted">
                {[(m.aliases ?? []).join('/'), m.email].filter(Boolean).join('  ')}
              </span>
              <span className="mr-tabular ml-auto text-xs text-muted">
                {m.usableCount > 0 ? ui("声纹 {0}s", m.sampleSeconds.toFixed(1)) : ui("无声纹")}
              </span>
            </label>
          ))}
          <ul className="mt-3 list-disc pl-5 text-xs leading-relaxed text-ink-2">
            <li>{ui("其余成员的姓名、昵称、邮箱全部并入主记录的常用昵称")}</li>
            <li>{ui("合并后保留最新的 5 条不同声纹样本，超出部分会删除")}</li>
            <li>{ui("历史转录中这些人的说话人标签统一改为主记录的姓名")}</li>
          </ul>
          <p className="mt-2 flex items-center gap-1 text-xs text-muted">
            <Check size={12} /> {ui("合并不可撤销，但可随时重新标注声纹。")} </p>
        </Modal>
      )}
    </div>
  )
}
