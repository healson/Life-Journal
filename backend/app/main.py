import os
import re
from datetime import datetime, timedelta, timezone

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from sqlalchemy import or_, text

from . import auth as auth_mod
from .auto_backup import start_backup_thread
from .database import Base, SessionLocal, engine
from .models import JournalEntry, User
from .routers import ai, auth, backup, entries, settings, todos, upload

# 建表
Base.metadata.create_all(bind=engine)


def _ensure_columns():
    """轻量迁移：create_all 只会新建缺失的表，不会给已存在的旧表补列。
    升级后旧库缺少新列时，启动前需补上，否则查询会抛 no such column，导致容器崩溃(502)。
    注意：SQLite 的 ALTER TABLE 只能添加 nullable 列，新列必须允许为空。"""
    if engine.dialect.name != "sqlite":
        return
    with engine.connect() as conn:
        cols = {row["name"] for row in conn.execute(text("PRAGMA table_info(users)")).mappings()}
        if cols and "is_admin" not in cols:
            conn.execute(text("ALTER TABLE users ADD COLUMN is_admin BOOLEAN NOT NULL DEFAULT 0"))
            conn.commit()
        cols = {row["name"] for row in conn.execute(text("PRAGMA table_info(journal_entries)")).mappings()}
        if cols and "lock_password_hash" not in cols:
            conn.execute(text("ALTER TABLE journal_entries ADD COLUMN lock_password_hash VARCHAR(255)"))
            conn.commit()


_ensure_columns()


_TAG_RE = re.compile(r"<[^>]*>")
_MD_RE = re.compile(r"[#*`>\-_!()\[\]]")
_NL_RE = re.compile(r"\n+")
# 内嵌 base64 图片：混进纯文本既无法搜索，又会把 plain_text 撑到数百 KB
_B64_IMG_RE = re.compile(r"data:image/[\w.+-]+;base64,[A-Za-z0-9+/=]+")


def _to_plain(md: str) -> str:
    """与前端 plainText() 一致的 Markdown → 纯文本转换。"""
    text = _B64_IMG_RE.sub("", md)
    text = _TAG_RE.sub("", text)
    text = _MD_RE.sub("", text)
    text = _NL_RE.sub(" ", text)
    return text.strip()


def _backfill_plain_text():
    """一次性数据修复：历史日记保存时前端未写入 plain_text，启动时补算，
    保证刷新页面后按内容关键词搜索可用。幂等，仅处理缺失的记录。"""
    db = SessionLocal()
    try:
        rows = (
            db.query(JournalEntry)
            .filter(
                or_(
                    JournalEntry.plain_text == "",
                    JournalEntry.plain_text.is_(None),
                ),
                JournalEntry.content != "",
            )
            .all()
        )
        for e in rows:
            e.plain_text = _to_plain(e.content)
        if rows:
            db.commit()
    finally:
        db.close()


def _backfill_plain_base64():
    """一次性数据修复：历史 plain_text 里混进了内嵌 base64 图片数据（单篇可达 600KB+），
    既让列表响应暴增，也无法用于搜索。按 content 重算为不含图片数据的纯文本。
    幂等，仅处理仍含有 base64 的记录。"""
    db = SessionLocal()
    try:
        rows = db.query(JournalEntry).filter(JournalEntry.plain_text.contains("base64,")).all()
        for e in rows:
            e.plain_text = _to_plain(e.content or "")
        if rows:
            db.commit()
    finally:
        db.close()


def _backfill_date():
    """一次性数据修复：部分创建路径未传 date，导致落库为 NULL，
    AI 检索与日历按日期过滤时这批日记被漏掉（前端列表按 createdAt 展示看不出异常）。
    用 created_at（UTC）换算为用户本地（+8）日期回填。幂等，仅处理 date 为 NULL 的记录。"""
    db = SessionLocal()
    try:
        rows = db.query(JournalEntry).filter(JournalEntry.date.is_(None)).all()
        for e in rows:
            created = e.created_at
            if created is None:
                continue
            if isinstance(created, str):
                created = datetime.fromisoformat(created)
            if created.tzinfo is None:
                created = created.replace(tzinfo=timezone.utc)
            e.date = (created + timedelta(hours=8)).strftime("%Y-%m-%d")
        if rows:
            db.commit()
    finally:
        db.close()


_backfill_plain_text()
_backfill_plain_base64()
_backfill_date()
# 自动定时备份：回填完成后启动，备份的是修复后的数据
start_backup_thread()


def _bootstrap_admin():
    """确保至少存在一个管理员：若没有，提升最早创建的用户为管理员。"""
    db = SessionLocal()
    try:
        if db.query(User).filter(User.is_admin == True).count() == 0:
            first = db.query(User).order_by(User.id).first()
            if first is not None:
                first.is_admin = True
                db.commit()
    finally:
        db.close()


_bootstrap_admin()


def _bootstrap_admin_password():
    """恢复入口：通过环境变量为某个账号强制设置密码并设为管理员。
    用于升级后旧账号没有可登录密码的情况（例如旧版 default 账号无后端密码）。
    设置 BOOTSTRAP_ADMIN_USERNAME=default 与 BOOTSTRAP_ADMIN_PASSWORD=新密码，
    在 .env 或 docker-compose environment 中启用一次，登录成功后建议移除。
    若该用户不存在则自动创建。"""
    username = os.environ.get("BOOTSTRAP_ADMIN_USERNAME")
    password = os.environ.get("BOOTSTRAP_ADMIN_PASSWORD")
    if not username or not password:
        return
    db = SessionLocal()
    try:
        user = auth_mod.get_user_by_username(db, username)
        if user is None:
            user = User(username=username, is_admin=True)
            db.add(user)
        user.hashed_password = auth_mod.hash_password(password)
        user.is_admin = True
        db.commit()
    finally:
        db.close()


_bootstrap_admin_password()

app = FastAPI(title="人生记趣录 API", version="1.1.0")

# 列表接口会一次性返回全部日记全文（百篇量级时原始响应 1.7MB+），
# 手机 WiFi 传输与 WebView 解析都很慢。文本类 JSON 压缩率极高（约 5:1），
# 开启 gzip 后登录后的数据加载体积大幅下降。必须加在 CORS 之前注册，
# 让 CORS 处于最外层，否则 304/错误响应会缺 CORS 头。
app.add_middleware(GZipMiddleware, minimum_size=1000)

# 允许前端（含 vite dev server 5173）跨域访问
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        # APK 内页面从本地 assets 加载，origin 固定为 appassets 域名
        "https://appassets.androidplatform.net",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    # WebView 从 https 页面请求 http 私网地址时，Chrome 可能先发私网访问预检
    allow_private_network=True,
    # 预检结果缓存 1 小时：APK 内嵌页面跨域，否则每个带 Authorization 的请求都先发一次 OPTIONS
    max_age=3600,
)

app.include_router(auth.router)
app.include_router(entries.router)
app.include_router(todos.router)
app.include_router(backup.router)
app.include_router(upload.router)
app.include_router(ai.router)
app.include_router(settings.router)


@app.get("/api/health")
def health():
    return {"status": "ok"}