import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CLAUDE_CALLBACK_URL, issueToken } from "../src/oauthServer.js";
import { createHttpServer } from "../src/server.js";

const API_KEY = "test-api-key";
const VERIFIER = "v".repeat(64);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");

describe("OAuth sign-in for /mcp", () => {
  const server = createHttpServer();
  let baseUrl: string;
  let resource: string;

  beforeAll(async () => {
    vi.stubEnv("ZOHO_SECRET_ID", "");
    vi.stubEnv("ZOHO_CLIENT_ID", "dummy");
    vi.stubEnv("ZOHO_CLIENT_SECRET", "dummy");
    vi.stubEnv("ZOHO_REFRESH_TOKEN", "dummy");
    vi.stubEnv("MCP_API_KEY", API_KEY);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    resource = `${baseUrl}/mcp`;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const authorizeParams = (overrides: Record<string, string> = {}) =>
    new URLSearchParams({
      response_type: "code",
      client_id: "claude",
      redirect_uri: CLAUDE_CALLBACK_URL,
      code_challenge: CHALLENGE,
      code_challenge_method: "S256",
      state: "abc",
      resource,
      ...overrides,
    });

  const submit = (overrides: Record<string, string> = {}) =>
    fetch(`${baseUrl}/authorize`, {
      method: "POST",
      body: authorizeParams({ key: API_KEY, ...overrides }),
      redirect: "manual",
    });

  const getCode = async () => new URL((await submit()).headers.get("location")!).searchParams.get("code")!;

  const token = (params: Record<string, string>) =>
    fetch(`${baseUrl}/token`, { method: "POST", body: new URLSearchParams({ client_id: "claude", ...params }) });

  const exchange = (code: string, overrides: Record<string, string> = {}) =>
    token({
      grant_type: "authorization_code",
      code,
      code_verifier: VERIFIER,
      redirect_uri: CLAUDE_CALLBACK_URL,
      resource,
      ...overrides,
    });

  const callMcp = (bearer?: string) =>
    fetch(resource, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } },
      }),
    });

  it("walks from a 401 through discovery, registration, sign-in and refresh", async () => {
    const denied = await callMcp();
    expect(denied.status).toBe(401);
    const metadataUrl = /resource_metadata="([^"]+)"/.exec(denied.headers.get("www-authenticate") ?? "")![1]!;

    const protectedResource = (await (await fetch(metadataUrl)).json()) as Record<string, unknown>;
    expect(protectedResource).toMatchObject({ resource, authorization_servers: [baseUrl] });

    const metadata = (await (await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)).json()) as {
      issuer: string;
      registration_endpoint: string;
    };
    expect(metadata.issuer).toBe(baseUrl);

    const registered = await fetch(metadata.registration_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Claude", redirect_uris: [CLAUDE_CALLBACK_URL] }),
    });
    expect(registered.status).toBe(201);
    expect(await registered.json()).toMatchObject({ client_id: "claude", token_endpoint_auth_method: "none" });

    const page = await fetch(`${baseUrl}/authorize?${authorizeParams()}`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("claude.ai");

    const approved = await submit();
    expect(approved.status).toBe(302);
    const location = new URL(approved.headers.get("location")!);
    expect(location.origin + location.pathname).toBe(CLAUDE_CALLBACK_URL);
    expect(location.searchParams.get("state")).toBe("abc");

    const first = (await (await exchange(location.searchParams.get("code")!)).json()) as Record<string, string>;
    expect((await callMcp(first.access_token)).status).toBe(200);

    const refreshed = await token({ grant_type: "refresh_token", refresh_token: first.refresh_token!, resource });
    expect(refreshed.status).toBe(200);
    const second = (await refreshed.json()) as Record<string, string>;
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect((await callMcp(second.access_token)).status).toBe(200);
  });

  it("still accepts the fixed API key", async () => {
    expect((await callMcp(API_KEY)).status).toBe(200);
    expect((await callMcp("wrong")).status).toBe(401);
  });

  it("doesn't issue a code for a wrong or missing key", async () => {
    for (const key of ["wrong", ""]) {
      const res = await submit({ key });
      expect(res.status).toBe(401);
      expect(res.headers.get("location")).toBeNull();
    }
  });

  it("ignores a key passed in the URL", async () => {
    const res = await fetch(`${baseUrl}/authorize?${authorizeParams({ key: API_KEY })}`, { redirect: "manual" });
    expect(res.status).toBe(200);
  });

  it("never redirects anywhere but Claude's callback", async () => {
    for (const redirect_uri of ["https://evil.example/cb", `${CLAUDE_CALLBACK_URL}.evil.example`, ""]) {
      const res = await submit({ redirect_uri });
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
    }
    const registered = await fetch(`${baseUrl}/register`, {
      method: "POST",
      body: JSON.stringify({ redirect_uris: ["https://evil.example/cb"] }),
    });
    expect(registered.status).toBe(400);
  });

  it("requires S256 PKCE and the right resource", async () => {
    const cases: Record<string, string>[] = [
      { code_challenge_method: "plain" },
      { code_challenge: "" },
      { resource: "https://other.example/mcp" },
    ];
    for (const overrides of cases) {
      const location = new URL((await submit(overrides)).headers.get("location")!);
      expect(location.searchParams.get("error")).toBeTruthy();
      expect(location.searchParams.get("code")).toBeNull();
    }
  });

  it("rejects a wrong verifier, a reused code and an expired code", async () => {
    expect((await exchange(await getCode(), { code_verifier: "nope" })).status).toBe(400);

    const code = await getCode();
    expect((await exchange(code)).status).toBe(200);
    const reused = await exchange(code);
    expect(reused.status).toBe(400);
    expect(await reused.json()).toEqual({ error: "invalid_grant" });

    const expired = issueToken("code", resource, -1, API_KEY, { challenge: CHALLENGE });
    expect((await exchange(expired)).status).toBe(400);
  });

  it("only accepts live access tokens for this server, signed with the current key", async () => {
    const bad = [
      issueToken("refresh", resource, 60, API_KEY),
      issueToken("code", resource, 60, API_KEY),
      issueToken("access", resource, -1, API_KEY),
      issueToken("access", "https://other.example/mcp", 60, API_KEY),
      issueToken("access", resource, 60, "previous-api-key"),
      `${issueToken("access", resource, 60, API_KEY)}x`,
      "a.b",
      "a.b.c",
    ];
    for (const value of bad) expect((await callMcp(value)).status).toBe(401);
  });

  it("escapes request values on the sign-in page", async () => {
    const page = await fetch(`${baseUrl}/authorize?${authorizeParams({ state: '"><script>alert(1)</script>' })}`);
    expect(await page.text()).not.toContain("<script>");
  });

  it("rejects oversized bodies and leaves unknown paths as 404", async () => {
    const big = await fetch(`${baseUrl}/register`, { method: "POST", body: "x".repeat(20_000) });
    expect(big.status).toBe(413);
    expect((await fetch(`${baseUrl}/nope`)).status).toBe(404);
  });
});
