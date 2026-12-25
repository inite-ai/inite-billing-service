import { BadRequestException, ValidationPipe } from '@nestjs/common';
import type { ValidationError } from 'class-validator';

/** At most this many fields are named, and no name is longer than this. */
const MAX_FIELDS = 50;
const MAX_FIELD_LENGTH = 100;

/**
 * The paths of the fields that failed, `items.0.price` for a nested one.
 * Names only: what was sent in a field never leaves in the answer. A name can
 * be the caller's own (an unknown property is refused by name), so each is
 * cut to a length and the list to a size.
 */
export function failedFields(errors: ValidationError[], prefix = ''): string[] {
  const fields = new Set<string>();
  const walk = (list: ValidationError[], parent: string) => {
    for (const error of list) {
      const path = parent ? `${parent}.${error.property}` : String(error.property);
      if (error.constraints && Object.keys(error.constraints).length > 0) fields.add(path);
      if (error.children?.length) walk(error.children, path);
    }
  };
  walk(errors, prefix);
  return [...fields].slice(0, MAX_FIELDS).map((f) => f.slice(0, MAX_FIELD_LENGTH));
}

/** No sentence about a field is longer than this. */
const MAX_DETAIL_LENGTH = 200;

export interface FailedField {
  field: string;
  /** Why it failed, in class-validator's words: `name must be a string`. */
  detail?: string;
}

/**
 * The fields that failed, each with its sentence: what `message` listed
 * before, now beside the field it is about. The sentences are the validator's
 * (a rule and the property's name), never what was sent; each is cut to a
 * length like the names are.
 */
export function failedFieldDetails(errors: ValidationError[]): FailedField[] {
  const fields = new Map<string, string[]>();
  const walk = (list: ValidationError[], parent: string) => {
    for (const error of list) {
      const path = parent ? `${parent}.${error.property}` : String(error.property);
      const sentences = Object.values(error.constraints ?? {}).filter(
        (s): s is string => typeof s === 'string' && s.length > 0,
      );
      if (error.constraints && Object.keys(error.constraints).length > 0) {
        fields.set(path, [...(fields.get(path) ?? []), ...sentences]);
      }
      if (error.children?.length) walk(error.children, path);
    }
  };
  walk(errors, '');
  return [...fields.entries()].slice(0, MAX_FIELDS).map(([field, sentences]) => {
    const detail = sentences.join('; ').slice(0, MAX_DETAIL_LENGTH);
    return { field: field.slice(0, MAX_FIELD_LENGTH), ...(detail ? { detail } : {}) };
  });
}

/**
 * The 400 of a DTO that did not validate. The response is the one
 * `ValidationPipe` always gave, `{ statusCode: 400, message: [...], error:
 * 'Bad Request' }`; the fields ride on the exception for the problem filter.
 */
export class ValidationFailedException extends BadRequestException {
  constructor(
    messages: string[],
    public readonly fields: string[],
    /** The same fields with a sentence each; absent when thrown by older code. */
    public readonly details?: FailedField[],
  ) {
    super(messages);
  }
}

/**
 * `ValidationPipe`, throwing {@link ValidationFailedException} so the problem
 * document can name the fields without parsing them back out of sentences.
 * Validation itself, and the body Nest would have sent, are untouched.
 */
export class ProblemValidationPipe extends ValidationPipe {
  public createExceptionFactory() {
    return (validationErrors: ValidationError[] = []) =>
      new ValidationFailedException(
        this.flattenValidationErrors(validationErrors),
        failedFields(validationErrors),
        failedFieldDetails(validationErrors),
      );
  }
}
