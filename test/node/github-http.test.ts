import {
  expectUnfinishedResponseClosed,
  expectLateFailureContained,
  lateFailures,
} from "./upstream.ts";

import {
  createGitHubAppInformation,
  GitHubAppUnavailableError,
  GitHubAppUpstreamError,
} from "@github-app-token-broker/github/app-information";
import { describe, expect, it } from "vitest";

import { testPrivateKeyPem } from "../support/rsa-test-key-pair.ts";
import { testNow } from "../support/constants.ts";
import { testGitHubAppResponse } from "../support/github-app-information.ts";

const configuration = { clientId: "Iv1.fixtureApp", privateKey: testPrivateKeyPem };

describe("GitHub HTTP Node runtime", () => {
  it("rejects malformed UTF-8 without replacing a GitHub App metadata field", async () => {
    const body = new TextEncoder().encode(
      JSON.stringify({ ...testGitHubAppResponse, description: "\u007f" }),
    );
    body[body.indexOf(0x7f)] = 0xff;
    const information = createGitHubAppInformation(configuration, {
      fetch: async () => new Response(body),
      now: () => testNow,
    });

    await expect(information.getApp()).rejects.toEqual(new GitHubAppUpstreamError());
  });

  it("closes a native Fetch response after classifying an unfinished upstream error body", async () => {
    await expectUnfinishedResponseClosed("https://api.github.com/app", async (fetch) => {
      const information = createGitHubAppInformation(configuration, { fetch, now: () => testNow });
      await expect(information.getApp()).rejects.toBeInstanceOf(GitHubAppUnavailableError);
    });
  });

  it.each(lateFailures)("contains a late %s after the GitHub deadline", async (failure) => {
    await expectLateFailureContained(
      failure,
      (fetch) => createGitHubAppInformation(configuration, { fetch, now: () => testNow }).getApp(),
      async (result) => {
        await expect(result).rejects.toEqual(new GitHubAppUnavailableError());
      },
    );
  });
});
