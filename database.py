"""SQLite 数据层：账户、服务器、审计、快捷命令、监控历史与告警"""
import json
import os
import re
import sqlite3
import time
from werkzeug.security import generate_password_hash, check_password_hash

import security

DB_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'webssh.db')


def get_db():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def _add_columns(cur, table, cols):
    """检测缺列后 ALTER TABLE 追加，兼容旧库"""
    existing = {r[1] for r in cur.execute(f'PRAGMA table_info({table})')}
    for name, ddl in cols.items():
        if name not in existing:
            cur.execute(f'ALTER TABLE {table} ADD COLUMN {name} {ddl}')


def init_db():
    """初始化表结构，迁移旧库，并创建默认管理员 admin/admin123"""
    conn = get_db()
    cur = conn.cursor()
    cur.executescript('''
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT UNIQUE NOT NULL,
            password_hash TEXT NOT NULL,
            created_at TEXT DEFAULT (datetime('now','localtime'))
        );
        CREATE TABLE IF NOT EXISTS servers (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            host TEXT NOT NULL,
            port INTEGER NOT NULL DEFAULT 22,
            username TEXT NOT NULL,
            password TEXT NOT NULL DEFAULT '',
            remark TEXT DEFAULT '',
            created_at TEXT DEFAULT (datetime('now','localtime'))
        );
        CREATE TABLE IF NOT EXISTS ip_blocks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            server_id INTEGER NOT NULL,
            ip TEXT NOT NULL,
            duration TEXT NOT NULL,
            expire_at INTEGER,
            created_at TEXT DEFAULT (datetime('now','localtime')),
            UNIQUE(server_id, ip)
        );
        CREATE TABLE IF NOT EXISTS cron_tasks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            server_id INTEGER NOT NULL,
            name TEXT NOT NULL,
            type TEXT NOT NULL,
            kind TEXT NOT NULL,
            every_n INTEGER DEFAULT 1,
            hour INTEGER DEFAULT 0,
            minute INTEGER DEFAULT 0,
            weekday INTEGER DEFAULT 1,
            monthday INTEGER DEFAULT 1,
            enabled INTEGER DEFAULT 1,
            content TEXT DEFAULT '',
            post_data TEXT DEFAULT '',
            created_at TEXT DEFAULT (datetime('now','localtime'))
        );
        CREATE TABLE IF NOT EXISTS audit_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL,
            ip TEXT DEFAULT '',
            action TEXT NOT NULL,
            target TEXT DEFAULT '',
            detail TEXT DEFAULT '',
            created_at TEXT DEFAULT (datetime('now','localtime'))
        );
        CREATE TABLE IF NOT EXISTS snippets (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            content TEXT NOT NULL,
            created_at TEXT DEFAULT (datetime('now','localtime'))
        );
        CREATE TABLE IF NOT EXISTS stats_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            server_id INTEGER NOT NULL,
            ts INTEGER NOT NULL,
            cpu REAL DEFAULT 0,
            mem REAL DEFAULT 0,
            disk REAL DEFAULT 0,
            load1 REAL DEFAULT 0,
            rx INTEGER DEFAULT 0,
            tx INTEGER DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_stats_sid_ts ON stats_history(server_id, ts);
        CREATE TABLE IF NOT EXISTS sites (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    server_id INTEGER NOT NULL,
                    name TEXT NOT NULL,
                    type TEXT NOT NULL,
                    domains TEXT DEFAULT '',
                    root TEXT DEFAULT '',
                    port INTEGER DEFAULT 0,
                    target TEXT DEFAULT '',
                    host_header TEXT DEFAULT '',
                    cmd TEXT DEFAULT '',
                    run_user TEXT DEFAULT 'root',
                    env_vars TEXT DEFAULT '',
                    autostart INTEGER DEFAULT 1,
                    enabled INTEGER DEFAULT 1,
                    remark TEXT DEFAULT '',
                    created_at TEXT DEFAULT (datetime('now','localtime'))
                );
        CREATE TABLE IF NOT EXISTS nginx_settings (
            server_id INTEGER PRIMARY KEY,
            conf_path TEXT NOT NULL,
            bin_path TEXT DEFAULT '',
            updated_at TEXT DEFAULT (datetime('now','localtime'))
        );
        CREATE TABLE IF NOT EXISTS alert_rules (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            server_id INTEGER NOT NULL,
            metric TEXT NOT NULL,
            threshold REAL NOT NULL,
            webhook TEXT NOT NULL,
            enabled INTEGER DEFAULT 1,
            created_at TEXT DEFAULT (datetime('now','localtime'))
        );
        CREATE TABLE IF NOT EXISTS alert_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            rule_id INTEGER NOT NULL,
            server_id INTEGER NOT NULL,
            metric TEXT NOT NULL,
            value REAL NOT NULL,
            created_at TEXT DEFAULT (datetime('now','localtime'))
        );
        CREATE TABLE IF NOT EXISTS env_catalogs (
            env TEXT PRIMARY KEY,
            stable TEXT DEFAULT '[]',
            dev TEXT DEFAULT '[]',
            urls TEXT DEFAULT '{}',
            eol TEXT DEFAULT '[]',
            updated_at TEXT DEFAULT (datetime('now','localtime'))
        );
        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            updated_at TEXT DEFAULT (datetime('now','localtime'))
        );
    ''')
    _add_columns(cur, 'servers', {
        'auth_type': "TEXT DEFAULT 'password'",
        'private_key': "TEXT DEFAULT ''",
        'key_passphrase': "TEXT DEFAULT ''",
        'group_name': "TEXT DEFAULT ''",
        'hostname': "TEXT DEFAULT ''",
        'os_name': "TEXT DEFAULT ''",
    })
    _add_columns(cur, 'users', {'totp_secret': "TEXT DEFAULT ''"})
    # 存量明文密码一次性迁移为密文
    for row in cur.execute('SELECT id, password FROM servers').fetchall():
        if row['password'] and not row['password'].startswith(security.ENC_PREFIX):
            cur.execute('UPDATE servers SET password = ? WHERE id = ?',
                        (security.encrypt(row['password']), row['id']))
    cur.execute('SELECT COUNT(*) FROM users')
    if cur.fetchone()[0] == 0:
        cur.execute('INSERT INTO users (username, password_hash) VALUES (?, ?)',
                    ('admin', generate_password_hash('admin123')))
    conn.commit()
    conn.close()


# ---------------- 账户 ----------------

def verify_login(username, password):
    conn = get_db()
    row = conn.execute('SELECT * FROM users WHERE username = ?', (username,)).fetchone()
    conn.close()
    return row is not None and check_password_hash(row['password_hash'], password)


def change_password(username, old_password, new_password):
    conn = get_db()
    row = conn.execute('SELECT * FROM users WHERE username = ?', (username,)).fetchone()
    if row is None or not check_password_hash(row['password_hash'], old_password):
        conn.close()
        return False
    conn.execute('UPDATE users SET password_hash = ? WHERE id = ?',
                 (generate_password_hash(new_password), row['id']))
    conn.commit()
    conn.close()
    return True


def get_user(username):
    conn = get_db()
    row = conn.execute('SELECT * FROM users WHERE username = ?', (username,)).fetchone()
    conn.close()
    return dict(row) if row else None


def set_totp_secret(username, secret):
    conn = get_db()
    conn.execute('UPDATE users SET totp_secret = ? WHERE username = ?', (secret, username))
    conn.commit()
    conn.close()


# ---------------- 服务器 CRUD ----------------

_SENSITIVE = ('password', 'private_key', 'key_passphrase')


def _decrypt_server(row):
    d = dict(row)
    for k in _SENSITIVE:
        d[k] = security.decrypt(d.get(k) or '')
    return d


def list_servers():
    conn = get_db()
    rows = conn.execute('SELECT * FROM servers ORDER BY id').fetchall()
    conn.close()
    return [_decrypt_server(r) for r in rows]


def get_server(server_id):
    conn = get_db()
    row = conn.execute('SELECT * FROM servers WHERE id = ?', (server_id,)).fetchone()
    conn.close()
    return _decrypt_server(row) if row else None


def add_server(name, host, port, username, password, remark='',
               auth_type='password', private_key='', key_passphrase='', group_name=''):
    conn = get_db()
    cur = conn.execute(
        'INSERT INTO servers (name, host, port, username, password, remark, '
        'auth_type, private_key, key_passphrase, group_name) VALUES (?,?,?,?,?,?,?,?,?,?)',
        (name, host, int(port), username, security.encrypt(password), remark,
         auth_type, security.encrypt(private_key), security.encrypt(key_passphrase), group_name))
    conn.commit()
    sid = cur.lastrowid
    conn.close()
    return sid


def update_server(server_id, name, host, port, username, password, remark='',
                  auth_type=None, private_key=None, key_passphrase=None, group_name=None):
    """password / private_key 传 None 或空串表示不修改原值"""
    conn = get_db()
    sets = ['name=?', 'host=?', 'port=?', 'username=?', 'remark=?']
    vals = [name, host, int(port), username, remark]
    if password:
        sets.append('password=?')
        vals.append(security.encrypt(password))
    if auth_type is not None:
        sets.append('auth_type=?')
        vals.append(auth_type)
    if private_key:
        sets.append('private_key=?')
        vals.append(security.encrypt(private_key))
    if key_passphrase is not None and key_passphrase != '':
        sets.append('key_passphrase=?')
        vals.append(security.encrypt(key_passphrase))
    if group_name is not None:
        sets.append('group_name=?')
        vals.append(group_name)
    conn.execute(f'UPDATE servers SET {", ".join(sets)} WHERE id=?', vals + [server_id])
    conn.commit()
    conn.close()


def set_server_meta(server_id, hostname='', os_name=''):
    """采样后回写主机名与系统名，仅在值变化时更新"""
    if not hostname and not os_name:
        return
    conn = get_db()
    row = conn.execute('SELECT hostname, os_name FROM servers WHERE id = ?',
                       (server_id,)).fetchone()
    if row is not None:
        sets, vals = [], []
        if hostname and hostname != row['hostname']:
            sets.append('hostname=?')
            vals.append(hostname)
        if os_name and os_name != row['os_name']:
            sets.append('os_name=?')
            vals.append(os_name)
        if sets:
            conn.execute(f'UPDATE servers SET {", ".join(sets)} WHERE id=?',
                         vals + [server_id])
            conn.commit()
    conn.close()


def delete_server(server_id):
    conn = get_db()
    conn.execute('DELETE FROM servers WHERE id = ?', (server_id,))
    conn.execute('DELETE FROM stats_history WHERE server_id = ?', (server_id,))
    conn.execute('DELETE FROM alert_rules WHERE server_id = ?', (server_id,))
    conn.execute('DELETE FROM nginx_settings WHERE server_id = ?', (server_id,))
    conn.commit()
    conn.close()


# ---------------- 操作审计 ----------------

def audit(username, ip, action, target='', detail=''):
    conn = get_db()
    conn.execute('INSERT INTO audit_logs (username, ip, action, target, detail) VALUES (?,?,?,?,?)',
                 (username or '-', ip or '-', action, str(target)[:200], str(detail)[:500]))
    # 保留条数可在「配置管理 · 其他配置」中调整
    row = conn.execute("SELECT value FROM settings WHERE key = 'audit_keep'").fetchone()
    keep = int(row[0]) if row and str(row[0]).isdigit() else 5000
    conn.execute('DELETE FROM audit_logs WHERE id <= '
                 '(SELECT MAX(id) FROM audit_logs) - ?', (keep,))
    conn.commit()
    conn.close()


def list_audit(username=None, action=None, page=1, per_page=50):
    conn = get_db()
    where, vals = [], []
    if username:
        where.append('username = ?')
        vals.append(username)
    if action:
        where.append('action = ?')
        vals.append(action)
    cond = ('WHERE ' + ' AND '.join(where)) if where else ''
    total = conn.execute(f'SELECT COUNT(*) FROM audit_logs {cond}', vals).fetchone()[0]
    rows = conn.execute(
        f'SELECT * FROM audit_logs {cond} ORDER BY id DESC LIMIT ? OFFSET ?',
        vals + [per_page, (max(1, page) - 1) * per_page]).fetchall()
    users = [r[0] for r in conn.execute('SELECT DISTINCT username FROM audit_logs')]
    actions = [r[0] for r in conn.execute('SELECT DISTINCT action FROM audit_logs')]
    conn.close()
    return {'rows': [dict(r) for r in rows], 'total': total,
            'users': users, 'actions': actions}


def clear_audit():
    """清空全部审计日志，返回删除条数"""
    conn = get_db()
    n = conn.execute('SELECT COUNT(*) FROM audit_logs').fetchone()[0]
    conn.execute('DELETE FROM audit_logs')
    conn.commit()
    conn.close()
    return n


# ---------------- 快捷命令 ----------------

def list_snippets():
    conn = get_db()
    rows = conn.execute('SELECT * FROM snippets ORDER BY id').fetchall()
    conn.close()
    return [dict(r) for r in rows]


def add_snippet(name, content):
    conn = get_db()
    cur = conn.execute('INSERT INTO snippets (name, content) VALUES (?,?)', (name, content))
    conn.commit()
    sid = cur.lastrowid
    conn.close()
    return sid


def delete_snippet(snippet_id):
    conn = get_db()
    conn.execute('DELETE FROM snippets WHERE id = ?', (snippet_id,))
    conn.commit()
    conn.close()


# ---------------- 监控历史 ----------------

def add_stats(server_id, cpu, mem, disk, load1, rx, tx):
    conn = get_db()
    conn.execute('INSERT INTO stats_history (server_id, ts, cpu, mem, disk, load1, rx, tx) '
                 'VALUES (?,?,?,?,?,?,?,?)',
                 (server_id, int(time.time()), cpu, mem, disk, load1, rx, tx))
    conn.commit()
    conn.close()


def get_history(server_id, seconds, max_points=300):
    conn = get_db()
    rows = conn.execute(
        'SELECT ts, cpu, mem, disk, load1, rx, tx FROM stats_history '
        'WHERE server_id = ? AND ts >= ? ORDER BY ts',
        (server_id, int(time.time()) - seconds)).fetchall()
    conn.close()
    rows = [dict(r) for r in rows]
    if len(rows) > max_points:  # 均匀降采样
        step = len(rows) / max_points
        rows = [rows[int(i * step)] for i in range(max_points)]
    return rows


def latest_stats():
    """各服务器最近一条采样，供首页汇总"""
    conn = get_db()
    rows = conn.execute(
        'SELECT h.* FROM stats_history h JOIN '
        '(SELECT server_id, MAX(ts) AS mt FROM stats_history GROUP BY server_id) m '
        'ON h.server_id = m.server_id AND h.ts = m.mt').fetchall()
    conn.close()
    return {r['server_id']: dict(r) for r in rows}


def spark_stats(server_id, n=30):
    conn = get_db()
    rows = conn.execute(
        'SELECT cpu FROM stats_history WHERE server_id = ? ORDER BY ts DESC LIMIT ?',
        (server_id, n)).fetchall()
    conn.close()
    return [r['cpu'] for r in reversed(rows)]


def purge_stats(keep_seconds=7 * 86400):
    conn = get_db()
    conn.execute('DELETE FROM stats_history WHERE ts < ?', (int(time.time()) - keep_seconds,))
    conn.commit()
    conn.close()


# ---------------- 告警 ----------------

def list_rules(server_id):
    conn = get_db()
    rows = conn.execute('SELECT * FROM alert_rules WHERE server_id = ? ORDER BY id',
                        (server_id,)).fetchall()
    conn.close()
    return [dict(r) for r in rows]


def all_rules():
    conn = get_db()
    rows = conn.execute('SELECT * FROM alert_rules WHERE enabled = 1').fetchall()
    conn.close()
    return [dict(r) for r in rows]


def add_rule(server_id, metric, threshold, webhook):
    conn = get_db()
    cur = conn.execute('INSERT INTO alert_rules (server_id, metric, threshold, webhook) '
                       'VALUES (?,?,?,?)', (server_id, metric, threshold, webhook))
    conn.commit()
    rid = cur.lastrowid
    conn.close()
    return rid


def update_rule(rule_id, **kw):
    conn = get_db()
    sets = ', '.join(f'{k} = ?' for k in kw)
    conn.execute(f'UPDATE alert_rules SET {sets} WHERE id = ?', list(kw.values()) + [rule_id])
    conn.commit()
    conn.close()


def delete_rule(rule_id):
    conn = get_db()
    conn.execute('DELETE FROM alert_rules WHERE id = ?', (rule_id,))
    conn.execute('DELETE FROM alert_events WHERE rule_id = ?', (rule_id,))
    conn.commit()
    conn.close()


def add_alert_event(rule_id, server_id, metric, value):
    conn = get_db()
    conn.execute('INSERT INTO alert_events (rule_id, server_id, metric, value) VALUES (?,?,?,?)',
                 (rule_id, server_id, metric, value))
    conn.execute('DELETE FROM alert_events WHERE id <= '
                 '(SELECT MAX(id) FROM alert_events) - 2000')
    conn.commit()
    conn.close()


def list_alert_events(server_id, limit=50):
    conn = get_db()
    rows = conn.execute('SELECT * FROM alert_events WHERE server_id = ? ORDER BY id DESC LIMIT ?',
                        (server_id, limit)).fetchall()
    conn.close()
    return [dict(r) for r in rows]


# ---------------- IP 屏蔽 ----------------

def add_block(server_id, ip, duration, expire_at):
    conn = get_db()
    conn.execute(
        'INSERT INTO ip_blocks (server_id, ip, duration, expire_at) VALUES (?,?,?,?) '
        'ON CONFLICT(server_id, ip) DO UPDATE SET duration=excluded.duration, '
        'expire_at=excluded.expire_at, created_at=datetime("now","localtime")',
        (server_id, ip, duration, expire_at))
    conn.commit()
    conn.close()


def list_blocks(server_id):
    conn = get_db()
    rows = conn.execute(
        'SELECT * FROM ip_blocks WHERE server_id = ? ORDER BY id', (server_id,)).fetchall()
    conn.close()
    return [dict(r) for r in rows]


def remove_block(server_id, ip):
    conn = get_db()
    conn.execute('DELETE FROM ip_blocks WHERE server_id = ? AND ip = ?', (server_id, ip))
    conn.commit()
    conn.close()


def expired_blocks():
    conn = get_db()
    rows = conn.execute(
        'SELECT * FROM ip_blocks WHERE expire_at IS NOT NULL AND expire_at < ?',
        (int(time.time()),)).fetchall()
    conn.close()
    return [dict(r) for r in rows]


# ---------------- 计划任务 ----------------

CRON_FIELDS = ('name', 'type', 'kind', 'every_n', 'hour', 'minute',
               'weekday', 'monthday', 'enabled', 'content', 'post_data')


def list_crons(server_id):
    conn = get_db()
    rows = conn.execute(
        'SELECT * FROM cron_tasks WHERE server_id = ? ORDER BY id', (server_id,)).fetchall()
    conn.close()
    return [dict(r) for r in rows]


def get_cron(task_id):
    conn = get_db()
    row = conn.execute('SELECT * FROM cron_tasks WHERE id = ?', (task_id,)).fetchone()
    conn.close()
    return dict(row) if row else None


def add_cron(server_id, **kw):
    conn = get_db()
    cols = ', '.join(['server_id'] + list(CRON_FIELDS))
    ph = ', '.join(['?'] * (len(CRON_FIELDS) + 1))
    cur = conn.execute(f'INSERT INTO cron_tasks ({cols}) VALUES ({ph})',
                       [server_id] + [kw.get(k, _cron_default(k)) for k in CRON_FIELDS])
    conn.commit()
    tid = cur.lastrowid
    conn.close()
    return tid


def update_cron(task_id, **kw):
    conn = get_db()
    sets = ', '.join(f'{k} = ?' for k in CRON_FIELDS)
    conn.execute(f'UPDATE cron_tasks SET {sets} WHERE id = ?',
                 [kw.get(k, _cron_default(k)) for k in CRON_FIELDS] + [task_id])
    conn.commit()
    conn.close()


def _cron_default(k):
    return {'every_n': 1, 'hour': 0, 'minute': 0, 'weekday': 1, 'monthday': 1,
            'enabled': 1, 'content': '', 'post_data': '', 'name': '', 'type': 'shell',
            'kind': 'daily'}.get(k)


def delete_cron(task_id):
    conn = get_db()
    conn.execute('DELETE FROM cron_tasks WHERE id = ?', (task_id,))
    conn.commit()
    conn.close()


# ---------------- 网站管理（站点/项目） ----------------

SITE_FIELDS = ('name', 'type', 'domains', 'root', 'port', 'target', 'host_header',
               'cmd', 'run_user', 'env_vars', 'autostart', 'enabled', 'remark')
_SITE_DEFAULTS = {'port': 0, 'run_user': 'root', 'autostart': 1, 'enabled': 1}


def list_sites(server_id, site_type=None):
    conn = get_db()
    if site_type:
        rows = conn.execute('SELECT * FROM sites WHERE server_id = ? AND type = ? ORDER BY id',
                            (server_id, site_type)).fetchall()
    else:
        rows = conn.execute('SELECT * FROM sites WHERE server_id = ? ORDER BY id',
                            (server_id,)).fetchall()
    conn.close()
    return [dict(r) for r in rows]


def get_site(site_id):
    conn = get_db()
    row = conn.execute('SELECT * FROM sites WHERE id = ?', (site_id,)).fetchone()
    conn.close()
    return dict(row) if row else None


def add_site(server_id, **kw):
    conn = get_db()
    cols = ', '.join(['server_id'] + list(SITE_FIELDS))
    ph = ', '.join(['?'] * (len(SITE_FIELDS) + 1))
    cur = conn.execute(f'INSERT INTO sites ({cols}) VALUES ({ph})',
                       [server_id] + [kw.get(k, _SITE_DEFAULTS.get(k, '')) for k in SITE_FIELDS])
    conn.commit()
    sid = cur.lastrowid
    conn.close()
    return sid


def update_site(site_id, **kw):
    conn = get_db()
    sets = ', '.join(f'{k} = ?' for k in SITE_FIELDS if k in kw)
    conn.execute(f'UPDATE sites SET {sets} WHERE id = ?',
                 [kw[k] for k in SITE_FIELDS if k in kw] + [site_id])
    conn.commit()
    conn.close()


def delete_site(site_id):
    conn = get_db()
    conn.execute('DELETE FROM sites WHERE id = ?', (site_id,))
    conn.commit()
    conn.close()


# ---------------- Nginx 接管设置（每服务器持久化配置路径） ----------------

def get_nginx_setting(server_id):
    conn = get_db()
    row = conn.execute('SELECT * FROM nginx_settings WHERE server_id = ?', (server_id,)).fetchone()
    conn.close()
    return dict(row) if row else None


def set_nginx_setting(server_id, conf_path, bin_path=''):
    conn = get_db()
    conn.execute(
        'INSERT INTO nginx_settings (server_id, conf_path, bin_path) VALUES (?,?,?) '
        'ON CONFLICT(server_id) DO UPDATE SET conf_path=excluded.conf_path, '
        'bin_path=excluded.bin_path, updated_at=datetime("now","localtime")',
        (server_id, conf_path, bin_path))
    conn.commit()
    conn.close()


def delete_nginx_setting(server_id):
    conn = get_db()
    conn.execute('DELETE FROM nginx_settings WHERE server_id = ?', (server_id,))
    conn.commit()
    conn.close()


# ---------------- 平台配置（配置管理 · 其他配置） ----------------

def get_setting(key, default=''):
    conn = get_db()
    row = conn.execute('SELECT value FROM settings WHERE key = ?', (key,)).fetchone()
    conn.close()
    return row['value'] if row else default


def set_setting(key, value):
    conn = get_db()
    conn.execute(
        'INSERT INTO settings (key, value) VALUES (?,?) '
        'ON CONFLICT(key) DO UPDATE SET value=excluded.value, '
        'updated_at=datetime("now","localtime")', (key, str(value)))
    conn.commit()
    conn.close()


# ---------------- 软件版本目录（网站管理运行环境） ----------------

def get_env_catalog(env):
    conn = get_db()
    row = conn.execute('SELECT * FROM env_catalogs WHERE env = ?', (env,)).fetchone()
    conn.close()
    if row is None:
        return None
    return {'stable': json.loads(row['stable']), 'dev': json.loads(row['dev']),
            'urls': json.loads(row['urls']), 'eol': json.loads(row['eol']),
            'updated_at': row['updated_at']}


def set_env_catalog(env, stable, dev, urls=None, eol=None):
    conn = get_db()
    conn.execute(
        'INSERT INTO env_catalogs (env, stable, dev, urls, eol) VALUES (?,?,?,?,?) '
        'ON CONFLICT(env) DO UPDATE SET stable=excluded.stable, dev=excluded.dev, '
        'urls=excluded.urls, eol=excluded.eol, updated_at=datetime("now","localtime")',
        (env, json.dumps(stable or []), json.dumps(dev or []),
         json.dumps(urls or {}), json.dumps(eol or [])))
    conn.commit()
    conn.close()


# ---------------- 数据库备份 / 恢复 ----------------

BACKUP_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'backups')
_BACKUP_NAME_RE = re.compile(r'^webssh_\d{8}_\d{6}(_pre-restore)?\.db$')


def backup_path(name):
    """校验备份文件名并返回绝对路径；非法名或不存在返回 None（防目录穿越）"""
    if not _BACKUP_NAME_RE.match(name or ''):
        return None
    path = os.path.join(BACKUP_DIR, name)
    return path if os.path.isfile(path) else None


def create_backup(suffix=''):
    """SQLite backup API 在线热备，按日期时间命名：webssh_YYYYMMDD_HHMMSS.db"""
    os.makedirs(BACKUP_DIR, exist_ok=True)
    name = time.strftime('webssh_%Y%m%d_%H%M%S') + suffix + '.db'
    src = get_db()
    dst = sqlite3.connect(os.path.join(BACKUP_DIR, name))
    try:
        src.backup(dst)
    finally:
        dst.close()
        src.close()
    return name


def list_backups():
    """备份文件列表，按文件名（即时间）倒序"""
    if not os.path.isdir(BACKUP_DIR):
        return []
    rows = []
    for fn in os.listdir(BACKUP_DIR):
        if not _BACKUP_NAME_RE.match(fn):
            continue
        st = os.stat(os.path.join(BACKUP_DIR, fn))
        rows.append({'name': fn, 'size': st.st_size,
                     'created_at': time.strftime('%Y-%m-%d %H:%M:%S',
                                                 time.localtime(st.st_mtime))})
    rows.sort(key=lambda r: r['name'], reverse=True)
    return rows


def restore_backup(name):
    """校验备份完整性后覆盖当前库；恢复前自动留存一份恢复前备份。
    返回 (ok, msg)：成功时 msg 为恢复前备份文件名"""
    path = backup_path(name)
    if path is None:
        return False, '备份文件不存在或文件名非法'
    src = sqlite3.connect(path)
    try:
        if src.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
            return False, '备份文件已损坏，无法恢复'
        if src.execute("SELECT 1 FROM sqlite_master WHERE type='table' "
                       "AND name='users'").fetchone() is None:
            return False, '不是有效的 WebSSH 数据库备份'
    finally:
        src.close()
    pre = create_backup('_pre-restore')
    src = sqlite3.connect(path)
    dst = get_db()
    try:
        src.backup(dst)
    finally:
        dst.close()
        src.close()
    return True, pre


def delete_backup(name):
    path = backup_path(name)
    if path is None:
        return False
    os.remove(path)
    return True