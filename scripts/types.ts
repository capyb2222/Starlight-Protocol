/**
 * A field type can be a 'string' when it is an arbitrary message or enum reference.
 * A field type can be 'undefined' when it is an enum value.
 */
type FieldType = undefined | string | "bool" | "string" | "uint32" | "uint64" | "int32" | "int64" | "float" | "double" | "bytes" | "fixed32" | "fixed64" | "sfixed32" | "sfixed64";

type MessageType = "unknown" | "message" | "enum" | "oneof";

interface Field {
    /**
     * The field's type.
     */
    type: FieldType;

    /**
     * The field's name.
     */
    name: string;

    /**
     * The field's tag.
     */
    tag: number;

    /**
     * Whether the field is repeated.
     */
    repeated: boolean | undefined;
}

interface OneOf {
    /**
     * A `oneof` is always a `oneof` type.
     */
    type: "oneof";

    /**
     * The `oneof` field name.
     */
    name: string;

    /**
     * An array of fields within the `oneof` block.
     */
    fields: Field[];
}

interface Message {
    /**
     * A null value means the message is not a packet and has no network ID.
     */
    packetId: number | null;

    /**
     * The protocol buffer message type.
     */
    type: MessageType;

    /**
     * An array of fields.
     * If a field is within a `oneof` block, it will be an object.
     */
    fields: (Field | OneOf)[];

    /**
     * An array of reference protocol buffer message names.
     * This is most likely an enum which is nested within the message.
     */
    references: string[];

    /**
     * Whether the message is obfuscated.
     */
    obfuscated: boolean;

    /**
     * If this message is a reference, this field holds the name of the message it is for.
     * If this is not undefined, you shouldn't render the message in the generated file.
     */
    referenceFor: string | undefined;

    /**
     * The name of the message.
     */
    name: string;
}

interface PacketInfo {
    unobfuscated: { [key: string]: number };
    unknown: string[];
    obfuscated: { [key: string]: number };
}