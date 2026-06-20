#!/bin/bash
# 双击此文件即可启动备考 App（会自动打开浏览器）
cd "$(dirname "$0")"
export OPEN_BROWSER=1
exec python3 app.py
