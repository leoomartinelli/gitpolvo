'use strict';

const { execFileSync } = require('node:child_process');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { packAsar, buildStage, defaultVersion } = require('../build/freebsd-build');

test('packAsar empacota arquivos com cabeçalho Pickle válido e separa unpacked', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gitpolvo-asar-test-'));
  try {
    const srcDir = path.join(tmp, 'in');
    fs.mkdirSync(path.join(srcDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'package.json'), '{"name":"t","version":"1.0.0"}');
    fs.writeFileSync(path.join(srcDir, 'src', 'main.js'), 'console.log("ok");\n');
    fs.writeFileSync(path.join(srcDir, 'src', 'askpass.js'), 'console.log("ask");\n');

    const outAsar = path.join(tmp, 'out', 'app.asar');
    const outUnpacked = path.join(tmp, 'out', 'app.asar.unpacked');
    const header = packAsar({
      rootDir: srcDir,
      entries: ['package.json', 'src'],
      unpackSet: new Set(['src/askpass.js']),
      outAsar,
      outUnpackedDir: outUnpacked,
    });

    assert.equal(header.files.src.files['askpass.js'].unpacked, true);
    assert.equal(header.files.src.files['askpass.js'].offset, undefined);
    assert.equal(typeof header.files.src.files['main.js'].offset, 'string');
    assert.equal(fs.existsSync(path.join(outUnpacked, 'src', 'askpass.js')), true);

    const raw = fs.readFileSync(outAsar);
    assert.equal(raw.readUInt32LE(0), 4);
    const jsonLen = raw.readUInt32LE(12);
    const parsed = JSON.parse(raw.subarray(16, 16 + jsonLen).toString('utf8'));
    assert.deepEqual(parsed, header);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('defaultVersion usa a tag de release mais nova que o package.json', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gitpolvo-version-test-'));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd: tmp, stdio: 'ignore' });
  try {
    assert.equal(defaultVersion('1.1.0', tmp), '1.1.0');
    git('init');
    git('commit', '--allow-empty', '-m', 'x');
    assert.equal(defaultVersion('1.1.0', tmp), '1.1.0');
    git('tag', 'v1.1.38');
    assert.equal(defaultVersion('1.1.0', tmp), '1.1.38');
    assert.equal(defaultVersion('1.2.0', tmp), '1.2.0');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildStage gera layout compatível com STAGEDIR de FreeBSD Ports', () => {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'gitpolvo-stage-test-'));
  try {
    const res = buildStage({
      destdir: stage,
      prefix: '/usr/local',
      electronCmd: '/usr/local/bin/electron45',
      isPort: true,
    });
    assert.equal(fs.existsSync(res.binFile), true);
    assert.equal(fs.existsSync(res.asarFile), true);
    assert.equal(fs.existsSync(path.join(path.dirname(res.asarFile), 'app.asar.unpacked', 'src', 'askpass.js')), true);
    assert.equal(fs.existsSync(res.desktopFile), true);
    assert.equal(fs.existsSync(res.pngFile), true);

    const binContent = fs.readFileSync(res.binFile, 'utf8');
    assert.match(binContent, /POLVO_NO_AUTO_UPDATE/);
    assert.match(binContent, /\/usr\/local\/share\/gitpolvo\/app\.asar/);

    const desktopContent = fs.readFileSync(res.desktopFile, 'utf8');
    assert.match(desktopContent, /^Exec=gitpolvo %U$/m);
    assert.match(desktopContent, /^Icon=gitpolvo$/m);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
});
