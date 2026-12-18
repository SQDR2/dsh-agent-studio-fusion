import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { expect, it } from 'vitest'
import { FusionPlanCard, planDefinition } from '../src/client/FusionPlanCard.js'

it('shows a persistent, initially open plan without treating its text as HTML', async () => {
  const data = { id: 'order-1', text: 'Fix <table>\nCheck it', goals: false }
  const event = { type: 'plugin:dsh-agent-studio-fusion/plan', data, seq: 42 }
  expect(planDefinition.match(event as never)).toEqual({ id: data.id, role: 'start' })
  expect(planDefinition.match({ ...event, data: null } as never)).toBeNull()
  const start = { event, location: { kind: 'turn' } }
  const state = planDefinition.start({} as never, start as never, {} as never)
  const node = planDefinition.buildViewNode!({ start, state, id: data.id, key: 'plan' } as never)
  expect(node).toMatchObject({ visibility: 'visible', anchorSeq: 42, data })
  let root!: ReactTestRenderer
  await act(async () => { root = create(React.createElement(FusionPlanCard, { node: node as never })) })
  expect(root.root.findByType('details').props.open).toBe(true)
  expect(root.root.findByType('div').children).toEqual([data.text])
  expect(root.root.findByType('small')).toBeDefined()
  await act(async () => root.unmount())
})
