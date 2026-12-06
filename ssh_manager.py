"""SSH 核心模块：paramiko 连接池、SFTP 文件操作、服务器状态采集"""
import io
import re
import time
import threading

import paramiko

import database


class SSHPool:
    """按服务器 ID 缓存 paramiko 连接，供终端 / 文件 / 监控复用"""

    def __init__(self):
        self._clients = {}          # server_id -> SSHClient
        self._lock = threading.Lock()

    def _connect(self, server):
        client = paramiko.SSHClient()
        client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
        kwargs = dict(
            hostname=server['host'],
            port=int(server['port']),
            username=server['username'],
            timeout=15,
            allow_agent=False,
            look_for_keys=False,
            banner_timeout=20,
            auth_timeout=20,
        )
        if server.get('auth_type') == 'key':
            kwargs['pkey'] = _load_pkey(server)
        else:
            kwargs['password'] = server['password']
        client.connect(**kwargs)
        return client

    def get_client(self, server_id):
        server = database.get_server(server_id)
        if server is None:
            raise ConnectionError('服务器不存在')
        with self._lock:
            client = self._clients.get(server_id)
            if client is not None:
                tr = client.get_transport()
                if tr is not None and tr.is_active():
                    return client, server
                try:
                    client.close()
                except Exception:
                    pass
            client = self._connect(server)
            self._clients[server_id] = client
            return client, server

    def drop(self, server_id):
        with self._lock:
            client = self._clients.pop(server_id, None)
        if client:
            try:
                client.close()
            except Exception:
                pass

    def test(self, server_id):
        """新建独立连接测试可达性，不影响连接池"""
        server = database.get_server(server_id)
        if server is None:
            return False, '服务器不存在'
        try:
            client = self._connect(server)
            client.close()
            return True, '连接成功'
        except Exception as e:
            return False, str(e)

    def is_active(self, server_id):
        """池内缓存连接是否仍存活（不新建连接），用作在线判定辅助依据"""
        with self._lock:
            client = self._clients.get(server_id)
        tr = client.get_transport() if client is not None else None
        return bool(tr is not None and tr.is_active())

    def probe(self, server):
        """用给定参数临时连接：验证认证并执行命令取主机信息，不入池"""
        client = self._connect(server)
        try:
            _, stdout, _ = client.exec_command('hostname; uname -sr', timeout=10)
            info = ' '.join(stdout.read().decode('utf-8', 'replace').split())
            return True, '连接成功', info
        finally:
            client.close()


def _load_pkey(server):
    """依次尝试常见私钥格式解析，支持 passphrase"""
    key_text = server.get('private_key') or ''
    if not key_text.strip():
        raise ValueError('未配置私钥内容')
    passphrase = server.get('key_passphrase') or None
    last_err = None
    for cls in (paramiko.Ed25519Key, paramiko.ECDSAKey, paramiko.RSAKey, paramiko.DSSKey):
        try:
            return cls.from_private_key(io.StringIO(key_text), password=passphrase)
        except Exception as e:
            last_err = e
    raise ValueError(f'私钥解析失败（格式或口令错误）: {last_err}')


pool = SSHPool()

STATUS_LABELS = {0: '未连接', 1: '在线', 2: '离线'}


# ---------------- 终端 ----------------

def open_shell(server_id, cols=100, rows=30):
    client, server = pool.get_client(server_id)
    chan = client.invoke_shell(term='xterm-256color', width=cols, height=rows)
    chan.settimeout(0.0)
    return chan, server


def exec_command(server_id, cmd, timeout=15):
    client, _ = pool.get_client(server_id)
    _, stdout, stderr = client.exec_command(cmd, timeout=timeout)
    out = stdout.read().decode('utf-8', 'replace')
    err = stderr.read().decode('utf-8', 'replace')
    return out, err


# ---------------- SFTP 文件管理 ----------------

def _sftp(server_id):
    client, _ = pool.get_client(server_id)
    return client.open_sftp()


def list_dir(server_id, path):
    sftp = _sftp(server_id)
    try:
        path = sftp.normalize(path or '.')
        entries = []
        for attr in sftp.listdir_attr(path):
            mode = attr.st_mode
            entries.append({
                'name': attr.filename,
                'path': (path.rstrip('/') + '/' + attr.filename),
                'is_dir': re.match(r'^d', _mode_str(mode)) is not None,
                'size': attr.st_size,
                'mtime': time.strftime('%Y-%m-%d %H:%M', time.localtime(attr.st_mtime)),
                'permissions': _mode_str(mode),
                'owner': str(attr.st_uid),
            })
        entries.sort(key=lambda e: (not e['is_dir'], e['name'].lower()))
        return {'path': path, 'entries': entries}
    finally:
        sftp.close()


def _mode_str(mode):
    kind = {0o120000: 'l', 0o040000: 'd', 0o020000: 'c', 0o060000: 'b', 0o140000: 's', 0o100000: '-', 0o010000: 'p'}.get(mode & 0o170000, '-')
    perms = ''
    for shift in (6, 3, 0):
        bits = (mode >> shift) & 7
        perms += ('r' if bits & 4 else '-') + ('w' if bits & 2 else '-') + ('x' if bits & 1 else '-')
    return kind + perms


def read_file(server_id, path, max_bytes=200 * 1024):
    sftp = _sftp(server_id)
    try:
        with sftp.open(path, 'rb') as f:
            data = f.read(max_bytes)
        return data.decode('utf-8', 'replace')
    finally:
        sftp.close()


def is_binary(server_id, path):
    """读取头部判断是否二进制文件（含 NUL 字节），二进制禁止在线编辑"""
    sftp = _sftp(server_id)
    try:
        with sftp.open(path, 'rb') as f:
            chunk = f.read(8192)
        return b'\x00' in chunk
    finally:
        sftp.close()


def write_file(server_id, path, content):
    """以 UTF-8 覆盖写入文本文件，返回写入字节数"""
    sftp = _sftp(server_id)
    try:
        data = content.encode('utf-8')
        with sftp.file(path, 'wb') as f:
            f.write(data)
        return len(data)
    finally:
        sftp.close()


def copy_path(server_id, src, dst, is_dir=False):
    """远端复制（exec cp），保留权限且高效"""
    import shlex
    client, _ = pool.get_client(server_id)
    flag = '-r' if is_dir else ''
    cmd = f'cp {flag} -f -- {shlex.quote(src)} {shlex.quote(dst)}'
    _, stdout, stderr = client.exec_command(cmd, timeout=120)
    err = stderr.read().decode('utf-8', 'replace').strip()
    rc = stdout.channel.recv_exit_status()
    if rc != 0:
        raise IOError(err or '复制失败')
    return dst


def open_download(server_id, path):
    """返回 (sftp, fileobj, stat)，调用方负责关闭"""
    sftp = _sftp(server_id)
    try:
        f = sftp.open(path, 'rb')
        st = f.stat()
        return sftp, f, st
    except Exception:
        sftp.close()
        raise


def upload_file(server_id, content_stream, remote_dir, filename, progress_cb=None):
    sftp = _sftp(server_id)
    try:
        remote_dir = sftp.normalize(remote_dir)
        remote_path = remote_dir.rstrip('/') + '/' + filename
        with sftp.file(remote_path, 'wb') as f:
            f.set_pipelined(True)
            total = 0
            while True:
                chunk = content_stream.read(64 * 1024)
                if not chunk:
                    break
                f.write(chunk)
                total += len(chunk)
                if progress_cb:
                    progress_cb(total)
        st = sftp.stat(remote_path)  # 回读校验，确保落盘
        return remote_path, st.st_size
    finally:
        sftp.close()


def mkdir(server_id, path):
    sftp = _sftp(server_id)
    try:
        sftp.mkdir(path)
    finally:
        sftp.close()


def remove(server_id, path, is_dir=False):
    sftp = _sftp(server_id)
    try:
        if is_dir:
            sftp.rmdir(path)
        else:
            sftp.remove(path)
    finally:
        sftp.close()


def rename(server_id, old_path, new_path):
    sftp = _sftp(server_id)
    try:
        sftp.rename(old_path, new_path)
    finally:
        sftp.close()


# ---------------- 服务器运行状态 ----------------

STATS_SCRIPT = r'''
echo "===HOST==="; hostname; uname -r
echo "===UPTIME==="; cat /proc/uptime
echo "===LOAD==="; cat /proc/loadavg
echo "===NCPU==="; nproc
echo "===CPU_SAMPLE==="
read -r _ u1 n1 s1 i1 w1 irq1 sirq1 _ < /proc/stat; t1=$((u1+n1+s1+i1+w1+irq1+sirq1))
sleep 0.4
read -r _ u2 n2 s2 i2 w2 irq2 sirq2 _ < /proc/stat; t2=$((u2+n2+s2+i2+w2+irq2+sirq2))
dt=$((t2-t1)); didle=$((i2-i1))
if [ "$dt" -gt 0 ]; then echo $(( (100*(dt-didle))/dt )); else echo 0; fi
echo "===MEM==="; free -b | awk 'NR==2{print $2" "$3" "$7}'
echo "===SWAP==="; free -b | awk 'NR==3{print $2" "$3}'
echo "===DISK==="; df -P -B1 -x tmpfs -x devtmpfs -x overlay -x squashfs -x efivarfs 2>/dev/null | tail -n +2
echo "===NET==="; awk -F': ' 'NR>2 && NF>=2 {split($2,a," "); gsub(/^ +| +$/,"",$1); print $1, a[1], a[9]}' /proc/net/dev
echo "===PROCS==="; ps -e --no-headers | wc -l
echo "===SOCK==="; cat /proc/net/sockstat 2>/dev/null
echo "===USERS==="; who 2>/dev/null | wc -l
echo "===TOPCPU==="; ps aux --sort=-pcpu | head -6
echo "===TOPMEM==="; ps aux --sort=-pmem | head -6
echo "===OS==="; grep -E '^PRETTY_NAME' /etc/os-release 2>/dev/null | cut -d'"' -f2
echo "===KERNEL==="; uname -r
echo "===MODEL==="; grep -m1 'model name' /proc/cpuinfo 2>/dev/null | cut -d: -f2 | sed 's/^ //'
echo "===MOUNTS==="; awk '$2 ~ /^\// {print $2, $3}' /proc/mounts 2>/dev/null | sort -u
echo "===PERCPU==="
p1=$(grep '^cpu[0-9]' /proc/stat); sleep 0.4; p2=$(grep '^cpu[0-9]' /proc/stat)
paste <(echo "$p1") <(echo "$p2") | awk '{u=$2+$3+$4+$7+$8; t=u+$5+$6+$9; u2=$11+$12+$13+$16+$17; t2=u2+$14+$15+$18; dt=t2-t; du=u2-u; if(dt>0) printf "%d ", 100*du/dt; else printf "0 "}'
echo
echo "===IO1==="
awk '$3 ~ /^(sd[a-z]+|vd[a-z]+|nvme[0-9]+n[0-9]+)$/ {print $3, $6, $10}' /proc/diskstats
sleep 1
echo "===IO2==="
awk '$3 ~ /^(sd[a-z]+|vd[a-z]+|nvme[0-9]+n[0-9]+)$/ {print $3, $6, $10}' /proc/diskstats
'''


# ---------------- 网络信息 ----------------

def get_network(server_id):
    import json as _json
    addr_out, _ = exec_command(server_id, 'ip -j addr 2>/dev/null || echo []')
    route_out, _ = exec_command(server_id, 'ip -j route 2>/dev/null || echo []')
    dns_out, _ = exec_command(server_id, "grep -E '^nameserver' /etc/resolv.conf 2>/dev/null | awk '{print $2}'")
    ss_out, _ = exec_command(server_id, 'ss -tulnp 2>/dev/null | tail -n +2')
    dev_out, _ = exec_command(server_id,
                              "awk -F': ' 'NR>2 && NF>=2 {split($2,a,\" \"); gsub(/^ +| +$/,\"\",$1); print $1, a[1], a[9]}' /proc/net/dev")
    traffic = {}
    for line in dev_out.splitlines():
        parts = line.split()
        if len(parts) >= 3:
            traffic[parts[0].rstrip(':')] = (int(parts[1]), int(parts[2]))
    ifaces = []
    try:
        addr_data = _json.loads(addr_out or '[]')
    except ValueError:
        addr_data = []
    for it in addr_data:
        rx, tx = traffic.get(it.get('ifname', ''), (0, 0))
        ifaces.append({
            'name': it.get('ifname', ''),
            'state': (it.get('operstate') or '').upper(),
            'mtu': it.get('mtu'),
            'mac': it.get('address', ''),
            'addrs': [(a.get('local', ''), a.get('prefixlen', '')) for a in it.get('addr_info', [])],
            'rx': rx, 'tx': tx,
        })
    routes = []
    try:
        route_data = _json.loads(route_out or '[]')
    except ValueError:
        route_data = []
    for rt in route_data:
        routes.append({'dst': rt.get('dst', ''), 'via': rt.get('gateway', ''),
                       'dev': rt.get('dev', ''), 'proto': rt.get('protocol', '')})
    ports = []
    for line in ss_out.splitlines():
        parts = line.split()
        if len(parts) >= 5:
            m = re.search(r'\("([^"]+)"', line)
            ports.append({'proto': parts[0], 'state': parts[1], 'local': parts[4],
                          'proc': m.group(1) if m else ''})
    return {'ifaces': ifaces, 'routes': routes, 'dns': dns_out.split(), 'ports': ports}


# ---------------- 防火墙 ----------------

FW_SCRIPT = r'''
if command -v ufw >/dev/null 2>&1; then
  echo "===TYPE==="; echo ufw
  echo "===STATE==="; ufw status 2>/dev/null | head -1
  echo "===RULES==="; ufw status numbered 2>/dev/null | grep -E '^\['
elif command -v firewall-cmd >/dev/null 2>&1; then
  echo "===TYPE==="; echo firewalld
  echo "===STATE==="; firewall-cmd --state 2>&1
  echo "===RULES==="; firewall-cmd --list-all 2>/dev/null
elif command -v iptables >/dev/null 2>&1; then
  echo "===TYPE==="; echo iptables
  echo "===STATE==="; echo active
  echo "===RULES==="; iptables -S INPUT 2>/dev/null | head -100
else
  echo "===TYPE==="; echo none
  echo "===STATE==="; echo missing
  echo "===RULES==="
fi
'''


def get_firewall(server_id):
    out, _ = exec_command(server_id, FW_SCRIPT, timeout=20)
    fw_type = _section(out, 'TYPE').strip()
    state_line = _section(out, 'STATE').strip()
    raw_rules = _section(out, 'RULES')
    rules = []
    if fw_type == 'none':
        return {'type': 'none', 'installed': False, 'active': False, 'rules': [],
                'raw': out, 'note': '未检测到 ufw / firewalld / iptables', 'can_toggle': False}
    if fw_type == 'ufw':
        sl = state_line.lower()
        active = sl.endswith('active') and not sl.endswith('inactive')  # 避免 inactive 误判为运行中
        for line in raw_rules.splitlines():
            m = re.match(r'\[\s*(\d+)\]\s*(\S+)\s+(ALLOW|DENY)\s+IN\s*(.*)$', line.strip())
            if m:
                port, proto = _split_port_proto(m.group(2))
                rules.append({'num': int(m.group(1)), 'port': port, 'proto': proto,
                              'action': m.group(3), 'dir': 'IN ' + m.group(4).strip() if m.group(4).strip() else 'IN'})
        note = ''
        can_toggle = True
    elif fw_type == 'firewalld':
        active = state_line.strip() == 'running'
        for line in raw_rules.splitlines():
            line = line.strip()
            if line.startswith('ports:'):
                for tok in line[6:].split():
                    port, proto = _split_port_proto(tok)
                    rules.append({'port': port, 'proto': proto, 'action': 'ALLOW', 'dir': 'IN'})
            elif line.startswith('rich rules:') and line[11:].strip():
                rules.append({'port': line[11:].strip()[:60], 'proto': '-', 'action': 'RICH', 'dir': 'IN'})
        note = 'firewalld 规则为 permanent 区，修改后自动 reload'
        can_toggle = True
    else:
        active = True
        for line in raw_rules.splitlines():
            m = re.search(r'-p\s+(\w+).*?--dport\s+(\S+).*?-j\s+(ACCEPT|DROP|REJECT)', line)
            if m:
                rules.append({'port': m.group(2), 'proto': m.group(1),
                              'action': 'ALLOW' if m.group(3) == 'ACCEPT' else 'DENY',
                              'dir': 'IN', 'target': m.group(3)})
        note = 'iptables 模式：规则即时生效但不持久化（重启失效）'
        can_toggle = False
    return {'type': fw_type, 'installed': True, 'active': active, 'rules': rules, 'raw': out,
            'note': note, 'can_toggle': can_toggle}


def _split_port_proto(tok):
    if '/' in tok:
        port, proto = tok.rsplit('/', 1)
        return port, proto
    return tok, '-'


PKG_DETECT = r'''
if command -v apt-get >/dev/null 2>&1; then echo apt
elif command -v dnf >/dev/null 2>&1; then echo dnf
elif command -v yum >/dev/null 2>&1; then echo yum
elif command -v zypper >/dev/null 2>&1; then echo zypper
elif command -v apk >/dev/null 2>&1; then echo apk
else echo unknown; fi
'''


def _pkg_manager(server_id):
    out, _ = exec_command(server_id, PKG_DETECT, timeout=15)
    return out.strip()


def _run_checked(client, cmd, timeout=300):
    _, stdout, stderr = client.exec_command(cmd, timeout=timeout)
    err = stderr.read().decode('utf-8', 'replace').strip()
    rc = stdout.channel.recv_exit_status()
    if rc != 0:
        raise IOError(f'命令失败({cmd}): {err[:300] or "exit " + str(rc)}')


# WebSSH 管理平台监听端口（app.py 启动时注入）；安装/启用防火墙时必须放行，避免锁死管理入口
WEBSSH_PORT = 8022


def _safe_ports(server_id):
    """安装/启用防火墙前必须放行的端口：SSH 端口 + WebSSH 管理端口（去重）"""
    port = int(database.get_server(server_id)['port'])
    return list(dict.fromkeys([port, int(WEBSSH_PORT)]))


def install_firewall(server_id):
    """未安装防火墙时自动安装并启用：apt/apk→ufw，其余→firewalld；
    启用前先放行 SSH 端口与 WebSSH 管理端口，避免把自己锁在外面"""
    if get_firewall(server_id).get('installed', True):
        raise ValueError('防火墙已安装，无需重复安装')
    pkg = _pkg_manager(server_id)
    ports = _safe_ports(server_id)
    if pkg in ('apt', 'apk'):
        install = ('apt-get update -y && DEBIAN_FRONTEND=noninteractive apt-get install -y ufw'
                   if pkg == 'apt' else 'apk add ufw')
        cmds = [install] + [f'ufw allow {p}/tcp' for p in ports] + ['ufw --force enable']
    elif pkg in ('dnf', 'yum', 'zypper'):
        install = (f'{pkg} install -y firewalld' if pkg != 'zypper'
                   else 'zypper -n install firewalld')
        cmds = [install, 'systemctl enable --now firewalld'] + \
               [f'firewall-cmd --permanent --add-port={p}/tcp' for p in ports] + ['firewall-cmd --reload']
    else:
        raise IOError('无法识别包管理器（apt/dnf/yum/zypper/apk），请手动安装防火墙')
    client, _ = pool.get_client(server_id)
    for c in cmds:
        _run_checked(client, c)
    return get_firewall(server_id)


def firewall_action(server_id, action, port=None, proto='tcp', num=None, rule_action=None):
    fw = get_firewall(server_id)
    if not fw.get('installed', True):
        raise ValueError('未安装防火墙，请先点击“自动安装防火墙”')
    fw_type = fw['type']
    # proto=both 时同时下发 tcp/udp 两条规则
    protos = ['tcp', 'udp'] if proto in ('both', 'tcp+udp') else [proto]
    cmds = []
    if action in ('allow', 'deny'):
        if not port:
            raise ValueError('缺少端口')
        if not re.match(r'^[\d:]+$', port):
            raise ValueError('端口格式非法')
        if fw_type == 'ufw':
            cmds = [f'ufw {action} {port}/{p}' for p in protos]
        elif fw_type == 'firewalld':
            flag = 'add-port' if action == 'allow' else 'remove-port'
            cmds = [f'firewall-cmd --permanent --{flag}={port}/{p}' for p in protos] + \
                   ['firewall-cmd --reload']
        else:
            target = 'ACCEPT' if action == 'allow' else 'DROP'
            cmds = [f'iptables -I INPUT -p {p} --dport {port} -j {target}' for p in protos]
    elif action == 'delete':
        if fw_type == 'ufw':
            cmds = [f'ufw --force delete {int(num)}'] if num else \
                   [f"ufw --force delete {(rule_action or 'ALLOW').lower()} {port}/{p}" for p in protos]
        elif fw_type == 'firewalld':
            cmds = [f'firewall-cmd --permanent --remove-port={port}/{p}' for p in protos] + \
                   ['firewall-cmd --reload']
        else:
            target = 'DROP' if rule_action == 'DENY' else 'ACCEPT'
            cmds = [f'iptables -D INPUT -p {p} --dport {port} -j {target}' for p in protos]
    elif action in ('enable', 'disable', 'restart'):
        if fw_type == 'iptables':
            raise ValueError('iptables 模式不支持整体启停')
        if action == 'restart':
            # 重启不改变已有规则；ufw 通过 disable+enable 循环，firewalld 直接重启服务
            cmds = ['ufw --force disable', 'ufw --force enable'] if fw_type == 'ufw' \
                   else ['systemctl restart firewalld']
        elif action == 'enable':
            # 启用前先放行 SSH 端口与 WebSSH 管理端口，避免断开当前连接/管理入口
            ports = _safe_ports(server_id)
            if fw_type == 'ufw':
                cmds = [f'ufw allow {p}/tcp' for p in ports] + ['ufw --force enable']
            else:
                cmds = [f'firewall-cmd --permanent --add-port={p}/tcp' for p in ports] + \
                       ['systemctl start firewalld', 'firewall-cmd --reload']
        else:
            cmds = ['ufw --force disable'] if fw_type == 'ufw' else ['systemctl stop firewalld']
    else:
        raise ValueError('未知操作')
    client, _ = pool.get_client(server_id)
    for c in cmds:
        _, stdout, stderr = client.exec_command(c, timeout=30)
        err = stderr.read().decode('utf-8', 'replace').strip()
        rc = stdout.channel.recv_exit_status()
        if rc != 0 and err:
            raise IOError(err)
    return get_firewall(server_id)


# ---------------- 网络配置 ----------------

NETMGR_DETECT = r'''
if command -v netplan >/dev/null 2>&1 && ls /etc/netplan/*.yaml >/dev/null 2>&1; then echo netplan
elif ls /etc/systemd/network/*.network >/dev/null 2>&1; then echo networkd
elif [ -f /etc/network/interfaces ]; then echo interfaces
else echo none; fi
'''


def get_network_config(server_id):
    host_out, _ = exec_command(server_id, 'hostname')
    manager = exec_command(server_id, NETMGR_DETECT)[0].strip() or 'none'
    net = get_network(server_id)
    gateway = next((rt['via'] for rt in net['routes'] if rt['dst'] == 'default'), '')
    def_if = next((rt['dev'] for rt in net['routes'] if rt['dst'] == 'default'), '')
    conf_cmd = {'netplan': 'cat /etc/netplan/*.yaml 2>/dev/null',
                'networkd': 'cat /etc/systemd/network/*.network 2>/dev/null',
                'interfaces': 'cat /etc/network/interfaces 2>/dev/null'}.get(manager, '')
    raw = exec_command(server_id, conf_cmd)[0] if conf_cmd else ''
    return {'hostname': host_out.strip(), 'manager': manager, 'gateway': gateway,
            'def_if': def_if, 'dns': net['dns'], 'ifaces': net['ifaces'], 'raw': raw}


def _interfaces_stanza(iface, address, prefix, gateway, dns):
    s = f'auto {iface}\niface {iface} inet ' + ('static\n' if address else 'dhcp\n')
    if address:
        s += f'    address {address}/{prefix}\n'
        if gateway:
            s += f'    gateway {gateway}\n'
        if dns:
            s += '    dns-nameservers ' + ' '.join(dns) + '\n'
    return s


def _replace_interfaces_stanza(text, iface, address, prefix, gateway, dns):
    out, skip = [], False
    for ln in text.splitlines(True):
        s = ln.strip()
        m = re.match(r'^(auto|allow-hotplug)\s+(.+)$', s)
        if m and iface in m.group(2).split():
            continue
        m2 = re.match(r'^iface\s+(\S+)\s+inet', s)
        if m2 and m2.group(1) == iface:
            skip = True
            continue
        if skip:
            if s == '' or (ln[0] not in ' \t'):
                skip = False
            else:
                continue
        out.append(ln)
    return ''.join(out).rstrip('\n') + '\n\n' + \
        _interfaces_stanza(iface, address, prefix, gateway, dns)


def apply_network(server_id, iface, address, prefix, gateway, dns, hostname):
    import shlex
    msgs = []
    if hostname:
        _, stdout, stderr = pool.get_client(server_id)[0].exec_command(
            f'hostnamectl set-hostname {shlex.quote(hostname)}', timeout=20)
        if stdout.channel.recv_exit_status() == 0:
            msgs.append('主机名已更新')
    manager = exec_command(server_id, NETMGR_DETECT)[0].strip()
    if manager not in ('netplan', 'networkd', 'interfaces'):
        raise ValueError('未识别的网络配置方式（netplan/networkd/interfaces），为安全起见不自动修改')
    ts = time.strftime('%Y%m%d%H%M%S')
    if manager == 'netplan':
        y = f'network:\n  version: 2\n  ethernets:\n    {iface}:\n'
        if address:
            y += f'      dhcp4: false\n      addresses:\n        - {address}/{prefix}\n'
            if gateway:
                y += f'      routes:\n        - to: default\n          via: {gateway}\n'
        else:
            y += '      dhcp4: true\n'
        if dns:
            y += '      nameservers:\n        addresses: [' + ', '.join(dns) + ']\n'
        exec_command(server_id, f'cp -a /etc/netplan /etc/netplan.bak-webssh-{ts}')
        write_file(server_id, f'/etc/netplan/99-webssh-{iface}.yaml', y)
        apply_cmd = 'netplan apply'
    elif manager == 'networkd':
        c = f'[Match]\nName={iface}\n\n[Network]\n'
        c += f'Address={address}/{prefix}\n' if address else 'DHCP=yes\n'
        if address and gateway:
            c += f'Gateway={gateway}\n'
        c += ''.join(f'DNS={d}\n' for d in dns)
        exec_command(server_id, f'cp -a /etc/systemd/network /etc/systemd/network.bak-webssh-{ts}')
        write_file(server_id, f'/etc/systemd/network/10-webssh-{iface}.network', c)
        apply_cmd = 'networkctl reload'
    else:
        cur = read_file(server_id, '/etc/network/interfaces', 512 * 1024)
        new = _replace_interfaces_stanza(cur, iface, address, prefix, gateway, dns)
        exec_command(server_id,
                     f'cp -a /etc/network/interfaces /etc/network/interfaces.bak-webssh-{ts}')
        write_file(server_id, '/etc/network/interfaces', new)
        apply_cmd = 'systemctl restart networking'
    msgs.append(f'配置已写入（{manager}，备份后缀 bak-webssh-{ts}）')
    try:
        client, _ = pool.get_client(server_id)
        _, stdout, stderr = client.exec_command(apply_cmd, timeout=30)
        err = stderr.read().decode('utf-8', 'replace').strip()
        rc = stdout.channel.recv_exit_status()
        if rc != 0 and err:
            raise IOError(err)
        msgs.append('已生效')
    except Exception as e:
        pool.drop(server_id)
        msgs.append(f'应用命令连接中断（{e}）——配置已写入，可能已生效或需重启网络')
    return '；'.join(msgs)


# ---------------- 日志查看 ----------------

LOG_PREFIXES = ('/var/log', '/www/wwwlogs')


def list_logs(server_id):
    out, _ = exec_command(server_id,
                          'find /var/log /www/wwwlogs -maxdepth 2 -type f 2>/dev/null | head -100')
    return [l.strip() for l in out.splitlines() if l.strip()]


def tail_log(server_id, path, lines=200):
    import shlex
    lines = max(10, min(int(lines), 5000))
    if path == 'dmesg':
        cmd = f'dmesg | tail -n {lines}'
    elif path == 'journal':
        cmd = f'journalctl -n {lines} --no-pager'
    else:
        if not path.startswith(LOG_PREFIXES):
            raise ValueError('仅支持查看 /var/log 与 /www/wwwlogs 下的日志')
        cmd = f'tail -n {lines} -- {shlex.quote(path)}'
    out, _ = exec_command(server_id, cmd, timeout=25)
    return out


# ---------------- SSH 登录日志 ----------------

_RE_SSH_OK = re.compile(r'Accepted\s+(\S+)\s+for\s+(\S+)\s+from\s+(\S+)\s+port\s+(\d+)')
_RE_SSH_FAIL = re.compile(r'Failed\s+password\s+for\s+(?:invalid user )?(\S+)\s+from\s+(\S+)\s+port\s+(\d+)')
_RE_SSH_INVALID = re.compile(r'Invalid\s+user\s+(\S+)\s+from\s+(\S+)')


def get_ssh_log(server_id, lines=300):
    import shlex
    path = exec_command(server_id,
                        'ls /var/log/auth.log /var/log/secure 2>/dev/null | head -1')[0].strip()
    if path:
        raw = exec_command(server_id,
                           f'tail -n {int(lines) * 3} -- {shlex.quote(path)} 2>/dev/null'
                           f' | grep -E "sshd|ssh:" | tail -n {int(lines)}')[0]
    else:
        raw = exec_command(server_id,
                           f'journalctl --no-pager -n {int(lines)} -g "sshd|Failed|Accepted" 2>/dev/null')[0]
    events = []
    for line in raw.splitlines():
        m = _RE_SSH_OK.search(line)
        if m:
            events.append({'type': 'ok', 'method': m.group(1), 'user': m.group(2),
                           'ip': m.group(3), 'port': m.group(4), 'time': _log_time(line)})
            continue
        m = _RE_SSH_FAIL.search(line)
        if m:
            events.append({'type': 'fail', 'method': 'password', 'user': m.group(1),
                           'ip': m.group(2), 'port': m.group(3), 'time': _log_time(line)})
            continue
        m = _RE_SSH_INVALID.search(line)
        if m:
            events.append({'type': 'invalid', 'method': '-', 'user': m.group(1),
                           'ip': m.group(2), 'port': '', 'time': _log_time(line)})
    from collections import Counter
    fails = [e for e in events if e['type'] in ('fail', 'invalid')]
    top_ips = Counter(e['ip'] for e in fails).most_common(5)
    top_users = Counter(e['user'] for e in fails).most_common(5)
    return {'path': path or 'journalctl', 'events': events,
            'stats': {'ok': sum(1 for e in events if e['type'] == 'ok'),
                      'fail': len(fails),
                      'top_ips': top_ips, 'top_users': top_users}}


def _log_time(line):
    if line[:4].isdigit():          # journal ISO 时间戳
        return line[:19].replace('T', ' ')
    return line[:15]                # syslog: Mon DD HH:MM:SS


# ---------------- IP 屏蔽 ----------------

BAN_DURATIONS = {'1h': 3600, '5h': 18000, '24h': 86400, 'perm': None}


def _fw_type_of(server_id):
    return get_firewall(server_id)['type']


def _run_cmds(server_id, cmds):
    client, _ = pool.get_client(server_id)
    for c in cmds:
        _, stdout, stderr = client.exec_command(c, timeout=30)
        err = stderr.read().decode('utf-8', 'replace').strip()
        rc = stdout.channel.recv_exit_status()
        if rc != 0 and err:
            raise IOError(err)


def block_ip(server_id, ip, duration='24h'):
    import ipaddress
    ipaddress.ip_address(ip)  # 格式校验，非法直接抛 ValueError
    if duration not in BAN_DURATIONS:
        raise ValueError('无效的屏蔽时长')
    t = _fw_type_of(server_id)
    if t == 'ufw':
        cmds = [f'ufw insert 1 deny from {ip} to any']
    elif t == 'firewalld':
        fam = 'ipv6' if ':' in ip else 'ipv4'
        cmds = [f"firewall-cmd --permanent --add-rich-rule='rule family={fam} source address={ip} drop'",
                'firewall-cmd --reload']
    else:
        cmds = [f'iptables -I INPUT 1 -s {ip} -j DROP']
    _run_cmds(server_id, cmds)
    return t


def unblock_ip(server_id, ip):
    t = _fw_type_of(server_id)
    if t == 'ufw':
        for _ in range(5):  # 编号删除会移位，循环清干净
            out, _ = exec_command(server_id, 'ufw status numbered')
            num = None
            for line in out.splitlines():
                m = re.match(r'\[\s*(\d+)\]', line.strip())
                if m and re.search(r'\b' + re.escape(ip) + r'\b', line) and 'DENY' in line:
                    num = m.group(1)
                    break
            if not num:
                break
            _run_cmds(server_id, [f'ufw --force delete {num}'])
    elif t == 'firewalld':
        fam = 'ipv6' if ':' in ip else 'ipv4'
        _run_cmds(server_id, [
            f"firewall-cmd --permanent --remove-rich-rule='rule family={fam} source address={ip} drop'",
            'firewall-cmd --reload'])
    else:
        for _ in range(5):
            out, _ = exec_command(server_id, f'iptables -C INPUT -s {ip} -j DROP 2>/dev/null && echo YES')
            if 'YES' not in out:
                break
            _run_cmds(server_id, [f'iptables -D INPUT -s {ip} -j DROP'])
    return t


# ---------------- 计划任务（远端 crontab 同步） ----------------

CRON_DIR = '/root/webssh_cron'


def cron_expr(t):
    k = t['kind']
    n = max(1, int(t['every_n'] or 1))
    m = int(t['minute'] or 0) % 60
    h = int(t['hour'] or 0) % 24
    if k == 'min':
        return f'*/{n} * * * *'
    if k == 'hour':
        return f'{m} */{n} * * *'
    if k == 'daily':
        return f'{m} {h} * * *'
    if k == 'weekly':
        return f'{m} {h} * * {int(t["weekday"]) % 7}'
    if k == 'monthly':
        return f'{m} {h} {max(1, min(31, int(t["monthday"])))} * *'
    raise ValueError('无效的执行周期')


def cron_wrapper(t):
    import shlex
    if t['type'] == 'shell':
        return '#!/bin/bash\n# webssh cron task\n' + (t['content'] or '') + '\n'
    url = shlex.quote(t['content'] or '')
    fmt = ' -w "HTTP %{http_code} time %{time_total}s\\n"'
    if t['type'] == 'get':
        return f'#!/bin/bash\ncurl -sS -m 120 -o /dev/null{fmt} {url}\n'
    data = shlex.quote(t['post_data'] or '')
    return (f'#!/bin/bash\ncurl -sS -m 120 -o /dev/null{fmt} -X POST '
            f'-H "Content-Type: application/x-www-form-urlencoded" --data {data} {url}\n')


def _cron_paths(task_id):
    return (f'{CRON_DIR}/t{task_id}.sh', f'{CRON_DIR}/logs/t{task_id}.log')


def _sync_cron_line(server_id, task_id, expr, script, log, enabled):
    marker = f'# webssh-task:{task_id}'
    out, _ = exec_command(server_id, 'crontab -l 2>/dev/null')
    lines = [l for l in out.splitlines() if marker not in l and l.strip()]
    line = f'{expr} /bin/bash {script} >> {log} 2>&1 {marker}'
    if not enabled:
        line = '# ' + line
    lines.append(line)
    write_file(server_id, '/tmp/webssh_cron.tmp', '\n'.join(lines) + '\n')
    _, stdout, stderr = pool.get_client(server_id)[0].exec_command(
        'crontab /tmp/webssh_cron.tmp && rm -f /tmp/webssh_cron.tmp', timeout=20)
    err = stderr.read().decode('utf-8', 'replace').strip()
    if stdout.channel.recv_exit_status() != 0:
        raise IOError(err or 'crontab 写入失败')


def cron_sync(server_id, task):
    import shlex
    script, log = _cron_paths(task['id'])
    exec_command(server_id, f'mkdir -p {CRON_DIR}/logs')
    write_file(server_id, script, cron_wrapper(task))
    exec_command(server_id, f'chmod +x {shlex.quote(script)}')
    _sync_cron_line(server_id, task['id'], cron_expr(task), script, log,
                    bool(task['enabled']))


def cron_unsync(server_id, task_id):
    import shlex
    script, _ = _cron_paths(task_id)
    marker = f'# webssh-task:{task_id}'
    out, _ = exec_command(server_id, 'crontab -l 2>/dev/null')
    lines = [l for l in out.splitlines() if marker not in l]
    write_file(server_id, '/tmp/webssh_cron.tmp',
               ('\n'.join(lines) + '\n') if lines else '')
    exec_command(server_id, 'crontab /tmp/webssh_cron.tmp && rm -f /tmp/webssh_cron.tmp')
    exec_command(server_id, f'rm -f {shlex.quote(script)}')


def cron_run_now(server_id, task_id):
    import shlex
    script, log = _cron_paths(task_id)
    cmd = f'/bin/bash {shlex.quote(script)} >> {shlex.quote(log)} 2>&1; tail -n 50 -- {shlex.quote(log)}'
    out, err = exec_command(server_id, cmd, timeout=120)
    return out


def cron_tail(server_id, task_id, lines=200):
    import shlex
    _, log = _cron_paths(task_id)
    out, _ = exec_command(server_id,
                          f'tail -n {max(10, min(int(lines), 2000))} -- {shlex.quote(log)} 2>/dev/null')
    return out or '(暂无日志)'


def cron_last_runs(server_id):
    out, _ = exec_command(server_id,
                          f'for f in {CRON_DIR}/logs/t*.log; do [ -e "$f" ] && '
                          'echo "$(basename $f .log) $(stat -c %Y $f)"; done 2>/dev/null')
    runs = {}
    for line in out.splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[0].startswith('t'):
            runs[parts[0][1:]] = int(parts[1])
    return runs


# ---------------- 进程管理 ----------------

def kill_process(server_id, pid):
    pid = int(pid)
    if pid <= 1:
        raise ValueError('禁止结束该系统进程')
    client, _ = pool.get_client(server_id)
    _, stdout, stderr = client.exec_command(f'kill -TERM {pid}', timeout=10)
    err = stderr.read().decode('utf-8', 'replace').strip()
    rc = stdout.channel.recv_exit_status()
    if rc != 0:
        raise IOError(err or f'结束进程 {pid} 失败')
    return pid


def get_stats(server_id):
    out, _ = exec_command(server_id, STATS_SCRIPT, timeout=25)
    return _parse_stats(out)


def _section(text, name):
    m = re.search(r'^===' + name + r'===$\n(.*?)(?=^===|\Z)', text, re.M | re.S)
    return m.group(1).strip() if m else ''


def _parse_stats(out):
    stats = {}
    stats['hostname'] = _section(out, 'HOST').split('\n')[0] if _section(out, 'HOST') else ''
    up = _section(out, 'UPTIME').split()
    if up:
        secs = int(float(up[0]))
        d, rem = divmod(secs, 86400)
        h, rem = divmod(rem, 3600)
        m, _ = divmod(rem, 60)
        stats['uptime'] = (f'{d}天 ' if d else '') + f'{h}小时{m}分钟'
        stats['uptime_seconds'] = secs
    load = _section(out, 'LOAD').split()
    stats['load'] = load[:3] if len(load) >= 3 else ['-', '-', '-']
    try:
        stats['cpu_count'] = int(_section(out, 'NCPU'))
    except ValueError:
        stats['cpu_count'] = 0
    try:
        stats['cpu_percent'] = min(100, max(0, int(_section(out, 'CPU_SAMPLE'))))
    except ValueError:
        stats['cpu_percent'] = 0
    mem = _section(out, 'MEM').split()
    if len(mem) >= 3:
        total, used, avail = (int(x) for x in mem)
        stats['mem'] = {'total': total, 'used': used, 'avail': avail,
                        'percent': round(used * 100 / total) if total else 0}
    swap = _section(out, 'SWAP').split()
    if len(swap) >= 2 and int(swap[0]) > 0:
        stats['swap'] = {'total': int(swap[0]), 'used': int(swap[1]),
                         'percent': round(int(swap[1]) * 100 / int(swap[0]))}
    disks = []
    for line in _section(out, 'DISK').splitlines():
        parts = line.split()
        if len(parts) >= 6:
            total, used, avail = int(parts[1]), int(parts[2]), int(parts[3])
            disks.append({'mount': parts[5], 'fstype': parts[0],
                          'total': total, 'used': used, 'avail': avail,
                          'percent': round(used * 100 / total) if total else 0})
    stats['disks'] = disks
    nets = []
    for line in _section(out, 'NET').splitlines():
        parts = line.split()
        if len(parts) >= 3:
            nets.append({'iface': parts[0].rstrip(':'),
                         'rx': int(parts[1]), 'tx': int(parts[2])})
    stats['nets'] = nets
    try:
        stats['processes'] = int(_section(out, 'PROCS'))
    except ValueError:
        stats['processes'] = 0
    sock = {}
    for line in _section(out, 'SOCK').splitlines():
        parts = line.split()
        try:
            if len(parts) >= 3 and parts[0] in ('TCP:', 'UDP:'):
                sock[parts[0].rstrip(':').lower()] = int(parts[2])
            if len(parts) >= 7 and parts[0] == 'TCP:':
                sock['tw'] = int(parts[6])
        except ValueError:
            continue
    stats['sock'] = sock
    try:
        stats['users'] = int(_section(out, 'USERS'))
    except ValueError:
        stats['users'] = 0

    def proc_list(section):
        rows = []
        lines = _section(out, section).splitlines()
        for line in lines[1:]:
            parts = line.split(None, 10)
            if len(parts) >= 11:
                rows.append({'user': parts[0], 'pid': parts[1], 'cpu': parts[2],
                             'mem': parts[3], 'cmd': parts[10][:80]})
        return rows

    stats['top_cpu'] = proc_list('TOPCPU')
    stats['top_mem'] = proc_list('TOPMEM')
    stats['os'] = _section(out, 'OS')
    stats['kernel'] = _section(out, 'KERNEL')
    stats['model'] = _section(out, 'MODEL')
    mounts = {}
    for line in _section(out, 'MOUNTS').splitlines():
        parts = line.split()
        if len(parts) >= 2:
            mounts[parts[0]] = parts[1]
    for d in stats.get('disks', []):
        d['dev'] = d.get('fstype', '')
        d['fstype'] = mounts.get(d['mount'], '')
    try:
        stats['percpu'] = [int(x) for x in _section(out, 'PERCPU').split()]
    except ValueError:
        stats['percpu'] = []
    io1, io2 = {}, {}
    for sec, bag in (('IO1', io1), ('IO2', io2)):
        for line in _section(out, sec).splitlines():
            p = line.split()
            if len(p) >= 3:
                bag[p[0]] = (int(p[1]), int(p[2]))
    r_rate = w_rate = 0.0
    r_tot = w_tot = 0
    for dev, (s2r, s2w) in io2.items():
        r_tot += s2r * 512
        w_tot += s2w * 512
        s1 = io1.get(dev)
        if s1:
            r_rate += max(0, s2r - s1[0]) * 512
            w_rate += max(0, s2w - s1[1]) * 512
    stats['io'] = {'read_rate': r_rate, 'write_rate': w_rate,
                   'read_total': r_tot, 'write_total': w_tot}
    return stats


# ---------------- 文件增强：压缩 / 解压 / 权限 / 搜索 / 预览 ----------------

def compress(server_id, paths, dest, fmt='tar'):
    """将同一目录下的多个路径打包到 dest（绝对路径），返回实际产物路径"""
    import shlex
    if not paths:
        raise ValueError('未选择文件')
    base = None
    rels = []
    for p in paths:
        d, n = p.rstrip('/').rsplit('/', 1) if '/' in p.rstrip('/') else ('/', p)
        d = d or '/'
        if base is None:
            base = d
        if d != base:
            raise ValueError('批量打包仅支持同一目录下的文件')
        rels.append(n)
    quoted = ' '.join(shlex.quote(r) for r in rels)
    if fmt == 'zip':
        has_zip, _ = exec_command(server_id, 'command -v zip')
        if has_zip.strip():
            cmd = f'cd {shlex.quote(base)} && zip -r -q {shlex.quote(dest)} {quoted}'
        else:
            fmt = 'tar'  # 未安装 zip 时回退 tar.gz
            dest = re.sub(r'\.zip$', '.tar.gz', dest)
    if fmt != 'zip':
        if not dest.endswith(('.tar.gz', '.tgz')):
            dest += '.tar.gz'
        cmd = f'tar czf {shlex.quote(dest)} -C {shlex.quote(base)} {quoted}'
    out, err = exec_command(server_id, cmd, timeout=300)
    if err.strip() and 'Removing leading' not in err:
        raise IOError(err.strip()[:300])
    return dest


def extract(server_id, path):
    """按扩展名解压到同级同名目录，返回解压目录"""
    import shlex
    low = path.lower()
    parent = path.rsplit('/', 1)[0] or '/'
    name = path.rsplit('/', 1)[-1]
    if low.endswith(('.tar.gz', '.tgz', '.tar.bz2', '.tar.xz', '.tar')):
        stem = re.sub(r'\.(tar\.gz|tgz|tar\.bz2|tar\.xz|tar)$', '', name, flags=re.I)
        dest = parent.rstrip('/') + '/' + stem + '_extracted'
        cmd = f'mkdir -p {shlex.quote(dest)} && tar xf {shlex.quote(path)} -C {shlex.quote(dest)}'
    elif low.endswith('.zip'):
        stem = re.sub(r'\.zip$', '', name, flags=re.I)
        dest = parent.rstrip('/') + '/' + stem + '_extracted'
        cmd = f'unzip -o -q {shlex.quote(path)} -d {shlex.quote(dest)}'
    else:
        raise ValueError('仅支持 tar.gz / tgz / tar.bz2 / tar.xz / tar / zip')
    out, err = exec_command(server_id, cmd, timeout=300)
    if err.strip():
        raise IOError(err.strip()[:300])
    return dest


def chmod_path(server_id, path, mode):
    if not re.match(r'^[0-7]{3,4}$', str(mode)):
        raise ValueError('权限需为 3~4 位八进制，如 755')
    sftp = _sftp(server_id)
    try:
        sftp.chmod(path, int(str(mode), 8))
    finally:
        sftp.close()


def chown_path(server_id, path, user, group=''):
    import shlex
    if not re.match(r'^[\w.-]+$', user or ''):
        raise ValueError('属主名称非法')
    if group and not re.match(r'^[\w.-]+$', group):
        raise ValueError('属组名称非法')
    owner = user + (':' + group if group else '')
    out, err = exec_command(server_id, f'chown {shlex.quote(owner)} -- {shlex.quote(path)}')
    if err.strip():
        raise IOError(err.strip()[:300])


def search_files(server_id, path, pattern):
    import shlex
    if not pattern.strip():
        raise ValueError('请输入搜索关键字')
    cmd = (f'find {shlex.quote(path)} -maxdepth 3 -iname {shlex.quote("*" + pattern.strip() + "*")}'
           ' 2>/dev/null | head -200')
    out, _ = exec_command(server_id, cmd, timeout=15)
    results = []
    for line in out.splitlines():
        p = line.strip()
        if p:
            results.append({'path': p, 'name': p.rsplit('/', 1)[-1]})
    return results


IMAGE_EXTS = {'.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
              '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
              '.bmp': 'image/bmp', '.ico': 'image/x-icon'}


def read_image(server_id, path, max_bytes=10 * 1024 * 1024):
    ext = '.' + path.rsplit('.', 1)[-1].lower() if '.' in path else ''
    mime = IMAGE_EXTS.get(ext)
    if not mime:
        raise ValueError('不支持的图片格式')
    sftp = _sftp(server_id)
    try:
        st = sftp.stat(path)
        if st.st_size > max_bytes:
            raise ValueError('图片超过 10MB，请下载后查看')
        with sftp.open(path, 'rb') as f:
            data = f.read()
        return data, mime
    finally:
        sftp.close()


# ---------------- systemd 服务管理 ----------------

SERVICE_ACTIONS = ('start', 'stop', 'restart', 'enable', 'disable')


def list_services(server_id):
    out, _ = exec_command(
        server_id,
        'systemctl list-units --type=service --all --no-pager --plain --no-legend 2>/dev/null',
        timeout=25)
    # 开机自启状态（enabled/disabled/static/masked...），用于前端自启/禁启按钮互斥
    uf_out, _ = exec_command(
        server_id,
        'systemctl list-unit-files --type=service --no-pager --plain --no-legend 2>/dev/null',
        timeout=25)
    unit_state = {}
    for line in uf_out.splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[0].endswith('.service'):
            unit_state[parts[0]] = parts[1]
    services = []
    for line in out.splitlines():
        parts = line.split(None, 4)
        if len(parts) >= 4 and parts[0].endswith('.service'):
            services.append({'name': parts[0], 'load': parts[1], 'active': parts[2],
                             'sub': parts[3], 'desc': parts[4] if len(parts) > 4 else '',
                             'enabled': unit_state.get(parts[0], '')})
    return services


def service_action(server_id, name, action):
    import shlex
    if action not in SERVICE_ACTIONS:
        raise ValueError('无效操作')
    if not re.match(r'^[a-zA-Z0-9@._\\-]+$', name or ''):
        raise ValueError('服务名非法')
    out, err = exec_command(server_id, f'systemctl {action} {shlex.quote(name)}', timeout=60)
    if err.strip():
        raise IOError(err.strip()[:300])
    return out


def _systemd_check(server_id):
    """添加/编辑服务依赖 systemd；Alpine/OpenRC、旧 SysV 等非 systemd 系统给出明确提示"""
    out, _ = exec_command(
        server_id,
        'command -v systemctl >/dev/null 2>&1 && test -d /run/systemd/system && echo OK',
        timeout=10)
    if 'OK' not in out:
        raise IOError('当前系统未使用 systemd（如 Alpine/OpenRC），暂不支持添加/编辑服务')


def _svc_norm_name(name):
    if not re.match(r'^[a-zA-Z0-9@._\\-]+$', name or ''):
        raise ValueError('服务名非法')
    return name if name.endswith('.service') else name + '.service'


def get_service_unit(server_id, name):
    """读取服务单元文件与自启状态供编辑；不用 --value 以兼容旧版 systemd（如 CentOS 7）"""
    import shlex
    _systemd_check(server_id)
    name = _svc_norm_name(name)
    q = shlex.quote(name)
    out, _ = exec_command(server_id, f'systemctl show -p FragmentPath -p UnitFileState {q}', timeout=15)
    props = dict(l.split('=', 1) for l in out.splitlines() if '=' in l)
    path = props.get('FragmentPath', '')
    if not path:
        raise ValueError(f'服务 {name} 不存在')
    return {'name': name, 'path': path, 'content': read_file(server_id, path),
            'enabled': props.get('UnitFileState', ''), 'vendor': not path.startswith('/etc/')}


def save_service_unit(server_id, name, content, enable, restart, is_new):
    """写入单元到 /etc/systemd/system（各发行版通用路径），daemon-reload 后按需自启/重启"""
    import shlex
    _systemd_check(server_id)
    name = _svc_norm_name(name)
    q = shlex.quote(name)
    if '[Service]' not in content or 'ExecStart=' not in content:
        raise ValueError('单元内容须包含 [Service] 段与 ExecStart=')
    out, _ = exec_command(server_id, f'systemctl show -p FragmentPath {q}', timeout=15)
    if is_new and 'FragmentPath=/' in out:
        raise ValueError(f'服务 {name} 已存在，请改用编辑')
    path = f'/etc/systemd/system/{name}'
    # 覆盖前备份；发行版单元（/usr/lib 等）在 /etc 生成覆盖副本，等价 systemctl edit --full
    exec_command(server_id, f'test -f {path} && cp -a {path} {path}.bak || true', timeout=15)
    write_file(server_id, path, content if content.endswith('\n') else content + '\n')
    # RHEL/Fedora 等 SELinux 环境需恢复安全上下文，其他发行版自动跳过
    exec_command(server_id,
                 f'chmod 644 {path}; command -v restorecon >/dev/null 2>&1 && restorecon -F {path} || true',
                 timeout=15)
    out, err = exec_command(server_id, 'systemctl daemon-reload; echo __RC=$?', timeout=30)
    if '__RC=0' not in out:
        raise IOError('daemon-reload 失败: ' + (err.strip()[:200] or out.strip()[:200]))
    # enable/disable 的 symlink 提示会输出到 stderr，须以退出码判断成败
    act = 'enable' if enable else 'disable'
    out, _ = exec_command(server_id, f'systemctl {act} {q} 2>&1; echo __RC=$?', timeout=30)
    if enable and '__RC=0' not in out:
        raise IOError(f'单元已保存，但设置自启失败: {out.strip()[:200]}')
    if restart:
        out, _ = exec_command(server_id, f'systemctl restart {q} 2>&1; echo __RC=$?', timeout=60)
        if '__RC=0' not in out:
            raise IOError(f'单元已保存，但启动/重启失败: {out.strip()[:200]}')
    else:
        # 触发单元加载，让未启动的新服务也能立即出现在列表中
        exec_command(server_id, f'systemctl show {q} >/dev/null 2>&1', timeout=15)
    return {'name': name, 'path': path}


# ---------------- Docker 管理 ----------------

DOCKER_ACTIONS = ('start', 'stop', 'restart', 'rm')


def docker_available(server_id):
    out, _ = exec_command(server_id, 'command -v docker')
    return bool(out.strip())


def install_docker(server_id):
    """自动安装 Docker：优先官方脚本（Aliyun 镜像），失败回退发行版包源；装完启用服务"""
    if docker_available(server_id):
        raise ValueError('Docker 已安装，无需重复安装')
    pkg = _pkg_manager(server_id)
    fallback = {'apt': 'apt-get update -y && DEBIAN_FRONTEND=noninteractive apt-get install -y docker.io',
                'dnf': 'dnf install -y docker', 'yum': 'yum install -y docker',
                'zypper': 'zypper -n install docker', 'apk': 'apk add docker'}.get(pkg)
    if not fallback:
        raise IOError('无法识别包管理器（apt/dnf/yum/zypper/apk），请手动安装 Docker')
    client, _ = pool.get_client(server_id)
    script = ('if command -v curl >/dev/null 2>&1; then '
              'curl -fsSL https://get.docker.com | sh -s docker --mirror Aliyun; '
              'else echo NO_CURL; fi')
    _, stdout, stderr = client.exec_command(script, timeout=900)
    out = stdout.read().decode('utf-8', 'replace')
    err = stderr.read().decode('utf-8', 'replace').strip()
    rc = stdout.channel.recv_exit_status()
    if rc != 0 or 'NO_CURL' in out:
        _run_checked(client, fallback, timeout=900)
    _run_checked(client, 'systemctl enable --now docker 2>/dev/null || service docker start', timeout=120)
    if not docker_available(server_id):
        raise IOError('安装流程结束但未检测到 docker 命令，请手动检查')
    return {'installed': True}


# 卸载支持的形态：发行版包（docker.io/docker/moby-engine）与 WebSSH 安装（官方脚本 docker-ce 系）
_DOCKER_DISTRO_PKGS = {'apt': ['docker.io'], 'rpm': ['docker', 'moby-engine'], 'apk': ['docker', 'docker-cli']}
_DOCKER_CE_PKGS = ['docker-ce', 'docker-ce-cli', 'containerd.io',
                   'docker-buildx-plugin', 'docker-compose-plugin', 'docker-ce-rootless-extras']


def docker_install_form(server_id):
    """卸载支持的形态：apt/rpm/apk 发行版包、webssh=WebSSH 官方脚本安装（返回已装包名串）；
    custom=自定义安装（不支持自动卸载）"""
    groups = [(form, tool, query, _DOCKER_DISTRO_PKGS[form])
              for form, tool, query in (('apt', 'dpkg', 'dpkg -s'), ('rpm', 'rpm', 'rpm -q'), ('apk', 'apk', 'apk info -e'))]
    groups += [('webssh', 'dpkg', 'dpkg -s', _DOCKER_CE_PKGS), ('webssh', 'rpm', 'rpm -q', _DOCKER_CE_PKGS)]
    parts = []
    for form, tool, query, names in groups:
        checks = ' '.join(f'if {query} {p} >/dev/null 2>&1; then got="$got {p}"; fi;' for p in names)
        parts.append(f'if command -v {tool} >/dev/null 2>&1; then got=""; {checks} '
                     f'if [ -n "$got" ]; then echo "{form}|$got"; exit 0; fi; fi')
    out, _ = exec_command(server_id, '; '.join(parts), timeout=30)
    line = out.strip().splitlines()[0] if out.strip() else ''
    if '|' in line:
        form, got = line.split('|', 1)
        allowed = set(_DOCKER_CE_PKGS) | {n for ns in _DOCKER_DISTRO_PKGS.values() for n in ns}
        names = [n for n in got.split() if n in allowed]
        if names:
            return form, ' '.join(names)
    return 'custom', ''


def uninstall_docker(server_id, purge=False):
    """卸载 Docker：仅限发行版包 / WebSSH 安装两种形态，先停服再移除；
    自定义安装不支持自动卸载；purge 时连数据目录与配置一起删除"""
    if not docker_available(server_id):
        raise ValueError('Docker 未安装，无需卸载')
    form, payload = docker_install_form(server_id)
    if form == 'custom':
        raise IOError('仅支持卸载发行版包 / WebSSH 安装的 Docker，当前为自定义安装，请手动卸载')
    exec_command(server_id,
                 'systemctl disable --now docker docker.socket containerd 2>/dev/null || true; '
                 'command -v rc-service >/dev/null 2>&1 && rc-service docker stop 2>/dev/null; true',
                 timeout=120)
    if form == 'apk':
        cmd = f'apk del {payload}'
    else:
        pkg = _pkg_manager(server_id)
        if pkg == 'apt':
            cmd = f'DEBIAN_FRONTEND=noninteractive apt-get purge -y {payload}'
            if form == 'apt':
                # 发行版形态连带清理 containerd/runc 依赖，整组失败回退仅 purge 已装包
                cmd = (f'DEBIAN_FRONTEND=noninteractive apt-get purge -y {payload} containerd runc '
                       f'|| DEBIAN_FRONTEND=noninteractive apt-get purge -y {payload}')
        else:
            cmd = f'zypper -n remove {payload}' if pkg == 'zypper' else f'{pkg} remove -y {payload}'
    out, _ = exec_command(server_id, cmd + ' 2>&1; echo __RC=$?', timeout=300)
    if '__RC=0' not in out:
        raise IOError('卸载 Docker 包失败: ' + out.strip()[-300:])
    exec_command(server_id, 'pkill -x dockerd 2>/dev/null; pkill -x containerd 2>/dev/null; true', timeout=15)
    if purge:
        exec_command(server_id, 'rm -rf /var/lib/docker /var/lib/containerd /etc/docker', timeout=120)
    return {'form': form, 'purge': bool(purge)}


def _docker_json_rows(server_id, cmd):
    import json as _json
    out, err = exec_command(server_id, cmd, timeout=30)
    rows = []
    for line in out.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rows.append(_json.loads(line))
        except ValueError:
            pass
    if not rows and err.strip():
        raise IOError(err.strip()[:300])
    return rows


def docker_list(server_id):
    return _docker_json_rows(server_id, "docker ps -a --format '{{json .}}'")


def docker_images(server_id):
    return _docker_json_rows(server_id, "docker images --format '{{json .}}'")


def docker_action(server_id, cid, action):
    import shlex
    if action not in DOCKER_ACTIONS:
        raise ValueError('无效操作')
    if not re.match(r'^[a-zA-Z0-9][a-zA-Z0-9_.-]*$', cid or ''):
        raise ValueError('容器 ID 非法')
    cmd = f'docker rm -f {shlex.quote(cid)}' if action == 'rm' \
        else f'docker {action} {shlex.quote(cid)}'
    out, err = exec_command(server_id, cmd, timeout=60)
    if err.strip():
        raise IOError(err.strip()[:300])
    return out


def docker_logs(server_id, cid, lines=200):
    import shlex
    if not re.match(r'^[a-zA-Z0-9][a-zA-Z0-9_.-]*$', cid or ''):
        raise ValueError('容器 ID 非法')
    lines = max(10, min(int(lines), 2000))
    out, err = exec_command(server_id,
                            f'docker logs --tail {lines} {shlex.quote(cid)} 2>&1', timeout=30)
    return out or err or '(无日志)'

