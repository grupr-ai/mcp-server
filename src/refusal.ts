// How a refusal from the api is printed: "Grupr <status> <code>: <message>".
// The api's messages are sentences that end with a period already; one is
// added only when the message ends with no stop of its own. Apart from the
// server so a test can check the shapes.

/** True when the message already ends in a stop: `.`, `!`, `?`, `…`, `:`, or one of those followed by a closing quote or bracket. */
export function endsWithStop(message: string): boolean {
  return /(?:[.!?…:]|[.!?…]["'”’)\]])$/.test(message);
}

/** The refusal envelope's extra fields (grupr-api refusal.go): a quantity's used, allowance and unit, and the request field at fault. */
export type RefusalDetails = { used?: number; allowance?: number; unit?: string; field?: string };

/** The extra fields of one refusal (`errors[0]`), only those of the expected type. */
export function refusalDetails(e: unknown): RefusalDetails {
  const out: RefusalDetails = {};
  if (!e || typeof e !== 'object') return out;
  const o = e as Record<string, unknown>;
  if (typeof o.used === 'number') out.used = o.used;
  if (typeof o.allowance === 'number') out.allowance = o.allowance;
  if (typeof o.unit === 'string' && o.unit) out.unit = o.unit;
  if (typeof o.field === 'string' && o.field) out.field = o.field;
  return out;
}

/** The first line of a refusal: the status and code, then the message with exactly one stop; no colon for an empty message. */
export function refusalLine(status: number, code: string, message: unknown): string {
  const text = String(message ?? '').trim();
  const head = `Grupr ${status} ${code}`;
  if (text === '') return head;
  return `${head}: ${text}${endsWithStop(text) ? '' : '.'}`;
}
