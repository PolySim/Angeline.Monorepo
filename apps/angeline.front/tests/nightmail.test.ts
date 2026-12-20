// @vitest-environment node

import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { randomUUID } = vi.hoisted(() => ({
  randomUUID: vi.fn<Crypto["randomUUID"]>(),
}));

vi.mock("node:crypto", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:crypto")>()),
  randomUUID,
}));

// Fail closed if this suite is run against the legacy action.
vi.mock("@getbrevo/brevo", () => {
  throw new Error("The NightMail suite must not load the legacy mail transport");
});

const fetchMock = vi.fn<typeof fetch>();
const apiKey = "unit-test-key";
const from = "sender@example.test";
const firstUuid = "01234567-89ab-4cde-8f01-234567890abc";
const secondUuid = "fedcba98-7654-4321-8765-43210fedcba9";
const endpoint = "https://nightmail.dev/v1/emails/send";
const originalRecipientDigest =
  "17f863378547f4c735217846080aa71964c176891fe2e2a13a7ae0e7c97275d6";
const contact = {
  name: "Camille Exemple",
  email: "camille@example.test",
  message: "Bonjour, ceci est un message fictif.",
};

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("NIGHTMAIL_API_KEY", apiKey);
  vi.stubEnv("NIGHTMAIL_FROM", from);
  vi.stubGlobal("fetch", fetchMock.mockReset());
  randomUUID.mockReset().mockReturnValue(firstUuid);
  vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(randomUUID);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function isOriginalRecipient(to: unknown) {
  // Fingerprint the reservation revision's single Brevo recipient, without
  // embedding the mailbox or exposing unexpected recipients in assertion output.
  const address = Array.isArray(to) && to.length === 1 ? to[0] : to;
  return (
    typeof address === "string" &&
    createHash("sha256").update(address.toLowerCase()).digest("hex") ===
      originalRecipientDigest
  );
}

describe("sendMail via NightMail", () => {
  it("returns success for 202 and preserves the original recipient across submissions", async () => {
    const { sendMail } = await import("@/action/mail.action");
    randomUUID.mockReturnValueOnce(firstUuid).mockReturnValueOnce(secondUuid);
    const submissions = [
      [contact, firstUuid],
      [{ ...contact, email: "another@example.test" }, secondUuid],
    ] as const;
    for (const [index, [form, uuid]] of submissions.entries()) {
      fetchMock.mockResolvedValueOnce(
        Response.json({ id: `test-${index}` }, { status: 202 }),
      );

      await expect(sendMail(form)).resolves.toEqual({ success: true });

      expect(fetchMock.mock.calls.length).toBe(index + 1);
      const [url, init] = fetchMock.mock.calls[index];
      expect(url).toBe(endpoint);
      expect(init?.method).toBe("POST");
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization") === `Bearer ${apiKey}`).toBe(true);
      expect(headers.get("idempotency-key")).toBe(uuid);
      expect(typeof init?.body).toBe("string");
      const body = JSON.parse(init!.body as string);
      expect(Object.keys(body).sort()).toEqual(["from", "subject", "text", "to"]);
      expect(body.from === from).toBe(true);
      expect(isOriginalRecipient(body.to)).toBe(true);
      expect(typeof body.subject === "string" && body.subject.trim().length > 0).toBe(
        true,
      );
      expect(typeof body.text).toBe("string");
      for (const value of Object.values(form)) {
        expect(body.text.includes(value)).toBe(true);
      }
    }
  });

  it("returns failure when NightMail rejects the request with 422", async () => {
    const { sendMail } = await import("@/action/mail.action");
    fetchMock.mockResolvedValueOnce(
      Response.json({ error: "invalid request" }, { status: 422 }),
    );

    await expect(sendMail(contact)).resolves.toEqual({ success: false });
    expect(fetchMock.mock.calls.length).toBe(1);
  });

  it("aborts a stalled request and returns failure on timeout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // Node's native AbortSignal.timeout does not use Vitest's fake timers.
    vi.spyOn(AbortSignal, "timeout").mockImplementation((delay) => {
      const controller = new AbortController();
      setTimeout(
        () => controller.abort(new DOMException("Timed out", "TimeoutError")),
        delay,
      );
      return controller.signal;
    });
    const { sendMail } = await import("@/action/mail.action");
    let signal: AbortSignal | null | undefined;
    fetchMock.mockImplementation((_url, init) => {
      const requestSignal = init?.signal;
      signal = requestSignal;
      return new Promise<Response>((_resolve, reject) => {
        if (requestSignal?.aborted) reject(requestSignal.reason);
        else {
          requestSignal?.addEventListener("abort", () => reject(requestSignal.reason), {
            once: true,
          });
        }
      });
    });

    const result = sendMail(contact);
    await vi.runAllTimersAsync();

    expect(fetchMock.mock.calls.length).toBe(1);
    expect(signal?.aborted).toBe(true);
    await expect(result).resolves.toEqual({ success: false });
  });

  it("returns failure without fetching when the API key is absent", async () => {
    vi.stubEnv("NIGHTMAIL_API_KEY", undefined);
    const { sendMail } = await import("@/action/mail.action");

    await expect(sendMail(contact)).resolves.toEqual({ success: false });
    expect(fetchMock.mock.calls.length).toBe(0);
  });

  it.each([
    ["blank name", { name: "   " }],
    ["invalid email", { email: "not-an-email" }],
    ["blank message", { message: "   " }],
  ])("returns failure without fetching for %s", async (_label, invalidField) => {
    const { sendMail } = await import("@/action/mail.action");

    await expect(sendMail({ ...contact, ...invalidField })).resolves.toEqual({ success: false });
    expect(fetchMock.mock.calls.length).toBe(0);
  });
});
