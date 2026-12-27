import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";

export function terminate(child: ChildProcess) {
    if (!child.pid) return;
    try { process.kill(-child.pid, "SIGKILL"); }
    catch { child.kill("SIGKILL"); }
}

export class JsonProcess {
    protected readonly child;
    private readonly lines;
    private error?: Error;
    private stderr = "";
    private tail = Promise.resolve();

    constructor(readonly cwd: string, program: string, args: string[]) {
        this.child = spawn(program, args, {cwd, detached: true, stdio: "pipe"});
        this.lines = createInterface({input: this.child.stdout, crlfDelay: Infinity})[Symbol.asyncIterator]();
        this.child.on("error", err => { this.error = err; });
        this.child.stdin.on("error", err => { this.error = err; });
        this.child.stderr.on("data", data => { this.stderr = (this.stderr + data).slice(-4096); });
    }

    get closed() {
        return !!this.error || this.child.exitCode !== null || this.child.signalCode !== null;
    }

    close() {
        this.error ??= Error("Worker closed");
        if (this.child.exitCode === null && this.child.signalCode === null) terminate(this.child);
    }

    send(data: object | string) {
        if (this.error) throw this.error;
        this.child.stdin.write(JSON.stringify(data) + "\n");
    }

    protected async next() {
        const line = await this.lines.next();
        if (line.done) throw this.error ?? Error(this.stderr.trim() || "Worker exited");
        return JSON.parse(line.value);
    }

    // Python callbacks can arrive concurrently. Keep one unnumbered request in flight,
    // and discard the pipe on interruption rather than replaying a possible write.
    request(data: object | string, signal?: AbortSignal) {
        const result = this.tail.then(async () => {
            signal?.throwIfAborted();
            const abort = () => this.close();
            signal?.addEventListener("abort", abort, {once: true});
            try {
                this.send(data);
                const reply = await this.next();
                signal?.throwIfAborted();
                return reply;
            } catch (error) {
                this.close();
                throw signal?.reason ?? error;
            } finally {
                signal?.removeEventListener("abort", abort);
            }
        });
        this.tail = result.then(() => {}, () => {});
        return result;
    }
}
