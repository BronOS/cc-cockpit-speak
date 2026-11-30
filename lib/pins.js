'use strict'
// Every pin of the voice runtime, with where it came from. Nothing else in the plugin names a version, a URL or a
// checksum: install.js reads them from here, and the requirement files beside the worker are named here.
//
// - uv 0.13.10: https://github.com/astral-sh/uv/releases/tag/0.13.10 (2026-11-24). The SHA-256 of each archive is the
//   release's own <archive>.sha256 file, and it matched the bytes downloaded on 2026-11-29. uv is only the installer;
//   it is kept for Remove and a later Install Russian.
// - Python 3.12.16: the python-build-standalone build (20261124) uv 0.13.10 lists for it; uv checks that download's
//   SHA-256 itself. 3.12 because onnxruntime has no wheels for the newest Pythons (the prototype's finding).
// - Packages: worker/requirements-*.txt, every file pinned by version and SHA-256, made with uv 0.13.10 from the .in
//   files beside them:
//     uv pip compile requirements-en.in --universal --python-version 3.12 --generate-hashes --only-binary :all:
//       --no-header --no-annotate -o requirements-en.txt
//     uv pip compile requirements-ru.in -c requirements-en.in --python-platform aarch64-apple-darwin (with
//       MACOSX_DEPLOYMENT_TARGET=14.0) ... -o requirements-ru-darwin-arm64.txt; the same with x86_64-pc-windows-msvc
//       for -win32-x64; Linux from requirements-ru-linux-x64.in (torch 2.15.0+cpu) with --index-url
//       https://pypi.org/simple --extra-index-url https://download.pytorch.org/whl/cpu --index-strategy unsafe-best-match
//   The English set is the prototype's tested one (2026-11-29). torch 2.15.0 and scipy 1.18.1 are the set that ran
//   Silero v5_ru on an M2 Max on 2026-11-29 (scipy is imported by the model's package). Installed with
//   --require-hashes --only-binary :all:, so nothing is built and no other file is accepted.
// - Models: Kokoro v1.0 from https://github.com/thewh1teagle/kokoro-onnx/releases/tag/model-files-v1.0 (the
//   prototype's checksums); Silero v5_ru from https://models.silero.ai/models/tts/ru/v5_ru.pt (downloaded and checked
//   on 2026-11-29; licence CC BY-NC 4.0, personal and non-commercial use).
// - Platforms: macOS 14+ on Apple silicon and Linux x64 with glibc 2.28+ are built and tested. Windows x64 is written
//   but untested (the cockpit has no Windows build). Intel Macs have no onnxruntime or torch wheel at these versions,
//   so every other platform is "not supported on this computer", with no install.

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const UV_BASE = 'https://github.com/astral-sh/uv/releases/download/0.13.10/'
const UV = Object.freeze({
  version: '0.13.10',
  targets: Object.freeze({
    'darwin-arm64': Object.freeze({
      url: UV_BASE + 'uv-aarch64-apple-darwin.tar.gz',
      sha256: 'e419bf07533bdbf48795fc793601c834dd79db57a8c49ce8e25cfe3a8639958d',
      size: 14700626,
      archive: 'tar.gz',
      member: 'uv-aarch64-apple-darwin/uv',
    }),
    'linux-x64': Object.freeze({
      url: UV_BASE + 'uv-x86_64-unknown-linux-gnu.tar.gz',
      sha256: 'bf65ac1a0af10f92c522d91ac096c7c0a39657647b155577e7836c2cbbb4526c',
      size: 17113138,
      archive: 'tar.gz',
      member: 'uv-x86_64-unknown-linux-gnu/uv',
    }),
    'win32-x64': Object.freeze({
      url: UV_BASE + 'uv-x86_64-pc-windows-msvc.zip',
      sha256: '297b3881fe1adfb922becc2c1613202abb41dc83ea5ff43d472aa087ca1f8683',
      size: 15641577,
      archive: 'zip',
      member: 'uv.exe',
    }),
  }),
})

const PYTHON = Object.freeze({ version: '3.12.16' })

const PYPI = 'https://pypi.org/simple'
const TORCH_CPU = 'https://download.pytorch.org/whl/cpu'
const PACKAGES = Object.freeze({
  en: Object.freeze({ file: 'requirements-en.txt', indexes: Object.freeze(['--index-url', PYPI]) }),
  ru: Object.freeze({
    'darwin-arm64': Object.freeze({ file: 'requirements-ru-darwin-arm64.txt', indexes: Object.freeze(['--index-url', PYPI]) }),
    'linux-x64': Object.freeze({
      file: 'requirements-ru-linux-x64.txt',
      indexes: Object.freeze(['--index-url', PYPI, '--extra-index-url', TORCH_CPU, '--index-strategy', 'unsafe-best-match']),
    }),
    'win32-x64': Object.freeze({ file: 'requirements-ru-win32-x64.txt', indexes: Object.freeze(['--index-url', PYPI]) }),
  }),
})

const KOKORO = 'https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/'
const MODELS = Object.freeze({
  en: Object.freeze([
    Object.freeze({
      name: 'kokoro-v1.0.onnx',
      url: KOKORO + 'kokoro-v1.0.onnx',
      sha256: '7d5df8ecf7d4b1878015a32686053fd0eebe2bc377234608764cc0ef3636a6c5',
      size: 325532387,
    }),
    Object.freeze({
      name: 'voices-v1.0.bin',
      url: KOKORO + 'voices-v1.0.bin',
      sha256: 'bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d',
      size: 28214398,
    }),
  ]),
  ru: Object.freeze([
    Object.freeze({
      name: 'v5_ru.pt',
      url: 'https://models.silero.ai/models/tts/ru/v5_ru.pt',
      sha256: '7ba04d42340fe0398042eed2e0d12d62e23096d626b1b9feff4dcb1309197ab4',
      size: 145382211,
    }),
  ]),
})

/** Rough sizes on disk, for the page: "English 0.5 GB. Russian voices: 1.0 GB more." */
const SIZES = Object.freeze({ en: 0.5, ru: 1.0 })

// The voices in the shipped files: every English voice of voices-v1.0.bin (af_/am_ American, bf_/bm_ British; the
// other languages' voices in that file are left out) and the five speakers of v5_ru. featured: the short list the
// settings page shows first. A voice id goes to the worker as is, so this list is also what the worker may be asked for.
const name = (id) => id.slice(3, 4).toUpperCase() + id.slice(4)
// Spanish, French, Italian, Brazilian Portuguese and Hindi are Kokoro voices from the same file (the English install
// has them: nothing more to download); every id the file holds for them is listed. Its Japanese and Mandarin voices
// stay out (their phonemizers are extra packages).
const en = (id, featured = false) =>
  Object.freeze({
    id,
    label: name(id),
    accent: id[0] === 'b' ? 'British' : 'US',
    sex: id[1] === 'f' ? 'female' : 'male',
    featured,
  })
const kokoro = (accent) => (id) =>
  Object.freeze({ id, label: name(id), accent, sex: id[1] === 'f' ? 'female' : 'male', featured: true })
const es = kokoro('Spanish')
const fr = kokoro('French')
const it = kokoro('Italian')
const ptBr = kokoro('Brazilian')
const hi = kokoro('Hindi')

/** The languages a say can name: the translation targets' codes. Only ru needs its own install. */
const LANGS = Object.freeze(['en', 'ru', 'es', 'fr', 'it', 'pt-br', 'hi'])

const VOICES = Object.freeze({
  en: Object.freeze([
    en('af_heart', true), en('af_bella', true), en('af_nicole', true), en('am_michael', true), en('am_adam', true),
    en('bf_emma', true), en('bf_isabella', true), en('bm_george', true), en('bm_daniel', true),
    en('af_alloy'), en('af_aoede'), en('af_jessica'), en('af_kore'), en('af_nova'), en('af_river'), en('af_sarah'),
    en('af_sky'), en('am_echo'), en('am_eric'), en('am_fenrir'), en('am_liam'), en('am_onyx'), en('am_puck'),
    en('am_santa'), en('bf_alice'), en('bf_lily'), en('bm_fable'), en('bm_lewis'),
  ]),
  ru: Object.freeze(
    [
      ['xenia', 'Xenia', 'female'],
      ['baya', 'Baya', 'female'],
      ['kseniya', 'Kseniya', 'female'],
      ['aidar', 'Aidar', 'male'],
      ['eugene', 'Eugene', 'male'],
    ].map(([id, label, sex]) => Object.freeze({ id, label, accent: 'Russian', sex, featured: true })),
  ),
  es: Object.freeze([es('ef_dora'), es('em_alex'), es('em_santa')]),
  fr: Object.freeze([fr('ff_siwis')]),
  it: Object.freeze([it('if_sara'), it('im_nicola')]),
  'pt-br': Object.freeze([ptBr('pf_dora'), ptBr('pm_alex'), ptBr('pm_santa')]),
  hi: Object.freeze([hi('hf_alpha'), hi('hf_beta'), hi('hm_omega'), hi('hm_psi')]),
})
const DEFAULT_VOICE = Object.freeze({ en: 'af_heart', ru: 'xenia', es: 'ef_dora', fr: 'ff_siwis', it: 'if_sara', 'pt-br': 'pf_dora', hi: 'hf_alpha' })

const NOT_SUPPORTED = 'not supported on this computer'

/**
 * The platform key ('darwin-arm64', 'linux-x64', 'win32-x64') or { key: null, reason }. `facts`: platform, arch,
 * darwinMajor (os.release()'s first number), glibc (a version string, or null for musl).
 */
function platformOf(facts) {
  const { platform, arch } = facts
  if (platform === 'darwin' && arch === 'arm64') {
    // Darwin 23 is macOS 14, the oldest the onnxruntime and torch wheels take (macosx_14_0_arm64).
    if (!(facts.darwinMajor >= 23)) return { key: null, reason: `${NOT_SUPPORTED} (needs macOS 14 or later)` }
    return { key: 'darwin-arm64', tested: true }
  }
  if (platform === 'linux' && arch === 'x64') {
    // manylinux_2_28 wheels: glibc 2.28 or later; a musl system (Alpine) has none.
    if (!glibcAtLeast(facts.glibc, 2, 28)) return { key: null, reason: `${NOT_SUPPORTED} (needs glibc 2.28 or later)` }
    return { key: 'linux-x64', tested: true }
  }
  if (platform === 'win32' && arch === 'x64') return { key: 'win32-x64', tested: false }
  return { key: null, reason: NOT_SUPPORTED }
}

function glibcAtLeast(v, major, minor) {
  if (typeof v !== 'string') return false
  const [a, b] = v.split('.').map(Number)
  return a > major || (a === major && b >= minor)
}

/** The facts of this machine, for platformOf. */
function hostFacts() {
  const os = require('node:os')
  let glibc = null
  if (process.platform === 'linux') {
    try {
      glibc = process.report.getReport().header.glibcVersionRuntime || null
    } catch {}
  }
  return {
    platform: process.platform,
    arch: process.arch,
    darwinMajor: process.platform === 'darwin' ? Number(os.release().split('.')[0]) : null,
    glibc,
  }
}

const WORKER_DIR = path.join(__dirname, '..', 'worker')

/**
 * What an install of `lang` on `key` is made of, as one id: the markers of an install carry it, so a plugin update
 * that changes a pin (or a requirement file's bytes) shows the voices as not installed instead of running a mix.
 */
const ids = new Map()
function pinsId(lang, key) {
  const k = `${lang}:${key}`
  if (!ids.has(k)) ids.set(k, computePinsId(lang, key)) // the files are the plugin's own: read once per process
  return ids.get(k)
}

function computePinsId(lang, key) {
  const h = crypto.createHash('sha256')
  h.update(JSON.stringify({ uv: UV.targets[key], python: PYTHON, models: MODELS[lang] }))
  const req = lang === 'en' ? PACKAGES.en : PACKAGES.ru[key]
  if (req) h.update(fs.readFileSync(path.join(WORKER_DIR, req.file)))
  if (lang === 'ru') h.update(pinsId('en', key))
  return h.digest('hex').slice(0, 16)
}

module.exports = {
  UV,
  PYTHON,
  PACKAGES,
  MODELS,
  SIZES,
  LANGS,
  VOICES,
  DEFAULT_VOICE,
  NOT_SUPPORTED,
  WORKER_DIR,
  platformOf,
  hostFacts,
  pinsId,
}
