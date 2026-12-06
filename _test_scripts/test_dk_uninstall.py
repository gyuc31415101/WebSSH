# 离线验证 docker_install_form 解析与 uninstall_docker 守卫/命令分支（monkeypatch exec_command）
import os, sys
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import ssh_manager as m

calls = []


def fake_exec(sid, cmd, timeout=15):
    calls.append(cmd)
    if 'command -v docker' in cmd:
        return (fake_exec.bin or ''), ''
    if 'echo "apt|' in cmd:  # 形态探测脚本
        return (fake_exec.form_out or ''), ''
    if 'command -v apt-get' in cmd or 'PKG' in cmd:
        return 'apt', ''
    return '__RC=0', ''


fake_exec.bin = '/usr/bin/docker\n'
fake_exec.form_out = ''
m.exec_command = fake_exec
m._pkg_manager = lambda sid: 'dnf'

# 1) 各形态解析
for out, expect in [('apt| docker.io\n', ('apt', 'docker.io')),
                    ('rpm| docker moby-engine\n', ('rpm', 'docker moby-engine')),
                    ('apk| docker docker-cli\n', ('apk', 'docker docker-cli')),
                    ('webssh| docker-ce docker-ce-cli containerd.io docker-compose-plugin\n',
                     ('webssh', 'docker-ce docker-ce-cli containerd.io docker-compose-plugin')),
                    ('', ('custom', '')),
                    ('webssh| evil-pkg\n', ('custom', ''))]:
    fake_exec.form_out = out
    got = m.docker_install_form(1)
    assert got == expect, (out, got, expect)
print('form parse OK')

# 2) 未安装守卫
fake_exec.bin = ''
try:
    m.uninstall_docker(1)
    raise AssertionError('should raise')
except ValueError as e:
    assert '未安装' in str(e)
print('not-installed guard OK')

# 3) 自定义安装拒绝
fake_exec.bin = '/usr/local/bin/docker\n'
fake_exec.form_out = ''
try:
    m.uninstall_docker(1)
    raise AssertionError('should raise')
except IOError as e:
    assert '自定义安装' in str(e)
print('custom guard OK')

# 4) 各形态卸载命令分支（webssh/apt/rpm/apk）与 purge
for form_out, pkg, frag in [
        ('webssh| docker-ce docker-ce-cli containerd.io\n', 'apt', 'apt-get purge -y docker-ce docker-ce-cli containerd.io'),
        ('webssh| docker-ce docker-ce-cli containerd.io\n', 'dnf', 'dnf remove -y docker-ce docker-ce-cli containerd.io'),
        ('apt| docker.io\n', 'apt', 'apt-get purge -y docker.io containerd runc'),
        ('apk| docker docker-cli\n', 'apk', 'apk del docker docker-cli')]:
    fake_exec.form_out = form_out
    m._pkg_manager = lambda sid, _p=pkg: _p
    calls.clear()
    r = m.uninstall_docker(1, purge=True)
    assert r['purge'] is True
    joined = '\n'.join(calls)
    assert frag in joined, (form_out, joined)
    assert 'systemctl disable --now docker docker.socket containerd' in joined
    assert 'rm -rf /var/lib/docker /var/lib/containerd /etc/docker' in joined
    assert '__RC=$?' in joined
# rpm 发行版形态走 _pkg_manager
fake_exec.form_out = 'rpm| moby-engine\n'
m._pkg_manager = lambda sid: 'dnf'
calls.clear()
m.uninstall_docker(1)
assert 'dnf remove -y moby-engine' in '\n'.join(calls)
assert not any('rm -rf /var/lib/docker' in c for c in calls)  # 非 purge 保留数据
print('uninstall branches OK')
print('ALL PASS')