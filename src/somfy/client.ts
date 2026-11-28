import type {PluginLog} from "../log";
import {endpoints} from "../settings";
import {isSite, isTokenResponse, PanicType, SecurityLevel, Site, TokenResponse} from "./types";

// Public OAuth client of the official Somfy Protect app.
const CLIENT_ID = "84eddf48-2b8e-11e5-b2a5-124cfab25595_475buqrf8v8kgwoo4gow08gkkc0ck80488wo44s8o48sg84k40";
const CLIENT_SECRET = "4dsqfntieu0wckwwo40kw848gw4o0c8k4owc80k4go0cs0k844";

/** Refresh the access token this long before it expires. */
const TOKEN_EXPIRY_MARGIN_MS = 60_000;

export class SomfyApiError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "SomfyApiError";
  }
}

/** The credentials were rejected: retrying won't help until the config is fixed. */
export class SomfyAuthError extends SomfyApiError {
  constructor(message: string, status?: number) {
    super(message, status);
    this.name = "SomfyAuthError";
  }
}

interface Credentials {
  username: string;
  password: string;
}

interface Token {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

/*
 * Minimal client for the Somfy (Myfox) API, built on Node's fetch.
 * Every method throws a SomfyApiError when the request fails.
 */
export class SomfyClient {

  private readonly apiUrl = endpoints.api;
  private readonly tokenUrl = endpoints.token;
  private token: Token | null = null;
  private pendingToken: Promise<Token> | null = null;

  constructor(
    private readonly credentials: Credentials,
    private readonly log: PluginLog,
  ) {}

  async getSites(): Promise<Site[]> {
    const body = await this.request("GET", "/site");
    const items = (body as {items?: unknown} | null)?.items;
    if (!Array.isArray(items)) {
      throw new SomfyApiError("Unexpected response from Somfy: missing site list");
    }
    return items.filter(isSite);
  }

  async getSite(siteId: string): Promise<Site> {
    const site = await this.request("GET", `/site/${encodeURIComponent(siteId)}`);
    if (!isSite(site)) {
      throw new SomfyApiError("Unexpected response from Somfy: invalid site");
    }
    return site;
  }

  async setSecurityLevel(siteId: string, status: SecurityLevel): Promise<void> {
    await this.request("PUT", `/site/${encodeURIComponent(siteId)}/security`, {status});
  }

  /** Triggers the alarm: "alarm" with the siren, "silent" without it. */
  async triggerPanic(siteId: string, type: PanicType): Promise<void> {
    await this.request("POST", `/site/${encodeURIComponent(siteId)}/panic`, {type});
  }

  /** A valid access token, for the realtime events connection. */
  async getAccessToken(): Promise<string> {
    return (await this.getToken()).accessToken;
  }

  /** Forgets the access token Somfy rejected, so that the next call refreshes it. */
  invalidateAccessToken(): void {
    if (this.token) {
      this.token = {...this.token, expiresAt: 0};
    }
  }

  private async request(method: string, path: string, body?: unknown): Promise<unknown> {
    const token = await this.getToken();
    return this.send(`${this.apiUrl}${path}`, method, body, token.accessToken);
  }

  /*
   * Returns a valid token: the current one, a refreshed one, or a new one from the credentials.
   * Concurrent callers share the same token request.
   */
  private getToken(): Promise<Token> {
    if (this.token && Date.now() < this.token.expiresAt - TOKEN_EXPIRY_MARGIN_MS) {
      return Promise.resolve(this.token);
    }
    if (!this.pendingToken) {
      this.pendingToken = this.renewToken().finally(() => {
        this.pendingToken = null;
      });
    }
    return this.pendingToken;
  }

  private async renewToken(): Promise<Token> {
    if (this.token) {
      try {
        this.log.verbose("Refreshing token");
        return await this.requestToken({grant_type: "refresh_token", refresh_token: this.token.refreshToken});
      } catch (error) {
        this.log.warn(`Could not refresh token (${errorMessage(error)}), requesting a new one`);
      }
    }
    try {
      this.log.verbose("Getting a new token");
      return await this.requestToken({
        grant_type: "password",
        username: this.credentials.username,
        password: this.credentials.password,
      });
    } catch (error) {
      this.token = null;
      if (error instanceof SomfyApiError && error.status !== undefined && error.status >= 400 && error.status < 500) {
        throw new SomfyAuthError(
          `Somfy rejected the login (${errorMessage(error)}): check the username and password in the plugin config`, error.status);
      }
      throw error;
    }
  }

  private async requestToken(grant: Record<string, string>): Promise<Token> {
    const response = await this.send(this.tokenUrl, "POST", {client_id: CLIENT_ID, client_secret: CLIENT_SECRET, ...grant});
    if (!isTokenResponse(response)) {
      throw new SomfyApiError("Unexpected response from Somfy: invalid token");
    }
    this.token = toToken(response);
    return this.token;
  }

  private async send(url: string, method: string, body: unknown, accessToken?: string): Promise<unknown> {
    const headers: Record<string, string> = {"Accept": "application/json"};
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (accessToken) {
      headers["Authorization"] = `Bearer ${accessToken}`;
    }

    const start = performance.now();
    let response: Response;
    try {
      response = await fetch(url, {method, headers, body: body === undefined ? undefined : JSON.stringify(body)});
    } catch (error) {
      throw new SomfyApiError(`${method} ${url} failed: ${errorMessage(error)}`);
    }
    this.log.verbose(`${method} ${url} : ${Math.round(performance.now() - start)} ms`);

    const text = await response.text();
    if (!response.ok) {
      throw new SomfyApiError(`${method} ${url} failed with status ${response.status}`, response.status);
    }
    try {
      return text ? JSON.parse(text) : undefined;
    } catch {
      throw new SomfyApiError(`${method} ${url} returned invalid JSON`);
    }
  }
}

function toToken(response: TokenResponse): Token {
  return {
    accessToken: response.access_token,
    refreshToken: response.refresh_token,
    expiresAt: Date.now() + response.expires_in * 1000,
  };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
