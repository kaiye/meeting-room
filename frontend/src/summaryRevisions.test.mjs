import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import ts from 'typescript'

// Use the existing compiler so this test also runs on Node versions without
// native TypeScript support. The module has no runtime imports.
const source = readFileSync(new URL('./summaryRevisions.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ESNext },
})
const { applySummaryRevisions, findBatchMatches, additionalSummaryMatches, locateCommentLines, segmentPieces } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)

const revision = (kind, quote, body = '', anchor = 'occ:0') => ({
  id: `${kind}:${quote}`, target: 'summary', kind, quote, body, anchor,
})

test('overlapping deletion is reported instead of silently omitted', () => {
  const deletion = revision('delete', 'Example Person, phone 555-0100')
  const rewrite = revision('rewrite', '555-0100', '555-0199')
  for (const comments of [[deletion, rewrite], [rewrite, deletion]]) {
    const result = applySummaryRevisions('Contact: Example Person, phone 555-0100', comments)
    assert.ok(result.unapplied.includes(deletion))
    assert.equal(result.text, '', 'conflicts must not expose partially redacted text')
  }
})

test('non-overlapping edits honor repeated occurrence anchors', () => {
  const result = applySummaryRevisions('### Example\n\nAlice met Alice.\n\n**Delete me**', [
    revision('rewrite', 'Alice', 'Bob', 'occ:1'),
    revision('delete', 'Delete me'),
  ])
  assert.match(result.text, /Alice met Bob/)
  assert.doesNotMatch(result.text, /Delete me/)
  assert.equal(result.unapplied.length, 0)
})

test('deletion matches the same normalized bold text shown on screen', () => {
  const result = applySummaryRevisions('**项目：**完成', [revision('delete', '项目： 完成')])
  assert.equal(result.unapplied.length, 0)
  assert.doesNotMatch(result.text, /项目|完成/)
})

test('the original UATS correction also covers later Markdown matches, with an opt-out', () => {
  const md = '目前 QA 会在 UATS 平台测试。\n\n由 **UATS** 执行。'
  const first = revision('rewrite', 'UATS', 'UI Test')
  const extras = additionalSummaryMatches(md, [first])
  assert.deepEqual(extras.map(c => c.anchor), ['occ:1'])
  assert.equal(applySummaryRevisions(md, [first, ...extras]).text, '目前 QA 会在 UI Test 平台测试。\n\n由 **UI Test** 执行。')
  assert.deepEqual(additionalSummaryMatches(md, [{ ...first, revisionGroupId: 'explicit' }]), [])
  assert.deepEqual(additionalSummaryMatches(md, [{ ...first, applied: true }]), [])
  assert.equal(applySummaryRevisions(md, [{ ...first, applied: true }]).text, md)
})

test('transcript edits respect explicit scope and only offer exact matches in the summary', () => {
  const md = '由 **UATS** 执行。'
  const transcript = { ...revision('rewrite', 'UATS', 'UI Test', 'seg:7'), target: 'transcript' }
  assert.equal(applySummaryRevisions(md, additionalSummaryMatches(md, [transcript])).text, '由 **UI Test** 执行。')
  assert.deepEqual(additionalSummaryMatches(md, [{ ...transcript, revisionGroupId: 'opt-out' }]), [])
  const deletion = { ...transcript, kind: 'delete', body: '删除' }
  assert.equal(applySummaryRevisions(md, [deletion]).text, md)
  assert.equal(applySummaryRevisions(md, additionalSummaryMatches(md, [deletion])).text, '由  执行。')
  assert.deepEqual(additionalSummaryMatches('其他内容', [deletion]), [])
})

test('batch matches include every occurrence in one segment and are not capped at 30', () => {
  const segments = [{ id: 7, text: 'UATS 和 UATS' }, { id: 8, text: 'UATS '.repeat(32) }]
  const matches = findBatchMatches('UATS', 'summary', 'occ:1', segments, 'UATS 和 UATS', [])
  assert.equal(matches.length, 35)
  assert.deepEqual(matches.slice(0, 3).map(m => m.anchor), ['occ:0', 'seg:7', 'seg:7:occ:1'])
  const edit = revision('rewrite', 'UATS', 'UI Test', 'seg:7:occ:1')
  assert.deepEqual(segmentPieces(segments[0].text, [edit]), ['UATS 和 ', edit, ''])
})

test('changing one line preserves unrelated Markdown, whitespace, and code', () => {
  const prefix = '**标签：**原样保留\n\n\n```text\n  **\n*\n```\n'
  const result = applySummaryRevisions(prefix + '- **旧项**\nUATS', [
    revision('delete', '旧项'), revision('rewrite', 'UATS', 'UI Test'),
  ])
  assert.equal(result.text, prefix + 'UI Test')
})

test('revisions across emphasized labels leave adjacent formatting and earlier edits intact', () => {
  const md = '**UATS** 和 **原时间**：下午'
  const time = revision('rewrite', '原时间：下午', '时间：上午')
  const result = applySummaryRevisions(md, [revision('rewrite', 'UATS', 'UI Test'), time])
  assert.equal(result.text, '**UI Test** 和 时间：上午')
  assert.equal(applySummaryRevisions(md, [revision('delete', '原时间：下午')]).text, '**UATS** 和 ')
})

test('missing quotes are reported', () => {
  const missing = revision('delete', 'outdated text')
  const result = applySummaryRevisions('new summary', [missing])
  assert.deepEqual(result.unapplied, [missing])
  assert.equal(result.text, '', 'unmatched deletions must not expose the original text')
})

test('anchored summary comments resolve to their exact line instead of ambiguous global quotes', () => {
  const md = [
    '# Game Maker Weekly 会议纪要',
    '- **参会人员**：井依璞、钟奇峰、杨斌',
    '## 行动项',
    '- 任务 A：井依璞负责跟进',
    '- 任务 B：井依璞负责验收',
  ].join('\n')
  const c = { ...revision('comment', '井依璞', '钟奇峰', 'occ:2'), id: 'c-task-b' }
  const locs = locateCommentLines(md, md, [c])
  assert.deepEqual(locs['c-task-b'], {
    line: 5,
    anchorLine: '- 任务 B：井依璞负责验收',
  })
})

test('anchored summary comments track their line after earlier script deletions', () => {
  const original = [
    '# 纪要',
    '删除这一行',
    '- 参会人员：井依璞、钟奇峰',
    '- 任务 B：井依璞负责验收',
  ].join('\n')
  const del = revision('delete', '删除这一行', '删除', 'occ:0')
  const comment = { ...revision('comment', '井依璞', '钟奇峰', 'occ:1'), id: 'c-after-del' }
  const { text } = applySummaryRevisions(original, [del, comment])
  const locs = locateCommentLines(original, text, [del, comment])
  assert.deepEqual(locs['c-after-del'], {
    line: 3,
    anchorLine: '- 任务 B：井依璞负责验收',
  })
})

test('transcript comments attach their referenced segment line as anchorLine', () => {
  const c = { id: 'c-seg', target: 'transcript', kind: 'comment', quote: '井依璞', body: '改为钟奇峰', anchor: 'seg:42' }
  const locs = locateCommentLines('# 纪要', '# 纪要', [c], [{ id: 42, speaker: '奇峰', text: '这个任务交给井依璞跟进' }])
  assert.deepEqual(locs['c-seg'], { anchorLine: '奇峰: 这个任务交给井依璞跟进' })
})
