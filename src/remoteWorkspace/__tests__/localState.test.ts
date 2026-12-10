/** @file Global encrypted login replacement and same-host cross-route computer reuse regressions. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { installVscodeStub } from "../../chat/__tests__/testUtils/vscodeStub";
installVscodeStub({ values: {} });
const vscode = require("vscode") as any;
const { readRememberedLogin, rememberLogin, reusableMachine, saveMachine, forgetMachine } = require("../localState") as typeof import("../localState");
import { remoteRouteURL } from "../routes";

/** In-memory SecretStorage double distinguishes encrypted persistence from non-secret global metadata. */
function storageFixture() {
  const secrets = new Map<string, string>();
  const global = new Map<string, unknown>();
  const storage: any = {
    secrets: { get: async (key: string) => secrets.get(key), store: async (key: string, value: string) => { secrets.set(key, value); }, delete: async (key: string) => { secrets.delete(key); } },
    globalState: { update: async (key: string, value: unknown) => { global.set(key, value); } },
  };
  return { storage, secrets, global };
}

const machine = { id: "computer", name: "Original", credential: "SYNTHETIC_MACHINE_SECRET", identityVersion: 2 };
const list = [{ id: "computer", name: "Current", identityVersion: 2, lastSeen: Date.now(), online: true }];

/** Switching accounts replaces one entry; passwords never appear in globalState and hosts stay isolated. */
test("only the last successful login survives in encrypted storage", async () => {
  const { storage, secrets, global } = storageFixture();
  await rememberLogin(storage, { email: "one@example.com", password: "SYNTHETIC_ONE" }, "host-a");
  await rememberLogin(storage, { email: "two@example.com", password: "SYNTHETIC_TWO" }, "host-a");
  assert.equal(secrets.size, 1);
  assert.deepEqual(await readRememberedLogin(storage, "host-a"), { email: "two@example.com", password: "SYNTHETIC_TWO" });
  assert.equal(await readRememberedLogin(storage, "host-b"), undefined);
  assert.doesNotMatch(JSON.stringify([...global]), /SYNTHETIC|password/);
  assert.doesNotMatch(JSON.stringify([...secrets]), /SYNTHETIC_ONE|one@example/);
  secrets.set([...secrets.keys()][0], "broken");
  assert.equal(await readRememberedLogin(storage, "host-a"), undefined);
});

/** Shared controller routes reuse one local identity even when it is online, without crossing host/account boundaries. */
test("online machine credentials are reused across routes but not across hosts or accounts", async () => {
  const { storage } = storageFixture();
  await saveMachine(storage, remoteRouteURL("global"), "user", machine, "host-a");
  assert.deepEqual(await reusableMachine(storage, remoteRouteURL("cn"), "user", list, "host-a"), { ...machine, name: "Current" });
  assert.equal(await reusableMachine(storage, remoteRouteURL("cn"), "other-user", list, "host-a"), undefined);
  assert.equal(await reusableMachine(storage, remoteRouteURL("cn"), "user", list, "host-b"), undefined);
  assert.equal(await reusableMachine(storage, "https://untrusted.example/workspace/", "user", list, "host-a"), undefined);
  assert.equal(await reusableMachine(storage, remoteRouteURL("cn"), "user", [{ ...list[0], identityVersion: 3 }], "host-a"), undefined);
  await forgetMachine(storage, remoteRouteURL("cn"), "user", "host-a");
  assert.equal(await reusableMachine(storage, remoteRouteURL("global"), "user", list, "host-a"), undefined);
});

/** A stale workspace may remove its old machine record, not a newer proof another workspace already saved. */
test('identity recovery preserves a newer same-host machine', async () => {
  const {storage,secrets}=storageFixture(), base=remoteRouteURL('global');
  await saveMachine(storage,base,'user',machine,'host-a');
  const newer={...machine,identityVersion:3,credential:'SYNTHETIC_NEW_MACHINE'};
  await saveMachine(storage,base,'user',newer,'host-a');
  await forgetMachine(storage,base,'user','host-a',machine);
  assert.equal(secrets.size,1);
  assert.ok(await reusableMachine(storage,base,'user',[{...list[0],identityVersion:3}],'host-a'));
  await forgetMachine(storage,base,'user','host-a',newer);assert.equal(secrets.size,0);
});

/** Legacy local secrets remain usable after a route change but must not leak into an SSH execution environment. */
test("legacy opposite-route identity migrates only on the local execution host", async t => {
  const { storage, secrets } = storageFixture();
  const key = "remoteWorkspace.machine." + createHash("sha256").update(remoteRouteURL("global") + "user").digest("hex");
  secrets.set(key, JSON.stringify(machine));
  assert.equal((await reusableMachine(storage, remoteRouteURL("cn"), "user", list, "local"))?.id, machine.id);
  const previous = vscode.env.remoteName;
  t.after(() => { vscode.env.remoteName = previous; });
  vscode.env.remoteName = "ssh-remote";
  assert.equal(await reusableMachine(storage, remoteRouteURL("cn"), "user", list, "ssh"), undefined);
});
