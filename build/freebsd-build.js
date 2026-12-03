'use strict';

process.noAsar = true;

// Empacotador nativo para FreeBSD/GhostBSD (zero dependências externas).
// Gera app.asar + app.asar.unpacked, wrapper executável, .desktop, ícones e
// também pacote binário .pkg instalável via `pkg add`, servindo tanto para
// instalação local quanto para STAGEDIR do FreeBSD Ports.

const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const ASAR_BLOCK_SIZE = 4 * 1024 * 1024;

function fileIntegrity(buf) {
  const hash = crypto.createHash('sha256').update(buf).digest('hex');
  const blocks = [];
  if (buf.length === 0) {
    blocks.push(crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex'));
  } else {
    for (let off = 0; off < buf.length; off += ASAR_BLOCK_SIZE) {
      blocks.push(crypto.createHash('sha256').update(buf.subarray(off, off + ASAR_BLOCK_SIZE)).digest('hex'));
    }
  }
  return { algorithm: 'SHA256', hash, blockSize: ASAR_BLOCK_SIZE, blocks };
}

function packAsar({ rootDir, entries, unpackSet, outAsar, outUnpackedDir, overrides = {} }) {
  const payloads = [];
  let offset = 0;

  function ensureNode(tree, relParts) {
    let cur = tree;
    for (const part of relParts) {
      if (!cur.files[part]) cur.files[part] = { files: {} };
      cur = cur.files[part];
    }
    return cur;
  }

  function addPath(tree, relPosix) {
    const full = path.join(rootDir, ...relPosix.split('/'));
    const st = fs.statSync(full);
    if (st.isDirectory()) {
      ensureNode(tree, relPosix.split('/'));
      const children = fs.readdirSync(full).sort();
      for (const name of children) {
        if (name === '.DS_Store') continue;
        addPath(tree, `${relPosix}/${name}`);
      }
      return;
    }
    const parts = relPosix.split('/');
    const fileName = parts.pop();
    const dirNode = ensureNode(tree, parts);
    const buf = Object.prototype.hasOwnProperty.call(overrides, relPosix)
      ? Buffer.isBuffer(overrides[relPosix])
        ? overrides[relPosix]
        : Buffer.from(String(overrides[relPosix]), 'utf8')
      : fs.readFileSync(full);
    const meta = {
      size: buf.length,
      integrity: fileIntegrity(buf),
    };
    if ((st.mode & 0o111) !== 0) meta.executable = true;

    if (unpackSet.has(relPosix)) {
      meta.unpacked = true;
      const dest = path.join(outUnpackedDir, ...relPosix.split('/'));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, buf, { mode: st.mode & 0o777 });
    } else {
      meta.offset = String(offset);
      offset += buf.length;
      payloads.push(buf);
    }
    dirNode.files[fileName] = meta;
  }

  const headerTree = { files: {} };
  for (const entry of entries) addPath(headerTree, entry);

  const jsonBuf = Buffer.from(JSON.stringify(headerTree), 'utf8');
  const alignedLen = Math.ceil(jsonBuf.length / 4) * 4;
  const headerBuf = Buffer.alloc(16 + alignedLen);
  headerBuf.writeUInt32LE(4, 0);
  headerBuf.writeUInt32LE(8 + alignedLen, 4);
  headerBuf.writeUInt32LE(4 + alignedLen, 8);
  headerBuf.writeUInt32LE(jsonBuf.length, 12);
  jsonBuf.copy(headerBuf, 16);

  fs.mkdirSync(path.dirname(outAsar), { recursive: true });
  fs.writeFileSync(outAsar, Buffer.concat([headerBuf, ...payloads]));
  return headerTree;
}

function launcherScript({ datadir, electronCmd, isPort }) {
  const autoUpdateLine = isPort ? 'export POLVO_NO_AUTO_UPDATE="${POLVO_NO_AUTO_UPDATE:-1}"' : '';
  const resolveElectron = electronCmd
    ? `ELECTRON_BIN="\${POLVO_ELECTRON_BIN:-${electronCmd}}"`
    : [
        'ELECTRON_BIN="${POLVO_ELECTRON_BIN:-}"',
        'if [ -z "$ELECTRON_BIN" ]; then',
        '  for candidate in electron45 electron44 electron43 electron42 electron41 electron; do',
        '    if command -v "$candidate" >/dev/null 2>&1; then',
        '      ELECTRON_BIN="$(command -v "$candidate")"',
        '      break',
        '    fi',
        '  done',
        'fi',
        'if [ -z "$ELECTRON_BIN" ]; then',
        '  echo "GitPolvo: nenhum binário do Electron encontrado (instale ex.: sudo pkg install electron45)" >&2',
        '  exit 1',
        'fi',
      ].join('\n');

  return [
    '#!/bin/sh',
    'set -eu',
    resolveElectron,
    'export ELECTRON_FORCE_IS_PACKAGED=true',
    autoUpdateLine,
    `exec "$ELECTRON_BIN" "${datadir}/app.asar" "$@"`,
    '',
  ]
    .filter((line, idx, arr) => !(line === '' && idx < arr.length - 1))
    .join('\n');
}

function desktopEntry({ execPath, iconValue }) {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Version=1.0',
    'Name=GitPolvo',
    'GenericName=Cliente Git',
    'Comment=Cliente Git visual, open source e multiplataforma',
    `Exec=${execPath} %U`,
    `Icon=${iconValue}`,
    'Terminal=false',
    'Categories=Development;RevisionControl;',
    'Keywords=git;versionamento;branch;commit;',
    'StartupWMClass=GitPolvo',
    '',
  ].join('\n');
}

// O package.json fica parado em x.y.0 e o número real só é aplicado no CI. Num
// clone, usa a última tag de release para o pacote não nascer desatualizado.
function defaultVersion(pkgVersion, rootDir = ROOT) {
  // sem .git próprio (tarball do Ports), o git acharia as tags de outro repositório
  if (!fs.existsSync(path.join(rootDir, '.git'))) return pkgVersion;
  const r = spawnSync('git', ['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*'], { cwd: rootDir, encoding: 'utf8' });
  const m = r.status === 0 && /^v(\d+)\.(\d+)\.(\d+)$/.exec(r.stdout.trim());
  if (!m) return pkgVersion;
  const tag = m.slice(1).map(Number);
  const cur = pkgVersion.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (tag[i] !== cur[i]) return tag[i] > cur[i] ? tag.join('.') : pkgVersion;
  }
  return pkgVersion;
}

function buildStage({ destdir = '', prefix, bindir, datadir, electronCmd = '', isPort = false, versionOverride = '' }) {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const effectiveVersion = versionOverride || defaultVersion(pkg.version);
  const overrides = {};
  if (effectiveVersion !== pkg.version) {
    overrides['package.json'] = JSON.stringify({ ...pkg, version: effectiveVersion }, null, 2) + '\n';
  }

  const resolvedBinDir = bindir || path.join(prefix, 'bin');
  const resolvedDataDir = datadir || path.join(prefix, 'share', 'gitpolvo');
  const appsDir = path.join(prefix, 'share', 'applications');
  const iconPngDir = path.join(prefix, 'share', 'icons', 'hicolor', '512x512', 'apps');
  const iconSvgDir = path.join(prefix, 'share', 'icons', 'hicolor', 'scalable', 'apps');

  const stagePath = (p) => (destdir ? path.join(destdir, p.replace(/^\/+/, '')) : p);

  const stageDataDir = stagePath(resolvedDataDir);
  const stageBinFile = stagePath(path.join(resolvedBinDir, 'gitpolvo'));
  const stageDesktopFile = stagePath(path.join(appsDir, 'gitpolvo.desktop'));
  const stagePngFile = stagePath(path.join(iconPngDir, 'gitpolvo.png'));
  const stageSvgFile = stagePath(path.join(iconSvgDir, 'gitpolvo.svg'));

  fs.rmSync(stageDataDir, { recursive: true, force: true });
  packAsar({
    rootDir: ROOT,
    entries: ['package.json', 'src', 'assets'],
    unpackSet: new Set(pkg.build?.asarUnpack || ['src/askpass.js']),
    outAsar: path.join(stageDataDir, 'app.asar'),
    outUnpackedDir: path.join(stageDataDir, 'app.asar.unpacked'),
    overrides,
  });

  fs.mkdirSync(path.dirname(stageBinFile), { recursive: true });
  fs.writeFileSync(
    stageBinFile,
    launcherScript({ datadir: resolvedDataDir, electronCmd, isPort }),
    { mode: 0o755 }
  );

  fs.mkdirSync(path.dirname(stagePngFile), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'assets', 'icon.png'), stagePngFile);

  fs.mkdirSync(path.dirname(stageSvgFile), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'assets', 'icon.svg'), stageSvgFile);

  fs.mkdirSync(path.dirname(stageDesktopFile), { recursive: true });
  const execForDesktop = isPort ? 'gitpolvo' : path.join(resolvedBinDir, 'gitpolvo');
  const iconForDesktop = isPort ? 'gitpolvo' : stagePngFile;
  fs.writeFileSync(stageDesktopFile, desktopEntry({ execPath: execForDesktop, iconValue: iconForDesktop }), { mode: 0o644 });

  return {
    version: effectiveVersion,
    asarFile: path.join(stageDataDir, 'app.asar'),
    binFile: stageBinFile,
    desktopFile: stageDesktopFile,
    pngFile: stagePngFile,
    svgFile: stageSvgFile,
  };
}

function queryPkgDep(pkgName, fallbackOrigin, fallbackVersion) {
  // instalado na máquina; senão (ex.: CI, sem Electron), o catálogo do repositório
  for (const cmd of ['query', 'rquery']) {
    const r = spawnSync('/usr/sbin/pkg', [cmd, '%o %v', pkgName], { encoding: 'utf8' });
    if (r.status !== 0 || !r.stdout.trim()) continue;
    const [origin, version] = r.stdout.trim().split(/\s+/);
    if (origin && version) return { origin, version };
  }
  return { origin: fallbackOrigin, version: fallbackVersion };
}

function queryFreebsdMajor() {
  const r = spawnSync('/bin/freebsd-version', ['-u'], { encoding: 'utf8' });
  const m = r.status === 0 && /^(\d+)\./.exec(r.stdout.trim());
  return m ? m[1] : '15';
}

function detectSystemElectron() {
  for (const name of ['electron45', 'electron44', 'electron43', 'electron42', 'electron41', 'electron']) {
    const p = `/usr/local/bin/${name}`;
    if (fs.existsSync(p)) return p;
  }
  return '/usr/local/bin/electron45';
}

function buildFreebsdPkg({ versionOverride = '', electronCmd = '', maintainer = '', outDir = path.join(ROOT, 'dist') }) {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const resolvedElectron = electronCmd || detectSystemElectron();
  const electronPkg = path.basename(resolvedElectron);
  const resolvedMaintainer = maintainer || process.env.MAINTAINER || pkg.author || 'ports@FreeBSD.org';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gitpolvo-pkg-'));
  try {
    const stageDir = path.join(tmp, 'stage');
    const prefix = '/usr/local';
    const res = buildStage({
      destdir: stageDir,
      prefix,
      electronCmd: resolvedElectron,
      isPort: true,
      versionOverride,
    });

    const licRel = `share/licenses/gitpolvo-${res.version}`;
    const stageLicDir = path.join(stageDir, prefix.slice(1), licRel);
    fs.mkdirSync(stageLicDir, { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(stageLicDir, 'LICENSE'));
    fs.writeFileSync(path.join(stageLicDir, 'MIT'), 'The MIT License (MIT)\n');

    const major = queryFreebsdMajor();
    const deps = {
      [electronPkg]: queryPkgDep(electronPkg, `devel/${electronPkg}`, '45.0.0'),
      git: queryPkgDep('git', 'devel/git', '2.40.0'),
      'desktop-file-utils': queryPkgDep('desktop-file-utils', 'devel/desktop-file-utils', '0.26'),
      'hicolor-icon-theme': queryPkgDep('hicolor-icon-theme', 'misc/hicolor-icon-theme', '0.17'),
    };

    const manifest = {
      name: 'gitpolvo',
      origin: 'devel/gitpolvo',
      version: res.version,
      comment: 'Visual, local-first, open-source Git client',
      maintainer: resolvedMaintainer,
      www: 'https://github.com/leoomartinelli/gitpolvo',
      abi: `FreeBSD:${major}:*`,
      arch: `freebsd:${major}:*`,
      prefix,
      licenselogic: 'single',
      licenses: ['MIT'],
      categories: ['devel'],
      desc: [
        'GitPolvo is a visual, open-source, cross-platform Git client.',
        'It runs completely locally with no account or telemetry required,',
        'using the system git installation.',
      ].join('\n'),
      deps,
    };

    const manifestPath = path.join(tmp, '+MANIFEST');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

    const plistLines = [
      '@owner root',
      '@group wheel',
      '@(root,wheel,0755) bin/gitpolvo',
      'share/applications/gitpolvo.desktop',
      'share/gitpolvo/app.asar',
      'share/gitpolvo/app.asar.unpacked/src/askpass.js',
      'share/icons/hicolor/512x512/apps/gitpolvo.png',
      'share/icons/hicolor/scalable/apps/gitpolvo.svg',
      `${licRel}/LICENSE`,
      `${licRel}/MIT`,
      '',
    ];
    const plistPath = path.join(tmp, 'pkg-plist');
    fs.writeFileSync(plistPath, plistLines.join('\n'));

    fs.mkdirSync(outDir, { recursive: true });
    const create = spawnSync(
      '/usr/sbin/pkg',
      ['create', '-v', '-r', stageDir, '-M', manifestPath, '-p', plistPath, '-o', outDir],
      { encoding: 'utf8' }
    );
    if (create.status !== 0) {
      throw new Error(`pkg create falhou (${create.status}):\n${create.stderr || create.stdout}`);
    }
    const pkgFile = path.join(outDir, `gitpolvo-${res.version}.pkg`);
    return { pkgFile, version: res.version };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const opts = {
    mode: 'dist',
    destdir: '',
    prefix: '',
    electron: '',
    version: '',
    maintainer: '',
    port: false,
  };
  for (const arg of argv) {
    if (arg === '--install-user') opts.mode = 'install-user';
    else if (arg === '--uninstall-user') opts.mode = 'uninstall-user';
    else if (arg === '--pkg') opts.mode = 'pkg';
    else if (arg === '--port') opts.port = true;
    else if (arg.startsWith('--destdir=')) opts.destdir = arg.slice('--destdir='.length);
    else if (arg.startsWith('--prefix=')) opts.prefix = arg.slice('--prefix='.length);
    else if (arg.startsWith('--electron=')) opts.electron = arg.slice('--electron='.length);
    else if (arg.startsWith('--version=')) opts.version = arg.slice('--version='.length);
    else if (arg.startsWith('--maintainer=')) opts.maintainer = arg.slice('--maintainer='.length);
  }
  return opts;
}

function uninstallUser() {
  const home = os.homedir();
  const targets = [
    path.join(home, 'bin', 'gitpolvo'),
    path.join(home, '.local', 'share', 'gitpolvo'),
    path.join(home, '.local', 'share', 'applications', 'gitpolvo.desktop'),
    path.join(home, '.local', 'share', 'icons', 'hicolor', '512x512', 'apps', 'gitpolvo.png'),
    path.join(home, '.local', 'share', 'icons', 'hicolor', 'scalable', 'apps', 'gitpolvo.svg'),
  ];
  for (const t of targets) fs.rmSync(t, { recursive: true, force: true });
  console.log('Instalação local do usuário removida com sucesso.');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.mode === 'uninstall-user') {
    uninstallUser();
    return;
  }
  if (opts.mode === 'pkg') {
    const res = buildFreebsdPkg({
      versionOverride: opts.version,
      electronCmd: opts.electron,
      maintainer: opts.maintainer,
    });
    console.log(`Pacote FreeBSD gerado com sucesso:`);
    console.log(`  Arquivo : ${res.pkgFile}`);
    console.log(`  Instalar: sudo pkg add ${res.pkgFile}`);
    return;
  }
  if (opts.mode === 'install-user') {
    const home = os.homedir();
    const res = buildStage({
      prefix: path.join(home, '.local'),
      bindir: path.join(home, 'bin'),
      datadir: path.join(home, '.local', 'share', 'gitpolvo'),
      electronCmd: opts.electron,
      isPort: false,
      versionOverride: opts.version,
    });
    console.log(`GitPolvo ${res.version} instalado para o usuário:`);
    console.log(`  Executável : ${res.binFile}`);
    console.log(`  Pacote ASAR: ${res.asarFile}`);
    console.log(`  Menu MATE  : ${res.desktopFile}`);
    return;
  }

  const prefix = opts.prefix || path.join(ROOT, 'dist', 'freebsd');
  if (!opts.destdir && prefix === path.join(ROOT, 'dist', 'freebsd')) {
    fs.rmSync(prefix, { recursive: true, force: true });
  }
  const res = buildStage({
    destdir: opts.destdir,
    prefix,
    electronCmd: opts.electron,
    isPort: opts.port,
    versionOverride: opts.version,
  });
  console.log(`Build FreeBSD do GitPolvo ${res.version} concluído:`);
  console.log(`  Executável : ${res.binFile}`);
  console.log(`  Pacote ASAR: ${res.asarFile}`);
  console.log(`  Atalho     : ${res.desktopFile}`);
}

if (require.main === module) main();

module.exports = { fileIntegrity, packAsar, launcherScript, desktopEntry, defaultVersion, buildStage, buildFreebsdPkg };
