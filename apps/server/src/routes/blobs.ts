import { createReadStream } from "node:fs";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { BlobStatus, Sha256Params } from "@spamlog/api";
import { blobStatus, inProgress, MAX_UPLOAD_BYTES, type BlobStore } from "../blobs.js";
import type { Db } from "../db.js";
import { ApiError, problemResponses } from "../errors.js";

// The bytes of files, addressed by their SHA-256. Uploading only stores the
// bytes; checking and copying them happens afterwards, so the upload answers
// 202 and the client polls the Location it was given.

const RETRY_AFTER_SECONDS = 1;

export function blobRoutes(db: Db, store: BlobStore): FastifyPluginAsyncZod {
  return async (app) => {
    // Any content type: the body is read as raw bytes by the handler.
    app.removeAllContentTypeParsers();
    app.addContentTypeParser("*", (_req, _payload, done) => done(null));

    app.put(
      "/blobs/:sha256",
      {
        schema: {
          tags: ["files"],
          summary: "Upload a file's bytes",
          description: [
            "The body is the file, as is. A file record with this hash must exist first (`POST /calls/{id}/evidence`).",
            "",
            "The server stores the bytes and answers **202** at once; checking the hash, storing the copy and backing it up happen afterwards.",
            "Poll the `Location` (`GET /blobs/{sha256}`) until `state` is `backed_up` or `failed`.",
            "",
            "Uploading bytes the server already has (and hasn't failed) answers **200** without reading the body. After `failed`, upload again.",
          ].join("\n"),
          security: [{ bearer: [] }],
          params: Sha256Params,
          response: {
            200: BlobStatus.describe("The server already has these bytes."),
            202: BlobStatus.describe("Stored; being checked and backed up."),
            ...problemResponses("invalid_request", "unauthenticated", "invalid_state", "payload_too_large"),
          },
        },
      },
      async (req, reply) => {
        const sha = req.params.sha256;
        const length = Number(req.headers["content-length"] ?? NaN);
        if (length > MAX_UPLOAD_BYTES) throw new ApiError("payload_too_large", `Files over ${MAX_UPLOAD_BYTES} bytes aren't accepted.`);
        const named = await db.query("SELECT 1 FROM evidence WHERE sha256 = $1 LIMIT 1", [sha]);
        if (named.rows.length === 0) {
          throw new ApiError("invalid_state", "No file record has this hash. Create one with POST /calls/{id}/evidence first.");
        }
        const existing = await blobStatus(db, sha);
        if (existing && existing.state !== "failed") return existing;

        const device = (await db.query<{ name: string }>("SELECT name FROM devices WHERE id = $1", [req.deviceId])).rows[0];
        const fresh = await store.receive(sha, req.raw, device?.name ?? "api");
        const status = (await blobStatus(db, sha))!;
        if (!fresh) return status;
        store.kick();
        reply.code(202).header("location", `/blobs/${sha}`).header("retry-after", String(RETRY_AFTER_SECONDS));
        return status;
      },
    );

    app.get(
      "/blobs/:sha256",
      {
        schema: {
          tags: ["files"],
          summary: "Status of an uploaded file",
          description: "How far the server has got with the bytes, and their custody history. While work remains, a `Retry-After` header says how many seconds to wait before asking again.",
          security: [{ bearer: [] }],
          params: Sha256Params,
          response: { 200: BlobStatus, ...problemResponses("invalid_request", "unauthenticated", "not_found") },
        },
      },
      async (req, reply) => {
        const status = await blobStatus(db, req.params.sha256);
        if (!status) throw new ApiError("not_found", "The server doesn't have these bytes.");
        if (inProgress(status.state)) reply.header("retry-after", String(RETRY_AFTER_SECONDS));
        return status;
      },
    );

    app.get(
      "/blobs/:sha256/content",
      {
        schema: {
          tags: ["files"],
          summary: "Download a file",
          description: "The stored bytes. Available once `state` is `preserved` or `backed_up`. The ETag is the hash, so the bytes never change.",
          security: [{ bearer: [] }],
          params: Sha256Params,
          response: problemResponses("invalid_request", "unauthenticated", "not_found", "invalid_state"),
        },
      },
      async (req, reply) => {
        const sha = req.params.sha256;
        const status = await blobStatus(db, sha);
        if (!status) throw new ApiError("not_found", "The server doesn't have these bytes.");
        if (status.state !== "preserved" && status.state !== "backed_up") {
          throw new ApiError("invalid_state", `Not stored yet (state is ${status.state}). Poll GET /blobs/${sha}.`);
        }
        const meta = (
          await db.query<{ mime_type: string | null; original_filename: string | null }>(
            "SELECT mime_type, original_filename FROM evidence WHERE sha256 = $1 ORDER BY imported_at LIMIT 1",
            [sha],
          )
        ).rows[0];
        const name = (meta?.original_filename ?? sha).replace(/["\\\r\n]/g, "_");
        return reply
          .header("content-type", meta?.mime_type ?? "application/octet-stream")
          .header("content-length", String(status.size_bytes))
          .header("etag", `"${sha}"`)
          .header("cache-control", "private, max-age=31536000, immutable")
          .header("content-disposition", `attachment; filename="${name}"`)
          .send(createReadStream(store.primaryPath(sha)) as never);
      },
    );
  };
}
