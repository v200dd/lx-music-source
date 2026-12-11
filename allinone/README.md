# 全音源聚合

`latest.js` 是可以直接在线导入洛雪的完整脚本，不是订阅列表或动态代码加载器。
构建时将 `CreateLatest.py` 的所有在维护音源内嵌；原始源文件不做修改，`archive/` 不会被打包。

## 使用

在「设置 → 自定义源 → 在线导入」粘贴：

```text
https://raw.githubusercontent.com/v200dd/lx-music-source/main/allinone/latest.js
```

选中「v200dd 全音源聚合」。可以给这个地址添加 302 短链接，客户端最终收到的内容必须是 JS。
短链接目标不要设置成 GitHub 文件预览页、文件夹、HTML 导航页或 ZIP。

该文件和源配置不会通过 `lx-music-sync-server` 自动分发，其他设备需分别导入。
上游更新后重新在线导入本脚本；固定地址不代表客户端会自动刷新已经保存的代码。

## 行为

- 每个子源独立函数作用域，分别代理 `lx.on/send/request` 和定时器，只有聚合入口向宿主注册请求和发送初始化事件。
- 保留每个子源自己的 `currentScriptInfo`、原始脚本、名称、版本、作者与宿主工具，避免读取到聚合脚本的身份信息。
- 最多等待 4.5 秒收集初始化结果，只展示实际初始化成功的源所声明的平台/音质并集。
- 默认先尝试一条线路，300 ms 后允许第二条，首个返回有效 HTTP 地址且通过 HEAD 音频类型检查的结果胜出；它不是完整音轨校验或在线可用性保证。
- HEAD 返回错误、HTML/JSON 或没有音频类型会换源。如果某个 CDN 禁止 HEAD，可以将 `verifyAudio` 改为 `false` 后重新构建，但这时不能识别“返回了 URL、实际不是音频”的失败。
- 单源预算 4 秒，总预算 18 秒，同时 HTTP 请求上限 6。一个源内部可能有多条线路，HTTP 限制作用于这些请求的总和。
- 相同平台/音质连续失败两次，冷却 60 秒；最近成功的源优先。不会将网易歌曲 ID 当成其他平台 ID，也不会暗中降低所选音质。
- 每次取链结束会清理参与实例的请求和定时器；同一歌曲的并发请求合并，返回地址最多缓存 60 秒、最多保存 64 项。
- 子源的更新提示不向宿主转发。源需要账号、授权，或接口失效时，会跳过失败候选，不修改它的鉴权算法。

这些作用域和 API 代理用于兼容与资源清理，**不是隔离不可信 JS 的安全沙箱**。

## 构建

只需要 Python 3，构建不执行子源，也不请求音源服务器：

```bash
python3 BuildAggregate.py
python3 BuildAggregate.py --check
```

输出 `allinone/latest.js`、`allinone/<版本号>.js` 和 `allinone/manifest.json`。
后者记录打包的源、版本和原始文件 SHA-256，不表示在线探测通过。

更新 `CreateLatest.py` 的上游版本后，运行 `python3 CreateLatest.py` 会同时刷新独立源和聚合产物。
新增上游音源时，也要把它加入 `config.json` 的 `source_order`；构建器会检查是否漏源、重复或递归打包。

编辑 `config.json` 的 `defaults` 后重新构建，可调整超时、并发、冷却、优先源和禁用源。
这些修改不需要调整歌单同步容器、域名反代或连接码。

## 离线测试

```bash
node --check allinone/latest.js
node --test tests/test_aggregate.mjs tests/test_bundle.mjs
python3 -m unittest discover -s tests
```

测试使用虚拟源和假的 LX 宿主，覆盖合并初始化、失败换源、超时、取消、去重、缓存、输入隔离和冷却；
不以通过离线测试冒充 17 个真实音源已经能播放。
