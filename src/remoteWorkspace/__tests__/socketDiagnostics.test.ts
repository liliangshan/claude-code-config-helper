/** @file Extension socket diagnostics count transport evidence without disclosing payloads or changing connections. */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { installVscodeStub } from '../../chat/__tests__/testUtils/vscodeStub';
installVscodeStub({ values: {} });
const { Logger } = require('../../logger') as typeof import('../../logger');
const { RemoteSocketDiagnostics } = require('../socketDiagnostics') as typeof import('../socketDiagnostics');

/** Exercise real event listeners with synthetic data and assert close-reason/error payloads never reach logs. */
test('socket lifecycle logging is bounded and never publishes raw errors, payloads or close reasons', t => {
  const events: any[] = [];
  t.mock.method(Logger, 'info', (_name: string, value: unknown) => { events.push(value); });
  const socket = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, send() { assert.fail('Diagnostics cannot send'); }, close() { assert.fail('Diagnostics cannot close'); } });
  const diagnostics = new RemoteSocketDiagnostics(socket);
  diagnostics.hello('a'.repeat(48));
  socket.emit('ping', Buffer.from('PRIVATE_PING'));
  socket.emit('message', Buffer.from('PRIVATE_MESSAGE'));
  socket.emit('error', Object.assign(new Error('PRIVATE_ERROR'), { code: 'ECONNRESET' }));
  socket.emit('unexpected-response', { authorization: 'PRIVATE_HEADER' }, { statusCode: 502 });
  socket.emit('close', 1006, Buffer.from('PRIVATE_CLOSE'));
  diagnostics.retry(5500); diagnostics.dispose();
  assert.equal(events.filter(event => event.event === 'close').length, 1);
  assert.equal(events.some(event => event.event === 'local_disconnect'), false);
  assert.equal(events.find(event => event.event === 'close').pingReceived, 1);
  assert.equal(events.find(event => event.event === 'close').connectionId, 'a'.repeat(48));
  assert.equal(events.find(event => event.event === 'handshake_rejected').retryScheduled, false);
  assert.equal(events.at(-1).retryMs, 5500);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_/);
});
