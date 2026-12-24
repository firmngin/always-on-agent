import assert from 'node:assert/strict'
import test from 'node:test'
import { withAnalysisSkills } from '../src/pi/analysis-skills.ts'

test('only discovered read-only calculators add skills, independently of paid claims', () => {
  const paid = { name: 'data_reader', description: 'Read', body: 'Read data' }
  assert.deepEqual(withAnalysisSkills([paid], []), [paid])
  const tools = ['analyze_business', 'analyze_maintenance', 'analyze_energy', 'analyze_fleet', 'simulate_scenario', 'evaluate_goal']
    .map(name => ({ name, annotations: { readOnlyHint: true } }))
  const all = withAnalysisSkills([paid], tools)
  assert.deepEqual(all.map(s => s.name), [
    'data_reader', 'business-analyst', 'predictive-maintenance', 'energy-optimizer',
    'fleet-intelligence', 'what-if-simulation', 'autonomous-optimizer',
  ])
  for (const tool of tools) {
    const [skill] = withAnalysisSkills([], [tool])
    assert.ok(skill?.body.includes(tool.name))
    assert.deepEqual(withAnalysisSkills([skill!], [tool]), [skill])
  }
  assert.deepEqual(withAnalysisSkills([], [{ name: 'evaluate_goal', annotations: { destructiveHint: true } }]), [])
})
