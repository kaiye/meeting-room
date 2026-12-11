// Member management: one row per person (Chinese name / nicknames /
// english name / email / voiceprint), with multi-select merge for the
// same person recognized as several entries.
import { Check, Loader2, Merge, Pencil, Play, Plus, Search, Square, Trash2, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, type Speaker } from '../api'
import Modal from '../components/Modal'

type Draft = { id: string; name: string; aliases: string; nameEn: string; email: string }

export default function MembersPage() {
  const [members, setMembers] = useState<Speaker[]>([])
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [editing, setEditing] = useState<Draft | null>(null)
  const [mergeOpen, setMergeOpen] = useState(false)
  const [mergeTarget, setMergeTarget] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [playing, setPlaying] = useState<string | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)

  // Single shared player: one click plays, another stops.
  const playSample = (m: Speaker) => {
    audioRef.current?.pause()
    if (playing === m.id) {
      setPlaying(null)
      return
    }
    const a = new Audio(`/api/v1/speakers/${m.id}/sample/audio?v=${m.updatedAt}`)
    audioRef.current = a
    a.onended = () => setPlaying(null)
    a.play().then(() => setPlaying(m.id)).catch(() => setPlaying(null))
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
      [m.name, m.nameEn, m.email, ...(m.aliases ?? [])].some((v) => (v ?? '').toLowerCase().includes(q)),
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
          nameEn: editing.nameEn.trim(),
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
    if (!confirm(`确认删除成员「${m.name}」及其声纹样本?`)) return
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
    const withVoice = victims.filter((m) => m.sampleSeconds > 0).length
    if (
      !confirm(
        `确认删除选中的 ${victims.length} 位成员?${withVoice > 0 ? `其中 ${withVoice} 位有声纹样本,一并删除。` : ''}`,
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
          <h1 className="font-display text-[18px] font-semibold tracking-[-0.02em] text-ink">成员声纹</h1>
          <span className="mr-display-num text-[24px] leading-none text-accent">{members.length}</span>
          <span className="text-xs text-muted">位成员</span>
        </div>
        <div className="relative ml-1 w-64">
          <Search size={14} className="pointer-events-none absolute left-3 top-2.5 text-muted" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索姓名、昵称或邮箱"
            aria-label="搜索成员"
            className="mr-field py-1.5 pl-8 pr-7 text-xs"
          />
          {search && (
            <button type="button" onClick={() => setSearch('')} aria-label="清空搜索" className="absolute right-2.5 top-2 text-muted hover:text-ink">
              <X size={13} />
            </button>
          )}
        </div>
        <span className="ml-auto flex items-center gap-2">
          <button
            type="button"
            onClick={() => setEditing({ id: '', name: '', aliases: '', nameEn: '', email: '' })}
            className="mr-btn-primary h-8 px-3.5 text-xs"
          >
            <Plus size={13} /> 新建成员
          </button>
          {selected.size > 0 && <span className="mr-tabular text-xs text-muted">已选 {selected.size} 人</span>}
          <button
            type="button"
            onClick={() => {
              setMergeTarget([...selected][0] ?? '')
              setMergeOpen(true)
            }}
            disabled={selected.size < 2}
            title={selected.size < 2 ? '选中 2 位及以上成员后可合并' : '合并所选成员'}
            className="mr-btn-secondary h-8 px-3 text-xs"
          >
            <Merge size={13} /> 合并
          </button>
          <button
            type="button"
            onClick={removeSelected}
            disabled={selected.size === 0 || busy}
            title="批量删除所选成员"
            className="mr-btn-secondary h-8 px-3 text-xs hover:border-danger-border hover:bg-danger-soft hover:text-danger"
          >
            <Trash2 size={13} /> 删除
          </button>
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
                  title="全选 / 全不选"
                />
              </th>
              <th className="px-3 py-2.5 font-medium">中文姓名</th>
              <th className="px-3 py-2.5 font-medium">常用昵称</th>
              <th className="px-3 py-2.5 font-medium">英文名</th>
              <th className="px-3 py-2.5 font-medium">邮箱</th>
              <th className="w-28 px-3 py-2.5 font-medium">声纹</th>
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
                <td className="px-3 py-2.5 text-ink-2">{m.nameEn || '—'}</td>
                <td className="px-3 py-2.5 text-muted">{m.email || '—'}</td>
                <td className="px-3 py-2.5">
                  {m.sampleSeconds > 0 ? (
                    <span className="inline-flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => playSample(m)}
                        title={playing === m.id ? '停止' : '试听声纹'}
                        className="flex h-6 w-6 items-center justify-center rounded-full bg-accent text-accent-ink hover:bg-accent-hover"
                      >
                        {playing === m.id ? <Square size={9} /> : <Play size={10} className="ml-0.5" />}
                      </button>
                      <span className="mr-tabular text-xs text-muted">{m.sampleSeconds.toFixed(1)}s</span>
                    </span>
                  ) : (
                    <span className="text-xs text-muted/60">未录入</span>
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
                          nameEn: m.nameEn ?? '',
                          email: m.email ?? '',
                        })
                      }
                      title="编辑"
                      className="mr-pane-btn h-7 w-7 p-0"
                    >
                      <Pencil size={13} />
                    </button>
                    <button type="button" onClick={() => remove(m)} title="删除成员" className="mr-pane-btn h-7 w-7 p-0 hover:bg-danger-soft hover:text-danger">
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
            {search ? '没有匹配的成员' : '还没有成员，可在会议转录中标注说话人或新建成员。'}
          </p>
        )}
      </div>
      </div>

      {editing && (
        <Modal
          title={editing.id === '' ? '新建成员' : '编辑成员'}
          onClose={() => setEditing(null)}
          wide
          footer={
            <>
              <button type="button" onClick={() => setEditing(null)} className="mr-btn-secondary">
                取消
              </button>
              <button type="button" onClick={save} disabled={busy} className="mr-btn-primary">
                {busy && <Loader2 size={14} className="animate-spin" />} 保存
              </button>
            </>
          }
        >
          <div className="grid grid-cols-2 gap-3">
            {(
              [
                ['name', '中文姓名（显示名）', '例如：张三'],
                ['aliases', '常用昵称（逗号分隔）', '例如：老张, zhangsan'],
                ['nameEn', '英文名', '例如：David'],
                ['email', '邮箱', 'name@company.com'],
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
            姓名、昵称、英文名、邮箱均会用于标注说话人与日历参会人自动匹配。
          </p>
        </Modal>
      )}

      {mergeOpen && (
        <Modal
          title={`合并 ${selected.size} 位成员`}
          onClose={() => setMergeOpen(false)}
          wide
          footer={
            <>
              <button type="button" onClick={() => setMergeOpen(false)} className="mr-btn-secondary">
                取消
              </button>
              <button type="button" onClick={doMerge} disabled={busy || !mergeTarget} className="mr-btn-primary">
                {busy && <Loader2 size={14} className="animate-spin" />} 确认合并
              </button>
            </>
          }
        >
          <p className="mb-2.5 text-sm text-ink-2">选择保留的主记录（其显示名将作为合并后的姓名）：</p>
          {selectedMembers.map((m) => (
            <label
              key={m.id}
              className={`mb-1.5 flex cursor-pointer items-center gap-2 rounded-sm border px-3 py-2 ${mergeTarget === m.id ? 'border-accent-border bg-accent-soft' : 'border-rule'}`}
            >
              <input type="radio" checked={mergeTarget === m.id} onChange={() => setMergeTarget(m.id)} />
              <span className="text-sm font-medium text-ink">{m.name}</span>
              <span className="text-xs text-muted">
                {[(m.aliases ?? []).join('/'), m.nameEn, m.email].filter(Boolean).join('  ')}
              </span>
              <span className="mr-tabular ml-auto text-xs text-muted">
                {m.sampleSeconds > 0 ? `声纹 ${m.sampleSeconds.toFixed(1)}s` : '无声纹'}
              </span>
            </label>
          ))}
          <ul className="mt-3 list-disc pl-5 text-xs leading-relaxed text-ink-2">
            <li>其余成员的姓名、昵称、英文名、邮箱全部并入主记录的常用昵称</li>
            <li>声纹保留所有记录中最新的一段，其余样本删除</li>
            <li>历史转录中这些人的说话人标签统一改为主记录的姓名</li>
          </ul>
          <p className="mt-2 flex items-center gap-1 text-xs text-muted">
            <Check size={12} /> 合并不可撤销，但可随时重新标注声纹。
          </p>
        </Modal>
      )}
    </div>
  )
}
