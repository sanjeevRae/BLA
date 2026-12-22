import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

// Controllable stand-ins for the DB, the session actor and the file
// service; the route handlers and apiErrorResponse run for real.
const mockState = vi.hoisted(() => ({
  dbOk: true,
  uploadCalls: 0,
  download: {
    bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
    fileName: "doc.pdf",
    mimeType: "application/pdf",
  },
}));

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    $queryRaw: async () => {
      if (!mockState.dbOk) throw new Error("connection refused (secret detail)");
      return [{ "?column?": 1 }];
    },
  },
}));

vi.mock("@/lib/auth/permissions", () => ({
  getActorContext: async () => ({ userId: "u1" }),
  requireAccessGranted: () => undefined,
}));

vi.mock("@/server/services/files", () => ({
  MAX_FILE_BYTES: 10 * 1024 * 1024,
  uploadFile: async () => {
    mockState.uploadCalls += 1;
    return { id: "f1" };
  },
  getFileDownloadStream: async () => ({
    stream: new ReadableStream({
      start(controller) {
        controller.enqueue(mockState.download.bytes);
        controller.close();
      },
    }),
    sizeBytes: mockState.download.bytes.length,
    fileName: mockState.download.fileName,
    mimeType: mockState.download.mimeType,
  }),
  uploadFileFromStream: async () => {
    mockState.uploadCalls += 1;
    return { id: "f1" };
  },
}));

import { NextRequest } from "next/server";

import { GET as health } from "@/app/api/health/route";
import { POST as upload } from "@/app/api/files/route";
import { GET as download } from "@/app/api/files/[id]/download/route";
import { AuthorizationError } from "@/lib/auth/actor";
import {
  ConflictError,
  DomainValidationError,
  NotFoundError,
  RateLimitError,
} from "@/lib/errors";
import { apiErrorResponse } from "@/server/api-errors";

afterEach(() => {
  vi.restoreAllMocks();
  mockState.dbOk = true;
  mockState.uploadCalls = 0;
});

describe("apiErrorResponse", () => {
  it("preserves the known domain-error mapping exactly", async () => {
    const cases: Array<[Error, number, string]> = [
      [new AuthorizationError("no"), 403, "FORBIDDEN"],
      [new NotFoundError("gone"), 404, "NOT_FOUND"],
      [new ConflictError("clash"), 409, "CONFLICT"],
      [new DomainValidationError("bad"), 400, "VALIDATION"],
      [new RateLimitError("slow down"), 429, "RATE_LIMITED"],
    ];
    for (const [error, status, code] of cases) {
      const response = apiErrorResponse(error);
      expect(response.status).toBe(status);
      await expect(response.json()).resolves.toEqual({
        error: { code, message: error.message },
      });
    }
  });

  it("unknown errors become a logged generic 500 envelope, never a rethrow or a leak", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = apiErrorResponse(new Error("db password is hunter2"));
    expect(response.status).toBe(500);
    const body = (await response.json()) as { error: { code: string; message: string } };
    expect(body).toEqual({ error: { code: "INTERNAL", message: "Internal server error" } });
    expect(JSON.stringify(body)).not.toContain("hunter2");
    expect(logged).toHaveBeenCalled();
  });
});

describe("GET /api/health", () => {
  it("200 {status:ok} when the database answers", async () => {
    const response = await health();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    await expect(response.json()).resolves.toEqual({ status: "ok" });
  });

  it("503 with no sensitive detail when the database is unreachable", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mockState.dbOk = false;
    const response = await health();
    expect(response.status).toBe(503);
    const body = await response.text();
    expect(JSON.parse(body)).toEqual({ status: "error" });
    expect(body).not.toContain("secret detail");
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("secret detail");
  });
});

describe("file upload/download guards", () => {
  it("rejects an oversize Content-Length with 413 before buffering the body", async () => {
    const request = new NextRequest("http://localhost/api/files", {
      method: "POST",
      headers: { "content-length": String(11 * 1024 * 1024) },
      body: "x",
    });
    const response = await upload(request);
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "PAYLOAD_TOO_LARGE" },
    });
    expect(mockState.uploadCalls).toBe(0);
  });

  it("serves PDFs as attachments and images inline", async () => {
    const request = new NextRequest("http://localhost/api/files/f1/download");
    const params = { params: Promise.resolve({ id: "f1" }) };

    mockState.download = {
      bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
      fileName: "doc.pdf",
      mimeType: "application/pdf",
    };
    const pdf = await download(request, params);
    expect(pdf.headers.get("content-disposition")).toBe(
      'attachment; filename="doc.pdf"',
    );

    mockState.download = {
      bytes: new Uint8Array([0xff, 0xd8, 0xff]),
      fileName: "proof.jpg",
      mimeType: "image/jpeg",
    };
    const image = await download(request, params);
    expect(image.headers.get("content-disposition")).toBe(
      'inline; filename="proof.jpg"',
    );
  });
});
