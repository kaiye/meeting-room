import { ui, useLanguage } from '../i18n'
// 参会人选择器：已选成员以柔和冰蓝声纹胶囊展示，其余通过模糊搜索添加。
import { ChevronDown, ChevronUp, Fingerprint, X } from 'lucide-react'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { type Speaker } from '../api'

export default function ParticipantPicker({
  speakers,
  selected,
  onToggle,
  compact,
  live,
}: {
  speakers: Speaker[]
  selected: string[]
  onToggle: (name: string) => void
  compact?: boolean
  live?: boolean
}) {
  useLanguage()
  const [q, setQ] = useState('')
  const [open, setOpen] = useState(false)
  const boxRef = useRef<HTMLDivElement>(null)

  const anchorRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const chipsRef = useRef<HTMLDivElement>(null)
  const previous = useRef(selected)
  const [overflow, setOverflow] = useState<'up' | 'down' | null>(null)

  useLayoutEffect(() => {
    const chips = chipsRef.current
    if (!live || !chips) return
    const update = () => {
      const remaining = chips.scrollHeight - chips.clientHeight
      setOverflow(remaining <= 1 ? null : chips.scrollTop >= remaining - 1 ? 'up' : 'down')
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(chips)
    chips.addEventListener('scroll', update)
    return () => {
      observer.disconnect()
      chips.removeEventListener('scroll', update)
    }
  }, [live, speakers, selected])

  useLayoutEffect(() => {
    // Scroll just the roster. Jumping the page would disturb the live transcript.
    const chips = chipsRef.current
    if (live && chips) {
      const added = selected.find((name) => !previous.current.includes(name))
      const chip = Array.from(chips.querySelectorAll<HTMLElement>('[data-name]')).find((el) => el.dataset.name === added)
      if (chip) {
        const bottom = chip.offsetTop + chip.offsetHeight
        if (bottom > chips.scrollTop + chips.clientHeight) chips.scrollTop = bottom - chips.clientHeight
        if (chip.offsetTop < chips.scrollTop) chips.scrollTop = chip.offsetTop
      }
    }
    previous.current = selected
  }, [live, selected])

  useLayoutEffect(() => {
    const box = boxRef.current
    const anchor = anchorRef.current
    const menu = menuRef.current
    if (!box || !anchor || !menu) return

    const positionMenu = () => {
      const bounds = box.getBoundingClientRect()
      menu.style.maxWidth = `${bounds.width}px`
      const rect = anchor.getBoundingClientRect()
      const left = Math.min(0, bounds.right - rect.left - menu.offsetWidth)
      if (live) menu.style.maxHeight = Math.min(256, window.innerHeight - rect.bottom - 36) + 'px'
      menu.style.left = `${left}px`
    }
    positionMenu()
    const observer = new ResizeObserver(positionMenu)
    observer.observe(box)
    observer.observe(menu)
    window.addEventListener('resize', positionMenu)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', positionMenu)
    }
  })

  const picked = useMemo(
    () =>
      selected
        .map((name) => {
          const sp = speakers.find((s) => s.name === name) ?? speakers.find((s) => s.aliases?.includes(name))
          return { name, displayName: sp?.displayName || name, sampleSeconds: sp?.sampleSeconds ?? 0, usableCount: sp?.usableCount ?? 0 }
        })
        .sort((a, b) => (b.usableCount > 0 ? 1 : 0) - (a.usableCount > 0 ? 1 : 0)),
    [speakers, selected],
  )

  const matches = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return speakers
      .filter((sp) => !selected.includes(sp.name) && !sp.aliases?.some((alias) => selected.includes(alias)))
      .filter((sp) =>
        !needle
          ? true
          : [sp.displayName, sp.name, sp.email, ...(sp.aliases ?? [])]
              .filter(Boolean)
              .some((k) => k.toLowerCase().includes(needle)),
      )
      .sort((a, b) => (b.usableCount > 0 ? 1 : 0) - (a.usableCount > 0 ? 1 : 0))
      .slice(0, 8)
  }, [speakers, selected, q])

  const add = (sp: Speaker) => {
    onToggle(sp.name)
    setQ('')
  }

  const scrollLabel = overflow === 'up' ? ui("回到参会人名单顶部") : ui("查看更多参会人")
  const size = compact ? 'px-2.5 py-1 text-xs' : 'px-3 py-1 text-[13px]'

  return (
    <div className={live ? 'flex min-w-0 flex-1 items-start gap-2' : 'flex flex-wrap items-center gap-1.5'} ref={boxRef}>
      <div ref={chipsRef} className={live ? 'custom-scrollbar relative flex max-h-[58px] min-w-0 flex-wrap gap-1.5 overflow-y-auto empty:hidden' : 'contents'}>
        {picked.map((sp) => (
          <span
            key={sp.name}
            data-name={sp.name}
            title={sp.usableCount > 0 ? ui("声纹 {0}s", sp.sampleSeconds.toFixed(1)) : ui("无声纹：识别为字母标签")}
            className={`mr-chip-in inline-flex max-w-full items-center gap-1.5 rounded-full border border-accent-border bg-accent-soft font-medium text-accent transition-colors ${size}`}
          >
            {sp.usableCount > 0 && <Fingerprint size={compact ? 11 : 12} />}
            <span className="truncate" title={sp.name}>{sp.displayName}</span>
            <button
              type="button"
              onClick={() => onToggle(sp.name)}
              title={ui("移除")}
              aria-label={ui("移除 {0}", sp.displayName || sp.name)}
              className="shrink-0 rounded-full p-0.5 opacity-60 hover:bg-accent-soft-hover hover:opacity-100"
            >
              <X size={compact ? 10 : 11} />
            </button>
          </span>
        ))}
      </div>

      {live && overflow && (
        <button
          type="button"
          title={scrollLabel}
          aria-label={scrollLabel}
          className="mr-pane-btn shrink-0 self-center"
          onClick={() => {
            const chips = chipsRef.current
            if (chips) chips.scrollTop = overflow === 'up' ? 0 : chips.scrollTop + chips.clientHeight + 6
          }}
        >
          {overflow === 'up' ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
        </button>
      )}
      <div className="relative shrink-0" ref={anchorRef}>
        <input
          value={q}
          onChange={(e) => {
            setQ(e.target.value)
            setOpen(true)
          }}
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter' && open && matches.length > 0) add(matches[0])
            if (e.key === 'Escape') setOpen(false)
          }}
          placeholder={ui("+ 添加参会人")}
          aria-label={ui("添加参会人")}
          className={`${live ? 'w-32' : 'w-28'} rounded-full border border-dashed border-rule-strong bg-surface/80 text-ink outline-none transition-colors duration-200 placeholder:text-muted focus:border-accent focus:bg-surface ${size}`}
        />
        {open && (live || matches.length > 0) && (
          <div ref={menuRef} className="mr-popover-in absolute left-0 top-full z-[100] mt-1.5 max-h-64 w-56 overflow-y-auto rounded-md bg-surface py-1 shadow-float">
            {matches.length === 0 && (
              <p className="px-3 py-2 text-xs text-muted">{speakers.length ? ui("没有匹配的成员") : ui("还没有成员，可在会议转录中标注说话人或新建成员。")}</p>
            )}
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
                {sp.usableCount > 0 ? <Fingerprint size={12} className="text-accent" /> : <span className="w-3" />}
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
