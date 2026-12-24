import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as features from '../lib/features'
import { HomePage } from './HomePage'
import { CreateRoomPage } from './CreateRoomPage'
import { JoinRoomPage } from './JoinRoomPage'
import { ArrowUpRight } from '../components/ArrowUpRight'

describe('page entry points', () => {
  afterEach(() => { vi.restoreAllMocks() })
  it('offers competition creation without the legacy category form when enabled', () => {
    vi.spyOn(features, 'competitionEnabled', 'get').mockReturnValue(true)
    const html = renderToStaticMarkup(<MemoryRouter><CreateRoomPage /></MemoryRouter>)
    expect(html).toContain('建立雙隊競賽房間')
    expect(html).not.toContain('正在讀取分類')
    expect(html).not.toContain('<form')
  })
  it('links the homepage to both room flows', () => {
    const html = renderToStaticMarkup(<MemoryRouter><HomePage /></MemoryRouter>)
    expect(html).toContain('href="/host"')
    expect(html).toContain('href="/join"')
    expect(html).toContain('id="how-to-play"')
  })
  it('renders both homepage room links without magnetic or hover animation hooks', () => {
    const html = renderToStaticMarkup(<MemoryRouter><HomePage /></MemoryRouter>)
    const actions = html.match(/<div class="hero-actions">([\s\S]*?)<\/div>/)?.[1]
    expect(actions).toBeDefined()
    expect(actions).toContain('建立房間')
    expect(actions).toContain('加入房間')
    expect(actions?.match(/button-static/g)).toHaveLength(2)
    expect(actions).toContain('href="/host"')
    expect(actions).toContain('href="/join"')
    expect(actions).toContain(renderToStaticMarkup(<ArrowUpRight />))
    expect(actions).not.toContain('\u2197')
    expect(actions).not.toContain('magnetic')
  })
  it('loads genuine categories asynchronously without hardcoded or mock fallback categories', () => {
    vi.spyOn(features, 'competitionEnabled', 'get').mockReturnValue(false)
    const html = renderToStaticMarkup(<MemoryRouter><CreateRoomPage /></MemoryRouter>)
    expect(html).toContain('正在讀取分類')
    expect(html).not.toContain('type="checkbox"')
    expect(html).toContain('disabled=""')
  })
  it('prefills an invitation code and labels both form inputs', () => {
    const html = renderToStaticMarkup(<MemoryRouter initialEntries={['/join?code=abc123']}><JoinRoomPage /></MemoryRouter>)
    expect(html).toContain('value="ABC123"')
    expect(html).toContain('for="room-code"')
    expect(html).toContain('for="nickname"')
    expect(html).toContain('Session 保存在此瀏覽器')
  })
})
