from hashlib import sha256
from os import environ
from pathlib import Path
from shutil import copyfile
from subprocess import check_output
from tempfile import TemporaryDirectory

# OMP 19.7.0 bundled Markdown assets, verified against the release sources.
assets = {
    'read': (319067358, 3686, '0ced317d6145f2b03b65e5785a8f4bc58c18472631903a445f2a7c43a13375a3',
             """Read one path, URI or URL per call. Batch independent reads in one turn. Select inline in path (1-based, inclusive): :N, :N-, :N-M, :N+count, :-N (last N), :5-9,15,20-31. Single range adds 1 line before/3 after; blocks may add boundaries. :2-8:raw exact, no prefixes or width cap. Bare code outlines declarations; never infer omitted bodies. Directories page by range; child previews cap at 12.
Web: reader text, :raw HTML; end bare host:port with /. Documents (PDF, Office, EPUB) extract text; notebooks show cells. Images inline; SVG/SVGZ text or :img raster. Video grid+metadata, :412 frame or :90s, :01:23, :1h5m42s (ffmpeg). :conflicts lists merge blocks.
SQLite: file.db tables, :table schema/rows, :table:key primary key, ?limit=, ?where=, ?q=SELECT. Archives (ZIP/TAR/7z/RAR/ISO/packages): archive.ext:member/path. JSON/JSONL/NDJSON: ?q=<jq filter> (%26 for & inside filter), &raw=true unquotes strings, &compact=true one line/value, &offset=N&limit=N pages results. ELF/PE/Mach-O metadata; universal Mach-O :@arch."""),
    'bash': (319032694, 6458, 'adb050acc16080bde7921036dae993a2745dfbbc2249bf172c14df1c359a6191',
             'Persistent Bash on the user’s Linux workstation. Each call starts in the session cwd with `set -e` off. Builtins accept internal URIs. Use `pty` for interactive commands. Run independent tasks in parallel. Background long jobs with `cmd &`. Keep working and use `wait` only when progress depends on the result. `notify` reports background lines matching a regex.'),
    'ask': (318603160, 7534, '0d180239212e99f9292b6bd435383e0cf3a1bf7296326f8ae2f5f38ca51c962d',
            'Use `ask` whenever user input would change the next step. Ask early about scope or preferences and again as new tradeoffs emerge. Keep each form minimal. Give just enough context to choose, with a recommendation and 2–5 options or a free text field. Use one plain HTML <form> with labeled controls. No scripts, styles or buttons. Give each question a name. Radio or checkbox options share that name, use distinct values and get “Other” automatically.'),
    'web_search': (319011426, 742, '16a2a307319655a7d204487e29d863b154a122c457a3b0ac648148cfe714de71',
                   'Check uncertain or time-sensitive claims online. Narrow searches with `site:`, `after:` or `before:`. Prefer primary sources.'),
}
# Memory tools are registered at session startup, not by render-system.
memory = {
    'retain': (319066366, 990, '394cca2cccfb2a11e57b5b5f5d82dd4ab6ab7f86a0eb1d3b1553b84a195548e9',
               'Batch durable, self-contained facts. Use global only across projects.'),
    'recall': (319065070, 952, '79eb3d08ae75533c479aa53b6331533764b536b24126f36726a8698c1ef5c160',
               'Search memory before relying on prior context. … marks clipped previews.'),
    'memory_edit': (319063502, 1566, '6d90cf9c4c0d8693608d8fcdb3f08bb44e7e04003071ecdee92ff5e64b74d6dc',
                    'Use recalled IDs. [facts] read-only. Invalidate stale entries. Working memory only: forget permanently or update after reading full memory://<id> (replaces entire content).'),
}
# Leave all conditional repository instructions between these spans intact.
context = {
    'workstation': (321408926, 418, '1b506752db87c7cf613205597dac4683e52de328f73866c82c65de93f5beef49', ''),
    'verification': (321412874, 1454, '994d7ad27219070d639978db7cf16a828761e2479559faf6fbe498dc42bb1897', ''),
}
source = Path('/usr/local/bin/omp')
target = Path.home() / '.local/lib/omp-mini/omp'
target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
with TemporaryDirectory(dir=target.parent) as tmp:
    out = Path(tmp) / 'omp'
    copyfile(source, out)
    with out.open('r+b') as f:
        for name, (offset, size, digest, text) in (assets | memory | context).items():
            f.seek(offset)
            if sha256(f.read(size)).hexdigest() != digest:
                raise SystemExit(f'Unexpected OMP build: {name} template mismatch')
            data = text.encode('utf-16le')
            if len(data) > size:
                raise SystemExit(f'{name} description too long')
            f.seek(offset)
            f.write(data + b' \x00' * ((size - len(data)) // 2))
    out.chmod(0o700)
    for name, (_, _, _, text) in assets.items():
        args = ['render-system', '--tool', name]
        original = check_output([source, *args])
        compact = check_output([out, *args])
        if text.encode() not in compact or len(compact) >= len(original) or compact.split(b'\n{\n', 1)[1] != original.split(b'\n{\n', 1)[1]:
            raise SystemExit(f'Unexpected render or schema: {name}')
        print(name, len(original), '->', len(compact))
    args = ['render-system', '--no-rules', '--no-skills', '--no-project']
    original = check_output([source, *args], cwd=tmp)
    compact = check_output([out, *args], cwd=tmp)
    # The default OMP persona contains additional, unrelated <critical> blocks.
    if not compact.strip() or any(original.count(tag) - compact.count(tag) != 1
                                  for tag in (b'<workstation>', b'<critical>')):
        raise SystemExit('Unexpected system prompt')
    # Probe the schemas without depending on the user's model or memory settings.
    from json import loads
    from subprocess import run, PIPE
    config = Path(tmp) / 'config.yml'
    config.write_text('''memory:
  backend: mnemopi
mnemopi:
  noEmbeddings: true
  autoRecall: false
  autoRetain: false
''')
    probe = Path(tmp) / 'probe.ts'
    probe.write_text("""export default function(pi: any) {
        pi.on('session_start', () => console.error('TOOLS', JSON.stringify(pi.getAllTools())))
    }""")
    def descriptions(binary):
        proc = run([binary, '--mode', 'rpc', '--no-session', '--no-extensions', '--no-lsp',
                    '--only-mcp=', '--model', 'openai/gpt-4o', '--config', config,
                    '--tools=' + ','.join(memory), '-e', probe],
                   cwd=tmp, env={**environ, 'HOME': tmp},
                   input=b'', stdout=PIPE, stderr=PIPE, timeout=15, check=True)
        for line in proc.stderr.splitlines():
            if line.startswith(b'TOOLS '):
                return {t['name']: t for t in loads(line[6:])}
        raise SystemExit('Missing memory probe output')
    before, after = descriptions(source), descriptions(out)
    for name, (_, _, _, text) in memory.items():
        old = before[name]['description']
        if after[name] != dict(before[name], description=text) or len(text) >= len(old):
            raise SystemExit(f'Unexpected memory tool: {name}')
        print(name, len(old), '->', len(text))
    out.replace(target)
