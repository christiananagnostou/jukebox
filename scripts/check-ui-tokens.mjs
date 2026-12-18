import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import postcss from 'postcss'

const errors = []
const palette = join('src', 'tokens.css')
const read = (file) => postcss.parse(readFileSync(file, 'utf8'), { from: file })
const tokens = new Map()
read(palette).walkDecls((d) => {
  if (tokens.has(d.prop)) errors.push('Duplicate UI token ' + d.prop)
  tokens.set(d.prop, d.value)
})
// Browser chrome requires literal colors in HTML and the install manifest.
const themeColor = tokens.get('--app-control-surface')
const manifest = JSON.parse(readFileSync('src-tauri/src/remote_access/manifest.webmanifest', 'utf8'))
if (manifest.theme_color !== themeColor || manifest.background_color !== themeColor)
  errors.push('Mobile install colors must match --app-control-surface')
const color = /#[\da-f]{3,8}\b|(?:rgba?|hsla?|oklch|oklab|hwb|lab|lch)\s*\(/i
const utility =
  /\b(?:bg|text|border|ring|outline|fill|stroke)-(?:[a-z]+-\d{2,3}|white\b|black\b)|\brounded-(?:xs|sm|md|lg|(?:\d+)?xl)\b|\b(?:text|rounded|[mp][xytblr]?|gap)-\[\d+(?:\.\d+)?(?:px|rem)\]/g
const cssFiles = ['src-tauri/src/remote_access/app.css']
for (const entry of readdirSync('src', { recursive: true, withFileTypes: true })) {
  if (!entry.isFile()) continue
  const file = join(entry.parentPath, entry.name)
  if (file.endsWith('.css')) cssFiles.push(file)
  if (!file.endsWith('.tsx') && !file.endsWith('styles.ts')) continue
  const lines = readFileSync(file, 'utf8').split('\n')
  lines.forEach((line, i) => {
    if (line.includes(`<meta name="theme-color" content="${themeColor}"`)) return
    const match =
      line.match(utility) ||
      line.match(color) ||
      line.match(
        /\b(?:fontSize|borderRadius|(?:margin|padding)(?:Inline|Block|Top|Right|Bottom|Left)?|gap):\s*['"][\d.]+(?:px|rem|%|em)/
      )
    if (match) errors.push(`${file}:${i + 1} use a shared UI token for ${match[0]}`)
  })
}
for (const file of cssFiles) {
  if (file === palette) continue
  read(file).walkDecls((d) => {
    const report = (reason) => errors.push(`${file}:${d.source.start.line} ${reason} in ${d.prop}: ${d.value}`)
    if (
      color.test(d.value) ||
      /(?:^|\s)(?:white|black|gray|red|green|blue|yellow|purple|orange|pink|teal|navy)$/i.test(d.value)
    )
      report('use a shared color')
    if (/^(?:(?:row-|column-)?gap|padding|margin)(?:-\w+)*$/.test(d.prop) && /[\d.](?:px|rem)/.test(d.value))
      report('use a spacing token')
    if (tokens.has(d.prop)) report('define shared tokens only in ' + palette)
    if (/^(?:border(?:-\w+){0,2}-radius|font-size)$/.test(d.prop) && /[\d.](?:px|rem|%|em)/.test(d.value))
      report('use a shared radius or type size')
    for (const [, name] of d.value.matchAll(/var\((--(?:app|type|radius|space|control-height)-[\w-]+)/g)) {
      if (!tokens.has(name)) report('unknown UI token ' + name)
    }
  })
}
if (errors.length) {
  console.error(errors.join('\n'))
  process.exitCode = 1
} else console.log(`Validated ${tokens.size} UI tokens across desktop and mobile styles.`)
