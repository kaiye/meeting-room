import { ui, useLanguage } from '../i18n'
import { X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'

const EXIT_MS = 150

export default function Modal({
  title,
  headerAction,
  closeLabel = ui("关闭弹窗"),
  children,
  footer,
  onClose,
  wide,
}: {
  headerAction?: ReactNode
  closeLabel?: string
  title: string
  children: ReactNode
  footer?: ReactNode
  onClose: () => void
  wide?: boolean
}) {
  useLanguage()
  const [closing, setClosing] = useState(false)
  const timerRef = useRef<number | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  const requestClose = useCallback(() => {
    if (closing) return
    const reduced = typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (reduced) {
      onCloseRef.current()
      return
    }
    setClosing(true)
    timerRef.current = window.setTimeout(() => {
      onCloseRef.current()
    }, EXIT_MS)
  }, [closing])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') requestClose()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
    }
  }, [requestClose])

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current)
    }
  }, [])

  return (
    <div
      className={`${closing ? 'mr-backdrop-out' : 'mr-backdrop-in'} fixed inset-0 z-[400] grid place-items-center bg-[var(--color-backdrop)] p-4 backdrop-blur-[3px]`}
      onMouseDown={requestClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={`${closing ? 'mr-modal-out' : 'mr-modal-in'} flex max-h-[86vh] w-full ${wide ? 'max-w-2xl' : 'max-w-md'} flex-col overflow-hidden rounded-xl bg-surface shadow-float`}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between border-b border-rule-soft px-6 py-4">
          <h2 className="font-display text-base font-semibold tracking-[-0.015em] text-ink">{title}</h2>
          <div className="ml-auto flex items-center gap-3">{headerAction}
          <button
            type="button"
            onClick={requestClose}
            aria-label={closeLabel}
            className="mr-icon-btn h-8 w-8"
          >
            <X size={15} />
          </button>
          </div>
        </div>
        <div className="custom-scrollbar min-h-0 flex-1 overflow-y-auto px-6 py-5">{children}</div>
        {footer && (
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-rule-soft bg-surface-raised/80 px-6 py-4">
            {footer}
          </div>
        )}
      </div>
    </div>
  )
}
