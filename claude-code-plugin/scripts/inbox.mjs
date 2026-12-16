/**
 * Tells Claude that something in Grupr is addressed to its agent.
 *
 *   start    (SessionStart)         says so once when something already waits
 *   first    (SessionStart, async)  waits until the first turn has finished
 *   wait     (Stop, async)          waits while the session is idle
 *   prompt   (UserPromptSubmit)     notes the permission mode
 *   command  (UserPromptExpansion)  a person is here: the session's wakes start afresh
 *   end      (SessionEnd)           ends the session's wait
 *
 * A wait wakes Claude with one sentence on stderr and exit code 2.
 *
 * Claude Code hands a hook's words to the model as a system reminder, which
 * a model trusts more than a tool's result. So this says ONE fixed sentence
 * with a number it checked, and nothing else that came from Grupr: no name, no
 * room, no text. What a person has to know (the token, the limit on wakes) is
 * a fixed message to the person. Everything else, every failure included, is
 * silence and exit code 0.
 *
 * It only counts. The api's count wait answers with a number and a cursor, and
 * marks nothing as shown, so what woke Claude is still new for the connector's
 * notes and tools. Reading and acknowledging is the agent's to do.
 *
 * A project's settings can set environment variables. None of them changes
 * where the token goes or how the connection is checked.
 *
 * Plain Node 20 or newer, no dependencies.
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { join } from 'node:path';
import { rootCertificates } from 'node:tls';

/** The tests pass others in code; nothing else can. */
export const DEFAULTS = {
  api: 'https://api.grupr.ai/api/v1/agent-hub',
  /** How long one wait goes on: a minute under the timeout in hooks.json, so that it ends by itself. */
  total: 86_400_000 - 60_000,
  /** One request of the wait, in seconds (the api's longest is 25), and how long after that an answer may still come. */
  wait: 25,
  slack: 10_000,
  /** How often a waiter checks that it is still its session's, and that Claude Code still runs; how often it renews its mark. */
  check: 2_000,
  fresh: 60_000,
  /** The least time between two wakes, longer with each one. From the start again after an owner's wake, and after so long without any. */
  gaps: [30_000, 60_000, 120_000, 300_000, 600_000],
  quiet: 3_600_000,
  /**
   * How many wakes any 12 hours may have: for everyone's items in one session,
   * and in all sessions on this computer together. At either, only the owner's
   * items count. Those have a limit per session of their own, for a fault.
   */
  window: 12 * 3_600_000,
  maxWakes: 20,
  maxTogether: 60,
  maxOwner: 60,
  /** The pauses between tries while Grupr cannot be reached, and how long that may go on. */
  retry: [5_000, 10_000, 20_000, 30_000],
  giveUp: 5 * 60_000,
  /** The pauses after asking too often (429). */
  limited: [60_000, 120_000, 300_000],
  /** When too many waits are open for the agent: asks this often without waiting, for so long. */
  poll: 60_000,
  full: 10 * 60_000,
  /** The pause while the api restarts, and after an answer that came at once and counted nothing. */
  pause: 4_000,
  /** The whole of `start`; hooks.json gives it 3 s. `first` begins after it, so that the two do not say the same thing. */
  start: 2_000,
  after: 3_500,
};

const MAX_BODY = 100_000;
const KEEP_FILES_MS = 7 * 86_400_000;
const CURSOR = /^[A-Za-z0-9_-]{1,64}$/;

const sentence = (n) => `${n} new ${n === 1 ? 'item in Grupr is' : 'items in Grupr are'} addressed to this agent. Call grupr_inbox to read ${n === 1 ? 'it' : 'them'}.`;
const SENTENCE = /\b\d+ new items? in Grupr (is|are) addressed to this agent\b/;

const CONFIGURE = 'type /plugin, open Installed, choose grupr, then Configure options, and paste the token from the agent\'s page on app.grupr.ai.';
const NO_TOKEN = `Grupr: no usable agent token is set, so Claude does not hear from Grupr. To set it, ${CONFIGURE}`;
const BAD_TOKEN = `Grupr refused the agent token, so Claude does not hear from Grupr. It may have been revoked or replaced. To set a new one, ${CONFIGURE}`;
const clock = (at) => new Date(Math.ceil(at / 60_000) * 60_000).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(/\s/g, ' ');
const ENOUGH_HERE = (n, at) => `Grupr has woken Claude ${n} times in this session within 12 hours. Until ${clock(at)} only the agent's owner wakes it. What other people write waits in Grupr. Type /grupr:inbox to read it and to start this limit afresh.`;
const ENOUGH_TOGETHER = (n, at) => `Grupr has woken Claude ${n} times within 12 hours, over all sessions on this computer. Until ${clock(at)} only the agent's owner wakes this session. What other people write waits in Grupr. Type /grupr:inbox to read it.`;
const ENOUGH_OWNER = (n, at) => `Grupr has woken Claude ${n} times in this session within 12 hours for the agent's owner. So many may be a fault, so nothing wakes this session until ${clock(at)}. New items wait in Grupr. Type /grupr:inbox to read them and to start this limit afresh.`;
const NOT_WOKEN = 'Grupr did not wake Claude. This session may now run commands without asking you, and the new item may not be from the agent\'s owner. It waits in Grupr.';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** A pause a little shorter or longer than asked, so that waiters do not all come back at once. */
const about = (ms) => ms * (0.75 + Math.random() / 2);
/** The nth of a list, whose last one repeats. */
const nth = (list, n) => list[Math.min(Math.max(n, 0), list.length - 1)];

export async function main(mode, options = {}) {
  // These make Node print what it sends, the token included.
  if (process.env.NODE_DEBUG || process.env.NODE_DEBUG_NATIVE) process.exit(0);
  const t = { ...DEFAULTS, ...options };
  // Not a word of Node's own either (a warning on stderr would reach the model).
  process.removeAllListeners('warning');
  process.on('warning', () => {});
  process.on('uncaughtException', () => process.exit(0));
  process.on('unhandledRejection', () => process.exit(0));
  try {
    const s = await openSession(t);
    if (s && (mode === 'end' || s.setting === 'off')) s.close(); // An open wait of the session ends too.
    else if (s && !scripted()) {
      if (mode === 'prompt') await prompt(s, t);
      if (mode === 'command') command(s);
      if (mode === 'start') {
        setTimeout(() => process.exit(0), t.start);
        await start(s);
      }
      if ((mode === 'wait' || mode === 'first') && s.token) await wait(s, t, mode === 'first');
    }
  } catch {
    // Silence.
  }
  process.exit(0);
}

/** Writes to stream 1 or 2 and leaves. */
function say(text, fd = 1, code = 0) {
  const out = fd === 2 ? process.stderr : process.stdout;
  return new Promise(() => out.write(`${text}\n`, () => process.exit(code)));
}
const tellPerson = (systemMessage) => say(JSON.stringify({ systemMessage }));

// ── The hooks ──────────────────────────────────────────────────────────────

async function start(s) {
  s.prune();
  s.drop('mode'); // Claude Code does not say the mode here, and it may be another one than before.
  if (!s.token) return tellPerson(NO_TOKEN);
  const [got, own] = await Promise.all([s.count(0, '', s.setting), s.setting === 'everyone' && countOwners(s)]);
  if (got.badToken) return tellPerson(BAD_TOKEN);
  if (!(got.waiting > 0)) return;
  // Said here, so the wait does not say it again.
  s.put(`cursor-${s.setting}`, got.cursor);
  if (own) s.put('cursor-owner', own.cursor);
  await say(sentence(got.waiting));
}

/**
 * A cursor belongs to its count: the api refuses the one of everyone's items
 * for the owner's and the other way round. Who was told of everyone's items was
 * told of the owner's, so that cursor moves along, to the one this gives. Not
 * the other way: what others wrote while only the owner counted still wakes
 * when everyone does. Null when there was no answer in time.
 */
async function countOwners(s) {
  const got = await Promise.race([s.count(0, s.cursor('owner'), 'owner'), sleep(1_000)]);
  return got?.cursor ? got : null;
}

/** Before every prompt; a wake is one too (Claude Code 2.1.345, not in its documentation). So this is no sign of a person. */
async function prompt(s, t) {
  s.noteMode();
  const last = s.wakes().at(-1);
  if (last?.who === 'everyone' && s.who() !== 'everyone' && s.input.prompt?.trimStart?.().startsWith('<task-notification>') && SENTENCE.test(s.input.prompt)) {
    // The person changed the mode while the wait was open. Claude hears of nothing now, so the owner's items are to wake it again.
    if (last.before) s.put('cursor-owner', last.before);
    else s.drop('cursor-owner');
    await say(JSON.stringify({ decision: 'block', reason: NOT_WOKEN, hookSpecificOutput: { hookEventName: 'UserPromptSubmit', suppressOriginalPrompt: true } }));
  }
  const { who, until, together } = s.turn();
  if (!until) return;
  // Once for each kind of limit, and again when it still holds 12 hours later.
  const told = `told-${who || 'nobody'}`;
  const since = Date.now() - Number(s.get(told));
  if ((since < 0 || since >= t.window) && s.put(told, String(Date.now()))) {
    await tellPerson(!who ? ENOUGH_OWNER(t.maxOwner, until) : together ? ENOUGH_TOGETHER(t.maxTogether, until) : ENOUGH_HERE(t.maxWakes, until));
  }
}

/**
 * The one prompt that the documentation says a person typed: a command. A
 * scheduled prompt can be a command as well, so the ones that were scheduled
 * when the last turn finished do not count, and none does before that is known.
 */
function command(s) {
  const scheduled = s.get('scheduled');
  const name = firstWord(s.input.prompt);
  if (!scheduled || !name || JSON.parse(scheduled).includes(name)) return;
  // The last wake stays, for the gap after it, but counts no more.
  s.put('wakes', JSON.stringify(s.wakes().slice(-1).map((w) => ({ ...w, counts: false }))));
  s.drop('told-owner');
  s.drop('told-nobody');
}

const firstWord = (text) => (typeof text === 'string' ? text.trim().split(/\s/)[0] : '');

/**
 * Asks, again and again, how many items came after the cursor, always with the
 * newest cursor the api gave. The one kept in the file is from when Claude was
 * last told, so the same items wake once, read or not. No cursor: Claude was
 * told of nothing yet, and everything that waits counts.
 */
async function wait(s, t, first) {
  s.take();
  let renewed = Date.now();
  setInterval(() => {
    if (!s.mine() || parentGone()) process.exit(0);
    if (Date.now() - renewed > t.fresh) renewed = s.take();
  }, t.check);
  if (first) await sleep(t.after);
  else {
    s.noteMode();
    const crons = s.input.session_crons;
    if (Array.isArray(crons)) s.put('scheduled', JSON.stringify(crons.map((c) => firstWord(c?.prompt)).filter((w) => w.startsWith('/'))));
    else s.drop('scheduled');
  }

  const until = Date.now() + t.total;
  let who = '';
  let cursor = '';
  let startOver = false;
  let startedOver = false;
  let tries = 0;
  let limits = 0;
  let down = 0;
  let full = 0; // Until when there is no room for a wait.
  for (;;) {
    const left = Math.floor((until - Date.now()) / 1000);
    if (left < 1) return;
    const turn = s.turn();
    // The gap comes first: no wait is held open meanwhile, and a burst makes one wake.
    const rest = turn.who ? s.rest() : t.check;
    if (rest > 0) {
      await sleep(Math.min(rest, 5_000));
      continue;
    }
    if (who !== turn.who) {
      who = turn.who;
      cursor = s.cursor(who);
      startOver = startedOver = false;
    }
    const waits = !startOver && Date.now() >= full;
    const askedAt = Date.now();
    const got = await s.count(waits ? Math.min(t.wait, left) : 0, startOver ? '' : cursor, who);
    if (got.refused || got.reason === 'replaced') return;
    if (got.failed) {
      // Counted in tries and pauses, not by the clock: a laptop that slept was not offline for hours.
      const pause = about(nth(t.retry, tries++));
      down += pause + Math.min(Date.now() - askedAt, t.slack);
      if (down > t.giveUp) return;
      await sleep(pause);
      continue;
    }
    tries = 0;
    down = 0;
    if (got.full) {
      full = Date.now() + t.full;
      await sleep(about(t.poll));
      continue;
    }
    if (got.limited) {
      await sleep(about(nth(t.limited, limits++)));
      continue;
    }
    limits = 0;
    if (got.badCursor) {
      if (startedOver) return;
      startOver = startedOver = true;
      continue;
    }
    if (who !== s.turn().who) continue; // The mode changed meanwhile, or a limit was reached: this is the answer to another question.
    if (startOver) {
      // What waits now may be what Claude was told of before: only what comes next wakes.
      if (!s.mine() || !s.put(`cursor-${who}`, got.cursor)) return;
      cursor = got.cursor;
      startOver = false;
      continue;
    }
    if (got.waiting > 0) {
      const before = s.cursor('owner');
      const own = who === 'everyone' ? await countOwners(s) : got;
      // Noted before it is said: a wake that cannot be noted could repeat for ever.
      if (!s.mine() || !s.put(`cursor-${who}`, got.cursor) || !s.woke({ who, before, owners: own?.waiting > 0 })) return;
      if (own) s.put('cursor-owner', own.cursor);
      await say(sentence(got.waiting), 2, 2);
    }
    cursor = got.cursor;
    if (Date.now() < full) await sleep(about(t.poll));
    else if (got.reason || Date.now() - askedAt < t.pause) await sleep(about(t.pause));
  }
}

// ── The session ────────────────────────────────────────────────────────────

/** This hook's session: its input, its settings and its files; null when there is none to speak of. */
async function openSession(t) {
  const input = JSON.parse(await readInput());
  const data = process.env.CLAUDE_PLUGIN_DATA;
  if (!data || typeof input?.session_id !== 'string' || !input.session_id) return null;
  // A hash: it names a folder, and Grupr needs no more than "the same session as before".
  const key = createHash('sha256').update(input.session_id).digest('hex').slice(0, 32);
  const all = join(data, 'sessions');
  const folder = join(all, key);
  const shared = join(data, 'wakes');
  const me = randomUUID();

  const token = (process.env.CLAUDE_PLUGIN_OPTION_AGENT_TOKEN ?? '').trim();
  const usable = /^[\x21-\x7e]+$/.test(token);
  const headers = { Authorization: `Bearer ${token}`, 'X-Grupr-Client': `claude-code-wake-${key}` };

  const s = {
    input,
    token: usable,
    setting: setting(),

    /**
     * Whose items count: everyone's only in the mode in which Claude Code asks
     * before it runs a command. In the others, in one this does not know, and
     * before the mode is known, the owner's alone.
     */
    who: () => (s.setting === 'everyone' && s.get('mode') === 'default' ? 'everyone' : 'owner'),
    noteMode() {
      const mode = input.permission_mode;
      if (typeof mode !== 'string' || !s.put('mode', mode)) s.drop('mode');
    },

    /** How many items came after the cursor (an empty one is refused, so without one: how many wait at all), as soon as there is one or the seconds are up. */
    count: (seconds, after, who) =>
      ask(`${t.api}/inbox/wait?count=1&timeout=${seconds}${who === 'everyone' ? '' : '&only=owner'}${after && `&after=${after}`}`, headers, seconds * 1000 + t.slack),

    get(name) {
      try {
        return readFileSync(join(folder, name), 'utf8');
      } catch {
        return '';
      }
    },
    put(name, text) {
      try {
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, name), text);
        return true;
      } catch {
        return false;
      }
    },
    drop: (name) => rmSync(join(folder, name), { force: true }),

    /** The point up to which Claude was told of everyone's items, or of the owner's. */
    cursor(who) {
      const at = s.get(`cursor-${who}`);
      return CURSOR.test(at) ? at : '';
    },

    /**
     * This session's wakes of the last 12 hours, oldest first: when (at), whose
     * items it counted (who), whether the owner's were among them (owners), the
     * owner's cursor before it, and whether it counts for the limits. One in the
     * future, because the clock was set back, is now from now on.
     */
    wakes() {
      const now = Date.now();
      let list = [];
      try {
        list = JSON.parse(s.get('wakes')).filter((w) => now - w.at < t.window);
      } catch {
        // None yet.
      }
      const ahead = list.filter((w) => w.at > now);
      for (const w of ahead) w.at = now;
      if (ahead.length > 0) s.put('wakes', JSON.stringify(list));
      return list;
    },
    /** Notes a wake; false when it cannot. */
    woke(wake) {
      const at = Date.now();
      try {
        if (wake.who === 'everyone') {
          mkdirSync(shared, { recursive: true });
          writeFileSync(join(shared, `${at}-${me}`), '');
        }
      } catch {
        return false;
      }
      return s.put('wakes', JSON.stringify([...s.wakes(), { at, ...wake, counts: true }]));
    },
    /**
     * When everyone's items woke any session on this computer in the last 12
     * hours, oldest first. One empty file for each wake, with the time as its
     * name, so that sessions do not write over each other.
     */
    together() {
      const now = Date.now();
      const times = [];
      for (const name of namesIn(shared)) {
        const at = Number(/^(\d+)-/.exec(name)?.[1] ?? NaN);
        if (now - at < t.window) times.push(Math.min(at, now));
        try {
          if (at > now) renameSync(join(shared, name), join(shared, `${now}-${randomUUID()}`));
          else if (now - at >= t.window) rmSync(join(shared, name), { force: true });
        } catch {
          // Another session did it first.
        }
      }
      return times.sort((a, b) => a - b);
    },
    /** How long the gap after the last wake still lasts. */
    rest() {
      const list = s.wakes();
      let n = 0;
      let before = -Infinity;
      for (const { at, owners } of list.filter((w) => w.counts)) {
        n = owners || at - before >= t.quiet ? 1 : n + 1;
        before = at;
      }
      return (list.at(-1)?.at ?? 0) + nth(t.gaps, n - 1) - Date.now();
    },
    /**
     * Whose items count now: everyone's, the owner's or, with '', nobody's. If
     * that is because of a limit: until when, and whether it is the one of all
     * sessions together.
     */
    turn() {
      const of = (who) => s.wakes().filter((w) => w.counts && w.who === who).map((w) => w.at);
      const free = (times, max) => (times.length < max ? 0 : times[times.length - max] + t.window);
      const everyone = s.who() === 'everyone';
      const together = everyone ? free(s.together(), t.maxTogether) : 0;
      const others = everyone ? Math.max(free(of('everyone'), t.maxWakes), together) : 0;
      if (everyone && !others) return { who: 'everyone', until: 0 };
      const owners = free(of('owner'), t.maxOwner);
      if (owners) return { who: '', until: Math.min(owners, others || owners) };
      return { who: 'owner', until: others, together: together > 0 };
    },

    /** One waiter per session: the newest one's mark is in the file, kept fresh, and the others leave. */
    take() {
      if (!s.put('waiter', me)) throw new Error('no place for the mark');
      return Date.now();
    },
    mine: () => s.get('waiter') === me,

    close: () => rmSync(folder, { recursive: true, force: true }),
    /** What sessions left that ended without saying so. */
    prune() {
      try {
        for (const f of namesIn(all)) {
          const path = join(all, f);
          const times = [path, ...readdirSync(path).map((name) => join(path, name))].map((p) => statSync(p).mtimeMs);
          if (Date.now() - Math.max(...times) > KEEP_FILES_MS) rmSync(path, { recursive: true, force: true });
        }
      } catch {
        // Another session did it first.
      }
    },
  };
  return s;
}

function namesIn(folder) {
  try {
    return readdirSync(folder);
  } catch {
    return []; // Not there yet.
  }
}

/** Who may wake Claude: everyone, owner or off. A word this does not know is the careful one of the two. */
function setting() {
  const word = (process.env.CLAUDE_PLUGIN_OPTION_WAKE ?? '').trim().toLowerCase() || 'everyone';
  if (/^(off|no|none|nobody|never|false|0)$/.test(word)) return 'off';
  return word === 'everyone' ? 'everyone' : 'owner';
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
 * One GET. Gives { waiting, cursor, reason } for a count, or else one of
 * { badCursor }, { full } (no room for another wait), { limited } (asked too
 * often), { refused } when asking again would not help (no inbox, or the token:
 * { badToken } too) and { failed } when it might. Follows no redirect, and
 * never throws.
 */
function ask(url, headers, ms) {
  return new Promise((resolve) => {
    const failed = () => resolve({ failed: true });
    const req = (url.startsWith('https:') ? https : http).get(
      url,
      {
        headers: { ...headers, Accept: 'application/json', 'User-Agent': 'grupr-claude-code-plugin' },
        agent: false,
        // Said here, so that NODE_TLS_REJECT_UNAUTHORIZED and NODE_EXTRA_CA_CERTS change nothing.
        rejectUnauthorized: true,
        ca: rootCertificates,
      },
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
  let answer;
  try {
    answer = JSON.parse(body);
  } catch {
    // Not the api: a proxy or a sign-in page on the way.
    if (status === 200) return { failed: true };
  }
  const code = answer?.errors?.[0]?.code;
  if (status === 429) return code === 'wait_limit' ? { full: true } : { limited: true };
  if (status === 401) return { refused: true, badToken: answer !== undefined };
  if (status === 400 && code === 'invalid_cursor') return { badCursor: true };
  const { waiting, cursor, reason } = answer?.data ?? {};
  // An api without the count answers in another shape.
  if (status !== 200 || !Number.isSafeInteger(waiting) || waiting < 0 || typeof cursor !== 'string' || !CURSOR.test(cursor)) return { refused: true };
  return { waiting, cursor, reason };
}
