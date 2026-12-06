"""验证安装/启动后自动获取软件版本目录（等待后台种子线程完成）"""
import time

import app as appmod  # 导入即启动 _seed_env_catalogs 线程
import database
import env_catalog

deadline = time.time() + 150
while time.time() < deadline:
    missing = [e for e in env_catalog.LABELS if database.get_env_catalog(e) is None]
    if not missing:
        break
    time.sleep(3)

fail = 0
for e, label in env_catalog.LABELS.items():
    cat = database.get_env_catalog(e)
    if cat:
        print(f'{label:8s} OK  stable={len(cat["stable"]):2d} dev={len(cat["dev"]):2d} updated={cat["updated_at"]}')
    else:
        print(f'{label:8s} MISSING')
        fail += 1
print('missing:', fail)