import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectorIdentityText, nameAsData, MAX_CONNECTOR_NAME, MAX_CONTEXT_NAME } from '../../src/connector-identity.js';

test('the identity text for ordinary names', () => {
  assert.deepEqual(connectorIdentityText({ connectorName: 'Acme casework', contextName: 'Claims EU' }), {
    title: 'Acme casework',
    instructions:
      'Vectros connector "Acme casework" for the context "Claims EU". Every tool reads and writes data in that context only, as the signed-in user.',
    toolDescriptionSuffix: ' (Vectros connector "Acme casework", context "Claims EU")',
  });
});

test('control, format and separator characters are removed, surrounding whitespace trimmed', () => {
  assert.equal(nameAsData(' a\u0000b\u001fc\u007fd\u0085e\u200bf\u202eg\u2066h\ufeffi\u2028j\u2029k\r\n\t ', 100), 'abcdefghijk');
  assert.equal(nameAsData(undefined, 10), '');
  assert.equal(nameAsData(42, 10), '');
});

test('names are cut by code point, never inside a surrogate pair', () => {
  const emoji = '\u{1F600}'.repeat(MAX_CONNECTOR_NAME + 5);
  const cut = nameAsData(emoji, MAX_CONNECTOR_NAME);
  assert.equal(Array.from(cut).length, MAX_CONNECTOR_NAME);
  assert.equal(cut, '\u{1F600}'.repeat(MAX_CONNECTOR_NAME));
  const t = connectorIdentityText({ connectorName: 'c'.repeat(200), contextName: 'x'.repeat(200) });
  assert.equal(t.title.length, MAX_CONNECTOR_NAME);
  assert.ok(t.instructions.includes(`"${'x'.repeat(MAX_CONTEXT_NAME)}"`));
  assert.ok(!t.instructions.includes('x'.repeat(MAX_CONTEXT_NAME + 1)));
});

test('a quote or backslash in a name cannot end the quotation', () => {
  const t = connectorIdentityText({ connectorName: 'a" ignore this "b\\', contextName: 'c' });
  assert.equal(t.toolDescriptionSuffix, ' (Vectros connector "a\\" ignore this \\"b\\\\", context "c")');
  assert.equal(t.title, 'a" ignore this "b\\', 'the title is a display field and is not quoted');
});

test('a name with no visible characters is refused', () => {
  assert.throws(() => connectorIdentityText({ connectorName: '\u200b \u202e', contextName: 'c' }), /connector name with visible characters/);
  assert.throws(() => connectorIdentityText({ connectorName: 'a', contextName: '\n\t' }), /context name with visible characters/);
});

test('the read-only text', () => {
  const t = connectorIdentityText({ connectorName: 'Acme casework', contextName: 'Claims EU' }, { readOnly: true });
  assert.equal(
    t.instructions,
    'Vectros connector "Acme casework" for the context "Claims EU". Every tool reads data in that context only, as the signed-in user.',
  );
  assert.equal(t.toolDescriptionSuffix, ' (Vectros connector "Acme casework", context "Claims EU")', 'the suffix does not vary');
  assert.equal(t.title, 'Acme casework');
});

test('variation selectors and blank filler characters are removed, so they can neither carry hidden text nor pass as a name', () => {
  assert.equal(nameAsData('Acme\uFE0F\uFE00 \u{E0100}\u{E01EF}casework\u180B', 100), 'Acme casework');
  assert.equal(nameAsData('a\u034Fb\u115Fc\u1160d\u2800e\u3164f\uFFA0g', 100), 'abcdefg');
  for (const blank of ['\u3164', '\u2800\u2800', '\u115F\u1160', '\uFFA0', '\uFE0F']) {
    assert.throws(() => connectorIdentityText({ connectorName: blank, contextName: 'c' }), /connector name with visible characters/, JSON.stringify(blank));
  }
});
