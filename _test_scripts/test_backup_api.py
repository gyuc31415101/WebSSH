"""备份恢复 API 全流程验证（test_client 模拟登录态，不影响运行中的服务）"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import app as webssh_app
import database

c = webssh_app.app.test_client()
with c.session_transaction() as s:
    s['username'] = 'admin'

# 页面渲染
r = c.get('/backup')
assert r.status_code == 200 and '备份恢复'.encode() in r.data, '页面渲染失败'
print('page ok')

# 创建备份
r = c.post('/api/backup/create').get_json()
assert r['ok'], r
name = r['name']
print('create ok:', name)

# 列表包含新备份
r = c.get('/backup')
assert name.encode() in r.data
print('list ok')

# 下载
r = c.get(f'/api/backup/download/{name}')
assert r.status_code == 200 and r.data[:16] == b'SQLite format 3\x00', '下载内容异常'
print('download ok, bytes:', len(r.data))

# 非法文件名下载应重定向
r = c.get('/api/backup/download/..%2fwebssh.db')
assert r.status_code in (302, 404), r.status_code
print('traversal download blocked:', r.status_code)

# 恢复
r = c.post('/api/backup/restore', json={'name': name}).get_json()
assert r['ok'], r
pre = r['pre']
assert pre.endswith('_pre-restore.db')
print('restore ok, pre-backup:', pre)

# 恢复非法名
r = c.post('/api/backup/restore', json={'name': '../webssh.db'}).get_json()
assert not r['ok']
print('bad restore rejected:', r['msg'])

# 删除两份测试备份
for n in (name, pre):
    r = c.post('/api/backup/delete', json={'name': n}).get_json()
    assert r['ok'], r
print('delete ok')

# 审计记录落库
logs = database.list_audit(action='数据库备份')
assert logs['total'] >= 1
print('audit ok')

assert database.list_backups() == [], '测试备份未清理干净'
print('ALL PASSED')