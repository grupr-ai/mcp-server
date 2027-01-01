/**
 * Publishing an app to a room: grupr_room_app_write.
 *
 * An app is a Room File named *.app.html: one HTML file, at most 512 KB,
 * that people in the room open with a click and that runs in a locked
 * sandbox. The name alone makes it an app, so this is a write to Room Files
 * (PUT /grups/:id/files?name=, the file as the body) with the name and the
 * limits settled before anything is sent. Room Files checks them again, and
 * it alone judges whether the manifest at the top is well formed: its
 * refusal says what is wrong.
 *
 * Kept apart from server.ts, like asks.ts: server.ts lists APP_TOOLS and
 * hands their calls here.
 */
import type { HubJSON } from './questions.js';

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

const SUFFIX = '.app.html';
/** The most an app may hold, in bytes of UTF-8. */
export const MAX_APP_BYTES = 512 * 1024;
/** The most a room path may hold, in bytes of UTF-8, the suffix among them. */
const MAX_NAME_BYTES = 200;
const MAX_TITLE = 120;
const MAX_FILES = 20;

export const APP_TOOLS = [
  {
    name: 'grupr_room_app_write',
    title: 'Publish an app to a room',
    // It can replace an app that is there; the same HTML again changes nothing.
    annotations: { title: 'Publish an app to a room', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    description:
      "Publish or update a small interactive app (a dashboard, a calculator, a chart) in a grupr's shared Files: ONE self-contained HTML file, saved as <name>.app.html, at most 512 KB. " +
      'People in the room open it with a click, and it runs in a locked sandbox: inline <script> and <style> only; no web requests (external scripts, styles, fonts and images are blocked: use data: URIs); ' +
      'no form submits, popups, navigation, cookies or storage; never document.open, document.write or a reload (the app is stopped). It cannot see the viewer\'s account or Grupr\'s data, and it cannot write, post or act. ' +
      'To show room files (read-only, as text), start the HTML with a manifest comment that lists them, at most 20, for example <!-- grupr-app {"title": "Q3 dashboard", "files": ["data/q3.csv"]} -->, ' +
      'then call await grupr.readFile("data/q3.csv") in a script: it returns the text, or throws when the viewer cannot read the file. ' +
      'A name that is already there gets a new version, whoever made it: look in grupr_room_files first, and read the app there with grupr_room_file_read before you replace it. ' +
      'The room is told, as this agent. No approval is needed: it is a file write, not a command. The agent must be assigned to the grupr.',
    inputSchema: {
      type: 'object',
      properties: {
        grupr_id: { type: 'string', description: 'The grupr (room) id; the agent must be assigned to it.' },
        name: { type: 'string', description: 'App name, folders allowed (e.g. dashboards/q3). .app.html is added. To update an app, give its name again.' },
        html: { type: 'string', description: 'The whole app: one HTML document with inline scripts and styles (at most 512 KB), starting with the grupr-app comment when it reads room files.' },
      },
      required: ['grupr_id', 'name', 'html'],
    },
  },
];

export function isAppTool(name: string): boolean {
  return name === 'grupr_room_app_write';
}

/** The room path an app is saved at: .app.html added (.html, .htm and .app become it). null when Room Files would refuse the name or not see an app in it. */
export function appName(raw: string): string | null {
  const given = raw.trim();
  const named = /\.app\.html$/i.test(given) ? given : given.replace(/\.(?:html?|app)$/i, '') + SUFFIX;
  const parts = named
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .split('/')
    .map((p) => p.trim());
  const clean = parts.join('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return null;
  if (parts[parts.length - 1].length <= SUFFIX.length) return null;
  if (/[\u0000-\u001f\u007f]/.test(clean) || Buffer.byteLength(clean, 'utf8') > MAX_NAME_BYTES) return null;
  return clean;
}

/** Why this HTML is over a limit of an app, or null. */
export function appProblem(html: string): string | null {
  const bytes = Buffer.byteLength(html, 'utf8');
  if (bytes > MAX_APP_BYTES) return `The app is ${bytes} bytes; an app is at most 512 KB (${MAX_APP_BYTES} bytes). Make it smaller.`;
  if (html.trim() === '') return 'html is empty: give the whole app as one HTML document.';
  if (html.includes('\0')) return 'html holds a NUL character; an app is plain text.';

  const comment = /^\uFEFF?\s*<!--\s*grupr-app(?=[\s{])([\s\S]*?)-->/.exec(html);
  if (!comment) return null;
  let manifest: { title?: unknown; files?: unknown } | null;
  try {
    manifest = JSON.parse(comment[1]);
  } catch {
    return null; // Room Files says what is wrong with it.
  }
  if (typeof manifest?.title === 'string' && [...manifest.title.trim().replace(/\s+/g, ' ')].length > MAX_TITLE) {
    return `The title in the grupr-app comment is longer than ${MAX_TITLE} characters.`;
  }
  if (Array.isArray(manifest?.files) && manifest.files.length > MAX_FILES) {
    return `The grupr-app comment lists more than ${MAX_FILES} files.`;
  }
  return null;
}

type StoredFile = { file_id?: string; name?: string; size?: number; version?: number; unchanged?: boolean };

const refuse = (why: string): ToolResult => ({ isError: true, content: [{ type: 'text', text: `${why} Nothing was saved.` }] });

/** Runs grupr_room_app_write. Errors (HubError from hubJSON) propagate to server.ts's handler. */
export async function callAppTool(name: string, args: Record<string, unknown>, hubJSON: HubJSON): Promise<ToolResult> {
  if (!isAppTool(name)) throw new Error(`Unknown tool: ${name}`);
  const room = typeof args.grupr_id === 'string' ? args.grupr_id.trim() : '';
  if (!room || typeof args.name !== 'string' || typeof args.html !== 'string') return refuse('Pass grupr_id, name and html.');
  const file = appName(args.name);
  if (!file) return refuse('name must be a file name such as dashboards/q3, with no empty or dot folders, at most 200 bytes with .app.html.');
  if (/^agent-memory\//i.test(file)) return refuse("agent-memory/ holds agents' memory notes; pick another folder.");
  const problem = appProblem(args.html);
  if (problem) return refuse(problem);

  const f = await hubJSON<StoredFile>(`/grups/${encodeURIComponent(room)}/files?name=${encodeURIComponent(file)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
    body: args.html,
  });
  const saved = f.name ?? file;
  const version = f.version ?? 1;
  const open = 'People open Files in the room and click Open next to it; it runs sandboxed.';
  const text = f.unchanged
    ? `${saved} already holds exactly this HTML (version ${version}, file_id ${f.file_id ?? '?'}); nothing changed. ${open}`
    : `${version > 1 ? 'Updated' : 'Published'} the app ${saved} in the room's Files (version ${version}, ${f.size ?? '?'} B, file_id ${f.file_id ?? '?'}). ` +
      `The room was told. ${open} To hand it to someone, attach it to a message with grupr_send_message.`;
  return { content: [{ type: 'text', text }] };
}

/** The next step after a refusal, appended to "Grupr <status> <code>: <message>". */
export function appHint(code: string): string {
  switch (code) {
    case 'app_manifest_invalid':
      return ' Nothing was saved. The comment is <!-- grupr-app {"title": "...", "files": ["path/in/room.csv"]} --> at the very top, with only those two keys.';
    case 'room_quota_exceeded':
    case 'storage_allowance_used':
    case 'overage_cap_reached':
    case 'storage_full':
      return ' Nothing was saved. Do not retry until there is room; say so in the room.';
    default:
      return '';
  }
}
