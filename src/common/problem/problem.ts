import { HttpException } from '@nestjs/common';
import { PROBLEM_BASE, PROBLEM_TYPES, isProblemCode, problemCodeFor } from './problem-catalogue';
import { ValidationFailedException } from './validation';

/**
 * An error as an RFC 9457 problem document, with the members the response
 * always had left in place (unless PROBLEM_LEGACY_MEMBERS is off: see
 * problem-settings.service.ts).
 *
 * `type`, `title`, `status`, `detail`, `instance` and `code` are the
 * problem's; `statusCode`, `message`, `error` and whatever else the refusal
 * carried (`reason`, `quota`, `required`, `available`...) stay as they were,
 * so a caller reading the old members reads the same values. Where an old
 * member has a problem member's name, the problem member wins, with one
 * exception: a `code` the refusal already carried is the `code`.
 */
export interface ProblemDocument {
  type: string;
  title: string;
  status: number;
  detail: string;
  instance?: string;
  code: string;
  [member: string]: unknown;
}

export interface Described {
  status: number;
  /** The body Nest's own filter would have sent. */
  legacy: Record<string, unknown>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The status and body Nest's `BaseExceptionFilter` would have answered with,
 * or null when that body is not a JSON object and so cannot grow members.
 */
export function describeException(exception: unknown): Described | null {
  if (exception instanceof HttpException) {
    const status = exception.getStatus();
    const response = exception.getResponse();
    if (isPlainObject(response)) return { status, legacy: response };
    if (typeof response === 'string') {
      return { status, legacy: { statusCode: status, message: response } };
    }
    return null;
  }
  // What body-parser and other http-errors throw: Nest answers with their own
  // status and message.
  const e = exception as { statusCode?: unknown; message?: unknown } | null;
  if (e && typeof e === 'object' && typeof e.statusCode === 'number' && e.message) {
    const status = e.statusCode >= 400 && e.statusCode <= 599 ? e.statusCode : 500;
    return { status, legacy: { statusCode: e.statusCode, message: e.message } };
  }
  return { status: 500, legacy: { statusCode: 500, message: 'Internal server error' } };
}

function codeOf(exception: unknown, described: Described): string {
  const { legacy, status } = described;
  // A word the refusal always carried is the code, spelled as it was.
  if (typeof legacy.code === 'string' && legacy.code) return legacy.code;
  if (exception instanceof ValidationFailedException) return 'validation_failed';
  if (isProblemCode(legacy.error)) return legacy.error;
  return problemCodeFor(status);
}

function sentence(message: unknown): string | null {
  if (typeof message === 'string' && message) return message;
  if (Array.isArray(message)) {
    const parts = message.filter((m): m is string => typeof m === 'string' && m.length > 0);
    if (parts.length > 0) return parts.join('; ');
  }
  return null;
}

/**
 * The members an error had before it was a problem document. With
 * PROBLEM_LEGACY_MEMBERS off they are left out; what they said is in
 * `status`, `detail`, `title` and `code`.
 */
const LEGACY_MEMBERS = ['statusCode', 'message', 'error'] as const;

export interface ProblemOptions {
  /** `false` leaves `statusCode`, `message` and `error` out. Default: kept. */
  legacyMembers?: boolean;
}

/** The problem document for an exception. Pure. */
export function problemDocument(
  exception: unknown,
  described: Described,
  instance?: string,
  options: ProblemOptions = {},
): ProblemDocument {
  const { status, legacy } = described;
  const code = codeOf(exception, described);
  const known = isProblemCode(code) ? code : problemCodeFor(status);
  const entry = PROBLEM_TYPES[known];
  const validation = exception instanceof ValidationFailedException ? exception : null;

  // A 5xx says nothing of its own in `detail`: what failed is in the log,
  // under the request id in `instance`.
  const detail =
    status >= 500
      ? entry.what
      : validation
        ? `Validation failed for: ${validation.fields.join(', ') || 'the request'}`
        : (sentence(legacy.message) ?? entry.title);

  // What a refusal carried besides (`reason`, `quota`, `required`...) stays
  // in both modes: those are not Nest's members, callers branch on them.
  const carried: Record<string, unknown> = { ...legacy };
  if (options.legacyMembers === false) for (const member of LEGACY_MEMBERS) delete carried[member];

  return {
    ...carried,
    type: `${PROBLEM_BASE}${known}`,
    title: entry.title,
    status,
    detail,
    ...(instance ? { instance } : {}),
    code,
    ...(validation
      ? { errors: validation.details ?? validation.fields.map((field) => ({ field })) }
      : {}),
  };
}
