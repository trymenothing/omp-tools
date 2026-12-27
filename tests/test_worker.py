import base64
import json
import select
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


class WorkerTest(unittest.TestCase):
    def setUp(self):
        self.worker = subprocess.Popen(
            [sys.executable, "-I", "-B", Path(__file__).parents[1] / "extension" / "worker.py"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0,
        )

    def tearDown(self):
        self.worker.kill()
        self.worker.communicate()

    def send(self, **frame):
        self.worker.stdin.write(json.dumps(frame).encode() + b"\n")

    def receive(self):
        self.assertTrue(select.select([self.worker.stdout], [], [], 5)[0], "Worker stalled")
        return json.loads(self.worker.stdout.readline())

    def test_out_of_order_command_replies_keep_their_callers(self):
        self.send(code='parallel(run, ["one", "two"])')
        first, second = self.receive(), self.receive()
        for frame in (second, first):
            self.send(id=frame["id"], value=frame["arg"])
        self.assertEqual(self.receive(), {"result": "['one', 'two']"})

    def test_output_and_rejected_callbacks_preserve_state_and_framing(self):
        self.send(code='saved = {42}; print("before"); os.write(1, b"native"); read("file")')
        request = self.receive()
        self.send(id=request["id"], error="disabled")
        error = self.receive()["error"]
        self.assertTrue(error.startswith("before\n"))
        self.assertIn("disabled", error)
        self.send(code='print("after"); saved')
        self.assertEqual(self.receive(), {"result": "after\n{42}"})

    def test_history_keeps_command_input_to_a_transformation_and_its_live_result(self):
        self.send(index=8, code='data = run("query").splitlines()[:1]; data')
        request = self.receive()
        self.send(id=request["id"], cmd=3, value="first\nsecond")
        self.assertEqual(self.receive(), {"result": "['first']"})
        self.send(index=9, code='data.append("new")')
        self.assertEqual(self.receive(), {"result": ""})
        self.send(index=10, code='Out[8] is data is _, Cmd[-1], In[8].startswith("data")')
        self.assertEqual(self.receive(), {"result": r"(True, 'first\nsecond', True)"})

    def test_fork_preserves_data_aliases_but_not_ownership_of_live_jobs(self):
        self.send(index=8, code='j=start("once"); f=open(os.devnull); data=[]\ndef add(x, dest=data): dest.append(x)\ndata')
        request = self.receive()
        self.send(id=request["id"], value=request["job"])
        self.assertEqual(self.receive(), {"result": "[]"})
        self.send(snapshot=True)
        state = self.receive()
        self.assertIn("f", state["omitted"])
        child = WorkerTest()
        child.setUp()
        self.addCleanup(child.tearDown)
        child.send(restore=state["data"])
        self.assertEqual(child.receive(), {"restored": True})
        child.send(index=9, code='add(42); Out[8], data is _, "f" in globals()')
        self.assertEqual(child.receive(), {"result": "([42], True, False)"})
        child.send(index=10, code='j.stop()')
        self.assertIn("PermissionError", child.receive()["error"])
        self.send(index=9, code='data')
        self.assertEqual(self.receive(), {"result": "[]"})

    def test_resume_rejects_stale_state_and_never_restarts_jobs(self):
        with tempfile.TemporaryDirectory() as directory:
            path = str(Path(directory) / "session.python")
            self.send(code="value = 1", checkpoint=path)
            before = self.receive()["snapshot"]
            self.send(code='j = start("once"); value = 2; 1/0', checkpoint=path)
            request = self.receive()
            self.send(id=request["id"], value=request["job"])
            after = self.receive()["snapshot"]
            self.assertEqual(Path(path).stat().st_mode & 0o777, 0o600)
            self.tearDown()
            self.setUp()
            self.send(resume=path, digest=before)
            self.assertIn("error", self.receive())
            self.send(resume=path, digest=after)
            self.assertTrue(self.receive()["restored"])
            self.send(code="value, j.wait(0)")
            self.assertEqual(self.receive(), {"result": "(2, 'Job 1: disconnected on restart')"})

    def test_job_match_preserves_unread_output_across_chunks_and_exit(self):
        self.send(code='j = start("task"); j.until(lambda line: "✓" in line)')
        request = self.receive()
        job = request["job"]
        self.send(id=request["id"], value=job)
        log = "skip\n✓\nlast".encode()
        for chunk in (log[:6], log[6:]):
            self.send(job=job, chunk=base64.b64encode(chunk).decode())
        self.assertEqual(self.receive(), {"result": "✓\n"})
        self.send(job=job, status="exit 7", code=7)
        self.send(code='j.wait(0), j.tail(1), j.new(), j.new(), j.code')
        self.assertEqual(self.receive(), {"result": "('Job 1: exit 7', 'last', 'last', '', 7)"})


if __name__ == "__main__":
    unittest.main()
