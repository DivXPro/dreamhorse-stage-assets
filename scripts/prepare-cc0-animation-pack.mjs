import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const [dreamloom, destination, version] = process.argv.slice(2)
if (!dreamloom || !destination || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version ?? '')) throw new Error('Expected DreamLoom directory, new output directory and version')
const project = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const sourceDir = join(project, 'sources/cc0-animation-library')
const output = resolve(destination)
const web = resolve(dreamloom, 'apps/web')
const rootRequire = createRequire(join(resolve(dreamloom), 'package.json'))
const webRequire = createRequire(join(web, 'package.json'))
const workbenchRequire = createRequire(webRequire.resolve('@dreamerbird/workbench'))
const { NodeIO } = workbenchRequire('@gltf-transform/core')
const { build } = createRequire(rootRequire.resolve('vite'))('esbuild')
const hash = (data) => createHash('sha256').update(data).digest('hex')
const categories = {
  locomotion: ['Locomotion', '移动'], daily: ['Daily Activities', '日常活动'],
  combat: ['Combat', '战斗'], magic: ['Magic', '魔法'], water: ['Swimming', '游泳'], zombie: ['Zombie', '僵尸'],
}
const manifest = JSON.parse(await readFile(join(sourceDir, 'manifest.json'), 'utf8'))
for (const item of manifest.sources) if (hash(await readFile(join(sourceDir, item.file))) !== item.sha256) throw new Error(`Source hash mismatch: ${item.file}`)
const selection = (await readFile(join(sourceDir, 'selection.tsv'), 'utf8')).trim().split('\n').map(line => {
  const [source, en, zh, category] = line.split('\t')
  if (!source || !en || !zh || !categories[category]) throw new Error(`Invalid selection: ${line}`)
  return { source, en, zh, category }
})
const scratch = await mkdtemp(join(tmpdir(), 'dreamhorse-cc0-'))
await mkdir(output)
try {
  execFileSync('unzip', ['-q', join(sourceDir, 'kinemiq-cc0-glb.zip'), '-d', join(scratch, 'kinemiq')])
  const io = new NodeIO()
  const doc = await io.read(join(sourceDir, 'quaternius-universal-animation-library.glb'))
  for (const accessor of doc.getRoot().listAccessors()) accessor.setSparse(false)
  const dense = await io.writeBinary(doc)
  const code = `
    import {decodeGlb,encodeGlb,gltfSkeleton,readGltfAnimation,writeGltfAnimation} from ${JSON.stringify(resolve(dreamloom, 'tools/skeleton-retarget/gltf/index.ts'))};
    import {createMapping,retargetAnimation} from ${JSON.stringify(resolve(dreamloom, 'tools/skeleton-retarget/src/index.ts'))};
    export {decodeGlb,encodeGlb,gltfSkeleton,readGltfAnimation,writeGltfAnimation,createMapping,retargetAnimation};`
  const bundle = await build({ stdin: { contents: code, resolveDir: project, sourcefile: 'retarget.ts', loader: 'ts' }, bundle: true, write: false, platform: 'node', format: 'cjs' })
  const bundlePath = join(scratch, 'retarget.cjs')
  await writeFile(bundlePath, bundle.outputFiles[0].contents)
  const { decodeGlb, encodeGlb, gltfSkeleton, readGltfAnimation, writeGltfAnimation, createMapping, retargetAnimation } = createRequire(bundlePath)(bundlePath)
  const original = decodeGlb(dense)
  const ual2Doc = await io.read(join(sourceDir, 'quaternius-universal-animation-library-2-standard.glb'))
  for (const accessor of ual2Doc.getRoot().listAccessors()) accessor.setSparse(false)
  const ual2 = decodeGlb(await io.writeBinary(ual2Doc))
  const target = decodeGlb(await readFile(join(dirname(dirname(webRequire.resolve('@dreamerbird/workbench'))), 'assets/models/Y Bot.glb')))
  const targetSkeleton = gltfSkeleton(target.json)
  const nodes = target.json.nodes.map(({ name, children, translation, rotation, scale, matrix }) => ({
    ...(name && { name }), ...(children && { children }), ...(translation && { translation }),
    ...(rotation && { rotation }), ...(scale && { scale }), ...(matrix && { matrix }),
  }))
  const groups = new Map(Object.keys(categories).map(category => [category, []]))
  for (const item of selection) {
    const external = item.source.startsWith('kinemiq:')
    const isUal2 = item.source.startsWith('ual2:')
    const name = external ? item.source.slice('kinemiq:'.length) : isUal2 ? item.source.slice('ual2:'.length) : item.source
    const source = external ? decodeGlb(await readFile(join(scratch, 'kinemiq/GLB', `${name}.glb`))) : isUal2 ? ual2 : original
    const index = external ? 0 : source.json.animations.findIndex(animation => animation.name === name)
    if (index < 0) throw new Error(`Missing source animation: ${item.source}`)
    const sourceSkeleton = gltfSkeleton(source.json)
    const mapping = createMapping(sourceSkeleton, targetSkeleton, 'ue5', 'mixamo')
    const errors = mapping.diagnostics.filter(item => item.severity === 'error')
    if (errors.length) throw new Error(`${item.source}: ${errors.map(item => item.message).join('; ')}`)
    const clip = readGltfAnimation(source.json, [source.binary], index)
    const motion = isUal2 ? { ...clip, tracks: clip.tracks.filter(track => track.path !== 'scale') } : clip
    const animation = retargetAnimation(sourceSkeleton, targetSkeleton, mapping.pairs,
      motion, { sampleRate: 30, alignRestDirections: true })
    if (!animation.duration || animation.tracks.length < 20) throw new Error(`Invalid animation: ${item.source}`)
    const clean = { json: { asset: { version: '2.0' }, buffers: [{ byteLength: 0 }], bufferViews: [], accessors: [],
      nodes, scenes: target.json.scenes, scene: target.json.scene }, binary: new Uint8Array() }
    const bytes = Buffer.from(encodeGlb(writeGltfAnimation(clean, animation)))
    const file = `animations/${hash(bytes)}.glb`
    const entry = { id: `entry-${hash(item.source).slice(0, 24)}`, kind: 'animation', name: item.en,
      nameI18n: { en: item.en, 'zh-CN': item.zh }, rig: 'rig-16a71e249f45355b', duration: animation.duration, file }
    groups.get(item.category).push({ entry, file, bytes })
  }
  const pack = { id: 'dreamhorse-animation', version, name: 'DreamHorse Animation',
    nameI18n: { en: 'DreamHorse Animation', 'zh-CN': 'DreamHorse 动画' }, kind: 'animation', categories: [] }
  for (const [category, values] of groups) {
    if (!values.length) continue
    const [en, zh] = categories[category]
    const payload = { schemaVersion: 1, entries: values.map(value => value.entry),
      files: Object.fromEntries(values.map(value => [value.file, value.bytes.toString('base64')])) }
    const bytes = gzipSync(JSON.stringify(payload), { level: 9 })
    const asset = `${category}.json.gz`
    await writeFile(join(output, asset), bytes)
    pack.categories.push({ id: category, name: en, nameI18n: { en, 'zh-CN': zh },
      asset, sha256: hash(bytes), size: bytes.length, count: values.length })
  }
  await writeFile(join(output, 'catalog.json'), `${JSON.stringify({ schemaVersion: 1, packs: [pack] }, null, 2)}\n`)
  console.log(JSON.stringify({ animations: selection.length, categories: pack.categories.length }))
} catch (error) {
  await rm(output, { recursive: true, force: true })
  throw error
} finally {
  await rm(scratch, { recursive: true, force: true })
}
