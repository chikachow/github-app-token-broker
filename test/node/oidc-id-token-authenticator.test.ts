import {
  expectUnfinishedResponseClosed,
  expectLateFailureContained,
  lateFailures,
} from "./upstream.ts";

import { createOidcIdTokenAuthenticator } from "@github-app-token-broker/oidc/id-token-authenticator";
import { describe, expect, it, vi } from "vitest";

import {
  authenticationTestNow,
  expectedFailure,
  issuer,
  providerFetch,
  registration,
  signedIdToken,
  subjectTokenAudience,
} from "../support/oidc-id-token-authenticator-fixture.ts";

describe("OIDC HTTP Node runtime", () => {
  it("closes a native Fetch response after rejecting an unfinished provider error body", async () => {
    const url = `${issuer}/.well-known/openid-configuration`;
    await expectUnfinishedResponseClosed(url, async (fetch) => {
      await expect(
        testAuthenticator(fetch).authenticateIdToken(await signedIdToken()),
      ).resolves.toEqual(
        expectedFailure("provider_unavailable", "ERR_OIDC_PROVIDER_CONFIGURATION_HTTP_STATUS", 503),
      );
    });
  });

  it.each(["Provider Configuration", "JWK Set"] as const)(
    "cancels unused %s bodies without awaiting cleanup or changing rejection",
    async (documentKind) => {
      for (const responseInit of [
        { status: 503 },
        { status: 200, headers: { "content-type": "text/plain" } },
        {
          status: 200,
          headers: { "content-type": "application/json", "content-length": "262145" },
        },
      ]) {
        const cancel = vi.fn(() => new Promise<void>(() => undefined));
        const response = () =>
          new Response(new ReadableStream<Uint8Array>({ cancel }), responseInit);
        const authenticator = testAuthenticator(
          providerFetch(
            documentKind === "Provider Configuration"
              ? { providerConfigurationResponse: response }
              : { jwksResponse: response },
          ),
        );
        const result = await authenticator.authenticateIdToken(await signedIdToken());

        expect(result).toMatchObject({
          failure: {
            kind:
              documentKind === "Provider Configuration" && responseInit.status === 200
                ? "subject_token_rejected"
                : "provider_unavailable",
          },
          ok: false,
        });
        expect(cancel).toHaveBeenCalledOnce();
      }
    },
  );

  it.each(lateFailures)("contains a late %s after the provider deadline", async (failure) => {
    const token = await signedIdToken();
    await expectLateFailureContained(
      failure,
      (fetch) => testAuthenticator(fetch).authenticateIdToken(token),
      async (result) => {
        await expect(result).resolves.toEqual(
          expectedFailure("provider_unavailable", "ERR_OIDC_PROVIDER_CONFIGURATION_TIMEOUT"),
        );
      },
    );
  });

  it("cancels a response received immediately before the provider deadline", async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const upstream = Promise.withResolvers<Response>();
    const requestStarted = Promise.withResolvers<void>();
    const cancel = vi.fn();
    const authenticator = testAuthenticator(() => {
      requestStarted.resolve();

      return upstream.promise;
    });

    try {
      const result = authenticator.authenticateIdToken(await signedIdToken());
      await requestStarted.promise;
      upstream.resolve(new Response(new ReadableStream<Uint8Array>({ cancel })));
      queueMicrotask(() => {
        deadline.abort(new DOMException("private deadline failure", "TimeoutError"));
      });

      await expect(result).resolves.toEqual(
        expectedFailure("provider_unavailable", "ERR_OIDC_PROVIDER_CONFIGURATION_TIMEOUT"),
      );
      expect(cancel).toHaveBeenCalledOnce();
    } finally {
      timeout.mockRestore();
    }
  });
});

function testAuthenticator(fetchOidcRemoteDocumentResponse: typeof fetch) {
  return createOidcIdTokenAuthenticator(
    { providerRegistrations: [registration], subjectTokenAudience },
    { fetch: fetchOidcRemoteDocumentResponse, now: () => authenticationTestNow },
  );
}
