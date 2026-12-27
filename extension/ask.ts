import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { askCommand, content as body, conversation, inOrder, isAnswer, onConversation } from "./engine";
import { display, previewLines } from "./render";
import { collect, parse, type Answers, type Form, type Submission } from "./form";

type Question = {id: number; text: string; taskId?: string; pin: boolean; call: string};

function format(reply: Submission) {
    return reply.answers.map((a, i) => {
        const prefix = reply.answers.length > 1 ? `${i + 1}. ` : "";
        if (a.skipped) return prefix + "(skipped)";
        if (a.text !== undefined) return prefix + a.text;
        const notes = a.notes?.map(n => `${n.option}: ${n.text}`) ?? [];
        return prefix + [a.chosen?.join(", "), a.other, ...notes].filter(Boolean).join("\n");
    }).join("\n");
}

function numbered(reply: Submission) {
    return `Answer #${reply.id}: ${format(reply)}`;
}

function isTask(message: {role: string; content?: unknown}) {
    return message.role === "user" && !isAnswer(body(message));
}

function currentTask(ctx: ExtensionContext) {
    const entry = conversation(ctx).entries.findLast(e => e.type === "message" && isTask(e.message));
    if (entry?.type === "message" && entry.message.role === "user") return {id: entry.id, message: entry.message};
}

class Questions {
    open = new Map<number, Question>();
    forms = new Map<number, Form>();
    accepted = new Map<number, {question: Question; reply: Submission}>();
    last = 0;
    private panel?: {controller: AbortController; ids: number[]};
    private waiter?: {answers: Answers; notify: () => void};
    private submitting = new Set<number>();
    private published = new Set<number>();
    private closed = false;

    constructor(private pi: ExtensionAPI) {}

    add(q: Question) {
        this.forms.set(q.id, parse(q.id, q.text));
        this.last = Math.max(this.last, q.id);
        this.open.set(q.id, q);
    }

    publish(q: Question) {
        this.add(q);
        this.published.add(q.id);
        this.pi.appendEntry("tryhar-question", q);
    }

    startTurn() { this.published.clear(); }

    stop() {
        if (this.closed) return;
        for (const id of this.published) {
            if (this.open.has(id) && !this.submitting.has(id)) this.withdraw(id);
        }
    }

    remove(id: number, reply?: Submission) {
        const q = this.open.get(id);
        if (!q) return;
        if (reply) this.accepted.set(id, {question: q, reply});
        this.open.delete(id);
        this.forms.delete(id);
        if (this.panel?.ids.includes(id) && this.panel.ids.every(n => !this.forms.has(n))) {
            this.panel.controller.abort();
        }
        this.waiter?.notify();
    }

    withdraw(id: number) {
        if (!this.open.has(id) || this.submitting.has(id)) throw Error("Not a pending question");
        this.pi.appendEntry("tryhar-withdraw", id);
        this.remove(id);
    }

    close() {
        this.closed = true;
        this.panel?.controller.abort();
        this.waiter?.notify();
    }

    async wait(signal?: AbortSignal) {
        // inOrder serializes calls, so only one tool result can own a submission.
        const answers: Answers = {replies: [], images: []};
        await new Promise<void>((resolve, reject) => {
            const notify = () => {
                const stopped = this.closed || signal?.aborted;
                if (!stopped && this.open.size) return;
                signal?.removeEventListener("abort", abort);
                this.waiter = undefined;
                if (stopped) reject(Error("Wait cancelled"));
                else resolve();
            };
            const abort = () => {
                this.stop();
                notify();
            };
            signal?.addEventListener("abort", abort, {once: true});
            this.waiter = {answers, notify};
            notify();
        });
        return answers;
    }

    async show(ctx: ExtensionContext) {
        if (this.closed || this.panel || !this.forms.size || ctx.mode !== "tui") return;
        const panel = {controller: new AbortController(), ids: [] as number[]};
        this.panel = panel;
        const {signal} = panel.controller;
        try {
            // Coalesce adjacent publishes. OMP cannot mutate an open form
            // without discarding the user's draft and pasted images.
            await Bun.sleep(60);
            if (signal.aborted || !this.forms.size) return;
            panel.ids = [...this.forms.keys()];
            const result = await collect(ctx.ui, this.forms, signal, this.waiter?.answers.images);
            if (signal.aborted || !result) return;
            const {replies, images} = result;
            for (const r of replies) this.submitting.add(r.id);
            const waiting = this.waiter?.answers;
            try {
                if (waiting) {
                    waiting.replies.push(...replies);
                    waiting.images = images;
                } else {
                    const text = replies.map(numbered).join("\n");
                    const content = images.length ? [{type: "text" as const, text}, ...images] : text;
                    await this.pi.sendUserMessage(content, {deliverAs: "aside"});
                    this.pi.appendEntry("tryhar-answers", replies);
                }
                for (const r of replies) this.remove(r.id, r);
            } finally {
                for (const r of replies) this.submitting.delete(r.id);
            }
        } catch (error) {
            if (!signal.aborted) ctx.ui.notify(`Questions: ${error}. Reopen with /questions`, "error");
        } finally {
            this.panel = undefined;
            if (!this.closed && (signal.aborted || this.forms.size && !panel.ids.some(id => this.forms.has(id)))) void this.show(ctx);
        }
    }

    receive(replies: Submission[]) {
        for (const reply of replies) {
            if (Array.isArray(reply?.answers)) this.remove(reply.id, reply);
        }
    }
}

export function registerAsk(pi: ExtensionAPI) {
    let questions = new Questions(pi);
    function restore(_: unknown, ctx: ExtensionContext) {
        questions.close();
        questions = new Questions(pi);
        if (!pi.getActiveTools().includes("ask")) return;
        let taskId: string | undefined;
        for (const e of conversation(ctx).entries) {
            if (e.type === "message" && isTask(e.message)) taskId = e.id;
            // Older sessions stored the task text. Recover its identity from branch order.
            if (e.type === "custom" && e.customType === "tryhar-question") {
                const q = e.data as Question;
                questions.add({...q, taskId: q.taskId ?? taskId});
            }
            if (e.type === "custom" && e.customType === "tryhar-withdraw") questions.remove(Number(e.data));
            if (e.type === "custom" && e.customType === "tryhar-answers") questions.receive(e.data as Submission[]);
            if (e.type !== "message") continue;
            if (e.message.role === "toolResult" && e.message.toolName === "ask") {
                const details = e.message.details as {askReplies?: Submission[]} | undefined;
                if (details?.askReplies) questions.receive(details.askReplies);
            }
            // Older sessions stored submissions in the user message itself.
            if (e.message.role === "user" && body(e.message).startsWith("[Tryhar answers]\n")) {
                try {
                    const replies = JSON.parse(body(e.message).slice(17));
                    if (Array.isArray(replies)) questions.receive(replies);
                } catch { continue; }
            }
        }
        void questions.show(ctx);
    }
    onConversation(pi, restore);
    pi.on("session_shutdown", () => questions.close());
    pi.on("agent_start", () => questions.startTurn());
    pi.on("agent_end", ({messages}) => {
        if (messages.some(m => m.role === "assistant" && m.stopReason === "aborted")) questions.stop();
    });
    pi.registerCommand("questions", {
        description: "Reopen outstanding questions",
        handler(_args, ctx) { return questions.show(ctx); },
    });
    pi.registerTool({
        name: "ask", label: "Ask", loadMode: "essential", approval: "read",
        description: `Markdown. [] option, [x] recommended. Async. !question waits, ! alone waits for pending, -N withdraws.`,
        parameters: pi.zod.object({c: pi.zod.string()}).strict(),
        async execute(id, args, signal, _update, ctx) {
            await inOrder(ctx, signal);
            if (ctx.mode !== "tui" || !ctx.hasUI || !ctx.ui.formDialog) throw Error("Asking requires OMP's interactive terminal with native forms");
            const {withdraw, text, wait, pin} = askCommand(args.c);
            let receipt = "resolved";
            if (withdraw !== undefined) {
                questions.withdraw(withdraw);
                receipt = `withdrawn ${withdraw}`;
            } else {
                if (text) {
                    const q = {id: questions.last + 1, call: id, taskId: currentTask(ctx)?.id, pin, text};
                    questions.publish(q);
                    if (!wait) receipt = `pending ${q.id}`;
                }
                void questions.show(ctx);
                if (wait) {
                    const {replies, images} = await questions.wait(signal);
                    if (replies.length) {
                        const answer = text && replies.length === 1 ? format(replies[0]) : replies.map(numbered).join("\n");
                        return {content: [{type: "text" as const, text: answer}, ...images], details: {askReplies: replies}};
                    }
                }
            }
            return {content: [{type: "text", text: receipt}], details: {}};
        },
        renderCall(args, options) {
            const {text, withdraw} = askCommand(args.c ?? "");
            if (withdraw !== undefined) return display(`Withdraw ${withdraw}`);
            if (!text) return display("Wait");
            return display(options.expanded ? text : text.split("\n", 1)[0]);
        },
        renderResult(result, options) {
            if (result.isError) return display(body(result), "error");
            if (!(result.details as {askReplies?: Submission[]})?.askReplies) return;
            const answer = body(result);
            return display(`↳ ${options.expanded ? answer : previewLines(answer, 4)}`);
        },
    });
    pi.on("context", ({messages}, ctx) => {
        if (!questions.open.size && !questions.accepted.size) return;
        const task = currentTask(ctx);
        const visible = new Set(messages.flatMap(m => m.role === "toolResult" ? [m.toolCallId] : []));
        const users = messages.filter(m => m.role === "user");
        const user = users.map(body);
        // Remote compaction can replace the timestamp and inline attachment tags.
        const text = task && body(task.message).trim();
        const missingTask = task && text && !users.some(m => m.timestamp === task.message.timestamp ||
            body(m).replace(/<(?:IMG|VID|ATT|MDL) id="\d+"[^>]*\/>/g, "").trim() === text);
        const missing = new Set<string>();
        function restorePair(q: Question) {
            if (missingTask && q.taskId === task?.id) missing.add(`Original task: ${text}`);
            if (!visible.has(q.call)) missing.add(`Assistant's question ${q.id}: ${q.text}`);
        }
        for (const q of questions.open.values()) restorePair(q);
        for (const {question, reply} of questions.accepted.values()) {
            const present = user.some(text => text.includes(numbered(reply)) ||
                text.startsWith("[Tryhar answers]\n") && text.includes(JSON.stringify(reply))) || messages.some(m =>
                m.role === "toolResult" && m.toolName === "ask" &&
                (m.details as {askReplies?: Submission[]} | undefined)?.askReplies?.some(r => r.id === reply.id));
            const pinned = question.pin && reply.answers.some(a => !a.skipped);
            if (pinned || (present && task && question.taskId === task.id)) restorePair(question);
            if (pinned && !present) missing.add(numbered(reply));
        }
        if (missing.size) return {messages: [...messages, {role: "user", content: [...missing].join("\n"), timestamp: Date.now()}]};
    });
}
