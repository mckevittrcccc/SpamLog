import fastifySwagger from "@fastify/swagger";
import fastifySwaggerUi from "@fastify/swagger-ui";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyServerOptions } from "fastify";
import type { OpenAPIV3_1 } from "openapi-types";
import {
  jsonSchemaTransform,
  jsonSchemaTransformObject,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { API_VERSION, Health } from "@spamlog/api";
import { requireToken } from "./auth.js";
import { BlobStore, type BlobDirs } from "./blobs.js";
import type { Db } from "./db.js";
import { installErrorHandling } from "./errors.js";
import { blobRoutes } from "./routes/blobs.js";
import { callRoutes } from "./routes/calls.js";
import { entityRoutes } from "./routes/entities.js";
import { historyRoutes } from "./routes/history.js";
import { devRoutes } from "./routes/dev.js";
import { pairingClaimRoutes, pairingIssueRoutes } from "./routes/pairing.js";
import { registrationRoutes } from "./routes/registrations.js";
import { syncRoutes } from "./routes/sync.js";
import { documentSyncRows } from "./sync-spec.js";

declare module "fastify" {
  interface FastifyInstance {
    blobStore: BlobStore;
  }
}

export const OPENAPI_INFO = {
  title: "SpamLog API",
  version: API_VERSION,
  description: [
    "Records of unwanted calls, the companies behind them, and why each link is believed.",
    "",
    "Every request except `/health` and `/pairings/claim` needs `Authorization: Bearer <token>`.",
    "Errors are `application/problem+json`; branch on `type`.",
    "Records are created with client-chosen IDs, so retrying a create is safe.",
    "Changes need `If-Match` with the ETag from your last read.",
  ].join("\n"),
};

// The schema provider can't express response headers, so they are added here.
const HEADERS = {
  ETag: { description: "Revision of the returned record. Send it back as If-Match.", schema: { type: "string" } },
  Location: { description: "Path of the record.", schema: { type: "string" } },
  "Retry-After": { description: "Seconds to wait before polling again.", schema: { type: "integer" } },
  StatusLocation: { description: "Where to poll for progress.", schema: { type: "string" } },
} as const;
const HEADER_NAME: Record<keyof typeof HEADERS, string> = {
  ETag: "ETag",
  Location: "Location",
  "Retry-After": "Retry-After",
  StatusLocation: "Location",
};
const RESPONSE_HEADERS: Record<string, Record<string, (keyof typeof HEADERS)[]>> = {
  "get /calls/{id}": { 200: ["ETag"] },
  "post /calls": { 200: ["ETag", "Location"], 201: ["ETag", "Location"] },
  "patch /calls/{id}": { 200: ["ETag"] },
  "get /entities/{id}": { 200: ["ETag"] },
  "post /entities": { 200: ["ETag", "Location"], 201: ["ETag", "Location"] },
  "patch /entities/{id}": { 200: ["ETag"] },
  "post /dnc-registrations": { 200: ["Location"], 201: ["Location"] },
  "put /blobs/{sha256}": { 202: ["StatusLocation", "Retry-After"] },
};

// Responses whose body isn't JSON, which the schema provider can't express.
const BINARY_RESPONSES: Record<string, { status: string; description: string }> = {
  "get /blobs/{sha256}/content": { status: "200", description: "The file's bytes, with the content type from its record (or application/octet-stream)." },
};
const BINARY_REQUESTS: Record<string, string> = {
  "put /blobs/{sha256}": "The file's bytes, unchanged. Any content type.",
};

function collectRefs(node: unknown, into: Set<string>) {
  if (Array.isArray(node)) node.forEach((n) => collectRefs(n, into));
  else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (k === "$ref" && typeof v === "string") into.add(v.replace("#/components/schemas/", ""));
      else collectRefs(v, into);
    }
  }
}

/** Adds documented headers, binary bodies and sync row shapes; drops component schemas nothing refers to. */
function finishDocument(doc: OpenAPIV3_1.Document): OpenAPIV3_1.Document {
  for (const [key, byStatus] of Object.entries(RESPONSE_HEADERS)) {
    const [method, path] = key.split(" ") as [OpenAPIV3_1.HttpMethods, string];
    const op = doc.paths?.[path]?.[method];
    if (!op) throw new Error(`RESPONSE_HEADERS names a missing operation: ${key}`);
    for (const [status, names] of Object.entries(byStatus)) {
      const res = op.responses?.[status] as OpenAPIV3_1.ResponseObject | undefined;
      if (!res) throw new Error(`RESPONSE_HEADERS names a missing response: ${key} ${status}`);
      res.headers = Object.fromEntries(names.map((n) => [HEADER_NAME[n], HEADERS[n]]));
    }
  }
  const operation = (key: string) => {
    const [method, path] = key.split(" ") as [OpenAPIV3_1.HttpMethods, string];
    const op = doc.paths?.[path]?.[method];
    if (!op) throw new Error(`Binary entry names a missing operation: ${key}`);
    return op;
  };
  for (const [key, { status, description }] of Object.entries(BINARY_RESPONSES)) {
    const op = operation(key);
    op.responses = {
      [status]: {
        description,
        headers: { ETag: { description: "Quoted SHA-256 of the bytes.", schema: { type: "string" } } },
        content: { "*/*": { schema: { type: "string", format: "binary" } } },
      },
      ...op.responses,
    };
  }
  for (const [key, description] of Object.entries(BINARY_REQUESTS)) {
    operation(key).requestBody = {
      required: true,
      description,
      content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } },
    };
  }
  documentSyncRows(doc);
  const schemas = doc.components?.schemas ?? {};
  const used = new Set<string>();
  collectRefs(doc.paths, used);
  for (let grew = true; grew; ) {
    const before = used.size;
    for (const name of [...used]) collectRefs(schemas[name], used);
    grew = used.size > before;
  }
  for (const name of Object.keys(schemas)) if (!used.has(name)) delete schemas[name];
  return doc;
}

/**
 * `serverUrls`: addresses a phone can reach this server at, shown when pairing.
 * `blobs`: where uploaded files are kept (a temporary folder if omitted).
 * `blobStepDelayMs`: a pause before each processing step, to watch the states change.
 */
export async function buildApp(opts: {
  db: Db;
  logger?: FastifyServerOptions["logger"];
  serverUrls?: readonly string[];
  blobs?: BlobDirs;
  blobStepDelayMs?: number;
}) {
  const app = Fastify({ logger: opts.logger ?? false }).withTypeProvider<ZodTypeProvider>();
  const dirs: BlobDirs =
    opts.blobs ??
    (() => {
      const root = mkdtempSync(join(tmpdir(), "spamlog-blobs-"));
      return { root: join(root, "store"), backup: join(root, "backup") };
    })();
  const store = new BlobStore(opts.db, dirs, {
    stepDelayMs: opts.blobStepDelayMs,
    log: (msg, err) => app.log.error({ err }, msg),
  });
  app.decorate("blobStore", store);
  // Deletes and pushes can leave files no record names; uploads need processing.
  app.addHook("onResponse", async (req) => {
    if (req.method !== "GET" && req.method !== "HEAD") store.kick();
  });
  app.addHook("onClose", async () => store.idle());
  app.setValidatorCompiler(validatorCompiler);
  // Indented, with a trailing newline, so responses read well in a terminal.
  const pretty = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  app.setSerializerCompiler((route) => {
    const compact = serializerCompiler(route as Parameters<typeof serializerCompiler>[0]);
    return (data) => pretty(JSON.parse(compact(data)));
  });
  app.setReplySerializer(pretty);
  installErrorHandling(app);

  await app.register(fastifySwagger, {
    openapi: {
      openapi: "3.1.0",
      info: OPENAPI_INFO,
      tags: [
        { name: "calls", description: "Documented calls" },
        { name: "entities", description: "Companies and people that calls may be attributed to" },
        { name: "patterns", description: "Patterns computed from the current records" },
        { name: "registry", description: "Do Not Call registrations that calls are dated against" },
        { name: "files", description: "Uploading the bytes of recordings and other files, and checking on them" },
        { name: "sync", description: "Devices pushing their queued changes and pulling others' changes" },
        { name: "devices", description: "Pairing a new device" },
        { name: "dev", description: "Synthetic data for demonstrating the app" },
        { name: "system", description: "Service status" },
      ],
      components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } },
    },
    transform: jsonSchemaTransform,
    transformObject: (input) => finishDocument(jsonSchemaTransformObject(input) as OpenAPIV3_1.Document),
  });
  await app.register(fastifySwaggerUi, { routePrefix: "/docs" });

  app.get("/openapi.json", { schema: { hide: true } }, async () => app.swagger());

  app.get(
    "/health",
    { schema: { tags: ["system"], summary: "Liveness check", response: { 200: Health } } },
    async () => ({ status: "ok" as const, version: API_VERSION }),
  );

  await app.register(pairingClaimRoutes(opts.db));

  await app.register(async (authed) => {
    authed.addHook("onRequest", requireToken(opts.db));
    await authed.register(callRoutes(opts.db));
    await authed.register(historyRoutes(opts.db));
    await authed.register(entityRoutes(opts.db));
    await authed.register(blobRoutes(opts.db, store));
    await authed.register(registrationRoutes(opts.db));
    await authed.register(syncRoutes(opts.db));
    await authed.register(devRoutes(opts.db, dirs));
    await authed.register(pairingIssueRoutes(opts.db, opts.serverUrls ?? []));
  });

  await store.start();
  return app;
}
