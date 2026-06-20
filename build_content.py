#!/usr/bin/env python3
"""把参考资料里的 PDF 抽取成结构化题库 JSON。可重复运行。
目前实现：词汇表(vocab.json)。翻译/语法/试卷题库以手工校对的 JSON 维护，
见 data/ 下对应文件（质量优先，避免 PDF 抽取噪声）。
"""
import json
import re
from pathlib import Path

ROOT = Path(__file__).parent
REF = ROOT / "参考英语资料" / "【学位英语】【2026直播】"
DATA = ROOT / "data"
DATA.mkdir(exist_ok=True)

CJK = re.compile(r"[一-鿿]")
BRACKETS = "([（【"


def split_entry(head: str, meaning: str):
    """拆出 word / pos / meaning。
    'alter v.' -> ('alter','v.')；专有名词 'the Pacific Ocean' -> 整体作 word；
    用法括号如 '(to)' 归入 meaning。"""
    head = re.sub(r"\s+\.", ".", head).strip()  # 'vt .' -> 'vt.'
    # 把 head 里的括号用法移到释义里（如 resistant a. (to) -> 释义前缀）
    bidx = next((i for i, c in enumerate(head) if c in BRACKETS), -1)
    if bidx != -1:
        meaning = (head[bidx:].strip() + " " + meaning).strip()
        head = head[:bidx].strip()
    tokens = head.split()
    if not tokens:
        return "", "", meaning
    if head[:4].lower() == "the ":  # 专有名词（四大洋）
        return head, "", meaning
    word = tokens[0]
    pos = " ".join(tokens[1:]).strip()
    pos = pos.replace("vat.", "vt.")  # 源文件笔误
    return word, pos, meaning


def build_vocab():
    from pypdf import PdfReader

    pdf = REF / "1.学位英语单词.pdf"
    reader = PdfReader(str(pdf))
    text = "\n".join(p.extract_text() for p in reader.pages)

    entries, seen = [], set()
    for line in text.splitlines():
        m = re.match(r"^\s*(\d+)\.\s*(.+?)\s*$", line)
        if not m:
            continue
        body = m.group(2)
        cjk = CJK.search(body)
        if not cjk:
            continue
        head = body[: cjk.start()].strip()
        meaning = body[cjk.start():].strip()
        word, pos, meaning = split_entry(head, meaning)
        if not word or not re.match(r"^[A-Za-z]", word):
            continue
        key = word.lower()
        if key in seen:  # 去重（源文件有重复编号）
            continue
        seen.add(key)
        entries.append({"id": len(entries) + 1, "word": word, "pos": pos, "meaning": meaning})

    out = DATA / "vocab.json"
    out.write_text(json.dumps(entries, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"vocab.json: {len(entries)} 词 -> {out}")


# ---------- 从 docx 抽取「词汇与语法」单选题 ----------
GRAMMAR_HEADS = ("词汇与语法", "词汇和语法", "语法与词汇", "语法和词汇")
NEXT_HEADS = ("完形填空", "完型填空", "阅读理解", "英译汉", "汉译英", "翻译",
              "写作", "短文写作", "作文", "补全对话", "交际用语")
OPT_RE = re.compile(r"^[\s\.]*([A-Da-d])\s*[\.、)]\s*(.+)$")
ANS_RE = re.compile(r"参考答案\s*[:：]?\s*([A-Da-d])")
QNUM_RE = re.compile(r"^\s*(\d{1,3})[\.、]\s*(.*)$")


def _docx_paragraphs(path):
    import docx
    return [p.text.strip() for p in docx.Document(str(path)).paragraphs if p.text.strip()]


def _grammar_region(paras):
    """截取「词汇与语法」到下一节标题之间的段落。"""
    start = None
    for i, t in enumerate(paras):
        if len(t) <= 12 and any(h in t for h in GRAMMAR_HEADS):
            start = i + 1
            break
    if start is None:
        return []
    end = len(paras)
    for j in range(start, len(paras)):
        t = paras[j]
        if len(t) <= 12 and any(h in t for h in NEXT_HEADS):
            end = j
            break
    return paras[start:end]


def _parse_grammar_block(region, source):
    """把一段落序列解析成单选题列表。"""
    items, i, n = [], 0, len(region)
    while i < n:
        m = QNUM_RE.match(region[i])
        if not m:
            i += 1
            continue
        stem_parts = [m.group(2).strip()] if m.group(2).strip() else []
        opts, answer, expl = [], None, []
        i += 1
        # 收集选项
        while i < n:
            om = OPT_RE.match(region[i])
            am = ANS_RE.search(region[i])
            if am:
                answer = am.group(1).upper()
                i += 1
                break
            if om:
                opts.append(om.group(2).strip())
                i += 1
            elif QNUM_RE.match(region[i]):
                break  # 没答案就遇到下一题
            else:
                if not opts:  # 选项前的内容并入题干（跨段题干）
                    stem_parts.append(region[i].strip())
                i += 1
        # 收集解析（到下一题号或下一选项为止）
        while i < n and not QNUM_RE.match(region[i]) and not OPT_RE.match(region[i]):
            if "参考答案" not in region[i]:
                expl.append(region[i].strip())
            i += 1
        stem = " ".join(stem_parts).strip()
        if answer in ("A", "B", "C", "D") and len(opts) == 4 and len(stem) > 6:
            items.append({
                "stem": stem, "options": opts, "answer": answer,
                "explanation": " ".join(expl).strip(), "tag": "真题/模拟", "source": source,
            })
    return items


def build_grammar_bank():
    sources = [
        ("模拟题/开放大学全真模拟", REF / "4.模拟题/开放大学【全国版】/全真模拟题两套【有答案】"),
        ("开放大学历年真题", REF / "2.真题/2.开放大学全国版/有答案版"),
    ]
    seen, bank = set(), []
    for label, folder in sources:
        if not folder.exists():
            continue
        for fp in sorted(folder.glob("*.docx")):
            try:
                paras = _docx_paragraphs(fp)
            except Exception as e:
                print("跳过", fp.name, e)
                continue
            region = _grammar_region(paras)
            for q in _parse_grammar_block(region, label):
                key = re.sub(r"\s+", "", q["stem"]).lower()[:60]
                if key in seen:
                    continue
                seen.add(key)
                bank.append(q)
    out = DATA / "grammar_bank.json"
    out.write_text(json.dumps(bank, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"grammar_bank.json: {len(bank)} 题 -> {out}")


if __name__ == "__main__":
    build_vocab()
    build_grammar_bank()
