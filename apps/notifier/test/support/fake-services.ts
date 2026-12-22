/**
 * Local stand-ins for the Telegram Bot API, the Resend API and webhook
 * receivers, so delivery is tested end to end without real credentials.
 * They behave like the real services where it matters: Telegram answers 401
 * {description: "Unauthorized"} for an unknown token, Resend answers 401 for
 * a wrong key and honours Idempotency-Key.
 */
import { createServer, type IncomingHttpHeaders } from "node:http";

export const VALID_BOT_TOKEN = "123456789:AAH4bX9kZ2c3d4e5f6g7h8i9j0kLmNoPqRs";
export const BAD_BOT_TOKEN = "987654321:ZZZZbX9kZ2c3d4e5f6g7h8i9j0kLmNoPqRs";
export const VALID_RESEND_KEY = "re_test_valid";

export interface ReceivedRequest {
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
  readonly at: number;
}

export interface FakeServices {
  readonly baseUrl: string;
  /** Telegram sendMessage calls, including rejected ones. */
  readonly telegram: ReceivedRequest[];
  /** Emails accepted by Resend (one per idempotency key). */
  readonly emails: ReceivedRequest[];
  /** Requests to /hook/... */
  readonly hooks: ReceivedRequest[];
  /** Status answered on /hook/... (default 204). */
  hookStatus: number;
  close(): Promise<void>;
}

export async function startFakeServices(): Promise<FakeServices> {
  const telegram: ReceivedRequest[] = [];
  const emails: ReceivedRequest[] = [];
  const hooks: ReceivedRequest[] = [];
  const idempotencyKeys = new Set<string>();

  const services: FakeServices = {
    baseUrl: "",
    telegram,
    emails,
    hooks,
    hookStatus: 204,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const path = request.url ?? "";
      const received = {
        path,
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8"),
        at: Date.now(),
      };
      const reply = (status: number, body: unknown) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(body === undefined ? "" : JSON.stringify(body));
      };

      const bot = /^\/bot([^/]+)\/sendMessage$/.exec(path);
      if (bot !== null) {
        telegram.push(received);
        if (bot[1] === VALID_BOT_TOKEN)
          reply(200, { ok: true, result: { message_id: telegram.length } });
        else reply(401, { ok: false, error_code: 401, description: "Unauthorized" });
        return;
      }
      if (path === "/emails") {
        if (request.headers.authorization !== `Bearer ${VALID_RESEND_KEY}`) {
          reply(401, { statusCode: 401, name: "validation_error", message: "API key is invalid" });
          return;
        }
        const key = String(request.headers["idempotency-key"] ?? "");
        if (!idempotencyKeys.has(key)) {
          idempotencyKeys.add(key);
          emails.push(received);
        }
        reply(200, { id: `email-${emails.length}` });
        return;
      }
      if (path.startsWith("/hook/")) {
        hooks.push(received);
        reply(services.hookStatus, undefined);
        return;
      }
      reply(404, { error: "not found" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("fake services bound no port");
  return Object.assign(services, { baseUrl: `http://127.0.0.1:${address.port}` });
}
