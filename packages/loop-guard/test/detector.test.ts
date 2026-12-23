import { describe, expect, it } from 'vitest'
import { Detector } from '../src/detector'

describe('Detector', () => {
  it('allows eight attempts, blocks from nine and forces from twelve', () => {
    const detector = new Detector()
    const decisions = Array.from({ length: 14 }, () => {
      const decision = detector.before('read', { path: '/a' })
      if (decision === 'allow') detector.after('read', { path: '/a' }, 'same')
      return decision
    })
    expect(decisions).toEqual([
      ...Array(8).fill('allow'),
      ...Array(3).fill('block'),
      ...Array(3).fill('force'),
    ])
  })

  it('keeps separate session instances and ignores object key order', () => {
    const detector = new Detector()
    for (let i = 0; i < 8; i++) {
      detector.before('read', { path: '/a', offset: 1 })
      detector.after('read', { path: '/a', offset: 1 }, 'same')
    }
    expect(detector.before('read', { offset: 1, path: '/a' })).toBe('block')
    expect(new Detector().before('read', { path: '/a', offset: 1 })).toBe('allow')
  })

  it('tolerates interleaved tools but forgets attempts outside the short window', () => {
    const detector = new Detector()
    for (let i = 0; i < 8; i++) {
      expect(detector.before('read', { path: '/a' })).toBe('allow')
      detector.after('read', { path: '/a' }, 'same')
      detector.before('other', { index: i })
      detector.after('other', { index: i }, 'other')
    }
    expect(detector.before('read', { path: '/a' })).toBe('block')
    for (let i = 0; i < 24; i++) {
      detector.before('other', { index: i })
      detector.after('other', { index: i }, 'other')
    }
    expect(detector.before('read', { path: '/a' })).toBe('allow')
  })

  it('hints on the sixth identical result despite interleaving', () => {
    const detector = new Detector()
    for (let i = 1; i <= 8; i++) {
      expect(detector.before('read', { path: '/a' })).toBe('allow')
      detector.before('other', { index: i })
      expect(detector.after('read', { path: '/a' }, 'unchanged')).toBe(i === 6)
    }
  })

  it('resets result repetition on an output change', () => {
    const detector = new Detector()
    for (let i = 0; i < 6; i++) {
      detector.before('read', '/a')
      expect(detector.after('read', '/a', 'old')).toBe(i === 5)
    }
    detector.before('read', '/a')
    expect(detector.after('read', '/a', 'new')).toBe(false)
    detector.before('read', '/a')
    expect(detector.after('read', '/a', 'old')).toBe(false)
  })

  it('expires result state with its attempt window', () => {
    const detector = new Detector()
    for (let i = 0; i < 6; i++) {
      detector.before('read', '/a')
      detector.after('read', '/a', 'same')
    }
    for (let i = 0; i < 24; i++) {
      detector.before('other', i)
      detector.after('other', i, 'other')
    }
    detector.before('read', '/a')
    expect(detector.after('read', '/a', 'same')).toBe(false)
  })

  const replay = (n: number, path = '/log', payload = 'value=42') =>
    `cat >> ${path} <<'EOF'\nseq: ${n}\ntime: 2026-12-13T12:00:${String(n).padStart(2, '0')}Z\n${payload}\nEOF\necho done`

  it('groups append replay metadata while preserving payload and destination', () => {
    const detector = new Detector()
    for (let i = 1; i <= 8; i++) {
      expect(detector.before('shell', { command: replay(i) })).toBe('allow')
      detector.after('shell', { command: replay(i) }, 'done')
    }
    expect(detector.before('shell', { command: replay(9) })).toBe('block')
    expect(detector.before('shell', { command: replay(10, '/log2') })).toBe('allow')
    expect(detector.before('shell', { command: replay(11, '/log', 'value=43') })).toBe('allow')
  })

  it('does not normalize ordinary shell commands or appends without done', () => {
    const detector = new Detector()
    for (let i = 0; i < 10; i++) {
      expect(detector.before('shell', { command: `echo seq: ${i}` })).toBe('allow')
      detector.after('shell', { command: `echo seq: ${i}` }, 'done')
      expect(detector.before('shell', { command: replay(i).replace('\necho done', '') })).toBe('allow')
      detector.after('shell', { command: replay(i).replace('\necho done', '') }, 'done')
    }
  })

  const stale = (n: number) =>
    `[stale compress — summary archived in block(s) b${n}; restore with decompress({ blockId: "b${n}" })]`

  it('leaves all compression inputs to bili', () => {
    const detector = new Detector()
    for (let i = 1; i <= 15; i++) {
      expect(detector.before('compress', { content: stale(i) })).toBe('allow')
    }
    expect(detector.before('compress', { content: `m00001–m00002 topic\n${stale(1)}` })).toBe('allow')
  })

  it('retains meaningful paths, SQL numbers, read offsets and normal output numbers', () => {
    const detector = new Detector()
    for (let i = 0; i < 12; i++) {
      expect(detector.before('read', { path: `/file${i}`, offset: 0 })).toBe('allow')
      detector.after('read', { path: `/file${i}`, offset: 0 }, 'same')
      expect(detector.before('read', { path: '/file', offset: i })).toBe('allow')
      detector.after('read', { path: '/file', offset: i }, 'same')
      expect(detector.before('sql', { query: `SELECT * FROM items WHERE id = ${i}` })).toBe('allow')
      detector.after('sql', { query: `SELECT * FROM items WHERE id = ${i}` }, 'same')
      expect(detector.before('compress', { content: `keep block b${i} and value ${i}` })).toBe('allow')
      detector.after('compress', { content: `keep block b${i} and value ${i}` }, 'same')
    }
    for (let i = 0; i < 8; i++) {
      detector.before('read', '/a')
      expect(detector.after('read', '/a', `offset ${i}`)).toBe(false)
    }
  })

  it('does not normalize compress markers in other tools', () => {
    const detector = new Detector()
    for (let i = 1; i <= 10; i++) {
      expect(detector.before('write', { content: stale(i) })).toBe('allow')
      detector.after('write', { content: stale(i) }, 'same')
    }
  })

  it('never counts unfinished before calls as completed attempts', () => {
    const detector = new Detector()
    for (let i = 0; i < 120; i++) {
      expect(detector.before('read', '/a')).toBe('allow')
    }
    expect(detector.after('read', '/a', 'same')).toBe(false)
    for (let i = 0; i < 120; i++) {
      expect(detector.before('read', '/a')).toBe('allow')
    }
  })

  it('allows hundreds of identical inputs whose outputs keep changing', () => {
    const detector = new Detector()
    for (let i = 0; i < 240; i++) {
      expect(detector.before('read', '/a')).toBe('allow')
      expect(detector.after('read', '/a', `content ${i}`)).toBe(false)
    }
  })

  it('counts only the same-result run since the latest output change', () => {
    const detector = new Detector()
    for (const output of ['a', 'a', 'a', 'a', 'a', 'b', 'a', 'a', 'a', 'a', 'a', 'a', 'a', 'a']) {
      expect(detector.before('read', '/a')).toBe('allow')
      detector.after('read', '/a', output)
    }
    expect(detector.before('read', '/a')).toBe('block')
  })

  it('groups real replay headings but preserves meaningful payload numbers', () => {
    const detector = new Detector()
    const command = (n: number, payload = '- 同上。', path = '/path/AGENTS.local.md') =>
      `cat >> ${path} <<'EOF'\n\n## 回放噪声 ${n}（2026-12-13 06:${n}）\n\n${payload}\nEOF\necho done`
    for (let i = 10; i < 18; i++) {
      expect(detector.before('shell', { command: command(i) })).toBe('allow')
      expect(detector.after('shell', { command: command(i) }, 'done')).toBe(i === 15)
    }
    expect(detector.before('shell', { command: command(18) })).toBe('block')
    expect(detector.before('shell', { command: command(19, 'SELECT 42;') })).toBe('allow')
    expect(detector.before('shell', { command: command(20, '- 同上。', '/path2/AGENTS.local.md') })).toBe('allow')
  })
})
