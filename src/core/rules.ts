import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { allow, ask, deny, inject, keepGoing, notify, warn } from './actions.js'
import { defineHooks } from './define.js'
import { on } from './events.js'
import { match } from './match.js'
import { CANONICAL_EVENTS, type CanonicalEvent, type Hook, type HookEvent, type HookHandler, type Matcher, type Plugin } from './types.js'

/**
 * Hooks as data: what `hf studio` edits. They live in `hooks.rules.json` next to
 * `hooks.config`, meant to be committed, and `loadConfig` merges them in. The
 * studio never touches your hand-written code, and nothing here can run a shell
 * command: a rule can only decide, inject text, or notify.
 */

export const RULES_FILE = 'hooks.rules.json'

export const CHECKS = ['shell', 'edit', 'read', 'path', 'prompt', 'content', 'tool', 'mcp'] as const
export type CheckType = (typeof CHECKS)[number]

export const ACTIONS = ['deny', 'ask', 'warn', 'inject', 'keepGoing', 'allow', 'notify'] as const
export type ActionType = (typeof ACTIONS)[number]

export interface Rule {
  id: string
  name?: string
  enabled?: boolean
  on: CanonicalEvent
  /** All of these must match. Empty means every time the event fires. */
  if: { type: CheckType; value?: string; not?: boolean }[]
  then: { type: ActionType; text?: string }
}

export interface RulesFile {
  version: 1
  plugins: string[]
  rules: Rule[]
}

const EMPTY: RulesFile = { version: 1, plugins: [], rules: [] }

/** `/sudo/i` is a regex; anything else is plain text. `g` and `y` would make `.test` stateful. */
export function toPattern(value: string): string | RegExp {
  const m = /^\/(.+)\/([a-z]*)$/s.exec(value)
  return m ? new RegExp(m[1]!, m[2]!.replace(/[gy]/g, '')) : value
}

const NEEDS_VALUE: CheckType[] = ['path', 'prompt', 'content', 'tool']
const NEEDS_TEXT: ActionType[] = ['deny', 'warn', 'inject', 'keepGoing', 'notify']

/** Everything wrong with a rule, in words that make sense on screen. */
export function ruleProblems(rule: unknown): string[] {
  const r = rule as Partial<Rule> | null
  if (typeof r !== 'object' || r === null) return ['not a rule']
  const out: string[] = []
  if (typeof r.id !== 'string' || !/^[a-z0-9-]{1,60}$/.test(r.id)) out.push('id must be lowercase letters, digits and dashes')
  if (r.name !== undefined && typeof r.name !== 'string') out.push('name must be text')
  if (r.enabled !== undefined && typeof r.enabled !== 'boolean') out.push('enabled must be true or false')
  if (!CANONICAL_EVENTS.includes(r.on as CanonicalEvent)) out.push(`unknown trigger "${String(r.on)}"`)
  if (!Array.isArray(r.if)) out.push('checks must be a list')
  else {
    for (const c of r.if) {
      if (!CHECKS.includes(c?.type)) {
        out.push(`unknown check "${String(c?.type)}"`)
        continue
      }
      if (c.value !== undefined && typeof c.value !== 'string') out.push(`the ${c.type} check needs text`)
      else if (NEEDS_VALUE.includes(c.type) && !c.value) out.push(`the ${c.type} check is empty`)
      else {
        try {
          toPattern(c.value ?? '')
        } catch {
          out.push(`"${c.value}" is not a valid regular expression`)
        }
      }
    }
  }
  if (!ACTIONS.includes(r.then?.type as ActionType)) out.push('no action')
  else if (r.then!.text !== undefined && typeof r.then!.text !== 'string') out.push('the action text must be text')
  else if (NEEDS_TEXT.includes(r.then!.type) && !r.then!.text?.trim()) out.push(`${r.then!.type} needs a message`)
  if (r.then?.type === 'keepGoing' && r.on !== 'stop' && r.on !== 'subagentStop') out.push('"keep going" only works when the agent tries to stop')
  return out
}

export function checkMatcher(c: Rule['if'][number]): Matcher {
  const v = c.value || undefined
  const base = ((): Matcher => {
    switch (c.type) {
      case 'shell':
        return match.shell(v && toPattern(v))
      case 'edit':
        return match.edit(v)
      case 'read':
        return match.read(v)
      case 'path':
        return match.path(v!)
      case 'prompt':
        return match.prompt(toPattern(v!))
      case 'tool':
        return match.tool(toPattern(v!))
      case 'mcp':
        return match.mcp(v)
      case 'content': {
        const p = toPattern(v!)
        return match.content(p instanceof RegExp ? p : new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
      }
    }
  })()
  return c.not ? match.not(base) : base
}

function handler(then: Rule['then']): HookHandler {
  const text = then.text ?? ''
  switch (then.type) {
    case 'deny':
      return deny(text)
    case 'ask':
      return ask(text || undefined)
    case 'warn':
      return warn(text)
    case 'inject':
      return inject(text)
    case 'keepGoing':
      return keepGoing(text)
    case 'allow':
      return allow(text || undefined)
    case 'notify':
      return notify(text)
  }
}

/** The agent is already running because a stop hook held it back. Hold it again and it never finishes. */
function alreadyHeld(ev: HookEvent): boolean {
  return ev.raw.stop_hook_active === true || ev.raw.stopHookActive === true || Number(ev.raw.loop_count) > 0
}

export function ruleToHook(rule: Rule): Hook {
  const stops = rule.on === 'stop' || rule.on === 'subagentStop'
  const checks = [...(stops ? [match.not(alreadyHeld)] : []), ...rule.if.map(checkMatcher)]
  return on(rule.on, match.and(...checks), handler(rule.then), {
    id: `studio/${rule.id}`,
    description: rule.name || undefined,
    enabled: rule.enabled !== false,
  })
}

export function readRules(projectDir: string): RulesFile {
  const path = join(projectDir, RULES_FILE)
  if (!existsSync(path)) return { ...EMPTY }
  const v = JSON.parse(readFileSync(path, 'utf8')) as Partial<RulesFile> | null
  return {
    version: 1,
    plugins: Array.isArray(v?.plugins) ? v.plugins : [],
    rules: Array.isArray(v?.rules) ? v.rules : [],
  }
}

export function writeRules(projectDir: string, rules: RulesFile): void {
  const path = join(projectDir, RULES_FILE)
  writeFileSync(`${path}.tmp`, JSON.stringify(rules, null, 2) + '\n', 'utf8')
  // Rename so a hook firing mid-save never reads half a file.
  renameSync(`${path}.tmp`, path)
}

/**
 * Turn the file into hooks. One broken rule must not take the others, or the
 * hooks in `hooks.config`, down with it, so problems are reported and skipped.
 */
export async function loadRules(projectDir: string, already: Plugin[] = []): Promise<{ hooks: Hook[]; problems: string[] }> {
  let file: RulesFile
  try {
    file = readRules(projectDir)
  } catch (e) {
    return { hooks: [], problems: [`${RULES_FILE} is not valid JSON: ${(e as Error).message}`] }
  }
  const problems: string[] = []
  const items: (Hook | Plugin)[] = []
  if (file.plugins.length) {
    const { builtinPlugin } = await import('../plugins/index.js')
    for (const name of new Set(file.plugins)) {
      if (already.some((p) => p.name === name)) continue
      const plugin = builtinPlugin(name)
      if (plugin) items.push(plugin)
      else problems.push(`${RULES_FILE}: no ready-to-use plugin "${String(name)}"`)
    }
  }
  for (const rule of file.rules) {
    const bad = ruleProblems(rule)
    if (bad.length) problems.push(`${RULES_FILE}: skipped rule "${rule?.name || rule?.id}": ${bad.join('; ')}`)
    else items.push(ruleToHook(rule))
  }
  return { hooks: defineHooks({ hooks: items }).hooks, problems }
}
