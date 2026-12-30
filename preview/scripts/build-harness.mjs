#!/usr/bin/env node
/** Rebuild the checked-in browser harness from the workspace SDK and renderer.
 *  Usage: node preview/scripts/build-harness.mjs <workspace-root>
 *  Does not rebuild or modify the SDK.  The generated bundle and hashes record
 *  their upstream inputs for the Runner's version diagnostics.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const out = resolve(here, '..', 'host')
const root = resolve(process.argv[2] || join(here, '..', '..', '..', 'mesocosm'))
const load = async relative => {
  const path = join(root, relative)
  if (!existsSync(path)) throw new Error(`missing renderer build input: ${path}`)
  return import(pathToFileURL(path).href)
}
const esbuild = await load('web/node_modules/esbuild/lib/main.js')
const rendererEntry = join(root, 'mcl_sdk/browser/dist/index.js')
const renderer = readFileSync(rendererEntry, 'utf8')
const rendererVersion = JSON.parse(readFileSync(join(root, 'mcl_sdk/browser/package.json'), 'utf8')).version
const digest = value => createHash('sha256').update(value).digest('hex')
const browserPlugins = [
  {
    name: 'browser-runtime-dependencies',
    setup(build) {
      build.onResolve({ filter: /^dompurify$/ }, () => ({ path: join(root, 'mcl_sdk/browser/node_modules/dompurify/dist/purify.es.mjs') }))
      build.onResolve({ filter: /^marked$/ }, () => ({ path: join(root, 'mcl_sdk/browser/node_modules/marked/lib/marked.esm.js') }))
      build.onResolve({ filter: /^echarts$/ }, () => ({ path: join(root, 'mcl_sdk/browser/node_modules/echarts/dist/echarts.esm.min.js') }))
    },
  },
  {
    name: 'same-origin-preview-policy',
    setup(build) {
      // Runtime dependencies are no network capability. All imports must be
      // resolved into the fixed capsule; bare imports other than the renderer's
      // reviewed browser libraries fail the build instead of hitting the network.
      build.onResolve({ filter: /^[^./]/ }, args => {
        if (args.path === 'echarts' || args.path === 'dompurify' || args.path === 'marked') return undefined
        return { errors: [{ text: `unexpected external browser import: ${args.path}` }] }
      })
    },
  },
]
const common = {
  bundle: true, format: 'iife', platform: 'browser', target: ['chrome120'],
  write: false, sourcemap: false, legalComments: 'inline', minifyWhitespace: false, minifySyntax: false,
  define: { 'process.env.NODE_ENV': '"production"' },
  plugins: browserPlugins, charset: 'utf8',
}
const appOut = await esbuild.build({ ...common, entryPoints: [join(here, '..', 'web', 'app.js')] })
// One self-contained browser capsule embeds the production renderer once.
const outputs = { 'preview-app.js': appOut.outputFiles[0].contents }
for (const [name, bytes] of Object.entries(outputs)) {
  if (bytes.length > 10 * 1024 * 1024) throw new Error(`${name} exceeds browser capsule budget`)
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, name), bytes)
}
const manifest = {
  schemaVersion: 1, rendererVersion, sdkVersion: '0.7.0', contractVersion: '2.2.0', browserTarget: 'chrome120',
  rendererSourceSha256: digest(renderer),
  bundles: Object.fromEntries(Object.entries(outputs).map(([name, bytes]) => [name, { bytes: bytes.length, sha256: digest(bytes) }])),
}
writeFileSync(join(out, 'build.json'), JSON.stringify(manifest, null, 2) + '\n')
console.log(JSON.stringify(manifest))
