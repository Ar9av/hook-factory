import { readFile, writeFile, mkdir, rename } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, resolve, isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import { MANAGED_KEY, isManaged } from './merge.js'
import type { ConfigFormat } from './types.js'

export function expandPath(p: string, projectDir: string): string {
  if (p.startsWith('~/') || p === '~') return resolve(homedir(), p.slice(2))
  if (isAbsolute(p)) return p
  return resolve(projectDir, p)
}

/**
 * Parse a config file we're about to merge into. We're deliberately permissive:
 * a comment in a JSON5 file or a trailing comma shouldn't make `hf sync` refuse
 * to run, and a file that doesn't exist yet is just `{}`.
 */
export async function readConfigFile(path: string, format: ConfigFormat): Promise<unknown> {
  if (!existsSync(path)) return {}
  const text = await readFile(path, 'utf8')
  if (!text.trim()) return {}
  switch (format) {
    case 'json':
    case 'json5':
      return parseJsonish(text)
    case 'yaml':
      return parseYamlShallow(text)
    default:
      return {}
  }
}

export async function writeConfigFile(path: string, format: ConfigFormat, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const text = serialize(format, value)
  // Write-then-rename so a crash mid-write can't leave a half-written config
  // that bricks the user's agent.
  const tmp = `${path}.hf-tmp`
  await writeFile(tmp, text, 'utf8')
  await rename(tmp, path)
}

export function serialize(format: ConfigFormat, value: unknown): string {
  switch (format) {
    case 'json':
    case 'json5':
      return JSON.stringify(value, null, 2) + '\n'
    case 'toml':
      return emitToml(value as Record<string, unknown>)
    case 'yaml':
      return emitYaml(value) + '\n'
    default:
      return String(value)
  }
}

/** JSON5-lite: strips comments and trailing commas, then uses JSON.parse. */
export function parseJsonish(text: string): unknown {
  let out = ''
  let inStr: string | null = null
  let esc = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (inStr) {
      out += c
      if (esc) esc = false
      else if (c === '\\') esc = true
      else if (c === inStr) inStr = null
      continue
    }
    if (c === '"' || c === "'") {
      inStr = c
      out += c
      continue
    }
    if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++
      out += '\n'
      continue
    }
    if (c === '/' && text[i + 1] === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i++
      continue
    }
    out += c
  }
  out = out.replace(/,(\s*[}\]])/g, '$1')
  try {
    return JSON.parse(out)
  } catch {
    // Single-quoted strings are legal JSON5 but not JSON. One more attempt.
    try {
      return JSON.parse(out.replace(/'([^'\\]*(\\.[^'\\]*)*)'/g, (_m, s: string) => JSON.stringify(s)))
    } catch (e) {
      throw new Error(`could not parse config as JSON: ${(e as Error).message}`)
    }
  }
}

// --- TOML ------------------------------------------------------------------
// We never parse a user's TOML into values and write it back: that loses
// comments, number formats and anything else we don't model. Instead we find the
// `[[table]]` blocks we tagged, cut them out of the text, and append fresh ones.

const TOML_TOKEN =
  /"""(?:\\[\s\S]|[^\\])*?"""+|'''[\s\S]*?'''+|"(?:\\.|[^"\\\n])*"|'[^'\n]*'|#[^\n]*|[[{]|[\]}]|\n|[^"'#[\]{}\n]+/y

interface TomlStatement {
  /** Offset of the start of the statement's first line. */
  start: number
  /** Offset just past the newline that ends it. */
  end: number
  src: string
}

/** Split into headers and key/value pairs, seeing through multi-line strings and arrays. */
function tomlStatements(text: string): TomlStatement[] {
  const out: TomlStatement[] = []
  let depth = 0
  let start = 0
  let open = false
  let pos = 0
  const close = (end: number) => {
    if (open) out.push({ start, end, src: text.slice(start, end).trim() })
    open = false
    start = end
  }
  while (pos < text.length) {
    TOML_TOKEN.lastIndex = pos
    const tok = TOML_TOKEN.exec(text)?.[0]
    if (tok === undefined) throw new Error('unterminated string')
    pos += tok.length
    if (tok === '\n') {
      if (depth === 0) close(pos)
      continue
    }
    if (tok === '[' || tok === '{') depth++
    else if ((tok === ']' || tok === '}') && --depth < 0) throw new Error('unbalanced bracket')
    if (!tok.startsWith('#') && tok.trim()) open = true
  }
  if (depth > 0) throw new Error('unclosed bracket')
  close(pos)
  return out
}

function tomlHeader(src: string): { name: string; array: boolean } | undefined {
  const m = /^\[(\[?)([^\]]*)\]/.exec(src)
  return m ? { name: m[2]!.replace(/\s/g, ''), array: m[1] === '[' } : undefined
}

function stripManagedToml(text: string): string {
  const blocks: { name: string; array: boolean; start: number; end: number; managed: boolean }[] = []
  for (const s of tomlStatements(text)) {
    const cur = blocks.at(-1)
    const header = tomlHeader(s.src)
    if (header && !(cur?.managed && header.name.startsWith(`${cur.name}.`))) {
      blocks.push({ ...header, start: s.start, end: s.end, managed: false })
    } else if (cur) {
      // A block ends at its last key, so comments before the next table stay put.
      cur.end = s.end
      if (cur.array && new RegExp(`^${MANAGED_KEY}\\s*=\\s*true\\b`).test(s.src)) cur.managed = true
    }
  }
  let out = text
  for (const b of blocks.filter((b) => b.managed).reverse()) {
    const tail = out.slice(b.end)
    // Take back the one newline we put before the block, unless that would glue
    // the previous line onto whatever the user has since written after us.
    const head = out.slice(0, b.start).replace(tail ? /(^|\n)\r?\n$/ : /()\r?\n$/, '$1')
    out = head + tail
  }
  return out
}

/**
 * Replace our tagged `[[key]]` blocks in `text` with `managed`, leaving every
 * other byte alone. An empty `managed` removes them, restoring the original.
 */
export function spliceManagedToml(text: string, managed: Record<string, unknown>): string {
  const base = stripManagedToml(text)
  const statements = tomlStatements(base)
  for (const [key, entries] of Object.entries(managed)) {
    if (!Array.isArray(entries) || !entries.every(isManaged)) {
      throw new Error(`only tagged [[${key}]] entries can be written to a TOML config`)
    }
    // `[[hooks]]` after `hooks = [...]` or `[hooks]` is a duplicate key, which
    // would stop the agent from loading its config at all.
    let inRoot = true
    for (const { src } of statements) {
      const header = tomlHeader(src)
      if (header) inRoot = false
      if (header?.array && header.name === key) break
      const clash = header
        ? header.name === key || header.name.startsWith(`${key}.`)
        : inRoot && new RegExp(`^(["']?)${key}\\1\\s*[.=]`).test(src)
      if (clash) throw new Error(`\`${key}\` is already defined as \`${src.split('\n')[0]}\`; rewrite it as [[${key}]] blocks (or delete it if empty) and sync again`)
    }
  }
  const block = emitToml(managed)
  return base && block ? `${base}\n${block}` : base + block
}

export function emitToml(obj: Record<string, unknown>): string {
  const scalars: string[] = []
  const tables: string[] = []
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue
    if (Array.isArray(v) && v.every((e) => typeof e === 'object' && e !== null && !Array.isArray(e))) {
      for (const entry of v as Record<string, unknown>[]) {
        tables.push(`[[${k}]]`)
        for (const [ek, ev] of Object.entries(entry)) {
          if (ev !== undefined) tables.push(`${ek} = ${tomlValue(ev)}`)
        }
        tables.push('')
      }
    } else if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
      tables.push(`[${k}]`)
      for (const [ek, ev] of Object.entries(v as Record<string, unknown>)) {
        if (ev !== undefined) tables.push(`${ek} = ${tomlValue(ev)}`)
      }
      tables.push('')
    } else {
      scalars.push(`${k} = ${tomlValue(v)}`)
    }
  }
  return [...scalars, scalars.length ? '' : null, ...tables].filter((l) => l !== null).join('\n').replace(/\n{3,}/g, '\n\n')
}

function tomlValue(v: unknown): string {
  if (typeof v === 'string') return JSON.stringify(v)
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  if (Array.isArray(v)) return `[${v.map(tomlValue).join(', ')}]`
  return JSON.stringify(v)
}

// --- YAML ------------------------------------------------------------------
// A shallow reader (enough to detect an existing `hooks:` block and refuse to
// clobber it) plus a full emitter for the snippets we print.

export function parseYamlShallow(text: string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const line of text.split('\n')) {
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (m) out[m[1]!] = m[2]!.trim() === '' ? {} : m[2]!.trim()
  }
  return out
}

export function emitYaml(value: unknown, indent = 0): string {
  const pad = '  '.repeat(indent)
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'string') return needsQuote(value) ? JSON.stringify(value) : value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]'
    return value
      .map((v) => {
        const body = emitYaml(v, indent + 1)
        if (typeof v === 'object' && v !== null) {
          return `${pad}- ${body.trimStart()}`
        }
        return `${pad}- ${body}`
      })
      .join('\n')
  }
  const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined)
  if (entries.length === 0) return '{}'
  return entries
    .map(([k, v], i) => {
      const prefix = i === 0 && indent > 0 ? '' : pad
      if (typeof v === 'object' && v !== null) {
        const nested = emitYaml(v, indent + 1)
        if (nested === '{}' || nested === '[]') return `${prefix}${k}: ${nested}`
        return `${prefix}${k}:\n${nested}`
      }
      return `${prefix}${k}: ${emitYaml(v, indent + 1)}`
    })
    .join('\n')
}

function needsQuote(s: string): boolean {
  return (
    s === '' ||
    /^[\s>|*&!%@`{}[\]#,]/.test(s) ||
    /[:#]\s/.test(s) ||
    /^(true|false|null|yes|no|on|off|~)$/i.test(s) ||
    /^-?\d/.test(s) ||
    s.includes('\n')
  )
}
