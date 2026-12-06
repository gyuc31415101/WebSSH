# 生成 _env_install_form 的探测脚本与 src 卸载脚本，供 sh -n 语法校验
import sys
import os
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import site_manager as sm

out_dir = os.path.dirname(os.path.abspath(__file__))
q = sm._q

for env in sm.UNINSTALL_ENVS:
    pkgs = sm._UNINSTALL_PKGS[env]
    parts = []
    for form, tool, query in (('apt', 'dpkg', 'dpkg -s'), ('rpm', 'rpm', 'rpm -q'), ('apk', 'apk', 'apk info -e')):
        names = pkgs.get(form) or []
        if not names:
            continue
        checks = ' '.join(f'if {query} {q(p)} >/dev/null 2>&1; then got="$got {p}"; fi;' for p in names)
        parts.append(f'if command -v {tool} >/dev/null 2>&1; then got=""; {checks} '
                     f'if [ -n "$got" ]; then echo "{form}|$got"; exit 0; fi; fi')
    with open(os.path.join(out_dir, f'_probe_{env}.sh'), 'w', encoding='utf-8') as f:
        f.write('; '.join(parts))

    # src 形态卸载脚本（以 node 前缀为例）
    prefix = sm.ENV_PREFIX[env] + '1.0.0'
    links = ' '.join(q(l) for l in sm._ENV_LINKS[env])
    cmds = [f'for l in {links}; do t=$(readlink -f "$l" 2>/dev/null); '
            f'case "$t" in {q(prefix)}*) rm -f "$l";; esac; done']
    if env == 'php':
        cmds.append(f'grep -q {q(prefix)} /etc/systemd/system/php-fpm.service 2>/dev/null '
                    '&& rm -f /etc/systemd/system/php-fpm.service; systemctl daemon-reload')
    cmds.append(f'rm -rf {q(prefix)}')
    with open(os.path.join(out_dir, f'_uninst_{env}.sh'), 'w', encoding='utf-8') as f:
        f.write('; '.join(cmds))

print('generated')