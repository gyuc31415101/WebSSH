"""Docker 远程管理：全部操作经 SSH 调用目标机 docker CLI 实现。
输入一律 shlex.quote + 正则校验；长操作（pull/compose up）放宽超时。"""
import json
import re
import shlex
import time
import urllib.parse
import urllib.request

import ssh_manager

_q = shlex.quote
_NAME_RE = re.compile(r'^[a-zA-Z0-9][a-zA-Z0-9_.-]*$')
_ID_RE = re.compile(r'^[a-f0-9]{12,64}$')
_IMAGE_RE = re.compile(r'^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*$')
_PORT_RE = re.compile(r'^(\d{1,5}:)?\d{1,5}(/(tcp|udp))?$')
_VOL_RE = re.compile(r'^[^\s:]+:[^\s:]+(:ro|:rw)?$')
_ENV_RE = re.compile(r'^[A-Za-z_][A-Za-z0-9_]*=.*$')
_DIR_RE = re.compile(r'^/[A-Za-z0-9_./-]+$')
_CP_NAME_RE = re.compile(r'^[a-z0-9][a-z0-9_-]*$')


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


def _parse_rows(text):
    """兼容逐行 JSON 与整体 JSON 数组两种输出"""
    text = (text or '').strip()
    if not text:
        return []
    try:
        whole = json.loads(text)
        if isinstance(whole, list):
            return whole
    except ValueError:
        pass
    rows = []
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rows.append(json.loads(line))
        except ValueError:
            pass
    return rows


def _check_id(cid):
    if not (_ID_RE.match(cid or '') or _NAME_RE.match(cid or '')):
        raise ValueError('容器 ID/名称非法')
    return cid


# ---------------- Compose 命令探测 ----------------

_compose_cache = {}


def compose_cmd(sid):
    if sid in _compose_cache:
        return _compose_cache[sid]
    _, _, rc = _run(sid, 'docker compose version', 20)
    cmd = 'docker compose' if rc == 0 else None
    if not cmd:
        out, _, rc = _run(sid, 'command -v docker-compose', 15)
        cmd = 'docker-compose' if rc == 0 and out.strip() else None
    _compose_cache[sid] = cmd
    return cmd


def _require_compose(sid):
    cp = compose_cmd(sid)
    if not cp:
        raise IOError('未检测到 Docker Compose（docker compose 插件或 docker-compose）')
    return cp


# ---------------- P1 总览 / 容器 ----------------

def overview(sid):
    out = _ok(sid, "docker ps -a --format '{{.State}}'", 30)
    states = [x.strip() for x in out.splitlines() if x.strip()]
    df = {}
    df_out, _, _ = _run(sid, "docker system df --format '{{json .}}'", 30)
    for row in _parse_rows(df_out):
        df[row.get('Type', '')] = {'size': row.get('Size', ''),
                                   'reclaimable': row.get('Reclaimable', '')}
    counts = {}
    for key, cmd in (('images', 'docker images -q | wc -l'),
                     ('networks', 'docker network ls -q | wc -l'),
                     ('volumes', 'docker volume ls -q | wc -l')):
        counts[key] = int(_ok(sid, cmd, 30).strip() or 0)
    projects = 0
    if compose_cmd(sid):
        try:
            projects = len(compose_list(sid))
        except Exception:
            projects = 0
    return {'containers': len(states),
            'running': sum(1 for s in states if s == 'running'),
            'images': counts['images'], 'networks': counts['networks'],
            'volumes': counts['volumes'], 'projects': projects, 'df': df}


def stats(sid):
    out, _, _ = _run(sid, "docker stats --no-stream --format '{{json .}}'", 40)
    res = []
    for r in _parse_rows(out):
        used, _, total = (r.get('MemUsage') or '').partition('/')
        res.append({'id': r.get('Container', ''), 'name': r.get('Name', ''),
                    'cpu': r.get('CPUPerc', '0%'), 'mem_used': used.strip(),
                    'mem_total': total.strip(), 'mem_perc': r.get('MemPerc', '0%'),
                    'net': r.get('NetIO', ''), 'pids': r.get('PIDs', '')})
    return res


def containers(sid):
    return _parse_rows(_ok(sid, "docker ps -a --format '{{json .}}'", 30))


def inspect(sid, cid):
    _check_id(cid)
    data = json.loads(_ok(sid, f'docker inspect {_q(cid)}', 30) or '[]')
    if not data:
        raise IOError('容器不存在')
    return data[0]


def run_container(sid, d):
    image = (d.get('image') or '').strip()
    if not _IMAGE_RE.match(image):
        raise ValueError('镜像名非法')
    parts = ['docker run -d']
    name = (d.get('name') or '').strip()
    if name:
        if not _NAME_RE.match(name):
            raise ValueError('容器名非法')
        parts.append(f'--name {_q(name)}')
    restart = d.get('restart') or 'no'
    if restart not in ('no', 'always', 'unless-stopped', 'on-failure'):
        raise ValueError('重启策略非法')
    if restart != 'no':
        parts.append(f'--restart {restart}')
    network = (d.get('network') or '').strip()
    if network:
        if not _NAME_RE.match(network):
            raise ValueError('网络名非法')
        parts.append(f'--network {_q(network)}')
    for p in d.get('ports') or []:
        p = (p or '').strip()
        if not p:
            continue
        if not _PORT_RE.match(p):
            raise ValueError(f'端口映射非法: {p}')
        parts.append(f'-p {_q(p)}')
    for v in d.get('volumes') or []:
        v = (v or '').strip()
        if not v:
            continue
        if not _VOL_RE.match(v):
            raise ValueError(f'卷挂载非法: {v}')
        parts.append(f'-v {_q(v)}')
    for e in d.get('envs') or []:
        e = (e or '').strip()
        if not e:
            continue
        if not _ENV_RE.match(e):
            raise ValueError(f'环境变量非法: {e.split("=")[0]}')
        parts.append(f'-e {_q(e)}')
    parts.append(_q(image))
    return _ok(sid, ' '.join(parts), 120).strip()


def batch(sid, ids, action):
    if action not in ('start', 'stop', 'restart', 'rm'):
        raise ValueError('无效操作')
    results = []
    for cid in ids or []:
        try:
            _check_id(cid)
            cmd = f'docker rm -f {_q(cid)}' if action == 'rm' else f'docker {action} {_q(cid)}'
            _ok(sid, cmd, 60)
            results.append({'id': cid, 'ok': True})
        except Exception as e:
            results.append({'id': cid, 'ok': False, 'msg': str(e)[:200]})
    return results


def prune_containers(sid):
    return _ok(sid, 'docker container prune -f', 120)


# ---------------- P2 镜像 ----------------

def hub_search(q, page=1):
    url = ('https://hub.docker.com/v2/search/repositories/?query='
           + urllib.parse.quote(q or '') + f'&page_size=25&page={int(page)}')
    req = urllib.request.Request(url, headers={'User-Agent': 'WebSSH'})
    with urllib.request.urlopen(req, timeout=10) as r:
        data = json.loads(r.read().decode('utf-8', 'replace'))
    return [{'name': x.get('repo_name', ''), 'stars': x.get('star_count', 0),
             'official': bool(x.get('is_official')),
             'desc': (x.get('short_description') or '')[:120]}
            for x in data.get('results', [])]


def pull(sid, image):
    image = (image or '').strip()
    if not _IMAGE_RE.match(image):
        raise ValueError('镜像名非法')
    out, err, rc = _run(sid, f'docker pull {_q(image)}', 900)
    if rc != 0:
        raise IOError((err or out).strip()[-300:] or f'exit {rc}')
    return (out or err).strip()[-300:]


def images(sid):
    rows = _parse_rows(_ok(sid, "docker images --format '{{json .}}'", 30))
    cs = containers(sid)
    for r in rows:
        ref = f"{r.get('Repository', '')}:{r.get('Tag', '')}"
        r['UsedBy'] = [c.get('Names', '') for c in cs
                       if c.get('Image', '') in (ref, r.get('Repository', ''), r.get('ID', ''))]
    return rows


def image_rm(sid, ids):
    for i in ids or []:
        if not (_ID_RE.match(i or '') or _IMAGE_RE.match(i or '')):
            raise ValueError(f'镜像 ID/名称非法: {i}')
    if not ids:
        raise ValueError('未选择镜像')
    _ok(sid, 'docker rmi ' + ' '.join(_q(i) for i in ids), 120)


def image_prune(sid):
    return _ok(sid, 'docker image prune -f', 120)


def image_save(sid, image):
    if not _IMAGE_RE.match(image or ''):
        raise ValueError('镜像名非法')
    path = f'/tmp/webssh_img_{int(time.time())}.tar'
    _ok(sid, f'docker save -o {_q(path)} {_q(image)}', 600)
    return {'path': path}


# ---------------- P3 编排 ----------------

def compose_list(sid):
    cp = _require_compose(sid)
    rows = _parse_rows(_ok(sid, f'{cp} ls --format json', 30))
    return [{'name': r.get('Name', ''), 'status': r.get('Status', ''),
             'config': r.get('ConfigFiles', '')} for r in rows]


def _compose_info(sid, project):
    if not _CP_NAME_RE.match(project or ''):
        raise ValueError('编排项目名非法')
    for r in compose_list(sid):
        if r['name'] == project:
            return r
    raise IOError(f'编排项目不存在: {project}')


def compose_containers(sid, project):
    _compose_info(sid, project)
    return _parse_rows(_ok(
        sid, f"docker ps -a --filter label=com.docker.compose.project={_q(project)} "
             "--format '{{json .}}'", 30))


def compose_file_read(sid, project):
    info = _compose_info(sid, project)
    path = (info['config'] or '').split(',')[0].strip()
    if not path:
        raise IOError('未找到配置文件路径')
    return {'path': path, 'content': _ok(sid, f'cat {_q(path)}', 30)}


def _write_remote(sid, path, content):
    sftp = ssh_manager._sftp(sid)
    try:
        with sftp.open(path, 'w') as f:
            f.write(content)
    finally:
        sftp.close()


def compose_file_write(sid, project, content):
    info = _compose_info(sid, project)
    path = (info['config'] or '').split(',')[0].strip()
    if not path:
        raise IOError('未找到配置文件路径')
    _run(sid, f'cp {_q(path)} {_q(path + ".bak")}', 30)
    _write_remote(sid, path, content)
    return {'path': path}


def compose_action(sid, project, action):
    info = _compose_info(sid, project)
    cp = _require_compose(sid)
    path = (info['config'] or '').split(',')[0].strip()
    base = f'{cp} -f {_q(path)} -p {_q(project)}'
    cmds = {'stop': base + ' down',
            'restart': base + ' restart',
            'update': base + ' pull && ' + base + ' up -d',
            'rebuild': base + ' up -d --force-recreate',
            'delete': base + ' down'}
    if action not in cmds:
        raise ValueError('无效操作')
    out, err, rc = _run(sid, cmds[action], 900)
    if rc != 0:
        raise IOError((err or out).strip()[-300:] or f'exit {rc}')
    return (out + err).strip()[-500:]


def compose_create(sid, name, directory, content):
    if not _CP_NAME_RE.match(name or ''):
        raise ValueError('项目名仅允许小写字母/数字/_/-')
    directory = (directory or '').strip()
    if not _DIR_RE.match(directory) or '..' in directory:
        raise ValueError('目录必须为绝对路径且不含 ..')
    if not (content or '').strip():
        raise ValueError('compose 内容不能为空')
    _ok(sid, f'mkdir -p {_q(directory)}', 30)
    path = directory.rstrip('/') + '/docker-compose.yml'
    _write_remote(sid, path, content)
    cp = _require_compose(sid)
    out, err, rc = _run(sid, f'{cp} -f {_q(path)} -p {_q(name)} up -d', 900)
    if rc != 0:
        raise IOError((err or out).strip()[-300:] or f'exit {rc}')
    return {'path': path, 'log': (out + err).strip()[-500:]}


def compose_logs(sid, project):
    info = _compose_info(sid, project)
    cp = _require_compose(sid)
    path = (info['config'] or '').split(',')[0].strip()
    out, err, _ = _run(sid, f'{cp} -f {_q(path)} -p {_q(project)} logs --tail 200 --no-color', 60)
    return (out + err).strip() or '(无日志)'


# ---------------- P4 网络 / 存储卷 / 仓库 ----------------

def networks(sid):
    rows = _parse_rows(_ok(sid, "docker network ls --format '{{json .}}'", 30))
    names = [r.get('Name', '') for r in rows if r.get('Name')]
    details = {}
    if names:
        out = _ok(sid, 'docker network inspect ' + ' '.join(_q(n) for n in names), 30)
        for d in json.loads(out or '[]'):
            cfg = ((d.get('IPAM') or {}).get('Config') or [{}])[0]
            details[d.get('Name', '')] = {
                'subnet': cfg.get('Subnet', ''), 'gateway': cfg.get('Gateway', ''),
                'created': (d.get('Created', '') or '')[:19].replace('T', ' '),
                'labels': ','.join(f'{k}={v}' for k, v in (d.get('Labels') or {}).items())[:80]}
    for r in rows:
        r.update(details.get(r.get('Name', ''), {}))
    return rows


def network_create(sid, name, driver='bridge', subnet='', gateway=''):
    if not _NAME_RE.match(name or ''):
        raise ValueError('网络名非法')
    if driver not in ('bridge', 'macvlan', 'overlay', 'ipvlan'):
        raise ValueError('驱动非法')
    cmd = f'docker network create --driver {_q(driver)}'
    for flag, val in (('--subnet', subnet), ('--gateway', gateway)):
        val = (val or '').strip()
        if val:
            if not re.match(r'^[\d./:a-fA-F]+$', val):
                raise ValueError(f'{flag} 格式非法')
            cmd += f' {flag} {_q(val)}'
    return _ok(sid, cmd + f' {_q(name)}', 60).strip()


def network_rm(sid, name):
    if name in ('bridge', 'host', 'none'):
        raise ValueError('内置网络不允许删除')
    if not _NAME_RE.match(name or ''):
        raise ValueError('网络名非法')
    _ok(sid, f'docker network rm {_q(name)}', 60)


def network_prune(sid):
    return _ok(sid, 'docker network prune -f', 120)


def volumes(sid):
    rows = _parse_rows(_ok(sid, "docker volume ls --format '{{json .}}'", 30))
    names = [r.get('Name', '') for r in rows if r.get('Name')]
    details = {}
    if names:
        out = _ok(sid, 'docker volume inspect ' + ' '.join(_q(n) for n in names), 30)
        for d in json.loads(out or '[]'):
            details[d.get('Name', '')] = {
                'mountpoint': d.get('Mountpoint', ''),
                'created': (d.get('CreatedAt', '') or '')[:19].replace('T', ' '),
                'labels': ','.join(f'{k}={v}' for k, v in (d.get('Labels') or {}).items())[:80]}
    users = {}
    out, _, _ = _run(sid, "docker ps -a --format '{{.Names}}\t{{.Mounts}}'", 30)
    for line in out.splitlines():
        cname, _, mounts = line.partition('\t')
        for m in mounts.split(','):
            users.setdefault(m.strip(), []).append(cname)
    for r in rows:
        r.update(details.get(r.get('Name', ''), {}))
        r['UsedBy'] = users.get(r.get('Name', ''), [])
    return rows


def volume_create(sid, name):
    if not _NAME_RE.match(name or ''):
        raise ValueError('存储卷名非法')
    return _ok(sid, f'docker volume create {_q(name)}', 60).strip()


def volume_rm(sid, name):
    if not _NAME_RE.match(name or ''):
        raise ValueError('存储卷名非法')
    _ok(sid, f'docker volume rm {_q(name)}', 60)


def volume_prune(sid):
    return _ok(sid, 'docker volume prune -f', 120)


_HUB_KEYS = ('https://index.docker.io/v1/', 'index.docker.io', 'docker.io',
             'https://registry-1.docker.io/')


def registries(sid):
    out, _, rc = _run(sid, 'cat ~/.docker/config.json 2>/dev/null', 15)
    auths = {}
    if rc == 0 and out.strip():
        try:
            auths = (json.loads(out) or {}).get('auths') or {}
        except ValueError:
            pass
    # docker.io 为默认仓库始终展示；Docker Hub 的登录态合并到该条目
    items = [{'url': 'docker.io', 'default': True, 'logged_in': False}]
    for k in auths:
        if k in _HUB_KEYS:
            items[0]['logged_in'] = True
        else:
            items.append({'url': k, 'default': False, 'logged_in': True})
    return items


def registry_login(sid, url, user, password):
    url = (url or '').strip()
    if not re.match(r'^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$', url):
        raise ValueError('仓库地址非法')
    if not (user or '').strip() or not password:
        raise ValueError('用户与密码不能为空')
    client, _ = ssh_manager.pool.get_client(sid)
    cmd = f'docker login -u {_q(user.strip())} --password-stdin {_q(url)}'
    stdin, stdout, stderr = client.exec_command(cmd, timeout=60)
    stdin.write(password + '\n')
    stdin.channel.shutdown_write()
    err = stderr.read().decode('utf-8', 'replace').strip()
    rc = stdout.channel.recv_exit_status()
    if rc != 0:
        raise IOError(err[:300] or f'exit {rc}')


def registry_logout(sid, url):
    if not re.match(r'^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$', url or ''):
        raise ValueError('仓库地址非法')
    if url in _HUB_KEYS:
        url = 'https://index.docker.io/v1/'
    _ok(sid, f'docker logout {_q(url)}', 60)


# ---------------- P5 设置 ----------------

def settings(sid):
    active = _run(sid, 'systemctl is-active docker', 15)[0].strip()
    info = json.loads(_ok(sid, "docker info --format '{{json .}}'", 30) or '{}')
    ver_out, _, _ = _run(sid, "docker version --format '{{json .}}'", 20)
    ver = json.loads(ver_out) if ver_out.strip() else {}
    cp = compose_cmd(sid)
    cpver = _run(sid, f'{cp} version --short', 15)[0].strip() if cp else ''
    daemon, _, rc = _run(sid, 'cat /etc/docker/daemon.json 2>/dev/null', 15)
    return {'active': active, 'info': info, 'version': ver, 'compose': cpver,
            'compose_cmd': cp or '', 'daemon': daemon if rc == 0 else ''}


def daemon_write(sid, content):
    json.loads(content)  # 本地校验 JSON 合法性
    _run(sid, 'cp /etc/docker/daemon.json /etc/docker/daemon.json.bak 2>/dev/null', 15)
    _write_remote(sid, '/etc/docker/daemon.json', content)


def service_action(sid, action):
    if action not in ('start', 'stop', 'restart'):
        raise ValueError('无效操作')
    _ok(sid, f'systemctl {action} docker', 120)


# ---------------- 容器终端 ----------------

def exec_shell(sid, cid):
    _check_id(cid)
    client, _ = ssh_manager.pool.get_client(sid)
    cmd = (f'docker exec -it {_q(cid)} sh -c '
           "'if command -v bash >/dev/null 2>&1; then exec bash; else exec sh; fi'")
    chan = client.get_transport().open_session()
    chan.get_pty()
    chan.exec_command(cmd)
    return chan