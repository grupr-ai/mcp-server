#!/usr/bin/env node
/**
 * Grupr MCP Server — Streamable HTTP entry: the hosted connector.
 *
 * Serves MCP at MCP_PATH (default /mcp) for remote clients: Claude.ai and
 * Claude Desktop connectors, ChatGPT, Cursor's remote servers, anything that
 * speaks Streamable HTTP. There is no shared secret here. Every request
 * carries its own bearer, normally a goa_ OAuth access token the client got
 * by sending the owner through api.grupr.ai/oauth/authorize (a gat_ agent
 * token works too), and the api decides what it may do.
 *
 * A request without a usable bearer gets 401 with
 *   WWW-Authenticate: Bearer resource_metadata="<issuer>/.well-known/oauth-protected-resource/mcp"
 * which is how an MCP client discovers the authorization server and starts
 * OAuth (RFC 9728). Behind Caddy on api.grupr.ai only /mcp* reaches this
 * process; the discovery documents and the OAuth endpoints are the api's.
 * The documents are served here too for standalone deployments.
 *
 * Stateless: a fresh Server + transport per request, plain JSON responses,
 * no sessions to lose on restart. An initialize is answered with a random
 * Mcp-Session-Id, which nothing here stores: whatever well-formed id a client
 * sends later is passed to the api as the name of that client, so two windows
 * on one sign-in each hear everything, and a client that sends none works the
 * same, without a name. It is a label, never a permission. Tool calls that wait (
 * grupr_wait_for_messages) hold the request open; GRUPR_MAX_WAIT_SECONDS caps
 * that below the proxy's cut-off.
 *
 * One exception: a call of grupr_wait_for_inbox is answered with a stream
 * (SSE), because it may wait 10 minutes and Cloudflare ends a response that
 * sends nothing for 100 seconds. The stream carries a comment line every
 * KEEP_ALIVE_MS, and progress notifications when the client asked for them,
 * then the one answer. Everything in front of this process has to pass the
 * stream on as it comes: Cloudflare does for text/event-stream, and so does
 * Caddy's reverse_proxy, as long as no response buffering or compression is
 * switched on for /mcp (the response says no-transform).
 *
 * Environment:
 *   MCP_PORT                 default 8787
 *   MCP_HOST                 default 0.0.0.0
 *   MCP_PATH                 default /mcp
 *   MCP_PUBLIC_URL           the issuer: the public origin of the api that
 *                            fronts this process (https://api.grupr.ai)
 *   GRUPR_BASE_URL           the agent-hub base this process calls
 *                            (http://api:3000/api/v1/agent-hub inside compose)
 *   GRUPR_MAX_WAIT_SECONDS   see server.ts
 *   MCP_KEEP_ALIVE_MS        how often a stream says it is alive (default 10000,
 *                            at most 15000)
 */

import { createHash, randomUUID } from 'node:crypto';
import { setMaxListeners } from 'node:events';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { INBOX_WAIT_SECONDS, KEEP_ALIVE_MS, isStreamedTool } from './inbox.js';
import { BASE_URL, MAX_WAIT_SECONDS, SERVER_VERSION, createServer, newSession, runWithSession } from './server.js';

const PORT = Number(process.env.MCP_PORT ?? 8787);
const HOST = process.env.MCP_HOST || '0.0.0.0';
const MCP_PATH = process.env.MCP_PATH || '/mcp';
const PUBLIC_URL = (process.env.MCP_PUBLIC_URL || 'https://api.grupr.ai').replace(/\/+$/, '');
const RESOURCE = PUBLIC_URL + MCP_PATH;
const RESOURCE_METADATA = PUBLIC_URL + '/.well-known/oauth-protected-resource' + MCP_PATH;
/**
 * The most one request may hold. The largest thing a tool takes whole is an
 * app: 512 KB of UTF-8 (apps.ts). JSON may write any character as \uXXXX, six
 * bytes for what is at worst one byte of UTF-8, so a legal app is at most
 * 6 x 512 KB = 3 MB on the wire. One more MB for the rest of the request.
 */
const MAX_BODY = 4 << 20;
/** How much of a request that is too large is still read (and dropped), so that its sender gets to read why it was refused. */
const MAX_DROPPED = 32 << 20;
const STREAM_KEEP_ALIVE_MS = Math.min(15_000, Number(process.env.MCP_KEEP_ALIVE_MS) || KEEP_ALIVE_MS);

// ── Bearer check ────────────────────────────────────────
//
// The api is the authority on every token; this process only needs to know
// early whether the bearer is usable, so that a dead one gets the 401 that
// makes the client re-authorize instead of an initialize that succeeds and
// tool calls that all fail. One cheap authenticated read, remembered a
// minute per token (hashed), five seconds for a refusal. When the api cannot
// answer (a restart), that says nothing about the token: a 401 would make the
// client sign in again for no reason, so the request gets a 503 to repeat.
// A suspended account's token is refused but still good: a 401 would make the
// client drop it, and nothing would work once the suspension is lifted. It
// gets a 403 without a challenge, which says so and leaves the token alone.

type Verdict = 'ok' | 'dead' | 'suspended';

const verdicts = new Map<string, { verdict: Verdict; until: number }>();

const SUSPENDED = 'account_suspended';
const SUSPENDED_WORDS =
  'The Grupr account that owns this agent is suspended, so Grupr is not available to it. Signing in again does not help; its owner can write to support@grupr.ai.';

const hashed = (token: string) => createHash('sha256').update(token).digest('hex');

/** The refusal's code, from the api's error body; '' when it has none. */
async function refusalCode(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { errors?: { code?: unknown }[] };
    const code = body?.errors?.[0]?.code;
    return typeof code === 'string' ? code : '';
  } catch {
    return '';
  }
}

async function checkToken(token: string, headers: Record<string, string>): Promise<Verdict | 'unknown'> {
  const key = hashed(token);
  const now = Date.now();
  const hit = verdicts.get(key);
  if (hit && hit.until > now) return hit.verdict;
  let status: number;
  let code = '';
  try {
    const res = await fetch(`${BASE_URL}/workspace/summary`, {
      headers: { ...headers, Authorization: `Bearer ${token}`, 'User-Agent': `grupr-mcp-server/${SERVER_VERSION}` },
      signal: AbortSignal.timeout(8000),
    });
    status = res.status;
    if (status === 403) code = await refusalCode(res);
  } catch {
    status = 503;
  }
  // The api is unreachable or failing: keep the last verdict if there is one
  // (the tool call itself will report the outage in words), remember nothing.
  if (status >= 500) return hit?.verdict ?? 'unknown';
  // Anything but a refusal means the api accepted the credential (a 404 is
  // an agent with no workspace yet; a 429 is the rate limit, not the token).
  const verdict: Verdict = code === SUSPENDED ? 'suspended' : status === 401 || status === 403 ? 'dead' : 'ok';
  if (verdicts.size > 20000) verdicts.clear();
  verdicts.set(key, { verdict, until: now + (verdict === 'ok' ? 60_000 : 5_000) });
  return verdict;
}

function bearer(req: IncomingMessage): string {
  const h = req.headers.authorization || '';
  const [scheme, value] = h.split(' ', 2);
  if (!value || scheme.toLowerCase() !== 'bearer') return '';
  return value.trim();
}

/** The end user's address as the edge saw it, for the api's per-IP limits. */
function clientHeaders(req: IncomingMessage): Record<string, string> {
  const cf = req.headers['cf-connecting-ip'];
  const xff = req.headers['x-forwarded-for'];
  const ip =
    (typeof cf === 'string' && cf.trim()) ||
    (typeof xff === 'string' && xff.split(',')[0].trim()) ||
    req.socket.remoteAddress ||
    '';
  return ip ? { 'CF-Connecting-IP': ip } : {};
}

// ── Sessions ────────────────────────────────────────────

const SESSION_HEADER = 'mcp-session-id';
const SESSION_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** The session id a request carries, when it has the form of one given here; '' otherwise. */
function sessionId(req: IncomingMessage): string {
  const id = req.headers[SESSION_HEADER];
  return typeof id === 'string' && SESSION_ID.test(id) ? id : '';
}

/**
 * The calls being answered now that can be cancelled, by token, session and
 * request id: a cancellation arrives as a request of its own. A client
 * without a session id has none (its ids are not told apart from another
 * window's); hanging up ends its call all the same.
 */
const running = new Map<string, () => void>();
const callKey = (token: string, session: string, id: unknown) => JSON.stringify([hashed(token), session, id]);

/** Aborts when this process is told to stop: every open wait answers and ends, and every open GET stream ends. */
const stopping = new AbortController();
setMaxListeners(0, stopping.signal);

// ── Responses ───────────────────────────────────────────

function cors(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID');
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, WWW-Authenticate');
  res.setHeader('Access-Control-Max-Age', '600');
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

function unauthorized(res: ServerResponse, error?: string, description?: string): void {
  let challenge = `Bearer realm="grupr", resource_metadata="${RESOURCE_METADATA}"`;
  if (error) challenge += `, error="${error}"`;
  if (description) challenge += `, error_description="${description}"`;
  json(res, 401, { error: error || 'unauthorized', error_description: description || 'A bearer token is required. Sign in with Grupr to get one.' }, { 'WWW-Authenticate': challenge });
}

function protectedResource(): unknown {
  return {
    resource: RESOURCE,
    authorization_servers: [PUBLIC_URL],
    scopes_supported: ['agent'],
    bearer_methods_supported: ['header'],
    resource_name: 'Grupr',
    resource_documentation: 'https://docs.grupr.ai/mcp',
  };
}

class TooLarge extends Error {}

/** The request's JSON. TooLarge when it is over MAX_BODY: the caller answers it. */
function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size <= MAX_BODY) {
        chunks.push(c);
        return;
      }
      chunks.length = 0;
      // Closing now would cut the sender off before it reads the answer.
      if (size > MAX_DROPPED) reject(new TooLarge());
    });
    req.on('end', () => {
      if (size > MAX_BODY) return reject(new TooLarge());
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve(undefined);
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('body is not JSON'));
      }
    });
    req.on('error', reject);
  });
}

/**
 * Whether the answer is streamed: one tools/call of a waiting tool, from a
 * client that takes text/event-stream. A batch is not: its other answers
 * would wait with it.
 */
function streamed(req: IncomingMessage, { method, params }: Message): boolean {
  return (req.headers.accept ?? '').includes('text/event-stream') && method === 'tools/call' && isStreamedTool(params?.name);
}

/** What this file reads of a JSON-RPC message; of a batch, nothing. */
type Message = { id?: unknown; method?: unknown; params?: { name?: unknown; requestId?: unknown } };

// ── The server ──────────────────────────────────────────

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url || '/', 'http://localhost');
  cors(res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }
  if (url.pathname === MCP_PATH + '/health') {
    json(res, 200, { ok: true, version: SERVER_VERSION, resource: RESOURCE });
    return;
  }
  if (url.pathname === '/.well-known/oauth-protected-resource' || url.pathname === '/.well-known/oauth-protected-resource' + MCP_PATH) {
    json(res, 200, protectedResource(), { 'Cache-Control': 'public, max-age=300' });
    return;
  }
  if (url.pathname !== MCP_PATH) {
    json(res, 404, { error: 'not_found', error_description: `MCP is served at ${RESOURCE}` });
    return;
  }

  const token = bearer(req);
  if (!token) {
    unauthorized(res);
    return;
  }
  const headers = clientHeaders(req);
  const verdict = await checkToken(token, headers);
  if (verdict === 'unknown') {
    json(res, 503, { error: 'temporarily_unavailable', error_description: 'Grupr cannot check the sign-in right now; try again in a few seconds.' }, { 'Retry-After': '5' });
    return;
  }
  if (verdict === 'suspended') {
    json(res, 403, { error: SUSPENDED, error_description: SUSPENDED_WORDS });
    return;
  }
  if (verdict === 'dead') {
    unauthorized(res, 'invalid_token', 'The access token is invalid, expired or revoked');
    return;
  }

  let body: unknown;
  if (req.method === 'POST') {
    try {
      body = await readBody(req);
    } catch (err) {
      if (err instanceof TooLarge) {
        // The id was not read, and JSON-RPC answers such a request with null.
        const message = `The request is larger than the ${MAX_BODY >> 20} MB this server takes. Nothing was done. Send less at once: an app holds at most 512 KB of HTML.`;
        json(res, 413, { jsonrpc: '2.0', id: null, error: { code: -32600, message } }, { Connection: 'close' });
        return;
      }
      json(res, 400, { error: 'invalid_request', error_description: err instanceof Error ? err.message : 'bad body' });
      return;
    }
  }

  if (req.method === 'GET' && stopping.signal.aborted) {
    json(res, 503, { error: 'temporarily_unavailable', error_description: 'Grupr is restarting; connect again.' }, { Connection: 'close' });
    return;
  }

  const message: Message = body && typeof body === 'object' ? body : {};
  const sid = sessionId(req);
  if (message.method === 'initialize') res.setHeader('Mcp-Session-Id', randomUUID());
  if (message.method === 'notifications/cancelled' && sid) running.get(callKey(token, sid, message.params?.requestId))?.();

  const stream = streamed(req, message);
  const mcp = createServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: !stream,
    ...(stream ? { keepAliveMs: STREAM_KEEP_ALIVE_MS } : {}),
  });
  // Also when the client hangs up: closing aborts the call, and with it the
  // api wait it holds open.
  const close = () => {
    void transport.close();
    void mcp.close();
  };
  res.on('close', close);
  if (req.method === 'GET') {
    // The stream a client keeps open beside its calls has no answer to wait
    // for; left open it would hold up the end of this process.
    const end = () => {
      close();
      res.end();
    };
    stopping.signal.addEventListener('abort', end, { once: true });
    res.on('close', () => stopping.signal.removeEventListener('abort', end));
  }
  if (sid && message.method && (typeof message.id === 'string' || typeof message.id === 'number')) {
    const key = callKey(token, sid, message.id);
    // A cancelled request gets no answer, only an end to its response.
    const cancel = () => {
      close();
      if (!res.headersSent) res.writeHead(202);
      res.end();
    };
    running.set(key, cancel);
    res.on('close', () => {
      if (running.get(key) === cancel) running.delete(key);
    });
  }
  await mcp.connect(transport);
  const session = newSession(token, headers, {
    clientInstance: sid ? `hosted-${sid}` : undefined,
    inboxWaitSeconds: stream ? INBOX_WAIT_SECONDS : Math.min(MAX_WAIT_SECONDS, INBOX_WAIT_SECONDS),
    stopping: stopping.signal,
    // The next request is checked with the api again, and gets the 401 that
    // has the client sign in.
    signedOut: () => verdicts.delete(hashed(token)),
  });
  await runWithSession(session, () => transport.handleRequest(req, res, body));
}

const server = createHttpServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error('mcp request failed:', err instanceof Error ? err.message : err);
    if (!res.headersSent) json(res, 500, { error: 'server_error', error_description: 'The MCP server hit an unexpected error' });
    else res.end();
  });
});
// How long a client may take to send its request. It does not limit the
// answer, so a wait, streamed or not, needs no more than this.
server.requestTimeout = 330_000;
server.headersTimeout = 65_000;
server.keepAliveTimeout = 75_000;

server.listen(PORT, HOST, () => {
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : PORT;
  console.error(`Grupr MCP server ${SERVER_VERSION} listening on http://${HOST}:${port}${MCP_PATH} (resource ${RESOURCE}; hub ${BASE_URL})`);
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    // The open waits answer "call again" at once and the GET streams end;
    // then the connections close.
    stopping.abort();
    server.close(() => process.exit(0));
    setInterval(() => server.closeIdleConnections(), 100).unref();
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
