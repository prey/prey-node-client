/* eslint-env mocha */
/* eslint-disable no-underscore-dangle */
const { expect } = require('chai');
const sinon = require('sinon');
const rewire = require('rewire');
const fs = require('fs');
const os = require('os');
const path = require('path');

const RUNNING_VERSION = require('../../package.json').version;

// never the running version, whatever package.json is bumped to
const TARGET = '99.0.0';

/**
 * Rewired lib/package with an in-memory storage, a stubbed download and an
 * install that lays down the new version folder, like the real one does.
 */
const loadPackage = (tmp) => {
  const pkg = rewire('../../lib/package');
  const rows = {};
  pkg.__set__('log', () => {});
  pkg.__set__('paths', { current: path.join(tmp, 'current'), versions: path.join(tmp, 'versions') });
  pkg.__set__('storage', {
    do: (perform, opts, cb) => {
      if (perform === 'set') rows[opts.id] = opts.data.value;
      if (perform === 'query') return cb(null, rows[opts.data] !== undefined ? [{ value: rows[opts.data] }] : []);
      if (perform === 'all') return cb(null, []);
      return cb(null);
    },
  });

  const releases = pkg.__get__('releases');
  releases.download_verify = sinon.stub().callsFake((version, cb) => cb(null, `/tmp/prey-mac-${version}-x64.zip`));
  sinon.stub(pkg, 'install').callsFake((zip, dest, cb) => {
    const match = zip.match(/prey-\w+-(\d+\.\d+\.\d+)-/);
    if (!match) return cb(new Error(`not a prey package: ${zip}`));
    const version = match[1];
    fs.mkdirSync(path.join(dest, version, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(dest, version, 'bin', 'prey'), 'fresh');
    return cb(null, version);
  });

  sinon.stub(pkg, 'restart_client');

  return { pkg, releases };
};

/**
 * Plants a leftover version folder, optionally with a marker file in it.
 */
const plant = (dest, version, withFiles) => {
  const dir = path.join(dest, version);
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  if (withFiles) fs.writeFileSync(path.join(dir, 'bin', 'prey'), 'leftover');
  return dir;
};

describe('lib/package - leftover version folder on upgrade', () => {
  let tmp;
  let dest;
  let pkg;
  let releases;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prey-stale-test-'));
    dest = path.join(tmp, 'versions');
    fs.mkdirSync(dest);
    ({ pkg, releases } = loadPackage(tmp));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    sinon.restore();
  });

  it('removes the leftover folder and downloads and installs the version', (done) => {
    plant(dest, TARGET, true);

    pkg.download_install(TARGET, dest, (err, installed) => {
      expect(err).to.equal(null);
      expect(installed).to.equal(TARGET);
      expect(releases.download_verify.calledWith(TARGET)).to.equal(true);
      expect(fs.readFileSync(path.join(dest, TARGET, 'bin', 'prey'), 'utf8')).to.equal('fresh');
      done();
    });
  });

  it('cleans an empty leftover folder (no bin/prey) and reinstalls', (done) => {
    plant(dest, TARGET, false);

    pkg.download_install(TARGET, dest, (err) => {
      expect(err).to.equal(null);
      expect(releases.download_verify.calledOnce).to.equal(true);
      expect(fs.existsSync(path.join(dest, TARGET, 'bin', 'prey'))).to.equal(true);
      done();
    });
  });

  it('never removes the folder of the running version', (done) => {
    plant(dest, RUNNING_VERSION, true);

    pkg.download_install(RUNNING_VERSION, dest, (err) => {
      expect(err).to.be.an('error');
      expect(fs.readFileSync(path.join(dest, RUNNING_VERSION, 'bin', 'prey'), 'utf8')).to.equal('leftover');
      expect(releases.download_verify.called).to.equal(false);
      done();
    });
  });

  it('never removes the folder that current points to', (done) => {
    const dir = plant(dest, TARGET, true);
    fs.symlinkSync(dir, path.join(tmp, 'current'), 'junction');

    pkg.download_install(TARGET, dest, (err) => {
      expect(err).to.be.an('error');
      expect(fs.readFileSync(path.join(dest, TARGET, 'bin', 'prey'), 'utf8')).to.equal('leftover');
      expect(releases.download_verify.called).to.equal(false);
      done();
    });
  });

  it('moves the folder aside when it cannot be removed, then downloads', (done) => {
    plant(dest, TARGET, true);
    pkg.__set__('rmdir', (p, cb) => cb(Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' })));

    pkg.download_install(TARGET, dest, (err) => {
      expect(err).to.equal(null);
      const aside = fs.readdirSync(dest).filter((d) => d.startsWith(`${TARGET}.stale-`));
      expect(aside).to.have.length(1);
      expect(fs.readFileSync(path.join(dest, aside[0], 'bin', 'prey'), 'utf8')).to.equal('leftover');
      expect(fs.readFileSync(path.join(dest, TARGET, 'bin', 'prey'), 'utf8')).to.equal('fresh');
      done();
    });
  });

  it('fails with the error code and records the failure when it can neither remove nor move the folder', (done) => {
    plant(dest, TARGET, true);
    pkg.__set__('rmdir', (p, cb) => cb(Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' })));
    pkg.__set__('fs', {
      ...fs,
      rename: (from, to, cb) => cb(Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })),
    });

    pkg.download_install(TARGET, dest, (err) => {
      expect(err).to.be.an('error');
      expect(err.code).to.equal('EPERM');
      expect(releases.download_verify.called).to.equal(false);
      expect(fs.readFileSync(path.join(dest, TARGET, 'bin', 'prey'), 'utf8')).to.equal('leftover');

      pkg.get_upgrade_failure((readErr, failure) => {
        expect(readErr).to.equal(null);
        expect(failure.version).to.equal(TARGET);
        expect(failure.from).to.equal(RUNNING_VERSION);
        expect(failure.message).to.contain('EPERM');
        done();
      });
    });
  });

  ['../x', '1.2', '1.13.47/../../x'].forEach((bad) => {
    it(`get_version rejects "${bad}" without touching the disk`, (done) => {
      pkg.get_version(bad, dest, (err) => {
        expect(err).to.be.an('error');
        expect(fs.readdirSync(tmp)).to.deep.equal(['versions']);
        expect(fs.readdirSync(dest)).to.deep.equal([]);
        expect(releases.download_verify.called).to.equal(false);
        expect(pkg.install.called).to.equal(false);
        done();
      });
    });
  });
});

// The agent runs `config upgrade <version>` -> install.remote() -> pkg.get_version()
// -> pkg.download_install(). Exercise that whole path with a leftover folder on disk.
describe('conf/install remote() with a leftover version folder', () => {
  let tmp;
  let dest;
  let pkg;
  let releases;
  let install;
  let fakeProcess;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prey-stale-remote-'));
    dest = path.join(tmp, 'versions');
    fs.mkdirSync(dest);
    ({ pkg, releases } = loadPackage(tmp));

    fakeProcess = {
      env: {},
      platform: 'darwin',
      stdout: { write: sinon.stub() },
      stderr: { write: sinon.stub() },
    };

    install = rewire('../../lib/conf/install');
    install.__set__('process', fakeProcess);
    install.__set__('setTimeout', (fn) => fn());
    install.__set__('fs', { ...fs, openSync: sinon.stub().returns(99), appendFileSync: sinon.stub() });
    install.__set__('system', { tempfile_path: (f) => f });
    install.__set__('common', { version: '1.13.46' });
    install.__set__('paths', { versions: dest, bin: 'prey', log_file: path.join(tmp, 'prey.log') });
    install.__set__('shared', { log: sinon.stub(), version_manager: {} });
    install.__set__('run_synced', (bin, args, opts, cb) => cb(null, 0));
    install.__set__('pkg', pkg);
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    sinon.restore();
  });

  it('clears the leftover folder, downloads, installs and activates the version', (done) => {
    plant(dest, TARGET, true);
    // remote() swaps process.stdout for a file descriptor after detaching
    const stdoutWrite = fakeProcess.stdout.write;

    install.remote({ version: TARGET }, (err) => {
      expect(err == null).to.equal(true);
      expect(releases.download_verify.calledWith(TARGET)).to.equal(true);
      expect(fs.readFileSync(path.join(dest, TARGET, 'bin', 'prey'), 'utf8')).to.equal('fresh');
      expect(stdoutWrite.calledWith('YOUARENOTMYFATHER')).to.equal(true);
      done();
    });
  });
});
