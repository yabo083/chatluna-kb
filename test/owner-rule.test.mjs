import test from 'node:test'
import assert from 'node:assert/strict'
import { OWNER_SYSTEM_RULE_ID, WILDCARD, resolveScope } from '../src/infra/policy/scope.ts'

function permissionsAt(level) {
  return {
    permissions: {
      async levelOf() {
        return level
      }
    }
  }
}

test('owner level 5 in a group chat stays default-open despite restrictive rules', async () => {
  const config = {
    knowledgeBaseId: 'kb-global',
    publicKbs: [],
    rules: [
      {
        id: 'restrictive-group',
        match: { scene: 'group', platform: 'qq', guildId: 'g1' },
        defaultKb: 'kb-chat',
        readableKbs: ['kb2'],
        writableKbs: [],
        manageableKbs: []
      }
    ]
  }
  const scope = await resolveScope(
    permissionsAt(5),
    config,
    {
      location: { platform: 'qq', guild: 'g1', channel: 'c1', isDirect: false },
      actor: { user: 'owner' }
    }
  )

  assert.equal(scope.level, 5)
  assert.equal(scope.isOwner, true)
  assert.equal(scope.matchedRuleId, OWNER_SYSTEM_RULE_ID)
  assert.deepEqual(scope.readableKbs, [WILDCARD])
  assert.deepEqual(scope.writableKbs, [WILDCARD])
  assert.deepEqual(scope.manageableKbs, [WILDCARD])
  assert.equal(scope.defaultKb, 'kb-chat')
  assert.equal(scope.isDirect, false)
  assert.equal(scope.platform, 'qq')
  assert.equal(scope.guildId, 'g1')
  assert.equal(scope.channelId, 'c1')
  assert.equal(scope.userId, 'owner')
})

test('owner level 5 falls back to the global default KB when no rule sets one', async () => {
  const call = {
    location: { platform: 'qq', guild: 'g1', isDirect: false },
    actor: { user: 'owner' }
  }

  const withEmptyRuleDefault = await resolveScope(
    permissionsAt(5),
    {
      knowledgeBaseId: 'kb-global',
      rules: [{ id: 'no-default', match: { scene: 'group', platform: 'qq' }, defaultKb: '  ', readableKbs: ['kb2'] }]
    },
    call
  )
  assert.equal(withEmptyRuleDefault.isOwner, true)
  assert.equal(withEmptyRuleDefault.matchedRuleId, OWNER_SYSTEM_RULE_ID)
  assert.equal(withEmptyRuleDefault.defaultKb, 'kb-global')
  assert.deepEqual(withEmptyRuleDefault.readableKbs, [WILDCARD])

  const withoutRules = await resolveScope(
    permissionsAt(5),
    { knowledgeBaseId: 'kb-global', rules: [] },
    call
  )
  assert.equal(withoutRules.isOwner, true)
  assert.equal(withoutRules.matchedRuleId, OWNER_SYSTEM_RULE_ID)
  assert.equal(withoutRules.defaultKb, 'kb-global')
  assert.deepEqual(withoutRules.writableKbs, [WILDCARD])
})

test('owner level 5 in WebUI bypasses a restrictive WebUI rule', async () => {
  const config = {
    knowledgeBaseId: 'kb-global',
    rules: [
      {
        id: 'webui-lockout',
        match: { platform: 'webui' },
        readableKbs: ['kb2'],
        writableKbs: [],
        manageableKbs: []
      }
    ]
  }
  const scope = await resolveScope(
    permissionsAt(5),
    config,
    { location: { platform: 'webui', user: 'owner' }, actor: { user: 'owner' } }
  )

  assert.equal(scope.isOwner, true)
  assert.equal(scope.matchedRuleId, OWNER_SYSTEM_RULE_ID)
  assert.deepEqual(scope.readableKbs, [WILDCARD])
  assert.deepEqual(scope.writableKbs, [WILDCARD])
  assert.deepEqual(scope.manageableKbs, [WILDCARD])
  assert.equal(scope.defaultKb, 'kb-global')
  assert.equal(scope.platform, 'webui')
  assert.equal(scope.userId, 'owner')
})

test('non-owner group users match precise rules individually and fall back safely otherwise', async () => {
  const config = {
    knowledgeBaseId: 'kb-global',
    publicKbs: ['public-kb'],
    rules: [
      {
        id: 'group-u1',
        match: { scene: 'group', platform: 'qq', guildId: 'g1', userId: 'u1' },
        defaultKb: 'kb-u1',
        readableKbs: ['kb1'],
        writableKbs: ['kb1'],
        manageableKbs: []
      }
    ]
  }
  const u1 = await resolveScope(
    permissionsAt(0),
    config,
    {
      location: { platform: 'qq', guild: 'g1', isDirect: false },
      actor: { user: 'u1' }
    }
  )
  assert.equal(u1.level, 0)
  assert.equal(u1.isOwner, false)
  assert.equal(u1.matchedRuleId, 'group-u1')
  assert.equal(u1.defaultKb, 'kb-u1')
  assert.deepEqual(u1.readableKbs, ['kb1'])
  assert.deepEqual(u1.writableKbs, ['kb1'])
  assert.deepEqual(u1.manageableKbs, [])

  const u2 = await resolveScope(
    permissionsAt(0),
    config,
    {
      location: { platform: 'qq', guild: 'g1', isDirect: false },
      actor: { user: 'u2' }
    }
  )
  assert.equal(u2.level, 0)
  assert.equal(u2.isOwner, false)
  assert.equal(u2.matchedRuleId, null)
  assert.equal(u2.defaultKb, 'kb-global')
  assert.deepEqual(u2.readableKbs, ['public-kb'])
  assert.deepEqual(u2.writableKbs, [])
  assert.deepEqual(u2.manageableKbs, [])
})

test('non-owner WebUI level 4 stays limited by restrictive rules with no owner wildcard', async () => {
  const scope = await resolveScope(
    permissionsAt(4),
    {
      knowledgeBaseId: 'kb-global',
      rules: [
        {
          id: 'webui-restrict',
          match: { platform: 'webui' },
          readableKbs: ['kb2'],
          writableKbs: [],
          manageableKbs: []
        }
      ]
    },
    { location: { platform: 'webui', user: 'admin' }, actor: { user: 'admin' } }
  )

  assert.equal(scope.level, 4)
  assert.equal(scope.isOwner, false)
  assert.equal(scope.matchedRuleId, 'webui-restrict')
  assert.equal(scope.defaultKb, 'kb-global')
  assert.deepEqual(scope.readableKbs, ['kb2'])
  assert.deepEqual(scope.writableKbs, [])
  assert.deepEqual(scope.manageableKbs, [])
})

test('rules never merge: higher score wins and equal scores pick the later rule', async () => {
  const call = {
    location: { platform: 'qq', guild: 'g1', isDirect: false },
    actor: { user: 'u1' }
  }
  const higherScore = await resolveScope(
    permissionsAt(0),
    {
      knowledgeBaseId: 'kb-global',
      publicKbs: ['public-kb'],
      rules: [
        {
          id: 'user-specific',
          match: { scene: 'all', userId: 'u1' },
          defaultKb: 'kb-user',
          readableKbs: ['kb-user'],
          writableKbs: ['kb-user'],
          manageableKbs: ['kb-user']
        },
        {
          id: 'group-wide',
          match: { scene: 'group', platform: 'qq', guildId: 'g1' },
          defaultKb: 'kb-group',
          readableKbs: ['kb-group'],
          writableKbs: [],
          manageableKbs: []
        }
      ]
    },
    call
  )
  assert.equal(higherScore.matchedRuleId, 'user-specific')
  assert.equal(higherScore.defaultKb, 'kb-user')
  assert.deepEqual(higherScore.readableKbs, ['kb-user'])
  assert.deepEqual(higherScore.writableKbs, ['kb-user'])
  assert.deepEqual(higherScore.manageableKbs, ['kb-user'])

  const laterWins = await resolveScope(
    permissionsAt(4),
    {
      knowledgeBaseId: 'kb-global',
      rules: [
        {
          id: 'first',
          match: { scene: 'all', platform: 'webui' },
          defaultKb: 'kb-first',
          readableKbs: ['kb1'],
          writableKbs: [],
          manageableKbs: []
        },
        {
          id: 'second',
          match: { scene: 'all', platform: 'webui' },
          defaultKb: 'kb-second',
          readableKbs: ['kb2'],
          writableKbs: [],
          manageableKbs: []
        }
      ]
    },
    { location: { platform: 'webui', user: 'admin' }, actor: { user: 'admin' } }
  )
  assert.equal(laterWins.matchedRuleId, 'second')
  assert.equal(laterWins.defaultKb, 'kb-second')
  assert.deepEqual(laterWins.readableKbs, ['kb2'])
  assert.deepEqual(laterWins.writableKbs, [])
  assert.deepEqual(laterWins.manageableKbs, [])
})
