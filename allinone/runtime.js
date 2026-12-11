/*!
 * @name v200dd 全音源聚合
 * @description 全部在维护音源统一入口，超时换源与失败冷却
 * @version __VERSION__
 * @author v200dd / 各原音源作者（见内嵌元数据）
 * @repository __REPOSITORY__
 * @preserve
 */
(function (root, definitions) {
  'use strict';
  var host = root.lx;
  if (!host || !host.on || !host.send || !host.request) throw new Error('播放器未提供 LX 音源接口');
  var defaults = /*__LX_DEFAULTS__*/;
  var override = root.__LX_ALLINONE_CONFIG__ || {};
  var config = {};
  Object.keys(defaults).forEach(function (key) { config[key] = defaults[key]; });
  Object.keys(defaults).forEach(function (key) {
    if (typeof defaults[key] === 'number') {
      var value = override[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) config[key] = Math.floor(value);
    } else if (Array.isArray(defaults[key])) {
      if (Array.isArray(override[key])) config[key] = override[key].filter(function (item) { return typeof item === 'string'; });
    } else if (typeof override[key] === 'boolean') config[key] = override[key];
  });
  ['initTimeoutMs', 'attemptTimeoutMs', 'totalTimeoutMs', 'maxParallel', 'maxConcurrentHttp', 'failureThreshold', 'maxCacheEntries'].forEach(function (key) {
    config[key] = Math.max(1, config[key]);
  });
  config.maxParallel = Math.min(3, config.maxParallel);
  var NativePromise = root.Promise;
  var timerSet = root.setTimeout.bind(root);
  var timerClear = root.clearTimeout.bind(root);
  var eventNames = host.EVENT_NAMES;
  var platforms = ['kw', 'kg', 'tx', 'wy', 'mg'];
  var qualities = ['128k', '320k', 'flac', 'flac24bit'];
  var names = { kw: '酷我音乐', kg: '酷狗音乐', tx: 'QQ音乐', wy: '网易云音乐', mg: '咪咕音乐' };
  var httpQueue = [];
  var activeHttp = 0;
  var cache = new Map();
  var pending = new Map();
  var successful = new Map();

  function log(message) {
    if (config.debug && root.console && root.console.log) root.console.log('[全音源聚合] ' + message);
  }
  function errorText(error) { return String(error && error.message || error || '未知错误').slice(0, 160); }
  function drainHttp() {
    while (activeHttp < config.maxConcurrentHttp && httpQueue.length) {
      var item = httpQueue.shift();
      if (!item.done()) item.start();
    }
  }
  function request(instance, url, options, callback) {
    var done = false, started = false, abortHost = null, cancelled = false;
    var optionsCopy = Object.assign({}, options || {});
    var requestTimer;
    function finish(error, response, body, cancel) {
      if (done) return;
      done = true;
      cancelled = !!cancel;
      if (requestTimer !== undefined) timerClear(requestTimer);
      instance.requests.delete(abort);
      if (started) activeHttp--;
      if (cancel && typeof abortHost === 'function') { try { abortHost(); } catch (_) {} }
      drainHttp();
      if (typeof callback === 'function') {
        try {
          // 统一兼容 resp.body 与第三个 body 参数，不修改宿主返回对象。
          if (response && response.body === undefined && body !== undefined) response = Object.assign({}, response, { body: body });
          var returned = callback(error, response, body === undefined && response ? response.body : body);
          if (returned && typeof returned.then === 'function') NativePromise.resolve(returned).catch(instance.fail);
        } catch (error) { instance.fail(error); }
      }
    }
    function abort() { finish(new Error('音源请求已取消'), undefined, undefined, true); }
    if (instance.dead) {
      NativePromise.resolve().then(function () { finish(new Error('音源实例已结束')); });
      return abort;
    }
    instance.requests.add(abort);
    var wait = Math.min(config.attemptTimeoutMs, Number(optionsCopy.timeout) > 0 ? Number(optionsCopy.timeout) : config.attemptTimeoutMs);
    optionsCopy.timeout = wait;
    requestTimer = timerSet(function () { finish(new Error('音源 HTTP 请求超时'), undefined, undefined, true); }, wait);
    httpQueue.push({
      done: function () { return done || instance.dead; },
      start: function () {
        started = true;
        activeHttp++;
        try {
          abortHost = host.request(url, optionsCopy, function (error, response, body) { finish(error, response, body, false); });
          if (cancelled && typeof abortHost === 'function') { try { abortHost(); } catch (_) {} }
        } catch (error) { finish(error); }
      }
    });
    drainHttp();
    return abort;
  }

  function normalizeSources(sources) {
    var result = {};
    platforms.forEach(function (source) {
      var entry = sources && Object.prototype.hasOwnProperty.call(sources, source) && sources[source];
      if (!entry || !Array.isArray(entry.actions) || entry.actions.indexOf('musicUrl') < 0 || !Array.isArray(entry.qualitys)) return;
      var supported = qualities.filter(function (quality) { return entry.qualitys.indexOf(quality) >= 0; });
      if (supported.length) result[source] = { name: names[source], type: 'music', actions: ['musicUrl'], qualitys: supported };
    });
    return result;
  }
  function supports(sources, event) {
    var entry = sources[event.source];
    return !!entry && entry.qualitys.indexOf(event.info.type) >= 0;
  }

  function createInstance(provider) {
    var instance = { dead: false, busy: false, handler: null, sources: {}, requests: new Set(), timers: new Set() };
    var initialized = false, resolveInit, rejectInit;
    instance.ready = new NativePromise(function (resolve, reject) { resolveInit = resolve; rejectInit = reject; });
    // 上游有不返回的 Promise 链。代理 Promise 保留拒绝语义，同时避免它们产生未处理拒绝。
    function observe(promise) { promise.catch(function () {}); return promise; }
    function ProviderPromise(executor) { this.value = observe(new NativePromise(executor)); }
    function wrap(promise) { var value = Object.create(ProviderPromise.prototype); value.value = observe(promise); return value; }
    ProviderPromise.prototype.then = function (yes, no) { return wrap(this.value.then(yes, no)); };
    ProviderPromise.prototype.catch = function (no) { return wrap(this.value.catch(no)); };
    ProviderPromise.prototype.finally = function (fn) { return wrap(this.value.finally(fn)); };
    ['resolve', 'reject', 'all', 'race', 'allSettled', 'any'].forEach(function (method) {
      if (NativePromise[method]) ProviderPromise[method] = function (value) { return wrap(NativePromise[method](value)); };
    });
    var initTimer = timerSet(function () { instance.fail(new Error('音源初始化超时')); }, config.initTimeoutMs);
    instance.dispose = function () {
      if (instance.dead) return;
      instance.dead = true;
      timerClear(initTimer);
      instance.timers.forEach(function (timer) { timer.cancelled = true; timerClear(timer.handle); });
      instance.timers.clear();
      Array.from(instance.requests).forEach(function (abort) { abort(); });
      if (!initialized) {
        initialized = true;
        rejectInit(new Error('音源初始化已取消'));
      }
    };
    instance.fail = function (error) {
      if (instance.dead) return;
      log(provider.id + ': ' + errorText(error));
      if (!initialized) { initialized = true; timerClear(initTimer); rejectInit(error); }
      if (instance.rejectJob) instance.rejectJob(error);
      instance.dispose();
    };
    function schedule(fn, delay, repeat, args) {
      if (instance.dead) return null;
      var timer = { handle: null, cancelled: false };
      function tick() {
        if (!repeat) instance.timers.delete(timer);
        if (instance.dead || timer.cancelled) return;
        try {
          var returned = fn.apply(undefined, args);
          if (returned && typeof returned.then === 'function') NativePromise.resolve(returned).catch(instance.fail);
        } catch (error) { instance.fail(error); }
        if (repeat && !instance.dead && !timer.cancelled) timer.handle = timerSet(tick, Math.max(1, Number(delay) || 0));
      }
      timer.handle = timerSet(tick, Math.max(0, Number(delay) || 0));
      instance.timers.add(timer);
      return timer;
    }
    var scope = Object.create(root);
    // 移动端会把真实 globalThis 的属性设为只读；defineProperty 才能创建独立遮蔽属性。
    function define(key, value) { Object.defineProperty(scope, key, { value: value, writable: true, configurable: true, enumerable: true }); }
    var providerConsole = {};
    ['log', 'info', 'warn', 'error', 'debug', 'trace', 'table', 'dir', 'clear'].forEach(function (method) {
      providerConsole[method] = function () { if (config.debug) log(provider.id + ': ' + Array.from(arguments).map(String).join(' ')); };
    });
    define('console', providerConsole);
    define('Promise', ProviderPromise);
    define('setTimeout', function (fn, delay) { return schedule(fn, delay, false, Array.prototype.slice.call(arguments, 2)); });
    define('clearTimeout', function (timer) {
      if (timer && typeof timer === 'object') { timer.cancelled = true; timerClear(timer.handle); }
      else timerClear(timer);
      instance.timers.delete(timer);
    });
    define('setInterval', function (fn, delay) { return schedule(fn, delay, true, Array.prototype.slice.call(arguments, 2)); });
    define('clearInterval', scope.clearTimeout);
    define('globalThis', scope);
    define('window', scope);
    define('self', scope);
    define('global', scope);
    var scriptHost = {};
    Object.keys(host).forEach(function (key) { scriptHost[key] = host[key]; });
    scriptHost.currentScriptInfo = Object.assign({}, provider.definition.info, { rawScript: provider.definition.rawScript });
    scriptHost.request = function (url, options, callback) { return request(instance, url, options, callback); };
    scriptHost.on = function (event, handler) {
      if (event === eventNames.request && typeof handler === 'function') instance.handler = handler;
      return ProviderPromise.resolve();
    };
    scriptHost.send = function (event, data) {
      if (event === eventNames.inited && !initialized && !instance.dead) {
        if (!data || data.status === false) { instance.fail(new Error('音源拒绝初始化')); return ProviderPromise.resolve(); }
        instance.sources = normalizeSources(data.sources);
        if (!Object.keys(instance.sources).length) { instance.fail(new Error('音源没有声明可用平台或音质')); return ProviderPromise.resolve(); }
        initialized = true;
        timerClear(initTimer);
        resolveInit(instance);
      }
      // 子源的初始化及更新提醒不直接发给宿主，避免重复初始化和多重弹窗。
      return ProviderPromise.resolve();
    };
    define('lx', scriptHost);
    instance.scope = scope;
    instance.ready = instance.ready.then(function () {
      if (typeof instance.handler !== 'function') { instance.dispose(); throw new Error('音源没有注册请求处理器'); }
      return instance;
    });
    instance.ready.catch(function () {});
    try {
      var result = provider.definition.run(scope);
      if (result && typeof result.then === 'function') NativePromise.resolve(result).catch(instance.fail);
    } catch (error) { instance.fail(error); }
    return instance;
  }

  var providers = definitions.filter(function (definition) { return config.disabledProviders.indexOf(definition.id) < 0; }).map(function (definition) {
    return { id: definition.id, definition: definition, sources: {}, instance: null, health: new Map() };
  });
  var ready = NativePromise.all(providers.map(function (provider) {
    provider.instance = createInstance(provider);
    return provider.instance.ready.then(function (instance) { provider.sources = instance.sources; }, function (error) { log(provider.id + ' 初始化跳过: ' + errorText(error)); });
  })).then(function () {
    var sources = {};
    platforms.forEach(function (source) {
      var supported = qualities.filter(function (quality) {
        return providers.some(function (provider) { return provider.sources[source] && provider.sources[source].qualitys.indexOf(quality) >= 0; });
      });
      if (supported.length) sources[source] = { name: names[source], type: 'music', actions: ['musicUrl'], qualitys: supported };
    });
    var sent = host.send(eventNames.inited, { status: Object.keys(sources).length > 0, openDevTools: false, sources: sources });
    if (sent && typeof sent.catch === 'function') sent.catch(function (error) { log('宿主初始化失败: ' + errorText(error)); });
    if (!Object.keys(sources).length) throw new Error('全部音源初始化失败，请检查网络或更新聚合脚本');
  });
  ready.catch(function (error) { log(errorText(error)); });

  function healthKey(event) { return event.source + ':' + event.info.type; }
  function note(provider, event, error) {
    var key = healthKey(event);
    var state = provider.health.get(key) || { failures: 0, until: 0 };
    if (!error) { state.failures = 0; state.until = 0; successful.set(key, provider.id); }
    else if (!error.cancelled) {
      state.failures++;
      if (state.failures >= config.failureThreshold) state.until = Date.now() + config.cooldownMs;
    }
    provider.health.set(key, state);
  }
  function cancellation() { var error = new Error('取链已结束'); error.cancelled = true; return error; }
  function verifyAudio(instance, url) {
    if (!config.verifyAudio) return NativePromise.resolve(url);
    return new NativePromise(function (resolve, reject) {
      request(instance, url, { method: 'HEAD', timeout: Math.min(1500, config.attemptTimeoutMs) }, function (error, response) {
        if (error) return reject(error);
        if (!response || [200, 206].indexOf(Number(response.statusCode)) < 0) return reject(new Error('音频地址无法访问'));
        var headers = response.headers || {}, type = '';
        Object.keys(headers).forEach(function (key) { if (key.toLowerCase() === 'content-type') type = String(headers[key]).toLowerCase(); });
        type = type.split(';', 1)[0].trim();
        if (!/^(?:audio\/[a-z0-9.+-]+|application\/(?:octet-stream|ogg))$/.test(type)) return reject(new Error('返回地址不是音频内容'));
        resolve(url);
      });
    });
  }
  function invoke(provider, event, jobs, remaining) {
    var instance = provider.instance;
    if (!instance || instance.dead || instance.busy) { instance = createInstance(provider); provider.instance = instance; }
    instance.busy = true;
    return new NativePromise(function (resolve, reject) {
      var settled = false;
      var timer;
      function finish(success, value) {
        if (settled) return;
        settled = true;
        timerClear(timer);
        jobs.delete(cancel);
        instance.rejectJob = null;
        instance.dispose();
        if (success) resolve(value);
        else reject(value || new Error('音源未提供错误原因'));
      }
      function cancel() { finish(false, cancellation()); }
      jobs.add(cancel);
      instance.rejectJob = function (error) { finish(false, error); };
      timer = timerSet(function () { finish(false, new Error('单源取链超时')); }, Math.max(1, Math.min(config.attemptTimeoutMs, remaining)));
      instance.ready.then(function () {
        if (settled) return;
        if (!supports(instance.sources, event)) throw new Error('该音源当前不支持所选平台或音质');
        // 不允许子源修改其他子源或播放器持有的 musicInfo。
        return instance.handler(JSON.parse(JSON.stringify(event)));
      }).then(function (url) {
        if (settled) return;
        if (typeof url !== 'string' || url.length > 2048 || !/^https?:\/\/[^\s/?#]+(?:[/?#][^\s]*)?$/i.test(url.trim())) throw new Error('音源未返回有效的 HTTP 音频地址');
        return verifyAudio(instance, url.trim());
      }).then(function (url) {
        if (!settled) finish(true, url);
      }).catch(function (error) { finish(false, error); });
    });
  }

  function resolveMusic(event) {
    var key = healthKey(event);
    var candidates = providers.filter(function (provider) {
      var state = provider.health.get(key);
      return supports(provider.sources, event) && (!state || state.until <= Date.now());
    });
    var preferred = config.preferredProviders;
    candidates.sort(function (a, b) {
      function rank(provider) {
        var index = preferred.indexOf(provider.id);
        if (index >= 0) return index - preferred.length - 1;
        return successful.get(key) === provider.id ? -1 : 0;
      }
      return rank(a) - rank(b);
    });
    if (!candidates.length) return NativePromise.reject(new Error('当前平台/音质没有可用音源，或音源正在失败冷却中'));
    return new NativePromise(function (resolve, reject) {
      var jobs = new Set(), errors = [], next = 0, active = 0, settled = false, hedged = false;
      var deadline = Date.now() + config.totalTimeoutMs;
      var timeout = timerSet(function () { finish(new Error('聚合取链总等待时间已用完')); }, config.totalTimeoutMs);
      var hedge = timerSet(function () { hedged = true; pump(); }, config.hedgeDelayMs);
      function finish(error, url) {
        if (settled) return;
        settled = true;
        timerClear(timeout);
        timerClear(hedge);
        Array.from(jobs).forEach(function (cancel) { cancel(); });
        if (error) reject(error); else resolve(url);
      }
      function pump() {
        if (settled) return;
        var limit = hedged ? config.maxParallel : 1;
        while (active < limit && next < candidates.length && !settled) launch(candidates[next++]);
        if (!active && next >= candidates.length) finish(new Error('全部候选音源取链失败：' + errors.join('；')));
      }
      function launch(provider) {
        active++;
        invoke(provider, event, jobs, deadline - Date.now()).then(function (url) {
          if (settled) return;
          note(provider, event, null);
          finish(null, url);
        }, function (error) {
          active--;
          if (settled) return;
          note(provider, event, error);
          errors.push(provider.id + ': ' + errorText(error));
          pump();
        });
      }
      pump();
    });
  }

  host.on(eventNames.request, function (event) {
    return ready.then(function () {
      if (!event || event.action !== 'musicUrl' || platforms.indexOf(event.source) < 0 || !event.info || qualities.indexOf(event.info.type) < 0 || !event.info.musicInfo) {
        throw new Error('聚合源仅支持标准平台的歌曲播放地址请求');
      }
      var requestKey = JSON.stringify(event);
      var cached = cache.get(requestKey);
      if (cached && Date.now() - cached.at < config.cacheTtlMs) return cached.url;
      cache.delete(requestKey);
      if (pending.has(requestKey)) return pending.get(requestKey);
      var work = resolveMusic(event).then(function (url) {
        pending.delete(requestKey);
        if (config.cacheTtlMs > 0) {
          cache.set(requestKey, { url: url, at: Date.now() });
          while (cache.size > config.maxCacheEntries) cache.delete(cache.keys().next().value);
        }
        return url;
      }, function (error) { pending.delete(requestKey); throw error; });
      pending.set(requestKey, work);
      return work;
    });
  });
})(globalThis, [
/*__LX_PROVIDERS__*/
]);
