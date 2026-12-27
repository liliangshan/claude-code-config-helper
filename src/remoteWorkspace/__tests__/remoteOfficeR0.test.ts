import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { bindingScope } from '../identity';

// Read the extension's own copy, never an installed extension or adjacent app.
test('R0 v1: existing extension bindings retain the original URI even for proposed aliases', () => {
  const contract = JSON.parse(readFileSync(resolve(__dirname, '../../../fixtures/remote-office-v1.json'), 'utf8'));
  assert.equal(contract.version, 1);
  const roots = new Map<string, string>();
  for (const row of contract.directories) {
    const scope = bindingScope({ workspacePath: row.uri, chatArea: 'main', conversationId: 'main' });
    assert.deepEqual(JSON.parse(scope), [row.uri, 'main', 'main']);
    roots.set(row.id, scope);
  }
  assert.equal(roots.size, 33);
  assert.equal(contract.pairs.length, 10);
  for (const pair of contract.pairs) {
    assert(roots.has(pair.left) && roots.has(pair.right));
    assert.notEqual(roots.get(pair.left), roots.get(pair.right));
  }
  assert.equal(bindingScope(contract.frames.v0Registered), roots.get('driveEscaped'));
  assert.equal(contract.identity.autoGrantCandidate, false);
});
