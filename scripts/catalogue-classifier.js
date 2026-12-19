'use strict';

// Canonicalizes only clearly identifiable cross-domain content. The CMS source
// category remains authoritative unless a strong concert, sports, or short-drama
// signal is present in its explicit tags/classes.
const SHORT_DRAMA_CATEGORY_IDS = new Set(['46', '47', '48', '49', '50', '51', '52', '53']);
const SHORT_DRAMA_CATEGORY_NAMES = new Set([
  '短剧', '爽文短剧', '现代都市', '脑洞悬疑', '年代穿越',
  '古装仙侠', '反转爽剧', '女频恋爱', '成长逆袭'
]);
const SPORTS_CATEGORY_NAMES = new Set(['体育', '足球', '篮球', 'NBA']);
const REGIONAL_DRAMA_CATEGORIES = new Set(['欧美剧', '台湾剧', '香港剧', '韩国剧', '日本剧', '海外剧', '泰国剧']);
const SHORT_DRAMA_TITLE_PATTERNS = [
  /(?:重生|穿越|归来|开局).{0,10}(?:逆袭|复仇|打脸|首富|战神|神医|总裁|女帝|龙王|豪门|千金|大佬|奶爸|无敌)/,
  /(?:战神|龙王|神医|赘婿|神豪|首富|女帝|奶爸|总裁|千金|大佬|萌宝).{0,8}(?:归来|下山|逆袭|复仇|打脸|觉醒)/,
  /(?:逆袭|复仇|打脸).{0,10}(?:首富|千金|豪门|总裁|女帝|大佬)/
];
const FOOTBALL_MARKERS = [
  '足球', '法甲', '英超', '西甲', '意甲', '德甲', '中超', '中甲',
  '欧冠', '世界杯', '欧洲杯', '亚洲杯', '世俱杯', '足总杯', '国足'
];
const BASKETBALL_MARKERS = ['NBA', 'CBA', 'WNBA', '篮球', '男篮', '女篮'];
const SPORTS_MARKERS = [
  ...FOOTBALL_MARKERS, ...BASKETBALL_MARKERS, '网球', '乒乓', '羽毛球',
  '排球', '棒球', '橄榄球', 'F1', '赛车', 'UFC', '拳击', '冰球',
  '斯诺克', '高尔夫', '电竞赛事'
];
const CONCERT_MARKERS = [
  '演唱会', '音乐会', '巡回演唱', '演唱会现场', 'concert',
  'live concert', 'live tour', 'music festival', '音乐节'
];
const SHORT_DRAMA_TAG_MARKERS = [
  '短剧', '微短剧', '爽剧', '爽文', '重生', '逆袭', '赘婿', '战神',
  '神豪', '龙王', '马甲', '萌宝', '闪婚', '复仇', '打脸', '下山',
  '归来', '开局', '女帝', '首富', '鉴宝', '神医', '天师', '奶爸',
  '总裁', '千金', '大佬', '豪门', '替嫁', '契约', '觉醒', '系统',
  '无敌', '成长逆袭', '反转爽剧', '女频恋爱', '年代穿越',
  '古装仙侠', '脑洞悬疑', '现代都市'
];

function valueOf(item, key) {
  if (!item || typeof item !== 'object') return '';
  const metadata = item.metadata && typeof item.metadata === 'object' ? item.metadata : {};
  const value = item[key] ?? metadata[key];
  if (Array.isArray(value)) return value.map(String).join(' ');
  return value == null ? '' : String(value);
}

function normalizeText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function includesAny(value, markers) {
  const text = normalizeText(value);
  return markers.some(marker => text.includes(normalizeText(marker)));
}

function hasTaggedMarker(item, markers) {
  const tagText = [valueOf(item, 'vod_tag'), valueOf(item, 'vod_class')]
    .filter(Boolean)
    .join(' ');
  if (!tagText) return false;

  // CMS tag/class fields are commonly comma-, slash-, or pipe-delimited.
  // Substring matching also accepts compound labels such as "重生爽剧".
  return includesAny(tagText, markers);
}

function hasShortDramaTitlePattern(title) {
  const normalized = normalizeText(title);
  return SHORT_DRAMA_TITLE_PATTERNS.some(pattern => pattern.test(normalized));
}

function isProtectedFromShortDramaTropes(sourceName) {
  return sourceName === '电影' ||
    /片$/.test(sourceName) ||
    /综艺$/.test(sourceName) ||
    /动漫$/.test(sourceName) ||
    REGIONAL_DRAMA_CATEGORIES.has(sourceName);
}

function getSourceName(sourceCategory) {
  if (typeof sourceCategory === 'string') return sourceCategory;
  return sourceCategory && sourceCategory.name ? String(sourceCategory.name) : '';
}

function getSourceId(sourceCategory, item) {
  if (sourceCategory && typeof sourceCategory === 'object' && sourceCategory.id != null) {
    return String(sourceCategory.id);
  }
  return valueOf(item, 'type_id');
}

function resolveTargetCategory(item, sourceCategory) {
  const sourceName = getSourceName(sourceCategory) || '未分类';
  const sourceId = getSourceId(sourceCategory, item);
  const title = valueOf(item, 'name') || valueOf(item, 'vod_name');
  const searchable = [
    title,
    valueOf(item, 'vod_tag'),
    valueOf(item, 'vod_class'),
    valueOf(item, 'vod_remarks')
  ].join(' ');

  if (sourceName === '待核验') return '待核验';

  // Sports must win over a bad CMS short-drama category assignment.
  if (SPORTS_CATEGORY_NAMES.has(sourceName)) return sourceName;
  if (includesAny(searchable, FOOTBALL_MARKERS)) return '足球';
  if (includesAny(searchable, BASKETBALL_MARKERS)) {
    return includesAny(searchable, ['NBA']) ? 'NBA' : '篮球';
  }
  if (includesAny(searchable, SPORTS_MARKERS)) return '体育';

  // Concert/live-event content is separated from all variety-show categories.
  if (includesAny(searchable, CONCERT_MARKERS)) return '演唱会';

  // The eight dedicated CMS short-drama categories are one content type.
  if (SHORT_DRAMA_CATEGORY_IDS.has(sourceId) || SHORT_DRAMA_CATEGORY_NAMES.has(sourceName)) {
    return '短剧';
  }

  // An explicit short-drama label in the title is definitive.
  if (includesAny(title, ['短剧', '微短剧', '爽剧', '爽文短剧'])) return '短剧';

  // Films, variety, anime and regional/foreign series stay in their source
  // category when a common story trope appears as metadata.
  if (isProtectedFromShortDramaTropes(sourceName)) return sourceName;

  // Generic Chinese drama categories can be overridden by explicit CMS tags.
  // Compound title patterns catch clear short-drama titles without treating a
  // lone word such as "重生" as conclusive evidence.
  if (hasTaggedMarker(item, SHORT_DRAMA_TAG_MARKERS)) return '短剧';
  if (hasShortDramaTitlePattern(title)) return '短剧';

  return sourceName;
}

function getCategoryNameFromFileName(fileName) {
  if (typeof fileName !== 'string') return '';
  return fileName.replace(/_(?:[A-Z]|Other)\.json$/, '');
}

module.exports = {
  SHORT_DRAMA_CATEGORY_IDS,
  SHORT_DRAMA_CATEGORY_NAMES,
  resolveTargetCategory,
  getCategoryNameFromFileName
};
