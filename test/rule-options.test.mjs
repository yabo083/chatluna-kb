import test from 'node:test'
import assert from 'node:assert/strict'

const { collectRuleOptions, projectRuleOptions } = await import('../src/http/rule-options.ts')

test('projectRuleOptions cleans, clamps, dedupes and bounds option lists', () => {
  assert.deepEqual(projectRuleOptions(undefined), { platforms: [], guilds: [], users: [], kbs: [] })
  assert.deepEqual(projectRuleOptions(null), { platforms: [], guilds: [], users: [], kbs: [] })

  const longName = 'x'.repeat(300)
  const result = projectRuleOptions({
    platforms: [' onebot ', 'onebot', 'bad\u0000\u0007platform', '', 5],
    guilds: [
      { platform: 'onebot', id: ' g1 ', name: 'Group\u0001One' },
      { platform: 'onebot', id: 'g1', name: 'duplicate' },
      { platform: 'discord', id: 'd1' },
      { id: 'orphan', name: longName },
      null,
      { platform: 'onebot', id: '' }
    ],
    users: [
      { platform: 'onebot', id: 42, name: 'Alice' },
      'not-an-object'
    ],
    kbs: [
      { id: 'kb1', name: 'KB One' },
      { id: 'kb1', name: 'duplicate' },
      { id: ' kb2 ' },
      { id: '' }
    ]
  })

  assert.deepEqual(result.platforms, ['onebot', 'bad platform', '5'])
  assert.deepEqual(result.guilds, [
    { platform: 'onebot', id: 'g1', name: 'Group One' },
    { platform: 'discord', id: 'd1' },
    { platform: '', id: 'orphan', name: 'x'.repeat(160) }
  ])
  assert.deepEqual(result.users, [{ platform: 'onebot', id: '42', name: 'Alice' }])
  assert.deepEqual(result.kbs, [{ id: 'kb1', name: 'KB One' }, { id: 'kb2', name: 'kb2' }])
})

test('projectRuleOptions caps every list at 200 entries', () => {
  const manyPlatforms = Array.from({ length: 260 }, (_, index) => `platform-${index}`)
  const manyGuilds = Array.from({ length: 260 }, (_, index) => ({ platform: 'onebot', id: `g-${index}` }))
  const result = projectRuleOptions({
    platforms: manyPlatforms,
    guilds: manyGuilds,
    users: manyGuilds,
    kbs: manyGuilds.map((item) => ({ id: item.id }))
  })
  assert.equal(result.platforms.length, 200)
  assert.equal(result.guilds.length, 200)
  assert.equal(result.users.length, 200)
  assert.equal(result.kbs.length, 200)
})

test('collectRuleOptions gathers bot platforms, guilds, users and routing peers', async () => {
  const calls = []
  const onebot = {
    platform: 'onebot',
    async getGuildList() {
      calls.push('guilds')
      return { data: [{ guildId: 'g1', name: 'Group One' }, { guildId: 'g2' }] }
    },
    async getFriendList() {
      calls.push('friends')
      return [{ userId: 42, nick: 'Alice' }, { userId: 43, username: 'Bob' }]
    }
  }
  const hidden = {
    platform: 'hidden',
    hidden: true,
    async getGuildList() {
      calls.push('hidden')
      return [{ id: 'never' }]
    }
  }
  const offline = {
    adapter: { platform: 'discord' },
    async getGuildList() {
      throw new Error('adapter offline')
    },
    async getFriendList() {
      throw new Error('adapter offline')
    }
  }
  const satori = { bots: new Set([onebot, hidden, offline]) }
  const routing = {
    peers: {
      async search({ kind, limit }) {
        assert.equal(limit, 200)
        if (kind === 'guild') {
          return [
            { platform: 'onebot', id: 'g1', name: 'duplicate' },
            { platform: 'telegram', id: 'tg1', name: 'TG Group' }
          ]
        }
        return [{ platform: 'telegram', id: '42', name: 'TG User' }]
      }
    }
  }
  const ctx = {
    get(name) {
      if (name === 'satori') return satori
      if (name === 'chatluna:routing') return routing
      return undefined
    }
  }

  const options = await collectRuleOptions(ctx, [{ id: 'kb1', name: 'KB One' }])

  assert.ok(!calls.includes('hidden'))
  assert.deepEqual(options.platforms, ['onebot', 'discord', 'telegram'])
  assert.deepEqual(options.guilds, [
    { platform: 'onebot', id: 'g1', name: 'Group One' },
    { platform: 'onebot', id: 'g2' },
    { platform: 'telegram', id: 'tg1', name: 'TG Group' }
  ])
  assert.deepEqual(options.users, [
    { platform: 'onebot', id: '42', name: 'Alice' },
    { platform: 'onebot', id: '43', name: 'Bob' },
    { platform: 'telegram', id: '42', name: 'TG User' }
  ])
  assert.deepEqual(options.kbs, [{ id: 'kb1', name: 'KB One' }])
})

test('collectRuleOptions degrades to empty lists when context services fail', async () => {
  const failing = {
    get() {
      throw new Error('no services')
    }
  }
  assert.deepEqual(await collectRuleOptions(failing), {
    platforms: [],
    guilds: [],
    users: [],
    kbs: []
  })
})

test('collectRuleOptions probes bots concurrently', async () => {
  const bothStarted = Promise.withResolvers()
  let startedCount = 0
  const makeBot = (platform, id) => ({
    platform,
    async getGuildList() {
      startedCount += 1
      if (startedCount === 2) bothStarted.resolve()
      await bothStarted.promise
      return { data: [{ id }] }
    }
  })
  const ctx = {
    get(name) {
      return name === 'satori'
        ? { bots: [makeBot('onebot', 'g1'), makeBot('discord', 'g2')] }
        : undefined
    }
  }
  const options = await collectRuleOptions(ctx, [])
  assert.deepEqual(options.platforms, ['onebot', 'discord'])
  assert.deepEqual(options.guilds, [
    { platform: 'onebot', id: 'g1' },
    { platform: 'discord', id: 'g2' }
  ])
})

test('collectRuleOptions isolates slow adapter probes with a timeout', async () => {
  const slowBot = {
    platform: 'slow',
    getGuildList: () => new Promise(() => {})
  }
  const ctx = {
    get(name) {
      return name === 'satori' ? { bots: [slowBot] } : undefined
    }
  }
  const options = await collectRuleOptions(ctx, [])
  assert.deepEqual(options.platforms, ['slow'])
  assert.deepEqual(options.guilds, [])
  assert.deepEqual(options.kbs, [])
})
