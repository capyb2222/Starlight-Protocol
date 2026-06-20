import { unlinkSync } from "node:fs";

const ID_REGEX = /CmdId:\s*(\d+)/i;
const MESSAGE_REGEX = /message (.+) {/;
const ENUM_REGEX = /enum (.+) {/;
const OBFUSCATED_REGEX = /[A-Z]{11}/;

const pathArg = process.argv[2] || undefined;

if (!pathArg) {
    throw new Error("No folder provided");
}

// This is the path to the deobfuscated protocol definitions.
const path = !pathArg.endsWith(".proto") ?
    `${pathArg}/all.proto` :
    pathArg;
const defsFile = Bun.file(path);

const defs = await defsFile.text();

const empty = () => ({
    packetId: null,
    type: "unknown",
    name: "",
    fields: [],
    references: [],
    referenceFor: undefined,
    obfuscated: false
} as Message);

const oneOf = () => ({
    type: "oneof",
    name: "",
    fields: []
} as OneOf);

// Parser variables.
const allMessages: Message[] = [];

let currentIndex = 0;
let currentMessage: Message[] = [empty()];

let currentOf: OneOf | undefined = undefined;

// True while inside an `extend` block, whose contents are option metadata, not messages.
let inExtend = false;

const current = () => currentMessage[currentIndex];

// Now we iterate over every line in the file and parse the protocol definitions.
for (const raw of defs.split("\n")) {
    const line = raw.trim();

    // Do pre-requisite checks.
    if (line.length == 0) continue;
    if (line.startsWith("syntax")) continue;
    if (line.startsWith("option")) continue;
    if (line.startsWith("package")) continue;
    if (line.startsWith("import")) continue;

    // Skip `extend` blocks (custom field-option extensions) in their entirety;
    // their contents are options metadata, not protocol messages.
    if (inExtend) {
        if (line == "}") {
            inExtend = false;
        }
        continue;
    }
    if (line.startsWith("extend")) {
        // Stay in skip mode until the block's closing brace, unless it closes inline.
        inExtend = !line.endsWith("}");
        continue;
    }

    if (line == "}") {
        // We have finished parsing the packet.
        if (!currentMessage) {
            throw new Error("No packet to finish");
        }

        // Check if we hit a `oneof` end.
        if (currentOf) {
            current().fields.push(currentOf);
            currentOf = undefined;
            continue;
        }

        // Save all messages.
        if (currentIndex == 0) {
            allMessages.push(...currentMessage);

            currentIndex = 0;
            currentMessage = [empty()];
            continue;
        } else if (currentIndex == 1) {
            // We have finishing traversing a message.
            // Push all messages except for the parent message.
            allMessages.push(...currentMessage.slice(1));

            // Reduce the current message to only the first element.
            currentMessage = [currentMessage[0]];
        }

        currentIndex--;
        continue;
    }

    let working = current();

    if (ID_REGEX.test(line)) {
        const idStr = ID_REGEX.exec(line)?.[1];
        if (!idStr) {
            throw new Error("Invalid packet ID");
        }

        working.packetId = parseInt(idStr);
    } else if (line.startsWith("message ")) {
        const name = MESSAGE_REGEX.exec(line)?.[1];
        if (!name) {
            throw new Error(`Invalid packet name: ${line}`);
        }

        // If we are already working on a message, increment the index.
        if (working.name) {
            currentIndex++;

            // Reference this message in the current message.
            const refFor = working.name;
            working.references.push(`${refFor}.${name}`);

            // Make a new message.
            let nextWorking = empty();
            nextWorking.name = `${refFor}.`;
            nextWorking.referenceFor = refFor;
            working = nextWorking;

            currentMessage.push(working);
        }

        working.type = "message";
        working.obfuscated = OBFUSCATED_REGEX.test(name);
        working.name += name;
    } else if (line.startsWith("enum ")) {
        const name = ENUM_REGEX.exec(line)?.[1];
        if (!name) {
            throw new Error(`Invalid enum name: ${line}`);
        }

        // If we are already working on a message, increment the index.
        if (working.name) {
            currentIndex++;

            // Reference this enum in the current message.
            const refFor = working.name;
            working.references.push(`${refFor}.${name}`);

            // Make a new message.
            let nextWorking = empty();
            nextWorking.name = `${refFor}.`;
            nextWorking.referenceFor = refFor;
            working = nextWorking;

            currentMessage.push(working);
        }

        working.type = "enum";
        working.obfuscated = OBFUSCATED_REGEX.test(name);
        working.name += name;
    } else if (line.startsWith("oneof ")) {
        const name = line.split(" ")[1];
        if (!name) {
            throw new Error(`Invalid 'oneof' name: ${line}`);
        }

        currentOf = oneOf();
        currentOf.name = name;
    } else {
        // We are now parsing fields.
        if (line.startsWith("//")) continue;

        // We need to remove any part after ';' to avoid parsing errors.
        let fieldLine = line;
        if (line.includes(";")) {
            fieldLine = line.split(";")[0];
        }

        const field = parseField(fieldLine);
        if (currentOf) {
            currentOf.fields.push(field);
        } else {
            working.fields.push(field);
        }
    }
}

/**
 * Parses the line of a field into a structured object.
 *
 * @param fieldLine The field's raw string value.
 */
function parseField(fieldLine: string): Field {
    const parts = fieldLine.split(" ");
    if (parts.length == 3) {
        // The field is an enum value.
        return {
            type: undefined,
            name: parts[0],
            tag: parseInt(parts[2]),
            repeated: false
        } satisfies Field;
    }

    if (parts.length < 4) {
        throw new Error(`Invalid field: ${fieldLine}`);
    }

    // Check if the field is a map.
    if (parts.length == 5 && fieldLine.startsWith("map")) {
        // Convert the first two parts into one.
        const newElement= `${parts.shift()} ${parts.shift()}`;
        parts.unshift(newElement);
    }

    const field: Field = {
        type: "",
        name: "",
        tag: 0,
        repeated: false
    } satisfies Field;

    // Check if the field is repeated.
    if (parts[0] == "repeated") {
        field.repeated = true;
        parts.shift();
    }

    // Set properties.
    field.type = parts[0];
    field.name = parts[1];
    // part[2] should be '='.
    field.tag = parseInt(parts[3]);

    return field;
}

console.log("Done parsing!");

// Now we write the parsed messages to a file.
const parsedPath = !pathArg.endsWith(".proto") ?
    `protocol.info.json` : `${pathArg}.info.json`;
const parsedFile = Bun.file(parsedPath);
if (await parsedFile.exists()) {
    unlinkSync(parsedPath);
}

const writer = parsedFile.writer();

writer.write(JSON.stringify(allMessages, null, 4));
writer.end();

console.log("Done writing!");

export {};
