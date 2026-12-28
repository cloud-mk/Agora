import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { createReadStream } from 'node:fs';
import { z } from 'zod';

export const seats = ['codex', 'hermes', 'agy'];
export const answers = seats.map(s => 'a:' + s);
export const reviews = seats.map(s => 'r:' + s);
export const slots = [...answers, ...reviews, 'summary'];
export const order = ['root', ...slots];
export const phases = ['preflight', 'answer', 'review', 'summary', 'publish', 'verify', 'done'];
export const uuid = z.uuidv4().transform(id => id.toLowerCase());
const slug = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/);
const seat = z.enum(seats);
const id = z.int().positive();
const unique = values => new Set(values).size === values.length;
const utf8 = max => z.string().refine(s =>
  s.isWellFormed() && !s.includes('\0') && Buffer.byteLength(s) <= max);
export const Request = z.strictObject({
  version: z.literal(1), run_id: uuid, question: utf8(8192).refine(s => !!s.trim()),
  brief: utf8(24576).default(''), chair: seat.optional(),
  target: z.strictObject({
    site: slug, project_id: slug, topic_id: slug,
    source_ids: z.array(id).max(20).refine(unique).default([]),
  }).optional(),
  publish: z.enum(['none', 'all']).default('none'),
}).refine(r => r.publish === 'none' || !!r.target);

const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_./:+@-]{0,127}$/);
const agent = name => z.strictObject({
  launcher: utf8(1024).refine(x => x === name || isAbsolute(x)).default(name),
  model: identifier.nullable().default(null),
  ...(name === 'hermes' ? { provider: identifier.nullable().default(null) } : {}),
});
const site = z.strictObject({
  origin: z.url().refine(value => {
    if (!URL.canParse(value)) return false;
    const u = new URL(value);
    return (value === u.origin || value === u.origin + '/') && (u.protocol === 'https:' ||
      (u.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(u.hostname)));
  }).transform(value => new URL(value).origin),
  tokenEnv: z.string().regex(/^[A-Za-z_][A-Za-z_0-9]*$/).optional(),
  tokenFile: utf8(1024).refine(s => !!s.trim()).optional(),
}).refine(s => !!s.tokenEnv !== !!s.tokenFile);
const timeout = ms => z.int().min(1).max(2147483647).default(ms);
export const Config = z.strictObject({
  version: z.literal(1), sites: z.record(slug, site).default({}),
  agents: z.strictObject(Object.fromEntries(seats.map(s => [s, agent(s).prefault({})]))).prefault({}),
  chair: seat.default('codex'),
  timeoutMs: z.strictObject({
    answer: timeout(240000), review: timeout(240000), summary: timeout(180000), run: timeout(900000),
  }).prefault({}),
});
const error = z.strictObject({
  code: z.string(), phase: z.enum(phases), slot: z.enum(slots).optional(), seat: seat.optional(),
  uncertain: z.boolean().optional(), retry_after_ms: z.int().nonnegative().optional(),
  bytes: z.array(z.int().nonnegative()).optional(),
});
export const Result = z.strictObject({
  version: z.literal(1), run_id: uuid, chair: seat.nullable(), phase: z.enum(phases),
  state: z.enum(['running', 'paused', 'cancelled', 'completed', 'failed']),
  counts: z.strictObject({ answers: z.int(), reviews: z.int(), calls_started: z.int() }),
  summary: z.string().nullable(), models: z.partialRecord(z.enum(slots), z.string()),
  responses: z.partialRecord(z.enum(slots), z.string()).optional(),
  maps: z.partialRecord(seat, z.strictObject({ A: seat, B: seat })).optional(),
  warnings: z.array(z.string()), errors: z.array(error), next: z.string().nullable(),
  publication: z.strictObject({
    state: z.enum(['not_requested', 'pending', 'partial', 'verifying', 'verified', 'blocked']),
    message_ids: z.partialRecord(z.enum(order), id),
    unconfirmed: z.array(z.enum(order)), unsent: z.int().nonnegative(),
  }),
  cancel_requested: z.boolean(), used_ms: z.int().nonnegative(), directory: z.string(),
});

export class Fault extends Error {
  constructor(code, detail = {}) {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}
export function check(condition, code, detail) {
  if (!condition) throw new Fault(code, detail);
}
export const fault = (e, fallback = 'INTERNAL_ERROR') => e instanceof Fault ? e : new Fault(fallback);
export const hash = data => createHash('sha256')
  .update(typeof data === 'string' ? data : JSON.stringify(data)).digest('hex');

export function validated(schema, value, code = 'INVALID_INPUT') {
  const result = schema.safeParse(value);
  check(result.success, code);
  return result.data;
}

export async function readJson(path, code) {
  try {
    const chunks = [];
    let n = 0;
    for await (const chunk of path === '-' ? process.stdin : createReadStream(path)) {
      n += chunk.length;
      check(n <= 131072, 'INPUT_LIMIT');
      chunks.push(chunk);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch (e) { throw fault(e, code); }
}

const secret = /-----BEGIN [\w ]*PRIVATE KEY-----|(?:\bBearer\s+|(?:gh[pousr]_|github_pat_|sk-(?:proj-)?))[\w.+/=-]{12,}|(?:api[_-]?key|AGORA_\w*(?:TOKEN|PASSWORD))\s*[:=]\s*["']?[\w./+-]{6,}/i;
const log = /^(?:\s*\{"(?:event|type)"\s*:\s*"(?:tool_use|tool_result|item\.started|step_update|thread\.started)"|session_id:\s*[\w-]+|<\|(?:assistant|tool)\|>|<think>)/im;
export function checkText(text, secrets = []) {
  check(typeof text === 'string' && text.trim().length > 0 && text.isWellFormed() &&
    !text.includes('\0'), 'INVALID_TEXT');
  check(!secret.test(text) && !secrets.some(s => s && text.includes(s)), 'SENSITIVE_CONTENT');
  check(!log.test(text), 'INTERNAL_LOG');
}
