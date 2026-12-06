# 生成 docker_install_form 探测脚本与各形态卸载命令，供 sh -n 语法校验
import os, sys
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import ssh_manager as m

groups = [(f, t, q, m._DOCKER_DISTRO_PKGS[f])
          for f, t, q in (('apt', 'dpkg', 'dpkg -s'), ('rpm', 'rpm', 'rpm -q'), ('apk', 'apk', 'apk info -e'))]
groups += [('webssh', 'dpkg', 'dpkg -s', m._DOCKER_CE_PKGS), ('webssh', 'rpm', 'rpm -q', m._DOCKER_CE_PKGS)]
parts = []
for form, tool, query, names in groups:
    checks = ' '.join(f'if {query} {p} >/dev/null 2>&1; then got="$got {p}"; fi;' for p in names)
    parts.append(f'if command -v {tool} >/dev/null 2>&1; then got=""; {checks} '
                 f'if [ -n "$got" ]; then echo "{form}|$got"; exit 0; fi; fi')
probe = '; '.join(parts)

stop = ('systemctl disable --now docker docker.socket containerd 2>/dev/null || true; '
        'command -v rc-service >/dev/null 2>&1 && rc-service docker stop 2>/dev/null; true')
payload = 'docker-ce docker-ce-cli containerd.io'
cmds = [
    probe,
    stop,
    f'DEBIAN_FRONTEND=noninteractive apt-get purge -y docker.io containerd runc '
    f'|| DEBIAN_FRONTEND=noninteractive apt-get purge -y docker.io 2>&1; echo __RC=$?',
    f'DEBIAN_FRONTEND=noninteractive apt-get purge -y {payload} 2>&1; echo __RC=$?',
    f'dnf remove -y {payload} 2>&1; echo __RC=$?',
    f'zypper -n remove {payload} 2>&1; echo __RC=$?',
    'apk del docker docker-cli 2>&1; echo __RC=$?',
    'pkill -x dockerd 2>/dev/null; pkill -x containerd 2>/dev/null; true',
    'rm -rf /var/lib/docker /var/lib/containerd /etc/docker',
]
here = os.path.dirname(os.path.abspath(__file__))
for i, c in enumerate(cmds):
    with open(os.path.join(here, f'_dk_cmd{i}.sh'), 'w', encoding='utf-8', newline='\n') as f:
        f.write(c + '\n')
print('generated', len(cmds))