import { EditTool } from '@oh-my-pi/pi-coding-agent/edit'

// OMP 19.7.0: shorten at the source, before schema hashing and compaction.
// Keep the native example, Lark grammar, schema and executor unchanged.
const patchHelp = `Submit one patch directly, never via bash. Paths resolve from session cwd, not shell cd. Combine files between *** Begin Patch and *** End Patch, each marker on its own line.
*** Add File: path — prefix every new line with +.
*** Delete File: path — no body.
*** Update File: path — optional immediate *** Move to: newpath, then @@ hunks (omit only for rename alone). Prefix whole lines with space for context, - to remove, + to insert. Match existing lines exactly; include three context lines per side where available, sharing overlaps. Use @@ class/function headers to disambiguate.`

function compactPatchHelp() {
  const proto = EditTool.prototype
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'description')
  const original = descriptor?.get
  if (!descriptor?.configurable || !original || original.name === 'compactDescription') return
  Object.defineProperty(proto, 'description', {
    ...descriptor,
    get: function compactDescription(this: EditTool) {
      const text = original.call(this)
      return this.mode === 'apply_patch' && text.startsWith('Edit files: pass the patch') ? patchHelp : text
    },
  })
}

// Match numbered lines against the post-edit side of one hunk, including context.
// Keep edit metadata (including the TUI diff), diagnostics and surrounding lines.
export default function (pi: any) {
  compactPatchHelp()
  pi.on('tool_result', (event: any) => {
    if (event.toolName !== 'edit' || event.isError || event.content?.length !== 1) return
    const part = event.content[0], patch = event.input?.input
    if (part.type !== 'text' || typeof part.text !== 'string' || part.text.length < 350 ||
        typeof patch !== 'string' || !patch.startsWith('*** Begin Patch\n')) return
    const sections = patch.split(/^\*\*\* (?:Update|Add|Delete) File: /m).slice(1)
    if (!sections.length || sections.length > 64) return
    const files = new Map<string, string>()
    for (const section of sections) {
      const path = section.split('\n', 1)[0]
      if (files.has(path) || section.includes('\n*** Move to: ')) return
      // Remove deletions, normalize context to additions. Keep @@ as a barrier.
      files.set(path, section.replace(/^-.*\n/gm, '').replace(/^ /gm, '+') + '\n')
    }
    let source = '', saved = false, added = new Set<string>()
    const lines = part.text.split('\n'), result: string[] = []
    for (let i = 0; i < lines.length;) {
      const line = lines[i]
      if (line.startsWith('[') && line.endsWith(']')) {
        source = files.get(line.slice(1, -1)) ?? ''
        added = new Set(source.split('\n').filter(s => s.startsWith('+')).map(s => s.slice(1)))
      }
      const match = source && /^(\d+):/.exec(line)
      if (!match) { result.push(line); i++; continue }
      const first = Number(match[1]), start = i
      while (i < lines.length) {
        const prefix = `${first + i - start}:`
        if (!lines[i].startsWith(prefix) || !added.has(lines[i].slice(prefix.length))) break
        i++
      }
      if (i === start) { result.push(line); i++; continue }
      const run = lines.slice(start, i)
      const marker = `… lines ${first + 1}–${first + run.length - 2} match patch`
      if (run.length >= 4 && run.slice(1,-1).join('\n').length >= 112 &&
          source.includes('\n+' + run.map(s => s.slice(s.indexOf(':') + 1)).join('\n+') + '\n')) {
        result.push(run[0], marker, run[run.length - 1])
        saved = true
      } else result.push(...run)
    }
    if (saved) return {content: [{...part, text: result.join('\n')}]}
  })
}
