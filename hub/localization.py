"""Public locale metadata and persisted preference validation."""
from datetime import timedelta, timezone
import re
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

LOCALES = (
    ("ru", "Русский"), ("en", "English"), ("ar", "العربية"),
    ("be", "Беларуская"), ("bn", "বাংলা"), ("cs", "Čeština"),
    ("da", "Dansk"), ("nl", "Nederlands"), ("fa", "فارسی"),
    ("fi", "Suomi"), ("fr", "Français"), ("de", "Deutsch"),
    ("hi", "हिन्दी"), ("hu", "Magyar"), ("id", "Bahasa Indonesia"),
    ("it", "Italiano"), ("ja", "日本語"), ("ko", "한국어"),
    ("zh-CN", "简体中文"), ("nb-NO", "Norsk bokmål"), ("pl", "Polski"),
    ("pt-BR", "Português (Brasil)"), ("es", "Español"), ("sv", "Svenska"),
    ("zh-TW", "繁體中文"), ("tr", "Türkçe"), ("uk", "Українська"),
    ("vi", "Tiếng Việt"),
)
SUPPORTED_LOCALES = tuple(code for code, _ in LOCALES)
PUBLIC_LOCALES = [{"code": code, "name": name, "direction": "rtl" if code in ("ar", "fa") else "ltr"}
                  for code, name in LOCALES]


def resolve_timezone(value):
    match = re.fullmatch(r"UTC([+-])(\d{2}):(\d{2})", value) if isinstance(value, str) else None
    if match:
        sign, hours, minutes = match.groups()
        offset = int(hours) * 60 + int(minutes)
        if int(minutes) < 60 and offset <= (840 if sign == "+" else 720):
            return timezone(timedelta(minutes=offset if sign == "+" else -offset))
        raise ValueError("Недопустимое смещение UTC")
    return ZoneInfo(value)


def timezone_preference(value):
    if value == "":
        return ""
    if not isinstance(value, str) or len(value) > 100:
        raise ValueError("Неизвестный часовой пояс")
    try:
        resolve_timezone(value)
    except (ZoneInfoNotFoundError, ValueError):
        raise ValueError("Неизвестный часовой пояс") from None
    return value
