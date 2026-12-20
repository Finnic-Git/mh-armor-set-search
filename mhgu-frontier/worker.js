// Runs the Go engine (app.wasm) off the page's thread. The engine's file reads and writes (settings.json,
// mycharms.txt, save copies...) go to the in-memory file system below; the page keeps it in IndexedDB.
'use strict';
const files = new Map();   // path -> { data: Uint8Array, mtime: ms }
const dirs = new Set(['/']);
const fds = new Map();
let nextFd = 100;

const norm = p => {
  p = String(p).replace(/\\/g, '/');
  if (!p.startsWith('/')) p = '/' + p;
  const out = [];
  for (const s of p.split('/')) { if (!s || s === '.') continue; if (s === '..') out.pop(); else out.push(s); }
  return '/' + out.join('/');
};
const err = code => { const e = new Error(code); e.code = code; return e; };
const parentsOf = p => { const out = []; let i = p.lastIndexOf('/'); while (i > 0) { p = p.slice(0, i); out.push(p); i = p.lastIndexOf('/'); } return out; };
const isDir = p => p === '/' || dirs.has(p) || [...files.keys()].some(f => f.startsWith(p + '/'));
const statOf = (p, size, mtime, dir) => ({
  dev: 1, ino: 1, mode: dir ? 0o40755 : 0o100644, nlink: 1, uid: 0, gid: 0, rdev: 0, size, blksize: 4096,
  blocks: Math.ceil(size / 512), atimeMs: mtime, mtimeMs: mtime, ctimeMs: mtime, isDirectory: () => dir,
});
const stat = p => {
  p = norm(p);
  const f = files.get(p);
  if (f) return statOf(p, f.data.length, f.mtime, false);
  if (isDir(p)) return statOf(p, 0, 0, true);
  return null;
};
const saved = (path) => {
  const f = files.get(path);
  postMessage({ type: 'write', path, data: f.data.slice(), mtime: f.mtime });
};
const C = { O_WRONLY: 1, O_RDWR: 2, O_CREAT: 64, O_EXCL: 128, O_TRUNC: 512, O_APPEND: 1024, O_DIRECTORY: 65536 };
let outBuf = '';
const dec = new TextDecoder();

globalThis.fs = {
  constants: C,
  writeSync(fd, buf) {
    outBuf += dec.decode(buf);
    const nl = outBuf.lastIndexOf('\n');
    if (nl !== -1) { console.log(outBuf.substring(0, nl)); outBuf = outBuf.substring(nl + 1); }
    return buf.length;
  },
  open(path, flags, mode, cb) {
    const p = norm(path);
    if (isDir(p) && !files.has(p)) { const fd = nextFd++; fds.set(fd, { path: p, dir: true, pos: 0 }); return cb(null, fd); }
    let f = files.get(p);
    if (!f) {
      if (!(flags & C.O_CREAT)) return cb(err('ENOENT'));
      if (parentsOf(p).some(d => !isDir(d))) return cb(err('ENOENT'));
      f = { data: new Uint8Array(0), mtime: Date.now() };
      files.set(p, f);
    } else if ((flags & C.O_CREAT) && (flags & C.O_EXCL)) return cb(err('EEXIST'));
    const writable = (flags & 3) !== 0;
    if (writable && (flags & C.O_TRUNC)) { f.data = new Uint8Array(0); f.mtime = Date.now(); }
    const fd = nextFd++;
    fds.set(fd, { path: p, pos: 0, writable, append: !!(flags & C.O_APPEND), dirty: writable && !!(flags & C.O_TRUNC) });
    cb(null, fd);
  },
  read(fd, buf, off, len, pos, cb) {
    const h = fds.get(fd); if (!h) return cb(err('EBADF'));
    if (h.dir) return cb(err('EISDIR'));
    const f = files.get(h.path); if (!f) return cb(null, 0);
    const p = pos === null || pos === undefined ? h.pos : pos;
    const n = Math.max(0, Math.min(len, f.data.length - p));
    buf.set(f.data.subarray(p, p + n), off);
    if (pos === null || pos === undefined) h.pos += n;
    cb(null, n);
  },
  write(fd, buf, off, len, pos, cb) {
    if (fd === 1 || fd === 2) return cb(null, this.writeSync(fd, buf.subarray(off, off + len)));
    const h = fds.get(fd); if (!h || !h.writable) return cb(err('EBADF'));
    const f = files.get(h.path);
    let p = pos === null || pos === undefined ? (h.append ? f.data.length : h.pos) : pos;
    if (p + len > f.data.length) { const d = new Uint8Array(p + len); d.set(f.data); f.data = d; }
    f.data.set(buf.subarray(off, off + len), p);
    f.mtime = Date.now(); h.dirty = true;
    if (pos === null || pos === undefined) h.pos = p + len;
    cb(null, len);
  },
  close(fd, cb) {
    const h = fds.get(fd); if (!h) return cb(err('EBADF'));
    fds.delete(fd);
    if (h.dirty && files.has(h.path)) saved(h.path);
    cb(null);
  },
  fstat(fd, cb) { const h = fds.get(fd); if (!h) return cb(err('EBADF')); const s = stat(h.path); s ? cb(null, s) : cb(err('ENOENT')); },
  stat(path, cb) { const s = stat(path); s ? cb(null, s) : cb(err('ENOENT')); },
  lstat(path, cb) { const s = stat(path); s ? cb(null, s) : cb(err('ENOENT')); },
  readdir(path, cb) {
    const p = norm(path), pre = p === '/' ? '/' : p + '/';
    if (!isDir(p)) return cb(err('ENOTDIR'));
    const names = new Set();
    for (const f of [...files.keys(), ...dirs]) if (f.startsWith(pre) && f !== p) names.add(f.slice(pre.length).split('/')[0]);
    cb(null, [...names].sort());
  },
  mkdir(path, perm, cb) { const p = norm(path); if (stat(p)) return cb(err('EEXIST')); dirs.add(p); cb(null); },
  rmdir(path, cb) { dirs.delete(norm(path)); cb(null); },
  unlink(path, cb) {
    const p = norm(path); if (!files.has(p)) return cb(err('ENOENT'));
    files.delete(p); postMessage({ type: 'remove', path: p }); cb(null);
  },
  rename(from, to, cb) {
    const a = norm(from), b = norm(to), f = files.get(a);
    if (!f) return cb(err('ENOENT'));
    files.delete(a); files.set(b, f);
    postMessage({ type: 'remove', path: a }); saved(b); cb(null);
  },
  truncate(path, len, cb) { const f = files.get(norm(path)); if (!f) return cb(err('ENOENT')); f.data = f.data.slice(0, len); saved(norm(path)); cb(null); },
  ftruncate(fd, len, cb) { const h = fds.get(fd); if (!h) return cb(err('EBADF')); const f = files.get(h.path); f.data = f.data.slice(0, len); h.dirty = true; cb(null); },
  fsync(fd, cb) { cb(null); },
  chmod(p, m, cb) { cb(null); }, fchmod(fd, m, cb) { cb(null); },
  chown(p, u, g, cb) { cb(null); }, fchown(fd, u, g, cb) { cb(null); }, lchown(p, u, g, cb) { cb(null); },
  utimes(p, a, m, cb) { const f = files.get(norm(p)); if (f) f.mtime = m * 1000; cb(null); },
  link(p, l, cb) { cb(err('ENOSYS')); }, symlink(p, l, cb) { cb(err('ENOSYS')); }, readlink(p, cb) { cb(err('ENOSYS')); },
};
globalThis.process = {
  getuid() { return -1; }, getgid() { return -1; }, geteuid() { return -1; }, getegid() { return -1; },
  getgroups() { throw err('ENOSYS'); }, pid: -1, ppid: -1, umask() { return 0o22; },
  cwd() { return '/'; }, chdir() {},
};

importScripts('wasm_exec.js');

let ready = false;
const queue = [];
globalThis.goReady = () => { ready = true; postMessage({ type: 'ready' }); for (const m of queue.splice(0)) handle(m); };

async function handle(m) {
  if (m.type === 'api') {
    try {
      const r = await globalThis.goApi(m.method, m.url, m.body ? new Uint8Array(m.body) : null, m.ctype || '');
      postMessage({ type: 'api', id: m.id, status: r.status, ctype: r.type, body: r.body }, [r.body.buffer]);
    } catch (e) {
      postMessage({ type: 'api', id: m.id, status: 500, ctype: 'text/plain', body: new TextEncoder().encode(String(e)) });
    }
  }
}

onmessage = async ev => {
  const m = ev.data;
  if (m.type === 'init') {
    for (const [p, data, mtime] of m.files) {
      files.set(norm(p), { data, mtime: mtime || Date.now() });
      for (const d of parentsOf(norm(p))) dirs.add(d);
    }
    for (const d of m.dirs || []) dirs.add(norm(d));
    const go = new Go();
    go.env = Object.assign({ HOME: '/' }, m.env || {});
    go.argv = ['app'];
    try {
      const resp = fetch(m.wasm);
      const { instance } = WebAssembly.instantiateStreaming
        ? await WebAssembly.instantiateStreaming(resp, go.importObject).catch(async () => WebAssembly.instantiate(await (await fetch(m.wasm)).arrayBuffer(), go.importObject))
        : await WebAssembly.instantiate(await (await resp).arrayBuffer(), go.importObject);
      globalThis._mem = instance.exports.mem;
      go.run(instance).then(() => postMessage({ type: 'fatal', error: 'The engine stopped.' }));
    } catch (e) {
      postMessage({ type: 'fatal', error: String(e && e.message || e) });
    }
    return;
  }
  if (m.type === 'put') {
    const p = norm(m.path);
    files.set(p, { data: m.data, mtime: m.mtime || Date.now() });
    for (const d of parentsOf(p)) dirs.add(d);
    return;
  }
  if (m.type === 'del') { files.delete(norm(m.path)); return; }
  // liveness check from the page (answered between search steps); also reports the engine's memory
  if (m.type === 'ping') { postMessage({ type: 'pong', id: m.id, mem: globalThis._mem ? globalThis._mem.buffer.byteLength : 0 }); return; }
  if (!ready) queue.push(m); else handle(m);
};
