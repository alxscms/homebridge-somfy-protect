import {createHash} from "node:crypto";
import {chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {dirname} from "node:path";
import type {PluginLog} from "../log";

export interface Token {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

export interface TokenStore {
  load(): Token | null;
  save(token: Token | null): void;
}

interface SavedToken extends Token {
  /** Hash of the Somfy username, so that a token is never used for another account. */
  account: string;
}

/*
 * Keeps the Somfy token in a file of the Homebridge storage directory, readable by its owner only.
 * Restarting Homebridge then reuses it instead of logging in again: Somfy limits logins (HTTP 429).
 * The password is never written: only the access and refresh tokens Somfy issued.
 */
export class FileTokenStore implements TokenStore {

  private readonly account: string;

  constructor(
    private readonly path: string,
    username: string,
    private readonly log: PluginLog,
  ) {
    this.account = createHash("sha256").update(username.trim().toLowerCase()).digest("hex");
  }

  load(): Token | null {
    let saved: Partial<SavedToken>;
    try {
      saved = JSON.parse(readFileSync(this.path, "utf8")) as Partial<SavedToken>;
    } catch {
      return null; // no token saved yet, or an unreadable file: log in again
    }
    if (saved.account !== this.account || typeof saved.accessToken !== "string"
      || typeof saved.refreshToken !== "string" || typeof saved.expiresAt !== "number") {
      return null;
    }
    return {accessToken: saved.accessToken, refreshToken: saved.refreshToken, expiresAt: saved.expiresAt};
  }

  save(token: Token | null): void {
    try {
      if (token === null) {
        rmSync(this.path, {force: true});
        return;
      }
      mkdirSync(dirname(this.path), {recursive: true});
      const saved: SavedToken = {account: this.account, ...token};
      writeFileSync(this.path, JSON.stringify(saved), {mode: 0o600});
      chmodSync(this.path, 0o600);
    } catch (error) {
      // not fatal: the next restart logs in again
      this.log.verbose(`Could not save the Somfy token: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
