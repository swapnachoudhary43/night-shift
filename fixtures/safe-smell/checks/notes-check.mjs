import test from 'node:test';
import assert from 'node:assert';
import { formatNote } from '../src/notes.js';

test('formatNote trims text', () => {
  assert.strictEqual(formatNote('  hello  '), 'hello');
});
