/* eslint-env mocha */
/* eslint-disable no-underscore-dangle */
const { expect } = require('chai');
const sinon = require('sinon');
const rewire = require('rewire');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const RUNNING_VERSION = require('../../package.json').version;
const install = require('../../lib/conf/install');

const TARGET = '99.0.0';

/**
 * @param {string} code
 * @returns {Error & {code: string}}
 */
const fsError = (code) => Object.assign(new Error(`${code}: simulated`), { code });

describe('lib/package - upgrade hardening', () => {
  /** @type {string} */
  let tmp;
  /** @type {string} */
  let dest;
  /** @type {any} */
  let pkg;
  /** @type {any} */
  let releases;
  /** @type {Record<string, string>} */
  let keys;
  /** @type {any[]} */
  let versionRows;

  /**
   * @param {string} name
   * @returns {string}
   */
  const plant = (name) => {
    const dir = path.join(dest, name);
    fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'bin', 'prey'), 'x');
    return dir;
  };

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prey-hardening-'));
    dest = path.join(tmp, 'install', 'versions');
    fs.mkdirSync(dest, { recursive: true });
    keys = {};
    versionRows = [];

    pkg = rewire('../../lib/package');
    pkg.__set__('log', () => {});
    pkg.__set__('paths', { current: path.join(tmp, 'install', 'current'), versions: dest });
    pkg.__set__('storage', {
      do: (perform, opts, cb) => {
        if (perform === 'query') return cb(null, keys[opts.data] ? [{ value: keys[opts.data] }] : []);
        if (perform === 'all') return cb(null, versionRows);
        if (perform === 'set' && opts.type === 'keys') keys[opts.id] = opts.data.value;
        return typeof cb === 'function' && cb(null);
      },
    });
    releases = pkg.__get__('releases');
    releases.download_verify = sinon.stub().callsFake((version, cb) => cb(new Error('offline')));
    // must never reach a real pid
    sinon.stub(pkg, 'restart_client');
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    sinon.restore();
  });

  describe('lock between upgrade processes', () => {
    /** @type {import('child_process').ChildProcess} */
    let other;

    beforeEach(() => {
      other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    });

    afterEach(() => { other.kill(); });

    /** @param {number} at */
    const lockedByOther = (at) => {
      keys.upgradeInProgress = JSON.stringify({ version: TARGET, pid: other.pid, at });
    };

    it('leaves the folder alone while another live process is upgrading', (done) => {
      const dir = plant(TARGET);
      lockedByOther(Date.now());

      pkg.download_install(TARGET, dest, (err) => {
        expect(err.message).to.contain('already in progress');
        expect(fs.existsSync(dir)).to.equal(true);
        expect(releases.download_verify.called).to.equal(false);
        done();
      });
    });

    it('goes on when the process that held the lock is dead', (done) => {
      const dir = plant(TARGET);
      lockedByOther(Date.now());
      other.once('exit', () => {
        pkg.download_install(TARGET, dest, () => {
          expect(fs.existsSync(dir)).to.equal(false);
          expect(releases.download_verify.calledOnce).to.equal(true);
          expect(JSON.parse(keys.upgradeInProgress).pid).to.equal(process.pid);
          done();
        });
      });
      other.kill();
    });

    it('goes on when the lock is too old', (done) => {
      lockedByOther(Date.now() - 2 * 60 * 60 * 1000);
      pkg.download_install(TARGET, dest, () => {
        expect(releases.download_verify.calledOnce).to.equal(true);
        done();
      });
    });

    it('goes on when the lock is unreadable', (done) => {
      keys.upgradeInProgress = 'not json';
      pkg.download_install(TARGET, dest, () => {
        expect(releases.download_verify.calledOnce).to.equal(true);
        done();
      });
    });
  });

  it('records the failure and restarts the agent when current already points to the new version', (done) => {
    const dir = plant(TARGET);
    fs.symlinkSync(dir, path.join(tmp, 'install', 'current'), 'junction');

    pkg.download_install(TARGET, dest, (err) => {
      expect(err.message).to.contain('in use');
      expect(JSON.parse(keys.lastUpgradeFailure).version).to.equal(TARGET);
      setImmediate(() => {
        expect(pkg.restart_client.calledOnce).to.equal(true);
        done();
      });
    });
  });

  it('does not restart the agent when asked to install the running version', (done) => {
    plant(RUNNING_VERSION);
    pkg.download_install(RUNNING_VERSION, dest, (err) => {
      expect(err.message).to.contain('in use');
      setImmediate(() => {
        expect(pkg.restart_client.called).to.equal(false);
        done();
      });
    });
  });

  it('drops only the folders moved aside by earlier attempts', (done) => {
    ['1.0.0', `${TARGET}.stale-1`, '98.0.0.stale-2', 'prey-user'].forEach(plant);
    pkg.download_install(TARGET, dest, () => {
      expect(fs.readdirSync(dest).sort()).to.deep.equal(['1.0.0', 'prey-user']);
      done();
    });
  });

  describe('delete_version / activate_version (remote commands)', () => {
    /** @type {sinon.SinonStub} */
    let remove;

    beforeEach(() => {
      remove = sinon.stub().callsFake((dir, cb) => cb(null));
      pkg.__set__('remove', remove);
    });

    ['../', '..', '1.0.0/../..', '', undefined].forEach((bad) => {
      it(`delete_version rejects ${JSON.stringify(bad)}`, () => {
        pkg.delete_version(bad);
        expect(remove.called).to.equal(false);
      });
    });

    it('delete_version keeps the running version', () => {
      pkg.delete_version(RUNNING_VERSION);
      expect(remove.called).to.equal(false);
    });

    it('delete_version keeps the version current points to', () => {
      fs.symlinkSync(plant(TARGET), path.join(tmp, 'install', 'current'), 'junction');
      pkg.delete_version(TARGET);
      expect(remove.called).to.equal(false);
    });

    it('delete_version removes any other version, as the panel command does', () => {
      const dir = plant(TARGET);
      // go through the updater, which is what calls it with the options of the command
      const updater = rewire('../../lib/agent/updater');
      updater.__set__('common', { package: pkg });
      updater.__set__('system', { paths: { versions: dest } });
      updater.check('id', 'delete', { version: TARGET });
      expect(remove.calledOnceWith(dir)).to.equal(true);
      expect(pkg.restart_client.calledOnce).to.equal(true);
    });

    it('activate_version only accepts X.Y.Z', () => {
      const activate = sinon.stub(install, 'activate_new_version');
      pkg.activate_version('../../tmp/evil');
      expect(activate.called).to.equal(false);
      pkg.activate_version(TARGET);
      expect(activate.calledOnce).to.equal(true);
    });
  });

  describe('move() on windows', () => {
    /** @type {sinon.SinonStub} */
    let rename;

    beforeEach(() => {
      rename = sinon.stub();
      pkg.__set__('process', { platform: 'win32' });
      pkg.__set__('fs', { ...fs, rename });
      pkg.__set__('setTimeout', (fn) => setImmediate(fn));
    });

    it('reports an error that is not a lock, without retrying', (done) => {
      rename.callsArgWith(2, fsError('ENOENT'));
      pkg.__get__('move')('a', 'b', (err) => {
        expect(err.code).to.equal('ENOENT');
        expect(rename.callCount).to.equal(1);
        done();
      });
    });

    it('retries EBUSY and succeeds once the lock is gone', (done) => {
      rename.callsArgWith(2, null);
      rename.onFirstCall().callsArgWith(2, fsError('EBUSY'));
      pkg.__get__('move')('a', 'b', (err) => {
        expect(err).to.equal(undefined);
        expect(rename.callCount).to.equal(2);
        done();
      });
    });

    it('gives up with the error when the lock never goes away', (done) => {
      rename.callsArgWith(2, fsError('EBUSY'));
      pkg.__get__('move')('a', 'b', (err) => {
        expect(err.code).to.equal('EBUSY');
        expect(rename.callCount).to.equal(30);
        done();
      });
    });
  });

  it('cleans up and reports the success even if an earlier error was already notified', (done) => {
    versionRows = [{
      id: TARGET, from: '1.0.0', attempts: 2, notified: 'true',
    }];
    const sendEvent = sinon.stub().callsArgWith(6, null);
    pkg.__set__('send_update_event', sendEvent);
    sinon.stub(pkg, 'delete_older_versions');

    pkg.check_update_success(TARGET, dest, () => {
      expect(pkg.delete_older_versions.calledOnce).to.equal(true);
      expect(sendEvent.calledOnce).to.equal(true);
      expect(sendEvent.firstCall.args.slice(0, 5)).to.deep.equal(['update', 'success', '1.0.0', TARGET, 2]);
      done();
    });
  });

  it('delete_older_versions says so when it could not delete a version', (done) => {
    ['1.0.0', '2.0.0', '3.0.0', TARGET].forEach(plant);
    const logged = [];
    pkg.__set__('log', (msg) => {
      logged.push(msg);
      if (logged.length < 2) return;
      expect(logged).to.have.members(['Version 1.0.0 deleted', 'Unable to delete version 2.0.0: EBUSY: simulated']);
      done();
    });
    pkg.__set__('remove', (dir, cb) => cb(dir.endsWith('2.0.0') ? fsError('EBUSY') : null));
    pkg.delete_older_versions('3.0.0', TARGET, dest);
  });

  describe('download inactivity timeout', () => {
    /** @type {http.Server} */
    let server;
    /** @type {string} */
    let url;

    beforeEach((done) => {
      pkg.__set__('tmpdir', tmp);
      releases.DOWNLOAD_IDLE_MS = 400;
      server = http.createServer((req, res) => {
        if (req.url === '/silent.zip') return;
        res.writeHead(200);
        res.write('x');
        if (req.url === '/stalled.zip') return;
        let sent = 1;
        const timer = setInterval(() => {
          res.write('x');
          sent += 1;
          if (sent === 10) {
            clearInterval(timer);
            res.end();
          }
        }, 100);
      }).listen(0, '127.0.0.1', () => {
        url = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`;
        done();
      });
    });

    afterEach((done) => {
      server.close(() => done());
      server.closeAllConnections();
    });

    ['silent', 'stalled'].forEach((name) => {
      it(`fails and leaves no file behind when the server goes quiet (${name})`, (done) => {
        const cb = sinon.spy((err) => {
          expect(err.message).to.contain('Download stalled');
          expect(fs.readdirSync(tmp)).to.deep.equal(['install']);
          // a late event of the destroyed request must not call back again
          setTimeout(() => {
            expect(cb.calledOnce).to.equal(true);
            done();
          }, 50);
        });
        releases.download(`${url}/${name}.zip`, cb);
      });
    });

    it('does not cut a slow download that takes longer than the timeout', (done) => {
      const start = Date.now();
      releases.download(`${url}/slow.zip`, (err, file) => {
        expect(err).to.equal(null);
        expect(Date.now() - start).to.be.above(releases.DOWNLOAD_IDLE_MS);
        expect(fs.readFileSync(file, 'utf8')).to.equal('x'.repeat(10));
        done();
      });
    });
  });

  it('the conf CLI keeps the real reason of an EACCES error', function test() {
    this.timeout(20000);
    const preload = path.join(tmp, 'preload.js');
    // run the real cli.js, with only the db and the command itself replaced
    fs.writeFileSync(preload, `
      const root = ${JSON.stringify(ROOT)};
      require(root + '/lib/agent/startup').ensureAndCreateDb = (cb) => cb();
      require(root + '/lib/utils/configfile').load = (cb) => cb();
      require(root + '/lib/conf/install').check = (values, cb) => cb(
        Object.assign(new Error('Unable to clear leftover 99.0.0'), { code: 'EACCES' }));
    `);
    const res = spawnSync(
      process.execPath,
      ['-r', preload, path.join(ROOT, 'lib', 'conf', 'cli.js'), 'config', 'check'],
      { cwd: ROOT, encoding: 'utf8', timeout: 15000 },
    );
    expect(res.stdout).to.match(/Error! .*write permissions.*\(Unable to clear leftover 99\.0\.0\)/);
    expect(res.status).to.equal(1);
  });
});
