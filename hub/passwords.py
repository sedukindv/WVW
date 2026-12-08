"""Verify imported Aurora hashes, then upgrade them at the next successful login."""
import base64
import hashlib
import hmac
import re
from werkzeug.security import check_password_hash


def import_aurora_hash(value):
    try:
        algorithm,n,r,p,salt,digest=value.split('$')
        if (algorithm,n,r,p)!=('scrypt','16384','8','1'):raise ValueError()
        salt=base64.b64decode(salt,validate=True);digest=base64.b64decode(digest,validate=True)
        if len(salt)!=16 or len(digest)!=32:raise ValueError()
    except (AttributeError,ValueError,TypeError):
        raise ValueError('Неподдерживаемый хеш пароля Aurora') from None
    return 'aurora_scrypt:16384:8:1$'+salt.hex()+'$'+digest.hex()


def verify_password(stored,supplied):
    if not isinstance(stored,str) or not isinstance(supplied,str) or len(supplied)>512:return False
    if not stored.startswith('aurora_scrypt:'):
        try:return check_password_hash(stored,supplied)
        except (ValueError,TypeError):return False
    if not re.fullmatch(r'aurora_scrypt:16384:8:1\$[a-f0-9]{32}\$[a-f0-9]{64}',stored):return False
    _,salt,digest=stored.split('$')
    actual=hashlib.scrypt(supplied.encode('utf-8'),salt=bytes.fromhex(salt),n=16384,r=8,p=1,dklen=32)
    return hmac.compare_digest(actual,bytes.fromhex(digest))
