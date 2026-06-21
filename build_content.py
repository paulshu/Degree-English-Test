#!/usr/bin/env python3
"""把参考资料里的 PDF 抽取成结构化题库 JSON。可重复运行。
目前实现：词汇表(vocab.json)。翻译/语法/试卷题库以手工校对的 JSON 维护，
见 data/ 下对应文件（质量优先，避免 PDF 抽取噪声）。
"""
import json
import re
import subprocess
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


CLOZE_HEADS = ("完形填空", "完型填空")
CLOZE_END = ("阅读理解", "翻译", "英译汉", "汉译英", "写作", "短文写作", "作文", "词汇与语法")
BLANK_RE = re.compile(r"_\s*(\d{1,3})\s*_")
CLOZE_Q_RE = re.compile(r"^\s*(\d{1,3})\s*[\.、]\s*(请选择)?")


def _region(paras, heads, ends):
    start = None
    for i, t in enumerate(paras):
        if len(t) <= 14 and any(h in t for h in heads):
            start = i + 1
            break
    if start is None:
        return []
    end = len(paras)
    for j in range(start, len(paras)):
        if len(paras[j]) <= 14 and any(h in paras[j] for h in ends):
            end = j
            break
    return paras[start:end]


def _parse_cloze(region, source):
    # 切分：题目区从第一条 "NN.请选择" / "NN." 且其后是选项 开始
    qstart = None
    for i, t in enumerate(region):
        if CLOZE_Q_RE.match(t) and BLANK_RE.search(t) is None and len(t) < 30:
            # 形如 "56.请选择" 或 "56."（短，且不是正文句）
            if "请选择" in t or i + 1 < len(region) and OPT_RE.match(region[i + 1]):
                qstart = i
                break
    if qstart is None:
        return None
    passage = "\n".join(region[:qstart]).strip()
    # 解析题目
    items, i, n = [], qstart, len(region)
    while i < n:
        qm = CLOZE_Q_RE.match(region[i])
        if not qm:
            i += 1
            continue
        num = int(qm.group(1))
        opts, answer, expl = [], None, []
        i += 1
        while i < n:
            am = ANS_RE.search(region[i])
            om = OPT_RE.match(region[i])
            if am:
                answer = am.group(1).upper(); i += 1; break
            if om:
                opts.append(om.group(2).strip()); i += 1
            elif CLOZE_Q_RE.match(region[i]):
                break
            else:
                i += 1
        while i < n and not CLOZE_Q_RE.match(region[i]):
            if "参考答案" not in region[i]:
                expl.append(region[i].strip())
            i += 1
        if answer in ("A", "B", "C", "D") and len(opts) >= 3:
            items.append({"num": num, "options": opts, "answer": answer, "explanation": " ".join(expl).strip()})
    # 用空位顺序重新编号 1..k，并把 _NN_ 换成 {{seq}}
    order = [int(x) for x in BLANK_RE.findall(passage)]
    if not order or not items:
        return None
    remap = {orig: idx + 1 for idx, orig in enumerate(order)}
    passage = BLANK_RE.sub(lambda m: "{{%d}}" % remap.get(int(m.group(1)), 0), passage)
    out_items = []
    for it in items:
        seq = remap.get(it["num"])
        if seq:
            out_items.append({"n": seq, "options": it["options"], "answer": it["answer"], "explanation": it["explanation"]})
    out_items.sort(key=lambda x: x["n"])
    if len(out_items) < 5:
        return None
    return {"passage": passage, "items": out_items, "source": source}


def build_cloze_bank():
    folders = [
        ("模拟题/开放大学全真模拟", REF / "4.模拟题/开放大学【全国版】/全真模拟题两套【有答案】"),
        ("开放大学历年真题", REF / "2.真题/2.开放大学全国版/有答案版"),
    ]
    bank, seen = [], set()
    for label, folder in folders:
        if not folder.exists():
            continue
        for fp in sorted(folder.glob("*.docx")):
            try:
                paras = _docx_paragraphs(fp)
            except Exception:
                continue
            region = _region(paras, CLOZE_HEADS, CLOZE_END)
            cz = _parse_cloze(region, label) if region else None
            if cz:
                key = cz["passage"][:40]
                if key in seen:
                    continue
                seen.add(key)
                bank.append(cz)
    out = DATA / "cloze_bank.json"
    out.write_text(json.dumps(bank, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"cloze_bank.json: {len(bank)} 篇 -> {out}")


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


# ---------- 从广东省真题 PDF 抽取阅读 + 词汇语法 ----------
GD_DIR = REF / "2.真题/1.广东省"


def _pdf_text(path):
    from pypdf import PdfReader
    return "\n".join((p.extract_text() or "") for p in PdfReader(str(path)).pages)


def _answer_map(t):
    """解析 题号->答案字母。兼容两种格式，取命中更多者：
    1) 逐题「N.【参考答案】X」（扫描 OCR 版，容忍空格）
    2) 「参考答案」标题后的紧凑键「11.B 12.C …」（文字版 PDF）"""
    a1 = {}
    for m in re.finditer(r"(\d{1,3})\s*[.．、)]\s*[【\[]?\s*参\s*考\s*答\s*案\s*[】\]]?\s*[:：]?\s*([A-D])", t):
        a1.setdefault(int(m.group(1)), m.group(2))
    a2 = {}
    am = re.search(r"参\s*考\s*答\s*案", t)
    if am:
        for m in re.finditer(r"\b(\d{1,2})\.\s*([A-D])\b", t[am.start():]):
            a2.setdefault(int(m.group(1)), m.group(2))
    return a1 if len(a1) >= len(a2) else a2


def _parse_mcqs(body, ans):
    """从一段文本中按「题号. 题干 A. B. C. D.」解析单选题（候选法，容忍换行）。"""
    cands = []
    for m in re.finditer(r"(\d{1,2})\.\s*(?=[A-Za-z“\"'])", body):
        nxt = body[m.end():m.end() + 300]
        if "A." in nxt and "B." in nxt and int(m.group(1)) in ans:
            cands.append((m.start(), m.end(), int(m.group(1))))
    out = []
    for k, (st, en, num) in enumerate(cands):
        blk = body[en: cands[k + 1][0] if k + 1 < len(cands) else len(body)]
        om = re.search(r"A\.\s*(.+?)\s+B\.\s*(.+?)\s+C\.\s*(.+?)\s+D\.\s*(.+)", blk, re.S)
        if not om:
            continue
        stem = re.sub(r"\s+", " ", blk[:om.start()]).strip()
        opts = [re.sub(r"\s+", " ", g).strip().rstrip(".") for g in om.groups()]
        # 质量护栏：选项里若混入内嵌选项标记(如 "B. ")或题号(如 "37. ")，说明题块粘连，丢弃
        merged = any(re.search(r"(^|\s)[A-D]\.\s", o) or re.search(r"\s\d{1,2}\.\s+[A-Za-z]", o) for o in opts)
        if len(stem) > 5 and all(opts) and len(opts) == 4 and not merged and max(len(o) for o in opts) < 120:
            out.append({"stem": stem, "options": opts, "answer": ans[num], "_num": num})
    return out


def _extract_exam(t, src, reading, grammar, seen_r, seen_g):
    """从单套试卷文本中抽阅读 + 词汇语法，依赖『参考答案 / Reading Comprehension /
    Vocabulary and Structure / Passage』等锚点（文字版与 OCR 版通用）。"""
    ans = _answer_map(t)
    if not ans:
        return
    s = re.search(r"Reading Comprehension", t)
    e = re.search(r"Vocabulary and Structure", t)
    if s and e:
        parts = re.split(r"Passage\s+(One|Two|Three|Four|Five)\b", t[s.end():e.start()])
        for i in range(1, len(parts), 2):
            body = parts[i + 1]
            qs = _parse_mcqs(body, ans)
            if not qs:
                continue
            first = body.find(str(qs[0]["_num"]) + ".")
            passage = re.sub(r"\s*\n\s*", " ", body[:first].strip()) if first > 0 else ""
            for q in qs:
                q.pop("_num", None)
            if len(passage) > 80 and len(qs) >= 3 and passage[:40] not in seen_r:
                seen_r.add(passage[:40])
                reading.append({"passage": passage, "questions": qs, "source": src})
    vs = re.search(r"Vocabulary and Structure", t)
    ve = re.search(r"Cloze Test|Part\s+IV", t)
    if vs and ve and ve.start() > vs.end():
        for q in _parse_mcqs(t[vs.end():ve.start()], ans):
            q.pop("_num", None)
            key = re.sub(r"\s+", "", q["stem"]).lower()[:50]
            if key not in seen_g:
                seen_g.add(key)
                grammar.append({**q, "explanation": "", "tag": "广东真题", "source": src})


# 扫描版 PDF：需安装中文识别包后（brew install tesseract-lang）才能恢复「参考答案」锚点
SCANNED = [
    ("广东真题2017", GD_DIR / "【历年真题】2017年广东学位英语水平考试真题和答案（带解析）.pdf"),
]


def _tess_has_chinese():
    try:
        r = subprocess.run(["tesseract", "--list-langs"], capture_output=True, text=True, timeout=10)
        return "chi_sim" in (r.stdout + r.stderr)  # 列表通常输出到 stderr
    except Exception:
        return False


def _ocr_pdf(path, cache_key):
    """OCR 整本 PDF（eng+chi_sim），结果缓存到 data/ocr_cache/。"""
    cache = DATA / "ocr_cache" / f"{cache_key}.txt"
    cache.parent.mkdir(parents=True, exist_ok=True)
    if cache.exists():
        return cache.read_text("utf-8")
    from pdf2image import convert_from_path
    import pytesseract
    imgs = convert_from_path(str(path), dpi=200)
    txt = "\n".join(pytesseract.image_to_string(im, lang="eng+chi_sim") for im in imgs)
    cache.write_text(txt, "utf-8")
    return txt


def build_pdf_banks():
    reading, grammar, seen_r, seen_g = [], [], set(), set()
    if GD_DIR.exists():
        for fp in sorted(GD_DIR.glob("广东省学位英语真题*.pdf")):
            year = re.search(r"\[(.*?)\]", fp.name)
            src = f"广东真题{year.group(1) if year else fp.stem}"
            try:
                _extract_exam(_pdf_text(fp), src, reading, grammar, seen_r, seen_g)
            except Exception as ex:
                print("跳过", fp.name, ex)
    # 扫描版（OCR）——仅当装了中文识别包
    if _tess_has_chinese():
        for src, fp in SCANNED:
            if fp.exists():
                try:
                    _extract_exam(_ocr_pdf(fp, src), src, reading, grammar, seen_r, seen_g)
                    print("OCR 已处理", src)
                except Exception as ex:
                    print("OCR 跳过", src, ex)
    else:
        print("提示：未检测到 tesseract 中文包，跳过扫描版 PDF。装 `brew install tesseract-lang` 后重跑可榨取 2007-2017 真题。")
    (DATA / "reading_bank.json").write_text(json.dumps(reading, ensure_ascii=False, indent=1), "utf-8")
    (DATA / "grammar_gd.json").write_text(json.dumps(grammar, ensure_ascii=False, indent=1), "utf-8")
    print(f"reading_bank.json: {len(reading)} 篇 / {sum(len(p['questions']) for p in reading)} 题")
    print(f"grammar_gd.json: {len(grammar)} 题")


if __name__ == "__main__":
    build_vocab()
    build_grammar_bank()
    build_cloze_bank()
    build_pdf_banks()
