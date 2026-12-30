import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { planDefinition } from '../src/client/FusionPlanCard.js'

it('keeps the plan outside process folding during streaming, completion and replay', async () => {
  const client = resolve(process.env.DSHX_HARNESS!, 'packages/client')
  const chat = `${client}/ui-chat/src/client`
  const { isAtOrOutside } = await import(`${chat}/contract/group-tree.ts`)
  const { ChatTurnProcessProjector } = await import(`${chat}/conversation-nodes/turn-process-presentation.ts`)
  const { ConversationNodeAssembler } = await import(`${client}/ui-conversation/src/client/conversation/assembler.ts`)
  const { chatViewDefinition } = await import(`${chat}/conversation-nodes/chat-snapshot-builder.ts`)
  const assembler = new ConversationNodeAssembler(
    { entries: () => [planDefinition], fallbackEntry: () => undefined }, { entries: () => [chatViewDefinition] },
  )
  const entry = (seq: number, type: string, data: object) => ({ type: 'event', event: { seq, time: seq * 1000, type, data } })
  const step = { turn: 1, step: 1 }
  const opening = [entry(1, 'turn/start', { turn: 1 }), entry(2, 'step/start', step),
    entry(3, 'plugin:dsh-agent-studio-fusion/plan', { id: 'plan', text: 'Fix', goals: true })]
  const closing = [entry(4, 'step/end', step), entry(5, 'turn/end', { turn: 1, reason: { kind: 'completed' } })]
  const read = () => {
    assembler.flush()
    const snapshot = assembler.snapshot('chat')
    expect(snapshot.order).toHaveLength(1)
    return snapshot.nodes.get(snapshot.order[0])
  }
  assembler.replaceWindow(opening, false)
  assembler.activateTarget('chat')
  expect(read()).toMatchObject({ visibility: 'visible', data: { text: 'Fix' } })
  for (const event of closing) assembler.append(event)
  const closed = read()
  assembler.replaceWindow([...opening, ...closing], false)
  for (const node of [closed, read()]) {
    const control = { kind: 'turn-process', location: node.location, data: { turn: 1, processStartSeq: 2, answerAnchorSeq: null } }
    const nodes = new Map([['control', control], ['plan', node]])
    const keys = [...nodes.keys()]
    const projector = new ChatTurnProcessProjector()
    projector.replace(keys, { getTurn: () => keys }, nodes)
    expect(projector.get(node)).toMatchObject({ turnClosed: true, hasNonReplyProcess: false, hasInterleavedInput: false })
    expect(isAtOrOutside(node, 'turn')).toBe(true)
    expect(isAtOrOutside(node, 'input')).toBe(false)
  }
})
