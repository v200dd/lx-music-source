import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

// 只执行这里定义的假音源；HTTP mock 不创建 socket，也不读取真实音源。
const runtimePath = new URL('../allinone/runtime.js', import.meta.url);
const providerMarker = '/*__LX_PROVIDERS__*/';
const defaultsMarker = '/*__LX_DEFAULTS__*/';
const testOptions = { timeout: 3000 };
const defaults = {
  initTimeoutMs: 60,
  attemptTimeoutMs: 100,
  totalTimeoutMs: 500,
  hedgeDelayMs: 15,
  maxParallel: 1,
  cooldownMs: 120,
  failureThreshold: 2,
  cacheTtlMs: 60,
  maxCacheEntries: 8,
  maxConcurrentHttp: 6,
  disabledProviders: [],
  preferredProviders: [],
  verifyAudio: false,
  debug: false,
};

const copy = (value) => JSON.parse(JSON.stringify(value));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function within(promise, ms, description) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error(`${description} (${ms} ms)`);
          error.code = 'ERR_AGGREGATE_TEST_TIMEOUT';
          reject(error);
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitFor(predicate, description, timeoutMs = 700) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, description);
    await pause(2);
  }
}

function event(id = '1', overrides = {}) {
  return {
    source: 'wy',
    action: 'musicUrl',
    info: {
      type: '128k',
      musicInfo: { id, songmid: id, name: 'X', singer: 'Y' },
    },
    ...overrides,
  };
}

function musicSource(qualitys = ['128k']) {
  return { name: 'Fake music', type: 'music', actions: ['musicUrl'], qualitys };
}

function provider(id, options = {}) {
  return {
    id,
    info: { name: id.toUpperCase(), version: '1', description: '', author: '' },
    rawScript: `// original fake provider ${id}\n`,
    sources: { wy: musicSource() },
    mode: 'value',
    value: `https://audio.invalid/${id}.mp3`,
    ...options,
  };
}

// 此函数被序列化后放入 vm；不依赖测试文件的闭包或 runtime 私有导出。
function runFakeProvider(scope, options) {
  const { lx, setTimeout, setInterval, clearInterval } = scope;
  const state = globalThis.__aggregateTest;
  const { id } = options;
  state.started.push(id);
  state.scriptInfos[id] = JSON.parse(JSON.stringify(lx.currentScriptInfo));
  if (options.initError) throw new Error(`${id}: initialization failed`);

  const registration = lx.on(lx.EVENT_NAMES.request, (input) => {
    // runtime 可以每次重建实例，响应序列应按测试内的源调用次数推进。
    const index = state.providerCalls[id] ?? 0;
    state.providerCalls[id] = index + 1;
    const behavior = options.responses
      ? options.responses[Math.min(index, options.responses.length - 1)]
      : options;
    state.calls.push({ id, event: input, before: JSON.parse(JSON.stringify(input)) });
    if (behavior.mutate) {
      input.source = 'changed';
      input.action = 'changed';
      input.info.type = 'changed';
      input.info.musicInfo.id = 'changed';
      input.info.musicInfo.name = 'changed';
      input.info.musicInfo.meta.artists[0].name = 'changed';
      input.info.musicInfo.meta.tags.push('changed');
    }
    if (behavior.mode === 'throw') throw new Error(`${id}: sync failure`);
    if (behavior.mode === 'reject') return Promise.reject(new Error(`${id}: failure`));
    if (behavior.mode === 'reject-plain') return Promise.reject(behavior.reason);
    if (behavior.mode === 'hang') return new Promise(() => {});

    if (behavior.mode === 'interval') {
      return new Promise((resolve) => {
        let ticks = 0;
        const token = setInterval((label) => {
          ticks += 1;
          state.intervalTicks.push({ id, tick: ticks, label });
          if (ticks === 3) {
            clearInterval(token);
            // 延迟 resolve：若 clearInterval 只取消旧 handle，额外 tick 会在实例销毁前暴露。
            setTimeout(() => {
              state.intervalSnapshots.push({ id, ticks });
              resolve(behavior.value);
            }, 25);
          }
        }, 4, `${id}:tick`);
        state.intervalTokens.push({ id, token });
      });
    }

    if (behavior.mode.startsWith('network')) {
      return new Promise((resolve, reject) => {
        const request = (ordinal) => lx.request(
          `https://aggregate-mock.invalid/${id}/${input.info.musicInfo.songmid}/${ordinal}`,
          { method: 'GET', headers: { 'x-test-provider': id } },
          (error, response, body) => {
            state.callbacks.push({ id, ordinal, body });
            if (!error && behavior.mode === 'network-async-reject') {
              return (async () => { await 0; throw new Error(`${id}: async callback failure`); })();
            }
            if (behavior.mode !== 'network') return;
            if (error) return reject(error);
            try {
              const payload = typeof response.body === 'string'
                ? JSON.parse(response.body) : response.body;
              resolve(payload.url);
            } catch (cause) {
              reject(cause);
            }
          },
        );
        for (let ordinal = 0; ordinal < (behavior.requests ?? 1); ordinal += 1) {
          request(ordinal);
        }
        if (behavior.lateNetworkMs) {
          setTimeout(() => {
            state.timerTicks.push(`${id}:timeout`);
            request('late-timeout');
          }, behavior.lateNetworkMs);
          setInterval(() => {
            state.timerTicks.push(`${id}:interval`);
            request('late-interval');
          }, behavior.lateNetworkMs);
        }
        if (behavior.mode === 'network-reject') {
          setTimeout(() => reject(new Error(`${id}: failure`)), behavior.delayMs ?? 5);
        }
      });
    }

    if (behavior.delayMs) {
      return new Promise((resolve) => setTimeout(() => resolve(behavior.value), behavior.delayMs));
    }
    return Promise.resolve(behavior.value);
  });

  if (options.initHang) return new Promise(() => {});
  const initialize = () => {
    const payload = {
      status: !options.initFailure,
      sources: options.sources,
      ...(options.initFailure ? { error: `${id}: unavailable` } : {}),
    };
    const sent = lx.send(lx.EVENT_NAMES.inited, payload);
    if (options.repeatInit) lx.send(lx.EVENT_NAMES.inited, payload);
    return sent;
  };
  if (options.inspectMobileScope) {
    state.mobileScopes.push({ id, scope, registration });
    return registration.then(() => {
      state.onResolved.push(id);
      return initialize();
    });
  }
  if (options.initDelayMs) {
    return new Promise((resolve) => setTimeout(() => resolve(initialize()), options.initDelayMs));
  }
  return Promise.resolve().then(initialize);
}

function definitionLiteral(spec) {
  const { id, info, rawScript, ...options } = spec;
  return `{
    id: ${JSON.stringify(id)},
    info: ${JSON.stringify(info)},
    rawScript: ${JSON.stringify(rawScript)},
    run(scope) { return (${runFakeProvider.toString()})(scope, ${JSON.stringify({ id, ...options })}); }
  }`;
}

async function fixture(t, providers, options = {}) {
  const template = await readFile(runtimePath, 'utf8');
  assert.equal(template.split(providerMarker).length, 2, '模板必须有唯一 providers 标记');
  assert.equal(template.split(defaultsMarker).length, 2, '模板必须有唯一 defaults 标记');
  const config = { ...defaults, ...options.defaults };
  const effectiveConfig = { ...config, ...options.config };
  const state = {
    started: [], scriptInfos: {}, calls: [], callbacks: [], timerTicks: [], providerCalls: {},
    mobileScopes: [], onResolved: [], intervalTicks: [], intervalSnapshots: [], intervalTokens: [],
  };
  const registrations = [];
  const sent = [];
  const http = [];
  const timers = new Set();
  const intervals = new Set();
  let resolveReady;
  const ready = new Promise((resolve) => { resolveReady = resolve; });

  const trackedSetTimeout = (callback, delay, ...args) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      callback(...args);
    }, delay);
    timers.add(timer);
    return timer;
  };
  const trackedClearTimeout = (timer) => {
    timers.delete(timer);
    clearTimeout(timer);
  };
  const trackedSetInterval = (callback, delay, ...args) => {
    const timer = setInterval(callback, delay, ...args);
    intervals.add(timer);
    return timer;
  };
  const trackedClearInterval = (timer) => {
    intervals.delete(timer);
    clearInterval(timer);
  };

  const lx = {
    version: '2',
    env: options.frozenMobileRoot ? 'mobile' : 'desktop',
    EVENT_NAMES: { request: 'request', inited: 'inited', updateAlert: 'updateAlert' },
    utils: {},
    on(name, handler) { registrations.push({ name, handler }); },
    send(name, data) {
      sent.push({ name, data });
      if (name === 'inited') resolveReady(data);
      return Promise.resolve();
    },
    request(url, opts, callback) {
      assert.equal(typeof callback, 'function', 'HTTP mock 使用 lx.request 的回调协议');
      const record = {
        url, opts, cancelled: false, completed: false, cancelCalls: 0,
        respond(body = { url: 'https://audio.invalid/mock.mp3' }, {
          force = false,
          statusCode = 200,
          headers = { 'content-type': 'application/json' },
          error = null,
        } = {}) {
          if (!force && (record.cancelled || record.completed)) return;
          record.completed = true;
          // LX 的第三参数与 response.body 保持一致，兼容两种常见读取方式。
          callback(error, {
            statusCode,
            statusMessage: 'OK',
            headers,
            body,
          }, body);
        },
      };
      http.push(record);
      const cancel = () => {
        record.cancelled = true;
        record.cancelCalls += 1;
      };
      // LX 实际返回取消函数；别名仅让 mock 同时兼容包装句柄。
      cancel.abort = cancel;
      cancel.cancel = cancel;
      return cancel;
    },
  };
  const sandbox = {
    lx,
    __aggregateTest: state,
    ...(options.config === undefined ? {} : { __LX_ALLINONE_CONFIG__: options.config }),
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    setInterval: trackedSetInterval,
    clearInterval: trackedClearInterval,
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
    URL,
    URLSearchParams,
  };
  const context = vm.createContext(sandbox);
  if (options.frozenMobileRoot) {
    // 不能只冻结 contextified sandbox：Node 的 global proxy 仍可能报告为未冻结。
    const mobileRoot = { ...sandbox, Promise: vm.runInContext('Promise', context) };
    for (const alias of ['globalThis', 'window', 'self', 'global']) mobileRoot[alias] = mobileRoot;
    Object.freeze(mobileRoot);
    Object.defineProperty(sandbox, 'globalThis', { value: mobileRoot, writable: false });
    assert.equal(vm.runInContext('Object.isFrozen(globalThis)', context), true);
  }
  t.after(() => {
    for (const timer of timers) clearTimeout(timer);
    for (const timer of intervals) clearInterval(timer);
  });

  const script = template
    .replace(defaultsMarker, () => JSON.stringify(config))
    .replace(providerMarker, () => providers.map(definitionLiteral).join(',\n'));
  new vm.Script(script, { filename: 'aggregate-under-test.js' })
    .runInContext(context, { timeout: 1000 });
  const inited = await within(ready, effectiveConfig.initTimeoutMs + 700, '未收到宿主 inited');
  // send(inited) 后的初始化微任务也要完成，不能同步读取注册表。
  await Promise.resolve();
  await Promise.resolve();
  const requests = registrations.filter(({ name }) => name === 'request');
  assert.equal(requests.length, 1, '宿主只能注册一个 request handler');
  return {
    state, registrations, sent, http, inited,
    request(input = event()) {
      const result = requests[0].handler(input);
      assert.equal(typeof result?.then, 'function', 'request handler 必须返回 Promise');
      return result;
    },
    activeHttp() { return http.filter((record) => !record.cancelled && !record.completed); },
  };
}

const callIds = (subject) => subject.state.calls.map(({ id }) => id);
const hasMessage = (error) => error?.code !== 'ERR_AGGREGATE_TEST_TIMEOUT'
  && typeof error?.message === 'string' && error.message.length > 0;
const observe = (promise) => { promise.catch(() => {}); return promise; };

test('只向宿主注册一次 request、发送一次 inited，并合并平台与音质', testOptions, async (t) => {
  const subject = await fixture(t, [
    provider('a', {
      sources: { wy: musicSource(['128k', '320k']), tx: musicSource() },
      initDelayMs: 5,
      repeatInit: true,
    }),
    provider('b', {
      sources: { wy: musicSource(['320k', 'flac']), kg: musicSource(['flac24bit']) },
      initDelayMs: 15,
      repeatInit: true,
    }),
  ]);
  await pause(20);
  assert.equal(subject.sent.filter(({ name }) => name === 'inited').length, 1);
  assert.equal(subject.registrations.filter(({ name }) => name === 'request').length, 1);
  assert.equal(subject.inited.status, true);
  const sources = copy(subject.inited.sources);
  assert.deepEqual(Object.keys(sources).sort(), ['kg', 'tx', 'wy']);
  assert.deepEqual([...sources.wy.qualitys].sort(), ['128k', '320k', 'flac']);
  assert.deepEqual(sources.kg.qualitys, ['flac24bit']);
  assert.deepEqual(sources.tx.qualitys, ['128k']);
  for (const source of Object.values(sources)) {
    assert.equal(source.type, 'music');
    assert.deepEqual(source.actions, ['musicUrl']);
  }
  assert.equal(await subject.request(), 'https://audio.invalid/a.mp3');
});

test('一个音源初始化抛错或报告失败，不拖累其他音源', testOptions, async (t) => {
  for (const failure of [{ initError: true }, { initFailure: true }]) {
    await t.test(JSON.stringify(failure), async (st) => {
      const subject = await fixture(st, [
        provider('bad', { ...failure, sources: { tx: musicSource() } }),
        provider('good'),
      ]);
      assert.equal(subject.inited.status, true);
      assert.deepEqual(Object.keys(subject.inited.sources), ['wy']);
      assert.equal(await subject.request(), 'https://audio.invalid/good.mp3');
      assert.deepEqual(callIds(subject), ['good']);
    });
  }
});

test('未完成初始化的音源受 initTimeoutMs 限制', testOptions, async (t) => {
  const started = Date.now();
  const subject = await fixture(t, [
    provider('silent', { initHang: true }),
    provider('good'),
  ], { config: { initTimeoutMs: 25 } });
  assert.ok(Date.now() - started < 600, '初始化不能无限等待未就绪的音源');
  assert.equal(await subject.request(), 'https://audio.invalid/good.mp3');
  assert.deepEqual(callIds(subject), ['good']);
});

test('主音源同步或异步失败后按顺序 fallback', testOptions, async (t) => {
  for (const mode of ['throw', 'reject']) {
    await t.test(mode, async (st) => {
      const subject = await fixture(st, [provider('a', { mode }), provider('b')], {
        config: { preferredProviders: ['a', 'b'] },
      });
      assert.equal(await subject.request(), 'https://audio.invalid/b.mp3');
      assert.deepEqual(callIds(subject), ['a', 'b']);
    });
  }
});

test('无拒绝原因或拒绝原因是假值时也会换源，缓存只保存有效地址', testOptions, async (t) => {
  for (const reason of [undefined, null, false, 0, '']) {
    await t.test(String(reason), async (st) => {
      const subject = await fixture(st, [provider('a', { mode: 'reject-plain', reason }), provider('b')], {
        config: { preferredProviders: ['a', 'b'], cacheTtlMs: 1000 },
      });
      assert.equal(await subject.request(), 'https://audio.invalid/b.mp3');
      assert.equal(await subject.request(), 'https://audio.invalid/b.mp3');
      assert.deepEqual(callIds(subject), ['a', 'b']);
    });
  }
});

test('异步 HTTP 回调拒绝后立即换源，不等待单源超时', testOptions, async (t) => {
  const subject = await fixture(t, [
    provider('a', { mode: 'network-async-reject', requests: 2 }),
    provider('b'),
  ], { config: { preferredProviders: ['a', 'b'], attemptTimeoutMs: 1500, totalTimeoutMs: 2400 } });
  const result = observe(subject.request());
  await waitFor(() => subject.http.length === 2, '主源应发起两个 HTTP 请求');
  subject.http[0].respond();
  assert.equal(await within(result, 700, '异步回调失败后应立即换源'), 'https://audio.invalid/b.mp3');
  assert.deepEqual(callIds(subject), ['a', 'b']);
  assert.equal(subject.http[1].cancelCalls, 1);
  assert.equal(subject.activeHttp().length, 0);
});

test('不支持的平台、音质或 action 明确拒绝且不调用音源', testOptions, async (t) => {
  const subject = await fixture(t, [provider('a')]);
  for (const input of [
    event('unsupported-platform', { source: 'kg' }),
    event('unsupported-quality', {
      info: { type: 'flac', musicInfo: { id: '2', songmid: '2', name: 'X', singer: 'Y' } },
    }),
    event('unsupported-action', { action: 'lyric' }),
  ]) {
    await assert.rejects(() => subject.request(input), hasMessage);
  }
  assert.deepEqual(callIds(subject), []);
});

test('平台或音质不匹配的音源被跳过，只调用支持该请求的音源', testOptions, async (t) => {
  const subject = await fixture(t, [
    provider('wrong-platform', { sources: { tx: musicSource(['flac']) } }),
    provider('wrong-quality'),
    provider('right', { sources: { wy: musicSource(['flac']) } }),
  ]);
  const input = event();
  input.info.type = 'flac';
  assert.equal(await subject.request(input), 'https://audio.invalid/right.mp3');
  assert.deepEqual(callIds(subject), ['right']);
});

test('空返回值、非字符串与非 HTTP(S) URL 都会触发 fallback', testOptions, async (t) => {
  for (const value of [
    '', '   ', null, undefined, false, 42, { url: 'https://audio.invalid/object.mp3' },
    'file:///tmp/song.mp3', 'javascript:alert(1)', 'ftp://audio.invalid/song.mp3',
    '//audio.invalid/song.mp3', 'https://',
  ]) {
    await t.test(String(value), async (st) => {
      const subject = await fixture(st, [provider('a', { value }), provider('b')]);
      assert.equal(await subject.request(), 'https://audio.invalid/b.mp3');
      assert.deepEqual(callIds(subject), ['a', 'b']);
    });
  }
});

test('有效 http URL 同样可返回', testOptions, async (t) => {
  const url = 'http://audio.invalid/song.mp3?token=fake';
  const subject = await fixture(t, [provider('a', { value: url })]);
  assert.equal(await subject.request(), url);
});

test('HEAD 音频验证失败会换源，仅接受 200/206 的音频 Content-Type', testOptions, async (t) => {
  const cases = [
    {
      name: '404 即使声明 audio/mpeg 也换源',
      rejected: { statusCode: 404, headers: { 'content-type': 'audio/mpeg' } },
      accepted: { statusCode: 200, headers: { 'content-type': 'audio/mpeg' } },
    },
    {
      name: '200 HTML 错误页换源，接受 206 audio/ogg',
      rejected: { statusCode: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
      accepted: { statusCode: 206, headers: { 'Content-Type': 'audio/ogg' } },
    },
    {
      name: '200 JSON 换源，接受 application/octet-stream',
      rejected: { statusCode: 200, headers: { 'content-type': 'application/json' } },
      accepted: { statusCode: 200, headers: { 'content-type': 'application/octet-stream' } },
    },
    {
      name: '206 text/plain 换源，接受 application/ogg',
      rejected: { statusCode: 206, headers: { 'content-type': 'text/plain' } },
      accepted: { statusCode: 206, headers: { 'content-type': 'application/ogg' } },
    },
    {
      name: '缺少 Content-Type 换源，接受带参数的 Audio/FLAC',
      rejected: { statusCode: 200, headers: {} },
      accepted: { statusCode: 200, headers: { 'CONTENT-TYPE': 'Audio/FLAC; charset=binary' } },
    },
    {
      name: 'text/plain 参数含 audio/mpeg 不能冒充音频 MIME',
      rejected: { statusCode: 200, headers: { 'content-type': 'text/plain; filename=audio/mpeg' } },
      accepted: { statusCode: 200, headers: { 'content-type': 'audio/mpeg' } },
    },
  ];
  for (const item of cases) {
    await t.test(item.name, async (st) => {
      const subject = await fixture(st, [provider('a'), provider('b')], {
        config: { verifyAudio: true, preferredProviders: ['a', 'b'], attemptTimeoutMs: 250 },
      });
      let settled = false;
      const result = observe(subject.request());
      result.then(() => { settled = true; }, () => { settled = true; });
      await waitFor(() => subject.http.length > 0 || settled, '候选 URL 应先发起 HEAD 验证');
      assert.equal(settled, false, 'HEAD 未通过之前不能返回候选 URL');
      assert.equal(subject.http.length, 1);
      assert.equal(subject.http[0].url, 'https://audio.invalid/a.mp3');
      assert.equal(subject.http[0].opts.method, 'HEAD');
      assert.deepEqual(callIds(subject), ['a']);
      subject.http[0].respond('', item.rejected);

      await waitFor(() => subject.http.length > 1 || settled, 'HEAD 验证失败后应换源');
      assert.equal(settled, false, `不应接受失败的 HEAD 响应：${item.name}`);
      assert.equal(subject.http.length, 2);
      assert.equal(subject.http[1].url, 'https://audio.invalid/b.mp3');
      assert.equal(subject.http[1].opts.method, 'HEAD');
      assert.deepEqual(callIds(subject), ['a', 'b']);
      subject.http[1].respond('', item.accepted);
      assert.equal(await within(result, 650, 'HEAD 验证完成后未返回 URL'), 'https://audio.invalid/b.mp3');
      assert.ok(subject.http.every(({ opts, completed }) => opts.method === 'HEAD' && completed));
      assert.equal(subject.activeHttp().length, 0);
    });
  }
});

test('冻结 mobile 全局下 scope 独立、on 返回 Promise，interval 多次 tick 后可取消', testOptions, async (t) => {
  const subject = await fixture(t, [
    provider('a', { mode: 'interval', inspectMobileScope: true }),
    provider('b', { mode: 'interval', inspectMobileScope: true, sources: { tx: musicSource() } }),
  ], { frozenMobileRoot: true, config: { attemptTimeoutMs: 250 } });
  assert.equal(subject.inited.status, true);
  assert.deepEqual(subject.state.onResolved, ['a', 'b'], '每个 on() 的 Promise 都应正常 resolve');
  assert.equal(subject.state.mobileScopes.length, 2);
  const scopes = subject.state.mobileScopes.map(({ scope }) => scope);
  const root = Object.getPrototypeOf(scopes[0]);
  assert.equal(Object.isFrozen(root), true);
  assert.equal(root.lx.env, 'mobile');
  assert.notEqual(scopes[0], scopes[1]);
  for (const { scope, registration } of subject.state.mobileScopes) {
    assert.equal(Object.getPrototypeOf(scope), root);
    for (const method of ['then', 'catch', 'finally']) {
      assert.equal(typeof registration[method], 'function', `on() 应返回含 ${method} 的 Promise`);
    }
    for (const key of [
      'console', 'Promise', 'lx', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
      'globalThis', 'window', 'self', 'global',
    ]) {
      assert.equal(Object.getOwnPropertyDescriptor(root, key).writable, false, `${key} 根属性应只读`);
      const descriptor = Object.getOwnPropertyDescriptor(scope, key);
      assert.ok(descriptor, `${key} 必须是每源 scope 的独立属性`);
      assert.equal(descriptor.writable, true, `${key} 遮蔽属性应可写`);
    }
    for (const alias of ['globalThis', 'window', 'self', 'global']) assert.equal(scope[alias], scope);
    for (const key of ['console', 'Promise', 'lx', 'setTimeout', 'setInterval']) {
      assert.notEqual(scope[key], root[key], `${key} 不应复用冻结根对象的属性`);
    }
  }
  assert.notEqual(scopes[0].lx, scopes[1].lx);
  assert.notEqual(scopes[0].console, scopes[1].console);
  assert.notEqual(scopes[0].Promise, scopes[1].Promise);
  assert.equal(await subject.request(), 'https://audio.invalid/a.mp3');
  assert.equal(await subject.request(event('mobile-tx', { source: 'tx' })), 'https://audio.invalid/b.mp3');
  assert.deepEqual(copy(subject.state.intervalSnapshots), [{ id: 'a', ticks: 3 }, { id: 'b', ticks: 3 }]);
  assert.deepEqual(copy(subject.state.intervalTicks), ['a', 'b'].flatMap((id) => [1, 2, 3]
    .map((tick) => ({ id, tick, label: `${id}:tick` }))));
  assert.equal(subject.state.intervalTokens.length, 2);
  assert.ok(subject.state.intervalTokens.every(({ token }) => token !== null && token !== undefined));
  assert.notEqual(subject.state.intervalTokens[0].token, subject.state.intervalTokens[1].token);
  await pause(20);
  assert.equal(subject.state.intervalTicks.length, 6, 'clearInterval 后不能出现额外 tick');
  assert.equal(subject.http.length, 0);
  assert.equal(subject.sent.filter(({ name }) => name === 'inited').length, 1);
});

test('单源 attemptTimeoutMs 到期后切换下一音源', testOptions, async (t) => {
  const subject = await fixture(t, [provider('a', { mode: 'hang' }), provider('b')], {
    config: { attemptTimeoutMs: 30, totalTimeoutMs: 300, preferredProviders: ['a', 'b'] },
  });
  assert.equal(await within(subject.request(), 650, '单源超时没有结束'), 'https://audio.invalid/b.mp3');
  assert.deepEqual(callIds(subject), ['a', 'b']);
});

test('唯一音源永不结束时也会明确拒绝', testOptions, async (t) => {
  const subject = await fixture(t, [provider('a', { mode: 'hang' })], {
    config: { attemptTimeoutMs: 25, totalTimeoutMs: 200 },
  });
  await assert.rejects(() => within(subject.request(), 650, '唯一音源超时未结束'), hasMessage);
  assert.deepEqual(callIds(subject), ['a']);
});

test('全局 totalTimeoutMs 优先于更长的单源超时，并取消网络请求', testOptions, async (t) => {
  const subject = await fixture(t, [
    provider('a', { mode: 'network-hang', requests: 3 }),
    provider('b', { mode: 'hang' }),
  ], { config: { attemptTimeoutMs: 800, totalTimeoutMs: 40 } });
  const started = Date.now();
  await assert.rejects(() => within(subject.request(), 650, '全局超时没有结束'), hasMessage);
  assert.ok(Date.now() - started < 450, '不应等到 800 ms 的单源超时');
  assert.equal(subject.http.length, 3);
  assert.ok(subject.http.every(({ cancelled }) => cancelled));
  assert.equal(subject.activeHttp().length, 0);
  await pause(50);
  assert.deepEqual(callIds(subject), ['a'], '全局超时后不能继续启动 fallback');
});

test('失败源全部 HTTP 与定时器被取消，晚到回调不污染下一轮', testOptions, async (t) => {
  const subject = await fixture(t, [
    provider('a', {
      responses: [
        { mode: 'network-reject', requests: 3, delayMs: 5, lateNetworkMs: 25 },
        { mode: 'network' },
      ],
    }),
    provider('b'),
  ], { config: { failureThreshold: 10, preferredProviders: ['a', 'b'] } });
  assert.equal(await subject.request(event('first')), 'https://audio.invalid/b.mp3');
  const old = [...subject.http];
  assert.equal(old.length, 3);
  assert.ok(old.every(({ cancelled }) => cancelled));

  const next = observe(subject.request(event('second')));
  await waitFor(() => subject.http.length === 4, '下一轮应启动自己的 HTTP 请求');
  const fresh = subject.http[3];
  for (const record of old) {
    record.respond({ url: 'https://audio.invalid/stale.mp3' }, { force: true });
  }
  assert.equal(fresh.cancelled, false, '上一轮回调不得取消本轮请求');
  fresh.respond({ url: 'https://audio.invalid/fresh.mp3' });
  assert.equal(await next, 'https://audio.invalid/fresh.mp3');
  await pause(45);
  assert.equal(subject.http.length, 4, '旧 timeout/interval 不得再启动 HTTP');
  assert.deepEqual(subject.state.timerTicks, []);
  assert.deepEqual(callIds(subject), ['a', 'b', 'a']);
  assert.equal(subject.activeHttp().length, 0);
});

test('hedge 赢家完成后取消输家的全部 HTTP，下一轮保持隔离', testOptions, async (t) => {
  const subject = await fixture(t, [
    provider('a', {
      responses: [
        { mode: 'network', requests: 3, lateNetworkMs: 35 },
        { mode: 'network' },
      ],
    }),
    provider('b', { mode: 'network' }),
  ], {
    config: {
      maxParallel: 2, hedgeDelayMs: 10, attemptTimeoutMs: 250,
      preferredProviders: ['a', 'b'], failureThreshold: 10,
    },
  });
  const first = observe(subject.request(event('first')));
  await waitFor(() => subject.http.length === 4, 'hedge 应启动第二个音源');
  const losers = subject.http.filter(({ opts }) => opts.headers['x-test-provider'] === 'a');
  subject.http.find(({ opts }) => opts.headers['x-test-provider'] === 'b')
    .respond({ url: 'https://audio.invalid/winner.mp3' });
  assert.equal(await first, 'https://audio.invalid/winner.mp3');
  assert.equal(losers.length, 3);
  assert.ok(losers.every(({ cancelled }) => cancelled));

  const second = observe(subject.request(event('second')));
  await waitFor(() => subject.http.length === 5, '下一轮应重新启动优先音源');
  const fresh = subject.http[4];
  for (const record of losers) {
    record.respond({ url: 'https://audio.invalid/stale-winner.mp3' }, { force: true });
  }
  assert.equal(fresh.cancelled, false);
  // 同时覆盖 response.body 为 JSON 字符串的真实 LX 回调形态。
  fresh.respond(JSON.stringify({ url: 'https://audio.invalid/second.mp3' }));
  assert.equal(await second, 'https://audio.invalid/second.mp3');
  await pause(50);
  assert.equal(subject.http.length, 5);
  assert.deepEqual(subject.state.timerTicks, []);
  assert.deepEqual(callIds(subject), ['a', 'b', 'a']);
  assert.equal(subject.activeHttp().length, 0);
});

test('HTTP 并发受限，失败后尚未发出的排队请求也被取消', testOptions, async (t) => {
  const subject = await fixture(t, [
    provider('a', { mode: 'network-reject', requests: 4, delayMs: 10 }),
    provider('b'),
  ], { config: { maxConcurrentHttp: 2 } });
  assert.equal(await subject.request(), 'https://audio.invalid/b.mp3');
  await pause(20);
  assert.equal(subject.http.length, 2, '失败源的排队 HTTP 不应继续发往宿主');
  assert.ok(subject.http.every(({ cancelled }) => cancelled));
  assert.equal(subject.activeHttp().length, 0);
});

test('相同请求共享 in-flight 工作，短 TTL 内命中缓存且到期重取', testOptions, async (t) => {
  const subject = await fixture(t, [provider('a', { delayMs: 15 })], {
    config: { cacheTtlMs: 35 },
  });
  const input = event();
  const results = await Promise.all([
    subject.request(input), subject.request(copy(input)), subject.request(copy(input)),
  ]);
  assert.deepEqual(results, Array(3).fill('https://audio.invalid/a.mp3'));
  assert.deepEqual(callIds(subject), ['a']);
  assert.equal(await subject.request(copy(input)), 'https://audio.invalid/a.mp3');
  assert.deepEqual(callIds(subject), ['a'], 'TTL 内不重复调用音源');
  await pause(55);
  assert.equal(await subject.request(copy(input)), 'https://audio.invalid/a.mp3');
  assert.deepEqual(callIds(subject), ['a', 'a'], 'TTL 到期后重新取链');
});

test('不同歌曲和音质不会误共享 in-flight 或缓存', testOptions, async (t) => {
  const subject = await fixture(t, [provider('a', {
    delayMs: 10, sources: { wy: musicSource(['128k', 'flac']) },
  })]);
  const flac = event('1');
  flac.info.type = 'flac';
  await Promise.all([subject.request(event('1')), subject.request(event('2')), subject.request(flac)]);
  assert.equal(subject.state.calls.length, 3);
  assert.deepEqual(subject.state.calls.map(({ before }) => [before.info.musicInfo.id, before.info.type]), [
    ['1', '128k'], ['2', '128k'], ['1', 'flac'],
  ]);
});

test('每个音源收到独立的深拷贝，不得污染 fallback 或调用者输入', testOptions, async (t) => {
  const subject = await fixture(t, [
    provider('a', { mode: 'reject', mutate: true }),
    provider('b'),
  ]);
  const input = event();
  input.info.musicInfo.meta = { artists: [{ name: 'Original' }], tags: ['original'] };
  const original = copy(input);
  assert.equal(await subject.request(input), 'https://audio.invalid/b.mp3');
  assert.deepEqual(input, original);
  assert.deepEqual(copy(subject.state.calls[1].before), original);
  assert.notEqual(subject.state.calls[0].event, input);
  assert.notEqual(subject.state.calls[1].event, input);
  assert.notEqual(subject.state.calls[0].event, subject.state.calls[1].event);
  assert.notEqual(subject.state.calls[0].event.info.musicInfo.meta, input.info.musicInfo.meta);
});

test('currentScriptInfo 逐源透传原始 info 和 rawScript', testOptions, async (t) => {
  const sources = [
    provider('a', {
      info: { name: '原始 A', version: '1.2.3', description: '原始说明', author: '作者 A' },
      rawScript: '/*! 原始 A */\nconst marker = "/*__LX_PROVIDERS__*/ $&";\n',
    }),
    provider('b', {
      info: { name: '原始 B', version: '4', description: '', author: '作者 B' },
      rawScript: '// untouched B\r\nconst value = "原文";\r\n',
    }),
  ];
  const subject = await fixture(t, sources);
  for (const source of sources) {
    assert.deepEqual(copy(subject.state.scriptInfos[source.id]), {
      ...source.info, rawScript: source.rawScript,
    });
  }
});

test('root 配置禁用音源，并按 preferredProviders 顺序 fallback', testOptions, async (t) => {
  const subject = await fixture(t, [
    provider('disabled', { sources: { tx: musicSource() } }),
    provider('a'),
    provider('b', { mode: 'reject' }),
  ], { config: { disabledProviders: ['disabled'], preferredProviders: ['b', 'a'] } });
  assert.equal(await subject.request(), 'https://audio.invalid/a.mp3');
  assert.deepEqual(callIds(subject), ['b', 'a']);
  assert.ok(!subject.state.started.includes('disabled'), '禁用的音源不应执行 run');
  assert.deepEqual(Object.keys(subject.inited.sources), ['wy']);
});

test('没有 root 配置时使用嵌入的默认 JSON 配置', testOptions, async (t) => {
  const subject = await fixture(t, [provider('a'), provider('b'), provider('c')], {
    defaults: { disabledProviders: ['a'], preferredProviders: ['c', 'b'] },
  });
  assert.equal(await subject.request(), 'https://audio.invalid/c.mp3');
  assert.deepEqual(callIds(subject), ['c']);
  assert.ok(!subject.state.started.includes('a'));
});

test('连续失败达到 failureThreshold 后跳过仍在 cooldown 的音源', testOptions, async (t) => {
  const subject = await fixture(t, [provider('a', { mode: 'reject' }), provider('b')], {
    config: { failureThreshold: 2, cooldownMs: 200, preferredProviders: ['a', 'b'] },
  });
  for (const id of ['first', 'second', 'third']) {
    assert.equal(await subject.request(event(id)), 'https://audio.invalid/b.mp3');
  }
  assert.deepEqual(callIds(subject), ['a', 'b', 'a', 'b', 'b']);
});

test('cooldown 到期后恢复尝试，成功后可继续使用该音源', testOptions, async (t) => {
  const url = 'https://audio.invalid/recovered.mp3';
  const subject = await fixture(t, [
    provider('a', {
      responses: [
        { mode: 'reject' }, { mode: 'reject' }, { mode: 'value', value: url },
      ],
    }),
    provider('b'),
  ], { config: { failureThreshold: 2, cooldownMs: 65, preferredProviders: ['a', 'b'] } });
  await subject.request(event('first'));
  await subject.request(event('second'));
  await subject.request(event('during-cooldown'));
  assert.deepEqual(callIds(subject), ['a', 'b', 'a', 'b', 'b']);
  await pause(90);
  assert.equal(await subject.request(event('after-cooldown')), url);
  assert.equal(await subject.request(event('healthy-again')), url);
  assert.deepEqual(callIds(subject), ['a', 'b', 'a', 'b', 'b', 'a', 'a']);
});

test('全部音源失败时 Promise 明确拒绝，且失败结果不进入成功缓存', testOptions, async (t) => {
  const subject = await fixture(t, [
    provider('a', { mode: 'reject' }), provider('b', { value: '' }),
  ], { config: { failureThreshold: 10, preferredProviders: ['a', 'b'] } });
  await assert.rejects(() => subject.request(), hasMessage);
  await assert.rejects(() => subject.request(), hasMessage);
  assert.deepEqual(callIds(subject), ['a', 'b', 'a', 'b']);
});
