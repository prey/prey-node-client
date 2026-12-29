/* eslint-env mocha */
/* eslint-disable no-underscore-dangle */
const { expect } = require('chai');
const sinon = require('sinon');
const rewire = require('rewire');
const fs = require('fs');
const os = require('os');
const path = require('path');

describe('tasks.activate - upgrade debug log', () => {
  let tmp;
  let debugLog;
  let tasks;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prey-activate-'));
    debugLog = path.join(tmp, 'debug.log');
    tasks = rewire('../../../../lib/conf/tasks/index');
    // never touch the real log in /tmp
    tasks.__set__('debug_log_path', debugLog);
    tasks.__set__('paths', { config: tmp, versions: tmp, current: path.join(tmp, 'current') });
    tasks.__set__('shared', {
      log: () => {},
      // stop here: the rest of the activation is not under test
      version_manager: { set_current: sinon.stub().callsArgWith(1, new Error('stop')) },
    });
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    sinon.restore();
  });

  it('drops the log left by earlier versions and starts a private one', (done) => {
    fs.writeFileSync(debugLog, '--token=FAKE_SECRET\n', { mode: 0o644 });

    tasks.activate({}, (err) => {
      expect(err.message).to.equal('stop');
      const logged = fs.readFileSync(debugLog, 'utf8');
      expect(logged).to.not.contain('FAKE_SECRET');
      expect(logged).to.contain('setUpVersion() called');
      // eslint-disable-next-line no-bitwise
      expect(fs.statSync(debugLog).mode & 0o777).to.equal(0o600);
      done();
    });
  });

  it('activates when there is no earlier log', (done) => {
    tasks.activate({}, (err) => {
      expect(err.message).to.equal('stop');
      expect(fs.existsSync(debugLog)).to.equal(true);
      done();
    });
  });
});
