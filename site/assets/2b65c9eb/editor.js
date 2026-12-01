/**
 * 「粘贴 JSON 格式化」独立页。
 *
 * 定位：扩展原本只能格式化「网页上的 JSON」，用户从聊天记录、日志、终端里
 * 复制出来的 JSON 没有地方贴。本页补上这条入口。
 *
 * 复用 src/content/viewer.js（该模块不依赖任何 chrome.* API），
 * 本文件只负责：输入 → 防抖 → 解析 → 渲染 → 动效 → 设置同步。
 */
(function () {
  'use strict';

  var NS = globalThis.__EDGE_JSON_FORMATTER__;
  if (!NS || !NS.createViewer) return;

  /**
   * 是否运行在扩展环境里。
   * 本页同时支持「直接在普通浏览器里打开」——方便调样式、也方便不装扩展先看效果，
   * 所以所有 chrome.* 调用都要先过这道判断（viewer.js / json-parser.js 本身不碰 chrome）。
   */
  var HAS_EXT = typeof chrome !== 'undefined' &&
    !!chrome.runtime && !!chrome.runtime.id;

  var $ = function (id) { return document.getElementById(id); };

  var inputEl = $('input');
  var rawViewEl = $('rawView');
  var rawSizerEl = $('rawSizer');
  var rawContentEl = $('rawContent');
  var viewerHost = $('viewer');
  var welcomeEl = $('welcome');
  var statsEl = $('stats');
  var fileInfoEl = $('fileInfo');
  var msgEl = $('msg');
  var pillEl = $('statusPill');
  var pillTextEl = $('pillText');
  var panelInput = $('panelInput');
  /** 顶栏主题按钮（三档循环：跟随系统 → 浅色 → 深色，见 editor.html） */
  var btnThemeAuto = $('btnThemeAuto');
  /** 主题档位循环顺序与文案（顶栏按钮 / 设置面板共用一套） */
  var THEME_ORDER = ['auto', 'light', 'dark'];
  var THEME_LABEL = { auto: '跟随系统', light: '浅色', dark: '深色' };

  /** 输入变化后自动格式化的防抖间隔 */
  var DEBOUNCE_MS = 220;

  /**
   * 大输入阈值（字符数）。超过此值的文本不再写回 <textarea> ——
   * 浏览器对超长文本节点做布局/绘制会阻塞主线程数秒（粘贴 11MB JSON 实测
   * textarea 重排 + 同步格式化叠加导致 7~11 秒无响应），这是「Ctrl+V 卡顿很久」
   * 的真正根因。改用「内存文本源 + 虚拟滚动只读原文视图」：原文完整可见、逐行可查，
   * 但只渲染可视区域，20MB 内也不卡；格式化结果照常进右侧树（查看器已分批渲染）。
   */
  var BIG_INPUT_THRESHOLD = 512 * 1024; // 512 KB

  /* ---------------- 入场动效参数 ---------------- */

  /** 最多对前多少行做错落延迟；更多的行在首屏之外，没必要等 */
  var STAGGER_ROWS = 40;
  /** 相邻两行的延迟（ms） */
  var STAGGER_STEP = 11;
  /** 单行动画时长（ms），需与 CSS 中 rowIn 的时长保持一致 */
  var ROW_DURATION = 420;

  var SAMPLE = [
    '{',
    '  "code": "0",',
    '  "msg": "success",',
    '  "data": {',
    '    "orderId": "600653836507516928",',
    '    "amount": 128.5,',
    '    "paid": true,',
    '    "refunded": null,',
    '    "tags": ["vip", "2026-09"],',
    '    "buyer": {',
    '      "id": 10086,',
    '      "nickname": "张三",',
    '      "remark": "带\\"引号\\"、制表符\\\\t 和换行的备注"',
    '    },',
    '    "items": [',
    '      { "sku": "A-1", "name": "机械键盘", "qty": 1, "price": 399 },',
    '      { "sku": "B-2", "name": "显示器支架", "qty": 2, "price": 89 }',
    '    ]',
    '  },',
    '  "ts": 1784173433013',
    '}'
  ].join('\n');

  var settings = Object.assign({}, NS.DEFAULTS);
  var viewer = null;
  var debounceTimer = null;
  var animTimer = null;
  var lastRendered = null;
  /** 内存文本源：小输入与 textarea 同步；大输入只存这里，不写回 textarea */
  var sourceText = '';
  /** 本次输入事件的来源，决定要不要播放入场动效：'paste' | 'drop' | 'typing' */
  var inputKind = 'typing';

  /* ---------------- 状态显示 ---------------- */

  function setPill(kind, text) {
    pillEl.className = 'pill' + (kind ? ' ' + kind : '');
    pillTextEl.textContent = text;
  }

  function setMessage(text, kind) {
    msgEl.textContent = text || '';
    msgEl.className = 'msg' + (kind ? ' ' + kind : '');
    // 大文档模式会把完整说明挂在 title 上；换了文案就清掉，免得残留旧提示
    msgEl.title = '';
  }

  function formatBytes(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function updateStats() {
    var chars = sourceText.length;
    if (!chars) {
      statsEl.textContent = '0 字符';
      return;
    }
    statsEl.textContent = chars.toLocaleString('zh-CN') + ' 字符 · ' + formatBytes(chars);
  }

  /* ---------------- 大输入：虚拟滚动只读原文视图 ---------------- */

  /** 原文视图行高（px），需与 editor.css 中 .raw-line 的 height/line-height 一致 */
  var RAW_LINE_H = 24;
  /** 每行在 sourceText 里的起始偏移；rawLineOffsets[i] 是第 i 行的起点 */
  var rawLineOffsets = [];
  var rawLineCount = 0;

  function buildLineIndex(text) {
    var offsets = [0];
    var i = 0;
    while (true) {
      i = text.indexOf('\n', i);
      if (i === -1) break;
      offsets.push(i + 1);
      i++;
    }
    return offsets;
  }

  function rawLineText(i) {
    var start = rawLineOffsets[i];
    var end = (i + 1 < rawLineCount) ? rawLineOffsets[i + 1] - 1 : sourceText.length;
    if (end > start && sourceText.charCodeAt(end - 1) === 13) end--; // 去掉 \r（CRLF）
    return sourceText.slice(start, end);
  }

  function padLeft(n, width) {
    var s = String(n);
    while (s.length < width) s = ' ' + s;
    return s;
  }

  /**
   * 原文片段 → span，按「水平窗口」切分。
   *
   * 背景：压缩 / 转义后，整个文档是一行几 MB 的超长文本。如果整行塞进一个
   * 文本节点，浏览器的文本 shaping 是超线性成本直接假死；如果按 512 字符无脑
   * 切块，12MB 会切出 2 万多个 DOM 节点，反而更慢（那次就是切太碎翻车的）。
   * 正确做法是「窗口化」：只渲染 scrollLeft 附近一段（左右各留 RAW_WINDOW
   * 字符缓冲），两侧用省略号占位提示，滚动时重渲染窗口。DOM 节点数恒定，
   * 与行有多长无关。
   */
  var RAW_WINDOW = 4000;
  var rawScrollLeft = 0;

  function rawTextSpan(text) {
    var span = el('span', 'raw-tx');
    if (text.length <= RAW_WINDOW * 2) {
      span.textContent = text;               // 短行：整行一个节点
      return span;
    }
    var start = Math.max(0, rawScrollLeft - RAW_WINDOW);
    var end = Math.min(text.length, start + RAW_WINDOW * 2);
    if (start > 0) span.appendChild(el('span', 'raw-hint', '…'));
    span.appendChild(document.createTextNode(text.slice(start, end)));
    if (end < text.length) span.appendChild(el('span', 'raw-hint', '…'));
    return span;
  }

  /** 载入大文本：建行索引 + 渲染可视区。行索引用 indexOf 逐行推进，O(行数) 而非逐字符。 */
  function showRawView() {
    rawLineOffsets = buildLineIndex(sourceText);
    rawLineCount = rawLineOffsets.length;
    rawSizerEl.style.height = (rawLineCount * RAW_LINE_H) + 'px';
    rawViewEl.scrollTop = 0;
    renderRawVisible();
  }

  function hideRawView() {
    rawViewEl.hidden = true;
    rawContentEl.textContent = '';
    rawSizerEl.style.height = '1px';
    rawLineOffsets = [];
    rawLineCount = 0;
  }

  /** 只渲染可视区内的行（上下各多留 30/60 行缓冲，滚动时不露白） */
  function renderRawVisible() {
    var viewportH = rawViewEl.clientHeight || 400;
    var start = Math.max(0, Math.floor(rawViewEl.scrollTop / RAW_LINE_H) - 30);
    var visible = Math.ceil(viewportH / RAW_LINE_H);
    var end = Math.min(rawLineCount, start + visible + 60);

    rawScrollLeft = rawViewEl.scrollLeft;
    rawContentEl.style.transform = 'translateY(' + (start * RAW_LINE_H) + 'px)';
    var digits = String(rawLineCount).length;
    var frag = document.createDocumentFragment();
    for (var i = start; i < end; i++) {
      var line = el('div', 'raw-line');
      line.appendChild(el('span', 'raw-ln', padLeft(i + 1, digits)));
      line.appendChild(rawTextSpan(rawLineText(i)));
      frag.appendChild(line);
    }
    rawContentEl.textContent = '';
    rawContentEl.appendChild(frag);
  }

  /**
   * 统一入口：设置输入文本，并按体积决定走「可编辑 textarea」还是
   * 「虚拟滚动只读原文视图」。大文本绝不进原生 textarea。
   * @param {string} text 新文本
   */
  function setInputText(text) {
    sourceText = text;
    if (text.length > BIG_INPUT_THRESHOLD) {
      inputEl.hidden = true;
      rawViewEl.hidden = false;
      showRawView();
    } else {
      inputEl.hidden = false;
      hideRawView();
      inputEl.value = text;
    }
    updateStats();
    // 顶栏「编辑」钮的禁用态跟着内容走：init 时它是禁用的（空文档），
    // 之后所有「内容到达」的路径都必须补刷一次，否则粘贴/示例/拖文件之后
    // 按钮还停在禁用态——而 setEditMode 自己只被点击触发，不会自愈。
    syncEditButton();
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  /* ---------------- 查看器 ---------------- */

  function viewerOptions() {
    return Object.assign({}, settings, {
      interactive: true,
      /* 允许树视图就地编辑（双击键名 / 值）。只在这里打开：宿主网页上的浮层是
         一份只读快照，改了也无处可写，那边保持只读。 */
      editable: true,
      // 独立页没有「宿主网页」，不需要还原/关闭按钮
      onRestore: null,
      onClose: null,
      /* 树视图就地编辑（双击键名 / 值）提交后的回写口。
         注意这里必须**同时**做两件事：把新文本落回左栏（唯一真源），
         以及让树自己按新文本重解析一次 —— 树 → 文本 → 树，只有这一条路径，
         不允许出现「树改了、文本没改」的第二份状态。 */
      onEdit: function (text, meta) {
        syncFromRight(text, 'tree', meta && meta.path);
        if (viewer) viewer.setText(text, { keepScroll: true });
      },
      /* 树工具条上的「编辑」按钮已下线（2026-10-19）：进 / 出编辑只走顶栏
         「编辑 ⇄ 完成编辑」钮（setEditMode 双向切换），右栏不再放第二个入口。 */
      onThemeChange: function (resolved, raw) {
        // 让主题作用到整个页面（顶栏 / 输入面板 / 背景），而不是只有右侧查看器。
        // resolved 是「auto」折算后的实际主题（light|dark），raw 是用户选的档位。
        applyPageTheme(resolved);
        // 大文档视图是独立的 CM 实例，主题要单独推给它
        if (bigView) bigView.setOptions({ dark: resolved === 'dark' });
        syncBigToolbar();
      },
      onSettingsChange: function (patch) {
        Object.assign(settings, patch);
        NS.saveSettings(patch);
        // viewer 工具条改主题档位时，本页不会经过 applySettingsToViewer，
        // 顶栏「跟随系统」的选中态要在这里补一次刷新
        if (patch.theme) syncThemeAutoButton();
      },
      /* 单面板合并（1.1.17）：输入态的 转义 / 去转义 / 示例 / 清空 在格式化后
         （结果态）也要可用 —— 输入面板此时是隐藏的，这几个动作经 extraButtons
         注进树工具条，与 搜索/行号 同一行排开。闭包引用的都是本文件提升的
         具名函数，创建时机无碍。 */
      extraButtons: [
        { label: '转义', title: '转义：把整段文本变成一个带引号的 JSON 字符串（引号变 \\"、换行变 \\n）',
          onClick: function () { applyXform('escape'); } },
        { label: '去转义', title: '去转义：剥掉一层 JSON 字符串包装，还原成原始文本',
          onClick: function () { applyXform('unescape'); } },
        /* 结果态「压缩」= 视图切换而非文本变换（1.1.18 用户定稿）：点击把结果面板
           切成单行紧凑文本（复制/下载拿到的也是压缩文本），再点一次回树视图。
           树视图对空白不敏感，压缩前后的树长得一模一样 —— 这正是 1.1.17 首版
           「压缩没效果」观感的根源，不能在结果态再走 applyXform。 */
        { label: '压缩', title: '压缩视图：把结果面板切换为单行紧凑文本；再点一次回到树视图',
          onClick: function (btn) {
            if (!viewer) return;
            var mode = viewer.getState().outMode === 'compact' ? 'pretty' : 'compact';
            viewer.setOutputMode(mode);
            if (btn) btn.classList.toggle('jf-btn-on', mode === 'compact');
          } },
        { label: '示例', title: '载入示例数据', onClick: function () { loadSample(); } },
        { label: '清空', title: '清空输入与结果，回到输入视图', onClick: function () { clearAll(); } }
      ]
    });
  }

  function ensureViewer() {
    if (!viewer) viewer = NS.createViewer(viewerHost, viewerOptions());
    return viewer;
  }

  function showOutput(show, keepPanel) {
    if (!show) {
      viewerHost.hidden = true;
      bigHost.hidden = true;
      welcomeEl.hidden = false;
    } else {
      welcomeEl.hidden = true;
      /* 面板同一时刻只能有一个宿主：大文档宿主还开着（CodeMirror）就留给它，
         否则把树视图揭出来。两个宿主是互斥的，写成赋值而不是
         「bigHost 可见就直接 return」—— 后者一旦碰上「大宿主还开着、但这一轮该走
         树视图」的顺序，viewerHost 就永远揭不开，右栏一片空白（真实踩过）。 */
      viewerHost.hidden = !bigHost.hidden;
    }
    /* 单面板互斥：.is-input = 输入面板在前台。隐藏侧用 visibility（布局尺寸
       还在），后台渲染的查看器 / 编辑器照样能量尺寸。
       keepPanel=true（打字路径）：只渲染不切换，输入面板留在前台。 */
    if (!keepPanel && workspaceEl) workspaceEl.classList.toggle('is-input', !show);
    syncPanelButton();
  }

  /* ---------------- 树视图状态带 → 面板状态带（镜像） ----------------

     树视图（viewer.js）自带一条 .jf-status，内容是「路径 + N 个节点 · 深度 · 源码大小」。
     本页的 .panel-foot 里也有状态胶囊，两条叠在右栏底部会白占一行，而且左栏只有一条，
     左右两栏高度就不相等（实测右栏底部 77px vs 左栏 34px）。

     处理办法：用 CSS 隐掉 .jf-status，把它的文字镜像到状态带的 #viewInfo 里，
     于是左右两栏都只剩一条 34px 的状态带，节点统计也没有丢。
     路径的复制入口不受影响——树里每一行的键名点击即可复制该行路径。 */

  var viewInfoEl = $('viewInfo');
  /** 上一次镜像的文字，避免 MutationObserver 反复写同一个值 */
  var infoText = '';
  /** 当前被观察的 .jf-status 节点 */
  var statusNode = null;
  var statusObs = null;

  function pushViewInfo() {
    if (!viewInfoEl) return;
    var t = statusNode ? (statusNode.textContent || '').replace(/\s+/g, ' ').trim() : '';
    if (t === infoText) return;
    infoText = t;
    viewInfoEl.textContent = t;
    viewInfoEl.title = t;
  }

  /**
   * 找到当前的 .jf-status 并挂上观察。查看器每次重建都会产生新的 .jf-status 节点，
   * 所以这里做「节点身份」比较：还是同一个就直接返回，不做任何多余工作。
   * 观察范围只到 .jf-status 这一层，不观察整棵树 —— 大 JSON 建行时会产生几万条
   * mutation 记录，全量观察会白白拖慢渲染。
   */
  function attachStatusMirror() {
    var node = viewerHost.querySelector('.jf-status');
    if (node === statusNode) { pushViewInfo(); return; }
    if (statusObs) { statusObs.disconnect(); statusObs = null; }
    statusNode = node;
    // 找不到节点时不要先把 infoText 置空（同 clearViewInfo 里的坑），
    // 直接交给 pushViewInfo 去算：'' !== 旧值 才会真的写 DOM。
    if (!node) { pushViewInfo(); return; }
    if (typeof MutationObserver === 'function') {
      statusObs = new MutationObserver(pushViewInfo);
      statusObs.observe(node, { childList: true, subtree: true, characterData: true });
    }
    pushViewInfo();
  }

  /** 输出区换用别的视图（大文档 / 欢迎页）时，清掉树视图的统计文字。

      注意不要把 infoText 先置空再调 pushViewInfo：pushViewInfo 靠
      「算出来的文字 === infoText」判断是否需要写 DOM，先置空会让它认为
      「没变化」而直接 return，DOM 里那段文字就永远清不掉了。 */
  function clearViewInfo() {
    statusNode = null;
    if (statusObs) { statusObs.disconnect(); statusObs = null; }
    pushViewInfo();
  }

  // .jf-root 被整体替换时（查看器重建）重新找一次 .jf-status。
  // 只观察 #viewer 的直接子节点，开销可忽略。
  if (typeof MutationObserver === 'function') {
    new MutationObserver(attachStatusMirror).observe(viewerHost, { childList: true });
  }

  /* ---------------- 大文档视图（CodeMirror 6 虚拟化） ---------------- */

  var bigHost = $('bigView');
  var bigView = null;
  /** 编辑模式（CodeMirror 虚拟化视图）可用时，自动格式化的体积上限放宽到 64MB
      （虚拟化渲染与行数无关）；查看模式走树视图，用 settings.maxAutoSize 当上限。 */
  var BIG_AUTO_MAX = 64 * 1024 * 1024;

  function resolvedTheme() {
    var t = settings.theme;
    if (t === 'auto') {
      t = (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
        ? 'dark' : 'light';
    }
    return t;
  }

  /**
   * 自动格式化的体积上限。查看模式走树视图，用 settings.maxAutoSize（默认 20MB，
   * 树视图一节点一行 DOM，再大就卡）当上限；编辑模式走 CodeMirror 虚拟化视图，
   * 放宽到 64MB（虚拟化渲染与行数无关）。
   */
  function autoSizeLimit() {
    if (editMode) {
      return Math.max(settings.maxAutoSize, BIG_AUTO_MAX);
    }
    return settings.maxAutoSize;
  }

  function ensureBigView() {
    if (!bigView) {
      bigView = NS.createBigView(bigHost, {
        indent: numberOr(settings.indent, 2),
        wrap: !!settings.wrap,
        fontSize: numberOr(settings.fontSize, 14),
        lineNumbers: !!settings.lineNumbers,
        dark: resolvedTheme() === 'dark',
        // 编辑模式：CodeMirror 直接当编辑器用，每次改动把全文抛回来
        editable: editMode,
        onChange: function (text) { syncFromRight(text, 'text'); }
      });
    }
    return bigView;
  }

  function hideBigView() {
    bigHost.hidden = true;
    // 工具条是可选装饰：宿主里没这个节点也不能连累正文渲染
    // （曾经就因为它是 null，这里一抛异常，整段格式化结果都不显示）
    if (bigToolbarEl) bigToolbarEl.hidden = true;
  }

  /* ---------------- 查看 / 编辑模式 ----------------
   *
   * 「可编辑」在这个工具里是两层，缺一层都不完整：
   *
   *   1) 树视图就地编辑（viewer.js）：双击键名 / 值直接改。
   *      快，但一次只能动一个字段 —— 对应「看着这一行，改这一个值」。
   *   2) 编辑模式（本文件 + bigview.js）：整块右栏换成可编辑的格式化文本。
   *      增删节点、重排、整段替换都行，带撤销重做 —— 对应「我要改结构」。
   *
   * 两者共用同一条回写通道 syncFromRight()：右侧永远只产出**全文**，
   * 落回左栏之后左栏仍是唯一真源。右栏从不持有第二份「未同步的数据」。
   */
  var editMode = false;
  /** 回写左栏的防抖句柄 */
  var rightTimer = null;
  var btnEdit = $('btnEdit');
  var editLabelEl = $('editLabel');

  /** 右侧内容的防抖时长：大文本要把左侧虚拟原文视图整篇重建，得等久一点 */
  function rightWriteDelay(len) {
    return len > BIG_INPUT_THRESHOLD ? 700 : 180;
  }

  function syncEditButton() {
    if (!btnEdit) return;
    btnEdit.setAttribute('aria-pressed', editMode ? 'true' : 'false');
    btnEdit.classList.toggle('is-on', editMode);
    if (editLabelEl) editLabelEl.textContent = editMode ? '完成编辑' : '编辑';
    btnEdit.title = editMode
      ? '退出编辑模式，回到只读查看（内容已同步到左侧）'
      : '在右侧直接编辑格式化后的 JSON；也可以直接双击树里的键名或值就地改';
    btnEdit.disabled = !sourceText;
  }

  /**
   * 右栏产出了新的全文 → 回写到左栏。这是两个可编辑入口唯一的出口。
   *
   * 刻意不派发 input 事件（直接写 textarea.value 不会触发 input），
   * 所以天然没有「右改左、左改右」的回环。
   *
   * @param {string} text 右栏的当前全文
   * @param {string} origin 'tree' | 'text' | 'format'
   * @param {string} [detail] 路径之类的上下文，用于提示文案
   */
  function syncFromRight(text, origin, detail) {
    if (typeof text !== 'string' || text === sourceText) return;
    sourceText = text;
    lastRendered = text;
    updateStats();
    syncEditButton();

    if (rightTimer) clearTimeout(rightTimer);
    var len = sourceText.length;
    rightTimer = setTimeout(function () {
      rightTimer = null;
      var t = sourceText;
      if (t.length > BIG_INPUT_THRESHOLD) {
        /* 超大文本：左栏是「虚拟原文视图」，重建一次行索引是 O(n)。
           每敲一个键都重建会把主线程吃光，所以这里只更新内存源与状态，
           退出编辑模式 / 按 Ctrl+Enter 时再做一次全量同步。 */
        inputEl.hidden = true;
        rawViewEl.hidden = false;
        updateStats();
      } else {
        setInputText(t);
      }
      reportEditValidity(t, detail);
    }, rightWriteDelay(len));

    if (len <= BIG_INPUT_THRESHOLD) {
      setPill('is-busy', editMode ? '编辑中' : '同步中');
      setMessage(detail ? '已修改 ' + detail + ' · 左侧同步中…' : '右侧改动正在同步到左侧…');
    }
  }

  /**
   * 右侧内容的合法性反馈。
   * 关键：**绝不重渲染右栏** —— 用户还在里面打字，重建 EditorView 会把光标、
   * 折叠态、滚动位置一起丢掉，那就是「打一个字母跳一次」的经典毛病。
   */
  function reportEditValidity(text, detail) {
    var prefix = detail ? '已修改 ' + detail + ' · ' : '';
    var bigNote = text.length > BIG_INPUT_THRESHOLD
      ? '（超长文本左侧未实时回填，退出编辑后同步）' : '左侧已同步';
    try {
      JSON.parse(text);
      setPill('is-ok', editMode ? '编辑中' : '已同步');
      setMessage(prefix + bigNote, 'ok');
    } catch (err) {
      var at = parseErrorPos(text, err);
      setPill('is-err', '格式有误');
      setMessage(prefix + 'JSON 语法错误：第 ' + at.line + ' 行，第 ' + at.column + ' 列', 'err');
    }
  }

  /** 从 JSON.parse 的报错里还原行列（新引擎直接给 line/column，旧引擎只给 position） */
  function parseErrorPos(text, err) {
    var msg = String((err && err.message) || '');
    var m = /line (\d+) column (\d+)/i.exec(msg);
    if (m) return { line: parseInt(m[1], 10), column: parseInt(m[2], 10) };
    var p = /position (\d+)/i.exec(msg);
    if (!p) return { line: 1, column: 1 };
    var pos = Math.min(parseInt(p[1], 10), text.length);
    var line = 1;
    var last = 0;
    for (var i = 0; i < pos; i++) {
      if (text.charCodeAt(i) === 10) { line++; last = i + 1; }
    }
    return { line: line, column: pos - last + 1 };
  }

  /**
   * 切换查看 / 编辑。
   * 进编辑一律走 CodeMirror —— 只有它是「既能改结构、又扛得住大文档」的视图
   * （虚拟化 + 撤销重做 + 折叠，且本工具已经为它付过打包与调试成本）。
   */
  function setEditMode(on) {
    on = !!on;
    if (on === editMode) return;
    if (on && !sourceText.trim()) {
      setMessage('先粘一段 JSON 再进入编辑', 'err');
      return;
    }
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    editMode = on;
    document.body.classList.toggle('is-editing', on);
    syncEditButton();

    if (on) {
      /* CodeMirror 在结果面板里：若用户此刻停在输入面板，先切过去，
         否则编辑器在 visibility:hidden 里取不到焦点也看不见 */
      showOutput(true);
      var bv = ensureBigView();
      doFormatBig(sourceText);
      bv.setOptions({ editable: true });
      syncBigToolbar();
      bv.focus();
      return;
    }

    // 退出：先把「超长文本只更新内存源」那份差额补回左栏，再回到只读视图
    if (bigView) bigView.setOptions({ editable: false });
    setInputText(sourceText);
    format(false, false, true);
    syncEditButton();
  }

  /* ---------------- 编辑模式（CodeMirror）的工具条 ----------------
   * bigview.js 只把 CodeMirror 放进宿主，自己不建任何 DOM；树视图那条工具条又随
   * #viewer 一起被 hidden。于是「编辑模式」下复制 / 下载 / 搜索 / 折叠全都点不到
   * —— 这里补一条与编辑器配套的工具条，按钮直连 bigview 的公开 API，配色沿用
   * 树视图那一套 --jf-* token（见 viewer.js 的 .jf-bigtoolbar）。
   * 注意：查看模式已统一走树视图（含大 JSON），不再有「全文视图」切换，
   * 所以这条工具条只在编辑模式（顶栏「编辑」）下出现。
   */
  var bigToolbarEl = $('bigToolbar');
  var bt = {};

  function btBtn(label, icon, title, handler, variant) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'jf-btn' + (variant ? ' jf-' + variant : '');
    b.title = title || label || '';
    if (icon && NS.jfIcon) {
      var ic = NS.jfIcon(icon);
      if (ic) b.appendChild(ic);
    }
    if (label) {
      var sp = document.createElement('span');
      sp.textContent = label;
      b.__jfLabel = sp;
      b.appendChild(sp);
    }
    b.addEventListener('click', handler);
    return b;
  }

  function setBtLabel(btn, text) {
    if (btn && btn.__jfLabel) btn.__jfLabel.textContent = text;
  }

  function buildBigToolbar() {
    if (!bigToolbarEl || bigToolbarEl.childNodes.length) return;

    bt.search = btBtn('搜索', null, '在结果里查找（Ctrl+F）', function () {
      if (bigView) { bigView.openSearch(); bigView.focus(); }
    }, 'btn-solid');
    bigToolbarEl.appendChild(bt.search);

    // 折叠态由按钮自己记；换文档时在 doFormatBig 里复位
    bt.fold = btBtn('折叠全部', null, '把可折叠的层级全部收起来', function () {
      if (!bigView) return;
      bt.folded = !bt.folded;
      if (bt.folded) bigView.foldAll();
      else bigView.unfoldAll();
      syncBigToolbar();
    }, 'btn-solid');
    bigToolbarEl.appendChild(bt.fold);

    bt.lineno = btBtn('行号', null, '', function () {
      settings.lineNumbers = !settings.lineNumbers;
      NS.saveSettings({ lineNumbers: settings.lineNumbers });
      applySettingsToViewer();
    }, 'btn-solid');
    bigToolbarEl.appendChild(bt.lineno);

    bt.wrap = btBtn('折行', null, '', function () {
      settings.wrap = !settings.wrap;
      NS.saveSettings({ wrap: settings.wrap });
      applySettingsToViewer();
    }, 'btn-solid');
    bigToolbarEl.appendChild(bt.wrap);

    /* 主题循环钮与「美化 / 压缩」输出切换钮已按「功能精简」下线（2026-10-19）：
       主题档位统一走顶栏右上角那枚三档循环钮（跟随系统 / 浅色 / 深色），
       右栏输出恒为美化（缩进展开），要单行文本用左栏「压缩」按钮
       （对源文本做压缩，回灌后重新排版）。
       bigView.format(indent, compact) 的压缩能力保留在 API 里，只是不再放入口。 */

    var sp = document.createElement('div');
    sp.className = 'jf-spacer';
    bigToolbarEl.appendChild(sp);

    bt.copy = btBtn('复制', 'copy', '复制全部结果', function () {
      var t = bigView ? bigView.getText() : '';
      copyText(t, '已复制 ' + formatBytes(t.length));
    }, 'btn-primary');
    bigToolbarEl.appendChild(bt.copy);

    bt.download = btBtn('下载', 'download', '下载为 .json 文件', function () {
      downloadText(bigView ? bigView.getText() : '',
                   (settings.fileNamePrefix || 'data') + '.json');
    }, 'btn-outline');
    bigToolbarEl.appendChild(bt.download);

    syncBigToolbar();
  }

  /** 刷新大文档工具条的文案、选中态与主题属性 */
  function syncBigToolbar() {
    if (!bigToolbarEl) return;
    bigToolbarEl.setAttribute('data-theme', resolvedTheme() === 'dark' ? 'dark' : 'light');
    if (bt.fold) {
      setBtLabel(bt.fold, bt.folded ? '展开全部' : '折叠全部');
      bt.fold.title = bt.folded ? '把折叠的层级全部展开' : '把可折叠的层级全部收起来';
    }
    if (bt.lineno) {
      bt.lineno.classList.toggle('jf-btn-on', !!settings.lineNumbers);
      bt.lineno.title = '显示行号：' + (settings.lineNumbers ? '已开启' : '已关闭') + '（点击切换）';
    }
    if (bt.wrap) {
      bt.wrap.classList.toggle('jf-btn-on', !!settings.wrap);
      bt.wrap.title = '自动折行：' + (settings.wrap ? '已开启' : '已关闭（超宽可横向滚动）') + '（点击切换）';
    }
  }

  /** 大文档排版完成后刷新底部状态；换文档 / 改设置会改行数，所以要能单独调用 */
  function refreshBigStatus() {
    if (!bigView) return;
    var st = bigView.getState();
    if (st.editable) {
      // 编辑模式：状态带讲「能怎么改」，不讲行数耗时 —— 那些数每敲一个字就变
      setPill('is-ok', '编辑中');
      setMessage('可直接修改 · 左侧实时同步 · Ctrl+Z 撤销 / Ctrl+F 搜索', 'ok');
      return;
    }
    setPill('is-ok', st.exact ? '格式化成功' : '格式化成功（原文保真）');
    setMessage('大文档模式 · ' + st.rows.toLocaleString('zh-CN') + ' 行 · ' +
               st.elapsed + 'ms · 虚拟化渲染', 'ok');
  }

  /** 复制到剪贴板：navigator.clipboard 失败时退回 textarea + execCommand */
  function copyText(text, okMessage) {
    if (!text) { setMessage('没有可复制的内容', 'err'); return; }
    var done = function () { setMessage(okMessage || '已复制', 'ok'); };
    var fallback = function () {
      try {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.top = '-1000px';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        done();
      } catch (e) {
        setMessage('复制失败，请手动选择文本', 'err');
      }
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, fallback);
    } else {
      fallback();
    }
  }

  function downloadText(text, name) {
    if (!text) { setMessage('没有可下载的内容', 'err'); return; }
    try {
      var blob = new Blob([text], { type: 'application/json;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = name;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 3000);
      setMessage('已开始下载 ' + name, 'ok');
    } catch (e) {
      setMessage('下载失败', 'err');
    }
  }

  function doFormatBig(text) {
    // 先让宿主可见、并切到「单栏 + 收窄」布局，再创建 CodeMirror ——
    // CM 会量可视区尺寸，在 display:none 或半宽状态下建实例会量错。
    viewerHost.hidden = true;
    clearViewInfo();
    welcomeEl.hidden = true;
    bigHost.hidden = false;
    buildBigToolbar();
    if (bigToolbarEl) bigToolbarEl.hidden = false;
    bt.folded = false;
    syncBigToolbar();

    var bv = ensureBigView();
    // 排版是同步的：29MB 压缩 JSON → 约 700ms（原生） / 1.2s（保真路径）。
    // 先让浏览器把「解析中…」画出来再开工，否则用户会看到界面卡住不动。
    var run = function () {
      var ok = bv.setText(text);
      var st = bv.getState();
      if (!ok) {
        setPill('is-err', '格式有误');
        setMessage(st.error || '内容不是合法 JSON', 'err');
      } else {
        // 底部状态带只留最要紧的三个数：行数 / 耗时 / 渲染方式（见 refreshBigStatus）。
        // 完整说明放进 title —— 长文案换行会把底部撑成两排，白占 JSON 的高度。
        refreshBigStatus();
        msgEl.title = '虚拟化渲染：只绘制视口附近的行，' + st.rows.toLocaleString('zh-CN') +
                      ' 行也能立刻出现、滚动流畅；支持折叠、搜索、行号与括号匹配';
      }
      updateStats();
    };

    setPill('is-busy', '解析中…');
    setMessage('大文档模式 · 正在排版 ' + formatBytes(text.length) + '…');
    // rAF 之后再做重活，保证「解析中…」这一帧真的被画出来
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
    else setTimeout(run, 0);
  }

  function numberOr(v, fallback) {
    var n = parseInt(v, 10);
    return isNaN(n) ? fallback : n;
  }

  /* ---------------- 入场动效 ---------------- */

  function playEnterAnimation() {
    var rows = viewerHost.querySelectorAll('.jf-row');
    var limit = Math.min(rows.length, STAGGER_ROWS);
    for (var i = 0; i < limit; i++) {
      rows[i].style.animationDelay = (i * STAGGER_STEP) + 'ms';
    }

    // 只加不清。
    // 之前是「remove → 逼一次重排 → add」，目的只是让动画能重新触发；但那一瞬间
    // 所有行会从 opacity:1 掉回基态再跳到 opacity:0，观感就是整块内容闪一下。
    // 实际上 format() 每次都会重建 .jf-row（render 重跑），新元素天然会从
    // 0% 关键帧开始播；所以只补一个「没开就开」的判断就够了。
    // 注意：折叠/展开不会走到这里，所以那些内部重渲染不会跟着播动画。
    viewerHost.classList.add('is-fresh');

    if (animTimer) clearTimeout(animTimer);
    var total = limit * STAGGER_STEP + ROW_DURATION + 120;
    animTimer = setTimeout(function () {
      animTimer = null;
      viewerHost.classList.remove('is-fresh');
    }, total);
  }

  /* ---------------- 格式化 ---------------- */

  function format(force, animate, reveal) {
    var text = sourceText;

    if (!text.trim()) {
      lastRendered = null;
      if (viewer) showOutput(false);
      clearViewInfo();
      setPill('', '就绪');
      setMessage('');
      return;
    }

    // 超大内容不自动渲染，避免刚载入就把页面卡住
    if (!force && text.length > autoSizeLimit()) {
      setPill('is-err', '内容过大');
      setMessage('超过自动格式化上限 ' + formatBytes(autoSizeLimit()) +
                 '，按 Ctrl+Enter 强制格式化');
      return;
    }

    /* reveal=false（连续打字）：内容照常渲染，但面板留在输入侧 ——
       否则每 220ms 防抖一到就把用户从输入框拽到树视图，字都打不下去。
       结果面板此时是 visibility:hidden（布局尺寸还在），查看器照常量尺寸；
       用户点顶栏「结果」或按 Ctrl+Enter 时会以 reveal=true 重走一遍并切过去。 */
    hideBigView();
    showOutput(true, reveal === false);

    /* 编辑模式：右栏必须留在 CodeMirror 里 —— 这时候重新渲染树视图，
       用户正在敲的那些字会连同光标一起消失。 */
    if (editMode) {
      lastRendered = text;
      doFormatBig(text);
      return;
    }

    /* 查看模式一律走树视图（含大 JSON）：树视图惰性展开，默认只展开前几层，
       深层不物化，几十 MB 也能跟上；超过上限（settings.maxAutoSize）由
       autoSizeLimit() 提前拦下，提示用户按 Ctrl+Enter 强制或进编辑模式。 */

    var v = ensureViewer();

    var changed = text !== lastRendered;
    lastRendered = text;

    doFormat(v, text, animate, changed);
  }

  function doFormat(v, text, animate, changed) {
    var ok = v.setText(text);
    if (ok) {
      var st = v.getState();
      setPill('is-ok', st.lenient ? '宽松解析成功' : '格式化成功');
      setMessage(st.lenient ? '已容忍注释 / 单引号 / 尾随逗号 / 裸键名' : '', st.lenient ? 'ok' : '');
      if (animate && changed) playEnterAnimation();
    } else {
      setPill('is-err', '格式有误');
      setMessage('右栏已标出出错的行号、列号与位置', 'err');
    }
    // 渲染完成后把树视图状态带的文字镜像到面板状态带（节点数 / 深度 / 源码大小）
    attachStatusMirror();
  }

  function scheduleFormat(fast) {
    updateStats();
    // 超大内容：同步给出「内容过大」提示，不要等 220ms 防抖的 setTimeout——
    // 那会被浏览器后续的重排推迟，用户看到的反馈就延迟了数秒。
    if (sourceText.length > autoSizeLimit()) {
      setPill('is-err', '内容过大');
      setMessage('超过自动格式化上限 ' + formatBytes(autoSizeLimit()) +
                 '，按 Ctrl+Enter 强制格式化');
      if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
      return;
    }
    // 解析状态只体现在状态胶囊上。不要在这里给面板加 class，
    // 否则连续输入时 220ms 防抖会让面板反复亮灭（就是「窗口闪动」的来源之一）。
    setPill('is-busy', '解析中…');
    if (debounceTimer) clearTimeout(debounceTimer);
    // fast=true（粘贴 / 拖入大文本）：防抖是给「连续打字」用的，
    // 一次性灌进来的大文本不会再有后续输入，220ms 纯属白等。
    // 用 setTimeout(0) 而不是同步调 format：先让浏览器把原文视图画出来，
    // 用户立刻能看到内容进去，右侧树随后跟上。
    debounceTimer = setTimeout(function () {
      debounceTimer = null;
      /* 第三个参数 = 是否切到结果面板：整块粘贴 / 拖入立即切过去，
         逐字打字留在输入侧（见 format() 内注释） */
      format(false, inputKind !== 'typing', inputKind !== 'typing');
      inputKind = 'typing';
    }, fast ? 0 : DEBOUNCE_MS);
  }

  function formatNow() {
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    updateStats();
    /* Ctrl+Enter / 按钮 / 粘贴大文本：显式要求查看结果，切到结果面板 */
    format(true, inputKind !== 'typing', true);
    inputKind = 'typing';
  }

  /* ---------------- 输入事件 ---------------- */

  inputEl.addEventListener('input', function (e) {
    // 大输入模式下 textarea 已被隐藏，不会有 input 事件；正常路径下
    // 直接读 textarea 的值作为内存源（小文本，实时编辑）。
    sourceText = inputEl.value;
    syncEditButton();             // 有内容了，「编辑」钮就该亮起来
    if (e && e.inputType === 'insertFromPaste') inputKind = 'paste';
    scheduleFormat();
  });

  // 拦截粘贴：剪贴板文本超过阈值时不写回 textarea（避免浏览器渲染超长文本
  // 卡死主线程），而是直接存内存源并进入大输入模式。这是「粘贴大 JSON 不卡」
  // 的关键——文本从剪贴板读进来后，不再经过 textarea 这道昂贵的渲染。
  // 挂在 document 上而非 textarea：大输入模式下 textarea 被隐藏，焦点会落到
  // body，粘贴事件只会冒泡到 document；这里统一兜底，用户能直接再粘一份替换。
  document.addEventListener('paste', function (e) {
    var cd = e.clipboardData || window.clipboardData;
    var text = cd && cd.getData ? cd.getData('text/plain') : '';
    if (!text || text.length <= BIG_INPUT_THRESHOLD) return; // 小文本走 textarea 默认路径
    e.preventDefault();                 // 阻止浏览器把大文本塞进 textarea
    setInputText(text);
    inputKind = 'paste';
    scheduleFormat(true);               // 大文本粘贴不需要防抖，立即格式化
  });

  // 虚拟原文视图：滚动与尺寸变化时重渲染可视区
  rawViewEl.addEventListener('scroll', renderRawVisible, { passive: true });
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(function () {
      if (!rawViewEl.hidden) renderRawVisible();
    }).observe(rawViewEl);
  }

  inputEl.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      formatNow();
    }
  });

  /* ---------------- 拖入文件 ----------------
     输入栏可能被用户收起（.is-solo），所以拖放不能只绑在它上面，
     否则「收起输入栏后拖文件进去」会没反应。两条面板都接。 */

  var dropZones = [panelInput, $('panelOutput')].filter(Boolean);

  dropZones.forEach(function (zone) {
    ['dragenter', 'dragover'].forEach(function (type) {
      zone.addEventListener(type, function (e) {
        e.preventDefault();
        zone.classList.add('is-dragover');
      });
    });

    ['dragleave', 'drop'].forEach(function (type) {
      zone.addEventListener(type, function (e) {
        e.preventDefault();
        if (type === 'dragleave' && zone.contains(e.relatedTarget)) return;
        zone.classList.remove('is-dragover');
      });
    });

    zone.addEventListener('drop', function (e) {
      var file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () {
        var text = String(reader.result || '');
        setInputText(text);
        fileInfoEl.textContent = file.name + ' · ' + formatBytes(file.size);
        inputKind = 'drop';
        setMessage('已读入 ' + file.name, 'ok');
        formatNow();
      };
      reader.onerror = function () {
        setPill('is-err', '读取失败');
        setMessage('无法读取文件：' + file.name, 'err');
      };
      reader.readAsText(file, 'utf-8');
    });
  });

  /* ---------------- 按钮 ---------------- */

  /* 示例 / 清空有两个入口：输入面板头部（输入态）+ 树工具条 extraButtons（结果态，
     单面板合并后输入面板被藏起来，这几个动作仍要可用），逻辑抽成具名函数共用。 */
  function loadSample() {
    setInputText(SAMPLE);
    fileInfoEl.textContent = '';
    inputKind = 'drop';   // 视作一次整块替换，播放动效
    setMessage('已载入示例数据', 'ok');
    formatNow();
  }

  $('btnSample').addEventListener('click', loadSample);

  function clearAll() {
    sourceText = '';
    inputEl.value = '';
    inputEl.hidden = false;
    hideRawView();
    fileInfoEl.textContent = '';
    lastRendered = null;
    updateStats();
    // 清空即离开编辑模式：不给「空文档还停在编辑器里」这种状态留口子
    editMode = false;
    syncEditButton();
    if (viewer) showOutput(false);
    if (bigHost) bigHost.hidden = true;
    if (bigToolbarEl) bigToolbarEl.hidden = true;
    if (viewer && viewer.getState().outMode !== 'pretty') viewer.setOutputMode('pretty');
    setPill('', '就绪');
    setMessage('');
    inputEl.focus();
  }

  $('btnClear').addEventListener('click', clearAll);

  // 设置页只在扩展环境里存在；脱离扩展时干脆把按钮藏掉，免得点了没反应
  var btnOptions = $('btnOptions');
  if (HAS_EXT) {
    btnOptions.addEventListener('click', function () {
      if (chrome.runtime.openOptionsPage) chrome.runtime.openOptionsPage();
    });
  } else if (btnOptions) {
    btnOptions.hidden = true;
  }

  /* 顶栏的「编辑 / 完成编辑」。
     为什么放在顶栏而不是右栏工具条里：右栏此刻可能是树视图（工具条由
     viewer.js 建）、也可能是 CodeMirror（工具条是 #bigToolbar），
     放顶栏就只有一份、两种视图下都在、位置也不会跳。 */
  if (btnEdit) {
    btnEdit.addEventListener('click', function () { setEditMode(!editMode); });
  }
  // 没有内容时「编辑」不可点：进去也是空编辑器
  syncEditButton();

  /* ---------------- 输入转换工具 ----------------
   * 三个功能全部是 O(n) 单遍处理，不做 JSON.parse / stringify 整棵树
   * （压缩尤其如此：直接对原文做空白/注释剥离，大整数精度原样保留，
   * 宽松写法——单引号、注释、尾随逗号——也不会出错）。
   * 结果统一走 setInputText：大文本自动切虚拟原文视图，不卡 textarea。
   *
   * 按钮与功能一一对应、不再「自动识别方向」：转义、去转义各一枚，
   * 压缩一枚。原「中文⇄U」双向钮已下线（要 \uXXXX 形态可先转义再手动替换）。
   */

  // 转义：整段文本变成一个带引号的 JSON 字符串（native stringify，O(n)）
  function escapeJson(text) {
    return JSON.stringify(text);
  }

  // 去除转义：剥掉一层 JSON 字符串包装。失败返回 null（调用方提示）。
  function unescapeJson(text) {
    var t = text.replace(/^\uFEFF/, '').trim();
    if (!t) return null;
    // 标准形态：整体就是一个带引号的 JSON 字符串
    try {
      var v = JSON.parse(t);
      if (typeof v === 'string') return v;
    } catch (e) { /* 落到下面的兜底 */ }
    // 兜底：用户手动删过外层引号，内容还是 \" 转义形态 → 补一对引号再解
    if (/^[\[{]/.test(t)) return null; // 看着就是未转义的 JSON，没有可去的转义
    try {
      var v2 = JSON.parse('"' + t + '"');
      if (typeof v2 === 'string') return v2;
    } catch (e2) { /* 忽略 */ }
    return null;
  }

  /** Uint16Array 前 len 个码元 → 字符串。分块 fromCharCode，避免超长参数列表爆栈 */
  function charCodesToString(buf, len) {
    var CHUNK = 8192;
    var out = [];
    for (var i = 0; i < len; i += CHUNK) {
      var end = Math.min(i + CHUNK, len);
      out.push(String.fromCharCode.apply(null, buf.subarray(i, end)));
    }
    return out.join('');
  }

  // 压缩：单遍扫描，字符串原样保留（不解析内容），剥掉字符串外的空白与注释。
  // 相比 JSON.parse+stringify 的优势：大整数精度不丢、宽松写法不报错、更快。
  //
  // 性能要点：输出一定不长于输入（只删字符），所以一次性分配 Uint16Array 当写指针，
  // 比旧实现「push 上百万个分片再 join」快得多——11MB 美化过的 JSON 里空白成片出现，
  // 旧写法会攒出上百万个 JS 小字符串，光分配和 join 就要一两秒。
  function minifyJsonText(src) {
    var n = src.length;
    var buf = new Uint16Array(n);
    var w = 0;
    var i = 0;
    while (i < n) {
      var c = src.charCodeAt(i);
      if (c === 34 /* " */ || c === 39 /* ' */) {
        // 字符串整体搬运（宽松写法支持单引号），内部空白不动
        var j = i + 1;
        while (j < n) {
          var cj = src.charCodeAt(j);
          if (cj === 92 /* \ */) { j += 2; continue; }
          j++;
          if (cj === c) break;
        }
        if (j > n) j = n;
        while (i < j) buf[w++] = src.charCodeAt(i++);
        continue;
      }
      if (c === 47 /* / */) {
        var nx = src.charCodeAt(i + 1);
        if (nx === 47) {                  // 行注释 → 一个空格占位
          var k = src.indexOf('\n', i);
          i = k < 0 ? n : k;
          buf[w++] = 32;
          continue;
        }
        if (nx === 42) {                  // 块注释 → 一个空格占位
          var k2 = src.indexOf('*/', i + 2);
          i = k2 < 0 ? n : k2 + 2;
          buf[w++] = 32;
          continue;
        }
      }
      if (c === 32 || c === 9 || c === 10 || c === 13) { i++; continue; } // 空白
      buf[w++] = c;
      i++;
    }
    return charCodesToString(buf, w);
  }

  var XFORMS = {
    escape:      { fn: escapeJson,  label: '转义' },
    unescape:    { fn: unescapeJson, label: '去转义' },
    minify:      { fn: minifyJsonText, label: '压缩' }
  };

  function applyXform(kind) {
    var spec = XFORMS[kind];
    if (!spec) return;
    var text = sourceText;
    if (!text) { setMessage('输入为空，没有可转换的内容', 'err'); return; }
    var t0 = performance.now ? performance.now() : Date.now();
    var out;
    try {
      out = spec.fn(text);
    } catch (err) {
      setMessage(spec.label + '失败：' + err.message, 'err');
      return;
    }
    if (out == null) {
      setMessage(spec.label + '：内容不是转义后的 JSON 字符串，无转义可去', 'err');
      return;
    }
    if (out === text) {
      setMessage(spec.label + '：转换后内容未变化', 'ok');
      return;
    }
    setInputText(out);
    inputKind = 'drop'; // 视作整块替换
    var ms = Math.round((performance.now ? performance.now() : Date.now()) - t0);
    /* 转义 / 去转义是对**输入原文**的文本变换，结果态入口（extraButtons）点击后
       必须切回输入视图让用户看见结果 —— 树视图对引号/空白形态不敏感，留在结果态
       看起来就像「没效果」（1.1.17 首版回归的教训）。结果树的渲染照常在后台完成，
       复制/下载拿到的都是新内容；想看结构 Ctrl+Enter 或点顶栏「查看结果」。
       （结果态的「压缩」按钮不走这里：那是结果面板的压缩视图切换，见 viewerOptions。） */
    format(true, false, false);
    inputKind = 'typing';
    if (workspaceEl) workspaceEl.classList.add('is-input');
    syncPanelButton();
    setMessage(spec.label + '完成 · ' + formatBytes(out.length) + ' · ' + ms + 'ms', 'ok');
  }

  /* 转义 / 去转义：两枚独立按钮，方向由用户明说，不再自动识别。
     （自动识别在「粘贴一段带引号的转义串」和「粘一段普通 JSON」之间靠首字符
     猜方向，猜错时用户看到的是「没反应」或「被转义了两层」，不如给两个按钮。） */
  var btnEscape = $('btnEscape');
  if (btnEscape) btnEscape.addEventListener('click', function () {
    applyXform('escape');
  });
  var btnUnescape = $('btnUnescape');
  if (btnUnescape) btnUnescape.addEventListener('click', function () {
    applyXform('unescape');
  });
  var btnMinify = $('btnMinify');
  if (btnMinify) btnMinify.addEventListener('click', function () {
    applyXform('minify');
  });

  /* ---------------- 全屏 / 沉浸阅读 ---------------- */

  var workspaceEl = $('workspace');
  var btnFullscreen = $('btnFullscreen');
  var fsLabel = $('fsLabel');
  var rootEl = document.documentElement;

  function focusActive() {
    return rootEl.classList.contains('is-fullscreen');
  }

  /** 只切布局与文案，不碰浏览器全屏 API —— 这样即使全屏被拒也有一致的观感 */
  function applyFocus(on) {
    var active = !!on;
    rootEl.classList.toggle('is-fullscreen', active);
    workspaceEl.classList.toggle('is-focus', active);
    // 单面板下全屏不再改变面板结构，只刷新切换按钮的文案/状态
    syncPanelButton();
    if (fsLabel) fsLabel.textContent = active ? '退出全屏' : '全屏';
    if (btnFullscreen) {
      btnFullscreen.setAttribute('aria-pressed', active ? 'true' : 'false');
      btnFullscreen.title = active ? '退出全屏（Esc）' : '全屏查看（F）';
    }
  }

  function enterFocus() {
    applyFocus(true);
    if (document.fullscreenElement || !rootEl.requestFullscreen) return;
    var p = rootEl.requestFullscreen();
    // 被策略拒（例如嵌在 iframe 里没给 allowfullscreen）时静默失败，
    // 上一步的沉浸布局照常生效
    if (p && p.catch) p.catch(function () { /* ignore */ });
  }

  function exitFocus() {
    applyFocus(false);
    if (document.fullscreenElement && document.exitFullscreen) {
      var p = document.exitFullscreen();
      if (p && p.catch) p.catch(function () { /* ignore */ });
    }
  }

  function toggleFocus() {
    if (focusActive()) exitFocus();
    else enterFocus();
  }

  if (btnFullscreen) btnFullscreen.addEventListener('click', toggleFocus);

  // 用户按 Esc / F11 退出浏览器全屏时，把沉浸布局一并收掉，避免两边状态不一致
  document.addEventListener('fullscreenchange', function () {
    if (!document.fullscreenElement && focusActive()) applyFocus(false);
  });

  document.addEventListener('keydown', function (e) {
    // 不在真实全屏里时，Esc 也应收起沉浸布局
    if (e.key === 'Escape' && focusActive() && !document.fullscreenElement) {
      exitFocus();
      e.preventDefault();
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    // 正在输入框里打字时不抢 F 键，否则 JSON 里的 f 会触发全屏
    var t = e.target;
    if (t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT' || t.isContentEditable)) return;
    if (e.key === 'f' || e.key === 'F') {
      e.preventDefault();
      toggleFocus();
    }
  });

  /* ---------------- 输入 / 结果切换（单面板） ----------------

     输入原文与格式化结果共用同一整块区域，由 workspace 的 .is-input 决定谁在前台
     （见 editor.css 的单面板叠放规则）。顶栏这枚按钮在两者间切换：
     显示结果时点它回输入原文，停在输入时点它查看结果。
     旧的「输入栏收起」（is-solo）随双栏布局一起退役。 */
  var btnSolo = $('btnSolo');
  var soloLabel = $('soloLabel');

  /** 同步顶栏切换按钮的文案 / 状态（showOutput 每次都会调，保证不出现错位文案） */
  function syncPanelButton() {
    if (!workspaceEl) return;
    var showingInput = workspaceEl.classList.contains('is-input');
    if (btnSolo) {
      btnSolo.setAttribute('aria-pressed', showingInput ? 'true' : 'false');
      btnSolo.title = showingInput ? '查看格式化结果（Ctrl+Enter）' : '返回输入原文';
    }
    if (soloLabel) soloLabel.textContent = showingInput ? '结果' : '输入';
  }

  if (btnSolo) {
    btnSolo.addEventListener('click', function () {
      if (workspaceEl.classList.contains('is-input')) {
        // 输入 → 结果
        if (!sourceText.trim()) {
          setMessage('先粘贴一段 JSON，再查看结果', 'err');
          return;
        }
        formatNow();
      } else {
        // 结果 → 输入（textarea 内容一直是原文真源，直接揭出）
        showOutput(false);
        inputEl.focus();
      }
    });
  }

  /* 结果态下直接 Ctrl+V：灌入剪贴板内容并立即格式化（面板留在结果态，无缝替换）。
     输入态的粘贴走 textarea 默认行为（input 监听里 inputKind='paste'）。 */
  document.addEventListener('paste', function (e) {
    if (editMode) return;
    if (workspaceEl.classList.contains('is-input')) return;
    var cb = e.clipboardData || window.clipboardData;
    var text = cb && typeof cb.getData === 'function' ? cb.getData('text') : '';
    if (!text || !text.trim()) return;
    e.preventDefault();
    fileInfoEl.textContent = '';
    setInputText(text);
    inputKind = 'paste';
    scheduleFormat(true);
  });

  /* ---------------- 设置同步 ---------------- */

  /**
   * 把主题作用到整个编辑页（不只是查看器面板）。
   * 在 <html> 上挂 data-theme，配合 editor.css 的 html[data-theme="dark"] 覆盖
   * 全部 token（--page/--panel/--text/--border 等），实现「全局深色」。
   *
   * 浅色必须**显式**写成 data-theme="light"，不能像以前那样把属性删掉了事：
   * 「跟随系统」这层语义由两处的 @media 承担 —— editor.css 的
   * `:root:not([data-theme="light"])` 与 app.css 的 `html:not([data-theme="light"])`。
   * 属性一删，在系统是深色时这些选择器照样命中，整页仍按深色铺；而右栏树视图
   * 拿到的是明确的 light → 「系统深色 + 手动选浅色」就变成整页深、右栏浅，
   * 又是一次左右割裂（与「加载即系统深色、右栏不跟」正好互为镜像）。
   */
  function applyPageTheme(resolved) {
    document.documentElement.setAttribute('data-theme',
      resolved === 'dark' ? 'dark' : 'light');
  }

  /**
   * 顶栏主题按钮的状态刷新（三档循环钮）。
   *
   * 文案 = 当前档位（跟随系统 / 浅色 / 深色），aria-pressed 在「跟随系统」
   * 时点亮（accent 蓝高亮，见 editor.css）。主题档位有三个入口都可能改它：
   * 本按钮、设置面板（chrome.storage.onChanged）、站点 URL 参数，
   * 所以状态刷新挂在两个必经之路上——applySettingsToViewer() 与
   * onSettingsChange，而不是写在各入口里。
   */
  function syncThemeAutoButton() {
    if (!btnThemeAuto) return;
    var cur = THEME_ORDER.indexOf(settings.theme) >= 0 ? settings.theme : 'auto';
    var labelEl = $('btnThemeAutoLabel');
    if (labelEl) labelEl.textContent = THEME_LABEL[cur];
    btnThemeAuto.setAttribute('aria-pressed', cur === 'auto' ? 'true' : 'false');
    var next = THEME_LABEL[THEME_ORDER[(THEME_ORDER.indexOf(cur) + 1) % THEME_ORDER.length]];
    btnThemeAuto.title = '主题：' + THEME_LABEL[cur] + '（点击切换为' + next + '）';
  }

  if (btnThemeAuto) {
    btnThemeAuto.addEventListener('click', function () {
      var i = THEME_ORDER.indexOf(settings.theme);
      settings.theme = THEME_ORDER[(i < 0 ? 0 : i + 1) % THEME_ORDER.length];
      NS.saveSettings({ theme: settings.theme });
      applyPageTheme(resolvedTheme());
      applySettingsToViewer();
      syncThemeAutoButton();
      setMessage('主题已切换为：' + THEME_LABEL[settings.theme], 'ok');
    });
  }

  function applySettingsToViewer() {
    if (viewer) viewer.updateOptions(viewerOptions());
    if (bigView) {
      bigView.setOptions({
        indent: numberOr(settings.indent, 2),
        wrap: !!settings.wrap,
        fontSize: numberOr(settings.fontSize, 14),
        lineNumbers: !!settings.lineNumbers,
        dark: resolvedTheme() === 'dark'
      });
    }
    syncBigToolbar();
    syncThemeAutoButton();
  }

  NS.loadSettings().then(function (loaded) {
    settings = loaded;
    applySettingsToViewer();
    syncThemeAutoButton();
    // viewer 尚未创建时（打开页面还没粘贴内容），也要按已存主题铺底色
    if (!viewer) {
      var theme = settings.theme;
      if (theme === 'auto') {
        theme = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
          ? 'dark' : 'light';
      }
      applyPageTheme(theme);
    }
  });

  if (HAS_EXT && chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener(function (changes, area) {
      if (area !== 'sync' && area !== 'local') return;
      var patch = {};
      Object.keys(changes).forEach(function (k) {
        if (k in NS.DEFAULTS) patch[k] = changes[k].newValue;
      });
      if (!Object.keys(patch).length) return;
      Object.assign(settings, patch);
      applySettingsToViewer();
    });
  }

  /* ---------------- 启动 ---------------- */

  /* macOS 深色主题下默认字体平滑会把浅色字渲染得偏重发糊，挂个 html.is-mac
     让 CSS 降级成灰阶抗锯齿；Windows/Linux 不加（ClearType 更清晰）。 */
  if (/Mac/i.test((navigator.platform || '') + ' ' + (navigator.userAgent || ''))) {
    document.documentElement.classList.add('is-mac');
  }

  updateStats();
  showOutput(false);
  // 初始化「输入/结果」切换按钮的文案/状态（默认停在输入侧）
  syncPanelButton();
  // 顶栏「跟随系统」按钮的初始选中态（此时 settings 还是 DEFAULTS，
  // loadSettings 完成后还会再刷新一次）
  syncThemeAutoButton();
  // 打开就聚焦，点完扩展图标可以直接 Ctrl+V
  inputEl.focus();

  /* ---- 网页版钩子（由 tools/build-site.js 注入，src/ 里没有） ---- */
  NS.getEditorSettings = function () {
    return Object.assign({}, settings);
  };

  /** 设置面板改一项 → 立即生效 + 落盘 + 同步整页主题 */
  NS.applyEditorSettings = function (patch) {
    Object.assign(settings, patch);
    NS.saveSettings(patch);
    applySettingsToViewer();
    var t = settings.theme;
    if (t === "auto") {
      t = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark" : "light";
    }
    applyPageTheme(t);
  };

  /** 从外部灌入一段文本并立即格式化（URL 加载 / 分享链接用） */
  NS.setEditorText = function (text) {
    setInputText(text);
    inputKind = "drop";
    formatNow();
  };

  /** 读取当前输入源文本（大文本模式下 textarea 被隐藏，必须走这里） */
  NS.getEditorText = function () {
    return sourceText;
  };

})();
