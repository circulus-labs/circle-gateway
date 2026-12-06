import assert from 'node:assert/strict'
import { test } from 'node:test'
import { encode } from 'uqr'
import { terminalQr } from '../dist/terminal-qr.js'

// Reads the modules back out of the half-block rows: upper half from the foreground colour,
// lower half from the background colour.
function modules(text) {
  return text.split('\n').flatMap(line => {
    const cells = [...line.matchAll(/\x1b\[(\d+)m\x1b\[(\d+)m▀/g)]
    return [cells.map(([, fg]) => fg === '30'), cells.map(([, , bg]) => bg === '40')]
  })
}

test('the terminal QR code is the pairing code, dark on light with a quiet zone', () => {
  const code = 'circle://pair?v=1&g=wss%3A%2F%2Fcirculus.top&a=ak_example&k=key&c=secret'
  const { data, size } = encode(code, { ecc: 'L', border: 0 })
  const grid = modules(terminalQr(code))
  const quiet = 2
  for (let y = 0; y < size; y++) assert.deepEqual(grid[y + quiet].slice(quiet, quiet + size), data[y], `row ${y}`)
  assert.ok(grid[0].every(dark => !dark), 'quiet zone above')
  assert.ok(grid.every(row => !row[0] && !row[1]), 'quiet zone on the left')
})
