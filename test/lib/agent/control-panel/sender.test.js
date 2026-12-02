/* eslint-disable no-unused-expressions */
/* eslint-disable no-underscore-dangle */
/* eslint-disable no-undef */
const { expect } = require('chai');
const sinon = require('sinon');
const rewire = require('rewire');
const fs = require('fs');
const os = require('os');
const path = require('path');
const multipart = require('needle/lib/multipart');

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

  [{ a: 1 }, { a: null }, { a: { b: 'x' } }, { file: { buffer: Buffer.from('x'), content_type: 'image/jpeg' } }].forEach((data) => {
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

describe('sender report file parts', () => {
  let sender;
  let report;
  let tmpDir;
  let shot;

  beforeEach(() => {
    sender = rewire('../../../../lib/agent/control-panel/sender');
    report = sinon.stub().callsFake((data, opts, cb) => cb(null, { statusCode: 200, body: '', headers: {} }));
    sender.__set__('logger', {
      info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub(),
    });
    sender.__set__('api', { push: { methods: { report } }, keys: { get: () => ({ device: 'd' }) } });
    sender.__set__('bus', { emit: sinon.stub() });
    sender.__set__('send_status_info', false);
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prey-sender-'));
    shot = path.join(tmpDir, 'screenshot.jpg');
    fs.writeFileSync(shot, 'jpeg-bytes');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const makeRequest = (data, cb) => sender.__get__('make_request')('reports', data, {}, cb);

  it('sends a file part as a buffer with its file name, without touching the input', (done) => {
    const data = { geo: { lat: 1 }, screenshot: { file: shot, content_type: 'image/jpeg' } };
    makeRequest(data, (err) => {
      expect(err).to.be.null;
      const sent = report.firstCall.args[0];
      expect(sent.screenshot).to.deep.equal({
        buffer: Buffer.from('jpeg-bytes'), content_type: 'image/jpeg', filename: 'screenshot.jpg',
      });
      expect(sent.geo).to.deep.equal({ lat: 1 });
      expect(data.screenshot).to.deep.equal({ file: shot, content_type: 'image/jpeg' });
      done();
    });
  });

  it('drops a file removed before the upload and posts the rest', (done) => {
    const data = {
      geo: { lat: 1 },
      screenshot: { file: path.join(tmpDir, 'gone.jpg'), content_type: 'image/jpeg' },
      picture: { file: shot, content_type: 'image/jpeg' },
    };
    makeRequest(data, (err) => {
      expect(err).to.be.null;
      const sent = report.firstCall.args[0];
      expect(sent).to.not.have.property('screenshot');
      expect(sent.picture.buffer.toString()).to.equal('jpeg-bytes');
      done();
    });
  });

  it('skips the report when its only file is gone', (done) => {
    makeRequest({ screenshot: { file: path.join(tmpDir, 'gone.jpg'), content_type: 'image/jpeg' } }, (err) => {
      expect(err).to.be.an('error');
      expect(err.level).to.exist;
      expect(report.called).to.be.false;
      done();
    });
  });

  it('calls back with the error when posting throws after the files were read', (done) => {
    report.callsFake(() => { throw new Error('Both API and Device keys are needed.'); });
    makeRequest({ screenshot: { file: shot, content_type: 'image/jpeg' } }, (err) => {
      expect(err).to.be.an('error');
      expect(err.message).to.equal('Both API and Device keys are needed.');
      expect(sender.__get__('logger').error.calledOnce).to.be.true;
      done();
    });
  });

  it('does not throw from the file callback when send_report posts and the post throws', (done) => {
    report.callsFake(() => { throw new Error('boom'); });
    const { error } = sender.__get__('logger');
    error.callsFake(() => {
      // Reached only if the throw was caught; an uncaught one fails the run.
      setImmediate(done);
    });
    sender.send_report('stolen', { screenshot: { file: shot, content_type: 'image/jpeg' } });
  });

  it('builds a multipart body needle accepts from a report sent through send_report', (done) => {
    report.callsFake((data) => {
      multipart.build(data, 'b', (err, body) => {
        expect(err).to.be.null;
        expect(body).to.include('filename="screenshot.jpg"');
        expect(body).to.include('jpeg-bytes');
        expect(body).to.not.include('gone.jpg');
        done();
      });
    });
    sender.send_report('stolen', {
      screenshot: { file: shot, content_type: 'image/jpeg' },
      picture: { file: path.join(tmpDir, 'gone.jpg'), content_type: 'image/jpeg' },
    });
  });
});
