#!/usr/bin/env node
// 호스팅 빌드(_site/) PWA 자산 주입. Node 내장 모듈만 쓴다.
//
//   node tools/build-pwa.mjs
//
// 1. _site/index.html 의 viewport 메타에 viewport-fit=cover 를 더하고(한 번만),
//    </head> 앞에 매니페스트 · Apple 아이콘/앱 메타 · 테마 색 · SW 등록 스크립트를 한 번만 넣는다.
// 2. 주입을 마친 _site/index.html 의 sha256 앞 12자로 sw.js 캐시 이름(__BUILD_HASH__)을 바꾼다.
// 3. docs/pwa/* 를 _site/ 로 복사한다(sw.js 는 치환해서 기록).
// 되풀이해서 돌려도 같은 결과다(idempotent).
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC = path.join(ROOT, 'docs', 'pwa')
const OUT = path.join(ROOT, '_site')
const INDEX = path.join(OUT, 'index.html')
const VIEWPORT_TAG = '<meta name="viewport" content="width=device-width, initial-scale=1">'
const VIEWPORT_FIT_TAG = '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">'
const MARKER = 'manifest.webmanifest'
const HEAD_SNIPPET = [
  '<link rel="manifest" href="manifest.webmanifest">',
  '<link rel="apple-touch-icon" sizes="180x180" href="icon-180.png">',
  '<meta name="apple-mobile-web-app-capable" content="yes">',
  '<meta name="apple-mobile-web-app-title" content="offidia">',
  '<meta name="apple-mobile-web-app-status-bar-style" content="default">',
  '<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">',
  '<meta name="theme-color" content="#191919" media="(prefers-color-scheme: dark)">',
  "<script>if((location.protocol==='https:'||location.protocol==='http:')&&'serviceWorker'in navigator){window.addEventListener('load',function(){navigator.serviceWorker.register('./sw.js').catch(function(){});});}</script>"
].join('\n')

function fail(msg) {
  console.error(`build-pwa: ${msg}`)
  process.exit(1)
}

if (!fs.existsSync(INDEX)) fail(`_site/index.html 이 없습니다. 먼저 tools/build.mjs 로 _site/index.html 을 만드세요.`)
if (!fs.existsSync(SRC)) fail(`docs/pwa 디렉터리가 없습니다.`)

// 1. _site/index.html 주입 (idempotent)
let html = fs.readFileSync(INDEX, 'utf8')
let changed = false

if (!html.includes('viewport-fit=cover')) {
  if (!html.includes(VIEWPORT_TAG)) fail(`_site/index.html 에서 viewport 메타를 찾지 못했습니다: ${VIEWPORT_TAG}`)
  html = html.replace(VIEWPORT_TAG, VIEWPORT_FIT_TAG)
  changed = true
}

if (!html.includes(MARKER)) {
  if (!html.includes('</head>')) fail('_site/index.html 에 </head> 가 없습니다.')
  html = html.replace('</head>', () => `${HEAD_SNIPPET}\n</head>`)
  changed = true
}

if (changed) fs.writeFileSync(INDEX, html)

// 2. 캐시 버전: 주입을 마친 _site/index.html 의 sha256 앞 12자
//    (주입 뒤의 파일로 계산해야 같은 빌드에 build-pwa 를 다시 돌려도 캐시 이름이 그대로다)
const hash = crypto.createHash('sha256').update(fs.readFileSync(INDEX)).digest('hex').slice(0, 12)
const cacheName = `offidia-pwa-${hash}`

// 3. docs/pwa/* 복사 (sw.js 는 해시 치환)
let copied = 0
for (const name of fs.readdirSync(SRC).sort()) {
  const from = path.join(SRC, name)
  if (!fs.statSync(from).isFile()) continue
  const to = path.join(OUT, name)
  if (name === 'sw.js') {
    const sw = fs.readFileSync(from, 'utf8')
    if (!sw.includes('__BUILD_HASH__')) fail('docs/pwa/sw.js 에 __BUILD_HASH__ 자리표시자가 없습니다.')
    fs.writeFileSync(to, sw.replaceAll('__BUILD_HASH__', hash))
  } else {
    fs.copyFileSync(from, to)
  }
  copied++
}

console.log(`PWA 주입 완료: cache=${cacheName}, 복사 ${copied}개 파일`)
