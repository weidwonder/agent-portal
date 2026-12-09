#!/bin/bash
# 生成带门户图标的 terminal-notifier 副本：独立 bundle id、名称「Agent 门户」，通知左侧显示门户图标。
# 在宿主以管理员本人身份运行（不要 sudo）；Homebrew 升级 terminal-notifier 后重跑。
# 完成后把打印的路径填进 config.json 的 notify.notifier_path，再 SIGHUP 重载。
set -euo pipefail
case "$HOME" in /Users/*/.dwclaude/*|"") echo "HOME 不是真实家目录（$HOME）：请在宿主终端以本人身份运行，不要在座位或代理会话里运行"; exit 1;; esac
TN_PREFIX="$(brew --prefix terminal-notifier 2>/dev/null || true)"
SRC_APP="${TN_APP:-$TN_PREFIX/terminal-notifier.app}"
[ -d "$SRC_APP" ] || { echo "找不到 terminal-notifier.app，先 brew install terminal-notifier，或用 TN_APP=<app 路径> 指定"; exit 1; }
DIR="$(cd "$(dirname "$0")" && pwd)"
DEST_APP="$HOME/Applications/AgentPortalNotifier.app"
BUNDLE_ID=com.weidwonder.agent-portal.notifier
WORK="$HOME/Library/Caches/agent-portal-notifier-build"
rm -rf "$WORK" && mkdir -p "$WORK/AppIcon.iconset"

# 1. SVG -> 1024 PNG -> icns
qlmanage -t -s 1024 -o "$WORK" "$DIR/icon.svg" >/dev/null 2>&1
PNG="$WORK/icon.svg.png"
[ -s "$PNG" ] || { echo "图标转换失败：qlmanage 没生成 PNG"; exit 1; }
for s in 16 32 128 256 512; do
  sips -z $s $s "$PNG" --out "$WORK/AppIcon.iconset/icon_${s}x${s}.png" >/dev/null
  d=$((s*2)); sips -z $d $d "$PNG" --out "$WORK/AppIcon.iconset/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$WORK/AppIcon.iconset" -o "$WORK/AppIcon.icns"

# 2. 复制 app，改 bundle id、名称、图标
mkdir -p "$HOME/Applications"
rm -rf "$DEST_APP"
cp -R "$SRC_APP" "$DEST_APP"
cp "$WORK/AppIcon.icns" "$DEST_APP/Contents/Resources/AppIcon.icns"
PL="$DEST_APP/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier $BUNDLE_ID" "$PL"
/usr/libexec/PlistBuddy -c "Set :CFBundleName Agent 门户" "$PL"
/usr/libexec/PlistBuddy -c "Add :CFBundleDisplayName string Agent 门户" "$PL" 2>/dev/null || /usr/libexec/PlistBuddy -c "Set :CFBundleDisplayName Agent 门户" "$PL"
/usr/libexec/PlistBuddy -c "Set :CFBundleIconFile AppIcon" "$PL"

# 3. 重新自签名并登记
codesign --force --sign - "$DEST_APP"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$DEST_APP"

# 4. 用「打开应用」方式发一条，触发通知授权询问
open -n "$DEST_APP" --args -title "Agent 门户" -message "请点允许，之后门户通知用这个图标"
echo "完成：$DEST_APP/Contents/MacOS/terminal-notifier"
