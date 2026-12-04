'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, Menu, net: electronNet, safeStorage } = require('electron');
const { spawn, spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const net = require('net');
const os = require('os');
const crypto = require('crypto');

const {
  credKey,
  isSshCredentialPrompt,
  shouldPersist,
  packCredentials,
  unpackCredentials,
  applyPersistUpdate,
} = require('./credentials');
const { linuxUpdateScript } = require('./linux-update');

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const IS_BSD = process.platform === 'freebsd' || process.platform === 'openbsd' || process.platform === 'netbsd';

// Apps abertos pelo menu/Finder podem receber um PATH mínimo; inclui os locais
// usuais do git/gh instalados via Homebrew (macOS) ou pkg/ports (BSD).
if (IS_MAC || IS_BSD) {
  const extra = IS_MAC ? ['/opt/homebrew/bin', '/usr/local/bin'] : ['/usr/local/bin'];
  process.env.PATH = [...extra, ...(process.env.PATH || '').split(':')].filter((v, i, a) => v && a.indexOf(v) === i).join(':');
}

if (IS_BSD && typeof app.setDesktopName === 'function') {
  app.setDesktopName('gitpolvo.desktop');
}

// AppImage roda de um ponto de montagem "nosuid", então o helper setuid do
// sandbox não funciona; em sistemas que bloqueiam user namespaces (Ubuntu
// 23.10+) o Chromium abortaria. Nesse caso específico, desliga o sandbox.
if (process.platform === 'linux' && process.env.APPIMAGE) {
  try {
    if (fs.readFileSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').trim() === '1') app.commandLine.appendSwitch('no-sandbox');
  } catch {}
}

const SETTINGS_FILE = () => path.join(app.getPath('userData'), 'settings.json');
const DEFAULT_SETTINGS = { recent: [], openTabs: [], theme: 'dark', zoom: 0, avatars: true };

let win = null;
const watchers = new Map();

function loadSettings() {
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(fs.readFileSync(SETTINGS_FILE(), 'utf8')) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings(patch) {
  const next = { ...loadSettings(), ...patch };
  fs.mkdirSync(path.dirname(SETTINGS_FILE()), { recursive: true });
  fs.writeFileSync(SETTINGS_FILE(), JSON.stringify(next, null, 2));
  return next;
}

function addRecent(repoPath) {
  const recent = loadSettings().recent.filter((p) => p !== repoPath);
  recent.unshift(repoPath);
  saveSettings({ recent: recent.slice(0, 20) });
}

// Credenciais: git/ssh chamam askpass.sh, que roda askpass.js com o Node do
// Electron; ele conversa com este servidor, que pergunta à janela.
// Por padrão a senha fica só na memória e é apagada ao fechar. Se o usuário
// marcar "Lembrar senha SSH neste computador", ela é cifrada com o cofre do
// sistema (safeStorage: Keychain, DPAPI ou libsecret) e volta na próxima abertura.
const askpass = {
  sock: null,
  script: null,
  pending: new Map(),
  seq: 0,
  cache: new Map(),
  persisted: new Set(),
  sessionOnly: new Set(),
  added: new Set(),
  addedSession: new Set(),
  agentPid: null,
  wiped: false,
};

function credsFile() {
  return path.join(app.getPath('userData'), 'ssh-credentials.json');
}

function encryptionAvailable() {
  try {
    return safeStorage.isEncryptionAvailable();
  } catch {
    return false;
  }
}

// null = cofre indisponível (não mexer no arquivo). {} = nada gravado.
function readPersistedMap() {
  if (!encryptionAvailable()) return null;
  const file = credsFile();
  if (!fs.existsSync(file)) return {};
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  return unpackCredentials(raw, (blob) => safeStorage.decryptString(Buffer.from(blob, 'base64')));
}

function writePersistedMap(map) {
  const file = credsFile();
  if (!encryptionAvailable()) return false;
  const packed = packCredentials(map, (json) => safeStorage.encryptString(json).toString('base64'));
  if (!packed) {
    try {
      fs.unlinkSync(file);
    } catch {}
    return true;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(packed) + '\n', { mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {}
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {}
  return true;
}

function updatePersistedKey(key, value) {
  let map;
  try {
    map = readPersistedMap();
  } catch {
    return false;
  }
  if (map == null) return false;
  if ((value == null || value === '') && !Object.prototype.hasOwnProperty.call(map, key)) return true;
  try {
    return writePersistedMap(applyPersistUpdate(map, key, value));
  } catch {
    return false;
  }
}

function loadPersistedCredentials() {
  let map;
  try {
    map = readPersistedMap();
  } catch {
    return;
  }
  if (!map) return;
  for (const [k, v] of Object.entries(map)) {
    if (k === GITHUB_TOKEN_KEY) continue; // token da API, não é senha de git/ssh
    askpass.cache.set(k, v);
    askpass.persisted.add(k);
    if (k.startsWith('ssh-key:')) trySshAddKey(k);
  }
}

function credGet(prompt) {
  const key = credKey(prompt);
  return key && askpass.cache.has(key) ? askpass.cache.get(key) : null;
}

function credRemember(prompt, value, remember) {
  const key = credKey(prompt);
  if (!key || value == null || String(value) === '') return;
  const secret = String(value);
  askpass.cache.set(key, secret);
  // Sem cofre não dá para gravar nem para apagar o que já estava cifrado.
  if (!encryptionAvailable()) {
    if (!askpass.persisted.has(key)) askpass.sessionOnly.add(key);
    return;
  }
  if (shouldPersist(prompt, remember, true)) {
    if (updatePersistedKey(key, secret)) {
      askpass.persisted.add(key);
      askpass.sessionOnly.delete(key);
      askpass.addedSession.delete(key);
    }
    return;
  }
  askpass.sessionOnly.add(key);
  if (askpass.persisted.delete(key)) updatePersistedKey(key, null);
  if (askpass.added.has(key)) askpass.addedSession.add(key);
}

// Tira do disco, de uma vez, o que foi usado só nesta sessão.
function dropSessionKeysFromDisk() {
  if (!askpass.sessionOnly.size || !encryptionAvailable()) return;
  let map;
  try {
    map = readPersistedMap();
  } catch {
    return;
  }
  if (!map) return;
  let changed = false;
  for (const key of askpass.sessionOnly) {
    if (askpass.persisted.has(key) || !Object.prototype.hasOwnProperty.call(map, key)) continue;
    delete map[key];
    changed = true;
  }
  if (!changed) return;
  try {
    writePersistedMap(map);
  } catch {}
}

// Apaga o que não foi marcado para lembrar: memória, chaves carregadas no
// agente nesta sessão e qualquer cópia que tenha ido para o disco.
function wipeSessionCredentials() {
  if (askpass.wiped) return;
  askpass.wiped = true;
  try {
    forgetSessionKeysFromAgent();
  } catch {}
  try {
    dropSessionKeysFromDisk();
  } catch {}
  askpass.cache.clear();
  askpass.sessionOnly.clear();
  askpass.added.clear();
  askpass.addedSession.clear();
  for (const pending of askpass.pending.values()) {
    try {
      pending.reply({ cancel: true });
    } catch {}
  }
  askpass.pending.clear();
}

function forgetSessionKeysFromAgent() {
  if (!askpass.addedSession.size) return;
  const env = { ...process.env };
  delete env.SSH_ASKPASS;
  delete env.SSH_ASKPASS_REQUIRE;
  delete env.GIT_ASKPASS;
  for (const key of askpass.addedSession) {
    if (askpass.persisted.has(key) || !key.startsWith('ssh-key:')) continue;
    const keyPath = key.slice('ssh-key:'.length);
    if (!keyPath) continue;
    try {
      spawnSync('ssh-add', ['-d', keyPath], { env, timeout: 3000, stdio: 'ignore' });
    } catch {}
  }
}

function looksLikeAuthFailure(stderr, stdout) {
  return /permission denied|authentication failed|incorrect passphrase|invalid username or password|too many authentication failures|access denied|authori[sz]ation failed/i.test(
    `${stderr}\n${stdout}`
  );
}

function isSock(p) {
  try {
    return !!p && fs.statSync(p).isSocket();
  } catch {
    return false;
  }
}

function sockFromCmd(cmd, args, re) {
  try {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 3000 });
    if (r.status !== 0) return null;
    const m = re.exec(r.stdout || '');
    const sock = ((m && m[1]) || r.stdout || '').trim();
    return isSock(sock) ? sock : null;
  } catch {
    return null;
  }
}

// Aberto pelo menu, o Electron quase nunca herda o SSH_AUTH_SOCK da sessão.
function ensureSshAuth() {
  if (IS_WIN) return;
  if (isSock(process.env.SSH_AUTH_SOCK)) return;
  const found =
    sockFromCmd('systemctl', ['--user', 'show-environment'], /^SSH_AUTH_SOCK=(.+)$/m) ||
    (IS_MAC && sockFromCmd('launchctl', ['getenv', 'SSH_AUTH_SOCK'], /^(.+)$/)) ||
    null;
  if (found) {
    process.env.SSH_AUTH_SOCK = found;
    return;
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const xdg = process.env.XDG_RUNTIME_DIR || (uid != null ? `/run/user/${uid}` : '');
  if (xdg) {
    for (const name of ['keyring/ssh', 'ssh-agent.socket', 'openssh_agent']) {
      const p = path.join(xdg, name);
      if (isSock(p)) {
        process.env.SSH_AUTH_SOCK = p;
        return;
      }
    }
  }
  try {
    const r = spawnSync('ssh-agent', ['-s'], { encoding: 'utf8', timeout: 4000 });
    if (r.status !== 0 || !r.stdout) return;
    const sock = /SSH_AUTH_SOCK=([^;\s]+)/.exec(r.stdout);
    const pid = /SSH_AGENT_PID=(\d+)/.exec(r.stdout);
    if (sock) process.env.SSH_AUTH_SOCK = sock[1];
    if (pid) {
      process.env.SSH_AGENT_PID = pid[1];
      askpass.agentPid = Number(pid[1]);
    }
  } catch {}
}

function askpassEnv() {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    // mensagens do git em inglês (o app interpreta algumas delas)
    LC_ALL: process.platform === 'linux' || IS_BSD ? 'C.UTF-8' : 'en_US.UTF-8',
    GIT_ASKPASS: askpass.script,
    SSH_ASKPASS: askpass.script,
    SSH_ASKPASS_REQUIRE: 'force',
    POLVO_ELECTRON: process.execPath,
    // empacotado, o askpass.js fica fora do .asar para o Node conseguir executá-lo
    POLVO_ASKPASS_JS: path.join(__dirname, 'askpass.js').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`),
    POLVO_ASKPASS_SOCK: askpass.sock,
  };
}

function trySshAddKey(key) {
  if (!key || !key.startsWith('ssh-key:') || askpass.added.has(key)) return;
  const keyPath = key.slice('ssh-key:'.length);
  if (!keyPath || !fs.existsSync(keyPath)) return;
  askpass.added.add(key);
  if (!askpass.persisted.has(key)) askpass.addedSession.add(key);
  const child = spawn('ssh-add', [keyPath], { env: askpassEnv(), stdio: 'ignore' });
  child.on('error', () => {});
}

function trySshAdd(prompt) {
  trySshAddKey(credKey(prompt));
}

function startAskpassServer() {
  // Windows usa named pipe; Linux/macOS, socket de domínio Unix
  askpass.sock = IS_WIN ? `\\\\.\\pipe\\gitpolvo-${process.pid}` : path.join(os.tmpdir(), `gitpolvo-${process.pid}.sock`);
  if (!IS_WIN) {
    try {
      fs.unlinkSync(askpass.sock);
    } catch {}
  }
  net
    .createServer((conn) => {
      let buf = '';
      conn.on('data', (d) => {
        buf += d;
        if (!buf.includes('\n')) return;
        const { prompt } = JSON.parse(buf.slice(0, buf.indexOf('\n')));
        const reply = (r) => conn.end(JSON.stringify(r) + '\n');
        const cached = credGet(prompt);
        if (cached != null) {
          reply({ value: cached });
          return;
        }
        const id = ++askpass.seq;
        if (win && !win.isDestroyed()) {
          askpass.pending.set(id, { prompt, reply });
          win.webContents.send('askpass:request', id, prompt, {
            ssh: isSshCredentialPrompt(prompt),
            remembered: askpass.persisted.has(credKey(prompt)),
          });
        } else {
          reply({ cancel: true });
        }
      });
      conn.on('error', () => {});
    })
    .listen(askpass.sock);
  askpass.script = path.join(app.getPath('userData'), IS_WIN ? 'askpass.cmd' : 'askpass.sh');
  fs.mkdirSync(path.dirname(askpass.script), { recursive: true });
  const script = IS_WIN
    ? '@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"%POLVO_ELECTRON%" "%POLVO_ASKPASS_JS%" %*\r\n'
    : '#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "$POLVO_ELECTRON" "$POLVO_ASKPASS_JS" "$@"\n';
  fs.writeFileSync(askpass.script, script, { mode: 0o755 });
}

ipcMain.on('askpass:response', (_e, id, reply) => {
  const pending = askpass.pending.get(id);
  askpass.pending.delete(id);
  if (!pending) return;
  if (reply && !reply.cancel && reply.value != null && String(reply.value) !== '') {
    credRemember(pending.prompt, String(reply.value), !!reply.remember);
    trySshAdd(pending.prompt);
  }
  pending.reply(reply);
});

// Executa git sem shell; sempre resolve com { code, stdout, stderr } para que o
// renderer decida o que é erro (ex.: `diff --no-index` retorna 1 normalmente).
function runGit(cwd, args, input) {
  return new Promise((resolve) => {
    const child = spawn('git', args, { cwd, env: askpassEnv() });
    const out = [];
    const err = [];
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', (e) => resolve({ code: -1, stdout: '', stderr: String(e.message) }));
    child.on('close', (code) => {
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8');
      if (
        code !== 0 &&
        askpass.cache.size &&
        args.some((a) => a === 'fetch' || a === 'pull' || a === 'push' || a === 'clone' || a === 'ls-remote' || a === 'submodule') &&
        looksLikeAuthFailure(stderr, stdout)
      ) {
        askpass.cache.clear();
        askpass.added.clear();
      }
      resolve({ code, stdout, stderr });
    });
    if (input != null) child.stdin.end(input);
    else child.stdin.end();
  });
}

// Observa o repositório com um watch NÃO recursivo por pasta. O modo recursivo
// do Node 20 no Linux vigia cada arquivo pelo inode e para de avisar depois que
// um editor (vim, etc.) salva gravando um arquivo novo e renomeando por cima.
const WATCH_SKIP_DIRS = new Set(['node_modules', '.venv', 'venv', '__pycache__', 'vendor', 'dist', 'build', 'target', '.next', '.cache']);
const WATCH_MAX_DIRS = 4000;

function watchRepo(repoPath) {
  if (watchers.has(repoPath)) return;
  const gitDir = path.join(repoPath, '.git');
  const state = { handles: new Map(), timer: null, closed: false };
  watchers.set(repoPath, state);
  const notify = () => {
    clearTimeout(state.timer);
    state.timer = setTimeout(() => send('repo:changed', repoPath), 300);
  };
  const add = (dir, depth) => {
    if (state.closed || state.handles.has(dir) || state.handles.size >= WATCH_MAX_DIRS) return;
    let h;
    try {
      h = fs.watch(dir, (_event, name) => {
        notify();
        // pasta nova criada dentro desta: passa a ser observada também
        if (name && dir !== gitDir) {
          const full = path.join(dir, String(name));
          fs.stat(full, (err, st) => {
            if (!err && st.isDirectory()) add(full, depth + 1);
            else if (err) dropMissing(full);
          });
        }
      });
    } catch {
      return;
    }
    h.on('error', () => dropMissing(dir));
    state.handles.set(dir, h);
    if (dir === gitDir) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {}
    for (const e of entries) {
      if (!e.isDirectory() || e.name === '.git' || WATCH_SKIP_DIRS.has(e.name)) continue;
      add(path.join(dir, e.name), depth + 1);
    }
  };
  const dropMissing = (dir) => {
    for (const [d, h] of state.handles) {
      if (d === dir || d.startsWith(dir + path.sep)) {
        h.close();
        state.handles.delete(d);
      }
    }
  };
  add(repoPath, 0);
  // HEAD, index e refs (commits, checkouts e fetch feitos fora do app)
  add(gitDir, 0);
  for (const sub of ['refs/heads', 'refs/remotes', 'refs/tags']) {
    const walk = (d) => {
      add(d, 0);
      try {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) walk(path.join(d, e.name));
      } catch {}
    };
    walk(path.join(gitDir, sub));
  }
}

function unwatchRepo(repoPath) {
  const state = watchers.get(repoPath);
  if (!state) return;
  state.closed = true;
  clearTimeout(state.timer);
  for (const h of state.handles.values()) h.close();
  watchers.delete(repoPath);
}

function send(channel, ...args) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
}

function buildMenu() {
  const cmd = (name) => () => send('menu:command', name);
  const template = [
    {
      label: '&Arquivo',
      submenu: [
        { label: 'Nova aba', accelerator: 'CmdOrCtrl+T', click: cmd('tab:new') },
        { label: 'Abrir repositório...', accelerator: 'CmdOrCtrl+O', click: cmd('repo:open') },
        { label: 'Clonar repositório...', accelerator: 'CmdOrCtrl+N', click: cmd('repo:clone') },
        { label: 'Iniciar repositório...', accelerator: 'CmdOrCtrl+I', click: cmd('repo:init') },
        { type: 'separator' },
        { label: 'Novo projeto...', click: cmd('project:new') },
        { label: 'Gerenciar projetos...', click: cmd('project:manage') },
        { type: 'separator' },
        { label: 'Abrir no gerenciador de arquivos', click: cmd('repo:reveal') },
        { label: 'Abrir terminal externo', accelerator: 'Alt+T', click: cmd('repo:terminal') },
        { type: 'separator' },
        { label: 'Preferências...', accelerator: 'CmdOrCtrl+,', click: cmd('app:prefs') },
        { type: 'separator' },
        { label: 'Fechar aba', accelerator: 'CmdOrCtrl+W', click: cmd('tab:close') },
        { role: 'quit', label: 'Sair' },
      ],
    },
    {
      label: '&Editar',
      submenu: [
        // dentro de um campo de texto desfaz a digitação; fora, a última ação no repositório
        { label: 'Desfazer', accelerator: 'CmdOrCtrl+Z', click: cmd('edit:undo') },
        { label: 'Refazer', accelerator: 'CmdOrCtrl+Shift+Z', click: cmd('edit:redo') },
        { type: 'separator' },
        { role: 'cut', label: 'Recortar' },
        { role: 'copy', label: 'Copiar' },
        { role: 'paste', label: 'Colar' },
        { role: 'selectAll', label: 'Selecionar tudo' },
      ],
    },
    {
      label: '&Repositório',
      submenu: [
        { label: 'Fetch', accelerator: 'CmdOrCtrl+L', click: cmd('repo:fetch') },
        { label: 'Pull', click: cmd('repo:pull') },
        { label: 'Push', click: cmd('repo:push') },
        { type: 'separator' },
        { label: 'Nova branch...', accelerator: 'CmdOrCtrl+B', click: cmd('repo:branch') },
        { label: 'Stash', click: cmd('repo:stash') },
        { label: 'Aplicar último stash (pop)', click: cmd('repo:pop') },
        { type: 'separator' },
        { label: 'Stage em tudo', accelerator: 'CmdOrCtrl+Shift+S', click: cmd('repo:stageAll') },
        { label: 'Unstage em tudo', accelerator: 'CmdOrCtrl+Shift+U', click: cmd('repo:unstageAll') },
        { type: 'separator' },
        { label: 'Aplicar patch...', click: cmd('repo:applyPatch') },
        { label: 'Novo worktree...', click: cmd('repo:worktree') },
        { type: 'separator' },
        { label: 'Atualizar', accelerator: 'F5', click: cmd('repo:refresh') },
      ],
    },
    {
      label: '&Exibir',
      submenu: [
        { label: 'Paleta de comandos', accelerator: 'CmdOrCtrl+P', click: cmd('view:palette') },
        { label: 'Painel esquerdo', accelerator: 'CmdOrCtrl+J', click: cmd('view:toggleLeft') },
        { label: 'Painel de detalhes', accelerator: 'CmdOrCtrl+K', click: cmd('view:toggleRight') },
        { label: 'Alternar tema claro/escuro', click: cmd('view:theme') },
        { label: 'Atalhos de teclado', accelerator: 'CmdOrCtrl+/', click: cmd('view:shortcuts') },
        { type: 'separator' },
        { label: 'Histórico de operações', click: cmd('repo:opLog') },
        { type: 'separator' },
        { role: 'zoomIn', label: 'Aumentar zoom', accelerator: 'CmdOrCtrl+=' },
        { role: 'zoomOut', label: 'Diminuir zoom' },
        { role: 'resetZoom', label: 'Zoom padrão' },
        { role: 'togglefullscreen', label: 'Tela cheia' },
        { type: 'separator' },
        { role: 'reload', label: 'Recarregar janela' },
        { role: 'toggleDevTools', label: 'Ferramentas de desenvolvedor' },
      ],
    },
    {
      label: 'A&juda',
      submenu: [
        { label: 'O que há de novo', click: cmd('help:whatsNew') },
        { label: 'Sobre o GitPolvo', click: cmd('help:about') },
      ],
    },
  ];
  template.find((m) => m.label === 'A&juda').submenu.push({ label: 'Verificar atualizações', click: cmd('help:updates') });
  if (IS_MAC) template.unshift({ role: 'appMenu', label: app.name });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 560,
    title: 'GitPolvo',
    backgroundColor: '#1b1e24',
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.on('focus', () => send('window:focus'));
  win.on('close', () => {
    if (BrowserWindow.getAllWindows().length <= 1) wipeSessionCredentials();
  });
  win.on('closed', () => {
    win = null;
  });
}

// ---------- fotos de perfil ----------
// Ordem: e-mail noreply do GitHub → API de commits do GitHub (se o remoto for
// GitHub) → Gravatar. O resultado (imagem em data URL ou "não tem") fica em
// cache no disco para cada e-mail.
const AVATAR_TTL_OK = 7 * 86400e3;
const AVATAR_TTL_MISS = 86400e3;
const avatarCache = { data: null, saveTimer: null, inflight: new Map(), githubBlockedUntil: 0 };

const AVATAR_CACHE_VERSION = 2;

function avatarStore() {
  if (!avatarCache.data) {
    try {
      avatarCache.data = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'avatars.json'), 'utf8'));
    } catch {
      avatarCache.data = {};
    }
    // v1 marcava "sem foto" quando o repositório era privado e não havia login;
    // descarta essas falhas para buscar de novo com o token.
    if (avatarCache.data.__v !== AVATAR_CACHE_VERSION) {
      for (const [k, v] of Object.entries(avatarCache.data)) if (!v || !v.img) delete avatarCache.data[k];
      avatarCache.data.__v = AVATAR_CACHE_VERSION;
    }
  }
  return avatarCache.data;
}

// Token do GitHub: variável de ambiente ou o login já feito no GitHub CLI (`gh`).
// Usado só para falar com api.github.com (repositórios privados e limite maior).
// Ordem: token colado nas Preferências (no cofre criptografado), variável de
// ambiente e, por fim, o login do GitHub CLI (gh auth token).
const GITHUB_TOKEN_KEY = 'github-token';
let githubTokenPromise = null;
let githubTokenSource = null;

function savedGithubToken() {
  try {
    return (readPersistedMap() || {})[GITHUB_TOKEN_KEY] || null;
  } catch {
    return null;
  }
}

function githubToken() {
  if (!githubTokenPromise) {
    githubTokenPromise = (async () => {
      const saved = savedGithubToken();
      if (saved) return (githubTokenSource = 'saved'), saved;
      if (process.env.GITHUB_TOKEN || process.env.GH_TOKEN) return (githubTokenSource = 'env'), process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
      githubTokenSource = 'gh';
      // o app aberto pelo menu pode não ter ~/.local/bin no PATH
      const candidates = ['gh', path.join(os.homedir(), '.local/bin/gh'), '/usr/local/bin/gh', '/opt/homebrew/bin/gh', '/usr/bin/gh', '/snap/bin/gh'];
      for (const bin of candidates) {
        const token = await new Promise((resolve) => {
          const child = spawn(bin, ['auth', 'token'], { stdio: ['ignore', 'pipe', 'ignore'] });
          let out = '';
          const timer = setTimeout(() => child.kill(), 5000);
          child.stdout.on('data', (d) => (out += d));
          child.on('error', () => resolve(null));
          child.on('close', (code) => {
            clearTimeout(timer);
            resolve(code === 0 && out.trim() ? out.trim() : null);
          });
        });
        if (token) return token;
      }
      githubTokenSource = null;
      return null;
    })();
  }
  return githubTokenPromise;
}

// Pedido à API do GitHub em nome do usuário. O token nunca sai do processo principal.
async function githubRequest(method, urlPath, body) {
  if (typeof urlPath !== 'string' || !urlPath.startsWith('/')) return { status: 0, data: null, error: 'caminho inválido' };
  const token = await githubToken();
  const headers = { 'User-Agent': 'GitPolvo', Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body != null) headers['Content-Type'] = 'application/json';
  try {
    const r = await electronNet.fetch('https://api.github.com' + urlPath, { method, headers, body: body != null ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
    const text = await r.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { status: r.status, data, authed: !!token, error: r.ok ? null : (data && data.message) || `HTTP ${r.status}` };
  } catch (e) {
    return { status: 0, data: null, authed: !!token, error: e.message };
  }
}

ipcMain.handle('github:request', (_e, method, urlPath, body) => githubRequest(String(method || 'GET').toUpperCase(), urlPath, body));

// Chaves SSH públicas em ~/.ssh (para cadastrar no GitHub).
ipcMain.handle('ssh:publicKeys', () => {
  const dir = path.join(os.homedir(), '.ssh');
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.pub'))
      .map((f) => ({ path: path.join(dir, f), key: fs.readFileSync(path.join(dir, f), 'utf8').trim() }))
      .filter((k) => /^(ssh-|ecdsa-|sk-)/.test(k.key));
  } catch {
    return [];
  }
});

// Gera uma chave ed25519 nova. Nunca sobrescreve: se o arquivo existe, recusa.
ipcMain.handle('ssh:keygen', async (_e, comment, passphrase) => {
  const dir = path.join(os.homedir(), '.ssh');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let file = path.join(dir, 'id_ed25519');
  // já existe a padrão: cria outra ao lado (o ssh não usa sozinho, então avisamos)
  for (let i = 1; fs.existsSync(file) || fs.existsSync(file + '.pub'); i++) file = path.join(dir, `id_ed25519_gitpolvo${i > 1 ? i : ''}`);
  const r = await new Promise((resolve) => {
    const child = spawn('ssh-keygen', ['-q', '-t', 'ed25519', '-C', String(comment || ''), '-N', String(passphrase || ''), '-f', file], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => resolve({ code: -1, err: e.message }));
    child.on('close', (code) => resolve({ code, err }));
  });
  if (r.code !== 0) return { ok: false, error: r.err.trim() || 'ssh-keygen falhou (está instalado?)' };
  return { ok: true, path: file, key: fs.readFileSync(file + '.pub', 'utf8').trim(), isDefault: path.basename(file) === 'id_ed25519' };
});

ipcMain.handle('github:account', async () => {
  const token = await githubToken();
  if (!token) return { login: null, source: null };
  const r = await githubRequest('GET', '/user');
  return r.status === 200 ? { login: r.data.login, name: r.data.name, avatar: r.data.avatar_url, source: githubTokenSource, scopes: null } : { login: null, source: githubTokenSource, error: r.error };
});

// Token colado pelo usuário: confere na API antes de guardar. Vazio = esquecer.
ipcMain.handle('github:setToken', async (_e, token) => {
  token = String(token || '').trim();
  if (!token) {
    updatePersistedKey(GITHUB_TOKEN_KEY, '');
    githubTokenPromise = null;
    return { ok: true };
  }
  const r = await electronNet
    .fetch('https://api.github.com/user', { headers: { 'User-Agent': 'GitPolvo', Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000) })
    .catch((e) => ({ ok: false, status: 0, statusText: e.message }));
  if (!r.ok) return { ok: false, error: r.status === 401 ? 'Token inválido ou expirado.' : `O GitHub respondeu ${r.status || r.statusText}.` };
  const user = await r.json();
  if (!updatePersistedKey(GITHUB_TOKEN_KEY, token)) return { ok: false, error: 'Não foi possível guardar o token com segurança neste computador (cofre do sistema indisponível).' };
  githubTokenPromise = null;
  ownIdentityPromise = null;
  return { ok: true, login: user.login };
});

async function githubApi(urlPath) {
  const headers = { 'User-Agent': 'GitPolvo', Accept: 'application/vnd.github+json' };
  const token = await githubToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await electronNet.fetch('https://api.github.com' + urlPath, { headers, signal: AbortSignal.timeout(8000) });
  return { r, authed: !!token };
}

// Sua própria conta: commits feitos com o e-mail do `git config` (ou com e-mails
// da conta, quando o token permite listá-los) usam a sua foto do GitHub.
let ownIdentityPromise = null;

function ownIdentity() {
  if (!ownIdentityPromise) {
    ownIdentityPromise = (async () => {
      const emails = new Set();
      const cfg = await runGit(os.homedir(), ['config', '--global', 'user.email']);
      if (cfg.code === 0 && cfg.stdout.trim()) emails.add(cfg.stdout.trim().toLowerCase());
      let avatarUrl = null;
      try {
        if (await githubToken()) {
          const { r } = await githubApi('/user');
          if (r.ok) {
            const user = await r.json();
            avatarUrl = user.avatar_url;
            if (user.email) emails.add(user.email.toLowerCase());
            const em = (await githubApi('/user/emails')).r;
            if (em.ok) for (const e of await em.json()) if (e.verified) emails.add(e.email.toLowerCase());
          }
        }
      } catch {}
      return { avatarUrl, emails };
    })();
  }
  return ownIdentityPromise;
}

function saveAvatarStore() {
  clearTimeout(avatarCache.saveTimer);
  avatarCache.saveTimer = setTimeout(() => {
    fs.writeFileSync(path.join(app.getPath('userData'), 'avatars.json'), JSON.stringify(avatarCache.data));
  }, 1000);
}

async function fetchImage(url) {
  try {
    const r = await electronNet.fetch(url, { headers: { 'User-Agent': 'GitPolvo' }, signal: AbortSignal.timeout(8000) });
    const type = r.headers.get('content-type') || '';
    if (!r.ok || !type.startsWith('image/')) return null;
    return `data:${type};base64,${Buffer.from(await r.arrayBuffer()).toString('base64')}`;
  } catch {
    return null;
  }
}

async function githubAvatarUrl(ctx) {
  if (!ctx || !ctx.owner || Date.now() < avatarCache.githubBlockedUntil) return { url: null, definitive: false };
  try {
    const { r, authed } = await githubApi(`/repos/${ctx.owner}/${ctx.repo}/commits/${ctx.sha}`);
    if (r.status === 403 || r.status === 429) {
      // limite de 60 req/h sem token: para de consultar até o reset
      const reset = Number(r.headers.get('x-ratelimit-reset')) * 1000;
      avatarCache.githubBlockedUntil = reset > Date.now() ? reset : Date.now() + 15 * 60e3;
      return { url: null, definitive: false };
    }
    // sem login, 404 normalmente significa repositório privado: não é resposta final
    if (!r.ok) return { url: null, definitive: authed && (r.status === 404 || r.status === 422) };
    const json = await r.json();
    return { url: json.author?.avatar_url || null, definitive: true };
  } catch {
    return { url: null, definitive: false };
  }
}

async function resolveAvatar(email, ctx) {
  const own = await ownIdentity();
  if (own.avatarUrl && own.emails.has(email)) {
    const img = await fetchImage(own.avatarUrl + (own.avatarUrl.includes('?') ? '&' : '?') + 's=80');
    if (img) return { img, definitive: true };
  }
  const noreply = /^(?:(\d+)\+)?([^@]+)@users\.noreply\.github\.com$/i.exec(email);
  if (noreply) {
    const url = noreply[1] ? `https://avatars.githubusercontent.com/u/${noreply[1]}?s=80&v=4` : `https://github.com/${noreply[2]}.png?size=80`;
    const img = await fetchImage(url);
    if (img) return { img, definitive: true };
  }
  const gh = await githubAvatarUrl(ctx);
  if (gh.url) {
    const img = await fetchImage(gh.url + (gh.url.includes('?') ? '&' : '?') + 's=80');
    if (img) return { img, definitive: true };
  }
  const hash = crypto.createHash('md5').update(email.trim().toLowerCase()).digest('hex');
  const img = await fetchImage(`https://www.gravatar.com/avatar/${hash}?s=80&d=404`);
  // sem foto em lugar nenhum: só é "definitivo" se o GitHub também respondeu
  return { img, definitive: !!img || gh.definitive || !ctx || !ctx.owner };
}

ipcMain.handle('avatar:get', async (_e, email, ctx) => {
  if (!email) return null;
  const key = email.trim().toLowerCase();
  const store = avatarStore();
  const hit = store[key];
  if (hit && Date.now() - hit.t < (hit.img ? AVATAR_TTL_OK : AVATAR_TTL_MISS)) return hit.img;
  if (avatarCache.inflight.has(key)) return avatarCache.inflight.get(key);
  const p = resolveAvatar(key, ctx).then(({ img, definitive }) => {
    avatarCache.inflight.delete(key);
    if (img || definitive) {
      store[key] = { img, t: Date.now() };
      saveAvatarStore();
    }
    return img || (hit && hit.img) || null;
  });
  avatarCache.inflight.set(key, p);
  return p;
});

ipcMain.handle('avatar:clear', () => {
  avatarCache.data = { __v: AVATAR_CACHE_VERSION };
  saveAvatarStore();
});

ipcMain.handle('git:run', (_e, cwd, args, input) => runGit(cwd, args, input));
ipcMain.handle('cred:canPersist', () => encryptionAvailable());

ipcMain.handle('settings:get', () => loadSettings());
ipcMain.handle('settings:set', (_e, patch) => saveSettings(patch));

function samePath(a, b) {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
}

// exact: o caminho veio salvo (abas, recentes, projetos) e precisa continuar
// sendo a raiz. Se o .git foi apagado, o git sobe até um repositório pai (ex.: a
// home versionada com dotfiles) e o app abriria esse no lugar, lendo a home inteira.
ipcMain.handle('repo:validate', async (_e, repoPath, exact) => {
  if (!repoPath || !fs.existsSync(repoPath)) return { ok: false, error: 'Pasta não encontrada' };
  const r = await runGit(repoPath, ['rev-parse', '--show-toplevel']);
  if (r.code !== 0) return { ok: false, error: 'Não é um repositório Git' };
  const root = r.stdout.trim();
  if (exact && !samePath(root, repoPath)) return { ok: false, error: 'Não é mais um repositório Git (a pasta .git foi apagada?)' };
  addRecent(root);
  return { ok: true, root };
});

ipcMain.handle('repo:watch', (_e, repoPath) => watchRepo(repoPath));
ipcMain.handle('repo:unwatch', (_e, repoPath) => unwatchRepo(repoPath));

ipcMain.handle('recent:remove', (_e, repoPath) => {
  saveSettings({ recent: loadSettings().recent.filter((p) => p !== repoPath) });
});

ipcMain.handle('dialog:pickDir', async (_e, title) => {
  const r = await dialog.showOpenDialog(win, { title, properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});

// Salvar/abrir arquivos de texto escolhidos pelo usuário (patches).
ipcMain.handle('dialog:saveText', async (_e, title, defaultPath, content) => {
  const r = await dialog.showSaveDialog(win, { title, defaultPath, filters: [{ name: 'Patch', extensions: ['patch', 'diff'] }] });
  if (r.canceled || !r.filePath) return null;
  fs.writeFileSync(r.filePath, content);
  return r.filePath;
});

ipcMain.handle('dialog:openText', async (_e, title) => {
  const r = await dialog.showOpenDialog(win, { title, properties: ['openFile'], filters: [{ name: 'Patch', extensions: ['patch', 'diff', 'eml', 'txt'] }, { name: 'Todos', extensions: ['*'] }] });
  if (r.canceled || !r.filePaths[0]) return null;
  return { path: r.filePaths[0], content: fs.readFileSync(r.filePaths[0], 'utf8') };
});

// Conteúdo binário em base64 (para mostrar imagens no diff): de um objeto do
// git ("<rev>:<caminho>", ":<caminho>" = índice) ou de um arquivo do repositório.
ipcMain.handle('git:blobBase64', (_e, cwd, spec) =>
  new Promise((resolve) => {
    const child = spawn('git', ['cat-file', 'blob', spec], { cwd, env: askpassEnv() });
    const out = [];
    child.stdout.on('data', (d) => out.push(d));
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code === 0 ? Buffer.concat(out).toString('base64') : null));
  })
);

// Hooks ativos do repositório: arquivos executáveis na pasta de hooks
// (core.hooksPath, como o do husky, ou .git/hooks), fora os .sample.
ipcMain.handle('repo:hooks', async (_e, repo) => {
  const r = await runGit(repo, ['rev-parse', '--git-path', 'hooks']);
  if (r.code !== 0) return [];
  const dir = path.resolve(repo, r.stdout.trim());
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile() && !d.name.endsWith('.sample') && !d.name.startsWith('.'))
      .filter((d) => {
        if (IS_WIN) return true;
        try {
          fs.accessSync(path.join(dir, d.name), fs.constants.X_OK);
          return true;
        } catch {
          return false;
        }
      })
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
});

// Texto do modelo de mensagem (git config commit.template), que costuma ficar
// fora do repositório (ex.: ~/.gitmessage).
ipcMain.handle('repo:commitTemplate', async (_e, repo) => {
  const r = await runGit(repo, ['config', '--path', 'commit.template']);
  const file = r.code === 0 ? r.stdout.trim() : '';
  if (!file) return null;
  try {
    return fs.readFileSync(path.resolve(repo, file), 'utf8');
  } catch {
    return null;
  }
});

ipcMain.handle('fs:readBase64', (_e, repo, rel) => {
  const full = path.resolve(repo, rel);
  if (!full.startsWith(path.resolve(repo) + path.sep)) return null;
  try {
    return fs.readFileSync(full).toString('base64');
  } catch {
    return null;
  }
});

ipcMain.handle('repo:init', async (_e, dir) => {
  fs.mkdirSync(dir, { recursive: true });
  const r = await runGit(dir, ['init', '-b', 'main']);
  if (r.code === 0) addRecent(dir);
  return r;
});

ipcMain.handle('repo:clone', async (_e, url, parentDir, name) => {
  const target = path.join(parentDir, name);
  const r = await runGit(parentDir, ['clone', '--progress', url, name]);
  if (r.code === 0) addRecent(target);
  return { ...r, target };
});

ipcMain.handle('shell:reveal', (_e, p) => shell.openPath(p));
ipcMain.handle('shell:openExternal', (_e, url) => /^https?:/.test(url) && shell.openExternal(url));

ipcMain.handle('shell:terminal', (_e, cwd) => {
  if (IS_MAC) {
    spawn('open', ['-a', 'Terminal', cwd], { detached: true, stdio: 'ignore' }).unref();
    return;
  }
  if (IS_WIN) {
    // Windows Terminal se existir; senão, prompt de comando
    const wt = spawn('wt.exe', ['-d', cwd], { detached: true, stdio: 'ignore' });
    wt.on('error', () => spawn('cmd.exe', ['/c', 'start', 'cmd.exe', '/K', `cd /d "${cwd}"`], { detached: true, stdio: 'ignore', shell: false }).unref());
    wt.unref();
    return;
  }
  const desktop = String(process.env.XDG_CURRENT_DESKTOP || process.env.DESKTOP_SESSION || '').toUpperCase();
  const desktopTerminal =
    desktop.includes('MATE') ? 'mate-terminal' :
    desktop.includes('XFCE') ? 'xfce4-terminal' :
    desktop.includes('KDE') ? 'konsole' :
    desktop.includes('GNOME') ? 'gnome-terminal' :
    null;
  const candidates = [
    process.env.TERMINAL,
    // o padrão escolhido pelo usuário (Debian/Ubuntu) vem antes do terminal do ambiente
    'x-terminal-emulator',
    desktopTerminal,
    'mate-terminal',
    'gnome-terminal',
    'konsole',
    'xfce4-terminal',
    'tilix',
    'alacritty',
    'kitty',
    'xterm',
  ].filter((v, i, a) => v && a.indexOf(v) === i);
  const tryNext = (i) => {
    if (i >= candidates.length) return;
    const child = spawn(candidates[i], [], { cwd, detached: true, stdio: 'ignore' });
    child.on('error', () => tryNext(i + 1));
    child.unref();
  };
  tryNext(0);
});

// Abre o arquivo no editor das preferências: o comando recebe o caminho no fim,
// ou no lugar de {arquivo}. Sem comando, tenta o VS Code e depois o programa
// padrão do sistema. Resolve false quando nada abriu.
function splitCommand(cmd) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(cmd))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

function spawnDetached(cmd, args, cwd) {
  return new Promise((resolve) => {
    // no Windows editores como o code são .cmd e precisam do shell
    const quoted = IS_WIN ? args.map((a) => (/\s/.test(a) ? `"${a}"` : a)) : args;
    const child = spawn(cmd, quoted, { cwd, detached: true, stdio: 'ignore', shell: IS_WIN });
    child.on('error', () => resolve(false));
    child.on('spawn', () => {
      child.unref();
      resolve(true);
    });
  });
}

ipcMain.handle('shell:openEditor', async (_e, repo, rel, command) => {
  const full = path.resolve(repo, rel);
  if (!full.startsWith(path.resolve(repo) + path.sep)) return false;
  const parts = splitCommand(String(command || '').trim());
  if (parts.length) {
    const args = parts.slice(1).map((a) => a.replace('{arquivo}', full));
    if (!parts.some((a) => a.includes('{arquivo}'))) args.push(full);
    return spawnDetached(parts[0].replace('{arquivo}', full), args, repo);
  }
  if (await spawnDetached('code', [full], repo)) return true;
  return (await shell.openPath(full)) === '';
});

ipcMain.handle('fs:readFile', (_e, repo, rel) => {
  const full = path.resolve(repo, rel);
  if (!full.startsWith(path.resolve(repo) + path.sep)) return null;
  try {
    return fs.readFileSync(full, 'utf8');
  } catch {
    return null;
  }
});

ipcMain.handle('fs:writeFile', (_e, repo, rel, content) => {
  const full = path.resolve(repo, rel);
  if (!full.startsWith(path.resolve(repo) + path.sep)) return false;
  fs.writeFileSync(full, content);
  return true;
});

ipcMain.handle('app:info', () => ({
  version: app.getVersion(),
  electron: process.versions.electron,
  chrome: process.versions.chrome,
  node: process.versions.node,
}));

ipcMain.handle('app:whatsNew', () => {
  try {
    return fs.readFileSync(path.join(__dirname, 'novidades.md'), 'utf8');
  } catch {
    return '';
  }
});

// ---------- atualizações (opcionais) ----------
// Nada é baixado sem o usuário pedir: o app só avisa que existe versão nova.
// Windows e Linux (AppImage/.deb/.rpm) usam o electron-updater com os
// releases do GitHub. No macOS sem assinatura de código a instalação
// automática não é permitida, então o aviso abre a página de download. Nos BSDs
// o electron-updater não tem suporte e vale o mesmo aviso.
const UPDATE_REPO = 'leoomartinelli/gitpolvo';
const updater = { lib: null, info: null, manualOnly: IS_MAC || IS_BSD, installing: false };

function linuxPackageKind() {
  if (process.env.APPIMAGE) return 'appimage';
  try {
    return fs.readFileSync(path.join(process.resourcesPath, 'package-type'), 'utf8').trim();
  } catch {
    return null;
  }
}

function downloadedUpdateFile() {
  const helper = updater.lib && updater.lib.downloadedUpdateHelper;
  return helper && helper.file ? helper.file : null;
}

function spawnLinuxUpdateHelper() {
  const kind = linuxPackageKind();
  const installerPath = downloadedUpdateFile();
  if (!kind || !installerPath) return false;
  if (kind !== 'deb' && kind !== 'rpm' && kind !== 'appimage') return false;
  const script = linuxUpdateScript({
    pid: process.pid,
    kind,
    installerPath,
    relaunchPath: process.execPath,
    appImagePath: process.env.APPIMAGE || '',
  });
  try {
    const child = spawn('/bin/bash', ['-c', script], { detached: true, stdio: 'ignore', env: process.env });
    child.unref();
    return child.pid != null;
  } catch {
    return false;
  }
}

// Fecha, instala e reabre. No Linux o instalador roda DEPOIS deste processo
// sair: sobrescrever /opt/GitPolvo (ou o AppImage) com o Electron ainda aberto
// derruba o processo e o relaunch do electron-updater não chega a correr.
function installAndRelaunch() {
  if (!updater.lib || updater.installing) return;
  updater.installing = true;
  const finish = () => {
    if (process.platform === 'linux' && spawnLinuxUpdateHelper()) {
      app.quit();
      return;
    }
    updater.lib.quitAndInstall(false, true);
  };
  // devolve o IPC/evento ao renderer antes de destruir a janela; senão o
  // Chromium aborta e o app não reabre
  setTimeout(finish, 150);
}

function sendUpdate(status) {
  updater.last = status;
  send('update:status', status);
}

function newerThan(a, b) {
  const pa = a.replace(/^v/, '').split('.').map(Number);
  const pb = b.replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
}

async function checkForUpdates(manual) {
  if (!manual && process.env.POLVO_NO_AUTO_UPDATE === '1') return;
  if (!app.isPackaged) {
    if (manual) sendUpdate({ state: 'dev' });
    return;
  }
  try {
    if (updater.manualOnly) {
      const r = await electronNet.fetch(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`, {
        headers: { 'User-Agent': 'GitPolvo', Accept: 'application/vnd.github+json' },
      });
      if (!r.ok) throw new Error('GitHub respondeu ' + r.status);
      const rel = await r.json();
      if (newerThan(rel.tag_name, app.getVersion())) sendUpdate({ state: 'available', version: rel.tag_name.replace(/^v/, ''), manual: true, url: rel.html_url });
      else if (manual) sendUpdate({ state: 'none' });
      return;
    }
    const res = await updater.lib.checkForUpdates();
    if (manual && (!res || !res.updateInfo || !newerThan(res.updateInfo.version, app.getVersion()))) sendUpdate({ state: 'none' });
  } catch (e) {
    if (manual) sendUpdate({ state: 'error', message: String(e.message || e) });
  }
}

function setupUpdater() {
  if (!app.isPackaged || updater.manualOnly) return;
  try {
    updater.lib = require('electron-updater').autoUpdater;
  } catch {
    updater.manualOnly = true;
    return;
  }
  const u = updater.lib;
  u.autoDownload = false;
  u.autoInstallOnAppQuit = false;
  u.on('update-available', (info) => sendUpdate({ state: 'available', version: info.version }));
  u.on('download-progress', (p) => sendUpdate({ state: 'downloading', percent: Math.round(p.percent) }));
  u.on('update-downloaded', (info) => sendUpdate({ state: 'ready', version: info.version }));
  u.on('error', (e) => sendUpdate({ state: 'error', message: String(e && e.message ? e.message : e) }));
}

ipcMain.handle('update:check', () => checkForUpdates(true));
ipcMain.handle('update:last', () => updater.last || null);
ipcMain.handle('update:download', async () => {
  if (updater.manualOnly) return;
  sendUpdate({ state: 'downloading', percent: 0 });
  await updater.lib.downloadUpdate();
});
ipcMain.on('update:install', () => installAndRelaunch());

app.whenReady().then(() => {
  ensureSshAuth();
  startAskpassServer();
  loadPersistedCredentials();
  buildMenu();
  createWindow();
  setupUpdater();
  // primeira verificação logo após abrir e depois a cada 4 horas
  setTimeout(() => checkForUpdates(false), 8000);
  setInterval(() => checkForUpdates(false), 4 * 3600e3);
});

app.on('window-all-closed', () => {
  wipeSessionCredentials();
  for (const repo of [...watchers.keys()]) unwatchRepo(repo);
  app.quit();
});

app.on('will-quit', () => {
  wipeSessionCredentials();
});

app.on('quit', () => {
  wipeSessionCredentials();
  if (askpass.agentPid) {
    try {
      process.kill(askpass.agentPid);
    } catch {}
  }
  if (IS_WIN) return;
  try {
    fs.unlinkSync(askpass.sock);
  } catch {}
});
