#!/usr/bin/env python3
"""深大学位英语备考 App —— 本地后端（仅标准库）。
职责：托管前端静态页面、提供题库数据、代理 DeepSeek 批改主观题、读写学习进度。
只监听 127.0.0.1，数据全部存本地 data/ 目录。
"""
import json
import os
import subprocess
import sys
import urllib.request
import urllib.error
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).parent
DATA = ROOT / "data"
WEB = ROOT / "web"
CONFIG_PATH = DATA / "config.json"
PROGRESS_PATH = DATA / "progress.json"

HOST, PORT = "127.0.0.1", 8765

DEFAULT_CONFIG = {
    "base_url": "https://api.deepseek.com",
    "model": "deepseek-v4-pro",
    "api_key": "",
    "daily_new_words": 20,
}

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
}


def load_json(path, default):
    if path.exists():
        try:
            return json.loads(path.read_text("utf-8"))
        except Exception:
            return default
    return default


def save_json(path, obj):
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=1), "utf-8")


def get_config():
    cfg = dict(DEFAULT_CONFIG)
    cfg.update(load_json(CONFIG_PATH, {}))
    return cfg


# ---------- DeepSeek 批改 ----------

def call_llm(messages, json_mode=True, temperature=0.3):
    cfg = get_config()
    if not cfg.get("api_key"):
        raise RuntimeError("尚未设置 DeepSeek API key，请到「设置」页填写。")
    url = cfg["base_url"].rstrip("/") + "/chat/completions"
    body = {
        "model": cfg["model"],
        "messages": messages,
        "temperature": temperature,
    }
    if json_mode:
        body["response_format"] = {"type": "json_object"}
    req = urllib.request.Request(
        url,
        data=json.dumps(body).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer " + cfg["api_key"],
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=120) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    return data["choices"][0]["message"]["content"]


def grade_translation(payload):
    sys = (
        "你是深圳大学学位英语考试的阅卷老师，负责给『句子汉译英』评分。满分 4 分。"
        "请严格但中肯，重点看：是否准确传达中文意思、关键语法点是否正确、固定搭配/时态/语态是否到位。"
        "只返回 JSON，字段：score(0-4 的数字，可含0.5)、comment(中文点评，指出对错与原因)、"
        "correction(给出一个更地道的标准译文)。"
    )
    user = (
        f"中文原句：{payload.get('zh','')}\n"
        f"本题考点：{payload.get('point','')}\n"
        f"参考译文：{payload.get('ref','')}\n"
        f"考生译文：{payload.get('answer','')}\n"
        "请评分并点评。"
    )
    raw = call_llm([{"role": "system", "content": sys}, {"role": "user", "content": user}])
    return _safe_json(raw)


def grade_writing(payload):
    sys = (
        "你是深圳大学学位英语考试的阅卷老师，负责给『短文写作』评分。满分 20 分，"
        "从内容切题、语言准确、结构连贯三方面综合评定。"
        "只返回 JSON，字段：score(0-20 的数字)、comment(中文总评)、"
        "problems(数组，列出主要语言/结构问题，每条含错误与改正)、"
        "improved(在保留考生原意基础上给出的提升版范文，英文)。"
    )
    outline = "；".join(payload.get("outline", []))
    user = (
        f"作文题目：{payload.get('title','')}\n"
        f"提纲：{outline}\n"
        f"字数要求：不少于 {payload.get('min_words',120)} 词\n\n"
        f"考生作文：\n{payload.get('essay','')}\n\n"
        "请评分并点评。"
    )
    raw = call_llm([{"role": "system", "content": sys}, {"role": "user", "content": user}])
    return _safe_json(raw)


def _safe_json(raw):
    try:
        return json.loads(raw)
    except Exception:
        return {"raw": raw}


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
        for q in load_json(DATA / "grammar_bank.json", []):
            pool.append(q)
        for q in load_json(DATA / "grammar_gd.json", []):
            pool.append(q)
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


# ---------- HTTP ----------

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):  # 安静
        pass

    def _send(self, code, body, ctype="application/json; charset=utf-8"):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False).encode("utf-8")
        elif isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_body(self):
        n = int(self.headers.get("Content-Length", 0))
        return json.loads(self.rfile.read(n).decode("utf-8")) if n else {}

    # 静态文件
    def _serve_static(self, path):
        rel = "index.html" if path in ("/", "") else path.lstrip("/")
        fp = (WEB / rel).resolve()
        if not str(fp).startswith(str(WEB.resolve())) or not fp.is_file():
            return self._send(404, {"error": "not found"})
        ctype = MIME.get(fp.suffix, "application/octet-stream")
        self._send(200, fp.read_bytes(), ctype)

    def do_GET(self):
        p = self.path.split("?")[0]
        try:
            if p == "/api/vocab":
                return self._send(200, load_json(DATA / "vocab.json", []))
            if p == "/api/translation":
                return self._send(200, load_json(DATA / "translation.json", []))
            if p == "/api/exams":
                return self._send(200, load_json(DATA / "exams.json", []))
            if p.startswith("/api/drill/"):
                return self._send(200, drill_pool(p.rsplit("/", 1)[-1]))
            if p == "/api/progress":
                return self._send(200, load_json(PROGRESS_PATH, {}))
            if p == "/api/config":
                cfg = get_config()
                cfg["api_key"] = bool(cfg.get("api_key"))  # 不回传明文
                return self._send(200, cfg)
            return self._serve_static(p)
        except Exception as e:
            return self._send(500, {"error": str(e)})

    def do_POST(self):
        p = self.path.split("?")[0]
        try:
            body = self._read_body()
            if p == "/api/config":
                cfg = get_config()
                for k in ("base_url", "model", "daily_new_words"):
                    if k in body:
                        cfg[k] = body[k]
                if body.get("api_key"):  # 仅在传入非空时更新
                    cfg["api_key"] = body["api_key"]
                save_json(CONFIG_PATH, cfg)
                return self._send(200, {"ok": True})
            if p == "/api/progress":
                save_json(PROGRESS_PATH, body)
                return self._send(200, {"ok": True})
            if p == "/api/grade":
                kind = body.get("type")
                if kind == "translation":
                    return self._send(200, grade_translation(body))
                if kind == "writing":
                    return self._send(200, grade_writing(body))
                return self._send(400, {"error": "unknown grade type"})
            return self._send(404, {"error": "not found"})
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "ignore")
            return self._send(502, {"error": f"DeepSeek 接口错误 {e.code}", "detail": detail})
        except Exception as e:
            return self._send(500, {"error": str(e)})


def open_in_browser(url):
    """优先用 Google Chrome 打开，没装则回退到默认浏览器。"""
    if sys.platform == "darwin":
        try:
            r = subprocess.run(["open", "-a", "Google Chrome", url],
                               capture_output=True, timeout=8)
            if r.returncode == 0:
                return
        except Exception:
            pass
    try:
        webbrowser.open(url)
    except Exception:
        pass


def main():
    DATA.mkdir(exist_ok=True)
    if not CONFIG_PATH.exists():
        save_json(CONFIG_PATH, DEFAULT_CONFIG)
    srv = ThreadingHTTPServer((HOST, PORT), Handler)
    url = f"http://{HOST}:{PORT}/"
    print(f"深大学位英语备考 App 已启动： {url}")
    print("按 Ctrl+C 停止。")
    if os.environ.get("OPEN_BROWSER") == "1":
        open_in_browser(url)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止。")


if __name__ == "__main__":
    main()
