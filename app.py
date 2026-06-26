#!/usr/bin/env python3
"""深大学位英语备考 App —— 本地后端（仅标准库）。
托管前端、提供题库、代理 DeepSeek 批改/出题、多用户登录与进度（按用户隔离）。
仅监听 127.0.0.1，数据全部存本地 data/。
"""
import hashlib
import json
import os
import random
import re
import secrets
import subprocess
import sys
import time
import urllib.request
import urllib.error
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).parent
DATA = ROOT / "data"
WEB = ROOT / "web"
CONFIG_PATH = DATA / "config.json"
USERS_PATH = DATA / "users.json"
PROGRESS_DIR = DATA / "progress"

HOST, PORT = "127.0.0.1", 8765
SESSIONS = {}  # token -> username（内存态，重启需重新登录）

DEFAULT_CONFIG = {
    "base_url": "https://api.deepseek.com",
    "model": "deepseek-v4-pro",
    "api_key": "",
    "daily_new_words": 20,
}
WRITING_TOPICS = [
    {"title": "On Internet", "minutes": 30, "min_words": 120, "outline": ["因特网的重要性；", "使用因特网出现的问题；", "结论。"]},
    {"title": "The Importance of Learning English", "minutes": 30, "min_words": 120, "outline": ["学习英语为什么重要；", "如何学好英语；", "你的看法。"]},
    {"title": "My View on Online Shopping", "minutes": 30, "min_words": 120, "outline": ["网购的优点；", "网购存在的问题；", "结论。"]},
    {"title": "How to Keep Healthy", "minutes": 30, "min_words": 120, "outline": ["健康的重要性；", "保持健康的方法；", "结论。"]},
]
MIME = {".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml"}


def load_json(path, default):
    if path.exists():
        try:
            return json.loads(path.read_text("utf-8"))
        except Exception:
            return default
    return default


def save_json(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=1), "utf-8")


def get_config():
    cfg = dict(DEFAULT_CONFIG)
    cfg.update(load_json(CONFIG_PATH, {}))
    return cfg


# ---------- 用户与认证 ----------

def _hash_pw(pw, salt):
    return hashlib.pbkdf2_hmac("sha256", pw.encode(), bytes.fromhex(salt), 100_000).hex()


def _make_user(username, name, pw, role="user"):
    salt = secrets.token_hex(16)
    return {"username": username, "name": name, "salt": salt, "hash": _hash_pw(pw, salt),
            "role": role, "created": int(time.time())}


def seed_admin():
    users = load_json(USERS_PATH, {})
    if not any(u.get("role") == "admin" for u in users.values()):
        users["admin"] = _make_user("admin", "管理员", "admin123", "admin")
        save_json(USERS_PATH, users)
        print("已创建管理员账号：用户名 admin / 密码 admin123（请尽快在“管理”里改密码）")


def verify(username, pw):
    u = load_json(USERS_PATH, {}).get((username or "").lower())
    if u and _hash_pw(pw, u["salt"]) == u["hash"]:
        return u
    return None


# ---------- DeepSeek ----------

def call_llm(messages, json_mode=True, temperature=0.3):
    cfg = get_config()
    if not cfg.get("api_key"):
        raise RuntimeError("尚未设置 DeepSeek API key，请管理员到「设置」页填写。")
    url = cfg["base_url"].rstrip("/") + "/chat/completions"
    body = {"model": cfg["model"], "messages": messages, "temperature": temperature}
    if json_mode:
        body["response_format"] = {"type": "json_object"}
    req = urllib.request.Request(url, data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json", "Authorization": "Bearer " + cfg["api_key"]},
                                 method="POST")
    with urllib.request.urlopen(req, timeout=120) as resp:
        return json.loads(resp.read().decode())["choices"][0]["message"]["content"]


def _safe_json(raw):
    try:
        return json.loads(raw)
    except Exception:
        return {"raw": raw}


def grade_translation(p):
    sys_m = ("你是深圳大学学位英语考试的阅卷老师，给『句子汉译英』评分，满分 4 分。严格但中肯。"
             "只返回 JSON：score(0-4 可含0.5)、comment(中文点评对错与原因)、correction(更地道的标准译文)。")
    user = f"中文原句：{p.get('zh','')}\n考点：{p.get('point','')}\n参考译文：{p.get('ref','')}\n考生译文：{p.get('answer','')}\n请评分。"
    return _safe_json(call_llm([{"role": "system", "content": sys_m}, {"role": "user", "content": user}]))


def grade_writing(p):
    sys_m = ("你是深圳大学学位英语考试阅卷老师，给『短文写作』评分，满分 20，从内容/语言/结构综合评定。"
             "只返回 JSON：score(0-20)、comment(中文总评)、problems(数组,每条含错误与改正)、improved(提升版英文范文)。")
    user = f"题目：{p.get('title','')}\n提纲：{'；'.join(p.get('outline',[]))}\n字数≥{p.get('min_words',120)}\n\n考生作文：\n{p.get('essay','')}\n请评分。"
    return _safe_json(call_llm([{"role": "system", "content": sys_m}, {"role": "user", "content": user}]))


def explain_question(p):
    sys_m = ("你是英语老师。简明解释这道单项选择题为什么选该答案：点出考点、"
             "并简要说明为何排除其他选项。中文，120 字以内。只返回 JSON：{\"explanation\":\"...\"}")
    user = f"题目：{p.get('stem','')}\n选项：{p.get('options',[])}\n正确答案：{p.get('answer','')}"
    return _safe_json(call_llm([{"role": "system", "content": sys_m}, {"role": "user", "content": user}]))


def generate_questions(p):
    topic = p.get("topic", "").strip() or "综合语法"
    n = min(int(p.get("n", 5)), 10)
    sys_m = ("你是深圳大学学位英语考试出题老师，出『词汇与语法』单项选择题（四选一）。"
             f"针对考点【{topic}】出 {n} 道考试风格的题，难度与样卷相当。"
             "只返回 JSON：{\"questions\":[{\"stem\":题干(含空格____),\"options\":[A,B,C,D 四个选项文本],"
             "\"answer\":正确选项字母(A/B/C/D),\"explanation\":中文解析}]}。")
    data = _safe_json(call_llm([{"role": "system", "content": sys_m}, {"role": "user", "content": f"考点：{topic}，出 {n} 题。"}]))
    qs = data.get("questions", []) if isinstance(data, dict) else []
    out = []
    for q in qs:
        if isinstance(q.get("options"), list) and len(q["options"]) == 4 and q.get("answer", "").upper() in "ABCD":
            out.append({"stem": q.get("stem", ""), "options": q["options"], "answer": q["answer"].upper(),
                        "explanation": q.get("explanation", ""), "tag": "AI生成 · " + topic, "source": "AI"})
    return {"questions": out}


# ---------- 题库聚合 ----------

def drill_pool(section):
    exams = load_json(DATA / "exams.json", [])
    if section == "grammar":
        pool = []
        for ex in exams:
            for q in ex.get("grammar", []):
                pool.append({**q, "source": ex["name"]})
        for q in load_json(DATA / "grammar_extra.json", []):
            pool.append({**q, "source": q.get("source", "强化练习")})
        pool += load_json(DATA / "grammar_bank.json", [])
        pool += load_json(DATA / "grammar_gd.json", [])
        return pool
    if section == "cloze":
        pool = [{**ex["cloze"], "source": ex["name"]} for ex in exams if ex.get("cloze")]
        pool += load_json(DATA / "cloze_bank.json", [])
        return pool
    if section == "reading":
        pool = []
        for ex in exams:
            for p in ex.get("reading", []):
                pool.append({**p, "source": ex["name"]})
        pool += load_json(DATA / "reading_bank.json", [])
        return pool
    return []


def all_exams():
    """样卷 + 由题库随机组装的若干套模拟卷（按序号确定性生成，便于复用）。"""
    base = load_json(DATA / "exams.json", [])
    out = [dict(ex, id=ex.get("id", "sample")) for ex in base]
    gr, cz, rd = drill_pool("grammar"), drill_pool("cloze"), drill_pool("reading")
    tr = load_json(DATA / "translation.json", [])
    if len(gr) >= 20 and cz and len(rd) >= 2 and len(tr) >= 5:
        for idx in range(3):
            rnd = random.Random(2026 + idx)
            out.append({
                "id": f"mock{idx + 1}", "name": f"模拟卷 {idx + 1}", "duration_min": 100,
                "grammar": rnd.sample(gr, 20),
                "cloze": rnd.choice(cz),
                "reading": rnd.sample(rd, 2),
                "translation": [{"zh": t["zh"], "ref": t.get("ref", ""), "point": t.get("point", "")} for t in rnd.sample(tr, 5)],
                "writing": rnd.choice(WRITING_TOPICS),
            })
    return out


# ---------- HTTP ----------

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, code, body, ctype="application/json; charset=utf-8", cookie=None):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False).encode()
        elif isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        if cookie:
            self.send_header("Set-Cookie", cookie)
        self.end_headers()
        self.wfile.write(body)

    def _body(self):
        n = int(self.headers.get("Content-Length", 0))
        return json.loads(self.rfile.read(n).decode()) if n else {}

    def _user(self):
        c = self.headers.get("Cookie", "")
        m = re.search(r"sid=([0-9a-f]+)", c)
        uname = SESSIONS.get(m.group(1)) if m else None
        return load_json(USERS_PATH, {}).get(uname) if uname else None

    def _progress_path(self, u):
        return PROGRESS_DIR / f"{u['username']}.json"

    def _static(self, path):
        rel = "index.html" if path in ("/", "") else path.lstrip("/")
        fp = (WEB / rel).resolve()
        if not str(fp).startswith(str(WEB.resolve())) or not fp.is_file():
            return self._send(404, {"error": "not found"})
        self._send(200, fp.read_bytes(), MIME.get(fp.suffix, "application/octet-stream"))

    # ---- GET ----
    def do_GET(self):
        p = self.path.split("?")[0]
        try:
            if not p.startswith("/api/"):
                return self._static(p)
            user = self._user()
            if p == "/api/auth/me":
                return self._send(200, {"name": user["name"], "username": user["username"], "role": user["role"]} if user else {"user": None})
            if not user:
                return self._send(401, {"error": "未登录"})
            if p == "/api/vocab":
                return self._send(200, load_json(DATA / "vocab.json", []))
            if p == "/api/translation":
                return self._send(200, load_json(DATA / "translation.json", []))
            if p == "/api/exams":
                return self._send(200, all_exams())
            if p.startswith("/api/drill/"):
                return self._send(200, drill_pool(p.rsplit("/", 1)[-1]))
            if p == "/api/progress":
                return self._send(200, load_json(self._progress_path(user), {}))
            if p == "/api/config":
                cfg = get_config()
                return self._send(200, {"base_url": cfg["base_url"], "model": cfg["model"],
                                        "daily_new_words": cfg["daily_new_words"], "api_key": bool(cfg["api_key"]),
                                        "is_admin": user["role"] == "admin"})
            if p == "/api/admin/users":
                if user["role"] != "admin":
                    return self._send(403, {"error": "需要管理员权限"})
                users = load_json(USERS_PATH, {})
                return self._send(200, [{"username": u["username"], "name": u["name"], "role": u["role"], "created": u["created"]} for u in users.values()])
            return self._send(404, {"error": "not found"})
        except Exception as e:
            return self._send(500, {"error": str(e)})

    # ---- POST ----
    def do_POST(self):
        p = self.path.split("?")[0]
        try:
            body = self._body()
            # 认证类无需登录
            if p == "/api/auth/register":
                return self._register(body)
            if p == "/api/auth/login":
                return self._login(body)
            if p == "/api/auth/logout":
                c = self.headers.get("Cookie", ""); m = re.search(r"sid=([0-9a-f]+)", c)
                if m:
                    SESSIONS.pop(m.group(1), None)
                return self._send(200, {"ok": True}, cookie="sid=; Path=/; Max-Age=0")
            user = self._user()
            if not user:
                return self._send(401, {"error": "未登录"})
            if p == "/api/progress":
                save_json(self._progress_path(user), body)
                return self._send(200, {"ok": True})
            if p == "/api/grade":
                k = body.get("type")
                if k == "translation":
                    return self._send(200, grade_translation(body))
                if k == "writing":
                    return self._send(200, grade_writing(body))
                return self._send(400, {"error": "unknown type"})
            if p == "/api/generate":
                return self._send(200, generate_questions(body))
            if p == "/api/explain":
                return self._send(200, explain_question(body))
            if p == "/api/config":
                if user["role"] != "admin":
                    return self._send(403, {"error": "仅管理员可修改设置"})
                cfg = get_config()
                for k in ("base_url", "model", "daily_new_words"):
                    if k in body:
                        cfg[k] = body[k]
                if body.get("api_key"):
                    cfg["api_key"] = body["api_key"]
                save_json(CONFIG_PATH, cfg)
                return self._send(200, {"ok": True})
            if p.startswith("/api/admin/"):
                return self._admin(p, body, user)
            return self._send(404, {"error": "not found"})
        except urllib.error.HTTPError as e:
            return self._send(502, {"error": f"DeepSeek 接口错误 {e.code}", "detail": e.read().decode("utf-8", "ignore")})
        except Exception as e:
            return self._send(500, {"error": str(e)})

    # ---- 认证实现 ----
    def _register(self, body):
        uname = (body.get("username") or "").strip().lower()
        name = (body.get("name") or "").strip()
        pw = body.get("password") or ""
        if not re.fullmatch(r"[a-z0-9_]{3,20}", uname):
            return self._send(400, {"error": "用户名需 3-20 位字母/数字/下划线"})
        if not name or len(pw) < 4:
            return self._send(400, {"error": "姓名不能为空，密码至少 4 位"})
        users = load_json(USERS_PATH, {})
        if uname in users:
            return self._send(409, {"error": "用户名已存在"})
        users[uname] = _make_user(uname, name, pw, "user")
        save_json(USERS_PATH, users)
        return self._set_session(users[uname])

    def _login(self, body):
        u = verify(body.get("username"), body.get("password") or "")
        if not u:
            return self._send(401, {"error": "用户名或密码错误"})
        return self._set_session(u)

    def _set_session(self, u):
        token = secrets.token_hex(16)
        SESSIONS[token] = u["username"]
        return self._send(200, {"name": u["name"], "username": u["username"], "role": u["role"]},
                          cookie=f"sid={token}; Path=/; HttpOnly; SameSite=Lax")

    def _admin(self, p, body, user):
        if user["role"] != "admin":
            return self._send(403, {"error": "需要管理员权限"})
        users = load_json(USERS_PATH, {})
        if p == "/api/admin/create":
            uname = (body.get("username") or "").strip().lower()
            if not re.fullmatch(r"[a-z0-9_]{3,20}", uname) or not (body.get("name") or "").strip() or len(body.get("password") or "") < 4:
                return self._send(400, {"error": "信息不合法"})
            if uname in users:
                return self._send(409, {"error": "用户名已存在"})
            users[uname] = _make_user(uname, body["name"].strip(), body["password"], body.get("role", "user"))
            save_json(USERS_PATH, users)
            return self._send(200, {"ok": True})
        if p == "/api/admin/reset":
            uname = (body.get("username") or "").lower()
            if uname not in users or len(body.get("password") or "") < 4:
                return self._send(400, {"error": "用户不存在或密码过短"})
            users[uname] = _make_user(uname, users[uname]["name"], body["password"], users[uname]["role"])
            save_json(USERS_PATH, users)
            return self._send(200, {"ok": True})
        if p == "/api/admin/delete":
            uname = (body.get("username") or "").lower()
            if uname == "admin":
                return self._send(400, {"error": "不能删除主管理员"})
            users.pop(uname, None)
            save_json(USERS_PATH, users)
            (PROGRESS_DIR / f"{uname}.json").unlink(missing_ok=True)
            return self._send(200, {"ok": True})
        return self._send(404, {"error": "not found"})


def open_in_browser(url):
    if sys.platform == "darwin":
        try:
            if subprocess.run(["open", "-a", "Google Chrome", url], capture_output=True, timeout=8).returncode == 0:
                return
        except Exception:
            pass
    try:
        webbrowser.open(url)
    except Exception:
        pass


def main():
    DATA.mkdir(exist_ok=True)
    PROGRESS_DIR.mkdir(exist_ok=True)
    if not CONFIG_PATH.exists():
        save_json(CONFIG_PATH, DEFAULT_CONFIG)
    seed_admin()
    srv = ThreadingHTTPServer((HOST, PORT), Handler)
    url = f"http://{HOST}:{PORT}/"
    print(f"深大学位英语备考 App 已启动： {url}\n按 Ctrl+C 停止。")
    if os.environ.get("OPEN_BROWSER") == "1":
        open_in_browser(url)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止。")


if __name__ == "__main__":
    main()
