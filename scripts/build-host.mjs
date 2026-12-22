// Build from a staging copy so personal hosts never appear in the tracked manifest.
import { readdirSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { execFileSync } from 'node:child_process'
import { resolve, join } from 'node:path'

const hosts = [...new Set(process.argv.slice(2))]
function valid(host) {
  if (isIPv4(host)) return true
  if (host.length > 253 || !host.includes('.') || /^[0-9.]+$/.test(host)) return false
  if (!host.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) return false
  try { return new URL('https://' + host).hostname === host } catch { return false }
}
if (!hosts.length || hosts.some(host => !valid(host))) {
  console.error('仅接受核准的小写 DNS 主机名或 IPv4。不要传入二维码、链接、端口或令牌。')
  process.exit(1)
}
const cli = resolve('node_modules/@rayneo/rapp-pack/packer/cli.mjs')
const output = resolve('build/rayneo-io-amox-assistant-host.rpk')
mkdirSync('build', {recursive: true})
mkdirSync('.local', {recursive: true})
const staging = mkdtempSync(resolve('.local/host-'))
function copyFile(path) {
  writeFileSync(join(staging, path), readFileSync(path), {flag:'wx'})
}
function copyDir(path) {
  mkdirSync(join(staging, path))
  for (const entry of readdirSync(path, {withFileTypes:true})) {
    const file = join(path,entry.name)
    if (entry.isDirectory()) copyDir(file)
    else if (entry.isFile()) copyFile(file)
    else throw Error('Unexpected linked resource')
  }
}
for (const path of ['src','res']) copyDir(path)
for (const path of ['package.json','tsconfig.json']) copyFile(path)
const manifest = JSON.parse(readFileSync('manifest.json','utf8'))
manifest.networkHosts = hosts
// Use the exact same list for the in-app preflight and the signed host policy.
writeFileSync(join(staging,'src/orca/build-hosts.ts'), 'export const buildHosts: readonly string[] = ' + JSON.stringify(hosts) + '\n')
writeFileSync(join(staging,'manifest.json'), JSON.stringify(manifest,null,2))
const run = (...args) => execFileSync(process.execPath,[cli,...args], {stdio:'inherit'})
run('build',staging,'--output',output)
run('verify',output,'--json')
