(async function () {
  function rect(el) {
    if (!el) return null;
    var r = el.getBoundingClientRect();
    return { w: +r.width.toFixed(1), h: +r.height.toFixed(1) };
  }
  function measure(tag) {
    var ws = document.querySelector('.workspace');
    var po = document.querySelector('.panel-output');
    var tb = po.querySelector('.jf-toolbar');
    return JSON.stringify({
      tag: tag,
      ws: rect(ws), out: rect(po),
      editorH: (document.querySelector('.editor-wrap') || {}).offsetHeight,
      resultToolbarBtns: tb ? tb.querySelectorAll('.jf-btn').length : -1,
      docH: document.documentElement.scrollHeight,
      isInput: ws.classList.contains('is-input')
    });
  }
  var big = {};
  for (var i = 0; i < 5000; i++) big['key_' + i] = { n: i, s: '值' + i, arr: [1, 2, 3] };
  var out = [measure('empty')];
  var ta = document.querySelector('#input');
  ta.value = JSON.stringify(big);
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  await new Promise(function (r) { setTimeout(r, 300); });
  var ev = new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true });
  ta.dispatchEvent(ev);
  await new Promise(function (r) { setTimeout(r, 900); });
  out.push(measure('result'));
  var clear = document.querySelector('#btnClear');
  var clearBtns = document.querySelectorAll('.jf-toolbar .jf-btn');
  // 结果态工具条里的「清空」
  for (var k = 0; k < clearBtns.length; k++) {
    if (clearBtns[k].title && clearBtns[k].title.indexOf('清空') === 0) { clearBtns[k].click(); break; }
  }
  await new Promise(function (r) { setTimeout(r, 600); });
  out.push(measure('cleared'));
  return JSON.stringify(out);
})()
