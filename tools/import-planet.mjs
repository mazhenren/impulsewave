/**
 * 知识星球备份批量导入：本地 md + images → 星球帖
 *
 * 产出与 tools/sync-planet.mjs 完全一致的结构，便于构建期脚本无差别识别：
 * - source/_posts/planet-<编号>.md（编号 ≥100000，与 Issue 编号段隔离）
 * - source/images/planet/<编号>/xxx.jpg（宽 ≤1600、JPEG 质量 80 压缩）
 *
 * 用法：
 *   node tools/import-planet.mjs --src "<备份目录>" [--start 100001] [--category 交易笔记]
 *                                [--width 1600] [--quality 80] [--force]
 *
 * 幂等：md 每次按源文件重写；已压缩过的图片默认跳过（--force 可强制重压）。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import sharp from 'sharp';

const argv = process.argv.slice(2);
function arg(name, def) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
}
const flag = name => argv.includes(name);

const SRC = arg('--src', '');
if (!SRC || !fs.existsSync(SRC)) {
  console.error('缺少 --src 或目录不存在');
  process.exit(1);
}
const START = Number(arg('--start', '100001'));
const CATEGORY = arg('--category', '交易笔记');
const WIDTH = Number(arg('--width', '1600'));
const QUALITY = Number(arg('--quality', '80'));
const FORCE = flag('--force');
const LIMIT = Number(arg('--limit', '0')) || 0;

const ROOT = process.cwd();
const POSTS_DIR = path.join(ROOT, 'source/_posts');
const IMG_ROOT = path.join(ROOT, 'source/images/planet');

/** 从正文提取 #话题（行内空白后、2~20 字、可带结尾 #） */
const TAG_RE = /(?:^|\s)#([^\s#，。！？、；：""''（）()\[\]{}<>|]{2,20})#?(?=\s|$|[，。！？、；：])/g;

function parseFile(file) {
  const raw = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const lines = raw.replace(/^\uFEFF/, '').trim().split('\n');

  // 首行：## 2021-09-27 22:51　作者
  let date = '';
  const head = (lines[0] || '').trim();
  const hm = head.match(/^##\s*(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})/);
  if (hm) {
    date = `${hm[1]} ${hm[2]}:00`;
    lines.shift();
  }

  let body = lines.join('\n').replace(/\n\s*---\s*$/, '').trim();

  // 标签：全局扫描 + 去重
  const tags = [];
  let tm;
  TAG_RE.lastIndex = 0;
  while ((tm = TAG_RE.exec(body))) {
    const t = tm[1].trim();
    if (t && !tags.includes(t)) tags.push(t);
  }

  // 删除「只由标签组成」的行，避免正文里出现孤立 #话题
  body = body
    .split('\n')
    .filter(line => {
      const s = line.trim();
      if (!s) return true;
      const onlyTags = s.replace(TAG_RE, '').trim();
      return onlyTags !== '' || s === '';
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { date, body, tags };
}

/** 标题/摘要要跳过的噪声行：日期声明、转载声明 */
function isNoiseLine(s) {
  return (
    /^\d{4}[.\-/年]\d{1,2}[.\-/月]\d{1,2}/.test(s) ||
    /^(转载|轉載|声明|聲明|免责|免責)/.test(s) ||
    s.length < 4
  );
}

/** 正文首个有效文本行做标题 */
function makeTitle(body, date) {
  const line = body
    .split('\n')
    .map(s => s.trim())
    .filter(s => s && !/^!\[/.test(s) && !/^#/.test(s) && !/^---$/.test(s))
    .find(s => !isNoiseLine(s));
  const text = (line || '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/-{3,}/g, ' ')
    .replace(/[*_`>~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const title = Array.from(text).slice(0, 24).join('').trim();
  return title || `动态 ${(date || '').slice(0, 10)}`;
}

function makeDescription(body) {
  const text = body
    .split('\n')
    .filter(s => !isNoiseLine(s.trim()))
    .join(' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/-{3,}/g, ' ')
    .replace(/[*_`>#~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(text).slice(0, 100).join('') || '星球动态';
}

/** abbrlink：按编号派生，稳定且不依赖标题（标题重复不会撞链接） */
function abbrlinkFor(num) {
  return crypto.createHash('md5').update('planet-import-' + num).digest('hex').slice(0, 8);
}

function escYaml(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/** 本地图片 → source/images/planet/<num>/，返回替换后的正文 */
async function localizeImages(body, num) {
  const dir = path.join(IMG_ROOT, String(num));
  fs.mkdirSync(dir, { recursive: true });
  let out = body;
  const re = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  const tasks = [];
  let m;
  const matches = [];
  while ((m = re.exec(body))) matches.push(m);

  for (const match of matches) {
    const [full, alt, src] = match;
    if (/^(https?:)?\/\//i.test(src) || /^data:/i.test(src)) continue;
    const srcFile = path.join(SRC, decodeURIComponent(src));
    if (!fs.existsSync(srcFile)) {
      console.warn(`  ! 缺图 ${src} (#${num})`);
      continue;
    }
    const name = path.basename(srcFile);
    const dest = path.join(dir, name);
    tasks.push((async () => {
      const need = FORCE || !fs.existsSync(dest);
      if (need) {
        try {
          const input = sharp(srcFile, { failOn: 'none' });
          const meta = await input.metadata();
          let pipe = input;
          if (meta.width && meta.width > WIDTH) {
            pipe = pipe.resize({ width: WIDTH, withoutEnlargement: true });
          }
          const buf = await pipe.jpeg({ quality: QUALITY, mozjpeg: true, progressive: true }).toBuffer();
          const origin = fs.statSync(srcFile).size;
          fs.writeFileSync(dest, buf.length < origin ? buf : fs.readFileSync(srcFile));
        } catch (e) {
          fs.copyFileSync(srcFile, dest);
        }
      }
    })());

    const sitePath = `/images/planet/${num}/${encodeURIComponent(name).replace(/%2F/g, '/')}`;
    out = out.split(full).join(`![${alt}](${sitePath})`);
  }
  await Promise.all(tasks);
  return out;
}

async function main() {
  const files = fs
    .readdirSync(SRC)
    .filter(f => /^\d{8}_\d{4}_\d+\.md$/.test(f))
    .sort()
    .slice(0, LIMIT || undefined);

  console.log(`源文件 ${files.length} 篇，编号 ${START} 起，分类「${CATEGORY}」，图片宽 ≤${WIDTH} q${QUALITY}`);

  fs.mkdirSync(POSTS_DIR, { recursive: true });
  let ok = 0;
  let skipped = 0;

  for (let i = 0; i < files.length; i++) {
    const num = START + i;
    const { date, body, tags } = parseFile(path.join(SRC, files[i]));
    if (!body) {
      skipped++;
      continue;
    }
    const title = makeTitle(body, date);
    const description = makeDescription(body);
    const withImages = await localizeImages(body, num);

    const fm = ['---', `title: "${escYaml(title)}"`];
    if (date) fm.push(`date: ${date}`);
    fm.push(`description: "${escYaml(description)}"`);
    fm.push(`abbrlink: ${abbrlinkFor(num)}`);
    fm.push('categories:', `  - ${CATEGORY}`);
    if (tags.length) {
      fm.push('tags:');
      for (const t of tags) fm.push(`  - ${t}`);
    }
    fm.push('comments:', '  enabled: false', '---');

    fs.writeFileSync(path.join(POSTS_DIR, `planet-${num}.md`), fm.join('\n') + '\n\n' + withImages.trim() + '\n', 'utf8');
    ok++;
    if (ok % 100 === 0) console.log(`  已生成 ${ok} 篇（#${num}）`);
  }

  console.log(`完成：生成 ${ok}，跳过 ${skipped}`);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
