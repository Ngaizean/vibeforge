#!/bin/bash
# 网购参谋求助通知：macOS 系统通知 + 语音播报，确保用户必然注意到
# 用法: notify.sh <标题> <内容>
TITLE="${1:-网购参谋需要你}"
BODY="${2:-请在内置浏览器里完成操作}"
osascript -e "display notification \"${BODY}\" with title \"🛒 ${TITLE}\" subtitle \"ZCode 购物参谋\" sound name \"Glass\"" >/dev/null 2>&1
say -v Tingting "${TITLE}，${BODY}" >/dev/null 2>&1 &
