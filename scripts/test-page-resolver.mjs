/**
 * 云端页按需下载的测试
 *
 * 用内存版 IndexedDB 桩 + 假 fetch，验证：
 *  - 本地已缓存时直接命中，不发网络请求
 *  - 未缓存时下载一次、写库、并把页元数据标成已下载（hash/size 补上）
 *  - 同一页并发调用只下载一次
 *  - 下载失败不写库，重试会真的重试
 */
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');

/* ---------- 浏览器环境桩 ---------- */

// 假图床：每次调用记录一次，可按需失败
let fetchCount = 0;
let failNext = 0;
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
globalThis.fetch = async (url) => {
  // downscaleImage 内部也会 fetch(dataURL) 取 blob，那不是网络请求，不能计数
  const isNetwork = !String(url || '').startsWith('data:');
  if (isNetwork) {
    fetchCount += 1;
    if (failNext > 0) {
      failNext -= 1;
      throw new Error('network down');
    }
  }
  const bytes = Buffer.from(PNG_BASE64, 'base64');
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'image/png' },
    blob: async () => ({ type: 'image/png', size: bytes.length }),
    arrayBuffer: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
};

// Web 路径用 FileReader 把 blob 转成 dataURL
globalThis.FileReader = class {
  readAsDataURL() {
    setTimeout(() => {
      this.result = `data:image/png;base64,${PNG_BASE64}`;
      if (this.onload) this.onload();
    }, 0);
  }
};

// 最小 DOM：downscale/thumbnail 只用到 Image 与 canvas
globalThis.Image = class {
  set src(value) {
    this._src = value;
    this.naturalWidth = 1;
    this.naturalHeight = 1;
    if (this.onload) setTimeout(() => this.onload(), 0);
  }
  get src() {
    return this._src;
  }
};
globalThis.document = {
  createElement: () => ({
    width: 0,
    height: 0,
    getContext: () => ({ fillStyle: '', fillRect() {}, drawImage() {} }),
    toDataURL: () => 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQ==',
  }),
};
globalThis.createImageBitmap = async () => ({
  width: 1,
  height: 1,
  close() {},
});

/* ---------- 内存 IndexedDB 桩 ---------- */

const makeDb = () => {
  const stores = { albums: new Map(), pages: new Map(), thumbs: new Map() };
  // 请求对象必须异步回调 onsuccess，albumStore 的 asPromise 靠它 resolve
  const makeRequest = (result) => {
    const request = { result };
    queueMicrotask(() => request.onsuccess && request.onsuccess());
    return request;
  };
  const store = (name) => ({
    get: (key) => makeRequest(stores[name].get(key)),
    put: (value) => {
      stores[name].set(value.id, value);
      return makeRequest(value.id);
    },
    delete: (key) => {
      stores[name].delete(key);
      return makeRequest(undefined);
    },
    getAll: () => makeRequest([...stores[name].values()]),
  });
  const tx = {
    objectStore: store,
    oncomplete: null,
    onerror: null,
    onabort: null,
  };
  return {
    stores,
    transaction: () => {
      setTimeout(() => {
        if (tx.oncomplete) tx.oncomplete();
      }, 0);
      return tx;
    },
  };
};

let passed = 0;
const check = async (name, fn) => {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    console.error(`  ✗ ${name}`);
    console.error(`    ${error.message}`);
    process.exitCode = 1;
  }
};

const { resolvePageImage, __clearInflight } = await import(
  pathToFileURL(path.join(root, 'src/utils/pageResolver.js')).href
);

console.log('云端页按需下载');

await check('本地已有该页时不发网络请求', async () => {
  const db = makeDb();
  db.stores.pages.set('p1', { id: 'p1', albumId: 'a1', dataUrl: 'data:image/jpeg;base64,AAA' });
  fetchCount = 0;
  const result = await resolvePageImage(db, {
    id: 'p1',
    albumId: 'a1',
    source: 'shufa',
    volId: 'v1',
    img: 'p01.jpg',
  });
  assert.equal(result.fromCache, true);
  assert.equal(fetchCount, 0, '命中缓存却发了请求');
});

await check('未缓存时下载一次并写库、补上 hash/size', async () => {
  const db = makeDb();
  db.stores.albums.set('a1', {
    id: 'a1',
    title: 't',
    pages: [
      { id: 'p1', order: 0, source: 'shufa', volId: 'v1', img: 'p01.jpg', hash: '', size: 0 },
    ],
  });
  fetchCount = 0;
  const result = await resolvePageImage(db, {
    id: 'p1',
    albumId: 'a1',
    source: 'shufa',
    volId: 'v1',
    img: 'p01.jpg',
  });
  assert.equal(result.fromCache, false);
  assert.equal(fetchCount, 1, '应该只下载一次');
  assert.ok(db.stores.pages.get('p1'), '图片体没写进 pages store');
  const page = db.stores.albums.get('a1').pages[0];
  assert.notEqual(page.hash, '', '下载后必须补上 hash，否则练习记录无法寻址');
  assert.equal(page.source, 'local', '下载后应标成 local');
});

await check('同一页并发调用只下载一次', async () => {
  const db = makeDb();
  db.stores.albums.set('a2', {
    id: 'a2',
    title: 't',
    pages: [
      { id: 'p2', order: 0, source: 'shufa', volId: 'v2', img: 'p01.jpg', hash: '', size: 0 },
    ],
  });
  __clearInflight();
  fetchCount = 0;
  const page = { id: 'p2', albumId: 'a2', source: 'shufa', volId: 'v2', img: 'p01.jpg' };
  await Promise.all([
    resolvePageImage(db, page),
    resolvePageImage(db, page),
    resolvePageImage(db, page),
  ]);
  assert.equal(fetchCount, 1, `并发三次却下载了 ${fetchCount} 次`);
});

await check('下载失败不写库，重试会重新请求', async () => {
  const db = makeDb();
  db.stores.albums.set('a3', {
    id: 'a3',
    title: 't',
    pages: [
      { id: 'p3', order: 0, source: 'shufa', volId: 'v3', img: 'p01.jpg', hash: '', size: 0 },
    ],
  });
  __clearInflight();
  fetchCount = 0;
  failNext = 1;
  const page = { id: 'p3', albumId: 'a3', source: 'shufa', volId: 'v3', img: 'p01.jpg' };
  await assert.rejects(() => resolvePageImage(db, page), '下载失败应该抛错');
  assert.equal(db.stores.pages.has('p3'), false, '失败不该写进 pages store');
  const retry = await resolvePageImage(db, page);
  assert.equal(retry.fromCache, false);
  assert.equal(fetchCount, 2, '重试应该真的重新请求');
  assert.ok(db.stores.pages.get('p3'), '重试成功后应写库');
});

await check('非云端页且无本地图片时明确报错', async () => {
  const db = makeDb();
  await assert.rejects(
    () => resolvePageImage(db, { id: 'p4', albumId: 'a4', source: 'local' }),
    /没有图片/,
  );
});

console.log(`\n${passed} passed`);
