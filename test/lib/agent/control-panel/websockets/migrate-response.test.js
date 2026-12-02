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
    const COLUMNS = ['id', 'action_id', 'opts', 'out', 'error', 'status', 'action', 'time', 'retries'];

    // A row as the responses table returns it: values() quotes every value, so a
    // null comes back as the text 'null', and there is no reason column.
    const asStored = (data) => COLUMNS.reduce((stored, key) => {
      stored[key] = key === 'retries' ? 0 : `${data[key]}`;
      return stored;
    }, {});

    const load = (rows) => {
      const db = { do: sinon.stub().callsFake((action, opts, cb) => { if (action === 'all') cb(null, rows); }) };
      responseQueue.loadFromStorage(db, { MAX_RESPONSE_AGE: 60 * 60 * 1000 }, () => {});
    };

    // Emits the action while offline (stored, not sent), then reloads what was
    // written into a fresh queue, as after an agent restart.
    const emitThenRestart = (...args) => {
      ws.readyState = 3;
      hooks.emit('action', ...args);
      const rows = storage.do.getCalls()
        .filter((c) => c.args[0] === 'set' && c.args[1].type === 'responses')
        .map((c) => asStored({ id: c.args[1].id, ...c.args[1].data }));
      responseQueue = rewire(`${WS}/queues/response-queue`);
      websockets.__set__('responseQueue', responseQueue);
      load(rows);
      ws.readyState = 1;
    };

    it('keeps a started migrate as started', () => {
      emitThenRestart('started', 'cmd-3', 'migrate', { target: 'migrate' });
      retry();
      expect(sentBodies()).to.deep.equal([{ command: 'started', target: 'migrate', status: 'started' }]);
    });

    it('keeps a launched migrate as stopped with the phase object', () => {
      const out = { phase: 'launched', operation_id: 'op1' };
      emitThenRestart('stopped', 'cmd-3', 'migrate', { target: 'migrate' }, null, out);
      retry();
      expect(sentBodies()).to.deep.equal([{
        command: 'stopped', target: 'migrate', status: 'stopped', reason: out,
      }]);
    });

    it('resends a failure as failed with its token', () => {
      emitThenRestart('stopped', 'cmd-3', 'migrate', { target: 'migrate' }, new Error('capture_conflict'));
      retry();
      expect(sentBodies()).to.deep.equal([{
        command: 'failed', target: 'migrate', status: 'failed', reason: 'capture_conflict',
      }]);
    });

    it('resends a legacy failure row (error "{}") as failed, without a reason', () => {
      load([asStored({
        id: 'resp-1', action_id: 'cmd-4', opts: 'migrate', out: null, error: '{}', status: 'failed', action: 'migrate', time: new Date().toISOString(),
      })]);
      retry();
      expect(sentBodies()).to.deep.equal([{ command: 'failed', target: 'migrate', status: 'failed' }]);
    });

    it('resends a fullwipe failure with its target', () => {
      const err = Object.assign(new Error('boom'), { code: 5 });
      emitThenRestart('stopped', 'cmd-6', 'fullwipe', { target: 'fullwipe' }, err);
      retry();
      expect(sentBodies()).to.deep.equal([{
        command: 'stopped', status: 'stopped', reason: { status_code: 5, status_msg: 'boom' }, target: 'fullwipe',
      }]);
    });

    it('loads a row without a stored target with null opts', () => {
      load([asStored({
        id: 'resp-1', action_id: 'cmd-7', opts: null, out: null, error: null, status: 'started', action: 'alarm', time: new Date().toISOString(),
      })]);
      expect(responseQueue.getQueue()[0].opts).to.equal(null);
    });

    it('deletes a row whose time cannot be parsed instead of keeping it forever', () => {
      const rows = [asStored({
        id: 'resp-bad', action_id: 'cmd-8', opts: null, out: null, error: null, status: 'started', action: 'alarm', time: null,
      })];
      const db = { do: sinon.stub().callsFake((action, opts, cb) => { if (action === 'all') cb(null, rows); }) };
      responseQueue.loadFromStorage(db, { MAX_RESPONSE_AGE: 60 * 60 * 1000 }, () => {});
      expect(responseQueue.getQueue()).to.have.length(0);
      expect(db.do.calledWith('del', { type: 'responses', id: 'resp-bad' })).to.equal(true);
    });

    it('ignores an unparsable stored out', () => {
      load([asStored({
        id: 'resp-1', action_id: 'cmd-5', opts: 'migrate', out: '{not json', error: null, status: 'stopped', action: 'migrate', time: new Date().toISOString(),
      })]);
      const [queued] = responseQueue.getQueue();
      expect(queued.out).to.equal(undefined);
      expect(queued.error).to.equal(null);
    });
  });
});
