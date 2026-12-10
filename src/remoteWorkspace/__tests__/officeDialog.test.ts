/** @file Native-free chat prompt isolation, cancellation and secret redaction tests. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { installVscodeStub } from "../../chat/__tests__/testUtils/vscodeStub";
installVscodeStub({ values: {} });
const { ChatOfficePrompts, receiveOfficeDialog, cancelOfficeDialog } = require("../officeDialog") as typeof import("../officeDialog");
import type { OfficeView } from "../officeDialog";
import type { RemoteOfficeResponse } from "../officeProtocol";
import { remoteRouteLabels } from "../routes";

/** All input data goes to one host continuation; it is never echoed in prompt payloads. */
test("chat login submits one password without native prompts or outbound secret echo", async () => {
  const sent: RemoteOfficeResponse[] = [];
  const view: OfficeView = { context: { cwd: "/owned" }, current: () => true, post: message => { sent.push(message); } };
  const ui = new ChatOfficePrompts("synthetic-session-123", view);
  const login = ui.login("cn", ["Remote office", "System", "Email", "Password"], remoteRouteLabels("zh-cn"));
  const prompt = sent[0] as Extract<RemoteOfficeResponse, { type: "remoteOffice/prompt" }>;
  assert.equal(prompt.prompt.fields?.length, 3);
  assert.equal(prompt.prompt.fields?.[0].key, "route");
  assert.equal(prompt.prompt.fields?.[0].value, "cn");
  assert.deepEqual(prompt.prompt.fields?.[0].choices?.map(choice => choice.value), ["cn", "global"]);
  assert.deepEqual(prompt.prompt.scanSites, { cn: "https://work.hlwidc.com/workspace/", global: "https://www.zhineng.dev/workspace/" });
  assert.doesNotMatch(JSON.stringify(prompt.prompt.fields), /https?:|"base"/);
  assert.equal(prompt.prompt.fields?.[2].secret, true);
  assert.equal(prompt.prompt.fields?.[2].value, undefined);
  ui.reply("wrong-prompt", { fields: { password: "WRONG" } });
  ui.reply(prompt.promptId, { fields: { route: "global", email: "test@example.com", password: "SYNTHETIC_PRIVATE_PASSWORD" } });
  const credentials = await login;
  assert.equal(credentials.route, "global");
  assert.equal(credentials.password, "SYNTHETIC_PRIVATE_PASSWORD");
  assert.equal(JSON.stringify(sent).includes("SYNTHETIC_PRIVATE_PASSWORD"), false);
  ui.cancel();
});

/** Only explicitly classified failures carry a code; plain prompts may contain identical text. */
test('R32 host keeps display details separate from the error discriminator', async () => {
  const sent: RemoteOfficeResponse[] = [];
  const ui = new ChatOfficePrompts('fixture-office-detail', {context:{}, current:()=>true, post:m=>sent.push(m)});
  const literal = 'Directory: HTTPS_REQUIRED';
  for (const [kind, code] of [['info', undefined], ['warning', undefined], ['error', undefined], ['error', 'HTTPS_REQUIRED']] as const) {
    const pending = kind === 'info' ? ui.showInformationMessage(literal,{}) : kind === 'warning' ? ui.showWarningMessage(literal) : ui.showErrorMessage(literal,code);
    const frame = sent.at(-1);
    assert.ok(frame?.type === 'remoteOffice/prompt');
    assert.equal(frame.prompt.kind,kind); assert.equal(frame.prompt.detail,literal);
    assert.equal(frame.prompt.errorCode,code); assert.equal(Object.prototype.hasOwnProperty.call(frame.prompt,'errorCode'),code !== undefined);
    ui.reply(frame.promptId,{action:'dismiss'}); await pending;
  }
  ui.cancel();
});

/** Verification help belongs to the field, not a pre-form alert, and survives a validation retry. */
test('verification prompt attaches localized help below the code input', async () => {
  const sent: RemoteOfficeResponse[] = [];
  const ui = new ChatOfficePrompts('synthetic-hint-123', {context:{}, current:()=>true, post:m=>sent.push(m)});
  const hint = '没找到邮件？可以去垃圾邮件文件夹看看。';
  const result = ui.showInputBox({title:'验证码', prompt:hint, password:true});
  const step = sent[0] as Extract<RemoteOfficeResponse,{type:'remoteOffice/prompt'}>;
  assert.equal(step.prompt.fields?.[0].hint, hint);
  assert.equal(step.prompt.detail, undefined);
  ui.reply(step.promptId,{fields:{value:'012345'}});
  assert.equal(await result,'012345');
  ui.cancel();
});

/** Registration carries route/email only, asks for a new password and does not reveal remembered credentials. */
test('chat register action uses fresh credentials from the new form',async()=>{
  const sent:any[]=[];
  const ui=new ChatOfficePrompts('synthetic-register-123',{context:{},current:()=>true,post:m=>sent.push(m)});
  const pending=ui.login('global',['Remote','Route','Email','Password'],remoteRouteLabels('en'),{email:'prior@example.com',password:'SAVED_SECRET'},'en');
  assert.ok(sent[0].prompt.actions.some((item:any)=>item.id==='register'));
  ui.reply(sent[0].promptId,{action:'register',fields:{route:'cn',email:'new@example.com'}});await new Promise(r=>setImmediate(r));
  const form=sent.at(-1);assert.equal(form.prompt.submitLabel,'Send email code'); assert.ok(form.prompt.fields.filter((f:any)=>f.secret).every((f:any)=>!f.rememberedFor&&!f.value));
  ui.reply(form.promptId,{action:'submit',fields:{email:'new@example.com',password:'fresh-password-test',value:'fresh-password-test'}});
  assert.deepEqual(await pending,{route:'cn',email:'new@example.com',password:'fresh-password-test',register:true});assert.doesNotMatch(JSON.stringify(sent),/SAVED_SECRET|fresh-password-test/);ui.cancel();
});

/** Bound prompts expose fixed scan routes without changing existing action IDs or ordinary info prompts. */
test('bound status shares mobile entry URLs only for known routes', async () => {
  const sent: RemoteOfficeResponse[] = [];
  const ui = new ChatOfficePrompts('bound-session-12345', {context:{},current:()=>true,post:m=>sent.push(m)});
  for (const boundRoute of ['cn','global',undefined] as const) {
    const pending = ui.showInformationMessage('Status', {modal:true,boundRoute}, 'Manage', 'Website');
    const message = sent.at(-1) as Extract<RemoteOfficeResponse,{type:'remoteOffice/prompt'}>;
    assert.equal(message.prompt.boundRoute, boundRoute);
    assert.equal(message.prompt.scanSites?.global, boundRoute ? 'https://www.zhineng.dev/workspace/' : undefined);
    assert.equal(message.prompt.scanSites?.cn, boundRoute ? 'https://work.hlwidc.com/workspace/' : undefined);
    assert.equal(message.prompt.fields, undefined);
    ui.reply(message.promptId,{action:'1'}); assert.equal(await pending,'Website');
  }
  ui.cancel();
});

/** A pick returns the original host object; the page cannot fabricate a computer ID or path. */
test("chat option replies resolve only host allowlisted objects", async () => {
  const sent: RemoteOfficeResponse[] = [];
  const ui = new ChatOfficePrompts("synthetic-session-123", { context: {}, current: () => true, post: message => { sent.push(message); } });
  const chosen = { label: "Machine", credential: "PRIVATE_MACHINE_SECRET", id: "machine" };
  const pick = ui.showQuickPick([chosen]);
  const prompt = sent[0] as Extract<RemoteOfficeResponse, { type: "remoteOffice/prompt" }>;
  assert.equal(JSON.stringify(sent).includes("PRIVATE_MACHINE_SECRET"), false);
  ui.reply(prompt.promptId, { action: "0", fields: { value: "forged" } });
  assert.equal(await pick, chosen);
  ui.cancel();
});

/** Closing or changing target rejects pending approvals instead of accepting the first action. */
test("chat modal cancellation rejects pending confirmation and stale target replies", async () => {
  let current = true;
  const sent: RemoteOfficeResponse[] = [];
  const ui = new ChatOfficePrompts("synthetic-session-123", { context: {}, current: () => current, post: message => { sent.push(message); } });
  const pending = ui.showWarningMessage("Confirm remote access", { modal: true }, "Bind");
  const rejected = assert.rejects(Promise.resolve(pending), /REMOTE_OFFICE_CANCELLED/);
  current = false;
  const prompt = sent[0] as Extract<RemoteOfficeResponse, { type: "remoteOffice/prompt" }>;
  assert.throws(() => ui.reply(prompt.promptId, { action: "0" }), /REMOTE_OFFICE_CANCELLED/);
  ui.cancel(); await rejected;
});

/** Correlation checks reject another chat's close/reply and retain the original owner until completion. */
test("chat dialog dispatcher ignores wrong invocation IDs", async () => {
  const sent: RemoteOfficeResponse[] = [];
  const view: OfficeView = { context: {}, current: () => true, post: message => { sent.push(message); } };
  const sessionId = "synthetic-session-123";
  const running = receiveOfficeDialog("owner", { type: "remoteOffice/open", sessionId }, view, async ui => { await ui.showWarningMessage("Confirm", {}, "Bind"); });
  assert.equal(sent.length, 1);
  await receiveOfficeDialog("owner", { type: "remoteOffice/close", sessionId: "synthetic-other-123" }, view, async () => {});
  assert.equal(sent.length, 1);
  const prompt = sent[0] as Extract<RemoteOfficeResponse, { type: "remoteOffice/prompt" }>;
  await receiveOfficeDialog("owner", { type: "remoteOffice/reply", sessionId, promptId: prompt.promptId, reply: { action: "0" } }, view, async () => {});
  await running;
  assert.equal(sent.at(-1)?.type, "remoteOffice/done");
  cancelOfficeDialog("owner");
});

/** Unknown message kinds and malformed field maps cannot start dialogs or approve pending steps. */
test("chat dialog rejects invalid replies and cancellation releases its owner", async () => {
  const sent: RemoteOfficeResponse[] = [];
  const view: OfficeView = { context:{}, current:()=>true, post:message=>{sent.push(message);} };
  let runs=0;
  await receiveOfficeDialog("validation-owner",{type:"remoteOffice/unknown",sessionId:"synthetic-session-123"} as any,view,async()=>{runs++;});
  assert.equal(runs,0);
  const running=receiveOfficeDialog("validation-owner",{type:"remoteOffice/open",sessionId:"synthetic-session-123"},view,async ui=>{runs++;await ui.showWarningMessage("Bind?",{},"Bind");});
  const prompt=sent[0] as Extract<RemoteOfficeResponse,{type:"remoteOffice/prompt"}>;
  await receiveOfficeDialog("validation-owner",{type:"remoteOffice/reply",sessionId:"synthetic-session-123",promptId:prompt.promptId,reply:{fields:{value:"x".repeat(2000)}}},view,async()=>{});
  assert.equal(sent.length,1);
  cancelOfficeDialog("validation-owner");await running;
  assert.equal(sent.at(-1)?.type,"remoteOffice/done");
});

/** Legacy URL fields and arbitrary route URLs cannot redirect login credentials through the chat protocol. */
test("chat login rejects forged URL destinations and accepts only fixed route keys", async () => {
  const sent: RemoteOfficeResponse[] = [];
  const view: OfficeView = { context: {}, current: () => true, post: message => { sent.push(message); } };
  const sessionId = "synthetic-session-456";
  let result: any;
  const running = receiveOfficeDialog("route-owner", { type: "remoteOffice/open", sessionId }, view, async ui => {
    result = await ui.login!("global", ["Remote office", "System", "Email", "Password"], remoteRouteLabels("en"));
  });
  const prompt = sent[0] as Extract<RemoteOfficeResponse, { type: "remoteOffice/prompt" }>;
  const forgedFields: Array<Record<string, string>> = [
    { base: "https://untrusted.example/workspace/", email: "test@example.com", password: "SYNTHETIC" },
    { route: "https://untrusted.example/workspace/", email: "test@example.com", password: "SYNTHETIC" },
    { route: "__proto__", email: "test@example.com", password: "SYNTHETIC" },
  ];
  for (const fields of forgedFields) {
    await receiveOfficeDialog("route-owner", { type: "remoteOffice/reply", sessionId, promptId: prompt.promptId, reply: { fields } }, view, async () => {});
    assert.equal(result, undefined);
    assert.equal(sent.length, 1);
  }
  await receiveOfficeDialog("route-owner", { type: "remoteOffice/reply", sessionId, promptId: prompt.promptId, reply: { fields: { route: "cn", email: "test@example.com", password: "SYNTHETIC" } } }, view, async () => {});
  await running;
  assert.equal(result.route, "cn");
  assert.equal(sent.at(-1)?.type, "remoteOffice/done");
});

/** Saved credentials are resolved inside the host, not serialized as password values to the chat page. */
test("remembered login uses encrypted recall without disclosing the password to Webview", async () => {
  const sent: RemoteOfficeResponse[] = [];
  const ui = new ChatOfficePrompts("synthetic-session-789", { context: {}, current: () => true, post: message => { sent.push(message); } });
  const remembered = { email: "saved@example.com", password: "PRIVATE_SAVED_PASSWORD" };
  const login = ui.login("cn", ["Remote", "URL", "Email", "Password"], remoteRouteLabels("en"), remembered);
  const prompt = sent[0] as Extract<RemoteOfficeResponse, { type: "remoteOffice/prompt" }>;
  assert.equal(prompt.prompt.fields?.[1].value, remembered.email);
  assert.equal(prompt.prompt.fields?.[2].rememberedFor, remembered.email);
  assert.equal(prompt.prompt.fields?.[2].value, undefined);
  assert.equal(JSON.stringify(sent).includes(remembered.password), false);
  ui.reply(prompt.promptId, { fields: { route: "cn", email: "saved@example.com", password: "" } });
  assert.equal((await login).password, remembered.password);
  ui.cancel();
});

/** Changing the email requires a fresh password, while explicit replacement wins for the saved email. */
test("saved passwords cannot be silently applied to a different account", async () => {
  for (const [email, password] of [["other@example.com", ""], ["saved@example.com", "NEW_PASSWORD"]]) {
    const sent: RemoteOfficeResponse[] = [];
    const ui = new ChatOfficePrompts("synthetic-session-789", { context: {}, current: () => true, post: message => { sent.push(message); } });
    const login = ui.login("global", ["Remote", "URL", "Email", "Password"], remoteRouteLabels("en"), { email: "saved@example.com", password: "OLD_PASSWORD" });
    const prompt = sent[0] as Extract<RemoteOfficeResponse, { type: "remoteOffice/prompt" }>;
    ui.reply(prompt.promptId, { fields: { route: "global", email, password } });
    if (!password) {
      await new Promise(r=>setImmediate(r));
      const retry=sent.at(-1) as typeof prompt;
      assert.equal(retry.prompt.fields?.[0].secret,true);
      assert.ok(retry.prompt.fields?.[0].hint?.includes('password'));
      assert.equal(retry.prompt.fields?.[0].value,undefined);
      ui.reply(retry.promptId,{fields:{value:'replacement-test'}});
      const result=await login;assert.equal(result.email,email);assert.equal(result.password,'replacement-test');
    } else assert.equal((await login).password, "NEW_PASSWORD");
    ui.cancel();
  }
});
