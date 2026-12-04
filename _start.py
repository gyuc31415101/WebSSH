"""以脱离方式启动 app.py，日志写入 server.log / server.err"""
import os
import subprocess
import sys

base = os.path.dirname(os.path.abspath(__file__))
log = open(os.path.join(base, 'server.log'), 'ab')
err = open(os.path.join(base, 'server.err'), 'ab')
p = subprocess.Popen([sys.executable, os.path.join(base, 'app.py')], cwd=base,
                     stdout=log, stderr=err,
                     creationflags=subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.DETACHED_PROCESS)
print('started pid', p.pid)
