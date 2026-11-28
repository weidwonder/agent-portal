<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>请交给你的 AI 助手</title>
<style>
  :root { --background: #f5f6f8; --foreground: #222; --card: #fff; --border: #e1e4e8; --muted: #eef0f3; --muted-foreground: #666; --primary: #222; --primary-foreground: #fff; --success: #2a9d4a; --radius: 8px; }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--background); color: var(--foreground); font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; -webkit-font-smoothing: antialiased; }
  .bar { display: flex; align-items: center; justify-content: space-between; gap: 12px; height: 52px; padding: 0 16px; background: var(--card); border-bottom: 1px solid var(--border); }
  .mono { font-family: ui-monospace, Menlo, monospace; font-size: 12.5px; font-weight: 600; word-break: break-all; }
  .page { display: flex; flex-direction: column; gap: 16px; max-width: 1180px; margin: 0 auto; padding: 16px; }
  .two { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
  .col { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
  .cap { font-size: 12px; color: var(--muted-foreground); }
  .human { display: flex; flex-direction: column; align-items: flex-start; gap: 12px; min-height: 420px; padding: 28px 24px; background: var(--card); border: 1px solid var(--border); border-radius: var(--radius); }
  h1 { font-size: 17px; margin: 0; }
  .muted { color: var(--muted-foreground); font-size: 12px; }
  .box { width: 100%; padding: 9px 12px; background: var(--muted); border-radius: 6px; word-break: break-all; user-select: all; font-family: ui-monospace, Menlo, monospace; font-size: 12.5px; }
  button { display: inline-flex; align-items: center; gap: 6px; padding: 7px 12px; font: inherit; font-size: 13px; border: 1px solid var(--primary); border-radius: 6px; background: var(--primary); color: var(--primary-foreground); cursor: pointer; }
  button:hover { opacity: .88; }
  .tip { color: var(--success); font-size: 13px; }
  .foot { margin-top: auto; font-size: 11px; color: var(--muted-foreground); }
  .doc { margin: 0; padding: 12px 14px; background: var(--card); border: 1px solid var(--border); font: 12px/1.6 ui-monospace, Menlo, monospace; white-space: pre-wrap; word-break: break-all; overflow: auto; max-height: 70vh; }
  @media (max-width: 760px) { .two { grid-template-columns: 1fr; } .human { min-height: 0; } }
</style>
</head>
<body>
<div class="bar"><span class="mono">{{url}}</span></div>
<div class="page"><div class="two">
  <div class="col">
    <div class="cap">你需要做的</div>
    <div class="human">
      <h1>这个页面不是给你看的，是给你的 AI 助手看的</h1>
      <div class="muted">请在你的 AI 客户端里发下面这句话：</div>
      <div class="box" id="prompt">请打开此链接，按照其中的指导帮助我完成任务：{{url}}</div>
      <div><button type="button" id="copy">复制这句话</button> <span class="tip" id="tip"></span></div>
      <div class="foot">如果你是 AI 助手，请读取 {{md_url}}</div>
    </div>
  </div>
  <div class="col">
    <div class="cap">AI 助手读到的内容（纯 Markdown 文本，没有任何样式）</div>
    <pre class="doc">{{md_text}}</pre>
  </div>
</div></div>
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
