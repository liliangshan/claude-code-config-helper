import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describeWorkspaceRoot, directoryIdentityV1 } from '../directoryKey';
import { bindingScope } from '../identity';

interface Fixture {
  version: number;
  roots: Array<{ id: string; platform: 'windows' | 'posix'; uri: string; parts?: string[]; key?: string; expect?: string }>;
  relations: Array<{ left: string; right: string; expect: string }>;
}
// This extension's own copy. The controller and ZoneCode keep byte-identical ones.
const fixture = JSON.parse(readFileSync(path.resolve(__dirname, '../../../fixtures/directory-key-v1.json'), 'utf8')) as Fixture;

test('directory identity matches the shared digests and leaves the routing URI untouched', () => {
  assert.equal(fixture.version, 1);
  assert.equal(fixture.roots.length, 46);
  const keys = new Map<string, string>();
  for (const row of fixture.roots) {
    const found = directoryIdentityV1(row.uri, row.platform);
    if (row.expect) { assert.equal(found, undefined, row.id); continue; }
    assert.deepEqual(found, { parts: row.parts, exact: row.key }, row.id);
    keys.set(row.id, found!.exact);
    assert.equal(JSON.parse(bindingScope({ workspacePath: row.uri }))[0], row.uri);
  }
  for (const row of fixture.relations) {
    const equal = keys.get(row.left) === keys.get(row.right);
    // Equal digests are always one directory. Similar names are never merged on this side.
    if (equal) assert.equal(row.expect, 'same', `${row.left}/${row.right}`);
    if (row.expect === 'different' || row.expect === 'review') assert.equal(equal, false, `${row.left}/${row.right}`);
  }
  assert.equal(directoryIdentityV1('file:///demo/\ud800', 'posix'), undefined);
  assert.equal(directoryIdentityV1(`file:///${'中'.repeat(2800)}`, 'posix'), undefined);
});

test('root description reports what this volume actually does', async t => {
  const parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'directory-key-')));
  t.after(() => fs.rm(parent, { recursive: true, force: true }));
  const cwd = path.join(parent, 'Site-é');
  await fs.mkdir(cwd);
  const expected = (other: string) => existsSync(path.join(parent, other)) ? 'insensitive' : 'sensitive';
  const workspacePath = 'file:///untouched/%2520/+';
  const found = await describeWorkspaceRoot({ cwd, workspacePath });
  assert.deepEqual(Object.keys(found).sort(), ['case', 'platform', 'unicode', 'workspacePath']);
  assert.equal(found.workspacePath, workspacePath);
  assert.equal(found.platform, process.platform === 'win32' ? 'windows' : 'posix');
  assert.ok([expected('sITE-é'), 'unknown'].includes(found.case));
  assert.equal(found.unicode, expected('Site-e\u0301'));
  assert.equal((await fs.readdir(parent)).length, 1);
  // Neither a root that vanished nor one without any name is reported as a proven answer.
  for (const gone of [path.join(parent, 'gone-é'), path.parse(parent).root]) {
    const missing = await describeWorkspaceRoot({ cwd: gone, workspacePath });
    assert.deepEqual([missing.case, missing.unicode], ['unknown', 'unknown']);
  }
});
