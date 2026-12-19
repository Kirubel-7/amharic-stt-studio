import assert from 'node:assert/strict'
import test from 'node:test'
import config from '../vite.config.ts'

test('every API proxy checks the socket peer regardless of forwarded headers or route', () => {
  const routes = config.server.proxy
  assert.ok(routes['/api/providers'])
  for (const [prefix, rule] of Object.entries(routes)) {
    const check = remoteAddress => rule.bypass({
      socket: { remoteAddress }, headers: { host: 'localhost', 'x-forwarded-for': '127.0.0.1' },
      url: prefix + '/../providers/gemini/config',
    })
    for (const peer of ['192.0.2.1', '::ffff:192.0.2.1', '2001:db8::1', undefined]) {
      assert.equal(check(peer), false)
    }
    for (const peer of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) assert.equal(check(peer), undefined)
  }
})
