"""Exercise the installed OMP and inspect the requests it actually sends."""

import json
import os
import shutil
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit


ROOT = Path(__file__).resolve().parents[1]
REVIEWER = "Review the changes."


class Provider(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, body, mime):
        data = body.encode()
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        url = urlsplit(self.path)
        if url.path == "/search":
            query = parse_qs(url.query)["q"][0]
            self.server.queries.append(query)
            hit = {"url": self.server.base + "/page", "title": "Manual", "content": "Preview"}
            self.reply(json.dumps({"query": query, "results": [hit]}), "application/json")
        elif url.path == "/page":
            self.reply("Reference text", "text/plain")
        else:
            self.send_error(404)

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        model = request["model"]
        # OMP also probes capabilities and requests task labels without tools.
        call = None
        if request.get("tools"):
            history = self.server.requests.setdefault(model, [])
            history.append(request)
            call = {
                ("main", 1): ("web", {"query": "manual", "focus": "Find the reference"}),
                ("research", 1): ("web", {"query": "details"}),
                ("main", 2): ("task", {"name": "Peer", "persona": "reviewer", "task": "Check the editor"}),
            }.get((model, len(history)))
            if model == "research" and len(history) == 2:
                hit = request["messages"][-1]["content"].split()[0]
                call = ("read", {"path": hit})
        if call:
            name, args = call
            function = {"name": name, "arguments": json.dumps(args)}
            body = {"tool_calls": [{"index": 0, "id": f"{model}_{name}", "type": "function", "function": function}]}
            finish = "tool_calls"
        else:
            body = {"content": f"{model} answer"}
            finish = "stop"
        events = []
        for delta in ({"role": "assistant"}, body, {}):
            choice = {"index": 0, "delta": delta, "finish_reason": None if delta else finish}
            events.append("data: " + json.dumps({"model": model, "choices": [choice]}))
        self.reply("\n\n".join(events) + "\n\ndata: [DONE]\n\n", "text/event-stream")


def launcher(root):
    if package := os.environ.get("OMP_TOOLS_PACKAGE"):
        return Path(package).resolve() / "bin/omp"
    # The pre-commit hook uses an isolated checkout and an external Cargo target.
    binary = Path(os.environ.get("CARGO_TARGET_DIR", ROOT / "target")) / "debug/omp-tools"
    for directory in ("bin", "extension", "prompts"):
        shutil.copytree(ROOT / directory, root / directory)
    (root / "target/release").mkdir(parents=True)
    (root / "target/release/omp-tools").symlink_to(binary.resolve(strict=True))
    return root / "bin/omp"


def run_omp(root, base):
    home = root / "home"
    agent = home / ".omp/agent"
    agent.mkdir(parents=True)
    (agent / "SYSTEM.md").write_text("Main agent only.")
    (agent / "APPEND_SYSTEM.md").write_text("Extra main instructions.")
    personas = home / ".omp/subagents"
    personas.mkdir()
    (personas / "reviewer.md").write_text(REVIEWER)
    models = [{"id": name, "name": name, "contextWindow": 128000, "maxTokens": 8192}
              for name in ("main", "peer", "research")]
    provider = {"baseUrl": base + "/v1", "api": "openai-completions", "apiKey": "local", "models": models}
    (agent / "models.yml").write_text(json.dumps({"providers": {"fixture": provider}}))
    roles = {"default": "fixture/main", "task": "fixture/peer", "smol": "fixture/research", "web": "web/searxng"}
    config = {"modelRoles": roles, "searxng": {"endpoint": base}, "retry": {"fallbackChains": {"web": []}}}
    (agent / "config.yml").write_text(json.dumps(config))
    project = root / "project"
    project.mkdir()
    env = {"HOME": str(home), "PATH": os.environ["PATH"], "OMP_BIN": os.environ.get("OMP_BIN", "/usr/local/bin/omp"),
           "PI_PROXY": "http://127.0.0.1:1", "NO_PROXY": "127.0.0.1"}
    result = subprocess.run([launcher(root), "--no-session", "--no-title", "--model", "fixture/main", "-p", "Test"],
                            cwd=project, env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=40)
    if result.returncode:
        raise AssertionError(result.stderr or result.stdout)


class DelegationTest(unittest.TestCase):
    def test_inline_research_and_peer_have_separate_personas_tools_and_delivery(self):
        with tempfile.TemporaryDirectory() as work, ThreadingHTTPServer(("127.0.0.1", 0), Provider) as server:
            server.base = f"http://127.0.0.1:{server.server_port}"
            server.requests = {}
            server.queries = []
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            try:
                run_omp(Path(work), server.base)
            finally:
                server.shutdown()
                thread.join()
        main = server.requests["main"]
        self.assertIn("Main agent only.", main[0]["messages"][0]["content"])
        self.assertIn("Extra main instructions.", main[0]["messages"][0]["content"])
        self.assertEqual(main[1]["messages"][-1]["content"], "research answer")
        delivered = str(main[-1]["messages"])
        self.assertIn("Started Peer", delivered)
        self.assertIn("peer answer", delivered)
        self.assertNotIn("write agent://Peer", delivered)
        self.assertIn("ipc @Peer", delivered)
        self.assertNotIn("Reference text", delivered)
        peer = server.requests["peer"][0]
        self.assertEqual(peer["messages"][0]["content"], REVIEWER)
        self.assertIn("Check the editor", str(peer["messages"][1]))
        self.assertIn("ipc", {t["function"]["name"] for t in peer["tools"]})
        self.assertEqual(server.queries, ["manual", "details"])
        prompt = (ROOT / "prompts/web.md").read_text().strip()
        research = server.requests["research"]
        root_tools = {t["function"]["name"]: t["function"] for t in main[0]["tools"]}
        for request in research:
            self.assertEqual(request["messages"][0]["content"], prompt)
            tools = {t["function"]["name"]: t["function"] for t in request["tools"]}
            self.assertEqual(set(tools), {"read", "web"})
            self.assertEqual(tools["read"], root_tools["read"])
            self.assertEqual(set(tools["web"]["parameters"]["properties"]), {"query"})
        self.assertIn("Find the reference", str(research[0]["messages"][1]))
        self.assertNotIn("Main agent only.", str(research[0]["messages"]))
        self.assertIn("Reference text", research[-1]["messages"][-1]["content"])


if __name__ == "__main__":
    unittest.main()
