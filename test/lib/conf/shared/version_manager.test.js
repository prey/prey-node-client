/* eslint-env mocha */
/* eslint-disable no-underscore-dangle */
const { expect } = require('chai');
const rewire = require('rewire');
const fs = require('fs');
const os = require('os');
const path = require('path');

describe('conf/shared/version_manager list()', () => {
  let tmp;
  let versions;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prey-vm-test-'));
    versions = rewire('../../../../lib/conf/shared/version_manager');
    versions.__set__('paths', { versions: tmp });
    versions.__set__('log', () => {});
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('ignores folders moved aside as <version>.stale-<timestamp>', () => {
    ['1.13.44', '1.13.45.stale-1', '1.13.45'].forEach((dir) => fs.mkdirSync(path.join(tmp, dir)));

    const list = versions.list();

    expect(list).to.have.members(['1.13.44', '1.13.45']);
    expect(list).to.not.include('1.13.45.stale-1');
  });
});
