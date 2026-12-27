"""Read-only OMP usage audit. Reports aggregates, never commands or message text.

Counts main files plus their model_usage records, not subagent logs. Cache ages
track prompt positions, not semantic identity. A compaction restarts the clock.
"""
import argparse
import json
from collections import Counter, defaultdict
from datetime import datetime
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('count', nargs='?', default=20, type=int)
parser.add_argument('omit', nargs='?', help='exclude files containing this string in their name')
parser.add_argument('--since', type=datetime.fromisoformat, help='only sessions started since ISO date/time (local unless offset given)')
args = parser.parse_args()
if args.count < 1:
    parser.error('count must be positive')
root = Path.home() / '.omp/agent/sessions'
seen = set()
usage = defaultdict(Counter)
origins = defaultdict(Counter)
age = Counter()
small = Counter()
stats = Counter()


def events(path):
    birth = None
    with path.open() as stream:
        for line in stream:
            try:
                x = json.loads(line)
            except json.JSONDecodeError:
                stats['incomplete_records'] += 1
                continue
            if x['type'] == 'session':
                birth = x['timestamp']
                if args.since and datetime.fromisoformat(birth).timestamp() < args.since.timestamp():
                    return
            if birth and x.get('timestamp', birth) >= birth:
                yield x


def charge(group, u):
    usage[group].update(n=1, fresh=u['input'], cached=u['cacheRead'],
                        generated=u['output'], write=u.get('cacheWrite', 0))


def audit(path):
    previous = output = step = 0
    blocks, pending, aux = [], [], []
    reset = True
    for x in events(path):
        t = x['type']
        m = x.get('message', {})
        role = m.get('role')
        if t == 'model_usage' and x.get('usage', {}).get('totalTokens'):
            aux.append(x)
        if t == 'compaction':
            reset = True
        if t == 'custom_message' or role == 'user':
            pending.append('user/notice')
        if role == 'toolResult':
            name = m['toolName']
            if name == 'bash' and (m.get('details') or {}).get('changes'):
                name = 'bash+changes'
            if name == 'edit':
                text = ''.join(v.get('text','') for v in m['content'] if isinstance(v, dict))
                stats['edit_results'] += 1
                stats['echo_ranges'] += text.count(' match patch\n')
            pending.append(name)
        u = m.get('usage', {})
        if role != 'assistant' or not u.get('totalTokens'):
            continue
        rid = m.get('responseId')
        if rid and rid in seen:
            pending.clear()
            continue
        if rid:
            seen.add(rid)
        step += 1
        charge('main', u)
        cached = u['cacheRead']
        p = u['input'] + cached + u.get('cacheWrite', 0)
        if reset:
            kind = 'start' if step == 1 else 'post-compaction'
            if step > 1:
                stats['resets'] += 1
                stats['reset_tokens'] += p
            blocks.clear()
            previous = 0
            reset = False
        else:
            kind = pending[0] if len(pending) == 1 else 'mixed/other'
        for lo, hi, born, origin in blocks:
            hit = max(0, min(hi, cached) - lo)
            miss = max(0, min(hi, p) - max(lo, cached))
            a = step - born
            bucket = '1-9' if a < 10 else '10-49' if a < 50 else '50-99' if a < 100 else '100+'
            age[bucket] += hit
            origins[origin]['cached'] += hit
            origins[origin]['replay'] += miss
        while blocks and blocks[-1][0] >= p:
            blocks.pop()
        if blocks:
            blocks[-1][1] = min(blocks[-1][1], p)
        if p > previous:
            blocks.append([previous, p, step, kind])
            origins[kind]['added'] += p - previous
            origins[kind]['cached'] += max(0, cached - previous)
            age['prior/unknown'] += max(0, cached - previous)
        residual = p - previous - output
        if previous and 0 <= previous - cached < 50 and p >= 100000 and len(pending) == 1:
            if kind != 'user/notice' and 0 <= residual <= 250:
                small[kind] += 1
        pending.clear()
        previous, output = p, u['output']
    if step:
        for x in aux:
            charge(x['purpose'], x['usage'])
    return bool(step)


for path in sorted(root.glob('*/*.jsonl'), key=lambda f: f.stat().st_mtime, reverse=True):
    if args.omit and args.omit in path.name:
        continue
    if audit(path):
        stats['sessions'] += 1
    if stats['sessions'] >= args.count:
        break
if not stats['sessions']:
    print('No matching sessions with model usage.')
    raise SystemExit
assert sum(age.values()) == sum(v['cached'] for v in origins.values()) == usage['main']['cached']
print(dict(stats))
print('Reference USD only (8 input / 0.4 cached / 40 output per million, cache writes excluded)')
print(f'{"group":22} {"calls":>6} {"input":>11} {"cache":>13} {"output":>10} {"USD":>9}')
total = sum(usage.values(), Counter())
for name, v in [*usage.items(), ('total', total)]:
    cost = (8*v['fresh'] + .4*v['cached'] + 40*v['generated']) / 1e6
    print(f"{name:22} {v['n']:6} {v['fresh']:11,} {v['cached']:13,} {v['generated']:10,} {cost:9.2f}")
if total['write']:
    print('Cache writes:', total['write'])
print('Main cache by age:', dict(age))
print('Origin (includes preceding generation) | growth | cached | uncached replay | avg repeats')
for k,v in sorted(origins.items(), key=lambda kv: -kv[1]['cached']):
    print(f"{k:22} {v['added']:10,} {v['cached']:13,} {v['replay']:10,} {v['cached']/v['added']:6.1f}")
print('Single-tool steps at 100k+ with estimated result <=250:', dict(small))
