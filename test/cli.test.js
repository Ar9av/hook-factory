import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

const CLI = new URL('../dist/cli.js', import.meta.url).pathname
const LIB = new URL('../dist/index.js', import.meta.url).pathname

function project(agents) {
  const dir = mkdtempSync(join(tmpdir(), 'hf-cli-'))
  writeFileSync(
    join(dir, 'hooks.config.mjs'),
    `import { defineHooks, onPreToolUse, match, deny } from '${LIB}'
     export default defineHooks({ agents: ${JSON.stringify(agents)}, hooks: [onPreToolUse(match.shell(/rm -rf/), deny('no'))] })`,
  )
  return dir
}

function hf(dir, args, { closeStdout } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    if (closeStdout) child.stdout.destroy()
    else child.stdout.on('data', (d) => { out += d })
    child.on('close', (code) => resolve({ code, out }))
  })
}

test('arguments keep `=`, leading dashes and words after boolean flags', async () => {
  const dir = project(['claude-code', 'google-antigravity'])
  try {
    const run = async (...args) => JSON.parse((await hf(dir, args)).out)
    const [eq, dash, flagFirst] = await Promise.all([
      run('test', 'preToolUse', '--command=FOO=1 rm -rf /', '--json'),
      run('test', 'preToolUse', '--command', '-rf x', '--json'),
      run('--json', 'test', 'preToolUse', '--command', 'rm -rf /'),
    ])
    assert.equal(eq.input.tool_input.command, 'FOO=1 rm -rf /')
    assert.equal(dash.input.tool_input.command, '-rf x')
    // Every agent sees the synthetic call, Antigravity's nested payload included.
    assert.deepEqual(flagFirst.results.map((r) => r.decision?.kind), ['deny', 'deny'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sync still writes when the reader of its output goes away', async () => {
  const dir = project(['claude-code'])
  try {
    const { code } = await hf(dir, ['sync'], { closeStdout: true })
    assert.equal(code, 0)
    assert.ok(existsSync(join(dir, '.claude', 'settings.json')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('watch ends when its reader goes away', { timeout: 15_000 }, async () => {
  const dir = project(['claude-code'])
  const child = spawn(process.execPath, [CLI, 'watch', '--json'], { cwd: dir, stdio: ['ignore', 'pipe', 'inherit'] })
  child.stdout.destroy()
  const closed = new Promise((resolve) => child.on('close', resolve))
  const feed = setInterval(() => {
    const run = spawn(process.execPath, [CLI, 'run', '--agent', 'claude-code', '--event', 'PreToolUse'], { cwd: dir, stdio: ['pipe', 'ignore', 'ignore'] })
    run.stdin.end(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: dir }))
  }, 400)
  try {
    assert.equal(await closed, 0)
  } finally {
    clearInterval(feed)
    child.kill()
    await new Promise((r) => setTimeout(r, 500)) // let the last feeder finish before removing its folder
    rmSync(dir, { recursive: true, force: true })
  }
})
