/**
 * Prompt assembly contract: identity first, platform rules second, the owner's
 * clock third, the skills index fourth, the owner's instructions last (that order
 * is what makes the agent know who it is, when it is, and what it is for).
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { composeSystemPrompt } from '../src/pi/prompt.ts'

/** A fixed instant: the clock is part of the prompt, so it is part of the test. */
const NOW = Date.UTC(2026, 0, 15, 14, 30)

test('identity, platform, clock and owner instructions stay in order', () => {
  const prompt = composeSystemPrompt({
    agentName: 'Device Ops',
    platformText: 'PLATFORM',
    skillsIndex: 'SKILLS',
    taskText: 'TASK',
    timeZone: 'Asia/Jakarta',
    now: NOW,
  })
  const order = ['You are "Device Ops"', 'PLATFORM', '# Current time', 'SKILLS', '# Owner instructions', 'TASK']
  let cursor = -1
  for (const part of order) {
    const at = prompt.indexOf(part)
    assert.ok(at > cursor, `${part} out of order in:\n${prompt}`)
    cursor = at
  }
  // The clock is the owner's, and it names the zone it is in.
  assert.match(prompt, /2026-01-15T21:30:00\+07:00\[Asia\/Jakarta\]/)
})

test('an older backend without agent_name keeps the old prompt, plus the clock', () => {
  assert.equal(
    composeSystemPrompt({ platformText: 'PLATFORM', taskText: 'TASK', now: NOW }),
    [
      'PLATFORM',
      '',
      '# Current time',
      `Now: 2026-01-15T14:30:00+00:00[UTC] — Thursday — UTC ${new Date(NOW).toISOString()}.`,
      "The owner's timezone is UTC (the backend sent no usable timezone).",
      'Render every date or time you show the owner in UTC, with the zone named, and treat a local time the owner gives you as UTC time.',
      'Times you store, send to a tool, or compare stay UTC ISO-8601 (for example 2026-01-15T14:30:00Z).',
      '',
      '# Language',
      "Write every monitoring or follow-up task's name and instruction, and every message you send when a monitor or a schedule runs, in the language the owner predominantly uses: English when they mostly write English, Indonesian when they mostly write Indonesian.",
      "When the conversation does not make that clear, use the language of the owner's instruction.",
      '',
      '# Web tools',
      'Web search and fetch are available on OpenRouter but are turned off for this agent (the default). When the owner asks for current web information or to read a URL, tell them they can enable "web search & fetch" for this agent in its settings.',
      '',
      '# Owner instructions',
      '',
      'TASK',
    ].join('\n'),
  )
  // A prompt with no platform text and no owner text is the clock alone, never
  // empty: a model with no "now" reasons from its training cutoff.
  const clockOnly = composeSystemPrompt({ now: NOW })
  assert.match(clockOnly, /^# Current time\n/)
  assert.doesNotMatch(clockOnly, /# Owner instructions/)
})

test('a name alone is a valid prompt', () => {
  const prompt = composeSystemPrompt({ agentName: '  Device Ops  ', now: NOW })
  assert.match(prompt, /^You are "Device Ops", an Always-On agent in this workspace\.\n\n# Current time\n/)
  assert.doesNotMatch(prompt, /# Owner instructions/)
})

test('a timezone the backend invented is reported, not silently obeyed', () => {
  const prompt = composeSystemPrompt({ taskText: 'TASK', timeZone: 'GMT+7', now: NOW })
  assert.match(prompt, /"GMT\+7" is not an IANA location/)
  assert.match(prompt, /owner's timezone is UTC/)
})

test('monitor and schedule task text and reports follow the owner\'s dominant language', () => {
  const prompt = composeSystemPrompt({ platformText: 'PLATFORM', skillsIndex: 'SKILLS', taskText: 'TASK', now: NOW })
  // Both the text a standing task stores and the message its run sends.
  assert.match(prompt, /monitoring or follow-up task's name and instruction/)
  assert.match(prompt, /message you send when a monitor or a schedule runs/)
  // English or Indonesian by what the owner mostly writes, never a fixed default.
  assert.match(prompt, /English when they mostly write English, Indonesian when they mostly write Indonesian/)
  // Standing constraint: before the skills index and the owner's instructions.
  assert.ok(prompt.indexOf('# Language') > prompt.indexOf('# Current time'))
  assert.ok(prompt.indexOf('# Language') < prompt.indexOf('SKILLS'))
  assert.ok(prompt.indexOf('# Language') < prompt.indexOf('# Owner instructions'))
})

test('the web-tools state is always stated, between language and the skills index', () => {
  const prompt = composeSystemPrompt({ platformText: 'PLATFORM', skillsIndex: 'SKILLS', taskText: 'TASK', now: NOW })
  assert.ok(prompt.indexOf('# Web tools') > prompt.indexOf('# Language'))
  assert.ok(prompt.indexOf('# Web tools') < prompt.indexOf('SKILLS'))
  assert.match(prompt, /turned off for this agent \(the default\)/)
})

test('code mode guidance appears only when the turn offers the tool', () => {
  const without = composeSystemPrompt({ platformText: 'PLATFORM', taskText: 'TASK', now: NOW })
  assert.equal(without.includes('# Code mode'), false)

  const withCode = composeSystemPrompt({ platformText: 'PLATFORM', taskText: 'TASK', now: NOW, codeMode: true })
  assert.ok(withCode.includes('# Code mode'))
  // The loop shape is the reason the tool exists; a single read stays direct.
  assert.match(withCode, /loop or a filter over tool results/)
  assert.match(withCode, /Do not use it for a single read or a control action/)
  // Approval and paid tools stay out of the sandbox; the prompt says so.
  assert.match(withCode, /not available inside a script/)
  // After the web-tools state, before the owner's instructions.
  assert.ok(withCode.indexOf('# Code mode') > withCode.indexOf('# Web tools'))
  assert.ok(withCode.indexOf('# Code mode') < withCode.indexOf('# Owner instructions'))
})
