import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8')
const pkg = JSON.parse(read('package.json'))

test('package declares a web bundle and a client half', () => {
  assert.equal(pkg.name, '@handelxh/dsh-voice')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.ok(pkg.exports['./client'])
})

test('bundle patch inserts this package', () => {
  const patch = read('cordis.patch.yml')
  assert.match(patch, /- id: dsh-voice/)
  assert.match(patch, /name: "@handelxh\/dsh-voice"/)
})

test('every published file exists', () => {
  for (const entry of pkg.files) {
    assert.ok(fs.existsSync(path.join(root, entry)), `missing ${entry}`)
  }
})

test('host half exports apply and registers the voice routes', () => {
  const host = read('lib/index.js')
  assert.match(host, /export function apply\(ctx\)/)
  for (const route of ['/plugins/dsh-voice/transcribe', '/plugins/dsh-voice/tts', '/plugins/dsh-voice/text', '/plugins/dsh-voice/health']) {
    assert.ok(host.includes(route), `missing route ${route}`)
  }
})

test('client half registers the composer and turn-tail slots', () => {
  const client = read('lib/client.js')
  assert.match(client, /conversation\.input\.right/)
  assert.match(client, /conversation\.chat\.turnTail/)
  assert.match(client, /__ModuleLoader__\.load/)
})

test('python and powershell helpers exist', () => {
  for (const helper of ['lib/stt_worker.py', 'lib/tts_wav.ps1', 'lib/tts_worker.ps1']) {
    assert.ok(fs.existsSync(path.join(root, helper)), `missing ${helper}`)
  }
})
