"""网址管理：站点（PHP/HTML/反向代理）经 SSH 生成 Nginx 配置实现，
运行类项目（Java/Node/Go/Python/Net/其他）经 systemd 单元托管。
环境缺失时按包管理器自动安装；输入一律 shlex.quote + 正则校验。"""
import base64
import re
import shlex

import env_catalog
import ssh_manager

_q = shlex.quote

# 站点类型 -> 依赖环境；nginx 类走配置文件，其余走 systemd
SITE_TYPES = ('php', 'java', 'node', 'go', 'python', 'net', 'proxy', 'html', 'other')
NGINX_TYPES = ('php', 'proxy', 'html')
TYPE_ENVS = {'php': ('nginx', 'php'), 'html': ('nginx',), 'proxy': ('nginx',),
             'java': ('java',), 'node': ('node',), 'go': ('go',),
             'python': ('python',), 'net': ('dotnet',), 'other': ()}

CONF_DIR = '/etc/nginx/conf.d'
UNIT_DIR = '/etc/systemd/system'

_NAME_RE = re.compile(r'^[^\r\n"\'`$\\;]{1,64}$')
_DOMAIN_RE = re.compile(r'^(\*\.)?[A-Za-z0-9_]([A-Za-z0-9._-]*[A-Za-z0-9_])?(:\d{1,5})?$'
                        r'|^\d{1,3}(\.\d{1,3}){3}(:\d{1,5})?$'
                        r'|^\[[0-9A-Fa-f:]+\](:\d{1,5})?$')
_DIR_RE = re.compile(r'^/[A-Za-z0-9_./@-]*$')
_USER_RE = re.compile(r'^[a-z_][a-z0-9_-]*\$?$')
_ENV_RE = re.compile(r'^[A-Za-z_][A-Za-z0-9_]*=.*$')
_TARGET_RE = re.compile(r'^(https?://[A-Za-z0-9_.:@/-]+|unix:/[A-Za-z0-9_./-]+)$')

# 环境定义：探测命令 / 版本命令 / 各包管理器安装命令
ENVS = {
    'nginx': {
        'label': 'Nginx',
        'detect': 'command -v nginx',
        'version': 'nginx -v 2>&1 | head -1',
        'install': {'apt': 'apt-get update -y && DEBIAN_FRONTEND=noninteractive apt-get install -y nginx',
                    'dnf': 'dnf install -y nginx', 'yum': 'yum install -y nginx',
                    'zypper': 'zypper -n install nginx', 'apk': 'apk add nginx'},
        'service': 'nginx',
    },
    'php': {
        'label': 'PHP',
        'detect': 'command -v php || command -v php-fpm || ls /usr/sbin/php*-fpm 2>/dev/null | head -1',
        'version': '(php -v 2>/dev/null || php-fpm -v 2>/dev/null || /usr/sbin/php*-fpm -v 2>/dev/null) | head -1',
        'install': {'apt': 'apt-get update -y && DEBIAN_FRONTEND=noninteractive apt-get install -y php-fpm php-cli',
                    'dnf': 'dnf install -y php-fpm php-cli', 'yum': 'yum install -y php-fpm php-cli',
                    'zypper': 'zypper -n install php-fpm php-cli', 'apk': 'apk add php83 php83-fpm'},
        'service': '',  # php-fpm 服务名带版本号，安装后动态探测
    },
    'java': {
        'label': 'Java',
        'detect': 'command -v java',
        'version': 'java -version 2>&1 | head -1',
        'install': {'apt': 'apt-get update -y && DEBIAN_FRONTEND=noninteractive apt-get install -y default-jdk',
                    'dnf': 'dnf install -y java-17-openjdk-devel', 'yum': 'yum install -y java-17-openjdk-devel',
                    'zypper': 'zypper -n install java-17-openjdk-devel', 'apk': 'apk add openjdk17'},
        'service': '',
    },
    'node': {
        'label': 'Node.js',
        'detect': 'command -v node',
        'version': 'node -v 2>&1 | head -1',
        'install': {'apt': 'apt-get update -y && DEBIAN_FRONTEND=noninteractive apt-get install -y nodejs npm',
                    'dnf': 'dnf install -y nodejs npm', 'yum': 'yum install -y nodejs npm',
                    'zypper': 'zypper -n install nodejs npm', 'apk': 'apk add nodejs npm'},
        'service': '',
    },
    'go': {
        'label': 'Go',
        'detect': 'command -v go',
        'version': 'go version 2>&1 | head -1',
        'install': {'apt': 'apt-get update -y && DEBIAN_FRONTEND=noninteractive apt-get install -y golang-go',
                    'dnf': 'dnf install -y golang', 'yum': 'yum install -y golang',
                    'zypper': 'zypper -n install go', 'apk': 'apk add go'},
        'service': '',
    },
    'python': {
        'label': 'Python',
        'detect': 'command -v python3',
        'version': 'python3 -V 2>&1 | head -1',
        'install': {'apt': 'apt-get update -y && DEBIAN_FRONTEND=noninteractive apt-get install -y python3 python3-venv python3-pip',
                    'dnf': 'dnf install -y python3 python3-pip', 'yum': 'yum install -y python3 python3-pip',
                    'zypper': 'zypper -n install python3 python3-pip', 'apk': 'apk add python3 py3-pip'},
        'service': '',
    },
    'dotnet': {
        'label': '.NET',
        'detect': 'command -v dotnet',
        'version': 'dotnet --version 2>&1 | head -1',
        'install': {'apt': 'apt-get update -y && DEBIAN_FRONTEND=noninteractive apt-get install -y dotnet-sdk-8.0',
                    'dnf': 'dnf install -y dotnet-sdk-8.0', 'yum': 'yum install -y dotnet-sdk-8.0',
                    'zypper': 'zypper -n install dotnet-sdk-8.0', 'apk': ''},
        'service': '',
    },
}


def _run(sid, cmd, timeout=60):
    client, _ = ssh_manager.pool.get_client(sid)
    _, stdout, stderr = client.exec_command(cmd, timeout=timeout)
    out = stdout.read().decode('utf-8', 'replace')
    err = stderr.read().decode('utf-8', 'replace')
    rc = stdout.channel.recv_exit_status()
    return out, err, rc


def _ok(sid, cmd, timeout=60):
    out, err, rc = _run(sid, cmd, timeout)
    if rc != 0:
        raise IOError((err or out).strip()[:300] or f'exit {rc}')
    return out


def _write_file(sid, path, content):
    """base64 传输写入远端文件，规避引号/换行转义问题"""
    b64 = base64.b64encode(content.encode('utf-8')).decode('ascii')
    _ok(sid, f'echo {_q(b64)} | base64 -d > {_q(path)}', 30)


# ---------------- 环境检测 / 自动安装 ----------------

def env_status(sid):
    """一次 SSH 会话批量探测全部环境，返回 {envs, pkg, nginx_running}"""
    parts = []
    for name, e in ENVS.items():
        parts.append(f"printf '{name}|'; if ({e['detect']}) >/dev/null 2>&1; then "
                     f"printf '1|'; ({e['version']}) 2>/dev/null | head -1; "
                     f"else printf '0|\\n'; fi")
    parts.append("printf 'nginx_running|'; systemctl is-active nginx 2>/dev/null || true")
    out, _, _ = _run(sid, '; '.join(parts), 40)
    envs = {}
    nginx_running = False
    for line in out.splitlines():
        cols = line.strip().split('|', 2)
        if len(cols) < 2:
            continue
        name = cols[0]
        if name == 'nginx_running':
            nginx_running = cols[1] == 'active'
        elif name in ENVS:
            envs[name] = {'installed': cols[1] == '1',
                          'version': (cols[2] if len(cols) > 2 else '').strip(),
                          'label': ENVS[name]['label']}
    for name, e in ENVS.items():
        envs.setdefault(name, {'installed': False, 'version': '', 'label': e['label']})
    return {'envs': envs, 'pkg': ssh_manager._pkg_manager(sid),
            'nginx_running': nginx_running}


def install_env(sid, env, version=''):
    """按包管理器自动安装环境；指定 version 时安装/切换官方指定版本。
    nginx/php 装完启用服务并验证"""
    if env not in ENVS:
        raise ValueError('未知的环境类型')
    e = ENVS[env]
    version = (version or '').strip()
    st = env_status(sid)
    pkg = st['pkg']
    if version:
        if not env_catalog.VERSION_RE[env].match(version):
            raise ValueError('版本号格式非法')
        if _current_version(env, st['envs'][env]['version']) == version:
            raise ValueError(f'{e["label"]} {version} 已是当前版本，无需切换')
        _install_versioned(sid, env, version, pkg)
    else:
        if st['envs'][env]['installed']:
            raise ValueError(f"{e['label']} 已安装，无需重复安装")
        cmd = e['install'].get(pkg)
        if not cmd:
            raise IOError(f'当前包管理器（{pkg or "未识别"}）不支持自动安装 {e["label"]}，请参考官方文档手动安装')
        out, err, rc = _run(sid, cmd, 900)
        if rc != 0:
            hint = '，发行版软件源可能不含该软件包，请参考官方文档手动安装' if env == 'dotnet' else ''
            raise IOError(f'{e["label"]} 安装失败: {(err or out).strip()[-300:] or "exit " + str(rc)}{hint}')
    if not version:  # 指定版本安装的脚本内已处理服务启用，避免误启发行版旧服务
        if env == 'nginx':
            _run(sid, 'systemctl enable --now nginx 2>/dev/null || service nginx start', 120)
        elif env == 'php':
            svc, _, _ = _run(sid, "systemctl list-unit-files 2>/dev/null | grep -oE 'php[^ ]*-fpm\\.service' | head -1", 30)
            svc = svc.strip()
            if svc:
                _run(sid, f'systemctl enable --now {_q(svc)}', 120)
    st = env_status(sid)
    if not st['envs'][env]['installed']:
        raise IOError(f'安装流程结束但未检测到 {e["label"]}，请手动检查')
    return {'envs': st['envs'], 'nginx_running': st['nginx_running'],
            'version': st['envs'][env]['version']}


# ---------------- 指定版本安装 / 切换 ----------------
# 多版本并存于 /usr/local/<env>-<版本>，通过符号链接切换生效版本
ENV_PREFIX = {'nginx': '/usr/local/nginx-', 'php': '/usr/local/php-',
              'java': '/usr/local/java-', 'node': '/usr/local/node-v',
              'go': '/usr/local/go-', 'python': '/usr/local/python-',
              'dotnet': '/usr/local/dotnet-'}

# 从版本命令输出提取当前版本号
_CUR_RE = {'nginx': r'nginx/([\d.]+)', 'php': r'PHP ([\w.]+)',
           'java': r'version "([\d._]+)', 'node': r'v?([\d.]+)',
           'go': r'go version go([\d.]+(?:rc\d+|beta\d+)?)',
           'python': r'Python ([\w.]+)', 'dotnet': r'([\d.]+(?:-[\w.]+)?)'}


def _current_version(env, raw):
    m = re.search(_CUR_RE[env], raw or '')
    if not m:
        return ''
    v = m.group(1)
    if env == 'java':  # 1.8.0_x -> 8；17.0.13 -> 17（目录按主版本号提供）
        parts = v.split('.')
        return str(int(parts[1]) if parts[0] == '1' and len(parts) > 1 else int(parts[0]))
    return v


def env_versions(sid, env):
    """官方版本目录（稳定/开发各 10 个大版本）+ 远端已装版本 + 当前生效版本"""
    if env not in ENVS:
        raise ValueError('未知的环境类型')
    cat = env_catalog.get_catalog(env)
    st = env_status(sid)
    prefix = ENV_PREFIX[env]
    out, _, _ = _run(sid, f'ls -d {prefix}* 2>/dev/null', 15)
    installed = {l.strip()[len(prefix):] for l in out.splitlines() if l.strip().startswith(prefix)}
    installed = sorted(installed, key=lambda v: tuple(int(n) for n in re.findall(r'\d+', v)), reverse=True)
    return {'stable': cat['stable'], 'dev': cat['dev'], 'installed': installed,
            'current': _current_version(env, st['envs'][env]['version']),
            'eol': cat.get('eol', []), 'label': ENVS[env]['label']}


# 指定版本安装的构建依赖（yum 复用 dnf 包名）
_BUILD_DEPS = {
    'nginx': {'apt': 'build-essential libpcre3-dev zlib1g-dev libssl-dev curl tar',
              'dnf': 'gcc make pcre-devel zlib-devel openssl-devel curl tar',
              'zypper': 'gcc make pcre-devel zlib-devel libopenssl-devel curl tar',
              'apk': 'build-base pcre-dev zlib-dev openssl-dev curl tar linux-headers'},
    'php': {'apt': 'build-essential pkg-config libxml2-dev libsqlite3-dev libcurl4-openssl-dev '
                   'libonig-dev libssl-dev zlib1g-dev libzip-dev libpng-dev libjpeg-dev libfreetype6-dev curl tar',
            'dnf': 'gcc make pkgconf-pkg-config libxml2-devel sqlite-devel libcurl-devel openssl-devel '
                   'zlib-devel libzip-devel oniguruma-devel libpng-devel libjpeg-turbo-devel freetype-devel curl tar',
            'zypper': 'gcc make pkg-config libxml2-devel sqlite3-devel libcurl-devel libopenssl-devel '
                      'zlib-devel libzip-devel oniguruma-devel libpng16-devel libjpeg8-devel freetype2-devel curl tar',
            'apk': 'build-base pkgconf libxml2-dev sqlite-dev curl-dev openssl-dev zlib-dev libzip-dev '
                   'oniguruma-dev libpng-dev libjpeg-turbo-dev freetype-dev curl tar linux-headers'},
    'python': {'apt': 'build-essential zlib1g-dev libssl-dev libffi-dev libsqlite3-dev libbz2-dev '
                      'liblzma-dev libreadline-dev libncurses-dev uuid-dev curl tar',
               'dnf': 'gcc make zlib-devel openssl-devel libffi-devel sqlite-devel bzip2-devel '
                      'xz-devel readline-devel ncurses-devel libuuid-devel curl tar',
               'zypper': 'gcc make zlib-devel libopenssl-devel libffi-devel sqlite3-devel libbz2-devel '
                         'xz-devel readline-devel ncurses-devel libuuid-devel curl tar',
               'apk': 'build-base zlib-dev openssl-dev libffi-dev sqlite-dev bzip2-dev xz-dev '
                      'readline-dev ncurses-dev util-linux-dev curl tar linux-headers'},
    'java': {'apt': 'curl tar gzip', 'dnf': 'curl tar gzip', 'zypper': 'curl tar gzip', 'apk': 'curl tar gzip'},
    'node': {'apt': 'curl tar xz-utils', 'dnf': 'curl tar xz', 'zypper': 'curl tar xz', 'apk': 'curl tar xz'},
    'go': {'apt': 'curl tar gzip', 'dnf': 'curl tar gzip', 'zypper': 'curl tar gzip', 'apk': 'curl tar gzip'},
    'dotnet': {'apt': 'curl libicu-dev', 'dnf': 'curl libicu', 'zypper': 'curl libicu', 'apk': ''},
}

_NGINX_MAIN_CONF = """user  nobody;
worker_processes  auto;
error_log  /var/log/nginx/error.log;
pid  /run/nginx.pid;
events { worker_connections  1024; }
http {
    include       mime.types;
    default_type  application/octet-stream;
    access_log  /var/log/nginx/access.log;
    sendfile  on;
    keepalive_timeout  65;
    include /etc/nginx/conf.d/*.conf;
}
"""

_NGINX_UNIT = """[Unit]
Description=nginx (WebSSH managed)
After=network.target

[Service]
Type=forking
PIDFile=/run/nginx.pid
ExecStartPre=/usr/sbin/nginx -t
ExecStart=/usr/sbin/nginx
ExecReload=/usr/sbin/nginx -s reload
ExecStop=/bin/kill -s QUIT $MAINPID

[Install]
WantedBy=multi-user.target
"""


def _php_fpm_unit(prefix):
    return (f"[Unit]\n"
            f"Description=PHP-FPM (WebSSH managed)\n"
            f"After=network.target\n\n"
            f"[Service]\n"
            f"Type=simple\n"
            f"RuntimeDirectory=php-fpm\n"
            f"RuntimeDirectoryMode=0755\n"
            f"ExecStart={prefix}/sbin/php-fpm --nodaemonize --fpm-config {prefix}/etc/php-fpm.conf\n"
            f"Restart=on-failure\n\n"
            f"[Install]\n"
            f"WantedBy=multi-user.target\n")


def _deps_cmd(pkg, names):
    base = {'apt': 'apt-get update -y && DEBIAN_FRONTEND=noninteractive apt-get install -y ',
            'dnf': 'dnf install -y ', 'yum': 'yum install -y ',
            'zypper': 'zypper -n install ', 'apk': 'apk add '}
    names = {**names, 'yum': names.get('yum') or names.get('dnf', '')}
    if pkg not in base or not names.get(pkg):
        raise IOError(f'当前包管理器（{pkg or "未识别"}）不支持指定版本自动安装，请参考官方文档手动安装')
    return base[pkg] + names[pkg]


def _dl(url, dest):
    """远端下载：优先 curl，回退 wget"""
    u, d = _q(url), _q(dest)
    return (f'if command -v curl >/dev/null 2>&1; then '
            f'curl -fSL --retry 2 --connect-timeout 20 -o {d} {u}; else wget -O {d} {u}; fi')


def _arch(sid):
    """返回 (node/jdk 架构名, go 架构名, adoptium 架构名)"""
    out, _, _ = _run(sid, 'uname -m', 10)
    m = out.strip()
    if m == 'x86_64':
        return 'x64', 'amd64', 'x64'
    if m in ('aarch64', 'arm64'):
        return 'arm64', 'arm64', 'aarch64'
    raise IOError(f'暂不支持在 CPU 架构 {m} 上指定版本安装（仅支持 x86_64 / aarch64）')


def _script_nginx(sid, v, pkg):
    prefix = ENV_PREFIX['nginx'] + v
    # 发行版包已带主配置/单位则沿用；源码首装时补齐（conf.d 与本站点模块约定一致）
    _, _, rc = _run(sid, 'test -f /etc/nginx/nginx.conf', 10)
    if rc != 0:
        _ok(sid, 'mkdir -p /etc/nginx/conf.d /var/log/nginx', 10)
        _write_file(sid, '/etc/nginx/nginx.conf', _NGINX_MAIN_CONF)
    _, _, rc = _run(sid, 'systemctl cat nginx >/dev/null 2>&1', 10)
    if rc != 0:
        _write_file(sid, '/etc/systemd/system/nginx.service', _NGINX_UNIT)
    return '\n'.join([
        'set -e', _deps_cmd(pkg, _BUILD_DEPS['nginx']),
        'mkdir -p /usr/local/src /etc/nginx/conf.d /var/log/nginx', 'cd /usr/local/src',
        _dl(env_catalog.source_url('nginx', v), f'nginx-{v}.tar.gz'),
        f'tar xzf nginx-{_q(v)}.tar.gz', f'cd nginx-{_q(v)}',
        f'./configure --prefix={_q(prefix)} --conf-path=/etc/nginx/nginx.conf '
        f'--error-log-path=/var/log/nginx/error.log --http-log-path=/var/log/nginx/access.log '
        f'--pid-path=/run/nginx.pid --with-http_ssl_module --with-http_v2_module '
        f'--with-http_stub_status_module --with-http_gzip_static_module',
        'make -j"$(nproc)"', 'make install',
        f'test -f /etc/nginx/mime.types || cp -f {_q(prefix)}/conf/mime.types /etc/nginx/mime.types',
        f'ln -sfn {_q(prefix)} /usr/local/nginx',
        f'ln -sf {_q(prefix)}/sbin/nginx /usr/sbin/nginx',
        f'ln -sf {_q(prefix)}/sbin/nginx /usr/local/bin/nginx',
        'systemctl daemon-reload', 'systemctl enable nginx >/dev/null 2>&1 || true',
        'nginx -t',
        'systemctl restart nginx 2>/dev/null || nginx -s reload 2>/dev/null || nginx',
    ])


def _script_php(sid, v, pkg):
    prefix = ENV_PREFIX['php'] + v
    # 单元 ExecStart 与版本绑定，每次安装/切换都重写；停用发行版 php-fpm 避免 socket 混淆
    _write_file(sid, '/etc/systemd/system/php-fpm.service', _php_fpm_unit(prefix))
    return '\n'.join([
        'set -e', _deps_cmd(pkg, _BUILD_DEPS['php']),
        'mkdir -p /usr/local/src', 'cd /usr/local/src',
        _dl(env_catalog.source_url('php', v), f'php-{v}.tar.gz'),
        f'tar xzf php-{_q(v)}.tar.gz', f'cd php-{_q(v)}',
        f'./configure --prefix={_q(prefix)} --with-config-file-path={_q(prefix)}/etc '
        f'--enable-fpm --with-fpm-user=nobody --with-fpm-group=nobody '
        f'--with-openssl --with-curl --with-zlib --enable-mbstring '
        f'--with-mysqli --with-pdo-mysql --with-sqlite3 --with-pdo-sqlite '
        f'--enable-sockets --with-zip --enable-gd --with-jpeg --with-freetype',
        'make -j"$(nproc)"', 'make install',
        f'test -f {_q(prefix)}/etc/php.ini || cp -f php.ini-production {_q(prefix)}/etc/php.ini',
        f'cp -f {_q(prefix)}/etc/php-fpm.conf.default {_q(prefix)}/etc/php-fpm.conf',
        f'cp -f {_q(prefix)}/etc/php-fpm.d/www.conf.default {_q(prefix)}/etc/php-fpm.d/www.conf',
        f"sed -i 's|^listen = .*|listen = /run/php-fpm/webssh.sock|' {_q(prefix)}/etc/php-fpm.d/www.conf",
        f"sed -i 's|^;listen.mode = .*|listen.mode = 0666|' {_q(prefix)}/etc/php-fpm.d/www.conf",
        f'ln -sf {_q(prefix)}/bin/php /usr/local/bin/php',
        f'ln -sf {_q(prefix)}/bin/phpize /usr/local/bin/phpize',
        f'ln -sf {_q(prefix)}/bin/php-config /usr/local/bin/php-config',
        f'ln -sf {_q(prefix)}/sbin/php-fpm /usr/local/sbin/php-fpm',
        "for u in $(systemctl list-unit-files 2>/dev/null | grep -oE 'php[0-9.]*-fpm\\.service'); do "
        'systemctl disable --now "$u" >/dev/null 2>&1 || true; done',
        'systemctl daemon-reload', 'systemctl enable php-fpm >/dev/null 2>&1 || true',
        'systemctl restart php-fpm',
    ])


def _script_python(sid, v, pkg):
    prefix = ENV_PREFIX['python'] + v
    mm = '.'.join(v.split('.')[:2])
    return '\n'.join([
        'set -e', _deps_cmd(pkg, _BUILD_DEPS['python']),
        'mkdir -p /usr/local/src', 'cd /usr/local/src',
        _dl(env_catalog.source_url('python', v), f'Python-{v}.tgz'),
        f'tar xzf Python-{_q(v)}.tgz', f'cd Python-{_q(v)}',
        f'./configure --prefix={_q(prefix)} --with-ensurepip=install',
        'make -j"$(nproc)"', 'make altinstall',
        f'ln -sf {_q(prefix)}/bin/python{mm} /usr/local/bin/python3',
        f'ln -sf {_q(prefix)}/bin/python{mm} /usr/local/bin/python{mm}',
        f'ln -sf {_q(prefix)}/bin/pip{mm} /usr/local/bin/pip3',
        'python3 -V',
    ])


def _script_java(sid, v, pkg):
    prefix = ENV_PREFIX['java'] + v
    _, _, jdk_arch = _arch(sid)
    url = f'https://api.adoptium.net/v3/binary/latest/{v}/ga/linux/{jdk_arch}/jdk/hotspot/normal/eclipse'
    return '\n'.join([
        'set -e', _deps_cmd(pkg, _BUILD_DEPS['java']),
        f'mkdir -p {_q(prefix)}',
        _dl(url, f'/tmp/webssh-jdk-{v}.tar.gz'),
        f'tar xzf /tmp/webssh-jdk-{_q(v)}.tar.gz -C {_q(prefix)} --strip-components=1',
        f'rm -f /tmp/webssh-jdk-{_q(v)}.tar.gz',
        f'ln -sfn {_q(prefix)} /usr/local/java',
        'for b in java javac jar javadoc keytool; do ln -sf /usr/local/java/bin/$b /usr/local/bin/$b; done',
        'java -version',
    ])


def _script_node(sid, v, pkg):
    prefix = ENV_PREFIX['node'] + v
    node_arch, _, _ = _arch(sid)
    url = f'https://nodejs.org/dist/v{v}/node-v{v}-linux-{node_arch}.tar.xz'
    return '\n'.join([
        'set -e', _deps_cmd(pkg, _BUILD_DEPS['node']),
        f'mkdir -p {_q(prefix)}',
        _dl(url, f'/tmp/webssh-node-{v}.tar.xz'),
        f'tar xJf /tmp/webssh-node-{_q(v)}.tar.xz -C {_q(prefix)} --strip-components=1',
        f'rm -f /tmp/webssh-node-{_q(v)}.tar.xz',
        f'ln -sfn {_q(prefix)} /usr/local/node',
        'for b in node npm npx corepack; do if test -e /usr/local/node/bin/$b; then '
        'ln -sf /usr/local/node/bin/$b /usr/local/bin/$b; fi; done',
        'node -v',
    ])


def _script_go(sid, v, pkg):
    prefix = ENV_PREFIX['go'] + v
    _, go_arch, _ = _arch(sid)
    url = f'https://go.dev/dl/go{v}.linux-{go_arch}.tar.gz'
    return '\n'.join([
        'set -e', _deps_cmd(pkg, _BUILD_DEPS['go']),
        f'mkdir -p {_q(prefix)}',
        _dl(url, f'/tmp/webssh-go-{v}.tar.gz'),
        f'tar xzf /tmp/webssh-go-{_q(v)}.tar.gz -C {_q(prefix)} --strip-components=1',
        f'rm -f /tmp/webssh-go-{_q(v)}.tar.gz',
        f'ln -sfn {_q(prefix)} /usr/local/go',
        'ln -sf /usr/local/go/bin/go /usr/local/bin/go',
        'ln -sf /usr/local/go/bin/gofmt /usr/local/bin/gofmt',
        'go version',
    ])


def _script_dotnet(sid, v, pkg):
    if pkg == 'apk':
        raise IOError('.NET 官方不支持 Alpine/musl，无法自动安装，请参考官方文档手动安装')
    prefix = ENV_PREFIX['dotnet'] + v
    return '\n'.join([
        'set -e', _deps_cmd(pkg, _BUILD_DEPS['dotnet']),
        _dl('https://dot.net/v1/dotnet-install.sh', '/tmp/webssh-dotnet-install.sh'),
        f'bash /tmp/webssh-dotnet-install.sh --version {_q(v)} --install-dir {_q(prefix)} --no-path',
        f'ln -sfn {_q(prefix)} /usr/local/dotnet',
        f'ln -sf {_q(prefix)}/dotnet /usr/local/bin/dotnet',
        'dotnet --version',
    ])


_SCRIPTS = {'nginx': _script_nginx, 'php': _script_php, 'python': _script_python,
            'java': _script_java, 'node': _script_node, 'go': _script_go, 'dotnet': _script_dotnet}
# 源码编译类耗时较长，放宽超时
_TIMEOUTS = {'nginx': 1800, 'php': 1800, 'python': 1800}


def _install_versioned(sid, env, v, pkg):
    script = _SCRIPTS[env](sid, v, pkg)
    out, err, rc = _run(sid, script, _TIMEOUTS.get(env, 600))
    if rc != 0:
        raise IOError(f'{ENVS[env]["label"]} {v} 安装失败: '
                      f'{(err or out).strip()[-400:] or "exit " + str(rc)}')


def require_envs(sid, site_type):
    st = env_status(sid)
    missing = [ENVS[n]['label'] for n in TYPE_ENVS.get(site_type, ())
               if not st['envs'][n]['installed']]
    if missing:
        raise ValueError('未安装 ' + '、'.join(missing) + '，请先在页面上点击自动安装')
    return st


# ---------------- 输入校验 ----------------

def check_payload(d, site_type):
    """校验并归一化站点表单，返回可入库字段"""
    if site_type not in SITE_TYPES:
        raise ValueError('无效的站点类型')
    p = {'type': site_type,
         'name': (d.get('name') or '').strip(),
         'domains': (d.get('domains') or '').strip(),
         'root': (d.get('root') or '').strip(),
         'port': int(d.get('port') or 0),
         'target': (d.get('target') or '').strip(),
         'host_header': (d.get('host_header') or '').strip() or '$http_host',
         'cmd': (d.get('cmd') or '').strip(),
         'run_user': (d.get('run_user') or 'root').strip(),
         'env_vars': (d.get('env_vars') or '').strip(),
         'autostart': 1 if d.get('autostart', True) else 0,
         'enabled': 1 if d.get('enabled', True) else 0,
         'remark': (d.get('remark') or '').strip()[:200]}
    domains = []
    for line in p['domains'].splitlines():
        line = line.strip()
        if not line:
            continue
        if not _DOMAIN_RE.match(line):
            raise ValueError(f'域名格式非法: {line}')
        domains.append(line)
    # 域名行附带端口时（如 www.a.com:88），取首个端口作为监听端口
    if site_type in NGINX_TYPES:
        for dm in domains:
            if dm.rfind(':') > dm.rfind(']') and ':' in dm:
                if not p['port']:
                    p['port'] = int(dm.rsplit(':', 1)[1])
        p['domains'] = '\n'.join(re.sub(r':\d{1,5}$', '', dm) for dm in domains)
        if not domains:
            raise ValueError('请填写至少一个域名')
        if not p['port']:
            p['port'] = 80
        if not 1 <= p['port'] <= 65535:
            raise ValueError('监听端口超出范围')
        if not p['name']:
            p['name'] = re.sub(r':\d{1,5}$', '', domains[0])
        if site_type in ('php', 'html'):
            if not p['root']:
                p['root'] = '/www/wwwroot/' + re.sub(r'[^A-Za-z0-9_.-]', '_', p['name'])
            if not _DIR_RE.match(p['root']):
                raise ValueError('根目录必须为绝对路径且不含特殊字符')
        else:  # proxy
            if not _TARGET_RE.match(p['target']):
                raise ValueError('代理目标需为 http(s):// 地址或 unix:/path 套接字')
            p['root'] = ''
    else:
        p['domains'] = '\n'.join(re.sub(r':\d{1,5}$', '', dm) for dm in domains)
        if not p['name']:
            raise ValueError('请填写项目名称')
        if not p['cmd']:
            raise ValueError('请填写启动命令')
        if not p['root']:
            raise ValueError('请填写项目路径')
        if not _DIR_RE.match(p['root']):
            raise ValueError('项目路径必须为绝对路径且不含特殊字符')
        if p['port'] and not 1 <= p['port'] <= 65535:
            raise ValueError('项目端口超出范围')
        if domains and not p['port']:
            raise ValueError('绑定域名需同时填写项目端口（用于 Nginx 反向代理）')
        if not _USER_RE.match(p['run_user']):
            raise ValueError('运行用户格式非法')
        for line in p['env_vars'].splitlines():
            if line.strip() and not _ENV_RE.match(line.strip()):
                raise ValueError(f'环境变量格式非法（应为 KEY=value）: {line}')
    if not _NAME_RE.match(p['name']):
        raise ValueError('名称含非法字符或超长（最多 64 字符）')
    return p


# ---------------- Nginx 配置 / systemd 单元生成 ----------------

def _conf_path(site, disabled=False):
    return f"{CONF_DIR}/webssh_site_{site['id']}.conf" + ('.disabled' if disabled else '')


def _unit_name(site):
    return f"webssh-site-{site['id']}"


def _php_backend(sid):
    """探测 php-fpm 监听地址：优先 WebSSH 托管 socket，其次发行版 socket，回退 127.0.0.1:9000"""
    out, _, _ = _run(sid, 'ls /run/php-fpm/webssh.sock /run/php/php*-fpm.sock /var/run/php/php*-fpm.sock '
                          '/var/run/php-fpm/*.sock /run/php-fpm/*.sock 2>/dev/null | head -1', 15)
    sock = out.strip()
    return f'unix:{sock}' if sock else '127.0.0.1:9000'


def _nginx_conf(sid, site):
    sid_ = site['id']
    domains = ' '.join(site['domains'].split())
    head = (f"# WebSSH site {sid_} {site['name']} (managed by WebSSH)\n"
            f"server {{\n"
            f"    listen {site['port']};\n"
            f"    listen [::]:{site['port']};\n"
            f"    server_name {domains};\n"
            f"    access_log /var/log/nginx/webssh_site_{sid_}.access.log;\n"
            f"    error_log /var/log/nginx/webssh_site_{sid_}.error.log;\n")
    if site['type'] in ('php', 'html'):
        body = (f"    root {_q(site['root'])};\n"
                f"    index index.php index.html index.htm;\n"
                f"    location / {{\n"
                f"        try_files $uri $uri/ /index.php?$query_string;\n"
                f"    }}\n")
        if site['type'] == 'php':
            body += (f"    location ~ [^/]\\.php(/|$) {{\n"
                     f"        fastcgi_pass {_php_backend(sid)};\n"
                     f"        fastcgi_index index.php;\n"
                     f"        fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;\n"
                     f"        include fastcgi_params;\n"
                     f"    }}\n")
    else:  # proxy / 运行类项目绑定域名
        target = site['target'] if site['type'] == 'proxy' \
            else f"http://127.0.0.1:{site['port']}"
        host = site['host_header'] or '$http_host'
        body = (f"    location / {{\n"
                f"        proxy_pass {target};\n"
                f"        proxy_set_header Host {host};\n"
                f"        proxy_set_header X-Real-IP $remote_addr;\n"
                f"        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n"
                f"        proxy_set_header X-Forwarded-Proto $scheme;\n"
                f"        proxy_http_version 1.1;\n"
                f"        proxy_set_header Upgrade $http_upgrade;\n"
                f"        proxy_set_header Connection $http_connection;\n"
                f"    }}\n")
    return head + body + '}\n'


def _unit_content(site):
    envs = ''.join(f'Environment={_q(line.strip())}\n'
                   for line in site['env_vars'].splitlines() if line.strip())
    return (f"[Unit]\n"
            f"Description=WebSSH site {site['id']} {site['name']}\n"
            f"After=network.target\n\n"
            f"[Service]\n"
            f"Type=simple\n"
            f"User={site['run_user']}\n"
            f"WorkingDirectory={site['root']}\n"
            f"{envs}"
            f"ExecStart=/bin/bash -lc {_q(site['cmd'])}\n"
            f"Restart=on-failure\n"
            f"RestartSec=5\n\n"
            f"[Install]\n"
            f"WantedBy=multi-user.target\n")


def _nginx_reload(sid):
    out, err, rc = _run(sid, 'nginx -t 2>&1', 30)
    if rc != 0:
        raise IOError('Nginx 配置校验失败: ' + (out or err).strip()[-300:])
    _run(sid, 'systemctl reload nginx 2>/dev/null || nginx -s reload', 30)


def _apply_nginx(sid, site):
    conf = _nginx_conf(sid, site)
    _ok(sid, f'mkdir -p {_q(CONF_DIR)}', 15)
    path = _conf_path(site)
    _write_file(sid, path, conf)
    out, err, rc = _run(sid, 'nginx -t 2>&1', 30)
    if rc != 0:
        _run(sid, f'rm -f {_q(path)}', 15)
        raise IOError('Nginx 配置校验失败: ' + (out or err).strip()[-300:])
    if not site['enabled']:
        _run(sid, f'mv -f {_q(path)} {_q(_conf_path(site, True))}', 15)
    else:
        _run(sid, f'rm -f {_q(_conf_path(site, True))}', 15)
    _nginx_reload(sid)


def _apply_unit(sid, site):
    _ok(sid, f'mkdir -p {_q(site["root"])}', 15)
    _write_file(sid, f'{UNIT_DIR}/{_unit_name(site)}.service', _unit_content(site))
    _ok(sid, 'systemctl daemon-reload', 30)
    unit = _q(_unit_name(site))
    _run(sid, f'systemctl {"enable" if site["autostart"] else "disable"} {unit} 2>/dev/null', 30)
    if site['enabled']:
        _ok(sid, f'systemctl restart {unit}', 60)
    else:
        _run(sid, f'systemctl stop {unit} 2>/dev/null', 60)


def apply_site(sid, site):
    """写入/更新远端配置并生效；运行类项目可同时生成域名反代配置"""
    if site['type'] in NGINX_TYPES:
        _apply_nginx(sid, site)
        if site['type'] in ('php', 'html'):
            _ok(sid, f'mkdir -p {_q(site["root"])}', 15)
            if site['type'] == 'html':
                _run(sid, f'test -f {_q(site["root"] + "/index.html")} || '
                          f'echo {_q("<!doctype html><meta charset=utf-8><title>站点已创建</title><h1>站点已创建</h1><p>由 WebSSH 生成，请替换为您的页面。</p>")} '
                          f'> {_q(site["root"] + "/index.html")}', 15)
    else:
        _apply_unit(sid, site)
        if site['domains']:
            _apply_nginx(sid, site)
        else:
            remove_nginx(sid, site)


def remove_nginx(sid, site):
    _run(sid, f'rm -f {_q(_conf_path(site))} {_q(_conf_path(site, True))}', 15)


def remove_site(sid, site):
    if site['type'] in NGINX_TYPES:
        remove_nginx(sid, site)
        _run(sid, 'nginx -t >/dev/null 2>&1 && (systemctl reload nginx 2>/dev/null || nginx -s reload)', 30)
    else:
        unit = _q(_unit_name(site))
        _run(sid, f'systemctl stop {unit} 2>/dev/null; systemctl disable {unit} 2>/dev/null; '
                  f'rm -f {_q(UNIT_DIR + "/" + _unit_name(site) + ".service")}; systemctl daemon-reload', 60)
        remove_nginx(sid, site)
        _run(sid, 'nginx -t >/dev/null 2>&1 && (systemctl reload nginx 2>/dev/null || nginx -s reload)', 30)


# ---------------- 状态 / 操作 / 日志 ----------------

def sites_status(sid, sites):
    """一次 SSH 会话批量取状态：nginx 类看配置文件，运行类看 systemd"""
    if not sites:
        return {}
    parts = []
    for s in sites:
        if s['type'] in NGINX_TYPES:
            p, pd = _q(_conf_path(s)), _q(_conf_path(s, True))
            parts.append(f"printf '{s['id']}|'; if test -f {p}; then echo enabled; "
                         f"elif test -f {pd}; then echo stopped; else echo missing; fi")
        else:
            parts.append(f"printf '{s['id']}|'; systemctl is-active {_q(_unit_name(s))} 2>/dev/null || true")
    out, _, _ = _run(sid, '; '.join(parts), 40)
    st = {}
    for line in out.splitlines():
        cols = line.strip().split('|', 1)
        if len(cols) == 2 and cols[0].isdigit():
            v = cols[1]
            st[int(cols[0])] = 'running' if v in ('enabled', 'active') \
                else ('stopped' if v in ('stopped', 'inactive', 'failed', 'deactivating') else 'missing')
    return st


def site_action(sid, site, action):
    if action not in ('start', 'stop', 'restart'):
        raise ValueError('无效的操作')
    if site['type'] in NGINX_TYPES:
        p, pd = _conf_path(site), _conf_path(site, True)
        if action == 'start':
            out, _, rc = _run(sid, f'test -f {_q(p)} || test -f {_q(pd)}', 15)
            if rc != 0:
                _apply_nginx(sid, {**site, 'enabled': 1})
            else:
                _ok(sid, f'test -f {_q(p)} || mv -f {_q(pd)} {_q(p)}', 15)
        elif action == 'stop':
            _run(sid, f'test -f {_q(p)} && mv -f {_q(p)} {_q(pd)} || true', 15)
        _nginx_reload(sid)
        return 1 if action != 'stop' else 0
    unit = _q(_unit_name(site))
    _ok(sid, f'systemctl {action} {unit}', 90)
    return 1 if action != 'stop' else 0


def site_logs(sid, site, lines=200, kind=''):
    lines = min(2000, max(10, int(lines)))
    if site['type'] in NGINX_TYPES:
        kind = kind if kind in ('access', 'error') else 'error'
        path = f'/var/log/nginx/webssh_site_{site["id"]}.{kind}.log'
        out, err, rc = _run(sid, f'tail -n {lines} {_q(path)} 2>&1', 30)
        return out if rc == 0 else f'读取失败: {(out or err).strip()[:200]}'
    out, _, _ = _run(sid, f'journalctl -u {_q(_unit_name(site))} -n {lines} --no-pager 2>&1', 40)
    return out


def site_conf(sid, site):
    """读取远端实际生效的配置（nginx conf / systemd unit）"""
    result = {}
    if site['type'] in NGINX_TYPES or site['domains']:
        for path in (_conf_path(site), _conf_path(site, True)):
            out, _, rc = _run(sid, f'cat {_q(path)} 2>/dev/null', 15)
            if rc == 0 and out.strip():
                result['nginx'] = {'path': path, 'content': out}
                break
    if site['type'] not in NGINX_TYPES:
        path = f'{UNIT_DIR}/{_unit_name(site)}.service'
        out, _, rc = _run(sid, f'cat {_q(path)} 2>/dev/null', 15)
        if rc == 0 and out.strip():
            result['unit'] = {'path': path, 'content': out}
    return result


def open_port(sid, port):
    """放行端口（防火墙未安装/未启用时静默跳过，返回提示）"""
    if not port:
        return ''
    try:
        fw = ssh_manager.get_firewall(sid)
        if not fw.get('installed') or not fw.get('active', True):
            return '（防火墙未启用，无需放行）'
        ssh_manager.firewall_action(sid, 'allow', str(port))
        return f'，已放行端口 {port}'
    except Exception as e:
        return f'（端口 {port} 放行失败: {str(e)[:120]}）'