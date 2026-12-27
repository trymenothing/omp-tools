import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";

type Dialog = NonNullable<ExtensionContext["ui"]["formDialog"]>;
type Result = NonNullable<Awaited<ReturnType<Dialog>>>;
type Image = {type: "image"; data: string; mimeType: string};
type Kind = "()" | "[]" | "___";
type Field = {
    name: string;
    caption: string;
    kind: Kind;
    options: {label: string; selected: boolean}[];
};
export type Form = {html: string; fields: Field[]};

function options(line: string) {
    const result: {kind: Kind; selected: boolean; label: string}[] = [];
    const masked = line.replace(/(`+).*?\1/g, code => "_".repeat(code.length));
    const boundaries = [0];
    for (const match of masked.matchAll(/ {2,}(?=(?:\(x?\)|\[x?\]|___)(?:\s|$))/g)) {
        boundaries.push(match.index + match[0].length);
    }
    for (const [i, start] of boundaries.entries()) {
        const part = line.slice(start, boundaries[i + 1]).trimEnd();
        const match = /^(\(x?\)|\[x?\]|___)(?:\s+(.*))?$/.exec(part);
        if (!match) return [];
        const kind = match[1].replace("x", "") as Kind;
        const label = match[2]?.trim() ?? "";
        if (kind !== "___" && !label) throw Error("Empty choice label");
        result.push({kind, selected: match[1].includes("x"), label});
    }
    return result;
}

function escape(text: string) {
    return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function control({name, kind, options, caption}: Field) {
    if (kind === "___") return `<label>${escape(caption || "Answer")}<textarea name="${name}"></textarea></label>`;
    return options.map(({label, selected}, i) =>
        `<label><input type="checkbox" name="${name}" value="${name}_${i}"${selected ? " checked" : ""}>${escape(label)}</label>`).join("");
}

export function parse(id: number, text: string): Form {
    if (!text.trim()) throw Error("Empty question");
    const fields: Field[] = [], blocks: (Field | string)[] = [];
    let active: Field | undefined, caption = "";
    function add(kind: Kind, label: string) {
        const field: Field = {name: `q${id}f${fields.length}`, kind, caption: label, options: []};
        fields.push(field);
        blocks.push(field);
        return field;
    }
    let fence: RegExp | undefined;
    for (const line of text.split(/\r?\n/)) {
        const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
        const plain = !fence && !marker && !/^(?: {4}|\t)/.test(line);
        if (fence?.test(line)) fence = undefined;
        else if (!fence && marker) fence = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}\\s*$`);
        const parts = plain ? options(line) : [];
        if (!parts.length) {
            active = undefined;
            caption = plain ? line.replace(/^\\(?=\(x?\)|\[x?\]|___)/, "") : line;
            blocks.push(caption);
            continue;
        }
        for (const {kind, label, selected} of parts) {
            if (kind !== active?.kind || kind === "___") {
                if (kind === "___" && !label && caption) blocks.pop();
                active = add(kind, label && kind === "___" ? label : caption);
                caption = "";
            }
            if (kind === "___") continue;
            active.options.push({label, selected});
        }
    }
    if (!fields.length) add("___", "");
    const html = blocks.map(block => typeof block === "string" ? `<p>${escape(block)}</p>` : control(block)).join("");
    return {html: `<fieldset>${html}</fieldset>`, fields};
}

function answer({name, kind, options}: Field, result: Result, images: Image[]) {
    function attach(text: string, attachments?: readonly Image[]) {
        if (!attachments?.length) return text;
        const offset = images.length;
        images.push(...attachments);
        return text.replace(/\[Image #(\d+)(?=,|\])/g, (marker, n) =>
            +n > 0 && +n <= attachments.length ? `[Image #${offset + +n}` : marker);
    }
    const notes = result.notes?.filter(note => note.name === name).map(note => ({
        option: note.option, text: attach(note.text, note.images),
    }));
    const extra = notes?.length ? {notes} : {};
    const value = result.data[name];
    if (kind === "___") {
        const text = attach(String(value ?? "").trim(), result.images?.get(name));
        return text ? {text} : {skipped: true} as const;
    }
    // OMP appends native Other text after the checked values in option order.
    const values = Array.isArray(value) ? value : [value];
    const chosen: string[] = [];
    for (const [i, option] of options.entries()) {
        if (values[chosen.length] === `${name}_${i}`) chosen.push(option.label);
    }
    const other = attach(String(values[chosen.length] ?? "").trim(), result.images?.get(name)) || undefined;
    if (!chosen.length && !other && !notes?.length) return {skipped: true} as const;
    return {chosen: chosen.length ? chosen : undefined, other, ...extra};
}

export type Submission = {id: number; answers: ReturnType<typeof answer>[]};
export type Answers = {replies: Submission[]; images: Image[]};
export async function collect(ui: ExtensionContext["ui"], forms: Map<number, Form>, signal: AbortSignal, images: Image[] = []) {
    if (!ui.formDialog) throw Error("This OMP version has no native forms");
    const snapshot = [...forms];
    const given = new Map<Field, Result>();
    let html = snapshot.map(([, form]) => form.html).join("");
    while (!signal.aborted) {
        const result = await ui.formDialog(`<form>${html}</form>`, {signal, acceptImages: true});
        if (!result || signal.aborted) return;
        const missing: Field[] = [];
        for (const [id, form] of snapshot) {
            if (!forms.has(id)) continue;
            for (const field of form.fields) {
                if (given.has(field)) continue;
                if (answer(field, result, []).skipped) missing.push(field);
                else given.set(field, result);
            }
        }
        if (!missing.length) break;
        const labels = missing.map(f => f.caption || "Answer").join("\n");
        if (await ui.confirm("Skip unanswered fields?", labels, {signal})) break;
        html = missing.map(f => f.kind === "___" ? control(f) : `<p>${escape(f.caption)}</p>${control(f)}`).join("");
    }
    if (signal.aborted) return;
    // Number attachments only after the last dialog: questions can be
    // withdrawn while the user is confirming skips.
    const replies = snapshot.filter(([id]) => forms.has(id)).map(([id, form]) => ({
        id, answers: form.fields.map(field => answer(field, given.get(field) ?? {data: {}}, images)),
    }));
    return {replies, images};
}
