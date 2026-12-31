/* ==========================================================================
 * 小书童语文工作台 v3.0 — 独立中文发音词典与多音字/变调规则引擎
 * --------------------------------------------------------------------------
 * 同时支持浏览器端（window.YW.PronunciationDict）与 Node.js 本地批量生成程序
 * （require('./js/pronunciation-dict.js')），保证前后端读音规则与缓存标识 100% 一致。
 *
 * 发音优先级（严格遵循四级规则）：
 *   1. 家长手动指定的正确读音（CloudBase 多端同步 ttsPronunciations）
 *   2. 当前教材已标注的拼音（识字表 / 说文解字 / PINYIN_MAP）
 *   3. 当前词语及上下文对应的读音（多音字词典 + 一/不变调 + 轻声 + 儿化音 + 古诗读音）
 *   4. 语音模型自动判断
 * ========================================================================== */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    const YW = (root.YW = root.YW || {});
    YW.PronunciationDict = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const TONE_CHAR_TO_NUM = {
    'ā': ['a', 1], 'á': ['a', 2], 'ǎ': ['a', 3], 'à': ['a', 4],
    'ō': ['o', 1], 'ó': ['o', 2], 'ǒ': ['o', 3], 'ò': ['o', 4],
    'ē': ['e', 1], 'é': ['e', 2], 'ě': ['e', 3], 'è': ['e', 4],
    'ī': ['i', 1], 'í': ['i', 2], 'ǐ': ['i', 3], 'ì': ['i', 4],
    'ū': ['u', 1], 'ú': ['u', 2], 'ǔ': ['u', 3], 'ù': ['u', 4],
    'ǖ': ['v', 1], 'ǘ': ['v', 2], 'ǚ': ['v', 3], 'ǜ': ['v', 4],
    'ü': ['v', 0]
  };

  const NUM_TO_TONE_VOWEL = {
    a: ['ā', 'á', 'ǎ', 'à', 'a'],
    o: ['ō', 'ó', 'ǒ', 'ò', 'o'],
    e: ['ē', 'é', 'ě', 'è', 'e'],
    i: ['ī', 'í', 'ǐ', 'ì', 'i'],
    u: ['ū', 'ú', 'ǔ', 'ù', 'u'],
    v: ['ǖ', 'ǘ', 'ǚ', 'ǜ', 'ü']
  };

  const INITIALS = [
    'zh', 'ch', 'sh',
    'b', 'p', 'm', 'f', 'd', 't', 'n', 'l',
    'g', 'k', 'h', 'j', 'q', 'x',
    'r', 'z', 'c', 's', 'y', 'w'
  ];

  // ---------------- 核心多音字上下文词典（按最长词优先匹配） ----------------
  // 格式：{ 词/语境: { 字符索引或字符: 数字声调拼音 } }
  const CONTEXT_POLYPHONE_DICT = {
    // 重点八大高频多音字（行、长、重、乐、好、得、着、地）
    '银行': { '行': 'hang2' },
    '银行家': { '行': 'hang2' },
    '行业': { '行': 'hang2' },
    '内行': { '行': 'hang2' },
    '外行': { '行': 'hang2' },
    '一行': { '行': 'hang2' },
    '排行': { '行': 'hang2' },
    '行列': { '行': 'hang2' },
    '行家': { '行': 'hang2' },
    '行走': { '行': 'xing2' },
    '行动': { '行': 'xing2' },
    '步行': { '行': 'xing2' },
    '飞行': { '行': 'xing2' },
    '旅行': { '行': 'xing2' },
    '行为': { '行': 'xing2' },
    '行驶': { '行': 'xing2' },
    '人行道': { '行': 'xing2' },

    '长江': { '长': 'chang2' },
    '长城': { '长': 'chang2' },
    '长处': { '长': 'chang2' },
    '特长': { '长': 'chang2' },
    '长短': { '长': 'chang2' },
    '漫长': { '长': 'chang2' },
    '细长': { '长': 'chang2' },
    '长大': { '长': 'zhang3' },
    '成长': { '长': 'zhang3' },
    '生长': { '长': 'zhang3' },
    '校长': { '长': 'zhang3' },
    '班长': { '长': 'zhang3' },
    '家长': { '长': 'zhang3' },
    '长辈': { '长': 'zhang3' },
    '年长': { '长': 'zhang3' },

    '重新': { '重': 'chong2' },
    '重复': { '重': 'chong2' },
    '重逢': { '重': 'chong2' },
    '重叠': { '重': 'chong2' },
    '重阳': { '重': 'chong2' },
    '重重': { '重': 'chong2' },
    '重量': { '重': 'zhong4' },
    '重要': { '重': 'zhong4' },
    '严重': { '重': 'zhong4' },
    '沉重': { '重': 'zhong4' },
    '庄重': { '重': 'zhong4' },
    '珍重': { '重': 'zhong4' },
    '重视': { '重': 'zhong4' },

    '音乐': { '乐': 'yue4' },
    '乐器': { '乐': 'yue4' },
    '乐曲': { '乐': 'yue4' },
    '乐队': { '乐': 'yue4' },
    '乐谱': { '乐': 'yue4' },
    '奏乐': { '乐': 'yue4' },
    '快乐': { '乐': 'le4' },
    '欢乐': { '乐': 'le4' },
    '乐趣': { '乐': 'le4' },
    '乐观': { '乐': 'le4' },
    '乐意': { '乐': 'le4' },
    '可乐': { '乐': 'le4' },

    '好人': { '好': 'hao3' },
    '美好': { '好': 'hao3' },
    '好处': { '好': 'hao3' },
    '好像': { '好': 'hao3' },
    '友好': { '好': 'hao3' },
    '爱好': { '好': 'hao4' },
    '好奇': { '好': 'hao4' },
    '好客': { '好': 'hao4' },
    '好学': { '好': 'hao4' },
    '好胜': { '好': 'hao4' },
    '喜好': { '好': 'hao4' },

    '得到': { '得': 'de2' },
    '获得': { '得': 'de2' },
    '得意': { '得': 'de2' },
    '心得': { '得': 'de2' },
    '得分': { '得': 'de2' },
    '值得': { '得': 'de2' },
    '跑得快': { '得': 'de5' },
    '飞得高': { '得': 'de5' },
    '写得好': { '得': 'de5' },
    '说得对': { '得': 'de5' },
    '觉得': { '得': 'de5' },
    '记得': { '得': 'de5' },
    '懂得': { '得': 'de5' },
    '舍得': { '得': 'de5' },
    '得去': { '得': 'dei3' },
    '非得': { '得': 'dei3' },
    '总得': { '得': 'dei3' },
    '就得': { '得': 'dei3' },
    '还得': { '还': 'hai2', '得': 'dei3' },

    '看着': { '着': 'zhe5' },
    '笑着': { '着': 'zhe5' },
    '顺着': { '着': 'zhe5' },
    '沿着': { '着': 'zhe5' },
    '听着': { '着': 'zhe5' },
    '拿着': { '着': 'zhe5' },
    '着火': { '着': 'zhao2' },
    '着急': { '着': 'zhao2' },
    '睡着': { '着': 'zhao2' },
    '着凉': { '着': 'zhao2' },
    '摸不着': { '着': 'zhao2' },
    '找不着': { '着': 'zhao2' },
    '着落': { '着': 'zhuo2' },
    '穿着': { '着': 'zhuo2' },
    '沉着': { '着': 'zhuo2' },
    '着陆': { '着': 'zhuo2' },
    '着手': { '着': 'zhuo2' },

    '土地': { '地': 'di4' },
    '大地': { '地': 'di4' },
    '地方': { '地': 'di4' },
    '田地': { '地': 'di4' },
    '地面': { '地': 'di4' },
    '地图': { '地': 'di4' },
    '地球': { '地': 'di4' },
    '慢慢地': { '地': 'de5' },
    '轻轻地': { '地': 'de5' },
    '悄悄地': { '地': 'de5' },
    '静静地': { '地': 'de5' },
    '仔细地': { '地': 'de5' },
    '迅速地': { '地': 'de5' },
    '认真地': { '地': 'de5' },
    '渐渐地': { '地': 'de5' },
    '飞快地': { '地': 'de5' },

    // 四年级上册课本核心多音字词组
    '薄雾': { '薄': 'bo2' },
    '单薄': { '薄': 'bo2' },
    '薄弱': { '薄': 'bo2' },
    '薄片': { '薄': 'bao2' },
    '薄饼': { '薄': 'bao2' },
    '薄荷': { '薄': 'bo4' },
    '闷雷': { '闷': 'men4' },
    '闷热': { '闷': 'men1' },
    '闷声': { '闷': 'men1' },
    '风号浪吼': { '号': 'hao2' },
    '号叫': { '号': 'hao2' },
    '口号': { '号': 'hao4' },
    '称为': { '称': 'cheng1' },
    '称赞': { '称': 'cheng1' },
    '称心': { '称': 'chen4' },
    '匀称': { '称': 'chen4' },
    '系铃铛': { '系': 'ji4' },
    '系鞋带': { '系': 'ji4' },
    '关系': { '系': 'xi4' },
    '联系': { '系': 'xi4' },
    '麻雀': { '雀': 'que4' },
    '家雀儿': { '雀': 'qiao3' },
    '降落': { '降': 'jiang4' },
    '投降': { '降': 'xiang2' },
    '弯曲': { '曲': 'qu1' },
    '曲线': { '曲': 'qu1' },
    '歌曲': { '曲': 'qu3' },
    '少女': { '少': 'shao4' },
    '少年': { '少': 'shao4' },
    '多少': { '少': 'shao3' },
    '血液': { '血': 'xue4' },
    '鲜血': { '血': 'xue4' },
    '血淋淋': { '血': 'xie3' },
    '心脏': { '脏': 'zang4' },
    '肝脏': { '脏': 'zang4' },
    '肮脏': { '脏': 'zang1' },
    '露面': { '露': 'lou4' },
    '露马脚': { '露': 'lou4' },
    '露珠': { '露': 'lu4' },
    '露水': { '露': 'lu4' },
    '角色': { '角': 'jue2' },
    '主角': { '角': 'jue2' },
    '角落': { '角': 'jiao3' },
    '哄堂大笑': { '哄': 'hong1' },
    '哄骗': { '哄': 'hong3' },
    '起哄': { '哄': 'hong4' },
    '铁钉': { '钉': 'ding1' },
    '钉钉子': { '钉': 'ding4' },
    '旋转': { '旋': 'xuan2', '转': 'zhuan3' },
    '旋风': { '旋': 'xuan4' },
    '宁可': { '宁': 'ning4' },
    '宁愿': { '宁': 'ning4' },
    '安宁': { '宁': 'ning2' },
    '宁静': { '宁': 'ning2' },
    '要求': { '要': 'yao1' },
    '需要': { '要': 'yao4' },
    '将军': { '将': 'jiang1' },
    '大将': { '将': 'jiang4' },
    '飞将': { '将': 'jiang4' },
    '将士': { '将': 'jiang4' },
    '归还': { '还': 'huan2' },
    '还来就菊花': { '还': 'huan2' },
    '边塞': { '塞': 'sai4' },
    '塞外': { '塞': 'sai4' },
    '出塞': { '塞': 'sai4' },
    '堵塞': { '塞': 'se4' },
    '塞子': { '塞': 'sai1' },
    '模模糊糊': { '模': 'mo2' },
    '模仿': { '模': 'mo2' },
    '模样': { '模': 'mu2' },
    '相片': { '相': 'xiang4' },
    '照相': { '相': 'xiang4' },
    '相信': { '相': 'xiang1' },
    '挣扎': { '挣': 'zheng1', '扎': 'zha2' },
    '扎针': { '扎': 'zha1' },
    '包扎': { '扎': 'za1' },
    '应该': { '应': 'ying1' },
    '答应': { '应': 'ying4' },
    '呼应': { '应': 'ying4' },
    '分量': { '分': 'fen4' },
    '分别': { '分': 'fen1' },
    '动弹': { '弹': 'tan2' },
    '子弹': { '弹': 'dan4' },
    '落下': { '落': 'luo4' },
    '丢三落四': { '落': 'la4' },
    '大大咧咧': { '咧': 'lie1' },
    '朝霞': { '朝': 'zhao1' },
    '朝阳': { '朝': 'zhao1' },
    '朝着': { '朝': 'chao2', '着': 'zhe5' },
    '盛开': { '盛': 'sheng4' },
    '盛饭': { '盛': 'cheng2' },
    '相处': { '处': 'chu3' },
    '处理': { '处': 'chu3' },
    '住处': { '处': 'chu4' },
    '兴致': { '兴': 'xing4' },
    '高兴': { '兴': 'xing4' },
    '兴奋': { '兴': 'xing1' },
    '挑衅': { '挑': 'tiao3' },
    '挑选': { '挑': 'tiao1' },
    '扇子': { '扇': 'shan4' },
    '扇风': { '扇': 'shan1' },
    '铺满': { '铺': 'pu1' },
    '店铺': { '铺': 'pu4' },
    '调动': { '调': 'diao4' },
    '调整': { '调': 'tiao2' },
    '声调': { '调': 'diao4' }
  };

  // ---------------- 古诗特殊读音与多音字纠正 ----------------
  const POEM_SPECIAL_READINGS = {
    '但使龙城飞将在': { '将': 'jiang4' },
    '不教胡马度阴山': { '教': 'jiao4' },
    '秦时明月汉时关': { '关': 'guan1' },
    '一道残阳铺水中': { '铺': 'pu1' },
    '半江瑟瑟半江红': { '瑟': 'se4' },
    '可怜九月初三夜': { '怜': 'lian2' },
    '露似真珠月似弓': { '露': 'lu4', '似': 'si4' },
    '横看成岭侧成峰': { '横': 'heng2' },
    '远近高低各不同': { '同': 'tong2' },
    '骚人阁笔费评章': { '阁': 'ge2' },
    '梅须逊雪三分白': { '逊': 'xun4' },
    '空山不见人': { '空': 'kong1' },
    '但闻人语响': { '闻': 'wen2' },
    '返景入深林': { '景': 'ying3' }, // 教材四上《鹿柴》通“影”，读 yǐng（若老师要求 jǐng 可在发音纠错覆盖）
    '鹿柴': { '柴': 'zhai4' },       // 四上《鹿柴》必考特读 zhài！
    '复照青苔上': { '苔': 'tai2' },
    '醉卧沙场君莫笑': { '场': 'chang3' },
    '古来征战几人回': { '几': 'ji3' },
    '生当作人杰': { '当': 'dang1' },
    '死亦为鬼雄': { '为': 'wei2' },
    '至今思项羽': { '项': 'xiang4' },
    '不肯过江东': { '肯': 'ken3' },
    '千里黄云白日曛': { '曛': 'xun1' },
    '莫愁前路无知己': { '己': 'ji3' },
    '天下谁人不识君': { '识': 'shi2' },
    '长风破浪会有时': { '长': 'chang2' },
    '还来就菊花': { '还': 'huan2' },
    '少小离家老大回': { '少': 'shao4' }
  };

  // ---------------- 一 / 不 常见变调词表 ----------------
  const YI_BU_SANDHI_WORDS = {
    '一个': { '一': 'yi2' },
    '一定': { '一': 'yi2' },
    '一样': { '一': 'yi2' },
    '一致': { '一': 'yi2' },
    '一共': { '一': 'yi2' },
    '一半': { '一': 'yi2' },
    '一片': { '一': 'yi2' },
    '一下': { '一': 'yi2' },
    '一切': { '一': 'yi2' },
    '一阵': { '一': 'yi2' },
    '一座': { '一': 'yi2' },
    '一道': { '一': 'yi2' },
    '一遍': { '一': 'yi2' },
    '一瞬间': { '一': 'yi2' },
    '一天': { '一': 'yi4' },
    '一年': { '一': 'yi4' },
    '一起': { '一': 'yi4' },
    '一直': { '一': 'yi4' },
    '一边': { '一': 'yi4' },
    '一生': { '一': 'yi4' },
    '一身': { '一': 'yi4' },
    '一只': { '一': 'yi4' },
    '一条': { '一': 'yi4' },
    '一棵': { '一': 'yi4' },
    '不是': { '不': 'bu2' },
    '不对': { '不': 'bu2' },
    '不要': { '不': 'bu2' },
    '不去': { '不': 'bu2' },
    '不错': { '不': 'bu2' },
    '不会': { '不': 'bu2' },
    '不够': { '不': 'bu2' },
    '不怕': { '不': 'bu2' },
    '不见': { '不': 'bu2' },
    '不再': { '不': 'bu2' },
    '不动': { '不': 'bu2' },
    '不教': { '不': 'bu2', '教': 'jiao4' }
  };

  // ---------------- 轻声词表 & 儿化音词表 ----------------
  const NEUTRAL_TONE_WORDS = {
    '葡萄': { '萄': 'tao5' },
    '玻璃': { '璃': 'li5' },
    '清楚': { '楚': 'chu5' },
    '暖和': { '和': 'huo5' },
    '漂亮': { '亮': 'liang5' },
    '舒服': { '服': 'fu5' },
    '热闹': { '闹': 'nao5' },
    '窗户': { '户': 'hu5' },
    '风筝': { '筝': 'zheng5' },
    '脑袋': { '袋': 'dai5' },
    '庄稼': { '稼': 'jia5' },
    '事情': { '情': 'qing5' },
    '地方': { '方': 'fang5' },
    '时候': { '候': 'hou5' },
    '东西': { '西': 'xi5' },
    '知道': { '道': 'dao5' },
    '明白': { '白': 'bai5' },
    '喜欢': { '欢': 'huan5' },
    '告诉': { '诉': 'su5' },
    '认识': { '识': 'shi5' },
    '休息': { '息': 'xi5' },
    '收拾': { '拾': 'shi5' },
    '眼睛': { '睛': 'jing5' },
    '耳朵': { '朵': 'duo5' },
    '尾巴': { '巴': 'ba5' },
    '头发': { '发': 'fa5' },
    '石头': { '头': 'tou5' },
    '木头': { '头': 'tou5' },
    '枕头': { '头': 'tou5' },
    '月亮': { '亮': 'liang5' },
    '太阳': { '阳': 'yang2' },
    '朋友': { '友': 'you5' },
    '孩子': { '子': 'zi5' },
    '桌子': { '子': 'zi5' },
    '房子': { '子': 'zi5' },
    '椅子': { '子': 'zi5' },
    '叶子': { '子': 'zi5' },
    '样子': { '子': 'zi5' }
  };

  const ERHUA_WORDS = [
    '花儿', '鸟儿', '哪儿', '这儿', '那儿', '一点儿', '一会儿',
    '好玩儿', '画儿', '伴儿', '门儿', '家雀儿', '树叶儿', '风儿', '云儿'
  ];

  // ---------------- 拼音格式工具 ----------------
  function normalizePinyinToNumTone(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (!s) return '';
    if (/^[a-z]{1,6}[1-5]$/.test(s)) return s;
    let tone = 5;
    let out = '';
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (TONE_CHAR_TO_NUM[ch]) {
        out += TONE_CHAR_TO_NUM[ch][0];
        if (TONE_CHAR_TO_NUM[ch][1] > 0) tone = TONE_CHAR_TO_NUM[ch][1];
      } else if (/[a-z]/.test(ch)) {
        out += ch;
      }
    }
    return out ? `${out}${tone}` : '';
  }

  function numToneToMark(numPy) {
    const norm = normalizePinyinToNumTone(numPy);
    if (!norm) return '';
    const m = norm.match(/^([a-z]+)([1-5])$/);
    if (!m) return norm;
    let base = m[1];
    const tone = Number(m[2]);
    if (tone === 5) return base.replace(/v/g, 'ü');

    // 标准汉语拼音标调规则：a > o > e > (iu标u / ui标i) > i/u/v
    let idx = -1;
    if (base.indexOf('a') !== -1) idx = base.indexOf('a');
    else if (base.indexOf('o') !== -1) idx = base.indexOf('o');
    else if (base.indexOf('e') !== -1) idx = base.indexOf('e');
    else if (base.indexOf('iu') !== -1) idx = base.indexOf('u');
    else if (base.indexOf('ui') !== -1) idx = base.indexOf('i');
    else {
      for (let i = 0; i < base.length; i++) {
        if ('iuv'.includes(base[i])) { idx = i; break; }
      }
    }
    if (idx === -1) return base.replace(/v/g, 'ü');
    const v = base[idx];
    const marked = (NUM_TO_TONE_VOWEL[v] && NUM_TO_TONE_VOWEL[v][tone - 1]) || v;
    return (base.slice(0, idx) + marked + base.slice(idx + 1)).replace(/v/g, 'ü');
  }

  // 经由 Fun-CosyVoice3 官方 CosyVoice3Tokenizer 验证的精确拼音特殊词表（严禁发送未注册标签）
  const COSYVOICE3_VALID_TOKENS = new Set([
    '[a]', '[ai]', '[an]', '[ang]', '[ao]', '[b]', '[c]', '[ch]', '[d]', '[e]', '[ei]', '[en]', '[eng]', '[f]',
    '[g]', '[h]', '[i]', '[ian]', '[in]', '[ing]', '[iu]', '[ià]', '[iàn]', '[iàng]', '[iào]', '[iá]', '[ián]',
    '[iáng]', '[iáo]', '[iè]', '[ié]', '[iòng]', '[ióng]', '[iù]', '[iú]', '[iā]', '[iān]', '[iāng]', '[iāo]',
    '[iē]', '[iě]', '[iōng]', '[iū]', '[iǎ]', '[iǎn]', '[iǎng]', '[iǎo]', '[iǒng]', '[iǔ]', '[j]', '[k]', '[l]',
    '[m]', '[n]', '[o]', '[ong]', '[ou]', '[p]', '[q]', '[r]', '[s]', '[sh]', '[t]', '[u]', '[uang]', '[ue]',
    '[un]', '[uo]', '[uà]', '[uài]', '[uàn]', '[uàng]', '[uá]', '[uái]', '[uán]', '[uáng]', '[uè]', '[ué]', '[uì]',
    '[uí]', '[uò]', '[uó]', '[uā]', '[uāi]', '[uān]', '[uāng]', '[uē]', '[uě]', '[uī]', '[uō]', '[uǎ]', '[uǎi]',
    '[uǎn]', '[uǎng]', '[uǐ]', '[uǒ]', '[vè]', '[w]', '[x]', '[y]', '[z]', '[zh]', '[à]', '[ài]', '[àn]', '[àng]',
    '[ào]', '[á]', '[ái]', '[án]', '[áng]', '[áo]', '[è]', '[èi]', '[èn]', '[èng]', '[èr]', '[é]', '[éi]', '[én]',
    '[éng]', '[ér]', '[ì]', '[ìn]', '[ìng]', '[í]', '[ín]', '[íng]', '[ò]', '[òng]', '[òu]', '[ó]', '[óng]', '[óu]',
    '[ù]', '[ùn]', '[ú]', '[ún]', '[ā]', '[āi]', '[ān]', '[āng]', '[āo]', '[ē]', '[ēi]', '[ēn]', '[ēng]', '[ě]',
    '[ěi]', '[ěn]', '[ěng]', '[ěr]', '[ī]', '[īn]', '[īng]', '[ō]', '[ōng]', '[ōu]', '[ū]', '[ūn]', '[ǎ]', '[ǎi]',
    '[ǎn]', '[ǎng]', '[ǎo]', '[ǐ]', '[ǐn]', '[ǐng]', '[ǒ]', '[ǒng]', '[ǒu]', '[ǔ]', '[ǔn]', '[ǘ]', '[ǚ]', '[ǜ]'
  ]);

  /**
   * 将标准数字声调拼音（如 hang2 / xing2 / lu4 / zhai4）转换为 CosyVoice 3
   * 拼音控制标签格式 `[h][áng]` / `[x][íng]` / `[zh][ài]` / `[à]`（零声母）。
   * 严格校验每个 token 均存在于 CosyVoice3Tokenizer.additional_special_tokens；
   * 若个别生僻音节不在词表中，则返回空串以安全保留原汉字，绝不输出乱码括号。
   */
  function toCosyVoice3PinyinTag(rawPinyin) {
    const norm = normalizePinyinToNumTone(rawPinyin);
    if (!norm) return '';
    const m = norm.match(/^([a-z]+)([1-5])$/);
    if (!m) return '';
    const base = m[1];
    const tone = Number(m[2]);

    let initial = '';
    for (let i = 0; i < INITIALS.length; i++) {
      if (base.startsWith(INITIALS[i]) && base.length > INITIALS[i].length) {
        initial = INITIALS[i];
        break;
      }
    }
    let finalPart = base.slice(initial.length);
    // 处理 lve4 / nve4 -> [l][vè] / [n][vè]，以及 jqxy + u -> 保持 u 形式匹配词表
    let markedFinal = '';
    if (finalPart === 've' && tone === 4) {
      markedFinal = 'vè';
    } else {
      markedFinal = numToneToMark(`${finalPart}${tone}`);
    }
    const finalTok = `[${markedFinal}]`;
    if (initial) {
      const initTok = `[${initial}]`;
      if (COSYVOICE3_VALID_TOKENS.has(initTok) && COSYVOICE3_VALID_TOKENS.has(finalTok)) {
        return `${initTok}${finalTok}`;
      }
      return '';
    }
    return COSYVOICE3_VALID_TOKENS.has(finalTok) ? finalTok : '';
  }

  // ---------------- 四级发音解析引擎 ----------------
  /**
   * 按四级优先级解析整段文本的读音覆盖表：
   * 1. parentOverrides（家长手动纠错，支持单字 key 如 "行":"hang2" 或词组 key 如 "银行":"行:hang2"）
   * 2. textbookPinyin（当前教材已标注拼音，主要作用于单字或显式传入的多音字读音）
   * 3. contextDict（古诗特殊读音 + 多音字上下文词典 + 一/不变调 + 轻声词）
   * 4. 模型自动判断
   */
  function resolvePronunciationPlan(opts) {
    const text = String((opts && opts.text) || '').trim();
    const contentType = (opts && opts.contentType) || 'sentence';
    const explicitPinyin = normalizePinyinToNumTone((opts && opts.pinyin) || '');
    const parentOverrides = (opts && opts.parentOverrides) || {};
    const textbookPinyinMap = (opts && opts.textbookPinyinMap) || {};

    if (!text) {
      return { text: '', pinyin: '', source: 'none', replacements: [], cosyVoiceText: '' };
    }

    // 单字场景：1. 显式多音字拼音 / 家长纠错 > 2. 教材拼音 > 3. 模型自动
    if (text.length === 1) {
      const ch = text;
      const parentPy = normalizePinyinToNumTone(parentOverrides[ch] || '');
      const tbPy = normalizePinyinToNumTone(textbookPinyinMap[ch] || '');
      let finalPy = '';
      let source = 'model_auto';
      if (contentType === 'polyphone' && explicitPinyin) {
        finalPy = explicitPinyin;
        source = 'explicit_polyphone';
      } else if (parentPy) {
        finalPy = parentPy;
        source = 'parent_override';
      } else if (explicitPinyin) {
        finalPy = explicitPinyin;
        source = 'textbook_pinyin';
      } else if (tbPy) {
        finalPy = tbPy;
        source = 'textbook_pinyin';
      }
      const tag = finalPy ? toCosyVoice3PinyinTag(finalPy) : '';
      return {
        text: ch,
        pinyin: finalPy,
        source,
        replacements: finalPy ? [{ index: 0, char: ch, pinyin: finalPy, tag, source }] : [],
        cosyVoiceText: tag || ch
      };
    }

    // 词语 / 句子 / 古诗 / 课文场景：按位置收集读音覆盖（高优先级覆盖低优先级）
    const charPins = new Map(); // pos -> { char, pinyin, source, word }

    function applyDict(dictObj, sourceLabel, overwrite) {
      const keys = Object.keys(dictObj).sort((a, b) => b.length - a.length);
      for (let k = 0; k < keys.length; k++) {
        const phrase = keys[k];
        if (!phrase || phrase.length < 2) continue;
        let idx = text.indexOf(phrase);
        while (idx !== -1) {
          const rules = dictObj[phrase];
          if (rules && typeof rules === 'object') {
            Object.keys(rules).forEach((targetChar) => {
              const py = normalizePinyinToNumTone(rules[targetChar]);
              if (!py) return;
              for (let offset = 0; offset < phrase.length; offset++) {
                if (phrase[offset] === targetChar) {
                  const pos = idx + offset;
                  if (overwrite || !charPins.has(pos)) {
                    charPins.set(pos, { char: targetChar, pinyin: py, source: sourceLabel, word: phrase });
                  }
                }
              }
            });
          }
          idx = text.indexOf(phrase, idx + 1);
        }
      }
    }

    // 优先级 3：上下文词典（古诗特读 > 多音字词典 > 一/不变调 > 轻声词表）
    if (contentType === 'poem' || contentType === 'article') {
      applyDict(POEM_SPECIAL_READINGS, 'poem_special', false);
    }
    applyDict(CONTEXT_POLYPHONE_DICT, 'context_polyphone', false);
    applyDict(YI_BU_SANDHI_WORDS, 'yi_bu_sandhi', false);
    applyDict(NEUTRAL_TONE_WORDS, 'neutral_tone', false);

    // 优先级 1：家长手动纠错（支持整词 key，如 "银行=hang2" 或 "鹿柴=zhai4"，或单字覆盖）
    Object.keys(parentOverrides).forEach((key) => {
      const rawVal = String(parentOverrides[key] || '').trim();
      if (!rawVal) return;
      if (key.length > 1 && text.includes(key)) {
        // 整词纠错：支持 "行:hang2" 或直接给某个多音字拼音
        const parts = rawVal.split(/[:=]/);
        if (parts.length === 2) {
          const targetChar = parts[0].trim();
          const py = normalizePinyinToNumTone(parts[1]);
          let idx = text.indexOf(key);
          while (idx !== -1) {
            const off = key.indexOf(targetChar);
            if (off !== -1 && py) {
              charPins.set(idx + off, { char: targetChar, pinyin: py, source: 'parent_override', word: key });
            }
            idx = text.indexOf(key, idx + 1);
          }
        }
      } else if (key.length === 1 && text.includes(key) && (contentType === 'word' || contentType === 'dictation')) {
        // 仅当该词未在上下文词典中命中不同读音，且属于家长显式单字纠错时，记录参考
        const py = normalizePinyinToNumTone(rawVal);
        if (py) {
          for (let i = 0; i < text.length; i++) {
            if (text[i] === key && !charPins.has(i)) {
              charPins.set(i, { char: key, pinyin: py, source: 'parent_override', word: text });
            }
          }
        }
      }
    });

    // 构建 CosyVoice 3 拼音注入文本（仅对需要强制控制的字符替换为 [声母][带调韵母]）
    const replacements = [];
    let cosyVoiceText = '';
    for (let i = 0; i < text.length; i++) {
      const pin = charPins.get(i);
      if (pin) {
        const tag = toCosyVoice3PinyinTag(pin.pinyin);
        replacements.push({ index: i, char: pin.char, pinyin: pin.pinyin, tag, source: pin.source, word: pin.word });
        cosyVoiceText += tag || text[i];
      } else {
        cosyVoiceText += text[i];
      }
    }

    const summaryPinyin = explicitPinyin || (replacements.length
      ? replacements.map((r) => `${r.char}:${r.pinyin}`).join(',')
      : '');

    return {
      text,
      pinyin: summaryPinyin,
      source: replacements.length ? replacements[0].source : 'model_auto',
      replacements,
      cosyVoiceText,
      hasErhua: ERHUA_WORDS.some((w) => text.includes(w))
    };
  }

  return {
    CONTEXT_POLYPHONE_DICT,
    POEM_SPECIAL_READINGS,
    YI_BU_SANDHI_WORDS,
    NEUTRAL_TONE_WORDS,
    ERHUA_WORDS,
    normalizePinyinToNumTone,
    numToneToMark,
    toCosyVoice3PinyinTag,
    resolvePronunciationPlan
  };
});
