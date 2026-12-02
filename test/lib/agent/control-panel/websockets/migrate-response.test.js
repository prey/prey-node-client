/* eslint-disable no-underscore-dangle */
/* eslint-disable no-undef */
// Exercises the real path a migrate response takes: hooks 'action' →
// websockets.notify_action → notifications.notifyAction → ws.send, plus the
// retry loop and the reload from the responses table.
const rewire = require('rewire');
const sinon = require('sinon');
const { expect } = require('chai');
const { EventEmitter } = require('events');

const WS = '../../../../../lib/agent/control-panel/websockets';

describe('migrate response through hooks and the response queue', () => {
  let websockets;
  let responseQueue;
  let ws;
  let storage;
  let hooks;

  const sentBodies = () => ws.send.getCalls().map((c) => JSON.parse(c.args[0]).body);

  beforeEach(() => {
    websockets = rewire(WS);
    responseQueue = rewire(`${WS}/queues/response-queue`);
    ws = { readyState: 1, send: sinon.stub() };
    storage = { do: sinon.stub() };
    websockets.__set__('connection', { getWebSocket: () => ws });
    websockets.__set__('storage', storage);
    websockets.__set__('responseQueue', responseQueue);
    websockets.__set__('logger', { error() {}, debug() {}, info() {} });
    hooks = new EventEmitter();
    // Same wiring as control-panel/index.js.
    hooks.on('action', websockets.notify_action);
  });

  const retry = () => responseQueue.retryQueuedResponses(websockets.notify_action);

  it('sends a migrate error as failed, and the retry keeps it', () => {
    hooks.emit('action', 'stopped', 'cmd-1', 'migrate', { target: 'migrate' }, new Error('linux_user_cancelled'));
    retry();
    const [first, second] = sentBodies();
    const expected = {
      command: 'failed', target: 'migrate', status: 'failed', reason: 'linux_user_cancelled',
    };
    expect(first).to.deep.equal(expected);
    expect(second).to.deep.equal(expected);
  });

  it('sends a migrate success as stopped, and the retry keeps the phase', () => {
    hooks.emit('action', 'stopped', 'cmd-2', 'migrate', { target: 'migrate' }, null, { phase: 'launching', operation_id: 'op1' });
    retry();
    const [first, second] = sentBodies();
    expect(first.status).to.equal('stopped');
    expect(first.reason).to.deep.equal({ phase: 'launching', operation_id: 'op1' });
    expect(second).to.deep.equal(first);
  });

  describe('after a restart (reload from the responses table)', () => {
    const load = (row) => {
      const db = { do: sinon.stub().callsFake((action, opts, cb) => { if (action === 'all') cb(null, [row]); }) };
      responseQueue.loadFromStorage(db, { MAX_RESPONSE_AGE: 60 * 60 * 1000 }, () => {});
    };
    const row = (data) => ({
      id: 'resp-1', action: 'migrate', action_id: 'cmd-3', time: new Date().toISOString(), retries: 1, opts: 'migrate', ...data,
    });

    it('resends a stored failure as failed with its token', () => {
      load(row({
        status: 'failed', error: '{}', reason: JSON.stringify('capture_conflict'), out: null,
      }));
      retry();
      expect(sentBodies()[0]).to.deep.equal({
        command: 'failed', target: 'migrate', status: 'failed', reason: 'capture_conflict',
      });
    });

    it('resends a stored success with the phase object, not a string', () => {
      const out = { phase: 'launched', operation_id: 'op1' };
      load(row({
        status: 'stopped', error: null, reason: JSON.stringify(out), out: JSON.stringify(out),
      }));
      retry();
      const body = sentBodies()[0];
      expect(body.status).to.equal('stopped');
      expect(body.reason).to.deep.equal(out);
    });

    it('ignores an unparsable stored reason', () => {
      load(row({
        status: 'stopped', error: null, reason: '{not json', out: null,
      }));
      expect(responseQueue.getQueue()[0].body).to.not.have.property('reason');
    });
  });
});
