// OAuth 2.1 sign-in for MyFlightbook: authorization code + PKCE with a loopback redirect.
// Server side: https://github.com/ericberman/MyFlightbookWeb (MyFlightbook.OAuth/Server/OAuthServer.cs)
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export const READ_SCOPES = ["currency", "totals", "readflight", "readaircraft", "visited"];
export const WRITE_SCOPES = ["addflight", "addaircraft"];

const SIGN_IN_MINUTES = 10;

export interface AuthConfig {
  clientId: string;
  clientSecret?: string; // only for clients registered as confidential
  baseUrl: string;
  redirectUri: string;
  tokenFile: string;
  scopes: string[];
}

export interface StoredToken {
  clientId: string;
  baseUrl: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt: number; // ms since epoch
  scope: string[];
}

export class NotSignedInError extends Error {
  constructor(why = "Not signed in to MyFlightbook.") {
    super(`${why} Call myflightbook_sign_in and have the user approve access in their browser.`);
    this.name = "NotSignedInError";
  }
}

class TokenEndpointError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

interface PendingSignIn {
  state: string;
  verifier: string;
  url: string;
  server?: Server;
  timer: NodeJS.Timeout;
  error?: string;
}

const b64url = (b: Buffer) => b.toString("base64url");

function sameString(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export class Auth {
  private pending: PendingSignIn | null = null;
  private lastError: string | undefined;
  private refreshing: Promise<StoredToken> | null = null;

  constructor(private cfg: AuthConfig) {}

  // --- token storage ---

  // Read from disk each time: another copy of this server (Claude Desktop and Claude Code side by
  // side) may have refreshed the token, and refresh tokens change on every use.
  async load(): Promise<StoredToken | null> {
    let t: StoredToken;
    try {
      t = JSON.parse(await readFile(this.cfg.tokenFile, "utf8")) as StoredToken;
    } catch {
      return null;
    }
    if (!t?.accessToken || t.clientId !== this.cfg.clientId || t.baseUrl !== this.cfg.baseUrl) return null;
    return t;
  }

  private async save(t: StoredToken): Promise<void> {
    await mkdir(dirname(this.cfg.tokenFile), { recursive: true, mode: 0o700 });
    const tmp = `${this.cfg.tokenFile}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(t, null, 1), { mode: 0o600 });
    await rename(tmp, this.cfg.tokenFile);
    await chmod(this.cfg.tokenFile, 0o600).catch(() => {});
  }

  // --- token endpoint ---

  private async tokenRequest(params: Record<string, string>, fallback?: StoredToken): Promise<StoredToken> {
    const form = new URLSearchParams({ ...params, client_id: this.cfg.clientId });
    if (this.cfg.clientSecret) form.set("client_secret", this.cfg.clientSecret);
    const res = await fetch(`${this.cfg.baseUrl}/mvc/oAuth/OAuthToken`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", "User-Agent": "myflightbook-mcp" },
      body: form,
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    let data: Record<string, unknown> = {};
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      /* handled below */
    }
    if (!res.ok || typeof data.access_token !== "string") {
      const code = typeof data.error === "string" ? data.error : `http_${res.status}`;
      const hint =
        code === "invalid_client"
          ? " Check MYFLIGHTBOOK_CLIENT_ID, and the client secret if the client was not registered as public (PKCE)."
          : "";
      throw new TokenEndpointError(code, `MyFlightbook refused the token request: ${code}. ${String(data.error_description ?? "")}${hint}`.trim());
    }
    const token: StoredToken = {
      clientId: this.cfg.clientId,
      baseUrl: this.cfg.baseUrl,
      accessToken: data.access_token,
      refreshToken: typeof data.refresh_token === "string" ? data.refresh_token : fallback?.refreshToken,
      expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
      scope: typeof data.scope === "string" ? data.scope.split(/\s+/).filter(Boolean) : (fallback?.scope ?? this.cfg.scopes),
    };
    await this.save(token);
    return token;
  }

  // A usable access token. `rejected` is one the API just refused, so it is never returned again.
  async accessToken(rejected?: string): Promise<string> {
    const t = await this.load();
    if (!t) throw new NotSignedInError(this.lastError ? `Not signed in to MyFlightbook (last attempt: ${this.lastError}).` : undefined);
    if (t.accessToken !== rejected && t.expiresAt - Date.now() > 60_000) return t.accessToken;
    this.refreshing ??= this.refresh(t).finally(() => (this.refreshing = null));
    return (await this.refreshing).accessToken;
  }

  private async refresh(t: StoredToken): Promise<StoredToken> {
    if (!t.refreshToken) throw new NotSignedInError("The MyFlightbook sign-in has expired.");
    try {
      return await this.tokenRequest({ grant_type: "refresh_token", refresh_token: t.refreshToken }, t);
    } catch (e) {
      if (!(e instanceof TokenEndpointError) || e.code !== "invalid_grant") throw e;
      // Another copy of this server may have used the refresh token first and saved a new one.
      const now = await this.load();
      if (now && now.refreshToken !== t.refreshToken) return now;
      throw new NotSignedInError("The MyFlightbook sign-in has expired or was revoked.");
    }
  }

  // --- sign-in ---

  // MyFlightbook only registers https callbacks and the live site refuses the http form of one, so the
  // default redirect is https. Nothing here can answer https, so the user copies the address back.
  async startSignIn(): Promise<{ url: string; listening: boolean }> {
    this.cancelPending();
    this.lastError = undefined;
    const verifier = b64url(randomBytes(48));
    const state = b64url(randomBytes(24));
    const url = new URL(`${this.cfg.baseUrl}/mvc/oAuth/Authorize`);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: this.cfg.clientId,
      redirect_uri: this.cfg.redirectUri,
      scope: this.cfg.scopes.join(" "),
      state,
      code_challenge: b64url(createHash("sha256").update(verifier).digest()),
      code_challenge_method: "S256",
    }).toString();
    const p: PendingSignIn = {
      state,
      verifier,
      url: url.toString(),
      timer: setTimeout(() => this.cancelPending(), SIGN_IN_MINUTES * 60_000),
    };
    p.timer.unref();
    this.pending = p;
    p.server = await this.listen();
    return { url: p.url, listening: !!p.server };
  }

  // The browser comes back to this computer with a one-time code. Loopback only.
  private async listen(): Promise<Server | undefined> {
    const redirect = new URL(this.cfg.redirectUri);
    if (redirect.protocol !== "http:") return undefined; // then the user pastes the address back
    const server = createServer((req, res) => {
      const u = new URL(req.url ?? "/", redirect);
      const reply = (status: number, title: string, text: string) => {
        res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", Connection: "close" });
        res.end(`<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:18px system-ui;margin:15vh auto;max-width:32em"><h1>${title}</h1><p>${text}</p>`);
      };
      if (u.pathname !== redirect.pathname) return reply(404, "Not found", "This address is only used for MyFlightbook sign-in.");
      this.finishSignIn(u).then(
        () => reply(200, "Signed in", "Claude can now use your MyFlightbook logbook. You can close this tab."),
        () => reply(400, "Sign-in failed", "Go back to Claude and try signing in again."),
      );
    });
    return new Promise((resolve) => {
      server.once("error", () => resolve(undefined)); // port in use: fall back to pasting
      server.listen(Number(redirect.port || 80), "127.0.0.1", () => {
        server.unref();
        resolve(server);
      });
    });
  }

  async finishSignIn(callback: URL): Promise<StoredToken> {
    const p = this.pending;
    if (!p) throw new Error("No sign-in is in progress, or it timed out. Call myflightbook_sign_in again.");
    // Ignore anything that isn't the answer to our own request, and keep waiting for the real one.
    if (!sameString(callback.searchParams.get("state") ?? "", p.state)) {
      throw new Error("That address does not belong to the current sign-in. Use the newest sign-in link.");
    }
    const error = callback.searchParams.get("error");
    const code = callback.searchParams.get("code");
    this.cancelPending();
    try {
      if (error === "access_denied") throw new Error("access was declined on the MyFlightbook page");
      if (error) throw new Error(`${error}: ${callback.searchParams.get("error_description") ?? ""}`);
      if (!code) throw new Error("MyFlightbook returned no authorization code");
      return await this.tokenRequest({
        grant_type: "authorization_code",
        code,
        redirect_uri: this.cfg.redirectUri,
        code_verifier: p.verifier,
      });
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e);
      throw new Error(`Sign-in failed: ${this.lastError}`);
    }
  }

  private cancelPending() {
    if (!this.pending) return;
    clearTimeout(this.pending.timer);
    this.pending.server?.close();
    this.pending = null;
  }

  async status() {
    const t = await this.load();
    return {
      signedIn: !!t,
      signInWaitingForBrowser: !!this.pending,
      ...(this.lastError ? { lastSignInError: this.lastError } : {}),
      ...(t ? { permissions: t.scope, missingPermissions: this.cfg.scopes.filter((s) => !t.scope.includes(s)) } : {}),
    };
  }

  // Revoke on the server (which also kills the access token), then forget the local copy.
  async signOut(): Promise<{ revoked: boolean }> {
    const t = await this.load();
    this.cancelPending();
    let revoked = false;
    if (t) {
      const form = new URLSearchParams({ token: t.refreshToken ?? t.accessToken, client_id: this.cfg.clientId });
      if (this.cfg.clientSecret) form.set("client_secret", this.cfg.clientSecret);
      revoked = await fetch(`${this.cfg.baseUrl}/mvc/oAuth/Revoke`, {
        method: "POST",
        body: form,
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
      }).then((r) => r.ok, () => false);
      await rm(this.cfg.tokenFile, { force: true });
    }
    return { revoked };
  }
}
