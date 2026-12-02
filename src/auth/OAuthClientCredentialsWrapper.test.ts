import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ApiClientClass } from "purecloud-platform-client-v2";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { ConfigRetriever } from "../createConfigRetriever.js";
import { OAuthClientCredentialsWrapper } from "./OAuthClientCredentialsWrapper.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const MARGIN_MS = 5 * 60 * 1000;

const unauthenticated = { response: { status: 401 } };

interface RequestOptions {
  url: string;
  method: string;
  headers: Record<string, string>;
}

const okResult: CallToolResult = { content: [{ type: "text", text: "ok" }] };

describe("OAuthClientCredentialsWrapper", () => {
  let clock: number;
  let tokenLifetimeMs: number;
  let apiClient: {
    setEnvironment: ReturnType<typeof vi.fn>;
    loginClientCredentialsGrant: ReturnType<typeof vi.fn>;
    getHttpClient: () => typeof httpClient;
  };
  let httpClient: { request: (options: RequestOptions) => Promise<unknown> };
  // The wrapper replaces httpClient.request, so tests configure responses
  // here and send through httpClient.request.
  let sendRequest: ReturnType<
    typeof vi.fn<(options: RequestOptions) => Promise<unknown>>
  >;
  // The token the SDK currently holds.
  let sdkAccessToken: string | undefined;
  let logins: number;
  // Each request's Authorization header at the time it was sent.
  let sentAuthorizations: string[];

  // Mirrors the SDK's callApi.
  const apiRequest = () =>
    httpClient.request({
      url: "https://api.mypurecloud.com/api/v2/routing/queues",
      method: "GET",
      headers: { Authorization: `Bearer ${sdkAccessToken}` },
    });

  const configRetriever: ConfigRetriever = {
    getGenesysCloudConfig: () => ({
      success: true,
      value: {
        region: "mypurecloud.com",
        oAuthClientId: "id",
        oAuthClientSecret: "secret",
      },
    }),
  };

  const wrap = () =>
    OAuthClientCredentialsWrapper(
      configRetriever,
      apiClient as unknown as ApiClientClass,
      { refreshMarginMs: MARGIN_MS, now: () => clock },
    )(vi.fn(async () => okResult));

  beforeEach(() => {
    clock = 1_000_000;
    tokenLifetimeMs = DAY_MS;
    logins = 0;
    sdkAccessToken = undefined;
    sendRequest = vi.fn(async () => ({}));
    sentAuthorizations = [];
    httpClient = {
      request: (options) => {
        sentAuthorizations.push(options.headers.Authorization);
        return sendRequest(options);
      },
    };
    apiClient = {
      getHttpClient: () => httpClient,
      setEnvironment: vi.fn(),
      // Mirrors the SDK: resolves with the token and now + expires_in.
      loginClientCredentialsGrant: vi.fn(async () => {
        sdkAccessToken = `token-${++logins}`;
        return {
          accessToken: sdkAccessToken,
          tokenExpiryTime: clock + tokenLifetimeMs,
        };
      }),
    };
  });

  test("logs in once and reuses the token while it is fresh", async () => {
    const tool = wrap();
    await tool({});
    clock += DAY_MS / 2;
    await tool({});
    expect(apiClient.loginClientCredentialsGrant).toHaveBeenCalledTimes(1);
  });

  test("logs in again once the token is within the margin of expiry", async () => {
    const tool = wrap();
    await tool({});
    clock += DAY_MS - MARGIN_MS;
    const result = await tool({});
    expect(apiClient.loginClientCredentialsGrant).toHaveBeenCalledTimes(2);
    expect(result).toEqual(okResult);
  });

  test("a refused login reports the reason Genesys Cloud gave", async () => {
    apiClient.loginClientCredentialsGrant.mockRejectedValueOnce(
      Object.assign(new Error("Request failed with status code 400"), {
        response: {
          status: 400,
          data: {
            error: "invalid_client",
            error_description: "client not found",
          },
        },
      }),
    );

    const result = await wrap()({});

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(
      "Request failed with status code 400 (invalid_client: client not found)",
    );
  });

  test("concurrent calls share a single login", async () => {
    const tool = wrap();
    await Promise.all([tool({}), tool({}), tool({})]);
    expect(apiClient.loginClientCredentialsGrant).toHaveBeenCalledTimes(1);
  });

  test("a failed login is retried on the next call", async () => {
    apiClient.loginClientCredentialsGrant.mockRejectedValueOnce(
      new Error("boom"),
    );
    const tool = wrap();
    const failed = await tool({});
    expect(failed.isError).toBe(true);
    const ok = await tool({});
    expect(ok).toEqual(okResult);
    expect(apiClient.loginClientCredentialsGrant).toHaveBeenCalledTimes(2);
  });

  test("a token no longer-lived than the margin is reused for half its lifetime", async () => {
    tokenLifetimeMs = MARGIN_MS;
    const tool = wrap();
    await tool({});
    await tool({});
    clock += MARGIN_MS / 2 - 1;
    await tool({});
    expect(apiClient.loginClientCredentialsGrant).toHaveBeenCalledTimes(1);

    clock += 1;
    await tool({});
    expect(apiClient.loginClientCredentialsGrant).toHaveBeenCalledTimes(2);
  });

  test("a token with no usable expiry is reused rather than replaced on every call", async () => {
    tokenLifetimeMs = Number.NaN;
    const tool = wrap();
    await tool({});
    await tool({});
    expect(apiClient.loginClientCredentialsGrant).toHaveBeenCalledTimes(1);

    clock += MARGIN_MS;
    await tool({});
    expect(apiClient.loginClientCredentialsGrant).toHaveBeenCalledTimes(2);
  });

  test("a failed early refresh falls back to the token that is still valid", async () => {
    const tool = wrap();
    await tool({});
    clock += DAY_MS - MARGIN_MS;
    apiClient.loginClientCredentialsGrant.mockRejectedValueOnce(
      new Error("boom"),
    );
    const result = await tool({});
    expect(result).toEqual(okResult);

    // The refresh is attempted again on the next call.
    await tool({});
    expect(apiClient.loginClientCredentialsGrant).toHaveBeenCalledTimes(3);
  });

  test("a failed refresh is an error once the token has expired", async () => {
    const tool = wrap();
    await tool({});
    clock += DAY_MS;
    apiClient.loginClientCredentialsGrant.mockRejectedValueOnce(
      new Error("boom"),
    );
    const result = await tool({});
    expect(result.isError).toBe(true);
  });

  test("a refresh that returns no access token is an authentication error", async () => {
    const tool = wrap();
    await tool({});
    clock += DAY_MS - MARGIN_MS;
    // The SDK overwrites its token with the missing one before resolving.
    apiClient.loginClientCredentialsGrant.mockImplementationOnce(async () => {
      sdkAccessToken = undefined;
      return { accessToken: undefined, tokenExpiryTime: Number.NaN };
    });

    const result = await tool({});

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(
      "did not return an access token",
    );
  });

  describe("when Genesys Cloud answers an API request with a 401", () => {
    // Mirrors the real tools, which turn a failure into an error result.
    const wrapApiTool = (requests = 1) =>
      OAuthClientCredentialsWrapper(
        configRetriever,
        apiClient as unknown as ApiClientClass,
        { refreshMarginMs: MARGIN_MS, now: () => clock },
      )(async (): Promise<CallToolResult> => {
        try {
          for (let i = 0; i < requests; i++) {
            await apiRequest();
          }
          return okResult;
        } catch (error: unknown) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: error instanceof Error ? error.message : "failed",
              },
            ],
          };
        }
      });

    test("logs in again and resends only the failed request with the new token", async () => {
      const tool = wrapApiTool(2);
      sendRequest
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(unauthenticated);

      const result = await tool({});

      expect(result).toEqual(okResult);
      expect(apiClient.loginClientCredentialsGrant).toHaveBeenCalledTimes(2);
      expect(sentAuthorizations).toEqual([
        "Bearer token-1",
        "Bearer token-1",
        "Bearer token-2",
      ]);
    });

    test("recovers a request whose token expired while the call was running", async () => {
      const tool = wrapApiTool();
      await tool({});
      // Just outside the refresh margin, so no early refresh happens.
      clock += DAY_MS - MARGIN_MS - 1;
      sendRequest.mockImplementationOnce(async () => {
        clock += MARGIN_MS + 1;
        throw unauthenticated;
      });

      const result = await tool({});

      expect(result).toEqual(okResult);
      expect(apiClient.loginClientCredentialsGrant).toHaveBeenCalledTimes(2);
    });

    test("recovers even when the caller ignores the failure", async () => {
      const tool = OAuthClientCredentialsWrapper(
        configRetriever,
        apiClient as unknown as ApiClientClass,
        { refreshMarginMs: MARGIN_MS, now: () => clock },
      )(async () => {
        await Promise.allSettled([apiRequest()]);
        return okResult;
      });
      sendRequest.mockRejectedValueOnce(unauthenticated);

      await tool({});

      expect(apiClient.loginClientCredentialsGrant).toHaveBeenCalledTimes(2);
      expect(sendRequest).toHaveBeenCalledTimes(2);
    });

    test("does not resend more than once", async () => {
      const tool = wrapApiTool();
      sendRequest.mockRejectedValue(unauthenticated);

      const result = await tool({});

      expect(result.isError).toBe(true);
      expect(sendRequest).toHaveBeenCalledTimes(2);
    });

    test("reports an authentication error if the new login fails", async () => {
      const tool = wrapApiTool();
      await tool({});
      sendRequest.mockRejectedValueOnce(unauthenticated);
      apiClient.loginClientCredentialsGrant.mockRejectedValueOnce(
        new Error("boom"),
      );

      const result = await tool({});

      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain(
        "Failed to authenticate",
      );
    });

    test("does not log in again for other API errors", async () => {
      const tool = wrapApiTool();
      sendRequest.mockRejectedValueOnce({ response: { status: 500 } });

      const result = await tool({});

      expect(result.isError).toBe(true);
      expect(apiClient.loginClientCredentialsGrant).toHaveBeenCalledTimes(1);
      expect(sendRequest).toHaveBeenCalledTimes(1);
    });

    test("does not log in again when the login request itself is refused", async () => {
      wrapApiTool();
      sendRequest.mockRejectedValueOnce(unauthenticated);

      await expect(
        httpClient.request({
          url: "https://login.mypurecloud.com/oauth/token",
          method: "POST",
          headers: { Authorization: "Basic aWQ6c2VjcmV0" },
        }),
      ).rejects.toBe(unauthenticated);

      expect(apiClient.loginClientCredentialsGrant).not.toHaveBeenCalled();
      expect(sendRequest).toHaveBeenCalledTimes(1);
    });

    test("a late 401 for a token that has already been replaced does not trigger another login", async () => {
      const tool = wrapApiTool();
      await tool({});
      const staleToken = sdkAccessToken;
      clock += DAY_MS;
      await tool({});
      expect(apiClient.loginClientCredentialsGrant).toHaveBeenCalledTimes(2);

      sendRequest.mockRejectedValueOnce(unauthenticated);
      await httpClient.request({
        url: "https://api.mypurecloud.com/api/v2/routing/queues",
        method: "GET",
        headers: { Authorization: `Bearer ${staleToken}` },
      });

      expect(apiClient.loginClientCredentialsGrant).toHaveBeenCalledTimes(2);
      expect(sentAuthorizations.at(-1)).toBe("Bearer token-2");
    });
  });

  test("a login that stores no access token is an authentication error", async () => {
    apiClient.loginClientCredentialsGrant.mockResolvedValueOnce(undefined);
    const call = vi.fn(async () => okResult);
    const tool = OAuthClientCredentialsWrapper(
      configRetriever,
      apiClient as unknown as ApiClientClass,
      { refreshMarginMs: MARGIN_MS, now: () => clock },
    )(call);

    const result = await tool({});

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(
      "did not return an access token",
    );
    expect(call).not.toHaveBeenCalled();
  });
});
