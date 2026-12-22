import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { buildHosts } from '../src/orca/build-hosts.ts'

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8')
const manifest = JSON.parse(read('manifest.json'))

test('the app build number extends the npm and lockfile version', () => {
  const pkg = JSON.parse(read('package.json'))
  const lock = JSON.parse(read('package-lock.json'))
  assert.match(manifest.version, /^\d+\.\d+\.\d+\+[1-9]\d*$/)
  assert.equal(manifest.version.split('+')[0], pkg.version)
  assert.equal(lock.version, pkg.version)
  assert.equal(lock.packages[''].version, pkg.version)
})

test('the source build has no configured pairing hosts', () => {
  assert.equal(buildHosts.length, 0)
  assert.equal(manifest.networkHosts?.length ?? 0, 0)
})

test('the app includes the full project license referenced by the package', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.equal(pkg.license, 'SEE LICENSE IN LICENSE')
  assert.equal(JSON.parse(read('package-lock.json')).packages[''].license, pkg.license)
  const license = read('LICENSE')
  assert.ok(license.includes('SPDX-License-Identifier: LicenseRef-MITNC-1.0'))
  assert.equal(read('res/license.txt'), license)
})

test('the packaged notices include the bundled dependency licenses', () => {
  const notices = read('res/third-party-notices.txt').replaceAll('\r\n', '\n')
  for (const dir of ['src/orca/upstream', 'node_modules/tweetnacl', 'node_modules/@noble/hashes']) {
    const license = read(dir + '/LICENSE').replaceAll('\r\n', '\n').trim()
    assert.ok(license && notices.includes(license), 'Missing notice: ' + dir)
  }
})
