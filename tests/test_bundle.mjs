// 真实打包文件的离线初始化烟雾测试：所有 HTTP 都由本地假宿主拒绝。
import assert from 'node:assert/strict';
import { createHash, createCipheriv, publicEncrypt, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { deflateSync, inflateSync } from 'node:zlib';

test('真实 17 源打包文件在无网络、冻结宿主下完成一次聚合初始化', async () => {
  const timers = new Set();
  const nativeTimers = {
    setTimeout(fn, delay, ...args) {
      const timer = setTimeout(() => { timers.delete(timer); fn(...args); }, delay);
      timers.add(timer);
      return timer;
    },
    clearTimeout(timer) { clearTimeout(timer); timers.delete(timer); },
  };
  const events = [];
  const requests = [];
  let handler;
  const utils = {
    buffer: {
      from: (data, encoding) => Buffer.from(data, encoding),
      bufToString: (data, encoding) => Buffer.from(data).toString(encoding),
    },
    crypto: {
      md5: data => createHash('md5').update(data).digest('hex'),
      randomBytes,
      aesEncrypt(data, mode, key, iv) {
        const cipher = createCipheriv(mode, Buffer.from(key), iv ? Buffer.from(iv) : null);
        return Buffer.concat([cipher.update(Buffer.from(data)), cipher.final()]);
      },
      rsaEncrypt: (data, key) => publicEncrypt(key, Buffer.from(data)),
    },
    zlib: {
      inflate: data => Promise.resolve(inflateSync(data)),
      deflate: data => Promise.resolve(deflateSync(data)),
    },
  };
  const context = vm.createContext({
    ...nativeTimers,
    console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    URL,
    btoa: data => Buffer.from(data, 'binary').toString('base64'),
    atob: data => Buffer.from(data, 'base64').toString('binary'),
    __LX_ALLINONE_CONFIG__: {
      initTimeoutMs: 60, attemptTimeoutMs: 80, totalTimeoutMs: 120,
      maxParallel: 2, verifyAudio: true,
    },
    lx: {
      version: '2.0.0', env: 'mobile',
      EVENT_NAMES: { request: 'request', inited: 'inited', updateAlert: 'updateAlert' },
      currentScriptInfo: { name: 'v200dd 全音源聚合', version: '1.0.0' },
      utils,
      on(event, callback) {
        assert.equal(event, 'request');
        assert.equal(handler, undefined, '只允许聚合入口注册宿主处理器');
        handler = callback;
        return Promise.resolve();
      },
      send(event, data) { events.push({ event, data }); return Promise.resolve(); },
      request(url, options, callback) {
        requests.push({ url, method: options.method });
        const timer = nativeTimers.setTimeout(() => callback(new Error('offline fixture: network disabled')), 0);
        return () => nativeTimers.clearTimeout(timer);
      },
    },
  });
  const script = readFileSync(new URL('../allinone/latest.js', import.meta.url), 'utf8');
  try {
    // 与移动端保持相同的关键限制：宿主全局不可写，不允许动态执行 JS。
    vm.runInContext(`
      globalThis.eval = () => { throw new Error('eval disabled'); };
      globalThis.Function = () => { throw new Error('Function disabled'); };
      for (const key of ['lx', 'console', 'Promise', 'setTimeout', 'clearTimeout']) {
        const value = globalThis[key];
        Object.defineProperty(globalThis, key, { value, writable: false, configurable: false });
      }
      Object.freeze(globalThis.lx);
    `, context);
    new vm.Script(script, { filename: 'allinone/latest.js' }).runInContext(context, { timeout: 2000 });
    await new Promise(resolve => setTimeout(resolve, 150));
    const initialized = events.filter(entry => entry.event === 'inited');
    assert.equal(initialized.length, 1);
    assert.ok(Object.keys(initialized[0].data.sources).length > 0);
    assert.equal(typeof handler, 'function');
    assert.ok(requests.length > 0, '确认上游初始化请求全部经过假宿主');
    assert.equal(events.some(entry => entry.event === 'updateAlert'), false);
  } finally {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  }
});
