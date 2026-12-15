import { fmtTs } from '../api'
import { ui } from '../i18n'
import { sampleReason } from '../voiceprint'

const reasons = {
  matched: '声纹匹配',
  continuity: '分数接近，沿用上一位说话人',
  ambiguous: '分数接近，保留字母标签',
  below_threshold: '未超过匹配门槛',
  no_sample: '有效音频不足',
  no_references: '没有参考声纹',
}

const actions = {
  skipped: '未传入',
  filtered: '部分样本已过滤',
  reduced: '降低权重',
  fallback: '保留使用',
  preferred_clean: '优先使用清晰样本',
}

type Note = { name: string; action: keyof typeof actions; reason: string }

export function VoiceprintNotes({ notes }: { notes?: Note[] }) {
  if (!Array.isArray(notes) || !notes.length) return null
  return (
    <ul className="space-y-1 border-t border-rule-soft px-3 py-2 text-xs text-muted [overflow-wrap:anywhere]">
      {notes.map((note, i) => (
        <li key={i}>
          <span className="font-medium text-ink">{note.name}</span>
          {' · '}{ui(actions[note.action] ?? note.action)}{' · '}{sampleReason(note.reason)}
        </li>
      ))}
    </ul>
  )
}

type Decisions = {
  threshold: number
  margin: number
  maxGapMs: number
  clusters: {
    label: string
    start: number
    speaker: string
    reason: keyof typeof reasons
    scores: Record<string, number>
  }[]
}

export default function VoiceprintDebug({ data, offsetMs, previous, names, sampleCounts }: {
  data: Decisions
  offsetMs: number
  previous?: string
  names?: string[]
  sampleCounts?: number[]
}) {
  const fused = Array.isArray(names) ? names.flatMap((name, i) => {
    const count = sampleCounts?.[i] ?? 0
    return count > 1 ? [`${name} × ${count}`] : []
  }) : []
  return (
    <div className="border-t border-rule-soft px-3 py-2 text-xs">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-muted">
        <span className="font-medium text-ink">{ui('声纹匹配')}</span>
        <span>{ui('相似度 > {0}', data.threshold)}</span>
        <span>{ui('分差 ≤ {0} 且间隔 ≤ {1} 秒时参考上一位', data.margin, data.maxGapMs / 1000)}</span>
        {previous && <span>{ui('上一位说话人 {0}', previous)}</span>}
      </div>
      {fused.length > 0 && (
        <div className="mt-1 text-muted [overflow-wrap:anywhere]">{ui('融合样本')} · {fused.join(' · ')}</div>
      )}
      <ol className="custom-scrollbar mt-1 max-h-64 divide-y divide-rule-soft overflow-y-auto [overflow-wrap:anywhere]">
        {data.clusters.map((cluster, i) => {
          const ranked = Object.entries(cluster.scores ?? {}).sort((a, b) => b[1] - a[1])
          const named = cluster.reason === 'matched' || cluster.reason === 'continuity'
          return (
            <li key={i} className="py-1.5">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <span className="mr-tabular text-muted">{fmtTs(offsetMs + Math.round(cluster.start * 1000))}</span>
                <strong className="font-semibold text-ink">{named ? cluster.label + ' → ' : ''}{cluster.speaker}</strong>
                <span className="text-ink-2">{ui(reasons[cluster.reason] ?? cluster.reason)}</span>
              </div>
              {ranked.length > 0 && (
                <div className="mr-tabular mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted">
                  {ranked.map(([name, score]) => (
                    <span key={name} className={named && name === cluster.speaker ? 'font-medium text-accent' : ''}>
                      {name} {score.toFixed(4)}
                    </span>
                  ))}
                </div>
              )}
            </li>
          )
        })}
      </ol>
    </div>
  )
}
