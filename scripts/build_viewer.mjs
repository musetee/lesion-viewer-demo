// Build: bundle src/main.js (+ @niivue/niivue) with esbuild, embed data as base64, emit
//   index.html            (loads assets/app.js + assets/data.js; works from file://)
//   viewer_standalone.html (single file: all JS, CSS and data inline)
import { build } from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const rd = (p) => fs.readFileSync(path.join(root, p))
fs.mkdirSync(path.join(root, 'assets'), { recursive: true })

const res = await build({
  entryPoints: [path.join(root, 'src/main.js')], bundle: true, minify: true, format: 'iife', target: 'es2020',
  write: false, legalComments: 'none', logLevel: 'warning'
})
const app = res.outputFiles[0].text

const vols = { t0: 't0', t1: 't1', gt: 'gt_change', lid: 'lesion_id', prob: 'pred_prob', pid: 'pred_id', diff: 'diff' }
const vol = Object.fromEntries(Object.entries(vols).map(([k, f]) => [k, rd(`data/${f}.nii.gz`).toString('base64')]))
const payload = { vol, manifest: JSON.parse(rd('data/lesions.json')), meshes: JSON.parse(rd('data/meshes.json')) }
const dataJs = 'window.__LCV_DATA__=' + JSON.stringify(payload) + ';'

// "</script" must not appear inside inline scripts
const safe = (s) => s.replace(/<\/script/gi, '<\\/script')
const tpl = rd('src/template.html').toString()
const css = rd('src/style.css').toString()
const researchCss = rd('src/research/research.css').toString()
const header = tpl.replace('/*__CSS__*/', () => css + '\n' + researchCss)
fs.writeFileSync(path.join(root, 'assets/app.js'), app)
fs.writeFileSync(path.join(root, 'assets/data.js'), dataJs)

const scriptBlock = (m) => new RegExp(`<script>\\s*/\\*__${m}__\\*/\\s*</script>`)
const inlineHtml = header
  .replace(scriptBlock('DATA'), () => `<script>${safe(dataJs)}</script>`)
  .replace(scriptBlock('APP'), () => `<script>${safe(app)}</script>`)
// index.html is self-contained for GitHub Pages (keeps Pulse analytics tag from template.html).
fs.writeFileSync(path.join(root, 'index.html'), inlineHtml)
// viewer_standalone.html is strictly offline: strip every external script tag, and fail the build if one is left.
const standaloneHtml = inlineHtml.replace(/\n?<script\b[^>]*\bsrc\s*=\s*["']?(?:https?:)?\/\/[^>]*>\s*<\/script>/gi, '')
if (/<script\b[^>]*\bsrc\s*=/i.test(standaloneHtml)) throw new Error('viewer_standalone.html still loads an external script')
fs.writeFileSync(path.join(root, 'viewer_standalone.html'), standaloneHtml)
console.log('built:', ['index.html', 'viewer_standalone.html', 'assets/app.js', 'assets/data.js'].map((f) => `${f} ${(fs.statSync(path.join(root, f)).size / 1e6).toFixed(2)}MB`).join(', '))
