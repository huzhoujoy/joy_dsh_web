/** WebServer admission applies Connection source checks once before route dispatch. */
import { request as httpRequest } from 'node:http'
import { Context } from '@deepseek-ai/cordis'
import WebServer, { type WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { afterEach, expect, it, vi } from 'vitest'
import * as Connection from '../src/index.ts'

const roots: Context[] = []
afterEach(async () => { for (const root of roots.splice(0)) await root.fiber.dispose() })

type MountedConfig = Omit<Connection.ConnectionConfig, 'recovery'> & { recovery?: Connection.ConnectionRecoveryConfig }

async function mounted(config?: MountedConfig) {
  const ctx = new Context()
  roots.push(ctx)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  const connection = ctx.plugin(Connection, config)
  await connection.await()
  return { ctx, connection, origin: ctx.webServer.getOrigin() }
}

it('checks anonymous route sources without authenticating their credentials', async () => {
  const { ctx, origin } = await mounted()
  const authenticate = vi.fn(() => ctx.connection.browserPeer)
  ctx.connection.authentication.register({ authenticate })
  const handler = vi.fn<WebRoute['handler']>((_request, response) => { response.end('public') })
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/public', auth: 'anonymous', handler }))
  for (const headers of [{ host: 'untrusted.example' }, { origin: 'http://untrusted.example' }, { 'sec-fetch-site': 'cross-site' }]) {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(`${origin}/public`, { headers }, (response) => {
        response.resume()
        response.once('end', () => { resolve(response.statusCode) })
      })
      request.once('error', reject)
      request.end()
    })
    expect(status).toBe(403)
  }
  expect(handler).not.toHaveBeenCalled()
  const response = await fetch(`${origin}/public`, { headers: { cookie: 'irrelevant=value' } })
  expect(response.status).toBe(200)
  expect(await response.text()).toBe('public')
  expect(authenticate).not.toHaveBeenCalled()
  expect(handler.mock.calls[0]?.[2]).toBeUndefined()
})

it('admits loopback requests as the owner peer without a credential provider', async () => {
  const { ctx, origin } = await mounted()
  const service = ctx.connection
  const authenticate = vi.fn(() => service.createPeer({ principal: { kind: 'owner' } }))
  service.authentication.register({ authenticate })
  const handler = vi.fn<Connection.ConnectionRpcHandler>(async (_endpoint, _payload, _signal, caller) => ({ ok: true, value: caller.id }))
  service.rpc.intercept('/api', () => true, handler)
  const response = await fetch(`${origin}/api/fixture/read`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'one', method: 'fixture/read', payload: {} }),
  })
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ result: { ok: true, value: service.browserPeer.id } })
  expect(authenticate).not.toHaveBeenCalled()
  expect(handler.mock.calls.every(call => call[3] === service.browserPeer)).toBe(true)
})

it('still authenticates a request on a non-loopback trusted authority', async () => {
  const { ctx, origin } = await mounted({ trustedHosts: ['harness.example'] })
  const service = ctx.connection
  const peer = service.createPeer({ principal: { kind: 'owner' } })
  const authenticate = vi.fn(() => peer)
  service.authentication.register({ authenticate })
  const handler = vi.fn<Connection.ConnectionRpcHandler>(async (_endpoint, _payload, _signal, caller) => ({ ok: true, value: caller.id }))
  service.rpc.intercept('/api', () => true, handler)
  const body = JSON.stringify({ type: 'client-request', rpcId: 'one', method: 'fixture/read', payload: {} })
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest(`${origin}/api/fixture/read`, {
      method: 'POST',
      headers: { host: 'harness.example', 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) },
    }, (response) => {
      response.resume()
      response.once('end', () => { resolve(response.statusCode) })
    })
    request.once('error', reject)
    request.end(body)
  })
  expect(status).toBe(200)
  expect(authenticate).toHaveBeenCalled()
  expect(handler.mock.calls.every(call => call[3] === peer)).toBe(true)
})

it('withdraws authorization with Connection and leaves authenticated routes unavailable', async () => {
  const { ctx, connection, origin } = await mounted()
  const handler = vi.fn<WebRoute['handler']>((_request, response) => { response.end('private') })
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/private', handler }))
  // Loopback requests are admitted by the short-circuit as the owner peer,
  // so no provider credential is required before disposal.
  expect((await fetch(`${origin}/private`)).status).toBe(200)
  expect(handler).toHaveBeenCalled()
  await connection.dispose()
  expect((await fetch(`${origin}/private`)).status).toBe(503)
  expect(handler).toHaveBeenCalledTimes(1)
})
