import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { inOrder } from "./engine";
import type { Member } from "./team";

type Item = {group: string; task: string; status: "-" | ">" | "+" | "x"; finding?: string; owner?: string};
export type List = {first: string; items: Item[]};
const states = {"-": "pending", ">": "in_progress", "+": "completed", x: "abandoned"} as const;

function phases(list: List) {
    type Task = {content: string; status: typeof states[Item["status"]]; details?: string};
    const result: {name: string; tasks: Task[]}[] = [];
    for (const item of list.items) {
        const name = item.group || "Todo";
        if (result.at(-1)?.name !== name) result.push({name, tasks: []});
        const content = item.owner && item.owner !== "Main" ? `@${item.owner} ${item.task}` : item.task;
        result.at(-1)!.tasks.push({content, status: states[item.status], details: item.finding});
    }
    return result;
}

function describe(list: List) {
    return list.items.map(({group, task, status, finding, owner}, i) =>
        `${i+1}${status} ${owner ? `@${owner} ` : ""}${group ? `[${group}] ` : ""}${task}${finding ? ` — ${finding}` : ""}`).join("\n");
}

function pending(item: Item) {
    return item.status === "-" || item.status === ">";
}

function change(id: string, text: string, member: Member) {
    const previous = member.team.list;
    const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const updating = lines.some(line => /^(?:\+ |\d+@|\d+[+>x~-](?:\s|$))/.test(line));
    if (!updating && previous?.items.some(pending)) throw Error("Use + task to append to the open list");
    const list: List = updating && previous ? structuredClone(previous) : {first: id, items: []};
    const added: number[] = [];
    let group = "", heading = false;
    for (const line of lines) {
        const title = /^\[(.+)\]$/.exec(line);
        if (title) {
            if (heading) throw Error(`Empty group: ${group}`);
            group = title[1].trim();
            heading = true;
            continue;
        }
        if (!updating || line.startsWith("+ ")) {
            const task = updating ? line.slice(2).trim() : line;
            added.push(list.items.push({task, group, status: "-", owner: member.name}));
            heading = false;
            continue;
        }
        const match = /^([1-9]\d*)([+>x~@-])(?:\s*(.+))?$/.exec(line);
        if (!match) throw Error("Expected 1+, 2>, 3x, 4-, 5~ new text, 6@Peer or + task");
        const item = list.items[Number(match[1]) - 1];
        if (!item) throw Error(`Unknown item ${match[1]}`);
        if (match[2] === "@") {
            if (!member.team.peers.has(match[3])) throw Error(`Unknown peer ${match[3]}`);
            item.owner = match[3];
        } else if (match[2] === "~") {
            if (!match[3]) throw Error("Expected replacement task");
            item.task = match[3];
        } else {
            item.status = match[2] as Item["status"];
            item.finding = match[3];
        }
    }
    if (heading || !lines.length) throw Error("Expected a task");
    return {list, receipt: added.length ? `Added ${added.join(", ")}` : ""};
}

function fromPhases(first: string, saved: ReturnType<typeof phases>): List {
    const items = saved.flatMap(p => p.tasks.map(t => {
        const match = /^@([\w.-]+) (.*)$/.exec(t.content);
        const status = (Object.keys(states) as Item["status"][]).find(k => states[k] === t.status) ?? "-";
        return {group: p.name === "Todo" ? "" : p.name, status, owner: match?.[1] ?? "Main",
            task: match?.[2] ?? t.content, finding: t.details};
    }));
    return {first, items};
}

export function registerTodo(pi: ExtensionAPI, member: Member) {
    function restore(_: unknown, ctx: ExtensionContext) {
        const {team} = member;
        if (ctx.agent.kind === "sub") return;
        const root = member.peer?.session;
        team.persist = list => root?.commitTodoPhases(phases(list));
        team.list = undefined;
        for (const e of ctx.sessionManager.getBranch().reverse()) {
            if (e.type === "reset_boundary") break;
            if (e.type === "custom" && e.customType === "user_todo_edit") {
                const saved = (e.data as {phases?: ReturnType<typeof phases>})?.phases;
                if (!saved) continue;
                team.list = fromPhases(e.id, saved);
                break;
            }
            if (e.type !== "message" || e.message.role !== "toolResult" || e.message.toolName !== "todo" || e.message.isError) continue;
            const saved = e.message.details as {op?: string; list?: List; phases?: ReturnType<typeof phases>};
            if (!saved || saved.op === "view") continue;
            if (saved.list) team.list = saved.list;
            else if (saved.phases) team.list = fromPhases(e.message.toolCallId, saved.phases);
            if (team.list) break;
        }
        root?.setTodoPhases(team.list ? phases(team.list) : []);
    }
    for (const event of ["session_start", "session_switch", "session_branch", "session_tree", "session_clear"] as const) {
        pi.on(event, restore);
    }
    pi.registerTool({
        name: "todo", label: "Todo", approval: "write", loadMode: "essential",
        description: `Track multi-step work, especially before switching away from unfinished tasks. Skip trivial work. One task per line, optional [group] headings. Batch updates alongside work: 1+ finding (done), 2> progress, + task (append), 3x cancel, 4- reopen, 5~ new text. Record only observed results. ? views the board, 1@Name transfers ownership. help://todo`,
        parameters: pi.zod.object({c: pi.zod.string().min(1)}).strict(),
        async execute(id, {c: text}, signal, _update, ctx) {
            await inOrder(ctx, signal);
            const {team} = member;
            const view = text.trim() === "?";
            const {list, receipt} = view ? {list: team.list ?? {first: id, items: []}, receipt: team.list ? describe(team.list) : "No tasks"}
                : change(id, text, member);
            const current = phases(list);
            const previous = team.list;
            const tasks = current.flatMap(p => p.tasks);
            const completedTasks = list.items.flatMap((item,i) => item.status === "+" && previous?.items[i]?.status !== "+"
                ? [{phase: item.group || "Todo", content: tasks[i].content}] : []);
            const warnings: string[] = [];
            if (!view) {
                team.list = list;
                if (ctx.agent.kind === "sub") team.persist?.(list);
                member.peer?.session.setTodoPhases(current);
                for (const [i, item] of list.items.entries()) {
                    if (!item.owner || item.owner === member.name || item.owner === previous?.items[i]?.owner) continue;
                    try { await team.send(member.name, item.owner, `Assigned todo #${i+1}: ${item.task}`); }
                    catch (error) { warnings.push(`Assigned #${i+1}, notification failed: ${error}`); }
                }
            }
            const textResult = [receipt, ...warnings].filter(Boolean).join("\n");
            return {content: [{type: "text", text: textResult}], details: {list, phases: current,
                op: view ? "view" : list.first === id ? "init" : completedTasks.length ? "done" : "start",
                storage: "session", completedTasks}};
        },
    });
    pi.on("context", ({messages}, ctx) => {
        if (member.prompt || !pi.getActiveTools().includes("todo")) return;
        const {team} = member;
        // /todo edits the native phases between turns, without invoking the extension tool.
        const native = member.peer?.session.getTodoPhases();
        if (native) {
            const expected = team.list ? phases(team.list) : [];
            const same = native.length === expected.length && native.every((p,i) => {
                const group = expected[i];
                return p.name === group.name && p.tasks.length === group.tasks.length && p.tasks.every((t,j) =>
                    t.content === group.tasks[j].content && t.status === group.tasks[j].status);
            });
            if (!same) restore(undefined, ctx);
        }
        const {list} = team;
        if (!list?.items.some(pending)) return;
        if (messages.some(m => m.role === "toolResult" && m.toolCallId === list.first)) return;
        const content = `Saved todo list (not a new request)\n${describe(list)}`;
        return {messages: [...messages, {role: "developer", content, timestamp: Date.now()}]};
    });
}
