/**
 * Boots built plugin checkouts on a real dsh in a throwaway home and fails unless each entry and both presets work:
 * `node scripts/boot-check.mjs <dsh version> <checkout>...`. It gives the plugins no credentials.
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const TIMEOUT_MS = 60_000
/** Tools without which a role cannot work. */
const TOOLS = {
  'dsh-superagent-worker': ['apply_patch', 'bash', 'edit', 'glob', 'grep', 'job_output', 'read', 'skill', 'subagent', 'write'],
  'dsh-superagent-router': ['bash', 'read', 'skill'],
}
const OPTIONS = { 'dsh-octo-sts': { sts: 'https://sts.invalid', identityTokenFile: '/nonexistent', scope: 'acme', identity: 'probe', workspaces: ['https://github.com/acme/widgets'] } }

const [version, ...checkouts] = process.argv.slice(2)
if (!version || !checkouts.length) throw new Error('Usage: node scripts/boot-check.mjs <dsh version> <checkout>...')
const names = checkouts.map(checkout => JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf8')).name)
const root = mkdtempSync(join(tmpdir(), 'dsh-boot-'))
const dirs = Object.fromEntries(['cli', 'home', 'state', 'work', 'gh'].map(name => [name, join(root, name)]))
for (const dir of Object.values(dirs)) mkdirSync(dir)
const { GH_TOKEN, GITHUB_TOKEN, LINEAR_API_KEY, SSH_AUTH_SOCK, DBUS_SESSION_BUS_ADDRESS, ...inherited } = process.env
const result = join(root, 'result.json')
const env = { ...inherited, DSH_HOME: dirs.home, GH_CONFIG_DIR: dirs.gh, PROBE_RESULT: result, PROBE_WORK: dirs.work }

const probe = join(root, 'probe.mjs')
writeFileSync(probe, `
import { writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
export const name = 'boot-probe'
export const inject = ['agents', 'agentPresets', 'sessionController', 'workspaceRegistry', 'tools', 'orchestrator']
export function apply(ctx) {
  const run = async () => {
    const fibers = {}, tools = {}
    for (const [, runtime] of ctx.registry.entries()) for (const fiber of runtime?.fibers ?? []) if (fiber.name) fibers[fiber.name] = Math.max(fibers[fiber.name] ?? 0, fiber.state)
    const { scopeParentOf } = await import(pathToFileURL(createRequire(${JSON.stringify(join(dirs.cli, 'package.json'))}).resolve('@deepseek-ai/dsh-scope')))
    for (const preset of ${JSON.stringify(names.includes('dsh-superagent') ? Object.keys(TOOLS) : [])}) {
      const workspace = await ctx.workspaceRegistry.create(process.env.PROBE_WORK)
      await ctx.sessionController.create({ sessionId: 'probe-' + preset, workspaceId: workspace.id, agentPreset: preset })
      const agent = ctx.agents.get('probe-' + preset)
      tools[preset] = ctx.tools.getAll(scopeParentOf(agent.agent ?? agent)).map(tool => tool.name)
    }
    return { fibers, tools }
  }
  setTimeout(() => run().catch(error => ({ error: String(error?.stack ?? error) })).then(value => writeFileSync(process.env.PROBE_RESULT, JSON.stringify(value))), 3000)
}
`)
const port = await new Promise((done, fail) => {
  const server = createServer().once('error', fail).listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => done(port)) })
})

const problems = []
let log = '', child
try {
  writeFileSync(join(dirs.cli, 'package.json'), '{"private":true}')
  execFileSync('npm', ['install', '--no-audit', '--no-fund', '--prefer-offline', `@deepseek-ai/dsh@${version}`], { cwd: dirs.cli, stdio: ['ignore', 'ignore', 'inherit'] })
  const dsh = join(dirs.cli, 'node_modules/.bin/dsh')
  execFileSync(dsh, ['boot', '--from-default-profile', 'web', '--dump-config'], { env, stdio: ['ignore', 'ignore', 'inherit'] })
  for (const checkout of checkouts) execFileSync(dsh, ['plugin', '--profile', 'boot', 'add', `link:${resolve(checkout)}`], { env, stdio: ['ignore', 'ignore', 'inherit'] })
  const entries = names.map(id => ({ id, disabled: false, config: id === 'dsh-superagent' ? { stateDir: dirs.state } : OPTIONS[id] ?? {} }))
  const patch = join(root, 'patch.yml')
  writeFileSync(patch, JSON.stringify([...entries, { insert: [{ id: 'boot-probe', name: probe }] }]))

  child = spawn(dsh, ['boot', '--patch', patch, '--no-open', '--port', String(port)], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log += chunk })
  const deadline = Date.now() + TIMEOUT_MS
  while (!existsSync(result) && child.exitCode === null && Date.now() < deadline) await new Promise(done => setTimeout(done, 250))
  const found = existsSync(result) ? JSON.parse(readFileSync(result, 'utf8')) : { error: 'The probe never ran: dsh ended, or the orchestrator service did not come up' }
  if (found.error) problems.push(found.error)
  else {
    for (const name of names) if (found.fibers[name] !== 2) problems.push(`${name} is not active (state ${found.fibers[name]})`)
    for (const [preset, tools] of Object.entries(found.tools)) {
      const missing = TOOLS[preset].filter(tool => !tools.includes(tool))
      if (missing.length) problems.push(`${preset} lacks ${missing.join(', ')}`)
    }
  }
  if (/did not activate/.test(log)) problems.push('dsh reported entries that did not activate')
} finally {
  if (child && child.exitCode === null) { const ended = new Promise(done => child.once('exit', done)); child.kill(); await ended }
  rmSync(root, { recursive: true, force: true })
}
if (problems.length) {
  console.error(`dsh ${version}: ${problems.join('\n')}\n\n${log.replace(/token=\S+/g, 'token=…')}`)
  process.exit(1)
}
console.log(`dsh ${version}: ${names.join(', ')} active`)
