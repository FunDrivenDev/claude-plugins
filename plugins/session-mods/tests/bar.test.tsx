import { describe, expect, mock, test, type TestBody } from 'claude-code/testing'
import type { On } from 'claude-code'

import { barRuns, cacheColor, contextOf, effortColor, kfmt, minutesLeft, modelColor, modelId, quotaOf, span } from '../hooks/bar'

const BAR = {
  plugin: 'session-mods',
  component: 'PromptHint',
  props: { isDraft: false, isWorking: false, hint: '? for shortcuts' },
} as const

/** Stands for the engine's own hint line, which the bar draws above itself. */
const engineHint = (on: On) =>
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>? for shortcuts</Text>
  })

const ok = (stdout: string, stderr = '', exitCode = 0) => ({ value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false } })

describe('helpers', () => {
  test('names models and durations calmly', () => {
    expect(modelColor('claude-opus-5-5[1m]')).toBe('#ef9f76')
    expect(effortColor('high')).toBe('#b1b9f9')
    expect(modelId('opus[1m]')).toBe('claude-opus-5-5')
    expect(modelId('claude-sonnet-5-5')).toBe('claude-sonnet-5-5')
    expect(minutesLeft(2_399_000)).toBe('39m')
    expect(minutesLeft(59_000)).toBe('<1m')
    expect([cacheColor(1_800_000, 3_600_000), cacheColor(720_000, 3_600_000), cacheColor(700_000, 3_600_000)]).toEqual(['#5fff00', '#ffff00', '#ffaf00'])
  })

  test('count the context against the relay trigger, its suggested point in brackets', () => {
    expect(kfmt(78_234)).toBe('78.2k')
    expect(kfmt(934)).toBe('934')
    const relay = { limit: 400_000, suggest: 300_000, source: 'relay' } as const
    expect(contextOf(undefined, relay)).toEqual({ text: '0/400k (300k)', color: '#8a8a8a', isPast: false })
    expect(contextOf(123_456, relay)).toEqual({ text: '123.4k/400k (300k) 30%', color: '#5fff00', isPast: false })
    expect(contextOf(299_999, relay).color).toBe('#5fff00')
    expect(contextOf(300_000, relay).color).toBe('#ffff00')
    expect(contextOf(350_000, relay).color).toBe('#ffaf00')
    expect(contextOf(400_000, relay)).toEqual({ text: '400.0k/400k (300k) 100% ⚠ handing over', color: '#ff0000', isPast: true })
    expect(contextOf(123_456, { limit: 400_000, suggest: null, source: 'relay' }).text).toBe('123.4k/400k 30%')
  })

  test('without the relay, count against the auto-compact trigger, graded as the status line', () => {
    const compact = { limit: 167_000, suggest: null, source: 'compact' } as const
    expect(contextOf(78_234, compact)).toEqual({ text: '78.2k/167k 46%', color: '#5fff00', isPast: false })
    expect(contextOf(100_000, compact).color).toBe('#ffff00')
    expect(contextOf(140_000, compact).color).toBe('#ffaf00')
    expect(contextOf(160_000, compact).color).toBe('#ff0000')
    expect(contextOf(170_000, compact)).toEqual({ text: '170.0k/167k 101% ⚠ compacting', color: '#ff0000', isPast: true })
  })

})

describe('quotas', () => {
  const now = Date.parse('2026-10-06T12:00:00Z')
  const at = (ms: number) => new Date(now + ms).toISOString()

  test('judge the pace as the status line does', () => {
    expect(quotaOf('five_hour', 30, at(9_000_000), now)?.verdict).toEqual({ text: '→60%', tone: 'ok' })
    expect(quotaOf('five_hour', 46, at(9_000_000), now)?.verdict?.tone).toBe('tight')
    expect(quotaOf('five_hour', 60, at(9_000_000), now)?.verdict).toEqual({ text: 'out in 1h40m', tone: 'out' })
    expect(quotaOf('seven_day', 5, at(600_000_000), now)?.verdict).toBeNull()
    expect(quotaOf('spend_limit', 5, undefined, now)).toBeNull()
    expect(span(2 * 86_400_000 + 7 * 3_600_000)).toBe('2d07h')
    expect(span(2 * 3_600_000 + 35 * 60_000)).toBe('2h35m')
  })

  test('draw a bar green to the pace tick, the overshoot in the verdict colour', () => {
    const q = quotaOf('five_hour', 60, at(9_000_000), now)!
    const runs = barRuns(q, 10)
    expect(runs.map(r => r.text).join('')).toBe('━━━━━┃────')
    expect(runs.find(r => r.isPace)?.text).toBe('┃')
    expect(runs[0]!.color).toBe('#a6d189')
    const ahead = barRuns(quotaOf('five_hour', 85, at(9_000_000), now)!, 10).find(r => r.isAhead)
    expect(ahead).toEqual({ text: '━━╸', color: '#e78284', isAhead: true })
  })
})

test('the bar shows the cache and context, and the model and effort the session starts with, with no running time', async ($, on) => {
  mock.clock(on, { now: 3_725_000 })
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 50_000 } as never, rateLimits: [] } }))
  on('session.model', () => ({ value: 'opus' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', () => ({ value: undefined }))
  on('settings.read', () => ({ value: { effortLevel: 'high', modelSettings: { 'claude-opus-5-5': { effortLevel: 'medium' } } } }))
  on('process.run', () => ok('Dark'))

  engineHint(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...BAR, surface: 'terminal' })
  expect(await ui.find({ text: /running/ })).toBeUndefined()
  expect(await ui.find({ key: 'pick:signal' })).toBeUndefined()
  expect(await ui.find({ text: /no request yet/ })).toBeDefined()
  expect(await ui.find({ text: /50\.0k\/167k 29%/ })).toBeDefined()
  expect((await ui.find({ key: 'pick:model' }))?.props.label).toBe('Opus 5.5')
  expect((await ui.find({ key: 'pick:effort' }))?.props.label).toBe('medium')
  await ui.unmount()
})

test('the model and effort chips open a coloured picker that switches them', async ($, on) => {
  mock.clock(on, { now: 1_000 })
  on('session.usage', () => ({ value: { startedAt: 0, context: {} as never, rateLimits: [] } }))
  const ran: string[] = []
  on('command.run', (_, e) => {
    ran.push(`/${e.command} ${e.args}`)
    return { text: '' }
  })

  engineHint(on)
  const ui = await $.ui.mount({ ...BAR, surface: 'terminal' })
  expect(await ui.find({ key: 'model:claude-sonnet-5-5' })).toBeUndefined()
  await ui.press({ key: 'pick:model' })
  await ui.press({ key: 'model:claude-sonnet-5-5' })
  expect((await ui.find({ key: 'pick:model' }))?.props.label).toBe('Sonnet 5.5')
  expect(await ui.find({ key: 'model:claude-opus-5-5' })).toBeUndefined()

  await ui.press({ key: 'pick:effort' })
  await ui.press({ key: 'effort:xhigh' })
  expect((await ui.find({ key: 'pick:effort' }))?.props.label).toBe('xhigh')
  expect(ran).toEqual(['/model claude-sonnet-5-5', '/effort xhigh'])
  await ui.unmount()
})

test('the quota chips show both windows and unfold their bars side by side', async ($, on) => {
  const now = Date.parse('2026-10-06T12:00:00Z')
  mock.clock(on, { now })
  const rateLimits = [
    { kind: 'five_hour', percentUsed: 30, resetsAt: new Date(now + 9_000_000).toISOString() },
    { kind: 'seven_day', percentUsed: 71, resetsAt: new Date(now + 200_000_000).toISOString() },
  ]
  on('session.usage', () => ({ value: { startedAt: 0, context: {} as never, rateLimits } }))

  engineHint(on)
  const ui = await $.ui.mount({ ...BAR, surface: 'terminal' })
  expect((await ui.find({ key: 'quotas:5h' }))?.props.label).toBe('5h 30%')
  expect((await ui.find({ key: 'quotas:7d' }))?.props.label).toBe('7d 71%')
  expect(await ui.find({ text: /→60%/ })).toBeUndefined()
  await ui.press({ key: 'quotas:7d' })
  expect(await ui.find({ text: /→60%/ })).toBeDefined()
  expect(await ui.find({ text: /out in/ })).toBeDefined()
  await ui.press({ key: 'quotas:fold' })
  expect(await ui.find({ text: /→60%/ })).toBeUndefined()
  await ui.unmount()
})

test('the context counter shows the relay thresholds factory gives for the session folder', async ($, on) => {
  mock.clock(on, { now: 1_000 })
  const breakdown = { autoCompactThreshold: 567_000, rawMaxTokens: 600_000, isAutoCompactEnabled: true }
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 123_456, window: 1_000_000, breakdown } as never, rateLimits: [] } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.model', () => ({ value: 'opus' }))
  on('env.get', () => ({ value: undefined }))
  on('settings.read', () => ({ value: {} }))
  const asked: (string | undefined)[] = []
  on('process.run', (_, e) => {
    if (e.argv.join(' ') === 'factory relay show --json') {
      asked.push(e.init?.cwd)
      return ok(JSON.stringify({ repository: 'rlvdx/x', suggest: 300_000, trigger: 400_000, handover_tokens: 400_000, auto_compact_window: 600_000 }))
    }
    return ok('Dark')
  })

  engineHint(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...BAR, surface: 'terminal' })
  expect(JSON.stringify(await ui.find({ text: /context/ }))).toContain('"children":["123.4k/400k (300k) 30%"]')
  expect(asked[0]).toBe('/repo')
  await ui.unmount()
})

test('without factory on the PATH, the bar never runs it and counts against the engine trigger', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000 })
  const breakdown = { autoCompactThreshold: 217_000, rawMaxTokens: 250_000, isAutoCompactEnabled: true }
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 120_000, window: 1_000_000, breakdown } as never, rateLimits: [] } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.model', () => ({ value: 'opus' }))
  on('env.get', () => ({ value: undefined }))
  on('settings.read', () => ({ value: {} }))
  const asked: string[] = []
  on('process.run', (_, e) => {
    if (e.argv.join(' ') === 'sh -c command -v factory') return ok('', '', 1)
    if (e.argv[0] === 'factory') asked.push(e.argv.join(' '))
    return ok('Dark')
  })

  engineHint(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...BAR, surface: 'terminal' })
  const bar = JSON.stringify(await ui.find({ text: /context/ }))
  await clock.advance(61_000)
  expect(asked).toEqual([])
  expect(bar).toContain('"children":["120.0k/217k 55%"]')
  await ui.unmount()
})

test('a factory that fails leaves the engine trigger, whatever it printed', async ($, on) => {
  mock.clock(on, { now: 1_000 })
  const breakdown = { autoCompactThreshold: 217_000, rawMaxTokens: 250_000, isAutoCompactEnabled: true }
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 120_000, window: 1_000_000, breakdown } as never, rateLimits: [] } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.model', () => ({ value: 'opus' }))
  on('env.get', () => ({ value: undefined }))
  on('settings.read', () => ({ value: {} }))
  const asked: string[] = []
  on('process.run', (_, e) => {
    if (e.argv[0] !== 'factory') return ok('Dark')
    asked.push(e.argv.join(' '))
    return ok(JSON.stringify({ suggest: 300_000, trigger: 400_000 }), 'factory: no context', 1)
  })

  engineHint(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...BAR, surface: 'terminal' })
  expect(JSON.stringify(await ui.find({ text: /context/ }))).toContain('"children":["120.0k/217k 55%"]')
  expect(asked).toEqual(['factory relay show --json', 'factory plant-manager show --json'])
  await ui.unmount()
})

test('the context counter shows the engine trigger, in light colours on a light macOS', async ($, on) => {
  mock.clock(on, { now: 1_000 })
  const breakdown = { autoCompactThreshold: 217_000, rawMaxTokens: 250_000, isAutoCompactEnabled: true }
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 120_000, window: 1_000_000, breakdown } as never, rateLimits: [] } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.model', () => ({ value: 'opus' }))
  on('env.get', () => ({ value: undefined }))
  on('settings.read', () => ({ value: {} }))
  on('process.run', (_, e) =>
    ok('', e.argv[0] === 'defaults' ? 'The domain/default pair of (kCFPreferencesAnyApplication, AppleInterfaceStyle) does not exist' : '', 1),
  )

  engineHint(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...BAR, surface: 'terminal' })
  const bar = JSON.stringify(await ui.find({ text: /context/ }))
  expect(bar).toContain('"color":"#9a6700","inverse":false},"children":["120.0k/217k 55%"]')
  await ui.unmount()
})

test('the bar sits beneath the engine\'s hint line, kept as drawn', async ($, on) => {
  mock.clock(on, { now: 1_000 })
  on('session.usage', () => ({ value: { startedAt: 0, context: {} as never, rateLimits: [] } }))
  engineHint(on)
  const ui = await $.ui.mount({ ...BAR, surface: 'terminal' })
  expect(await ui.find({ text: /\? for shortcuts/ })).toBeDefined()
  expect(await ui.find({ text: /cache/ })).toBeDefined()
  await ui.unmount()
})

test('the plant-manager signal comes first, and its chip switches it through factory', async ($, on) => {
  mock.clock(on, { now: 1_000 })
  on('session.usage', () => ({ value: { startedAt: 0, context: {} as never, rateLimits: [] } }))
  on('session.model', () => ({ value: 'opus' }))
  on('env.get', () => ({ value: undefined }))
  on('settings.read', () => ({ value: {} }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  let state = 'away'
  const ran: string[] = []
  on('process.run', (_, e) => {
    const line = e.argv.join(' ')
    if (line === 'factory plant-manager show --json') return ok(JSON.stringify({ supervisor: state, autonomy: 'autonomous' }))
    if (line === 'factory plant-manager here' || line === 'factory plant-manager away') {
      ran.push(`${line} in ${e.init?.cwd}`)
      state = e.argv[2] ?? state
      return ok(state)
    }
    return ok('Dark')
  })

  engineHint(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...BAR, surface: 'terminal' })
  const chip = await ui.find({ key: 'pick:signal' })
  expect(chip?.props.label).toBe('away')
  // First on the left, ahead of the cache countdown.
  const row = JSON.stringify(await ui.find({ text: /cache/ }))
  expect(row.indexOf('away')).toBeGreaterThan(-1)
  expect(row.indexOf('away')).toBeLessThan(row.indexOf('cache'))

  expect(await ui.find({ key: 'signal:here' })).toBeUndefined()
  await ui.press({ key: 'pick:signal' })
  await ui.press({ key: 'signal:here' })
  expect((await ui.find({ key: 'pick:signal' }))?.props.label).toBe('here')
  expect(await ui.find({ key: 'signal:away' })).toBeUndefined()
  expect(ran).toEqual(['factory plant-manager here in /repo'])
  await ui.unmount()
})

test('without factory, or with a factory that fails, the bar shows no signal', async ($, on) => {
  mock.clock(on, { now: 1_000 })
  on('session.usage', () => ({ value: { startedAt: 0, context: {} as never, rateLimits: [] } }))
  on('session.model', () => ({ value: 'opus' }))
  on('env.get', () => ({ value: undefined }))
  on('settings.read', () => ({ value: {} }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.run', (_, e) => (e.argv[0] === 'factory' ? ok('{"supervisor":"away"}', 'factory: no log', 1) : ok('Dark')))

  engineHint(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...BAR, surface: 'terminal' })
  expect(await ui.find({ key: 'pick:signal' })).toBeUndefined()
  await ui.unmount()
})

/** A bar whose factory answers the signal from `shows`, one answer a read (the last one kept), and records the switches it is asked. */
const signalBar = async ($: Parameters<TestBody>[0], on: On, shows: (() => string | Promise<string>)[], setExit = 0, setting: Promise<unknown> = Promise.resolve()) => {
  const clock = mock.clock(on, { now: 1_000 })
  on('session.usage', () => ({ value: { startedAt: 0, context: {} as never, rateLimits: [] } }))
  on('session.model', () => ({ value: 'opus' }))
  on('env.get', () => ({ value: undefined }))
  on('settings.read', () => ({ value: {} }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const toasts: string[] = []
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  const ran: string[] = []
  on('process.run', async (_, e) => {
    const line = e.argv.join(' ')
    if (line === 'factory plant-manager show --json') {
      const answer = shows.length > 1 ? shows.shift()! : shows[0]!
      return ok(JSON.stringify({ supervisor: await answer() }))
    }
    if (line.startsWith('factory plant-manager ')) {
      ran.push(line)
      await setting
      return ok('', setExit === 0 ? '' : 'factory: refused', setExit)
    }
    return ok('Dark')
  })
  engineHint(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...BAR, surface: 'terminal' })
  const label = async () => (await ui.find({ key: 'pick:signal' }))?.props.label
  return { clock, ui, ran, toasts, label }
}

test('the 30 s tick reads the signal again', async ($, on) => {
  const { clock, ui, label } = await signalBar($, on, [() => 'away', () => 'here'])
  expect(await label()).toBe('away')
  await clock.advance(30_000)
  expect(await label()).toBe('here')
  await ui.unmount()
})

test('a pick is read back from factory, and a refused switch says so', async ($, on) => {
  const { ui, ran, toasts, label } = await signalBar($, on, [() => 'away'], 1)
  await ui.press({ key: 'pick:signal' })
  await ui.press({ key: 'signal:here' })
  expect(ran).toEqual(['factory plant-manager here'])
  expect(await label()).toBe('away')
  expect(toasts).toEqual(['factory plant-manager here failed: the bar shows the signal factory reads back.'])
  await ui.unmount()
})

test('a slow read that resolves after a pick never shows the old signal over it', async ($, on) => {
  let release: (s: string) => void = () => undefined
  const slow = new Promise<string>(resolve => (release = resolve))
  const { clock, ui, label } = await signalBar($, on, [() => 'away', () => slow, () => 'here'])
  await clock.advance(30_000)
  await ui.press({ key: 'pick:signal' })
  await ui.press({ key: 'signal:here' })
  expect(await label()).toBe('here')
  release('away')
  await slow
  await clock.advance(1_000)
  expect(await label()).toBe('here')
  await ui.unmount()
})

test('the signal picker closes when the signal can no longer be read', async ($, on) => {
  const { clock, ui, label } = await signalBar($, on, [() => 'away', () => 'garbled', () => 'here'])
  await ui.press({ key: 'pick:signal' })
  expect(await ui.find({ key: 'signal:here' })).toBeDefined()
  await clock.advance(30_000)
  expect(await label()).toBeUndefined()
  expect(await ui.find({ key: 'signal:here' })).toBeUndefined()
  await clock.advance(30_000)
  expect(await label()).toBe('here')
  expect(await ui.find({ key: 'signal:here' })).toBeUndefined()
  await ui.unmount()
})

test('a tick read during a pick\'s write never shows the old signal over it', async ($, on) => {
  let written: () => void = () => undefined
  const setting = new Promise<void>(resolve => (written = resolve))
  let state = 'away'
  const { clock, ui, label } = await signalBar($, on, [() => state], 0, setting)
  await ui.press({ key: 'pick:signal' })
  const picked = ui.press({ key: 'signal:here' })
  await clock.advance(30_000)
  expect(await label()).toBe('here')
  state = 'here'
  written()
  await picked
  expect(await label()).toBe('here')
  await ui.unmount()
})
