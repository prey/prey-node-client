/* eslint-disable no-underscore-dangle */
/* eslint-disable no-undef */
const { expect } = require('chai');
const sinon = require('sinon');
const rewire = require('rewire');

describe('sender.notify_action migrate', () => {
  it('sends the operation as the reason', () => {
    const sender = rewire('../../../../lib/agent/control-panel/sender');
    const send = sinon.stub();
    sender.__set__('send', send);
    sender.notify_action('stopped', '42', 'migrate', {}, null, { phase: 'launched', operation_id: 'op1' });
    expect(send.firstCall.args[0]).to.equal('response');
    expect(send.firstCall.args[1].reason).to.deep.equal({ phase: 'launched', operation_id: 'op1' });
    expect(send.firstCall.args[1].status).to.equal('stopped');
  });

  it('reports an error as failed with the token as the reason', () => {
    const sender = rewire('../../../../lib/agent/control-panel/sender');
    const send = sinon.stub();
    sender.__set__('send', send);
    sender.notify_action('stopped', '42', 'migrate', {}, new Error('capture_conflict'));
    expect(send.firstCall.args[1]).to.deep.equal({
      command: 'start', target: 'migrate', status: 'failed', reason: 'capture_conflict',
    });
  });

  it('keeps other actions stopped on error', () => {
    const sender = rewire('../../../../lib/agent/control-panel/sender');
    const send = sinon.stub();
    sender.__set__('send', send);
    sender.notify_action('stopped', '42', 'lock', {}, new Error('boom'));
    expect(send.firstCall.args[1].status).to.equal('stopped');
  });
});

describe('sender empty multipart reports', () => {
  let sender;
  let report;
  let emit;

  beforeEach(() => {
    sender = rewire('../../../../lib/agent/control-panel/sender');
    report = sinon.stub().callsFake((data, opts, cb) => cb(null, { statusCode: 200, body: '', headers: {} }));
    emit = sinon.stub();
    sender.__set__('logger', {
      info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub(),
    });
    sender.__set__('api', { push: { methods: { report } }, keys: { get: () => ({ device: 'd' }) } });
    sender.__set__('bus', { emit });
    sender.__set__('send_status_info', false);
  });

  [{}, { a: {} }, { a: { b: {} } }].forEach((data) => {
    it(`skips the request and returns a non-reportable error for ${JSON.stringify(data)}`, (done) => {
      const makeRequest = sender.__get__('make_request');
      makeRequest('reports', data, {}, (err) => {
        expect(err).to.be.an('error');
        expect(err.level).to.exist;
        expect(report.called).to.be.false;
        expect(emit.called).to.be.false;
        done();
      });
    });
  });

  [{ a: 1 }, { a: null }, { a: { b: 'x' } }, { file: { file: '/tmp/x', content_type: 'image/jpeg' } }].forEach((data) => {
    it(`posts the report for ${JSON.stringify(data)}`, (done) => {
      const makeRequest = sender.__get__('make_request');
      makeRequest('reports', data, {}, (err) => {
        expect(err).to.be.null;
        expect(report.calledOnce).to.be.true;
        expect(report.firstCall.args[1].multipart).to.be.true;
        done();
      });
    });
  });

  it('does not throw when the report hook sends an empty stolen report', () => {
    expect(() => sender.send_report('stolen', {})).to.not.throw();
    expect(report.called).to.be.false;
    expect(emit.called).to.be.false;
  });

  it('posts a non-empty stolen report through send_report', () => {
    sender.send_report('stolen', { geo: { lat: 1, lng: 2 } });
    expect(report.calledOnce).to.be.true;
  });
});
