/**
 * 备份/恢复回归测试：exportBackup / importBackup / summarizeImported。
 *
 * 用内存 IndexedDB mock 跑真实模块（与 test-segment-version.mjs 同一套思路）。
 * 运行：node scripts/test-backup.mjs
 */
import assert from 'node:assert/strict';
import {
  BACKUP_VERSION,
  exportBackup,
  importBackup,
  summarizeImported,
  backupFileName,
} from '../src/utils/backup.js';

let passed = 0;
const check = async (name, fn) => {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    console.log(`FAIL  ${name} — ${error.message}`);
    process.exitCode = 1;
  }
};

/** 全 store 内存库：get/put/getAll + 事务完成事件（getAll 是 backup 读路径） */
const createFakeDb = (initial = {}) => {
  const stores = {};
  for (const name of [
    'albums',
    'pages',
    'thumbs',
    'meta',
    'segmentations',
    'segmentationSettings',
    'practiceRecords',
    'practiceDaily',
  ]) {
    stores[name] = new Map(Object.entries(initial[name] || {}));
  }
  const makeRequest = (result) => {
    const request = { result };
    queueMicrotask(() => request.onsuccess && request.onsuccess());
    return request;
  };
  const makeStore = (name) => {
    const map = stores[name];
    return {
      get: (key) => makeRequest(map.get(key)),
      put: (value) => {
        map.set(value.id, value);
        return makeRequest(value.id);
      },
      getAll: () => makeRequest([...map.values()]),
    };
  };
  return {
    stores,
    objectStoreNames: { contains: (name) => name in stores },
    transaction: (names) => {
      const tx = {
        oncomplete: null,
        onerror: null,
        onabort: null,
        objectStore: (name) => makeStore(name),
      };
      setTimeout(() => tx.oncomplete && tx.oncomplete(), 0);
      void names;
      return tx;
    },
  };
};

const album = { id: 'a1', title: '测试帖', pages: [{ id: 'p1', hash: 'h1' }] };
const page = { id: 'p1', albumId: 'a1', dataUrl: 'data:image/png;base64,AAAA' };
const segmentation = { id: 'h1:vertical:free', boxes: [{ x: 0, y: 0, width: 1, height: 1 }] };
const practice = { id: 'h1:0', imageHash: 'h1', index: 0, count: 3 };

const fullDb = () =>
  createFakeDb({
    albums: { a1: album },
    pages: { p1: page },
    segmentations: { [segmentation.id]: segmentation },
    practiceRecords: { [practice.id]: practice },
  });

await check('导出包含全部非空 store 与版本信息', async () => {
  const json = await exportBackup(fullDb());
  const parsed = JSON.parse(json);
  assert.equal(parsed.app, 'calligraphy-app');
  assert.equal(parsed.backupVersion, BACKUP_VERSION);
  assert.equal(typeof parsed.exportedAt, 'string');
  // 空 store 也以空数组形式出现在备份里，这里断言 4 张非空表的记录都在
  for (const name of ['albums', 'pages', 'segmentations', 'practiceRecords']) {
    assert.ok(Array.isArray(parsed.stores[name]), `stores.${name}`);
  }
  assert.equal(parsed.stores.albums.length, 1);
  assert.equal(parsed.stores.pages[0].dataUrl, page.dataUrl);
});

await check('导入空库：全部记录恢复成功，摘要正确', async () => {
  const json = await exportBackup(fullDb());
  const target = createFakeDb();
  const { imported } = await importBackup(target, json);
  assert.equal(imported.albums, 1);
  assert.equal(imported.pages, 1);
  assert.equal(imported.segmentations, 1);
  assert.equal(imported.practiceRecords, 1);
  assert.deepEqual(target.stores.albums.get('a1'), album);
  assert.equal(target.stores.pages.get('p1').dataUrl, page.dataUrl);
  assert.equal(target.stores.practiceRecords.get('h1:0').count, 3);
  assert.equal(summarizeImported(imported), '1本字帖、1页原图、1条切分、1条练习记录');
});

await check('重复导入幂等：同 id 一律跳过（本地优先）', async () => {
  const json = await exportBackup(fullDb());
  const target = createFakeDb();
  await importBackup(target, json);
  const { imported, skipped } = await importBackup(target, json);
  for (const name of Object.keys(imported)) assert.equal(imported[name], 0, name);
  assert.equal(skipped.albums, 1);
  assert.equal(skipped.pages, 1);
});

await check('同 id 冲突保留本地版本，不被备份覆盖', async () => {
  const json = await exportBackup(fullDb());
  const localPractice = { id: 'h1:0', imageHash: 'h1', index: 0, count: 99 };
  const target = createFakeDb({ practiceRecords: { 'h1:0': localPractice } });
  const { imported, skipped } = await importBackup(target, json);
  assert.equal(imported.practiceRecords, 0);
  assert.equal(skipped.practiceRecords, 1);
  assert.equal(target.stores.practiceRecords.get('h1:0').count, 99);
});

await check('非法文件给出可读错误（坏 JSON / 非本应用 / 未来版本）', async () => {
  const target = createFakeDb();
  await assert.rejects(importBackup(target, '{oops'), /不是有效的 JSON/);
  await assert.rejects(
    importBackup(target, JSON.stringify({ app: 'other', stores: {} })),
    /不是本应用导出的备份/,
  );
  await assert.rejects(
    importBackup(
      target,
      JSON.stringify({ app: 'calligraphy-app', backupVersion: BACKUP_VERSION + 1, stores: {} }),
    ),
    /更新版本/,
  );
});

await check('缺 id 的脏数据在导出时被剔除，导入不产生坏记录', async () => {
  const dirty = createFakeDb({ albums: { a1: album }, pages: { bad: { dataUrl: 'x' } } });
  const json = await exportBackup(dirty);
  assert.equal(JSON.parse(json).stores.pages.length, 0, '缺 id 的页不应导出');
});

await check('文件名带日期且按 yyyymmdd 格式', () => {
  assert.equal(backupFileName(new Date('2026-12-01T12:00:00')), '书法临摹备份-20261201.json');
});

await check('pages store 的 Blob 原图导出为 dataUrl 字符串（JSON 可序列化）', async () => {
  const dataUrl = 'data:image/png;base64,iVBORw0KGgo=';
  const { PAGE_STORE, createAlbum } = await import('../src/utils/albumStore.js');
  const db = createFakeDb();
  const album = await createAlbum(db, { pages: [{ dataUrl, size: 8, thumb: '' }], now: 1 });
  const json = await exportBackup(db);
  const parsed = JSON.parse(json);
  const record = parsed.stores[PAGE_STORE][0];
  assert.equal(record.dataUrl, dataUrl, '应转回 dataUrl');
  assert.equal('blob' in record, false, 'Blob 不可序列化，不应出现在备份里');
  // 导入到另一个库后按 dataUrl 旧格式落库，readPage 惰性迁移回 Blob
  const target = createFakeDb();
  await importBackup(target, json);
  const { readPage } = await import('../src/utils/albumStore.js');
  const page = await readPage(target, album.pages[0].id);
  assert.equal(page.dataUrl, dataUrl);
});

await check('备份内容一致时摘要提示没有新数据', async () => {
  const json = await exportBackup(fullDb());
  const target = createFakeDb();
  await importBackup(target, json);
  const { imported } = await importBackup(target, json);
  assert.match(summarizeImported(imported), /没有需要导入的新数据/);
});

console.log(`\n${passed} 项通过`);
