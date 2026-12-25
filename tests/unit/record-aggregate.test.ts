/**
 * record_aggregate — the tool's argument schema, the request body it sends, the refusals it makes before calling the API,
 * and how API results and errors reach the agent.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import pino from 'pino';
import { z } from 'zod';

import recordAggregate, { buildAggregateRequest } from '../../src/tools/record_aggregate.js';

const log = pino({ level: 'silent' });

function clientRecording(response: unknown) {
  const calls: unknown[] = [];
  const client = {
    records: {
      aggregateRecords: async (req: unknown) => {
        calls.push(req);
        return response;
      },
    },
  } as never;
  return { client, calls };
}

function text(result: { content: Array<{ type: string; text: string }> }): string {
  assert.equal(result.content[0]?.type, 'text');
  return result.content[0]!.text;
}

const schema = z.object(recordAggregate({ client: {} as never, log }).inputSchema).strict();

test('record_aggregate is a read-only tool', () => {
  const t = recordAggregate({ client: {} as never, log });
  assert.equal(t.name, 'record_aggregate');
  assert.deepEqual(t.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true });
  assert.match(t.description, /lower bound/);
  assert.match(t.description, /nextCursor/);
  assert.match(t.description, /sensitive/);
});

test('record_aggregate schema: type is required; maxExamined is 1-10000; ops are a closed set', () => {
  assert.ok(schema.safeParse({ type: 'invoice' }).success);
  assert.ok(!schema.safeParse({}).success, 'type is required');
  assert.ok(!schema.safeParse({ type: '' }).success);
  assert.ok(schema.safeParse({ type: 'invoice', maxExamined: 10_000 }).success);
  assert.ok(!schema.safeParse({ type: 'invoice', maxExamined: 0 }).success);
  assert.ok(!schema.safeParse({ type: 'invoice', maxExamined: 10_001 }).success);
  assert.ok(!schema.safeParse({ type: 'invoice', maxExamined: 1.5 }).success);
  assert.ok(schema.safeParse({ type: 'invoice', metrics: [{ op: 'sum', field: 'amount' }, { op: 'count' }] }).success);
  assert.ok(!schema.safeParse({ type: 'invoice', metrics: [{ op: 'median', field: 'amount' }] }).success);
  assert.ok(!schema.safeParse({ type: 'invoice', cursor: 'x' }).success, 'the continuation argument is startFrom');
});

test('record_aggregate maps a whole-type count to the smallest body', () => {
  assert.deepEqual(buildAggregateRequest({ type: 'invoice' }), { type: 'invoice' });
});

test('record_aggregate maps every argument to its place in the body', () => {
  const body = buildAggregateRequest({
    type: 'invoice',
    field: 'status',
    value: 'open',
    sortFrom: '0',
    sortTo: '99',
    userId: 'u-1',
    scope: 'group:eng',
    metrics: [{ op: 'sum', field: 'amount' }, { op: 'max', field: 'due' }],
    groupBy: 'region',
    maxExamined: 500,
    startFrom: 'v1.cursor',
  });
  assert.deepEqual(body, {
    type: 'invoice',
    match: { field: 'status', value: 'open', sortFrom: '0', sortTo: '99' },
    owner: { userId: 'u-1', scope: 'group:eng' },
    metrics: [{ op: 'sum', field: 'amount' }, { op: 'max', field: 'due' }],
    groupBy: 'region',
    maxExamined: 500,
    startFrom: 'v1.cursor',
  });
  assert.deepEqual(buildAggregateRequest({ type: 't', field: 'status,area', values: ['open'] }), {
    type: 't',
    match: { field: 'status,area', values: ['open'] },
  });
  assert.deepEqual(buildAggregateRequest({ type: 't', field: 'score', from: '1', to: '9' }), {
    type: 't',
    match: { field: 'score', from: '1', to: '9' },
  });
  assert.deepEqual(buildAggregateRequest({ type: 't', field: 'name', prefix: 'inv-' }), {
    type: 't',
    match: { field: 'name', prefix: 'inv-' },
  });
});

test('record_aggregate refuses a malformed match or metric before calling the API', async () => {
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ type: 't', value: 'x' }, /give `field` too/],
    [{ type: 't', field: 'status' }, /needs one of/],
    [{ type: 't', field: 'f', value: 'x', prefix: 'y' }, /mutually exclusive/],
    [{ type: 't', field: 'f', value: 'x', values: ['x'] }, /mutually exclusive/],
    [{ type: 't', field: 'f', from: '1' }, /both `from` and `to`/],
    [{ type: 't', metrics: [{ op: 'sum' }] }, /needs a `field`/],
    [{ type: 't', metrics: [{ op: 'sum', field: '  ' }] }, /needs a `field`/],
    [{ type: 't', field: 'score', from: '1', to: '9', sortFrom: '0' }, /narrow a `value` or `values` match only/],
    [{ type: 't', field: 'name', prefix: 'x', sortTo: '9' }, /narrow a `value` or `values` match only/],
    [{ type: 't', field: 'a,b', values: ['1', '2', '3'] }, /'values' has 3 entries but 'field' names 2/],
    [{ type: 't', field: 'a,b', values: [] }, /'values' has 0 entries/],
    [{ type: 't', field: 'a,b', from: '1', to: '2' }, /matched exactly/],
    [{ type: 't', field: 'a,b', prefix: 'x' }, /matched exactly/],
    [{ type: 't', field: 'a,b', values: ['1'], sortFrom: '0' }, /need a value for every field/],
    [{ type: 't', sortFrom: '0' }, /give `field` too/],
  ];
  for (const [args, reason] of cases) {
    const { client, calls } = clientRecording({});
    const r = await recordAggregate({ client, log }).handler(args, {} as never);
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.match(text(r), reason);
    assert.equal(calls.length, 0, 'the API is not called');
  }
});

test('record_aggregate normalizes a comma-joined field to the lookup identity, as record_query does', () => {
  assert.deepEqual(buildAggregateRequest({ type: 't', field: ' status , area ', values: ['open'] }), {
    type: 't',
    match: { field: 'status,area', values: ['open'] },
  });
  assert.deepEqual(buildAggregateRequest({ type: 't', field: 'status,,area', value: 'open' }), {
    type: 't',
    match: { field: 'status,area', value: 'open' },
  });
});

test('record_aggregate description states how continued results combine', () => {
  const d = recordAggregate({ client: {} as never, log }).description;
  assert.match(d, /add `sum` as decimals/);
  assert.match(d, /groups\.complete: true/);
});

test('record_aggregate returns the API result as is, incomplete results and cursor included', async () => {
  const response = { count: 3, complete: false, stoppedBy: 'rows', metrics: { amount: { sum: '1.5', valueCount: 3, missing: 0 } }, nextCursor: 'v1.next' };
  const { client, calls } = clientRecording(response);
  const r = await recordAggregate({ client, log }).handler({ type: 'invoice', metrics: [{ op: 'sum', field: 'amount' }] }, {} as never);
  assert.ok(!r.isError);
  assert.deepEqual(calls, [{ type: 'invoice', metrics: [{ op: 'sum', field: 'amount' }] }]);
  assert.deepEqual(JSON.parse(text(r)), response);
});

test('record_aggregate passes an API refusal to the agent as a tool error', async () => {
  const client = {
    records: {
      aggregateRecords: async () => {
        throw Object.assign(new Error('BadRequestError'), {
          statusCode: 400,
          body: { message: "Field 'ssn' is sensitive, so it cannot be aggregated or grouped by." },
        });
      },
    },
  } as never;
  const r = await recordAggregate({ client, log }).handler({ type: 'invoice', groupBy: 'ssn' }, {} as never);
  assert.equal(r.isError, true);
  assert.match(text(r), /sensitive/);
});
