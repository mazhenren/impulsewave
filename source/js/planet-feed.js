/**
 * 星球动态：客户端渲染 + 交互增强，无第三方依赖。
 *
 * 数据源是构建期生成的 /planet-feed.json（博客文章结构：title/url/date/html/tags/pinned），
 * 不再使用 Stellar 的 GitHub Issues timeline service。
 *
 * 信息流页（.planet-feed[data-api] 存在）：
 *   1. 渲染星球式卡片：左头像、橙色作者名、灰色时间、正文、标签、底部操作栏
 *   2. 顶部置顶区：置顶帖从信息流抽出，单行截断展示
 *   3. 话题标签筛选栏：按 tags 聚合统计，单选筛选 + 「全部」重置
 *   4. 长动态折叠：.body 高度 > 320px 自动折叠，展开/收起平滑过渡
 */
(function () {
  'use strict';

  var SITE_BASE = 'https://mazhenren.github.io/impulsewave';
  // Waline 服务端（与 _config.stellar.yml 中的 comments.waline.serverURL 保持一致）
  var WALINE_API = 'https://waline-on-worker.ihuige-waline.workers.dev';
  var COLLAPSE_HEIGHT = 400;
  // 正文字符数阈值：与高度阈值满足任一条件即折叠（移动端/PC 使用同一套阈值）
  var COLLAPSE_CHARS = 300;
  // 话题标签栏默认折叠时露出的标签个数（不含「全部」）
  var FILTER_VISIBLE = 18;

  var feedPromise = null;
  function loadFeed() {
    if (!feedPromise) {
      var el = document.querySelector('.planet-feed[data-api]');
      var url = el ? el.dataset.api : SITE_BASE + '/planet-feed.json';
      feedPromise = fetch(url)
        .then(function (r) { return r.json(); })
        .catch(function () { return null; });
    }
    return feedPromise;
  }

  /* ============ 基础工具 ============ */

  var ICONS = {
    like: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7 10v10H4a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1h3z"/><path d="M7 10l4.5-6.5a2 2 0 0 1 3.4 2L14 9h5.2a2 2 0 0 1 2 2.4l-1.4 7a2 2 0 0 1-2 1.6H7"/></svg>',
    comment: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a8 8 0 0 1-8 8H7l-4 3V12a8 8 0 0 1 8-8h2a8 8 0 0 1 8 8z"/></svg>',
    share: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12v7a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-7"/><path d="M12 3v13"/><path d="M8 7l4-4 4 4"/></svg>',
    arrow: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>'
  };

  function pad2(n) { return n < 10 ? '0' + n : '' + n; }

  function formatDate(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
      ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  /* ============ Waline 互动（卡片点赞 / 评论数） ============ */

  // 与文章页 Waline 使用同一路径，保证卡片与评论区数据互通
  function postPath(url) {
    try {
      return new URL(url, location.origin).pathname;
    } catch (err) {
      return url;
    }
  }

  // 标签项兼容两种形态：
  //   新数据 { name, type }，type 为 category / tag / badge
  //   旧缓存字符串（无类型信息时按 tag 处理）
  function tagName(tag) {
    var name = tag && typeof tag === 'object' ? tag.name : tag;
    return String(name == null ? '' : name).replace(/^#\s*/, '');
  }

  function tagType(tag) {
    return tag && typeof tag === 'object' && tag.type ? tag.type : 'tag';
  }

  // 标签页地址：分类走 /categories/，标签走 /tags/
  function tagUrl(tag) {
    var name = tagName(tag);
    var dir = tagType(tag) === 'category' ? 'categories' : 'tags';
    return SITE_BASE + '/' + dir + '/' + encodeURIComponent(name) + '/';
  }

  function likedKey(path) {
    return 'planet-liked:' + path;
  }

  // 读取 Waline 登录态（与文章页评论区共用同一份 localStorage）
  function getToken() {
    try {
      var raw =
        localStorage.getItem('WALINE_USER') || sessionStorage.getItem('WALINE_USER');
      var user = raw ? JSON.parse(raw) : null;
      return (user && user.token) || '';
    } catch (err) {
      return '';
    }
  }

  function authHeaders() {
    var token = getToken();
    return token ? { Authorization: 'Bearer ' + token } : {};
  }

  var META_KEY = 'planet-comment-meta';

  function readMeta() {
    try {
      var meta = JSON.parse(localStorage.getItem(META_KEY) || '{}');
      return { nick: meta.nick || '', mail: meta.mail || '' };
    } catch (err) {
      return { nick: '', mail: '' };
    }
  }

  function saveMeta(nick, mail) {
    try {
      localStorage.setItem(META_KEY, JSON.stringify({ nick: nick, mail: mail }));
    } catch (err) {
      /* 隐私模式忽略 */
    }
  }

  function isLiked(path) {
    try {
      return localStorage.getItem(likedKey(path)) === '1';
    } catch (err) {
      return false;
    }
  }

  function setLiked(path, liked) {
    try {
      if (liked) localStorage.setItem(likedKey(path), '1');
      else localStorage.removeItem(likedKey(path));
    } catch (err) {
      /* 隐私模式下忽略 */
    }
  }

  function setActCount(btn, count) {
    var span = btn.querySelector('span');
    if (!span) {
      span = document.createElement('span');
      btn.appendChild(span);
    }
    var value = Number(count) || 0;
    span.textContent = value > 0 ? String(value) : '';
    span.hidden = value <= 0;
  }

  function toggleLike(btn) {
    if (btn.disabled) return;
    var path = btn.dataset.path;
    if (!path) return;

    var liked = btn.classList.contains('is-liked');
    btn.disabled = true;

    fetch(WALINE_API + '/api/article', {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, authHeaders()),
      body: JSON.stringify({
        path: path,
        type: 'reaction0',
        action: liked ? 'desc' : 'inc'
      })
    })
      .then(function (res) { return res.json(); })
      .then(function (res) {
        if (!res || res.errno !== 0) throw new Error((res && res.errmsg) || 'request failed');
        var row = Array.isArray(res.data) ? res.data[0] : null;
        var count = row && typeof row.reaction0 === 'number' ? row.reaction0 : null;
        setLiked(path, !liked);
        syncLikeButtons(path, !liked, count);
        refreshLikers(path, count);
      })
      .catch(function (err) {
        if (window.console && console.warn) console.warn('[planet] 点赞失败', err);
      })
      .then(function () { btn.disabled = false; });
  }

  // 按 data-path 过滤同类节点（避免拼接属性选择器时的转义问题）
  function samePath(nodes, path) {
    return Array.prototype.filter.call(nodes, function (el) {
      return el && el.dataset && el.dataset.path === path;
    });
  }

  // 卡片与弹窗共用同一份点赞状态：同步所有同路径按钮的样式与计数
  function syncLikeButtons(path, liked, count) {
    samePath(document.querySelectorAll('.planet-like'), path).forEach(function (btn) {
      btn.classList.toggle('is-liked', liked);
      if (count != null) setActCount(btn, count);
    });
  }

  function actCount(btn) {
    var span = btn && btn.querySelector('span');
    return span ? Number(span.textContent) || 0 : 0;
  }

  // 点赞后刷新「XXX 觉得很赞」（卡片、弹窗共用）
  function refreshLikers(path, total) {
    var boxes = samePath(document.querySelectorAll('.planet-likers'), path);
    if (!boxes.length) return;
    fetch(WALINE_API + '/api/article/likers?path=' + encodeURIComponent(path))
      .then(function (res) { return res.json(); })
      .then(function (res) {
        if (!res || res.errno !== 0 || !Array.isArray(res.data)) return;
        boxes.forEach(function (box) { renderLikers(box, res.data[0], total); });
      })
      .catch(function () { /* 静默 */ });
  }

  // 批量读取 Waline 评论数与 reaction0（点赞数），避免每张卡片单独请求
  function hydrateWaline(container, items) {
    var paths = [];
    items.forEach(function (item) {
      var path = postPath(item.url);
      if (path && paths.indexOf(path) === -1) paths.push(path);
    });
    if (!paths.length) return;

    var commentButtons = {};
    var likeButtons = {};
    var viewLabels = {};
    var likerBoxes = {};
    var previewBoxes = {};
    var formBoxes = {};
    var totalCounts = {};
    var totalLikes = {};
    var itemByPath = {};
    items.forEach(function (item) {
      var p = postPath(item.url);
      if (p) itemByPath[p] = item;
    });

    container.querySelectorAll('.planet-act, .planet-views, .planet-likers, .planet-cmt-preview, .planet-cmt-form').forEach(function (box) {
      var path = box.dataset.path;
      if (!path) return;
      if (box.classList.contains('planet-comment')) commentButtons[path] = box;
      if (box.classList.contains('planet-like')) likeButtons[path] = box;
      if (box.classList.contains('planet-views')) viewLabels[path] = box;
      if (box.classList.contains('planet-likers')) likerBoxes[path] = box;
      if (box.classList.contains('planet-cmt-preview')) previewBoxes[path] = box;
      if (box.classList.contains('planet-cmt-form')) formBoxes[path] = box;
    });

    fetch(WALINE_API + '/api/comment?type=count&url=' + encodeURIComponent(paths.join(',')))
      .then(function (res) { return res.json(); })
      .then(function (res) {
        if (!res || res.errno !== 0 || !Array.isArray(res.data)) return;
        paths.forEach(function (path, index) {
          var total = res.data[index] || 0;
          totalCounts[path] = total;
          if (commentButtons[path]) setActCount(commentButtons[path], total);
          if (formBoxes[path]) formBoxes[path].dataset.total = String(total);
        });

        return fetch(
          WALINE_API + '/api/comment?type=preview&limit=2&path=' + encodeURIComponent(paths.join(','))
        )
          .then(function (res) { return res.json(); })
          .then(function (res) {
            if (!res || res.errno !== 0 || !Array.isArray(res.data)) return;
            paths.forEach(function (path, index) {
              var box = previewBoxes[path];
              if (!box) return;
              var item = itemByPath[path];
              renderPreview(box, path, res.data[index], totalCounts[path] || 0, item ? item.url : path);
            });
          });
      })
      .catch(function (err) {
        if (window.console && window.console.warn) window.console.warn('[planet] 评论数据加载失败', err);
      });

    fetch(
      WALINE_API + '/api/article?path=' + encodeURIComponent(paths.join(',')) + '&type=time,reaction0'
    )
      .then(function (res) { return res.json(); })
      .then(function (res) {
        if (!res || res.errno !== 0 || !Array.isArray(res.data)) return;
        paths.forEach(function (path, index) {
          var row = res.data[index];
          var likes = (row && row.reaction0) || 0;
          totalLikes[path] = likes;
          if (likeButtons[path]) setActCount(likeButtons[path], likes);
          if (viewLabels[path]) {
            var countEl = viewLabels[path].querySelector('.planet-views-count');
            if (countEl) countEl.textContent = String((row && row.time) || 0);
          }
        });

        return fetch(
          WALINE_API + '/api/article/likers?path=' + encodeURIComponent(paths.join(','))
        )
          .then(function (res) { return res.json(); })
          .then(function (res) {
            if (!res || res.errno !== 0 || !Array.isArray(res.data)) return;
            paths.forEach(function (path, index) {
              var box = likerBoxes[path];
              if (box) renderLikers(box, res.data[index], totalLikes[path] || 0);
            });
          });
      })
      .catch(function (err) {
        if (window.console && window.console.warn) window.console.warn('[planet] 点赞数据加载失败', err);
      });
  }

  /* ============ 模块 1：卡片渲染 ============ */

  /* ============ 卡片底部：点赞 / 评论预览 / 内联评论 ============ */

  function escapeHtml(text) {
    return String(text == null ? '' : text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function renderLikers(box, nicknames, total) {
    if (!box) return;
    var names = (nicknames || []).slice(0, 2);
    if (!names.length) {
      box.hidden = true;
      return;
    }
    var lead = names.join('、');
    var rest = total == null ? 0 : Math.max(0, Number(total) - names.length);
    box.textContent = lead + (rest > 0 ? ' 等 ' + rest + ' 人觉得很赞' : ' 觉得很赞');
    box.hidden = false;
  }

  function renderPreview(box, path, items, total, url) {
    if (!box) return;
    box.innerHTML = '';
    if (!items || !items.length) {
      box.hidden = true;
      return;
    }
    box.hidden = false;

    items.forEach(function (cmt) {
      var row = document.createElement('div');
      row.className = 'planet-cmt';

      var avatar = document.createElement('img');
      avatar.className = 'planet-cmt-avatar';
      avatar.src = cmt.avatar || SITE_BASE + '/images/avatar.jpg';
      avatar.alt = cmt.nick || '';
      avatar.loading = 'lazy';

      var main = document.createElement('div');
      main.className = 'planet-cmt-main';

      var head = document.createElement('div');
      head.className = 'planet-cmt-head';
      head.innerHTML =
        '<span class="planet-cmt-nick">' + escapeHtml(cmt.nick || '匿名') + '</span>' +
        '<span class="planet-cmt-time">' + escapeHtml(shortTime(cmt.insertedAt)) + '</span>';

      var text = document.createElement('div');
      text.className = 'planet-cmt-text';
      // 服务端已渲染并过滤 HTML，这里直接用
      text.innerHTML = cmt.comment || escapeHtml(cmt.orig || '');

      main.appendChild(head);
      main.appendChild(text);
      row.appendChild(avatar);
      row.appendChild(main);
      box.appendChild(row);
    });

    if (total > items.length) {
      var all = document.createElement('a');
      all.className = 'planet-cmt-all';
      all.href = url + '#comments';
      all.textContent = '共 ' + total + ' 条 · 查看全部';
      box.appendChild(all);
    }
  }

  function shortTime(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var diff = (Date.now() - d.getTime()) / 1000;
    if (diff < 60) return '刚刚';
    if (diff < 3600) return Math.floor(diff / 60) + ' 分钟前';
    if (diff < 86400) return Math.floor(diff / 3600) + ' 小时前';
    if (diff < 86400 * 30) return Math.floor(diff / 86400) + ' 天前';
    return formatDate(iso).slice(0, 10);
  }

  function buildCommentForm(item, path) {
    var meta = readMeta();
    var form = document.createElement('form');
    form.className = 'planet-cmt-form';
    form.dataset.path = path;
    form.hidden = true;
    form.innerHTML =
      '<div class="planet-cmt-fields">' +
      '  <input class="planet-cmt-nick-input" type="text" maxlength="60" placeholder="昵称（必填）" value="' +
      escapeHtml(meta.nick) + '">' +
      '  <input class="planet-cmt-mail-input" type="email" maxlength="120" placeholder="邮箱（选填）" value="' +
      escapeHtml(meta.mail) + '">' +
      '</div>' +
      '<textarea class="planet-cmt-textarea" rows="2" maxlength="2000" placeholder="发布你的评论"></textarea>' +
      '<div class="planet-cmt-form-foot">' +
      '  <span class="planet-cmt-error"></span>' +
      '  <button type="submit" class="planet-cmt-submit">评论</button>' +
      '</div>';

    var error = form.querySelector('.planet-cmt-error');
    var submit = form.querySelector('.planet-cmt-submit');

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (submit.disabled) return;

      var nick = form.querySelector('.planet-cmt-nick-input').value.trim();
      var mail = form.querySelector('.planet-cmt-mail-input').value.trim();
      var text = form.querySelector('.planet-cmt-textarea').value.trim();

      if (!nick) {
        error.textContent = '请填写昵称';
        return;
      }
      if (!text) {
        error.textContent = '请填写评论内容';
        return;
      }

      error.textContent = '';
      submit.disabled = true;
      submit.textContent = '发送中…';

      var payload = {
        nick: nick,
        mail: mail,
        comment: text,
        url: path,
        ua: navigator.userAgent
      };

      fetch(WALINE_API + '/api/comment', {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, authHeaders()),
        body: JSON.stringify(payload)
      })
        .then(function (res) { return res.json(); })
        .then(function (res) {
          if (!res || res.errno !== 0) {
            throw new Error((res && res.errmsg) || '发送失败');
          }
          saveMeta(nick, mail);
          form.querySelector('.planet-cmt-textarea').value = '';
          var box = form.parentNode.querySelector('.planet-cmt-preview');
          var total = Number(form.dataset.total || 0) + 1;
          form.dataset.total = String(total);
          renderPreviewFromNodes(box, res.data, total, item.url);
          var lbl = form.parentNode.querySelector('.planet-comment');
          if (lbl) setActCount(lbl, total);
        })
        .catch(function (err) {
          error.textContent = err && err.message ? err.message : '发送失败，请稍后再试';
        })
        .then(function () {
          submit.disabled = false;
          submit.textContent = '评论';
        });
    });

    return form;
  }

  // 把刚提交的评论插到预览区最前面，只保留 2 条
  function renderPreviewFromNodes(box, created, total, url) {
    if (!box || !created) return;
    box.hidden = false;

    var row = document.createElement('div');
    row.className = 'planet-cmt';
    row.innerHTML =
      '<img class="planet-cmt-avatar" src="' + escapeHtml(created.avatar || SITE_BASE + '/images/avatar.jpg') +
      '" alt="" loading="lazy">' +
      '<div class="planet-cmt-main">' +
      '  <div class="planet-cmt-head">' +
      '    <span class="planet-cmt-nick">' + escapeHtml(created.nick || '匿名') + '</span>' +
      '    <span class="planet-cmt-time">刚刚</span>' +
      '  </div>' +
      '  <div class="planet-cmt-text">' + (created.comment || '') + '</div>' +
      '</div>';

    var first = box.firstChild;
    if (first) box.insertBefore(row, first);
    else box.appendChild(row);

    while (box.querySelectorAll('.planet-cmt').length > 2) {
      var rows = box.querySelectorAll('.planet-cmt');
      rows[rows.length - 1].remove();
    }

    var allLink = box.querySelector('.planet-cmt-all');
    if (!allLink) {
      allLink = document.createElement('a');
      allLink.className = 'planet-cmt-all';
      box.appendChild(allLink);
    }
    allLink.href = url + '#comments';
    allLink.textContent = '共 ' + total + ' 条 · 查看全部';
  }

  function buildActions(item, author) {
    var wrap = document.createElement('div');
    wrap.className = 'planet-foot';

    var bar = document.createElement('div');
    bar.className = 'planet-actions';

    var path = postPath(item.url);

    var like = document.createElement('button');
    like.type = 'button';
    like.className = 'planet-act planet-like';
    like.dataset.path = path;
    like.title = '赞';
    like.innerHTML = ICONS.like + '<span hidden></span>';
    if (isLiked(path)) like.classList.add('is-liked');
    like.addEventListener('click', function () { toggleLike(like); });

    // 卡片内直接发评论，数据与文章页评论区共用同一份
    var comment = document.createElement('button');
    comment.type = 'button';
    comment.className = 'planet-act planet-comment';
    comment.dataset.path = path;
    comment.title = '评论';
    comment.innerHTML = ICONS.comment + '<span hidden></span>';

    var share = document.createElement('button');
    share.type = 'button';
    share.className = 'planet-act';
    share.title = '复制链接';
    share.innerHTML = ICONS.share;
    share.addEventListener('click', function () {
      if (!navigator.clipboard) return;
      navigator.clipboard.writeText(item.url).then(function () {
        share.innerHTML = ICONS.share + '<span>已复制</span>';
        setTimeout(function () { share.innerHTML = ICONS.share; }, 1500);
      });
    });

    // 详情在当前页弹窗展示，不跳转；仍保留文章页作为可分享的固定链接
    var more = document.createElement('button');
    more.type = 'button';
    more.className = 'planet-act planet-more';
    more.setAttribute('aria-haspopup', 'dialog');
    more.innerHTML = '查看详情' + ICONS.arrow;
    more.addEventListener('click', function () { openModal(item, author); });

    bar.appendChild(like);
    bar.appendChild(comment);
    bar.appendChild(share);
    bar.appendChild(more);

    var likers = document.createElement('div');
    likers.className = 'planet-likers';
    likers.dataset.path = path;
    likers.hidden = true;

    var preview = document.createElement('div');
    preview.className = 'planet-cmt-preview';
    preview.dataset.path = path;
    preview.hidden = true;

    var form = buildCommentForm(item, path);

    comment.addEventListener('click', function () {
      var opened = !form.hidden;
      form.hidden = opened;
      if (!opened) {
        form.querySelector('.planet-cmt-textarea').focus();
      }
    });

    wrap.appendChild(bar);
    wrap.appendChild(likers);
    wrap.appendChild(preview);
    wrap.appendChild(form);
    return wrap;
  }

  function buildPost(item, author) {
    var node = document.createElement('div');
    node.className = 'timenode';
    node.dataset.labels = (item.tags || []).map(tagName).join('\u0001');

    var header = document.createElement('div');
    header.className = 'header';

    var user = document.createElement('a');
    user.className = 'user-info';
    user.href = author.url || SITE_BASE + '/about/';
    var avatar = document.createElement('img');
    avatar.src = author.avatar || SITE_BASE + '/images/avatar.jpg';
    avatar.alt = author.name || '';
    var name = document.createElement('span');
    name.textContent = author.name || '';
    user.appendChild(avatar);
    user.appendChild(name);

    var time = document.createElement('span');
    time.className = 'planet-time';
    time.textContent = formatDate(item.date);

    var views = document.createElement('span');
    views.className = 'planet-views';
    views.dataset.path = postPath(item.url);
    views.innerHTML = '· 阅读 <span class="planet-views-count">--</span>';

    var meta = document.createElement('span');
    meta.className = 'planet-meta';
    meta.appendChild(time);
    meta.appendChild(views);

    header.appendChild(user);

    // 时间放在最后：CSS 让 .header > span 占满整行，形成「头像/来源 + 时间」两行结构
    header.appendChild(meta);

    var body = document.createElement('div');
    body.className = 'body';

    // 标题保留在 DOM 里供 CSS 隐藏（星球信息流不显示标题）
    var title = document.createElement('p');
    title.className = 'title';
    var titleLink = document.createElement('a');
    titleLink.href = item.url;
    titleLink.textContent = item.title || '';
    title.appendChild(titleLink);
    body.appendChild(title);

    var content = document.createElement('div');
    content.className = 'planet-content';
    content.innerHTML = item.html || '';
    body.appendChild(content);

    var tags = null;
    if (item.tags && item.tags.length) {
      // 与文章页 .article-tags 保持同一套样式与交互：点击进入对应标签/分类页
      tags = document.createElement('div');
      tags.className = 'article-tags planet-tags';
      item.tags.forEach(function (tag) {
        var name = tagName(tag);
        if (!name) return;
        // 精华等纯标记不提供跳转，避免指向不存在的页面
        if (tagType(tag) === 'badge') {
          var badge = document.createElement('span');
          badge.className = 'tag';
          badge.textContent = name;
          tags.appendChild(badge);
          return;
        }
        var link = document.createElement('a');
        link.className = 'tag';
        link.href = tagUrl(tag);
        link.textContent = name;
        tags.appendChild(link);
      });
      if (!tags.children.length) tags = null;
    }

    var actions = buildActions(item, author);

    node.appendChild(header);
    node.appendChild(body);
    node.appendChild(actions);
    // 标签排在正文与互动栏之间（正文 → 查看全文 → 标签 → 赞/评论）
    if (tags) node.insertBefore(tags, actions);
    return node;
  }

  function renderPinned(container, pinned) {
    var box = document.createElement('div');
    box.className = 'planet-pinned';
    pinned.forEach(function (item) {
      var row = document.createElement('a');
      row.className = 'planet-pin-row';
      row.href = item.url;

      var badge = document.createElement('span');
      badge.className = 'planet-pin-badge';
      badge.textContent = '置顶';

      var text = document.createElement('span');
      text.className = 'planet-pin-text';
      text.textContent = item.title || '（无标题）';

      row.appendChild(badge);
      row.appendChild(text);
      box.appendChild(row);
    });
    container.parentNode.insertBefore(box, container);
  }

  /* ============ 模块 2：话题标签筛选栏 ============ */

  function buildFilter(container, posts, onSelect) {
    var counts = {};
    posts.forEach(function (item) {
      (item.tags || []).forEach(function (tag) {
        var name = tagName(tag);
        if (!name || /^[★📌]/.test(name)) return;
        if (tagType(tag) === 'badge') return;
        counts[name] = (counts[name] || 0) + 1;
      });
    });
    var names = Object.keys(counts);
    if (!names.length) return;

    var bar = document.createElement('div');
    // 标签过多时默认折叠，只露出前 FILTER_VISIBLE 个
    bar.className = names.length > FILTER_VISIBLE ? 'planet-filter collapsed' : 'planet-filter';

    var all = document.createElement('button');
    all.type = 'button';
    all.className = 'planet-chip active';
    all.textContent = '全部 ' + posts.length;
    bar.appendChild(all);

    names.forEach(function (name, i) {
      var chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'planet-chip';
      chip.dataset.label = name;
      if (i >= FILTER_VISIBLE) chip.dataset.extra = '1';
      chip.textContent = name + ' ' + counts[name];
      bar.appendChild(chip);
    });

    var toggle = null;
    if (names.length > FILTER_VISIBLE) {
      toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'planet-filter-toggle';
      toggle.setAttribute('aria-expanded', 'false');
      toggle.textContent = '展开全部 ' + names.length + ' 个标签';
      bar.appendChild(toggle);
    }

    function setExpanded(expanded) {
      if (!toggle) return;
      bar.classList.toggle('collapsed', !expanded);
      toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      toggle.textContent = expanded ? '收起' : '展开全部 ' + names.length + ' 个标签';
    }

    function apply(selected) {
      bar.querySelectorAll('.planet-chip').forEach(function (chip) {
        var active = selected
          ? chip.dataset.label === selected
          : !chip.dataset.label;
        chip.classList.toggle('active', active);
        // 选中了被折叠的标签时自动展开，避免高亮项看不见
        if (active && chip.dataset.extra) setExpanded(true);
      });
      // 分批渲染下不能只隐藏已生成的卡片，交给入口按标签重新渲染
      if (typeof onSelect === 'function') onSelect(selected);
    }

    bar.addEventListener('click', function (e) {
      if (toggle && e.target.closest('.planet-filter-toggle')) {
        setExpanded(bar.classList.contains('collapsed'));
        return;
      }
      var chip = e.target.closest('.planet-chip');
      if (!chip) return;
      apply(chip.dataset.label || null); // 「全部」无 data-label → 重置
    });

    container.parentNode.insertBefore(bar, container);
  }

  /* ============ 模块 3：长动态折叠 ============ */

  function setupCollapse(node) {
    var body = node.querySelector('.body');
    if (!body || node.dataset.collapseInit) return;
    node.dataset.collapseInit = '1';

    var content = body.querySelector('.planet-content') || body;

    // 截断判定：字符数阈值 或 渲染高度阈值，满足任一条件即折叠
    function needCollapse() {
      var text = (content.textContent || '').replace(/\s+/g, '');
      if (text.length > COLLAPSE_CHARS) return true;
      return body.scrollHeight > COLLAPSE_HEIGHT;
    }

    var EXPAND_LABEL = '查看全文<span class="planet-expand-arrow">›</span>';

    function ensureButton() {
      var btn = node.querySelector('.planet-expand');
      if (btn) return btn;
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'planet-expand';
      btn.innerHTML = EXPAND_LABEL;
      btn.addEventListener('click', function () { toggle(); });
      // 位置：正文 → 查看全文 → 标签 → 互动栏
      var ref = node.querySelector('.planet-tags') ||
        node.querySelector('.planet-foot') || node.querySelector('.planet-actions');
      if (ref && ref.parentNode === node) node.insertBefore(btn, ref);
      else node.appendChild(btn);
      return btn;
    }

    function collapse() {
      node.classList.add('planet-collapsed');
      body.style.maxHeight = COLLAPSE_HEIGHT + 'px';
      ensureButton().innerHTML = EXPAND_LABEL;
    }

    function expand(userAction) {
      node.classList.remove('planet-collapsed');
      // scrollHeight 不受 max-height 裁切影响，始终是内容完整高度
      body.style.maxHeight = body.scrollHeight + 'px';
      var btn = node.querySelector('.planet-expand');
      if (btn) {
        btn.style.display = '';
        btn.textContent = '收起';
      }
      if (userAction) node.dataset.userToggled = '1';
    }

    // 自动测量：用户手动切换后不再改动其选择
    function measure() {
      var wanted = needCollapse();
      var btn = node.querySelector('.planet-expand');
      if (wanted) {
        ensureButton().style.display = '';
      }
      if (node.dataset.userToggled) return;
      if (wanted) {
        collapse();
      } else {
        node.classList.remove('planet-collapsed');
        body.style.maxHeight = '';
        if (btn) btn.style.display = 'none';
      }
    }

    function toggle() {
      if (node.classList.contains('planet-collapsed')) expand(true);
      else {
        node.dataset.userToggled = '1';
        collapse();
      }
    }

    // 视口变化后重新计算：未手动切换时按新尺寸重新判定，已展开时同步高度
    function relayout() {
      if (node.dataset.userToggled) {
        if (!node.classList.contains('planet-collapsed')) {
          body.style.maxHeight = body.scrollHeight + 'px';
        }
        return;
      }
      measure();
    }

    var resizeTimer = null;
    window.addEventListener('resize', function () {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(relayout, 150);
    });
    window.addEventListener('orientationchange', relayout);

    // 展开态下图片加载完成会撑高，需同步更新 max-height
    body.querySelectorAll('img').forEach(function (img) {
      img.addEventListener('load', function () {
        if (!node.classList.contains('planet-collapsed')) {
          body.style.maxHeight = body.scrollHeight + 'px';
        } else if (!node.dataset.userToggled) {
          measure();
        }
      });
    });

    // 图片懒加载完成后高度会变化，补测一次
    body.querySelectorAll('img').forEach(function (img) {
      if (!img.complete) img.addEventListener('load', measure, { once: true });
    });
    measure();
    setTimeout(measure, 800); // 主题 lazyload 重排后兜底
  }

  /* ============ 模块 4：详情弹窗（当前页展示，不跳转） ============ */

  var modal = null;
  var modalLastFocus = null;

  function ensureModal() {
    if (modal) return modal;
    var el = document.createElement('div');
    el.className = 'planet-modal';
    el.dataset.open = '0';
    el.setAttribute('aria-hidden', 'true');
    el.innerHTML = [
      '<div class="planet-modal-mask"></div>',
      '<div class="planet-modal-panel" role="dialog" aria-modal="true" aria-label="动态详情">',
      '  <div class="planet-modal-head">',
      '    <img class="planet-modal-avatar" alt="">',
      '    <div class="planet-modal-meta">',
      '      <div class="planet-modal-author"></div>',
      '      <div class="planet-modal-sub"></div>',
      '    </div>',
      '    <button type="button" class="planet-modal-close" aria-label="关闭">×</button>',
      '  </div>',
      '  <h3 class="planet-modal-title"></h3>',
      '  <div class="planet-modal-body"></div>',
      '  <div class="planet-modal-actions planet-actions"></div>',
      '  <div class="planet-modal-foot"></div>',
      '</div>'
    ].join('');
    document.body.appendChild(el);

    // 点击遮罩或关闭按钮关闭；面板内容区点击不关闭
    el.addEventListener('click', function (e) {
      if (e.target.classList && e.target.classList.contains('planet-modal-mask')) closeModal();
    });
    el.querySelector('.planet-modal-close').addEventListener('click', closeModal);
    // 捕获阶段监听：即使焦点落在弹窗内的链接/输入框，Esc 也能关闭
    window.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && el.dataset.open === '1') closeModal();
    }, true);

    modal = el;
    return el;
  }

  function openModal(item, author) {
    try {
      var el = ensureModal();
      var a = author || {};
      var avatar = el.querySelector('.planet-modal-avatar');
      avatar.src = a.avatar || SITE_BASE + '/images/avatar.jpg';
      avatar.alt = a.name || '';

      el.querySelector('.planet-modal-author').textContent = a.name || '';
      var sub = el.querySelector('.planet-modal-sub');
      sub.textContent = formatDate(item.date);

      // 星球内容不展示文章标题（与信息流、文章页保持一致）
      el.querySelector('.planet-modal-title').style.display = 'none';

      var body = el.querySelector('.planet-modal-body');
      body.innerHTML = item.html || '<p>（正文为空）</p>';
      // 兜底：若图片带惰性属性，弹窗内直接加载，避免空白
      body.querySelectorAll('img').forEach(function (img) {
        var lazy = img.getAttribute('data-src');
        var src = img.getAttribute('src') || '';
        if (lazy && (!src || src.indexOf('data:image') === 0)) img.src = lazy;
      });

      // 弹窗操作栏：点赞 / 评论 / 分享，与卡片共用同一份数据
      var actBar = el.querySelector('.planet-modal-actions');
      actBar.innerHTML = '';
      var path = postPath(item.url);

      var like = document.createElement('button');
      like.type = 'button';
      like.className = 'planet-act planet-like';
      like.dataset.path = path;
      like.title = '赞';
      like.innerHTML = ICONS.like + '<span hidden></span>';
      if (isLiked(path)) like.classList.add('is-liked');
      setActCount(like, actCount(samePath(document.querySelectorAll('.planet-like'), path)[0]));
      like.addEventListener('click', function () { toggleLike(like); });

      var comment = document.createElement('button');
      comment.type = 'button';
      comment.className = 'planet-act planet-comment';
      comment.dataset.path = path;
      comment.title = '评论';
      comment.innerHTML = ICONS.comment + '<span hidden></span>';
      setActCount(comment, actCount(samePath(document.querySelectorAll('.planet-comment'), path)[0]));
      comment.addEventListener('click', function () { revealComment(path); });

      var share = document.createElement('button');
      share.type = 'button';
      share.className = 'planet-act';
      share.title = '复制链接';
      share.innerHTML = ICONS.share;
      share.addEventListener('click', function () {
        if (!navigator.clipboard) return;
        navigator.clipboard.writeText(item.url).then(function () {
          share.innerHTML = ICONS.share + '<span>已复制</span>';
          setTimeout(function () { share.innerHTML = ICONS.share; }, 1500);
        });
      });

      actBar.appendChild(like);
      actBar.appendChild(comment);
      actBar.appendChild(share);

      var foot = el.querySelector('.planet-modal-foot');
      foot.innerHTML = '';
      (item.tags || []).forEach(function (tag) {
        var name = tagName(tag);
        if (!name) return;
        var chip = document.createElement('span');
        chip.className = 'planet-modal-tag';
        chip.textContent = name;
        foot.appendChild(chip);
      });
      var open = document.createElement('a');
      open.className = 'planet-modal-open';
      open.href = item.url;
      open.textContent = '打开文章页';
      foot.appendChild(open);

      el.dataset.open = '1';
      el.setAttribute('aria-hidden', 'false');
      document.body.classList.add('planet-modal-open');
      modalLastFocus = document.activeElement;
      el.querySelector('.planet-modal-close').focus();
    } catch (err) {
      // 弹窗异常时退回原行为：跳转文章页，保证内容可达
      if (window.console && console.warn) console.warn('[planet] 弹窗打开失败', err);
      if (item && item.url) location.href = item.url;
    }
  }

  // 弹窗内点「评论」：关闭弹窗，滚动到对应卡片并展开评论框
  function revealComment(path) {
    var trigger = samePath(document.querySelectorAll('.planet-comment'), path)[0];
    var card = trigger ? trigger.closest('.timenode') : null;
    closeModal();
    if (!card) return;
    card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    var form = card.querySelector('.planet-cmt-form');
    if (form && form.hidden) {
      form.hidden = false;
      var ta = form.querySelector('.planet-cmt-textarea');
      if (ta) setTimeout(function () { ta.focus(); }, 280);
    }
  }

  function closeModal() {
    if (!modal || modal.dataset.open !== '1') return;
    modal.dataset.open = '0';
    modal.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('planet-modal-open');
    if (modalLastFocus && typeof modalLastFocus.focus === 'function') modalLastFocus.focus();
    modalLastFocus = null;
  }

  /* ============ 信息流页入口 ============ */

  // 分页：2000+ 条一次性建 DOM 会卡死页面，按页渲染
  var PAGE_SIZES = [20, 50];

  function initFeed() {
    var container = document.querySelector('.planet-feed[data-api]');
    // 主题的部分导航可能重复执行初始化，加幂等保护避免重复渲染
    if (!container || container.dataset.rendered) return;
    container.dataset.rendered = '1';

    loadFeed().then(function (data) {
      // 没有内容时给出空态提示，避免整页空白
      if (!data || !Array.isArray(data.posts) || !data.posts.length) {
        container.innerHTML = '<p class="planet-empty">还没有星球动态。</p>';
        return;
      }
      var author = data.author || {};
      var pinned = data.posts.filter(function (p) { return p && p.pinned; });
      var all = data.posts.filter(function (p) { return p && !p.pinned; });

      var state = { list: all, page: 1, size: PAGE_SIZES[0] };

      var pager = document.createElement('div');
      pager.className = 'planet-pager';
      pager.hidden = true;

      var prev = document.createElement('button');
      prev.type = 'button';
      prev.className = 'planet-pager-btn';
      prev.textContent = '上一页';

      var info = document.createElement('span');
      info.className = 'planet-pager-info';

      var next = document.createElement('button');
      next.type = 'button';
      next.className = 'planet-pager-btn';
      next.textContent = '下一页';

      var sizeLabel = document.createElement('label');
      sizeLabel.className = 'planet-pager-size';
      var sizeSelect = document.createElement('select');
      PAGE_SIZES.forEach(function (n) {
        var opt = document.createElement('option');
        opt.value = String(n);
        opt.textContent = n + ' 条/页';
        sizeSelect.appendChild(opt);
      });
      sizeSelect.value = String(state.size);
      sizeLabel.appendChild(sizeSelect);

      sizeSelect.addEventListener('change', function () {
        state.size = Number(sizeSelect.value) || PAGE_SIZES[0];
        state.page = 1;
        render(true);
      });
      prev.addEventListener('click', function () {
        if (state.page > 1) { state.page -= 1; render(true); }
      });
      next.addEventListener('click', function () {
        state.page += 1;
        render(true);
      });

      function render(scrollTop) {
        var total = Math.max(1, Math.ceil(state.list.length / state.size));
        if (state.page > total) state.page = total;
        if (state.page < 1) state.page = 1;
        var start = (state.page - 1) * state.size;
        var batch = state.list.slice(start, start + state.size);

        container.innerHTML = '';
        // 置顶帖只出现在第一页
        if (state.page === 1 && pinned.length) renderPinned(container, pinned);

        var frag = document.createDocumentFragment();
        batch.forEach(function (item) { frag.appendChild(buildPost(item, author)); });
        container.appendChild(frag);

        container.querySelectorAll('.timenode').forEach(function (node) {
          if (!node.dataset.collapseInit) setupCollapse(node);
        });
        // 主题懒加载扫描后注入的图片，需要手动接入
        if (typeof window.wrapLazyloadImages === 'function') {
          window.wrapLazyloadImages(container);
        }
        hydrateWaline(container, batch);

        info.textContent = '第 ' + state.page + ' / ' + total + ' 页';
        prev.disabled = state.page <= 1;
        next.disabled = state.page >= total;
        pager.hidden = state.list.length <= state.size;

        if (scrollTop) {
          var top = container.getBoundingClientRect().top + window.pageYOffset - 80;
          window.scrollTo({ top: top > 0 ? top : 0, behavior: 'smooth' });
        }
      }

      try {
        render(false);
        pager.appendChild(prev);
        pager.appendChild(info);
        pager.appendChild(next);
        pager.appendChild(sizeLabel);
        container.parentNode.insertBefore(pager, container.nextSibling);

        if (all.length) {
          buildFilter(container, all, function (label) {
            state.list = !label
              ? all
              : all.filter(function (item) {
                  return (item.tags || []).some(function (t) { return tagName(t) === label; });
                });
            state.page = 1;
            render(true);
          });
        }
      } catch (err) {
        container.dataset.rendered = 'error';
        if (window.console && console.warn) console.warn('[planet] 信息流渲染失败', err);
      }
    });
  }

  /* ============ 入口 ============ */

  function init() {
    if (document.querySelector('.planet-feed[data-api]')) {
      initFeed();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
