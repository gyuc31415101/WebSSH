# 验证环境卸载（php/java/node/go/dotnet）：
# 1. python 禁止卸载 / nginx 走专用入口 / 未知环境拒绝
# 2. 发行版包形态（apt/rpm/apk）：探测已装包名并生成对应卸载命令
# 3. WebSSH 安装形态（src）：反解前缀、仅清理指向该前缀的符号链接、php 单元按前缀判定移除
# 4. 自定义安装（custom）拒绝卸载
# 运行：.venv\Scripts\python.exe _test_scripts\test_env_uninstall.py
import sys
import os
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import site_manager as sm

CMDS = []


def mock_run(sid, cmd, timeout=60):
    CMDS.append(cmd)
    # 形态探测脚本：按脚本内包名返回预设结果
    if 'dpkg -s' in cmd or 'rpm -q' in cmd and 'got=' in cmd:
        return FORM_OUT, '', 0
    if cmd.startswith('readlink -f'):
        return LINK_OUT, '', 0
    if cmd.startswith('printf'):  # env_status 批量探测
        return '', '', 0
    return '', '', 0


FORM_OUT = ''
LINK_OUT = ''
sm._run = mock_run
sm._ok = lambda sid, cmd, timeout=60: (CMDS.append(cmd), '')[1]
sm.env_status = lambda sid: {'envs': {n: {'installed': False, 'version': '', 'label': e['label']}
                                      for n, e in sm.ENVS.items()},
                             'pkg': 'apt', 'nginx_running': False}
sm.ssh_manager._pkg_manager = lambda sid: 'dnf'

# detect 命令返回 rc=0 表示已安装
_orig_run = mock_run


def run_installed(sid, cmd, timeout=60):
    if cmd == sm.ENVS[ENV]['detect']:
        return '', '', 0
    return _orig_run(sid, cmd, timeout)


def expect_error(fn, keyword):
    try:
        fn()
    except (ValueError, IOError) as e:
        assert keyword in str(e), f'期望包含「{keyword}」，实际: {e}'
        return
    raise AssertionError(f'期望抛出含「{keyword}」的异常')


# --- 1. 守卫 ---
expect_error(lambda: sm.env_uninstall(1, 'python'), '运行环境')
expect_error(lambda: sm.env_uninstall(1, 'nginx'), 'Nginx 管理')
expect_error(lambda: sm.env_uninstall(1, 'other'), '不支持卸载')

# --- 2. 发行版包形态 ---
ENV = 'node'
sm._run = run_installed
FORM_OUT, LINK_OUT = 'apt| nodejs npm\n', ''
CMDS.clear()
r = sm.env_uninstall(1, 'node')
assert r['form'] == 'apt'
assert any('apt-get purge -y nodejs npm' in c for c in CMDS), CMDS

ENV = 'go'
FORM_OUT, LINK_OUT = 'rpm| golang\n', ''
CMDS.clear()
r = sm.env_uninstall(1, 'go')
assert r['form'] == 'rpm'
assert any('dnf remove -y golang' in c for c in CMDS), CMDS

ENV = 'php'
FORM_OUT, LINK_OUT = 'apk| php83 php83-fpm\n', ''
CMDS.clear()
r = sm.env_uninstall(1, 'php')
assert r['form'] == 'apk'
assert any('apk del php83 php83-fpm' in c for c in CMDS), CMDS
assert any('systemctl disable --now php-fpm' in c for c in CMDS), 'php 卸载前应先停服'

# java apt 元包需 autoremove
ENV = 'java'
FORM_OUT, LINK_OUT = 'apt| default-jdk\n', ''
CMDS.clear()
sm.env_uninstall(1, 'java')
assert any('autoremove --purge' in c for c in CMDS), 'java apt 卸载应 autoremove 清理 openjdk 依赖'

# --- 3. WebSSH 安装形态（src） ---
ENV = 'node'
FORM_OUT, LINK_OUT = '', '/usr/local/node-v20.11.1/bin/node\n'
CMDS.clear()
r = sm.env_uninstall(1, 'node')
assert r['form'] == 'src'
assert any('rm -rf /usr/local/node-v20.11.1' in c for c in CMDS), CMDS
assert any('case "$t" in /usr/local/node-v20.11.1*)' in c for c in CMDS), '符号链接应按前缀判定清理'

ENV = 'php'
FORM_OUT, LINK_OUT = '', '/usr/local/php-8.3.1/bin/php\n'
CMDS.clear()
r = sm.env_uninstall(1, 'php')
assert r['form'] == 'src'
assert any('grep -q /usr/local/php-8.3.1 /etc/systemd/system/php-fpm.service' in c for c in CMDS), \
    'php 单元应按前缀判定移除'
assert any('rm -rf /usr/local/php-8.3.1' in c for c in CMDS)

# --- 4. 自定义安装拒绝 ---
ENV = 'node'
FORM_OUT, LINK_OUT = '', '/opt/node/bin/node\n'
expect_error(lambda: sm.env_uninstall(1, 'node'), '自定义安装')

# --- 5. 未安装拒绝 ---
sm._run = lambda sid, cmd, timeout=60: ('', '', 1)
expect_error(lambda: sm.env_uninstall(1, 'node'), '未安装')

print('ALL PASS: 环境卸载守卫 / 发行版包 / WebSSH 安装 / 自定义拒绝 均符合预期')