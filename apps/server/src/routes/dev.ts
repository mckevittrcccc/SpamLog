import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { MockDataCreate, MockDataResult } from "@spamlog/api";
import type { BlobDirs } from "../blobs.js";
import type { Db } from "../db.js";
import { problemResponses } from "../errors.js";
import { flushMock, insertMock, mockDataset } from "../mock.js";

export function devRoutes(db: Db, dirs: BlobDirs): FastifyPluginAsyncZod {
  return async (app) => {
    app.post(
      "/dev/mock-data",
      {
        schema: {
          tags: ["dev"],
          summary: "Add synthetic calls",
          description:
            "Generates calls, companies, notes, company links and files over the past week, like `pnpm seed`. Most files are uploaded and go through the same checks as real uploads. They're remembered as mock, so DELETE removes exactly these.",
          security: [{ bearer: [] }],
          body: MockDataCreate,
          response: { 201: MockDataResult, ...problemResponses("invalid_request", "unauthenticated") },
        },
      },
      async (req, reply) => {
        const result = await db.transaction((tx) => insertMock(tx, dirs, mockDataset(req.body.calls)));
        reply.code(201);
        return result;
      },
    );

    app.delete(
      "/dev/mock-data",
      {
        schema: {
          tags: ["dev"],
          summary: "Remove synthetic calls",
          description: "Deletes every call and company made by mock data or `pnpm seed`, with their history and files. Nothing else is touched.",
          security: [{ bearer: [] }],
          response: { 200: MockDataResult, ...problemResponses("unauthenticated") },
        },
      },
      async () => db.transaction((tx) => flushMock(tx)),
    );
  };
}
