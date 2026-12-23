import type { Comment, Segment } from './api'

// CommonMark refuses to close **bold** when the closer has a space before
// it (`**标题: **`) or sits between CJK punctuation and a letter
// (`**要点。**后续`) — both are everyday LLM output in Chinese minutes.
// Normalizing the spaces keeps the text valid Markdown, so rendering AND
// the copied/downloaded .md are fixed at once (code spans untouched).
export function normalizeBold(md: string): string {
  // Pair the delimiters up per line: a regex can't tell an opener from a
  // closer, so it would swallow the text sitting between two bold runs,
  // and `\s` would let a match span lines and eat list markers.
  const fixLine = (line: string): string => {
    const parts = line.split('**')
    if (parts.length < 3) return line
    const pairs = Math.floor((parts.length - 1) / 2)
    let out = parts[0]
    for (let i = 0; i < pairs; i++) {
      const body = parts[i * 2 + 1]
      const after = parts[i * 2 + 2]
      const trimmed = body.trim()
      if (!trimmed) {
        out += `**${body}**${after}`
        continue
      }
      // A closer glued to a word (CJK especially) needs a space to count.
      const gap = /^[^\s\p{P}]/u.test(after) ? ' ' : ''
      out += `**${trimmed}**${gap}${after}`
    }
    if ((parts.length - 1) % 2 === 1) out += `**${parts[parts.length - 1]}`
    return out
  }
  return md
    .split(/(```[\s\S]*?```|`[^`\n]*`)/g)
    .map((part, i) => (i % 2 === 1 ? part : part.split('\n').map(fixLine).join('\n')))
    .join('')
}


// Quotes and `occ:N` anchors are captured from the RENDERED summary, but the
// exported file is the Markdown source — so `**bold**`, `### ` and blank-line
// paragraph breaks sit between the two. projectMarkdown walks the source and
// emits the text a reader (and therefore a DOM selection) actually sees,
// keeping a map from each projected character back to its source offset, so a
// match can be spliced straight into the Markdown.
function projectMarkdown(md: string): { plain: string; map: number[] } {
  const plain: string[] = []
  const map: number[] = []
  let i = 0
  let atLineStart = true
  const pushSpace = () => {
    if (plain.length && plain[plain.length - 1] === ' ') return
    plain.push(' ')
    map.push(i)
  }
  while (i < md.length) {
    const ch = md[i]
    if (atLineStart) {
      const rest = md.slice(i)
      // At most ONE marker per line: in `### 9. Title` the `9.` is literal
      // text the heading renders, not an ordered-list marker.
      const m = rest.match(/^([ \t]*)(#{1,6}[ \t]+|[-*+][ \t]+|\d+\.[ \t]+|>[ \t]*)/)
      if (m) {
        i += m[0].length
        atLineStart = false
        continue
      }
      const lead = rest.match(/^[ \t]+/)
      if (lead) {
        i += lead[0].length
        continue
      }
      atLineStart = false
      continue
    }
    if (ch === '\n') {
      pushSpace()
      i++
      atLineStart = true
      continue
    }
    if (/\s/.test(ch)) {
      pushSpace()
      i++
      continue
    }
    if (md.startsWith('**', i) || md.startsWith('__', i) || md.startsWith('~~', i)) {
      i += 2
      continue
    }
    if (ch === '`' || ch === '|') {
      i++
      continue
    }
    if (ch === '[') {
      // [text](url) reads as just `text`.
      const close = md.indexOf('](', i)
      if (close > -1) {
        const end = md.indexOf(')', close)
        if (end > -1 && md.slice(i, end).indexOf('\n') === -1) {
          for (let k = i + 1; k < close; k++) {
            plain.push(md[k])
            map.push(k)
          }
          i = end + 1
          continue
        }
      }
    }
    plain.push(ch)
    map.push(i)
    i++
  }
  return { plain: plain.join(''), map }
}

const normWs = (s: string): string => s.replace(/\s+/g, ' ').trim()

// New batches record the selected occurrences explicitly, even when every
// extra match was unchecked. Older single corrections did not record a scope.
// Transcript deletions are offered for the minutes, but require an explicit opt-in.
export function additionalSummaryMatches(md: string, comments: Comment[]): Comment[] {
  const extra: Comment[] = []
  const singles = comments.filter(c => !c.applied && c.quote && !c.revisionGroupId && (
    c.kind === 'rewrite' || (c.kind === 'delete' && c.target === 'transcript')
  ))
  if (!singles.length) return extra
  const { plain } = projectMarkdown(normalizeBold(md))
  for (const c of singles) {
    // An explicit summary correction always wins. Don't guess between conflicting corrections.
    if (comments.some(other => other !== c && !other.applied && other.kind !== 'comment' && other.quote === c.quote
      && (other.target === 'summary' || c.target === 'transcript'))) continue
    const quote = normWs(c.quote)
    if (!quote) continue
    const count = plain.split(quote).length - 1
    const position = c.target === 'summary' ? Number(c.anchor?.split(':')[1] || 0) : -1
    if (position >= count) continue
    for (let n = 0; n < count; n++) {
      if (n !== position) extra.push({ ...c, target: 'summary', anchor: 'occ:' + n })
    }
  }
  return extra
}

export type BatchMatch = { key: string; target: 'transcript' | 'summary'; anchor: string; before: string; after: string }

export function findBatchMatches(quote: string, originTarget: string, originAnchor: string,
  segments: Segment[], summaryText: string, comments: Comment[]): BatchMatch[] {
  const items: BatchMatch[] = []
  if (!quote) return items
  const used = new Set(comments.filter(c => c.quote === quote && c.kind !== 'comment' && (!c.applied || c.target === 'transcript')).map(c => c.anchor))
  if (originAnchor) used.add(originAnchor)
  const find = (target: BatchMatch['target'], text: string, segmentID?: number) => {
    let n = 0
    for (let i = text.indexOf(quote); i >= 0; i = text.indexOf(quote, i + quote.length), n++) {
      const anchor = target === 'summary' ? 'occ:' + n : segmentAnchor(segmentID!, n)
      if (used.has(anchor) || (!originAnchor && originTarget === target && !n)) continue
      items.push({ key: anchor, target, anchor,
        before: (i > 25 ? '…' : '') + text.slice(Math.max(0, i - 25), i),
        after: text.slice(i + quote.length, i + quote.length + 25) + (i + quote.length + 25 < text.length ? '…' : ''),
      })
    }
  }
  find('summary', summaryText)
  for (const s of segments) find('transcript', s.text, s.id)
  return items
}

export function segmentAnchor(id: number, n: number) {
  return 'seg:' + id + (n ? ':occ:' + n : '')
}

// Use the original segment for all offsets so replacement text containing
// the same word does not get corrected twice.
export function segmentPieces(text: string, hits: Comment[]): Array<string | Comment> {
  const edits = hits.map(c => ({
    c, at: locateOccurrence(text, c.quote, Number(c.anchor?.split(':occ:')[1] || 0)),
  })).sort((a, b) => a.at - b.at)
  const parts: Array<string | Comment> = []
  let from = 0
  for (const { c, at } of edits) {
    if (at < from) continue
    parts.push(text.slice(from, at), c)
    from = at + c.quote.length
  }
  parts.push(text.slice(from))
  return parts
}

function locateOccurrence(plain: string, needle: string, want: number): number {
  let idx = -1
  let from = 0
  for (let n = 0; n <= want; n++) {
    idx = plain.indexOf(needle, from)
    if (idx === -1) break
    from = idx + needle.length
  }
  return idx
}

// normalizeBold changes whitespace only. Restore offsets so a correction never
// reflows other lines in the stored document (including fenced text).
function sourceOffsets(original: string, normalized: string, map: number[]) {
  if (original === normalized) return map
  const offsets: number[] = []
  let j = 0
  for (let i = 0; i < normalized.length; i++) {
    if (/\s/.test(normalized[i])) continue
    while (j < original.length && /\s/.test(original[j])) j++
    offsets[i] = j++
  }
  // The start/end of a trimmed selection are never whitespace.
  return map.map(i => offsets[i])
}

function spliceRevision(md: string, start: number, end: number, replacement: string): string {
  const from = md.lastIndexOf('\n', start - 1) + 1
  const next = md.indexOf('\n', end)
  const to = next < 0 ? md.length : next
  let left = md.slice(from, start)
  let right = md.slice(end, to)
  const selected = md.slice(start, end)
  // Only trim delimiters touching the selection. Cleaning the whole line
  // could shift the source offsets of earlier edits or strip unrelated bold.
  for (const marker of ['**', '__', '~~', '`']) {
    const opens = left.endsWith(marker)
    const closes = right.startsWith(marker)
    if (opens && closes && !replacement) {
      left = left.slice(0, -marker.length)
      right = right.slice(marker.length)
    } else if (opens !== closes && (selected.split(marker).length - 1) % 2) {
      if (opens) left = left.slice(0, -marker.length)
      if (closes) right = right.slice(marker.length)
    }
  }
  const line = left + replacement + right
  if (!replacement) {
    if (/^\s*(?:[-*+]|#{1,6}|\d+\.)?\s*$/.test(line)) return md.slice(0, from) + md.slice(to + 1)
  }
  return md.slice(0, from) + line + md.slice(to)
}

// Fold the rewrite/delete revisions into the Markdown source. Returns the
// revisions it could not place so the caller can say so instead of handing
// over a file that is quietly missing them.
export function applySummaryRevisions(md: string, comments: Comment[]): { text: string; unapplied: Comment[] } {
  // Match the normalized source used by the on-screen Markdown renderer.
  const normalized = normalizeBold(md)
  const { plain, map: projected } = projectMarkdown(normalized)
  const map = sourceOffsets(md, normalized, projected)
  const edits: { start: number; end: number; text: string; comment: Comment }[] = []
  const unapplied: Comment[] = []
  for (const c of comments) {
    if (c.applied || c.target !== 'summary' || !c.quote) continue
    if (c.kind !== 'rewrite' && c.kind !== 'delete') continue
    const needle = normWs(c.quote)
    if (!needle) continue
    const want = c.anchor?.startsWith('occ:') ? parseInt(c.anchor.slice(4)) || 0 : 0
    const at = locateOccurrence(plain, needle, want)
    if (at === -1) {
      unapplied.push(c)
      continue
    }
    edits.push({ start: map[at], end: map[at + needle.length - 1] + 1, text: c.kind === 'delete' ? '' : c.body, comment: c })
  }
  // Splice back-to-front so earlier offsets stay valid; skip overlaps.
  edits.sort((a, b) => b.start - a.start)
  let out = md
  let lastStart = Infinity
  for (const e of edits) {
    if (e.end > lastStart) {
      unapplied.push(e.comment)
      continue
    }
    out = spliceRevision(out, e.start, e.end, e.text)
    lastStart = e.start
  }
  // Never return partially redacted text when a revision could not be applied.
  return { text: unapplied.length ? '' : out, unapplied }
}

export type CommentLocation = {
  line?: number
  endLine?: number
  anchorLine?: string
}

function lineNumberAt(text: string, offset: number): number {
  let line = 1
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === '\n') line++
  }
  return line
}

// Map anchored comments to exact 1-based line numbers in the post-script summary
// (or their referenced transcript line), so the model edits only the anchored
// occurrence instead of replacing identical names/phrases globally.
export function locateCommentLines(
  originalMd: string,
  postScriptMd: string,
  comments: Comment[],
  segments: Segment[] = [],
): Record<string, CommentLocation> {
  const locations: Record<string, CommentLocation> = {}
  const md = postScriptMd || originalMd
  if (!md) return locations

  const normalized = normalizeBold(md)
  const { plain, map: projected } = projectMarkdown(normalized)
  const map = sourceOffsets(md, normalized, projected)
  const mdLines = md.split('\n')

  const origNormalized = originalMd && originalMd !== md ? normalizeBold(originalMd) : normalized
  const origProjected = originalMd && originalMd !== md ? projectMarkdown(origNormalized) : { plain, map: projected }
  const origMap = originalMd && originalMd !== md ? sourceOffsets(originalMd, origNormalized, origProjected.map) : map
  const origLines = originalMd ? originalMd.split('\n') : mdLines

  const resolveIn = (
    src: string,
    srcPlain: string,
    srcMap: number[],
    srcLines: string[],
    needle: string,
    want: number,
  ): CommentLocation | null => {
    const at = locateOccurrence(srcPlain, needle, want)
    if (at === -1) return null
    const startOffset = srcMap[at]
    const endOffset = srcMap[at + needle.length - 1]
    if (startOffset === undefined || endOffset === undefined) return null
    const line = lineNumberAt(src, startOffset)
    const endLine = lineNumberAt(src, endOffset)
    const anchorLine = srcLines.slice(line - 1, endLine).join('\n')
    return endLine > line ? { line, endLine, anchorLine } : { line, anchorLine }
  }

  const segById = new Map(segments.map(s => [s.id, s]))

  for (const c of comments) {
    if (c.applied || c.kind !== 'comment' || !c.quote) continue
    if (c.target === 'summary') {
      const needle = normWs(c.quote)
      if (!needle) continue
      const want = c.anchor?.startsWith('occ:') ? parseInt(c.anchor.slice(4)) || 0 : 0
      // When script edits modified earlier lines, match in originalMd first to
      // preserve the exact occurrence context, then map back to postScriptMd.
      const direct = resolveIn(md, plain, map, mdLines, needle, want)
      if (originalMd === md) {
        if (direct) locations[c.id] = direct
        continue
      }
      const origLoc = resolveIn(originalMd, origProjected.plain, origMap, origLines, needle, want)
      if (origLoc?.anchorLine) {
        const exactIdx = mdLines.indexOf(origLoc.anchorLine)
        if (exactIdx >= 0) {
          locations[c.id] = { line: exactIdx + 1, anchorLine: mdLines[exactIdx] }
          continue
        }
      }
      if (direct) locations[c.id] = direct
      else if (origLoc?.anchorLine) locations[c.id] = { anchorLine: origLoc.anchorLine }
    } else if (c.target === 'transcript' && c.anchor?.startsWith('seg:')) {
      const segId = parseInt(c.anchor.slice(4))
      const seg = segById.get(segId)
      if (seg) {
        const prefix = seg.speaker ? `${seg.speaker}: ` : ''
        locations[c.id] = { anchorLine: prefix + seg.text }
      }
    }
  }
  return locations
}
