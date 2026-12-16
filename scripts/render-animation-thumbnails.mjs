import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'

const [dreamloom, packDirectory, limitText] = process.argv.slice(2)
if (!dreamloom || !packDirectory) throw new Error('Expected DreamLoom directory and pack directory')
const web = resolve(dreamloom, 'apps/web')
const requireWeb = createRequire(join(web, 'package.json'))
const requireRoot = createRequire(join(resolve(dreamloom), 'package.json'))
const { build } = createRequire(requireRoot.resolve('vite'))('esbuild')
const { chromium } = requireRoot('@playwright/test')
const workbench = dirname(requireWeb.resolve('@dreamerbird/workbench'))
const requireWorkbench = createRequire(requireWeb.resolve('@dreamerbird/workbench'))
const pack = resolve(packDirectory)
const catalogFile = join(pack, 'catalog.json')
const catalog = JSON.parse(await readFile(catalogFile, 'utf8'))
const animationPack = catalog.packs.find((item) => item.kind === 'animation')
if (!animationPack) throw new Error('Animation pack not found')
const output = join(pack, 'thumbnails')
await mkdir(output, { recursive: true })
const renderer = `
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { animationClipForModel } from ${JSON.stringify(join(workbench, 'scene/assetLibrary/animationClipForModel.js'))};
const loader = new GLTFLoader();
const decode = (s) => Uint8Array.from(atob(s), c => c.charCodeAt(0)).buffer;
let scene, model, camera, renderer, center, distance;
window.initialize = async (data) => {
  model = (await loader.parseAsync(decode(data), '')).scene;
  scene = new THREE.Scene();
  scene.add(new THREE.AmbientLight(0xffffff, 1.4));
  const light = new THREE.DirectionalLight(0xffffff, 1.6);
  light.position.set(3, 5, 4); scene.add(light); scene.add(model);
  const box = new THREE.Box3().setFromObject(model);
  const sphere = box.getBoundingSphere(new THREE.Sphere()); center = sphere.center;
  distance = sphere.radius / Math.tan(20 * Math.PI / 180) * 1.05;
  camera = new THREE.PerspectiveCamera(40, 1, distance / 100, distance * 20);
  camera.position.copy(center).add(new THREE.Vector3(0.25, 0.15, 1).normalize().multiplyScalar(distance));
  camera.lookAt(center);
  renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.setSize(768, 768); renderer.setPixelRatio(1);
};
window.frames = async (data, count) => {
  model.traverse(o => { if (o.isSkinnedMesh) o.skeleton.pose(); });
  const gltf = await loader.parseAsync(decode(data), '');
  const clip = animationClipForModel(gltf, model);
  if (!clip || !Number.isFinite(clip.duration) || clip.duration <= 0) throw new Error('Animation clip has no duration');
  const mixer = new THREE.AnimationMixer(model); mixer.clipAction(clip).play();
  const bounds = [];
  let radius = 0;
  for (let i = 0; i < count; i++) {
    mixer.setTime(clip.duration * i / count);
    model.updateMatrixWorld(true);
    const sphere = new THREE.Box3().setFromObject(model, true).getBoundingSphere(new THREE.Sphere());
    bounds.push(sphere.center.clone());
    radius = Math.max(radius, sphere.radius);
  }
  const frameDistance = Math.max(radius, 0.01) / Math.tan(20 * Math.PI / 180) * 1.14;
  camera.near = frameDistance / 100; camera.far = frameDistance * 20; camera.updateProjectionMatrix();
  const direction = new THREE.Vector3(0.25, 0.15, 1).normalize();
  const result = [];
  for (let i = 0; i < count; i++) {
    mixer.setTime(clip.duration * i / count);
    model.updateMatrixWorld(true);
    camera.position.copy(bounds[i]).addScaledVector(direction, frameDistance);
    camera.lookAt(bounds[i]); renderer.render(scene, camera);
    result.push(renderer.domElement.toDataURL('image/png').split(',')[1]);
  }
  mixer.stopAllAction(); mixer.uncacheRoot(model);
  gltf.scene.traverse(o => { if (o.geometry) o.geometry.dispose(); if (o.material) { for (const m of Array.isArray(o.material) ? o.material : [o.material]) m.dispose(); } });
  return result;
};`
const bundled = await build({ stdin: { contents: renderer, resolveDir: web, sourcefile: 'renderer.js' }, bundle: true, write: false, format: 'iife', platform: 'browser' })
const browser = await chromium.launch({ headless: true, executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] })
const scratch = await mkdtemp(join(tmpdir(), 'dreamloom-motion-'))
try {
  const page = await browser.newPage()
  await page.addScriptTag({ content: bundled.outputFiles[0].text })
  const { NodeIO } = requireWorkbench('@gltf-transform/core')
  const { ALL_EXTENSIONS } = requireWorkbench('@gltf-transform/extensions')
  const draco = requireWorkbench('draco3dgltf')
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'draco3d.decoder': await draco.createDecoderModule({}) })
  const model = await io.read(join(dirname(workbench), 'assets/models/Y Bot.glb'))
  for (const extension of model.getRoot().listExtensionsUsed()) if (extension.extensionName === 'KHR_draco_mesh_compression') extension.dispose()
  const modelBytes = Buffer.from(await io.writeBinary(model))
  await page.evaluate((data) => window.initialize(data), modelBytes.toString('base64'))
  const entries = new Map()
  for (const category of animationPack.categories) {
    const payload = JSON.parse(gunzipSync(await readFile(join(pack, category.asset))).toString())
    for (const entry of payload.entries) if (!entries.has(entry.id)) entries.set(entry.id, { entry, data: payload.files[entry.file] })
  }
  const limit = limitText ? Number(limitText) : entries.size
  const shard = process.env.DREAMLOOM_THUMBNAIL_SHARD?.split('/').map(Number)
  if (shard && (shard.length !== 2 || shard.some((value) => !Number.isInteger(value)) || shard[0] < 0 || shard[0] >= shard[1])) throw new Error('Invalid thumbnail shard')
  let done = 0
  let index = 0
  for (const [id, { entry, data }] of entries) {
    if (shard && index++ % shard[1] !== shard[0]) continue
    if (done >= limit) break
    const target = join(output, `${id}.webp`)
    try { await readFile(target); done++; continue } catch (error) { if (error.code !== 'ENOENT') throw error }
    const count = Math.max(12, Math.min(48, Math.ceil(entry.duration * 10)))
    const duration = Math.max(100, Math.min(600, Math.round(entry.duration * 1000 / count)))
    const frames = await page.evaluate(({ data, count }) => window.frames(data, count), { data, count })
    const paths = []
    for (let i = 0; i < frames.length; i++) {
      const path = join(scratch, `${i}.png`)
      await writeFile(path, Buffer.from(frames[i], 'base64'))
      paths.push('-d', String(duration), path)
    }
    const temporaryImage = join(scratch, 'thumbnail.webp')
    execFileSync('img2webp', ['-loop', '0', '-q', '80', '-m', '4', ...paths, '-o', temporaryImage], { stdio: 'ignore' })
    await rename(temporaryImage, target)
    done++
    if (done % 10 === 0 || done === limit) console.log(`${done}/${Math.min(limit, entries.size)}`)
  }
  if (shard || limit < entries.size) process.exitCode = 0
  else {
    for (const category of animationPack.categories) {
      const file = join(pack, category.asset)
      const payload = JSON.parse(gunzipSync(await readFile(file)).toString())
      for (const entry of payload.entries) if (entry.thumbnail) delete payload.files[entry.thumbnail]
      for (const entry of payload.entries) {
        const image = await readFile(join(output, `${entry.id}.webp`))
        const key = `thumbnails/${createHash('sha256').update(image).digest('hex')}.webp`
        entry.thumbnail = key
        payload.files[key] = image.toString('base64')
      }
      const data = gzipSync(JSON.stringify(payload), { level: 9 })
      category.sha256 = createHash('sha256').update(data).digest('hex')
      category.size = data.length
      await writeFile(file, data)
    }
    await writeFile(catalogFile, `${JSON.stringify(catalog, null, 2)}\n`)
  }
} finally {
  await browser.close()
  await rm(scratch, { recursive: true, force: true })
}
