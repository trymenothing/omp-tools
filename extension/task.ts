import {
    runSubprocess, type AgentSession, type AgentToolResult, type AgentToolUpdateCallback, type ExtensionContext,
    type ExtensionFactory, type ToolDefinition,
} from "@oh-my-pi/pi-coding-agent";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { localSession } from "./engine";

type Assignment = {
    task: string;
    model: NonNullable<ExtensionContext["model"]>;
    effort: "low" | "medium" | "high" | "xhigh";
    persona: string | URL | string[];
};
type Peer = {name: string; key: string; update?: AgentToolUpdateCallback};
type Inline = {name: string; tools: ToolDefinition<any>[]; turnLimit: number};

export function taskModels(session: AgentSession) {
    const names = Object.keys(session.settings.getModelRoles()).filter(key => key.startsWith("task-"));
    return names.length ? `Task model aliases: ${names.map(key => key.slice(5)).join(", ")}.` : "Omit model in task calls.";
}

export function peerModel(ctx: ExtensionContext, {model: alias, fork}: {model?: string; fork?: boolean}) {
    const current = ctx.model;
    if (!current) throw Error("Missing session model");
    if (fork && !alias) return current;
    const session = localSession(ctx.agent.id);
    const role = alias ? `task-${alias}` : "task";
    const configured = session.settings.getModelRole(role);
    if (alias && !configured) throw Error(`Unknown task model ${alias}. ${taskModels(session)}`);
    const model = configured ? ctx.models.resolve(`@${role}`) : current;
    if (!model) throw Error(`Unavailable model role @${role}`);
    if (fork) {
        if (model.provider !== current.provider || model.id !== current.id) throw Error("A fork cannot change model");
        return current;
    }
    if (!ctx.modelRegistry.getAvailable().some(m => m.provider === model.provider && m.id === model.id)) {
        throw Error(`Unavailable model ${model.provider}/${model.id}`);
    }
    return model;
}

function personaPrompt(persona: Assignment["persona"]) {
    if (Array.isArray(persona)) return persona;
    if (persona === "self") return localSession("Main").systemPrompt;
    const path = typeof persona === "string" ? join(homedir(), ".omp/subagents", `${persona}.md`) : persona;
    const text = readFileSync(path, "utf8").trim();
    if (!text) throw Error(`Empty persona ${persona}`);
    return [text];
}

// Resolve the prompt once. OMP binds the child session after the parent has queued the task.
export class Task {
    readonly assignment: string;
    readonly prompt: string[];
    readonly model: string;
    readonly effort: Assignment["effort"];

    constructor({task, model, effort, persona}: Assignment) {
        this.assignment = task;
        this.prompt = personaPrompt(persona);
        this.model = `${model.provider}/${model.id}`;
        this.effort = effort;
    }

    get selector() { return `${this.model}:${this.effort}`; }

    launch(ctx: ExtensionContext, target: Peer, signal?: AbortSignal): Promise<AgentToolResult<unknown>>;
    launch(ctx: ExtensionContext, target: Inline, signal?: AbortSignal): Promise<string>;
    async launch(ctx: ExtensionContext, target: Peer | Inline, signal?: AbortSignal) {
        if ("tools" in target) return runInline(ctx, this, target, signal);
        if (!ctx.invokeTool) throw Error("Native OMP task unavailable");
        const {name, key, update} = target;
        return ctx.invokeTool({context: `Your peer id is ${key}. Report your findings to ${ctx.agent.id}.`,
            tasks: [{name, task: this.assignment, solutionSpace: "As specified in the assignment"}]}, {signal, onUpdate: update});
    }
}

// The native task executor also supports inline delivery without a job, roster or IRC.
async function runInline(ctx: ExtensionContext, {assignment, prompt, selector}: Task, {name, tools, turnLimit}: Inline, signal?: AbortSignal) {
    const parent = localSession(ctx.agent.id);
    const manager = parent.sessionManager;
    const sessionId = manager.getSessionId();
    const factory: ExtensionFactory = child => {
        for (const tool of tools) child.registerTool(tool);
        child.on("before_agent_start", () => ({systemPrompt: prompt}));
        child.on("session_start", (_, childCtx) => {
            let turns = 0;
            const session = localSession(childCtx.agent.id);
            session.agent.addBeforeModelCall(context => {
                if (++turns > turnLimit) return {stop: true};
                if (turns < turnLimit) return;
                context.tools = [];
                context.messages.push({role: "user", content: "Final turn. Answer now without further tool calls.", timestamp: Date.now()});
            });
        });
        child.on("message_end", ({message}) => {
            if (message.role !== "assistant") return;
            const {api, provider, model, usage, stopReason} = message;
            manager.appendModelUsage({purpose: name, api, provider, model, usage, stopReason},
                {sessionId, parentId: manager.getLeafId()});
        });
    };
    const path = `<inline-${name}>`;
    const result = await runSubprocess({
        id: `Inline${crypto.randomUUID().slice(0, 12)}`, index: 0, cwd: ctx.cwd, task: assignment, signal,
        agent: {name, description: name, systemPrompt: prompt[0], source: "bundled", tools: tools.map(t => t.name),
            memory: false, advisor: false, prewalk: false},
        settings: parent.settings, modelRegistry: ctx.modelRegistry, authStorage: ctx.modelRegistry.authStorage,
        modelOverride: selector, callerSelectedModel: true, taskDepth: ctx.agent.depth, parentAgentId: ctx.agent.id,
        sessionFile: null, persistArtifacts: false, keepAlive: false, noContextFiles: true,
        enableIrc: false, enableLsp: false, enableMCP: false, restrictToolNames: true, allowRestrictedExtensionTools: true,
        preloadedPreparedExtensions: [{path, resolvedPath: path, factory, error: null}],
    });
    signal?.throwIfAborted();
    if (result.exitCode !== 0 || !result.output.trim()) throw Error(result.error || result.stderr || `No answer from ${name}`);
    return result.output.trim();
}
