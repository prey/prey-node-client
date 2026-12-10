/* eslint-disable no-undef */
const { expect } = require('chai');
const sinon = require('sinon');
const notifications = require('../../../../../lib/agent/control-panel/websockets/notifications');

const context = () => ({
  ws: { readyState: 3, send: sinon.stub() },
  storage: { do: sinon.stub() },
  responseQueue: {
    findInQueue: sinon.stub().returns(null),
    addToQueue: sinon.stub(),
    addToMarkedToBePushed: sinon.stub(),
  },
  logger: { error() {}, debug() {}, info() {} },
});

describe('notifyAction migrate', () => {
  afterEach(() => sinon.restore());

  it('sends the operation as the reason', () => {
    const ctx = context();
    notifications.notifyAction(ctx, {
      status: 'stopped', id: '42', action: 'migrate', out: { phase: 'launched', operation_id: 'op1' },
    });
    const sent = ctx.responseQueue.addToQueue.firstCall.args[0];
    expect(sent.body.target).to.equal('migrate');
    expect(sent.body.reason).to.deep.equal({ phase: 'launched', operation_id: 'op1' });
  });

  it('reports an error as failed with the token as the reason', () => {
    const ctx = context();
    notifications.notifyAction(ctx, {
      status: 'stopped', id: '42', action: 'migrate', err: new Error('download_failed'), out: { phase: 'failed', operation_id: 'op1' },
    });
    const { body } = ctx.responseQueue.addToQueue.firstCall.args[0];
    expect(body).to.deep.equal({
      command: 'failed', target: 'migrate', status: 'failed', reason: 'download_failed',
    });
  });

  it('stores the failed status so a reload resends it', () => {
    const ctx = context();
    notifications.notifyAction(ctx, {
      status: 'stopped', id: '42', action: 'migrate', err: new Error('linux_user_cancelled'),
    });
    const stored = ctx.storage.do.firstCall.args[1].data;
    expect(stored.status).to.equal('failed');
    // No reason column: the reload rebuilds the reason from the stored message.
    expect(stored).to.not.have.property('reason');
    expect(JSON.parse(stored.error).message).to.equal('linux_user_cancelled');
  });

  it('does not turn a migrate into failed on an error without a message', () => {
    const ctx = context();
    notifications.notifyAction(ctx, {
      status: 'started', id: '42', action: 'migrate', err: /** @type {any} */ ('null'),
    });
    const { body } = ctx.responseQueue.addToQueue.firstCall.args[0];
    expect(body.status).to.equal('started');
  });

  it('keeps a Linux success as stopped with the phase object', () => {
    const ctx = context();
    notifications.notifyAction(ctx, {
      status: 'stopped', id: '42', action: 'migrate', out: { phase: 'launching' },
    });
    const { body } = ctx.responseQueue.addToQueue.firstCall.args[0];
    expect(body.status).to.equal('stopped');
    expect(body.reason).to.deep.equal({ phase: 'launching' });
  });

  it('keeps already_migrated as a stopped success', () => {
    const ctx = context();
    const out = { phase: 'failed', operation_id: 'op1', already_migrated: true };
    notifications.notifyAction(ctx, {
      status: 'stopped', id: '42', action: 'migrate', out,
    });
    const { body } = ctx.responseQueue.addToQueue.firstCall.args[0];
    expect(body.status).to.equal('stopped');
    expect(body.reason).to.deep.equal(out);
  });

  it('keeps a manual stop as stopped without a reason', () => {
    const ctx = context();
    notifications.notifyAction(ctx, { status: 'stopped', id: '42', action: 'migrate' });
    const { body } = ctx.responseQueue.addToQueue.firstCall.args[0];
    expect(body.status).to.equal('stopped');
    expect(body).to.not.have.property('reason');
  });
});

describe('notifyAction other actions', () => {
  it('still reports an error as stopped', () => {
    const ctx = context();
    notifications.notifyAction(ctx, {
      status: 'stopped', id: '7', action: 'lock', err: new Error('boom'),
    });
    const { body } = ctx.responseQueue.addToQueue.firstCall.args[0];
    expect(body.status).to.equal('stopped');
    expect(body.reason).to.equal('boom');
  });
});

describe('notifyAction retry', () => {
  it('keeps the reason of the queued response when the retry carries none', () => {
    const ctx = context();
    ctx.ws.readyState = 1;
    ctx.responseQueue.findInQueue.returns({
      id: 'r1',
      body: {
        command: 'stopped', target: 'migrate', status: 'stopped', reason: { phase: 'launching' },
      },
    });
    notifications.notifyAction(ctx, {
      status: 'stopped', id: '42', action: 'migrate', respId: 'r1', fromWithin: true,
    });
    const sent = JSON.parse(ctx.ws.send.firstCall.args[0]);
    expect(sent.body.reason).to.deep.equal({ phase: 'launching' });
  });
});
