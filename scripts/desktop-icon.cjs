// Render the Web header's AudioLines mark with the same dimensions and theme colors.
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')
const { execFileSync } = require('node:child_process')
const { tmpdir } = require('node:os')
const frontend = path.resolve(__dirname, '../frontend')
const fromFrontend = createRequire(path.join(frontend, 'package.json'))
const React = fromFrontend('react')
const { renderToStaticMarkup } = fromFrontend('react-dom/server')
const { AudioLines } = fromFrontend('lucide-react')
const css = fs.readFileSync(path.join(frontend, 'src/tokens.css'), 'utf8')
function themeColor(name) {
  const value = css.match(new RegExp('--color-' + name + ': ([^;]+);'))
  if (!value) throw new Error('Missing theme color ' + name)
  return value[1]
}
const mark = renderToStaticMarkup(React.createElement(AudioLines, {
  x: 6.5, y: 6.5, size: 15, strokeWidth: 1.75, color: themeColor('accent')
}))
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="-2 -2 32 32"><circle cx="14" cy="14" r="14" fill="' + themeColor('surface') + '"/>' + mark + '</svg>'
const scratch = fs.mkdtempSync(path.join(tmpdir(), 'meeting-room-icon-'))
try {
  const source = path.join(scratch, 'logo.svg')
  const set = path.join(scratch, 'logo.iconset')
  fs.writeFileSync(source, svg)
  fs.mkdirSync(set)
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const file = 'icon_' + size + 'x' + size + (scale === 2 ? '@2x' : '') + '.png'
      execFileSync('sips', ['-s', 'format', 'png', '-Z', String(size * scale), source, '--out', path.join(set, file)])
    }
  }
  execFileSync('iconutil', ['-c', 'icns', set, '-o', path.resolve(process.argv[2])])
} finally {
  fs.rmSync(scratch, { recursive: true, force: true })
}
