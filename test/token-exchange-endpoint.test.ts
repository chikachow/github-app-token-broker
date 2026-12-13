import {
  tokenExchangeRequestBody,
  tokenExchangeRequestContext as requestContext,
} from "./support/token-exchange-request.ts";
import {
  createGitHubAppTokenExchange,
  type TokenExchangeObservation,
  type TokenExchangeRequestContext,
} from "@github-app-token-broker/token-exchange";
import { describe, expect, it, vi } from "vitest";

import { testNow } from "./support/constants.ts";
import {
  fetchGitHubActionsTokenExchangeExternalTestDouble,
  testGitHubActionsTokenExchangeConfiguration,
  githubActionsTokenExchangeRequest,
  githubActionsTokenExchangeRequestBody,
} from "./support/github-actions-token-exchange.ts";

describe("Token Exchange Endpoint public handler", () => {
  it.each([
    ["wrong method", "PUT", "application/x-www-form-urlencoded"],
    ["wrong media type", "POST", "text/plain"],
    ["absent media type", "POST", null],
  ] as const)("rejects %s before authentication", async (_, method, contentType) => {
    const request = new Request(formRequest(tokenForm()), { method });
    if (contentType === null) request.headers.delete("content-type");
    else request.headers.set("content-type", contentType);
    await expectRejectedBeforeAuthentication(request, "invalid_request");
  });

  it.each([
    ["Basic dW5zdXBwb3J0ZWQ=", 'Basic realm="github-app-token-broker"'],
    ["Bearer subject-token", 'Bearer realm="github-app-token-broker"'],
    ["1custom credentials", '1custom realm="github-app-token-broker"'],
    ["!#$%&'*+-.^_`|~ credentials", '!#$%&\'*+-.^_`|~ realm="github-app-token-broker"'],
    ["invalid/scheme credentials", 'Basic realm="github-app-token-broker"'],
    ['invalid"scheme credentials', 'Basic realm="github-app-token-broker"'],
    ["invalid,scheme credentials", 'Basic realm="github-app-token-broker"'],
    ["", 'Basic realm="github-app-token-broker"'],
  ])("rejects client authentication %s with challenge %s", async (authorization, challenge) => {
    const request = formRequest(tokenForm());
    request.headers.set("authorization", authorization);
    const response = await expectRejectedBeforeAuthentication(request, "invalid_client", 401);
    expect(response.headers.get("www-authenticate")).toBe(challenge);
  });

  it.each([
    "urn:chikachow:github-app-installation-access-token",
    "urn:ietf:params:oauth:token-type:access_token",
  ])("echoes %s and canonicalizes the response scope", async (requestedTokenType) => {
    const response = await exchangeValidRequest(
      await githubActionsTokenExchangeRequest({
        formOverrides: {
          requested_token_type: requestedTokenType,
          scope: "pull_requests:write contents:write",
        },
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      issued_token_type: requestedTokenType,
      scope: "contents:write pull_requests:write",
    });
  });

  it.each([
    ["missing grant type", { grant_type: null }, "invalid_request"],
    ["unsupported grant type", { grant_type: "urn:example:unsupported" }, "unsupported_grant_type"],
    ["missing subject token", { subject_token: null }, "invalid_request"],
    ["empty subject token", { subject_token: "" }, "invalid_request"],
    [
      "generic JWT subject-token type",
      { subject_token_type: "urn:ietf:params:oauth:token-type:jwt" },
      "invalid_request",
    ],
    ["missing requested token type", { requested_token_type: null }, "invalid_request"],
    [
      "unsupported requested token type",
      { requested_token_type: "urn:example:unknown" },
      "invalid_request",
    ],
    ["non-empty audience", { audience: "https://broker.example" }, "invalid_target"],
    ["missing scope", { scope: null }, "invalid_scope"],
    ["empty scope", { scope: "" }, "invalid_scope"],
    ["blank scope", { scope: " " }, "invalid_scope"],
    ["missing resource", { resource: null }, "invalid_target"],
    ["blank resource", { resource: " " }, "invalid_target"],
    ["missing scope and resource", { scope: null, resource: null }, "invalid_target"],
    ["blank scope and missing resource", { scope: " ", resource: null }, "invalid_scope"],
    ["padded scope", { scope: " contents:write" }, "invalid_scope"],
    [
      "malformed resource",
      { resource: "https://github.com/fixture-owner/fixture-source-repository" },
      "invalid_target",
    ],
  ] as const)("rejects %s through the public handler", async (_scenario, overrides, error) => {
    await expectRejectedBeforeAuthentication(formRequest(tokenForm(overrides)), error);
  });

  it.each([
    "actor_token",
    "actor_token_type",
    "authorization_details",
    "client_assertion",
    "client_assertion_type",
    "client_id",
    "client_secret",
  ] as const)("rejects a non-empty unsupported %s", async (field) => {
    await expectRejectedBeforeAuthentication(
      formRequest(tokenForm({ [field]: "unsupported" })),
      "invalid_request",
    );
  });

  it.each([
    ["client_id", "invalid_request"],
    ["audience", "invalid_target"],
  ])("rejects a non-empty %s surrounded by empty occurrences", async (field, error) => {
    const form = tokenForm();
    for (const value of ["", "unsupported", ""]) form.append(field, value);
    await expectRejectedBeforeAuthentication(formRequest(form), error);
  });

  it.each([
    ["grant_type", "invalid_request"],
    ["requested_token_type", "invalid_request"],
    ["subject_token", "invalid_request"],
    ["subject_token_type", "invalid_request"],
    ["resource", "invalid_target"],
    ["scope", "invalid_request"],
  ])("rejects duplicate non-empty %s values before authentication", async (field, error) => {
    const form = tokenForm();
    form.append(field, form.get(field)!);
    await expectRejectedBeforeAuthentication(formRequest(form), error);
  });

  it.each(["before", "after"] as const)(
    "issues the requested token with empty form values %s non-empty values",
    async (position) => {
      const observations: TokenExchangeObservation[] = [];
      const validBody = new URLSearchParams(await githubActionsTokenExchangeRequestBody());
      const emptyEntries: [string, string][] = [
        "grant_type",
        "requested_token_type",
        "subject_token",
        "subject_token_type",
        "resource",
        "scope",
        "audience",
        "actor_token",
        "actor_token_type",
        "authorization_details",
        "client_assertion",
        "client_assertion_type",
        "client_id",
        "client_secret",
      ].map((field) => [field, ""]);
      const form = new URLSearchParams(
        position === "before" ? [...emptyEntries, ...validBody] : [...validBody, ...emptyEntries],
      );
      const response = await exchangeValidRequest(formRequest(form), {
        observe: async (observation) => {
          observations.push(observation);
        },
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        access_token: "ghs_test_token",
        issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
        scope: "contents:write pull_requests:write",
        token_type: "Bearer",
      });
      expect(observations.map(({ fields }) => fields["event"])).toEqual([
        "installation_access_token_issuance_started",
        "installation_access_token_issuance_succeeded",
      ]);
    },
  );

  it("accepts a form at 64 KiB and rejects one byte more before authentication", async () => {
    const prefix = (await githubActionsTokenExchangeRequestBody()) + "&extension=";
    const body = prefix.padEnd(64 * 1024, "x");
    const response = await exchangeValidRequest(formRequest(body));
    expect(response.status).toBe(200);
    await expectRejectedBeforeAuthentication(formRequest(body + "x"), "invalid_request", 413);
  });
});

function exchangeValidRequest(
  request: Request,
  context: TokenExchangeRequestContext = requestContext(),
) {
  const exchange = createGitHubAppTokenExchange(testGitHubActionsTokenExchangeConfiguration, {
    fetch: fetchGitHubActionsTokenExchangeExternalTestDouble,
    now: () => testNow,
  });
  return exchange(request, context);
}

async function expectRejectedBeforeAuthentication(request: Request, error: string, status = 400) {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const observe = vi.fn(async () => undefined);
  const exchange = createGitHubAppTokenExchange(testGitHubActionsTokenExchangeConfiguration, {
    fetch,
    now: () => testNow,
  });
  const response = await exchange(request, { observe });
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("pragma")).toBe("no-cache");
  await expect(response.json()).resolves.toEqual({ error });
  expect(observe).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  return response;
}

// Structurally valid form with a token that would trigger an authentication observation.
function tokenForm(overrides: Record<string, string | null> = {}): URLSearchParams {
  return new URLSearchParams(
    tokenExchangeRequestBody(
      {
        subjectToken: "not-a-jwt",
        resource: "https://api.github.com/repos/fixture-owner/fixture-source-repository",
        scope: "contents:write pull_requests:write",
      },
      overrides,
    ),
  );
}

function formRequest(body: URLSearchParams | string): Request {
  return new Request("https://broker.example/github/apps/fixture-app/token", {
    body,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
}
