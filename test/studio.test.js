import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execSync, spawn } from 'node:child_process'
import { ruleProblems, ruleToHook, loadRules } from '../dist/core/rules.js'
import { shellTemplate } from '../dist/core/actions.js'

const CLI = new URL('../dist/cli.js', import.meta.url).pathname
const LIB = new URL('../dist/index.js', import.meta.url).pathname
const NO_SUDO = { id: 'no-sudo', on: 'preToolUse', if: [{ type: 'shell', value: '/\\bsudo\\b/g' }], then: { type: 'deny', text: 'no sudo' } }

function project() {
  const dir = mkdtempSync(join(tmpdir(), 'hf-studio-'))
  writeFileSync(join(dir, 'hooks.config.mjs'), `import { defineHooks } from '${LIB}'\nexport default defineHooks({\n  agents: ['claude-code'],\n  hooks: [],\n})\n`)
  return dir
}

function send(port, method, path, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let text = ''
      res.on('data', (d) => { text += d }).on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }))
    })
    req.on('error', reject)
    req.end(body)
  })
}

test('rules: a regex check stays stateless, and `not` and `and` compose', () => {
  const hook = ruleToHook(NO_SUDO)
  const ev = { event: 'preToolUse', toolName: 'Bash', command: 'sudo ls', raw: {} }
  assert.deepEqual([hook.match(ev), hook.match(ev)], [true, true]) // `g` would alternate
  const not = ruleToHook({ ...NO_SUDO, if: [{ type: 'shell' }, { type: 'shell', value: 'sudo', not: true }] })
  assert.deepEqual([not.match(ev), not.match({ ...ev, command: 'ls' })], [false, true])
})

test('studio page: ready-made lines are valid, and the .env one spares .env.example', () => {
  const html = readFileSync(new URL('../templates/studio.html', import.meta.url), 'utf8')
  const lines = new Function(`return ${/const BLUEPRINTS = (\[[\s\S]*?\n\])/.exec(html)[1]}`)().map((l, i) => ({ id: `l${i}`, ...l }))
  for (const l of lines) assert.deepEqual(ruleProblems(l), [], l.name)
  const env = ruleToHook(lines.find((l) => l.name.includes('.env')))
  const reads = (filePath) => env.match({ event: 'preToolUse', toolName: 'Read', filePath, raw: {} })
  assert.deepEqual(['.env', 'app/.env.local', '.env.example', 'app/.env.example'].map(reads), [true, true, false, false])
})

test('rules: a stop rule holds the agent once, not forever', () => {
  const hook = ruleToHook({ id: 'more', on: 'stop', if: [], then: { type: 'keepGoing', text: 'run the tests' } })
  assert.equal(hook.match({ event: 'stop', raw: {} }), true)
  assert.equal(hook.match({ event: 'stop', raw: { stop_hook_active: true } }), false)
  assert.equal(hook.match({ event: 'stop', raw: { loop_count: 1 } }), false)
})

test('rules: broken ones are named, and never take the good ones down', async () => {
  assert.deepEqual(ruleProblems(NO_SUDO), [])
  for (const bad of [
    null,
    { ...NO_SUDO, id: '../x' },
    { ...NO_SUDO, on: 'nope' },
    { ...NO_SUDO, if: [{ type: 'shell', value: '/(/' }] },
    { ...NO_SUDO, if: [{ type: 'path' }] },
    { ...NO_SUDO, then: { type: 'shell', text: 'rm -rf /' } },
    { ...NO_SUDO, then: { type: 'deny' } },
    { ...NO_SUDO, then: { type: 'keepGoing', text: 'x' } },
  ]) assert.notEqual(ruleProblems(bad).length, 0, JSON.stringify(bad))

  const dir = project()
  try {
    writeFileSync(join(dir, 'hooks.rules.json'), JSON.stringify({ plugins: ['nope', 'no-rm-rf'], rules: [null, NO_SUDO] }))
    const { hooks, problems } = await loadRules(dir)
    assert.ok(hooks.some((h) => h.id === 'studio/no-sudo') && hooks.some((h) => h.plugin === 'no-rm-rf'))
    assert.equal(problems.length, 2)
    writeFileSync(join(dir, 'hooks.rules.json'), '{')
    assert.equal((await loadRules(dir)).problems.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('shell actions: agent-controlled values cannot break out of the command', { skip: process.platform === 'win32' }, () => {
  const nasty = `a'b"c $(echo pwned) \`id\` ;x`
  for (const cmd of ['printf %s {{filePath}}', 'printf %s "{{filePath}}"', "printf %s '{{filePath}}'"]) {
    const out = execSync(shellTemplate(cmd, { filePath: nasty, raw: {} }), { encoding: 'utf8' })
    assert.equal(out, nasty, cmd)
  }
  assert.equal(shellTemplate('prettier {{filePath}}', { filePath: 'src/a.ts', raw: {} }), 'prettier src/a.ts')
})

test('studio: only its own page can write, and a saved rule really blocks', async () => {
  const dir = project()
  const child = spawn(process.execPath, [CLI, 'studio', '--no-open', '--port', '0'], { cwd: dir, env: { ...process.env, HOME: dir } })
  try {
    const port = Number(await new Promise((resolve, reject) => {
      let out = ''
      child.stdout.on('data', (d) => { out += d; const m = /127\.0\.0\.1:(\d+)/.exec(out); if (m) resolve(m[1]) })
      child.on('exit', () => reject(new Error(out)))
    }))
    const page = await send(port, 'GET', '/')
    const token = /name="studio-token" content="([0-9a-f]+)"/.exec(page.text)[1]
    const auth = { 'x-studio-token': token }
    const body = JSON.stringify({ rules: [NO_SUDO], plugins: [], agents: ['claude-code', 'codex'] })
    const save = (headers, b = body) => send(port, 'POST', '/api/save', { headers, body: b })

    assert.equal((await save({})).status, 403)
    assert.equal((await save({ 'x-studio-token': 'f'.repeat(token.length) })).status, 403)
    assert.equal((await save({ ...auth, origin: 'https://evil.example' })).status, 403)
    assert.equal((await save({ ...auth, host: `evil.example:${port}` })).status, 403)
    assert.equal((await send(port, 'GET', '/', { headers: { host: 'evil.example' } })).status, 403)
    assert.equal((await send(port, 'GET', '/api/state')).status, 403)
    assert.equal((await save(auth, '[]')).status, 400)
    assert.equal((await save(auth, body.replace('"deny"', '"shell"'))).status, 400)
    assert.equal((await save(auth, body.replace('codex', "x'] evil"))).status, 400)
    assert.equal(existsSync(join(dir, 'hooks.rules.json')), false)

    const tried = JSON.parse((await send(port, 'POST', '/api/try', { headers: auth, body: JSON.stringify({ rules: [NO_SUDO], plugins: ['no-rm-rf', 'auto-format'], kind: 'shell', text: 'sudo rm -rf /' }) })).text)
    assert.equal(tried.lines[0].state, 'fired')
    assert.deepEqual(tried.machines.map((m) => m.state), ['blocked', 'passed'])

    assert.equal((await save({ ...auth, origin: `http://127.0.0.1:${port}` })).status, 200)
    assert.match(readFileSync(join(dir, 'hooks.config.mjs'), 'utf8'), /'codex'/)
    const plan = JSON.parse((await send(port, 'POST', '/api/plan', { headers: auth, body: '{}' })).text)
    assert.equal(existsSync(join(dir, '.claude/settings.json')), false, 'planning writes nothing')
    assert.deepEqual(plan.agents.map((a) => a.id).sort(), ['claude-code', 'codex'])
    await send(port, 'POST', '/api/sync', { headers: auth, body: '{}' })
    assert.match(readFileSync(join(dir, '.claude/settings.json'), 'utf8'), /PreToolUse/)

    const run = spawn(process.execPath, [CLI, 'run', '--agent', 'claude-code', '--event', 'PreToolUse'], { cwd: dir })
    let stdout = ''
    run.stdout.on('data', (d) => { stdout += d })
    run.stdin.end(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'sudo ls' }, cwd: dir }))
    await new Promise((r) => run.on('close', r))
    assert.match(stdout, /no sudo/)
  } finally {
    child.kill()
    rmSync(dir, { recursive: true, force: true })
  }
})
