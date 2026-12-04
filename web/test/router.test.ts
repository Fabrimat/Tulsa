import { describe, expect, it } from 'vitest'
import { parseRoute, routeHref } from '../src/router.ts'

describe('router', () => {
  it('parses the known routes', () => {
    expect(parseRoute('')).toEqual({ name: 'list' })
    expect(parseRoute('#/')).toEqual({ name: 'list' })
    expect(parseRoute('#/new')).toEqual({ name: 'new' })
    expect(parseRoute('#/m/abc-123')).toEqual({ name: 'meeting', id: 'abc-123' })
    expect(parseRoute('#/m/abc-123/room')).toEqual({ name: 'room', id: 'abc-123' })
    expect(parseRoute('#/m/abc-123/room/demo/8')).toEqual({ name: 'room', id: 'abc-123', demo: 8 })
    expect(parseRoute('#/m/abc-123/room/demo/0')).toEqual({ name: 'list' })
    expect(parseRoute('#/m/abc-123/room/demo/00')).toEqual({ name: 'list' })
    expect(parseRoute('#/m/abc-123/room/demo/99')).toEqual({ name: 'room', id: 'abc-123', demo: 99 })
    expect(parseRoute('#/m/abc-123/room/demo/100')).toEqual({ name: 'list' })
    expect(parseRoute('#/m/abc-123/room/demo/x')).toEqual({ name: 'list' })
  })

  it('falls back to the list for anything else, including odd ids', () => {
    expect(parseRoute('#/m/')).toEqual({ name: 'list' })
    expect(parseRoute('#/m/a b')).toEqual({ name: 'list' })
    expect(parseRoute('#/m/<script>')).toEqual({ name: 'list' })
    expect(parseRoute('#/m/x/other')).toEqual({ name: 'list' })
    expect(parseRoute('#/unknown')).toEqual({ name: 'list' })
  })

  it('round-trips', () => {
    for (const route of [{ name: 'list' }, { name: 'new' }, { name: 'meeting', id: 'm1' }, { name: 'room', id: 'm1' }] as const) {
      expect(parseRoute(routeHref(route))).toEqual(route)
    }
  })
})
