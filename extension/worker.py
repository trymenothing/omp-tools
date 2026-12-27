"""One trusted, persistent Python namespace per OMP chat."""

import ast
import base64
import builtins
import codecs
import collections
import contextlib
import difflib
import hashlib
import io
import importlib.util
import itertools
import json
import linecache
import math
import marshal
import os
import queue
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import types
import urllib.parse
import urllib.request
import weakref
from collections import Counter, defaultdict
from collections.abc import Mapping
from concurrent.futures import Future, ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from pathlib import Path
from pprint import pprint

# Keep the protocol out of reach of ordinary print(), native stdout and children.
source = os.fdopen(os.dup(0), encoding="utf-8")
sink = os.fdopen(os.dup(1), "w", encoding="utf-8")
with open(os.devnull, "r+") as null:
    os.dup2(null.fileno(), 0)
    os.dup2(null.fileno(), 1)

programs = queue.Queue()
pending = {}
sequence = itertools.count()
lock = threading.Lock()
MAX_OUTPUT = 32 * 1024 * 1024


class History(Mapping):
    def __init__(self):
        self.entries = {}
        self.size = 0
        self.lock = threading.RLock()

    def __getitem__(self, index):
        with self.lock:
            if index == -1 and self.entries:
                index = max(self.entries)
            value = self.entries[index][0]
            return value() if isinstance(value, weakref.ReferenceType) else value

    def __iter__(self):
        with self.lock:
            return iter(sorted(self.entries))

    def __len__(self):
        return len(self.entries)

    def __repr__(self):
        return f"Available: {list(self)}"

    def save(self, index, value, size):
        # Don't keep resources (files, processes, array buffers) alive just for Out.
        if self is Out and type(value) not in (str, bytes, int, float, bool, list, tuple, dict, set, frozenset):
            def expired(_):
                with self.lock:
                    removed = self.entries.pop(index, None)
                    if removed:
                        self.size -= removed[1]
            try:
                value = weakref.ref(value, expired)
            except TypeError:
                if isinstance(value, weakref.ReferenceType):
                    return
        with self.lock:
            self.entries[index] = (value, size)
            self.size += size
            while len(self.entries) > 64 or self.size > MAX_OUTPUT:
                oldest = min(self.entries)
                self.size -= self.entries.pop(oldest)[1]
                if self is In:
                    linecache.cache.pop(f"<eval {oldest}>", None)


In, Out, Cmd = History(), History(), History()


def receive():
    try:
        for line in source:
            frame = json.loads(line)
            if "job" in frame:
                jobs[frame["job"]].feed(frame)
            elif "snapshot" in frame or "restore" in frame or "resume" in frame:
                # State and streamed job frames must cross the fork boundary in order.
                done = threading.Event()
                programs.put(dict(frame, done=done))
                done.wait()
            elif "code" in frame:
                programs.put(frame)
            else:
                if "cmd" in frame:
                    text = frame["value"]
                    Cmd.save(frame["cmd"], text, sys.getsizeof(text))
                # Shell captures have no caller. Interrupted calls may have lost theirs.
                reply = pending.get(frame.get("id"))
                if reply is not None:
                    reply.set_result(frame)
    finally:
        os._exit(0)


def send(frame):
    data = json.dumps(frame, ensure_ascii=False, allow_nan=False)
    with lock:
        sink.write(data + "\n")
        sink.flush()


def request(op, arg, **options):
    key = next(sequence)
    reply = pending[key] = Future()
    try:
        send(dict(id=key, op=op, arg=arg, **options))
        result = reply.result()
    finally:
        pending.pop(key, None)
    if "error" in result:
        detail = "\n" + result["value"] if "cmd" in result else ""
        raise RuntimeError(result["error"] + detail)
    return result


def read(path):
    return request("read", os.fspath(path))["value"]


def edit(patch):
    request("edit", patch)


def web(query, focus=None):
    reply = request("web", query, extra=focus)
    hits = reply["value"]
    return hits if focus is None else (hits, reply["summary"])


def arguments(command):
    if not isinstance(command, str):
        command = [os.fspath(word) for word in command]
        if not command:
            raise ValueError("Empty command")
    return command


def run(command, cwd=None, *, env=None, check=True, timeout=None):
    if timeout is not None and (not math.isfinite(timeout) or not 0 < timeout <= 2147483):
        raise ValueError("timeout must be positive seconds up to 2147483")
    return request("run", arguments(command), cwd=os.path.abspath(cwd or "."), env=env,
                   check=check, timeout=timeout)["value"]


def runner(*, cwd=None, env=None, prefix=()):
    if isinstance(prefix, str):
        raise TypeError("prefix must be an argument list")
    base = Path.cwd() if cwd is None else Path(cwd).absolute()

    def invoke(command, cwd=".", **options):
        if prefix:
            command = [*prefix, command] if isinstance(command, str) else [*prefix, *command]
        options.setdefault("env", env)
        return run(command, base / cwd, **options)

    invoke._runner = dict(cwd=base, env=env, prefix=prefix)
    return invoke


def parallel(fn, items, *, workers=8):
    with ThreadPoolExecutor(max_workers=workers) as pool:
        return list(pool.map(fn, items))


def tmpdir():
    return Path(tempfile.mkdtemp(prefix="omp-tools-"))


def head(x, n=10):
    if n < 0:
        raise ValueError("Expected a nonnegative count")
    return "".join(x.splitlines(True)[:n]) if isinstance(x, str) else x[:n]


def tail(x, n=10):
    if n < 0:
        raise ValueError("Expected a nonnegative count")
    if not n:
        return x[:0]
    return "".join(x.splitlines(True)[-n:]) if isinstance(x, str) else x[-n:]


def grep(x, pattern):
    match = re.compile(pattern).search
    return "\n".join(line for line in x.splitlines() if match(line))


def diff(a, b):
    return "\n".join(difflib.unified_diff(a.splitlines(), b.splitlines(), lineterm=""))


def deadline(timeout):
    if not math.isfinite(timeout) or timeout < 0:
        raise ValueError("Expected a finite nonnegative timeout")
    return time.monotonic() + timeout


def until(fn, timeout=60, interval=1):
    end = deadline(timeout)
    if not math.isfinite(interval) or interval <= 0:
        raise ValueError("Expected a positive interval")
    while True:
        value = fn()
        if value:
            return value
        remaining = end - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("Condition not met")
        time.sleep(min(interval, remaining))


jobs = {}
job_ids = itertools.count(1)


class Job:
    def __init__(self):
        self.id = next(job_ids)
        self.status = "running"
        self.code = None
        self.changed = threading.Condition()
        self.decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        self.buffer = io.StringIO()
        self.cursor = 0
        self.size = 0
        self.observer = False

    def __repr__(self):
        return f"Job {self.id}: {self.status}"

    def feed(self, frame):
        with self.changed:
            done = "status" in frame
            data = base64.b64decode(frame.get("chunk", ""))
            self.size += len(data)
            self.buffer.seek(0, io.SEEK_END)
            self.buffer.write(self.decoder.decode(data, final=done))
            if done:
                self.status, self.code = frame["status"], frame["code"]
                finished = [j for j in jobs.copy().values() if j.status != "running"]
                size = sum(j.size for j in finished)
                for job in finished:
                    if len(jobs) <= 64 and size <= MAX_OUTPUT:
                        break
                    size -= job.size
                    jobs.pop(job.id)
            self.changed.notify_all()

    @property
    def log(self):
        with self.changed:
            return self.buffer.getvalue()

    def tail(self, n=10):
        return tail(self.log, n)

    def new(self):
        with self.changed:
            self.buffer.seek(self.cursor)
            text = self.buffer.read()
            self.cursor = self.buffer.tell()
            return text

    def wait(self, timeout=60):
        end = deadline(timeout)
        with self.changed:
            self.changed.wait_for(lambda: self.status != "running", end - time.monotonic())
            return repr(self)

    def until(self, predicate, timeout=60):
        end = deadline(timeout)
        while True:
            with self.changed:
                self.buffer.seek(self.cursor)
                line = self.buffer.readline()
                if not line and self.status != "running":
                    return repr(self)
                if self.status == "running" and not line.endswith("\n"):
                    remaining = end - time.monotonic()
                    if remaining <= 0:
                        return repr(self)
                    self.changed.wait(remaining)
                    continue
                self.cursor = self.buffer.tell()
            # Predicates may call back into the worker, which needs the receiver thread.
            if predicate(line):
                return line

    def stop(self):
        if self.status == "running":
            if self.observer:
                raise PermissionError("Only the original agent can stop this job")
            request("stop", None, job=self.id)
        return self.wait()


def start(command, cwd=None, *, env=None):
    job = Job()
    jobs[job.id] = job
    try:
        request("start", arguments(command), job=job.id, cwd=os.path.abspath(cwd or "."), env=env)
    except Exception:
        jobs.pop(job.id, None)
        raise
    return job


def whos():
    rows = []
    for name, value in namespace.copy().items():
        if name.startswith("_") or (name in initial and value is initial[name]):
            continue
        label = type(value).__name__
        if type(value) in (str, bytes, list, tuple, dict, set):
            label += f"[{len(value)}]"
        if isinstance(value, Job):
            label = repr(value)
        if type(value) is types.FunctionType and value.__globals__ is namespace:
            code = value.__code__
            args = code.co_varnames[:code.co_argcount + code.co_kwonlyargcount]
            if args:
                label += f" (params: {', '.join(args)})"
        rows.append(f"{name}: {label}")
    return "\n".join(rows)


def encode(value):
    data = marshal.dumps(value)
    if len(data) > MAX_OUTPUT:
        raise ValueError("Snapshot exceeds 32 MiB")
    return base64.b64encode(data).decode("ascii")


def decode(data):
    return marshal.loads(base64.b64decode(data))


def share(name, *, push=()):
    if not isinstance(name, str) or not name.isidentifier() or name.startswith("_"):
        raise ValueError("Expected a public variable name")
    if name in initial or hasattr(builtins, name):
        raise NameError(f"Reserved name: {name}")
    if name not in namespace:
        raise NameError(name)
    if isinstance(push, str):
        raise TypeError("push must be a list of peer names")
    value = namespace[name]
    check_data(value, set())
    request("share", name, data=encode(value), push=list(push))


def check_data(value, seen):
    if type(value) in (str, bytes, int, float, complex, bool, type(None)) or id(value) in seen:
        return
    seen.add(id(value))
    if type(value) is dict:
        for k, v in value.items():
            check_data(k, seen)
            check_data(v, seen)
    elif type(value) in (list, tuple, set, frozenset):
        for v in value:
            check_data(v, seen)
    else:
        raise TypeError(f"Cannot share {type(value).__name__}")


def snapshot():
    # One marshal stream preserves aliasing across globals, defaults and expression history.
    checked = set()
    omitted = []

    def pack(value):
        if type(value) is Job:
            if value.id not in jobs:
                raise TypeError
            return "job", value.id
        if type(value) is type(initial["cwd"]):
            return "path", str(value)
        if type(value) is types.ModuleType:
            module = value.__name__.partition(".")[0]
            # Importing these modules prints text or opens a browser.
            if module in sys.stdlib_module_names and module not in ("this", "antigravity"):
                return "module", value.__name__
        if type(value) is types.FunctionType:
            if value.__globals__ is namespace and value.__closure__ is None:
                check_data((value.__defaults__, value.__kwdefaults__), set())
                return "function", (value.__code__, value.__name__, value.__defaults__, value.__kwdefaults__)
            if value.__globals__ is globals() and hasattr(value, "_runner"):
                options = (str(value._runner["cwd"]), value._runner["env"], value._runner["prefix"])
                check_data(options, set())
                return "runner", options
        if id(value) not in checked:
            seen = set()
            check_data(value, seen)
            checked.update(seen)
        return "data", value

    def collect(items):
        values = {}
        for key, value in items:
            try:
                values[key] = pack(value)
            except (TypeError, ValueError, RecursionError):
                if isinstance(key, str):
                    omitted.append(key)
        return values

    values = collect((k, v) for k, v in namespace.copy().items()
                     if not k.startswith("__") and (k not in initial or v is not initial[k]))
    logs = [(j.id, j.status, j.code, j.log, j.cursor, j.decoder.getstate()) for j in jobs.copy().values()]
    data = (values, dict(In), collect(Out.items()), dict(Cmd), logs, os.getcwd())
    return data, omitted


def restore(data):
    global job_ids
    values, programs, results, commands, logs, directory = data
    os.chdir(directory)
    for number, status, code, text, cursor, state in logs:
        job = Job()
        job.id, job.status, job.code = number, status, code
        job.observer = True
        job.buffer.write(text)
        job.cursor = cursor
        job.size = len(text.encode())
        job.decoder.setstate(state)
        jobs[number] = job
    job_ids = itertools.count(max(jobs, default=0) + 1)

    def unpack(record):
        kind, value = record
        if kind == "function":
            code, name, defaults, kwdefaults = value
            fn = types.FunctionType(code, namespace, name, defaults)
            fn.__kwdefaults__ = kwdefaults
            return fn
        if kind == "runner":
            path, env, prefix = value
            return runner(cwd=path, env=env, prefix=prefix)
        if kind == "job":
            return jobs[value]
        if kind == "module":
            return importlib.import_module(value)
        if kind == "path":
            return Path(value)
        return value

    namespace.update({k: unpack(v) for k, v in values.items()})
    for i, text in programs.items():
        filename = f"<eval {i}>"
        linecache.cache[filename] = (len(text), None, text.splitlines(True), filename)
        In.save(i, text, sys.getsizeof(text))
    for i, text in commands.items():
        Cmd.save(i, text, sys.getsizeof(text))
    for i, record in results.items():
        value = unpack(record)
        Out.save(i, value, sys.getsizeof(value))


# Only load our own private checkpoint, never bytes supplied by a project or a transcript.
FORMAT = b"tryhar-python-1\0" + importlib.util.MAGIC_NUMBER


def checkpoint(path):
    state, omitted = snapshot()
    payload = marshal.dumps((str(initial["cwd"]), omitted, state))
    if len(payload) > MAX_OUTPUT:
        raise ValueError("Snapshot exceeds 32 MiB")
    fd, temp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".python-")
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(FORMAT)
            stream.write(payload)
        os.replace(temp, path)
    finally:
        Path(temp).unlink(missing_ok=True)
    return hashlib.sha256(payload).hexdigest()


def resume(path, digest):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), "rb") as stream:
        info = os.fstat(stream.fileno())
        if info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise PermissionError("Insecure Python snapshot")
        if stream.read(len(FORMAT)) != FORMAT:
            raise ValueError("Incompatible Python snapshot")
        payload = stream.read(MAX_OUTPUT + 1)
    if len(payload) > MAX_OUTPUT or hashlib.sha256(payload).hexdigest() != digest:
        raise ValueError("Python snapshot does not match the current branch")
    project, omitted, state = marshal.loads(payload)
    if project != str(initial["cwd"]):
        raise ValueError("Python snapshot belongs to another working directory")
    restore(state)
    for job in jobs.values():
        if job.status == "running":
            job.status = "disconnected on restart"
    return dict(restored=True, names=list(state[0]), omitted=omitted)

# Keep user definitions importable (dataclasses, pickle) without sharing worker globals.
sys.path.append(os.getcwd())
sys.modules["__main__"] = types.ModuleType("__main__")
namespace = vars(sys.modules["__main__"])
namespace.update({name: globals()[name] for name in """
    os sys re json time math shutil tempfile subprocess shlex hashlib base64 itertools
    collections urllib Path Counter defaultdict datetime timedelta timezone ThreadPoolExecutor
    as_completed pprint run runner read edit web parallel tmpdir
    start jobs until head tail grep diff share whos In Out Cmd
""".split()})
namespace["cwd"] = Path.cwd()
namespace["jobs"] = types.MappingProxyType(jobs)
initial = namespace.copy()


def evaluate(code, filename):
    tree = compile(code, filename, "exec", flags=ast.PyCF_ONLY_AST)
    last = tree.body.pop() if tree.body and isinstance(tree.body[-1], ast.Expr) else None
    program = compile(tree, filename, "exec")
    expression = compile(ast.Expression(last.value), filename, "eval") if last else None
    exec(program, namespace)
    if expression:
        return eval(expression, namespace)


class Capture(io.StringIO):
    def write(self, text):
        if self.tell() + len(text) > MAX_OUTPUT:
            raise ValueError("Output exceeds 32 MiB; slice or filter before returning")
        return super().write(text)


def execute(code, index):
    filename = f"<eval {index}>"
    linecache.cache[filename] = (len(code), None, code.splitlines(True), filename)
    output = Capture()
    In.save(index, code, sys.getsizeof(code))
    with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
        try:
            value = evaluate(code, filename)
            if value is not None:
                text = value if isinstance(value, str) else repr(value)
                output.write(text)
                Out.save(index, value, sys.getsizeof(text))
                namespace["_"] = value
            return "result", output.getvalue()
        except BaseException as error:
            trace = traceback.TracebackException.from_exception(error)
            trace.stack[:] = [f for f in trace.stack if f.filename != __file__]
            return "error", output.getvalue() + "".join(trace.format()).rstrip()


threading.Thread(target=receive, daemon=True).start()
for index in itertools.count(1):
    frame = programs.get()
    if "done" in frame:
        try:
            if "resume" in frame:
                send(resume(frame["resume"], frame["digest"]))
            elif "restore" in frame:
                restore(decode(frame["restore"]))
                send({"restored": True})
            else:
                state, omitted = snapshot()
                send(dict(data=encode(state), omitted=omitted, names=list(state[0])))
        except Exception as error:
            send({"error": str(error)})
        finally:
            frame["done"].set()
        continue
    for name, data in frame.get("shares", {}).items():
        if name not in namespace:
            namespace[name] = decode(data)
    kind, text = execute(frame["code"], frame.get("index", index))
    try:
        if len(text.encode("utf-8")) > MAX_OUTPUT:
            kind, text = "error", "Output exceeds 32 MiB; effects may remain"
        reply = {kind: text}
        if frame.get("team"):
            reply["names"] = [k for k in namespace.copy() if k not in initial]
        if frame.get("checkpoint"):
            try:
                reply["snapshot"] = checkpoint(frame["checkpoint"])
            except Exception as error:
                reply["warning"] = f"Python state not saved for restart: {error}"
        send(reply)
    except UnicodeError:
        send({"error": "Invalid Unicode in result; effects may remain"})
