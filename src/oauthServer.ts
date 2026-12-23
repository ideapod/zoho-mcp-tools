import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * A minimal OAuth 2.1 authorization server for this one-person MCP server.
 *
 * Claude's hosted apps (claude.ai, mobile, Claude Duet) can't send a fixed bearer token to a custom
 * connector unless the account has the "request headers" beta, but they can all do OAuth. (This is
 * unrelated to src/zoho/oauth.ts, which is how this server signs in to Zoho.)
 *
 * It is deliberately stateless, because Lambda gives us nowhere cheap to keep state:
 *  - Codes and tokens are HMAC-signed blobs. The signing key is derived from mcpApiKey, so rotating
 *    mcpApiKey revokes every OAuth connection at once.
 *  - There is one fixed public client. "Registration" stores nothing, which is safe because codes are
 *    only ever sent to Claude's own callback URL, never to one a caller supplies.
 *  - The owner proves who they are by entering mcpApiKey on the /authorize page.
 *
 * Known limits of being stateless: a code's single use is only enforced within one warm process (it
 * also expires in 60s and needs the PKCE verifier), and an old refresh token stays valid until it
 * expires even after a new one has been issued.
 */

export const CLAUDE_CALLBACK_URL = "https://claude.ai/api/mcp/auth_callback";
const CLIENT_ID = "claude";

const CODE_TTL_SECONDS = 60;
const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
const REFRESH_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60;
const MAX_BODY_BYTES = 16 * 1024;

const PROTECTED_RESOURCE_PATH = "/.well-known/oauth-protected-resource";
const AUTHORIZATION_SERVER_PATH = "/.well-known/oauth-authorization-server";

type TokenType = "code" | "access" | "refresh";

interface TokenPayload {
  typ: TokenType;
  /** The MCP endpoint URL this token is for. */
  aud: string;
  /** Expiry, in seconds since the epoch. */
  exp: number;
  jti: string;
  /** PKCE S256 challenge (codes only). */
  challenge?: string;
}

function safeEqual(a: string, b: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

function sign(body: string, apiKey: string): string {
  const signingKey = createHmac("sha256", apiKey).update("zoho-sprints-mcp/oauth-signing/v1").digest();
  return createHmac("sha256", signingKey).update(body).digest("base64url");
}

export function issueToken(
  typ: TokenType,
  aud: string,
  ttlSeconds: number,
  apiKey: string,
  extra: Pick<TokenPayload, "challenge"> = {},
): string {
  const payload: TokenPayload = {
    typ,
    aud,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    jti: randomUUID(),
    ...extra,
  };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${body}.${sign(body, apiKey)}`;
}

export function verifyToken(token: string, typ: TokenType, aud: string, apiKey: string): TokenPayload | undefined {
  const [body, signature, ...rest] = token.split(".");
  if (!body || !signature || rest.length > 0 || !safeEqual(signature, sign(body, apiKey))) return undefined;
  // Signature checked first, so this is JSON we produced ourselves.
  const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as TokenPayload;
  if (payload.typ !== typ || payload.aud !== aud || payload.exp <= Date.now() / 1000) return undefined;
  return payload;
}

/**
 * This server's public origin. Taken from the Host header because the Function URL can't be passed to
 * its own Lambda as an env var (a circular CloudFormation reference); AWS routes on that hostname, so
 * a caller can't choose it. PUBLIC_BASE_URL overrides it, e.g. behind a custom domain.
 */
export function getBaseUrl(req: IncomingMessage): string {
  if (process.env.PUBLIC_BASE_URL) return process.env.PUBLIC_BASE_URL.replace(/\/+$/, "");
  const host = req.headers.host ?? "localhost";
  const isLocal = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
  return `${isLocal ? "http" : "https"}://${host}`;
}

/** Accepts either the fixed API key (Claude Desktop/Code configs) or an OAuth access token. */
export function isAuthorized(req: IncomingMessage, mcpApiKey: string | undefined, mcpPath: string): boolean {
  if (!mcpApiKey) return true;
  const token = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1];
  if (!token) return false;
  return (
    safeEqual(token, mcpApiKey) || verifyToken(token, "access", `${getBaseUrl(req)}${mcpPath}`, mcpApiKey) !== undefined
  );
}

/**
 * Value for the 401 WWW-Authenticate header. Lambda Function URLs may rename this header on the way
 * out; Claude then falls back to probing the well-known paths, which are served below.
 */
export function wwwAuthenticate(req: IncomingMessage, mcpPath: string): string {
  return `Bearer resource_metadata="${getBaseUrl(req)}${PROTECTED_RESOURCE_PATH}${mcpPath}"`;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function sendMethodNotAllowed(res: ServerResponse, allow: string): void {
  res.writeHead(405, { "Content-Type": "application/json", Allow: allow });
  res.end(JSON.stringify({ error: "Method not allowed" }));
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c,
  );
}

function sendPage(res: ServerResponse, status: number, content: string): void {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    // No form-action here: browsers apply it to the redirect after the form is submitted too, which
    // would block the hop back to Claude.
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Zoho Sprints connector</title>
<style>
body{font:16px/1.5 system-ui,sans-serif;max-width:26rem;margin:12vh auto;padding:0 1.25rem;color:#1c1c1c;background:#fff}
h1{font-size:1.35rem}label{display:block;font-weight:600;margin:1.25rem 0 .35rem}
input,button{font:inherit;width:100%;box-sizing:border-box;padding:.65rem;border-radius:.4rem}
input{border:1px solid #767676}button{margin-top:1rem;border:0;background:#1c1c1c;color:#fff;cursor:pointer}
.error{color:#b00020;font-weight:600}
</style>
</head>
<body>${content}</body>
</html>`);
}

class BodyTooLargeError extends Error {}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLargeError("Request body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function handleRegister(res: ServerResponse, body: string): void {
  let requested: unknown;
  try {
    requested = (JSON.parse(body) as { redirect_uris?: unknown } | null)?.redirect_uris;
  } catch {
    sendJson(res, 400, { error: "invalid_client_metadata", error_description: "Body must be JSON" });
    return;
  }
  if (!Array.isArray(requested) || !requested.includes(CLAUDE_CALLBACK_URL)) {
    sendJson(res, 400, {
      error: "invalid_redirect_uri",
      error_description: `Only ${CLAUDE_CALLBACK_URL} is allowed`,
    });
    return;
  }
  sendJson(res, 201, {
    client_id: CLIENT_ID,
    client_name: "Claude",
    redirect_uris: [CLAUDE_CALLBACK_URL],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
}

const FORWARDED_PARAMS = [
  "response_type",
  "client_id",
  "redirect_uri",
  "code_challenge",
  "code_challenge_method",
  "state",
  "resource",
] as const;

function handleAuthorize(
  res: ServerResponse,
  params: URLSearchParams,
  submitted: boolean,
  resource: string,
  apiKey: string,
): void {
  // Never redirect until the client and callback are known to be good.
  if (params.get("client_id") !== CLIENT_ID || params.get("redirect_uri") !== CLAUDE_CALLBACK_URL) {
    sendPage(res, 400, "<h1>Can't connect</h1><p>This sign-in request didn't come from Claude.</p>");
    return;
  }

  const redirect = (result: Record<string, string>) => {
    const target = new URL(CLAUDE_CALLBACK_URL);
    for (const [name, value] of Object.entries(result)) target.searchParams.set(name, value);
    const state = params.get("state");
    if (state !== null) target.searchParams.set("state", state);
    res.writeHead(302, {
      Location: target.toString(),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    });
    res.end();
  };

  if (params.get("response_type") !== "code") {
    redirect({ error: "unsupported_response_type" });
    return;
  }
  const challenge = params.get("code_challenge") ?? "";
  if (params.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
    redirect({ error: "invalid_request", error_description: "PKCE with S256 is required" });
    return;
  }
  if ((params.get("resource") ?? resource) !== resource) {
    redirect({ error: "invalid_target" });
    return;
  }

  if (submitted && safeEqual((params.get("key") ?? "").trim(), apiKey)) {
    redirect({ code: issueToken("code", resource, CODE_TTL_SECONDS, apiKey, { challenge }) });
    return;
  }

  const hidden = FORWARDED_PARAMS.filter((name) => params.has(name))
    .map((name) => `<input type="hidden" name="${name}" value="${escapeHtml(params.get(name) ?? "")}">`)
    .join("");
  sendPage(
    res,
    submitted ? 401 : 200,
    `<h1>Connect Claude to Zoho Sprints</h1>
<p>This lets Claude read and change your Sprints projects. You'll be sent back to <strong>${new URL(CLAUDE_CALLBACK_URL).hostname}</strong>.</p>
${submitted ? '<p class="error" role="alert">That key isn\'t right. Try again.</p>' : ""}
<form method="post" action="/authorize">${hidden}
<label for="key">MCP API key</label>
<input id="key" name="key" type="password" autocomplete="current-password" required autofocus>
<button type="submit">Connect</button>
</form>`,
  );
}

/** Codes already exchanged by this process, with their expiry. */
const usedCodes = new Map<string, number>();

function handleToken(res: ServerResponse, params: URLSearchParams, resource: string, apiKey: string): void {
  if (params.get("client_id") !== CLIENT_ID) {
    sendJson(res, 401, { error: "invalid_client" });
    return;
  }
  if ((params.get("resource") ?? resource) !== resource) {
    sendJson(res, 400, { error: "invalid_target" });
    return;
  }

  const grantType = params.get("grant_type");
  if (grantType === "authorization_code") {
    const code = verifyToken(params.get("code") ?? "", "code", resource, apiKey);
    const verifierHash = createHash("sha256")
      .update(params.get("code_verifier") ?? "")
      .digest("base64url");
    if (
      !code?.challenge ||
      usedCodes.has(code.jti) ||
      params.get("redirect_uri") !== CLAUDE_CALLBACK_URL ||
      !safeEqual(verifierHash, code.challenge)
    ) {
      sendJson(res, 400, { error: "invalid_grant" });
      return;
    }
    const now = Date.now() / 1000;
    for (const [jti, exp] of usedCodes) if (exp <= now) usedCodes.delete(jti);
    usedCodes.set(code.jti, code.exp);
  } else if (grantType === "refresh_token") {
    if (!verifyToken(params.get("refresh_token") ?? "", "refresh", resource, apiKey)) {
      sendJson(res, 400, { error: "invalid_grant" });
      return;
    }
  } else {
    sendJson(res, 400, { error: "unsupported_grant_type" });
    return;
  }

  sendJson(res, 200, {
    access_token: issueToken("access", resource, ACCESS_TOKEN_TTL_SECONDS, apiKey),
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: issueToken("refresh", resource, REFRESH_TOKEN_TTL_SECONDS, apiKey),
  });
}

/**
 * Handles OAuth requests. Returns false if the path isn't an OAuth one, so the caller can carry on
 * routing. Discovery and registration never load config, so they answer fast on a cold start.
 */
export async function handleOAuthRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  mcpPath: string,
  getApiKey: () => Promise<string | undefined>,
): Promise<boolean> {
  const baseUrl = getBaseUrl(req);
  const resource = `${baseUrl}${mcpPath}`;

  switch (url.pathname) {
    case PROTECTED_RESOURCE_PATH:
    case `${PROTECTED_RESOURCE_PATH}${mcpPath}`:
      if (req.method !== "GET") sendMethodNotAllowed(res, "GET");
      else sendJson(res, 200, { resource, authorization_servers: [baseUrl], bearer_methods_supported: ["header"] });
      return true;

    case AUTHORIZATION_SERVER_PATH:
      if (req.method !== "GET") sendMethodNotAllowed(res, "GET");
      else
        sendJson(res, 200, {
          issuer: baseUrl,
          authorization_endpoint: `${baseUrl}/authorize`,
          token_endpoint: `${baseUrl}/token`,
          registration_endpoint: `${baseUrl}/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          token_endpoint_auth_methods_supported: ["none"],
          code_challenge_methods_supported: ["S256"],
        });
      return true;

    case "/register":
    case "/authorize":
    case "/token":
      break;

    default:
      return false;
  }

  const isAuthorize = url.pathname === "/authorize";
  if (req.method !== "POST" && !(isAuthorize && req.method === "GET")) {
    sendMethodNotAllowed(res, isAuthorize ? "GET, POST" : "POST");
    return true;
  }

  try {
    const body = req.method === "POST" ? await readBody(req) : "";
    if (url.pathname === "/register") {
      handleRegister(res, body);
      return true;
    }

    const apiKey = await getApiKey();
    if (!apiKey) {
      sendJson(res, 503, { error: "temporarily_unavailable", error_description: "No MCP API key is configured" });
      return true;
    }
    if (isAuthorize) {
      const submitted = req.method === "POST";
      handleAuthorize(res, submitted ? new URLSearchParams(body) : url.searchParams, submitted, resource, apiKey);
    } else {
      handleToken(res, new URLSearchParams(body), resource, apiKey);
    }
  } catch (error) {
    if (!(error instanceof BodyTooLargeError)) throw error;
    res.setHeader("Connection", "close");
    sendJson(res, 413, { error: "invalid_request", error_description: error.message });
  }
  return true;
}
