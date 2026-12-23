import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { planSync, applyPlan } from '../dist/index.js'
import { buildRegistry } from '../dist/adapters/index.js'

// Kimi's path is under $HOME, so point it at a temp dir before anything resolves it.
const home = mkdtempSync(join(tmpdir(), 'hf-toml-'))
process.env.HOME = process.env.USERPROFILE = home
assert.equal(homedir(), home)
const file = join(home, '.kimi-code/config.toml')

beforeEach(() => {
  rmSync(join(home, '.kimi-code'), { recursive: true, force: true })
  mkdirSync(join(home, '.kimi-code'))
})
after(() => rmSync(home, { recursive: true, force: true }))

const read = () => readFileSync(file, 'utf8')
async function run(mode, events = ['preToolUse', 'stop']) {
  const hooks = events.map((event) => ({ id: event, event, run: () => undefined }))
  const plan = await planSync({ agents: ['kimi-code'], hooks, scope: 'user', projectDir: home, runner: 'hf' }, buildRegistry(), mode)
  await applyPlan(plan, { removeEmpty: mode === 'remove' })
  return plan.agents[0].writes[0].changed
}

const entry = (e) =>
  `[[hooks]]\nevent = "${e}"\ncommand = "hf run --agent kimi-code --event ${e}"\ntimeout = 30\n_hookFactory = true\n`
const BLOCK = `${entry('PreToolUse')}\n${entry('Stop')}`

const CASES = {
  'multi-line array': 'tools = [\n  "a", # one ]\n  "b",\n]\n',
  'inline table': 'opts = { a = 1, b = "x" }\n',
  'trailing comment after a string': 'model = "k2" # the "good" one\n',
  'underscored number': 'max = 1_000\n',
  comments: '# top\n\na = 1\n\n# about ui\n[ui] # here\ntheme = \'dark\'\n# end\n',
  "user's own hooks": '[[hooks]]\nevent = "Stop"\ncommand = "mine.sh"\n\n[ui]\na = 1\n',
  'no trailing newline': 'a = 1',
  'extra trailing blank lines': 'a = 1\n\n\n',
  CRLF: 'a = 1\r\n\r\n[ui]\r\nb = 2\r\n',
  'lookalikes in strings and arrays':
    `s = """\n[[hooks]]\n_hookFactory = true\n\\""" "quoted\""""\nl = '''\n[[hooks]]\n_hookFactory = true\n'''\nm = [\n  [1, 2],\n  ["x"],\n]\n# [[hooks]]\n# _hookFactory = true\n`,
}

for (const [name, original] of Object.entries(CASES)) {
  test(`TOML sync and unsync preserve: ${name}`, async () => {
    writeFileSync(file, original)
    assert.equal(await run('sync'), true)
    assert.equal(read(), `${original}\n${BLOCK}`)
    assert.equal(await run('sync'), false)
    assert.equal(await run('sync', ['stop']), true)
    assert.equal(read(), `${original}\n${entry('Stop')}`)
    assert.equal(await run('remove'), true)
    assert.equal(read(), original)
    assert.equal(await run('remove'), false)
  })
}

test('TOML sync creates a missing file and unsync removes it', async () => {
  await run('sync')
  assert.equal(read(), BLOCK)
  assert.equal(await run('sync'), false)
  await run('remove')
  assert.throws(read, /ENOENT/)
})

test('text the user added around our TOML blocks survives, wherever it sits', async () => {
  // Same layout older versions wrote: our blocks mid-file, tables after them.
  writeFileSync(file, `a = 1\n\n${BLOCK}\n# about ui\n[ui]\nb = 1_0\n`)
  await run('sync')
  assert.equal(read(), `a = 1\n\n# about ui\n[ui]\nb = 1_0\n\n${BLOCK}`)
  assert.equal(await run('sync'), false)
  await run('remove')
  assert.equal(read(), 'a = 1\n\n# about ui\n[ui]\nb = 1_0\n')

  // No blank lines on either side: removal must not join `a = 1` to `[ui]`.
  writeFileSync(file, `a = 1\n${entry('Stop')}[ui]\nb = 1\n`)
  await run('remove')
  assert.equal(read(), 'a = 1\n[ui]\nb = 1\n')
})

test('TOML that [[hooks]] cannot be added to safely is refused, not rewritten', async () => {
  for (const text of ['hooks = []\n', 'a = 1\nhooks = [{ event = "Stop" }]\n', '[hooks]\na = 1\n', 'a = [\n', 'a = """x\n']) {
    writeFileSync(file, text)
    await assert.rejects(run('sync'), /could not edit .*config\.toml/)
    assert.equal(read(), text)
  }
  writeFileSync(file, '[ui]\nhooks = []\n')
  assert.equal(await run('sync'), true)
})
