import { expectPending } from "./upstream.ts";
import { createGitHubAppTokenExchange } from "@github-app-token-broker/token-exchange";
import { describe, expect, it, vi } from "vitest";

import {
  fetchGitHubActionsTokenExchangeExternalTestDouble,
  testGitHubActionsTokenExchangeConfiguration,
  githubActionsTokenExchangeRequest,
} from "../support/github-actions-token-exchange.ts";
import { testInstallationId, testNow, testRepository } from "../support/constants.ts";

describe("GitHub App Token Exchange Node runtime", () => {
  it("awaits successful revocation before failing closed on a post-mint observation failure", async () => {
    const observerFailure = "private post-mint observer failure";
    const githubRequests: Request[] = [];
    const observedEvents: unknown[] = [];
    const revocation = Promise.withResolvers<Response>();
    const revocationStarted = Promise.withResolvers<void>();
    const tokenExchange = createGitHubAppTokenExchange(
      testGitHubActionsTokenExchangeConfiguration,
      {
        fetch: (input, init) => {
          const request = new Request(input, init);

          if (new URL(request.url).hostname === "api.github.com") githubRequests.push(request);
          if (request.method === "DELETE") {
            revocationStarted.resolve();
            return revocation.promise;
          }
          return fetchGitHubActionsTokenExchangeExternalTestDouble(request);
        },
        now: () => testNow,
      },
    );
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      const responsePromise = tokenExchange(await githubActionsTokenExchangeRequest(), {
        observe: async (observation) => {
          const event = observation.fields["event"];
          observedEvents.push(event);

          if (event === "installation_access_token_issuance_succeeded") {
            throw new Error(observerFailure);
          }
        },
      });

      try {
        await expectPending(responsePromise, revocationStarted.promise);
      } finally {
        revocation.resolve(new Response(null, { status: 204 }));
      }
      const response = await responsePromise;
      const responseBody = await response.json();

      expect(response.status).toBe(500);
      expect(responseBody).toEqual({ error: "server_error" });
      expect(observedEvents).toEqual([
        "installation_access_token_issuance_started",
        "installation_access_token_issuance_succeeded",
      ]);
      expect(
        githubRequests.map((request) => ({
          method: request.method,
          path: new URL(request.url).pathname,
        })),
      ).toEqual([
        { method: "GET", path: `/repos/${testRepository}/installation` },
        { method: "POST", path: `/app/installations/${testInstallationId}/access_tokens` },
        { method: "DELETE", path: "/installation/token" },
      ]);
      expect(githubRequests[2]?.headers.get("authorization")).toBe("Bearer ghs_test_token");
      expect(JSON.stringify(consoleError.mock.calls)).not.toContain(observerFailure);
      expect(JSON.stringify(consoleError.mock.calls)).not.toContain("ghs_test_token");
    } finally {
      consoleError.mockRestore();
    }
  });
});
