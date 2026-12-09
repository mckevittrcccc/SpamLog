import type { FastifyInstance, FastifyReply } from "fastify";
import { hasZodFastifySchemaValidationErrors, isResponseSerializationError } from "fastify-type-provider-zod";
import { PROBLEMS, Problem, problemType, type ProblemKind } from "@spamlog/api";

type Extra = Pick<Problem, "issues" | "current">;

/** Thrown by handlers; the error handler turns it into a problem response. */
export class ApiError extends Error {
  constructor(
    readonly kind: ProblemKind,
    detail?: string,
    readonly extra: Extra = {},
  ) {
    super(detail ?? PROBLEMS[kind].title);
  }
}

export function problemBody(kind: ProblemKind, detail?: string, extra: Extra = {}): Problem {
  const p = PROBLEMS[kind];
  return { type: problemType(kind), title: p.title, status: p.status, ...(detail ? { detail } : {}), ...extra };
}

function sendProblem(reply: FastifyReply, kind: ProblemKind, detail?: string, extra?: Extra) {
  if (kind === "unauthenticated") reply.header("www-authenticate", 'Bearer realm="spamlog"');
  return reply.code(PROBLEMS[kind].status).type("application/problem+json").send(problemBody(kind, detail, extra));
}

/** OpenAPI response entries for the problem kinds a route can return. */
export function problemResponses(...kinds: ProblemKind[]) {
  return Object.fromEntries(
    kinds.map((k) => [
      PROBLEMS[k].status,
      { description: PROBLEMS[k].title, content: { "application/problem+json": { schema: Problem } } },
    ]),
  );
}

export function installErrorHandling(app: FastifyInstance) {
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ApiError) return sendProblem(reply, err.kind, err.message, err.extra);
    if (hasZodFastifySchemaValidationErrors(err)) {
      const where = err.validationContext ?? "request";
      const issues = err.validation.map((v) => ({
        path: v.instancePath === "/" ? where : `${where}${v.instancePath}`,
        message: v.message ?? "invalid",
      }));
      return sendProblem(reply, "invalid_request", undefined, { issues });
    }
    if (typeof err === "object" && err !== null && isResponseSerializationError(err as never)) {
      req.log.error({ err }, "response did not match its schema");
      return sendProblem(reply, "internal");
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status !== undefined && status >= 400 && status < 500) {
      // Unparseable JSON, unsupported content type, body too large.
      return sendProblem(reply, "invalid_request", (err as Error).message);
    }
    req.log.error({ err }, "unhandled error");
    return sendProblem(reply, "internal");
  });

  app.setNotFoundHandler((req, reply) => sendProblem(reply, "not_found", `No route for ${req.method} ${req.url}`));
}
