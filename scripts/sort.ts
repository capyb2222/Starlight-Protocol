import { FileSink, Glob } from "bun";

import { TSMap as Map } from "typescript-map";

import { unlinkSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const MAP_REGEX = /<(.*),( |)(.*)>/;

/** The shared base directory and the file holding common (non-packet) types. */
const BASE_DIR_NAME = "Starlight.Game.Protocol.Base";
const DEFINE_FILE = "define.proto";

/** Upper bound on cycle-breaking relocation passes before giving up. */
const CYCLE_BREAK_CAP = 500;

const BuiltInFieldTypes: FieldType[] = ["bool", "string", "uint32", "uint64", "int32", "int64", "float", "double", "bytes", "fixed32", "fixed64", "sfixed32", "sfixed64"];

/** Proto files that live in the output directory but are hand-maintained, never regenerated. */
const PRESERVED_PROTOS = new Set(["_meta.proto"]);

/** Maps a mask operation name to the symbol used in a `mask` field-option expression. */
const MASK_OPERATORS: { [op: string]: string } = {
    add: "+",
    sub: "-",
    xor: "^"
};

/** This is an object map of one key to multiple string values. */
type Strings = { [key: string]: string[] };

/**
 * A single masking step applied to a field's value, in the order it is applied.
 * `op` is one of the keys in {@link MASK_OPERATORS}.
 */
interface MaskOperation {
    op: string;
    value: number;
}

/** A field name mapped to its ordered list of masking operations. */
type FieldMasks = { [field: string]: MaskOperation[] };

/** A message name mapped to all of its masked fields. */
type MaskMap = { [message: string]: FieldMasks };

/**
 * Builds a left-deep `mask` expression from an ordered list of operations.
 *
 * The operations are applied to `value` in order, e.g. `[{sub, 7}, {xor, 555}]`
 * becomes `(value - 7) ^ 555`. The compiler reads this back by inverting it, so
 * the parenthesization must keep the chain strictly left-associative.
 *
 * @param operations The ordered masking steps.
 */
function buildMask(operations: MaskOperation[]): string {
    let expr = "value";
    for (const { op, value } of operations) {
        const symbol = MASK_OPERATORS[op];
        if (!symbol) {
            throw new Error(`Unknown mask operation '${op}'`);
        }

        // Parenthesize the accumulated left operand once it is itself a binary expression.
        const left = expr === "value" ? expr : `(${expr})`;
        expr = `${left} ${symbol} ${value}`;
    }

    return expr;
}

/**
 * All information needed to write a file.
 */
interface FileInfo {
    /**
     * The file/group name.
     */
    name: string;

    /**
     * All messages contained in the file.
     */
    messages: MessageInfo[];

    /**
     * All files that this file imports.
     */
    imports: Set<string>;

    /**
     * Whether any message in this file references a type defined in the shared
     * base 'define.proto', requiring an 'import "define.proto";'.
     */
    usesDefine: boolean;
}

/**
 * All information needed to write a message to a file.
 */
interface MessageInfo {
    /**
     * The underlying message.
     */
    data: Message;

    /**
     * All messages/enums that the message's fields reference.
     */
    references: string[];
}

/**
 * Converts a field to a line.
 *
 * @param field The field to convert.
 * @param message The (possibly dotted) name of the message owning the field, used to
 *                look up the field's masking operations.
 */
function asLine(field: Field, message: string): string {
    let line = "";

    if (field.repeated) {
        line += "repeated ";
    }

    line += `${field.type} ${field.name} = ${field.tag}`;

    // Apply the field's mask as a bare `mask` option, if one exists.
    const operations = sorter.mask(message, field.name);
    if (operations && operations.length > 0) {
        line += ` [mask = "${buildMask(operations)}"]`;
    }

    line += ";";
    return line;
}

/**
 * Writes a message (and its nested parts) to the file.
 *
 * @param writer The file writer.
 * @param message The message to write.
 * @param spacing The indentation spacing used.
 */
function writeMessage(
    writer: FileSink,
    message: Message,
    spacing: string | undefined = undefined
) {
    spacing ??= ""; // Default to no spacing.

    // Append comments before the message.
    if (message.packetId !== null) {
        writer.write(`// CmdId: ${message.packetId}\n`);
    }

    // Write the message.
    const name = message.name.includes(".") ?
        // Get the last part of the name.
        // Or use the full name if it does not contain a dot.
        message.name.split(".").pop()! : message.name;
    writer.write(`${spacing}message ${name} {\n`);

    // Write any nested messages.
    for (const nested of message.references) {
        // Resolve the nested message.
        const nestedMessage = sorter.messageMap.get(nested);
        if (!nestedMessage) {
            console.warn(`Message ${nested} not found for ${message.name}`);
            continue;
        }

        // Check if the nested message is an enum.
        if (nestedMessage.type == "enum") {
            // Write the enum.
            writeEnum(writer, nestedMessage, `  ${spacing}`);
        } else {
            // Write the message.
            writeMessage(writer, nestedMessage, `  ${spacing}`);
        }
    }

    // Write the fields.
    for (const field of message.fields) {
        if (field.type == "oneof") {
            const oneof = field as OneOf;
            writer.write(`${spacing}  oneof ${field.name} {\n`);
            for (const oneofField of oneof.fields) {
                writer.write(`    ${asLine(oneofField, message.name)}\n`);
            }
            writer.write(`${spacing}  }\n`);
        } else {
            writer.write(`${spacing}  ${asLine(field as Field, message.name)}\n`);
        }
    }

    writer.write(`${spacing}}\n\n`);
}

/**
 * Writes an enum to the file.
 *
 * @param writer The file writer.
 * @param message The message to write.
 * @param spacing The indentation spacing used.
 */
function writeEnum(
    writer: FileSink,
    message: Message,
    spacing: string | undefined = undefined
) {
    // Check if the enum is empty.
    if (message.fields.length == 0) {
        return;
    }

    spacing ??= ""; // Default to no spacing.

    const name = message.name.includes(".") ?
        // Get the last part of the name.
        // Or use the full name if it does not contain a dot.
        message.name.split(".").pop()! : message.name;
    writer.write(`${spacing}enum ${name} {\n`);
    for (const $field of message.fields) {
        if ($field.type == "oneof") continue;
        const field = $field as Field;

        let entry = field.name;
        if (message.obfuscated && !field.name.startsWith(name)) {
            entry = `${name}_${field.name}`;
        }

        writer.write(`${spacing}  ${entry} = ${field.tag};\n`);
    }
    writer.write(`${spacing}}\n\n`);
}

class Sorter {
    private readonly defs: Strings = {};

    /**
     * This is an underlying cache for 'defs'.
     * It pairs all VALUES to their respective KEYS.
     * @private
     */
    private readonly _pairCache: { [key: string]: string } = {};

    /**
     * This is a set containing all remaining messages.
     * Once a message is sorted, it is removed from this set.
     * @private
     */
    private readonly messages: Set<Message> = new Set();

    /**
     * This is a set containing all messages which have had imports resolved.
     * If a message is in this set, it should be skipped for resolving.
     * @private
     */
    private readonly resolved: Set<string> = new Set();

    /**
     * This is a dictionary housing all messages in the protocol and their associated groups.
     * @private
     */
    private readonly groups: Map<string, FileInfo> = new Map();

    /**
     * This is a dictionary of message names to their group.
     * @private
     */
    private readonly messagePairs: Map<string, string> = new Map();

    /**
     * A map of a message's name to the message itself.
     */
    public readonly messageMap: Map<string, Message> = new Map();

    /**
     * A map of message name -> field name -> ordered masking operations.
     * Populated from the version's 'mask.json'; empty when none is present.
     * @private
     */
    private readonly masks: MaskMap = {};

    /**
     * Top-level message/enum names defined in the shared base 'define.proto'.
     * These are never regenerated into the version's grouped protos; references
     * to them resolve to an 'import "define.proto";' instead.
     * @private
     */
    private readonly defineTypes: Set<string> = new Set();

    constructor(
        private readonly baseDir: string
    ) {
        // Clear all generated '*.proto' files in the output directory. The glob is
        // top-level only, so the 'autogenerated'/'raw' subdirectories are untouched;
        // hand-maintained protos (e.g. '_meta.proto') are skipped explicitly.
        const protosGlob = new Glob("*.proto");
        for (const file of protosGlob.scanSync({ cwd: baseDir })) {
            if (PRESERVED_PROTOS.has(file)) {
                continue;
            }

            // Unlink the file.
            unlinkSync(`${baseDir}/${file}`);
        }

        console.log("Cleared existing proto files");
    }

    /**
     * Reads the field masks from 'mask.json' in the output directory.
     * If no 'mask.json' is present, no masks are applied.
     */
    public async readMasks() {
        const file = Bun.file(`${this.baseDir}/mask.json`);
        if (!await file.exists()) {
            console.log("No mask.json found, skipping field masks");
            return;
        }

        const data = await file.json() as MaskMap;
        Object.assign(this.masks, data);

        const fieldCount = Object.values(data)
            .reduce((sum, fields) => sum + Object.keys(fields).length, 0);
        console.log(`Read ${fieldCount} masked fields`);
    }

    /**
     * Looks up the masking operations for a field.
     *
     * @param message The (possibly dotted) message name.
     * @param field The field name.
     * @returns The ordered masking operations, or 'undefined' if the field is not masked.
     */
    public mask(message: string, field: string): MaskOperation[] | undefined {
        return this.masks[message]?.[field];
    }

    /**
     * Reads the top-level type names from the shared base 'define.proto'.
     *
     * The base lives alongside the version directory (a sibling of {@link baseDir}),
     * so it is resolved relative to the output directory's parent. If it cannot be
     * found, no extraction happens and the sorter behaves as it did before.
     */
    public async readDefineTypes() {
        const path = join(resolve(this.baseDir, ".."), BASE_DIR_NAME, DEFINE_FILE);
        const file = Bun.file(path);
        if (!await file.exists()) {
            console.warn(`No ${BASE_DIR_NAME}/${DEFINE_FILE} found at ${path}; skipping define.proto extraction`);
            return;
        }

        const text = await file.text();
        let depth = 0;
        for (const raw of text.split("\n")) {
            const line = raw.trim();

            // Only names declared at brace depth 0 are importable top-level types;
            // nested messages/enums are reachable only through their parent.
            const decl = line.match(/^(message|enum) ([A-Za-z0-9_]+)/);
            if (decl && depth === 0) {
                this.defineTypes.add(decl[2]);
            }

            depth += (line.match(/{/g)?.length ?? 0) - (line.match(/}/g)?.length ?? 0);
        }

        console.log(`Read ${this.defineTypes.size} shared types from ${DEFINE_FILE}`);
    }

    /**
     * Reads all messages defined in the protocol.
     */
    public async readMessages() {
        const info = Bun.file("protocol.info.json");
        if (!await info.exists()) {
            throw new Error("No protocol.info.json found");
        }
        const messages = await info.json() as Message[];

        // Add all messages to the sorter.
        messages.forEach(this.messages.add, this.messages);
        messages.forEach(message => {
            // Check if we are going to overwrite an existing message.
            if (this.messageMap.has(message.name)) {
                console.warn(`Overwriting existing message ${message.name}`);
            }

            // Add the message to the message map.
            this.messageMap.set(message.name, message);
        });

        console.log(`Read ${messages.length} messages`);
    }

    /**
     * Reads the definition pairing map from the file.
     */
    public async readDefs() {
        const defs = Bun.file("defs.json");
        if (!await defs.exists()) {
            throw new Error("No defs.json found");
        }
        const data = await defs.json() as Strings;

        // Add all definitions to the sorter.
        Object.assign(this.defs, data);

        console.log(`Read ${Object.keys(data).length} groups`);

        // Add values to the cache.
        for (const key in data) {
            for (const value of data[key]) {
                this._pairCache[value] = key;
            }
        }
    }

    /**
     * Sorts all messages into groups.
     */
    public sort() {
        for (const message of this.messages) {
            // Shared types live in the base 'define.proto'; never regenerate them.
            if (this.defineTypes.has(message.name)) {
                this.messages.delete(message);
                continue;
            }

            // Check if the message has a group.
            const groupName = this._pairCache[message.name];
            if (!groupName) {
                // This message is not sorted.
                continue;
            }

            // Create/assign the message to the group.
            this.assign(message, groupName);
        }
    }

    /**
     * Checks all fields in every sorted message and checks if it references another message.
     */
    public resolveImports() {
        // When this field is set to 'true', the resolver will recursively resolve imports.
        let recursive = false;

        // Iterate over all groups.
        for (const groupName of this.groups.keys()) {
            const fileInfo = this.groups.get(groupName)!;
            if (!fileInfo) {
                throw new Error(`Group ${groupName} does not exist`);
            }

            // Iterate over all messages in every group.
            for (const messageInfo of fileInfo.messages) {
                const { data } = messageInfo;

                // Skip resolving fields for an enum type.
                if (data.type == "enum") {
                    continue;
                }

                // If this message has already been resolved, skip it.
                if (this.resolved.has(data.name)) {
                    continue;
                }

                // Check if the message references another message.
                for (const message$field of data.fields) {
                    if (message$field.type == "oneof") {
                        const oneof = message$field as OneOf;

                        // For every field, resolve the field.
                        for (const oneofField of oneof.fields) {
                            this.resolve(oneofField, messageInfo, fileInfo);
                        }
                    } else {
                        const field = message$field as Field;
                        this.resolve(field, messageInfo, fileInfo);
                    }
                }

                // Add the message to the resolved set.
                this.resolved.add(data.name);
            }
        }

        if (recursive) {
            // This will continue to resolve imports until all messages are resolved.
            this.resolveImports();
        }
    }

    /**
     * Writes the sorted messages to the output directory.
     */
    public async write() {
        for (const [$groupName, $fileInfo] of this.groups.entries()) {
            // Safely cast the variables.
            const groupName = $groupName as string;
            const fileInfo = $fileInfo as FileInfo;

            // A group can end up empty once its shared types are extracted to
            // define.proto; there is nothing to write.
            if (fileInfo.messages.length === 0) {
                continue;
            }

            // Write the definition file.
            const file = Bun.file(`${this.baseDir}/cmd_${groupName}.proto`);
            if (await file.exists()) {
                throw new Error("Output file still exists");
            }
            const writer = file.writer();

            // Write the header.
            writer.write(
`// <auto-generated/>

syntax = "proto3";

option csharp_namespace = "Starlight.Game.Protocol";

`
            );

            // Write any imports. The shared base 'define.proto' comes first; it is
            // not copied into the output directory — the compiler resolves it from
            // the base project. Foreign-group imports follow, sorted for stability.
            const importLines: string[] = [];
            if (fileInfo.usesDefine) {
                importLines.push(`import "${DEFINE_FILE}";`);
            }
            for (const importName of [...fileInfo.imports].sort()) {
                importLines.push(`import "cmd_${importName}.proto";`);
            }
            if (importLines.length > 0) {
                writer.write(importLines.join("\n") + "\n\n");
            }

            // Write the messages.
            for (const { data: message } of fileInfo.messages) {
                if (message.type == "message") {
                    writeMessage(writer, message);
                } else if (message.type == "enum") {
                    writeEnum(writer, message);
                }
            }

            writer.end();
        }
    }

    /**
     * DEBUG: Writes the CLASS INSTANCE as a file.
     */
    public async debug$write() {
        const serialized = JSON.stringify(
            this,
            // This is a replacer used for serializing `Set`s.
            (_key, value) => value instanceof Set ? [...value] : value,
            2
        );
        await writeFile("sorter.json", serialized);
    }

    /**
     * Assigns a message to a group.
     *
     * @param message The message to assign.
     * @param groupName The group to assign the message to.
     * @private
     */
    private assign(message: Message, groupName: string) {
        // Check if the message is already assigned.
        if (this.messagePairs.has(message.name)) {
            return;
        }

        // If the group does not exist, create it.
        if (!this.groups.has(groupName)) {
            const group = {
                name: groupName,
                messages: [],
                imports: new Set(),
                usesDefine: false
            } satisfies FileInfo;

            this.groups.set(groupName, group);
        }

        // SANITY CHECK: Ensure that the message isn't already in the group.
        const group = this.groups.get(groupName)!;
        if (group.messages.some(msg => msg.data.name === message.name)) {
            throw new Error(`Message ${message.name} is already in group ${groupName}`);
        }

        // Add the message to the group.
        group.messages.push({ data: message, references: [] });

        // Remove the message from the sorter.
        this.messages.delete(message);
        // Add the message to the pairs.
        this.messagePairs.set(message.name, groupName);
    }

    /**
     * Resolves any references in the field.
     *
     * @param field The field to resolve.
     * @param messageInfo The message info.
     * @param fileInfo The file info.
     * @returns Whether any imports were included.
     */
    private resolve(field: Field, messageInfo: MessageInfo, fileInfo: FileInfo): boolean {
        // Check if no field type is defined.
        const fieldType = field.type;
        if (fieldType === undefined) {
            // NOTE: This is only true if the MESSAGE is an enum.
            // This should NEVER be the case.
            throw new Error(`Trying to resolve fields for enum ${messageInfo.data.name}`);
        }

        // Check if the field is a map.
        const matches = fieldType.match(MAP_REGEX);
        if (!matches || matches.length != 4) {
            // This field is not a map.
            return this.field$resolve(fieldType, messageInfo, fileInfo);
        } else {
            // The field is a map and has two types to check.
            let anyImports = false;

            const type1 = matches[1];
            const type2 = matches[3];

            if (this.field$resolve(type1, messageInfo, fileInfo)) {
                anyImports = true;
            }
            if (this.field$resolve(type2, messageInfo, fileInfo)) {
                anyImports = true;
            }

            return anyImports;
        }
    }

    /**
     * Resolves any references in the field.
     *
     * @param fieldName The field to resolve.
     * @param messageInfo The message info.
     * @param fileInfo The file info.
     * @returns Whether any imports were included.
     * @private
     */
    private field$resolve(fieldName: string, messageInfo: MessageInfo, fileInfo: FileInfo): boolean {
        // Check if the field is a built-in type.
        if (BuiltInFieldTypes.includes(fieldName)) {
            return false;
        }

        // Shared types are defined in the base 'define.proto'. Don't absorb or
        // regenerate them — record that this file needs to import define.proto.
        if (this.defineTypes.has(fieldName)) {
            fileInfo.usesDefine = true;
            return true;
        }

        // NOTE: We only get here if the field type is a MESSAGE or ENUM.

        // We can skip messages that are nested.
        if (fieldName.includes(".")) {
            // This is a nested message.
            // We can skip it.
            return false;
        }

        // First, we check if the message is already included in this group.
        const includedMessages = fileInfo.messages
            .map(file$messageInfo => file$messageInfo.data.name);
        if (includedMessages.includes(fieldName)) {
            // The message is already included in this group.
            // We don't need to do anything.
            return false;
        }

        // Second, we check if the message is already in another group.
        // If this is the case, we add the group as an import.
        const groupName = this.messagePairs.get(fieldName);
        if (groupName) {
            // Add the group as an import.
            fileInfo.imports.add(groupName);
            return true;
        }

        // Otherwise, we should add the message to the group.
        const referencedMessage = [...this.messages]
            .find(message => message.name == fieldName);
        if (!referencedMessage) {
            // The message does not exist.
            if (!process.env.SUPPRESS_MISSING) {
                console.warn(`Message ${fieldName} does not exist.`);
            }
            return false;
        } else {
            // Add the message to the group.
            this.assign(referencedMessage, fileInfo.name);

            // Add the message as a reference.
            messageInfo.references.push(fieldName);
        }

        return true;
    }

    /**
     * Yields every top-level type name referenced by a message's fields.
     *
     * Built-in scalars, nested (dotted) names, and map key/value scalars are
     * surfaced as-is; callers filter them. Map types yield both type arguments.
     *
     * @param message The message whose fields to scan.
     * @private
     */
    private *referencedTypes(message: Message): Generator<string> {
        const fromField = function* (field: Field): Generator<string> {
            const type = field.type;
            if (type === undefined) return;

            const matches = type.match(MAP_REGEX);
            if (matches && matches.length == 4) {
                yield matches[1].trim();
                yield matches[3].trim();
            } else {
                yield type;
            }
        };

        for (const field of message.fields) {
            if (field.type == "oneof") {
                for (const inner of (field as OneOf).fields) {
                    yield* fromField(inner);
                }
            } else {
                yield* fromField(field as Field);
            }
        }
    }

    /**
     * Whether a referenced type name participates in the cross-group import graph.
     * Built-ins, nested (dotted) types, and shared 'define.proto' types do not.
     * @private
     */
    private isGraphType(name: string): boolean {
        if (BuiltInFieldTypes.includes(name as FieldType)) return false;
        if (name.includes(".")) return false;
        if (this.defineTypes.has(name)) return false;
        return true;
    }

    /**
     * Computes the current cross-group import graph from message assignments.
     *
     * An edge `a -> b` means a message in group `a` references a top-level type
     * defined in group `b`. The edge's weight is the number of such references
     * (used to pick the cheapest edge to cut), and its boundary is the set of
     * `b`'s types that `a` references (the types relocated to cut the edge).
     * @private
     */
    private computeEdges(): {
        adjacency: globalThis.Map<string, Set<string>>;
        weight: globalThis.Map<string, globalThis.Map<string, number>>;
        boundary: globalThis.Map<string, globalThis.Map<string, Set<string>>>;
    } {
        const adjacency = new globalThis.Map<string, Set<string>>();
        const weight = new globalThis.Map<string, globalThis.Map<string, number>>();
        const boundary = new globalThis.Map<string, globalThis.Map<string, Set<string>>>();

        for (const groupName of this.groups.keys()) {
            adjacency.set(groupName as string, new Set());
            weight.set(groupName as string, new globalThis.Map());
            boundary.set(groupName as string, new globalThis.Map());
        }

        for (const groupName of this.groups.keys()) {
            const fileInfo = this.groups.get(groupName)!;
            for (const { data } of fileInfo.messages) {
                if (data.type == "enum") continue;

                for (const typeName of this.referencedTypes(data)) {
                    if (!this.isGraphType(typeName)) continue;

                    const owner = this.messagePairs.get(typeName);
                    if (!owner || owner == groupName) continue;

                    adjacency.get(groupName as string)!.add(owner);

                    const w = weight.get(groupName as string)!;
                    w.set(owner, (w.get(owner) ?? 0) + 1);

                    const b = boundary.get(groupName as string)!;
                    if (!b.has(owner)) b.set(owner, new Set());
                    b.get(owner)!.add(typeName);
                }
            }
        }

        return { adjacency, weight, boundary };
    }

    /**
     * Tarjan's strongly-connected-components over the group import graph.
     * Any component with more than one node is a circular-import cycle.
     * @private
     */
    private findSCCs(adjacency: globalThis.Map<string, Set<string>>): string[][] {
        let index = 0;
        const indices = new globalThis.Map<string, number>();
        const low = new globalThis.Map<string, number>();
        const onStack = new Set<string>();
        const stack: string[] = [];
        const result: string[][] = [];

        const strongConnect = (v: string) => {
            indices.set(v, index);
            low.set(v, index);
            index++;
            stack.push(v);
            onStack.add(v);

            for (const w of adjacency.get(v) ?? []) {
                if (!indices.has(w)) {
                    strongConnect(w);
                    low.set(v, Math.min(low.get(v)!, low.get(w)!));
                } else if (onStack.has(w)) {
                    low.set(v, Math.min(low.get(v)!, indices.get(w)!));
                }
            }

            if (low.get(v) === indices.get(v)) {
                const component: string[] = [];
                let w: string;
                do {
                    w = stack.pop()!;
                    onStack.delete(w);
                    component.push(w);
                } while (w !== v);
                result.push(component);
            }
        };

        for (const v of adjacency.keys()) {
            if (!indices.has(v)) strongConnect(v);
        }

        return result;
    }

    /**
     * Breaks circular imports between groups by relocating the cheapest set of
     * boundary types out of a cycle.
     *
     * Each pass: find a cyclic SCC, pick the lightest internal edge `a -> b`
     * (fewest references), and move every type `a` needs from `b` into `a`.
     * That removes `a`'s dependency on `b`, cutting the cycle, while keeping all
     * file names stable. Repeats until the graph is acyclic or the cap is hit.
     */
    public breakCycles() {
        for (let pass = 0; pass < CYCLE_BREAK_CAP; pass++) {
            const { adjacency, weight, boundary } = this.computeEdges();

            const cyclic = this.findSCCs(adjacency).find(c => c.length > 1);
            if (!cyclic) {
                if (pass > 0) console.log(`Resolved circular imports after ${pass} relocation pass(es)`);
                return;
            }

            const inCycle = new Set(cyclic);

            // Pick the lightest edge fully inside the cycle, breaking ties by name
            // so the choice is deterministic.
            let best: { from: string; to: string; w: number } | undefined;
            for (const from of cyclic) {
                for (const to of adjacency.get(from) ?? []) {
                    if (!inCycle.has(to)) continue;
                    const w = weight.get(from)!.get(to)!;
                    if (!best
                        || w < best.w
                        || (w === best.w && (from < best.from || (from === best.from && to < best.to)))) {
                        best = { from, to, w };
                    }
                }
            }

            if (!best) {
                console.warn(`Cycle ${cyclic.join(" -> ")} has no internal edge to cut`);
                return;
            }

            const types = boundary.get(best.from)!.get(best.to)!;
            for (const type of types) {
                this.relocate(type, best.to, best.from);
            }
            console.log(`Cut import ${best.from} -> ${best.to} by relocating ${types.size} type(s): ${[...types].join(", ")}`);
        }

        console.warn(`Cycle-breaking hit the ${CYCLE_BREAK_CAP}-pass cap; circular imports may remain`);
    }

    /**
     * Moves a top-level message from one group to another.
     *
     * @param typeName The message to move.
     * @param from The group currently holding it.
     * @param to The destination group.
     * @private
     */
    private relocate(typeName: string, from: string, to: string) {
        const source = this.groups.get(from);
        const dest = this.groups.get(to);
        if (!source || !dest) return;

        const index = source.messages.findIndex(mi => mi.data.name === typeName);
        if (index < 0) return; // Already moved.

        const [moved] = source.messages.splice(index, 1);
        dest.messages.push(moved);
        this.messagePairs.set(typeName, to);
    }

    /**
     * Recomputes every group's imports from the final message assignments.
     *
     * Run after sorting, absorption, and cycle-breaking so the written imports
     * reflect relocations exactly: one `define.proto` import when any shared
     * type is used, plus one `cmd_*.proto` import per referenced foreign group,
     * and nothing redundant.
     */
    public finalizeImports() {
        for (const groupName of this.groups.keys()) {
            const fileInfo = this.groups.get(groupName)!;
            fileInfo.imports = new Set();
            fileInfo.usesDefine = false;

            for (const { data } of fileInfo.messages) {
                if (data.type == "enum") continue;

                for (const typeName of this.referencedTypes(data)) {
                    if (BuiltInFieldTypes.includes(typeName as FieldType)) continue;
                    if (typeName.includes(".")) continue;

                    if (this.defineTypes.has(typeName)) {
                        fileInfo.usesDefine = true;
                        continue;
                    }

                    const owner = this.messagePairs.get(typeName);
                    if (owner && owner != groupName) {
                        fileInfo.imports.add(owner);
                    }
                }
            }
        }
    }
}

// Read output directory.
const outputDir = process.argv[2] || undefined;
if (!outputDir) {
    throw new Error("No output directory provided");
}

const sorter = new Sorter(outputDir);

// Read data required to pair messages. Shared base types come first so the
// sorter knows which references resolve to an `import "define.proto";`.
await sorter.readDefineTypes();
await sorter.readMessages();
await sorter.readDefs();
await sorter.readMasks();

// Sort every message into a group.
sorter.sort();

// Resolve imports and referenced messages.
sorter.resolveImports();

// Break circular imports between groups, then compute the final import set.
sorter.breakCycles();
sorter.finalizeImports();

// Write the sorted messages to the output directory.
await sorter.write();

export {};
