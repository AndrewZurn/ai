import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import { createConnection, createServer, isIPv4 } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'

const run = promisify(execFile)
const usage = `Usage:
  preview.mjs start --port <port> [--path <path>] [--cwd <directory>]
                    [--lan [--lan-ip <IPv4>]] -- <command> [arguments...]
  preview.mjs stop
  preview.mjs lan-addresses`

function ipv4Interfaces() {
  return Object.entries(networkInterfaces()).flatMap(([name, entries]) =>
    entries.filter(entry => entry.family === 'IPv4' && !entry.internal)
      .map(entry => ({ name, address: entry.address })))
}

function lanAddresses() {
  return ipv4Interfaces().filter(({ address }) =>
    /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(address))
}

function selectLanHost(address) {
  const candidates = lanAddresses()
  if (address && candidates.some(candidate => candidate.address === address)) return address
  if (!address && candidates.length === 1) return candidates[0].address
  if (!candidates.length) throw new Error('No private LAN IPv4 address is available.')
  const choices = candidates.map(candidate => `${candidate.address} (${candidate.name})`).join(', ')
  throw new Error(`Select a local LAN address with --lan-ip. Available: ${choices}`)
}

function parseStart(args) {
  const separator = args.indexOf('--')
  if (separator < 0 || !args[separator + 1]) throw new Error(usage)
  const { values } = parseArgs({
    args: args.slice(0, separator),
    options: {
      port: { type: 'string' },
      path: { type: 'string', default: '/' },
      cwd: { type: 'string', default: '.' },
      lan: { type: 'boolean' },
      'lan-ip': { type: 'string' },
    },
  })
  const port = Number(values.port)
  if (!/^\d+$/.test(values.port ?? '') || port < 1 || port > 65535) {
    throw new Error('--port must be an integer from 1 to 65535.')
  }
  if (!/^\/(?!\/)/.test(values.path) || /[\\\x00-\x20\x7f]/.test(values.path)) {
    throw new Error('--path must be an app-relative path starting with a single slash. URL-encode spaces.')
  }
  if (values['lan-ip'] !== undefined && (!values.lan || !isIPv4(values['lan-ip']))) {
    throw new Error('--lan-ip requires --lan and a valid IPv4 address.')
  }
  return {
    port,
    path: values.path,
    cwd: resolve(values.cwd),
    lan: Boolean(values.lan),
    host: values.lan ? selectLanHost(values['lan-ip']) : '127.0.0.1',
    command: args.slice(separator + 1),
  }
}

function runtimePaths() {
  const uid = process.getuid()
  const directory = join(tmpdir(), `oc2-preview-${uid}`)
  const project = createHash('sha256').update(realpathSync('.')).digest('hex').slice(0, 20)
  const socket = join(directory, `${project}.sock`)
  // Node may truncate longer Unix socket paths, which could alias two projects.
  if (Buffer.byteLength(socket) > 103) throw new Error('Set TMPDIR to a shorter path for the preview socket.')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const info = lstatSync(directory)
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0) {
    throw new Error(`Preview runtime directory must be private and owned by you: ${directory}`)
  }
  return {
    directory,
    socket,
    log: join(directory, `${project}.log`),
    supervisorLog: join(directory, `${project}.supervisor.log`),
  }
}

function listen(server, options) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(options, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
}

function close(server) {
  return new Promise(resolve => server.close(resolve))
}

function socketIsStale(path) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path)
    socket.setTimeout(1000, () => socket.destroy(new Error(`Could not check preview socket ${path}.`)))
    socket.once('connect', () => {
      socket.destroy()
      resolve(false)
    })
    socket.once('error', error => {
      if (error.code === 'ECONNREFUSED') resolve(true)
      else if (error.code === 'ENOENT') resolve(false)
      else reject(error)
    })
  })
}

function staleSocketMessage(path) {
  return `Stale preview socket: ${path}. Confirm the old preview processes have stopped before removing this socket.`
}

async function checkPort(host, port) {
  const server = createServer(socket => socket.destroy())
  try {
    await listen(server, { host, port, ipv6Only: host === '::' })
  } catch (error) {
    if (host === '::' && ['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(error.code)) return
    if (error.code === 'EADDRINUSE') throw new Error(`Port ${port} on ${host} is already listening.`)
    throw error
  }
  await close(server)
}

async function tailscaleJson(...args) {
  const { stdout } = await run('tailscale', args, { timeout: 5000 }).catch(error => {
    if (error.code === 'ENOENT') throw new Error('Tailscale is not on PATH. Install it or use --lan.')
    throw error
  })
  return JSON.parse(stdout || '{}')
}

function serveConfigs(config) {
  return [config, ...Object.values(config.Foreground ?? {})]
}

async function tailnetEndpoint(resources, directory) {
  const status = await tailscaleJson('status', '--json', '--peers=false')
  const host = status.Self?.DNSName?.replace(/\.$/, '')
  if (status.BackendState !== 'Running' || !host || !status.Self?.Online) {
    throw new Error('Tailscale must be connected and have a DNS name. Connect it or use --lan.')
  }
  const configs = serveConfigs(await tailscaleJson('serve', 'status', '--json'))
  const occupiedSockets = []
  for (let port = 8443; port <= 8462; port++) {
    if (configs.some(config => config.TCP?.[port] || config.AllowFunnel?.[`${host}:${port}`])) continue
    const reservation = createServer(socket => socket.destroy())
    const path = join(directory, `serve-${port}.sock`)
    try {
      await listen(reservation, path)
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error
      occupiedSockets.push(path)
      continue
    }
    resources.push(() => close(reservation))
    return { host, port, origin: `https://${host}:${port}` }
  }
  const stale = (await Promise.all(occupiedSockets.map(async path =>
    await socketIsStale(path) ? staleSocketMessage(path) : null))).filter(Boolean)
  throw new Error(['No free Tailscale preview port in 8443–8462.', ...stale].join('\n'))
}

function managedProcess(command, options, log, signal, onExit) {
  const [file, ...args] = command
  const child = spawn(file, args, { ...options, detached: true, stdio: ['ignore', log, log] })
  child.once('error', onExit)
  child.once('exit', (code, exitSignal) => {
    onExit(new Error(`${file} exited (${exitSignal ?? code}).`))
  })
  function sendToGroup(value) {
    if (!child.pid) return false
    try {
      process.kill(-child.pid, value)
      return true
    } catch (error) {
      if (error.code === 'ESRCH') return false
      throw error
    }
  }
  return async () => {
    if (!sendToGroup(signal)) return
    for (let attempt = 0; attempt < 20; attempt++) {
      await delay(50)
      if (!sendToGroup(0)) return
    }
    sendToGroup('SIGKILL')
  }
}

function redirectsToLoopback(response, url) {
  const location = response.headers.get('location')
  if (!location || response.status < 300 || response.status >= 400) return false
  const host = new URL(location, url).hostname
  return host === 'localhost' || host === 'localhost.' || host === '[::1]' || host === '0.0.0.0' ||
    (isIPv4(host) && host.startsWith('127.'))
}

async function waitForPage(url, signal, label, { shared = false, checkBinding } = {}) {
  const deadline = Date.now() + 30_000
  let detail
  do {
    signal.throwIfAborted()
    let response
    try {
      response = await fetch(url, {
        redirect: 'manual',
        signal: AbortSignal.any([signal, AbortSignal.timeout(1200)]),
      })
      await response.body?.cancel()
    } catch (error) {
      detail = error.cause?.message ?? error.message
    }
    if (response) {
      if (checkBinding) {
        await checkBinding()
        checkBinding = undefined
      }
      if (shared && redirectsToLoopback(response, url)) {
        throw new Error(`${label} at ${url} redirects to localhost. Configure the app to use the preview origin.`)
      }
      if (response.status >= 200 && response.status < 400) return
      detail = `HTTP ${response.status}`
    }
    await delay(200, undefined, { signal })
  } while (Date.now() < deadline)
  throw new Error(`${label} did not become ready at ${url}: ${detail}`)
}

async function supervise(options) {
  const paths = runtimePaths()
  const abort = new AbortController()
  const { signal } = abort
  const stopped = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
  const resources = []
  const stopClients = []
  let ready = false
  let failure
  let log

  function report(message) {
    if (process.connected) process.send(message)
  }
  function stop() {
    abort.abort(new Error('Preview stopped during startup.'))
  }
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, stop)
  process.once('disconnect', () => { if (!ready) stop() })

  const control = createServer(socket => {
    socket.on('error', () => {})
    socket.setTimeout(1000, () => socket.destroy())
    socket.once('data', () => {
      socket.setTimeout(0)
      stopClients.push(socket)
      stop()
    })
  })

  try {
    try {
      await listen(control, paths.socket)
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error
      if (await socketIsStale(paths.socket)) throw new Error(staleSocketMessage(paths.socket))
      throw new Error(`A preview already owns ${paths.socket}. Run /preview stop first.`)
    }
    const appPort = createServer(socket => socket.destroy())
    const appSocket = join(paths.directory, `app-${options.port}.sock`)
    try {
      await listen(appPort, appSocket)
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error
      if (await socketIsStale(appSocket)) throw new Error(staleSocketMessage(appSocket))
      throw new Error(`Another preview reserved app port ${options.port}. Choose a different app port.`)
    }
    resources.push(() => close(appPort))

    await checkPort('0.0.0.0', options.port)
    await checkPort('::', options.port)
    const localOrigin = `http://${options.host}:${options.port}`
    const endpoint = options.lan
      ? { host: options.host, port: options.port, origin: localOrigin }
      : await tailnetEndpoint(resources, paths.directory)

    signal.throwIfAborted()
    log = openSync(paths.log, 'w', 0o600)
    resources.unshift(() => closeSync(log))
    const env = {
      ...process.env,
      HOST: options.host,
      PORT: String(options.port),
      PREVIEW_PUBLIC_HOST: endpoint.host,
      PREVIEW_ORIGIN: endpoint.origin,
    }
    const failed = error => abort.abort(error)
    resources.push(managedProcess(options.command, { cwd: options.cwd, env }, log, 'SIGTERM', failed))
    await waitForPage(new URL(options.path, localOrigin), signal, 'App', {
      shared: options.lan,
      async checkBinding() {
        const otherHosts = new Set(['127.0.0.1', '::', ...ipv4Interfaces().map(entry => entry.address)])
        otherHosts.delete(options.host)
        for (const host of otherHosts) await checkPort(host, options.port)
      },
    })
    signal.throwIfAborted()

    const url = new URL(options.path, endpoint.origin)
    if (!options.lan) {
      // The foreground Serve route is scoped to this child. Do not change persistent routes.
      resources.push(managedProcess(['tailscale', 'serve', `--https=${endpoint.port}`, localOrigin],
        {}, log, 'SIGINT', failed))
      await waitForPage(url, signal, 'Tailscale preview', { shared: true })
      const configs = serveConfigs(await tailscaleJson('serve', 'status', '--json'))
      const serverName = `${endpoint.host}:${endpoint.port}`
      const owners = configs.filter(config => config.TCP?.[endpoint.port] || config.AllowFunnel?.[serverName])
      if (owners.length !== 1 || owners[0].AllowFunnel?.[serverName] ||
          owners[0].Web?.[serverName]?.Handlers?.['/']?.Proxy !== localOrigin) {
        throw new Error('Tailscale preview port does not point exclusively to this app.')
      }
    }
    signal.throwIfAborted()
    ready = true
    report({
      result: {
        url: url.href,
        host: endpoint.host,
        port: endpoint.port,
        path: `${url.pathname}${url.search}${url.hash}`,
        mode: options.lan ? 'LAN' : 'Tailscale',
        log: paths.log,
      },
    })
    await stopped
  } catch (error) {
    failure = signal.aborted ? signal.reason : error
  } finally {
    for (const release of resources.reverse()) {
      try {
        await release()
      } catch (error) {
        failure ??= error
      }
    }
    if (control.listening) {
      const closed = close(control)
      for (const socket of stopClients) {
        socket.end(ready && failure ? `Error: ${failure.message}\n` : 'Preview stopped.\n')
      }
      await closed
    }
    if (!ready) {
      const message = failure?.message ?? 'Preview failed to start.'
      report({ error: `${message}${log !== undefined ? `\nLogs: ${paths.log}` : ''}` })
    }
    if (process.connected) process.disconnect()
  }
}

async function start(args) {
  const { supervisorLog } = runtimePaths()
  const log = openSync(supervisorLog, 'a', 0o600)
  let child
  try {
    child = spawn(process.execPath, [import.meta.filename, 'run', ...args], {
      detached: true,
      stdio: ['ignore', 'ignore', log, 'ipc'],
    })
  } finally {
    closeSync(log)
  }
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(name, () => child.kill('SIGTERM'))
  }
  const result = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      reject(new Error(`Preview supervisor exited (${signal ?? code}) before reporting startup.\nLogs: ${supervisorLog}`))
    })
    child.once('message', message => message.error ? reject(new Error(message.error)) : resolve(message.result))
  })
  child.disconnect()
  child.unref()
  console.log(JSON.stringify(result, null, 2))
}

async function stop() {
  const { socket: path } = runtimePaths()
  const socket = createConnection(path, () => socket.write('stop\n'))
  socket.setTimeout(10_000, () => socket.destroy(new Error('Timed out waiting for the preview to stop.')))
  let result = ''
  socket.setEncoding('utf8')
  try {
    for await (const chunk of socket) result += chunk
  } catch (error) {
    if (error.code === 'ENOENT') {
      console.log('No preview is running for this location.')
      return
    }
    if (error.code === 'ECONNREFUSED') {
      throw new Error(staleSocketMessage(path))
    }
    throw error
  }
  if (result !== 'Preview stopped.\n') throw new Error(result.trim() || 'Preview stopped without confirmation.')
  console.log(result.trim())
}

const [action, ...args] = process.argv.slice(2)
try {
  if (action === 'start') await start(args)
  else if (action === 'run' && process.connected) await supervise(parseStart(args))
  else if (action === 'stop' && !args.length) await stop()
  else if (action === 'lan-addresses' && !args.length) console.log(JSON.stringify(lanAddresses()))
  else if (action === '--help' && !args.length) console.log(usage)
  else throw new Error(usage)
} catch (error) {
  if (process.connected) process.send({ error: error.message })
  else console.error(error.message)
  process.exitCode = 1
}
