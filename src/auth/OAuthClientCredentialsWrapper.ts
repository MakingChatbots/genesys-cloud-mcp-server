import type { ApiClientClass, AuthData } from "purecloud-platform-client-v2";
import type { z } from "zod";
import type { ConfigRetriever } from "../createConfigRetriever.js";
import type { ToolCall } from "../tools/utils/createTool.js";
import { errorResult } from "../tools/utils/errorResult.js";

/**
 * Re-authenticate this long before the token's reported expiry. A request
 * that still gets a 401 is resent after logging in again.
 */
const DEFAULT_REFRESH_MARGIN_MS = 5 * 60 * 1000;

/**
 * Lifetime assumed for a token with no usable expiry. This is the shortest
 * token duration Genesys Cloud allows, so it never overestimates.
 */
const FALLBACK_TOKEN_LIFETIME_MS = 5 * 60 * 1000;

const BEARER_PREFIX = "Bearer ";

type AuthResult =
  | { authenticated: true }
  | { authenticated: false; reason: string };

type LoginResult =
  | { authenticated: true; authData: AuthData }
  | {
      authenticated: false;
      reason: string;
      /** The SDK no longer holds the token it had before this attempt. */
      previousTokenLost: boolean;
    };

/** The token from the last successful login. */
interface Token {
  accessToken: string;
  expiresAt: number;
  refreshAt: number;
  /** A request using this token got a 401. */
  rejected: boolean;
}

type HttpRequestOptions = Parameters<
  ReturnType<ApiClientClass["getHttpClient"]>["request"]
>[0];

function authorizationHeaderName(options: HttpRequestOptions): string {
  return (
    Object.keys(options.headers ?? {}).find(
      (name) => name.toLowerCase() === "authorization",
    ) ?? "Authorization"
  );
}

/**
 * The access token a request was sent with. Undefined for the login request,
 * which uses Basic credentials.
 */
function bearerToken(options: HttpRequestOptions): string | undefined {
  const value: unknown = options.headers?.[authorizationHeaderName(options)];
  return typeof value === "string" && value.startsWith(BEARER_PREFIX)
    ? value.slice(BEARER_PREFIX.length)
    : undefined;
}

/** Whether Genesys Cloud answered with a 401, i.e. refused the token. */
function isUnauthenticatedResponse(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const response = (error as { response?: { status?: unknown } }).response;
  return response?.status === 401;
}

/**
 * The error's message only gives the HTTP status, so the OAuth error from the
 * response body (e.g. invalid_client) is appended when there is one.
 */
function loginFailureReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (typeof error !== "object" || error === null) {
    return message;
  }

  const body: unknown = (error as { response?: { data?: unknown } }).response
    ?.data;
  if (typeof body !== "object" || body === null) {
    return message;
  }

  const { error: code, error_description: description } = body as {
    error?: unknown;
    error_description?: unknown;
  };
  const details = [code, description].filter(
    (detail): detail is string => typeof detail === "string" && detail !== "",
  );
  return details.length > 0 ? `${message} (${details.join(": ")})` : message;
}

async function authenticate(
  apiClient: ApiClientClass,
  configRetriever: ConfigRetriever,
): Promise<LoginResult> {
  const config = configRetriever.getGenesysCloudConfig();
  if (!config.success) {
    return {
      authenticated: false,
      reason: config.reason,
      previousTokenLost: false,
    };
  }
  const authConfig = config.value;

  let authData: AuthData | undefined;
  try {
    apiClient.setEnvironment(authConfig.region);
    authData = await apiClient.loginClientCredentialsGrant(
      authConfig.oAuthClientId,
      authConfig.oAuthClientSecret,
    );
  } catch (e: unknown) {
    return {
      authenticated: false,
      reason: loginFailureReason(e),
      previousTokenLost: false,
    };
  }

  if (!authData?.accessToken) {
    // The SDK has already overwritten the previous token with the missing one.
    return {
      authenticated: false,
      reason: "Genesys Cloud did not return an access token",
      previousTokenLost: true,
    };
  }

  return { authenticated: true, authData };
}

export interface OAuthClientCredentialsWrapperOptions {
  refreshMarginMs?: number;
  now?: () => number;
}

export const OAuthClientCredentialsWrapper = (
  configRetriever: ConfigRetriever,
  apiClient: ApiClientClass,
  {
    refreshMarginMs = DEFAULT_REFRESH_MARGIN_MS,
    now = Date.now,
  }: OAuthClientCredentialsWrapperOptions = {},
) => {
  // Shared by every wrapped tool, so concurrent calls trigger a single login.
  let inFlightLogin: Promise<AuthResult> | null = null;

  // The SDK only auto-refreshes tokens that carry a refresh_token, which
  // client-credentials tokens never do, so replacing it is this wrapper's job.
  let token: Token | null = null;

  const toToken = (authData: AuthData): Token => {
    const loginAt = now();
    const expiresAt = Number.isFinite(authData.tokenExpiryTime)
      ? authData.tokenExpiryTime
      : loginAt + FALLBACK_TOKEN_LIFETIME_MS;

    // Cap the margin at half the lifetime, otherwise a short-lived token
    // would be stale as soon as it is issued and every call would log in.
    const margin = Math.min(refreshMarginMs, (expiresAt - loginAt) / 2);

    return {
      accessToken: authData.accessToken,
      expiresAt,
      refreshAt: expiresAt - margin,
      rejected: false,
    };
  };

  const login = async (): Promise<AuthResult> => {
    const result = await authenticate(apiClient, configRetriever);
    if (result.authenticated) {
      token = toToken(result.authData);
      return { authenticated: true };
    }

    if (result.previousTokenLost) {
      token = null;
    }

    // The early refresh failed but the current token has not expired, so
    // keep using it. The next call tries to refresh again.
    if (token && !token.rejected && now() < token.expiresAt) {
      return { authenticated: true };
    }
    return { authenticated: false, reason: result.reason };
  };

  const ensureAuthenticated = async (): Promise<AuthResult> => {
    if (token && !token.rejected && now() < token.refreshAt) {
      return { authenticated: true };
    }
    if (!inFlightLogin) {
      inFlightLogin = login().finally(() => {
        inFlightLogin = null;
      });
    }
    return inFlightLogin;
  };

  // A token can be revoked, or expire during a long tool call. The resulting
  // 401 is handled here, per request, because tools turn API errors into
  // their own results and may make several requests per call.
  const httpClient = apiClient.getHttpClient();
  const sendRequest = httpClient.request.bind(httpClient);
  httpClient.request = async (options: HttpRequestOptions) => {
    try {
      return await sendRequest(options);
    } catch (error: unknown) {
      const sentToken = bearerToken(options);
      if (sentToken === undefined || !isUnauthenticatedResponse(error)) {
        throw error;
      }

      // Only blame the current token if this request was sent with it.
      if (token?.accessToken === sentToken) {
        token.rejected = true;
      }
      const authResult = await ensureAuthenticated();
      if (!authResult.authenticated) {
        throw new Error(
          `Failed to authenticate with Genesys Cloud. Reason:\n${authResult.reason}`,
        );
      }
      if (!token || token.accessToken === sentToken) {
        throw error;
      }

      // Resend once. A second 401 is reported to the caller.
      options.headers = {
        ...options.headers,
        [authorizationHeaderName(options)]:
          `${BEARER_PREFIX}${token.accessToken}`,
      };
      return sendRequest(options);
    }
  };

  return <Schema extends z.ZodType = z.ZodType>(
    call: ToolCall<Schema>,
  ): ToolCall<Schema> =>
    async (input: z.output<Schema>) => {
      const authResult = await ensureAuthenticated();
      if (!authResult.authenticated) {
        return errorResult(
          `Failed to authenticate with Genesys Cloud. Reason:\n${authResult.reason}`,
        );
      }

      return call(input);
    };
};
