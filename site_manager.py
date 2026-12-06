"""网站管理：站点（PHP/HTML/反向代理）经 SSH 生成 Nginx 配置实现，
运行类项目（Java/Node/Go/Python/Net/其他）经 systemd 单元托管。
环境缺失时按包管理器自动安装；输入一律 shlex.quote + 正则校验。"""
import base64
import re
import shlex
import time

import database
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
        'detect': 'command -v nginx || ls /usr/local/nginx/sbin/nginx /usr/local/openresty/nginx/sbin/nginx '
                  '/www/server/nginx/sbin/nginx /opt/nginx/sbin/nginx 2>/dev/null | head -1 | grep .',
        'version': '$(command -v nginx || ls /usr/local/nginx/sbin/nginx /usr/local/openresty/nginx/sbin/nginx '
                   '/www/server/nginx/sbin/nginx /opt/nginx/sbin/nginx 2>/dev/null | head -1) -v 2>&1 | head -1',
        'install': {'apt': '(apt-get update -y || true) && DEBIAN_FRONTEND=noninteractive apt-get install -y nginx',
                    'dnf': 'dnf install -y nginx', 'yum': 'yum install -y nginx',
                    'zypper': 'zypper -n install nginx', 'apk': 'apk add nginx'},
        'service': 'nginx',
    },
    'php': {
        'label': 'PHP',
        'detect': 'command -v php || command -v php-fpm || ls /usr/sbin/php*-fpm /usr/sbin/php-fpm* 2>/dev/null | head -1 | grep .',
        'version': '$(command -v php || command -v php-fpm || ls /usr/sbin/php*-fpm /usr/sbin/php-fpm* 2>/dev/null | head -1) -v 2>&1 | head -1',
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
    ng_cfg = database.get_nginx_setting(sid) or {}
    parts = []
    for name, e in ENVS.items():
        detect, version = e['detect'], e['version']
        if name == 'nginx' and ng_cfg.get('bin_path'):  # 接管时记录的二进制优先
            b = _q(ng_cfg['bin_path'])
            detect, version = f'test -x {b}', f'{b} -v 2>&1 | head -1'
        # 版本捕获到变量后带换行输出：避免版本为空时 printf 不换行，
        # 导致下一环境的输出拼接到本行（如 PHP 版本误显示 java|0|）
        parts.append(f"printf '{name}|'; if ({detect}) >/dev/null 2>&1; then "
                     f"v=$( ({version}) 2>/dev/null | head -1 ); printf '1|%s\\n' \"$v\"; "
                     f"else printf '0|\\n'; fi")
    parts.append("printf 'nginx_running|'; if systemctl is-active nginx >/dev/null 2>&1 "
                 "|| pgrep -x nginx >/dev/null 2>&1; then echo active; else echo inactive; fi")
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
    # 卸载入口判定：仅支持卸载的环境且已安装时探测安装形态
    form = ''
    if env in UNINSTALL_ENVS and st['envs'][env]['installed']:
        form, _ = _env_install_form(sid, env)
    return {'stable': cat['stable'], 'dev': cat['dev'], 'installed': installed,
            'current': _current_version(env, st['envs'][env]['version']),
            'eol': cat.get('eol', []), 'label': ENVS[env]['label'],
            'install_form': form, 'uninstallable': form not in ('', 'custom')}


# 指定版本安装的构建依赖（yum 复用 dnf 包名；nginx 依赖走 _ensure_nginx_deps 逐组保障）
_BUILD_DEPS = {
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

def _nginx_main_conf(user, group):
    return f"""user  {user} {group};
worker_processes  auto;
error_log  /var/log/nginx/error.log;
pid  /run/nginx.pid;
events {{ worker_connections  1024; }}
http {{
    include       mime.types;
    default_type  application/octet-stream;
    access_log  /var/log/nginx/access.log;
    sendfile  on;
    keepalive_timeout  65;
    include /etc/nginx/conf.d/*.conf;
}}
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

# worker 运行用户探测：优先本机已有 www-data/nginx/nobody（用户与组同名存在），
# Debian 系 nobody 组实为 nogroup 单独兼容；均无则创建 nginx 系统用户。
# 避免 user nobody 在缺组机器上 getgrnam 失败致 nginx -t/启动失败
_RUN_USER_PROBE = (
    'uok(){ grep -q "^$1:" /etc/passwd; }; gok(){ grep -q "^$1:" /etc/group; }; '
    'for u in www-data nginx nobody; do if uok "$u" && gok "$u"; then echo "$u $u"; exit 0; fi; done; '
    'if uok nobody && gok nogroup; then echo nobody nogroup; exit 0; fi; '
    'if command -v useradd >/dev/null 2>&1; then '
    'groupadd -r nginx >/dev/null 2>&1 || true; '
    'useradd -r -g nginx -s /sbin/nologin -d /nonexistent nginx >/dev/null 2>&1 || true; '
    'elif command -v adduser >/dev/null 2>&1; then '
    'addgroup -S nginx >/dev/null 2>&1 || true; '
    'adduser -S -D -H -G nginx -s /sbin/nologin nginx >/dev/null 2>&1 || true; fi; '
    'if uok nginx && gok nginx; then echo nginx nginx; else echo FAIL; fi'
)


def _run_user(sid):
    """返回 nginx/php-fpm worker 的 (用户, 组)，适配发行版差异"""
    out, _, _ = _run(sid, _RUN_USER_PROBE, 60)
    cols = out.strip().split()
    if len(cols) != 2 or cols[0] == 'FAIL':
        raise IOError('无法确定 worker 运行用户：无可用系统用户且自动创建 nginx 用户失败')
    return cols[0], cols[1]


def _fix_conf_user(sid, ru, rg):
    """存量主配置的 user/组可能本机不存在（或缺失致回退编译默认 nobody），
    安装前校验并修复，避免 nginx -t 报 getgrnam/getpwnam 失败终止安装"""
    out, _, _ = _run(sid, "sed -n 's/^user[[:space:]]*\\([^;]*\\);.*/\\1/p' /etc/nginx/nginx.conf | head -1", 10)
    toks = out.strip().split()
    u = toks[0] if toks else ''
    g = toks[1] if len(toks) > 1 else u
    if u and re.fullmatch(r'[\w-]+', u) and re.fullmatch(r'[\w-]+', g):
        _, _, rc = _run(sid, f'grep -q {_q("^" + u + ":")} /etc/passwd '
                             f'&& grep -q {_q("^" + g + ":")} /etc/group', 10)
        if rc == 0:
            return
    if toks:
        _run(sid, f'sed -i {_q(f"s/^user .*/user {ru} {rg};/")} /etc/nginx/nginx.conf', 10)
    else:  # 无 user 指令：首行补入，避免回退编译默认 nobody
        _run(sid, f'printf {_q(f"user {ru} {rg};\n")} > /tmp/.ws_ng_user '
                  f'&& cat /etc/nginx/nginx.conf >> /tmp/.ws_ng_user '
                  f'&& mv -f /tmp/.ws_ng_user /etc/nginx/nginx.conf', 10)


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


# nginx 源码编译依赖组：探测键 + 各包管理器候选包名。
# 发行版/版本间包名有差异（pcre/pcre2、openssl 命名等），候选逐个尝试，
# 避免单个包不可用导致整组安装失败而终止整个安装流程
_NGINX_DEP_KEYS = {'toolchain': ('cc', 'make'), 'pcre': ('pcre',), 'zlib': ('zlib',),
                   'ssl': ('ssl',), 'fetch': ('fetch',), 'tar': ('tar',)}
_NGINX_DEP_LABELS = {'toolchain': 'C 编译器/make', 'pcre': 'PCRE 开发库', 'zlib': 'zlib 开发库',
                     'ssl': 'OpenSSL 开发库', 'fetch': 'curl/wget 下载工具', 'tar': 'tar'}
_NGINX_DEP_PKGS = {
    'toolchain': {'apt': ['build-essential', 'gcc', 'make'], 'dnf': ['gcc', 'make'],
                  'zypper': ['gcc', 'make'], 'apk': ['build-base', 'gcc', 'make']},
    'pcre': {'apt': ['libpcre2-dev', 'libpcre3-dev'], 'dnf': ['pcre2-devel', 'pcre-devel'],
             'zypper': ['pcre2-devel', 'pcre-devel'], 'apk': ['pcre2-dev', 'pcre-dev']},
    'zlib': {'apt': ['zlib1g-dev'], 'dnf': ['zlib-devel'], 'zypper': ['zlib-devel'], 'apk': ['zlib-dev']},
    'ssl': {'apt': ['libssl-dev'], 'dnf': ['openssl-devel'], 'zypper': ['libopenssl-devel'], 'apk': ['openssl-dev']},
    'fetch': {'apt': ['curl', 'wget'], 'dnf': ['curl', 'wget'], 'zypper': ['curl', 'wget'], 'apk': ['curl', 'wget']},
    'tar': {'apt': ['tar'], 'dnf': ['tar'], 'zypper': ['tar'], 'apk': ['tar']},
}
_NGINX_DEP_PROBE = '; '.join([
    "printf 'cc|'; if command -v cc >/dev/null 2>&1 || command -v gcc >/dev/null 2>&1; then echo 1; else echo 0; fi",
    "printf 'make|'; if command -v make >/dev/null 2>&1; then echo 1; else echo 0; fi",
    "printf 'pcre|'; if ls /usr/include/pcre2.h /usr/include/pcre.h /usr/local/include/pcre2.h /usr/local/include/pcre.h >/dev/null 2>&1; then echo 1; else echo 0; fi",
    "printf 'zlib|'; if ls /usr/include/zlib.h /usr/local/include/zlib.h >/dev/null 2>&1; then echo 1; else echo 0; fi",
    "printf 'ssl|'; if ls /usr/include/openssl/ssl.h /usr/local/include/openssl/ssl.h >/dev/null 2>&1; then echo 1; else echo 0; fi",
    "printf 'fetch|'; if command -v curl >/dev/null 2>&1 || command -v wget >/dev/null 2>&1; then echo 1; else echo 0; fi",
    "printf 'tar|'; if command -v tar >/dev/null 2>&1; then echo 1; else echo 0; fi",
])
# 可源码兜底的发展库组：包安装失败时下载源码由 nginx configure 内置编译，
# 不依赖发行版软件源（源损坏/EOL/仓库不可达时仍可完成安装）
_NGINX_BUNDLEABLE = ('pcre', 'zlib', 'ssl')
_NGINX_SRC_FLAG = {'pcre': 'pcre', 'zlib': 'zlib', 'ssl': 'openssl'}
_NGINX_SRC = {
    'zlib': ('zlib-1.3.1', ['https://zlib.net/zlib-1.3.1.tar.gz',
                            'https://github.com/madler/zlib/releases/download/v1.3.1/zlib-1.3.1.tar.gz',
                            'https://sourceforge.net/projects/libpng/files/zlib/1.3.1/zlib-1.3.1.tar.gz/download']),
    # 1.1.1w 兼容全部 nginx 版本（OpenSSL 3 仅 nginx>=1.21.5 支持）
    'ssl': ('openssl-1.1.1w', ['https://www.openssl.org/source/openssl-1.1.1w.tar.gz',
                               'https://github.com/openssl/openssl/releases/download/OpenSSL_1_1_1w/openssl-1.1.1w.tar.gz',
                               'https://www.openssl.org/source/old/1.1.1/openssl-1.1.1w.tar.gz']),
}
# PCRE2 仅 nginx>=1.21.5 支持，老版本回退 PCRE1
_PCRE2_SRC = ('pcre2-10.42', ['https://github.com/PCRE2Project/pcre2/releases/download/pcre2-10.42/pcre2-10.42.tar.gz',
                              'https://sourceforge.net/projects/pcre/files/pcre2/10.42/pcre2-10.42.tar.gz/download'])
_PCRE1_SRC = ('pcre-8.45', ['https://sourceforge.net/projects/pcre/files/pcre/8.45/pcre-8.45.tar.gz/download',
                            'https://ftp.exim.org/pub/pcre/pcre-8.45.tar.gz'])


def _pkg_install(pkg, names):
    base = {'apt': 'DEBIAN_FRONTEND=noninteractive apt-get install -y ',
            'dnf': 'dnf install -y ', 'yum': 'yum install -y ',
            'zypper': 'zypper -n install ', 'apk': 'apk add '}
    return base[pkg] + ' '.join(names)


def _ensure_nginx_deps(sid, pkg):
    """编译前探测并补齐 nginx 依赖：整组安装失败时逐包 + 备选包名回退，再复查。
    返回仍缺但可源码兜底的发展库组（pcre/zlib/ssl），由调用方内置编译；
    工具链等无法兜底的依赖确缺才报错，避免编译中途因缺依赖而终止"""
    def probe():
        out, _, _ = _run(sid, _NGINX_DEP_PROBE, 30)
        got = {}
        for line in out.splitlines():
            cols = line.strip().split('|', 1)
            if len(cols) == 2:
                got[cols[0]] = cols[1] == '1'
        return got

    got = probe()
    missing = [g for g, keys in _NGINX_DEP_KEYS.items() if not all(got.get(k) for k in keys)]
    if not missing:
        return []
    last_err = ''
    if pkg in ('apt', 'dnf', 'yum', 'zypper', 'apk'):
        if pkg == 'apt':  # 容忍部分软件源更新失败，避免因此终止安装
            _run(sid, 'apt-get update -y || true', 300)
        elif pkg == 'apk':
            _run(sid, 'apk update || true', 120)
        for g in missing:
            names = _NGINX_DEP_PKGS[g].get(pkg) or _NGINX_DEP_PKGS[g].get('dnf')
            out, err, rc = _run(sid, _pkg_install(pkg, names), 600)
            if rc != 0:  # 单个包名不可用会致整组失败，回退逐包安装
                last_err = (err or out).strip()[-200:]
                for n in names:
                    o, e, r = _run(sid, _pkg_install(pkg, [n]) + ' || true', 300)
                    if r != 0:
                        last_err = (e or o).strip()[-200:] or last_err
        got = probe()
        still = [g for g in missing if not all(got.get(k) for k in _NGINX_DEP_KEYS[g])]
    else:
        still = missing
    hard = [g for g in still if g not in _NGINX_BUNDLEABLE]
    if hard:
        labels = '、'.join(_NGINX_DEP_LABELS[g] for g in hard)
        if pkg not in ('apt', 'dnf', 'yum', 'zypper', 'apk'):
            raise IOError(f'未识别的包管理器（{pkg or "未识别"}），无法自动补齐 nginx 编译依赖: {labels}')
        raise IOError(f'缺少 nginx 编译依赖: {labels}，自动安装失败'
                      + (f'（{last_err}）' if last_err else '')
                      + '，请按发行版手动安装后重试')
    return [g for g in still if g in _NGINX_BUNDLEABLE]


def _dl(url, dest):
    """远端下载：优先 curl，回退 wget"""
    u, d = _q(url), _q(dest)
    return (f'if command -v curl >/dev/null 2>&1; then '
            f'curl -fSL --retry 2 --connect-timeout 20 -o {d} {u}; else wget -O {d} {u}; fi')


def _dl_multi(urls, dest):
    """多镜像依次尝试下载（单一镜像不可达时自动切换），全部失败才终止"""
    us, d = ' '.join(_q(u) for u in urls), _q(dest)
    return (f'ok=0; for u in {us}; do '
            f'if command -v curl >/dev/null 2>&1; then '
            f'curl -fSL --retry 1 --connect-timeout 20 -o {d} "$u" && ok=1 && break; '
            f'else wget -O {d} "$u" && ok=1 && break; fi; done; '
            f'if [ "$ok" != 1 ]; then echo "源码包下载失败: {dest}" >&2; exit 1; fi')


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
    need_src = _ensure_nginx_deps(sid, pkg)
    # 开发库包安装失败时下载源码由 nginx 内置编译（多镜像依次尝试）
    srcs = {}
    if 'pcre' in need_src:
        srcs['pcre'] = _PCRE2_SRC if tuple(int(x) for x in v.split('.')) >= (1, 21, 5) else _PCRE1_SRC
    for g in ('zlib', 'ssl'):
        if g in need_src:
            srcs[g] = _NGINX_SRC[g]
    if 'ssl' in srcs:  # OpenSSL 源码 Configure 依赖 perl，缺失时先补
        _, _, rc = _run(sid, 'command -v perl', 10)
        if rc != 0 and pkg in ('apt', 'dnf', 'yum', 'zypper', 'apk'):
            _run(sid, _pkg_install(pkg, ['perl']) + ' || true', 300)
            _, _, rc = _run(sid, 'command -v perl', 10)
        if rc != 0:
            raise IOError('OpenSSL 源码内置编译需要 perl，自动安装失败，请手动安装 perl 后重试')
    pre, flags = [], []
    for g, (d, urls) in srcs.items():
        pre += [_dl_multi(urls, f'/usr/local/src/{d}.tar.gz'), f'tar xzf {_q(d)}.tar.gz']
        flags.append(f'--with-{_NGINX_SRC_FLAG[g]}=../{_q(d)}')
    if pre:
        pre.insert(0, 'echo "WebSSH: 软件源开发库不可用，改用源码内置编译: '
                   + ' '.join(srcs) + '"')
    # worker 运行用户适配本机（Debian 系 nobody 组为 nogroup 等），避免 getgrnam 失败
    ru, rg = _run_user(sid)
    # 发行版包已带主配置/单位则沿用；源码首装时补齐（conf.d 与本站点模块约定一致）
    _, _, rc = _run(sid, 'test -f /etc/nginx/nginx.conf', 10)
    if rc != 0:
        _ok(sid, 'mkdir -p /etc/nginx/conf.d /var/log/nginx', 10)
        _write_file(sid, '/etc/nginx/nginx.conf', _nginx_main_conf(ru, rg))
    else:
        _fix_conf_user(sid, ru, rg)
    _, _, rc = _run(sid, 'systemctl cat nginx >/dev/null 2>&1', 10)
    if rc != 0:
        _write_file(sid, '/etc/systemd/system/nginx.service', _NGINX_UNIT)
    return '\n'.join([
        'set -e',
        'mkdir -p /usr/local/src /etc/nginx/conf.d /var/log/nginx', 'cd /usr/local/src',
        *pre,
        _dl(env_catalog.source_url('nginx', v), f'nginx-{v}.tar.gz'),
        f'tar xzf nginx-{_q(v)}.tar.gz', f'cd nginx-{_q(v)}',
        f'./configure --prefix={_q(prefix)} --conf-path=/etc/nginx/nginx.conf '
        f'--error-log-path=/var/log/nginx/error.log --http-log-path=/var/log/nginx/access.log '
        f'--pid-path=/run/nginx.pid --with-http_ssl_module --with-http_v2_module '
        f'--with-http_stub_status_module --with-http_gzip_static_module'
        + (' ' + ' '.join(flags) if flags else ''),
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
    ru, rg = _run_user(sid)
    # 单元 ExecStart 与版本绑定，每次安装/切换都重写；停用发行版 php-fpm 避免 socket 混淆
    _write_file(sid, '/etc/systemd/system/php-fpm.service', _php_fpm_unit(prefix))
    return '\n'.join([
        'set -e', _deps_cmd(pkg, _BUILD_DEPS['php']),
        'mkdir -p /usr/local/src', 'cd /usr/local/src',
        _dl(env_catalog.source_url('php', v), f'php-{v}.tar.gz'),
        f'tar xzf php-{_q(v)}.tar.gz', f'cd php-{_q(v)}',
        f'./configure --prefix={_q(prefix)} --with-config-file-path={_q(prefix)}/etc '
        f'--enable-fpm --with-fpm-user={ru} --with-fpm-group={rg} '
        f'--with-openssl --with-curl --with-zlib --enable-mbstring '
        f'--with-mysqli --with-pdo-mysql --with-sqlite3 --with-pdo-sqlite '
        f'--enable-sockets --with-zip --enable-gd --with-jpeg --with-freetype',
        'make -j"$(nproc)"', 'make install',
        f'test -f {_q(prefix)}/etc/php.ini || cp -f php.ini-production {_q(prefix)}/etc/php.ini',
        f'cp -f {_q(prefix)}/etc/php-fpm.conf.default {_q(prefix)}/etc/php-fpm.conf',
        f'cp -f {_q(prefix)}/etc/php-fpm.d/www.conf.default {_q(prefix)}/etc/php-fpm.d/www.conf',
        f"sed -i 's|^listen = .*|listen = /run/php-fpm/webssh.sock|' {_q(prefix)}/etc/php-fpm.d/www.conf",
        f"sed -i 's|^;listen.mode = .*|listen.mode = 0666|' {_q(prefix)}/etc/php-fpm.d/www.conf",
        f"sed -i 's|^user = .*|user = {ru}|' {_q(prefix)}/etc/php-fpm.d/www.conf",
        f"sed -i 's|^group = .*|group = {rg}|' {_q(prefix)}/etc/php-fpm.d/www.conf",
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
    b = _q(_ng_bin(sid))
    out, err, rc = _run(sid, f'{b} -t 2>&1', 30)
    if rc != 0:
        raise IOError('Nginx 配置校验失败: ' + (out or err).strip()[-300:])
    _run(sid, f'systemctl reload nginx 2>/dev/null || {b} -s reload', 30)


def _apply_nginx(sid, site):
    conf = _nginx_conf(sid, site)
    _ok(sid, f'mkdir -p {_q(CONF_DIR)}', 15)
    path = _conf_path(site)
    _write_file(sid, path, conf)
    out, err, rc = _run(sid, f'{_q(_ng_bin(sid))} -t 2>&1', 30)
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
    reload_cmd = (f'{_q(_ng_bin(sid))} -t >/dev/null 2>&1 && '
                  f'(systemctl reload nginx 2>/dev/null || {_q(_ng_bin(sid))} -s reload)')
    if site['type'] in NGINX_TYPES:
        remove_nginx(sid, site)
        _run(sid, reload_cmd, 30)
    else:
        unit = _q(_unit_name(site))
        _run(sid, f'systemctl stop {unit} 2>/dev/null; systemctl disable {unit} 2>/dev/null; '
                  f'rm -f {_q(UNIT_DIR + "/" + _unit_name(site) + ".service")}; systemctl daemon-reload', 60)
        remove_nginx(sid, site)
        _run(sid, reload_cmd, 30)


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


# ---------------- Nginx 管理（服务/配置/性能/日志） ----------------

NGINX_CONF = '/etc/nginx/nginx.conf'
NGINX_BACKUP_DIR = '/etc/nginx/webssh_backup'
NGINX_GUARDIAN_DROPIN = '/etc/systemd/system/nginx.service.d/webssh-guardian.conf'
_BACKUP_NAME_RE = re.compile(r'^nginx\.conf\.\d{14}$')

# 接管探测：常见二进制 / 主配置路径（源码安装、OpenResty、宝塔等）
_NGINX_BIN_PATHS = ('/usr/local/nginx/sbin/nginx', '/usr/local/openresty/nginx/sbin/nginx',
                    '/www/server/nginx/sbin/nginx', '/opt/nginx/sbin/nginx', '/usr/sbin/nginx')
_NGINX_CONF_PATHS = ('/etc/nginx/nginx.conf', '/usr/local/nginx/conf/nginx.conf',
                     '/usr/local/openresty/nginx/conf/nginx.conf', '/etc/openresty/nginx.conf',
                     '/www/server/nginx/conf/nginx.conf', '/opt/nginx/conf/nginx.conf',
                     '/usr/local/etc/nginx/nginx.conf')


def _ng_conf(sid):
    """当前生效的主配置路径：接管记录优先，否则默认 /etc/nginx/nginx.conf"""
    cfg = database.get_nginx_setting(sid)
    return (cfg or {}).get('conf_path') or NGINX_CONF


def _ng_bin(sid):
    """接管时记录的 nginx 二进制，未记录则依赖 PATH"""
    cfg = database.get_nginx_setting(sid)
    return (cfg or {}).get('bin_path') or 'nginx'


def _detect_bin(sid):
    out, _, _ = _run(sid, 'command -v nginx 2>/dev/null || ls '
                          + ' '.join(_NGINX_BIN_PATHS) + ' 2>/dev/null | head -1', 15)
    lines = [l.strip() for l in out.splitlines() if l.strip().startswith('/')]
    return lines[0] if lines else ''


def nginx_scan(sid):
    """扫描远端 Nginx 主配置候选：二进制 -V/-t 提示 + 常见路径 + 目录查找"""
    cfg = database.get_nginx_setting(sid) or {}
    bin_path = cfg.get('bin_path') or _detect_bin(sid)
    parts = []
    if bin_path:
        b = _q(bin_path)
        parts.append(b + " -V 2>&1 | tr ' ' '\\n' | grep '^--conf-path=' | head -1 | sed 's/^--conf-path=/V|/'")
        parts.append(b + " -t 2>&1 | grep -oE 'configuration file [^ ]+' | head -1 | awk '{print \"T|\" $3}'")
    parts.append('for p in ' + ' '.join(_q(p) for p in _NGINX_CONF_PATHS)
                 + '; do test -f "$p" && echo "F|$p"; done')
    parts.append("find /etc /usr/local /opt /www/server -maxdepth 5 -type f -name nginx.conf "
                 "2>/dev/null | head -30 | sed 's/^/F|/'")
    out, _, _ = _run(sid, '; '.join(parts), 60)
    active, candidates, seen = '', [], set()
    for line in out.splitlines():
        line = line.strip()
        if line.startswith('T|'):
            active = line[2:].strip()
        elif line[:2] in ('V|', 'F|'):
            p = line[2:].strip()
            if p.startswith('/') and p not in seen:
                seen.add(p)
                candidates.append(p)
    if active:  # 正在生效的配置置顶
        if active in seen:
            candidates.remove(active)
        candidates.insert(0, active)
    sizes = {}
    if candidates:
        probe = '; '.join(f"printf '%s|' {_q(p)}; wc -c < {_q(p)} 2>/dev/null || echo 0"
                          for p in candidates)
        sout, _, _ = _run(sid, probe, 30)
        for line in sout.splitlines():
            cols = line.strip().rsplit('|', 1)
            if len(cols) == 2 and cols[1].strip().isdigit():
                sizes[cols[0]] = int(cols[1].strip())
    cur = cfg.get('conf_path') or ''
    return {'bin': bin_path, 'current': cur,
            'candidates': [{'path': p, 'size': sizes.get(p, 0),
                            'active': p == active, 'managed': p == cur} for p in candidates]}


def nginx_takeover(sid, path, bin_path=''):
    """接管指定主配置：校验存在与语法后持久化路径，后续管理均针对该文件"""
    path = (path or '').strip()
    if not _DIR_RE.match(path):
        raise ValueError('配置路径必须为绝对路径且不含特殊字符')
    _, _, rc = _run(sid, f'test -f {_q(path)} && test -s {_q(path)}', 15)
    if rc != 0:
        raise IOError('配置文件不存在或为空: ' + path)
    bin_path = (bin_path or '').strip()
    if bin_path and not _DIR_RE.match(bin_path):
        raise ValueError('Nginx 可执行文件路径非法')
    if not bin_path:
        bin_path = _detect_bin(sid)
    msg = '已接管，配置路径已保存'
    if bin_path:
        out, err, rc = _run(sid, f'{_q(bin_path)} -t -c {_q(path)} 2>&1', 30)
        if rc != 0:
            raise IOError('配置校验失败（nginx -t -c）: ' + (out or err).strip()[-300:])
    else:
        msg = '已接管，配置路径已保存（未找到 nginx 可执行文件，暂无法语法校验）'
    database.set_nginx_setting(sid, path, bin_path)
    return {'conf_path': path, 'bin_path': bin_path, 'msg': msg}


def nginx_release(sid):
    """取消接管，恢复默认配置路径"""
    database.delete_nginx_setting(sid)
    return {'conf_path': NGINX_CONF}


# 性能参数定义：(指令, 所在块, 默认值, 单位后缀)
_PERF_DEFS = [
    ('worker_processes', 'main', 'auto', ''),
    ('worker_connections', 'events', '1024', ''),
    ('keepalive_timeout', 'http', '65', ''),
    ('gzip', 'http', 'off', ''),
    ('gzip_min_length', 'http', '1', 'k'),
    ('gzip_comp_level', 'http', '1', ''),
    ('client_max_body_size', 'http', '1', 'm'),
    ('server_names_hash_bucket_size', 'http', '64', ''),
    ('client_header_buffer_size', 'http', '1', 'k'),
    ('client_body_buffer_size', 'http', '8', 'k'),
]


def _find_block(conf, name):
    """定位 events/http 等块的花括号范围 (开括号下标, 闭括号下标)"""
    m = re.search(r'(?:^|\n)[ \t]*' + name + r'[ \t]*\{', conf)
    if not m:
        return None
    start = m.end() - 1
    depth = 0
    for i in range(start, len(conf)):
        if conf[i] == '{':
            depth += 1
        elif conf[i] == '}':
            depth -= 1
            if depth == 0:
                return start, i
    return None


def _get_directive(conf, name, block='main'):
    scope = conf
    if block != 'main':
        span = _find_block(conf, block)
        if not span:
            return ''
        scope = conf[span[0] + 1:span[1]]
    m = re.search(r'^[ \t]*' + name + r'[ \t]+([^;\n]+);', scope, re.M)
    return m.group(1).strip() if m else ''


def _set_directive(conf, name, value, block='main'):
    """替换指令值；不存在时插入对应块（块不存在则追加）"""
    pat = re.compile(r'^([ \t]*)' + name + r'[ \t]+[^;\n]+;', re.M)
    repl = lambda m: m.group(1) + f'{name} {value};'
    if block == 'main':
        return pat.sub(repl, conf, count=1) if pat.search(conf) else f'{name} {value};\n' + conf
    span = _find_block(conf, block)
    if not span:
        return conf.rstrip() + f'\n\n{block} {{\n    {name} {value};\n}}\n'
    s, e = span
    inner = conf[s + 1:e]
    inner = pat.sub(repl, inner, count=1) if pat.search(inner) \
        else inner.rstrip() + f'\n    {name} {value};\n'
    return conf[:s + 1] + inner + conf[e:]


def _perf_read(conf):
    perf = {}
    for name, block, default, unit in _PERF_DEFS:
        raw = _get_directive(conf, name, block) or default
        if name in ('worker_processes', 'gzip'):
            perf[name] = raw
        else:
            m = re.match(r'^(\d+)', raw)
            perf[name] = int(m.group(1)) if m else int(default)
    return perf


def nginx_info(sid):
    """Nginx 管理弹窗首屏：状态/版本/守护/主配置/性能参数"""
    st = env_status(sid)
    ng = st['envs']['nginx']
    cfg = database.get_nginx_setting(sid) or {}
    conf_path = cfg.get('conf_path') or NGINX_CONF
    _, _, rc = _run(sid, 'pgrep -x nginx >/dev/null 2>&1', 10)
    conf, _, crc = _run(sid, f'cat {_q(conf_path)} 2>/dev/null', 15)
    conf = conf if crc == 0 else ''
    _, _, g = _run(sid, f'test -f {_q(NGINX_GUARDIAN_DROPIN)}', 10)
    form, _ = _nginx_install_form(sid) if ng['installed'] else ('', '')
    return {'installed': ng['installed'], 'version': ng['version'],
            'running': rc == 0, 'guardian': g == 0,
            'conf_path': conf_path, 'bin_path': cfg.get('bin_path', ''),
            'taken_over': bool(cfg.get('conf_path')), 'conf': conf, 'perf': _perf_read(conf),
            'install_form': form, 'uninstallable': ng['installed'] and form != 'custom'}


def nginx_service(sid, action):
    if action in ('guardian_on', 'guardian_off'):
        _, _, rc = _run(sid, 'systemctl cat nginx >/dev/null 2>&1', 10)
        if rc != 0:
            raise IOError('当前 Nginx 未通过 systemd 管理，无法设置进程守护')
        if action == 'guardian_on':
            _ok(sid, f'mkdir -p {_q(NGINX_GUARDIAN_DROPIN.rsplit("/", 1)[0])}', 10)
            _write_file(sid, NGINX_GUARDIAN_DROPIN, '[Service]\nRestart=always\nRestartSec=3\n')
            _ok(sid, 'systemctl daemon-reload', 30)
            _run(sid, 'systemctl restart nginx', 60)
        else:
            _run(sid, f'rm -f {_q(NGINX_GUARDIAN_DROPIN)}; systemctl daemon-reload', 30)
        return {'guardian': action == 'guardian_on'}
    b = _q(_ng_bin(sid))
    cmds = {'start': f'systemctl start nginx 2>/dev/null || {b}',
            'stop': f'systemctl stop nginx 2>/dev/null || {b} -s stop',
            'restart': f'systemctl restart nginx 2>/dev/null || {{ {b} -s stop 2>/dev/null; {b}; }}',
            'reload': f'systemctl reload nginx 2>/dev/null || {b} -s reload'}
    if action not in cmds:
        raise ValueError('无效的操作')
    if action == 'reload':
        _nginx_reload(sid)
    else:
        out, err, rc = _run(sid, cmds[action], 90)
        if rc != 0:
            raise IOError(f'Nginx {action} 失败: {(err or out).strip()[-300:] or "exit " + str(rc)}')
    _, _, rc = _run(sid, 'pgrep -x nginx >/dev/null 2>&1', 10)
    return {'running': rc == 0}


# 安装形态探测：发行版包（dpkg/rpm/apk 查询）优先，其余视为源码/自定义
_NGINX_FORM_PROBE = (
    'if command -v dpkg >/dev/null 2>&1 && dpkg -s nginx >/dev/null 2>&1; then echo apt; '
    'elif command -v rpm >/dev/null 2>&1 && rpm -q nginx >/dev/null 2>&1; then echo rpm; '
    'elif command -v apk >/dev/null 2>&1 && apk info -e nginx >/dev/null 2>&1; then echo apk; '
    'else echo src; fi'
)


def _nginx_src_prefix(sid):
    """WebSSH 源码安装目录：从符号链接反解 /usr/local/nginx-<版本> 前缀"""
    out, _, _ = _run(sid, 'readlink -f /usr/sbin/nginx /usr/local/bin/nginx /usr/local/nginx 2>/dev/null', 10)
    for line in out.splitlines():
        p = line.strip()
        if p.startswith(ENV_PREFIX['nginx']):
            return p.split('/sbin/')[0] if '/sbin/' in p else p
    return ''


def _nginx_install_form(sid):
    """卸载支持的形态：apt/rpm/apk 发行版包、src=WebSSH 源码；
    custom=自定义安装（不支持卸载）。接管路径可能是符号链接，先反解再判定"""
    form, _, _ = _run(sid, _NGINX_FORM_PROBE, 30)
    form = form.strip()
    if form in ('apt', 'rpm', 'apk'):
        return form, ''
    prefix = _nginx_src_prefix(sid)
    cb = (database.get_nginx_setting(sid) or {}).get('bin_path') or ''
    if cb and not cb.startswith(prefix or ENV_PREFIX['nginx']):
        out, _, _ = _run(sid, f'readlink -f {_q(cb)} 2>/dev/null', 10)
        rp = out.strip().splitlines()[0] if out.strip() else ''
        if rp.startswith(ENV_PREFIX['nginx']):
            prefix = rp.split('/sbin/')[0] if '/sbin/' in rp else rp
        else:
            return 'custom', ''
    return ('src', prefix) if prefix else ('custom', '')


def nginx_uninstall(sid, purge=False):
    """卸载 Nginx：仅限发行版包 / WebSSH 源码两种形态，先停服再移除；
    自定义安装不支持自动卸载；purge 时连配置与日志一起删除"""
    _, _, rc = _run(sid, ENVS['nginx']['detect'], 15)
    if rc != 0:
        raise ValueError('Nginx 未安装，无需卸载')
    form, prefix = _nginx_install_form(sid)
    if form == 'custom':
        cb = (database.get_nginx_setting(sid) or {}).get('bin_path') or ''
        raise IOError('仅支持卸载发行版包 / WebSSH 源码安装的 Nginx，当前为自定义安装（'
                      + (cb or _ng_bin(sid)) + '），请手动卸载')
    b = _q(_ng_bin(sid))
    _run(sid, f'systemctl stop nginx 2>/dev/null || {b} -s quit 2>/dev/null || true', 90)
    _run(sid, 'systemctl disable nginx 2>/dev/null || true', 30)
    if form == 'apt':
        # 元包/组件包名随发行版差异，整组失败回退仅 purge nginx
        _run(sid, 'DEBIAN_FRONTEND=noninteractive apt-get purge -y nginx nginx-common nginx-full nginx-core '
                  '|| DEBIAN_FRONTEND=noninteractive apt-get purge -y nginx || true', 300)
    elif form == 'rpm':
        pkg = ssh_manager._pkg_manager(sid)
        _ok(sid, 'zypper -n remove nginx' if pkg == 'zypper' else f'{pkg} remove -y nginx', 300)
    elif form == 'apk':
        _ok(sid, 'apk del nginx', 120)
    else:
        _run(sid, f'rm -f {_q(NGINX_GUARDIAN_DROPIN)} /etc/systemd/system/nginx.service; '
                  f'rmdir {_q(NGINX_GUARDIAN_DROPIN.rsplit("/", 1)[0])} 2>/dev/null || true; '
                  'systemctl daemon-reload', 30)
        _ok(sid, f'rm -f /usr/sbin/nginx /usr/local/bin/nginx /usr/local/nginx '
                 f'&& rm -rf {_q(prefix)}', 120)
    _run(sid, 'pkill -x nginx 2>/dev/null || true', 15)
    if purge:
        _ok(sid, 'rm -rf /etc/nginx /var/log/nginx /run/nginx.pid', 60)
    database.delete_nginx_setting(sid)
    return {'form': form, 'purge': bool(purge)}


# ---------------- 环境卸载（php/java/node/go/dotnet） ----------------
# Python 为 WebSSH 自身运行环境禁止卸载；nginx 走专用 nginx_uninstall
UNINSTALL_ENVS = ('php', 'java', 'node', 'go', 'dotnet')

# 各环境发行版包名（与安装命令一致，rpm 含 dnf/yum/zypper 候选），用于形态判定与卸载
_UNINSTALL_PKGS = {
    'php': {'apt': ['php-fpm', 'php-cli'], 'rpm': ['php-fpm', 'php-cli'], 'apk': ['php83', 'php83-fpm']},
    'java': {'apt': ['default-jdk'], 'rpm': ['java-17-openjdk-devel'], 'apk': ['openjdk17']},
    'node': {'apt': ['nodejs', 'npm'], 'rpm': ['nodejs', 'npm'], 'apk': ['nodejs', 'npm']},
    'go': {'apt': ['golang-go'], 'rpm': ['golang', 'go'], 'apk': ['go']},
    'dotnet': {'apt': ['dotnet-sdk-8.0'], 'rpm': ['dotnet-sdk-8.0'], 'apk': []},
}

# WebSSH 指定版本安装创建的符号链接（反解安装前缀 / 卸载时清理）
_ENV_LINKS = {
    'php': ('/usr/local/bin/php', '/usr/local/bin/phpize', '/usr/local/bin/php-config', '/usr/local/sbin/php-fpm'),
    'java': ('/usr/local/java', '/usr/local/bin/java', '/usr/local/bin/javac', '/usr/local/bin/jar',
             '/usr/local/bin/javadoc', '/usr/local/bin/keytool'),
    'node': ('/usr/local/node', '/usr/local/bin/node', '/usr/local/bin/npm', '/usr/local/bin/npx', '/usr/local/bin/corepack'),
    'go': ('/usr/local/go', '/usr/local/bin/go', '/usr/local/bin/gofmt'),
    'dotnet': ('/usr/local/dotnet', '/usr/local/bin/dotnet'),
}


def _env_src_prefix(sid, env):
    """WebSSH 安装目录：从符号链接反解 /usr/local/<env>-<版本> 前缀"""
    out, _, _ = _run(sid, 'readlink -f ' + ' '.join(_ENV_LINKS[env]) + ' 2>/dev/null', 10)
    for line in out.splitlines():
        p = line.strip()
        if p.startswith(ENV_PREFIX[env]):
            ver = p[len(ENV_PREFIX[env]):].split('/')[0]
            if ver:
                return ENV_PREFIX[env] + ver
    return ''


def _env_install_form(sid, env):
    """卸载支持的形态：apt/rpm/apk 发行版包（返回已装包名）、src=WebSSH 安装（返回前缀）；
    custom=自定义安装（不支持自动卸载）"""
    pkgs = _UNINSTALL_PKGS[env]
    parts = []
    for form, tool, query in (('apt', 'dpkg', 'dpkg -s'), ('rpm', 'rpm', 'rpm -q'), ('apk', 'apk', 'apk info -e')):
        names = pkgs.get(form) or []
        if not names:
            continue
        checks = ' '.join(f'if {query} {_q(p)} >/dev/null 2>&1; then got="$got {p}"; fi;' for p in names)
        parts.append(f'if command -v {tool} >/dev/null 2>&1; then got=""; {checks} '
                     f'if [ -n "$got" ]; then echo "{form}|$got"; exit 0; fi; fi')
    out, _, _ = _run(sid, '; '.join(parts), 30)
    line = out.strip().splitlines()[0] if out.strip() else ''
    if '|' in line:
        form, got = line.split('|', 1)
        allowed = {n for ns in pkgs.values() for n in ns}
        names = [n for n in got.split() if n in allowed]
        if names:
            return form, ' '.join(names)
    prefix = _env_src_prefix(sid, env)
    return ('src', prefix) if prefix else ('custom', '')


def env_uninstall(sid, env):
    """卸载环境：仅限发行版包 / WebSSH 安装两种形态，先停服再移除；
    Python 为 WebSSH 自身运行环境禁止卸载，自定义安装不支持自动卸载"""
    if env == 'python':
        raise IOError('Python 为 WebSSH 自身运行环境，不支持卸载')
    if env == 'nginx':
        raise ValueError('请使用 Nginx 管理中的卸载功能')
    if env not in UNINSTALL_ENVS:
        raise ValueError('该环境不支持卸载')
    label = ENVS[env]['label']
    _, _, rc = _run(sid, ENVS[env]['detect'], 15)
    if rc != 0:
        raise ValueError(f'{label} 未安装，无需卸载')
    form, payload = _env_install_form(sid, env)
    if form == 'custom':
        raise IOError(f'仅支持卸载发行版包 / WebSSH 安装的 {label}，当前为自定义安装，请手动卸载')
    if env == 'php':  # 停 WebSSH 托管与发行版 php-fpm 服务，避免卸载后残留进程
        _run(sid, 'systemctl disable --now php-fpm >/dev/null 2>&1 || true; '
                  "for u in $(systemctl list-unit-files 2>/dev/null | grep -oE 'php[0-9.]*-fpm\\.service'); do "
                  'systemctl disable --now "$u" >/dev/null 2>&1 || true; done', 90)
    if form == 'apt':
        cmd = f'DEBIAN_FRONTEND=noninteractive apt-get purge -y {payload}'
        if env == 'java':  # default-jdk 为元包，需 autoremove 清理其拉入的 openjdk 依赖
            cmd += ' && DEBIAN_FRONTEND=noninteractive apt-get autoremove --purge -y'
        _run(sid, cmd + ' || true', 300)
    elif form == 'rpm':
        pkg = ssh_manager._pkg_manager(sid)
        _ok(sid, f'zypper -n remove {payload}' if pkg == 'zypper' else f'{pkg} remove -y {payload}', 300)
    elif form == 'apk':
        _ok(sid, f'apk del {payload}', 120)
    else:  # src：仅清理指向安装目录的符号链接，再移除安装目录
        links = ' '.join(_q(l) for l in _ENV_LINKS[env])
        cmds = [f'for l in {links}; do t=$(readlink -f "$l" 2>/dev/null); '
                f'case "$t" in {_q(payload)}*) rm -f "$l";; esac; done']
        if env == 'php':  # WebSSH 托管单元 ExecStart 与版本绑定，属本前缀才移除
            cmds.append(f'grep -q {_q(payload)} /etc/systemd/system/php-fpm.service 2>/dev/null '
                        '&& rm -f /etc/systemd/system/php-fpm.service; systemctl daemon-reload')
        cmds.append(f'rm -rf {_q(payload)}')
        _ok(sid, '; '.join(cmds), 120)
    st = env_status(sid)
    return {'form': form, 'envs': st['envs'], 'nginx_running': st['nginx_running']}


def _nginx_conf_write(sid, content):
    """备份旧配置→写入→nginx -t 校验→reload；校验失败自动还原"""
    if not content.strip():
        raise ValueError('配置内容不能为空')
    if len(content) > 1024 * 1024:
        raise ValueError('配置内容过大（限 1MB）')
    conf_path = _ng_conf(sid)
    old, _, rc = _run(sid, f'cat {_q(conf_path)} 2>/dev/null', 15)
    _run(sid, f'mkdir -p {_q(NGINX_BACKUP_DIR)}', 10)
    if rc == 0 and old.strip():
        ts = time.strftime('%Y%m%d%H%M%S')
        _run(sid, f'cp -f {_q(conf_path)} {_q(NGINX_BACKUP_DIR + "/nginx.conf." + ts)}', 10)
    _write_file(sid, conf_path, content)
    out, err, rc = _run(sid, f'{_q(_ng_bin(sid))} -t 2>&1', 30)
    if rc != 0:
        if old:
            _write_file(sid, conf_path, old)
        raise IOError('Nginx 配置校验失败，已还原旧配置: ' + (out or err).strip()[-300:])
    _nginx_reload(sid)


def nginx_conf_save(sid, content):
    _nginx_conf_write(sid, content)
    return {'conf_path': _ng_conf(sid)}


def nginx_backups(sid):
    out, _, _ = _run(sid, f'ls -1t {_q(NGINX_BACKUP_DIR)} 2>/dev/null', 15)
    names = [n.strip() for n in out.splitlines() if _BACKUP_NAME_RE.match(n.strip())]
    return {'backups': names[:50]}


def nginx_restore(sid, name):
    if not _BACKUP_NAME_RE.match(name or ''):
        raise ValueError('备份文件名非法')
    content, _, rc = _run(sid, f'cat {_q(NGINX_BACKUP_DIR + "/" + name)}', 15)
    if rc != 0 or not content.strip():
        raise IOError('备份文件不存在或为空')
    _nginx_conf_write(sid, content)
    return {'conf': content}


def nginx_perf_save(sid, d):
    wp = str(d.get('worker_processes', 'auto')).strip()
    if not re.match(r'^(auto|[1-9]\d{0,3})$', wp):
        raise ValueError('worker_processes 需为 auto 或正整数')
    vals = {'worker_processes': wp,
            'gzip': 'on' if str(d.get('gzip', 'off')).lower() in ('on', 'true', '1') else 'off'}
    ranges = {'worker_connections': (1, 1000000), 'keepalive_timeout': (0, 3600),
              'gzip_min_length': (1, 10240), 'gzip_comp_level': (1, 9),
              'client_max_body_size': (1, 10240), 'server_names_hash_bucket_size': (32, 4096),
              'client_header_buffer_size': (1, 1024), 'client_body_buffer_size': (1, 10240)}
    for name, (lo, hi) in ranges.items():
        try:
            n = int(d.get(name, 0))
        except (TypeError, ValueError):
            raise ValueError(f'{name} 需为整数')
        if not lo <= n <= hi:
            raise ValueError(f'{name} 超出范围（{lo}-{hi}）')
        vals[name] = str(n)
    conf, _, rc = _run(sid, f'cat {_q(_ng_conf(sid))} 2>/dev/null', 15)
    if rc != 0 or not conf.strip():
        raise IOError('未找到 Nginx 主配置文件')
    for name, block, _default, unit in _PERF_DEFS:
        conf = _set_directive(conf, name, vals[name] + unit, block)
    _nginx_conf_write(sid, conf)
    return {'perf': _perf_read(conf)}


def nginx_error_log(sid, lines=200):
    lines = min(2000, max(10, int(lines)))
    conf, _, _ = _run(sid, f'cat {_q(_ng_conf(sid))} 2>/dev/null', 15)
    raw = _get_directive(conf, 'error_log', 'main')
    path = raw.split()[0].strip('"\'') if raw else '/var/log/nginx/error.log'
    if not path.startswith('/'):
        path = '/var/log/nginx/error.log'
    out, err, rc = _run(sid, f'tail -n {lines} {_q(path)} 2>&1', 30)
    return {'path': path, 'content': out if rc == 0 else f'读取失败: {(out or err).strip()[:200]}'}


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