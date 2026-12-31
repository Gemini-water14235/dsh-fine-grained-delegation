import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { apply } from '../index.js'
import {
  SWITCH_API_PREFIX,
  createGuiHandler,
  registerGuiApi,
} from '../lib/gui-api.js'
import {
  ProjectSwitchStore,
  normalizeProjectPath,
  projectPathForAgent,
  resolveSessionProject,
} from '../lib/project-switch.js'

function withTempDir(callback) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-fgd-switch-'))
  try {
    return callback(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function fakeRequest(method, url, options = {}) {
  return {
    method,
    url,
    headers: options.headers ?? {},
    async *[Symbol.asyncIterator]() {
      if (options.body !== undefined) {
        yield Buffer.from(typeof options.body === 'string' ? options.body : JSON.stringify(options.body))
      }
    },
  }
}

function fakeResponse() {
  return {
    writableEnded: false,
    destroyed: false,
    status: 0,
    headers: {},
    body: '',
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value
    },
    writeHead(status, headers = {}) {
      this.status = status
      for (const [name, value] of Object.entries(headers)) this.headers[name.toLowerCase()] = value
    },
    end(body = '') {
      this.body = body
      this.writableEnded = true
    },
  }
}

async function call(handler, method, url, options = {}) {
  const response = fakeResponse()
  await handler(fakeRequest(method, url, options), response)
  return {
    ...response,
    json: response.body.length > 0 ? JSON.parse(response.body) : null,
  }
}

function projectContext(agent, project) {
  return {
    get(serviceName) {
      if (serviceName === 'agents') return { get: id => (id === agent.id ? agent : undefined) }
      if (serviceName === 'sessions') return { get: () => undefined }
      if (serviceName === 'workingDirectory') return { get: () => project }
      return undefined
    },
  }
}

test('project switch persists a boolean per working directory and honors defaultEnabled', () => {
  withTempDir(directory => {
    const stateFile = join(directory, 'state.json')
    const projectA = join(directory, 'project-a')
    const projectB = join(directory, 'project-b')
    mkdirSync(projectA)
    mkdirSync(projectB)

    let store = new ProjectSwitchStore({ defaultEnabled: false, stateFile })
    assert.equal(store.isEnabled(projectA), false)
    assert.equal(store.status(projectA).overridden, false)

    const afterOn = store.setEnabled(projectA, true)
    assert.equal(afterOn.enabled, true)
    assert.equal(afterOn.overridden, true)
    assert.equal(store.isEnabled(projectA), true)
    assert.equal(store.isEnabled(projectB), false)

    const disk = JSON.parse(readFileSync(stateFile, 'utf8'))
    assert.equal(disk.version, 1)
    assert.equal(disk.projects[normalizeProjectPath(projectA)].enabled, true)

    const reopened = new ProjectSwitchStore({ defaultEnabled: false, stateFile })
    assert.equal(reopened.isEnabled(projectA), true)
    assert.equal(reopened.isEnabled(projectB), false)

    const defaultOn = new ProjectSwitchStore({ defaultEnabled: true, stateFile })
    assert.equal(defaultOn.isEnabled(projectA), true)
    assert.equal(defaultOn.isEnabled(projectB), true, 'an unset project uses the new default')
    assert.equal(defaultOn.setEnabled(projectB, false).enabled, false)
    assert.equal(new ProjectSwitchStore({ defaultEnabled: true, stateFile }).isEnabled(projectB), false)

    if (process.platform === 'win32') {
      assert.equal(store.isEnabled(projectA.toUpperCase()), true, 'Windows lookup is case-insensitive')
    }
    assert.throws(() => store.setEnabled(projectA, 'yes'), /must be a boolean/u)
    assert.throws(() => store.status('  '), /project path must be a non-empty string/u)
  })
})

test('invalid switch state is ignored safely and the next write repairs it', () => {
  withTempDir(directory => {
    const stateFile = join(directory, 'state.json')
    const project = join(directory, 'project')
    mkdirSync(project)
    writeFileSync(stateFile, '{ definitely not valid json', 'utf8')
    const warnings = []
    const store = new ProjectSwitchStore({ stateFile, logger: { warn: message => warnings.push(String(message)) } })
    assert.equal(store.isEnabled(project), false)
    assert.ok(warnings.some(message => /invalid project switch state/u.test(message)))
    store.setEnabled(project, true)
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).projects[normalizeProjectPath(project)].enabled, true)

    writeFileSync(stateFile, JSON.stringify({ version: 999, projects: [] }), 'utf8')
    const unsupported = new ProjectSwitchStore({ stateFile, logger: { warn() {} } })
    assert.equal(unsupported.isEnabled(project), false)
  })
})

test('session project resolution uses the current working directory, with header fallback', () => {
  withTempDir(directory => {
    const headerProject = join(directory, 'header-project')
    const currentProject = join(directory, 'current-project')
    mkdirSync(headerProject)
    mkdirSync(currentProject)
    const session = { header: { cwd: headerProject } }
    const agent = { id: 'session-1', session }

    const current = resolveSessionProject(projectContext(agent, currentProject), 'session-1')
    assert.equal(current.agent, agent)
    assert.equal(current.session, session)
    assert.equal(current.directory, resolve(currentProject))
    assert.equal(projectPathForAgent(projectContext(agent, currentProject), agent), resolve(currentProject))

    const fallback = {
      get(serviceName) {
        if (serviceName === 'agents') return { get: () => agent }
        if (serviceName === 'workingDirectory') return { get() { throw new Error('not available') } }
        return undefined
      },
    }
    assert.equal(resolveSessionProject(fallback, 'session-1').directory, resolve(headerProject))
    assert.equal(resolveSessionProject(projectContext(agent, currentProject), 'missing'), null)
    assert.equal(projectPathForAgent(projectContext(agent, currentProject), null), null)
  })
})

test('GUI handler returns state, requires the toggle header, persists the value and reports errors', async () => {
  await withTempDir(async directory => {
    const project = join(directory, 'project')
    mkdirSync(project)
    const stateFile = join(directory, 'state.json')
    const store = new ProjectSwitchStore({ defaultEnabled: false, stateFile })
    const agent = { id: 'session-1', session: { header: { cwd: project } } }
    let changes = 0
    const handler = createGuiHandler({
      ctx: projectContext(agent, project),
      switches: store,
      onChanged: () => { changes += 1 },
      logger: { warn() {} },
    })
    const stateUrl = `${SWITCH_API_PREFIX}/state?sessionId=session-1`
    const toggleUrl = `${SWITCH_API_PREFIX}/toggle`
    const toggleHeader = { 'x-fine-grained-delegation': 'toggle' }

    const initial = await call(handler, 'GET', stateUrl)
    assert.equal(initial.status, 200)
    assert.equal(initial.json.ok, true)
    assert.equal(initial.json.enabled, false)
    assert.equal(initial.json.defaultEnabled, false)
    assert.equal(initial.json.project, resolve(project))
    assert.equal(initial.json.overridden, false)
    assert.equal(initial.headers['cache-control'], 'no-store')

    const noHeader = await call(handler, 'POST', toggleUrl, {
      headers: { 'content-type': 'application/json' },
      body: { sessionId: 'session-1', enabled: true },
    })
    assert.equal(noHeader.status, 403)
    assert.equal(noHeader.json.ok, false)
    assert.equal(store.isEnabled(project), false)

    const toggled = await call(handler, 'POST', toggleUrl, {
      headers: { ...toggleHeader, 'content-type': 'application/json' },
      body: { sessionId: 'session-1', enabled: true },
    })
    assert.equal(toggled.status, 200)
    assert.equal(toggled.json.ok, true)
    assert.equal(toggled.json.enabled, true)
    assert.equal(toggled.json.overridden, true)
    assert.equal(store.isEnabled(project), true)
    assert.equal(changes, 1)

    const reflected = await call(handler, 'GET', stateUrl)
    assert.equal(reflected.json.enabled, true)

    const invalid = await call(handler, 'POST', toggleUrl, {
      headers: toggleHeader,
      body: { sessionId: 'session-1', enabled: 'yes' },
    })
    assert.equal(invalid.status, 400)
    assert.equal(store.isEnabled(project), true)

    const missing = await call(handler, 'GET', `${SWITCH_API_PREFIX}/state?sessionId=unknown`)
    assert.equal(missing.status, 404)
    const wrongMethod = await call(handler, 'GET', toggleUrl)
    assert.equal(wrongMethod.status, 405)
    assert.equal(wrongMethod.headers.allow, 'POST')
    const notFound = await call(handler, 'GET', `${SWITCH_API_PREFIX}/nope`)
    assert.equal(notFound.status, 404)
  })
})

test('registerGuiApi uses the webServer prefix route and degrades when no web server exists', () => {
  const routes = []
  const webServer = {
    register(route) {
      routes.push(route)
      return () => {}
    },
  }
  const ctx = { get: name => (name === 'webServer' ? webServer : undefined) }
  const switches = { status: () => ({}), setEnabled() {} }
  const dispose = registerGuiApi(ctx, { switches })
  assert.equal(routes.length, 1)
  assert.equal(routes[0].kind, 'prefix')
  assert.equal(routes[0].path, SWITCH_API_PREFIX)
  assert.equal(typeof routes[0].handler, 'function')
  assert.equal(typeof dispose, 'function')
  assert.equal(registerGuiApi({ get: () => undefined }, { switches }), undefined)
})

test('apply registers the switch API when an optional webServer appears later in a cold start', async () => {
  await withTempDir(async directory => {
    const oldHome = process.env.DSH_HOME
    process.env.DSH_HOME = join(directory, 'dsh-home')
    try {
      const project = join(directory, 'project')
      mkdirSync(project)
      const agent = { id: 'session-1', session: { id: 'session-1', header: { cwd: project } } }
      let webServer
      let route
      let injectedCallback
      const ctx = {
        logger: { warn() {} },
        get(serviceName) {
          if (serviceName === 'agents') {
            return { get: id => (id === 'session-1' ? agent : undefined), list: () => [] }
          }
          if (serviceName === 'workingDirectory') return { get: () => project }
          if (serviceName === 'webServer') return webServer
          return undefined
        },
        inject(dependencies, callback) {
          assert.deepEqual(dependencies, ['webServer'])
          injectedCallback = callback
          return () => {}
        },
        on() { return () => {} },
        effect(execute) {
          const dispose = execute()
          return typeof dispose === 'function' ? dispose : () => {}
        },
        tools: {
          register() { return () => {} },
          guard() { return () => {} },
        },
      }

      // Cold Desktop start: the Host plugin applies before webServer exists.
      apply(ctx, { defaultEnabled: false })
      assert.equal(route, undefined, 'no route should exist before the optional service')
      assert.equal(typeof injectedCallback, 'function')

      webServer = {
        register(value) {
          route = value
          return () => {}
        },
      }
      const webCtx = { webServer, get: ctx.get, effect: ctx.effect }
      injectedCallback(webCtx)
      assert.ok(route)
      assert.equal(route.path, SWITCH_API_PREFIX)
      const response = await call(
        route.handler,
        'GET',
        `${SWITCH_API_PREFIX}/state?sessionId=session-1`,
      )
      assert.equal(response.status, 200)
      assert.equal(response.json.ok, true)
      assert.equal(response.json.enabled, false)
    } finally {
      if (oldHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = oldHome
    }
  })
})

test('apply hides the tool for a disabled project, enforces the guard, and lifts the mask after toggling', async () => {
  await withTempDir(async directory => {
    const oldHome = process.env.DSH_HOME
    process.env.DSH_HOME = join(directory, 'dsh-home')
    try {
      const project = join(directory, 'project')
      mkdirSync(project)
      const agent = {
        id: 'session-1',
        session: { id: 'session-1', header: { cwd: project } },
        ctx: { tools: { restrict(filter) {
          capturedFilter = filter
          return () => { disposed += 1 }
        } } },
      }
      let capturedFilter
      let disposed = 0
      let route
      const registered = []
      const guards = []
      const handlers = new Map()
      const cleanups = []
      const warnings = []
      const ctx = {
        logger: { warn(message) { warnings.push(String(message)) } },
        get(serviceName) {
          if (serviceName === 'agents') {
            return { get: id => (id === 'session-1' ? agent : undefined), list: () => [agent] }
          }
          if (serviceName === 'workingDirectory') return { get: () => project }
          if (serviceName === 'webServer') return {
            register(value) {
              route = value
              return () => {}
            },
          }
          return undefined
        },
        on(event, handler) {
          let set = handlers.get(event)
          if (set === undefined) {
            set = new Set()
            handlers.set(event, set)
          }
          set.add(handler)
          return () => set.delete(handler)
        },
        effect(execute) {
          const cleanup = execute()
          if (typeof cleanup === 'function') cleanups.push(cleanup)
          return cleanup
        },
        tools: {
          register(tool) { registered.push(tool); return () => {} },
          guard(guard) { guards.push(guard); return () => {} },
        },
      }

      apply(ctx, { defaultEnabled: false })
      assert.equal(registered.length, 1)
      assert.deepEqual(capturedFilter, { deny: ['delegate_fine_grained'] })
      assert.equal(
        guards[0]({ name: 'delegate_fine_grained', agent }),
        '精细委派在当前项目已关闭（fine-grained delegation is off for this project）。请让用户在输入框左侧打开「精细委派」开关后重试；不要反复调用本工具。',
      )
      assert.equal(guards[0]({ name: 'other_tool', agent }), undefined)
      await assert.rejects(
        registered[0].execute({ task: 'x' }, { agent, signal: new AbortController().signal }),
        /精细委派在当前项目已关闭/u,
      )

      assert.ok(route && typeof route.handler === 'function')
      const response = await call(route.handler, 'POST', `${SWITCH_API_PREFIX}/toggle`, {
        headers: { 'x-fine-grained-delegation': 'toggle' },
        body: { sessionId: 'session-1', enabled: true },
      })
      assert.equal(response.status, 200, `${JSON.stringify(response.json)}\n${warnings.join('\n')}`)
      assert.equal(response.json.enabled, true)
      assert.equal(disposed, 1, 'turning the project on must lift the tool mask')
      assert.equal(guards[0]({ name: 'delegate_fine_grained', agent }), undefined)
      for (const cleanup of cleanups) cleanup()
      assert.equal(disposed, 1)
    } finally {
      if (oldHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = oldHome
    }
  })
})
