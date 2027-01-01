/** Points the dsh, cordis and schemastery dev dependencies at one dsh version: `node scripts/use-dsh.mjs 0.3.0-rc.5`. */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

const version = process.argv[2]
if (!version) throw new Error('Usage: node scripts/use-dsh.mjs <dsh version>')
const view = (...args) => JSON.parse(execFileSync('npm', ['view', ...args, '--json'], { encoding: 'utf8' }))
const ranges = view(`@deepseek-ai/dsh@${version}`, 'dependencies')
const file = new URL('../package.json', import.meta.url)
const manifest = JSON.parse(readFileSync(file, 'utf8'))
for (const name of Object.keys(manifest.devDependencies)) {
  if (name.startsWith('@deepseek-ai/dsh-')) manifest.devDependencies[name] = version
  else if (name === '@deepseek-ai/cordis' || name === '@deepseek-ai/schemastery') manifest.devDependencies[name] = ranges[name]
}
writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`)
