# 临时验证：nginx_settings 表迁移/读写 + nginx_scan 解析逻辑（stub 远端输出）
import os, sys
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import database
import site_manager

database.init_db()
SID = 999999
database.delete_nginx_setting(SID)
assert database.get_nginx_setting(SID) is None
database.set_nginx_setting(SID, '/usr/local/nginx/conf/nginx.conf', '/usr/local/nginx/sbin/nginx')
r = database.get_nginx_setting(SID)
assert r['conf_path'] == '/usr/local/nginx/conf/nginx.conf' and r['bin_path'] == '/usr/local/nginx/sbin/nginx'
database.set_nginx_setting(SID, '/etc/nginx/nginx.conf', '')  # upsert
assert database.get_nginx_setting(SID)['conf_path'] == '/etc/nginx/nginx.conf'
assert site_manager._ng_conf(SID) == '/etc/nginx/nginx.conf'
assert site_manager._ng_bin(SID) == 'nginx'
database.delete_nginx_setting(SID)
assert site_manager._ng_conf(SID) == site_manager.NGINX_CONF
print('DB_OK')

# stub _run：模拟扫描输出（-V 提示 / -t 生效配置 / 常见路径 / find）
calls = []
def fake_run(sid, cmd, timeout=60):
    calls.append(cmd)
    if ' -V ' in cmd or cmd.startswith('command -v') or cmd.startswith('for p in'):
        return ('V|/usr/local/nginx/conf/nginx.conf\n'
                'T|/usr/local/nginx/conf/nginx.conf\n'
                'F|/etc/nginx/nginx.conf\n'
                'F|/usr/local/nginx/conf/nginx.conf\n'
                'F|/opt/extra/nginx.conf\n', '', 0)
    if cmd.startswith('printf'):
        return ('/usr/local/nginx/conf/nginx.conf|2048\n'
                '/etc/nginx/nginx.conf|1024\n'
                '/opt/extra/nginx.conf|0\n', '', 0)
    return ('', '', 0)
site_manager._run = fake_run
r = site_manager.nginx_scan(SID)
paths = [c['path'] for c in r['candidates']]
assert paths[0] == '/usr/local/nginx/conf/nginx.conf', paths  # 生效配置置顶且去重
assert paths.count('/usr/local/nginx/conf/nginx.conf') == 1
assert '/opt/extra/nginx.conf' in paths
assert r['candidates'][0]['active'] and r['candidates'][0]['size'] == 2048
assert r['bin'] == '' or isinstance(r['bin'], str)
print('SCAN_OK', paths)

# 接管输入校验
for bad in ('relative/path', '/etc/nginx/nginx.conf; rm', ''):
    try:
        site_manager.nginx_takeover(SID, bad)
        raise AssertionError('should reject: ' + bad)
    except ValueError:
        pass
print('VALIDATE_OK')

# env_status 探测命令拼接检查（不执行，仅确认接管 bin 注入）
database.set_nginx_setting(SID, '/opt/ng/conf/nginx.conf', '/opt/ng/sbin/nginx')
captured = []
def fake_run2(sid, cmd, timeout=60):
    captured.append(cmd)
    return ('', '', 0)
site_manager._run = fake_run2
site_manager.ssh_manager._pkg_manager = lambda sid: 'apt'
site_manager.env_status(SID)
assert any('test -x /opt/ng/sbin/nginx' in c for c in captured)
assert any('/opt/ng/sbin/nginx -v' in c for c in captured)
assert any('pgrep -x nginx' in c for c in captured)
database.delete_nginx_setting(SID)
print('ENV_OK')

# PHP 版本为空时不再拼接下一环境输出：模拟远端返回逐行独立记录
site_manager._run = lambda sid, cmd, timeout=60: (
    'nginx|1|nginx version: nginx/1.26.3\n'
    'php|1|\n'          # 检测命中但版本为空的极端场景
    'java|0|\n'
    'node|0|\n'
    'nginx_running|active\n', '', 0)
st = site_manager.env_status(SID)
assert st['envs']['php']['installed'] and st['envs']['php']['version'] == ''
assert not st['envs']['java']['installed']
assert st['envs']['nginx']['version'] == 'nginx version: nginx/1.26.3'
assert st['nginx_running']
# 生成的探测命令须带换行保障与 php 非空检测
cmds2 = []
site_manager._run = lambda sid, cmd, timeout=60: (cmds2.append(cmd) or ('', '', 0))
site_manager.env_status(SID)
assert "printf '1|%s\\n'" in cmds2[0]
assert 'head -1 | grep .' in cmds2[0]
print('PHP_FIX_OK')

# nginx 编译依赖保障：探测→整组安装→失败逐包回退→复查
KEYS = ('cc', 'make', 'pcre', 'zlib', 'ssl', 'fetch', 'tar')
def make_dep_run(state, fail_groups=(), fail_pkgs=()):
    log = []
    def run(sid, cmd, timeout=60):
        log.append(cmd)
        if cmd.startswith("printf 'cc|'"):
            return (''.join(f'{k}|{1 if state.get(k) else 0}\n' for k in KEYS), '', 0)
        if cmd.startswith('uok()'):
            return ('www-data www-data\n', '', 0)
        if cmd.startswith('test -f /etc/nginx/nginx.conf'):
            return ('', '', 0)
        if cmd.startswith("sed -n 's/^user"):
            return ('www-data\n', '', 0)
        if cmd.startswith('grep -q'):
            return ('', '', 0)
        if cmd.startswith('apt-get update'):
            return ('', '', 0)
        if 'apt-get install -y ' in cmd:
            names = cmd.split('apt-get install -y ')[1].replace(' || true', '').split()
            if any(n in fail_pkgs for n in names) or (len(names) > 1 and any(n in fail_groups for n in names)):
                return ('', 'E: Unable to locate package', 100)
            for n in names:
                if 'pcre' in n: state['pcre'] = True
                if 'ssl' in n: state['ssl'] = True
                if n in ('build-essential', 'gcc'): state['cc'] = True
                if n == 'make': state['make'] = True
            return ('', '', 0)
        return ('', '', 0)
    return run, log

# 场景1：依赖齐全 → 只探测不安装，无需源码兜底
state = {k: True for k in KEYS}
run, log = make_dep_run(state)
site_manager._run = run
assert site_manager._ensure_nginx_deps(SID, 'apt') == []
assert len(log) == 1 and log[0].startswith("printf 'cc|'")
# 场景2：缺 pcre/ssl，整组安装失败 → 逐包回退（备选包名）后复查通过
state = {k: True for k in KEYS}; state.update(pcre=False, ssl=False)
run, log = make_dep_run(state, fail_groups=('libpcre2-dev',), fail_pkgs=('libpcre2-dev',))
site_manager._run = run
assert site_manager._ensure_nginx_deps(SID, 'apt') == []
assert any('apt-get install -y libpcre2-dev libpcre3-dev' in c for c in log)  # 先整组
assert any('apt-get install -y libpcre3-dev || true' in c for c in log)      # 失败后逐包+备选
assert state['pcre'] and state['ssl']
# 场景3：开发库安装后仍缺 → 返回源码兜底组而非报错（软件源不可用场景）
state = {k: True for k in KEYS}; state['ssl'] = False
run, log = make_dep_run(state, fail_pkgs=('libssl-dev',))
site_manager._run = run
assert site_manager._ensure_nginx_deps(SID, 'apt') == ['ssl']
# 场景3b：工具链确缺 → 报错且带安装错误详情
state = {k: True for k in KEYS}; state['cc'] = False
run, log = make_dep_run(state, fail_pkgs=('build-essential', 'gcc'))
site_manager._run = run
try:
    site_manager._ensure_nginx_deps(SID, 'apt')
    raise AssertionError('should raise')
except IOError as e:
    assert 'C 编译器' in str(e) and 'Unable to locate' in str(e)
# 场景4：未识别包管理器但仅缺开发库 → 仍可源码兜底
state = {k: True for k in KEYS}; state['pcre'] = False
run, log = make_dep_run(state)
site_manager._run = run
assert site_manager._ensure_nginx_deps(SID, '') == ['pcre']
# 场景4b：未识别包管理器且缺工具链 → 报错列出缺失项
state = {k: True for k in KEYS}; state['make'] = False
run, log = make_dep_run(state)
site_manager._run = run
try:
    site_manager._ensure_nginx_deps(SID, '')
    raise AssertionError('should raise')
except IOError as e:
    assert 'make' in str(e)
# 场景5：_script_nginx 依赖齐全时不一次性安装全部依赖、不带源码编译参数
state = {k: True for k in KEYS}
run, log = make_dep_run(state)
site_manager._run = run
site_manager._ok = lambda sid, cmd, timeout=60: None
site_manager._write_file = lambda sid, path, content: None
script = site_manager._script_nginx(SID, '1.26.3', 'apt')
assert 'apt-get install -y build-essential' not in script
assert './configure' in script and 'make install' in script
assert '--with-pcre=' not in script and '--with-openssl=' not in script
assert log[0].startswith("printf 'cc|'")  # 编译脚本生成前先探测依赖
# 场景6：开发库包安装失败 → 脚本含多镜像下载 + configure 内置编译参数
state = {k: True for k in KEYS}; state.update(pcre=False, zlib=False, ssl=False)
run, log = make_dep_run(state, fail_pkgs=('libpcre2-dev', 'libpcre3-dev', 'zlib1g-dev', 'libssl-dev'))
site_manager._run = run
script = site_manager._script_nginx(SID, '1.26.3', 'apt')
assert '--with-pcre=../pcre2-10.42' in script      # nginx>=1.21.5 用 PCRE2
assert '--with-zlib=../zlib-1.3.1' in script
assert '--with-openssl=../openssl-1.1.1w' in script
assert 'for u in' in script and 'tar xzf openssl-1.1.1w.tar.gz' in script
assert script.index('tar xzf pcre2-10.42.tar.gz') < script.index('cd nginx-1.26.3')
# 场景6b：老版本 nginx 回退 PCRE1
state = {k: True for k in KEYS}; state['pcre'] = False
run, log = make_dep_run(state, fail_pkgs=('libpcre2-dev', 'libpcre3-dev'))
site_manager._run = run
script = site_manager._script_nginx(SID, '1.20.2', 'apt')
assert '--with-pcre=../pcre-8.45' in script
# 场景7：存量配置 user nobody 但本机无 nobody 组 → 安装前 sed 修复为探测用户
ulog = []
def user_run(sid, cmd, timeout=60):
    ulog.append(cmd)
    if cmd.startswith("printf 'cc|'"):
        return (''.join(f'{k}|1\n' for k in KEYS), '', 0)
    if cmd.startswith('uok()'):
        return ('www-data www-data\n', '', 0)
    if cmd.startswith('test -f /etc/nginx/nginx.conf'):
        return ('', '', 0)  # 存量配置
    if cmd.startswith("sed -n 's/^user"):
        return ('nobody\n', '', 0)
    if cmd.startswith('grep -q'):
        return ('', '', 1)  # nobody 组不存在
    return ('', '', 0)
site_manager._run = user_run
written = {}
site_manager._write_file = lambda sid, path, content: written.update({path: content})
site_manager._script_nginx(SID, '1.28.3', 'apt')
assert any(c.startswith('sed -i') and 'user www-data www-data;' in c for c in ulog)
# 场景7b：首装无配置 → 主配置 user 行用探测用户而非 nobody
ulog.clear()
def user_run2(sid, cmd, timeout=60):
    ulog.append(cmd)
    if cmd.startswith('test -f /etc/nginx/nginx.conf'):
        return ('', '', 1)
    return user_run(sid, cmd, timeout)
site_manager._run = user_run2
site_manager._script_nginx(SID, '1.28.3', 'apt')
assert written['/etc/nginx/nginx.conf'].startswith('user  www-data www-data;')
# 场景7c：配置无 user 指令 → 首行补入
ulog.clear()
def user_run3(sid, cmd, timeout=60):
    ulog.append(cmd)
    if cmd.startswith("sed -n 's/^user"):
        return ('', '', 0)
    return user_run(sid, cmd, timeout)
site_manager._run = user_run3
site_manager._script_nginx(SID, '1.28.3', 'apt')
assert any('/tmp/.ws_ng_user' in c and 'user www-data www-data;' in c for c in ulog)
# 场景7d：探测失败 → 明确报错
site_manager._run = lambda sid, cmd, timeout=60: ('FAIL\n', '', 0)
try:
    site_manager._run_user(SID)
    raise AssertionError('should raise')
except IOError:
    pass
# 场景7e：php-fpm 同样适配运行用户（configure 参数 + www.conf）
site_manager._run = user_run
site_manager.env_catalog.source_url = lambda env, v: f'https://example.invalid/{env}-{v}.tar.gz'
php_script = site_manager._script_php(SID, '8.3.14', 'apt')
assert '--with-fpm-user=www-data --with-fpm-group=www-data' in php_script
assert 's|^user = .*|user = www-data|' in php_script
assert 's|^group = .*|group = www-data|' in php_script
print('RUN_USER_OK')

# 卸载：按安装形态移除 + purge 可选 + 自定义安装拒绝
def _ok_real(sid, cmd, timeout=60):
    out, err, rc = site_manager._run(sid, cmd, timeout)
    if rc != 0:
        raise IOError(err or out)
    return out
site_manager._ok = _ok_real  # 恢复真实语义（前面场景曾 stub 为空操作）
ULOG = []
def make_un_run(form, readlink='', installed=True, cb_resolved=''):
    def run(sid, cmd, timeout=60):
        ULOG.append(cmd)
        if cmd.startswith('command -v nginx || ls'):
            return ('/usr/sbin/nginx\n', '', 0 if installed else 1)
        if cmd.startswith('if command -v dpkg'):
            return (form + '\n', '', 0)
        if cmd.startswith('readlink -f /usr/sbin/nginx'):
            return (readlink, '', 0)
        if cmd.startswith('readlink -f'):
            return (cb_resolved, '', 0)
        return ('', '', 0)
    return run
database.set_nginx_setting(SID, '/etc/nginx/nginx.conf', '')
# 场景8：apt 包形态 + purge
ULOG.clear()
site_manager._run = make_un_run('apt')
r = site_manager.nginx_uninstall(SID, True)
assert r['form'] == 'apt' and r['purge']
assert any('apt-get purge -y nginx nginx-common' in c for c in ULOG)
assert any(c == 'rm -rf /etc/nginx /var/log/nginx /run/nginx.pid' for c in ULOG)
assert ULOG.index(next(c for c in ULOG if c.startswith('systemctl stop'))) < \
       ULOG.index(next(c for c in ULOG if 'apt-get purge' in c))  # 先停服再移除
assert database.get_nginx_setting(SID) is None  # 接管记录联动清理
# 场景8b：默认保留配置
ULOG.clear()
site_manager._run = make_un_run('apt')
site_manager.nginx_uninstall(SID)
assert not any('rm -rf /etc/nginx' in c for c in ULOG)
# 场景8c：源码形态 → 移除前缀目录/符号链接/WebSSH 单元与守护 drop-in
ULOG.clear()
site_manager._run = make_un_run('src', '/usr/local/nginx-1.28.3/sbin/nginx\n/usr/local/nginx-1.28.3\n')
r = site_manager.nginx_uninstall(SID)
assert r['form'] == 'src'
assert any('rm -rf /usr/local/nginx-1.28.3' in c for c in ULOG)
assert any('/etc/systemd/system/nginx.service' in c and 'webssh-guardian.conf' in c for c in ULOG)
assert any('rm -f /usr/sbin/nginx /usr/local/bin/nginx /usr/local/nginx' in c for c in ULOG)
# 场景8d：rpm 形态按包管理器卸载
ULOG.clear()
site_manager._run = make_un_run('rpm')
site_manager.ssh_manager._pkg_manager = lambda sid: 'dnf'
site_manager.nginx_uninstall(SID)
assert any(c == 'dnf remove -y nginx' for c in ULOG)
# 场景8e：接管的自定义安装 → 拒绝且不停服
ULOG.clear()
database.set_nginx_setting(SID, '/usr/local/openresty/nginx/conf/nginx.conf',
                           '/usr/local/openresty/nginx/sbin/nginx')
site_manager._run = make_un_run('src', '/usr/local/openresty/nginx/sbin/nginx\n')
try:
    site_manager.nginx_uninstall(SID)
    raise AssertionError('should raise')
except IOError as e:
    assert '自定义安装' in str(e) and '仅支持卸载发行版包 / WebSSH 源码' in str(e)
assert not any(c.startswith('systemctl stop') for c in ULOG)
assert database.get_nginx_setting(SID) is not None  # 拒绝时不清理接管记录
database.delete_nginx_setting(SID)
# 场景8g：接管路径为符号链接但反解后属 WebSSH 源码 → 允许卸载
database.set_nginx_setting(SID, '/etc/nginx/nginx.conf', '/usr/local/nginx/sbin/nginx')
ULOG.clear()
site_manager._run = make_un_run('src', '', cb_resolved='/usr/local/nginx-1.28.3/sbin/nginx\n')
assert site_manager._nginx_install_form(SID) == ('src', '/usr/local/nginx-1.28.3')
r = site_manager.nginx_uninstall(SID)
assert r['form'] == 'src'
assert any('rm -rf /usr/local/nginx-1.28.3' in c for c in ULOG)
assert database.get_nginx_setting(SID) is None
# 场景8f：未安装 → 报错
site_manager._run = make_un_run('apt', installed=False)
try:
    site_manager.nginx_uninstall(SID)
    raise AssertionError('should raise')
except ValueError:
    pass
print('UNINSTALL_OK')
# 默认包安装容忍部分源更新失败
assert '(apt-get update -y || true)' in site_manager.ENVS['nginx']['install']['apt']
print('NGINX_DEPS_OK')
print('ALL_OK')