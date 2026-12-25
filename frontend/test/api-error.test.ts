import { describe, expect, it } from 'vitest'
import { getErrorBodyStatus, getErrorCode, getErrorMessage, getProblem, problemMessage, readProblem } from '@/lib/api-error'

/**
 * Error text reaches the operator's screen, so it may only ever be what the API
 * chose to say. A raw `Error.message` from axios or the runtime can carry an
 * internal URL, a stack frame or a driver error.
 */
describe('getErrorMessage', () => {
  it('uses the problem document’s detail', () => {
    const data = { type: 'https://billing.inite.ai/docs/problems#not_found', title: 'Not found', status: 404, detail: 'Price not found', code: 'not_found' }
    expect(getErrorMessage({ response: { status: 404, data } })).toBe('Price not found')
  })

  it('prefers detail while the API sends both shapes', () => {
    const data = { detail: 'Price not found', message: 'something older', statusCode: 404, error: 'Not Found' }
    expect(getErrorMessage({ response: { data } })).toBe('Price not found')
  })

  it('falls back to title when a problem has no detail', () => {
    expect(getErrorMessage({ response: { data: { title: 'Conflict', status: 409 } } })).toBe('Conflict')
  })

  it('still reads the message of the shape the API sent before', () => {
    expect(getErrorMessage({ response: { data: { message: 'Price not found' } } })).toBe(
      'Price not found',
    )
  })

  it('never surfaces a raw Error message', () => {
    const err = new Error('connect ECONNREFUSED 10.0.0.7:5432')
    expect(getErrorMessage(err)).toBe('An error occurred')
  })

  it('falls back for a response with no message', () => {
    expect(getErrorMessage({ response: { data: {} } }, 'Could not save')).toBe('Could not save')
  })

  it('handles values that are not objects', () => {
    expect(getErrorMessage('boom')).toBe('An error occurred')
    expect(getErrorMessage(null)).toBe('An error occurred')
  })
})

/**
 * Errors are RFC 9457 problem documents: `status` in the body is the HTTP
 * status, a number. The assistant's action card used to read the action's
 * state from it and would have shown "409" as a state.
 */
describe('getErrorBodyStatus', () => {
  it('reads the action’s state from actionStatus', () => {
    const err = { response: { status: 409, data: { status: 409, actionStatus: 'executed' } } }
    expect(getErrorBodyStatus(err)).toBe('executed')
  })

  it('still reads a string status, as the API sent before', () => {
    expect(getErrorBodyStatus({ response: { data: { status: 'expired' } } })).toBe('expired')
  })

  it('never takes the HTTP status for a state', () => {
    expect(getErrorBodyStatus({ response: { data: { status: 409 } } })).toBeUndefined()
    expect(getErrorBodyStatus(null)).toBeUndefined()
  })
})

/**
 * Pages read an error body through one function. It has to give the same
 * answer for a problem document, for Nest's old `{ statusCode, message,
 * error }`, and for the two together, because the API moves from one to the
 * other while pages are open.
 */
describe('readProblem', () => {
  const problem = {
    type: 'https://billing.inite.ai/docs/problems#validation_failed',
    title: 'Validation failed',
    status: 400,
    detail: 'Validation failed for: name, items.0.price',
    instance: 'urn:uuid:3f2b8c1e-7a44-4d0b-9a57-0c1f6f0c2a11',
    code: 'validation_failed',
    errors: [{ field: 'name' }, { field: 'items.0.price' }],
  }

  it('reads a problem document with no old members', () => {
    expect(readProblem(problem)).toEqual({
      status: 400,
      code: 'validation_failed',
      message: 'Validation failed for: name, items.0.price',
      title: 'Validation failed',
      fields: ['name', 'items.0.price'],
      actionStatus: undefined,
    })
  })

  it('reads the old shape, a list of sentences joined', () => {
    const legacy = { statusCode: 400, message: ['name must be a string', 'price must be positive'], error: 'Bad Request' }
    expect(readProblem(legacy)).toMatchObject({
      status: 400,
      message: 'name must be a string; price must be positive',
      fields: [],
    })
    expect(readProblem(legacy).code).toBeUndefined()
  })

  it('gives the same status, code and sentence with the old members beside the new', () => {
    const both = { ...problem, statusCode: 400, message: ['name must be a string'], error: 'Bad Request' }
    expect(readProblem(both)).toEqual(readProblem(problem))
  })

  it('keeps a code spelled as the refusal spelled it', () => {
    const err = { response: { status: 402, data: { status: 402, code: 'INSUFFICIENT_CREDITS', detail: 'Not enough credits' } } }
    expect(getErrorCode(err)).toBe('INSUFFICIENT_CREDITS')
    expect(getProblem(err).status).toBe(402)
  })

  it('is empty for anything that is not an object body', () => {
    for (const body of [undefined, null, '<html>502</html>', 42, ['a']]) {
      expect(readProblem(body)).toEqual({ fields: [] })
    }
    expect(getProblem(new Error('connect ECONNREFUSED 10.0.0.7:5432'))).toEqual({ fields: [] })
  })

  it('ignores members of the wrong type', () => {
    expect(readProblem({ detail: { nested: true }, code: 7, status: '409', errors: [{ field: 3 }, 'x', null] })).toEqual({
      status: undefined,
      code: undefined,
      message: undefined,
      title: undefined,
      fields: [],
      actionStatus: '409',
    })
  })
})

describe('problemMessage', () => {
  it('reads a body fetched without axios, either shape', () => {
    expect(problemMessage({ detail: 'Amount is too small' }, 'Failed')).toBe('Amount is too small')
    expect(problemMessage({ message: 'Amount is too small' }, 'Failed')).toBe('Amount is too small')
    expect(problemMessage({}, 'Failed')).toBe('Failed')
  })
})
