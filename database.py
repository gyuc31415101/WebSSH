"""SQLite 数据层：管理员账户与 Linux 服务器信息"""
import os
import sqlite3
from werkzeug.security import generate_password_hash, check_password_hash

DB_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'webssh.db')


def get_db():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    """初始化表结构，并创建默认管理员 admin/admin123"""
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
            password TEXT NOT NULL,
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
    ''')
    cur.execute('SELECT COUNT(*) FROM users')
    if cur.fetchone()[0] == 0:
        cur.execute('INSERT INTO users (username, password_hash) VALUES (?, ?)',
                    ('admin', generate_password_hash('admin123')))
    conn.commit()
    conn.close()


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


# ---------------- 服务器 CRUD ----------------

def list_servers():
    conn = get_db()
    rows = conn.execute('SELECT * FROM servers ORDER BY id').fetchall()
    conn.close()
    return [dict(r) for r in rows]


def get_server(server_id):
    conn = get_db()
    row = conn.execute('SELECT * FROM servers WHERE id = ?', (server_id,)).fetchone()
    conn.close()
    return dict(row) if row else None


def add_server(name, host, port, username, password, remark=''):
    conn = get_db()
    cur = conn.execute(
        'INSERT INTO servers (name, host, port, username, password, remark) VALUES (?,?,?,?,?,?)',
        (name, host, int(port), username, password, remark))
    conn.commit()
    sid = cur.lastrowid
    conn.close()
    return sid


def update_server(server_id, name, host, port, username, password, remark=''):
    conn = get_db()
    if password:  # 留空表示不修改密码
        conn.execute(
            'UPDATE servers SET name=?, host=?, port=?, username=?, password=?, remark=? WHERE id=?',
            (name, host, int(port), username, password, remark, server_id))
    else:
        conn.execute(
            'UPDATE servers SET name=?, host=?, port=?, username=?, remark=? WHERE id=?',
            (name, host, int(port), username, remark, server_id))
    conn.commit()
    conn.close()


def delete_server(server_id):
    conn = get_db()
    conn.execute('DELETE FROM servers WHERE id = ?', (server_id,))
    conn.commit()
    conn.close()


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
    import time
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
