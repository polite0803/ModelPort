import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { collectIndexIssues } from '../../scripts/check-doc-index.mjs'

/**
 * The release wiring for a single product.
 *
 * After the three-mode change the console *is* the app: one installer per platform, one
 * `appId`, and one update mechanism (GitHub Release API + `.sha256`, no `latest.yml`).
 * Each assertion blocks one concrete accident:
 * - a second packaging config left behind would keep shipping a binary nobody maintains;
 * - a `publish` section would make electron-builder write update metadata that no updater
 *   reads (and reintroduce the two-`latest.yml` collision the old split existed to avoid);
 * - an artifact whose name is not scanned by the upload step is a release that silently
 *   ships without it, and the console refuses an update without a `.sha256`.
 */
const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const mainBuild = pkg.build
const release = readFileSync('.github/workflows/release.yml', 'utf8')

test('one product: one identity, one entry, no publish section', () => {
  assert.equal(mainBuild.appId, 'com.modelport.manager')
  assert.equal(mainBuild.productName, 'ModelPort')
  assert.equal(pkg.main, './out/main/index.js', 'the shipped entry is the role orchestrator')
  assert.equal(mainBuild.publish, undefined, 'no latest.yml: updates are release assets + sha256')
  assert.equal(pkg.scripts['build:shell'], undefined, 'the second product no longer has a build script')
  assert.ok(!existsSync('electron-builder.shell.yml'), 'the second product must not keep a packaging config')
})

test('release.yml packages one console per platform and publishes no updater metadata', () => {
  const commandLines = release
    .split('\n')
    .filter(line => !line.trim().startsWith('#'))
  assert.equal(
    commandLines.filter(line => line.includes('publish=always')).length,
    0,
    'publishing metadata is exactly what one product no longer needs',
  )
  for (const platform of ['macOS', 'Windows', 'Linux']) {
    assert.ok(release.includes(`name: Package the console (${platform})`), `missing the ${platform} package step`)
  }
  assert.equal(
    commandLines.filter(line => line.includes('electron-builder --')).length,
    3,
    'one packaging command per platform, and only the console',
  )
})

test('every shipped artifact is uploaded with a checksum', () => {
  const step = release.slice(release.indexOf('Upload installers with checksums'))
  assert.ok(step.includes('sha256sum'), 'the console refuses an artifact without one')
  assert.match(step, /gh release upload/)
  assert.match(step, /modelport-daemon-\*/, 'the daemon tarball is uploaded by its own step')
  for (const pattern of ['*.exe', '*.dmg', '*.AppImage', '*.deb', '*.tar.gz']) {
    assert.ok(step.includes(pattern), `the upload sweep must include ${pattern}`)
  }
  assert.equal(mainBuild.directories.output, 'dist', 'the sweep scans exactly the packaging output')
})

test('the daemon tarball carries the UI, the resources and a unit template', () => {
  const script = readFileSync('scripts/build-daemon.mjs', 'utf8')
  for (const part of ['renderer', 'systemd', 'bin', 'resources/channel-pack']) {
    assert.ok(script.includes(part), `build-daemon must stage ${part}`)
  }
  // Absolute paths handed to tar break under MSYS ("Cannot connect to D:"); the cwd does
  // the resolving instead. And the staged directory must be archived *as a directory*:
  // the install doc shows `modelport-daemon-<version>/`, so a flat `.` archive makes
  // every documented `mv` fail mid-deploy (that is how the first WSL deploy stalled).
  assert.match(
    script,
    /execFileSync\('tar', \['-czf', tarballName, stageName\], \{\n\s*cwd: stageRoot,/,
    'the tarball must untar to modelport-daemon-<version>/, the layout the install doc shows',
  )
})

test('the artifacts match the place the updater looks for them', () => {
  // electron-builder writes the installer name from this pattern, and `selectReleaseAssets`
  // rebuilds the same name from the console's own architecture. A rename on one side only is
  // an updater that "cannot find the release" on a release that is right there. The arch stays
  // a variable here on purpose: pinning `x64` would let an arm64 row ship while the updater
  // still looked only at x64.
  assert.equal(mainBuild.nsis.artifactName, '${productName}-${version}-${arch}-setup.${ext}')
  assert.equal(mainBuild.win.artifactName, '${productName}-${version}-${arch}-setup.${ext}')
  const plan = readFileSync('src/shell/updatePlan.ts', 'utf8')
  assert.ok(
    plan.includes('ModelPort-${release.version}-${consoleArch}-setup.exe'),
    'the updater must derive the installer name from the same template, arch as a variable',
  )
  const packagedWindowsArch = mainBuild.win.target.flatMap((target: { arch: string[] }) => target.arch)
  assert.deepEqual(
    [...new Set<string>(packagedWindowsArch)].sort(),
    ['arm64', 'x64'],
    'every architecture the updater can ask for must actually be packaged',
  )
})

test('the Docker image is built from the staged tree and verified like every other asset', () => {
  assert.ok(release.includes('name: Package and upload the Docker image'), 'the image needs its own upload step')
  assert.ok(release.includes('npm run build:docker'))
  const verify = release.slice(release.indexOf('Every asset the console consumes is published'))
  for (const arch of ['x64', 'arm64']) {
    assert.ok(
      verify.includes(`modelport-daemon-$ver-docker-${arch}.tar.gz`),
      `verify must require the docker ${arch} asset`,
    )
  }
  const dockerfile = readFileSync('docker/Dockerfile', 'utf8')
  assert.ok(dockerfile.includes('FROM node:24-slim'), 'the base image tracks .nvmrc')
  assert.ok(dockerfile.includes('VOLUME /data'), 'data persists outside the container layer')
  assert.equal(pkg.scripts['build:docker'], 'node scripts/build-docker.mjs')
  // `docker save` exits as soon as its stdout is drained, so the 'close' event fires while
  // `pipeline` is still resolving. A listener attached only after `await pipeline` misses it
  // and the top-level await never settles (Node exit 13) - that is how 1.8.13's first run
  // lost both ubuntu rows. The exit-code promise must be captured before the pipeline runs.
  const dockerScript = readFileSync('scripts/build-docker.mjs', 'utf8')
  const listenerAt = dockerScript.indexOf("save.on('close'")
  const pipelineAt = dockerScript.indexOf('await pipeline(save.stdout')
  assert.ok(
    listenerAt >= 0 && pipelineAt >= 0 && listenerAt < pipelineAt,
    'the close listener must be registered before the pipeline drains stdout',
  )
})

test('the repo doc index points at Obsidian and covers every markdown still in the tree', () => {
  // Design/plan/audit/feature docs moved into the Obsidian knowledge base; the repo's docs/
  // now holds only receipts, snapshots and screenshots plus this short index. What must stay
  // true after the move: both entry points name the knowledge base, no dead repo link is left
  // behind, no migrated section is recreated, and no residual doc becomes an orphan.
  const agents = readFileSync('AGENTS.md', 'utf8')
  assert.match(agents, /\[\[02 项目\/Codex工作区\/ModelPort-cb344be0\/01 Docs\]\]/,
    'AGENTS.md must declare the knowledge base doc index as the single entry')
  assert.match(agents, /\[\[02 项目\/Codex工作区\/ModelPort-cb344be0\/docs\/AGENTS-full\]\]/,
    'AGENTS.md must declare the full reference note')
  const index = readFileSync('docs/README.md', 'utf8')
  assert.match(index, /\[\[02 项目\/Codex工作区\/ModelPort-cb344be0\/01 Docs\]\]/,
    'the residual index must point at the knowledge base, not pretend the old tree is complete')
  for (const migrated of ['design', 'plan', 'audit', 'features']) {
    const dir = `docs/${migrated}`
    if (existsSync(dir)) {
      assert.deepEqual(readdirSync(dir), [],
        `${migrated}/ must stay in Obsidian; a second copy in the repo would drift`)
    }
  }
  assert.deepEqual(
    collectIndexIssues(process.cwd()),
    [],
    'docs/README.md claims no orphan files or dead links; let check-doc-index verify the tree',
  )
})
