import { AgentRegistry, type AgentSession, type ExtensionAPI, type ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { Task, peerModel } from "./task";
import { enabled, forkStore, inOrder, localSession } from "./engine";
import type { List } from "./todo";
import type { Session, Snapshot } from "./eval";

type Messages = AgentSession["messages"];
type Fork = {history: Promise<Messages>; store: ReturnType<typeof forkStore>; snapshot?: Snapshot; key?: string};
type Launch = {parent: AgentSession; persona: string; task: Task; fork?: Fork};
type Peer = {session: AgentSession; persona: string; python?: Session; task?: Task};

// Native task sessions re-bind this extension in the same process, including on idle wakes.
const roots = new Map<string, Team>();

class Team {
    peers = new Map<string, Peer>();
    launches = new Map<string, Launch>();
    shares = new Map<string, string>();
    list?: List;
    persist?: (list: List) => void;
    serial = 0;

    release(name: string) {
        const fork = this.launches.get(name)?.fork;
        this.launches.delete(name);
        fork?.store?.discard();
        if (!this.peers.has(name)) fork?.snapshot?.session.close();
    }

    item(n: number) {
        const item = this.list?.items[n-1];
        if (!item) throw Error(`Unknown task #${n}`);
        return item;
    }

    owner(n: number) { return this.item(n).owner ?? "Main"; }

    assign(n: number, owner: string) {
        if (!this.list || !this.peers.has(owner) && !this.launches.has(owner)) throw Error(`Unknown peer ${owner}`);
        const list = structuredClone(this.list);
        list.items[n-1].owner = owner;
        this.list = list;
        this.persist?.(list);
    }

    async send(from: string, address: string, body: string) {
        const broadcast = address === "*";
        const targets = broadcast ? [...this.peers.keys()].filter(name => name !== from) : [address];
        for (const to of targets) {
            const peer = this.peers.get(to);
            if (!peer || peer.session !== localSession(to)) throw Error(`Unknown peer ${to}`);
            if (from === to) throw Error(`Already assigned to ${to}`);
            const {session} = peer;
            const delivery = await session.deliverIrcMessage({id: crypto.randomUUID(), from, to, body, broadcast, ts: Date.now()});
            // OMP batches idle wakes. Don't let an immediate wait race registration of the wake job.
            if (!broadcast && delivery === "woken" && to !== "Main" && !session.isStreaming) {
                await new Promise<void>(resolve => {
                    const done = () => { clearTimeout(timer); unsubscribe(); resolve(); };
                    const timer = setTimeout(done, 2000);
                    const unsubscribe = session.subscribeRunState(done);
                });
            }
        }
    }
}

export class Member {
    team = new Team();
    name = "Main";
    last: Messages = [];
    afterCompact?: (messages: Messages) => void;
    get peer() { return this.team.peers.get(this.name); }

    async publish(name: string, data: string, push: string[]) {
        if (!this.peer) throw Error("Sharing requires team tools");
        const {peers, shares, launches} = this.team;
        if (shares.has(name)) throw Error(`${name} already published`);
        for (const [id, peer] of peers) {
            if (id === this.name) continue;
            const conflict = peer.python?.conflict(name);
            if (conflict) throw Error(`${id}: ${conflict} (${name})`);
        }
        for (const [id, launch] of launches) {
            if (!peers.has(id) && launch.fork?.snapshot?.session.conflict(name)) throw Error(`${id}: name already bound (${name})`);
        }
        for (const id of push) if (!peers.has(id) || id === this.name) throw Error(`Invalid recipient ${id}`);
        if ([...shares.values()].reduce((size, value) => size + value.length, data.length) > 44 * 1024 * 1024) {
            throw Error("Team share budget exceeded");
        }
        shares.set(name, data);
        for (const id of new Set(push)) {
            try { await this.team.send(this.name, id, `Python variable ${name} is available.`); }
            catch (error) { throw Error(`${name} published but notification to ${id} failed: ${error}`); }
        }
    }
}

function branch(history: Messages, id: string, name: string, omitted: string[]) {
    const end = history.findLastIndex(m => m.role === "assistant" && m.content.some(c => c.type === "toolCall" && c.id === id));
    if (end < 0) throw Error("Missing fork call in context");
    const text = `You are ${name}, the new branch. Work only on the delegated task.` +
        (omitted.length ? ` Python names not copied: ${omitted.join(", ")}.` : "");
    return [...history.slice(0, end+1), {role: "toolResult" as const, toolName: "task", toolCallId: id,
        content: [{type: "text" as const, text}], isError: false, timestamp: Date.now()}];
}

export function registerTeam(pi: ExtensionAPI) {
    const member = new Member();
    let failure: string | undefined;
    let rootId: string | undefined;
    const active = enabled("task");
    async function attach(_: unknown, ctx: ExtensionContext) {
        const {id, parentId, kind} = ctx.agent;
        const session = localSession(id);
        member.name = id;
        if (kind === "main") {
            member.last = [];
            const key = ctx.sessionManager.getSessionId();
            if (key !== rootId || !member.peer) {
                if (rootId) {
                    roots.delete(rootId);
                    member.team.peers.delete(id);
                    for (const [name, plan] of member.team.launches) {
                        if (plan.parent === session) member.team.release(name);
                    }
                    member.team.persist = undefined;
                }
                rootId = key;
                member.team = new Team();
                roots.set(key, member.team);
                member.team.peers.set(id, {session, persona: "self"});
            }
            return;
        }
        if (!parentId || !active || !ctx.agent.depth) return;
        const team = roots.get(localSession(parentId).sessionManager.getSessionId());
        const launch = team?.launches.get(id);
        if (!launch || !team) {
            failure = `Missing team assignment for ${id}`;
            return;
        }
        member.team = team;
        failure = `Could not initialize ${id}`;
        roots.set(ctx.sessionManager.getSessionId(), team);
        const {parent, fork, task, persona} = launch;
        team.peers.set(id, {session, persona, task, python: fork?.snapshot?.session});
        try {
            await session.setActiveToolsByName(parent.getEnabledToolNames());
            if (`${ctx.model?.provider}/${ctx.model?.id}` !== task.model) throw Error(`OMP did not select ${task.model}`);
            if (fork) {
                if (parent.agent.wireTools) session.adoptWireTools(parent.agent.wireTools);
                session.agent.promptCacheKey = fork.key;
                const messages = await fork.history;
                if (!messages.length) throw Error("No usable compacted fork context");
                fork.store?.install(ctx);
                session.replaceMessagesFromSessionContext(structuredClone(messages));
            }
            failure = undefined;
        } catch (error) {
            team.peers.delete(id);
            failure = String(error);
        } finally {
            team.release(id);
        }
    }
    pi.on("session_start", attach);
    pi.on("session_switch", attach);
    pi.on("session_branch", attach);
    pi.on("session_clear", (_,ctx) => {
        if (ctx.agent.kind === "main") member.team.shares.clear();
    });
    pi.on("session_shutdown", (_,ctx) => {
        roots.delete(ctx.sessionManager.getSessionId());
        member.afterCompact?.([]);
        for (const [name, plan] of member.team.launches) {
            if (plan.parent === member.peer?.session) member.team.release(name);
        }
        member.team.peers.delete(member.name);
    });
    if (active) {
        // OMP logs hook exceptions and proceeds. Abort the actual run on an invalid handoff.
        pi.on("context", (_, ctx) => {
            if (failure) localSession(ctx.agent.id).agent.abort(failure);
        });
        pi.on("before_subagent_spawn", e => {
            const plan = e.spawnKey && member.team.launches.get(e.spawnKey);
            if (!plan) return {block: true, reason: "No team assignment for this agent"};
            return {model: plan.task.selector};
        });
        pi.on("agent_end", () => {
            member.afterCompact?.([]);
            member.afterCompact = undefined;
            member.last = [];
        });
    }
    if (enabled("ipc")) pi.registerTool({
        name: "ipc", label: "IPC", approval: "write", loadMode: "essential",
        description: `@Name text, @* broadcast${enabled("todo") ? ", #3 to task owner" : ""}. ? lists peers. Main is root.` +
            (enabled("eval") ? ` Python share("name", push=["Peer"]) publishes to everyone.` : ""),
        parameters: pi.zod.object({c: pi.zod.string().min(1)}).strict(),
        async execute(_, {c}, signal, _update, ctx) {
            await inOrder(ctx, signal);
            const {team, name} = member;
            if (c === "?") {
                const text = [...team.peers].map(([id,p]) => `${id}${id === name ? " (you)" : ""} ${p.task?.assignment ?? ""}`).join("\n");
                return {content: [{type: "text", text}], details: {}};
            }
            const match = /^(?:@([\w.*-]+)|#([1-9]\d*))\s+([\s\S]+)$/.exec(c);
            if (!match) throw Error("Expected @Name message or #3 message");
            await team.send(name, match[1] ?? team.owner(Number(match[2])), match[3]);
            return {content: [], details: {}};
        },
    });
    if (!active) return member;
    const z = pi.zod;
    pi.registerTool({
        name: "task", label: "Delegate", approval: "exec", loadMode: "essential",
        description: `Launch one peer: assignment${enabled("todo") ? " or #3 from todo" : ""}. Defaults: task role or current model, medium, self, fresh context. fork=true inherits model, persona and context; call alone.`,
        parameters: z.object({task: z.string().trim().min(1), name: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,31}$/).optional(),
            model: z.string().trim().min(1).optional(), effort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
            persona: z.string().regex(/^[\w-]+$/).optional(), fork: z.boolean().optional()}).strict(),
        async execute(id, args, signal, update, ctx) {
            await inOrder(ctx, signal);
            const {team, peer} = member;
            if (!peer) throw Error("Missing team");
            const parent = peer.session;
            const model = peerModel(ctx, args);
            const persona = args.persona ?? (args.fork ? peer.persona : "self");
            if (args.fork && persona !== peer.persona) throw Error("A fork cannot change persona");
            const fullName = (name: string) => member.name === "Main" ? name : `${member.name}.${name}`;
            const taken = (name: string) => team.launches.has(fullName(name)) || AgentRegistry.global().get(fullName(name));
            let name = args.name;
            if (name && taken(name)) throw Error(`Name ${fullName(name)} is taken`);
            while (!name || taken(name)) name = `Peer${++team.serial}`;
            const key = fullName(name);
            const item = /^#([1-9]\d*)$/.exec(args.task);
            const n = item ? Number(item[1]) : 0;
            const task = new Task({task: n ? team.item(n).task : args.task, model, effort: args.effort ?? "medium",
                persona: args.fork ? parent.systemPrompt : persona});
            let fork: Fork | undefined;
            if (args.fork) {
                const call = parent.messages.findLast(m => m.role === "assistant");
                if (!call || call.content.filter(c => c.type === "toolCall").length !== 1 ||
                    !call.content.some(c => c.type === "toolCall" && c.id === id)) throw Error("Call fork alone");
                const usage = ctx.getContextUsage();
                if (!usage) throw Error("Unknown context size; cannot fork");
                const compact = usage.percent > 40;
                if (compact && await parent.startBridgeCompaction() !== "armed") throw Error("Could not compact for fork");
                const store = forkStore(ctx);
                let snapshot: Snapshot | undefined;
                try {
                    snapshot = await peer.python?.snapshot();
                    const split = (history: Messages) => branch(history, id, key, snapshot?.omitted ?? []);
                    let history: Promise<Messages>;
                    if (compact) {
                        // OMP commits its bridge at the next request boundary, after task returns.
                        const ready = Promise.withResolvers<Messages>();
                        member.afterCompact = messages => {
                            const usage = ctx.getContextUsage();
                            ready.resolve(usage && usage.percent <= 40 ? messages : []);
                        };
                        history = ready.promise.then(split).catch(() => []);
                    } else {
                        history = Promise.resolve(split([...member.last, call]));
                    }
                    fork = {history, store, snapshot, key: parent.getPromptCacheKeyForModel(model) ?? parent.agent.sessionId};
                } catch (error) {
                    store?.discard();
                    snapshot?.session.close();
                    throw error;
                }
            }
            team.launches.set(key, {parent, persona, task, fork});
            try {
                const result = await task.launch(ctx, {key, name, update}, signal);
                if (result.isError) {
                    team.release(key);
                    return result;
                }
                if (n) team.assign(n, key);
                return {...result, content: [{type: "text", text: `Started ${key}`}]};
            } catch (error) {
                team.release(key);
                throw error;
            }
        },
    });
    return member;
}
