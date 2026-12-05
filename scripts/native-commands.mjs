import { readFileSync, writeFileSync } from 'node:fs'

const main = readFileSync(new URL('../src-tauri/src/main.rs', import.meta.url), 'utf8')
const handlers = main.match(/tauri::generate_handler!\[([^\]]+)\]/)?.[1]
if (!handlers) throw new Error('Missing Tauri command registry.')
const names = handlers
  .split(',')
  .map((path) => path.trim())
  .filter(Boolean)
  .map((path) => {
    if (!/^(?:[a-z_][\w]*::)*[a-z_][\w]*$/.test(path)) throw new Error('Unsupported Tauri handler: ' + path)
    return path.split('::').at(-1)
  })
if (new Set(names).size !== names.length) throw new Error('Ambiguous Tauri command names.')
const output =
  '// Generated from tauri::generate_handler! by npm run gen:commands.\nexport type NativeCommand =\n' +
  names
    .sort()
    .map((name) => "  | '" + name + "'")
    .join('\n') +
  '\n'
const destination = new URL('../src/services/native-commands.d.ts', import.meta.url)
if (process.argv.includes('--check')) {
  if (readFileSync(destination, 'utf8').replaceAll('\r\n', '\n') !== output)
    throw new Error('Update the Tauri command types with npm run gen:commands.')
} else {
  writeFileSync(destination, output)
}
