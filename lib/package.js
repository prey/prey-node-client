// @ts-check
const fs              = require('fs');
const path            = require('path');
const needle          = require('needle');
const createHash      = require('crypto').createHash;
const rmdir           = require('rimraf');
const cp              = require('child_process');
const whenever        = require('whenever');
const remove          = require('remover');
const storage         = require('./agent/utils/storage');
const is_greater_than = require('./agent/helpers').is_greater_than;
const paths           = require('./system/paths');
const os_name         = process.platform.replace('win32', 'windows').replace('darwin', 'mac');
const arch            = require('arch')();
const tmpdir          = os_name == 'windows' ? process.env.WINDIR + '\\Temp' : '/tmp';
const delayed         = whenever('buckle');
const fetchEnvVar = require('./utils/fetch-env-var');
const { VERSION_PATTERN } = require('./constants/version');

var npm_package_url = 'https://registry.npmjs.org/prey';

var releases_host   = fetchEnvVar('prey_host_releases') || fetchEnvVar('PREY_HOST_RELEASES') || 'https://downloads.preyproject.com',
    releases_url    = releases_host + '/prey-client-releases/node-client/',
    latest_text     = 'latest.txt',
    checksums       = 'shasums.json',
    package_format  = '.zip';

var MAX_UPDATE_ATTEMPS = 60;

/////////////////////////////////////////////////////////
// helpers

var log = function(str) {
  if (process.stdout.writable)
    process.stdout.write(str + '\n');
};

// returns sha1 checksum for file
var checksum_for = function(file, cb) {
  var error,
      hash   = createHash('sha1'),
      stream = fs.createReadStream(file);

  stream.on('data', function(chunk) {
    hash.update(chunk);
  });

  stream.on('error', function(e) {
    if (!error) cb(e);
    error = e;
  })

  stream.on('end', function() {
    if (!error) cb(null, hash.digest('hex'));
  });
}

var unpack = function(zip, dest, cb) {
  if (process.platform != 'darwin')
    return delayed.buckle.open(zip, dest, cb);

  // on OSX, we'll use ditto to ensure extended attributes are kept
  var cmd = 'ditto -xk ' + zip + ' ' + dest;

  // increase maxBuffer to avoid [stderr maxBuffer exceeded]
  cp.exec(cmd, { maxBuffer: 1024 * 1024 * 64 }, cb);
}

var move = function(from, to, cb) {
  if (process.platform != 'win32')
    return fs.rename(from, to, cb);

  // on windows, antivirus softwares lock new folders until all files are scanned
  // which causes a EPERM error when doing a fs.rename. to prevent this from ruining
  // the process, we'll retry the fs.rename 10 times every one second if we do get a EPERM error.
  function like_a_boss(attempt) {
    fs.rename(from, to, function(err) {
      if (err) log(`Error on attempt ${attempt} when moving directory: ${err.message}`);

      if (!err) cb();
      else if (['EPERM', 'EACCES', 'EBUSY'].indexOf(err.code) === -1) // not a lock, retrying won't help
        cb(err);
      else if (attempt >= 30) // max attempts reached, so give up.
        cb(err);
      else
        setTimeout(function() { like_a_boss(attempt + 1) }, 1000);

    })
  }

  like_a_boss(1);
}

var send_update_event = (type, status, old_version, new_version, attempt, error, cb) => {
  const config = require('./utils/configfile');
  var shared = require('./conf/shared');

  shared.keys.verify_current(function(err) {
    if (err) return cb(err);
    config.load(() => {
      pkg.get_update_data((res) => {
        var data = {
          name: 'client_install',
          info: {
            type:     type,
            status:   status,
            old_ver:  old_version,
            new_ver:  new_version,
            attempt:  attempt,
            error:    error,
            location: res.location,
            ip:       res.public_ip,
            country:  res.country,
            arch:     arch,
            os:       os_name,
            key:      config.getData('control-panel.device_key').toString() || null
          }
        }
  
        pkg.post_event(data, cb);
        // Get the local IP, the country and location
      });
    });
  });
}

/////////////////////////////////////////////////////////
// releases module

var releases = {};

/**
 * @param {(err: Error|null, ver?: string) => void} cb
 */
releases.get_stable_version = function(cb) {
  const common = require('./agent/common');
  const config = require('./utils/configfile');
  config.load(() => {
    const keyData = config.getData('control-panel.device_key');
    let key = keyData ? keyData.toString() : null;
    // Only attach user-agent when it has a value; passing undefined as a header
    // makes needle/Node throw ERR_HTTP_INVALID_HEADER_VALUE. (OWCA-639)
    var headers = { 'resource-dk': key };
    if (common.system.user_agent) headers['user-agent'] = common.system.user_agent;
    var options = { headers };
    needle.get(releases_url + latest_text, key ? options : null, function(err, resp, body) {
      var ver = body && body.toString().trim();
      // log('Latest upstream version: ' + ver);
  
      cb(err, ver);
    });
  });
}

releases.get_edge_version = function(cb) {
  needle.get(npm_package_url, { parse: true }, function(err, resp, body) {
    if (err) return cb(err);

    var version = body['dist-tags'] && body['dist-tags'].latest;
    if (version)
      return cb(null, version.toString().trim());

    cb(new Error('Unable to figure out latest edge version.'));
  })
}

// needle has no read timeout by default, so a server that keeps the connection open
// without sending data would hang the upgrade (and the agent waiting for it) forever
releases.DOWNLOAD_IDLE_MS = 60 * 1000;

/**
 * Downloads `url` into the temp dir. The body is written to a `.part` file and only
 * renamed to its final name once the transfer completes, so an interrupted download
 * (e.g. the machine sleeps mid-transfer) is never mistaken for a cached package.
 * @param {string} url
 * @param {(err: (Error|null), file?: string) => void} cb
 */
releases.download = (url, cb) => {
  const file = path.join(tmpdir, path.basename(url));
  const part = `${file}.part`;
  /**
   * @param {(Error|null)} err
   * @param {string} [result]
   */
  const done = (err, result) => {
    if (typeof cb === 'function') cb(err, result);
  };

  /**
   * @param {Error} err
   */
  const fail = (err) => {
    fs.unlink(part, () => done(err));
  };

  if (fs.existsSync(file)) {
    log('Package already downloaded, moving on...');
    done(null, file);
    return;
  }

  // drop leftovers from a previous interrupted download
  try { fs.unlinkSync(part); } catch (e) { /* not there */ }

  log(`Downloading package: ${url}`);

  let finished = false;
  /**
   * @param {(Error|null)} err
   * @param {any} [resp]
   * @param {any} [data]
   */
  const onResponse = (err, resp, data) => {
    if (finished) return;
    finished = true;

    if (err || !resp || resp.statusCode !== 200) {
      fail(err || new Error(`Unexpected response: \n\n${data ? data.toString() : ''}`));
      return;
    }

    if (!fs.existsSync(part)) {
      fail(new Error('File not found!'));
      return;
    }

    fs.rename(part, file, (renameErr) => {
      if (renameErr) {
        fail(renameErr);
        return;
      }

      log(`Got file: ${file}`);
      done(null, file);
    });
  };

  const { request } = needle.get(url, { output: part }, onResponse) || {};
  if (!request) return;
  // socket inactivity, not total time: a slow download that keeps going is not cut
  request.setTimeout(releases.DOWNLOAD_IDLE_MS, () => {
    const err = new Error(`Download stalled: no data for ${releases.DOWNLOAD_IDLE_MS / 1000}s`);
    request.destroy(err);
    onResponse(err);
  });
};

releases.verify_checksum = function(version, filename, file, cb) {
  function parse_sums(body) {
    if (typeof body == 'object')
      return body;

    var data = {};
    try { data = JSON.parse(body) } catch(e) { /* bummer */ };
    return data;
  }

  var url = releases_url + version + '/' + checksums;
  log('Fetching checksums: ' + url);

  needle.get(url, { parse: true }, function(err, resp) {
    if (err) return cb(err);

    var checksum = parse_sums(resp.body)[filename];
    if (!checksum)
      return cb(new Error('Unable to retrieve checksum for ' + filename));

    log('Got checksum from remote: ' + checksum + '. Calculating file hash...');

    checksum_for(file, function(err, res) {
      var valid = (res && res.trim() == checksum.trim());
      cb(err, valid);
    })
  })
}


releases.download_verify = function(version, cb) {
  if (os_name === 'mac'){
    cp.exec('sysctl sysctl.proc_translated', (err, stdout) => {
      if(err) {
        download_file(version, arch, cb);
      }else{
        const stdSlice = stdout.slice(stdout.length - 2, stdout.length - 1);
        if (parseInt(stdSlice) === 1) {
          download_file(version, 'arm64', cb);
        } else {
          cp.exec('arch', (errArch, stdoutArch) => {
            if (errArch) {
              download_file(version, arch, cb);
            } else { 
              download_file(version, stdoutArch, cb);
            }
          });
        }
      }
    });
  }else{
    download_file(version, arch, cb);
  }
}

const download_file = (version, _arch, cb) => {
  log(`Download file - version: ${version}/arch: ${_arch}`);
  var release = ['prey', os_name, version, _arch].join('-') + package_format,
  url     = releases_url + version + '/' + release;

  releases.download(url, function(err, file) {
    if (err) return cb(err);

    releases.verify_checksum(version, release, file, function(err, valid) {
      if (err || !valid) {
        return fs.unlink(file, function() {
          return cb && cb(err || new Error('Invalid checksum for file: ' + release));
        })
      }

      log('File checksum is valid! ' + file)
      return cb && cb(null, file);
    })
  });
};

/////////////////////////////////////////////////////////
// the package module

var pkg = {};

pkg.post_event = (data, cb) => {
  const common = require('./agent/common');
  const config = require('./utils/configfile');
  const protocol = config.getData('control-panel.protocol');
  const host = config.getData('control-panel.host');
  const url = `${protocol}://${host}/api/v2/telemetry`;

  var opts = {
    json: true,
    user_agent: common.system.user_agent
  }
  needle.post(url, data, opts, (err) => {
    return cb && cb(err);
  });
}

/**
 * @param {(err?: (Error|null)) => void} cb
 */
pkg.delete_attempts = (cb) => {
  storage.do('clear', { type: 'versions' }, (err) => {
    if (err) {
      if (typeof cb === 'function') cb(new Error(`Error deleting update attempts registry: ${err.message}`));
      return;
    }
    // a forced upgrade (reset command) must not be held back by the failure backoff
    pkg.clear_upgrade_failure(() => {
      if (typeof cb === 'function') cb(null);
    });
  });
};

// Last failed activation of a new version, kept in the `keys` table. The activation
// runs after the upgrade process detached from the agent, so this is the only way
// for the agent to learn about the failure (to back off and to report the real error).
pkg.UPGRADE_FAILURE_KEY = 'lastUpgradeFailure';

/**
 * @typedef {Object} UpgradeFailure
 * @property {string} version - version whose activation failed
 * @property {string} from - version that was running
 * @property {(number|null)} code - exit code of the activation process
 * @property {string} message
 * @property {number} at - epoch ms of the failure
 */

/**
 * @param {{version: string, from: string, code: (number|null), message: string}} data
 * @param {(err: (Error|null)) => void} cb
 */
pkg.save_upgrade_failure = (data, cb) => {
  const record = {
    version: data.version,
    from: data.from,
    code: data.code,
    // single quotes would break the raw SQL interpolation in storage
    message: String(data.message || '').replace(/'/g, ''),
    at: Date.now(),
  };
  const value = JSON.stringify(record).replace(/'/g, '');

  storage.do('set', { type: 'keys', id: pkg.UPGRADE_FAILURE_KEY, data: { value } }, (err) => {
    if (typeof cb === 'function') cb(err || null);
  });
};

/**
 * Calls back with the stored failure, or null when there is none or it is unreadable.
 * @param {(err: (Error|null), failure?: (UpgradeFailure|null)) => void} cb
 */
pkg.get_upgrade_failure = (cb) => {
  const query = { type: 'keys', column: 'id', data: pkg.UPGRADE_FAILURE_KEY };
  storage.do('query', query, (err, rows) => {
    if (err) {
      cb(err, null);
      return;
    }
    if (!rows || rows.length === 0) {
      cb(null, null);
      return;
    }

    let parsed = null;
    try { parsed = JSON.parse(rows[0].value); } catch (e) { /* corrupt value, ignore */ }
    const valid = parsed && typeof parsed.version === 'string' && Number.isFinite(parsed.at);
    cb(null, valid ? parsed : null);
  });
};

/**
 * @param {(err: (Error|null)) => void} cb
 */
pkg.clear_upgrade_failure = (cb) => {
  storage.do('del', { type: 'keys', id: pkg.UPGRADE_FAILURE_KEY }, (err) => {
    if (typeof cb === 'function') cb(err || null);
  });
};

// Update local update attemps db until the maximum number is reached, after that there's not gonna be
// more update attemps and the user is gonna be notified.


pkg.update_version_attempt = (old_version, new_version, attempt_plus, set_notified, error, cb) => {
  var create_version = function(version, cb) {
    // Before creating the registry the table it's cleared
    storage.do('clear', {type: 'versions'}, (err) => {
      if (err) return cb(new Error("Unable to edit local database, update cancelled"));
      storage.do('set', {type: 'versions', id: version, data: {from: old_version, to: new_version, attempts: 1, notified: 0}}, function(err) {
        if (err) return cb(new Error("Couldn't open local database, update cancelled"));
        return cb(null, true)
      })
    })
  }

  storage.do('all', {type: 'versions'}, (err, db) => {
    if (err || !db) return cb(new Error("Unable to load local database"));

    var db_version = db.find(x => x.id == new_version);

    if (db_version) {
      var current_attempt  = db_version.attempts,
          already_notified = db_version.notified,
          new_attempt = current_attempt;

      // In the case the previous version attempt hasn't been notified
      if (!already_notified) {
        var state = error ? 'failed' : 'success';
        // Enviar el evento de intento. No tengo el error disponible en esta etapa
        send_update_event('update', state, old_version, new_version, current_attempt, error, (err) => {
          if (err) log("Unable to notify previous attempt failure: " + err.message);
        })
      }

      if (attempt_plus) {
        if (current_attempt < MAX_UPDATE_ATTEMPS)
          new_attempt = current_attempt + 1;
        else
          return cb(null, false);
      }

      storage.do('update', {type: 'versions', id: new_version, columns: ['attempts', 'notified'], values: [new_attempt, set_notified]}, (err) => {
        if (err) return cb(new Error("Unable to update db version values"));
        return cb(null, true)
      });

    } else {
      create_version(new_version, (err) => {
        if (err) return cb(new Error("Error creating version on db"));
        return cb(null, true) 
      });
    }

  });
}

// called from here and lib/conf/install when the update process failed or succeeded respectively
pkg.get_update_data = (cb) => {
  var location  = require('./agent/triggers/location'),
      data = {public_ip: null, country: null, location: {lat: null, lon: null}},
      loc = location.current;

  if (loc && loc.lat && loc.lng) {
    data.location.lat = loc.lat;
    data.location.lon = loc.lng;
    done();

  } else {
    var geo = require('./agent/providers/geo');
    geo.fetch_location((err, coords) => {
      if (err || !coords)
        return done();

      data.location.lat = coords.lat;
      data.location.lon = coords.lng;
      done();
    });
  }

  function done() {
    needle.get('http://ipinfo.io/geo', (err, resp, body) => {
      if (err || !body) {
        log("Unable to get geolocation info");
      } else {
        data.public_ip = body.ip;
        data.country   = body.country;
      }
      cb(data);
    });
  }
}

// called from lib/agent/updater to see whether to launch the 'config upgrade' process
pkg.new_version_available = function(branch, current, cb) {
  var method = 'get_' + branch + '_version';

  if (!releases[method])
    return cb(new Error('Invalid branch.'));

  releases[method](function(err, upstream_version) {
    if (err) return cb(err);

    var ver = is_greater_than(upstream_version, current) && upstream_version;
    cb(null, ver, releases_host);
  })
}

// called from lib/conf/install when no specific version is passed to 'config upgrade'
pkg.get_latest = function(branch, current_version, dest, cb) {
  if (!current_version || !dest)
    throw new Error('Missing current version and/or destination.')

  pkg.new_version_available(branch, current_version, function(err, version) {
    if (err || !version)
      return cb(err || new Error('Already running latest version.'));

    pkg.get_version(version, dest, function(err) {
      cb(err, version);
    });
  });
};

// called from lib/conf/install when a specific version is passed, e.g. 'config upgrade 1.2.3'
/**
 * @param {string} version
 * @param {string} dest
 * @param {(err: (Error|null), version?: string) => void} cb
 */
pkg.get_version = (version, dest, cb) => {
  // the version ends up in a path under dest, so only accept a plain X.Y.Z
  if (!VERSION_PATTERN.test(String(version))) {
    cb(new Error(`Invalid version: ${version}`));
    return;
  }
  // eslint-disable-next-line global-require
  const common = require('./common');
  pkg.get_upgrade_failure((failureErr, failure) => {
    // report the real reason of the previous attempt when the activation left it recorded
    const sameVersion = !failureErr && failure && failure.version === version;
    const previousError = sameVersion && failure.message ? failure.message : 'Failed previous attempt';

    // New registry or increment attempt count
    pkg.update_version_attempt(common.version, version, 1, 0, previousError, (err, update) => {
      if (err) {
        cb(err);
        return;
      }
      if (!update) {
        cb(new Error('Maximum number of upgrade attempts reached'));
        return;
      }
      pkg.download_install(version, dest, (installErr) => cb(installErr, version));
    });
  });
};

// The `config upgrade` process that owns the current upgrade. It stays alive until the
// activation ends, so another one must not touch versions/<version> meanwhile.
pkg.UPGRADE_LOCK_KEY = 'upgradeInProgress';
const UPGRADE_LOCK_MAX_MS = 60 * 60 * 1000;

/**
 * @param {number} pid
 * @returns {boolean}
 */
const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return /** @type {any} */ (e).code === 'EPERM';
  }
};

/**
 * Calls back with an error when another live process is upgrading. A storage error does
 * not block the upgrade.
 * @param {string} version
 * @param {(err: (Error|null)) => void} cb
 */
const takeUpgradeLock = (version, cb) => {
  storage.do('query', { type: 'keys', column: 'id', data: pkg.UPGRADE_LOCK_KEY }, (err, rows) => {
    let lock = null;
    try { lock = JSON.parse(rows[0].value); } catch (e) { /* none, or unreadable */ }

    const age = lock ? Date.now() - lock.at : NaN;
    if (!err && lock && lock.pid !== process.pid && age >= 0 && age < UPGRADE_LOCK_MAX_MS && isAlive(lock.pid)) {
      cb(new Error(`Upgrade to ${lock.version} already in progress (PID ${lock.pid})`));
      return;
    }

    const value = JSON.stringify({ version, pid: process.pid, at: Date.now() });
    storage.do('set', { type: 'keys', id: pkg.UPGRADE_LOCK_KEY, data: { value } }, () => cb(null));
  });
};

/**
 * Best effort: drops folders moved aside by earlier attempts, so they don't pile up.
 * @param {string} dest
 * @param {() => void} cb
 */
const sweepStale = (dest, cb) => {
  fs.readdir(dest, (err, dirs) => {
    const stale = (dirs || []).filter((dir) => /^\d+\.\d+\.\d+\.stale-\d+$/.test(dir));
    const next = () => {
      const dir = stale.pop();
      if (!dir) {
        cb();
        return;
      }
      rmdir(path.join(dest, dir), next);
    };
    next();
  });
};

/**
 * Removes a `versions/<version>` folder left by a failed upgrade, so it can't block
 * the download. If it can't be removed it is moved aside to `<version>.stale-<ms>`,
 * which sweepStale drops on the next attempt. Never touches
 * the running version nor the one `current` points to.
 * @param {string} version
 * @param {string} finalPath
 * @param {(err: (Error & {code?: string})|null) => void} cb
 */
const clearStaleVersion = (version, finalPath, cb) => {
  // eslint-disable-next-line global-require
  const common = require('./common');
  if (!fs.existsSync(finalPath)) {
    cb(null);
    return;
  }

  let isCurrent = false;
  try {
    isCurrent = fs.realpathSync(paths.current) === fs.realpathSync(finalPath);
  } catch (e) { /* no current link */ }

  if (version === common.version || isCurrent) {
    const message = `v${version} is in use, not removing ${finalPath}`;
    pkg.save_upgrade_failure({
      version, from: common.version, code: null, message,
    }, () => {
      cb(new Error(message));
      // `current` already moved but the agent still runs the old version: restart it
      if (isCurrent && version !== common.version) pkg.restart_client();
    });
    return;
  }

  log(`Removing leftover ${finalPath}`);
  rmdir(finalPath, (rmErr) => {
    if (!rmErr || !fs.existsSync(finalPath)) {
      cb(null);
      return;
    }

    const aside = `${finalPath}.stale-${Date.now()}`;
    fs.rename(finalPath, aside, (renameErr) => {
      if (!renameErr) {
        log(`Unable to remove ${finalPath} (${rmErr.message}), moved to ${aside}`);
        cb(null);
        return;
      }

      const message = `Unable to clear leftover ${finalPath}: ${rmErr.message}; rename: ${renameErr.message}`;
      /** @type {Error & {code?: string}} */
      const err = new Error(message);
      err.code = /** @type {any} */ (renameErr).code || /** @type {any} */ (rmErr).code;
      pkg.save_upgrade_failure({
        version, from: common.version, code: null, message,
      }, () => cb(err));
    });
  });
};

/**
 * @param {string} version
 * @param {string} dest - versions dir
 * @param {(err: (Error|null), installedVersion?: string) => void} cb
 */
pkg.download_install = (version, dest, cb) => {
  /** @type {(err: (Error|null), installedVersion?: string) => void} */
  const done = (err, installedVersion) => {
    if (typeof cb === 'function') cb(err, installedVersion);
  };

  takeUpgradeLock(version, (lockErr) => {
    if (lockErr) {
      done(lockErr);
      return;
    }
    sweepStale(dest, () => clearStaleVersion(version, path.join(dest, version), (clearErr) => {
      if (clearErr) {
        done(clearErr);
        return;
      }

      log(`Fetching version ${version}`);
      releases.download_verify(version, (err, file) => {
        if (err) {
          done(err);
          return;
        }
        pkg.install(file, dest, done);
      });
    }));
  });
};

// called from lib/conf/install when 'config install [pkg.zip]' is called
// example: pkg.install('/path/to/prey-mac-1.2.3.zip', '/usr/lib/prey/versions', cb)
pkg.install = function(zip, dest, cb) {

  if (!zip.match(/prey-(\w+)-([\d\.]+)/))
    return cb(new Error("This doesn't look like a Prey package: " + zip));

  var version    = path.basename(zip).match(/([\d\.]+)/)[1],
      new_path   = path.join(dest, 'prey-' + version),
      final_path = path.join(dest, version);

  function executify(file) {
    if (fs.existsSync(file))
      fs.chmodSync(file, 0o755);
  }

  function undo(err) {
    // if something went wrong, ensure the final folder is removed before exiting,
    // otherwise we might hit the 'already installed' error in get_latest(),
    // in the future. this function ensures the new_path is removed before
    // unzipping so no need to rmdir() that one.
    rmdir(final_path, function() {
      cb(err, version);
    })
  }

  // make sure target dir does not exist
  log("Ensuring path doesn't exist: " + new_path);
  rmdir(new_path, function(err) {
    // if (err) log(err.message);

    log('Unpacking to ' + dest);
    unpack(zip, dest, function(err, result) {
      if (err) return cb(err);

      log('Moving to ' + final_path);
      move(new_path, final_path, function(err) {
        if (err) return undo(err);

        // make absolutely sure that the bins are executable!
        if (os_name !== 'windows') {
          executify(path.join(final_path, 'bin', 'node'));
          executify(path.join(final_path, 'bin', 'prey'));
        }

        cb(null, version);
      })

    });

  })

}

/**
 * @param {string} new_version
 * @param {string} versions_path
 * @param {(err?: (Error|null)) => void} cb
 */
function checkVersionsRegistry(new_version, versions_path, cb) {
  storage.do('all', {type: 'versions'}, (err, db) => {
    if (err || !db) return typeof cb === 'function' && cb(err);

    var db_version = db.find(x => x.id == new_version);   // -> undefined when there's no registry for the version
    
    if (db_version) {
      storage.do('query', { type: 'keys', column: 'id', data: 'recentlyUpdated' }, (err, stored) => {
        if (err) return;
        if (stored && stored.length > 0) {
          storage.do('update', { type: 'keys', id: 'recentlyUpdated', columns: 'value', values: new Date().toISOString() }, () => {});
        } else {
          storage.do('set', { type: 'keys', id: 'recentlyUpdated', data: { value: new Date().toISOString() } }, () => {});
        }
      });
    }
    // if (db.some(x => x.id == new_version) &&
    // the row is for the version running now, so it did succeed: `notified` only says
    // that an earlier error was reported, and must not skip the cleanup nor the event
    if (db_version) {
      // If the registry with the new version exists the event is sent, then the registry is deleted.
      var old_version = db_version.from || null,
          attempt = db_version.attempts || null;

      // Delete older versions previous to the last 2
      pkg.delete_older_versions(old_version, new_version, versions_path);

      send_update_event('update', 'success', old_version, new_version, attempt, null, (err) => {
        if (err) return typeof cb === 'function' && cb(new Error("Error sending the update success event: " + err.message));

        storage.do('clear', {type: 'versions'}, (err) => {
          if (err) return typeof cb === 'function' && cb(new Error("Error deleting update attempts registry: " + err.message));
          return typeof cb === 'function' && cb(err);
        });
      });
    } else {
      // Clear the database in the case there's an older update registry stored
      if (Object.keys(db).length > 0)
      storage.do('clear', {type: 'versions'});
      return typeof cb === 'function' && cb();
    }
  })
}

// called from lib/agent/updater if there's a new client version installed, if that the case the update success event is sent
/**
 * @param {string} new_version - version the agent is running now
 * @param {string} versions_path
 * @param {(err?: (Error|null)) => void} cb
 */
pkg.check_update_success = function(new_version, versions_path, cb) {
  // The updater also lands here when the version check failed (e.g. offline), while
  // still on the old version. Only drop the failure record once the version that failed
  // is the one running, otherwise the backoff would be lost and the upgrade retried at once.
  pkg.get_upgrade_failure((failureErr, failure) => {
    if (!failureErr && failure && failure.version === new_version) {
      pkg.clear_upgrade_failure(() => {});
    }
    checkVersionsRegistry(new_version, versions_path, cb);
  });
};


/**
 * @param {string|null} old_ver
 * @param {string} new_ver
 * @param {string} versions_path
 */
pkg.delete_older_versions = function(old_ver, new_ver, versions_path) {
  var common = require('./common');
  // Check new_ver format so it won't try to delete it
  if (!new_ver || !new_ver.match(/^(?:[\dx]{1,3}\.){0,3}[\dx]{1,3}/g)) return;

  // Get all the versions from the directory, then exclude the new and the last one
  fs.readdir(versions_path, function(err, all_versions) {
    if (!all_versions) return;
    all_versions = all_versions.filter(function(version) {
      return version != old_ver && version != new_ver && version != common.version;
    })

    // Now delete the rest
    all_versions.forEach(function(dir) {
      var directory = path.join(versions_path, dir);
      remove(directory, (/** @type {Error|null} */ rmErr) => {
        log(rmErr ? `Unable to delete version ${dir}: ${rmErr.message}` : `Version ${dir} deleted`);
      });
    })
  })
}

pkg.restart_client = () => {
  var common = require('./common');

  log('Restarting client...')
  var restart_cmd = os_name == 'windows' ? 'taskkill /F /PID ' : 'kill -9 ',
      pid = fs.readFileSync(common.pid_file);

  if (pid) cp.exec(restart_cmd + pid);
}

/**
 * @param {string} version
 */
pkg.activate_version = (version) => {
  // comes from a remote command and ends up in the path of the binary to run
  if (!VERSION_PATTERN.test(String(version))) {
    log(`Not activating, invalid version: ${version}`);
    return;
  }

  log('Activating version ' + version + ' and restarting client...')
  var install = require('./conf/install');

  install.activate_new_version(version, (err) => {
    if (!err) pkg.restart_client();
  });
}

/**
 * @param {string} version
 */
pkg.delete_version = (version) => {
  // comes from a remote command and ends up in a recursive delete
  if (!VERSION_PATTERN.test(String(version))) {
    log(`Not deleting, invalid version: ${version}`);
    return;
  }
  const target = path.join(paths.versions, version);
  let isCurrent = false;
  try {
    isCurrent = fs.realpathSync(paths.current) === fs.realpathSync(target);
  } catch (e) { /* no current link, or nothing to delete */ }
  // eslint-disable-next-line global-require
  if (isCurrent || version === require('./common').version) {
    log(`Not deleting ${version}, it is in use`);
    return;
  }

  log('Deleting version ' + version + ' and restarting client...')
  remove(target, (err) => {
    if (err) log("Unable to delete " + version + " version");
    else {
      pkg.restart_client();
    }
  })
}

module.exports = pkg;