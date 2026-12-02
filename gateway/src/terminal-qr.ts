// A pairing code as a QR code a phone can scan off a terminal (a server with no screen).
//
// Two rows of modules per line with half blocks, in explicit black on white: a dark terminal would
// otherwise invert it, and phone scanners read dark-on-light far more reliably.
import { encode } from 'uqr'

const QUIET = 2
const WHITE_BG = '\x1b[47m'
const RESET = '\x1b[0m'
// Foreground for the upper half, background for the lower one.
const FG = { dark: '\x1b[30m', light: '\x1b[97m' }
const BG = { dark: '\x1b[40m', light: '\x1b[107m' }

export function terminalQr(text: string): string {
  const { data, size } = encode(text, { ecc: 'L', border: 0 })
  const dark = (x: number, y: number) => x >= 0 && y >= 0 && x < size && y < size && data[y]![x] === true
  const lines: string[] = []
  for (let y = -QUIET; y < size + QUIET; y += 2) {
    let line = WHITE_BG
    for (let x = -QUIET; x < size + QUIET; x++) {
      const top = dark(x, y) ? 'dark' : 'light'
      const bottom = dark(x, y + 1) ? 'dark' : 'light'
      line += `${FG[top]}${BG[bottom]}▀`
    }
    lines.push(line + RESET)
  }
  return lines.join('\n')
}
