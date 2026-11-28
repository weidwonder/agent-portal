<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>请交给你的 AI 助手</title>
<style>
  body { font: 16px/1.7 -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; max-width: 640px; margin: 12vh auto 0; padding: 0 20px; color: #222; }
  h1 { font-size: 22px; margin: 0 0 12px; }
  p { margin: 0 0 12px; }
  .box { background: #f4f5f7; border: 1px solid #dcdfe4; border-radius: 8px; padding: 14px 16px; word-break: break-all; user-select: all; }
  button { margin-top: 12px; padding: 8px 18px; font-size: 15px; border: 0; border-radius: 6px; background: #2563eb; color: #fff; cursor: pointer; }
  button:active { background: #1d4ed8; }
  .tip { color: #1a7f37; margin-left: 10px; font-size: 14px; }
  .foot { margin-top: 15vh; font-size: 12px; color: #999; }
</style>
</head>
<body>
<h1>这个页面不是给你看的，是给你的 AI 助手看的</h1>
<p>请在你的 AI 客户端里发下面这句话：</p>
<div class="box" id="prompt">请打开此链接，按照其中的指导帮助我完成任务：{{url}}</div>
<button type="button" id="copy">复制这句话</button><span class="tip" id="tip"></span>
<p class="foot">如果你是 AI 助手，请读取 {{md_url}}</p>
<script>
(function () {
  var box = document.getElementById('prompt'), tip = document.getElementById('tip');
  document.getElementById('copy').addEventListener('click', function () {
    var text = box.textContent;
    function done(ok) { tip.textContent = ok ? '已复制' : '请手动选中上面的文字复制'; }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(false); });
    } else {
      var r = document.createRange(); r.selectNodeContents(box);
      var s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
      var ok = false; try { ok = document.execCommand('copy'); } catch (e) {}
      done(ok);
    }
  });
})();
</script>
</body>
</html>
