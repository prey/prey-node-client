/* eslint-disable no-unused-expressions */
/* eslint-disable no-undef */
/* eslint-disable no-underscore-dangle */
const rewire = require('rewire');
const sinon = require('sinon');
const path = require('path');
const { expect } = require('chai');

const SQLITE_ACCESS_ERR = 'Access denied to commands database, must run agent as prey user';

describe('storage_fns', () => {
  let storage;
  let dbInstance;

  // Builds a sqlite3 mock. openErr simulates a failed db.open callback; userVersion
  // is what `PRAGMA user_version` reports.
  const makeSqlite3 = (openErr = null, userVersion = 0) => ({
    Database: function FakeDB(path, cb) {
      this.run = sinon.stub().callsFake((sql, c) => c && c(null));
      this.all = sinon.stub().callsFake((sql, c) => c && c(null, []));
      this.get = sinon.stub().callsFake((sql, c) => c && c(null, { user_version: userVersion }));
      this.configure = sinon.stub();
      this.close = sinon.stub().callsFake((c) => c && c());
      dbInstance = this;
      // Async, like real sqlite3: the open callback fires after the constructor returns.
      process.nextTick(() => cb && cb(openErr));
    },
  });

  beforeEach(() => {
    storage = rewire('../../../../../lib/agent/utils/storage');
    storage.__set__('dbExists', () => '/fake');
    storage.__set__('sqlite3', makeSqlite3());
  });

  afterEach(() => {
    storage = null;
    dbInstance = null;
  });

  // ─── set ────────────────────────────────────────────────────────────────────

  describe('set', () => {
    it('should INSERT OR REPLACE a new record', (done) => {
      storage.storage_fns.set(
        { type: 'keys', id: 'testkey', data: { value: 'hello' } },
        (err) => {
          expect(err).to.be.null;
          // run call #1 = CREATE TABLE, call #2 = INSERT OR REPLACE
          expect(dbInstance.run.callCount).to.equal(2);
          expect(dbInstance.run.secondCall.args[0]).to.match(/^INSERT OR REPLACE INTO keys/);
          done();
        },
      );
    });

    it('should silently overwrite an existing record (upsert semantics)', (done) => {
      storage.storage_fns.set(
        { type: 'keys', id: 'hostname', data: { value: 'NEW' } },
        (err) => {
          expect(err).to.be.null;
          expect(dbInstance.run.secondCall.args[0]).to.match(/^INSERT OR REPLACE INTO keys/);
          done();
        },
      );
    });

    it('should close db connection after upsert', (done) => {
      storage.storage_fns.set(
        { type: 'keys', id: 'testkey', data: { value: 'hello' } },
        () => {
          expect(dbInstance.close.called).to.be.true;
          done();
        },
      );
    });

    it('should propagate init error to callback', (done) => {
      storage.__set__('sqlite3', makeSqlite3({ code: 'SQLITE_CANTOPEN' }));
      storage.storage_fns.set(
        { type: 'keys', id: 'testkey', data: { value: 'hello' } },
        (err) => {
          expect(err).to.be.an('error');
          done();
        },
      );
    });

    it('should return SQLITE_ACCESS_ERR when UPSERT fails with SQLITE_READONLY', (done) => {
      storage.storage_fns.set(
        { type: 'keys', id: 'testkey', data: { value: 'hello' } },
        (err) => {
          expect(err).to.equal(SQLITE_ACCESS_ERR);
          done();
        },
      );
      dbInstance.run.onSecondCall().callsFake((sql, c) => c({ code: 'SQLITE_READONLY' }));
    });
  });

  // ─── del ────────────────────────────────────────────────────────────────────

  describe('del', () => {
    it('should execute DELETE and call back without error', (done) => {
      storage.storage_fns.del({ type: 'keys', id: 'mykey' }, (err) => {
        expect(err).to.be.null;
        expect(dbInstance.run.callCount).to.equal(2);
        expect(dbInstance.run.secondCall.args[0]).to.include("DELETE FROM keys WHERE id = 'mykey'");
        done();
      });
    });

    it('should return SQLITE_ACCESS_ERR when DELETE fails with SQLITE_READONLY', (done) => {
      storage.storage_fns.del({ type: 'keys', id: 'mykey' }, (err) => {
        expect(err).to.equal(SQLITE_ACCESS_ERR);
        done();
      });
      dbInstance.run.onSecondCall().callsFake((sql, c) => c({ code: 'SQLITE_READONLY' }));
    });

    it('should propagate init error to callback', (done) => {
      storage.__set__('sqlite3', makeSqlite3({ code: 'SQLITE_CANTOPEN' }));
      storage.storage_fns.del({ type: 'keys', id: 'mykey' }, (err) => {
        expect(err).to.be.an('error');
        done();
      });
    });
  });

  // ─── update ─────────────────────────────────────────────────────────────────

  describe('update', () => {
    it('should UPDATE with a single column and value', (done) => {
      storage.storage_fns.update(
        { type: 'keys', id: 'hostname', columns: 'value', values: 'PC-02' },
        (err) => {
          expect(err).to.be.null;
          const sql = dbInstance.run.secondCall.args[0];
          expect(sql).to.include("value = 'PC-02'");
          expect(sql).to.include("WHERE id = 'hostname'");
          done();
        },
      );
    });

    it('should UPDATE with an array of columns and values', (done) => {
      storage.storage_fns.update(
        { type: 'keys', id: 'testkey', columns: ['c1', 'c2'], values: ['v1', 'v2'] },
        (err) => {
          expect(err).to.be.null;
          const sql = dbInstance.run.secondCall.args[0];
          expect(sql).to.include("c1 = 'v1'");
          expect(sql).to.include("c2 = 'v2'");
          done();
        },
      );
    });

    it('should return an error when columns and values arrays differ in length', (done) => {
      storage.storage_fns.update(
        { type: 'keys', id: 'testkey', columns: ['c1', 'c2'], values: ['v1'] },
        (err) => {
          expect(err).to.be.an('error');
          done();
        },
      );
    });

    it('should return an error when columns array is empty', (done) => {
      storage.storage_fns.update(
        { type: 'keys', id: 'testkey', columns: [], values: [] },
        (err) => {
          expect(err).to.be.an('error');
          done();
        },
      );
    });

    it('should return SQLITE_ACCESS_ERR when UPDATE fails with SQLITE_READONLY', (done) => {
      storage.storage_fns.update(
        { type: 'keys', id: 'hostname', columns: 'value', values: 'PC-02' },
        (err) => {
          expect(err).to.equal(SQLITE_ACCESS_ERR);
          done();
        },
      );
      dbInstance.run.onSecondCall().callsFake((sql, c) => c({ code: 'SQLITE_READONLY' }));
    });

    it('should propagate init error to callback', (done) => {
      storage.__set__('sqlite3', makeSqlite3({ code: 'SQLITE_CANTOPEN' }));
      storage.storage_fns.update(
        { type: 'keys', id: 'hostname', columns: 'value', values: 'PC-02' },
        (err) => {
          expect(err).to.be.an('error');
          done();
        },
      );
    });
  });

  // ─── all ────────────────────────────────────────────────────────────────────

  describe('all', () => {
    it('should return all rows from the table', (done) => {
      const mockRows = [{ id: 'k1', value: 'v1' }, { id: 'k2', value: 'v2' }];
      storage.storage_fns.all({ type: 'keys' }, (err, rows) => {
        expect(err).to.be.null;
        expect(rows).to.deep.equal(mockRows);
        done();
      });
      dbInstance.all.callsFake((sql, c) => c(null, mockRows));
    });

    it('should propagate init error to callback', (done) => {
      storage.__set__('sqlite3', makeSqlite3({ code: 'SQLITE_CANTOPEN' }));
      storage.storage_fns.all({ type: 'keys' }, (err) => {
        expect(err).to.be.an('error');
        done();
      });
    });

    it('should call back with (err, null) on a non-ENOENT SELECT error', (done) => {
      storage.storage_fns.all({ type: 'keys' }, (err, rows) => {
        expect(err).to.be.an('error');
        expect(rows).to.be.null;
        done();
      });
      dbInstance.all.callsFake((sql, c) => c(new Error('DB_ERROR')));
    });

    it('should close db connection on SELECT error', (done) => {
      storage.storage_fns.all({ type: 'keys' }, () => {
        expect(dbInstance.close.called).to.be.true;
        done();
      });
      dbInstance.all.callsFake((sql, c) => c(new Error('DB_ERROR')));
    });
  });

  // ─── query ──────────────────────────────────────────────────────────────────

  describe('query', () => {
    it('should return matching rows', (done) => {
      const mockRows = [{ id: 'hostname', value: 'PC-01' }];
      storage.storage_fns.query(
        { type: 'keys', column: 'id', data: 'hostname' },
        (err, rows) => {
          expect(err).to.be.null;
          expect(rows).to.deep.equal(mockRows);
          done();
        },
      );
      dbInstance.all.callsFake((sql, c) => c(null, mockRows));
    });

    it('should call back with (err, []) on ENOENT error', (done) => {
      storage.storage_fns.query(
        { type: 'keys', column: 'id', data: 'hostname' },
        (err, rows) => {
          expect(rows).to.deep.equal([]);
          done();
        },
      );
      dbInstance.all.callsFake((sql, c) => c({ code: 'ENOENT' }));
    });

    it('should close db connection on ENOENT error', (done) => {
      storage.storage_fns.query(
        { type: 'keys', column: 'id', data: 'hostname' },
        () => {
          expect(dbInstance.close.called).to.be.true;
          done();
        },
      );
      dbInstance.all.callsFake((sql, c) => c({ code: 'ENOENT' }));
    });

    it('should propagate init error to callback', (done) => {
      storage.__set__('sqlite3', makeSqlite3({ code: 'SQLITE_CANTOPEN' }));
      storage.storage_fns.query(
        { type: 'keys', column: 'id', data: 'hostname' },
        (err) => {
          expect(err).to.be.an('error');
          done();
        },
      );
    });
  });

  // ─── clear ──────────────────────────────────────────────────────────────────

  describe('clear', () => {
    it('should execute DELETE FROM table and call back without error', (done) => {
      storage.storage_fns.clear({ type: 'keys' }, (err) => {
        expect(err).to.be.null;
        // run call #1 = CREATE TABLE, call #2 = DELETE FROM keys
        expect(dbInstance.run.callCount).to.equal(2);
        expect(dbInstance.run.secondCall.args[0]).to.match(/DELETE FROM keys/);
        expect(dbInstance.close.called).to.be.true;
        done();
      });
    });

    it('should return SQLITE_ACCESS_ERR when clear fails with SQLITE_READONLY', (done) => {
      storage.storage_fns.clear({ type: 'keys' }, (err) => {
        expect(err).to.equal(SQLITE_ACCESS_ERR);
        done();
      });
      dbInstance.run.onSecondCall().callsFake((sql, c) => c({ code: 'SQLITE_READONLY' }));
    });

    it('should propagate init error to callback', (done) => {
      storage.__set__('sqlite3', makeSqlite3({ code: 'SQLITE_CANTOPEN' }));
      storage.storage_fns.clear({ type: 'keys' }, (err) => {
        expect(err).to.be.an('error');
        done();
      });
    });
  });

  // ─── device_state ─────────────────────────────────────────────────────────
  describe('device_state type', () => {
    it('is an allowed type: lazily CREATEs the table and UPSERTs the row', (done) => {
      storage.storage_fns.set(
        {
          type: 'device_state',
          id: 'current',
          data: {
            missing: 1, confirmed: 0, time: 123, retries: 0,
          },
        },
        (err) => {
          expect(err).to.be.null;
          // run call #1 = CREATE TABLE IF NOT EXISTS, call #2 = INSERT OR REPLACE
          expect(dbInstance.run.callCount).to.equal(2);
          expect(dbInstance.run.firstCall.args[0]).to.match(/^CREATE TABLE IF NOT EXISTS device_state/);
          expect(dbInstance.run.secondCall.args[0]).to.match(/^INSERT OR REPLACE INTO device_state/);
          done();
        },
      );
    });

    it('reads rows via all', (done) => {
      storage.storage_fns.all({ type: 'device_state' }, (err, rows) => {
        expect(err).to.be.null;
        expect(rows).to.be.an('array');
        done();
      });
    });

    it('deletes the row', (done) => {
      storage.storage_fns.del({ type: 'device_state', id: 'current' }, (err) => {
        expect(err).to.be.null;
        expect(dbInstance.run.secondCall.args[0]).to.match(/DELETE FROM device_state/);
        done();
      });
    });
  });

  // ─── locations ────────────────────────────────────────────────────────────
  describe('locations type', () => {
    it('is an allowed type: CREATEs the table and UPSERTs a numeric row', (done) => {
      storage.storage_fns.set(
        {
          type: 'locations',
          id: 'loc-1',
          data: {
            lat: 10.5,
            lng: -20.25,
            accuracy: 42,
            method: 'native',
            source: 'gps',
            recorded_at: '2024-01-01T00:00:00.000Z',
            sent: 1,
            send_type: 'force',
            delta: 15,
          },
        },
        (err) => {
          expect(err).to.be.null;
          expect(dbInstance.run.firstCall.args[0]).to.match(/^CREATE TABLE IF NOT EXISTS locations/);
          const sql = dbInstance.run.secondCall.args[0];
          expect(sql).to.match(/^INSERT OR REPLACE INTO locations/);
          // Numeric columns are not quoted; text columns are.
          expect(sql).to.include('10.5, -20.25, 42');
          expect(sql).to.include("'native'");
          expect(sql).to.include("'2024-01-01T00:00:00.000Z'");
          done();
        },
      );
    });

    it('emits NULL for absent numeric fields (accuracy/delta)', (done) => {
      storage.storage_fns.set(
        {
          type: 'locations',
          id: 'loc-2',
          data: {
            lat: 1,
            lng: 2,
            method: 'geoip',
            recorded_at: '2024-01-01T00:00:00.000Z',
          },
        },
        (err) => {
          expect(err).to.be.null;
          const sql = dbInstance.run.secondCall.args[0];
          // accuracy and delta are undefined → SQL NULL keyword, not quoted empty string.
          expect(sql).to.include('1, 2, NULL,');
          expect(sql).to.match(/, NULL\)$/);
          done();
        },
      );
    });

    it('reads rows via all', (done) => {
      storage.storage_fns.all({ type: 'locations' }, (err, rows) => {
        expect(err).to.be.null;
        expect(rows).to.be.an('array');
        done();
      });
    });
  });

  // ─── concurrent connections (SQLITE_MISUSE race) ────────────────────────────
  // Reproduces the conf CLI race: ensureAndCreateDb calls storage.init() outside
  // the queue while configfile's constructor runs a queued storage.do('query').
  // Open callbacks are released by hand so the second open can complete first.
  describe('concurrent connections', () => {
    const misuse = () => Object.assign(new Error('SQLITE_MISUSE: Database is closed'), { code: 'SQLITE_MISUSE' });

    const makeControlledSqlite3 = () => {
      const instances = [];
      const sqlite3 = {
        Database: function ControlledDB(dbFile, cb) {
          const self = this;
          self.closed = false;
          self.open = (err = null) => cb(err);
          self.configure = sinon.stub().callsFake(() => {
            // Real sqlite3 emits an unhandled 'error' event here, which crashes the process.
            if (self.closed) throw misuse();
          });
          self.run = sinon.stub().callsFake((sql, c) => c && c(self.closed ? misuse() : null));
          self.all = sinon.stub().callsFake((sql, c) => {
            if (!c) return;
            if (self.closed) c(misuse());
            else c(null, []);
          });
          self.close = sinon.stub().callsFake((c) => {
            self.closed = true;
            if (c) c();
          });
          instances.push(self);
        },
      };
      return { instances, sqlite3 };
    };

    it('never touches a connection another caller already closed', () => {
      const ctl = makeControlledSqlite3();
      storage.__set__('sqlite3', ctl.sqlite3);

      const results = {};
      storage.init(null, null, (err, db) => {
        results.init = { err, db };
        if (db) db.close();
      });
      storage.storage_fns.query({ type: 'keys', column: 'id', data: 'preyconf' }, (err, rows) => {
        results.query = { err, rows };
      });

      const [initDb, queryDb] = ctl.instances;
      // The later open completes first and closes its connection...
      queryDb.open();
      // ...then the earlier open completes: it must still use its own connection.
      expect(() => initDb.open()).to.not.throw();

      expect(results.query.err).to.be.null;
      expect(results.query.rows).to.deep.equal([]);
      expect(results.init.err).to.be.null;
      expect(results.init.db).to.equal(initDb);
      expect(initDb.configure.calledWith('busyTimeout')).to.be.true;
      expect(queryDb.all.calledOnce).to.be.true;
      expect(initDb.all.called).to.be.false;
    });

    it('runs each operation on the connection it opened', () => {
      const ctl = makeControlledSqlite3();
      storage.__set__('sqlite3', ctl.sqlite3);

      const errors = [];
      storage.storage_fns.set({ type: 'keys', id: 'a', data: { value: '1' } }, (err) => errors.push(err));
      storage.storage_fns.all({ type: 'keys' }, (err) => errors.push(err));

      const [setDb, allDb] = ctl.instances;
      // The first open completes last, after the second connection is closed.
      allDb.open();
      setDb.open();

      expect(errors).to.deep.equal([null, null]);
      expect(setDb.run.secondCall.args[0]).to.match(/^INSERT OR REPLACE INTO keys/);
      expect(allDb.all.calledOnce).to.be.true;
      expect(setDb.close.calledOnce).to.be.true;
      expect(allDb.close.calledOnce).to.be.true;
    });

    it('closes the connection when the type is not allowed', (done) => {
      storage.init('not_a_table', null, (err) => {
        expect(err).to.be.an('error');
        expect(dbInstance.close.calledOnce).to.be.true;
        done();
      });
    });

    it('closes the connection when CREATE TABLE fails', (done) => {
      storage.init('keys', null, (err) => {
        expect(err).to.be.an('error');
        expect(dbInstance.close.calledOnce).to.be.true;
        done();
      });
      dbInstance.run.callsFake((sql, c) => c(new Error('disk I/O error')));
    });
  });

  // ─── queue guard ─────────────────────────────────────────────────────────────
  // The storage queue runs one task at a time. A task that throws inside its
  // connection callback used to never call back, blocking every later storage
  // operation of the process (and the reads exceptions.send needs to report it).
  describe('queue guard (through storage.do)', () => {
    it('calls back with an error and closes the connection when an operation throws', (done) => {
      // set with an id but no data: `opts.data.id = ...` throws a TypeError.
      storage.do('set', { type: 'keys', id: 'k1' }, (err) => {
        expect(err).to.be.instanceOf(TypeError);
        expect(dbInstance.close.calledOnce).to.be.true;
        done();
      });
    });

    it('keeps running later operations after one throws', (done) => {
      storage.do('set', { type: 'keys', id: 'k1' }, () => {});
      storage.do('all', { type: 'keys' }, (err, rows) => {
        expect(err).to.be.null;
        expect(rows).to.deep.equal([]);
        done();
      });
    });

    it('calls back with an error when building the query throws (commands without options)', (done) => {
      // JSON.stringify(undefined).replace(...) throws inside types.commands.values.
      storage.do('set', { type: 'commands', id: 'c1', data: { command: 'start', target: 'alarm' } }, (err) => {
        expect(err).to.be.instanceOf(TypeError);
        storage.do('all', { type: 'commands' }, (err2) => {
          expect(err2).to.be.null;
          done();
        });
      });
    });

    it('calls back with an error for an unknown operation and keeps the queue running', (done) => {
      storage.do('nope', { type: 'keys' }, (err) => {
        expect(err).to.be.an('error');
        expect(err.message).to.match(/Unknown storage operation: nope/);
        storage.do('all', { type: 'keys' }, (err2) => {
          expect(err2).to.be.null;
          done();
        });
      });
    });

    it('calls back only once when the statement answers after a throw', (done) => {
      const cb = sinon.spy();
      storage.__set__('sqlite3', {
        Database: function FakeDB(p, openCb) {
          // run answers synchronously, then the caller throws on the next line.
          this.run = sinon.stub().callsFake((sql, c) => {
            if (/^INSERT/.test(sql)) { c(null); throw new Error('boom after run'); }
            return c && c(null);
          });
          this.configure = sinon.stub();
          this.close = sinon.stub().callsFake((c) => c && c());
          dbInstance = this;
          process.nextTick(() => openCb(null));
        },
      });
      storage.storage_fns.set({ type: 'keys', id: 'k1', data: { value: 'v' } }, cb);
      setTimeout(() => {
        expect(cb.calledOnce).to.be.true;
        expect(dbInstance.close.calledOnce).to.be.true;
        done();
      }, 20);
    });
  });

  // A raw `'` in a value ends the SQL literal early, and `'--` comments out the WHERE
  // so an UPDATE rewrites every row of the table: quotes must be escaped as ''.
  describe('quote escaping', () => {
    it('escapes quotes in keys values on set', (done) => {
      storage.storage_fns.set(
        { type: 'keys', id: "it's", data: { value: "unknown option '--force'" } },
        (err) => {
          expect(err).to.be.null;
          expect(dbInstance.run.secondCall.args[0])
            .to.include("VALUES ('it''s', 'unknown option ''--force''')");
          done();
        },
      );
    });

    it('escapes quotes in a stored response error', (done) => {
      const error = JSON.stringify({ message: "unknown option '--force'" });
      storage.storage_fns.set(
        {
          type: 'responses',
          id: 'r1',
          data: {
            action_id: 'a1', opts: null, out: null, error, status: 'failed', action: 'migrate', time: 't',
          },
        },
        (err) => {
          expect(err).to.be.null;
          const sql = dbInstance.run.secondCall.args[0];
          expect(sql).to.include(`'${error.replace(/'/g, "''")}'`);
          expect(sql).to.include("'null', 'null'");
          done();
        },
      );
    });

    it('escapes quotes in the value and the id on update', (done) => {
      storage.storage_fns.update(
        { type: 'keys', id: "q'id", columns: 'value', values: "x' --" },
        (err) => {
          expect(err).to.be.null;
          const sql = dbInstance.run.secondCall.args[0];
          expect(sql).to.include("value = 'x'' --'");
          expect(sql).to.include("WHERE id = 'q''id'");
          done();
        },
      );
    });

    it('escapes quotes in each value of a multi-column update', (done) => {
      storage.storage_fns.update(
        { type: 'keys', id: 'k', columns: ['id', 'value'], values: ['k', "a'b"] },
        (err) => {
          expect(err).to.be.null;
          expect(dbInstance.run.secondCall.args[0]).to.include("id = 'k', value = 'a''b'");
          done();
        },
      );
    });

    it('escapes quotes in the id on del', (done) => {
      storage.storage_fns.del({ type: 'keys', id: "o'k" }, (err) => {
        expect(err).to.be.null;
        expect(dbInstance.run.secondCall.args[0]).to.include("WHERE id = 'o''k'");
        done();
      });
    });

    it('escapes quotes in the searched value on query', (done) => {
      storage.storage_fns.query({ type: 'keys', column: 'id', data: "o'k" }, (err) => {
        expect(err).to.be.null;
        expect(dbInstance.all.firstCall.args[0]).to.include("WHERE id = 'o''k'");
        done();
      });
    });
  });

  // ─── dbPath (unified resolver) ───────────────────────────────────────────────
  describe('dbPath', () => {
    it('returns commands.db under the resolved directory', () => {
      // dbExists is stubbed to '/fake' in beforeEach.
      expect(storage.dbPath()).to.equal(path.join('/fake', 'commands.db'));
    });
  });

  // ─── migrateSchema (F5) ──────────────────────────────────────────────────────
  describe('migrateSchema', () => {
    it('reads user_version, stamps the current version and closes (baseline)', (done) => {
      storage.migrateSchema((err) => {
        expect(err).to.be.null;
        // user_version was read...
        expect(dbInstance.get.calledWith('PRAGMA user_version')).to.be.true;
        // ...and stamped to the current schema version.
        const stamp = dbInstance.run.getCalls().find((c) => /PRAGMA user_version = \d+/.test(c.args[0]));
        expect(stamp, 'expected a user_version stamp').to.not.be.undefined;
        expect(dbInstance.close.called).to.be.true;
        done();
      });
    });

    it('sets a busy timeout on the connection', (done) => {
      storage.migrateSchema(() => {
        expect(dbInstance.configure.calledWith('busyTimeout')).to.be.true;
        done();
      });
    });

    it('propagates an open error', (done) => {
      const openErr = Object.assign(new Error('cannot open'), { code: 'SQLITE_CANTOPEN' });
      storage.__set__('sqlite3', makeSqlite3(openErr));
      storage.migrateSchema((err) => {
        expect(err).to.be.an('error');
        done();
      });
    });

    it('propagates a user_version read error and closes', (done) => {
      storage.migrateSchema((err) => {
        expect(err).to.be.an('error');
        expect(dbInstance.close.called).to.be.true;
        done();
      });
      // Force the PRAGMA read to fail for this run.
      dbInstance.get.callsFake((sql, c) => c(new Error('read failed')));
    });
  });
});
