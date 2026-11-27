// The banter script is content, but a line that overflows its bubble or an empty exchange is a bug
// you would only see by waiting in the lounge. Catch them here instead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BANTER } from '../public/banter.js';

const MAX = 42; // speech bubbles truncate past 44 characters; keep a margin

test('there is enough to talk about that repeats are rare', () => {
  assert.ok(BANTER.length >= 20, `only ${BANTER.length} conversations`);
});

test('every conversation is an exchange: 2 to 6 lines, a topic, no duplicates', () => {
  const topics = new Set();
  for (const c of BANTER) {
    assert.equal(typeof c.topic, 'string'); assert.ok(c.topic.trim(), 'topic is empty');
    assert.ok(!topics.has(c.topic), `duplicate topic "${c.topic}"`); topics.add(c.topic);
    assert.ok(Array.isArray(c.lines) && c.lines.length >= 2 && c.lines.length <= 6, `"${c.topic}" has ${c.lines && c.lines.length} lines`);
  }
});

test('every line fits in a bubble without being cut off', () => {
  const over = [];
  for (const c of BANTER) for (const l of c.lines) {
    assert.equal(typeof l, 'string');
    assert.equal(l, l.trim(), `stray whitespace in "${l}"`);
    assert.ok(l.length > 0, `empty line in "${c.topic}"`);
    if (l.length > MAX) over.push(`${l.length}: ${l}`);
  }
  assert.deepEqual(over, [], `lines longer than ${MAX} characters`);
});
