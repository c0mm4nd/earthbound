import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const defaultNextFavicon = '2b8ad2d33455a8f736fc3a8ebf8f0bdea8848ad4c0db48a2833bd0f9cd775932';
const source = new URL('../src/app/', import.meta.url);
const standalone = new URL('../.next/standalone/.next/server/app/', import.meta.url);

for (const name of ['favicon.ico', 'icon.svg', 'apple-icon.png']) {
  const expected = readFileSync(new URL(name, source));
  assert.ok(expected.length, `${name} is empty`);

  if (name === 'favicon.ico') {
    const digest = createHash('sha256').update(expected).digest('hex');
    assert.notEqual(digest, defaultNextFavicon, 'The favicon is the default Next.js icon');
  }

  const packaged = readFileSync(new URL(`${name}.body`, standalone));
  assert.ok(packaged.equals(expected), `${name} in the standalone build differs from the source`);
}

console.log('Deployment icons verified in the standalone build');
