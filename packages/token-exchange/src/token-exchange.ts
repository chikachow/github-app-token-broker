import { remainingInstallationAccessTokenSeconds } from "@github-app-token-broker/github/app";
import { jsonResponse } from "@github-app-token-broker/http/problem-details";
import { readRequestBodyUpTo } from "@github-app-token-broker/http/request-body";
import { normalizeInstallationAccessTokenRequest } from "@github-app-token-broker/github/installation-access-token-request";
import type {
  InstallationAccessTokenExchange,
  InstallationAccessTokenExchangeFailureReason,
} from "./installation-access-token-exchange.ts";
import type { TokenExchangeRequestContext } from "./events.ts";
import {
  createTokenExchangeLifetime,
  type TokenExchangeLifetime,
  observeWithinTokenExchangeLifetime,
  TokenExchangeUnavailableError,
} from "./lifetime.ts";

/** @public */
export const maxTokenExchangeBodyBytes = 64 * 1024;
const tokenExchangeGrantType = "urn:ietf:params:oauth:grant-type:token-exchange";
const accessTokenType = "urn:ietf:params:oauth:token-type:access_token";
const legacyGithubInstallationAccessTokenType =
  "urn:chikachow:github-app-installation-access-token";
const oidcIdTokenType = "urn:ietf:params:oauth:token-type:id_token";
const unsupportedInvalidRequestParameters = [
  "actor_token",
  "actor_token_type",
  "authorization_details",
  "client_assertion",
  "client_assertion_type",
  "client_id",
  "client_secret",
];
const oauthFailureByReason = {
  internal_failure: { error: "server_error", status: 500 },
  invalid_token: { error: "invalid_request", status: 400 },
  oidc_internal_failure: { error: "server_error", status: 500 },
  oidc_provider_failure: { error: "temporarily_unavailable", status: 503 },
  requested_permissions_unsupported: { error: "invalid_scope", status: 400 },
  subject_token_unacceptable: { error: "invalid_request", status: 400 },
  target_unsupported: { error: "invalid_target", status: 400 },
  upstream_failure: { error: "server_error", status: 502 },
  upstream_unavailable: { error: "temporarily_unavailable", status: 503 },
} as const satisfies Readonly<
  Record<InstallationAccessTokenExchangeFailureReason, { error: string; status: number }>
>;

/** @public */
export function tokenExchangeInvalidRequestResponse(status: 400 | 413): Response {
  return oauthErrorResponse(status, "invalid_request");
}

interface TokenExchangeEndpointRuntime {
  readonly installationAccessTokenExchange: InstallationAccessTokenExchange;
  now(): Date;
}

export function createTokenExchangeEndpoint(
  runtime: TokenExchangeEndpointRuntime,
): (request: Request, context: TokenExchangeRequestContext) => Promise<Response> {
  return async (request, context) => {
    const lifetime = createTokenExchangeLifetime(request.signal, context.hostDeadline);
    try {
      return await handleTokenExchangeRequestCore(
        new Request(request, { signal: lifetime.signal }),
        runtime,
        lifetime,
        {
          ...context,
          observe: observeWithinTokenExchangeLifetime(context.observe, lifetime),
        },
      );
    } catch (error) {
      return unexpectedTokenExchangeFailureResponse(error);
    } finally {
      lifetime.dispose();
    }
  };
}

/** @public */
export function unexpectedTokenExchangeFailureResponse(error: unknown): Response {
  if (error instanceof TokenExchangeUnavailableError) {
    return tokenExchangeUnavailableResponse();
  }
  try {
    console.error({
      error: { name: error instanceof Error ? "Error" : typeof error },
      event: "token_exchange_request_failed",
    });
  } catch {
    // Logging must not prevent the Token Endpoint from returning a sanitized response.
  }

  return oauthErrorResponse(500, "server_error");
}

/** @public */
export function tokenExchangeUnavailableResponse(): Response {
  return oauthErrorResponse(503, "temporarily_unavailable");
}

async function handleTokenExchangeRequestCore(
  request: Request,
  runtime: TokenExchangeEndpointRuntime,
  lifetime: TokenExchangeLifetime,
  context: TokenExchangeRequestContext,
): Promise<Response> {
  if (request.method !== "POST") {
    return tokenExchangeInvalidRequestResponse(400);
  }

  if (request.headers.has("authorization")) {
    return oauthErrorResponse(401, "invalid_client", {
      "www-authenticate": wwwAuthenticateChallenge(request.headers.get("authorization")),
    });
  }

  if (!isFormUrlEncodedContentType(request.headers.get("content-type"))) {
    return oauthErrorResponse(400, "invalid_request");
  }

  const body = await readRequestBodyUpTo(request, maxTokenExchangeBodyBytes);

  if (!body.ok) {
    return tokenExchangeInvalidRequestResponse(body.status);
  }

  const form = new URLSearchParams(new TextDecoder().decode(body.bytes));
  const grantType = singleFormValue(form, "grant_type");
  const requestedTokenType = singleFormValue(form, "requested_token_type");
  const subjectToken = singleFormValue(form, "subject_token");
  const subjectTokenType = singleFormValue(form, "subject_token_type");

  if (grantType === null) {
    return oauthErrorResponse(400, "invalid_request");
  }

  if (grantType !== tokenExchangeGrantType) {
    return oauthErrorResponse(400, "unsupported_grant_type");
  }

  if (subjectToken === null || subjectTokenType !== oidcIdTokenType) {
    return oauthErrorResponse(400, "invalid_request");
  }

  if (
    requestedTokenType !== accessTokenType &&
    requestedTokenType !== legacyGithubInstallationAccessTokenType
  ) {
    return oauthErrorResponse(400, "invalid_request");
  }

  const tokenRequest = parseInstallationAccessTokenRequest(form);

  if (!tokenRequest.ok) {
    return oauthErrorResponse(400, tokenRequest.error);
  }

  const result = await runtime.installationAccessTokenExchange(
    {
      request,
      subjectToken,
      lifetime,
      tokenRequest: tokenRequest.tokenRequest,
    },
    context,
  );

  if (!result.ok) {
    const failure = oauthFailureByReason[result.reason];

    return oauthErrorResponse(failure.status, failure.error);
  }

  let stage: "lifetime" | "expiry" | "response" = "lifetime";
  try {
    lifetime.assertActive();
    stage = "expiry";
    const expiresInSeconds = remainingInstallationAccessTokenSeconds(
      result.expiresAt,
      runtime.now(),
    );
    if (!(expiresInSeconds >= 1)) {
      throw new InvalidIssuedTokenExpiryError();
    }
    stage = "response";
    const response = oauthTokenResponse({
      access_token: result.token,
      expires_in: expiresInSeconds,
      issued_token_type: requestedTokenType,
      scope: tokenRequest.tokenRequest.scope,
      token_type: "Bearer",
    });
    // The candidate stays private until the final synchronous checks succeed.
    stage = "expiry";
    if (!(remainingInstallationAccessTokenSeconds(result.expiresAt, runtime.now()) >= 1)) {
      throw new InvalidIssuedTokenExpiryError();
    }
    stage = "lifetime";
    lifetime.assertActive();
    return response;
  } catch (error) {
    await result.discard(stage);
    if (error instanceof InvalidIssuedTokenExpiryError)
      return oauthErrorResponse(502, "server_error");
    throw error;
  }
}

class InvalidIssuedTokenExpiryError extends Error {}

function isFormUrlEncodedContentType(contentType: string | null): boolean {
  if (contentType === null) {
    return false;
  }

  return contentType.split(";", 1)[0]?.trim().toLowerCase() === "application/x-www-form-urlencoded";
}

function singleFormValue(form: URLSearchParams, key: string): string | null {
  const values = nonEmptyFormValues(form, key);

  if (values.length !== 1) {
    return null;
  }

  return values[0] ?? null;
}

function hasNonEmptyFormValue(form: URLSearchParams, key: string): boolean {
  return nonEmptyFormValues(form, key).length > 0;
}

function nonEmptyFormValues(form: URLSearchParams, key: string): string[] {
  return form.getAll(key).filter((value) => value.length > 0);
}

function wwwAuthenticateChallenge(authorization: string | null): string {
  const scheme = authorization?.split(/\s+/u, 1)[0];

  if (scheme !== undefined && /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/u.test(scheme)) {
    return `${scheme} realm="github-app-token-broker"`;
  }

  return 'Basic realm="github-app-token-broker"';
}

function parseInstallationAccessTokenRequest(
  form: URLSearchParams,
): ReturnType<typeof normalizeInstallationAccessTokenRequest> {
  if (
    unsupportedInvalidRequestParameters.some((parameter) => hasNonEmptyFormValue(form, parameter))
  ) {
    return { error: "invalid_request", ok: false };
  }

  if (hasNonEmptyFormValue(form, "audience")) {
    return { error: "invalid_target", ok: false };
  }

  const scopes = nonEmptyFormValues(form, "scope");
  if (scopes.length > 1) {
    return { error: "invalid_request", ok: false };
  }

  // A blank scope fails here. An omitted scope is validated after the resource.
  const scope = scopes[0] ?? null;
  if (scope?.trim() === "") {
    return { error: "invalid_scope", ok: false };
  }

  const resource = singleFormValue(form, "resource");
  if (resource === null) {
    return { error: "invalid_target", ok: false };
  }

  return normalizeInstallationAccessTokenRequest({ resource, scope });
}

function oauthTokenResponse(body: Record<string, number | string>): Response {
  return jsonResponse(body, {
    headers: {
      "cache-control": "no-store",
      pragma: "no-cache",
    },
    status: 200,
  });
}

function oauthErrorResponse(status: number, error: string, headers?: HeadersInit): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("cache-control", "no-store");
  responseHeaders.set("pragma", "no-cache");

  return jsonResponse(
    { error },
    {
      headers: responseHeaders,
      status,
    },
  );
}
