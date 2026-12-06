"""验证配置管理：扁平菜单 + 双 Tab + 其他配置读写"""
import app as appmod

c = appmod.app.test_client()
with c.session_transaction() as s:
    s['username'] = 'admin'

for p in ['/', '/batch', '/audit', '/backup', '/versions']:
    html = c.get(p).get_data(as_text=True)
    assert '配置管理' in html and '/versions' in html, p
    assert 'sub-menu' not in html and 'has-arrow' not in html, p
print('flat menu ok')

html = c.get('/versions').get_data(as_text=True)
assert 'cfgTab-versions' in html and 'cfgTab-general' in html
assert 'cfgPane-versions' in html and 'cfgPane-general' in html
assert '其他配置' in html and 'cfgSave()' in html and 'cfgLoad()' in html
print('tabs ok')

r = c.get('/api/settings').get_json()
assert r['ok'] and r['settings'] == {'audit_keep': 5000, 'stats_days': 7, 'session_hours': 8}, r
print('settings get ok:', r['settings'])

# 保存默认值（不改变实际行为）
r = c.post('/api/settings', json={'audit_keep': 5000, 'stats_days': 7, 'session_hours': 8}).get_json()
assert r['ok'], r
# 非法值拒绝
for bad in [{'audit_keep': 5}, {'stats_days': 999}, {'session_hours': 'abc'}, {}]:
    r = c.post('/api/settings', json=bad).get_json()
    assert not r['ok'], (bad, r)
print('settings save/validate ok')

r = c.get('/api/versions').get_json()
assert r['ok'] and len(r['envs']) == 7
print('versions api ok')