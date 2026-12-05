"""凭据加密：Fernet 对称加密。密钥优先取环境变量 WEBSSH_ENC_KEY，
否则首次启动自动生成并写入本地 webssh.key（已加入 .gitignore）。"""
import os

from cryptography.fernet import Fernet, InvalidToken

_BASE = os.path.dirname(os.path.abspath(__file__))
_KEY_PATH = os.path.join(_BASE, 'webssh.key')
ENC_PREFIX = 'enc:'


def _load_key():
    env = os.environ.get('WEBSSH_ENC_KEY', '').strip()
    if env:
        return env.encode()
    if os.path.exists(_KEY_PATH):
        with open(_KEY_PATH, 'rb') as f:
            return f.read().strip()
    key = Fernet.generate_key()
    with open(_KEY_PATH, 'wb') as f:
        f.write(key)
    return key


_fernet = Fernet(_load_key())


def encrypt(text):
    """空值原样返回；已加密内容不重复加密"""
    if not text:
        return ''
    if text.startswith(ENC_PREFIX):
        return text
    return ENC_PREFIX + _fernet.encrypt(text.encode('utf-8')).decode('ascii')


def decrypt(text):
    """兼容存量明文（无 enc: 前缀直接返回）；密钥不匹配时返回空串"""
    if not text:
        return ''
    if not text.startswith(ENC_PREFIX):
        return text
    try:
        return _fernet.decrypt(text[len(ENC_PREFIX):].encode('ascii')).decode('utf-8')
    except InvalidToken:
        return ''