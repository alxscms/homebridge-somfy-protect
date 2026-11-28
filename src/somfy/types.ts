/*
 * The subset of the Somfy (Myfox) API v3 the plugin relies on.
 * Responses are checked at runtime (see client.ts) before being treated as these types.
 */

export const SECURITY_LEVELS = ["disarmed", "partial", "armed"] as const;
export type SecurityLevel = typeof SECURITY_LEVELS[number];

export type PanicType = "alarm" | "silent";

export interface Site {
  site_id: string;
  name: string;
  security_level: SecurityLevel;
}

export interface TokenResponse {
  access_token: string;
  refresh_token: string;
  /** Lifetime of the access token, in seconds. */
  expires_in: number;
}

export function isSecurityLevel(value: unknown): value is SecurityLevel {
  return typeof value === "string" && (SECURITY_LEVELS as readonly string[]).includes(value);
}

export function isSite(value: unknown): value is Site {
  const site = value as Partial<Site> | null;
  return typeof site === "object" && site !== null
    && typeof site.site_id === "string"
    && typeof site.name === "string"
    && isSecurityLevel(site.security_level);
}

export function isTokenResponse(value: unknown): value is TokenResponse {
  const token = value as Partial<TokenResponse> | null;
  return typeof token === "object" && token !== null
    && typeof token.access_token === "string"
    && typeof token.refresh_token === "string"
    && typeof token.expires_in === "number";
}
