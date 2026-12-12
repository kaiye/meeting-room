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
// CoreGraphics' SVG reader does not resolve the header's CSS OKLCH colors
// or inherited currentColor. Supply explicit sRGB paint to the same Lucide paths.
const mark = renderToStaticMarkup(React.createElement(AudioLines, {
  size: 15, strokeWidth: 1.75, stroke: '#0067c9'
}))
const paths = mark.slice(mark.indexOf('>') + 1, mark.lastIndexOf('</svg>'))
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="-2 -2 32 32">
  <circle cx="14" cy="14" r="14" fill="#fdfefe" stroke="#dce2e9" stroke-width="0.6"/>
  <g transform="translate(6.5 6.5) scale(0.625)" fill="none" stroke="#0067c9" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${paths}</g>
</svg>`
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
