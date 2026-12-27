// Only rewrite new tool results. Never edit a provider payload or an old prefix.
const file = /^[\w./-]{1,92}\.(?:go|rs|ts|js|py|c|h|sh|tsx|jsx|cpp|vue|svelte|toml|md|mjs|css|zig|hpp|kt|sql)$/
const sed = /(?:^|[;|\n])\s*sed\s+-n\s+['"]?([\d,p;]+)['"]?\s+([\w./-]+)(?=\s|$|[;|])/g

// Coordinates, not file contents. Ignore the retained tail and the previous epoch.
export function atlas(branch: any[], cut: any) {
  const history = cut.preserveData?.openaiRemoteCompaction?.replacementHistory
  const full = !cut.providerReplayThroughEntryId && history?.some((q:any) => q.type === 'compaction') &&
    history.every((q:any) => q.type === 'compaction' || q.role === 'user')
  const end = full ? (branch.at(-1)?.id === cut.id ? branch.length-1 : branch.length)
    : branch.findIndex(x => x.id === (cut.providerReplayThroughEntryId ?? cut.firstKeptEntryId))
  const hits = new Map<string, {n: number, age: number, last: number, ranges: string[]}>()
  let age = 1
  for (let j = end - 1; j >= 0 && age <= 100; j--) {
    const x = branch[j]
    if (x.type === 'compaction') break
    if (x.message?.role !== 'assistant' || !Array.isArray(x.message.content)) continue
    const add = (path: string, range = '') => {
      if (!file.test(path) || path.startsWith('/') || path.includes('..')) return
      const h = hits.get(path) ?? {n: 0, age, last: 0, ranges: [] as string[]}
      if (h.last !== age) h.n++
      h.last=age
      if (range && h.ranges.length < 2 && !h.ranges.includes(range)) h.ranges.push(range)
      hits.set(path, h)
    }
    for (const q of x.message.content) {
      if (q.type !== 'toolCall') continue
      if (q.name === 'read') {
        const [p, r] = String(q.arguments?.path ?? '').split(':')
        add(p, /^\d{1,6}(?:-\d{1,6})?$/.test(r) ? r : '')
      }
      if (q.name === 'bash') for (const [, ranges, p] of String(q.arguments?.command ?? '').matchAll(sed))
        for (const [, a, b] of ranges.matchAll(/(\d{1,6})(?:,(\d{1,6}))?p/g)) add(p, b ? `${a}-${b}` : a)
    }
    age++
  }
  const score = (h: {n:number,age:number}) => h.n ** .65 / h.age ** .45
  const rows = [...hits].filter(([, h]) => h.n >= 2).sort((a,b) => score(b[1])-score(a[1]))
    .slice(0, 6).map(([p,h]) => p + (h.ranges.length ? ':' + h.ranges.join(',') : ''))
  return rows.length ? 'Earlier lookups (lines may shift): ' + rows.join(' ') : ''
}

// Consecutive rg/grep hits only. The count delimits a group even in mixed output.
export function groupHits(text: string) {
  const lines = text.split('\n'), out: string[] = []
  for (let i=0; i<lines.length;) {
    const p = /^([\w./-]{8,180}:)\d+:/.exec(lines[i])?.[1]
    let j=i+1
    if (p) while (j<lines.length && lines[j].startsWith(p) && /^\d+:/.test(lines[j].slice(p.length))) j++
    if (p && j-i >= 3 && (j-i-1)*p.length >= 80) {
      out.push(`[${p.slice(0,-1)} ×${j-i}]`)
      while (i<j) out.push(lines[i++].slice(p.length))
    } else while (i<j) out.push(lines[i++])
  }
  return out.join('\n')
}

// Same local path or same plain shell read. Retain the edges and all changed lines.
function source(name: string, args: any) {
  if (name === 'read' && /^[\w./-]+(?::\d+(?:-\d+)?)?$/.test(args?.path ?? ''))
    return args.path.split(':')[0]
  if (name === 'bash') return /^(?:cat|sed -n ['"]?[\d,;p]+['"]?) ([\w./-]+)$/.exec(args?.command ?? '')?.[1]
}
const codePaths = (cmd:string) => (cmd.slice(0,4096).match(/[\w./-]{1,92}\.\w+/g) ?? []).filter(p => file.test(p))
type Prior = {path?:string, files:string[], text:string, index:number}
export function overlap(text: string, old: string, ref: string) {
  if (text === old) return `[Identical to ${ref}]`
  const lines = text.split('\n'), prev = old.split('\n')
  const pos = new Map<string,number>()
  prev.forEach((s,i) => { if (s.length >= 12) pos.set(s, pos.has(s) ? -1 : i) })
  let result = '', start = 0
  for (let i=0; i<lines.length; i++) {
    const k = pos.get(lines[i]) ?? -1
    if (k < 0) continue
    let n=1
    while (i+n < lines.length && lines[i+n] === prev[k+n]) n++
    if (n >= 8 && lines.slice(i+1,i+n-1).join('\n').length >= 480) {
      result += lines.slice(start,i+1).join('\n') + `\n[… identical to ${ref} rows ${k+2}-${k+n-1}]\n`
      start = i+n-1
    }
    i += n-1
  }
  return result ? result + lines.slice(start).join('\n') : text
}

export default function lean(pi:any) {
  let prior: Prior[] = [], pending = '', count = 0, age = 0
  for (const k of ['session_start','session_switch','session_branch'])
    pi.on(k, () => { prior=[]; pending='' })
  pi.on('turn_start', () => {
    prior=[]
    if (pending && ++age > 4) pending=''
  })
  pi.on('session_compact', (e:any, ctx:any) => {
    prior=[]; pending=''; age=0
    if (e.compactionEntry?.method === 'remote') pending=atlas(ctx.sessionManager.getBranch(),e.compactionEntry)
  })
  // Observe only text actually present on the wire, never raw history or a stale digest.
  pi.on('before_provider_request', (e:any) => {
    prior=[]
    const input=e.payload?.input
    if (!Array.isArray(input)) return
    const calls=new Map<string,{path?:string,files:string[]}>()
    count=0
    for (const m of input.slice(-160)) {
      if (m?.type === 'function_call' && (m.name === 'read' || m.name === 'bash')) {
        try {
          const args=JSON.parse(m.arguments)
          const path=source(m.name,args)
          const files=m.name === 'bash' && !path ? codePaths(args.command ?? '') : []
          if (path || files.length) calls.set(m.call_id,{path,files})
        } catch { /* not a plain file lookup */ }
      }
      if (m?.type !== 'function_call_output' && m?.type !== 'custom_tool_call_output') continue
      count++
      const call=calls.get(m.call_id), out=m.output
      const text=Array.isArray(out) && out.length===1 && out[0]?.type==='input_text' ? out[0].text : out
      if (call && typeof text === 'string' && text.length >= 640 && text.length <= 64000 &&
          !text.includes(' to pre-batch tool output -')) prior.push({...call,text,index:count})
    }
  })
  pi.on('tool_result', (e:any) => {
    if (!['read','bash'].includes(e.toolName) || e.isError || e.content?.length !== 1) return
    const part=e.content[0], d=e.details
    const trunc=d?.meta?.truncation
    const page=e.toolName === 'read' && trunc?.truncatedBy === 'lines' && trunc.shownRange &&
      /:\d+-\d+$/.test(e.input?.path ?? '')
    if (part.type !== 'text' || !part.text || d?.raw || e.input?.path?.endsWith(':raw') ||
        (trunc && !page) || d?.meta?.limits ||
        d?.backgroundJobs?.length || d?.changes?.length || d?.exitCode || d?.async) return
    const shell=e.toolName === 'bash'
    if (shell && typeof e.input?.command !== 'string') return
    if (!shell && d?.meta?.source?.type !== 'path') return
    let text=part.text
    // Completed PTY output can carry a lookup note, but never shorten its contents.
    const lookup=!e.input?.pty && (!shell || d?.access === 'read')
    if (!lookup && !(pending && shell && e.input.pty && d?.wallTimeMs != null)) return
    if (lookup && text.length >= 640 && text.length <= 64000) {
      const path=source(e.toolName,e.input)
      const files=path ? [path] : shell && /\b(?:rg|sed|grep|cat)\s/.test(e.input.command) ? codePaths(e.input.command) : []
      const footer=page ? text.match(/\n\n\[Showing lines [^\n]+\]$/)?.[0] ?? '' : ''
      const body=text.slice(0,text.length-footer.length)
      if (!page || footer) for (let i=prior.length-1, n=0; i>=0 && n<12; i--) {
        const a=prior[i]
        if (!files.some(p=>p===a.path || a.files.includes(p))) continue
        n++
        const old=footer && a.text.endsWith(footer) ? a.text.slice(0,-footer.length) : a.text
        const candidate=overlap(body,old,`pre-batch tool output -${count-a.index+1}`)
        if (candidate.length+footer.length < text.length) text=candidate+footer
        if (body === old) break
      }
      if (shell && /(?:^|[;\n|])\s*(?:rg|grep)\s/.test(e.input.command)) text=groupHits(text)
    }
    if (pending) { text += '\n' + pending; pending='' }
    if (text !== part.text) return {content:[{...part,text}]}
  })
}
