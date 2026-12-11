// 会议纪要 QuickLook 预览弹窗：支持渲染预览与 Markdown 源码切换、复制及下载 .md 文件。
import { Check, Code2, Copy, Download, Eye, FileCode2, X } from 'lucide-react'
import { marked } from 'marked'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { normalizeBold } from '../summaryRevisions'
import { useSlidingIndicator } from './useSlidingIndicator'

function defaultFileName(title: string): string {
  const safe = (title || '会议纪要').trim().replace(/[\\/:*?"<>|]/g, '_')
  return safe.toLowerCase().endsWith('.md') ? safe : `${safe}.md`
}

const EXIT_MS = 150

export default function SummaryPreviewModal({
  meetingTitle,
  markdown,
  onClose,
}: {
  meetingTitle: string
  markdown: string
  onClose: () => void
}) {
  const [closing, setClosing] = useState(false)
  const closeTimerRef = useRef<number | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  const [previewMode, setPreviewMode] = useState<'rendered' | 'source'>('rendered')
  const [previewCopied, setPreviewCopied] = useState(false)

  const previewSlider = useSlidingIndicator(previewMode)
  const resolvedFileName = useMemo(() => defaultFileName(meetingTitle), [meetingTitle])

  const requestClose = useCallback(() => {
    if (closeTimerRef.current !== null) return
    setClosing(true)
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null
      onCloseRef.current()
    }, EXIT_MS)
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') requestClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [requestClose])

  useEffect(
    () => () => {
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current)
    },
    [],
  )

  const mdBytes = useMemo(() => new Blob([markdown]).size, [markdown])
  const mdSizeLabel = mdBytes >= 1024 ? `${(mdBytes / 1024).toFixed(1)}\u00A0KB` : `${mdBytes}\u00A0B`
  const renderedHtml = useMemo(() => marked.parse(normalizeBold(markdown || ''), { async: false }) as string, [markdown])

  const handleCopyMarkdown = () => {
    navigator.clipboard.writeText(markdown)
    setPreviewCopied(true)
    window.setTimeout(() => setPreviewCopied(false), 1600)
  }

  const handleDownloadMarkdown = () => {
    const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = resolvedFileName
    a.click()
    URL.revokeObjectURL(url)
  }

  return (
    <div
      className={`${closing ? 'mr-backdrop-out' : 'mr-backdrop-in'} fixed inset-0 z-[400] grid place-items-center bg-[var(--color-backdrop)] p-4 backdrop-blur-[3px]`}
      onMouseDown={requestClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`预览 ${resolvedFileName}`}
        className={`${closing ? 'mr-modal-out' : 'mr-modal-in'} relative flex h-[min(82vh,760px)] w-full max-w-3xl flex-col overflow-hidden rounded-xl bg-surface shadow-float`}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-center gap-2.5 border-b border-rule-soft px-5 py-3.5">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-sm bg-accent-soft text-accent">
            <FileCode2 size={16} />
          </span>

          <div className="min-w-0 flex-1">
            <div className="truncate font-display text-sm font-semibold text-ink">{resolvedFileName}</div>
            <div className="mr-tabular text-[11px] text-muted">{mdSizeLabel}</div>
          </div>

          <div ref={previewSlider.containerRef} className="mr-seg-dock gap-0.5 text-xs" role="group" aria-label="预览模式">
            <span
              aria-hidden="true"
              className="mr-seg-indicator"
              style={{
                width: previewSlider.indicator.w,
                transform: `translateX(${previewSlider.indicator.x}px)`,
                opacity: previewSlider.indicator.ready ? 1 : 0,
              }}
            />
            <button
              ref={previewSlider.registerItem('rendered')}
              type="button"
              onClick={() => setPreviewMode('rendered')}
              className={`mr-seg-btn px-3 py-1 ${previewMode === 'rendered' ? 'text-accent' : 'text-muted hover:text-ink'}`}
            >
              <Eye size={12} /> 渲染预览
            </button>
            <button
              ref={previewSlider.registerItem('source')}
              type="button"
              onClick={() => setPreviewMode('source')}
              className={`mr-seg-btn px-3 py-1 ${previewMode === 'source' ? 'text-accent' : 'text-muted hover:text-ink'}`}
            >
              <Code2 size={12} /> 源码
            </button>
          </div>

          <button
            type="button"
            onClick={handleCopyMarkdown}
            title="复制 Markdown 原文"
            aria-label="复制 Markdown 原文"
            className="mr-icon-btn h-8 w-8 shrink-0"
          >
            {previewCopied ? <Check size={14} className="text-success" /> : <Copy size={14} />}
          </button>

          <button
            type="button"
            onClick={handleDownloadMarkdown}
            title="下载 .md 文件"
            aria-label="下载 .md 文件"
            className="mr-icon-btn h-8 w-8 shrink-0"
          >
            <Download size={14} />
          </button>

          <button
            type="button"
            onClick={requestClose}
            title="关闭弹窗"
            aria-label="关闭弹窗"
            className="mr-icon-btn h-8 w-8 shrink-0"
          >
            <X size={15} />
          </button>
        </div>

        <div className="custom-scrollbar min-h-0 flex-1 overflow-y-auto bg-surface">
          {previewMode === 'rendered' ? (
            <div
              key="view-rendered"
              className="mr-slide-right-in mr-prose prose prose-sm mx-auto px-10 py-8 prose-table:text-xs"
              dangerouslySetInnerHTML={{ __html: renderedHtml }}
            />
          ) : (
            <pre
              key="view-source"
              className="mr-slide-left-in whitespace-pre-wrap break-words px-8 py-6 font-mono text-xs leading-relaxed text-ink"
            >
              {markdown}
            </pre>
          )}
        </div>
      </div>
    </div>
  )
}
