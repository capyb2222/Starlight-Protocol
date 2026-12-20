import { dirname, join } from "node:path";

/**
 * Matches a `ys_custom` field option block, e.g.
 * `[(ys_custom).is_masked = true, (ys_custom).value_mask = "(val - 30259) ^ 4145"]`.
 * The whole block (including the leading whitespace) is stripped from the field.
 */
const OPTION_REGEX = /\s*\[\(ys_custom\)[^\]]*\]/;

/** Extracts the masking expression from a `value_mask` option. */
const VALUE_MASK_REGEX = /\(ys_custom\)\.value_mask\s*=\s*"([^"]*)"/;

/** Matches the opening line of a message block. */
const MESSAGE_REGEX = /^message\s+(\S+)/;

/** Maps the operator symbol used in a `value_mask` to a stable operation name. */
const OPERATORS: { [symbol: string]: string } = {
    "+": "add",
    "-": "sub",
    "^": "xor"
};

/**
 * A single masking step.
 * Steps are stored in the order they are applied to the raw value.
 */
interface Operation {
    op: string;
    value: number;
}

/** A field name mapped to its ordered list of masking operations. */
type FieldMasks = { [field: string]: Operation[] };

/** A message name mapped to all of its masked fields. */
type MaskMap = { [message: string]: FieldMasks };

/**
 * Parses a `value_mask` expression into an ordered list of operations.
 *
 * The expressions are left-nested, e.g. `(val - 30259) ^ 4145` is
 * `((val - 30259) ^ 4145)`. The innermost (left-most) operation is applied
 * first, so stripping the parentheses and reading left-to-right yields the
 * operations in the order they are applied.
 *
 * @param expression The raw `value_mask` string.
 */
function parseMask(expression: string): Operation[] {
    // Drop the parentheses; the expression is strictly left-associative.
    const tokens = expression
        .replace(/[()]/g, " ")
        .trim()
        .split(/\s+/);

    if (tokens.shift() !== "val") {
        throw new Error(`Mask does not start with 'val': ${expression}`);
    }

    const operations: Operation[] = [];
    for (let i = 0; i < tokens.length; i += 2) {
        const symbol = tokens[i];
        const op = OPERATORS[symbol];
        if (!op) {
            throw new Error(`Unknown operator '${symbol}' in: ${expression}`);
        }

        const value = parseInt(tokens[i + 1]);
        if (Number.isNaN(value)) {
            throw new Error(`Invalid operand in: ${expression}`);
        }

        operations.push({ op, value });
    }

    return operations;
}

// The input must be a '.proto' file.
const protoPath = process.argv[2] || undefined;
if (!protoPath) {
    throw new Error("No proto file provided");
}
if (!protoPath.endsWith(".proto")) {
    throw new Error("Provided path is not a '.proto' file");
}

const protoFile = Bun.file(protoPath);
if (!await protoFile.exists()) {
    throw new Error(`Proto file does not exist: ${protoPath}`);
}

const source = await protoFile.text();
// Preserve the original line endings when writing the file back out.
const newline = source.includes("\r\n") ? "\r\n" : "\n";
const lines = source.split(/\r?\n/);

const masks: MaskMap = {};

// Tracks the enclosing block names so a field can be paired to its message.
// Only `message` blocks contribute to the key; `enum`/`oneof` blocks are
// pushed as empty frames purely to keep the brace nesting balanced.
const stack: (string | null)[] = [];

const outputLines = lines.map(raw => {
    const line = raw.trim();

    // Enter a new block.
    if (line.endsWith("{")) {
        const message = MESSAGE_REGEX.exec(line)?.[1] ?? null;
        stack.push(message);
        return raw;
    }

    // Leave the current block.
    if (line === "}") {
        stack.pop();
        return raw;
    }

    // Only field lines carrying a mask option are of interest.
    if (!line.includes("(ys_custom).is_masked")) {
        return raw;
    }

    const expression = VALUE_MASK_REGEX.exec(line)?.[1];
    if (!expression) {
        throw new Error(`Masked field without a value_mask: ${line}`);
    }

    // The field name is the second token (`type name = tag ...`).
    const fieldName = line.split(/\s+/)[1];

    // Build the dotted path of the enclosing messages.
    const message = stack.filter(frame => frame !== null).join(".");
    if (!message) {
        throw new Error(`Masked field outside of a message: ${line}`);
    }

    (masks[message] ??= {})[fieldName] = parseMask(expression);

    // Strip the whole ys_custom option block from the field.
    return raw.replace(OPTION_REGEX, "");
});

const inheritIndex = process.argv.indexOf("--inherit");
const inheritPath = inheritIndex < 0 ? undefined : process.argv[inheritIndex + 1];
if (inheritIndex >= 0 && !inheritPath) {
    throw new Error("--inherit needs a file path");
}

let inheritedCount = 0;
if (inheritPath) {
    const inherited = await Bun.file(inheritPath).json() as MaskMap;
    for (const [message, fields] of Object.entries(inherited)) {
        for (const [field, operations] of Object.entries(fields)) {
            if (masks[message]?.[field]) {
                continue;
            }

            (masks[message] ??= {})[field] = operations;
            inheritedCount++;
            console.log(`Inherited ${message}.${field}, absent from this dump`);
        }
    }
}

// Write the extracted masks next to the version project root, which is the
// parent of the directory holding the proto (e.g. '<root>/autogenerated/all.proto').
const maskPath = join(dirname(dirname(protoPath)), "mask.json");
await Bun.write(maskPath, JSON.stringify(masks, null, 4) + newline);

// Write the proto back with every ys_custom option removed.
await Bun.write(protoPath, outputLines.join(newline));

const fieldCount = Object.values(masks)
    .reduce((sum, fields) => sum + Object.keys(fields).length, 0);
console.log(`Extracted ${fieldCount - inheritedCount} masked fields from the dump, inherited ${inheritedCount}, into ${maskPath}`);

export {};
