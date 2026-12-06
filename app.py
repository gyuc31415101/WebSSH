"""WebSSH - 多服务器 SSH Web 管理平台"""
import io
import json
import logging
import os
import queue
import socket
import threading
import time
from datetime import timedelta

import pyotp
from flask import (Flask, render_template, request, redirect, url_for, session,
                   jsonify, Response, stream_with_context, send_file)
from flask_sock import Sock

import database
import docker_manager
import env_catalog
import site_manager
import ssh_manager
from ssh_manager import pool

app = Flask(__name__)
app.secret_key = os.environ.get('WEBSSH_SECRET', 'webssh-dev-secret-change-me')
app.config['MAX_CONTENT_LENGTH'] = 500 * 1024 * 1024  # 上传上限 500MB
app.config['TEMPLATES_AUTO_RELOAD'] = True  # 模板修改无需重启
sock = Sock(app)

# 请求日志落盘，便于排查上传等接口问题
_base = os.path.dirname(os.path.abspath(__file__))
_access = logging.FileHandler(os.path.join(_base, 'webssh_access.log'), encoding='utf-8')
_access.setFormatter(logging.Formatter('%(asctime)s %(message)s'))
_app_logger = logging.getLogger('werkzeug')
_app_logger.addHandler(_access)
_errors = logging.FileHandler(os.path.join(_base, 'webssh_error.log'), encoding='utf-8')
_errors.setFormatter(logging.Formatter('%(asctime)s %(levelname)s %(message)s'))
_err_logger = logging.getLogger('webssh')
_err_logger.addHandler(_errors)
_err_logger.setLevel(logging.INFO)

database.init_db()


def _int_setting(key, default, lo, hi):
    """读整型平台配置，非法/缺失回退默认值并限幅"""
    try:
        v = int(database.get_setting(key, str(default)))
    except ValueError:
        v = default
    return min(hi, max(lo, v))


# 登录会话有效期可在「配置管理 · 其他配置」中调整
app.config['PERMANENT_SESSION_LIFETIME'] = timedelta(hours=_int_setting('session_hours', 8, 1, 720))


def login_required(fn):
    from functools import wraps

    @wraps(fn)
    def wrapper(*args, **kwargs):
        if not session.get('username'):
            if request.is_json or request.path.startswith('/api/'):
                return jsonify({'ok': False, 'msg': '未登录'}), 401
            return redirect(url_for('login'))
        return fn(*args, **kwargs)
    return wrapper


def _audit(action, target='', detail=''):
    database.audit(session.get('username') or session.get('pending_2fa') or '-',
                   request.remote_addr or '-', action, target, detail)


def _strip_creds(s):
    s['need_cred'] = not (s.get('password') or s.get('private_key'))
    for k in ('password', 'private_key', 'key_passphrase'):
        s.pop(k, None)
    return s


def _friendly_ssh_err(msg):
    """把 paramiko 原始报错翻译成可操作的中文提示"""
    m = str(msg)
    if 'protocol banner' in m:
        return ('TCP 已连通但对方立即断开、未返回 SSH banner：与账号密码无关。'
                '常见原因：目标机 sshd 未运行/未监听该端口、本机出口 IP 被 hosts.deny / fail2ban / '
                'OpenSSH 惩罚机制拦截、或云防火墙/安全组拦截。可先从云控制台 VNC 登录检查 sshd')
    if 'Authentication failed' in m:
        return '认证失败：请核对用户名、密码或私钥'
    if 'timed out' in m or 'Timeout' in m:
        return '连接超时：请检查安全组/防火墙是否放行该端口'
    if 'refused' in m:
        return '连接被拒绝：目标端口无服务监听'
    if 'No route to host' in m or 'Network is unreachable' in m:
        return '网络不可达：请检查地址与路由'
    return m


# ---------------- 页面 ----------------

@app.route('/')
def index():
    if not session.get('username'):
        return redirect(url_for('login'))
    servers = database.list_servers()
    for s in servers:
        _strip_creds(s)
    return render_template('servers.html', servers=servers, username=session['username'])


@app.route('/server/<int:sid>')
@login_required
def server_page(sid):
    server = database.get_server(sid)
    if server is None:
        return redirect(url_for('index'))
    for k in ('password', 'private_key', 'key_passphrase'):
        server.pop(k, None)
    return render_template('terminal.html', server=server, username=session['username'])


@app.route('/server/<int:sid>/docker-term/<cid>')
@login_required
def docker_term_page(sid, cid):
    """容器终端独立弹窗页（不与服务器 SSH 终端混排）"""
    server = database.get_server(sid)
    if server is None:
        return redirect(url_for('index'))
    name = request.args.get('name') or cid
    return render_template('docker_term.html', server=server, cid=cid, name=name)


@app.route('/audit')
@login_required
def audit_page():
    page = request.args.get('page', 1, type=int)
    cur_user = request.args.get('user', '')
    cur_action = request.args.get('action', '')
    data = database.list_audit(cur_user or None, cur_action or None, page)
    return render_template('audit.html', username=session['username'], page=page,
                           cur_user=cur_user, cur_action=cur_action, **data)


@app.route('/api/audit/clear', methods=['POST'])
@login_required
def api_audit_clear():
    n = database.clear_audit()
    # 清空动作本身留痕，便于追溯
    _audit('清空审计日志', detail=f'清空 {n} 条记录')
    return jsonify({'ok': True, 'msg': f'已清空 {n} 条审计日志'})


@app.route('/backup')
@login_required
def backup_page():
    backups = database.list_backups()
    for b in backups:
        b['size_text'] = _fmt_size(b['size'])
    return render_template('backup.html', username=session['username'],
                           backups=backups,
                           db_size_text=_fmt_size(os.path.getsize(database.DB_PATH)))


def _fmt_size(n):
    if n >= 1024 * 1024:
        return f'{n / 1024 / 1024:.1f} MB'
    return f'{max(1, round(n / 1024))} KB'


# ---------------- 配置管理（软件版本 / 其他配置） ----------------

@app.route('/versions')
@login_required
def versions_page():
    return render_template('versions.html', username=session['username'])


def _ver(fn):
    """软件版本 API 统一异常转 JSON"""
    from functools import wraps

    @wraps(fn)
    def wrapper(*args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except (ValueError, IOError) as e:
            return jsonify({'ok': False, 'msg': str(e)})
    return wrapper


@app.route('/api/versions')
@login_required
@_ver
def api_versions_list():
    """各环境版本目录（仅读库，不访问外网；未入库环境由页面引导手动获取）"""
    envs = []
    for env, label in env_catalog.LABELS.items():
        cat = database.get_env_catalog(env)
        envs.append({'env': env, 'label': label, 'initialized': cat is not None,
                     'stable': (cat or {}).get('stable', []),
                     'dev': (cat or {}).get('dev', []),
                     'eol': (cat or {}).get('eol', []),
                     'updated_at': (cat or {}).get('updated_at', '')})
    return jsonify({'ok': True, 'envs': envs})


@app.route('/api/versions/refresh', methods=['POST'])
@login_required
@_ver
def api_versions_refresh():
    """从官方源刷新默认版本目录；env 为空时刷新全部环境"""
    env = (request.get_json(silent=True) or {}).get('env', '')
    _audit('刷新软件版本', detail=env or '全部')
    if env:
        env_catalog.refresh(env)
        return jsonify({'ok': True, 'msg': f'{env_catalog.LABELS[env]} 版本目录已更新'})
    failed = []
    for e in env_catalog.LABELS:
        try:
            env_catalog.refresh(e)
        except (ValueError, IOError) as ex:
            failed.append(f'{env_catalog.LABELS[e]}: {ex}')
    if failed:
        return jsonify({'ok': False, 'msg': '部分环境刷新失败：' + '；'.join(failed)[:400]})
    return jsonify({'ok': True, 'msg': '全部版本目录已更新'})


@app.route('/api/versions/add', methods=['POST'])
@login_required
@_ver
def api_versions_add():
    d = request.get_json(silent=True) or {}
    env, channel, version = d.get('env', ''), d.get('channel', ''), (d.get('version') or '').strip()
    _audit('添加软件版本', detail=f'{env} {channel} {version}')
    env_catalog.add_version(env, channel, version)
    return jsonify({'ok': True, 'msg': f'已添加 {env_catalog.LABELS[env]} {version}'})


@app.route('/api/versions/remove', methods=['POST'])
@login_required
@_ver
def api_versions_remove():
    d = request.get_json(silent=True) or {}
    env, channel, version = d.get('env', ''), d.get('channel', ''), d.get('version', '')
    _audit('移除软件版本', detail=f'{env} {channel} {version}')
    env_catalog.remove_version(env, channel, version)
    return jsonify({'ok': True, 'msg': f'已移除 {env_catalog.LABELS[env]} {version}'})


# 其他配置项：键 -> (默认值, 最小值, 最大值)
SETTINGS_DEF = {
    'audit_keep': (5000, 100, 100000),   # 审计日志保留条数
    'stats_days': (7, 1, 365),           # 监控历史保留天数
    'session_hours': (8, 1, 720),        # 登录会话有效期（小时）
}


@app.route('/api/settings')
@login_required
@_ver
def api_settings_get():
    return jsonify({'ok': True, 'settings': {
        k: _int_setting(k, *v) for k, v in SETTINGS_DEF.items()}})


@app.route('/api/settings', methods=['POST'])
@login_required
@_ver
def api_settings_save():
    d = request.get_json(silent=True) or {}
    changed = {}
    for k, (default, lo, hi) in SETTINGS_DEF.items():
        if k not in d:
            continue
        try:
            v = int(d[k])
        except (TypeError, ValueError):
            raise ValueError(f'配置项 {k} 需为整数')
        if not lo <= v <= hi:
            raise ValueError(f'配置项 {k} 需在 {lo}~{hi} 之间')
        database.set_setting(k, v)
        changed[k] = v
    if not changed:
        raise ValueError('未提交任何配置项')
    # 会话有效期即时生效（已登录会话在下次请求时按新值顺延）
    app.config['PERMANENT_SESSION_LIFETIME'] = timedelta(hours=_int_setting('session_hours', 8, 1, 720))
    _audit('修改平台配置', detail=json.dumps(changed, ensure_ascii=False))
    return jsonify({'ok': True, 'msg': '配置已保存'})


# ---------------- 登录 / 账户 ----------------

_login_fails = {}  # (username, ip) -> [失败次数, 锁定截止 ts]
LOGIN_MAX_FAILS = 5
LOGIN_LOCK_SECS = 900


@app.route('/login', methods=['GET', 'POST'])
def login():
    error = None
    if request.method == 'POST':
        username = request.form.get('username', '').strip()
        password = request.form.get('password', '')
        ip = request.remote_addr or '-'
        key = (username, ip)
        rec = _login_fails.get(key)
        now = time.time()
        if rec and rec[1] > now:
            error = f'失败次数过多，账户已锁定，请 {int((rec[1] - now) / 60) + 1} 分钟后再试'
            return render_template('login.html', error=error)
        if database.verify_login(username, password):
            _login_fails.pop(key, None)
            user = database.get_user(username)
            if user and user.get('totp_secret'):
                session['pending_2fa'] = username
                return redirect(url_for('login_2fa'))
            session['username'] = username
            session.permanent = True
            _audit('登录', username)
            return redirect(url_for('index'))
        cnt = (rec[0] if rec else 0) + 1
        if cnt >= LOGIN_MAX_FAILS:
            _login_fails[key] = [0, now + LOGIN_LOCK_SECS]
            error = f'用户名或密码错误，已连续失败 {cnt} 次，锁定 15 分钟'
        else:
            _login_fails[key] = [cnt, 0]
            error = f'用户名或密码错误（剩余 {LOGIN_MAX_FAILS - cnt} 次尝试机会）'
        database.audit(username or '-', ip, '登录失败', username, f'第 {cnt} 次失败')
    return render_template('login.html', error=error)


@app.route('/login/2fa', methods=['GET', 'POST'])
def login_2fa():
    username = session.get('pending_2fa')
    if not username:
        return redirect(url_for('login'))
    error = None
    if request.method == 'POST':
        code = request.form.get('code', '').strip()
        user = database.get_user(username)
        if user and user.get('totp_secret') and \
                pyotp.TOTP(user['totp_secret']).verify(code, valid_window=1):
            session.pop('pending_2fa', None)
            session['username'] = username
            session.permanent = True
            _audit('登录', username, '两步验证通过')
            return redirect(url_for('index'))
        error = '验证码错误，请重试'
    return render_template('twofa.html', error=error, username=username)


@app.route('/logout')
def logout():
    session.clear()
    return redirect(url_for('login'))


@app.route('/api/password', methods=['POST'])
@login_required
def change_password():
    data = request.get_json(silent=True) or {}
    ok = database.change_password(session['username'],
                                  data.get('old', ''), data.get('new', ''))
    if ok:
        _audit('修改密码', session['username'])
    return jsonify({'ok': ok, 'msg': '修改成功' if ok else '原密码错误'})


# ---------------- 两步验证（TOTP） ----------------

@app.route('/api/2fa/status')
@login_required
def api_2fa_status():
    user = database.get_user(session['username'])
    return jsonify({'ok': True, 'enabled': bool(user and user.get('totp_secret'))})


@app.route('/api/2fa/setup', methods=['POST'])
@login_required
def api_2fa_setup():
    import qrcode
    import qrcode.image.svg
    secret = pyotp.random_base32()
    session['totp_pending'] = secret
    uri = pyotp.TOTP(secret).provisioning_uri(name=session['username'], issuer_name='WebSSH')
    img = qrcode.make(uri, image_factory=qrcode.image.svg.SvgPathImage)
    buf = io.BytesIO()
    img.save(buf)
    return jsonify({'ok': True, 'secret': secret, 'uri': uri,
                    'svg': buf.getvalue().decode('utf-8')})


@app.route('/api/2fa/enable', methods=['POST'])
@login_required
def api_2fa_enable():
    d = request.get_json(silent=True) or {}
    secret = session.get('totp_pending')
    if not secret:
        return jsonify({'ok': False, 'msg': '请先获取二维码'})
    if not pyotp.TOTP(secret).verify(d.get('code', '').strip(), valid_window=1):
        return jsonify({'ok': False, 'msg': '验证码错误'})
    database.set_totp_secret(session['username'], secret)
    session.pop('totp_pending', None)
    _audit('启用两步验证', session['username'])
    return jsonify({'ok': True, 'msg': '两步验证已启用，下次登录需验证码'})


@app.route('/api/2fa/disable', methods=['POST'])
@login_required
def api_2fa_disable():
    d = request.get_json(silent=True) or {}
    username = session['username']
    user = database.get_user(username)
    if not database.verify_login(username, d.get('password', '')):
        return jsonify({'ok': False, 'msg': '密码错误'})
    if not user.get('totp_secret') or \
            not pyotp.TOTP(user['totp_secret']).verify(d.get('code', '').strip(), valid_window=1):
        return jsonify({'ok': False, 'msg': '验证码错误'})
    database.set_totp_secret(username, '')
    _audit('关闭两步验证', username)
    return jsonify({'ok': True, 'msg': '两步验证已关闭'})


# ---------------- 数据库备份 / 恢复 ----------------

@app.route('/api/backup/create', methods=['POST'])
@login_required
def api_backup_create():
    try:
        name = database.create_backup()
    except Exception as e:
        _err_logger.exception('数据库备份失败')
        return jsonify({'ok': False, 'msg': f'备份失败：{e}'})
    _audit('数据库备份', name)
    return jsonify({'ok': True, 'msg': f'备份完成：{name}', 'name': name})


@app.route('/api/backup/restore', methods=['POST'])
@login_required
def api_backup_restore():
    d = request.get_json(silent=True) or {}
    name = d.get('name', '')
    try:
        ok, info = database.restore_backup(name)
    except Exception as e:
        _err_logger.exception('数据库恢复失败')
        ok, info = False, f'恢复失败：{e}'
    if ok:
        _audit('数据库恢复', name, f'恢复前自动备份：{info}')
        return jsonify({'ok': True, 'msg': '恢复完成，建议重新登录', 'pre': info})
    return jsonify({'ok': False, 'msg': info})


@app.route('/api/backup/delete', methods=['POST'])
@login_required
def api_backup_delete():
    d = request.get_json(silent=True) or {}
    name = d.get('name', '')
    ok = database.delete_backup(name)
    if ok:
        _audit('删除备份', name)
    return jsonify({'ok': ok, 'msg': '已删除' if ok else '备份文件不存在'})


@app.route('/api/backup/download/<name>')
@login_required
def api_backup_download(name):
    path = database.backup_path(name)
    if path is None:
        return redirect(url_for('backup_page'))
    _audit('下载备份', name)
    return send_file(path, as_attachment=True, download_name=name)


# ---------------- 服务器 CRUD ----------------

@app.route('/api/servers', methods=['POST'])
@login_required
def api_add_server():
    d = request.get_json(silent=True) or {}
    auth_type = d.get('auth_type', 'password')
    required = ['name', 'host', 'port', 'username']
    required.append('private_key' if auth_type == 'key' else 'password')
    missing = [k for k in required if not str(d.get(k, '')).strip()]
    if missing:
        return jsonify({'ok': False, 'msg': '缺少必填字段: ' + ','.join(missing)}), 400
    sid = database.add_server(d['name'], d['host'], d['port'], d['username'],
                              d.get('password', ''), d.get('remark', ''),
                              auth_type=auth_type, private_key=d.get('private_key', ''),
                              key_passphrase=d.get('key_passphrase', ''),
                              group_name=d.get('group_name', ''))
    _audit('添加服务器', d['name'], f"{d['host']}:{d['port']} auth={auth_type}")
    threading.Thread(target=_collect_stats, args=(sid,), daemon=True).start()
    return jsonify({'ok': True, 'id': sid})


@app.route('/api/servers/test', methods=['POST'])
@login_required
def api_test_params():
    """用表单当前参数测试连通性（无需先保存）；编辑时凭据留空则复用已存值"""
    d = request.get_json(silent=True) or {}
    base = database.get_server(d.get('id')) if d.get('id') else None
    auth_type = d.get('auth_type') or (base or {}).get('auth_type', 'password')
    server = {
        'host': (d.get('host') or (base or {}).get('host', '')).strip(),
        'port': d.get('port') or (base or {}).get('port', 22),
        'username': (d.get('username') or (base or {}).get('username', '')).strip(),
        'auth_type': auth_type,
        'password': d.get('password') or (base or {}).get('password', ''),
        'private_key': d.get('private_key') or (base or {}).get('private_key', ''),
        'key_passphrase': d.get('key_passphrase') or (base or {}).get('key_passphrase', ''),
    }
    if not server['host'] or not server['username']:
        return jsonify({'ok': False, 'msg': '请先填写主机地址和登录用户名'})
    try:
        server['port'] = int(server['port'])
    except (TypeError, ValueError):
        return jsonify({'ok': False, 'msg': '端口格式非法'})
    if auth_type == 'key' and not server['private_key']:
        return jsonify({'ok': False, 'msg': '请先粘贴私钥内容（编辑时留空可复用已存私钥）'})
    if auth_type != 'key' and not server['password']:
        return jsonify({'ok': False, 'msg': '请先填写登录密码（编辑时留空可复用已存密码）'})
    try:
        ok, msg, info = pool.probe(server)
        return jsonify({'ok': ok, 'msg': msg, 'info': info})
    except Exception as e:
        return jsonify({'ok': False, 'msg': _friendly_ssh_err(e)})


@app.route('/api/servers/<int:sid>', methods=['PUT'])
@login_required
def api_update_server(sid):
    d = request.get_json(silent=True) or {}
    if not database.get_server(sid):
        return jsonify({'ok': False, 'msg': '服务器不存在'}), 404
    database.update_server(sid, d.get('name'), d.get('host'), d.get('port', 22),
                           d.get('username'), d.get('password', ''), d.get('remark', ''),
                           auth_type=d.get('auth_type'), private_key=d.get('private_key'),
                           key_passphrase=d.get('key_passphrase'), group_name=d.get('group_name'))
    pool.drop(sid)  # 信息变更，丢弃旧连接
    _audit('编辑服务器', sid, d.get('name', ''))
    return jsonify({'ok': True})


@app.route('/api/servers/<int:sid>', methods=['DELETE'])
@login_required
def api_delete_server(sid):
    pool.drop(sid)
    database.delete_server(sid)
    _audit('删除服务器', sid)
    return jsonify({'ok': True})


@app.route('/api/servers/export')
@login_required
def api_export_servers():
    servers = database.list_servers()
    fields = ('name', 'host', 'port', 'username', 'remark', 'group_name', 'auth_type')
    data = [{k: s.get(k, '') for k in fields} for s in servers]
    _audit('导出配置', f'{len(data)} 台（不含凭据）')
    return Response(json.dumps(data, ensure_ascii=False, indent=2),
                    mimetype='application/json',
                    headers={'Content-Disposition': "attachment; filename*=UTF-8''webssh_servers.json"})


@app.route('/api/servers/import', methods=['POST'])
@login_required
def api_import_servers():
    f = request.files.get('file')
    if not f or not f.filename:
        return jsonify({'ok': False, 'msg': '未选择文件'}), 400
    try:
        data = json.loads(f.read().decode('utf-8'))
    except (ValueError, UnicodeDecodeError):
        return jsonify({'ok': False, 'msg': 'JSON 解析失败'}), 400
    if not isinstance(data, list):
        return jsonify({'ok': False, 'msg': '格式错误：需为服务器数组'}), 400
    n = 0
    for it in data:
        if not isinstance(it, dict) or not it.get('name') or not it.get('host'):
            continue
        database.add_server(str(it['name']), str(it['host']), it.get('port', 22),
                            it.get('username', 'root'), '', it.get('remark', ''),
                            auth_type=it.get('auth_type', 'password'),
                            group_name=it.get('group_name', ''))
        n += 1
    _audit('导入配置', f'{n} 台（待补凭据）')
    return jsonify({'ok': True, 'count': n, 'msg': f'已导入 {n} 台，请编辑补全密码/私钥'})


@app.route('/api/servers/<int:sid>/test', methods=['POST'])
@login_required
def api_test_server(sid):
    ok, msg = pool.test(sid)
    if ok:
        _mark_seen(sid)
        # 后台补采一次，尽快回写主机名与系统信息
        threading.Thread(target=_collect_stats, args=(sid,), daemon=True).start()
    return jsonify({'ok': ok, 'msg': msg if ok else _friendly_ssh_err(msg)})


# ---------------- WebSocket 终端 ----------------

@sock.route('/ws/terminal/<int:sid>')
def ws_terminal(ws, sid):
    if not session.get('username'):
        ws.send('\r\n\x1b[31m未登录\x1b[0m\r\n')
        ws.close()
        return
    try:
        chan, server = ssh_manager.open_shell(sid)
    except Exception as e:
        ws.send(f'\r\n\x1b[31m连接失败: {_friendly_ssh_err(e)}\x1b[0m\r\n')
        ws.close()
        return
    ws.send(f'\x1b[32m已连接 {server["username"]}@{server["host"]}:{server["port"]}\x1b[0m\r\n')
    _mark_seen(sid)
    _ws_pipe(ws, chan)


def _ws_pipe(ws, chan):
    """WebSocket 与 paramiko channel 双向桥接（终端/容器 exec 共用）"""
    stop = threading.Event()
    out_q = queue.Queue()

    def reader():
        while not stop.is_set():
            try:
                if chan.recv_ready():
                    data = chan.recv(8192)
                    if not data:
                        break
                    out_q.put(data)
                elif chan.exit_status_ready():
                    while chan.recv_ready():
                        out_q.put(chan.recv(8192))
                    break
                else:
                    stop.wait(0.02)
            except Exception:
                break
        out_q.put(None)

    t = threading.Thread(target=reader, daemon=True)
    t.start()
    try:
        while True:
            # 推送输出
            while not out_q.empty():
                item = out_q.get_nowait()
                if item is None:
                    raise StopIteration
                ws.send(bytes(item).decode('utf-8', 'replace'))
            data = ws.receive(timeout=0.05)
            if data is None:
                if not t.is_alive():
                    break
                continue
            if isinstance(data, str):
                try:
                    import json
                    msg = json.loads(data)
                except ValueError:
                    msg = {'type': 'input', 'data': data}
                mtype = msg.get('type')
                if mtype == 'input':
                    chan.send(msg.get('data', ''))
                elif mtype == 'resize':
                    try:
                        chan.resize_pty(
                            width=int(msg.get('cols', 100)),
                            height=int(msg.get('rows', 30)))
                    except Exception:
                        pass
                elif mtype == 'ping':
                    ws.send('{"type":"pong"}')
    except (StopIteration, TypeError):
        # 服务端通道结束或连接关闭
        pass
    finally:
        stop.set()
        try:
            chan.close()
        except Exception:
            pass
        try:
            ws.close()
        except Exception:
            pass


@sock.route('/ws/docker/<int:sid>/<cid>')
def ws_docker_exec(ws, sid, cid):
    if not session.get('username'):
        ws.send('\r\n\x1b[31m未登录\x1b[0m\r\n')
        ws.close()
        return
    try:
        chan = docker_manager.exec_shell(sid, cid)
    except Exception as e:
        ws.send(f'\r\n\x1b[31m连接失败: {_friendly_ssh_err(e)}\x1b[0m\r\n')
        ws.close()
        return
    ws.send(f'\x1b[32m已进入容器 {cid}\x1b[0m\r\n')
    _mark_seen(sid)
    _ws_pipe(ws, chan)


# ---------------- 文件管理 API ----------------

def _wrap(fn):
    """把文件 API 的异常统一转成 JSON 错误"""
    from functools import wraps

    @wraps(fn)
    def wrapper(*args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except FileNotFoundError:
            return jsonify({'ok': False, 'msg': '路径不存在或无权限'})
        except IOError as e:
            _err_logger.exception(f'file api {request.path} IOError')
            pool.drop(kwargs.get('sid'))
            return jsonify({'ok': False, 'msg': f'SSH/SFTP 错误: {e}'})
        except Exception as e:
            _err_logger.exception(f'file api {request.path} failed')
            return jsonify({'ok': False, 'msg': str(e)}), 500
    return wrapper


@app.route('/api/servers/<int:sid>/files')
@login_required
@_wrap
def api_files(sid):
    path = request.args.get('path', '/root')
    result = ssh_manager.list_dir(sid, path)
    return jsonify({'ok': True, **result})


@app.route('/api/servers/<int:sid>/file')
@login_required
@_wrap
def api_file_view(sid):
    path = request.args.get('path', '')
    if not path:
        return jsonify({'ok': False, 'msg': '缺少 path'}), 400
    if ssh_manager.is_binary(sid, path):
        return jsonify({'ok': True, 'binary': True, 'content': ''})
    content = ssh_manager.read_file(sid, path)
    return jsonify({'ok': True, 'content': content})


@app.route('/api/servers/<int:sid>/save', methods=['POST'])
@login_required
@_wrap
def api_save_file(sid):
    d = request.get_json(silent=True) or {}
    if not d.get('path'):
        return jsonify({'ok': False, 'msg': '缺少 path'}), 400
    try:
        binary = ssh_manager.is_binary(sid, d['path'])
    except OSError:
        binary = False  # 新文件尚不存在，允许创建
    if binary:
        return jsonify({'ok': False, 'msg': '二进制文件不支持在线编辑'}), 400
    written = ssh_manager.write_file(sid, d['path'], d.get('content', ''))
    _audit('保存文件', sid, d['path'])
    return jsonify({'ok': True, 'size': written, 'msg': f'已保存（{written} 字节）'})


@app.route('/api/servers/<int:sid>/copy', methods=['POST'])
@login_required
@_wrap
def api_copy(sid):
    d = request.get_json(silent=True) or {}
    if not d.get('from') or not d.get('to'):
        return jsonify({'ok': False, 'msg': '缺少 from/to'}), 400
    if d['from'] == d['to']:
        return jsonify({'ok': False, 'msg': '源与目标相同'}), 400
    ssh_manager.copy_path(sid, d['from'], d['to'], bool(d.get('is_dir')))
    _audit('复制文件', sid, f"{d['from']} -> {d['to']}")
    return jsonify({'ok': True, 'msg': f"已复制到 {d['to']}"})


@app.route('/api/servers/<int:sid>/download')
@login_required
@_wrap
def api_download(sid):
    path = request.args.get('path', '')
    if not path:
        return jsonify({'ok': False, 'msg': '缺少 path'}), 400
    sftp, f, st = ssh_manager.open_download(sid, path)

    def gen():
        try:
            while True:
                chunk = f.read(128 * 1024)
                if not chunk:
                    break
                yield chunk
        finally:
            f.close()
            sftp.close()

    from urllib.parse import quote
    filename = os.path.basename(path) or 'download'
    return Response(stream_with_context(gen()), mimetype='application/octet-stream',
                    headers={'Content-Disposition': f"attachment; filename*=UTF-8''{quote(filename)}",
                            'Content-Length': str(st.st_size)})


@app.route('/api/servers/<int:sid>/upload', methods=['POST'])
@login_required
@_wrap
def api_upload(sid):
    remote_dir = request.form.get('path', '/')
    f = request.files.get('file')
    if not f or not f.filename:
        return jsonify({'ok': False, 'msg': '未选择文件'}), 400
    remote_path, written = ssh_manager.upload_file(sid, f.stream, remote_dir, f.filename)
    _err_logger.info(f'upload ok sid={sid} path={remote_path} size={written}')
    _audit('上传文件', sid, f'{remote_path} ({written}B)')
    return jsonify({'ok': True, 'path': remote_path, 'size': written,
                    'msg': f'已上传到 {remote_path}（{written} 字节）'})


@app.route('/api/servers/<int:sid>/mkdir', methods=['POST'])
@login_required
@_wrap
def api_mkdir(sid):
    d = request.get_json(silent=True) or {}
    ssh_manager.mkdir(sid, d.get('path'))
    _audit('新建目录', sid, d.get('path', ''))
    return jsonify({'ok': True})


@app.route('/api/servers/<int:sid>/delete', methods=['POST'])
@login_required
@_wrap
def api_delete_path(sid):
    d = request.get_json(silent=True) or {}
    ssh_manager.remove(sid, d.get('path'), bool(d.get('is_dir')))
    _audit('删除文件', sid, d.get('path', ''))
    return jsonify({'ok': True})


@app.route('/api/servers/<int:sid>/rename', methods=['POST'])
@login_required
@_wrap
def api_rename(sid):
    d = request.get_json(silent=True) or {}
    ssh_manager.rename(sid, d.get('from'), d.get('to'))
    _audit('重命名/移动', sid, f"{d.get('from')} -> {d.get('to')}")
    return jsonify({'ok': True})


# ---------------- 文件增强：压缩 / 解压 / 权限 / 搜索 / 预览 ----------------

@app.route('/api/servers/<int:sid>/compress', methods=['POST'])
@login_required
@_wrap
def api_compress(sid):
    d = request.get_json(silent=True) or {}
    paths, name = d.get('paths') or [], (d.get('name') or '').strip()
    fmt = d.get('fmt', 'tar')
    if not paths or not name:
        return jsonify({'ok': False, 'msg': '缺少 paths/name'}), 400
    if '/' in name or '\\' in name:
        return jsonify({'ok': False, 'msg': '包名不能含路径分隔符'}), 400
    base = paths[0].rstrip('/').rsplit('/', 1)[0] or '/'
    dest = base.rstrip('/') + '/' + name + ('.zip' if fmt == 'zip' else '.tar.gz')
    dest = ssh_manager.compress(sid, paths, dest, fmt)
    _audit('压缩文件', sid, f'{len(paths)} 项 -> {dest}')
    return jsonify({'ok': True, 'dest': dest, 'msg': f'已打包到 {dest}'})


@app.route('/api/servers/<int:sid>/extract', methods=['POST'])
@login_required
@_wrap
def api_extract(sid):
    d = request.get_json(silent=True) or {}
    if not d.get('path'):
        return jsonify({'ok': False, 'msg': '缺少 path'}), 400
    dest = ssh_manager.extract(sid, d['path'])
    _audit('解压文件', sid, f"{d['path']} -> {dest}")
    return jsonify({'ok': True, 'dest': dest, 'msg': f'已解压到 {dest}'})


@app.route('/api/servers/<int:sid>/chmod', methods=['POST'])
@login_required
@_wrap
def api_chmod(sid):
    d = request.get_json(silent=True) or {}
    if not d.get('path'):
        return jsonify({'ok': False, 'msg': '缺少 path'}), 400
    ssh_manager.chmod_path(sid, d['path'], d.get('mode', ''))
    _audit('修改权限', sid, f"{d['path']} -> {d.get('mode')}")
    return jsonify({'ok': True, 'msg': '权限已修改'})


@app.route('/api/servers/<int:sid>/chown', methods=['POST'])
@login_required
@_wrap
def api_chown(sid):
    d = request.get_json(silent=True) or {}
    if not d.get('path') or not d.get('user'):
        return jsonify({'ok': False, 'msg': '缺少 path/user'}), 400
    ssh_manager.chown_path(sid, d['path'], d['user'], d.get('group', ''))
    _audit('修改属主', sid, f"{d['path']} -> {d['user']}:{d.get('group', '')}")
    return jsonify({'ok': True, 'msg': '属主已修改'})


@app.route('/api/servers/<int:sid>/search')
@login_required
@_wrap
def api_search_files(sid):
    path = request.args.get('path', '/')
    q = request.args.get('q', '')
    return jsonify({'ok': True, 'results': ssh_manager.search_files(sid, path, q)})


@app.route('/api/servers/<int:sid>/preview')
@login_required
@_wrap
def api_preview(sid):
    path = request.args.get('path', '')
    if not path:
        return jsonify({'ok': False, 'msg': '缺少 path'}), 400
    data, mime = ssh_manager.read_image(sid, path)
    return Response(data, mimetype=mime,
                    headers={'Cache-Control': 'private, max-age=60'})


# ---------------- 运行状态 API ----------------

@app.route('/api/servers/<int:sid>/stats')
@login_required
def api_stats(sid):
    try:
        stats = ssh_manager.get_stats(sid)
        return jsonify({'ok': True, 'stats': stats})
    except Exception as e:
        pool.drop(sid)
        msg = ('服务器域名无法解析，请检查域名 DNS 或改用 IP 地址'
               if isinstance(e, socket.gaierror) else str(e))
        return jsonify({'ok': False, 'msg': msg})


@app.route('/api/servers/<int:sid>/network')
@login_required
def api_network(sid):
    try:
        return jsonify({'ok': True, 'net': ssh_manager.get_network(sid)})
    except Exception as e:
        pool.drop(sid)
        return jsonify({'ok': False, 'msg': str(e)})


@app.route('/api/servers/<int:sid>/firewall')
@login_required
def api_firewall(sid):
    try:
        return jsonify({'ok': True, 'fw': ssh_manager.get_firewall(sid)})
    except Exception as e:
        pool.drop(sid)
        return jsonify({'ok': False, 'msg': str(e)})


@app.route('/api/servers/<int:sid>/firewall/install', methods=['POST'])
@login_required
def api_firewall_install(sid):
    _audit('安装防火墙', sid, '自动安装并启用')
    try:
        return jsonify({'ok': True, 'fw': ssh_manager.install_firewall(sid)})
    except Exception as e:
        pool.drop(sid)
        return jsonify({'ok': False, 'msg': str(e)})


# ---------------- 计划任务 ----------------

def _cron_payload(d):
    p = {
        'name': (d.get('name') or '').strip(),
        'type': d.get('type', 'shell'),
        'kind': d.get('kind', 'daily'),
        'every_n': int(d.get('every_n', 1) or 1),
        'hour': int(d.get('hour', 0) or 0),
        'minute': int(d.get('minute', 0) or 0),
        'weekday': int(d.get('weekday', 1) or 0),
        'monthday': int(d.get('monthday', 1) or 1),
        'enabled': 1 if d.get('enabled', True) else 0,
        'content': d.get('content', '') or '',
        'post_data': d.get('post_data', '') or '',
    }
    if not p['name']:
        raise ValueError('请填写任务名称')
    if p['type'] not in ('shell', 'get', 'post'):
        raise ValueError('无效的任务类型')
    if p['type'] == 'shell' and not p['content'].strip():
        raise ValueError('请填写脚本内容')
    if p['type'] in ('get', 'post'):
        if not p['content'].startswith(('http://', 'https://')):
            raise ValueError('URL 需以 http:// 或 https:// 开头')
    if p['kind'] not in ('min', 'hour', 'daily', 'weekly', 'monthly'):
        raise ValueError('无效的执行周期')
    return p


@app.route('/api/servers/<int:sid>/crons')
@login_required
def api_crons(sid):
    tasks = database.list_crons(sid)
    try:
        runs = ssh_manager.cron_last_runs(sid)
    except Exception:
        runs = {}
    for t in tasks:
        t['last_run'] = runs.get(str(t['id']))
        t['expr'] = ssh_manager.cron_expr(t)
    return jsonify({'ok': True, 'tasks': tasks})


@app.route('/api/servers/<int:sid>/crons', methods=['POST'])
@login_required
def api_crons_add(sid):
    d = request.get_json(silent=True) or {}
    try:
        p = _cron_payload(d)
    except ValueError as e:
        return jsonify({'ok': False, 'msg': str(e)}), 400
    tid = database.add_cron(sid, **p)
    _err_logger.info(f'cron add sid={sid} id={tid} user={session.get("username")} {p}')
    _audit('添加计划任务', sid, p['name'])
    try:
        ssh_manager.cron_sync(sid, {'id': tid, **p})
    except Exception as e:
        return jsonify({'ok': False, 'msg': f'已保存但同步到 crontab 失败: {e}'}), 500
    return jsonify({'ok': True, 'id': tid})


@app.route('/api/servers/<int:sid>/crons/<int:tid>', methods=['PUT'])
@login_required
def api_crons_update(sid, tid):
    task = database.get_cron(tid)
    if not task or task['server_id'] != sid:
        return jsonify({'ok': False, 'msg': '任务不存在'}), 404
    d = request.get_json(silent=True) or {}
    try:
        p = _cron_payload(d)
    except ValueError as e:
        return jsonify({'ok': False, 'msg': str(e)}), 400
    database.update_cron(tid, **p)
    _err_logger.info(f'cron update sid={sid} id={tid} user={session.get("username")} {p}')
    _audit('编辑计划任务', sid, p['name'])
    try:
        ssh_manager.cron_sync(sid, {'id': tid, **p})
    except Exception as e:
        return jsonify({'ok': False, 'msg': f'已保存但同步到 crontab 失败: {e}'}), 500
    return jsonify({'ok': True})


@app.route('/api/servers/<int:sid>/crons/<int:tid>/toggle', methods=['POST'])
@login_required
def api_crons_toggle(sid, tid):
    task = database.get_cron(tid)
    if not task or task['server_id'] != sid:
        return jsonify({'ok': False, 'msg': '任务不存在'}), 404
    d = request.get_json(silent=True) or {}
    enabled = 1 if d.get('enabled') else 0
    database.update_cron(tid, **{**task, 'enabled': enabled})
    _err_logger.info(f'cron toggle sid={sid} id={tid} enabled={enabled}')
    _audit('启停计划任务', sid, f"{task['name']} enabled={enabled}")
    try:
        ssh_manager.cron_sync(sid, {**task, 'enabled': enabled})
    except Exception as e:
        return jsonify({'ok': False, 'msg': str(e)}), 500
    return jsonify({'ok': True})


@app.route('/api/servers/<int:sid>/crons/<int:tid>/run', methods=['POST'])
@login_required
def api_crons_run(sid, tid):
    task = database.get_cron(tid)
    if not task or task['server_id'] != sid:
        return jsonify({'ok': False, 'msg': '任务不存在'}), 404
    _err_logger.info(f'cron run sid={sid} id={tid} user={session.get("username")}')
    _audit('立即执行任务', sid, task['name'])
    try:
        out = ssh_manager.cron_run_now(sid, tid)
        return jsonify({'ok': True, 'output': out})
    except Exception as e:
        return jsonify({'ok': False, 'msg': str(e)})


@app.route('/api/servers/<int:sid>/crons/<int:tid>/log')
@login_required
def api_crons_log(sid, tid):
    lines = request.args.get('lines', '200')
    try:
        return jsonify({'ok': True, 'content': ssh_manager.cron_tail(sid, tid, lines)})
    except Exception as e:
        return jsonify({'ok': False, 'msg': str(e)})


@app.route('/api/servers/<int:sid>/crons/<int:tid>', methods=['DELETE'])
@login_required
def api_crons_delete(sid, tid):
    task = database.get_cron(tid)
    if not task or task['server_id'] != sid:
        return jsonify({'ok': False, 'msg': '任务不存在'}), 404
    _err_logger.info(f'cron delete sid={sid} id={tid} user={session.get("username")}')
    _audit('删除计划任务', sid, task['name'])
    try:
        ssh_manager.cron_unsync(sid, tid)
    except Exception as e:
        return jsonify({'ok': False, 'msg': f'crontab 清理失败: {e}'}), 500
    database.delete_cron(tid)
    return jsonify({'ok': True})


@app.route('/api/servers/<int:sid>/bans')
@login_required
def api_bans(sid):
    return jsonify({'ok': True, 'bans': database.list_blocks(sid)})


@app.route('/api/servers/<int:sid>/bans/add', methods=['POST'])
@login_required
def api_bans_add(sid):
    import time as _time
    d = request.get_json(silent=True) or {}
    ip, dur = (d.get('ip') or '').strip(), d.get('duration', '24h')
    _err_logger.info(f'ban add sid={sid} user={session.get("username")} ip={ip} duration={dur}')
    _audit('屏蔽 IP', sid, f'{ip} ({dur})')
    try:
        ssh_manager.block_ip(sid, ip, dur)
    except Exception as e:
        return jsonify({'ok': False, 'msg': str(e)})
    secs = ssh_manager.BAN_DURATIONS[dur]
    database.add_block(sid, ip, dur, int(_time.time()) + secs if secs else None)
    return jsonify({'ok': True, 'bans': database.list_blocks(sid),
                    'msg': f'已屏蔽 {ip}（{"永久" if dur == "perm" else dur}）'})


@app.route('/api/servers/<int:sid>/bans/remove', methods=['POST'])
@login_required
def api_bans_remove(sid):
    d = request.get_json(silent=True) or {}
    ip = (d.get('ip') or '').strip()
    _err_logger.info(f'ban remove sid={sid} user={session.get("username")} ip={ip}')
    _audit('解除屏蔽', sid, ip)
    try:
        ssh_manager.unblock_ip(sid, ip)
    except Exception as e:
        return jsonify({'ok': False, 'msg': str(e)})
    database.remove_block(sid, ip)
    return jsonify({'ok': True, 'bans': database.list_blocks(sid), 'msg': f'已解除 {ip}'})


@app.route('/api/servers/<int:sid>/bans/batch', methods=['POST'])
@login_required
def api_bans_batch(sid):
    """批量屏蔽 / 解除 IP：逐个执行防火墙命令，单个失败不影响其余"""
    import time as _time
    d = request.get_json(silent=True) or {}
    action = d.get('action')
    ips = list(dict.fromkeys(str(x).strip() for x in (d.get('ips') or []) if str(x).strip()))
    dur = d.get('duration', 'perm')
    if action not in ('add', 'remove') or not ips:
        return jsonify({'ok': False, 'msg': '参数错误'})
    if action == 'add' and dur not in ssh_manager.BAN_DURATIONS:
        return jsonify({'ok': False, 'msg': '无效的屏蔽时长'})
    if action == 'add':  # 已在屏蔽列表中的 IP 直接跳过，避免重复插入规则
        existing = {b['ip'] for b in database.list_blocks(sid)}
        ips = [ip for ip in ips if ip not in existing]
        if not ips:
            return jsonify({'ok': True, 'results': [], 'bans': database.list_blocks(sid),
                            'msg': '所选 IP 均已在屏蔽列表中'})
    _err_logger.info(f'ban batch {action} sid={sid} user={session.get("username")} ips={ips} duration={dur}')
    _audit('批量屏蔽 IP' if action == 'add' else '批量解除屏蔽', sid, ', '.join(ips))
    results = []
    for ip in ips:
        try:
            if action == 'add':
                ssh_manager.block_ip(sid, ip, dur)
                secs = ssh_manager.BAN_DURATIONS[dur]
                database.add_block(sid, ip, dur, int(_time.time()) + secs if secs else None)
            else:
                ssh_manager.unblock_ip(sid, ip)
                database.remove_block(sid, ip)
            results.append({'ip': ip, 'ok': True})
        except Exception as e:
            results.append({'ip': ip, 'ok': False, 'msg': str(e)})
    ok_n = sum(1 for x in results if x['ok'])
    return jsonify({'ok': ok_n > 0, 'results': results, 'bans': database.list_blocks(sid),
                    'msg': f'成功 {ok_n}/{len(ips)}'})


def _ban_sweeper():
    """每分钟检查到期屏蔽，自动解除防火墙规则并清理记录"""
    import time as _time
    while True:
        _time.sleep(60)
        try:
            for row in database.expired_blocks():
                _err_logger.info(f'ban expired sid={row["server_id"]} ip={row["ip"]}')
                try:
                    ssh_manager.unblock_ip(row['server_id'], row['ip'])
                except Exception:
                    _err_logger.exception(f'unblock failed ip={row["ip"]}')
                database.remove_block(row['server_id'], row['ip'])
        except Exception:
            _err_logger.exception('ban sweeper error')


threading.Thread(target=_ban_sweeper, daemon=True).start()


@app.route('/api/servers/<int:sid>/sshlog')
@login_required
def api_sshlog(sid):
    lines = request.args.get('lines', '300')
    try:
        return jsonify({'ok': True, 'log': ssh_manager.get_ssh_log(sid, lines)})
    except Exception as e:
        pool.drop(sid)
        return jsonify({'ok': False, 'msg': str(e)})


@app.route('/api/servers/<int:sid>/process/kill', methods=['POST'])
@login_required
def api_kill_process(sid):
    d = request.get_json(silent=True) or {}
    pid = d.get('pid')
    _err_logger.info(f'kill process sid={sid} user={session.get("username")} pid={pid}')
    _audit('结束进程', sid, f'PID {pid}')
    try:
        ssh_manager.kill_process(sid, pid)
        return jsonify({'ok': True, 'msg': f'已向进程 {pid} 发送结束信号'})
    except Exception as e:
        return jsonify({'ok': False, 'msg': str(e)})


@app.route('/api/servers/<int:sid>/netconf')
@login_required
def api_netconf(sid):
    try:
        return jsonify({'ok': True, 'conf': ssh_manager.get_network_config(sid)})
    except Exception as e:
        pool.drop(sid)
        return jsonify({'ok': False, 'msg': str(e)})


@app.route('/api/servers/<int:sid>/netconf/apply', methods=['POST'])
@login_required
def api_netconf_apply(sid):
    d = request.get_json(silent=True) or {}
    _err_logger.info(f'netconf apply sid={sid} user={session.get("username")} body={d}')
    _audit('应用网络配置', sid, json.dumps(d, ensure_ascii=False)[:200])
    try:
        msg = ssh_manager.apply_network(
            sid, d.get('iface', ''), d.get('address', ''), int(d.get('prefix', 24) or 24),
            d.get('gateway', ''), d.get('dns', []) or [], d.get('hostname', ''))
        return jsonify({'ok': True, 'msg': msg})
    except Exception as e:
        return jsonify({'ok': False, 'msg': str(e)})


@app.route('/api/servers/<int:sid>/logs/list')
@login_required
def api_logs_list(sid):
    try:
        return jsonify({'ok': True, 'files': ssh_manager.list_logs(sid)})
    except Exception as e:
        pool.drop(sid)
        return jsonify({'ok': False, 'msg': str(e)})


@app.route('/api/servers/<int:sid>/logs')
@login_required
def api_logs(sid):
    path = request.args.get('path', '')
    lines = request.args.get('lines', '200')
    if not path:
        return jsonify({'ok': False, 'msg': '缺少 path'}), 400
    try:
        return jsonify({'ok': True, 'content': ssh_manager.tail_log(sid, path, lines)})
    except Exception as e:
        return jsonify({'ok': False, 'msg': str(e)})


@app.route('/api/servers/<int:sid>/firewall/action', methods=['POST'])
@login_required
def api_firewall_action(sid):
    d = request.get_json(silent=True) or {}
    _err_logger.info(f'firewall action sid={sid} user={session.get("username")} body={d}')
    _audit('防火墙操作', sid, json.dumps(d, ensure_ascii=False)[:200])
    try:
        fw = ssh_manager.firewall_action(sid, d.get('action'), d.get('port'),
                                         d.get('proto', 'tcp'), d.get('num'),
                                         d.get('rule_action'))
        return jsonify({'ok': True, 'fw': fw})
    except Exception as e:
        return jsonify({'ok': False, 'msg': str(e)})


def human_size(n):
    for unit in ('B', 'KB', 'MB', 'GB', 'TB'):
        if n < 1024:
            return f'{n:.1f}{unit}'
        n /= 1024
    return f'{n:.1f}PB'


app.jinja_env.filters['human_size'] = human_size


# ---------------- 快捷命令 ----------------

@app.route('/api/snippets')
@login_required
def api_snippets():
    return jsonify({'ok': True, 'snippets': database.list_snippets()})


@app.route('/api/snippets', methods=['POST'])
@login_required
def api_snippets_add():
    d = request.get_json(silent=True) or {}
    name, content = (d.get('name') or '').strip(), (d.get('content') or '').strip()
    if not name or not content:
        return jsonify({'ok': False, 'msg': '名称与命令内容必填'}), 400
    sid = database.add_snippet(name, content)
    _audit('添加快捷命令', name)
    return jsonify({'ok': True, 'id': sid})


@app.route('/api/snippets/<int:snid>', methods=['DELETE'])
@login_required
def api_snippets_delete(snid):
    database.delete_snippet(snid)
    _audit('删除快捷命令', snid)
    return jsonify({'ok': True})


# ---------------- 监控历史 / 告警 ----------------

@app.route('/api/servers/<int:sid>/history')
@login_required
def api_history(sid):
    ranges = {'1h': 3600, '24h': 86400, '7d': 7 * 86400}
    r = request.args.get('range', '24h')
    return jsonify({'ok': True, 'points': database.get_history(sid, ranges.get(r, 86400))})


@app.route('/api/servers/<int:sid>/alerts')
@login_required
def api_alerts(sid):
    return jsonify({'ok': True, 'rules': database.list_rules(sid),
                    'events': database.list_alert_events(sid)})


def _alert_payload(d):
    metric = d.get('metric', 'cpu')
    if metric not in ('cpu', 'mem', 'disk'):
        raise ValueError('无效的监控指标')
    threshold = float(d.get('threshold', 90))
    if not 1 <= threshold <= 100:
        raise ValueError('阈值需在 1~100 之间')
    webhook = (d.get('webhook') or '').strip()
    if not webhook.startswith(('http://', 'https://')):
        raise ValueError('Webhook 需以 http:// 或 https:// 开头')
    return {'metric': metric, 'threshold': threshold, 'webhook': webhook}


@app.route('/api/servers/<int:sid>/alerts', methods=['POST'])
@login_required
def api_alerts_add(sid):
    d = request.get_json(silent=True) or {}
    try:
        p = _alert_payload(d)
    except ValueError as e:
        return jsonify({'ok': False, 'msg': str(e)}), 400
    rid = database.add_rule(sid, **p)
    _audit('添加告警规则', sid, f"{p['metric']}>{p['threshold']}%")
    return jsonify({'ok': True, 'id': rid})


@app.route('/api/servers/<int:sid>/alerts/<int:rid>', methods=['PUT'])
@login_required
def api_alerts_update(sid, rid):
    d = request.get_json(silent=True) or {}
    if 'enabled' in d and len(d) == 1:
        database.update_rule(rid, enabled=1 if d['enabled'] else 0)
        _audit('启停告警规则', sid, rid)
        return jsonify({'ok': True})
    try:
        p = _alert_payload(d)
    except ValueError as e:
        return jsonify({'ok': False, 'msg': str(e)}), 400
    database.update_rule(rid, **p)
    _audit('编辑告警规则', sid, rid)
    return jsonify({'ok': True})


@app.route('/api/servers/<int:sid>/alerts/<int:rid>', methods=['DELETE'])
@login_required
def api_alerts_delete(sid, rid):
    database.delete_rule(rid)
    _audit('删除告警规则', sid, rid)
    return jsonify({'ok': True})


# ---------------- systemd 服务 ----------------

@app.route('/api/servers/<int:sid>/services')
@login_required
def api_services(sid):
    try:
        return jsonify({'ok': True, 'services': ssh_manager.list_services(sid)})
    except Exception as e:
        pool.drop(sid)
        return jsonify({'ok': False, 'msg': str(e)})


@app.route('/api/servers/<int:sid>/services/action', methods=['POST'])
@login_required
def api_service_action(sid):
    d = request.get_json(silent=True) or {}
    name, action = d.get('name', ''), d.get('action', '')
    _audit('服务操作', sid, f'{action} {name}')
    try:
        ssh_manager.service_action(sid, name, action)
        return jsonify({'ok': True, 'msg': f'已执行 {action} {name}'})
    except Exception as e:
        return jsonify({'ok': False, 'msg': str(e)})


@app.route('/api/servers/<int:sid>/services/unit')
@login_required
def api_service_unit(sid):
    try:
        return jsonify({'ok': True, **ssh_manager.get_service_unit(sid, request.args.get('name', ''))})
    except Exception as e:
        return jsonify({'ok': False, 'msg': str(e)})


@app.route('/api/servers/<int:sid>/services/unit', methods=['POST'])
@login_required
def api_service_unit_save(sid):
    d = request.get_json(silent=True) or {}
    name = d.get('name', '')
    _audit('服务编辑', sid, f'{"新增" if d.get("is_new") else "修改"}单元 {name}')
    try:
        r = ssh_manager.save_service_unit(sid, name, d.get('content', ''),
                                          bool(d.get('enable')), bool(d.get('restart')),
                                          bool(d.get('is_new')))
        return jsonify({'ok': True, 'msg': f'已保存 {r["name"]}', **r})
    except Exception as e:
        return jsonify({'ok': False, 'msg': str(e)})


# ---------------- Docker ----------------

@app.route('/api/servers/<int:sid>/docker')
@login_required
def api_docker(sid):
    try:
        if not ssh_manager.docker_available(sid):
            return jsonify({'ok': True, 'installed': False, 'running': False})
        # 卸载入口：仅发行版包 / WebSSH 安装形态可卸载，自定义安装前端隐藏按钮并提示
        form, _ = ssh_manager.docker_install_form(sid)
        meta = {'install_form': form, 'uninstallable': form != 'custom'}
        # 已安装但守护进程未运行时 docker ps 会报错：单独探测，保证前端仍可点“启动”
        probe, _ = ssh_manager.exec_command(sid, 'docker info >/dev/null 2>&1 && echo 1 || echo 0')
        if probe.strip() != '1':
            return jsonify({'ok': True, 'installed': True, 'running': False,
                            'containers': [], 'images': [], **meta})
        return jsonify({'ok': True, 'installed': True, 'running': True,
                        'containers': ssh_manager.docker_list(sid),
                        'images': ssh_manager.docker_images(sid), **meta})
    except Exception as e:
        pool.drop(sid)
        return jsonify({'ok': False, 'msg': str(e)})


@app.route('/api/servers/<int:sid>/docker/install', methods=['POST'])
@login_required
def api_docker_install(sid):
    _audit('安装 Docker', sid, '自动安装并启用')
    try:
        return jsonify({'ok': True, **ssh_manager.install_docker(sid)})
    except Exception as e:
        pool.drop(sid)
        return jsonify({'ok': False, 'msg': str(e)})


@app.route('/api/servers/<int:sid>/docker/uninstall', methods=['POST'])
@login_required
def api_docker_uninstall(sid):
    d = request.get_json(silent=True) or {}
    purge = bool(d.get('purge'))
    _audit('卸载 Docker', sid, '连数据与配置删除' if purge else '保留数据')
    try:
        return jsonify({'ok': True, 'msg': 'Docker 已卸载', **ssh_manager.uninstall_docker(sid, purge)})
    except Exception as e:
        pool.drop(sid)
        return jsonify({'ok': False, 'msg': str(e)})


@app.route('/api/servers/<int:sid>/docker/action', methods=['POST'])
@login_required
def api_docker_action(sid):
    d = request.get_json(silent=True) or {}
    cid, action = d.get('id', ''), d.get('action', '')
    _audit('Docker 操作', sid, f'{action} {cid}')
    try:
        ssh_manager.docker_action(sid, cid, action)
        return jsonify({'ok': True, 'msg': f'已执行 {action}'})
    except Exception as e:
        return jsonify({'ok': False, 'msg': str(e)})


@app.route('/api/servers/<int:sid>/docker/logs')
@login_required
def api_docker_logs(sid):
    cid = request.args.get('id', '')
    lines = request.args.get('lines', '200')
    try:
        return jsonify({'ok': True, 'content': ssh_manager.docker_logs(sid, cid, lines)})
    except Exception as e:
        return jsonify({'ok': False, 'msg': str(e)})


# ---------------- Docker 管理（增强） ----------------

def _dk(fn):
    """Docker 管理 API 统一异常转 JSON"""
    from functools import wraps

    @wraps(fn)
    def wrapper(sid, *args, **kwargs):
        try:
            return fn(sid, *args, **kwargs)
        except Exception as e:
            pool.drop(sid)
            return jsonify({'ok': False, 'msg': str(e)})
    return wrapper


@app.route('/api/servers/<int:sid>/docker/overview')
@login_required
@_dk
def api_dk_overview(sid):
    return jsonify({'ok': True, **docker_manager.overview(sid)})


@app.route('/api/servers/<int:sid>/docker/stats')
@login_required
@_dk
def api_dk_stats(sid):
    return jsonify({'ok': True, 'stats': docker_manager.stats(sid)})


@app.route('/api/servers/<int:sid>/docker/containers')
@login_required
@_dk
def api_dk_containers(sid):
    return jsonify({'ok': True, 'containers': docker_manager.containers(sid)})


@app.route('/api/servers/<int:sid>/docker/inspect')
@login_required
@_dk
def api_dk_inspect(sid):
    return jsonify({'ok': True, 'detail': docker_manager.inspect(sid, request.args.get('id', ''))})


@app.route('/api/servers/<int:sid>/docker/run', methods=['POST'])
@login_required
@_dk
def api_dk_run(sid):
    d = request.get_json(silent=True) or {}
    _audit('创建容器', sid, d.get('image', ''))
    return jsonify({'ok': True, 'id': docker_manager.run_container(sid, d)})


@app.route('/api/servers/<int:sid>/docker/batch', methods=['POST'])
@login_required
@_dk
def api_dk_batch(sid):
    d = request.get_json(silent=True) or {}
    _audit('Docker 批量', sid, f"{d.get('action')} x{len(d.get('ids') or [])}")
    return jsonify({'ok': True, 'results': docker_manager.batch(sid, d.get('ids'), d.get('action'))})


@app.route('/api/servers/<int:sid>/docker/prune', methods=['POST'])
@login_required
@_dk
def api_dk_prune(sid):
    _audit('清理容器', sid, '')
    return jsonify({'ok': True, 'msg': docker_manager.prune_containers(sid).strip()[-200:]})


@app.route('/api/servers/<int:sid>/docker/hub')
@login_required
@_dk
def api_dk_hub(sid):
    return jsonify({'ok': True, 'results': docker_manager.hub_search(request.args.get('q', ''))})


@app.route('/api/servers/<int:sid>/docker/pull', methods=['POST'])
@login_required
@_dk
def api_dk_pull(sid):
    image = (request.get_json(silent=True) or {}).get('image', '')
    _audit('拉取镜像', sid, image)
    return jsonify({'ok': True, 'msg': docker_manager.pull(sid, image)})


@app.route('/api/servers/<int:sid>/docker/images')
@login_required
@_dk
def api_dk_images(sid):
    return jsonify({'ok': True, 'images': docker_manager.images(sid)})


@app.route('/api/servers/<int:sid>/docker/image/rm', methods=['POST'])
@login_required
@_dk
def api_dk_image_rm(sid):
    ids = (request.get_json(silent=True) or {}).get('ids') or []
    _audit('删除镜像', sid, ','.join(ids)[:120])
    docker_manager.image_rm(sid, ids)
    return jsonify({'ok': True})


@app.route('/api/servers/<int:sid>/docker/image/prune', methods=['POST'])
@login_required
@_dk
def api_dk_image_prune(sid):
    _audit('清理悬空镜像', sid, '')
    return jsonify({'ok': True, 'msg': docker_manager.image_prune(sid).strip()[-200:]})


@app.route('/api/servers/<int:sid>/docker/image/save', methods=['POST'])
@login_required
@_dk
def api_dk_image_save(sid):
    image = (request.get_json(silent=True) or {}).get('image', '')
    _audit('导出镜像', sid, image)
    return jsonify({'ok': True, **docker_manager.image_save(sid, image)})


@app.route('/api/servers/<int:sid>/docker/compose')
@login_required
@_dk
def api_dk_compose(sid):
    return jsonify({'ok': True, 'projects': docker_manager.compose_list(sid)})


@app.route('/api/servers/<int:sid>/docker/compose/containers')
@login_required
@_dk
def api_dk_compose_containers(sid):
    return jsonify({'ok': True, 'containers': docker_manager.compose_containers(
        sid, request.args.get('project', ''))})


@app.route('/api/servers/<int:sid>/docker/compose/file', methods=['GET', 'POST'])
@login_required
@_dk
def api_dk_compose_file(sid):
    if request.method == 'GET':
        return jsonify({'ok': True, **docker_manager.compose_file_read(
            sid, request.args.get('project', ''))})
    d = request.get_json(silent=True) or {}
    _audit('修改编排配置', sid, d.get('project', ''))
    return jsonify({'ok': True, **docker_manager.compose_file_write(
        sid, d.get('project', ''), d.get('content', ''))})


@app.route('/api/servers/<int:sid>/docker/compose/action', methods=['POST'])
@login_required
@_dk
def api_dk_compose_action(sid):
    d = request.get_json(silent=True) or {}
    _audit('编排操作', sid, f"{d.get('action')} {d.get('project')}")
    return jsonify({'ok': True, 'log': docker_manager.compose_action(
        sid, d.get('project', ''), d.get('action', ''))})


@app.route('/api/servers/<int:sid>/docker/compose/create', methods=['POST'])
@login_required
@_dk
def api_dk_compose_create(sid):
    d = request.get_json(silent=True) or {}
    _audit('添加编排', sid, d.get('name', ''))
    return jsonify({'ok': True, **docker_manager.compose_create(
        sid, d.get('name', ''), d.get('directory', ''), d.get('content', ''))})


@app.route('/api/servers/<int:sid>/docker/compose/logs')
@login_required
@_dk
def api_dk_compose_logs(sid):
    return jsonify({'ok': True, 'content': docker_manager.compose_logs(
        sid, request.args.get('project', ''))})


@app.route('/api/servers/<int:sid>/docker/networks', methods=['GET', 'POST'])
@login_required
@_dk
def api_dk_networks(sid):
    if request.method == 'GET':
        return jsonify({'ok': True, 'networks': docker_manager.networks(sid)})
    d = request.get_json(silent=True) or {}
    _audit('添加网络', sid, d.get('name', ''))
    return jsonify({'ok': True, 'id': docker_manager.network_create(
        sid, d.get('name', ''), d.get('driver', 'bridge'),
        d.get('subnet', ''), d.get('gateway', ''))})


@app.route('/api/servers/<int:sid>/docker/networks/rm', methods=['POST'])
@login_required
@_dk
def api_dk_network_rm(sid):
    name = (request.get_json(silent=True) or {}).get('name', '')
    _audit('删除网络', sid, name)
    docker_manager.network_rm(sid, name)
    return jsonify({'ok': True})


@app.route('/api/servers/<int:sid>/docker/networks/prune', methods=['POST'])
@login_required
@_dk
def api_dk_network_prune(sid):
    _audit('清理网络', sid, '')
    return jsonify({'ok': True, 'msg': docker_manager.network_prune(sid).strip()[-200:]})


@app.route('/api/servers/<int:sid>/docker/volumes', methods=['GET', 'POST'])
@login_required
@_dk
def api_dk_volumes(sid):
    if request.method == 'GET':
        return jsonify({'ok': True, 'volumes': docker_manager.volumes(sid)})
    d = request.get_json(silent=True) or {}
    _audit('添加存储卷', sid, d.get('name', ''))
    return jsonify({'ok': True, 'id': docker_manager.volume_create(sid, d.get('name', ''))})


@app.route('/api/servers/<int:sid>/docker/volumes/rm', methods=['POST'])
@login_required
@_dk
def api_dk_volume_rm(sid):
    name = (request.get_json(silent=True) or {}).get('name', '')
    _audit('删除存储卷', sid, name)
    docker_manager.volume_rm(sid, name)
    return jsonify({'ok': True})


@app.route('/api/servers/<int:sid>/docker/volumes/prune', methods=['POST'])
@login_required
@_dk
def api_dk_volume_prune(sid):
    _audit('清理存储卷', sid, '')
    return jsonify({'ok': True, 'msg': docker_manager.volume_prune(sid).strip()[-200:]})


@app.route('/api/servers/<int:sid>/docker/registries')
@login_required
@_dk
def api_dk_registries(sid):
    return jsonify({'ok': True, 'registries': docker_manager.registries(sid)})


@app.route('/api/servers/<int:sid>/docker/registries/login', methods=['POST'])
@login_required
@_dk
def api_dk_registry_login(sid):
    d = request.get_json(silent=True) or {}
    _audit('仓库登录', sid, d.get('url', ''))
    docker_manager.registry_login(sid, d.get('url', ''), d.get('user', ''), d.get('password', ''))
    return jsonify({'ok': True})


@app.route('/api/servers/<int:sid>/docker/registries/logout', methods=['POST'])
@login_required
@_dk
def api_dk_registry_logout(sid):
    url = (request.get_json(silent=True) or {}).get('url', '')
    _audit('仓库登出', sid, url)
    docker_manager.registry_logout(sid, url)
    return jsonify({'ok': True})


@app.route('/api/servers/<int:sid>/docker/settings')
@login_required
@_dk
def api_dk_settings(sid):
    return jsonify({'ok': True, **docker_manager.settings(sid)})


@app.route('/api/servers/<int:sid>/docker/settings/daemon', methods=['POST'])
@login_required
@_dk
def api_dk_daemon(sid):
    content = (request.get_json(silent=True) or {}).get('content', '')
    _audit('修改 daemon.json', sid, '')
    docker_manager.daemon_write(sid, content)
    return jsonify({'ok': True})


@app.route('/api/servers/<int:sid>/docker/settings/service', methods=['POST'])
@login_required
@_dk
def api_dk_service(sid):
    action = (request.get_json(silent=True) or {}).get('action', '')
    _audit('Docker 服务操作', sid, action)
    docker_manager.service_action(sid, action)
    return jsonify({'ok': True})


# ---------------- 网站管理 ----------------

def _st(fn):
    """网站管理 API 统一异常转 JSON"""
    from functools import wraps

    @wraps(fn)
    def wrapper(sid, *args, **kwargs):
        try:
            return fn(sid, *args, **kwargs)
        except (ValueError, IOError) as e:
            return jsonify({'ok': False, 'msg': str(e)})
        except Exception as e:
            pool.drop(sid)
            return jsonify({'ok': False, 'msg': str(e)})
    return wrapper


@app.route('/api/servers/<int:sid>/sites/env')
@login_required
@_st
def api_sites_env(sid):
    return jsonify({'ok': True, **site_manager.env_status(sid)})


@app.route('/api/servers/<int:sid>/sites/env/versions')
@login_required
@_st
def api_sites_env_versions(sid):
    env = request.args.get('env', '')
    return jsonify({'ok': True, **site_manager.env_versions(sid, env)})


@app.route('/api/servers/<int:sid>/sites/env/install', methods=['POST'])
@login_required
@_st
def api_sites_env_install(sid):
    d = request.get_json(silent=True) or {}
    env, version = d.get('env', ''), (d.get('version') or '').strip()
    _audit('安装站点环境', sid, f'{env} {version}'.strip())
    r = site_manager.install_env(sid, env, version)
    if env == 'php':  # PHP 安装/切换后 fpm 监听地址可能变化，刷新已有 PHP 站点反代配置
        for s in database.list_sites(sid, 'php'):
            try:
                site_manager.apply_site(sid, s)
            except Exception:
                pass
    return jsonify({'ok': True, 'msg': f"{site_manager.ENVS[env]['label']} 安装完成",
                    'version': r['version'], 'envs': r['envs'],
                    'nginx_running': r['nginx_running']})


@app.route('/api/servers/<int:sid>/sites/env/uninstall', methods=['POST'])
@login_required
@_st
def api_sites_env_uninstall(sid):
    env = (request.get_json(silent=True) or {}).get('env', '')
    _audit('卸载站点环境', sid, env)
    r = site_manager.env_uninstall(sid, env)
    return jsonify({'ok': True, 'msg': f"{site_manager.ENVS[env]['label']} 已卸载", **r})


@app.route('/api/servers/<int:sid>/sites/nginx')
@login_required
@_st
def api_sites_nginx(sid):
    return jsonify({'ok': True, **site_manager.nginx_info(sid)})


@app.route('/api/servers/<int:sid>/sites/nginx', methods=['POST'])
@login_required
@_st
def api_sites_nginx_service(sid):
    action = (request.get_json(silent=True) or {}).get('action', '')
    _audit('Nginx 服务操作', sid, action)
    return jsonify({'ok': True, **site_manager.nginx_service(sid, action)})


@app.route('/api/servers/<int:sid>/sites/nginx/conf', methods=['POST'])
@login_required
@_st
def api_sites_nginx_conf(sid):
    content = (request.get_json(silent=True) or {}).get('content', '')
    _audit('修改 Nginx 主配置', sid, '')
    return jsonify({'ok': True, 'msg': '配置已保存并重载', **site_manager.nginx_conf_save(sid, content)})


@app.route('/api/servers/<int:sid>/sites/nginx/scan')
@login_required
@_st
def api_sites_nginx_scan(sid):
    return jsonify({'ok': True, **site_manager.nginx_scan(sid)})


@app.route('/api/servers/<int:sid>/sites/nginx/takeover', methods=['POST'])
@login_required
@_st
def api_sites_nginx_takeover(sid):
    d = request.get_json(silent=True) or {}
    path = (d.get('path') or '').strip()
    _audit('接管 Nginx 配置', sid, path)
    return jsonify({'ok': True, **site_manager.nginx_takeover(sid, path, (d.get('bin') or '').strip())})


@app.route('/api/servers/<int:sid>/sites/nginx/release', methods=['POST'])
@login_required
@_st
def api_sites_nginx_release(sid):
    _audit('取消接管 Nginx', sid, '')
    return jsonify({'ok': True, 'msg': '已取消接管，恢复默认配置路径', **site_manager.nginx_release(sid)})


@app.route('/api/servers/<int:sid>/sites/nginx/uninstall', methods=['POST'])
@login_required
@_st
def api_sites_nginx_uninstall(sid):
    d = request.get_json(silent=True) or {}
    purge = bool(d.get('purge'))
    _audit('卸载 Nginx', sid, '连配置与日志删除' if purge else '保留配置')
    return jsonify({'ok': True, 'msg': 'Nginx 已卸载', **site_manager.nginx_uninstall(sid, purge)})


@app.route('/api/servers/<int:sid>/sites/nginx/backups')
@login_required
@_st
def api_sites_nginx_backups(sid):
    return jsonify({'ok': True, **site_manager.nginx_backups(sid)})


@app.route('/api/servers/<int:sid>/sites/nginx/restore', methods=['POST'])
@login_required
@_st
def api_sites_nginx_restore(sid):
    name = (request.get_json(silent=True) or {}).get('name', '')
    _audit('还原 Nginx 配置', sid, name)
    return jsonify({'ok': True, 'msg': '备份已还原并重载', **site_manager.nginx_restore(sid, name)})


@app.route('/api/servers/<int:sid>/sites/nginx/perf', methods=['POST'])
@login_required
@_st
def api_sites_nginx_perf(sid):
    d = request.get_json(silent=True) or {}
    _audit('Nginx 性能调整', sid, '')
    return jsonify({'ok': True, 'msg': '性能参数已保存并重载', **site_manager.nginx_perf_save(sid, d)})


@app.route('/api/servers/<int:sid>/sites/nginx/logs')
@login_required
@_st
def api_sites_nginx_logs(sid):
    return jsonify({'ok': True, **site_manager.nginx_error_log(sid, request.args.get('lines', '200'))})


@app.route('/api/servers/<int:sid>/sites')
@login_required
@_st
def api_sites(sid):
    sites = database.list_sites(sid, request.args.get('type') or None)
    st = site_manager.sites_status(sid, sites)
    for s in sites:
        s['status'] = st.get(s['id'], 'missing')
    return jsonify({'ok': True, 'sites': sites})


@app.route('/api/servers/<int:sid>/sites', methods=['POST'])
@login_required
@_st
def api_sites_add(sid):
    d = request.get_json(silent=True) or {}
    p = site_manager.check_payload(d, d.get('type', ''))
    if any(s['name'] == p['name'] and s['type'] == p['type'] for s in database.list_sites(sid)):
        return jsonify({'ok': False, 'msg': '同类型下已存在同名站点'})
    site_manager.require_envs(sid, p['type'])
    site_id = database.add_site(sid, **p)
    _audit('添加站点', sid, f"{p['type']} {p['name']}")
    try:
        site_manager.apply_site(sid, database.get_site(site_id))
    except Exception as e:
        database.delete_site(site_id)
        return jsonify({'ok': False, 'msg': f'创建失败: {e}'})
    msg = '站点已创建'
    if d.get('open_port'):
        msg += site_manager.open_port(sid, p['port'])
    return jsonify({'ok': True, 'id': site_id, 'msg': msg})


@app.route('/api/servers/<int:sid>/sites/<int:site_id>', methods=['PUT'])
@login_required
@_st
def api_sites_update(sid, site_id):
    site = database.get_site(site_id)
    if not site or site['server_id'] != sid:
        return jsonify({'ok': False, 'msg': '站点不存在'}), 404
    d = request.get_json(silent=True) or {}
    p = site_manager.check_payload(d, site['type'])
    site_manager.require_envs(sid, p['type'])
    _audit('编辑站点', sid, f"{p['type']} {p['name']}")
    database.update_site(site_id, **p)
    site_manager.apply_site(sid, database.get_site(site_id))
    msg = '站点已更新'
    if d.get('open_port'):
        msg += site_manager.open_port(sid, p['port'])
    return jsonify({'ok': True, 'msg': msg})


@app.route('/api/servers/<int:sid>/sites/<int:site_id>', methods=['DELETE'])
@login_required
@_st
def api_sites_delete(sid, site_id):
    site = database.get_site(site_id)
    if not site or site['server_id'] != sid:
        return jsonify({'ok': False, 'msg': '站点不存在'}), 404
    _audit('删除站点', sid, f"{site['type']} {site['name']}")
    site_manager.remove_site(sid, site)
    database.delete_site(site_id)
    return jsonify({'ok': True, 'msg': '站点已删除（项目文件保留）'})


@app.route('/api/servers/<int:sid>/sites/<int:site_id>/action', methods=['POST'])
@login_required
@_st
def api_sites_action(sid, site_id):
    site = database.get_site(site_id)
    if not site or site['server_id'] != sid:
        return jsonify({'ok': False, 'msg': '站点不存在'}), 404
    action = (request.get_json(silent=True) or {}).get('action', '')
    _audit('站点操作', sid, f"{action} {site['name']}")
    enabled = site_manager.site_action(sid, site, action)
    database.update_site(site_id, enabled=enabled)
    return jsonify({'ok': True, 'msg': f'已执行 {action}'})


@app.route('/api/servers/<int:sid>/sites/<int:site_id>/logs')
@login_required
@_st
def api_sites_logs(sid, site_id):
    site = database.get_site(site_id)
    if not site or site['server_id'] != sid:
        return jsonify({'ok': False, 'msg': '站点不存在'}), 404
    return jsonify({'ok': True, 'content': site_manager.site_logs(
        sid, site, request.args.get('lines', '200'), request.args.get('kind', ''))})


@app.route('/api/servers/<int:sid>/sites/<int:site_id>/conf')
@login_required
@_st
def api_sites_conf(sid, site_id):
    site = database.get_site(site_id)
    if not site or site['server_id'] != sid:
        return jsonify({'ok': False, 'msg': '站点不存在'}), 404
    return jsonify({'ok': True, 'conf': site_manager.site_conf(sid, site)})


# ---------------- 批量执行 ----------------

@app.route('/batch')
@login_required
def batch_page():
    servers = database.list_servers()
    for s in servers:
        _strip_creds(s)
    return render_template('batch.html', servers=servers, username=session['username'])


@app.route('/api/batch/exec', methods=['POST'])
@login_required
def api_batch_exec():
    from concurrent.futures import ThreadPoolExecutor
    d = request.get_json(silent=True) or {}
    ids = [int(i) for i in (d.get('ids') or [])]
    cmd = (d.get('cmd') or '').strip()
    timeout = min(120, max(5, int(d.get('timeout', 30) or 30)))
    if not ids or not cmd:
        return jsonify({'ok': False, 'msg': '请选择服务器并填写命令'}), 400
    _audit('批量执行', ','.join(map(str, ids)), cmd[:200])

    def run(sid):
        t0 = time.time()
        try:
            out, err = ssh_manager.exec_command(sid, cmd, timeout=timeout)
            return {'id': sid, 'ok': True, 'out': out[-20000:], 'err': err[-5000:],
                    'secs': round(time.time() - t0, 1)}
        except Exception as e:
            pool.drop(sid)
            return {'id': sid, 'ok': False, 'out': '', 'err': str(e),
                    'secs': round(time.time() - t0, 1)}

    with ThreadPoolExecutor(max_workers=8) as ex:
        results = list(ex.map(run, ids))
    return jsonify({'ok': True, 'results': results})


# ---------------- 首页汇总 / 后台采样 ----------------

_seen = {}  # sid -> 最近一次成功接触（采样/探测/终端）时间戳


def _mark_seen(sid):
    _seen[sid] = time.time()


@app.route('/api/stats/summary')
@login_required
def api_stats_summary():
    servers = database.list_servers()
    latest = database.latest_stats()
    now = int(time.time())
    items, online = [], 0
    for s in servers:
        row = latest.get(s['id'])
        # 在线判定统一口径：新采样 / 近期成功接触 / 池内连接存活，三者任一
        is_on = bool(row and now - row['ts'] <= 150) \
            or now - _seen.get(s['id'], 0) <= 150 \
            or pool.is_active(s['id'])
        if is_on:
            online += 1
        items.append({'id': s['id'], 'online': is_on,
                      'cpu': row['cpu'] if row else None,
                      'mem': row['mem'] if row else None,
                      'disk': row['disk'] if row else None,
                      'hostname': s.get('hostname') or '',
                      'os_name': s.get('os_name') or '',
                      'spark': database.spark_stats(s['id'])})
    vals = [i for i in items if i['cpu'] is not None]
    return jsonify({'ok': True, 'total': len(servers), 'online': online,
                    'offline': len(servers) - online,
                    'avg_cpu': round(sum(i['cpu'] for i in vals) / len(vals), 1) if vals else 0,
                    'avg_mem': round(sum(i['mem'] for i in vals) / len(vals), 1) if vals else 0,
                    'servers': items})


_alert_cooldown = {}  # rule_id -> 上次告警 ts


def _send_webhook(url, text):
    import urllib.request
    if 'oapi.dingtalk.com' in url:
        body = {'msgtype': 'text', 'text': {'content': text}}
    elif 'open.feishu.cn' in url or 'open.larksuite.com' in url:
        body = {'msg_type': 'text', 'content': {'text': text}}
    elif 'qyapi.weixin.qq.com' in url:
        body = {'msgtype': 'text', 'text': {'content': text}}
    else:
        body = {'text': text}
    req = urllib.request.Request(url, data=json.dumps(body).encode('utf-8'),
                                 headers={'Content-Type': 'application/json'})
    urllib.request.urlopen(req, timeout=5).read()


def _collect_stats(sid):
    """采样一次并写入历史；失败时丢弃旧连接以便下次重建，返回 None"""
    try:
        st = ssh_manager.get_stats(sid)
    except Exception:
        pool.drop(sid)
        return None
    database.set_server_meta(sid, st.get('hostname') or '', st.get('os') or '')
    disks = st.get('disks') or [{}]
    root = next((d for d in disks if d.get('mount') == '/'), disks[0])
    rx = sum(n['rx'] for n in st.get('nets', []) if n['iface'] != 'lo')
    tx = sum(n['tx'] for n in st.get('nets', []) if n['iface'] != 'lo')
    vals = {'cpu': st.get('cpu_percent', 0),
            'mem': (st.get('mem') or {}).get('percent', 0),
            'disk': root.get('percent', 0)}
    try:
        load1 = float((st.get('load') or ['0'])[0])
    except ValueError:
        load1 = 0
    database.add_stats(sid, vals['cpu'], vals['mem'], vals['disk'], load1, rx, tx)
    _mark_seen(sid)
    return vals


def _stats_sampler():
    """每 60s 采样全部服务器写入历史，并检查告警规则；每天清理过期数据"""
    last_purge = 0
    while True:
        time.sleep(60)
        try:
            rules = database.all_rules()
            for s in database.list_servers():
                sid = s['id']
                vals = _collect_stats(sid)
                if vals is None:
                    continue  # 离线/凭据缺失的服务器跳过
                now = time.time()
                for r in rules:
                    if r['server_id'] != sid or r['metric'] not in vals:
                        continue
                    v = vals[r['metric']]
                    if v < r['threshold'] or now - _alert_cooldown.get(r['id'], 0) < 600:
                        continue
                    _alert_cooldown[r['id']] = now
                    label = {'cpu': 'CPU', 'mem': '内存', 'disk': '磁盘'}[r['metric']]
                    text = (f'[WebSSH 告警] {s["name"]}({s["host"]}) '
                            f'{label}使用率 {v}% 已超过阈值 {r["threshold"]}%')
                    try:
                        _send_webhook(r['webhook'], text)
                    except Exception:
                        _err_logger.exception(f'webhook send failed rule={r["id"]}')
                    database.add_alert_event(r['id'], sid, r['metric'], v)
            if time.time() - last_purge > 86400:
                last_purge = time.time()
                database.purge_stats(_int_setting('stats_days', 7, 1, 365) * 86400)
        except Exception:
            _err_logger.exception('stats sampler error')


threading.Thread(target=_stats_sampler, daemon=True).start()


def _seed_env_catalogs():
    """安装/启动后后台自动获取未初始化的软件版本目录（稳定/开发各 10 个），
    用户无需先到「配置管理」手动获取；已维护的目录不覆盖，失败仅记日志，
    页面自动加载与手动刷新仍可兜底"""
    for env in env_catalog.LABELS:
        try:
            if database.get_env_catalog(env) is None:
                env_catalog.refresh(env)
        except Exception as e:
            _err_logger.info(f'auto fetch {env} versions failed: {e}')


threading.Thread(target=_seed_env_catalogs, daemon=True).start()


def parse_bind(text):
    """解析 --bind 参数，支持 host:port / :port / port 三种格式"""
    text = text.strip()
    if text.isdigit():  # 仅端口
        return '0.0.0.0', int(text)
    host, _, port = text.rpartition(':')
    if not port.isdigit():
        raise ValueError(f'无效的绑定地址: {text}（示例: 0.0.0.0:8088）')
    return host or '0.0.0.0', int(port)


if __name__ == '__main__':
    import argparse

    parser = argparse.ArgumentParser(description='WebSSH 管理平台')
    parser.add_argument('--bind', default='0.0.0.0:8022', metavar='HOST:PORT',
                        help='监听地址与端口，如 0.0.0.0:8088、:8088 或 8088（默认 0.0.0.0:8022）')
    args = parser.parse_args()
    try:
        host, port = parse_bind(args.bind)
    except ValueError as e:
        parser.error(str(e))
    if not 1 <= port <= 65535:
        parser.error(f'端口超出范围: {port}')
    ssh_manager.WEBSSH_PORT = port  # 安装/启用防火墙时自动放行管理端口

    display_host = '127.0.0.1' if host in ('0.0.0.0', '') else host
    print('=' * 50)
    print(f'  WebSSH 管理平台已启动: http://{display_host}:{port}')
    print('  默认管理员: admin / admin123')
    print('=' * 50)
    app.run(host=host, port=port, debug=False, threaded=True, use_reloader=True)
