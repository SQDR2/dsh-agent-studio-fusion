import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { TeamPool, type TeamAssignment } from '../src/host/team.js'

let root: string
const assignment = (...writes: string[]): TeamAssignment => ({ root, taskId: 'one', parent: 'worker', authorized: ['src'], writes })
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'fusion-team-')))
  mkdirSync(join(root, 'src'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

it('shares capacity across roles and does not charge queued or released agents', async () => {
  const pool = new TeamPool(), signal = new AbortController().signal
  const permits = await Promise.all(['a', 'b', 'c', 'd'].map(name => pool.acquire(assignment(`src/${name}`), signal)))
  const reader = pool.acquire({ ...assignment(), taskId: 'two', parent: 'lead' }, signal)
  expect([pool.active, pool.queued]).toEqual([4, 1])
  permits[0]!.release()
  const permit = await reader
  expect([pool.active, pool.queued]).toEqual([4, 0])
  expect(() => permit.assertWrite('src/a')).toThrow(/outside/)
  expect(() => permits[0]!.assertWrite('src/a')).toThrow(/expired/)
  for (const item of [...permits, permit]) item.release()
  expect(pool.active).toBe(0)
})

it('serializes overlapping trees, allows independent work and retains cancelled live leases until settlement', async () => {
  const pool = new TeamPool(), running = new AbortController(), signal = new AbortController().signal
  const owner = await pool.acquire(assignment('src/a/**'), running.signal)
  const pending = pool.acquire(assignment('src/./a/x.ts'), signal)
  const other = await pool.acquire(assignment('src/ab'), signal)
  expect(pool.busy(root)).toBe(true)
  expect(pool.busy(root, 'src/a/y.ts')).toBe(true)
  expect(pool.busy(root, 'src/b')).toBe(false)
  running.abort()
  expect(() => owner.assertWrite('src/a/y.ts')).toThrow()
  expect(pool.queued).toBe(1)
  owner.release()
  const next = await pending
  next.assertWrite('src/a/x.ts')
  expect(() => next.assertWrite('src/a/y.ts')).toThrow(/outside/)
  next.release(); other.release()
})

it('withdraws cancelled queue entries without acquiring write ownership', async () => {
  const pool = new TeamPool(1), queued = new AbortController()
  const reader = await pool.acquire(assignment(), new AbortController().signal)
  const pending = pool.acquire(assignment('src'), queued.signal)
  expect(pool.busy(root)).toBe(false)
  queued.abort()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  reader.release()
  expect([pool.active, pool.queued]).toEqual([0, 0])
})

it('rejects broader grants, path escapes and aliases introduced while queued or active', async () => {
  const pool = new TeamPool(), signal = new AbortController().signal
  await expect(pool.acquire({ ...assignment('src'), parent: 'lead' }, signal)).rejects.toThrow(/read-only/)
  await expect(pool.acquire(assignment('src/../private'), signal)).rejects.toThrow(/outside/)
  const owner = await pool.acquire(assignment('src'), signal)
  const queued = pool.acquire(assignment('src/link'), signal)
  symlinkSync(root, join(root, 'src/link'), 'junction')
  expect(() => owner.assertWrite('src/link/foo')).toThrow(/symlink/)
  writeFileSync(join(root, 'private'), 'data')
  linkSync(join(root, 'private'), join(root, 'src/alias'))
  expect(() => owner.assertWrite('src/alias')).toThrow(/unaliased/)
  owner.release()
  await expect(queued).rejects.toThrow(/symlink/)
  expect(pool.active).toBe(0)
})
