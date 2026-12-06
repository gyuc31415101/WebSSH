"""运行环境软件版本目录：默认从各官方源拉取最新 10 个稳定大版本 + 10 个开发版本，
持久化到数据库，由主菜单「软件版本」统一维护；网站管理安装/切换默认读取该目录。
官方源拉取由 WebSSH 所在机器访问外网；安装则需目标服务器可访问外网。
稳定/开发划分：nginx 偶数次版本=稳定、奇数=mainline；Node LTS=稳定、Current=开发；
Java LTS=稳定、非 LTS=开发；Go 按 stable 标记；Python 正式版/预发布版；
.NET lts/active 通道=稳定、preview 通道=开发；PHP 正式版/QA 预发布版。"""
import json
import re
import urllib.request

import database

COUNT = 10  # 稳定/开发各默认提供的大版本数

# 环境展示名（与 site_manager.ENVS 的 label 一致；不反向导入避免循环依赖）
LABELS = {'nginx': 'Nginx', 'php': 'PHP', 'java': 'Java', 'node': 'Node.js',
          'go': 'Go', 'python': 'Python', 'dotnet': '.NET'}

# 各环境版本号格式（安装前校验，防注入）
VERSION_RE = {
    'nginx': re.compile(r'^\d+\.\d+\.\d+$'),
    'php': re.compile(r'^\d+\.\d+\.\d+(?:(?:alpha|beta|RC)\d+)?$'),
    'java': re.compile(r'^\d+$'),
    'node': re.compile(r'^\d+\.\d+\.\d+$'),
    'go': re.compile(r'^\d+\.\d+(?:\.\d+)?(?:rc\d+|beta\d+)?$'),
    'python': re.compile(r'^\d+\.\d+\.\d+(?:(?:a|b|rc)\d+)?$'),
    'dotnet': re.compile(r'^\d+\.\d+\.\d+(?:-(?:preview|rc)\.\d+(?:\.\d+)*)?$'),
}


def _fetch(url, timeout=20):
    req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0 WebSSH'})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read().decode('utf-8', 'replace')


def _key(v):
    """版本号排序键：按数字段比较（预发布后缀在同组内排序影响可忽略）"""
    return tuple(int(n) for n in re.findall(r'\d+', v))


def _latest_per_branch(vers, n=COUNT, major_only=False):
    """每个分支保留最新补丁版，取前 n 个分支；major_only 按主版本划分支（Node）"""
    best = {}
    for v in vers:
        branch = v.split('.')[0] if major_only else '.'.join(v.split('.')[:2])
        if branch not in best or _key(v) > _key(best[branch]):
            best[branch] = v
    return sorted(best.values(), key=_key, reverse=True)[:n]


def _nginx():
    html = _fetch('https://nginx.org/download/')
    vers = set(re.findall(r'nginx-(\d+\.\d+\.\d+)\.tar\.gz', html))
    stable = [v for v in vers if int(v.split('.')[1]) % 2 == 0]
    dev = [v for v in vers if int(v.split('.')[1]) % 2 == 1]
    return {'stable': _latest_per_branch(stable), 'dev': _latest_per_branch(dev), 'urls': {}}


def _php():
    stable = set()
    for major in (8, 7):
        try:
            data = json.loads(_fetch(f'https://www.php.net/releases/index.php?json&version={major}&max=100'))
            stable.update(k for k in data if re.match(r'^\d+\.\d+\.\d+$', k))
        except Exception:
            continue
    if not stable:
        raise IOError('php.net 版本接口无响应')
    # 开发版：QA 预发布页直接解析 tarball 链接（RC 包不在 distributions 目录）
    urls = {}
    try:
        html = _fetch('https://www.php.net/release-candidates.php')
        for url, v in re.findall(r'href="(https?://downloads\.php\.net/[^"]+?php-(\d+\.\d+\.\d+(?:RC|beta|alpha)\d+)\.tar\.gz)"', html):
            urls.setdefault(v, url)
    except Exception:
        pass
    dev = sorted(urls, key=_key, reverse=True)[:COUNT]
    return {'stable': _latest_per_branch(stable), 'dev': dev, 'urls': urls}


def _java():
    data = json.loads(_fetch('https://api.adoptium.net/v3/info/available_releases'))
    lts = set(data.get('available_lts_releases') or [])
    avail = set(data.get('available_releases') or [])
    stable = sorted(lts, reverse=True)[:COUNT]
    dev = sorted(avail - lts, reverse=True)[:COUNT]
    return {'stable': [str(v) for v in stable], 'dev': [str(v) for v in dev], 'urls': {}}


def _node():
    data = json.loads(_fetch('https://nodejs.org/dist/index.json'))
    stable, dev = set(), set()
    for item in data:
        v = (item.get('version') or '').lstrip('v')
        if not re.match(r'^\d+\.\d+\.\d+$', v):
            continue
        (stable if item.get('lts') else dev).add(v)
    # 同一主版本进入 LTS 后，其早期 Current 版不再算开发版
    lts_majors = {v.split('.')[0] for v in stable}
    dev = {v for v in dev if v.split('.')[0] not in lts_majors}
    return {'stable': _latest_per_branch(stable, major_only=True),
            'dev': _latest_per_branch(dev, major_only=True), 'urls': {}}


def _go():
    data = json.loads(_fetch('https://go.dev/dl/?mode=json&include=all'))
    stable, dev = set(), set()
    for rel in data:
        v = (rel.get('version') or '').removeprefix('go')
        if not VERSION_RE['go'].match(v):
            continue
        (stable if rel.get('stable') else dev).add(v)
    # 已正式发布的分支，其历史 rc/beta 不再列为开发版
    branch = lambda v: re.match(r'\d+\.\d+', v).group(0)
    stable_branches = {branch(v) for v in stable}
    dev = {v for v in dev if branch(v) not in stable_branches}
    return {'stable': _latest_per_branch(stable),
            'dev': sorted(dev, key=_key, reverse=True)[:COUNT], 'urls': {}}


def _python():
    html = _fetch('https://www.python.org/ftp/python/')
    vers = set(re.findall(r'href="(\d+\.\d+\.\d+(?:(?:a|b|rc)\d+)?)/"', html))
    stable = [v for v in vers if re.match(r'^\d+\.\d+\.\d+$', v)]
    dev = [v for v in vers if v not in stable]
    return {'stable': _latest_per_branch(stable),
            'dev': sorted(dev, key=_key, reverse=True)[:COUNT], 'urls': {}}


def _dotnet():
    data = json.loads(_fetch('https://dotnetcli.blob.core.windows.net/dotnet/release-metadata/releases-index.json'))
    stable, dev, eol = [], [], []
    for ch in data.get('releases-index') or []:
        sdk = ch.get('latest-sdk') or ''
        channel = ch.get('channel-version') or '0'
        # 从 .NET 5 起全部列出（含已停止支持的通道），供老项目选版
        if not sdk or _key(channel)[0] < 5:
            continue
        phase = ch.get('support-phase')
        if phase == 'preview':
            dev.append((_key(channel), sdk))
        else:
            stable.append((_key(channel), sdk))
            if phase == 'eol':
                eol.append(sdk)
    stable.sort(key=lambda x: x[0], reverse=True)
    dev.sort(key=lambda x: x[0], reverse=True)
    return {'stable': [v for _, v in stable[:COUNT]], 'dev': [v for _, v in dev[:COUNT]],
            'urls': {}, 'eol': eol}


_FETCHERS = {'nginx': _nginx, 'php': _php, 'java': _java, 'node': _node,
             'go': _go, 'python': _python, 'dotnet': _dotnet}


def _fetch_official(env):
    """从官方源拉取默认版本目录，失败抛 IOError"""
    try:
        data = _FETCHERS[env]()
    except IOError:
        raise
    except Exception as e:
        raise IOError(f'获取 {env} 版本列表失败（需 WebSSH 所在机器可访问外网）: {str(e)[:150]}')
    if not data['stable'] and not data['dev']:
        raise IOError(f'未获取到 {env} 的可用版本')
    return data


def get_catalog(env):
    """读取「软件版本」维护的目录 {'stable': [...], 'dev': [...], 'urls': {...}}；
    尚未入库时自动从官方源拉取默认版本并入库，失败抛 IOError"""
    if env not in _FETCHERS:
        raise ValueError('该环境不支持版本选择')
    cat = database.get_env_catalog(env)
    if cat is not None:
        return cat
    return refresh(env)


def refresh(env):
    """从官方源重新拉取默认版本（稳定/开发各 10 个）并覆盖入库"""
    if env not in _FETCHERS:
        raise ValueError('该环境不支持版本选择')
    data = _fetch_official(env)
    database.set_env_catalog(env, data['stable'], data['dev'],
                             data.get('urls'), data.get('eol'))
    return data


def _empty_catalog():
    return {'stable': [], 'dev': [], 'urls': {}, 'eol': []}


def add_version(env, channel, version):
    """向稳定/开发通道手动添加版本号（无需外网，未入库时从空目录开始）"""
    if env not in _FETCHERS:
        raise ValueError('该环境不支持版本选择')
    if channel not in ('stable', 'dev'):
        raise ValueError('未知的版本通道')
    version = (version or '').strip()
    if not VERSION_RE[env].match(version):
        raise ValueError('版本号格式非法')
    cat = database.get_env_catalog(env) or _empty_catalog()
    if version in cat[channel]:
        raise ValueError(f'版本 {version} 已在列表中')
    other = 'dev' if channel == 'stable' else 'stable'
    cat[other] = [v for v in cat[other] if v != version]  # 同一版本只保留一个通道
    cat[channel] = sorted(cat[channel] + [version], key=_key, reverse=True)
    database.set_env_catalog(env, cat['stable'], cat['dev'], cat['urls'], cat['eol'])
    return cat


def remove_version(env, channel, version):
    """从稳定/开发通道移除版本号"""
    if env not in _FETCHERS:
        raise ValueError('该环境不支持版本选择')
    if channel not in ('stable', 'dev'):
        raise ValueError('未知的版本通道')
    cat = database.get_env_catalog(env)
    if cat is None or version not in cat[channel]:
        raise ValueError(f'版本 {version} 不在列表中')
    cat[channel] = [v for v in cat[channel] if v != version]
    cat['urls'].pop(version, None)
    database.set_env_catalog(env, cat['stable'], cat['dev'], cat['urls'], cat['eol'])
    return cat


def source_url(env, version):
    """源码编译类环境的官方源码包下载地址"""
    if env == 'nginx':
        return f'https://nginx.org/download/nginx-{version}.tar.gz'
    if env == 'php':
        url = get_catalog('php')['urls'].get(version)
        return url or f'https://www.php.net/distributions/php-{version}.tar.gz'
    if env == 'python':
        return f'https://www.python.org/ftp/python/{version}/Python-{version}.tgz'
    raise ValueError('该环境不使用源码包')