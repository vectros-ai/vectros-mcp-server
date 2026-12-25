import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolAnnotations, readOnlyToolNames, TOOL_NAMES } from '../../src/index.js';

/**
 * The exact partition of the built-in tools into those that never write and those that may. A connector's
 * `readOnly` posture lists the first set, and the platform keeps a mirror of it, so a tool added or re-annotated fails
 * here until this pin, the platform mirror and the access-control docs are updated together.
 */
const READ_ONLY = [
  'agent_list', 'current_identity', 'document_get', 'document_query', 'folder_query', 'hybrid_search', 'list_schemas',
  'lookup_principal', 'record_aggregate', 'record_batch_get', 'record_get', 'record_query', 'run_get', 'version_history',
];
const WRITES = [
  'agent_run', 'document_ask', 'document_delete', 'document_ingest', 'document_update', 'folder_create', 'folder_delete',
  'folder_update', 'rag_ask', 'record_batch_write', 'record_create', 'record_delete', 'record_update',
];

test('every tool states readOnlyHint explicitly, and the read-only and write sets are exactly the pinned ones', () => {
  const all = toolAnnotations();
  assert.deepEqual(Object.keys(all).sort(), [...TOOL_NAMES].sort(), 'one entry per tool');
  for (const name of TOOL_NAMES) assert.equal(typeof all[name].readOnlyHint, 'boolean', `${name} states readOnlyHint`);
  const ro = TOOL_NAMES.filter((n) => all[n].readOnlyHint === true).sort();
  const rw = TOOL_NAMES.filter((n) => all[n].readOnlyHint === false).sort();
  assert.deepEqual(ro, READ_ONLY);
  assert.deepEqual(rw, WRITES);
  assert.equal(ro.length + rw.length, TOOL_NAMES.length, 'the two sets cover every tool');
});

test('readOnlyToolNames is the read-only set in TOOL_NAMES order', () => {
  assert.deepEqual(readOnlyToolNames(), TOOL_NAMES.filter((n) => READ_ONLY.includes(n)));
});

test('a tool that writes is never marked read-only by another hint', () => {
  const all = toolAnnotations();
  for (const name of TOOL_NAMES) {
    if (all[name].destructiveHint === true) assert.equal(all[name].readOnlyHint, false, `${name} is destructive`);
  }
});

test('the accessor result cannot be changed by a caller', () => {
  const all = toolAnnotations();
  assert.ok(Object.isFrozen(all) && Object.isFrozen(all.record_get));
  assert.throws(() => {
    (all.record_delete as { readOnlyHint?: boolean }).readOnlyHint = true;
  }, TypeError);
  assert.equal(toolAnnotations().record_delete.readOnlyHint, false);
});
