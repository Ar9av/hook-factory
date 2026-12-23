import { test } from 'node:test'
import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { BUILTIN_ADAPTERS, buildRegistry, resolveAgentId } from '../dist/adapters/index.js'
import { CANONICAL_EVENTS, BLOCKABLE_EVENTS, match } from '../dist/index.js'
import { dispatch } from '../dist/core/runtime.js'
import { dangerousCommands } from '../dist/plugins/index.js'

const registry = buildRegistry()

test('every adapter has a unique id', () => {
  const ids = BUILTIN_ADAPTERS.map((a) => a.id)
  assert.equal(new Set(ids).size, ids.length)
})

test('every adapter covers the 26 tools tracked in agent-manual', () => {
  assert.equal(BUILTIN_ADAPTERS.length, 26)
})

test('adapters only claim canonical events', () => {
  for (const a of BUILTIN_ADAPTERS) {
    for (const e of Object.keys(a.events)) {
      assert.ok(CANONICAL_EVENTS.includes(e), `${a.id} declares unknown event ${e}`)
    }
  }
})

test('an adapter can only block on events it actually supports', () => {
  for (const a of BUILTIN_ADAPTERS) {
    for (const e of a.blocking) {
      assert.ok(a.events[e], `${a.id} claims it can block ${e} but has no such event`)
    }
  }
})

test('blocking claims stay within events that are blockable in principle', () => {
  for (const a of BUILTIN_ADAPTERS) {
    for (const e of a.blocking) {
      assert.ok(BLOCKABLE_EVENTS.includes(e), `${a.id} claims blocking on non-blockable ${e}`)
    }
  }
})

test('unsupported adapters declare no events and write nothing', () => {
  for (const a of BUILTIN_ADAPTERS.filter((x) => x.status === 'unsupported')) {
    assert.equal(Object.keys(a.events).length, 0)
    assert.equal(a.install, 'none')
    const r = a.render({ hooks: [], runner: 'hf', projectDir: '/tmp', scope: 'project' })
    assert.equal(r.files.length, 0)
    assert.ok(a.notes && a.notes.length > 0, `${a.id} should explain the alternative`)
  }
})

test('aliases resolve to real adapters', () => {
  for (const alias of ['claude', 'gemini', 'copilot', 'droid', 'qwen', 'cn', 'q']) {
    assert.ok(registry.has(resolveAgentId(alias)), `${alias} did not resolve`)
  }
})

test('a deny emits a blocking exit code on every write-mode adapter', () => {
  for (const a of BUILTIN_ADAPTERS.filter((x) => x.install === 'write' && x.blocking.length)) {
    const ev = a.parse({ tool_name: 'Bash', cwd: '/tmp' }, a.events[a.blocking[0]])
    const out = a.emit({ kind: 'deny', reason: 'nope' }, ev)
    assert.ok(out.code !== 0 || (out.stdout && /deny|block/.test(out.stdout)), `${a.id} deny is a no-op`)
  }
})

test('deny never sets continue:false, which would end the whole session', () => {
  for (const a of BUILTIN_ADAPTERS) {
    const native = a.events.preToolUse ?? 'PreToolUse'
    const ev = a.parse({ tool_name: 'Bash', cwd: '/tmp' }, native)
    const out = a.emit({ kind: 'deny', reason: 'nope' }, ev)
    if (!out.stdout) continue
    const parsed = JSON.parse(out.stdout)
    assert.notEqual(parsed.continue, false, `${a.id} would terminate the session on a single denied tool call`)
  }
})

test('no decision means no interference', () => {
  for (const a of BUILTIN_ADAPTERS) {
    const ev = a.parse({ cwd: '/tmp' }, a.events.preToolUse ?? 'PreToolUse')
    const out = a.emit(undefined, ev)
    assert.equal(out.code, 0, `${a.id} exits non-zero when no hook had an opinion`)
  }
})

test('parse normalizes the shell command out of every payload dialect', () => {
  const cases = [
    ['claude-code', { tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: '/x' }],
    ['openhands', { tool_name: 'terminal', tool_input: { command: 'ls' }, working_dir: '/x' }],
    ['crush', { tool_name: 'bash', tool_input: { command: 'ls' }, cwd: '/x' }],
    ['google-antigravity', { toolCall: { name: 'run_command', args: { CommandLine: 'ls', Cwd: '/x' } } }],
  ]
  for (const [id, raw] of cases) {
    const a = registry.get(id)
    const ev = a.parse(raw, a.events.preToolUse)
    assert.equal(ev.command, 'ls', `${id} did not surface the command`)
    assert.equal(ev.cwd, '/x', `${id} did not surface the cwd`)
  }
})

test('render produces a path for every write-mode adapter', () => {
  const hooks = [{ id: 't', event: 'preToolUse', handler: () => undefined, enabled: true }]
  for (const a of BUILTIN_ADAPTERS.filter((x) => x.install === 'write')) {
    if (!a.events.preToolUse) continue
    const r = a.render({ hooks, runner: 'hf', projectDir: '/tmp/p', scope: 'project' })
    const targets = [...r.files, ...r.extras, ...r.snippets].map((t) => t.path)
    assert.ok(targets.length > 0, `${a.id} rendered nothing`)
    for (const p of targets) assert.ok(p.startsWith('/'), `${a.id} produced a relative path: ${p}`)
  }
})

// --- Exact deny contracts, per agent-manual --------------------------------

const REASON = 'nope'
const emit = (id, event, decision = { kind: 'deny', reason: REASON }) => {
  const a = registry.get(id)
  const { stdout, ...rest } = a.emit(decision, a.parse({ cwd: '/tmp' }, a.events[event]))
  return { ...rest, stdout: stdout && JSON.parse(stdout) }
}
const hook = (event, extra = {}) => ({ id: event, event, handler: () => undefined, enabled: true, ...extra })
const render = (id, hooks, scope = 'project') =>
  registry.get(id).render({ hooks, runner: 'hf', projectDir: '/tmp/p', scope })

test('antigravity denies with exit 0, since it ignores hooks that exit non-zero', () => {
  assert.deepEqual(emit('google-antigravity', 'preToolUse'), { code: 0, stdout: { decision: 'deny', reason: REASON } })
  assert.deepEqual(emit('google-antigravity', 'preModel'), {
    code: 0,
    stdout: { injectSteps: [{ errorMessage: { userMessage: REASON } }], terminationBehavior: 'terminate' },
  })
  assert.deepEqual(emit('google-antigravity', 'stop'), { code: 0, stdout: { decision: 'continue', reason: REASON } })
})

test('antigravity nests events under a hook name and sweeps up old root-level entries', () => {
  const file = render('google-antigravity', [hook('preToolUse'), hook('stop')]).files[0]
  assert.equal(file.path, '/tmp/p/.agents/hooks.json')
  const mine = { 'my-hook': { PreToolUse: [{ matcher: 'x', hooks: [] }] } }
  const out = file.apply({ ...mine, PreToolUse: [{ matcher: '*', hooks: [], _hookFactory: true }] })
  const handler = (e) => ({ type: 'command', command: `hf run --agent google-antigravity --event ${e}`, timeout: 30, _hookFactory: true })
  assert.deepEqual(out, {
    ...mine,
    'hook-factory': {
      PreToolUse: [{ matcher: '*', hooks: [handler('PreToolUse')], _hookFactory: true }],
      Stop: [handler('Stop')],
    },
  })
  assert.deepEqual(file.revert(out), mine)
})

test('kimi keeps a turn going with exit 2 + stderr, not a top-level decision', () => {
  const native = (e, reason) => ({
    code: 2,
    stderr: reason,
    stdout: {
      decision: 'block',
      reason,
      hookSpecificOutput: { hookEventName: e, permissionDecision: 'deny', permissionDecisionReason: reason },
    },
  })
  assert.deepEqual(emit('kimi-code', 'preToolUse'), native('PreToolUse', REASON))
  assert.deepEqual(emit('kimi-code', 'stop'), native('Stop', REASON))
  assert.deepEqual(emit('kimi-code', 'stop', { kind: 'continue', message: 'run tests' }), native('Stop', 'run tests'))
  assert.ok(emit('kimi-code', 'stop', { kind: 'continue' }).stderr)
})

test('kimi hooks only ever target the user config, and project scope never writes it', () => {
  const user = `${homedir()}/.kimi-code/config.toml`
  assert.equal(registry.get('kimi-code').scopes.project, undefined)
  assert.deepEqual(render('kimi-code', [hook('stop')], 'user').files.map((f) => f.path), [user])
  const project = render('kimi-code', [hook('stop')])
  assert.deepEqual(project.files, [])
  assert.equal(project.snippets[0].path, user)
  assert.match(project.snippets[0].content, /\[\[hooks\]\]\nevent = "Stop"/)
})

test('cursor denies with exit 0 and the documented snake_case fields for each event', () => {
  const full = { permission: 'deny', user_message: REASON, agent_message: REASON }
  assert.deepEqual(emit('cursor', 'preToolUse'), { code: 0, stdout: full })
  assert.deepEqual(emit('cursor', 'preShell'), { code: 0, stdout: full })
  assert.deepEqual(emit('cursor', 'preReadFile'), { code: 0, stdout: { permission: 'deny', user_message: REASON } })
  assert.deepEqual(emit('cursor', 'subagentStart'), { code: 0, stdout: { permission: 'deny', user_message: REASON } })
  assert.deepEqual(emit('cursor', 'userPromptSubmit'), { code: 0, stdout: { continue: false, user_message: REASON } })
})

test('auggie timeouts are milliseconds', () => {
  const out = render('auggie', [hook('preToolUse', { timeoutMs: 5000 })]).files[0].apply({})
  assert.equal(out.hooks.PreToolUse[0].hooks[0].timeout, 5000)
})

test('devin nests hooks in the user config.json but not in the project hooks.v1.json', () => {
  const project = render('devin-cli', [hook('preToolUse')]).files[0]
  assert.equal(project.path, '/tmp/p/.devin/hooks.v1.json')
  assert.deepEqual(Object.keys(project.apply({})), ['PreToolUse'])

  const user = render('devin-cli', [hook('preToolUse')], 'user').files[0]
  assert.equal(user.path, `${homedir()}/.config/devin/config.json`)
  const out = user.apply({ model: 'm' })
  assert.deepEqual(Object.keys(out), ['model', 'hooks'])
  assert.deepEqual(Object.keys(out.hooks), ['PreToolUse'])
  assert.deepEqual(user.revert(out), { model: 'm' })
})

test('crush wires every mapped event, with a matcher only on tool events', () => {
  const crush = registry.get('crush')
  const out = render('crush', Object.keys(crush.events).map((e) => hook(e))).files[0].apply({})
  assert.deepEqual(Object.keys(out.hooks).sort(), Object.values(crush.events).sort())
  for (const [native, [entry]] of Object.entries(out.hooks)) {
    assert.equal(entry.command, `hf run --agent crush --event ${native}`)
    assert.equal('matcher' in entry, /ToolUse/.test(native), native)
  }
  assert.equal(crush.parse({}, 'TurnEnd').event, 'stop')
  assert.deepEqual(crush.blocking, ['preToolUse'])
  assert.deepEqual(emit('crush', 'preToolUse'), {
    code: 2,
    stderr: REASON,
    stdout: { version: 1, decision: 'deny', reason: REASON },
  })
})

test('gemini maps BeforeAgent to userPromptSubmit and can block it', () => {
  const gemini = registry.get('gemini-cli')
  assert.equal(gemini.events.userPromptSubmit, 'BeforeAgent')
  assert.ok(gemini.blocking.includes('userPromptSubmit'))
  const out = emit('gemini-cli', 'userPromptSubmit')
  assert.deepEqual([out.code, out.stderr, out.stdout.decision, out.stdout.reason], [2, REASON, 'block', REASON])
})

test('copilot reads camelCase toolArgs, as an object or a JSON string', () => {
  const copilot = registry.get('github-copilot')
  for (const toolArgs of [{ command: 'ls' }, '{"command":"ls"}']) {
    const ev = copilot.parse({ toolName: 'bash', toolArgs, cwd: '/x' }, 'preToolUse')
    assert.deepEqual([ev.toolName, ev.command], ['bash', 'ls'])
  }
  assert.equal(copilot.parse({ toolName: 'bash', toolArgs: '{oops' }, 'preToolUse').command, undefined)
})

test('copilot project hooks sit under `hooks` with a version, and old root entries go', () => {
  const file = render('github-copilot', [hook('preToolUse')]).files[0]
  const out = file.apply({ preToolUse: [{ hooks: [], _hookFactory: true }] })
  assert.deepEqual(Object.keys(out).sort(), ['hooks', 'version'])
  assert.equal(out.version, 1)
  assert.deepEqual(Object.keys(out.hooks), ['preToolUse'])
})

test('match.shell / edit / read recognise each agent’s own tool names', () => {
  const kinds = {
    shell: ['Bash', 'shell', 'terminal', 'run_shell_command', 'execute_bash', 'launch-process', 'run_command', 'Execute', 'exec', 'exec_command', 'powershell', 'run_in_terminal'],
    edit: ['Write', 'Edit', 'MultiEdit', 'apply_patch', 'write_file', 'edit_file', 'replace', 'fs_write', 'save-file', 'create_file', 'write_to_file', 'replace_file_content'],
    read: ['Read', 'read_file', 'fs_read', 'view', 'view_file'],
  }
  for (const [kind, names] of Object.entries(kinds)) {
    for (const toolName of names) {
      for (const k of Object.keys(kinds)) {
        assert.equal(match[k]()({ event: 'preToolUse', toolName, raw: {} }), k === kind, `match.${k}() on ${toolName}`)
      }
    }
  }
})

test('path rules see every file named inside a Codex apply_patch', () => {
  const command = '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** Add File: migrations/1.sql\n+z\n*** End Patch'
  const ev = registry.get('codex').parse({ tool_name: 'apply_patch', tool_input: { command } }, 'PreToolUse')
  assert.equal(match.edit('migrations/**')(ev), true)
  assert.equal(match.path('src/*.ts')(ev), true)
  assert.equal(match.edit('infra/**')(ev), false)
})

test('crush context carries no decision, since "allow" would skip the permission prompt', () => {
  const out = emit('crush', 'preToolUse', { kind: 'context', text: 'note' })
  assert.deepEqual(out, { code: 0, stdout: { version: 1, context: 'note' } })
})

test('auggie blocks only on PreToolUse and wires its background events without a matcher', () => {
  const auggie = registry.get('auggie')
  assert.deepEqual(auggie.blocking, ['preToolUse'])
  const out = render('auggie', [hook('userPromptSubmit'), hook('notification')]).files[0].apply({})
  const group = (e) => [
    {
      hooks: [{ type: 'command', command: `hf run --agent auggie --event ${e}`, timeout: 30000, _hookFactory: true }],
      _hookFactory: true,
    },
  ]
  assert.deepEqual(out, { hooks: { PromptSubmit: group('PromptSubmit'), Notification: group('Notification') } })
  const ev = auggie.parse({ user_prompt: 'hi' }, 'PromptSubmit')
  assert.deepEqual([ev.event, ev.prompt], ['userPromptSubmit', 'hi'])
})

test('cursor writes stdout only where the event documents the field', () => {
  const cursor = registry.get('cursor')
  const quiet = { code: 0, stderr: 'note', stdout: undefined }
  for (const event of Object.keys(cursor.events)) {
    const context = ['sessionStart', 'postToolUse', 'postToolUseFailure'].includes(event)
    const followup = ['stop', 'subagentStop'].includes(event)
    assert.deepEqual(emit('cursor', event, { kind: 'warn', message: 'note' }), quiet, event)
    assert.deepEqual(
      emit('cursor', event, { kind: 'context', text: 'note' }),
      context ? { code: 0, stdout: { additional_context: 'note' } } : quiet,
      event,
    )
    assert.deepEqual(
      emit('cursor', event, { kind: 'continue', message: 'note' }),
      followup ? { code: 0, stdout: { followup_message: 'note' } } : quiet,
      event,
    )
  }
})

test('agents with regex matchers never get a bare `*`', () => {
  const matcher = (id, toolMatcher) => {
    const map = render(id, [hook('preToolUse', { toolMatcher })]).files[0].apply({})
    const [group] = (map.hooks ?? map)[registry.get(id).events.preToolUse]
    return 'matcher' in group ? group.matcher : 'omitted'
  }
  for (const id of ['auggie', 'devin-cli', 'goose', 'github-copilot']) {
    assert.deepEqual([undefined, '*', 'bash'].map((m) => matcher(id, m)), ['omitted', 'omitted', 'bash'], id)
  }
  assert.deepEqual([undefined, '*', 'bash'].map((m) => matcher('crush', m)), ['.*', '.*', 'bash'])
  assert.deepEqual([undefined, '*', 'Bash'].map((m) => matcher('claude-code', m)), ['*', '*', 'Bash'])
})

test('copilot denies with exit 0 and the flat JSON each event documents', () => {
  const stop = { code: 0, stdout: { decision: 'block', reason: REASON } }
  assert.deepEqual(emit('github-copilot', 'preToolUse'), {
    code: 0,
    stdout: { permissionDecision: 'deny', permissionDecisionReason: REASON },
  })
  assert.deepEqual(emit('github-copilot', 'permissionRequest'), { code: 0, stdout: { behavior: 'deny', message: REASON } })
  assert.deepEqual(emit('github-copilot', 'stop'), stop)
  assert.deepEqual(emit('github-copilot', 'subagentStop'), stop)
})

test('copilot config is versioned, with flat entries under `hooks`', () => {
  const hooks = [hook('preToolUse', { toolMatcher: 'bash' }), hook('notification', { toolMatcher: 'bash' })]
  const entry = (e, extra) => ({
    type: 'command',
    ...extra,
    bash: `hf run --agent github-copilot --event ${e}`,
    timeoutSec: 30,
    _hookFactory: true,
  })
  const events = { preToolUse: [entry('preToolUse', { matcher: 'bash' })], notification: [entry('notification')] }

  const project = render('github-copilot', hooks).files[0]
  const old = { preToolUse: [{ matcher: '*', hooks: [], _hookFactory: true }] }
  assert.deepEqual(project.apply(old), { version: 1, hooks: events })
  assert.deepEqual(project.apply(project.apply(old)), { version: 1, hooks: events })
  assert.deepEqual(project.revert(old), {})

  const user = render('github-copilot', hooks, 'user').files[0]
  assert.deepEqual(user.apply({ model: 'm' }), { model: 'm', hooks: events })
  assert.deepEqual(user.revert(user.apply({ model: 'm' })), { model: 'm' })
})

test('copilot guards see toolArgs, from stdin through to the deny', async () => {
  const adapter = registry.get('github-copilot')
  const plugin = dangerousCommands()
  const config = { agents: [adapter.id], hooks: plugin.hooks, projectDir: '/x' }
  const args = { command: 'rm -rf /' }
  for (const toolArgs of [args, JSON.stringify(args)]) {
    const raw = { sessionId: 's', cwd: '/x', toolName: 'bash', toolArgs }
    const { event, decision } = await dispatch({ config, adapter, nativeEvent: 'preToolUse', raw })
    assert.deepEqual([event.toolName, event.command, event.sessionId], ['bash', 'rm -rf /', 's'])
    const out = adapter.emit(decision, event)
    assert.equal(out.code, 0)
    assert.deepEqual(JSON.parse(out.stdout), { permissionDecision: 'deny', permissionDecisionReason: decision.reason })
  }
  assert.equal(adapter.parse({ toolName: 'bash', toolArgs: 'not json' }, 'preToolUse').toolInput, undefined)
  const toolResult = { resultType: 'success', textResultForLlm: 'ok' }
  assert.deepEqual(adapter.parse({ toolResult }, 'postToolUse').toolOutput, toolResult)
})

test('copilot ask and allow use the flat fields', () => {
  for (const kind of ['ask', 'allow']) {
    assert.deepEqual(emit('github-copilot', 'preToolUse', { kind, reason: REASON }), {
      code: 0,
      stdout: { permissionDecision: kind, permissionDecisionReason: REASON },
    })
  }
  assert.deepEqual(emit('github-copilot', 'permissionRequest', { kind: 'allow' }), { code: 0, stdout: { behavior: 'allow' } })
  assert.deepEqual(emit('github-copilot', 'permissionRequest', { kind: 'ask' }), { code: 0, stdout: undefined })
})
