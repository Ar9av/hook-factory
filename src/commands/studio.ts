import { spawn } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { fileURLToPath } from 'node:url'
import type { Args } from '../cli.js'
import { BUILTIN_ADAPTERS, buildRegistry, resolveAgentId } from '../adapters/index.js'
import { loadConfig } from '../core/config.js'
import { EVENT_DOCS } from '../core/events.js'
import { checkMatcher, readRules, ruleProblems, ruleToHook, RULES_FILE, writeRules, type Rule, type RulesFile } from '../core/rules.js'
import { dispatch } from '../core/runtime.js'
import { applyPlan, diff, displayPath, planSync } from '../core/sync.js'
import type { Adapter, CanonicalEvent, HookEvent } from '../core/types.js'
import { c } from '../core/ui.js'
import { builtinPlugin, PLUGIN_CATALOG } from '../plugins/index.js'
import { readAgents, replaceAgents } from './agent.js'
import { detectAgents } from './detect.js'

/**
 * `hf studio`: build rules by dragging blocks onto a line, try them, ship them.
 *
 * This server can change what guards your agents, and any web page you visit can
 * send requests to localhost. So it answers only to its own loopback host name,
 * and every API call needs a token that only the page it served knows.
 */

const DEFAULT_PORT = 4712
const MAX_BODY = 1_000_000

/** Plugins that only inspect the call, so the test bench can run them for real. */
const PURE_PLUGINS = ['secret-guard', 'no-rm-rf', 'prompt-scrub']

/** Agents that document `ask` in the shape we send, and where. The rest ignore it and run the tool, so the page says so. */
const ASKS: Record<string, CanonicalEvent[]> = {
  'claude-code': ['preToolUse'],
  'continue-cli': ['preToolUse'],
  cursor: ['preShell'],
  'factory-droid': ['preToolUse'],
  'github-copilot': ['preToolUse'],
  'google-antigravity': ['preToolUse'],
  'qwen-code': ['preToolUse'],
}

class BadRequest extends Error {}

export async function cmdStudio(args: Args): Promise<void> {
  const { configPath, projectDir } = await loadConfig(args.flags.config as string | undefined)
  const token = randomBytes(24).toString('hex')
  const api = new Studio(configPath, projectDir)

  const server = createServer((req, res) => {
    handle(req, res, api, token).catch((e: unknown) => {
      send(res, e instanceof BadRequest ? 400 : 500, { error: e instanceof Error ? e.message : String(e) })
    })
  })
  const port = Number(args.flags.port ?? DEFAULT_PORT)
  await new Promise<void>((resolve, reject) => {
    server.once('error', (e: NodeJS.ErrnoException) =>
      reject(e.code === 'EADDRINUSE' ? new Error(`port ${port} is in use, try \`--port ${port + 1}\``) : e),
    )
    server.listen(port, '127.0.0.1', resolve)
  })

  const addr = server.address()
  const url = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : ''}`
  process.stdout.write(`${c.bold('hook-factory studio')}  ${c.cyan(url)}\n${c.gray(`rules are saved to ${RULES_FILE}. Ctrl-C to stop.`)}\n`)
  if (!args.flags['no-open']) openBrowser(url)
  await new Promise<void>(() => {})
}

async function handle(req: IncomingMessage, res: ServerResponse, api: Studio, token: string): Promise<void> {
  // A page on another site can point its own domain at 127.0.0.1; the Host header gives it away.
  const port = req.socket.localPort
  const host = req.headers.host
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(res, 403, { error: 'wrong host' })

  const path = (req.url ?? '/').split('?')[0]
  if (path === '/' && req.method === 'GET') {
    const html = readFileSync(fileURLToPath(new URL('../../templates/studio.html', import.meta.url)), 'utf8')
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    })
    res.end(html.replace('__TOKEN__', token))
    return
  }

  const route = ROUTES[`${req.method} ${path}`]
  if (!route) return send(res, 404, { error: 'not found' })
  const origin = req.headers.origin
  const given = Buffer.from(String(req.headers['x-studio-token'] ?? ''))
  const want = Buffer.from(token)
  if ((origin && origin !== `http://${host}`) || given.length !== want.length || !timingSafeEqual(given, want)) {
    return send(res, 403, { error: 'This page is from an earlier studio session. Reload it.' })
  }
  send(res, 200, await route(api, req.method === 'GET' ? {} : await body(req)))
}

const ROUTES: Record<string, (api: Studio, body: Record<string, unknown>) => Promise<unknown>> = {
  'GET /api/state': (api) => api.state(),
  'POST /api/save': (api, b) => api.save(b),
  'POST /api/try': (api, b) => api.tryOut(b),
  'POST /api/plan': (api) => api.plan(),
  'POST /api/sync': (api) => api.sync(),
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_BODY) throw new BadRequest('too large')
    chunks.push(chunk as Buffer)
  }
  try {
    const v: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    if (typeof v === 'object' && v !== null && !Array.isArray(v)) return v as Record<string, unknown>
  } catch {
    // Falls through to the same message as a non-object.
  }
  throw new BadRequest('expected a JSON object')
}

function send(res: ServerResponse, code: number, value: unknown): void {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

/** What a test crate looks like, and which triggers it would pass. */
const CRATES: Record<string, { tool?: string; field?: string; events: CanonicalEvent[] }> = {
  shell: { tool: 'Bash', field: 'command', events: ['preToolUse', 'preShell', 'permissionRequest', 'postToolUse', 'postShell'] },
  edit: { tool: 'Write', field: 'file_path', events: ['preToolUse', 'permissionRequest', 'postToolUse', 'postFileEdit'] },
  read: { tool: 'Read', field: 'file_path', events: ['preToolUse', 'preReadFile', 'permissionRequest', 'postToolUse'] },
  prompt: { events: ['userPromptSubmit'] },
  stop: { events: ['stop'] },
}

class Studio {
  constructor(
    private configPath: string,
    private dir: string,
  ) {}

  async state() {
    const config = await loadConfig(this.configPath)
    const file = readRules(this.dir)
    const enabled = new Set(config.agents.map(resolveAgentId))
    const found = new Set(detectAgents(this.dir).filter((d) => d.found).map((d) => d.id))
    return {
      project: this.dir,
      rules: file.rules,
      plugins: file.plugins,
      // Hooks written in code are shown, not edited: the studio can't express them.
      fixed: config.hooks
        .filter((h) => !h.id.startsWith('studio/') && !(h.plugin && file.plugins.includes(h.plugin)))
        .map((h) => ({ id: h.id, on: h.event, name: h.description, plugin: h.plugin })),
      fixedPlugins: (config.plugins ?? []).map((p) => p.name),
      catalog: PLUGIN_CATALOG.filter((p) => !p.needsOptions).map(({ name, description }) => ({
        name,
        description,
        events: [...new Set(builtinPlugin(name)!.hooks.map((h) => h.event))],
      })),
      triggers: EVENT_DOCS,
      agents: BUILTIN_ADAPTERS.map((a) => ({
        id: a.id,
        name: a.name,
        install: a.install,
        enabled: enabled.has(a.id),
        found: found.has(a.id),
        events: Object.keys(a.events),
        blocking: a.blocking,
        asks: ASKS[a.id] ?? [],
      })),
    }
  }

  async save(b: Record<string, unknown>) {
    const next = parseRules(b)
    const agents = b.agents
    const registry = buildRegistry()
    if (!Array.isArray(agents) || agents.some((a) => typeof a !== 'string' || !registry.has(a))) throw new BadRequest('unknown agent')

    const current = (await loadConfig(this.configPath)).agents.map(resolveAgentId)
    // Agents from custom adapters aren't on screen, so keep them rather than drop them.
    const wanted = [...new Set([...(agents as string[]), ...current.filter((a) => !registry.has(a))])]
    if ([...current].sort().join() !== [...wanted].sort().join()) {
      const { path, src } = await readAgents({ _: [], flags: { config: this.configPath } })
      await writeFile(path, replaceAgents(src, wanted), 'utf8')
    }
    writeRules(this.dir, next)
    return this.state()
  }

  /** Run a pretend tool call past unsaved rules. Nothing with a side effect is executed. */
  async tryOut(b: Record<string, unknown>) {
    const crate = CRATES[String(b.kind)]
    if (!crate) throw new BadRequest('unknown crate')
    const { rules, plugins } = parseRules(b, true)
    const text = String(b.text ?? '')
    const event = (name: CanonicalEvent): HookEvent => ({
      event: name,
      agent: 'claude-code',
      nativeEvent: name,
      cwd: this.dir,
      toolName: crate.tool,
      toolInput: crate.field ? { [crate.field]: text } : {},
      command: crate.field === 'command' ? text : undefined,
      filePath: crate.field === 'file_path' ? text : undefined,
      prompt: b.kind === 'prompt' ? text : undefined,
      raw: {},
    })

    const lines = rules.map((r) => {
      const problems = ruleProblems(r)
      if (problems.length) return { id: r.id, state: 'broken', problems }
      if (r.enabled === false) return { id: r.id, state: 'off' }
      if (!crate.events.includes(r.on)) return { id: r.id, state: 'other-trigger' }
      const ev = event(r.on)
      const failed = r.if.findIndex((check) => !checkMatcher(check)(ev))
      return failed === -1 ? { id: r.id, state: 'fired' } : { id: r.id, state: 'passed', failed }
    })

    const config = await loadConfig(this.configPath)
    const machines = []
    const installed = config.plugins ?? []
    for (const name of new Set([...installed.map((p) => p.name), ...plugins])) {
      const plugin = installed.find((p) => p.name === name) ?? builtinPlugin(name)
      if (!plugin) continue
      const hooks = plugin.hooks.filter((h) => crate.events.includes(h.event))
      const hits = hooks.filter((h) => !h.match || h.match(event(h.event)))
      let reason: string | undefined
      if (hits.length && PURE_PLUGINS.includes(name)) {
        const probe = { id: 'probe', events: {}, parse: () => event(hits[0]!.event) } as unknown as Adapter
        const { decision } = await dispatch({ config: { ...config, hooks: hits }, adapter: probe, nativeEvent: '', raw: {} })
        if (decision && decision.kind === 'deny') reason = decision.reason
      }
      machines.push({ name, state: reason ? 'blocked' : hits.length ? 'would-run' : 'passed', reason })
    }
    return { lines, machines }
  }

  private async plan_() {
    const config = await loadConfig(this.configPath)
    return planSync(config, buildRegistry(config.adapters ?? []), 'sync')
  }

  async plan() {
    const plan = await this.plan_()
    return {
      agents: plan.agents.map((a) => ({
        id: a.agent,
        name: a.name,
        install: a.install,
        writes: a.writes.map((w) => ({ path: displayPath(w.path, this.dir), changed: w.changed, diff: w.changed ? diff(w.before, w.after) : '' })),
        paste: a.snippets.map((s) => ({ path: s.path, content: s.content, instructions: s.instructions })),
      })),
    }
  }

  async sync() {
    const written = await applyPlan(await this.plan_())
    return { written: written.map((p) => displayPath(p, this.dir)) }
  }
}

/** Never trust the page: the file this produces decides what your agents may do. */
function parseRules(b: Record<string, unknown>, allowBroken = false): RulesFile {
  if (!Array.isArray(b.rules) || !Array.isArray(b.plugins)) throw new BadRequest('expected rules and plugins')
  const ids = new Set<string>()
  const rules = b.rules.map((raw: unknown) => {
    const r = raw as Rule
    if (!allowBroken) {
      const problems = ruleProblems(r)
      if (problems.length) throw new BadRequest(`${r?.name || 'A line'}: ${problems.join('; ')}`)
      ruleToHook(r)
      if (ids.has(r.id)) throw new BadRequest(`two lines share the id "${r.id}"`)
      ids.add(r.id)
    }
    if (allowBroken) return r
    return {
      id: r.id,
      ...(r.name ? { name: r.name } : {}),
      ...(r.enabled === false ? { enabled: false } : {}),
      on: r.on,
      if: r.if.map((k) => ({ type: k.type, ...(k.value ? { value: k.value } : {}), ...(k.not ? { not: true } : {}) })),
      then: { type: r.then.type, ...(r.then.text ? { text: r.then.text } : {}) },
    }
  })
  const plugins = [...new Set(b.plugins as string[])]
  if (plugins.some((p) => typeof p !== 'string' || !builtinPlugin(p))) throw new BadRequest('unknown plugin')
  return { version: 1, plugins, rules }
}

function openBrowser(url: string): void {
  const [cmd, args] =
    process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]]
  const child = spawn(cmd as string, args as string[], { detached: true, stdio: 'ignore' })
  child.on('error', () => {}) // No browser here; the address is already on screen.
  child.unref()
}
