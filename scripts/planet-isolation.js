/**
 * 星球帖判定与隔离：星球帖保留独立文章页与 /plants/ 信息流，
 * 从专栏列表（/posts/）与日期归档（/archives/）排除；
 * 分类、标签、站内搜索、RSS 等其它出口仍包含星球帖。
 *
 * 归档排除的原因：2000+ 篇帖会产生数百个分页且单页体积巨大，
 * 实测占掉站点近一半体积与构建时间，而归档页几乎没有访问价值。
 *
 * 判定依据：tools/sync-planet.mjs 生成的帖子文件名为 planet-<Issue编号>.md。
 * v2 主题对 front matter 做严格 schema 校验，因此星球帖不再带自定义 planet 字段。
 *
 * 机制：
 * - 不再改写 hexo.locals.posts：全局过滤会连带影响归档/标签/分类/搜索/RSS。
 * - 覆盖 hexo-generator-index（/posts/ 列表）的生成器，在分页前剔除星球帖；
 *   其余生成器（archive/tag/category/feed/searchdb/sitemap）读取全量 posts。
 * - 星球帖文章页由下面的 post 生成器覆盖负责生成，prev/next 只在同类内容里串联。
 *
 * 升级注意：依赖 hexo.locals.getters / set / invalidate 内部结构，Hexo 大版本升级需回归验证。
 */
'use strict';

const pagination = require('hexo-pagination');

// 判定规则只在 scripts/planet-source.js 维护一份，避免各脚本漂移
const { PLANET_SOURCE, parseIssueNumber } = require('./planet-source');
// 与 hexo-abbrlink 相同的 crc32 算法：新同步的帖子文件尚无 abbrlink，
// 而 abbrlink 插件要到渲染阶段才赋值，before_generate 阶段只能自行推算
const crc32 = require('hexo-abbrlink/lib/crc32');

/** 星球帖的永久链接 id：已有 abbrlink 用存量值，否则按标题复算（与 abbrlink 插件一致） */
function planetLinkId(post) {
  if (post.abbrlink) return String(post.abbrlink);
  const title = String(post.title || '');
  if (!title) return String(parseIssueNumber(post.source));
  return (crc32.str(title) >>> 0).toString(16);
}

/** 星球帖判定：文件名 planet-<n>.md */
function isPlanetPost(p) {
  return !!p && typeof p.source === 'string' && PLANET_SOURCE.test(p.source);
}

/**
 * 星球贴文章页统一迁到 /plants/<abbrlink>/。
 *
 * post.path 是只读虚拟属性，由 post_permalink 过滤器链计算；
 * 且 Hexo 的过滤器是「值传递」的：priority 10 的内置过滤器先把 Post 转成
 * 字符串 `posts/<abbrlink>/`，所以这里以 priority 11 在其后拿到字符串再改写。
 * 星球帖 id 集合从 Post 模型懒加载，避免依赖过滤器执行时机。
 */
let planetIdCache = null;

function collectPlanetIds() {
  const ids = new Set();
  try {
    hexo.model('Post').find({ published: true }).each(post => {
      const num = parseIssueNumber(post && post.source);
      if (num != null) ids.add(planetLinkId(post));
    });
  } catch (err) {
    hexo.log.warn('[planet-path] 收集星球帖 id 失败：%s', err.message);
  }
  return ids;
}

/** 生成阶段模型已完整，此时缓存才是可靠的 */
hexo.extend.filter.register('before_generate', function () {
  planetIdCache = collectPlanetIds();
  hexo.log.info('[planet-path] 已识别星球帖 %s 篇', planetIdCache.size);
}, 1);

function planetIds() {
  // 处理阶段的模型可能尚未加载完，不能缓存，否则会把空集合固化下来
  return planetIdCache || collectPlanetIds();
}

hexo.extend.filter.register('post_permalink', function (permalink) {
  const raw = String(permalink == null ? '' : permalink);
  const m = raw.match(/^(\/?)posts\/([^/]+)\/$/);
  if (!m || !planetIds().has(m[2])) return permalink;
  return m[1] + 'plants/' + m[2] + '/';
}, 11);

/**
 * 旧地址兜底：星球帖原先位于 /posts/<abbrlink>/，为已分享的链接生成跳转页。
 * 输出纯 HTML 字符串（无主题布局），不影响专栏文章的同名路径。
 */
hexo.extend.generator.register('planet-legacy-redirect', function () {
  const siteUrl = String(this.config.url || '').replace(/\/+$/, '');
  return this.model('Post').find({ published: true }).toArray()
    .filter(isPlanetPost)
    // 批量导入帖（编号 ≥100000）从未在 /posts/ 下发布过，无需旧地址跳转页
    .filter(post => (parseIssueNumber(post.source) || 0) < 100000)
    .map(post => {
      const id = planetLinkId(post);
      const target = siteUrl + '/plants/' + id + '/';
      return {
        path: 'posts/' + id + '/index.html',
        data: [
          '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">',
          '<title>页面已迁移</title>',
          '<link rel="canonical" href="' + target + '">',
          '<meta name="robots" content="noindex">',
          '<meta http-equiv="refresh" content="0; url=' + target + '">',
          '<script>location.replace(' + JSON.stringify(target) + ');</script>',
          '</head><body>',
          '<p>页面已迁移到 <a href="' + target + '">' + target + '</a></p>',
          '</body></html>'
        ].join('')
      };
    });
});

/**
 * 覆盖 hexo-generator-index（node_modules/hexo-generator-index/lib/generator.js）：
 * 与内置逻辑一致，只在排序后剔除星球帖，保证 /posts/ 只出现专栏文章。
 */
function indexGenerator(locals) {
  const config = this.config;
  const ig = config.index_generator || {};
  const posts = locals.posts
    .sort(ig.order_by || '-date')
    .filter(p => !isPlanetPost(p));

  posts.data.sort((a, b) => (b.sticky || 0) - (a.sticky || 0));

  const paginationDir = ig.pagination_dir || config.pagination_dir || 'page';
  const path = ig.path || '';

  return pagination(path, posts, {
    perPage: ig.per_page || config.per_page,
    layout: ig.layout || ['index', 'archive'],
    format: paginationDir + '/%d/',
    data: {
      __index: true
    }
  });
}

hexo.extend.generator.register('index', indexGenerator);

/**
 * 覆盖 hexo-generator-archive：归档页只收专栏文章。
 * 逻辑与内置生成器一致，仅在排序后剔除星球帖。
 */
function archiveGenerator(locals) {
  const config = this.config;
  const ag = config.archive_generator || {};
  const paginationDir = config.pagination_dir || 'page';
  const perPage = ag.per_page == null ? config.per_page : ag.per_page;

  let archiveDir = String(config.archive_dir || 'archives');
  if (archiveDir[archiveDir.length - 1] !== '/') archiveDir += '/';

  const allPosts = locals.posts.sort(ag.order_by || '-date').filter(p => !isPlanetPost(p));
  const result = [];
  if (!allPosts.length) return result;

  const fmtNum = num => String(num).padStart(2, '0');

  function generate(path, posts, options = {}) {
    options.archive = true;
    result.push(...pagination(path, posts, {
      perPage,
      layout: ['archive', 'index'],
      format: paginationDir + '/%d/',
      data: options
    }));
  }

  generate(archiveDir, allPosts);
  if (!ag.yearly) return result;

  const grouped = {};
  allPosts.forEach(post => {
    const year = post.date.year();
    const month = post.date.month() + 1;
    if (!grouped[year]) grouped[year] = Array.from({ length: 13 }, () => []);
    grouped[year][0].push(post);
    grouped[year][month].push(post);
    if (ag.daily) {
      const day = post.date.date();
      if (!grouped[year][month].day) grouped[year][month].day = {};
      (grouped[year][month].day[day] || (grouped[year][month].day[day] = [])).push(post);
    }
  });

  const { Query } = this.model('Post');

  Object.keys(grouped).forEach(yearKey => {
    const year = +yearKey;
    const data = grouped[yearKey];
    const url = archiveDir + year + '/';
    if (!data[0].length) return;

    generate(url, new Query(data[0]), { year });
    if (!ag.monthly && !ag.daily) return;

    for (let month = 1; month <= 12; month++) {
      const monthData = data[month];
      if (!monthData.length) continue;
      if (ag.monthly) {
        generate(url + fmtNum(month) + '/', new Query(monthData), { year, month });
      }
      if (!ag.daily) continue;
      for (let day = 1; day <= 31; day++) {
        const dayData = monthData.day && monthData.day[day];
        if (!dayData || !dayData.length) continue;
        generate(url + fmtNum(month) + '/' + fmtNum(day) + '/', new Query(dayData), { year, month, day });
      }
    }
  });

  return result;
}

hexo.extend.generator.register('archive', archiveGenerator);

/**
 * 主题的 layout/archive.ejs 不走分页数据，而是直接遍历 site.posts，
 * 因此只剔除生成器数据不足以让星球帖离开归档页（每页仍会内联全部帖子）。
 * 这里在构建期给该视图打最小补丁：遍历前先过滤星球帖。
 * 补丁依赖模板原文的那一行，主题升级若改写它会失败——失败只告警，不阻断构建。
 */
hexo.extend.filter.register('template_locals', function (locals) {
  if (locals && typeof locals.isPlanetPost !== 'function') locals.isPlanetPost = isPlanetPost;
  return locals;
});

hexo.extend.filter.register('before_generate', function () {
  let view = null;
  try {
    view = hexo.theme.getView('archive');
  } catch (err) {
    view = null;
  }
  const content = view && view.data && view.data._content;
  if (typeof content !== 'string') {
    hexo.log.warn('[planet-archive] 未取到归档模板，跳过补丁');
    return;
  }
  const needle = "site.posts.sort('date', -1).each(function(post) {";
  if (content.indexOf(needle) === -1) {
    hexo.log.warn('[planet-archive] 归档模板结构与预期不一致，跳过补丁（归档页仍会包含星球帖）');
    return;
  }
  hexo.theme.setView('archive.ejs', content.replace(needle,
    "site.posts.filter(function(p) { return !isPlanetPost(p) }).sort('date', -1).each(function(post) {"));
  hexo.log.info('[planet-archive] 归档模板已打补丁：排除星球帖');
}, 3);

/**
 * 覆盖内置 post 生成器（node_modules/hexo/dist/plugins/generator/post.js 逻辑）：
 * 星球帖文章页必须仍然生成，prev/next 只在同类内容里串联，
 * 避免博客文章页出现「下一篇：星球帖」。
 */
function postGenerator() {
  const query = {};
  if (!this.config.future) query.date = { $lte: Date.now() };
  if (!this._showDrafts()) query.published = true;

  const allPosts = this.model('Post').find(query).sort('-date').toArray();
  const blogPosts = allPosts.filter(p => !isPlanetPost(p));
  const planetPosts = allPosts.filter(isPlanetPost);
  const indexOf = new Map();
  blogPosts.forEach((p, i) => indexOf.set(p._id, i));
  planetPosts.forEach((p, i) => indexOf.set(p._id, i));

  return allPosts.map(post => {
    const { path, layout } = post;
    if (!layout || layout === 'false') {
      return { path, data: post.content };
    }

    const siblings = isPlanetPost(post) ? planetPosts : blogPosts;
    const i = indexOf.get(post._id);
    if (i > 0) post.prev = siblings[i - 1];
    if (i < siblings.length - 1) post.next = siblings[i + 1];

    const layouts = ['post', 'page', 'index'];
    if (layout !== 'post') layouts.unshift(layout);
    post.__post = true;
    return { path, layout: layouts, data: post };
  });
}

hexo.extend.generator.register('post', postGenerator);

module.exports = { isPlanetPost, PLANET_SOURCE };
