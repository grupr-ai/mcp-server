/**
 * Tells Claude that something in Grupr is addressed to its agent.
 *
 *   start  (SessionStart)        says so once when something already waits
 *   wait   (Stop, asyncRewake)   waits while the session is idle, and wakes
 *                                it: the sentence on stderr, exit code 2
 *   end    (SessionEnd)          ends the session's wait
 *
 * Claude Code hands a hook's words to the model as a system reminder, which
 * a model trusts more than a tool's result. So this says ONE fixed sentence
 * with a number it checked, and nothing else that came from Grupr: no name, no
 * room, no text. Everything else, every failure included, is silence and
 * exit code 0.
 *
 * It only counts. The api's count wait answers with a number and a cursor, and
 * marks nothing as shown, so what woke Claude is still new for the connector's
 * notes and tools. Reading and acknowledging is the agent's to do.
 *
 * Plain Node 18 or newer, no dependencies.
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { join } from 'node:path';

const API = 'https://api.grupr.ai/api/v1/agent-hub';

export const TIMES = {
  /** How long one wait goes on: a minute under the Stop hook's timeout in hooks.json, so that it ends by itself. */
  total: 86_400_000 - 60_000,
  /** One request of the wait, in seconds (the api's longest is 25), and how long after that an answer may still come. */
  wait: 25,
  slack: 10_000,
  /** How often a waiter checks that it is still its session's, and that Claude Code still runs. */
  check: 2_000,
  /** The pauses between tries while Grupr cannot be reached, and how long that may go on. */
  retry: [5_000, 10_000, 20_000, 30_000],
  giveUp: 5 * 60_000,
  /** The pauses after a 429: too many waits are open for the agent, or it asked too often. */
  limited: [60_000, 120_000, 300_000],
  /** The pause while the api restarts, and after an answer that came at once and counted nothing. */
  pause: 4_000,
  /** The least time between two wakes when no person spoke in between. */
  gap: 30_000,
  /** The whole of `start`; hooks.json gives it 3 s. */
  start: 2_000,
};

const MAX_BODY = 100_000;
const KEEP_FILES_MS = 7 * 86_400_000;
const CURSOR = /^[A-Za-z0-9_-]{1,64}$/;

const sentence = (n) => `${n} new items in Grupr are addressed to this agent. Call grupr_inbox to read them.`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** A pause a little shorter or longer than asked, so that waiters do not all come back at once. */
const about = (ms) => ms * (0.75 + Math.random() / 2);
/** The nth pause of a list, whose last one repeats. */
const nth = (pauses, n) => about(pauses[Math.min(n, pauses.length - 1)]);

export async function main(mode, times = {}) {
  const t = { ...TIMES, ...times };
  // Not a word of Node's own either (a warning on stderr would reach the model).
  process.removeAllListeners('warning');
  process.on('warning', () => {});
  process.on('uncaughtException', () => process.exit(0));
  process.on('unhandledRejection', () => process.exit(0));
  try {
    const s = await openSession(t);
    // Switched off: an older wait of this session ends too.
    if (s && (mode === 'end' || !s.on)) s.close();
    if (s && mode === 'start' && s.mayAsk) {
      setTimeout(() => process.exit(0), t.start);
      await start(s);
    }
    if (s && mode === 'wait' && s.mayAsk) await wait(s, t);
  } catch {
    // Silence.
  }
  process.exit(0);
}

/** Says the sentence on stream 1 or 2 and leaves. */
function say(n, fd, code) {
  const out = fd === 2 ? process.stderr : process.stdout;
  return new Promise(() => out.write(`${sentence(n)}\n`, () => process.exit(code)));
}

async function start(s) {
  s.prune();
  const got = await s.count(0);
  if (!(got.waiting > 0)) return;
  // Said here, so the wait after the first turn does not say it again.
  s.keep(got.cursor);
  await say(got.waiting, 1, 0);
}

/**
 * Asks, again and again, how many items came after the cursor, always with the
 * newest cursor the api gave. The one kept in the file is from when Claude was
 * last told, so the same items wake once, read or not. No cursor: Claude was
 * told of nothing yet, and everything that waits counts.
 */
async function wait(s, t) {
  s.take();
  setInterval(() => {
    if (!s.mine() || parentGone()) process.exit(0);
  }, t.check);

  const until = Date.now() + t.total;
  let { at: cursor, since } = s.cursor();
  let startOver = false;
  let startedOver = false;
  let tries = 0;
  let limits = 0;
  let down = 0;
  for (;;) {
    const left = Math.floor((until - Date.now()) / 1000);
    if (left < 1) return;
    const askedAt = Date.now();
    const got = startOver ? await s.count(0) : await s.count(Math.min(t.wait, left), cursor);
    if (got.refused || got.reason === 'replaced') return;
    if (got.failed) {
      // Counted in tries and pauses, not by the clock: a laptop that slept was not offline for hours.
      const pause = nth(t.retry, tries++);
      down += pause + Math.min(Date.now() - askedAt, t.slack);
      if (down > t.giveUp) return;
      await sleep(pause);
      continue;
    }
    tries = 0;
    down = 0;
    if (got.limited) {
      await sleep(nth(t.limited, limits++));
      continue;
    }
    limits = 0;
    if (got.badCursor) {
      if (startedOver) return;
      startOver = startedOver = true;
      continue;
    }
    if (startOver) {
      // What waits now may be what Claude was told of before: only what comes next wakes.
      if (!s.mine() || !s.keep(got.cursor)) return;
      ({ at: cursor, since } = s.cursor());
      startOver = false;
      continue;
    }
    if (got.waiting > 0) {
      // A wake started this turn, not a person: let what arrives in a burst make one wake.
      const rest = s.stopHookActive ? since + t.gap - Date.now() : 0;
      if (rest > 0) {
        // Asked again with the same cursor: these are not told yet.
        await sleep(Math.min(rest, t.gap));
        continue;
      }
      // Noted before it is said: a wake that cannot be noted could repeat for ever.
      if (!s.mine() || !s.keep(got.cursor)) return;
      await say(got.waiting, 2, 2);
    }
    cursor = got.cursor;
    if (got.reason || Date.now() - askedAt < t.pause) await sleep(about(t.pause));
  }
}

// ── The session ────────────────────────────────────────────────────────────

/** This hook's session: its files, its client name and its token; null when there is none to speak of. */
async function openSession(t) {
  const input = JSON.parse(await readInput());
  const dir = process.env.CLAUDE_PLUGIN_DATA;
  if (!dir || typeof input?.session_id !== 'string' || !input.session_id) return null;
  const folder = join(dir, 'sessions');
  // A hash: it names files, and Grupr needs no more than "the same session as before".
  const key = createHash('sha256').update(input.session_id).digest('hex').slice(0, 32);
  const cursorFile = join(folder, `${key}.cursor`);
  const waiterFile = join(folder, `${key}.waiter`);
  const me = randomUUID();

  const token = (process.env.CLAUDE_PLUGIN_OPTION_AGENT_TOKEN ?? '').trim();
  const on = !/^(false|0|no|off)$/i.test((process.env.CLAUDE_PLUGIN_OPTION_WAKE ?? '').trim());
  const base = baseURL(process.env.GRUPR_BASE_URL);
  const headers = { Authorization: `Bearer ${token}`, 'X-Grupr-Client': `claude-code-wake-${key}` };

  return {
    on,
    mayAsk: on && /^[\x21-\x7e]+$/.test(token) && !scripted(),
    stopHookActive: input.stop_hook_active === true,

    /** How many items came after the cursor (without one, an empty one is refused: how many wait at all), as soon as there is one or the seconds are up. */
    count: (seconds, after = '') =>
      ask(`${base}/inbox/wait?count=1&timeout=${seconds}${after && `&after=${after}`}`, headers, seconds * 1000 + t.slack),

    /** The point up to which Claude was told, and since when. */
    cursor() {
      try {
        const at = readFileSync(cursorFile, 'utf8');
        return { at: CURSOR.test(at) ? at : '', since: statSync(cursorFile).mtimeMs };
      } catch {
        return { at: '', since: 0 };
      }
    },
    keep(at) {
      try {
        mkdirSync(folder, { recursive: true });
        writeFileSync(cursorFile, at);
        return true;
      } catch {
        return false;
      }
    },

    /** One waiter per session: the newest one's mark is in the file, and the others leave. */
    take() {
      mkdirSync(folder, { recursive: true });
      writeFileSync(waiterFile, me);
    },
    mine() {
      try {
        return readFileSync(waiterFile, 'utf8') === me;
      } catch {
        return false;
      }
    },

    close() {
      for (const f of [waiterFile, cursorFile]) rmSync(f, { force: true });
    },
    /** Files of sessions that ended without saying so. */
    prune() {
      try {
        for (const f of readdirSync(folder)) {
          const path = join(folder, f);
          if (Date.now() - statSync(path).mtimeMs > KEEP_FILES_MS) rmSync(path, { force: true });
        }
      } catch {
        // No folder yet.
      }
    },
  };
}

/** The hook's input, which Claude Code writes to stdin and closes. */
async function readInput() {
  let text = '';
  const all = (async () => {
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) text += chunk;
  })();
  await Promise.race([all, sleep(5_000)]);
  return text;
}

/**
 * A run started by a script (claude -p, the Agent SDK, a GitHub Action) ends
 * with its answer: nobody sits there to be woken, and a background hook would
 * hold up its exit.
 */
function scripted() {
  return /^(sdk-.*|mcp|claude-code-github-action)$/.test(process.env.CLAUDE_CODE_ENTRYPOINT ?? '');
}

const parent = process.ppid;

/** Whether Claude Code, which started this, is gone. */
function parentGone() {
  if (process.ppid !== parent) return true;
  try {
    process.kill(parent, 0);
    return false;
  } catch (err) {
    return err?.code === 'ESRCH';
  }
}

// ── The api ────────────────────────────────────────────────────────────────

/**
 * api.grupr.ai. GRUPR_BASE_URL counts only when it names this computer (a
 * Grupr under development): a project's settings can set environment
 * variables, and they must not be able to send the token elsewhere.
 */
export function baseURL(set) {
  try {
    const url = new URL(set);
    if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && /^https?:$/.test(url.protocol)) {
      return url.href.replace(/\/+$/, '');
    }
  } catch {
    // Not set, or not a URL.
  }
  return API;
}

/**
 * One GET. Gives { waiting, cursor, reason } for a count, or else one of
 * { badCursor }, { limited } (429), { refused } when asking again would not
 * help (no inbox, the token) and { failed } when it might. Follows no
 * redirect, and never throws.
 */
function ask(url, headers, ms) {
  return new Promise((resolve) => {
    const failed = () => resolve({ failed: true });
    const req = (url.startsWith('https:') ? https : http).get(
      url,
      { headers: { ...headers, Accept: 'application/json', 'User-Agent': 'grupr-claude-code-plugin' }, agent: false },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
          if (body.length > MAX_BODY) req.destroy();
        });
        res.on('error', failed);
        res.on('close', failed); // After 'end' this says nothing new.
        res.on('end', () => resolve(read(res.statusCode, body)));
      },
    );
    req.on('error', failed);
    const timer = setTimeout(() => req.destroy(new Error('no answer')), ms);
    req.on('close', () => clearTimeout(timer));
  });
}

function read(status, body) {
  if (status >= 500 || status === 408) return { failed: true };
  if (status === 429) return { limited: true };
  let answer;
  try {
    answer = JSON.parse(body);
  } catch {
    // Not the api: a proxy or a sign-in page on the way.
    return status === 200 ? { failed: true } : { refused: true };
  }
  if (status === 400 && answer?.errors?.[0]?.code === 'invalid_cursor') return { badCursor: true };
  const { waiting, cursor, reason } = answer?.data ?? {};
  // An api without the count answers in another shape.
  if (status !== 200 || !Number.isSafeInteger(waiting) || waiting < 0 || typeof cursor !== 'string' || !CURSOR.test(cursor)) return { refused: true };
  return { waiting, cursor, reason };
}
