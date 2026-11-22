/** @file Current task title projection uses the submitted input only, before attachment expansion. */
import { strict as assert } from 'assert';
import { test } from 'node:test';
import { taskTitle } from '../taskTitle';

test('task title normalizes whitespace and keeps the first twenty Unicode characters', () => {
    assert.equal(taskTitle('  第一行\n\t第二行  '), '第一行 第二行');
    assert.equal(taskTitle('甲'.repeat(19) + '🙂更多'), '甲'.repeat(19) + '🙂');
    assert.equal(taskTitle('  \n'), '');
});
test('task title redacts a known secret spanning the boundary before clipping', () => {
    const key = 'private-test-credential';
    assert.equal(taskTitle('x'.repeat(17) + key, [key]), 'x'.repeat(17) + '[RE');
    assert.ok(!taskTitle('password=private-value').includes('private'));
});
