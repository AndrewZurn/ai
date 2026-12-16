import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, unlink } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const helper = fileURLToPath(new URL('../home/.config/opencode/commands/preview.mjs', import.meta.url))
const app = `
  require('node:http').createServer((request, response) => {
    response.end('preview ' + request.url)
  }).listen(Number(process.env.PORT), process.env.HOST)
`

test('preview validates arguments and diagnoses stale sockets and missing Tailscale', async t => {
  const directory = await mkdtemp('/tmp/oc2-preview-test-')
  t.after(() => rm(directory, { recursive: true }))
  const env = { ...process.env, TMPDIR: directory, PATH: directory }
  const call = (...args) => run(process.execPath, [helper, ...args], { cwd: directory, env, timeout: 8000 })
  const listener = createServer()
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const port = String(listener.address().port)
  await promisify(listener.close.bind(listener))()
  const command = ['--', process.execPath, '-e', app]
  await assert.rejects(call('start', '--port', '0', ...command), /--port must be an integer/)
  await assert.rejects(call('start', '--port', port, '--path', '//example.org', ...command), /app-relative path/)
  await assert.rejects(call('start', '--port', port, '--lan-ip', '192.168.1.2', ...command), /--lan-ip requires --lan/)

  assert.match((await call('stop')).stdout, /No preview/)
  const runtime = join(directory, `oc2-preview-${process.getuid()}`)
  const project = createHash('sha256').update(await realpath(directory)).digest('hex').slice(0, 20)
  const control = join(runtime, `${project}.sock`)
  const reservation = join(runtime, `app-${port}.sock`)
  const child = spawn(process.execPath, ['-e', `
    const {createServer} = require('node:net')
    const [control, reservation] = process.argv.slice(1)
    createServer().listen(control, () => {
      createServer().listen(reservation, () => console.log('ready'))
    })
  `, control, reservation])
  const exited = once(child, 'exit')
  try {
    const output = await Promise.race([
      once(child.stdout, 'data').then(([chunk]) => String(chunk).trim()),
      exited.then(([code]) => assert.fail(`Socket fixture exited early (${code}).`)),
    ])
    assert.equal(output, 'ready')
  } finally {
    child.kill('SIGKILL')
    await exited
  }

  const namesSocket = path => error => error.stderr.includes(`Stale preview socket: ${path}.`)
  await assert.rejects(call('stop'), namesSocket(control))
  await assert.rejects(call('start', '--port', port, ...command), namesSocket(control))
  await unlink(control)
  await assert.rejects(call('start', '--port', port, ...command), namesSocket(reservation))
  await unlink(reservation)
  await assert.rejects(call('start', '--port', port, ...command), /Tailscale is not on PATH/)
  assert.match((await call('stop')).stdout, /No preview/)
})

test('LAN preview checks port ownership, binds only to the selected address, and stops its app', async t => {
  // Keep the Unix socket test path short on macOS as well as Linux.
  const directory = await mkdtemp('/tmp/oc2-preview-test-')
  const other = join(directory, 'other')
  const env = { ...process.env, TMPDIR: directory }
  const call = async (cwd, ...args) =>
    (await run(process.execPath, [helper, ...args], { cwd, env, timeout: 8000 })).stdout
  t.after(async () => {
    await call(directory, 'stop').catch(() => {})
    await rm(directory, { recursive: true })
  })
  await mkdir(other)

  const [lan] = JSON.parse(await call(directory, 'lan-addresses'))
  if (!lan) return t.skip('No local private IPv4 address available.')
  const existing = createServer((_, response) => response.end('other server'))
  existing.listen(0, '127.0.0.1')
  await once(existing, 'listening')
  const port = existing.address().port
  const path = '/sample?q=1#view'
  const options = ['start', '--lan', '--lan-ip', lan.address, '--port', String(port), '--path', path]
  const start = (cwd, code = app) => call(cwd, ...options, '--', process.execPath, '-e', code)
  const loopback = `http://127.0.0.1:${port}/`
  try {
    await assert.rejects(start(directory), /already listening/)
    assert.equal(await (await fetch(loopback)).text(), 'other server')
  } finally {
    await promisify(existing.close.bind(existing))()
  }

  let crashLog
  await assert.rejects(start(directory, 'console.error("app failed"); process.exit(41)'), error => {
    crashLog = /^Logs: (.+)$/m.exec(error.stderr)?.[1]
    return error.stderr.includes('exited (41)') && Boolean(crashLog)
  })
  assert.match(await readFile(crashLog, 'utf8'), /app failed/)
  const wildcard = app.replace('process.env.HOST', '"0.0.0.0"')
  await assert.rejects(start(directory, wildcard), /already listening/)
  const redirect = app.replace("response.end('preview ' + request.url)", `
    response.writeHead(302, { location: 'http://localhost:3000' })
    response.end()
  `)
  await assert.rejects(start(directory, redirect), /redirects to localhost/)
  const preview = JSON.parse(await start(directory))
  assert.equal(preview.url, `http://${lan.address}:${port}${path}`)
  assert.equal(preview.path, path)
  assert.equal(await (await fetch(preview.url)).text(), 'preview /sample?q=1')
  await assert.rejects(fetch(loopback))

  await assert.rejects(start(directory), /already owns/)
  await assert.rejects(start(other), /reserved app port/)
  assert.match(await call(other, 'stop'), /No preview/)
  assert.match(await call(directory, 'stop'), /Preview stopped/)
  await assert.rejects(fetch(preview.url))
  assert.match(await call(directory, 'stop'), /No preview/)
})
