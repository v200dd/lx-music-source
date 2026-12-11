#!/usr/bin/env python3
"""离线构建全部音源的统一入口，不执行上游代码，也不请求上游接口。"""

import argparse
import hashlib
import json
import re
from pathlib import Path
from typing import Dict, List, Tuple

from CreateLatest import VERSIONS

ROOT = Path(__file__).resolve().parent
PROVIDER_MARKER = '/*__LX_PROVIDERS__*/'
DEFAULTS_MARKER = '/*__LX_DEFAULTS__*/'


def script_info(script: str, source: str, version: str) -> Dict[str, str]:
    """只解析头部声明，原始代码和原始作者信息原样保留。"""
    header = script.split('*/', 1)[0]
    result = {'name': source, 'version': version, 'description': '', 'author': ''}
    for key in ('name', 'version', 'description', 'author', 'homepage'):
        match = re.search(r'^\s*\*\s*@' + key + r'\s+([^\r\n]*)', header, re.M)
        if match:
            result[key] = match.group(1).strip()
    return result


def encode(value: object) -> str:
    """JSON 字符串也是合法 JS 字面量，统一转义避免嵌入代码破坏语法。"""
    return json.dumps(value, ensure_ascii=True, separators=(',', ':'))


def render(root: Path = ROOT) -> Tuple[Dict[Path, str], List[Dict[str, object]]]:
    config = json.loads((root / 'allinone/config.json').read_text(encoding='utf-8'))
    order = config['source_order']
    if len(order) != len(set(order)) or set(order) != set(VERSIONS):
        raise ValueError('source_order 必须恰好包含 VERSIONS 中的全部音源，且不能重复')
    definitions = []
    manifest = []
    for source in order:
        version = VERSIONS[source]
        relative = Path(source) / f'{version}.js'
        raw = (root / relative).read_bytes()
        script = raw.decode('utf-8-sig')
        info = script_info(script, source, version)
        # 每个源有独立函数作用域；全局别名及定时器指向该源的生命周期代理。
        # 不使用 eval/Function，也不改写上游的解析算法、密钥或授权逻辑。
        run = (
            'function(scope){return (function(globalThis,window,self,global,lx,'
            'setTimeout,clearTimeout,setInterval,clearInterval,console,Promise){\n'
            'return (function(){\n' + script + '\n}).call(globalThis);\n'
            '})(scope,scope,scope,scope,scope.lx,scope.setTimeout,scope.clearTimeout,'
            'scope.setInterval,scope.clearInterval,scope.console,scope.Promise);}'
        )
        definitions.append(
            '{id:' + encode(source) + ',info:' + encode(info)
            + ',rawScript:' + encode(script) + ',run:' + run + '}'
        )
        manifest.append({
            'id': source,
            'version': version,
            'name': info['name'],
            'path': relative.as_posix(),
            'sha256': hashlib.sha256(raw).hexdigest(),
            'bytes': len(raw),
        })
    template = (root / 'allinone/runtime.js').read_text(encoding='utf-8')
    if template.count(PROVIDER_MARKER) != 1 or template.count(DEFAULTS_MARKER) != 1:
        raise ValueError('聚合模板的占位符数量不正确')
    output = template.replace('__VERSION__', config['version'])
    output = output.replace('__REPOSITORY__', config['repository'])
    output = output.replace(DEFAULTS_MARKER, encode(config['defaults']))
    output = output.replace(PROVIDER_MARKER, ',\n'.join(definitions))
    manifest_text = json.dumps({
        'version': config['version'],
        'provider_count': len(manifest),
        'providers': manifest,
    }, ensure_ascii=False, indent=2) + '\n'
    outputs = {
        root / 'allinone/latest.js': output,
        root / 'allinone' / (config['version'] + '.js'): output,
        root / 'allinone/manifest.json': manifest_text,
    }
    return outputs, manifest


def atomic_write(path: Path, text: str) -> None:
    """先写同目录临时文件，再替换，避免发布半截 JS。"""
    temp = path.with_name(path.name + '.tmp')
    try:
        temp.write_text(text, encoding='utf-8', newline='\n')
        temp.replace(path)
    finally:
        if temp.exists():
            temp.unlink()


def build(check: bool = False, root: Path = ROOT) -> bool:
    outputs, manifest = render(root)
    stale = []
    for path, text in outputs.items():
        if path.exists() and path.read_bytes() == text.encode('utf-8'):
            continue
        stale.append(path.relative_to(root).as_posix())
        if not check:
            atomic_write(path, text)
    if check and stale:
        print('聚合产物未更新：' + ', '.join(stale))
        return False
    state = '校验通过' if check else '构建完成'
    print(f'{state}：{len(manifest)} 个音源 → allinone/latest.js')
    return True


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='只检查产物是否与输入一致')
    args = parser.parse_args()
    raise SystemExit(0 if build(args.check) else 1)


if __name__ == '__main__':
    main()
