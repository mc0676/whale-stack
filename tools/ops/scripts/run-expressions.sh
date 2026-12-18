#!/bin/bash
# 每周抽一次群里的说法，追加到日志。crontab 里挂这一行就够。
# 所有路径均可通过环境变量覆盖。
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
cd "$DSH_HOME" || exit 1
/usr/bin/node "$DSH_HOME/scripts/learn-expressions.mjs" --days 7 >> "$DSH_HOME/logs/expressions.log" 2>&1
