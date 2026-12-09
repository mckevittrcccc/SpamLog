import type { OpenAPIV3_1 } from "openapi-types";
import { z } from "zod";
import { DncRegistration, PULL_RECORD_TYPES, SYNC_ROWS } from "@spamlog/api";

// Publishes the shape of every row a device pushes or pulls. The push and pull
// bodies carry rows of many tables in one field, which the request schemas
// type as plain objects; here each table's row schema is added as a component,
// and `if`/`then` rules tie each `record_type` (and `op`) to its row.
// Generated from SYNC_ROWS, the table the sync code itself enforces.

type Schema = Record<string, unknown>;

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

function toSchema(schema: z.ZodType): Schema {
  const { $schema: _, ...rest } = z.toJSONSchema(schema, { target: "draft-2020-12", io: "input", unrepresentable: "any" }) as Schema;
  return rest;
}

const list = (cols: readonly string[]) => cols.map((c) => `\`${c}\``).join(", ");

const DNC_ROW = "DncRegistrationRow";

export function documentSyncRows(doc: OpenAPIV3_1.Document) {
  const schemas = doc.components!.schemas! as Record<string, Schema>;

  const components: Record<string, string> = { dnc_registrations: DNC_ROW };
  for (const [type, rule] of Object.entries(SYNC_ROWS)) {
    components[type] = rule.component;
    const notes = [`A row of \`${type}\`, as pushed and pulled.`];
    notes.push("update" in rule ? `An update may change ${list(rule.update)}.` : "Rows are never updated, only inserted or deleted.");
    if ("relink" in rule) notes.push(`While deleting history, an update may instead relink ${list(rule.relink)}.`);
    if ("revisioned" in rule) notes.push("Updates are checked against `base_revision`.");
    schemas[rule.component] = { ...toSchema(rule.schema), description: notes.join(" ") };
  }
  schemas[DNC_ROW] = {
    ...toSchema(DncRegistration.omit({ effective_at: true })),
    description: "A Do Not Call registration as pulled. Devices don't push these; they're made with `/dnc-registrations`.",
  };

  const push = schemas.SyncOpInput;
  if (!push) throw new Error("SyncOpInput is missing from the spec");
  push.allOf = Object.entries(SYNC_ROWS).flatMap(([type, rule]) => {
    const changeable = [...("update" in rule ? rule.update : []), ...("relink" in rule ? rule.relink : [])];
    const when = (op: string) => ({ properties: { op: { const: op }, record_type: { const: type } }, required: ["op", "record_type"] });
    return [
      { if: when("insert"), then: { properties: { payload: ref(rule.component) } } },
      {
        if: when("update"),
        then: changeable.length > 0 ? { properties: { payload: { type: "object", minProperties: 1, propertyNames: { enum: changeable } } } } : false,
      },
    ];
  });

  const pull = schemas.SyncChange;
  if (!pull) throw new Error("SyncChange is missing from the spec");
  pull.allOf = PULL_RECORD_TYPES.map((type) => ({
    if: { properties: { record_type: { const: type } }, required: ["record_type"] },
    then: { properties: { row: { anyOf: [ref(components[type]!), { type: "null" }] } } },
  }));
}
