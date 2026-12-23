import type { HookEvent, Matcher } from './types.js'

/**
 * Tool names are the least portable thing in this whole space: the shell tool is
 * `Bash` on Claude Code and Codex, `terminal` on OpenHands, `run_shell_command`
 * on Gemini/Qwen, `execute_bash` on Kiro, `shell` on goose, `bash` on Crush,
 * `launch-process` on Auggie, `run_command` on Antigravity. `match.shell()`
 * exists so nobody has to memorize that table.
 */
export const SHELL_TOOLS = [
  'bash',
  'shell',
  'terminal',
  'run_shell_command',
  'run_command',
  'execute_bash',
  'launch-process',
  'runcommand',
  'exec',
  'run_terminal_cmd',
  'str_replace_editor_bash',
  'execute',
  'exec_command',
  'powershell',
  'run_in_terminal',
]

export const EDIT_TOOLS = [
  'edit',
  'write',
  'multiedit',
  'apply_patch',
  'applypatch',
  'create',
  'str_replace_editor',
  'write_file',
  'edit_file',
  'replace',
  'fs_write',
  'save-file',
  'str-replace-editor',
  'create_file',
  'insert_edit_into_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'NotebookEdit',
]

export const READ_TOOLS = ['read', 'read_file', 'readfile', 'read_many_files', 'view', 'view_file', 'fs_read', 'cat', 'NotebookRead']

function norm(s: string | undefined): string {
  return (s ?? '').toLowerCase().replace(/[-_\s]/g, '')
}

/** Both sides go through `norm`: comparing it to a raw `write_file` never matches. */
function isOneOf(tools: string[]): (name: string | undefined) => boolean {
  const names = new Set(tools.map(norm))
  return (name) => names.has(norm(name))
}
const isShellTool = isOneOf(SHELL_TOOLS)
const isEditTool = isOneOf(EDIT_TOOLS)
const isReadTool = isOneOf(READ_TOOLS)

function testPattern(value: string | undefined, pattern: string | RegExp): boolean {
  if (value === undefined) return false
  if (pattern instanceof RegExp) return pattern.test(value)
  return norm(value) === norm(pattern)
}

/** Best-effort extraction of a shell command out of any agent's payload shape. */
export function commandOf(ev: HookEvent): string | undefined {
  if (ev.command) return ev.command
  const i = ev.toolInput ?? {}
  for (const k of ['command', 'cmd', 'CommandLine', 'commandLine', 'script', 'shell_command']) {
    const v = i[k]
    if (typeof v === 'string') return v
  }
  return undefined
}

/** Same idea for file paths. */
export function pathOf(ev: HookEvent): string | undefined {
  if (ev.filePath) return ev.filePath
  const i = ev.toolInput ?? {}
  for (const k of ['file_path', 'filePath', 'path', 'target_file', 'TargetFile', 'AbsolutePath', 'file', 'absolute_path']) {
    const v = i[k]
    if (typeof v === 'string') return v
  }
  return undefined
}

/**
 * Every file a call touches. Codex's `apply_patch` has no path argument: the
 * files are named inside the patch, and one patch can edit several.
 */
export function pathsOf(ev: HookEvent): string[] {
  const p = pathOf(ev)
  if (p !== undefined) return [p]
  if (norm(ev.toolName) !== 'applypatch') return []
  const patch = [commandOf(ev), contentOf(ev), ev.toolInput?.input].filter((s) => typeof s === 'string').join('\n')
  return [...patch.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm)].map((m) => m[1]!.trim())
}

/**
 * Content the agent is about to write. Used by content-scanning hooks
 * (secret detection) so they can inspect an edit before it lands.
 */
export function contentOf(ev: HookEvent): string | undefined {
  const i = ev.toolInput ?? {}
  const parts: string[] = []
  for (const k of ['content', 'new_string', 'newString', 'new_str', 'text', 'patch', 'code_edit', 'file_text', 'CodeContent', 'ReplacementContent']) {
    const v = i[k]
    if (typeof v === 'string') parts.push(v)
  }
  const edits = i.edits
  if (Array.isArray(edits)) {
    for (const e of edits) {
      const s = (e as Record<string, unknown>)?.new_string ?? (e as Record<string, unknown>)?.newString
      if (typeof s === 'string') parts.push(s)
    }
  }
  return parts.length ? parts.join('\n') : undefined
}

/** Minimal glob: supports `*`, `**`, `?`, and `{a,b}`. Matched against the path tail too. */
export function globToRegExp(glob: string): RegExp {
  let out = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!
    if (c === '*') {
      if (glob[i + 1] === '*') {
        out += '.*'
        i++
        if (glob[i + 1] === '/') i++
      } else {
        out += '[^/]*'
      }
    } else if (c === '?') out += '[^/]'
    else if (c === '{') out += '('
    else if (c === '}') out += ')'
    else if (c === ',') out += '|'
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`(^|/)${out}$`)
}

export const match = {
  /** Matches everything. Useful as an explicit "audit all of it". */
  all(): Matcher {
    return () => true
  },

  /** Match by tool name — string compare is case/underscore insensitive. */
  tool(...patterns: (string | RegExp)[]): Matcher {
    return (ev) => patterns.some((p) => testPattern(ev.toolName, p))
  },

  /**
   * Any shell-ish tool, on any agent. Pass a pattern to also require the
   * command text to match: `match.shell(/rm -rf/)`.
   */
  shell(pattern?: string | RegExp): Matcher {
    return (ev) => {
      const isShell =
        ev.event === 'preShell' ||
        ev.event === 'postShell' ||
        isShellTool(ev.toolName)
      if (!isShell) return false
      if (!pattern) return true
      const cmd = commandOf(ev)
      if (cmd === undefined) return false
      return pattern instanceof RegExp ? pattern.test(cmd) : cmd.includes(pattern)
    }
  },

  /** Alias that reads better in config files. */
  bash(pattern?: string | RegExp): Matcher {
    return match.shell(pattern)
  },

  /** Any file-writing tool, optionally restricted to paths matching a glob. */
  edit(glob?: string): Matcher {
    return (ev) => {
      const isEdit = ev.event === 'postFileEdit' || isEditTool(ev.toolName)
      if (!isEdit) return false
      if (!glob) return true
      return pathsOf(ev).some((p) => globToRegExp(glob).test(p))
    }
  },

  /** Any file-reading tool, optionally restricted by glob. */
  read(glob?: string): Matcher {
    return (ev) => {
      const isRead = ev.event === 'preReadFile' || isReadTool(ev.toolName)
      if (!isRead) return false
      if (!glob) return true
      const p = pathOf(ev)
      return p !== undefined && globToRegExp(glob).test(p)
    }
  },

  /** Match on the file path regardless of which tool touched it. */
  path(...globs: string[]): Matcher {
    const res = globs.map(globToRegExp)
    return (ev) => pathsOf(ev).some((p) => res.some((r) => r.test(p)))
  },

  /** Match on the user's prompt text. */
  prompt(pattern: string | RegExp): Matcher {
    return (ev) => {
      const p = ev.prompt
      if (p === undefined) return false
      return pattern instanceof RegExp ? pattern.test(p) : p.includes(pattern)
    }
  },

  /** Match anywhere in the payload — command, path, content, prompt. */
  content(pattern: RegExp): Matcher {
    return (ev) => {
      const hay = [commandOf(ev), pathOf(ev), contentOf(ev), ev.prompt].filter(Boolean).join('\n')
      return pattern.test(hay)
    }
  },

  /** Restrict a hook to specific agents from inside the matcher chain. */
  agent(...ids: string[]): Matcher {
    return (ev) => ids.includes(ev.agent)
  },

  /**
   * Match MCP tools. Agents namespace them differently — `mcp__server__tool`
   * (Claude Code), `@server/tool` (Amazon Q, Kiro), `tool_server` (Auggie).
   */
  mcp(server?: string): Matcher {
    return (ev) => {
      const n = ev.toolName ?? ''
      const isMcp = n.startsWith('mcp__') || n.startsWith('@') || ev.raw.is_mcp_tool === true
      if (!isMcp) return false
      return server ? n.includes(server) : true
    }
  },

  // --- combinators -------------------------------------------------------

  and(...ms: Matcher[]): Matcher {
    return (ev) => ms.every((m) => m(ev))
  },
  or(...ms: Matcher[]): Matcher {
    return (ev) => ms.some((m) => m(ev))
  },
  not(m: Matcher): Matcher {
    return (ev) => !m(ev)
  },
  /** Arbitrary predicate, for when the built-ins run out. */
  where(fn: (ev: HookEvent) => boolean): Matcher {
    return fn
  },
}
