/**
 * A tool's actions, each with its own fields, as one flat object the model fills.
 *
 * Exports:
 * - `flatActionInput`: the input schema of a tool whose `action` picks the fields.
 *
 * The model hub reads the values of a tool call by the types of the schema's top-level properties. A top-level
 * `oneOf` names none, so every value comes as text — false as "false", 902 as "902" — and the exact schema
 * refuses the call. Through `flatActionInput` the model sees `action` and every field of every action as the
 * optional properties of one object; what it sends is then checked against the union, so each action still takes
 * exactly its own fields with their own requirements. Since the object itself requires nothing, every field's
 * description names the actions that take it and marks those that require it: "link (required), update: …".
 */
import { z } from "zod";

interface FlatField {
  /** The actions taking the field, by the text they describe it with ("" for none), as "link (required)". */
  readonly descriptions: Map<string, string[]>;
  readonly schema: z.ZodType;
  readonly type: string;
}

function typeOf(schema: z.ZodType): string {
  const { description: _description, ...type } = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
  return JSON.stringify(type);
}

function describeField(field: FlatField): z.ZodType {
  const parts = [...field.descriptions].map(([text, actions]) => (text === "" ? actions.join(", ") : `${actions.join(", ")}: ${text}`));
  return field.schema.describe(parts.join("; ")).optional();
}

/** `union` as the model sees it: one object; what it sends is parsed by `union` itself. */
export function flatActionInput<Union extends z.ZodDiscriminatedUnion>(union: Union) {
  const actions: string[] = [];
  const fields = new Map<string, FlatField>();
  for (const variant of union.options as unknown as readonly z.ZodObject[]) {
    const { action: discriminator, ...shape } = variant.shape;
    const action = (discriminator as z.ZodLiteral<string>).value;
    actions.push(action);
    for (const [name, declared] of Object.entries(shape) as Array<[string, z.ZodType]>) {
      const optional = declared instanceof z.ZodOptional;
      const schema = optional ? declared.unwrap() as z.ZodType : declared;
      const description = declared.description ?? schema.description ?? "";
      const type = typeOf(schema);
      const field = fields.get(name) ?? { descriptions: new Map<string, string[]>(), schema, type };
      if (field.type !== type) {
        throw new Error(`AGENT_TOOL_FLAT_INPUT_CONFLICT: the field ${name} has different types in different actions`);
      }
      const taker = optional ? action : `${action} (required)`;
      field.descriptions.set(description, [...field.descriptions.get(description) ?? [], taker]);
      fields.set(name, field);
    }
  }
  const [first, ...rest] = actions;
  if (first === undefined) throw new Error("AGENT_TOOL_FLAT_INPUT_EMPTY: a tool has no action");
  const flat = z.strictObject({
    action: z.enum([first, ...rest]),
    ...Object.fromEntries([...fields].map(([name, field]) => [name, describeField(field)])),
  });
  // The union parses the flat object it is given; its output is the tool's typed input.
  return flat.pipe(union as unknown as z.ZodType<z.output<Union>, z.output<typeof flat>>);
}
