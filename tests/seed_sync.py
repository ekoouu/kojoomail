"""给「收信同步」的真邮箱测试（tests/e2e/sync-real.js）准备邮件：直接用 IMAP 往测试账号里放。
用法：py tests/seed_sync.py <IMAP 服务器> <邮箱> <密码>
放进去的：收件箱 55 封近期邮件（比「预取最新 40 封」多）；自建文件夹 KjmSearch 里 6 封，其中一封正文带 zebraword。
"""
import imaplib
import sys
import time
from email.message import EmailMessage
from email.utils import formatdate, make_msgid

host, user, pw = sys.argv[1], sys.argv[2], sys.argv[3]


def mail(subject, body, ago):
    m = EmailMessage()
    m["From"], m["To"], m["Subject"] = "Seed Bot <seed@example.com>", user, subject
    m["Date"] = formatdate(time.time() - ago)
    m["Message-ID"] = make_msgid(domain="example.com")
    m.set_content(body)
    return m.as_bytes()


c = imaplib.IMAP4_SSL(host, 993)
c.login(user, pw)
for i in range(55):
    ago = 3600 + i * 600
    c.append("INBOX", None, imaplib.Time2Internaldate(time.time() - ago), mail(f"Bulk seed {i:02d}", f"Body of seeded mail number {i}.", ago))
c.create("KjmSearch")
for i in range(6):
    ago = 7200 + i * 600
    body = "This one mentions zebraword once." if i == 3 else f"Plain filler text {i}."
    c.append("KjmSearch", None, imaplib.Time2Internaldate(time.time() - ago), mail(f"Folder seed {i}", body, ago))
c.logout()
print("seeded")
