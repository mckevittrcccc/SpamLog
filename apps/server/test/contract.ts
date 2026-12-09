import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import type { InjectOptions, LightMyRequestResponse } from "fastify";
import { OPENAPI_PATH } from "../src/openapi.js";

// Checks real responses against the committed openapi.json with Ajv, which is
// independent of the zod schemas the server validates with. A response passes
// only if its status is documented for that operation, its content type
// matches, its body validates, and documented headers are present.

type Operation = {
  requestBody?: { content?: Record<string, { schema: object }> };
  responses: Record<string, { content?: Record<string, { schema: object }>; headers?: Record<string, unknown> }>;
};
type Doc = { paths: Record<string, Record<string, Operation>>; components: { schemas: Record<string, object> } };

export const spec: Doc = JSON.parse(readFileSync(OPENAPI_PATH, "utf8"));

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
for (const [name, schema] of Object.entries(spec.components.schemas)) {
  ajv.addSchema(schema, `#/components/schemas/${name}`);
}

const templates = Object.keys(spec.paths).map((t) => ({
  template: t,
  regex: new RegExp(`^${t.replace(/\{[^}]+\}/g, "[^/]+")}$`),
}));

/** Every documented (method path status) seen in a test, for coverage checks. */
export const exercised = new Set<string>();

export function documentedOperations(): string[] {
  return Object.entries(spec.paths).flatMap(([path, ops]) =>
    Object.entries(ops).flatMap(([method, op]) => Object.keys(op.responses).map((s) => `${method} ${path} ${s}`)),
  );
}

export function assertConforms(method: string, url: string, res: LightMyRequestResponse): void {
  const path = url.split("?")[0]!;
  const match = templates.find((t) => t.regex.test(path));
  if (!match) throw new Error(`${method} ${path} is not in the spec`);
  const op = spec.paths[match.template]![method.toLowerCase()];
  if (!op) throw new Error(`${method} ${match.template} is not in the spec`);
  const documented = op.responses[String(res.statusCode)];
  if (!documented) {
    throw new Error(`${method} ${match.template} returned ${res.statusCode}, which the spec does not document: ${res.body}`);
  }
  exercised.add(`${method.toLowerCase()} ${match.template} ${res.statusCode}`);

  for (const header of Object.keys(documented.headers ?? {})) {
    if (res.headers[header.toLowerCase()] === undefined) {
      throw new Error(`${method} ${match.template} ${res.statusCode} is missing documented header ${header}`);
    }
  }
  if (!documented.content) {
    if (res.body !== "") throw new Error(`${method} ${match.template} ${res.statusCode} documents no body but sent: ${res.body}`);
    return;
  }
  const type = String(res.headers["content-type"] ?? "").split(";")[0]!.trim();
  const media = documented.content[type] ?? documented.content["*/*"];
  if (!media) {
    throw new Error(`${method} ${match.template} ${res.statusCode} sent ${type}; spec has ${Object.keys(documented.content).join(", ")}`);
  }
  if ((media.schema as { format?: string }).format === "binary") return;
  const validate = ajv.compile(media.schema);
  if (!validate(res.json())) {
    throw new Error(`${method} ${match.template} ${res.statusCode} body does not match the spec: ${ajv.errorsText(validate.errors)}`);
  }
}

/** Checks a JSON request body against the spec. Returns why it doesn't conform, or null. */
export function requestProblems(method: string, template: string, body: unknown): string | null {
  const schema = spec.paths[template]?.[method.toLowerCase()]?.requestBody?.content?.["application/json"]?.schema;
  if (!schema) throw new Error(`${method} ${template} has no JSON request body in the spec`);
  const validate = ajv.compile(schema);
  return validate(body) ? null : ajv.errorsText(validate.errors);
}

export type Inject = (opts: InjectOptions) => Promise<LightMyRequestResponse>;

/** Wraps app.inject so every response is checked against the spec. */
export function conformingClient(inject: Inject, token: string) {
  return async (method: InjectOptions["method"], url: string, opts: { body?: unknown; headers?: Record<string, string>; auth?: boolean } = {}) => {
    const res = await inject({
      method,
      url,
      payload: opts.body as InjectOptions["payload"],
      headers: { ...(opts.auth === false ? {} : { authorization: `Bearer ${token}` }), ...opts.headers },
    });
    assertConforms(String(method), url, res);
    return res;
  };
}
