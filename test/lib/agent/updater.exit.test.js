/* eslint-env mocha */
/* eslint-disable no-underscore-dangle */
const { EventEmitter } = require('events');
const { expect } = require('chai');
const sinon = require('sinon');
const rewire = require('rewire');

// goes through check_for_update, which is how the agent calls the upgrade process
describe('agent/updater - result of the upgrade process', () => {
  let updater;
  let logger;
  let folderExists;
  let child;

  beforeEach(() => {
    updater = rewire('../../../lib/agent/updater');
    child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    logger = {
      info: sinon.stub(),
      notice: sinon.stub(),
      warn: sinon.stub(),
      debug: sinon.stub(),
      error: sinon.stub(),
    };
    updater.__set__('common', {
      version: '1.13.41',
      package: {
        new_version_available: (branch, current, cb) => cb(null, '1.13.42', 'https://downloads'),
        get_upgrade_failure: (cb) => cb(null, null),
      },
    });
    updater.__set__('config', { load: (cb) => cb(), getData: () => false });
    updater.__set__('needle', { put: (url, data, opts, cb) => cb() });
    updater.__set__('childProcess', { spawn: sinon.stub().returns(child) });
    updater.__set__('system', { paths: { versions: '/versions', package: '/pkg', package_bin: '/pkg/bin/prey' } });
    updater.__set__('exists', () => folderExists);
    updater.__set__('logger', logger);
    // skip the delayed winsvc check
    updater.__set__('setTimeout', () => {});
  });

  afterEach(() => sinon.restore());

  const upgrade = (code) => {
    const cb = sinon.stub();
    updater.check_for_update(cb);
    child.emit('exit', code);
    expect(cb.calledOnce).to.equal(true);
    expect(updater.upgrading).to.equal(false);
    return cb.firstCall.args[0];
  };

  it('reports the failure, not "already installed", when a leftover folder is still there', () => {
    folderExists = true;
    expect(upgrade(1)).to.be.an('error').with.property('message', 'Upgrade to 1.13.42 failed. Exit code: 1');
  });

  it('reports the failure when there is no folder', () => {
    folderExists = false;
    expect(upgrade(1).message).to.equal('Upgrade to 1.13.42 failed. Exit code: 1');
  });

  it('still returns an error on exit code 0 with the folder in place, since the agent only boots on error', () => {
    folderExists = true;
    expect(upgrade(0)).to.be.an('error').with.property('message', 'Version already installed');
  });

  it('returns no error on exit code 0 without the folder', () => {
    folderExists = false;
    expect(upgrade(0)).to.equal(undefined);
  });

  it('logs the failure when there is no callback', () => {
    folderExists = true;
    updater.check_for_update();
    child.emit('exit', 1);
    expect(logger.warn.calledOnce).to.equal(true);
    expect(logger.warn.firstCall.args[0].message).to.contain('failed. Exit code: 1');
  });
});
