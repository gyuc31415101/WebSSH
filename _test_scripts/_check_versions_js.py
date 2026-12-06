"""渲染 /versions 并抽取内联脚本做语法检查（node --check）"""
import re
import subprocess
import sys

import app as appmod

c = appmod.app.test_client()
with c.session_transaction() as s:
    s['username'] = 'admin'
html = c.get('/versions').get_data(as_text=True)
assert 'verAutoFetch' in html and 'verAutoPending' in html and '首次进入自动' in html
scripts = re.findall(r'<script>(.*?)</script>', html, re.S)
js = '\n'.join(scripts)
path = '_test_scripts/_versions_inline.js'
with open(path, 'w', encoding='utf-8') as f:
    f.write(js)
r = subprocess.run(['node', '--check', path], capture_output=True, text=True, shell=True)
print(r.stdout, r.stderr)
sys.exit(r.returncode)