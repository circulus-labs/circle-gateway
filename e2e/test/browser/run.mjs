// Bundles entry.js for the browser and runs it in headless Chrome; exits non-zero on any failure.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = fileURLToPath(new URL('.', import.meta.url))
const { outputFiles } = await build({ entryPoints: [join(here, 'entry.js')], bundle: true, platform: 'browser', format: 'iife', write: false })
const dir = mkdtempSync(join(tmpdir(), 'circle-e2e-browser-'))
writeFileSync(join(dir, 'index.html'), `<!doctype html><meta charset="utf-8"><pre id="out">NOT RUN</pre><script>${outputFiles[0].text}</script>`)

const chrome = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const dom = execFileSync(chrome, ['--headless=new', '--disable-gpu', '--no-first-run', `--user-data-dir=${join(dir, 'profile')}`, '--virtual-time-budget=5000', '--dump-dom', `file://${join(dir, 'index.html')}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
const out = (dom.match(/<pre id="out">([\s\S]*?)<\/pre>/)?.[1] ?? '').trim()
console.log(out)
const lines = out.split('\n')
if (lines.length < 5 || lines.some((line) => !line.startsWith('PASS'))) process.exit(1)
