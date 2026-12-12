import { ui, useLanguage } from '../i18n'
// 参会人选择器：已选成员以柔和冰蓝声纹胶囊展示，其余通过模糊搜索添加。
import { Fingerprint, X } from 'lucide-react'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { type Speaker } from '../api'

export default function ParticipantPicker({
  speakers,
  selected,
  onToggle,
  compact,
}: {
  speakers: Speaker[]
  selected: string[]
  onToggle: (name: string) => void
  compact?: boolean
}) {
  useLanguage()
  const [q, setQ] = useState('')
  const [open, setOpen] = useState(false)
  const boxRef = useRef<HTMLDivElement>(null)

  const anchorRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const box = boxRef.current
    const anchor = anchorRef.current
    const menu = menuRef.current
    if (!box || !anchor || !menu) return

    const positionMenu = () => {
      const bounds = box.getBoundingClientRect()
      menu.style.maxWidth = `${bounds.width}px`
      const left = Math.min(0, bounds.right - anchor.getBoundingClientRect().left - menu.offsetWidth)
      menu.style.left = `${left}px`
    }
    positionMenu()
    const observer = new ResizeObserver(positionMenu)
    observer.observe(box)
    observer.observe(menu)
    return () => observer.disconnect()
  })

  const picked = useMemo(
    () =>
      selected
        .map((n) => speakers.find((sp) => sp.name === n))
        .filter((sp): sp is Speaker => !!sp)
        .sort((a, b) => (b.sampleSeconds > 0 ? 1 : 0) - (a.sampleSeconds > 0 ? 1 : 0)),
    [speakers, selected],
  )

  const matches = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return speakers
      .filter((sp) => !selected.includes(sp.name))
      .filter((sp) =>
        !needle
          ? true
          : [sp.displayName, sp.name, sp.email, ...(sp.aliases ?? [])]
              .filter(Boolean)
              .some((k) => k.toLowerCase().includes(needle)),
      )
      .sort((a, b) => (b.sampleSeconds > 0 ? 1 : 0) - (a.sampleSeconds > 0 ? 1 : 0))
      .slice(0, 8)
  }, [speakers, selected, q])

  const add = (sp: Speaker) => {
    onToggle(sp.name)
    setQ('')
  }

  const size = compact ? 'px-2.5 py-1 text-xs' : 'px-3 py-1 text-[13px]'

  return (
    <div className="flex flex-wrap items-center gap-1.5" ref={boxRef}>
      {picked.map((sp) => (
        <span
          key={sp.id}
          title={sp.sampleSeconds > 0 ? ui("声纹 {0}s", sp.sampleSeconds.toFixed(1)) : ui("无声纹：识别为字母标签")}
          className={`mr-chip-in inline-flex items-center gap-1.5 rounded-full border border-accent-border bg-accent-soft font-medium text-accent transition-colors ${size}`}
        >
          <Fingerprint size={compact ? 11 : 12} className={sp.sampleSeconds > 0 ? '' : 'opacity-35'} />
          <span>{sp.displayName || sp.name}</span>
          <button
            type="button"
            onClick={() => onToggle(sp.name)}
            title={ui("移除")}
            aria-label={ui("移除 {0}", sp.displayName || sp.name)}
            className="rounded-full p-0.5 opacity-60 hover:bg-accent-soft-hover hover:opacity-100"
          >
            <X size={compact ? 10 : 11} />
          </button>
        </span>
      ))}

      <div className="relative" ref={anchorRef}>
        <input
          value={q}
          onChange={(e) => {
            setQ(e.target.value)
            setOpen(true)
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => setTimeout(() => setOpen(false), 150)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && matches.length > 0) add(matches[0])
            if (e.key === 'Escape') setOpen(false)
          }}
          placeholder={ui("+ 添加参会人")}
          aria-label={ui("添加参会人")}
          className={`w-28 rounded-full border border-dashed border-rule-strong bg-surface/80 text-ink outline-none transition-colors duration-200 placeholder:text-muted focus:border-accent focus:bg-surface ${size}`}
        />
        {open && matches.length > 0 && (
          <div ref={menuRef} className="mr-popover-in absolute left-0 top-full z-[100] mt-1.5 max-h-64 w-56 overflow-y-auto rounded-md bg-surface py-1 shadow-float">
            {matches.map((sp) => (
              <button
                type="button"
                key={sp.id}
                onMouseDown={(e) => {
                  e.preventDefault()
                  add(sp)
                }}
                className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-ink hover:bg-accent-soft hover:text-accent"
              >
                <Fingerprint size={12} className={sp.sampleSeconds > 0 ? 'text-accent' : 'text-rule-strong'} />
                <span className="min-w-0 flex-1 break-words font-medium">{sp.displayName || sp.name}</span>
                <span className="min-w-0 max-w-[50%] break-words text-right text-[11px] text-muted">{sp.name !== sp.displayName ? sp.name : ''}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
