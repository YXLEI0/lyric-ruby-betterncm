/*
 * 西文字母片假名注音 · BetterNCM 插件入口
 *
 * 给日语歌歌词里的西文字母（clover / light / diorama / Sekai / Отчизну /
 * Θάλασσα …）标片假名读音。方向跟另一个片假名注音插件（片假名 -> 英文）正好相反，
 * 两个可以同时开：一行里既有片假名又有英文时，两种注音一起出现。
 *
 * 读音来源（层序在 core/reading.js 里定，面板里可调）：
 *   1. 离线词典（core/dict.js，6895 条）：人工词条、官方歌名读音、运行期沉淀、大模型批量
 *   2. 日式罗马音切分（sekai -> セカイ，歌词里官方写的罗马音）
 *   3. 西文各语种的拼读（core/langs.js：法 / 德 / 拉 / 葡 / 荷 / 斯瓦希里 / 拼音 / 俄 / 希）
 *      以及各语言的借词表（core/loan.js）
 *   4. 大模型校正 / 免费接口（配了 key 或开着在线时，只查"猜的、没把握"的词）
 *   5. 英文音译规则（light -> ライト，兜底，永远给得出结果）
 *
 * 大模型管的是**西文读音**（还有中文多音字）；日语汉字的振假名不走它 ——
 * 那条路只用离线词典 / 罗马音 / 网站读音 / 规则，可复现、不花钱。
 *
 * 另外两档"整首 / 整句专属读音"排在所有层前面（core/songs.js 与本文件里的
 * LINE_READINGS）；"连字符标记长音"是在常规读音之后再补一拍。
 */
(function () {
  "use strict";

  var LOG = "[歌词注音]";
  var REPO_URL = "https://github.com/YXLEI0/lyric-ruby-betterncm";

  /*
   * 日语歌词的字体栈。中文 Windows 上「微软雅黑」会把日文汉字按中文写法渲染
   * （`直` 的竖折、`骨` 的框内、`今` 的最后一笔都不一样），日文字体排在前面就能纠正。
   * 字体名写在这里只是默认值，面板可以改（老版本 JapaneseFonts 也是让用户填的）。
   */
  var JP_FONT_DEFAULT =
    "'Yu Gothic UI', 'Yu Gothic', '游ゴシック', 'Meiryo UI', 'Meiryo', 'MS Gothic', 'MS Mincho', 'Microsoft YaHei'";

  /**
   * 把面板里填的字体串洗成能用的 CSS。
   *
   * 输入框里很容易写进竖线、分号、换行（`"fontA" | "fontB"` 这种），那会让整条 CSS 规则
   * 被浏览器丢掉 —— 现象就是"改了字体没生效"。
   *
   * 只删真正会破坏规则的字符，**不做白名单**：字体名里可以有日文
   * （`游ゴシック`、`ヒラギノ角ゴ`），白名单一刀切会把它们削成半个名字（`游`），
   * 那比原样保留更糟 —— 名字对不上就静默回落，同样"没生效"。
   */
  function fontStack(raw) {
    var v = String(raw == null ? "" : raw);
    v = v.replace(/[\u201C\u201D]/g, '"').replace(/[\u2018\u2019]/g, "'");
    v = v.replace(/\u3000/g, " ");
    /*
     * 按分隔符切开、逐项清洗、再拼回去。
     *
     * 以前只是把 `|` `;` 换成空格，结果 `"fontA" "fontB" x` 里两个字符串直接相邻 ——
     * **整条规则仍然非法**，浏览器丢弃赋值，`style.fontFamily` 读回来是空的，
     * 看起来还是"没生效"。逐项清洗才能保证拼出来一定合法：
     *   - 分隔符认 `,` `;` `|`（用户当成"或者"随手写的）
     *   - 每项去掉引号和会破坏规则的字符，保留日文（`游ゴシック`）和名字里的空格
     *   - 名字里有空格或非 ASCII 就加双引号；`serif` 这类通用族不加
     */
    var parts = v.split(/[,;|\uFF0C\uFF1B]/);
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var name = parts[i].replace(/["']/g, "").replace(/[{}\[\]<>\\\r\n\t]/g, " ");
      name = name.replace(/\s+/g, " ").trim();
      if (!name) continue;
      var generic = /^(?:serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-serif|ui-sans-serif)$/i.test(name);
      out.push(generic ? name : '"' + name + '"');
    }
    return out.length ? out.join(", ") : JP_FONT_DEFAULT;
  }

  /*
   * 插件改过两次名：latin-katakana -> western-katakana（0.1.x 之前）-> lyric-ruby（1.0）。
   * localStorage 的键前缀跟着换，但已有的配置、学会的词、缓存、用量账本不该因为改名全丢，
   * 所以做一次性搬家：新键不存在、老键存在才复制，老键留着不删（万一要回退）。
   * 从老版本一路升上来的人两条老前缀都要试；得在读 config / 建各层之前跑。
   */
  (function migrateStorage() {
    var SUFFIX = [".config", ".trace", ".learned.v1", ".usage", ".llm.v1", ".cache.v1", ".off", ".dev"];
    var OLD_PREFIX = ["latin-katakana", "western-katakana"];
    try {
      for (var p = 0; p < OLD_PREFIX.length; p++) {
        for (var i = 0; i < SUFFIX.length; i++) {
          var oldKey = OLD_PREFIX[p] + SUFFIX[i];
          var newKey = "lyric-ruby" + SUFFIX[i];
          var val = localStorage.getItem(oldKey);
          if (val !== null && localStorage.getItem(newKey) === null) localStorage.setItem(newKey, val);
        }
      }
    } catch (e) {
      /* localStorage 不可用就跳过（隐私模式 / 配额满） */
    }
  })();

  // ------------------------------------------------------------ 基础工具

  /*
   * 查表的统一入口：只认对象自己的键。
   *
   * 词表 / 词条都是对象字面量，`tbl[key]` 查不到时会顺着原型链往上找 ——
   * 歌词里出现 `constructor` / `valueOf` / `toString` 这种词时，命中的是
   * Object.prototype 上的函数，读出来的就是函数源码。
   */
  function own(tbl, key) {
    return !!tbl && Object.prototype.hasOwnProperty.call(tbl, key);
  }

  function log() {
    var msg = "";
    try {
      msg = Array.prototype.join.call(arguments, " ");
    } catch (e) {
      msg = "(unserializable)";
    }
    try {
      console.log.apply(console, [LOG].concat(Array.prototype.slice.call(arguments)));
    } catch (e) {
      /* ignore */
    }
    return msg;
  }

  function warn() {
    var msg = "";
    try {
      msg = Array.prototype.join.call(arguments, " ");
    } catch (e) {
      msg = "(unserializable)";
    }
    trace("WARN", msg);
    try {
      console.warn.apply(console, [LOG].concat(Array.prototype.slice.call(arguments)));
    } catch (e) {
      /* ignore */
    }
  }

  /** 排障轨迹已移除；保留空函数，调用处不用改。 */
  function trace() {}

  var CONFIG_KEY = "lyric-ruby.config";

  var DEFAULTS = {
    enabled: true,
    online: true, // 词典/规则都没把握时是否联网校正（Google 接口，不用填 key）
    // ---- 大模型校正（西文读音 + 中文多音字；日语汉字的振假名不走它，见下）
    llmEnabled: true,
    llmEndpoint: "https://api.deepseek.com/chat/completions",
    llmModel: "deepseek-chat",
    llmKey: "",
    /*
     * 读音来源的调用顺序（越靠前越优先），设置面板里可以上下调。
     * 记号 / 缩写 / 字母名 / 长音符罗马字不在这张表里 —— 那是"这个词该怎么断"，
     * 不是"读音该信谁"，永远最先判（见 core/reading.js 的 lookup）。
     */
    layerOrder: ["dict", "romaji", "llm", "google", "rule"],
    // ---- API 用量统计：单价只用来"估算花费"，0 = 不算（单位：元 / 百万 token）
    usagePriceIn: 0,
    usagePriceOut: 0,
    annotateAll: true, // 除歌词外，也标播放栏的歌名/歌手
    /*
     * 非日语歌（歌词里一个假名都没有，比如纯英语/法语/中文歌）是否也注音。
     * 默认 true = 照旧全标；打开「只标日语歌」就整首跳过（含播放栏标题）。
     * 判据看整首歌词（有一行含假名就算日语歌），所以日语歌里的纯英文行
     * 不会被误伤。
     */
    annotateNonJapanese: true,
    /*
     * 汉字（普通话读音）与谚文（朝鲜语读音）也注片假名。默认关：这两种字铺满整行，
     * 观感变化很大 —— 想要的人在面板里自己打开。
     * 只对"非日语歌、且这一行没有假名"的行生效：日语歌里的汉字绝不能用普通话音去读
     * （`東京` 是 トウキョウ，不是 ドンジン）。
     */
    annotateHanzi: false,
    annotateHangul: false,
    /*
     * 西文歌词（英文 / 法德拉丁俄希…）标片假名。默认开；关掉之后只注日语振假名和汉字读音。
     * 为什么要这个开关：有些人只想看日文汉字的读音，满屏英文单词的片假名反而吵。
     */
    annotateLatin: true,
    /*
     * 日语歌里夹的西文（`きらめく light と clover` 的 light、整行英文的副歌）
     * 要不要也标片假名。默认开。
     *
     * 单独一个开关是因为两种场景的诉求正好相反：听日语歌的人往往只想看汉字读音，
     * 夹的英文再标一层片假名很吵；而听英文 / 其它语种歌的人要的就是西文注音。
     * 关掉它只影响日语歌，非日语歌照旧看 `annotateLatin`。
     */
    annotateLatinJa: true,
    // 日语汉字振假名：默认开（装了本插件就是要看读音）；平假名是日语歌词的惯例
    furigana: true,
    furiganaKana: "hiragana",
    // 自定义读音：一行一条 `底字=假名`（面板里「高级设置 → 自定义读音」）
    furiganaOverrides: "",
    // 外部网站读音来源（UtaTen / Uta-net）：默认关，第一次开要确认第三方内容的使用条款
    externalUtaten: false,
    externalConsent: false,
    // 用哪些网站：auto = 先 UtaTen，失败再 Uta-net
    externalProvider: "auto",
    // 每首歌的 JSON 缓存目录，留空 = <BetterNCM 数据目录>/lyrics/lyric-ruby
    externalCacheDir: "",
    // 手动指定的 UtaTen 歌词页：{ 歌曲键: url }（留空/删除 = 回到自动搜索）
    externalManualUrls: {},
    // 歌词界面里就地改的读音（老版本，按词；启动时迁到下面那套）
    furiganaLineFixes: {},
    // 就地改的读音（按位置）：{ 整行原文: [[起点, 底字, 假名], ...] }
    // 按位置存才能"只改这一处"—— 同一行里两个相同的字不会一起变
    furiganaLineSpans: {},
    // 统一行距：有注音的行和没注音的行一样高（给整行一个固定 line-height）
    uniformLineHeight: true,
    // 统一行距用的行高（有注音/没注音都按它）
    lineHeight: 1.6,
    /*
     * 整行改写（照 jp-furigana 的模型）：一行一次切词、整行重建 + 一个 wrap 包住，
     * 逐字歌词按格子长度分发。关掉就回到"一个文本节点打一次补丁"的老路径。
     * 留着这个开关是为了出问题时能一个键退回去（改配置不用重装插件）。
     */
    wrapLines: true,
    // 日语歌的歌词换成日文字体（中文字体里的日文汉字字形是中文写法，`直` / `骨` 这种一眼看出）
    jpnFont: true,
    jpnFontFamily: JP_FONT_DEFAULT,
    scope: "all", // titles | lyrics | all | custom
    customSelector: "",
    rtSize: 55, // 注音字号（相对底字百分比）
    rtOpacity: 80, // 注音不透明度
  };

  // ------------------------------------------------------------ 读音来源与顺序

  /*
   * 这几层能在设置面板里上下调，越靠前越优先。语义是"排在当前答案前面的在线层"
   * 才有资格覆盖它：把英文音译规则提到大模型 / 免费接口前面，就等于一个请求都不发
   * （不想联网的用法）；把大模型提到词典前面，则连词典命中的词也要让它判一遍。
   *
   * 记号 / 缩写 / 字母名 / 长音符罗马字（`D/N/A`、`I'll`、`LDK`、`Tōkyō`）不在这张表里，
   * 它们决定的不是"读音该信谁"，而是"这个词该怎么断"，永远最先判。
   */
  var LAYER_IDS = ["dict", "romaji", "llm", "google", "rule"];
  var LAYER_NAMES = {
    dict: "离线词典",
    romaji: "日式罗马音",
    llm: "大模型校正",
    google: "免费接口",
    rule: "英文音译规则",
  };
  // 异步层（要发请求、结果晚一点回来）；另外三层是同步的，读的时候当场就有答案
  var ASYNC_LAYERS = { llm: true, google: true };

  /** 去重 + 补齐：脏配置、旧版本配置都不至于少一层（缺的按默认顺序补在后面） */
  function normalizeLayerOrder(list) {
    var out = [];
    var src = list && typeof list.length === "number" ? list : [];
    var i;
    for (i = 0; i < src.length; i++) {
      if (LAYER_IDS.indexOf(src[i]) >= 0 && out.indexOf(src[i]) < 0) out.push(src[i]);
    }
    for (i = 0; i < LAYER_IDS.length; i++) {
      if (out.indexOf(LAYER_IDS[i]) < 0) out.push(LAYER_IDS[i]);
    }
    return out;
  }

  /** 这一层在配置的层序里排第几（越小越优先）；不在表里的（如 letters）算最优先 */
  function layerRank(id) {
    var i = config.layerOrder.indexOf(id);
    return i < 0 ? -1 : i;
  }

  /**
   * 当前层序里「英文音译规则」有没有挡住离线词典 / 日式罗马音。
   *
   * 规则层对每个词都给得出答案（它就是拼写猜测），排在它下面的层永远轮不到。把
   * 词典往下拖了几格就是这么踩的：`the` 变成规则猜的 セ、`this` 变黄（也是规则层）、
   * `I'll` 被拆成「イ + ル」= イル，大模型也不再被咨询（规则先答了）。面板里的 ↑↓
   * 已经不让这么换，这个函数兜住手改配置 / 老配置，并在设置面板里说出来。
   *
   * @returns {Array<string>} 被挡住的层名（空数组 = 没问题）
   */
  function ruleBlocksSync() {
    var ruleIdx = config.layerOrder.indexOf("rule");
    var out = [];
    if (ruleIdx < 0) return out;
    for (var i = ruleIdx + 1; i < config.layerOrder.length; i++) {
      var id = config.layerOrder[i];
      if (id === "dict" || id === "romaji") out.push(LAYER_NAMES[id] || id);
    }
    return out;
  }

  /*
   * 这一行是不是日语罗马字 —— 决定短音节按罗马音还是按英文词读。
   *
   * 案例：`Yes, PA PI PU PE PO POP UP!(Hey!!)Yes, MA MI MU ME MO MORE JUMP!(Yeah!!)`
   * 这种"罗马音节练习"式写法，用词典效果很差。打架的正是那几个短音节：
   *   PI 词典=パイ（英文 pi）  罗马音=ピ
   *   PE 词典=ピーイー（把 "P E" 当字母念）罗马音=ペ
   *   PO 词典=ピーオー        罗马音=ポ
   *   MI/ME/MO 词典=ミー/ミー/モー  罗马音=ミ/メ/モ
   * `pi/pe/po/mi/me/mo` 又全都在英文常用词表里，所以"它是不是英文词"这条判据分不开
   * （`me`/`no`/`so` 真是英文词，`pi`/`po` 只是被词表收进去了）。能分开的是整行的构成：
   * 一行里同时出现好几个"词典读音和罗马音读音打架"的短音节，那就是罗马字行，英文歌词
   * 不会这么写。
   *
   * 判据：一行里有 5 个以上不同的「≤3 字母 + 能切成罗马音 + 词典里有条目但读音不同」的词。
   *   `PA PI PU PE PO`（5 个）、`MA MI MU ME MO`（5 个）、示例那行（6 个）都算
   *   `No, no, no, I need you so`（no/i/so/you = 4 个）不算，英文行，保持词典读音
   *   `we can go to the sea`（we/go/to = 3 个）不算
   * 3 个 / 4 个都不行，常见英文短词凑到四个太容易：实测那两行就是这么被判进去的，
   * go/to/no/you 被读成 ゴ/ト/ノ/ヨウ。5 个才真正是"罗马音节练习"。命中之后这些词会
   * 标成没把握，在线层（大模型）拿到整句语境还能改回去。
   *
   * 另外整行还得几乎都是短词（≤3 字母占 60% 以上）：只数"打架几个"的话，`Shoo, Gimme more`
   * 这种长词句也可能被算进去。真正的罗马字行短词占比很高（实测示例那行 83%，
   * `Shoo, Gimme more` 是 0%）。
   */
  var ROMAJI_LINE_MIN = 5;
  var ROMAJI_LINE_SHORT_RATIO = 0.6;
  var romajiLineCache = new Map();
  var ROMAJI_LINE_CACHE_MAX = 200;
  /** 每一行的语种判定也缓存（同一行会被问很多次） */
  var langLineCache = new Map();
  var LANG_CACHE_MAX = 200;

  /*
   * 只在英语拼写里出现的字母组合：日语罗马字里没有 th / wh / ck / gh / ph，也没有 q 和 x
   * （θ・w・ク・q・x 都不是日语音节）。
   *
   * 案例：`Knock knock! Let me go in and get the ace` 里 `me` 曾读成 メ。`me` 的词典
   * 读音是 ミー（对的），但这一行被判成了罗马字行，于是整行短词都改按罗马音读，`me`→メ、
   * `go`→ゴ…。这类英文行只要再多一个打架的短词（`so`/`no`/`you`…）就够 5 个门槛，
   * 用短词数分不开英文行和罗马字行。
   *
   * 拼写能分开：罗马字写不出 `ck`（knock）、`th`（the/with）、`wh`（what）、`q`（question）。
   * 所以这一行里出现这类组合就不是罗马字行，词典读音照用 —— 比调整阈值稳得多。
   * 对照：`PA PI PU PE PO POP UP!` / `MA MI MU ME MO MORE JUMP!` 里一个都没有，
   * 仍然是罗马字行（那里要的正是 パピプペポ）。
   */
  var RE_ENGLISH_ONLY = /(th|wh|ck|gh|ph|q|x)/;

  /** ≤3 个纯字母、且能干净地切成日语罗马音 -> 返回那个读音，否则 null */
  function shortRomajiOf(word) {
    var w = String(word || "").toLowerCase();
    if (!/^[a-z]{1,3}$/.test(w)) return null;
    if (typeof WKReading === "undefined" || !WKReading.romajiToKatakana) return null;
    try {
      return WKReading.romajiToKatakana(w) || null;
    } catch (e) {
      return null;
    }
  }

  function lineLooksRomaji(line) {
    if (!line) return false;
    var key = String(line);
    if (romajiLineCache.has(key)) return romajiLineCache.get(key);
    var looks = false;
    try {
      var tokens = WKMatcher.scan(key);
      var dict = typeof WKDict !== "undefined" ? WKDict.words : {};
      var seen = {};
      var distinct = 0;
      var latin = 0;
      var short = 0;
      var englishOnly = false;
      for (var i = 0; i < tokens.length; i++) {
        var w0 = String(tokens[i].text || "").toLowerCase();
        if (!/^[a-z]+$/.test(w0)) continue;
        latin++;
        if (/^[a-z]{1,3}$/.test(w0)) short++;
        if (RE_ENGLISH_ONLY.test(w0)) englishOnly = true;
        if (own(seen, w0)) continue;
        seen[w0] = true;
        var rom = shortRomajiOf(w0);
        if (!rom) continue;
        var dictKana = own(dict, w0) ? dict[w0] : undefined;
        // 词典里有、而且和罗马音读音不一样 —— 这才是"会读歪"的那种词
        if (dictKana && dictKana !== rom) distinct++;
      }
      // 光数"打架几个"不够：英文行也能凑够（`No, no, no, I need you so` 到 4 个）。
      // 真正的罗马字行短词占比很高（`PA PI PU PE PO POP UP` 83%），所以再加一条 60% 的门槛
      var shortRatio = latin ? short / latin : 0;
      // 三条一起看：打架的短音节够多、整行几乎都是短词、拼写上不像英语（见 RE_ENGLISH_ONLY）
      looks = !englishOnly && distinct >= ROMAJI_LINE_MIN && shortRatio >= ROMAJI_LINE_SHORT_RATIO;
    } catch (e) {
      looks = false; // 判断失败就当它不是罗马字行，绝不因此影响注音
    }
    if (romajiLineCache.size > ROMAJI_LINE_CACHE_MAX) romajiLineCache.clear();
    romajiLineCache.set(key, looks);
    return looks;
  }

  /**
   * 一个本地答案在"谁说了算"上的实际名次：一般就是它所在层的名次，但没把握的答案
   * （confident:false）一律按最低那层（英文音译规则）算，排在它后面的在线层就有资格覆盖它。
   *
   * 罗马音层只是"整串能切成日语音节"，`shake`(sha-ke) / `open`(o-pe-n) 这种英文词会被它
   * 读成 シャケ / オペン。按名次拍板的话（罗马音排在在线层前面）这些词就永远读错、大模型
   * 也没机会纠；标成没把握再按这个名次算，在线层就能接手。把「英文音译规则」拖到在线层
   * 前面（纯离线用法）时，这个名次也跟着变成最优先，在线层照样不会被打扰。
   */
  function effectiveRank(r) {
    if (!r) return -1;
    // 「学会的词」是离线词条，名次按离线词典算（在线层不再覆盖它 —— 省的就是这一笔）
    if (r.source === "learned") return layerRank("dict");
    if (r.source !== "letters" && r.confident === false) return layerRank("rule");
    return layerRank(r.source);
  }

  /** 大模型那层现在能不能用（开关 + 填了 key） */
  function llmAvailable() {
    if (!state.llm || !state.llm.config) return false;
    var c = state.llm.config();
    return !!(c.enabled && c.hasKey);
  }

  function googleAvailable() {
    return !!(config.online && state.corrector);
  }

  function layerAvailable(id) {
    if (id === "llm") return llmAvailable();
    if (id === "google") return googleAvailable();
    return true;
  }

  /** 同步层（词典/罗马音/规则）在配置层序里的相对次序 */
  function syncLayerOrder() {
    var out = [];
    for (var i = 0; i < config.layerOrder.length; i++) {
      if (!ASYNC_LAYERS[config.layerOrder[i]]) out.push(config.layerOrder[i]);
    }
    return out;
  }

  /** 把顺序推给读音引擎；配置坏了先纠正，免得引擎拿到半张表 */
  function applyLayerOrder() {
    config.layerOrder = normalizeLayerOrder(config.layerOrder);
    if (state.reader && state.reader.setOrder) state.reader.setOrder(syncLayerOrder());
  }

  /*
   * 读配置：先把默认值铺一遍，再用存下来的值覆盖同名的键。
   *
   * 合并是"按 DEFAULTS 的键白名单"做的，所以不需要版本号也不需要迁移：
   * 老版本存下来的键只要还在 DEFAULTS 里就继续生效，已经不认识的键自动忽略，
   * 新加的键（老配置里没有）直接拿默认值。只有一个例外要单独收拾 ——
   * layerOrder 是数组、还可能被手改坏，见下面 normalizeLayerOrder。
   */
  function loadConfig() {
    var saved = {};
    try {
      saved = JSON.parse(localStorage.getItem(CONFIG_KEY)) || {};
    } catch (e) {
      /* 坏了就用默认值 */
    }
    var cfg = {};
    for (var k in DEFAULTS) cfg[k] = DEFAULTS[k];
    for (var k2 in saved) if (own(DEFAULTS, k2)) cfg[k2] = saved[k2];
    // 层序是数组，且可能被手改坏：当场去重补齐（也顺便复制一份，别改到 DEFAULTS）
    cfg.layerOrder = normalizeLayerOrder(cfg.layerOrder);
    return cfg;
  }

  /**
   * 就地读音（spans）的"版本号"：每次存盘 +1。
   *
   * lineSpans() 会被**每个文本节点**问一次（日语那档和西文那档都要），逐字歌词一行
   * 十几个节点就是十几遍 —— 而它里面还要 sanitize + 扫一遍别的行（行文本变了要整体
   * 平移）。加一层按行的缓存，版本号变了就整块丢掉，改完读音立刻生效。
   */
  var spansGen = 0;
  var lineSpansCache = { gen: -1, map: new Map() };

  function saveConfig() {
    try {
      localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
    } catch (e) {
      warn("设置保存失败", e && e.message);
    }
    spansGen++;
  }

  var config = loadConfig();

  /*
   * 紧急开关：插件一旦把页面搞崩，设置面板也进不去，所以留一个不依赖 UI 的关闭方式。
   * 在网易云的开发者工具控制台执行：
   *     localStorage['lyric-ruby.off'] = '1'   // 并重启
   */
  function emergencyOff() {
    try {
      return localStorage.getItem("lyric-ruby.off") === "1";
    } catch (e) {
      return false;
    }
  }

  // ------------------------------------------------------------ 状态

  var state = {
    reader: null,
    corrector: null,
    llm: null,
    usage: null,
    learned: null,
    annotator: null,
    observer: null,
    timer: null,
    timerIsRaf: false,
    tickTimer: null,
    applied: false,
    lastPassMs: 0,
    lastPassAt: 0,
    lastResult: null,
    error: null,
    betterncmVersion: "",
    // 整首专属读音表（见 SONG_READINGS，每轮扫描开始时按歌名/歌词重算）
    songWords: null,
    // 「连字符串」（连字符标记长音，见 collectLongVowelWords）：同一趟扫描算出来
    longWords: null,
  };

  // ------------------------------------------------------------ 读音

  /*
   * 取一个词的显示读音，连同"这个读音最终是谁给的"一起返回：
   *   { kana, source }，source ∈ dict / romaji / rule / letters / llm / google
   *
   * 层序在设置面板里定，默认 离线词典 > 罗马音 > 大模型校正 > 免费接口 > 英文音译规则。
   * 同步层（词典 / 罗马音 / 规则）当场给答案，异步层（大模型 / 免费接口）要发请求。规则是
   * 拼写音译（hello -> ヘッラオ、question -> クワエサション），所以默认排在在线层后面，
   * 但它也是一切的兜底：在线层挂了 / 没配 / 在退避时立刻放行，否则断网就等于一个字都不标。
   * 排序顺带给了两个用法 —— 把「英文音译规则」提到在线层前面就是一个请求都不发（纯离线），
   * 把「大模型」提到词典前面则连词典命中的词也让它判一遍（词典偶有错条目，这是逃生门）。
   *
   * 底线是绝不返回 null 让这行空着：高优先的在线层还在问的时候，用现成的答案顶上并标成
   * "暂定"（`wk-pending`，样式淡一点），结果回来由 annotate.relabel() 就地改写 ——
   * "全英文行标注后有概率消失"就是这么修的。source 是给排障用的（「按来源着色」
   * 把每一层染成不同颜色），只要读音字符串的调用方走 readForDisplay()，控制台 WK.display() 用它。
   */
  /**
   * 本地几层给的答案（含"罗马字行里的短音节改读罗马音"这条修正）。
   * resolveReading 和 isProvisional 必须用同一个答案，否则会出现"页面上显示得很确定、
   * 其实正在问模型"这种不同步。
   */
  /**
   * 全大写的 2~3 字母紧贴着假名出现（`ATフィールド`、`のSOS`、`BGMオン`）。
   *
   * 案例：`対バンにはATフィールド` 把 `AT` 读成了词典里的英文词 at（アット），正确是
   * エーティー。这一条我们自己分不清（`AT`/`NO`/`GO`/`UP` 拼写一样、场合不同），所以只调
   * "把握"、不改读音：标成没把握，让大模型按整句判（判完还会自动沉淀成离线词条）。
   * 模型没开时显示的还是原来的词音，不会更差。
   */
  /**
   * 这一行是什么语言（带缓存），判不出来返回 null —— 那就按老规矩走：离线词典 ->
   * 日语罗马音 -> 英文规则。
   *
   * 支持的语言在 core/langs.js 里：法语 / 德语 / 拉丁语 / 葡萄牙语 / 荷兰语 / 斯瓦希里语 /
   * 汉语拼音 / 俄语（西里尔）/ 希腊语。判定分两层：① 这一行自己的特征（WKLangs.detect）；
   * ② 整首歌词的多数语种兜底（songLanguage）—— `Dominatus`、`Ukuu ukuu` 这种两三个词的
   * 短行自己分数不够，但整首都是拉丁语 / 斯瓦希里语时应该照那种语言读，不然一行一个读法。
   */
  function lineLang(line) {
    if (!line) return null;
    var key = String(line);
    if (langLineCache.has(key)) return langLineCache.get(key);
    var id = null;
    try {
      if (typeof WKLangs !== "undefined" && WKLangs.detect) {
        id = WKLangs.detect(key);
        if (!id) {
          var song = songLanguage();
          if (song && WKLangs.fits(song, key)) id = song;
        }
      }
    } catch (e) {
      id = null; // 判语言失败绝不影响注音
    }
    if (langLineCache.size > LANG_CACHE_MAX) langLineCache.clear();
    langLineCache.set(key, id);
    return id;
  }

  /**
   * 整首歌词的语种：数每一行自己判出来的语种，取出现次数最多的那个（至少 2 行）。
   * 只用来兜住短行，不参与长行的判定；按歌词文本缓存（换歌才重算）。
   */
  var songLangCache = { key: "", value: null };
  function songLanguage() {
    if (typeof WKLangs === "undefined" || !WKLangs.detect) return null;
    if (!state.annotator || !state.annotator.findRegions) return null;
    var regions;
    try {
      regions = state.annotator.findRegions("lyrics");
    } catch (e) {
      return null;
    }
    if (!regions || !regions.length) return null;
    var texts = [];
    for (var i = 0; i < regions.length; i++) texts.push(regionText(regions[i]));
    var key = texts.join("\n").slice(0, 4000);
    if (songLangCache.key === key) return songLangCache.value;
    var counts = {};
    var best = null;
    var bestN = 0;
    for (var j = 0; j < texts.length; j++) {
      var id = null;
      try {
        id = WKLangs.detect(texts[j]);
      } catch (e3) {
        id = null;
      }
      if (!id) continue;
      counts[id] = (counts[id] || 0) + 1;
      if (counts[id] > bestN) {
        bestN = counts[id];
        best = id;
      }
    }
    songLangCache = { key: key, value: bestN >= 2 ? best : null };
    return songLangCache.value;
  }

  /*
   * 单字母单位符号：整串字母全是单位时才按单位名读。
   *
   * 案例：`誰にも邪魔されないような（V, W, A）`，这三个是物理单位（ボルト / ワット /
   * アンペア），要读单位名而不是字母名。而 `(A, B) 退屈に打つ QTE` 里的 A / B 要读字母名
   * （エー / ビー）—— 两者都是括号里的字母串，区别是这一串里有没有非单位的字母：`B` 不是单位，
   * 那一串就按字母名；`V / W / A` 全是单位，按单位名。判据见 lineAllUnitSymbols。
   * `Ω` 是希腊字母，另有单位读法（オーム，见 localReading）。
   * 想加单位（`J` ジュール、`N` ニュートン…）就往这张表里补一行，但每加一个都会让"全是单位"
   * 更容易成立（`N/A` 就是这么会中的），所以只收常用、低歧义的。
   */
  var UNIT_SYMBOL = {
    V: "\u30DC\u30EB\u30C8", // ボルト
    W: "\u30EF\u30C3\u30C8", // ワット
    A: "\u30A2\u30F3\u30DA\u30A2", // アンペア
  };

  /*
   * 单位词（两个以上字母的）：同样只在紧跟在数字后面时按单位读。
   *
   * 案例：`半径300mmの体で必死に鳴いてる` 的 `mm` 没注音 —— 那首歌的罗马音行唱的就是
   * `sa n bya ku mi ri`（ミリ），所以这里给 ミリ。判据只看"紧跟数字"，`mm~`（语气词）、
   * `PV:` 这种不会被误伤。表是人工维护的（读法唯一、日语里就这么写），想加就往里补一行。
   */
  var UNIT_WORD = {
    MM: "\u30DF\u30EA", // ミリ
    CM: "\u30BB\u30F3\u30C1", // センチ
    KM: "\u30AD\u30ED", // キロ
    KG: "\u30AD\u30ED", // キロ
    ML: "\u30DF\u30EA\u30EA\u30C3\u30C8\u30EB", // ミリリットル
    HZ: "\u30D8\u30EB\u30C4", // ヘルツ
    KHZ: "\u30AD\u30ED\u30D8\u30EB\u30C4", // キロヘルツ
    MHZ: "\u30E1\u30AC\u30D8\u30EB\u30C4", // メガヘルツ
    DB: "\u30C7\u30B7\u30D9\u30EB", // デシベル
    KW: "\u30AD\u30ED\u30EF\u30C3\u30C8", // キロワット
    KV: "\u30AD\u30ED\u30DC\u30EB\u30C8", // キロボルト
  };

  /**
   * 这一行里的单字母全是单位符号（`（V, W, A）` ✓、`(A, B)` ✗ —— B 不是单位）。
   *
   * 还要有**两种以上不同的**单位符号：`A A A A A` 那种同一个字母重复的读字母名
   * （案例：`A A A A A じゃないか` 里的 A 被读成了 アンペア）。
   */
  var unitLineCache = new Map();
  function lineAllUnitSymbols(line) {
    var s = String(line == null ? "" : line);
    if (!s || typeof WKMatcher === "undefined") return false;
    if (unitLineCache.has(s)) return unitLineCache.get(s);
    var ok = false;
    var n = 0;
    var kinds = {};
    var distinct = 0;
    try {
      var toks = WKMatcher.scan(s);
      ok = true;
      for (var i = 0; i < toks.length; i++) {
        var t = String(toks[i].text);
        if (t.length !== 1) continue;
        if (!own(UNIT_SYMBOL, t)) {
          ok = false;
          break;
        }
        if (!kinds[t]) {
          kinds[t] = true;
          distinct++;
        }
        n++;
      }
    } catch (e) {
      ok = false;
    }
    var out = ok && n >= 2 && distinct >= 2; // 孤零零一个字母、或同一个字母重复，都不算单位表
    if (unitLineCache.size > 500) unitLineCache.clear();
    unitLineCache.set(s, out);
    return out;
  }

  /** 这个词在行里是不是紧跟在数字后面（`30W` の W、`100V` の V、`5A` の A） */
  function digitBefore(word, line) {
    var s = String(line == null ? "" : line);
    var w = String(word == null ? "" : word);
    if (!s || !w) return false;
    var esc = w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp("[0-9\uFF10-\uFF19]\\s*" + esc + "(?![0-9\uFF10-\uFF19])").test(s);
  }

  /** 字母紧挨着数字（`B4` / `A4` / `2B`）：型号 / 规格里的字母，读字母名 */
  function digitAdjacent(word, line) {
    var s = String(line == null ? "" : line);
    var w = String(word == null ? "" : word);
    if (!s || !w) return false;
    var esc = w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    var D = "[0-9\uFF10-\uFF19]";
    return new RegExp("(?:" + D + "\\s*" + esc + "|" + esc + "\\s*" + D + ")").test(s);
  }

  /** 一个日文字（假名 / 汉字）—— `gluedToJapanese`、`gluedUpperCase` 共用 */
  var CJK_CHAR = /[\u3041-\u3096\u30A1-\u30FA\u4E00-\u9FFF]/;

  /**
   * 字母紧贴着日文（`T氏` / `B面` / `X線`：字母前后直接是汉字 / 假名，中间没空格）。
   *
   * 注音层把 token 传进来时，按**这个词自己在 DOM 上的左右邻字**判。
   * 不能只拿整行做正则搜索：那个"贴着"可能来自行里另一个词 ——
   * RNP 的行元素里，罗马音层结尾的 `…na ra` 会和中文翻译 `为我讲述吧` 直接拼在一起，
   * `ra为` 里的 `a` + 汉字就命中了，于是这一行**每个** `a` 都读成 エイ
   * （`Tell me a story` 的冠词 a 变成了 エイ）。
   * 没有 token 的调用方（控制台 WK.read 之类）仍旧退回整行搜索。
   */
  function gluedToJapanese(word, line, token) {
    var w = String(word == null ? "" : word);
    if (!w) return false;
    if (token) {
      /*
       * 还要看中间有没有空格：`X が導く` 里的 X 是独立的词（留白），
       * `X線` 才是贴着日文（エックス線）。token.afterSpaced / beforeSpaced
       * 就是注音层跨节点取到的"中间夹没夹空格"。
       */
      var around = letterAround(line, token);
      var afterGlued = !!around.after && !around.afterSpaced && CJK_CHAR.test(around.after);
      var beforeGlued = !!around.before && !around.beforeSpaced && CJK_CHAR.test(around.before);
      return afterGlued || beforeGlued;
    }
    var s = String(line == null ? "" : line);
    if (!s) return false;
    var esc = w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    var CJK = "[\\u3041-\\u3096\\u30A1-\\u30FA\\u4E00-\\u9FFF]";
    return new RegExp("(?:" + CJK + esc + "|" + esc + CJK + ")").test(s);
  }

  /*
   * 单字母左右两边各是什么字（以及中间有没有空格）。
   *
   * 邻字优先用注音层从 DOM 上现取的（`token.after` / `token.before`）：逐字歌词
   * 把一个字拆进各自的 `<span>`，`line`（整行文本）配 `token.end` 这种偏移量
   * 根本对不上。控制台和测试直接调读音层时没有这些字段，退回行文本。
   */
  function letterAround(line, token) {
    var out = { before: "", beforeSpaced: false, after: "", afterSpaced: false };
    if (token && typeof token.after === "string") {
      out.after = token.after;
      out.afterSpaced = token.afterSpaced === true;
      out.before = typeof token.before === "string" ? token.before : "";
      out.beforeSpaced = token.beforeSpaced === true;
      return out;
    }
    var s = String(line == null ? "" : line);
    if (!s || !token || typeof token.end !== "number") return out;
    var m = /^(\s*)([\s\S])/.exec(s.slice(token.end));
    if (m) {
      out.afterSpaced = m[1].length > 0;
      out.after = m[2];
    }
    var head = s.slice(0, typeof token.start === "number" ? token.start : 0);
    var m2 = /([\s\S])(\s*)$/.exec(head);
    if (m2) {
      out.beforeSpaced = m2[2].length > 0;
      out.before = m2[1];
    }
    return out;
  }

  /** 同一行里还有没有别的西文词（长度 ≥2）—— `T Is My Everything` 里的 T 是句子里的字母 */
  function lineHasOtherWord(word, line) {
    var s = String(line == null ? "" : line);
    if (!s || typeof WKMatcher === "undefined") return false;
    var w = String(word == null ? "" : word);
    var toks;
    try {
      toks = WKMatcher.scan(s);
    } catch (e) {
      return false;
    }
    for (var i = 0; i < toks.length; i++) {
      var t = String(toks[i].text);
      if (t === w) continue;
      if (t.length >= 2 && /[A-Za-z]/.test(t)) return true;
    }
    return false;
  }

  /**
   * 这一行是不是 ASCII art / 颜文字（`~i.!.|| i !!i !!~`、`( ﾟ∀ﾟ)o彡ﾟ …`）。
   *
   * 案例：图案里的 `i` 被标成 アイ、颜文字 `)o彡ﾟ` 里的 `o` 被标成 オ —— 那些字母
   * 是画用的，不是词。判据故意收得很紧，宁可漏判也不能把正常歌词整行跳过：① 这一行的西文词
   * 全是单个字母（正常歌词里几乎不会这样）；② 符号字符（非字母、非假名、非汉字、非空白）
   * 有 6 个以上。`(A, B)`（符号 3 个）和 `（V, W, A）`（符号 4 个）都不够，那两种照旧注音。
   *
   * 全角标点（`（）：、《》…`）不算符号：它们本来就是日文 / 中文正文里的标点，
   * 而这里的 `line` 常常是"原文 + 中文翻译"拼起来的整行（网易云一个 `<li>` 里两个 `<p>`，
   * 语境取长的那个）——翻译那一行随便几个括号顿号就能凑够 6 个符号，于是
   * `ズ干Cャ` 这种"字母当假名用"的正经歌词被整行当成图案，一个注音都不给
   * （案例里那首歌整页空白，就是这一条吃掉的）。ASCII 那一套（`( ) , . ! ?`）
   * 照旧算符号，所以纯图案行和颜文字行不受影响。
   */
  var JP_PUNCT = /[\u3000\u3001\u3002\uFF01\uFF08\uFF09\uFF0C\uFF0E\uFF1A\uFF1B\uFF1F\u300C\u300D\u300E\u300F\u3010\u3011\u3014\u3015\u300A\u300B\u3008\u3009\uFF3B\uFF3D\uFF5B\uFF5D\u2026\u2025\u30FB\uFF5E\u301C\uFF0D]/;

  function looksLikeAsciiArt(line) {
    var s = String(line == null ? "" : line);
    if (!s || typeof WKMatcher === "undefined") return false;
    var toks;
    try {
      toks = WKMatcher.scan(s);
    } catch (e) {
      return false;
    }
    if (!toks.length) return false;
    for (var i = 0; i < toks.length; i++) {
      // 记号零件（`D/N/A` 的 D）不算"单个字母的词"：那是正经的字母串
      if (toks[i].notation === true) return false;
      if (String(toks[i].text).length !== 1) return false;
    }
    var sym = 0;
    for (var j = 0; j < s.length; j++) {
      var ch = s.charAt(j);
      if (ch === " " || ch === "\t") continue;
      if (/[A-Za-z\u00C0-\u024F\u1E00-\u1EFF\uFF21-\uFF3A\uFF41-\uFF5A]/.test(ch)) continue;
      // 数字也算"正文"（`100V と 5A と 30W の電源` 不能被当成图案）
      if (/[0-9\uFF10-\uFF19]/.test(ch)) continue;
      if (/[\u3041-\u3096\u30A1-\u30FA\u4E00-\u9FFF\u3005\u3006\u30FC]/.test(ch)) continue;
      if (JP_PUNCT.test(ch)) continue;
      sym++;
    }
    return sym >= 6;
  }

  function gluedUpperCase(word, line) {
    var w = String(word == null ? "" : word);
    if (!/^[A-Z]{2,3}$/.test(w)) return false;
    var s = String(line == null ? "" : line);
    if (!s) return false;
    var esc = w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    var KANA = "[\\u3041-\\u3096\\u30A1-\\u30FA]";
    return new RegExp("(?:" + KANA + esc + "|" + esc + KANA + ")").test(s);
  }

  /*
   * 日语里通行的那批首字母缩写：紧贴假名时按字母名读。
   *
   * 案例：`対バンにはATフィールド` 的 `AT` 被读成 アット（词典里 at = アット 先命中了），
   * 该读 エーティー（A.T.フィールド）。同类还有 OP 映像 / ED テーマ / CM ソング / BGM…
   *
   * 不写"全大写 2~3 个字母紧贴假名就逐字母读"那种通则，是因为歌词里 `YOU` / `SKY` / `DAY` /
   * `NO` / `GO` / `UP` 也常写成全大写，那几个要按词读，光看拼写分不出来（`AT` 既是英文介词 at、
   * 也是 A.T.）。只有这张人工核过的表才钉成字母名，表外的照旧标成没把握、交给大模型按整句判。
   */
  var GLUED_ACRONYM = {
    at: "\u30A8\u30FC\u30C6\u30A3\u30FC", // エーティー（ATフィールド）
    op: "\u30AA\u30FC\u30D4\u30FC", // オーピー（OP映像）
    ed: "\u30A4\u30FC\u30C7\u30A3\u30FC", // イーディー（EDテーマ）
    cm: "\u30B7\u30FC\u30A8\u30E0", // シーエム
    pv: "\u30D4\u30FC\u30D6\u30A4", // ピーブイ
    mv: "\u30A8\u30E0\u30D6\u30A4", // エムブイ
    se: "\u30A8\u30B9\u30A4\u30FC", // エスイー（効果音）
    bgm: "\u30D3\u30FC\u30B8\u30FC\u30A8\u30E0", // ビージーエム
    iq: "\u30A2\u30A4\u30AD\u30E5\u30FC", // アイキュー
    dj: "\u30C7\u30A3\u30FC\u30B8\u30A7\u30FC", // ディージェー
    mc: "\u30A8\u30E0\u30B7\u30FC", // エムシー
    cg: "\u30B7\u30FC\u30B8\u30FC", // シージー
    ng: "\u30A8\u30CC\u30B8\u30FC", // エヌジー
    ol: "\u30AA\u30FC\u30A8\u30EB", // オーエル
    hp: "\u30A8\u30A4\u30C1\u30D4\u30FC", // エイチピー
    pc: "\u30D4\u30FC\u30B7\u30FC", // ピーシー
    sf: "\u30A8\u30B9\u30A8\u30D5", // エスエフ
  };

  /*
   * 全大写缩写里，日语习惯读法**不是字母名**的那几个。
   *
   * 案例：`LVあげすぎて` 的 `LV` 被逐字母读成 エルブイ —— 日语里 LV 就是 "level"，
   * 读 レベル。这类词按字母名念反而听不懂，所以单独钉一张小表（排在缩写规则前面）。
   */
  var ACRONYM_WORD = {
    lv: "\u30EC\u30D9\u30EB", // レベル
    // 规则：`OMG 情けない` 的 OMG 要展开成 oh my god（不是逐字母 オーエムジー）
    omg: "\u30AA\u30FC\u30DE\u30A4\u30B4\u30C3\u30C9", // オーマイゴッド
  };

  /*
   * 掩码词（`T○itter`）：`○` 是**一个字被涂掉**，整串仍是一个词。
   * 按"一个字母的通配"去词典里找，只有一个候选就按它读（t○itter → twitter →
   * ツイッター）；找不出或不止一个就退回普通读法。
   */
  var maskCache = {};
  /** 被涂掉的那个字的符号（`T○itter` / `UN◯` / `UN〇` / 打码星号 `****ed`）：几种都认 */
  var MASK_CHAR = /[\u25CB\u25CF\u25EF\u3007\u2B55*\uFF0A]/;
  /*
   * 人工核过的**掩码词**（`?` 代表被涂掉的那个字母）：通配查词有时会同时命中好几个
   * 词条（`un?` 能对上 uno / una / une…），这时以这张表为准。
   * 案例 `UN◯♡。`：那个 ◯ 就是 UNO 里的 O，读 ウノ。
   */
  var MASKED_WORD_KANA = {
    "un?": "\u30A6\u30CE", // ウノ
  };
  /*
   * **打码词**（星号盖住的脏话）：按被隐去的原词读 ——
   * `Oh, I'll be ****ed up` 的 `****ed` 读 ファックド（词典里 fucked 就是这么读的）。
   *
   * 为什么不能像 `T○itter` 那样交给通配查词：一个星号顶一个字母，`????ed` 在词典里
   * 有 60 多个候选（agreed / buried / fucked / locked…），谁也不敢猜。所以这张表按
   * 打码的**原样**（星号个数 + 露出来的词尾）钉死；表里没有的照旧留白。
   */
  var CENSORED_WORD_KANA = {
    "****ed": "\u30D5\u30A1\u30C3\u30AF\u30C9", // ファックド
    "****ing": "\u30D5\u30A1\u30C3\u30AD\u30F3\u30B0", // ファッキング
    "****er": "\u30D5\u30A1\u30C3\u30AB\u30FC", // ファッカー
    "****": "\u30D5\u30A1\u30C3\u30AF", // ファック
    "f***": "\u30D5\u30A1\u30C3\u30AF", // ファック
    "f**k": "\u30D5\u30A1\u30C3\u30AF", // ファック
    "s***": "\u30B7\u30C3\u30C8", // シット
    "s**t": "\u30B7\u30C3\u30C8", // シット
    "b***h": "\u30D3\u30C3\u30C1", // ビッチ
    "b**ch": "\u30D3\u30C3\u30C1", // ビッチ
  };
  function maskedReading(word) {
    var raw = String(word == null ? "" : word);
    if (!MASK_CHAR.test(raw)) return null;
    if (maskCache[raw] !== undefined) return maskCache[raw];
    var out = null;
    try {
      var low = raw.toLowerCase();
      // 先查人工核过的掩码词表（`un?` = UN◯ → ウノ）：通配可能命中好几个词条时靠它定案
      var patternKey = low.replace(new RegExp(MASK_CHAR.source, "g"), "?");
      if (MASKED_WORD_KANA[patternKey]) {
        maskCache[raw] = MASKED_WORD_KANA[patternKey];
        return maskCache[raw];
      }
      var dict = typeof WKDict !== "undefined" ? WKDict.words : null;
      if (dict) {
        var src = "";
        for (var ci = 0; ci < low.length; ci++) {
          var ch = low.charAt(ci);
          if (MASK_CHAR.test(ch)) src += "[a-z]";
          else if (ch >= "a" && ch <= "z") src += ch;
        }
        var re = new RegExp("^" + src + "$");
        var hit = null;
        var keys = Object.keys(dict);
        for (var i = 0; i < keys.length; i++) {
          if (!re.test(keys[i])) continue;
          if (hit !== null && hit !== dict[keys[i]]) {
            hit = null; // 不止一个候选：不猜
            break;
          }
          hit = dict[keys[i]];
        }
        out = hit;
      }
    } catch (e) {
      out = null;
    }
    maskCache[raw] = out;
    return out;
  }

  /*
   * 颜文字里的字母读的是**表情的音**，不是字母名 —— `:-b`（吐舌头）读 ボ（规则：
   * 不要长音）。表里没有的字母退回字母名。
   */
  var EMOTICON_LETTER_KANA = {
    b: "\u30DC", // ボ
  };

  /*
   * 连字符**切断**的片段读法（`wa-wa-wait` 的 `wa-`、`ar-ar-ar-ar` 的 `ar-`、
   * `Ni-ni-ni-ni-ni-` 的 `ni-`）：逐条定的读法 —— 这些片段不是在念字母或单词，
   * 是在重复那个音的开头，所以 `wa-` ウェ、`ar-` ア、`ni-` ネ
   * （单独一个 `wa` 还是 ワ、`ar` 还是 アール，只有被连字符切断时才按这张表读）。
   */
  var DASH_FRAGMENT_KANA = {
    wa: "\u30A6\u30A7", // ウェ
    ar: "\u30A2", // ア
    ni: "\u30CD", // ネ
    hy: "\u30A2\u30A4", // アイ（`as thy- hy - hy -` 里那几个 hy-）
  };
  /*
   * 切断片段右边那种"横线"：ASCII 短横线、各种破折号，还有全角减号 `－` 和
   * 片假名长音符 `ー` —— 歌词里这几种混着用（案例里那几条 `wa—wait`、
   * `ar—ar—ar—` 的横线都不是 ASCII 那一版）。
   */
  var DASH_CUT = /^[-\u2010-\u2011\u2013\u2014\u2212\uFF0D\u30FC]$/;

  /*
   * 回声片段（把前一个词的尾音重复一遍的那几个小片段）：
   * `You can't deny, ny ny ny` 里的 `ny` 是 deny 的尾音 → ナイ（逐条定的）。
   */
  var ECHO_FRAGMENT_KANA = {
    ny: "\u30CA\u30A4", // ナイ
  };

  /**
   * 这个词是不是"回声片段"：小写、出现在表里、行里另有一个词以同样的字母结尾，
   * 而且它自己在行里重复了两次以上（`ny ny ny`）。
   */
  function echoFragment(word, line) {
    var w = String(word == null ? "" : word);
    if (!ECHO_FRAGMENT_KANA[w]) return false;
    if (!/^[a-z]{2,3}$/.test(w)) return false; // 大写的是缩写（NY），不走这条
    var s = String(line == null ? "" : line);
    if (!s) return false;
    var times = s.match(new RegExp(w + "(?![A-Za-z])", "g"));
    if (!times || times.length < 2) return false;
    return new RegExp("[A-Za-z]" + w + "(?![A-Za-z])", "i").test(s);
  }

  /*
   * 孤零零一个希腊字母（不在希腊语行上时）：读日语里通行的字母名 / 单位读法。
   *
   * 案例：`無限増幅回路（Ω）` 里的 Ω 是电阻单位，日语读 オーム（不是 オメガ）。大写 Ω 按单位，
   * 小写 ω 保留字母名 オメガ（颜文字里的 ω 由 letters.js 的"装饰符号粘连"挡住，根本不标）。
   * 希腊语行上的单字母是词（`η` 是冠词、`ω` 是感叹词），照旧走希腊语引擎。
   */
  var GREEK_LETTER_KANA = {
    "\u03B1": "\u30A2\u30EB\u30D5\u30A1", "\u03B2": "\u30D9\u30FC\u30BF", "\u03B3": "\u30AC\u30F3\u30DE",
    "\u03B4": "\u30C7\u30EB\u30BF", "\u03B5": "\u30A4\u30D7\u30B7\u30ED\u30F3", "\u03B6": "\u30BC\u30FC\u30BF",
    "\u03B7": "\u30A4\u30FC\u30BF", "\u03B8": "\u30B7\u30FC\u30BF", "\u03B9": "\u30A4\u30AA\u30BF",
    "\u03BA": "\u30AB\u30C3\u30D1", "\u03BB": "\u30E9\u30E0\u30C0", "\u03BC": "\u30DF\u30E5\u30FC",
    "\u03BD": "\u30CB\u30E5\u30FC", "\u03BE": "\u30AF\u30B7\u30FC", "\u03BF": "\u30AA\u30DF\u30AF\u30ED\u30F3",
    "\u03C0": "\u30D1\u30A4", "\u03C1": "\u30ED\u30FC", "\u03C3": "\u30B7\u30B0\u30DE", "\u03C2": "\u30B7\u30B0\u30DE",
    "\u03C4": "\u30BF\u30A6", "\u03C5": "\u30A6\u30D7\u30B7\u30ED\u30F3", "\u03C6": "\u30D5\u30A1\u30A4",
    "\u03C7": "\u30AB\u30A4", "\u03C8": "\u30D7\u30B5\u30A4", "\u03C9": "\u30AA\u30E1\u30AC",
  };

  /**
   * 俄语（西里尔）字母名：全大写缩写的逐字母读法（`СССР` -> エスエスエスエル）。
   *
   * 案例：苏联国歌那几行里的 `СССР` 被读成 スル —— 引擎把它当词，又按俄语正字法把重复的 С
   * 并成一个，于是就剩 С+Р。缩写不是词：西里尔全大写、又没有元音的（СССР / РФ / КГБ / МВД /
   * ЛГБТ…）一律逐字母读，和拉丁那边的 `spellOutAcronym`（SOS -> エスオーエス）同一个口径。
   * 带元音的（`ГИМН` ギムン、`ЛЮБОВЬ`）不是缩写，照旧走俄语引擎。
   */
  var CYRILLIC_LETTER_KANA = {
    "\u0430": "\u30A2\u30FC", // а アー
    "\u0431": "\u30D9\u30FC", // б ベー
    "\u0432": "\u30F4\u30A7\u30FC", // в ヴェー
    "\u0433": "\u30B2\u30FC", // г ゲー
    "\u0434": "\u30C7\u30FC", // д デー
    "\u0435": "\u30A4\u30A7\u30FC", // е イェー
    "\u0451": "\u30E8\u30FC", // ё ヨー
    "\u0436": "\u30B8\u30A7\u30FC", // ж ジェー
    "\u0437": "\u30BC\u30FC", // з ゼー
    "\u0438": "\u30A4\u30FC", // и イー
    "\u0439": "\u30A4\u30FC", // й イー
    "\u043A": "\u30AB\u30FC", // к カー
    "\u043B": "\u30A8\u30EA", // л エリ
    "\u043C": "\u30A8\u30E0", // м エム
    "\u043D": "\u30A8\u30CC", // н エヌ
    "\u043E": "\u30AA\u30FC", // о オー
    "\u043F": "\u30DA\u30FC", // п ペー
    "\u0440": "\u30A8\u30EB", // р エル
    "\u0441": "\u30A8\u30B9", // с エス
    "\u0442": "\u30C6\u30FC", // т テー
    "\u0443": "\u30A6\u30FC", // у ウー
    "\u0444": "\u30A8\u30D5", // ф エフ
    "\u0445": "\u30CF\u30FC", // х ハー
    "\u0446": "\u30C4\u30A7\u30FC", // ц ツェー
    "\u0447": "\u30C1\u30A7\u30FC", // ч チェー
    "\u0448": "\u30B7\u30E3\u30FC", // ш シャー
    "\u0449": "\u30B7\u30C1\u30E3\u30FC", // щ シチャー
    "\u044B": "\u30A6\u30A3", // ы ウィ
    "\u044D": "\u30A8\u30FC", // э エー
    "\u044E": "\u30E6\u30FC", // ю ユー
    "\u044F": "\u30E4\u30FC", // я ヤー
  };

  /** 西里尔全大写、且一个元音都没有的缩写（СССР / РФ / КГБ…） */
  function cyrillicAcronym(word) {
    var w = String(word == null ? "" : word);
    if (!/^[\u0410-\u042F\u0401]{2,6}$/.test(w)) return false;
    return !/[\u0410\u0415\u0401\u0418\u041E\u0423\u042B\u042D\u042E\u042F]/.test(w);
  }

  /*
   * 全大写未知词的**本地兜底读音**：罗马音层读不出来的那几个（`KRO` 这种 kr 连缀），
   * 先按这里给的读法顶着（标成"没把握"，配了 key 时大模型仍然可以改），
   * 表里也没有的就先空着、只交给大模型。
   */
  var UNCERTAIN_FALLBACK = {
    kro: "\u30AF\u30ED", // クロ
  };

  /*
   * 单字母 + **小写假名**：作者拿拉丁字母当假名用（`ズチCゃ` = ズチチャ、`洒ツKゃ` = ツキャ、
   * `ラR ァ` = ラリア）—— 逐条定：C 读チ、K 读キ、R 读リ。所以这种"字母 + 小写假名"
   * 读的是那个音的**辅音那一拍**（チ/キ/リ…），不是字母名。
   */
  var LETTER_CONSONANT_KANA = {
    b: "\u30D3", c: "\u30C1", d: "\u30C7\u30A3", f: "\u30D5", g: "\u30AE", h: "\u30D2", j: "\u30B8",
    k: "\u30AD", l: "\u30EA", m: "\u30DF", n: "\u30CB", p: "\u30D4", q: "\u30AF", r: "\u30EA", s: "\u30B7",
    t: "\u30C6\u30A3", v: "\u30F4", z: "\u30B8",
  };
  /** 小写假名（ゃゅょ / ァィゥェォ 这种，用来跟前面的辅音拼一拍） */
  var SMALL_KANA = /[\u3083\u3085\u3087\u3041\u3043\u3045\u3047\u3049\u30E3\u30E5\u30E7\u30A1\u30A3\u30A5\u30A7\u30A9]/;
  /** 一个假名字（平假名 / 片假名 / 半角片假名） */
  var KANA_CHAR = /[\u3041-\u3096\u30A1-\u30FA\uFF66-\uFF9D]/;

  /*
   * 字母当假名用、但**不是**贴着写时候的默认音：`ラR ア` 的 R 读 **ラ**。
   *
   * 规则：`らLa ラR ア 羅rA 乱` 里那几个字母是在给前面的假名配罗马字
   * （`ラR` = ララ），`R` 不该读字母名 アール。贴着写的那种（`Cゃ` / `Kゃ`）
   * 另走 LETTER_CONSONANT_KANA 读辅音那一拍。
   */
  var LETTER_AS_KANA_DEFAULT = {
    r: "\u30E9", // ラ
    l: "\u30E9", // ラ
  };

  /*
   * 有固定读法的**记号**（点号写的词）：`p.h.` = 化学的 pH，日语读 ペーハー
   * （案例 `p.h.って、胃酸を`，官方翻译那行写着"靠着 p.h."）。
   * 标记见 letters.js 的 notationWord。
   */
  var NOTATION_WORD_KANA = {
    ph: "\u30DA\u30FC\u30CF\u30FC", // ペーハー
  };

  /*
   * 两个字母的**英文/缩写**常用词：它们在词典里有确定读音（`no` ノー、`me` ミー…），
   * 别被"全大写不确定 → 交给大模型"那条抢走（那条是给 `KRO` / `NE` 这种
   * "可能是日语罗马字"的词准备的）。
   */
  var EN_TWO_LETTER = {
    am: 1, an: 1, as: 1, at: 1, be: 1, by: 1, do: 1, go: 1, he: 1, hi: 1, if: 1, in: 1, is: 1, it: 1,
    me: 1, my: 1, no: 1, of: 1, oh: 1, ok: 1, on: 1, or: 1, so: 1, to: 1, up: 1, us: 1, we: 1, ye: 1,
    ah: 1, uh: 1, id: 1, tv: 1, cd: 1, dj: 1, mc: 1, pc: 1, pm: 1, se: 1, mv: 1, pv: 1, bg: 1,
  };

  /**
   * 整首 / 整句专属读音：这首歌（或这一句歌词）里的这个词就这么读。两个作用域，都是
   * 人工核过、不许别的层改的读音。
   *
   * 1. 整首（`SONG_READINGS`，按这一首歌名做）：按歌名（播放栏那行）或者整首
   *    歌词里的识别词命中，命中后这首歌里的这些词一律按表读。例：`夢現妄想世界`
   *    （夢限大みゅーたいぷ）把日语词写成罗马字，短横线是长音 —— `MO-SO` モーソー（妄想）、
   *    `SO-ZO` ソーゾー（創造）、`KYO-SO` キョーソー（競争）、`YUME` ユメ（夢）。
   *    没有这张表时 `ZO` 走罗马音层读成 ゾ、`KYO` 读成 キョ（那个 ZO 还被换行拆到了下一行，
   *    模型也只看得到 `ZOは海をこえ`）。
   *
   * 2. 整句（`LINE_READINGS`）：只有这一句歌词里的这个词这么读。规则：
   *    `Xだけの"人マニア"` 的 X 指的是 Twitter（那首歌官方翻译那行写着 `X(Twitter)`），
   *    要读 ツイッター；但"日语行里孤零零一个 X 一律读 Twitter"太宽了，只在这一句歌词命中，
   *    别处的 X 该是字母名（`X線` エックス線）或者留白。
   *
   * 两处都按"词 + 形状"配对，命中才换读音；返回的读音带自己的来源名 `song`，层序里它排在
   * 所有层前面（`layerRank("song")` 是 -1，在线层不会被咨询）。
   */
  var SONG_READINGS = (typeof WKSongs !== "undefined" && WKSongs.list) || [];

  var LINE_READINGS = [{ word: "X", line: /X\s*だけの/, kana: "\u30C4\u30A4\u30C3\u30BF\u30FC" }];

  /** 这一句里有没有为这个词指定的专属读音（见 LINE_READINGS） */
  function lineReading(word, line) {
    var w = String(word == null ? "" : word);
    var s = String(line == null ? "" : line);
    if (!s) return null;
    for (var i = 0; i < LINE_READINGS.length; i++) {
      if (LINE_READINGS[i].word !== w) continue;
      if (LINE_READINGS[i].line.test(s)) return LINE_READINGS[i].kana;
    }
    return null;
  }

  /** 歌名或整首歌词命中哪一条整首专属读音（都没有返回 null） */
  function matchSongReading(title, lyrics) {
    var t = String(title == null ? "" : title);
    var l = String(lyrics == null ? "" : lyrics);
    for (var i = 0; i < SONG_READINGS.length; i++) {
      var e = SONG_READINGS[i];
      if (e.title && t && e.title.test(t)) return e.words;
      if (e.marker && l && e.marker.test(l)) return e.words;
    }
    return null;
  }

  /**
   * 连字符标记长音：由短横线串起来的全大写罗马字音节（`MO-SO` / `KYO-SO` / `SO-ZO`）每一节
   * 都读长音 —— 规则（「夢現妄想世界」里 `MO-SO` モーソー、`SO-ZO` ソーゾー、
   * `KYO-SO` キョーソー）。
   *
   * 约束是宁可漏不可错：只认全大写、形如罗马字音节的词（1~2 个辅音字母 + 一个元音，共
   * 2~3 个字母），德语复合词（`Looser-Krankheit-Was`）、小写词（`mo-so`）、记号里的单字母
   * （`X-Y`，那是逐字母读的另一档）都不吃这条；短横线必须紧贴前一个词（`MO-SO` 算，
   * `MO - SO` 不算）；至少两节（孤零零一个 `MO-` 不算）。
   *
   * 扫描范围是整首歌词（拼成一段看），因为这种词常被歌词换行拆开（上一行结尾 `SO-`、
   * 下一行开头 `ZOは海をこえ`），只看一行判不出来。
   */
  var RE_LONG_SYL = /^[A-Z]{1,2}[AIUEO]$/;
  var RE_HYPHEN_HEAD = /^[-\u2010-\u2015]/;

  function collectLongVowelWords(text) {
    var out = {};
    var s = String(text == null ? "" : text);
    if (!s) return out;
    // 交替取出「词」「词后面的间隔」
    var re = /([A-Za-z]+)([^A-Za-z]*)/g;
    var words = [];
    var gaps = [];
    var m;
    while ((m = re.exec(s))) {
      words.push(m[1]);
      gaps.push(m[2]);
    }
    for (var i = 0; i < words.length; i++) {
      if (!RE_LONG_SYL.test(words[i]) || !RE_HYPHEN_HEAD.test(gaps[i] || "")) continue;
      // 从这一节往后把整串收完（A-B-C 三节都要）
      var run = [words[i]];
      var j = i;
      while (j + 1 < words.length && RE_HYPHEN_HEAD.test(gaps[j] || "") && RE_LONG_SYL.test(words[j + 1])) {
        run.push(words[j + 1]);
        j++;
      }
      if (run.length < 2) continue;
      for (var k = 0; k < run.length; k++) out[run[k]] = true;
      i = j;
    }
    return out;
  }

  /** 这个词是不是"连字符串"里的一节（见 collectLongVowelWords） */
  function isLongVowelWord(word) {
    var w = String(word == null ? "" : word);
    return own(state.longWords, w);
  }

  /**
   * 连字符标记长音：常规读出来的尾拍补上 ー（已经有长音符就不动）。
   *
   * 补出来之后**标成确定**：这是定下来的规则（`ZO` ゾー、`KYO` キョー），
   * 不能让模型按句语境改回去 —— 案例里那两个音就是被模型的 ズ / キョ 盖掉的。
   */
  function withLongVowel(word, r) {
    if (!r || !r.kana || !isLongVowelWord(word)) return r;
    if (/\u30FC$/.test(r.kana)) return { kana: r.kana, source: r.source, confident: true };
    return { kana: r.kana + "\u30FC", source: r.source, confident: true };
  }

  /**
   * 这一轮扫描时"整首专属读音"表是哪一张（换歌要重新算）。
   *
   * 歌名取播放栏那行（复用注音层认的那套选择器，见 annotate.js 的 TARGET_SELECTORS）；
   * 拿不到歌名就只靠歌词里的识别词。结果按"歌名 + 歌词开头"缓存，避免每轮都重算。
   * 顺带把「连字符串」（见 collectLongVowelWords）也算出来 —— 同一趟扫描、同一份歌词。
   */
  function updateSongScope() {
    if (!state.annotator) return;
    /*
     * 换歌检测要排在节流**之前**：节流只是"同一首歌别重复算"，不是"换歌也等等"。
     *
     * 以前清零写在 maybeExternal 里，可它默认（外部网站关闭）在函数开头就 return 了，
     * 于是换歌后的头 1.5 秒内新歌拿到的还是上一首的整首专属读音表
     * （`Disco No.39` 的 no=ナンバー 套到下一首），注上去之后又不会自己改。
     */
    var scopeSong = "";
    try {
      var who = externalIdentity();
      scopeSong = String(who.id || "") + "\u0000" + String(who.title || "") + "\u0000" + (who.artists || []).join("/");
    } catch (eWho) {
      scopeSong = "";
    }
    if (scopeSong && scopeSong !== songScopeSongId) {
      songScopeSongId = scopeSong;
      songScopeAt = 0;
    }
    /*
     * 每轮 pass 都重新取一遍"整首歌名 + 歌词"太贵（两次 findRegions + 逐行取文本），
     * 歌词滚动时一秒几十轮就是白烧 CPU。1.5 秒内只算一次；换歌时 songScopeAt 清零。
     */
    var now = Date.now();
    if (songScopeAt && now - songScopeAt < 1500) return;
    songScopeAt = now;
    var title = "";
    var lyrics = "";
    try {
      var ts = state.annotator.findRegions("titles");
      if (ts && ts.length) title = regionText(ts[0]);
    } catch (e) {
      title = "";
    }
    try {
      var ls = state.annotator.findRegions("lyrics");
      var buf = [];
      for (var i = 0; i < (ls ? ls.length : 0); i++) buf.push(regionText(ls[i]));
      lyrics = buf.join("\n");
    } catch (e2) {
      lyrics = "";
    }
    var key = title + "\u0000" + lyrics.slice(0, 4000);
    if (songScopeCache.key === key) return;
    // 换了一首歌：上一首的排障记录别混进这一首的诊断导出里
    try {
      lineDiag.length = 0;
      gapDiag.length = 0;
      editDiag.length = 0;
      gapSeen = {};
    } catch (eDiag) {
      /* 数组还没建出来也没关系 */
    }
    var prevWords = state.songWords;
    var prevLong = state.longWords;
    songScopeCache = { key: key, words: matchSongReading(title, lyrics), longWords: collectLongVowelWords(lyrics) };
    state.songWords = songScopeCache.words;
    state.longWords = songScopeCache.longWords;
    /*
     * 表变了就把已经注上的行就地改一遍：换歌那一下可能已经有几行用旧表注好了，
     * 不 relabel 的话它们会一直停在旧读音（clean 的 wrap 不会再重切）。
     */
    if (prevWords !== state.songWords || prevLong !== state.longWords) {
      try {
        if (state.annotator && state.annotator.relabel) state.annotator.relabel();
      } catch (eRel) {
        /* 改写失败下一轮 pass 会再补 */
      }
    }
  }

  /**
   * 这一行里有没有"成串的大写单字母"（`(A, B)`、`A・B`、`A B C`）。
   *
   * 规则：`(A, B) 退屈に打つ QTE (Why?)` 里的 A / B 该读字母名（エー / ビー），而英文行里
   * 当冠词的 A 该读 ア。只看"单个大写字母"分不出来，得看整行，但判据不能用"这行有两个单字母"：
   * `A story of love and I` 也有两个（冠词 A 和代词 I），那样 A 就被读成 エー 了。所以只认两种
   * 形状：被标点串起来的（A, B）、A・B、A&B；还有三个以上孤立的 A B C。
   */
  function lineLetterRun(line) {
    var s = String(line == null ? "" : line);
    if (!s) return false;
    if (/[A-Z]\s*[,.\u3001\u30FB\u00B7\u2022\/&|]\s*[A-Z]/.test(s)) return true;
    if (typeof WKMatcher === "undefined") return false;
    var toks;
    try {
      toks = WKMatcher.scan(s);
    } catch (e) {
      return false;
    }
    /*
     * 记号（`D/N/A`、`M・I・D・I`、`X-Y`）在 matcher 里已经拆成了一个字母一个词
     * （分别注在每个字母上），所以这里数的是"记号零件"：有两个就说明
     * 这一行是逐字母读的。剩下的那种（`A B C` 三个以上孤立的）照旧数非粘连的单字母。
     */
    var nota = 0;
    var iso = 0;
    for (var i = 0; i < toks.length; i++) {
      if (toks[i].notation === true) nota++;
      else if (/^[A-Z]$/.test(toks[i].text) && toks[i].glued !== true) iso++;
      if (nota >= 2 || iso >= 3) return true;
    }
    return false;
  }

  /**
   * 像打码的重复字母串：后面紧挨着平假名（`“XX”してる`、`XXの…`、`XXする`）。
   *
   * `YY` 要标、而"打码的 XX 还是留白更好"，两者拼写一模一样（都是全大写 2~3 个
   * 重复字母），本地只能看用法：打码词是当句子里一个词用的，后面必然跟着日语词尾 / 助词
   * （してる・の・する…），缩写是独立写的（`「YY」`、`YY!`、`YY と`）。所以判据就是"后面紧挨着
   * 的一个字符是不是平假名"。两可的极端情况宁可留白：留白只是少一个注音，标错是错的读音。
   */
  function censorLikeRun(word, line) {
    var w = String(word == null ? "" : word);
    if (!/^([BCDFGHJKLMNPQRSTVWXYZ])\1{1,2}$/.test(w)) return false;
    var s = String(line == null ? "" : line);
    if (!s) return false;
    var esc = w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // 中间允许夹一个收尾的引号/括号（`“XX”してる`、`（XX）する`）
    var tail = "[\u2019\u201D\u300D\u300F\uFF09\u3011\"']*[\u3041-\u3096]";
    if (new RegExp(esc + tail).test(s)) return true;
    /*
     * 旁边就是打码符号的也算打码（案例 `俺の XXX ! !`）：
     * `XXX` 后面隔一个空格就是 `****`，那一串和 `****` 是同一个用法（把脏话抹掉），
     * 读成 エックスエックスエックス 反而错 —— 要留白。
     * 判据：这个词后面（可夹空白/引号括号）紧跟两个以上的 `*` / `＊` / `×` / `※`，
     * 或者前面紧挨着这种符号串（`XXX`）。
     */
    var marks = "[*\uFF0A\u00D7\u203B]{2,}";
    var between = "[\\s\u2019\u201D\u300D\u300F\uFF09\u3011\"']*";
    if (new RegExp(esc + between + marks).test(s)) return true;
    return new RegExp(marks + between + esc).test(s);
  }

  /**
   * 紧挨在打码符号后面的词（`ed` 里的 `ed`、`*ing` 里的 `ing`）：
   * 那是被隐去的词的一部分，单个片段没有意义 —— 不标。
   * 案例：`Oh, I'll be ed up` 里只有 `ed` 头上有 エド。
   *
   * 两个以上才算打码：单个 `*` / `※` 是脚注或演奏提示，后面往往是一个完整的词
   * （案例 `(*teto sax solo)` —— `teto` 被当成 `ed` 的碎片跳过了，
   * 那一行里 `sax` / `solo` 都标了、就它空着）。
   */
  function censoredBefore(word, line) {
    var w = String(word == null ? "" : word);
    var s = String(line == null ? "" : line);
    if (!w || !s) return false;
    var esc = w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp("[*\uFF0A\u00D7\u203B]{2,}\u200B*" + esc + "(?![A-Za-z])").test(s);
  }

  /**
   * 单个大写字母的段标（`(A:` / `B:` / `A：`）：不注音。
   *
   * 案例：拉丁语歌词里的 `Vindicia (A: Vanitatum sentio) (B: Sentio dolor, …)`
   * —— 这里的 A / B 是分句、分段的标记，既不是字母名也不是单词。判据只看
   * "这个字母后面紧跟冒号"，所以 `(A, B)` 那种成串的照样读字母名（当初就是那样定的），
   * 就是那个），英文行里的冠词 A 也不受影响。
   */
  function labelLetter(word, line, token) {
    var w = String(word == null ? "" : word);
    if (!/^[A-Z]$/.test(w)) return false;
    /*
     * 注音层把 token 一起传进来时，按 token 的 `label` 标记判（位置准）：
     * `M: 匿名Mです。` 里行首那个 `M:` 是说话人标记（留白），而 `匿名M` 的 M 要读 エム ——
     * 只看"这一行里有没有 `M:`"会把两个都留白（案例）。
     */
    if (token) return token.label === true;
    var s = String(line == null ? "" : line);
    if (!s) return false;
    var esc = w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // 控制台调用（没有 token）时退回老判据：这一行里有"这个字母 + 冒号"
    return new RegExp(esc + "\\s*[:：]").test(s);
  }

  /** 这段文字里有没有"后面紧跟日语词尾"的重复字母串（打码）—— 给排障用 */
  function looksCensoredRun(text) {
    var s = String(text == null ? "" : text);
    var runs = s.match(/[A-Za-z]{2,3}/g);
    if (!runs) return false;
    for (var i = 0; i < runs.length; i++) {
      if (!/^([A-Za-z])\1+$/.test(runs[i])) continue;
      if (censorLikeRun(runs[i], s)) return true;
    }
    return false;
  }

  /**
   * 全角西文字母折成半角（`ＮＯ` -> `NO`、`ｄｒｅａｍ` -> `dream`）。
   *
   * 案例：`こんなんじゃ（ＮＯ!）` 里的 `ＮＯ` 是全角的（歌词排版常这么写），
   * 而 matcher 之前只认半角字母，于是整个词压根没被当成词，一个注音都没有。
   * 折的是判断用的副本 —— 注音层写回 DOM 的底字用的是 token.text（原文），
   * 所以页面上一个字符都不会变。
   */
  function foldFullwidthLetters(s) {
    return String(s == null ? "" : s).replace(/[\uFF21-\uFF3A\uFF41-\uFF5A]/g, function (ch) {
      return String.fromCharCode(ch.charCodeAt(0) - 0xfee0);
    });
  }

  /** 全字母逐个读成字母名（`AM` -> エーエム）；表里没的字母返回 null */
  function letterNames(word) {
    if (typeof WKReading === "undefined" || !WKReading.LETTER_KANA) return null;
    var s = String(word == null ? "" : word).toLowerCase();
    var out = "";
    for (var i = 0; i < s.length; i++) {
      var k = WKReading.LETTER_KANA[s.charAt(i)];
      if (!k) return null;
      out += k;
    }
    return out || null;
  }

  /**
   * 全大写拉丁缩写紧贴数字（`AM6:00` / `PM11:30` / `AC30` / `MP3`）：型号、时刻那种写法。
   *
   * 案例：`AM6:00 目覚まし時計を起こして` 里的 `AM` 被离线词典的英语单词 `am`
   * （アム）接走了 —— 词典键都是小写，分不清 `am` 和 `AM`。这一判排在词典那一层
   * 前面：全大写又贴着数字的，是缩写不是词。
   *
   * 位置用 token 的（分词时算好的，最准）；没有 token 的调用方退回在行里找。
   */
  function capsBeforeDigit(word, line, token) {
    var w = String(word == null ? "" : word);
    if (!/^[A-Z]{2,6}$/.test(w)) return false;
    /*
     * 别误伤全大写写的真词：`LOVE2` / `HEY3` 这种是歌词在喊词，不是缩写
     * （逐字母念成 エルオーブイイー 就毁了）。判据：3 个字母以上、带元音、
     * 而且词典或英文常用词表里有它 —— 那就不算缩写。
     * `AM` / `PM` 只有两个字母，恰好是"同一个拼写的词"里最常见的例外
     * （`am` 是英语动词、`pm` 不是词），贴着数字时读字母名。
     */
    if (w.length > 2 && /[AEIOUY]/.test(w)) {
      var low = w.toLowerCase();
      var dict = typeof WKDict !== "undefined" ? WKDict.words : null;
      var enWords = typeof WKEnWords !== "undefined" ? WKEnWords.words : null;
      if (own(dict, low) || own(enWords, low)) return false;
    }
    var s = String(line == null ? "" : line);
    if (!s) return false;
    if (token && typeof token.end === "number" && typeof token.start === "number" && s.slice(token.start, token.end) === w) {
      return /[0-9]/.test(s.charAt(token.end));
    }
    return new RegExp("(^|[^A-Za-z])" + w + "(?=[0-9])").test(s);
  }

  function localReading(word, line, token) {
    /*
     * 全角字母先折半角（见 foldFullwidthLetters）：词和它所在的那一行都折，
     * 后面查词典 / 沉淀 / 模型 / 语种判定 / 打码与段标那几判就都按折过的看。
     */
    word = foldFullwidthLetters(word);
    if (line != null) line = foldFullwidthLetters(line);
    /*
     * 整行只有一个全大写词（`MWAH!` / `LOVE`）：这不是缩写，是喊出来的一个词，照常读。
     * 不特判的话它会落进"全大写 = 缩写"那条兜底里，然后被判成读不出来（留白）。
     */
    var bareLine = String(line == null ? "" : line).replace(/[\s!！?？.,、。~〜\-—]+/g, "");
    if (/^[A-Z]{2,}$/.test(word) && bareLine === word) {
      var soloRead = state.reader ? state.reader.read(word) : null;
      if (soloRead && soloRead.kana) {
        return { kana: soloRead.kana, source: soloRead.source || "rule", confident: true };
      }
    }
    /*
     * 数字后面的单位词（`300mm` ミリ、`5kg` キロ、`60Hz` ヘルツ）。
     *
     * 必须排在打码那几判前面：`mm` 长得就像打码用的重复字母串（`XX`），
     * 而它后面又紧跟着假名（`300mmの体で`）—— 放到后面就会被当成打码留白
     * （第一版就是这么错的）。案例：`半径300mmの体で` 的 `mm` 原来没注音，
     * 那首歌的罗马音行唱的就是 `sa n bya ku mi ri`（ミリ）。
     */
    var unitKey = String(word).toUpperCase();
    var unitWord = own(UNIT_WORD, unitKey) ? UNIT_WORD[unitKey] : null;
    if (unitWord && digitBefore(word, line)) {
      return { kana: unitWord, source: "letters", confident: true };
    }
    /*
     * 段标（`(A:` / `B:`）排在所有层前面：它压根不该有读音，
     * 缓存里有没有都不该有 —— 机器上就攒过 `a → アー`（模型在 `(A:` 那种行里
     * 答的），那条「学会的词」会把这条规则整个绕过去。所以这一判最先做。
     */
    if (labelLetter(word, line, token)) return null;
    /*
     * 紧跟在打码符号后面的片段（`ed` 里的 ed）：不标。
     */
    if (censoredBefore(word, line)) return null;
    /*
     * 像打码的重复字母串（后面紧跟着假名，`“XX”してる`）：留白。
     * 缩写成串的（`「YY」` 这种独立的）继续往下走，按字母名读成 ワイワイ。
     */
    if (censorLikeRun(word, line)) return null;
    /*
     * ASCII art / 颜文字 行（`~i.!.|| i !!i !!~`、`( ﾟ∀ﾟ)o彡ﾟ …`）：整行不标 ——
     * 那些字母是画图案用的（见 looksLikeAsciiArt 的说明）。
     */
    if (line && looksLikeAsciiArt(line)) return null;
    /*
     * 整首专属读音（见 SONG_READINGS）：这首歌里这个词就这么读。
     * 排在所有层前面 —— 它是人工核过的（`夢現妄想世界` 的 `ZO` 是 ゾー、
     * `KYO` 是 キョー），连大模型也不该改（来源 `song` 的层序是 -1，在线层不被咨询）。
     */
    if (state.songWords) {
      var songKey = String(word == null ? "" : word).toLowerCase();
      var songKana = own(state.songWords, songKey) ? state.songWords[songKey] : null;
      if (songKana) return { kana: songKana, source: "song", confident: true };
    }
    /*
     * 大写单字母：成串的读字母名（`(A, B)` -> エー / ビー），段标（`A:` / `B:`）留白，
     * 孤零零一个的照旧 —— `A` 是冠词（ア）、`I` 是代词（アイ），
     * 别的（`B`、`C`…）没法判，还是留白（返回 null 表示"这词不标"）。
     */
    /*
     * 颜文字里的那个单字母（`:-b ;-b boy, :-b ;-b` 的 b）：要标，
     * 而且读的是**表情的音**（`b` → ボー），不是字母名 ビー —— 所以先查这张小表。
     * 只在"这一行还有别的西文词"时标（那种行是歌词，不是纯颜文字行）。
     */
    if (
      token &&
      token.emoticon === true &&
      /^[A-Za-z]$/.test(String(word == null ? "" : word)) &&
      line &&
      lineHasOtherWord(word, line)
    ) {
      var emoLow = String(word).toLowerCase();
      var emoKana =
        (own(EMOTICON_LETTER_KANA, emoLow) ? EMOTICON_LETTER_KANA[emoLow] : null) ||
        (typeof WKReading !== "undefined" && WKReading.LETTER_KANA ? WKReading.LETTER_KANA[emoLow] : null);
      if (emoKana) return { kana: emoKana, source: "letters", confident: true };
    }
    /*
     * 字母当假名用：`ズチCゃ` 的 C（读 チ）、`洒ツKゃ` 的 K（读 キ）、`ラR ア` 的 R（读 ラ）
     * —— 混排歌词里作者是拿拉丁字母给前面的假名配罗马字，不是在写英文单词。
     *
     * 两条判据：
     *   ① 字母后面（可以夹空格）紧跟一个小写假名（ゃゅょ / ァィゥェォ）：
     *      贴着的读辅音那一拍（`Cゃ` → チ），隔了空格的读默认音（`R ァ` → ラ）；
     *   ② 字母夹在两个假名中间（`ラR ア`）：同样是当假名用，读默认音。
     *      ② 只在"这一行还另有西文词"且字母至少一侧挨着空格时才认 —— 免得把
     *      `タイプRの車` 这种正常的型号写法读成 ラ。
     */
    if (/^[A-Za-z]$/.test(String(word == null ? "" : word)) && token) {
      var lowLetter = String(word).toLowerCase();
      var around = letterAround(line, token);
      if (around.after && SMALL_KANA.test(around.after)) {
        var kanaForLetter = around.afterSpaced ? LETTER_AS_KANA_DEFAULT[lowLetter] : LETTER_CONSONANT_KANA[lowLetter];
        if (kanaForLetter) return { kana: kanaForLetter, source: "letters", confident: true };
      }
      if (
        around.before &&
        around.after &&
        (around.afterSpaced || around.beforeSpaced) &&
        KANA_CHAR.test(around.before) &&
        KANA_CHAR.test(around.after) &&
        lineHasOtherWord(word, line)
      ) {
        var defaultKana = LETTER_AS_KANA_DEFAULT[lowLetter];
        if (defaultKana) return { kana: defaultKana, source: "letters", confident: true };
      }
    }
    /*
     * 小写单字母 `a` 紧贴日文（`aとaが混ざり合って、`）：那是**字母 A 的名字**，
     * 这里读 エイ —— 不是英文冠词的 ア，也不是字母名表里的 エー。
     */
    if (String(word) === "a" && line && gluedToJapanese(word, line, token)) {
      return { kana: "\u30A8\u30A4", source: "letters", confident: true };
    }
    if (/^[A-Z]$/.test(String(word == null ? "" : word))) {
      /*
       * 呼语 `O`（`O Chrysalis` / `O love`）读 オー。
       *
       * 要标上：歌词里这个 O 是"哦 / 啊"那种呼唤语气（拉丁语、英语、
       * 意大利语都这么写），不是排版噪声；字母名本来也就是 オー，两回事一样的结果。
       */
      if (String(word) === "O") return { kana: "オー", source: "letters", confident: true };
      /*
       * 字母紧跟数字就是单位：`30W` ワット、`100V` ボルト、`5A` アンペア。
       * 案例：`VOX AC30W` 里的 `W` 原来一个注音都没有（孤零零一个单字母，
       * 整行又不算"字母串"，就留白了）。
       */
      if (own(UNIT_SYMBOL, String(word)) && digitBefore(word, line)) {
        return { kana: UNIT_SYMBOL[String(word)], source: "letters", confident: true };
      }
      if (line && lineLetterRun(line)) {
        /*
         * 整串字母都是单位符号（`（V, W, A）`）→ 读单位名（ボルト・ワット・アンペア）。
         * 要这个；`(A, B)` 那种（串里有非单位字母）仍旧读字母名。
         */
        if (own(UNIT_SYMBOL, String(word)) && lineAllUnitSymbols(line)) {
          return { kana: UNIT_SYMBOL[String(word)], source: "letters", confident: true };
        }
        var letterKana =
          typeof WKReading !== "undefined" && WKReading.LETTER_KANA ? WKReading.LETTER_KANA[String(word).toLowerCase()] : null;
        if (letterKana) return { kana: letterKana, source: "letters", confident: true };
      }
      /*
       * 整句专属读音：只有 `Xだけの"人マニア"` 那一句里的 X 读 ツイッター
       * （见 LINE_READINGS）。位置卡在中间：成串的 `(X, Y)` 上面那条已经接走了，
       * 别处的 X（`X線` エックス線、英文句子里的 `X marks the spot`）一律不受影响。
       */
      var lineFix = lineReading(word, line);
      if (lineFix) return { kana: lineFix, source: "dict", confident: true };
      /*
       * 孤零零一个单字母（不成串）时，还有两种看得出"这里要读字母名"的情况：
       *   ① 紧贴日文：`T氏` / `B面` / `X線` —— 日语就是读字母名（ティーし）；
       *   ② 同一行还有别的英文词：`T Is My Everything` / `I love U` ——
       *      那是句子里的字母，不是冠词。
       * 案例：`T氏にすべてを捧げましょう` 和 `T Is My Everything` 里的 T
       * 一个注音都没有。`A` / `I` 在 ② 里仍旧按冠词 / 代词读（`A story` 的 A 是 ア）。
       */
      /*
       * 外语行里不套"字母名"：西班牙语的 `Y me cansé` 里那个 Y 是连词（读 イ），
       * 不是字母 Y（ワイ）。这一行的语种已经认出来了，交给引擎按那门语言读。
       */
      var loneLineLang = line ? lineLang(line) : null;
      if (
        line &&
        !loneLineLang &&
        (gluedToJapanese(word, line, token) ||
          (String(word) !== "A" && String(word) !== "I" && lineHasOtherWord(word, line)))
      ) {
        var loneKana =
          typeof WKReading !== "undefined" && WKReading.LETTER_KANA ? WKReading.LETTER_KANA[String(word).toLowerCase()] : null;
        if (loneKana) return { kana: loneKana, source: "letters", confident: true };
      }
      /*
       * ③ 紧挨着数字：`B4` ビー / `A4` エー / `2B` ビー —— 型号、规格里的字母。
       * 案例 `B4の紙切れに収まる僕の人生を` 的 `B` 原来一个注音都没有。
       * 单位符号挨着数字的走上面那条（`30W` 是 ワット，不是 ダブリュー）。
       */
      if (line && digitAdjacent(word, line)) {
        var numKana =
          typeof WKReading !== "undefined" && WKReading.LETTER_KANA ? WKReading.LETTER_KANA[String(word).toLowerCase()] : null;
        if (numKana) return { kana: numKana, source: "letters", confident: true };
      }
      /*
       * 外语行里别在这里收口：西班牙语的 `Y` 是连词（イ），法语 / 德语的单字母
       * 也可能有词义。语种认出来了就往下走，让那一层的引擎读；没认出来才留白。
       */
      if (String(word) !== "A" && String(word) !== "I" && !loneLineLang) return null;
    }
    /*
     * 记号里的 `&`（`R&B` / `A&B`）：读 アンド。它是唯一有读音的分隔符，
     * 记号拆成一个字母一个词之后 `&` 自己也成了一个词（见 letters.js），
     * 不认它就会在 R 和 B 之间空一格。孤零零的 `&`（`you & me`）不是记号零件、
     * 扫描时根本不会成词，所以不受影响。
     */
    if (String(word) === "&") return { kana: "アンド", source: "letters", confident: true };
    /*
     * 紧贴假名的全大写缩写（`ATフィールド` / `OP映像`）：人工核过的那批按字母名读。
     * 表外的照旧走下面的"标成没把握"那条，交给大模型按整句判 ——
     * `YOU` / `SKY` / `DAY` / `NO` 这些也常写成全大写，那几个要按词读（见 GLUED_ACRONYM 的说明）。
     */
    if (gluedUpperCase(word, line)) {
      var acr = own(GLUED_ACRONYM, String(word).toLowerCase()) ? GLUED_ACRONYM[String(word).toLowerCase()] : null;
      if (acr) return { kana: acr, source: "letters", confident: true };
    }
    /*
     * 孤零零一个希腊字母（不在希腊语行上）：读字母名 —— Ω 按日语习惯读 オーム
     * （电阻单位），小写 ω 读 オメガ（见 GREEK_LETTER_KANA 的说明）。
     *
     * "在不在希腊语行上"不能只看 lineLang：`無限増幅回路（Ω）` 这种纯汉字行
     * 一个假名都没有，detect 会判成希腊语（因为有 Ω），于是 Ω 被希腊引擎读成 オ。
     * 那一行里希腊字母总共就一个，显然不是一句希腊语 —— 整行只有一个希腊字母时，
     * 一律按字母名 / 单位读。
     */
    var rawLetter = String(word == null ? "" : word);
    if (rawLetter.length === 1 && /[\u0370-\u03FF\u1F00-\u1FFF]/.test(rawLetter)) {
      var letterLang = line ? lineLang(line) : null;
      var greekCount = line ? (String(line).match(/[\u0370-\u03FF\u1F00-\u1FFF]/g) || []).length : 1;
      if (letterLang !== "el" || greekCount <= 1) {
        if (rawLetter === "\u03A9" || rawLetter === "\u2126") return { kana: "オーム", source: "letters", confident: true };
        var greekName = GREEK_LETTER_KANA[rawLetter.toLowerCase()];
        if (greekName) return { kana: greekName, source: "letters", confident: true };
      }
    }
    /*
     * 全大写缩写紧贴数字（`AM6:00` / `PM11:30` / `AC30`）：按字母名逐字读（エーエム）。
     * 必须排在词典那一层前面 —— 词典键是小写，`AM` 会被当成英语单词 `am`（アム）。
     * 案例：`AM6:00 目覚まし時計を起こして` 的 AM 就是这么被读成 アム 的。
     */
    if (capsBeforeDigit(word, line, token)) {
      var capsKana = letterNames(word);
      if (capsKana) return { kana: capsKana, source: "letters", confident: true };
    }
    /*
     * 缩写里那几个"日语读法不是字母名"的（`LV` レベル）：排在缩写/字母名前。
     * 大小写都收 —— 歌词里 `LV` / `lv` 都是 level。
     */
    var acronymWord = own(ACRONYM_WORD, String(word == null ? "" : word).toLowerCase())
      ? ACRONYM_WORD[String(word == null ? "" : word).toLowerCase()]
      : null;
    if (acronymWord) return { kana: acronymWord, source: "dict", confident: true };
    // 打码词（`****ed` → ファックド，按被隐去的原词读）与掩码词（`T○itter` → ツイッター）
    var censoredKana = own(CENSORED_WORD_KANA, String(word == null ? "" : word).toLowerCase())
      ? CENSORED_WORD_KANA[String(word == null ? "" : word).toLowerCase()]
      : null;
    var maskedKana = censoredKana || maskedReading(word);
    if (maskedKana) return { kana: maskedKana, source: "dict", confident: true };
    /*
     * 西里尔全大写缩写逐字母读（`СССР` エスエスエスエル）—— 见 CYRILLIC_LETTER_KANA。
     * 排在俄语引擎前面：引擎会按正字法把 `СССР` 的三个 С 并成一个，读成 スル。
     * 单个西里尔字母也走这条（案例 `Я らりぱっぱ…` 里的 Я 一个注音都没有）——
     * 那不是俄语行（行里有假名），按字母名读 ヤー。
     */
    if (cyrillicAcronym(word) || (/^[\u0400-\u04FF]$/.test(String(word == null ? "" : word)) && !(line && lineLang(line) === "ru"))) {
      var cyr = "";
      var cw = String(word).toLowerCase();
      for (var ci = 0; ci < cw.length; ci++) {
        var ck = CYRILLIC_LETTER_KANA[cw.charAt(ci)];
        if (!ck) {
          cyr = null;
          break;
        }
        cyr += ck;
      }
      if (cyr) return { kana: cyr, source: "letters", confident: true };
    }
    /*
     * 被连字符**切断**的片段（`wa-` ウェ / `ar-` ア / `ni-` ネ / `hy-` アイ）：
     * 逐条定的读法。判据是"这个短片段后面（可以夹空格）紧跟着连字符"，
     * 也就是它没写完 —— `hy - hy - hy -` 那种带空格的写法也认。
     *
     * 邻字优先取注音层从 DOM 上现取的（token.after）—— 逐字歌词 / 别的插件拆行时，
     * "整行文本 + 偏移量"对不上（relabel 时更是只有 DOM），那样片段规则会整个落空，
     * 于是 `ar-` 掉回字母名 アール、`wa-` 掉回 ワ、`ni-` 掉回 ニ —— 案例里
     * 那一批就是"注音那一刻是对的，在线答案一回来就变回去"。
     */
    if (token && /^[A-Za-z]{1,3}$/.test(String(word == null ? "" : word))) {
      var afterCh = typeof token.after === "string" ? token.after : "";
      if (!afterCh && line && typeof token.end === "number") {
        afterCh = (String(line).slice(token.end).match(/^\s*([\s\S])/) || ["", ""])[1];
      }
      var cutOff = token.chain === true || DASH_CUT.test(afterCh);
      if (cutOff) {
        var fragLow = String(word).toLowerCase();
        var fragKana = own(DASH_FRAGMENT_KANA, fragLow) ? DASH_FRAGMENT_KANA[fragLow] : null;
        if (fragKana) return { kana: fragKana, source: "dict", confident: true };
      }
    }
    /*
     * 回声片段（`You can't deny, ny ny ny`）：小写片段把**前一个词的尾巴**重复一遍。
     * `ny` 读 ナイ（不是词典里的 NY = ニューヨーク）—— 那三个 ny 是 deny 的
     * 尾音重复，官方中文那行写的就是"你不能抗拒 抗拒"。
     *
     * 判据三条：这个词在表里、行里有个词以同样的字母结尾（deny）、而且它在行里出现了
     * 两次以上（重复片段）。表外的碎片一律不动，免得把正常的短词读歪。
     */
    if (own(ECHO_FRAGMENT_KANA, String(word == null ? "" : word))) {
      if (echoFragment(word, line)) return { kana: ECHO_FRAGMENT_KANA[String(word)], source: "dict", confident: true };
    }
    /*
     * 连字符串里的一段（`Ex-Otogibanashi`、`Looser-Krankheit-Was`）：
     *   ① 罗马音层切得干净就按罗马字读 —— `Ex-Otogibanashi` 的**后半进罗马音**
     *      （`Otogibanashi` → オトギバナシ，规则层会读成 …スヒ）；
     *   ② 切不出来的短片段（`Ex`）逐字母读字母名 → イーエックス。
     * 外语行（德语那种）不插队：那些片段归语种引擎管。
     */
    if (token && token.chain === true) {
      var chainWord = String(word == null ? "" : word);
      var chainLang = lineLang(line);
      // 真正的语种行（德 / 法 / 俄…）不插队：那些片段归语种引擎管；
      // 拉丁语和斯瓦希里语的判定对"罗马字标题"太容易命中，放它们进来
      if (!chainLang || chainLang === "la" || chainLang === "sw") {
        var chainRomaji = null;
        if (typeof WKReading !== "undefined" && WKReading.romajiToKatakana) {
          try {
            var cr = WKReading.romajiToKatakana(chainWord.toLowerCase());
            chainRomaji = cr && (typeof cr === "string" ? cr : cr.kana);
          } catch (e) {
            chainRomaji = null;
          }
        }
        if (chainRomaji) return { kana: chainRomaji, source: "romaji" };
        // 罗马音层切不出来的**短片段**（`Ex` イーエックス）逐字母读；
        // 别把正常的词（`Was`）拼成字母名
        if (/^([A-Za-z]{1,2}|[A-Z]{2,3})$/.test(chainWord)) {
          var chainNames = letterNames(chainWord);
          if (chainNames) return { kana: chainNames, source: "letters", confident: true };
        }
      }
    }
    /*
     * 点号记法里的**罗马字单词**（`K・A・I・S・A・N` = カイサン，标记见 letters.js 的
     * romajiWord）：整串交给罗马音层，不按记号逐字母念字母名。
     */
    if (token && token.romajiWord === true && typeof WKReading !== "undefined" && WKReading.romajiToKatakana) {
      var flatWord = String(word == null ? "" : word).replace(/[^A-Za-z]/g, "").toLowerCase();
      var asRomaji = null;
      try {
        var rr = WKReading.romajiToKatakana(flatWord);
        asRomaji = rr && (typeof rr === "string" ? rr : rr.kana);
      } catch (e) {
        asRomaji = null;
      }
      if (asRomaji) return { kana: asRomaji, source: "romaji" };
    }
    /*
     * 有固定读法的记号（`p.h.` = pH → ペーハー，见 letters.js 的 notationWord）
     */
    if (token && token.notationWord === true) {
      var nwKey = String(word == null ? "" : word).toLowerCase().replace(/[^a-z]/g, "");
      var nw = NOTATION_WORD_KANA[nwKey];
      if (nw) return { kana: nw, source: "dict", confident: true };
    }
    /*
     * 英文行里全大写、2~4 个字母、不在英文常用词表里的词（`KRO` / `NE`）：
     * 它可能是缩写，也可能是**日语罗马字** —— 案例 `Don't I second bet in the KRO NE`
     * 就是 クロネ（官方翻译那行写着「我不在那"KRO NE"里再次押注」）。本地分不出来，
     * 缩写的字母名和罗马字读音都说得通，所以标成**没把握**：先按罗马音（`NE` → ネ）
     * 或字母名（`KRO` → ケーアールオー）顶着，整句交给大模型按整句定。
     * 日语行里的 `SOS` / `QTE` / `BGM` 不在此列：那些就是缩写，照旧逐字母念；
     * 两个字母的英文词（`no` / `me` …）也不在此列，它们在词典里有确定读音。
     */
    if ((!line || !RE_KANA_ANY.test(String(line))) && !(line && lineLooksRomaji(line))) {
      var capsWord = String(word == null ? "" : word);
      if (/^[A-Z]{2,4}$/.test(capsWord) && /[AEIOU]/.test(capsWord) && !own(EN_TWO_LETTER, capsWord.toLowerCase())) {
        var capsLow = capsWord.toLowerCase();
        var enTable = typeof WKEnWords !== "undefined" ? WKEnWords.words : null;
        /*
         * **词典里有的就不猜**：`MORE` / `JUMP` / `BANG` 是老老实实的西文词，
         * 只是没进英文常用词表（WKEnWords 才 3693 条）。判据和 gluedUpperCase 里
         * "别误伤全大写写的真词"同一条：词典或英文常用词表里有它，就不当缩写/罗马字猜。
         *
         * 案例 `(MORE MORE MORE MORE JUMP)`（整行没有假名，走的就是这一支）：
         * MORE 被猜成罗马音 モレ（该 モア），JUMP 连猜都猜不出来（romanji 切不动
         * 结尾的 -mp），于是**整行只有 JUMP 空着**。词典命中就让下面的词典层照常读。
         */
        var capsDict = typeof WKDict !== "undefined" ? WKDict.words : null;
        var dictKnown = !!(capsDict && capsDict[capsLow] !== undefined);
        if (!(enTable && enTable[capsLow]) && !dictKnown) {
          var guessRomaji = null;
          if (typeof WKReading !== "undefined" && WKReading.romajiToKatakana) {
            try {
              var gr = WKReading.romajiToKatakana(capsLow);
              guessRomaji = gr && (typeof gr === "string" ? gr : gr.kana);
            } catch (e) {
              guessRomaji = null;
            }
          }
          var guessKana = guessRomaji;
          if (guessKana) return { kana: guessKana, source: "romaji", confident: false };
          /*
           * 罗马音也读不出来（`KRO`）：先用表里的**本地兜底**顶着（クロ，标成没把握）；
           * 表里也没有就空着，等下次词典/词表更新。
           */
          var capsKey = capsWord.toLowerCase();
          var fallbackKana = own(UNCERTAIN_FALLBACK, capsKey) ? UNCERTAIN_FALLBACK[capsKey] : null;
          if (fallbackKana) return { kana: fallbackKana, source: "rule", confident: false };
          if (state.llm && state.llm.want) {
            try {
              state.llm.want(capsWord, line);
            } catch (e) {
              /* 记不上不影响注音 */
            }
          }
          return null;
        }
      }
    }
    var r = state.reader ? state.reader.read(word) : null;
    /*
     * 「学会的词」（core/learn.js）：模型在两个不同句子里答过同一个读音 → 沉淀成
     * 离线词条，不再问模型（省钱就在这）。
     *
     * 但它排在人工词典后面：沉淀是模型给的，人工词表优先 —— 和
     * `tools/build-dict.js` 的"人工 > 沉淀 > 大模型"同一个口径。
     * 案例 `Ave`（拉丁语歌里的乐队名）就是这么被带歪的：模型在别的行里答过
     * アヴェ，沉淀成词条之后盖掉了人工核过的 `ave アベ`（"Ave Mujica 官方读 アベ"），
     * 结果同一首歌里两行两个读音。
     */
    if ((!r || !r.kana || r.source !== "dict") && state.learned) {
      var learned = state.learned.get(word);
      if (learned) return { kana: learned, source: "learned", confident: true };
    }
    /*
     * 外语行：拼读猜出来的答案换成那种语言的拼读，词典命中的照旧优先。
     *
     * 为什么放在这里、而不是函数末尾：下面"罗马字行/两可短音节"那两支会先返回
     * （`dans` 这种三字母词就会被它们接走），所以语言判定必须在它们之前判。
     *
     * 什么时候用引擎覆盖本地层：
     *   - 本地层读不出来 —— 西里尔/希腊字母（俄语、希腊语）词典层和罗马音层都读不了，
     *     这两个语种的支持就落在这条上；
     *   - 本地层是罗马音/规则猜的 —— 英文读音对外语词没有意义；
     *   - 这个词是同形异音（plus / son / die / Wind…，见 langs.js 的 HOMOGRAPH）。
     * 借词表命中的排在最前面（那是日语通行写法，等于人工词条）。
     * 规则层的结果一律 confident:false —— 拼写近似，配了 key 交给大模型按整句定。
     */
    var lang = line ? lineLang(line) : null;
    /*
     * 日语行里夹着的俄语 / 希腊语词：按 token 自带的字母表兜一下。
     *
     * `detect()` 的第一条是"有假名就不判外语"，那是为了别让 `無限増幅回路（Ω）`
     * 整行变成希腊语（Ω 该读单位 オーム）。但那条也把 `Отчизну を歌う`、
     * `Θάλασσα の夜` 这种行一起挡了 —— 西里尔/希腊字母在词典层和罗马音层都读不了，
     * 于是那个词一个注音都没有。这两个字母表本身是自明的（词上带着 script），
     * 所以这里只补"判不出语种、但这个词明明是西里尔/希腊字母"这一档。
     * 单字母不经过这里：Ω / Я 在上面已经按字母名 / 单位读掉了。
     */
    if (!lang && token && (token.script === "cyrillic" || token.script === "greek")) {
      lang = token.script === "cyrillic" ? "ru" : "el";
    }
    if (lang && typeof WKLangs !== "undefined" && WKLangs.toKatakana) {
      var loan = WKLangs.word(lang, word);
      if (loan) return { kana: loan, source: "dict", confident: true };
      var langKey = typeof WKMatcher !== "undefined" ? WKMatcher.normalize(word) : String(word == null ? "" : word).toLowerCase();
      var needEngine = !r || !r.kana || r.source === "romaji" || r.source === "rule" || WKLangs.homograph(lang, langKey);
      if (needEngine) {
        var foreign = WKLangs.toKatakana(lang, word);
        if (foreign && foreign.kana) return { kana: foreign.kana, source: "rule", confident: foreign.confident === true };
      }
    }
    if (!r || !r.kana) return null;
    /*
     * 词典是英文词典，`PI` 会被读成 パイ、`ME` 读成 ミー、
     * `PE` 甚至读成 ピーイー（把 "P E" 当字母念）—— 在一首日语歌的罗马字行里
     * 这些全错。这一行的构成已经说明它是罗马字（见 lineLooksRomaji），
     * 所以用罗马音读音覆盖词典读音，但标成没把握：在线层（大模型）
     * 拿到整句语境后可以改回去（英文行不会被读歪），离线时就按罗马音。
     */
    if (line && r.source === "dict") {
      var rom = shortRomajiOf(word);
      if (rom && rom !== r.kana) {
        if (lineLooksRomaji(line)) {
          // 罗马字行：直接按罗马音显示（离线也对：PA PI PU PE PO -> パピプペポ）
          return { kana: rom, source: "romaji", confident: false };
        }
        /*
         * 不是罗马字行，但这个词两可：词典给的是英文读音（`Do` ドゥー、
         * `Re` リー、`MI` ミー、`PE` ピーイー…），而同一串也可能是唱名/罗马音节
         * （ド/レ/ミ/ペ）。光看拼写分不出来（`do`/`re`/`no` 真是英文词），
         * 只能靠整句语境 —— 所以这里保留词典读音先显示，但标成"没把握"，
         * 让在线层（大模型）按那句话决定；离线时就用词典读音，不会被读歪。
         */
        return { kana: r.kana, source: r.source, confident: false };
      }
    }
    // 全大写缩写紧贴假名的（ATフィールド…）：标成没把握，交给大模型按整句判
    if (r.source === "dict" && r.confident !== false && gluedUpperCase(word, line)) {
      return { kana: r.kana, source: r.source, confident: false };
    }
    return r;
  }

  /**
   * 这个词是不是"两可"的短音节：词典给的是英文读音，而这一串同时也能读成
   * 罗马音节（`do` ドゥー/ド、`me` ミー/メ、`pi` パイ/ピ、`no` ノー/ノ…）。
   *
   * 两处用它：
   *   1. 显示时标成"没把握"（confident:false），交给大模型按整句语境判；
   *   2. 不把模型答案沉淀成离线词条 —— 它的正确读音取决于那句话，
   *      钉死一个只会错（这条规矩见 core/learn.js 的说明）。
   */
  function isTwoWayShort(word, dictKana) {
    var rom = shortRomajiOf(word);
    if (!rom) return false;
    var kana = dictKana;
    if (kana === undefined) {
      var d = typeof WKDict !== "undefined" ? WKDict.words : {};
      var key = typeof WKMatcher !== "undefined" ? WKMatcher.normalize(word) : String(word || "").toLowerCase();
      kana = d[key];
    }
    return !!kana && kana !== rom;
  }

  /**
   * 在线层拿回来的答案过不过关（两层共用）。
   *
   * 第一道是纯片假名（由各层自己判），第二道是首音校验：
   * `looksLikeTransliteration` 拦的是"意译 / 拟声词"——案例 `tick` 被回成
   * カチカチ 就是这种。
   *
   * 但那套判据是按英语拼写定的（t→タ行、v→バ行…），外语行上会误伤：
   * 拉丁语的 v 读 ヴ 也读 ワ（`vacuum` → ワクーム 被判掉过，德语 w→ヴ、
   * x→クス 英语里根本没有）。所以外语行整行不做这道校验 —— 那一行的语种
   * 我们已经认出来了，模型也拿得到整句，用英语口径去卡只会把正确答案丢掉。
   * （丢掉的后果特别难查：那条 miss 是永久的、还落盘，那个词就永远停在规则层。）
   */
  function validateAnswer(word, kana, line) {
    if (typeof WKReading === "undefined") return true;
    // 汉字的读音是"从候选里挑一个"，不适用英语首音校验（那套按拉丁拼写定的）
    if (typeof WKCJK !== "undefined" && (WKCJK.hasHan(word) || WKCJK.hasHangul(word))) return true;
    if (line && lineLang(line)) return true;
    return WKReading.looksLikeTransliteration(word, kana);
  }

  function resolveReading(word, line, token) {
    if (!state.reader) return null;
    /*
     * 汉字 / 谚文的读音不走西文那几层（会把 `漢` 拼成乱七八糟的音），由 core/cjk.js 查表。
     * 但多音字要留一条"大模型按整句挑读音"的路：
     *   - 有答案就返回它 —— relabel() 会用这个结果改写已经写上的 ruby；
     *   - 没答案就返回 null —— relabel() 保持原样（离线读音），不会把中文擦掉。
     * 谚文是拼写即读音，没有多音字问题，一直返回 null。
     */
    if (typeof WKCJK !== "undefined" && WKCJK.hasHan(word)) {
      // 日语行里的汉字归振假名管（东京 トウキョウ），不能拿普通话读音去改
      if (lineLooksJapanese(line)) return null;
      return hanziFromLLM(word, line);
    }
    if (typeof WKCJK !== "undefined" && WKCJK.hasHangul(word)) return null;
    // 全角字母折半角（`ＮＯ` -> `NO`）：查表 / 模型键 / 层序都得用同一个形式
    word = foldFullwidthLetters(word);
    if (line != null) line = foldFullwidthLetters(line);
    var r = withLongVowel(word, localReading(word, line, token));
    if (!r || !r.kana) return null;

    var mine = effectiveRank(r); // 没把握的答案按最低层算，在线层可以覆盖它
    for (var i = 0; i < config.layerOrder.length; i++) {
      var id = config.layerOrder[i];
      if (!ASYNC_LAYERS[id]) continue;
      // 排在当前答案后面的在线层不参与：不发请求、也不覆盖
      if (i >= mine) break;
      /*
       * 大模型这一层现在用不了（没配 key / 没开）也要记一笔：
       * 注音层只在注音那一刻走这里一次，不记的话等 key 补上/这一层重新打开时
       * 就没人再问那个词了 —— 页面上看到的正是「这个单词一直是黄的」
       * （`sieh` 就是这么一直黄着的）。记下来之后，这一层一可用就会补问。
       */
      if (id === "llm" && !layerAvailable(id)) {
        /*
         * 先看 state.llm 在不在：llmAvailable() 的第一句就是 `if (!state.llm) return false`，
         * 所以"这一层不可用"完全可能是"模块压根没注入"（manifest 顺序被改 / 加载失败）。
         * 那时这里直接解引用就是 TypeError，被两处 lookup 的 try/catch 吞成
         * "这个词完全没有读音"，排障时完全看不出是模块没加载。
         */
        if (state.llm && state.llm.want) {
          try {
            state.llm.want(word, line);
          } catch (e) {
            /* 记不上不影响注音 */
          }
        }
        continue;
      }
      if (!layerAvailable(id)) continue;

      if (id === "llm") {
        if (line !== undefined && line !== null) {
          var llm = state.llm.lookup(word, line);
          if (llm) return { kana: llm, source: "llm" };
        }
        // 这个词还没问到结果：先用在别的句子里拿到的读音，其次用当前这层的读音顶上
        var seen = state.llm.peek(word);
        if (seen) return { kana: seen, source: "llm" };
        return { kana: r.kana, source: r.source };
      }

      // 免费接口（Google）
      var fixed = state.corrector.lookup(word);
      if (fixed) return { kana: fixed, source: "google" };
      return { kana: r.kana, source: r.source };
    }

    // 没有更高优先的在线层可用 —— 当前这层的答案就是最终答案
    return { kana: r.kana, source: r.source };
  }

  /** 只要读音字符串的调用方（控制台 WK.display / 老代码）走这个 */
  function readForDisplay(word, line, token) {
    var got = resolveReading(word, line, token);
    return got ? got.kana : null;
  }

  /**
   * 这个词的读音现在是不是"暂定"的（有比它更优先的在线层还在问）。
   * 注音层靠它在 ruby 上加 `wk-pending` 类 —— 样式淡一点，提示"还不一定"。
   */
  function isProvisional(word, line, token) {
    if (!word || !state.reader) return false;
    /*
     * 汉字里的多音字：离线读音先顶着，同时这句已经进了大模型的队列 ——
     * 答案没回来之前算"暂定"，回来了 relabel() 会改写并摘掉 wk-pending。
     */
    if (typeof WKCJK !== "undefined" && WKCJK.hasHan(word)) {
      if (lineLooksJapanese(line)) return false;
      if (!polyOptions(word) || !llmAvailable() || !state.llm) return false;
      try {
        return !!(state.llm.isWaiting && state.llm.isWaiting(word, line));
      } catch (e) {
        return false;
      }
    }
    word = foldFullwidthLetters(word);
    if (line != null) line = foldFullwidthLetters(line);
    var r = localReading(word, line, token);
    if (!r) return false;
    var mine = effectiveRank(r);
    for (var i = 0; i < config.layerOrder.length; i++) {
      var id = config.layerOrder[i];
      if (!ASYNC_LAYERS[id]) continue;
      if (i >= mine) break; // 这一层不参与，后面的更不参与
      if (!layerAvailable(id)) continue;
      if (id === "llm") {
        if (state.llm.isWaiting && state.llm.isWaiting(word, line)) return true;
      } else if (state.corrector.isWaiting && state.corrector.isWaiting(word)) {
        return true;
      }
      // 这一层已经答过了（或确定给不出）—— 显示的就是最终答案，不是暂定
      return false;
    }
    return false;
  }

  // ------------------------------------------------------------ 就地改读音

  /*
   * 双击歌词里的一个注音，就地弹一个小输入框改读音。
   *
   * 为什么是双击而不是单击：歌词区域单击是"跳到这一句"，抢掉会很难用。
   * 为什么按"整行原文"存：同一个词在不同句子里读音不同，不能做全局词表 ——
   * 改的只是这一句里的这个词（config.furiganaLineFixes[整行] = {词: 假名}）。
   */
  var editingEl = null;

  function closeEditor() {
    if (editingEl && editingEl.parentNode) editingEl.parentNode.removeChild(editingEl);
    editingEl = null;
  }

  function lineTextOf(el) {
    /*
     * 必须和注音层用**同一个口径**：只取原文那层（RNP 的区域里还包着 -romaji / -translated，
     * 整块 textContent 会把它们也算进来）。以前这里是 textOf(区域) 的全文，
     * 于是就地改的读音存进了一个和注音时对不上的键 —— 改完 / 留空都不生效
     * （真机现象：输入 - 之后读音又回来了）。
     */
    try {
      if (el && el.getAttribute && el.getAttribute("data-wk-region") === "1") return regionText(el);
      if (state.annotator && state.annotator.textOf) return state.annotator.textOf(el) || "";
    } catch (e) {
      /* 退回到 textContent */
    }
    return el && el.textContent ? el.textContent : "";
  }

  /** 这个元素所在的"整行"（注音区域；找不到就用它自己） */
  function lineElementOf(el) {
    var p = el;
    while (p && p !== document.body) {
      if (p.getAttribute && p.getAttribute("data-wk-region") === "1") return p;
      p = p.parentNode;
    }
    return el;
  }

  /*
   * 这一次保存是从哪儿来的（chips / enter / merge / reset / free）。
   * 排障用：真机上出现过"改一处，别的读音被存成留空"，光看 at/word/kana 分不出
   * 是点了候选按钮、按了回车，还是合并按钮，所以把来源一起记进诊断。
   */
  var fixSrc = "enter";

  function saveInlineFix(lineText, at, word, kana) {
    if (!lineText || !word) return;
    /*
     * 起点对不上就就近找一次。
     *
     * 逐字层每换一行 / 每重绘一次，行内起点都可能和用户点的那一刻差一点
     * （RNP 重排、空格口径、我们自己的分组变化）。差一点时以前照样存下去，
     * 结果是一条**永远匹配不到**的修正 —— 屏幕上就是"这个词改不动"
     * （用户报的「有些词逐字模式下还是改不动读音」）。
     * 这里按底字就近对齐：存下去的键一定能命中，改了就一定生效。
     */
    if (String(lineText).substr(at, word.length) !== word) {
      var best = -1;
      var p = String(lineText).indexOf(word);
      while (p >= 0) {
        if (best < 0 || Math.abs(p - at) < Math.abs(best - at)) best = p;
        p = String(lineText).indexOf(word, p + 1);
      }
      if (best >= 0) at = best;
      else return; // 这一行里根本找不到这个底字：宁可不存，也不留一条脏数据
    }
    /*
     * 记一笔"就地改读音"的细节（排障导出用）。真机上「改不动读音」有两种可能：
     * 保存的键（行文本）和注音那一轮用的不一致，或者起点算歪了 ——
     * 把这几项一起带走，一眼能看出来是哪一种。
     */
    try {
      noteEditDiag({ line: lineText, word: word, kana: kana == null ? "" : kana, at: at, src: fixSrc });
    } catch (eEd) {
      /* 排障记录失败不影响保存 */
    }
    var map = config.furiganaLineSpans;
    if (!map || typeof map !== "object") map = config.furiganaLineSpans = {};
    var list = map[lineText];
    if (!list || !list.length) list = [];
    /*
     * 按**位置**存：同一个字在一行里出现两次时，用户只想改其中一处
     * （`魂辛辛` 的 辛辛 是 からがら）。以前是按"词"存的，改一处等于整行同字全改。
     */
    var next = [];
    for (var i = 0; i < list.length; i++) {
      var old = list[i];
      if (!old) continue;
      var oldAt = typeof old[0] === "number" ? old[0] : parseInt(old[0], 10);
      var oldLen = String(old[1] == null ? "" : old[1]).length;
      /*
       * 和这一段有重叠的旧条目一律删掉：合并（嘲笑）之后，之前拆开的两条（嘲/笑）
       * 还留在表里的话，注音会按先命中的那条来 —— 屏幕上就是拆不干净 / 合不干净。
       */
      if (oldAt < at + word.length && at < oldAt + oldLen) continue;
      next.push(old);
    }
    /*
     * 三种写法：
     *   有内容   -> 这一处按它读；
     *   空字符串 -> 留空（这一处不注音）；
     *   null     -> 删掉这一条（回到底层读音）。
     */
    if (kana !== null) next.push([at, word, kana || ""]);
    if (next.length) map[lineText] = next;
    else delete map[lineText];
    saveConfig();
    if (typeof WKFurigana !== "undefined" && WKFurigana.clearCache) WKFurigana.clearCache();
    rescan();
  }

  /**
   * 一次写多条按位置的修改（「手动切词」把一个词拆成几段时用）。
   * 覆盖掉 [from, to) 里原有的条目，只重扫一次。
   */
  function saveInlineSpans(lineText, spans, from, to) {
    if (!lineText || !spans || !spans.length) return;
    var map = config.furiganaLineSpans;
    if (!map || typeof map !== "object") map = config.furiganaLineSpans = {};
    var cur = map[lineText];
    if (!cur || !cur.length) cur = [];
    var keep = [];
    for (var i = 0; i < cur.length; i++) {
      var sp = cur[i];
      if (!sp) continue;
      var at0 = typeof sp[0] === "number" ? sp[0] : parseInt(sp[0], 10);
      var len0 = String(sp[1] == null ? "" : sp[1]).length;
      // 和这次拆开的那一段有重叠的旧条目先删掉
      if (at0 < to && from < at0 + len0) continue;
      keep.push(sp);
    }
    for (var j = 0; j < spans.length; j++) keep.push([spans[j].at, spans[j].word, spans[j].kana]);
    keep.sort(function (a, b) {
      return a[0] - b[0];
    });
    if (keep.length) map[lineText] = keep;
    else delete map[lineText];
    saveConfig();
    if (typeof WKFurigana !== "undefined" && WKFurigana.clearCache) WKFurigana.clearCache();
    rescan();
  }

  /**
   * 行内某个文本位置在"整行原文"里的下标（就地编辑按位置存，全靠它定位）。
   *
   * 走一遍行内文本节点：`<rt>` / `<rp>` 是注音不是原文，跳过；音译 / 翻译层、
   * 逐字层替身、逐字格尾随的排版空格都不算 —— 口径必须和 regionText / karaokeTextOf
   * 一致，否则存下去的修正对不上注音时用的那把键。
   *
   * @param {Node} node       文本节点
   * @param {number} inNode   这个节点内的第几个字（默认 0）
   * @param {Element} lineEl  行（注音区域）
   * @returns {number} 行内下标；这个节点根本不在行里时返回 -1
   */
  function offsetInLine(node, inNode, lineEl) {
    if (!node || !lineEl) return -1;
    var total = 0;
    var from = inNode == null ? 0 : inNode;
    var walker = document.createTreeWalker(lineEl, 4, null, false); // 4 = SHOW_TEXT
    var cur;
    while ((cur = walker.nextNode())) {
      var p = cur.parentNode;
      if (p && p.nodeType === 1) {
        if (p.tagName === "RT" || p.tagName === "RP") continue;
        var cn = typeof p.className === "string" ? p.className : "";
        /*
         * 只跳过注音（wk-rt）。**wk-hide 要算进位置**：那是作词者写的括号读音
         * `謎(なぞ)る`，它本来就属于行文本（见 originalText / markNodeOffsets）。
         */
        if (/(^|\s)wk-rt(\s|$)/.test(cn)) continue;
      }
      var piece = karaokeTextOf(cur);
      if (cur === node) {
        var off = from;
        if (!(off > 0)) off = 0;
        if (off > piece.length) off = piece.length;
        return total + off;
      }
      // 区域自己的缩进 / 换行不算位置（和 regionText 同一套规矩）
      if (cur.parentNode === lineEl && !String(cur.nodeValue || "").replace(/\s+/g, "")) continue;
      /*
       * 只数"原文"那层的字：音译 / 翻译层（fontSkipped）和注音（rt）都不算，
       * 否则 RNP 里算出来的起点会多出几十个字符，存的修正对不上任何一行。
       */
      var skippedLayer = false;
      for (var q = p; q && q !== lineEl; q = q.parentNode) {
        if (!q || q.nodeType !== 1) continue;
        var qc = typeof q.className === "string" ? q.className : "";
        // 到了我们自己的 ruby 就停：里面是底字，要算进位置里
        if (/(^|\s)(wk-ruby|kt-ruby|fg-ruby)(\s|$)/.test(qc)) break;
        if (q !== lineEl && (fontSkipped(q) || RE_FILLER_TWIN.test(qc))) {
          skippedLayer = true;
          break;
        }
      }
      if (skippedLayer) continue;
      total += piece.length;
    }
    return -1;
  }

  /**
   * 一个注音在**整行**里的起点（就地编辑按位置存，靠它定位）。
   *
   * 底字是 ruby 的第一个子节点（文本节点），起点就是它前面那些字加起来。
   */
  function rubyOffset(rubyEl, lineEl) {
    if (!rubyEl || !lineEl) return -1;
    var base = rubyEl.firstChild;
    if (!base || base.nodeType !== 3) return -1;
    return offsetInLine(base, 0, lineEl);
  }

  /** 一个 ruby 的底字 + 读音 */
  function rubyParts(rubyEl) {
    var word = "";
    try {
      word = rubyEl.childNodes[0] ? rubyEl.childNodes[0].nodeValue || "" : "";
    } catch (e) {
      word = "";
    }
    if (!word) word = rubyEl.textContent || "";
    var rt = rubyEl.querySelector(".wk-rt");
    return { word: word, kana: rt ? rt.textContent || "" : "" };
  }

  /** 和这个 ruby 紧挨着的下一个注音（中间只允许空白的文本 / 空的 span） */
  function adjacentRuby(rubyEl, dir) {
    var n = rubyEl ? (dir < 0 ? rubyEl.previousSibling : rubyEl.nextSibling) : null;
    for (var guard = 0; n && guard < 6; guard++) {
      if (n.nodeType === 1) {
        var cn = typeof n.className === "string" ? n.className : "";
        // 留空的壳（wk-blank）也算一个"注音位"，可以和相邻的合并
        if (/(^|\s)(wk-ruby|wk-blank)(\s|$)/.test(cn)) return n;
        if (n.textContent && String(n.textContent).replace(/\s+/g, "")) return null;
      } else if (n.nodeType === 3) {
        if (String(n.nodeValue || "").replace(/\s+/g, "")) return null;
      } else {
        return null;
      }
      n = dir < 0 ? n.previousSibling : n.nextSibling;
    }
    return null;
  }

  /*
   * 日语里一个写法有多个读法的常用词：双击注音时给一排候选，点一下直接切过去
   * （不用整串重打）。键是注音的**底字**：
   *   - 明日 / 今日 / 何 是整词，候选就是整词的读音；
   *   - 行 / 抱 / 解 / 弄 是动词词干，送假名在底字外面，存的是词干读音
   *     （行く → 行=い / ゆ、弄る → 弄=いじく / いじ），候选按钮上显示整个词的读音。
   * 手写表里没有的词交给 core/furigana.js 的 variants() 现查 IPADIC（所有读法）。
   */
  var JP_READING_VARIANTS = {
    "明日": ["あした", "あす", "みょうにち"],
    "今日": ["きょう", "こんにち"],
    "昨日": ["きのう", "さくじつ"],
    "一昨日": ["おととい", "おとつい"],
    "一日": ["いちにち", "ついたち"],
    "二日": ["ふつか"],
    "三日": ["みっか"],
    "四日": ["よっか"],
    "五日": ["いつか"],
    "六日": ["むいか"],
    "七日": ["なのか"],
    "八日": ["ようか"],
    "九日": ["ここのか"],
    "十日": ["とおか"],
    "二十日": ["はつか"],
    "一人": ["ひとり"],
    // 歌词里 `永遠` 常按 とわ 唱（`永遠(とわ)`），词典只给 えいえん，没处点
    "永遠": ["えいえん", "とわ"],
    // 歌词里 `時代` 常按 とき 唱（`美しい時代よ`）；`彷徨` 常按 さまよ（彷徨う）
    "時代": ["じだい", "とき"],
    "彷徨": ["さまよ", "ほうこう"],
    // `征け` ゆけ / `弄る` まさぐる：底字只注词干（ゆ / まさぐ），按钮上显示整词读法
    "征": [{ kana: "ゆ", label: "ゆく" }, { kana: "せい" }],
    "弄": [{ kana: "まさぐ", label: "まさぐる" }, { kana: "ろう" }],
    "二人": ["ふたり"],
    "一番": ["いちばん"],
    "一緒": ["いっしょ"],
    "今朝": ["けさ", "こんちょう"],
    "大人": ["おとな", "たいじん"],
    "何": ["なに", "なん"],
    // 何時 / 何処：歌词里除了 いつ / どこ，也常有 なんじ / いずこ 的读法
    "何時": ["いつ", "なんじ"],
    "何処": ["どこ", "いずこ"],
    "良": [{ kana: "よ" }, { kana: "い", after: /^い/ }],
    "皆": [{ kana: "みな" }, { kana: "みんな", notAfter: /^(さん|様|さま)/ }],
    "歌": ["うた", "か"],
    "詩": ["し", "うた"],
    "花": ["はな", "か"],
    "鳥": ["とり", "ちょう"],
    "星": ["ほし", "せい"],
    "声": ["こえ", "せい"],
    "恋": ["こい", "れん"],
    "夢": ["ゆめ", "む"],
    "涙": ["なみだ", "るい"],
    "虹": ["にじ", "こう"],
    "命": ["いのち", "めい"],
    "窓": ["まど", "そう"],
    "扉": ["とびら", "ひ"],
    "耳": ["みみ", "じ"],
    "髪": ["かみ", "はつ"],
    "光": ["ひかり", "ひか", "こう"],
    "影": ["かげ", "えい"],
    "灯": ["あかり", "ひ", "とう", "とぼし", "あかし", "ともし", "とも"],
    "背負": ["せお", "しょ", "せおい", "しょい"],
    "道標": ["みちしるべ", "どうひょう"],
    "微笑": [{ kana: "びしょう" }, { kana: "ほほえみ", notAfter: /^[むまめんっ]/ }],
    // 常用漢字表里没有、但歌词里很常见的字：手写补上另一种读法
    "綴": ["つづ", "てつ"],
    "逢": ["あ", "ほう"],
    "惹": ["ひ", "じゃく"],
    // 共鳴：歌词里常写「共鳴らせたなら」= ともならせたなら（共 = とも、鳴 = な）
    "共鳴": ["ともな", "きょうめい"],
    "寂": [{ kana: "さび", label: "さびしい" }, { kana: "さみ", label: "さみしい" }],
    // 数字：阿拉伯数字（WKNumbers 注的音）和汉字数字都给另一套读法
    // 阿拉伯数字另外给英文片假名读法（ワン / ツー…），逐个数字分开读在 numberVariants 里生成
    "0": ["ぜろ", "れい", "まる", "ゼロ"],
    "1": ["いち", "ひと", "ワン"],
    "2": ["に", "ふた", "ツー"],
    "3": ["さん", "み", "スリー"],
    "4": ["よん", "し", "フォー"],
    "5": ["ご", "いつ", "ファイブ"],
    "6": ["ろく", "む", "シックス"],
    "7": ["なな", "しち", "セブン"],
    "8": ["はち", "や", "エイト"],
    "9": ["きゅう", "く", "ナイン"],
    "10": ["じゅう", "とお", "テン"],
    "100": ["ひゃく", "もも"],
    "1000": ["せん", "ち"],
    "一": ["いち", "ひと"],
    "二": ["に", "ふた"],
    "三": ["さん", "み"],
    "四": ["し", "よん"],
    "五": ["ご", "いつ"],
    "六": ["ろく", "む"],
    "七": ["しち", "なな"],
    "八": ["はち", "や"],
    "九": ["きゅう", "く"],
    "十": ["じゅう", "とお"],
    "百": ["ひゃく", "もも"],
    "千": ["せん", "ち"],
    "万": ["まん", "よろず"],
    "零": ["れい", "ぜろ"],
    "泥水": ["どろみず", "でいすい"],
    "泡沫": ["ほうまつ", "うたかた"],
    "行": [{ kana: "い", label: "いく" }, { kana: "ゆ", label: "ゆく" }],
    "抱": [
      { kana: "だ", label: "だく" },
      { kana: "いだ", label: "いだく" },
      { kana: "かか", label: "かかえる" },
      { kana: "だっ", label: "だっこ" }
    ],
    "解": [{ kana: "と", label: "とく" }, { kana: "ほど", label: "ほどく" }]
  };

  /** 片假名 → 平假名（候选和当前读音都比较平假名，面板切到片假名时也算同一个） */
  function hiraOnly(t) {
    return String(t == null ? "" : t).replace(/[\u30A1-\u30F6]/g, function (c) {
      return String.fromCharCode(c.charCodeAt(0) - 0x60);
    });
  }

  /**
   * 补充读音：常用漢字表里没列、但歌词里真会唱的读法。
   *
   * `中` 只有 ちゅう，没有 じゅう（一日中 / 世界中 的 じゅう）——
   * 连浊规则也变不出来（ちゅう → ぢゅう 是错的），只能手写。
   */
  var EXTRA_KANJI_READINGS = { 中: ["じゅう"] };

  /** 连浊 / 半浊（模块级）：首字变音，编辑器两处都要用 */
  var VOICE_OF = {
    か: "が", き: "ぎ", く: "ぐ", け: "げ", こ: "ご",
    さ: "ざ", し: "じ", す: "ず", せ: "ぜ", そ: "ぞ",
    た: "だ", ち: "ぢ", つ: "づ", て: "で", と: "ど",
    は: "ば", ひ: "び", ふ: "ぶ", へ: "べ", ほ: "ぼ",
  };
  var SEMI_OF = { は: "ぱ", ひ: "ぴ", ふ: "ぷ", へ: "ぺ", ほ: "ぽ" };

  /** 促音便（模块级）：いち → いっ、はつ → はっ、がく → がっ。编辑器两处都要用 */
  function sokuonOf(kana) {
    var s = String(kana == null ? "" : kana);
    if (!s) return "";
    if (s === "いち" || s === "はち") return s.slice(0, -1) + "っ";
    if (s === "じゅう") return "じゅっ";
    var last = s.charAt(s.length - 1);
    if (last === "つ" || last === "く" || last === "き") return s.slice(0, -1) + "っ";
    return "";
  }

  /** 0-9 的日语读法（逐位读用）与英文读法（片假名） */
  var NUMBER_JP = ["ぜろ", "いち", "に", "さん", "よん", "ご", "ろく", "なな", "はち", "きゅう"];
  var NUMBER_EN = ["ゼロ", "ワン", "ツー", "スリー", "フォー", "ファイブ", "シックス", "セブン", "エイト", "ナイン"];

  /**
   * 数字的候选读音：整串读法 + 英文数词 + 逐个数字分开读（日语 / 英文片假名）。
   *
   *   `105` -> ひゃくご / ワンハンドレッドファイブ / いちぜろご / ワンゼロファイブ
   *   `12`  -> じゅうに / トゥエルブ / いちに / ワンツー
   *
   * 歌词里同一串数字经常两种唱法都有（`24` にじゅうよん / ツーフォー），
   * 逐个读还得能选英文，所以都列出来。
   *
   * 整串的片假名（ヒャクゴ）不单独列：面板切到片假名时 kanaByConfig 会自动转，
   * 单独一条只是噪音（用户要求删掉）。
   */
  function numberVariants(word) {
    var s = String(word == null ? "" : word).replace(/[\uFF10-\uFF19]/g, function (c) {
      return String.fromCharCode(c.charCodeAt(0) - 0xFEE0);
    });
    var out = [];
    if (!/^[0-9]+$/.test(s)) return out;
    var whole = null;
    try {
      if (typeof WKNumbers !== "undefined" && WKNumbers.reading) whole = WKNumbers.reading(s);
    } catch (eWhole) {
      whole = null;
    }
    if (whole) {
      var w = hiraOnly(whole);
      out.push({ kana: w, label: w });
      /*
       * 这里以前还给多位数补一条**整串片假名**（イチマンニセンサンビャクヨンジュウゴ）。
       * 删掉（用户要求）：面板切到片假名时 kanaByConfig 会自动转，叠着两条只是噪音，
       * 夹在 いちまん… / トゥエルブ… / いちにさん… 中间谁也不点它。
       */
    }
    /*
     * 英语数词：`10` テン、`105` ワンハンドレッドファイブ。
     *
     * 用户点名要的：数字按英文念时，既不是日语整串（ジュウ / ヒャクゴ），
     * 也不是逐位念（ワンゼロ）—— 得单独一条。
     */
    try {
      if (typeof WKNumbers !== "undefined" && WKNumbers.englishKana) {
        var enWord = WKNumbers.englishKana(s);
        if (enWord) out.push({ kana: enWord, label: enWord });
      }
    } catch (eEn) {
      /* 没有数字模块就只留日语那几条 */
    }
    if (s.length >= 2) {
      var jp = "";
      var en = "";
      for (var i = 0; i < s.length; i++) {
        var d = s.charCodeAt(i) - 48;
        jp += NUMBER_JP[d];
        en += NUMBER_EN[d];
      }
      out.push({ kana: jp, label: jp });
      out.push({ kana: en, label: en });
    }
    return out;
  }

  /** 候选按面板上的写法显示 / 存盘（平假名 / 片假名） */
  function kanaByConfig(t) {
    var s = String(t == null ? "" : t);
    if (config.furiganaKana !== "katakana") return s;
    return s.replace(/[\u3041-\u3096]/g, function (c) {
      return String.fromCharCode(c.charCodeAt(0) + 0x60);
    });
  }

  /**
   * 候选按钮上显示什么：`{kana:"か", label:"かなでる"}` → `か(なでる)`。
   *
   * 括号里是送假名。注音的底字只占读音的前半截（`奏` かな），后面那截属于词形
   * （奏でる / 奏でた），摊开写成整词，才看得出点下去会读成什么。
   * 读音整个落在底字上（`そう`、`みょうにち`）就照原样显示。
   */
  function chipText(kana, label) {
    var k = String(kana == null ? "" : kana);
    var l = String(label == null ? k : label);
    if (!k || l.length <= k.length || l.indexOf(k) !== 0) return kanaByConfig(l);
    var tail = l.slice(k.length);
    if (!/^[\u3041-\u3096\u30FC]+$/.test(tail)) return kanaByConfig(l);
    return kanaByConfig(k) + "(" + kanaByConfig(tail) + ")";
  }

  /*
   * 数字 + 人 / 日 的**熟字训**：读法和每个字都对不上（1人 ひとり、3日 みっか、20日 はつか）。
   *
   * 这些词不进逐字表：摊开只会给出「いち + にん」「さん + にち」这种不存在的组合 ——
   * 候选直接给整词的固定读法（和 JP_READING_VARIANTS 里汉数字那几条同一个口径）。
   * 全角数字查表前会折成半角，所以表里只写一份。
   *
   * 3人 / 105人 / 3月 这类**规则**组合不在这里：它们照旧摊开让用户自己拼
   * （さん + にん、ひゃくご + にん、さん + がつ）。
   */
  var JUKUJIKUN_NUMBERS = (function () {
    var table = {};
    var KANJI = ["", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];
    function add(form, list) {
      table[foldDigits(form)] = list;
    }
    add("1人", ["ひとり", "いちにん"]);
    add("一人", ["ひとり", "いちにん"]);
    add("2人", ["ふたり", "ににん"]);
    add("二人", ["ふたり", "ににん"]);
    var DAYS = ["", "ついたち", "ふつか", "みっか", "よっか", "いつか", "むいか", "なのか", "ようか", "ここのか", "とおか"];
    for (var d = 1; d <= 10; d++) {
      // 一日 两读都成立（いちにち / ついたち），别的日只有熟字训那一个
      var list = d === 1 ? ["いちにち", DAYS[d]] : [DAYS[d]];
      add(String(d) + "日", list);
      add(KANJI[d] + "日", list);
    }
    add("14日", ["じゅうよっか"]);
    add("十四日", ["じゅうよっか"]);
    add("20日", ["はつか"]);
    add("二十日", ["はつか"]);
    add("24日", ["にじゅうよっか"]);
    add("二十四日", ["にじゅうよっか"]);
    return table;
  })();

  /** 这个词是不是"数字 + 人/日"的熟字训（是就返回它的固定读法，否则 null） */
  function jukuJikunNumbers(word) {
    var w = foldDigits(word);
    if (!w) return null;
    return Object.prototype.hasOwnProperty.call(JUKUJIKUN_NUMBERS, w) ? JUKUJIKUN_NUMBERS[w] : null;
  }

  /**
   * 这个底字的候选读音：手写表优先（完整的常用读法），表里没有就现查 IPADIC
   * （`灯` アカリ / ヒ / トウ / トモシ…、`弄る` いじくる / いじる），按底字切成
   * `{kana, label}` —— kana 是注音存的词干读音，label 是按钮上显示的整个词读音。
   */
  function editorVariants(word, lineText, at) {
    /*
     * 叠字符（々 / ゝ / ヽ）：它自己没有读音表，读的就是前一个汉字。
     * 双击它时把前一个字的候选整套借过来（`星々` 的 々 也就有 ほし / せい 了）。
     */
    if (/^[々ゝゞヽヾ]+$/.test(String(word == null ? "" : word)) && at > 0) {
      var prevCh = String(lineText == null ? "" : lineText).charAt(at - 1);
      if (prevCh && prevCh !== word) return editorVariants(prevCh, lineText, at - 1);
    }
    // 全角数字也按半角查表（`４` 和 `4` 是同一组候选）
    var norm = String(word == null ? "" : word).replace(/[\uFF10-\uFF19]/g, function (c) {
      return String.fromCharCode(c.charCodeAt(0) - 0xFEE0);
    });
    var list = jukuJikunNumbers(word) || JP_READING_VARIANTS[word] || JP_READING_VARIANTS[norm];
    var out = [];
    var i;
    /*
     * 候选也跟着后面的语法过滤：
     *   良 只有在 良い 里才给「い」（良かった / 良く 读 い 是错的）；
     *   皆さん / 皆様 只给「みな」（みんなさん 不成立），皆で 这类才给「みんな」。
     */
    var after = at >= 0 ? String(lineText == null ? "" : lineText).substr(at + word.length) : "";
    function keep(v) {
      if (v.after && !v.after.test(after)) return false;
      if (v.notAfter && v.notAfter.test(after)) return false;
      return true;
    }
    /** 同一个读音只留一个（切到片假名时 ぜろ / ゼロ 会变成同一个按钮） */
    function dedupe(items) {
      var seen = {};
      var res = [];
      for (var q = 0; q < items.length; q++) {
        /*
         * 键是「读音 + 显示文字」：`か(く)` 和 `かく` 的显示文字不一样，两条都要留
         * （前者把送假名放括号、只注汉字那一截；后者是整词的连用形 / 活用形）。
         * 真正重复的（ぜろ / ゼロ 切到片假名后一模一样）还是只留一个。
         */
        var kana = kanaByConfig(items[q].kana || "");
        var label = kanaByConfig(items[q].label || items[q].kana || "");
        var key = kana + "\u0004" + label;
        if (Object.prototype.hasOwnProperty.call(seen, key)) continue;
        seen[key] = 1;
        res.push(items[q]);
      }
      return res;
    }
    /**
     * 单个汉字：把常用漢字表里这个字的**所有音读 / 训读**也列进候选。
     *
     * 注音层拿到的是"分词之后这个词"的读音（`間違` まちが），词里的 間 只露得出 ま；
     * 用户想换成 あいだ / かん 时以前没有按钮。这里补上，标成「（音）」「（训）」。
     *
     * 再加上**音便**（连浊 / 半浊 / 促音便）：同一个字在词里常常变音 ——
     *   手 て → で（拍手 はくしゅ）、花 はな → ばな / ぱな、人 ひと → びと、日 ひ → び；
     *   一 いち → いっ（一回 いっかい）、発 はつ → はっ、学 がく → がっ、十 じゅう → じゅっ。
     * 这些在歌词里都真的会出现，但常用漢字表里没有单列，所以按规则生成。
     */
    var VOICE_MAP = {
      か: "が", き: "ぎ", く: "ぐ", け: "げ", こ: "ご",
      さ: "ざ", し: "じ", す: "ず", せ: "ぜ", そ: "ぞ",
      た: "だ", ち: "ぢ", つ: "づ", て: "で", と: "ど",
      は: "ば", ひ: "び", ふ: "ぶ", へ: "べ", ほ: "ぼ",
    };
    var SEMI_MAP = { は: "ぱ", ひ: "ぴ", ふ: "ぷ", へ: "ぺ", ほ: "ぽ" };
    /** 促音便：以 つ / く / き 收尾的读音，在词里常变成 っ（発 はつ → はっ、学 がく → がっ） */
    function sokuonForm(kana) {
      var s = String(kana || "");
      if (!s) return "";
      // いち / はち 是特例（一回 いっかい、八回 はっかい）；别的 ち 不收（七 しち 不会变成 しっ）
      if (s === "いち" || s === "はち") return s.slice(0, -1) + "っ";
      if (s === "じゅう") return "じゅっ";
      var last = s.charAt(s.length - 1);
      if (last === "つ" || last === "く" || last === "き") return s.slice(0, -1) + "っ";
      return "";
    }
    function withKanjiReadings(single, items) {
      if (typeof WKKanjiReadings === "undefined" || !WKKanjiReadings.table) return items;
      if (!/^[\u4E00-\u9FFF]$/.test(single)) return items;
      function have(kana) {
        var h = hiraOnly(kana);
        for (var q = 0; q < items.length; q++) if (hiraOnly(items[q].kana) === h) return true;
        return false;
      }
      function add(kana, suffix) {
        if (!kana || have(kana)) return;
        // 只有 っ 的读音不成立（津 つ → っ 这种），丢掉
        if (!/[^っ]/.test(kana)) return;
        items.push({ kana: kana, label: kana });
      }
      // 连浊 / 半浊：首字变音（手 て → で、花 はな → ばな / ぱな、発 はつ → ばつ）
      function addVoice(k) {
        var str = String(k || "");
        if (!str) return;
        var head = str.charAt(0);
        if (VOICE_MAP[head]) add(VOICE_MAP[head] + str.slice(1), "（浊）");
        if (SEMI_MAP[head]) add(SEMI_MAP[head] + str.slice(1), "（半浊）");
      }
      var on = (WKKanjiReadings.onOf(single) || []).concat(
        Object.prototype.hasOwnProperty.call(EXTRA_KANJI_READINGS, single) ? EXTRA_KANJI_READINGS[single] : []
      );
      var kun = WKKanjiReadings.kunOf(single);
      var i;
      for (i = 0; i < on.length; i++) add(on[i], "（音）");
      for (i = 0; i < kun.length; i++) add(kun[i], "（训）");
      // 促音便：一 いち → いっ、発 はつ → はっ（词里就是这个音）
      for (i = 0; i < on.length; i++) add(sokuonForm(on[i]), "（促）");
      for (i = 0; i < kun.length; i++) add(sokuonForm(kun[i]), "（促）");
      // 连浊 / 半浊：音读训读都试（除了训读 て→で，音读 はつ→ばつ / ぱつ 也真的存在）
      for (i = 0; i < on.length; i++) addVoice(on[i]);
      for (i = 0; i < kun.length; i++) addVoice(kun[i]);
      return items;
    }

    /**
     * 音便：促音便对**所有**候选读音都生成；连浊 / 半浊只对第一个读音，
     * 而且只认 は 行（花 はな → ばな / ぱな、人 ひと → びと）——
     * 别的行大量生成只会冒出「かか → がか」这种不存在的音。
     */
    function withOnbin(single, items) {
      if (!/^[\u4E00-\u9FFF]$/.test(single)) return items;
      function have(kana) {
        var h = hiraOnly(kana);
        for (var q = 0; q < items.length; q++) if (hiraOnly(items[q].kana) === h) return true;
        return false;
      }
      function add(kana, suffix) {
        if (!kana || have(kana)) return;
        if (!/[^っ]/.test(kana)) return;
        items.push({ kana: kana, label: kana });
      }
      var base = items.slice();
      var i;
      for (i = 0; i < base.length; i++) add(sokuonForm(base[i].kana), "（促）");
      for (i = 0; i < base.length; i++) {
        var k = String(base[i].kana || "");
        var h0 = k.charAt(0);
        if (VOICE_MAP[h0]) add(VOICE_MAP[h0] + k.slice(1), "（浊）");
        if (SEMI_MAP[h0]) add(SEMI_MAP[h0] + k.slice(1), "（半浊）");
      }
      return items;
    }
    /*
     * 以前这里还有「按每个字的音读 / 训读拼出一批整词候选」那套（`一時` 在 いちじ /
     * ひととき / いっとき 之外再堆十几条组合）。已经删掉：整词层面只列**真的存在**的读法，
     * 想自己拼就用逐字表 —— 两套入口叠在一起，按钮一屏都是噪音。
     */

    function expandVariants(word, items) {
      var base = dedupe(withOnbin(word, withKanjiReadings(word, items)));
      /*
       * 单字再补"词典里当词头"的读法：掻 → か(く) / か(き)、切 → き(る) / き(り)、
       * 奏 → かな(でる)。常用漢字表只列"字"的读音，`掻` 这种一条都没有；
       * 可歌词里它总是以词的形式出现。取的是落在汉字上的那一截，送假名放进括号。
       */
      if (/^[\u4E00-\u9FFF]$/.test(String(word || ""))) {
        var words = [];
        try {
          if (typeof WKFurigana !== "undefined" && WKFurigana.wordReadingsOfChar) {
            words = WKFurigana.wordReadingsOfChar(word) || [];
          }
        } catch (eWords) {
          words = [];
        }
        /*
         * 只留**一个**动词的两条（辞书形 + 连用形），别的动词 / 别的活用形都不列。
         *
         * 有这个必要：`掻く` 之外还能探出 `掻ける`、`切る` 之外还有 `切れる`、
         * `奏す` 和 `奏でる` —— 同一个字能探出好几个动词，全列出来又是一屏噪音。
         * 挑法：
         *   1. 这个字有训读时，只认读法以训读开头的那个（奏 → かな 而不是 そう）；
         *   2. 再只留第一个动词的那一对（它的辞书形和连用形）。
         */
        var kun = [];
        try {
          if (typeof WKKanjiReadings !== "undefined" && WKKanjiReadings.kunOf) kun = WKKanjiReadings.kunOf(word) || [];
        } catch (eKun) {
          kun = [];
        }
        var picked = [];
        var firstLabel = null;
        for (var wq = 0; wq < words.length; wq++) {
          var it = words[wq];
          if (!it || !it.kana) continue;
          if (kun.length) {
            var okKun = false;
            for (var ki = 0; ki < kun.length; ki++) {
              if (it.kana.indexOf(hiraOnly(kun[ki])) === 0) {
                okKun = true;
                break;
              }
            }
            if (!okKun) continue;
          }
          // 辞书形那条 kana 比 label 短（か / かく），用它认出"换到下一个动词了"
          var dictStyle = it.kana !== it.label;
          if (dictStyle) {
            if (firstLabel == null) firstLabel = it.label;
            else if (it.label !== firstLabel) break;
          }
          picked.push({ kana: it.kana, label: it.label || it.kana });
        }
        for (var pq = 0; pq < picked.length; pq++) base.push(picked[pq]);
        base = dedupe(base);
      }
      /*
       * 两个以上汉字的词：**只留词本身的常用读音**（手写表 / 分词 / 熟字训），
       * 不再把"按字拼"出来的读法一股脑堆上来（一時 会给到十几条噪音）。
       * 别的读法交给编辑器里的**逐字表**自己拼（`ひと` + `とき` → ひととき）。
       */
      return base;
    }

    /*
     * 一位数字 + つ（`1つ` ひとつ / `3つ` みっつ）：底字只到数字（`1つ` 的 ruby 是 `1`，
     * つ 留在外面），所以候选里必须有**训读 + 送假名**，否则拼出来是 いちつ / みつ。
     * 这条要排在手写表前面：表里 1 只有 いち/ひと/ワン、3 只有 さん/み/スリー（み 少了 っ）。
     * 标签带括号写送假名（`ひと(つ)`），一眼看得出点了会读成什么。
     */
    if (/^[1-9]$/.test(norm) && /^[\s\u3000]*つ/.test(after)) {
      var kunTsu = KUN_TSU[Number(norm) - 1];
      var withTsu = [{ kana: kunTsu, label: kunTsu + "つ" }];
      // 表里其余的读法照旧留着（有人就唱 いちつ）
      if (list && list.length) {
        for (var lt = 0; lt < list.length; lt++) {
          var lv = list[lt];
          if (typeof lv === "string") withTsu.push({ kana: lv, label: lv });
          else if (lv && lv.kana && keep(lv)) withTsu.push({ kana: lv.kana, label: lv.label || lv.kana });
        }
      }
      return dedupe(withTsu);
    }

    if (list && list.length) {
      for (i = 0; i < list.length; i++) {
        var v = list[i];
        if (typeof v === "string") out.push({ kana: v, label: v });
        else if (v && v.kana && keep(v)) out.push({ kana: v.kana, label: v.label || v.kana });
      }
      /*
       * 手写表排在前面（那是这首歌里最可能的读法），**后面再补常用漢字表的
       * 全部音读 / 训读 + 音便**。
       *
       * 以前这里直接 return（"表已经列过这个字就不堆了"），结果 `解` 只有 とく / ほどく
       * 两个按钮，かい / げ / さと / ほぐ / なだ 这些常用读法一个都点不到
       * （用户报"解的候选项太少了"）。按钮多一点比改不出来强。
       */
      var merged = expandVariants(word, out);
      /*
       * 手写表里被"后面跟什么"这条规则否掉的读法，常用漢字表也不许再把它堆回来：
       * 皆さん 不给 みんな、良かった 不给 い（这两条都有测试守着）。
       */
      var blocked = {};
      var blockedAny = false;
      for (i = 0; i < list.length; i++) {
        var lv = list[i];
        if (!lv || typeof lv !== "object" || !(lv.after || lv.notAfter)) continue;
        if (keep(lv)) continue;
        blocked[hiraOnly(lv.kana)] = 1;
        blockedAny = true;
      }
      if (blockedAny) {
        var filtered = [];
        for (i = 0; i < merged.length; i++) {
          if (blocked[hiraOnly(merged[i].kana)]) continue;
          filtered.push(merged[i]);
        }
        merged = filtered;
      }
      // 按钮别无限长：手写表那几条一定在最前面，后面的按表序补到这里为止
      // （12 条 = 差不多两排：一時 这种"按字组合"的读法多，太窄就点不到）
      if (merged.length > 12) merged = merged.slice(0, 12);
      return merged;
    }
    // 多位数（12 / 105）：整串读法 + 逐个数字读（日语 / 英文片假名）
    if (/^[0-9]+$/.test(norm)) {
      var nums = numberVariants(norm);
      if (nums && nums.length) return dedupe(nums);
    }
    if (typeof WKFurigana === "undefined" || !WKFurigana.variants) {
      return expandVariants(word, out);
    }
    var found = [];
    try {
      found = WKFurigana.variants(lineText, at, word) || [];
    } catch (eVar) {
      found = [];
    }
    for (i = 0; i < found.length; i++) {
      var f = found[i];
      if (!f || !f.kana) continue;
      out.push({ kana: f.kana, label: f.label || f.kana });
    }
    return expandVariants(word, out);
  }

  /**
   * 双击落在逐字层**替身**里时，把目标换成本体那一份。
   *
   * 逐字格是 `div.rnp-karaoke-word > span(原文) + span.rnp-karaoke-word-filler(替身)`，
   * 替身绝对定位叠在原文上，连 opacity:0 都照样吃点击 —— 双击几乎总落在替身上。
   * 两份的结构一模一样，按序号换过去就行。不换的话：算行内起点时会先数到本体那一份，
   * 起点多出这一格自己的长度，存的修正对不上任何一段（真机：逐字模式下数字的读音改不动）。
   */
  function canonicalRuby(el) {
    var filler = null;
    for (var up = el; up && up !== document.body; up = up.parentNode) {
      if (up.nodeType !== 1) continue;
      var cn = typeof up.className === "string" ? up.className : "";
      if (RE_FILLER_TWIN.test(cn)) {
        filler = up;
        break;
      }
    }
    if (!filler) return el;
    var word = filler.parentNode;
    var kids = word && word.children ? word.children : [];
    var real = null;
    for (var i = 0; i < kids.length; i++) {
      var k = kids[i];
      if (k === filler) continue;
      if (RE_FILLER_TWIN.test(String(k.className || ""))) continue;
      real = k;
      break;
    }
    if (!real) return el;
    var idx = Array.prototype.indexOf.call(filler.querySelectorAll(".wk-ruby, .wk-blank"), el);
    if (idx < 0) return el;
    var mine = real.querySelectorAll(".wk-ruby, .wk-blank");
    return mine[idx] || el;
  }

  /* 「能不能摊开成逐字表」见下面的 isComposableWord（汉字词 + 数字混排都算） */

  /** 一个汉字能读成什么：音读 / 训读 + 促音便（いち → いっ） */
  function charReadingChoices(ch) {
    var out = [];
    function add(k) {
      var h = hiraOnly(String(k == null ? "" : k));
      if (!h || out.indexOf(h) >= 0) return;
      // 只有 っ 的读音不成立
      if (!/[^っ]/.test(h)) return;
      out.push(h);
    }
    function addVoice(k) {
      var str = hiraOnly(String(k == null ? "" : k));
      var head = str.charAt(0);
      if (!head) return;
      if (VOICE_OF[head]) add(VOICE_OF[head] + str.slice(1));
      if (SEMI_OF[head]) add(SEMI_OF[head] + str.slice(1));
    }
    /*
     * 词典里"当词头"的读法也要进表（掻 → か、切 → きり、奏 → かなで）。
     * 常用漢字表里 `掻` 一条都没有，可它出现在词里的时候（掻き回す / 掻痒）就得靠这一档，
     * 不然逐字表里这一行是空的，根本改不动。
     */
    try {
      if (typeof WKFurigana !== "undefined" && WKFurigana.wordReadingsOfChar) {
        var words = WKFurigana.wordReadingsOfChar(ch) || [];
        for (var w = 0; w < words.length; w++) {
          if (words[w] && words[w].kana) add(words[w].kana);
        }
      }
    } catch (eWords) {
      /* 拿不到就算了，后面还有汉字表 */
    }
    if (typeof WKKanjiReadings === "undefined" || !WKKanjiReadings.table) return out;
    var on = [];
    var kun = [];
    try {
      on = WKKanjiReadings.onOf(ch) || [];
      kun = WKKanjiReadings.kunOf(ch) || [];
    } catch (e) {
      return out;
    }
    if (Object.prototype.hasOwnProperty.call(EXTRA_KANJI_READINGS, ch)) {
      on = on.concat(EXTRA_KANJI_READINGS[ch]);
    }
    for (var i = 0; i < on.length; i++) add(on[i]);
    for (i = 0; i < kun.length; i++) add(kun[i]);
    // 促音便（一 いち → いっ）和连浊 / 半浊（手 て → で、花 はな → ばな / ぱな）
    // 都要能选：逐字拼 いっ + とき = いっとき 就是靠这一档
    for (i = 0; i < on.length; i++) {
      add(sokuonOf(on[i]));
      addVoice(on[i]);
    }
    for (i = 0; i < kun.length; i++) {
      add(sokuonOf(kun[i]));
      addVoice(kun[i]);
    }
    return out.slice(0, 12);
  }

  /**
   * 把当前读音摊回到每个字上（`一時` 的 いちじ → いち + じ）。
   *
   * 摊不开就返回 null —— 那说明现在这个读音不是"逐字拼出来"的
   * （`明日` あした 这种熟字训），这时**不许**拿每字的第一个读音去覆盖输入框，
   * 不然用户只是点开看看，读音就被改掉了。
   */
  function alignPicks(rows, current) {
    var s = hiraOnly(String(current == null ? "" : current));
    if (!s) return null;
    var memo = {};
    function walk(i, pos) {
      if (i === rows.length) return pos === s.length ? [] : null;
      var key = i + ":" + pos;
      if (memo[key] !== undefined) return memo[key];
      var picks = rows[i].choices;
      for (var c = 0; c < picks.length; c++) {
        var k = picks[c];
        if (s.substr(pos, k.length) !== k) continue;
        var rest = walk(i + 1, pos + k.length);
        if (rest) {
          memo[key] = [k].concat(rest);
          return memo[key];
        }
      }
      memo[key] = null;
      return null;
    }
    return walk(0, 0);
  }

  /**
   * 能不能摊开成"一段一段自己拼"的逐字表。
   *
   * 以前只认**纯汉字词**（`一時` / `掻き`），于是 `3日` / `12月` / `105人` 这种
   * "数字 + 汉字"的词在编辑器里只有整词候选（而且通常一个都没有），用户想拼
   * `さん` + `にち` 也拼不出来 —— 双击只有一个空输入框。
   *
   * 现在数字段也算一段：连续的全角 / 半角数字是一段（`105` 一段，不是三行），
   * 它的候选里既有整串读法（ひゃくご），也有逐位读法（いちぜろご），
   * 还有**数字本身**的片假名（ワンゼロファイブ）—— 用户想怎么拼就怎么拼。
   *
   * 纯数字不走这张表：整词候选已经给了那两三种读法，再摊一遍只是噪音。
   */
  function isComposableWord(word) {
    var w = String(word == null ? "" : word);
    if (w.length < 2 || w.length > 8) return false;
    // 熟字训（1人 ひとり、3日 みっか…）不摊开：摊开只会给出「いち + にん」这种组合
    if (jukuJikunNumbers(w)) return false;
    // 至少得有一个汉字或假名（纯数字交给整词候选）
    if (!/[\u4E00-\u9FFF\u3041-\u3096\u30A1-\u30FA\u30FC]/.test(w)) return false;
    // 只由 汉字 / 假名 / 长音符 / 全半角数字 组成
    return /^[\u4E00-\u9FFF\u3041-\u3096\u30A1-\u30FA\u30FC0-9\uFF10-\uFF19]+$/.test(w);
  }

  /** 全角数字折半角（`１０５` 和 `105` 是同一串） */
  function foldDigits(s) {
    return String(s == null ? "" : s).replace(/[\uFF10-\uFF19]/g, function (c) {
      return String.fromCharCode(c.charCodeAt(0) - 0xFEE0);
    });
  }

  /*
   * 训读数字 + 送假名 つ：ひとつ / ふたつ / みっつ / よっつ / いつつ / むっつ /
   * ななつ / やっつ / ここのつ。`つ` 那一行是固定的，数字这一段给"ひと"就拼成 ひとつ。
   */
  var KUN_TSU = ["ひと", "ふた", "みっ", "よっ", "いつ", "むっ", "なな", "やっ", "ここの"];

  /**
   * 一段连续数字的候选读音：
   *   训读 + つ（`1つ` → ひと。下一段是 つ 时才有，排最前面）、
   *   整串读法（`105` ひゃくご）、逐位平假名（いちぜろご）、
   *   逐位片假名（ワンゼロファイブ —— "数字本身"的读法）。
   * 单个数字再补一个片假名（`3` スリー）。
   */
  function digitChoices(text, nextIsTsu) {
    var norm = foldDigits(text);
    var out = [];
    function add(k) {
      var s = String(k == null ? "" : k);
      if (!s || out.indexOf(s) >= 0) return;
      out.push(s);
    }
    if (nextIsTsu && /^[1-9]$/.test(norm)) {
      // 「1つ」拼出来就是 ひとつ：训读排第一，别的读法照旧留着（有人就唱 いちつ）
      add(KUN_TSU[Number(norm) - 1]);
    }
    var items = [];
    try {
      items = numberVariants(norm) || [];
    } catch (eNum) {
      items = [];
    }
    for (var i = 0; i < items.length; i++) add(items[i].kana);
    if (/^[0-9]$/.test(norm)) {
      var d = norm.charCodeAt(0) - 48;
      if (d >= 0 && d <= 9) add(NUMBER_EN[d]);
    }
    return out;
  }

  /**
   * 把词切成"能各自选读音的段"：连续数字一段、汉字一个字一段、假名固定。
   * `105日` → [105][日]；`一日` → [一][日]；`3ヶ月` → [3][ヶ][月]。
   */
  function wordSegments(word) {
    var s = String(word == null ? "" : word);
    var out = [];
    var i = 0;
    while (i < s.length) {
      var ch = s.charAt(i);
      if (/[0-9\uFF10-\uFF19]/.test(ch)) {
        var j = i + 1;
        while (j < s.length && /[0-9\uFF10-\uFF19]/.test(s.charAt(j))) j++;
        out.push({ text: s.slice(i, j), kind: "digit" });
        i = j;
        continue;
      }
      out.push({ text: ch, kind: /[\u4E00-\u9FFF]/.test(ch) ? "kanji" : "fixed" });
      i++;
    }
    return out;
  }

  /**
   * 逐字读音表：每一段一行按钮，点什么就是什么，组合权交给用户。
   * 点按钮只改输入框（不直接存），回车才存。
   */
  function buildCharRows(word, box, current, onChange) {
    var segs = wordSegments(word);
    var rows = [];
    var i;
    for (i = 0; i < segs.length; i++) {
      var seg = segs[i];
      /*
       * 假名那几行是"固定的读法"（掻き 的 き、奏で 的 で），只显示、不需要选。
       */
      if (seg.kind === "fixed") {
        rows.push({ ch: seg.text, choices: [hiraOnly(seg.text)], pick: hiraOnly(seg.text), fixed: true });
        continue;
      }
      if (seg.kind === "digit") {
        // 下一段是 `つ` 时补训读（ひと / ふた…），拼出来才是 ひとつ
        var nextIsTsu = !!(segs[i + 1] && segs[i + 1].kind === "fixed" && segs[i + 1].text === "つ");
        var nums = digitChoices(seg.text, nextIsTsu);
        rows.push({ ch: seg.text, choices: nums, pick: null, free: !nums.length });
        continue;
      }
      var choices = charReadingChoices(seg.text);
      /*
       * 词典里一个读音都查不到的字（表外字 / 人名用字）也给一行：留个输入框自己填。
       * 以前这里是 `return null`，整张表都不出 —— 于是 `掻痒` 这种词里的字根本改不了。
       */
      rows.push({ ch: seg.text, choices: choices, pick: null, free: !choices.length });
    }
    var anyFree = rows.some ? rows.some(function (r) { return r.free; }) : false;
    for (i = 0; i < rows.length; i++) if (rows[i].free) anyFree = true;
    var aligned = anyFree ? null : alignPicks(rows, current);
    if (aligned) {
      for (i = 0; i < rows.length; i++) rows[i].pick = aligned[i];
    }
    var host = document.createElement("div");
    host.className = "wk-edit-chars";
    host.setAttribute("data-wk-chars", "1");
    host.style.flexBasis = "100%";
    host.style.marginTop = "4px";
    host.style.display = "flex";
    host.style.flexDirection = "column";
    host.style.gap = "2px";
    var buttons = [];
    function compose() {
      var out = "";
      for (var q = 0; q < rows.length; q++) out += rows[q].pick || rows[q].choices[0];
      return out;
    }
    function paintButtons() {
      for (var b = 0; b < buttons.length; b++) {
        var btn = buttons[b];
        var row = rows[+btn.getAttribute("data-row")];
        var on = !!row && row.pick === btn.getAttribute("data-kana");
        btn.disabled = on;
        btn.style.opacity = on ? ".5" : "1";
        btn.style.fontWeight = on ? "700" : "400";
      }
    }
    function paint() {
      paintButtons();
      onChange(compose());
    }
    for (var r = 0; r < rows.length; r++) {
      (function (row, idx) {
        var line = document.createElement("div");
        line.style.display = "flex";
        line.style.flexWrap = "wrap";
        line.style.gap = "3px";
        line.style.alignItems = "center";
        var tag = document.createElement("span");
        tag.textContent = row.ch;
        tag.style.opacity = ".7";
        tag.style.minWidth = "1.2em";
        line.appendChild(tag);
        if (row.fixed) {
          // 假名那几行是固定的读法：只标出来，不用选
          var fixed = document.createElement("span");
          fixed.textContent = kanaByConfig(row.choices[0]);
          fixed.style.opacity = ".55";
          fixed.style.fontSize = "12px";
          line.appendChild(fixed);
          host.appendChild(line);
          return;
        }
        if (row.free) {
          /*
           * 词典里读不出来的字：给一个输入框自己填（假名）。填完跟着别的行一起拼，
           * 回车才存 —— 以前这种词整张表都不出，等于这一处永远改不了。
           */
          var freeInput = document.createElement("input");
          freeInput.type = "text";
          freeInput.className = "wk-edit-char-free";
          freeInput.setAttribute("data-row", String(idx));
          freeInput.placeholder = "读音";
          freeInput.title = "「" + row.ch + "」的读音（假名），填完回车保存";
          freeInput.style.fontSize = "12px";
          freeInput.style.width = "5em";
          freeInput.style.padding = "0 4px";
          freeInput.addEventListener("input", function () {
            row.pick = hiraOnly(String(freeInput.value || "").replace(/\s+/g, ""));
            onChange(compose());
          });
          freeInput.addEventListener("keydown", function (ev) {
            if (ev.key === "Enter") {
              ev.preventDefault();
              ev.stopPropagation();
              // 让主输入框接管回车（那边才是"保存"的那条路）
              box.value = compose();
              try {
                box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
              } catch (eEnter) {
                /* 派发不出去就让用户自己按回车 */
              }
            }
          });
          line.appendChild(freeInput);
          host.appendChild(line);
          return;
        }
        for (var c = 0; c < row.choices.length; c++) {
          (function (kana) {
            var b = document.createElement("button");
            b.type = "button";
            b.className = "wk-edit-char";
            b.setAttribute("data-kana", kana);
            b.setAttribute("data-row", String(idx));
            b.textContent = kanaByConfig(kana);
            b.title = "把「" + row.ch + "」读成 " + kanaByConfig(kana);
            b.style.fontSize = "12px";
            b.style.padding = "0 5px";
            b.addEventListener("mousedown", function (ev) {
              ev.preventDefault(); // 别让输入框失焦（失焦就把编辑器关了）
              ev.stopPropagation();
              row.pick = kana;
              paint();
              try {
                box.focus();
              } catch (eF) {
                /* 焦点回不去也不影响输入框里的字 */
              }
            });
            buttons.push(b);
            line.appendChild(b);
          })(row.choices[c]);
        }
        host.appendChild(line);
      })(rows[r], r);
    }
    paintButtons();
    return host;
  }

  /**
   * 打开就地读音编辑器。
   *
   * 两种入口：
   *   - 双击已有的注音（rubyEl）→ 改这一处的读音；
   *   - 双击一段没有注音的文字（seed）→ 给它一个读音（符号 / 西文 / 数字，
   *     见 installInlineEditor 的 symbolTarget）。seed 里已经算好了底字、起点和行文本。
   */
  function openEditor(rubyEl, seed) {
    // 一个参数时可能是"自己注音"的描述对象（没有 nodeType，带 word/at/lineEl）
    if (!seed && rubyEl && rubyEl.nodeType !== 1 && rubyEl.word) {
      seed = rubyEl;
      rubyEl = null;
    }
    var seedMode = !!(seed && seed.word);
    var parts = null;
    var word = "";
    var current = "";
    var lineEl = null;
    var lineText = "";
    var startAt = -1;
    if (seedMode) {
      word = String(seed.word);
      current = String(seed.kana || "");
      lineEl = seed.lineEl;
      lineText = seed.lineText;
      startAt = seed.at;
    } else {
      rubyEl = canonicalRuby(rubyEl);
      if (!rubyEl || !rubyEl.parentNode) return;
      parts = rubyParts(rubyEl);
      word = parts.word;
      current = parts.kana;
      if (!word) return;
      lineEl = lineElementOf(rubyEl);
      lineText = lineTextOf(lineEl);
      startAt = rubyOffset(rubyEl, lineEl);
    }

    /*
     * 要存的"底字 + 起点"。默认就是这一个 ruby；点了「合并」之后变成两个相邻注音
     * 合起来的那一段（`辛` + `辛` → `辛辛` からがら、`日` + `々` → `日々` ひび）。
     */
    var span = { at: startAt, word: word };
    // 这个底字有没有多个读法（明日 / 行 / 抱 / 解 / 灯 / 弄…），有就在下面放一排候选按钮
    // （自己注音那一路没有词典读音可列，直接跳过）
    var variantReadings = seedMode ? null : editorVariants(word, lineText, startAt);
    var variantChips = null;
    var variantButtons = [];
    if (variantReadings && variantReadings.length < 2) variantReadings = null;

    closeEditor();
    var wrap = document.createElement("div");
    wrap.className = "wk-edit-box";
    wrap.setAttribute("data-wk-edit", "1");
    wrap.style.position = "fixed";
    wrap.style.zIndex = "99999";
    wrap.style.background = "rgba(20,24,32,.92)";
    wrap.style.padding = "4px 6px";
    wrap.style.borderRadius = "6px";
    wrap.style.boxShadow = "0 2px 10px rgba(0,0,0,.45)";
    wrap.style.fontSize = "13px";
    wrap.style.display = "flex";
    wrap.style.flexWrap = "wrap";
    wrap.style.gap = "4px";
    wrap.style.alignItems = "center";

    var box = document.createElement("input");
    box.type = "text";
    box.className = "wk-edit";
    box.value = current;
    if (seedMode) {
      // 自己注音：先说清楚注的是哪一段（符号看起来都差不多，免得填错地方）
      box.placeholder = "给「" + word + "」填读音：回车保存｜- = 留空";
      box.title = "双击这一段（符号 / 西文）后给它填读音；回车保存，- 表示这一段不注音";
    } else {
      box.placeholder = "回车保存｜清空=恢复默认｜- = 留空｜斜杠=切词（いち/ど/わら/）";
      box.title = "回车保存；清空=恢复词典读音；- = 这一处不注音；斜杠按字切词（例 いち/ど/わら/，空段=并入前一个字）";
    }
    box.style.fontSize = "14px";
    box.style.padding = "2px 6px";
    box.style.width = Math.max(80, (current.length + 4) * 14) + "px";

    // 合并左边 / 合并右边：把相邻的那个注音并进来，底字和读音一起改
    function makeMergeBtn(dir, label) {
      var b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.style.fontSize = "12px";
      b.title = dir < 0 ? "和左边那个注音合成一个词" : "和右边那个注音合成一个词";
      b.addEventListener("mousedown", function (ev) {
        ev.preventDefault(); // 别让输入框失焦
        ev.stopPropagation();
        var other = adjacentRuby(rubyEl, dir);
        if (!other) {
          b.disabled = true;
          return;
        }
        var a = dir < 0 ? rubyParts(other) : parts;
        var z = dir < 0 ? parts : rubyParts(other);
        var aAt = rubyOffset(dir < 0 ? other : rubyEl, lineEl);
        var bAt = rubyOffset(dir < 0 ? rubyEl : other, lineEl);
        var at = Math.min(aAt, bAt);
        if (!(at >= 0)) return;
        var joined = lineText.substr(at, a.word.length + z.word.length);
        if (!joined) return;
        span = { at: at, word: joined };
        // 合并之后底字变了，原来的候选对不上了 —— 收起来，别点出个错的
        if (variantChips) variantChips.style.display = "none";
        var charBox = wrap.querySelector ? wrap.querySelector("[data-wk-chars]") : null;
        if (charBox) charBox.style.display = "none";
        box.value = a.kana + z.kana;
        box.select();
      });
      return b;
    }
    // 合并按钮只在"改已有注音"时有意义：自己注的那一段旁边可能压根没有注音
    if (!seedMode) wrap.appendChild(makeMergeBtn(-1, "←"));
    wrap.appendChild(box);
    if (!seedMode) wrap.appendChild(makeMergeBtn(1, "→"));


    var resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.textContent = "↺";
    resetBtn.title = "取消合并 / 恢复默认（删掉这一处的修改）";
    resetBtn.style.fontSize = "12px";
    resetBtn.addEventListener("mousedown", function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      closeEditor();
      fixSrc = "reset";
      saveInlineFix(lineText, span.at, span.word, null);
    });
    wrap.appendChild(resetBtn);

    /*
     * 多个读法的候选：点一下直接切过去（编辑器不关，可以接着点另一个比较）。
     * 当前读音那个按钮置灰、加粗 —— 一眼能看出现在用的是哪一个。
     */
    function markVariant(sel) {
      for (var vi = 0; vi < variantButtons.length; vi++) {
        var vb = variantButtons[vi];
        var on = hiraOnly(vb.getAttribute("data-kana")) === hiraOnly(sel);
        vb.disabled = on;
        vb.style.opacity = on ? ".55" : "1";
        vb.style.fontWeight = on ? "700" : "400";
      }
    }
    if (variantReadings) {
      variantChips = document.createElement("div");
      variantChips.className = "wk-edit-variants";
      variantChips.setAttribute("data-wk-variants", "1");
      variantChips.style.display = "flex";
      variantChips.style.flexWrap = "wrap";
      variantChips.style.gap = "4px";
      variantChips.style.flexBasis = "100%";
      variantChips.style.marginTop = "4px";
      for (var vr = 0; vr < variantReadings.length; vr++) {
        (function (item) {
          var reading = item.kana;
          var label = item.label || reading;
          var vb = document.createElement("button");
          vb.type = "button";
          vb.className = "wk-edit-variant";
          vb.setAttribute("data-kana", reading);
          vb.textContent = chipText(reading, label);
          vb.title = "切到「" + chipText(reading, label) + "」";
          vb.style.fontSize = "12px";
          vb.style.padding = "1px 6px";
          vb.addEventListener("mousedown", function (ev) {
            ev.preventDefault(); // 别让输入框失焦（失焦就把编辑器关了）
            ev.stopPropagation();
            var val = kanaByConfig(reading);
            box.value = val;
            fixSrc = "chip";
            saveInlineFix(lineText, span.at, span.word, val);
            markVariant(reading);
            try {
              box.focus();
            } catch (eFocus) {
              /* 焦点回不去也不影响已经存下的读音 */
            }
          });
          variantButtons.push(vb);
          variantChips.appendChild(vb);
        })(variantReadings[vr]);
      }
      wrap.appendChild(variantChips);
      markVariant(current);
    }

    /*
     * 逐字读音表：两个以上汉字的词，把**每个字的读音都列一行**，让用户自己拼。
     *
     * 为什么还要这个（上一版已经有"按字组合"的整词候选）：组合出来的整词一定
     * 有一堆噪音（`一時` 能给到 12 条），但真正要的那一个常常不在里面
     * （ひととき / いっとき 这种）。把每个字的读音摊开、点着什么就是什么，
     * 组合权交给用户 —— 想拼 `ひと` + `とき` 就点这两个。
     *
     * 点按钮只改输入框里的字，不直接存：一个一个点的时候中间态都是半截词，
     * 存下去就等于把半截读音钉死了。回车才存（和手输同一条路）。
     */
    var charRows = null;
    /*
     * 逐字表：汉字词、汉字 + 假名、以及**数字 + 汉字**（`3日` / `12月` / `105人`）都摊开。
     * 数字那一段的候选里有整串读法、逐位读法、和数字本身的片假名（ワンゼロファイブ）——
     * 用户想拼 `さん` + `にち`，或者 `スリー` + `デー`，都行。
     */
    if (isComposableWord(word)) {
      charRows = buildCharRows(word, box, current, function (val) {
        box.value = kanaByConfig(val);
      });
      if (charRows) wrap.appendChild(charRows);
    }

    try {
      /*
       * 位置：改注音那一路用 ruby 的盒子；自己注音那一路用双击位置的字符盒子
       * （没有盒子时退回左上角，别把编辑器放到屏幕外）。
       */
      var r = seedMode ? seed.rect : rubyEl.getBoundingClientRect();
      wrap.style.left = Math.max(4, (r && r.left) || 0) + "px";
      wrap.style.top = Math.max(4, ((r && r.top) || 0) - (variantChips ? 60 : 34)) + "px";
    } catch (e2) {
      wrap.style.left = "20px";
      wrap.style.top = "20px";
    }
    box.addEventListener("keydown", function (ev) {
      var k = ev.key || "";
      if (k === "Enter") {
        ev.preventDefault();
        ev.stopPropagation();
        var v = String(box.value || "").replace(/^\s+/, "").replace(/\s+$/, "");
        closeEditor();
        /*
         * 回车三种：
         *   有内容 -> 按它读；
         *   清空   -> **恢复默认**（把这一处的修改删掉，回到词典读音）——
         *             以前清空是"留空"，而留空之后这一处没有注音了，双击也就没了目标，
         *             等于这一处再也改不回来（用户报的就是这个）；
         *   减号 - -> 留空（这一处不注音，给 帷帳 とばり 这种当て字用）。
         */
        /*
         * 斜杠语法（手动切词）：把读音按字分成几段，用 / 隔开。
         *   `一度嘲笑` 输 `いち/ど/わら/` → 一=いち / 度=ど / 嘲+笑=わら
         *     （段数 = 字数；某一段空 = 那个字并入前一段组成一个词）
         *   某一段写 `-` = 那个字留空不注音
         */
        if (v.indexOf("/") >= 0) {
          /*
           * 斜杠切词：**段数 = 从这一处往后覆盖的字数**，每段对应一个字。
           *   `嘲笑` 输 `あざ/わら`     → 嘲=あざ / 笑=わら
           *   `嘲笑` 输 `あざ/`        → 笑 并入前一个字 → 嘲笑=あざ
           *   `嘲笑` 输 `-/わら`       → 嘲 留空 / 笑=わら
           *   `一度嘲笑` 输 `いち/ど/わら/` → 一=いち / 度=ど / 嘲笑=わら
           * （所以不一定要先把词合并起来，直接连前后的字一起写也行）
           */
          var segsIn = v.split("/");
          var charsN = segsIn.length;
          var baseWord = lineText.substr(span.at, charsN);
          if (charsN > 1 && baseWord.length === charsN) {
            var built = [];
            for (var ci = 0; ci < charsN; ci++) {
              var partK = String(segsIn[ci] == null ? "" : segsIn[ci]).replace(/\s+/g, "");
              var chOne = baseWord.charAt(ci);
              if (!partK) {
                // 空段：这个字并进前一段，组成一个词
                if (built.length) built[built.length - 1].word += chOne;
                else built.push({ at: span.at + ci, word: chOne, kana: "" });
                continue;
              }
              if (partK === "-" || partK === "\u2212" || partK === "\uFF0D") {
                built.push({ at: span.at + ci, word: chOne, kana: "" });
                continue;
              }
              built.push({ at: span.at + ci, word: chOne, kana: partK });
            }
            if (built.length) saveInlineSpans(lineText, built, span.at, span.at + charsN);
            return;
          }
        }
        fixSrc = seedMode ? "symbol" : "enter";
        if (v === "-" || v === "\u2212" || v === "\uFF0D") {
          saveInlineFix(lineText, span.at, span.word, "");
        } else if (!v) {
          // 清空 = 删掉这一处修改（普通注音回到词典读音；留空处取消留空）
          saveInlineFix(lineText, span.at, span.word, null);
        } else if (v !== current || span.word !== word) {
          saveInlineFix(lineText, span.at, span.word, v);
        }
      } else if (k === "Escape") {
        ev.preventDefault();
        closeEditor();
      }
    });
    /*
     * 点到编辑器**外面**才关掉。
     *
     * 以前监听的是主输入框的 blur —— 逐字表里那个"自己填读音"的输入框一被点，
     * 主框就失焦，编辑器当场关掉，根本键不进去（用户报「点击输入框窗口直接没了」）。
     * 现在监听整个编辑器的 focusout，只要焦点还在编辑器里就不关。
     */
    wrap.addEventListener("focusout", function (ev) {
      var to = ev && ev.relatedTarget;
      if (to && wrap.contains(to)) return;
      setTimeout(function () {
        if (editingEl !== wrap) return;
        var active = document.activeElement;
        if (active && wrap.contains(active)) return;
        closeEditor();
      }, 0);
    });
    (document.body || document.documentElement).appendChild(wrap);
    editingEl = wrap;
    try {
      box.focus();
      box.select();
    } catch (e3) {
      /* 选不中也不影响输入 */
    }
  }

  function installInlineEditor() {
    /** 这个节点是不是落在音译 / 翻译 / 占位那一层里（那几层不是原文） */
    function inSkippedLayer(el) {
      for (var up = el; up && up !== document.body; up = up.parentNode) {
        if (up.nodeType !== 1) continue;
        if (fontSkipped(up)) return true;
      }
      return false;
    }

    /** 这个节点是不是我们自己的注音 / 留空壳（往上找到 body 为止） */
    function editableFrom(target, ev) {
      var t = target;
      while (t && t !== document.body) {
        var cn = t && typeof t.className === "string" ? t.className : "";
        if (/(^|\s)(wk-ruby|wk-blank)(\s|$)/.test(cn)) {
          /*
           * 音译 / 翻译层里的注音**不许双击改**。
           *
           * 那两层不是原文（RNP 的 `-romaji` / `-translated`，还有别家插件的 trans 层），
           * 按位置存进行文本也对不上原来那一行 —— 真机上点了会弹出一堆候选，
           * 选完什么都不变。宁可不接，把双击还给宿主（跳到这句）。
           */
          return inSkippedLayer(t) ? null : t;
        }
        t = t.parentNode;
      }
      // 没有注音的地方：符号 / 西文 / 数字双击也能注（读音由用户自己填）
      return symbolTarget(ev);
    }

    /** 双击落在哪段文字上：优先用浏览器给的选区，其次按坐标取 caret */
    function clickTextSpot(ev) {
      try {
        var sel = window.getSelection ? window.getSelection() : null;
        if (sel && sel.rangeCount) {
          var r = sel.getRangeAt(0);
          var sc = r.startContainer;
          if (sc && sc.nodeType === 3) return { node: sc, offset: r.startOffset };
        }
      } catch (eSel) {
        /* 没有选区 */
      }
      try {
        if (ev && typeof document.caretRangeFromPoint === "function" && typeof ev.clientX === "number") {
          var cr = document.caretRangeFromPoint(ev.clientX, ev.clientY);
          if (cr && cr.startContainer && cr.startContainer.nodeType === 3) {
            return { node: cr.startContainer, offset: cr.startOffset };
          }
        }
      } catch (eCaret) {
        /* 内核不支持 / 坐标是 0 */
      }
      // 最后：点到元素上就取它里面第一段非空文本
      var el = ev && ev.target;
      if (el && el.nodeType === 1 && el.querySelector) {
        var box = el.querySelector(".wk-line") || el;
        var walker = document.createTreeWalker(box, 4, null, false); // 4 = SHOW_TEXT
        var node;
        while ((node = walker.nextNode())) {
          if (String(node.nodeValue || "").replace(/\s+/g, "")) return { node: node, offset: 0 };
        }
      }
      return null;
    }

    /**
     * 「自己注音」的目标：双击一段**没有注音**的文字（符号 / 西文 / 数字），
     * 把这一段交给编辑器，用户填什么就显示什么。
     *
     * 为什么只放这三类：
     *   - 假名本来就会读，不需要注；
     *   - 汉字归词典 / 候选按钮管，而且宿主把双击汉字当"跳到这句"，抢了会让人点不动；
     *   - 符号（`♭` `※` `→`）和插件刻意没注的西文（`ｂｂ` 这种当降号用的全角字母）
     *     恰好是"插件不会自己注、但用户想给它一个读音"的那一类 —— 这是唯一的入口。
     *
     * 存的是**按位置**的就地读音（和双击注音改读音同一套存储），只对这一段生效。
     */
    /**
     * 这个文本节点落在注音层认的哪一行里。
     *
     * 不能只找 `data-wk-region`：那个标记是"这一行真的注上过音"之后才打的，
     * 而"自己注音"的入口恰恰是第一处 —— `ふらつっｂｂ` 这种一行一个字都没注上的行，
     * 根本不带标记。所以直接问注音层：这一轮它把哪些元素当成歌词行。
     * 这样翻译层 / 音译层 / 占位行（注音层本来就不碰）也一并排除了 ——
     * 给了读音也不会显示，不如不给这个入口。
     */
    function lyricRegionOf(node) {
      var regions = null;
      try {
        regions = state.annotator && state.annotator.findRegions ? state.annotator.findRegions("lyrics") : null;
      } catch (eRegions) {
        regions = null;
      }
      if (regions && regions.length) {
        for (var i = 0; i < regions.length; i++) {
          var r = regions[i];
          if (r === node || (r.contains && r.contains(node))) return r;
        }
        return null;
      }
      // 注音层没起来（理论上不会）：退回它标过的区域
      var t = lineElementOf(node);
      if (t && t !== node && t.getAttribute && t.getAttribute("data-wk-region") === "1") return t;
      return null;
    }

    function symbolTarget(ev) {
      var spot = clickTextSpot(ev);
      if (!spot || !spot.node || spot.node.nodeType !== 3) return null;
      // 音译 / 翻译层里不给入口（给了也存不对）
      if (inSkippedLayer(spot.node)) return null;
      var lineEl = lyricRegionOf(spot.node);
      if (!lineEl) return null;
      /*
       * 整首都不注音的时候（关掉了「非日语歌也注音」而这首不是日语歌），
       * 注音层每一轮都会 restoreAll —— 存了也不会显示，别给一个"存了没反应"的入口。
       */
      if (config.annotateNonJapanese === false && !songLooksJapanese()) return null;
      var text = spot.node.nodeValue || "";
      if (!text) return null;
      var at = spot.offset;
      if (!(at >= 0) || at >= text.length) at = 0;
      var kind = charKindOf(text.charAt(at));
      if (kind !== "latin" && kind !== "digit" && kind !== "symbol") return null;
      var from = at;
      var to = at + 1;
      while (from > 0 && charKindOf(text.charAt(from - 1)) === kind) from--;
      while (to < text.length && charKindOf(text.charAt(to)) === kind) to++;
      var word = text.slice(from, to);
      if (!word) return null;
      var lineText = lineTextOf(lineEl);
      if (!lineText) return null;
      /*
       * 署名 / 占位行整行会被注音层跳过 —— 在这里开编辑器只会得到"存了却什么都不显示"，
       * 所以不给入口（那几行本来就该原样留着）。
       */
      try {
        if (typeof WKAnnotate !== "undefined" && WKAnnotate.isCreditText && WKAnnotate.isCreditText(lineText)) {
          return null;
        }
      } catch (eCredit) {
        /* 判不出来就当不是署名 */
      }
      var atLine = offsetInLine(spot.node, from, lineEl);
      if (!(atLine >= 0)) {
        // 兜底：在行文本里就近找这一段（位置差一点也比没有强）
        atLine = lineText.indexOf(word);
        if (atLine < 0) return null;
      }
      var rect = null;
      try {
        var range = document.createRange();
        range.setStart(spot.node, from);
        range.setEnd(spot.node, to);
        rect = range.getBoundingClientRect();
      } catch (eRect) {
        rect = null;
      }
      return { word: word, at: atLine, kana: "", lineEl: lineEl, lineText: lineText, rect: rect };
    }
    /*
     * 双击注音要能改读音，可 RNP / 网易云的歌词页**单击或双击整行就是"跳到这句"**。
     * 事件如果在 window 捕获阶段就被对方接走，我们再 stopPropagation 已经晚了 ——
     * 所以这里在 window 捕获阶段先拦：落在注音上的 click / dblclick 不往宿主传。
     * （行里别的地方照旧能点，跳转功能不受影响。）
     */
    try {
      var guard = function (ev) {
        if (!config.enabled) return; // 停用之后不劫持宿主事件，也不给不显示的编辑器
        var t = editableFrom(ev.target, ev);
        if (!t) return;
        /*
         * 单击只拦"落在注音上"的。符号那一段本来就没有注音，单击照旧放行
         * （宿主拿它跳句）；只有双击落在符号 / 西文上才是"给这一段注音"。
         */
        var isRuby = !!(t && t.nodeType === 1);
        if (ev.type !== "dblclick" && !isRuby) return;
        ev.stopPropagation();
        /*
         * 同一个节点（window 捕获）上还有多少监听器都要挡住 —— 宿主常把
         * 「跳到这句」挂在 window / document 的捕获阶段，stopPropagation 挡不住同节点的。
         */
        if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();
        if (ev.type !== "dblclick") return;
        ev.preventDefault();
        openEditor(t);
      };
      window.addEventListener("click", guard, true);
      window.addEventListener("dblclick", guard, true);
    } catch (eGuard) {
      /* 没有 window 的环境：退回 document（少见） */
      document.addEventListener(
        "dblclick",
        function (ev) {
          if (!config.enabled) return;
          var t = editableFrom(ev.target, ev);
          if (!t) return;
          ev.preventDefault();
          ev.stopPropagation();
          openEditor(t);
        },
        true
      );
    }
  }

  // ------------------------------------------------------------ 扫描调度

  /*
   * 字符分类：只有同一类连着的字符才算"这一段"。
   * 只服务于「双击自己注音」这个入口（见 installInlineEditor 的 symbolTarget），
   * 不参与注音本身的任何判断 —— 插件不会因为这张表多注一个字出来。
   */
  function charKindOf(ch) {
    if (!ch) return "";
    var c = ch.charCodeAt(0);
    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0xa0 || c === 0x3000) return "space";
    // 平假名 / 片假名 / 长音符 / ゝゞ
    if (
      (c >= 0x3041 && c <= 0x3096) ||
      (c >= 0x30a1 && c <= 0x30fa) ||
      c === 0x30fc ||
      c === 0xff70 ||
      c === 0x309d ||
      c === 0x309e
    ) {
      return "kana";
    }
    // 汉字 / 々 〆 〇 / 兼容区
    if (
      (c >= 0x3400 && c <= 0x4dbf) ||
      (c >= 0x4e00 && c <= 0x9fff) ||
      (c >= 0xf900 && c <= 0xfaff) ||
      c === 0x3005 ||
      c === 0x3006 ||
      c === 0x3007
    ) {
      return "han";
    }
    if ((c >= 0x30 && c <= 0x39) || (c >= 0xff10 && c <= 0xff19)) return "digit";
    // 半角 / 全角拉丁字母（`ｂｂ` 这种全角写法也算字母，和读音层折半角的口径一致）
    if (
      (c >= 0x41 && c <= 0x5a) ||
      (c >= 0x61 && c <= 0x7a) ||
      (c >= 0xff21 && c <= 0xff3a) ||
      (c >= 0xff41 && c <= 0xff5a)
    ) {
      return "latin";
    }
    return "symbol";
  }

  var RE_KANA_ANY = /[\u3041-\u3096\u30A1-\u30FA]/;

  /**
   * 这首歌是不是日语歌：整首歌词里有没有一行含假名。
   *
   * 为什么按整首判、而不是按行：日语歌里常有纯英文行（`I love you` 那种），
   * 按行判会把它们当成"非日语"跳过 —— 那正是要注音的行。
   * 非日语歌（纯英语/法语/中文）一行假名都没有，所以整首判定很稳。
   * 结论按歌词文本缓存：同一首歌每轮扫描都要问一次，没必要每次重算。
   */
  /**
   * 这一行算不算日文行。
   *
   *   - 有假名 -> 是（`きらめく光`）
   *   - 没有假名但明显是中文 -> 不是（`我爱上你`，中文版歌词 / 双语字幕常见）
   *   - 其余纯汉字行（`東京`）按整首判：整首是日语歌就是日文行
   *
   * 振假名和中文读音的分岔就按它走。
   */
  /**
   * 整首歌的语种：日文 / 中文 / 拿不准。
   *
   * 为什么要整首投票：中文歌里总有几行没法光看字面就认出来（`那一些呼喊求助` 这种，
   * 没有简体特有字形、也没有中文标点），逐行判会把它们漏到振假名那档，
   * 于是同一首歌里一半普通话读音、一半日语读音。整首一句假名都没有、又能认出中文行，
   * 那这首就是中文歌 —— 一行都不该走日语读音。
   *
   * 罗马音层 / 翻译层不参与投票（它们是页面自己加的，不代表原文语种）。
   */
  /*
   * 语种投票 / 整首判定的**每轮缓存**。
   *
   * 为什么必须有：这两个函数都要把所有歌词区域扫一遍（每个区域一次 visibleText），
   * 而它们在"一个文本节点注一次音"的路径上被调用（extraTokens -> lineLooksJapanese）。
   * 逐字歌词一行十几个节点时，等于每轮扫描把整首歌词读十几遍 ——
   * CPU 采样里 songKind 一个人就占了 60%，真机表现是歌词滚动卡。
   * 现在每轮 pass 只算一次（songLangGen 每轮 +1），单个节点直接命中缓存。
   */
  var songLangGen = 0;
  var songKindGen = -1;
  var songKindValue = "unknown";
  var songJaGen = -1;
  var songJaValue = true;
  function songKind() {
    if (songKindGen === songLangGen) return songKindValue;
    songKindGen = songLangGen;
    songKindValue = computeSongKind();
    return songKindValue;
  }

  /**
   * 曲名 / 歌手名看着像中文吗（只用来给"整首一句假名都没有"的歌词定性）。
   *
   * 判据直接用 core/cn-line.js 那套"简体特有字 / 中文标点"：日文歌的曲名基本不会是
   * 简体写法，中文歌的曲名几乎必然带一两个（`吹梦到西洲`、`黄诗扶`）。
   */
  function trackLooksChinese() {
    var t = "";
    try {
      var id = externalIdentity();
      if (id) t = String(id.title || "") + " " + (id.artists || []).join(" ");
    } catch (e) {
      t = "";
    }
    if (!t || RE_KANA_ANY.test(t)) return false;
    if (typeof WKCnLine === "undefined" || !WKCnLine.isChineseLine) return false;
    try {
      return !!WKCnLine.isChineseLine(t);
    } catch (e2) {
      return false;
    }
  }

  function computeSongKind() {
    if (!state.annotator || !state.annotator.findRegions) return "unknown";
    var regions = [];
    try {
      regions = state.annotator.findRegions("lyrics");
    } catch (e) {
      return "unknown";
    }
    if (!regions || !regions.length) return "unknown";
    var kana = 0;
    var cjk = 0;
    var cn = 0; // 有中文痕迹的纯汉字行（一个中文虚词也算）
    var cnStrong = 0; // 其中"明显是中文"的（中文特有字形 / 语气词 / 中文逗号 / 两个以上虚词）
    for (var i = 0; i < regions.length; i++) {
      if (fontSkipped(regions[i])) continue;
      var t = regionText(regions[i]);
      if (!t) continue;
      if (RE_KANA_ANY.test(t)) kana++;
      else if (/[\u4E00-\u9FFF]/.test(t)) {
        cjk++;
        if (typeof WKCnLine !== "undefined" && WKCnLine.isChineseLine) {
          if (WKCnLine.isChineseLine(t)) {
            cnStrong++;
            cn++;
          } else if (WKCnLine.hasChineseEvidence && WKCnLine.hasChineseEvidence(t)) cn++;
        }
      }
    }
    if (kana === 0) {
      if (cn > 0) return "zh"; // 一句假名都没有、还能认出中文行 = 中文歌
      /*
       * 一句假名都没有、正文又全是繁体汉字时（中文古风歌词就是这样：
       * `秋 毫濡沫欲綢繆 搦管相留`），正文里一个"简体特有字"都找不到。
       * 这时看**曲名 / 歌手**：中文歌的名字几乎必然带简体字（`吹梦到西洲` 的 梦、
       * `黄诗扶` 的 诗），拿来当判据。真机现象：整首被当成日语，注了一堆平假名
       * （用户报的「中文歌不是全用的片假名注音」）。
       */
      if (cjk > 0 && trackLooksChinese()) return "zh";
      if (cjk > 0) return "ja"; // 纯汉字没有假名（`東京` 这种）按日文处理
      return "unknown"; // 只有拉丁字母：交给逐行的西文逻辑
    }
    /*
     * 有假名不一定是日语歌：中文歌里可能夹着一两句日语（`ありがとう`、
     * `(ツンデレ・ガール 愛莉)` 这种）。中文味道的行**多于**假名行时按中文歌处理，
     * 那些纯汉字的中文行才不会拿日语读音去注（真机现象：`不用害怕` → ふようがい）。
     * 另外要求至少有一行是"明显中文"，免得一首日文歌里几句纯汉字（碰巧带 在 / 有）就翻过去。
     */
    if (cn >= 2 && cn >= kana && cnStrong >= 1) return "zh";
    return "ja"; // 有假名就是日文歌
  }

  /**
   * 这一行的汉字是不是每个都能用日语读出来（词典覆盖）。
   *
   * 干什么用：中文歌里夹的日语标题行（`(G・U・T・S雫)`）一个字的中文痕迹都没有，
   * 靠这个判 —— 日语词典能把 雫 读成 しずく，中文行 `那一些呼喊求助` 里的 喊 读不出来。
   */
  function japaneseReadable(line) {
    if (typeof WKFurigana === "undefined" || !WKFurigana.tokens) return false;
    if (!WKFurigana.ready || !WKFurigana.ready()) return false;
    /*
     * 一个汉字都没有的行（纯数字 / 纯西文 / 只有符号）不算"日语读得出"。
     * 下面那个循环要遍历行里的汉字段，一行没有汉字时一次都不进、直接 return true ——
     * 于是中文歌里的 `120km` 被当成日语行，数字被注上 ひゃくにじゅう
     * （用户报的「数字和物理单位都标上读音」）。数字 / 单位在中文行里就是原样，
     * 不该拿日语数词去读。
     */
    if (!/[\u4E00-\u9FFF\u3400-\u4DBF\u3005]/.test(line)) return false;
    var toks = null;
    try {
      toks = WKFurigana.tokens(line);
    } catch (e) {
      toks = null;
    }
    if (!toks || !toks.length) return false;
    var re = /[\u4E00-\u9FFF\u3400-\u4DBF\u3005]+/g;
    var m;
    while ((m = re.exec(line))) {
      var a = m.index;
      var b = a + m[0].length;
      var covered = false;
      for (var i = 0; i < toks.length; i++) {
        if (toks[i].start < b && a < toks[i].end) {
          covered = true;
          break;
        }
      }
      if (!covered) return false; // 有一个汉字读不出来：更像中文行
    }
    return true;
  }

  function lineLooksJapanese(line) {
    if (!line) return songKind() !== "zh" && songLooksJapanese();
    if (RE_KANA_ANY.test(line)) return true;
    /*
     * 整首是日语歌时，**没有假名的汉字行也按日语处理**。
     *
     * 真机：`無能無能無能` 被注成 ウ ネン ウ ネン（普通话），因为下面那条
     * "没有假名就先看是不是中文行" 在日语歌里也生效了 —— 可 `無能` 在日语里
     * 就是 むのう，同一句歌里到处都是假名（ワンパン / ラヴィラヴィチュウ）。
     * 中文行只在**整首不是日语歌**时才认（那种歌里夹中文行的问题另有测试守着）。
     */
    var kind0 = songKind();
    if (kind0 === "ja") {
      /*
       * 日语歌里没有假名的汉字行：默认按日语（`無能` 是 むのう）。
       *
       * 但**明显是中文**的行仍然让给中文（日语歌里夹的中文句子：`你的眼睛看见了`）。
       * 注意判据不能只看 isChineseLine —— `無能無能無能` 里 能 出现两次，
       * 那条"两个中文虚词"的规矩会把它当成中文行（真机现象：注成 ウ ネン）。
       * 所以要求"至少有一个字**单独**就能证认中文"（的 / 了 / 不 / 简体字 / 中文标点）。
       */
      if (typeof WKCnLine !== "undefined" && WKCnLine.isChineseLine && WKCnLine.isChineseLine(line)) {
        for (var ci = 0; ci < line.length; ci++) {
          if (WKCnLine.isChineseLine(line.charAt(ci))) return false;
        }
      }
      return true;
    }
    if (typeof WKCnLine !== "undefined" && WKCnLine.isChineseLine) {
      /*
       * 没有假名时先看"是不是中文行"。判据见 core/cn-line.js：
       * 中文特有字形 / 语气词 / 中文逗号 / 两个以上中文虚词。
       *
       * 全角冒号那一类**不算**中文证据：`通称：愛情対象年齢` 就是这么被整行注成
       * 普通话读音的（トンチェン / アイチン / ニェンリン）。
       */
      if (WKCnLine.isChineseLine(line)) return false;
    }
    var kind = songKind();
    if (kind === "zh") {
      /*
       * 中文歌里的纯汉字行：有一点中文味道（哪怕只有一个 的 / 不 / 在）就按中文；
       * 一点都没有、而日语词典能把这一行每个汉字都读出来 → 是夹进来的日语标题行
       * （`(G・U・T・S雫)` 的 雫 读 しずく）。
       */
      if (typeof WKCnLine !== "undefined" && WKCnLine.hasChineseEvidence && WKCnLine.hasChineseEvidence(line)) {
        return false;
      }
      return japaneseReadable(line);
    }
    return songLooksJapanese();
  }

  /**
   * 面板「自定义读音」的规则。
   *
   * 一行一条：`原句片段 => 词=读音`
   *   明日も君と歩く => 明日=あした
   *   解けない方程式 => 解=と
   *
   * 为什么必须带"作用范围"：同一个词在不同句子里读音就不一样
   * （解 と / かい / ほど、明日 あした / あす / みょうにち），
   * 所以**不做全局词表映射** —— 规则只在"这一行包含这段原文"时生效。
   */
  function parseFuriganaRules(text) {
    var rules = [];
    var lines = String(text == null ? "" : text).split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].replace(/^\s+/, "").replace(/\s+$/, "");
      if (!line || line.charAt(0) === "#") continue;
      var m = /^(.+?)\s*(?:=\s*>|→|->)\s*(.+)$/.exec(line);
      if (!m) continue; // 没有作用范围的规则直接忽略（免得又变成全局映射）
      var scope = m[1].replace(/\s+$/, "");
      var rest = /^([^=:\uFF1A\t]+)[=:\uFF1A\t]+(.+)$/.exec(m[2]);
      if (!scope || !rest) continue;
      var word = rest[1].replace(/\s+$/, "");
      var kana = rest[2].replace(/^\s+/, "").replace(/\s+$/, "");
      if (!word || !kana) continue;
      rules.push({ scope: scope, word: word, kana: kana });
    }
    return rules;
  }

  /**
   * 这一行按**位置**存的修正（就地编辑器写的）：[[起点, 底字, 读音], ...]
   *
   * 兼容老数据：1.13 之前存键用的是"区域整块文字"（RNP 里夹着罗马音、翻译、缩进），
   * 和现在用的原文对不上。这里退一步按"包含"找一遍，并把起点按前缀长度平移回去 ——
   * 用户改过的读音不该因为一次修 bug 全丢。
   */
  /**
   * 重置**这一首**的读音：清掉这一首各行「就地改的读音」，并清掉振假名缓存重扫。
   *
   * 只动这一首：键是整行原文，所以只删这些行的条目；别的歌、面板里的通用规则、
   * 大模型的缓存都不动（那些清起来要么误伤要么花钱）。
   */
  function resetSongReadings() {
    var regions = [];
    try {
      regions = state.annotator ? state.annotator.findRegions("lyrics") : [];
    } catch (e) {
      regions = [];
    }
    var lines = {};
    for (var i = 0; i < regions.length; i++) {
      var t = regionText(regions[i]);
      if (t) lines[t] = 1;
    }
    var spans = config.furiganaLineSpans || {};
    var fixes = config.furiganaLineFixes || {};
    var removed = 0;
    for (var k in lines) {
      if (!Object.prototype.hasOwnProperty.call(lines, k)) continue;
      if (Object.prototype.hasOwnProperty.call(spans, k)) {
        delete spans[k];
        removed++;
      }
      if (Object.prototype.hasOwnProperty.call(fixes, k)) {
        delete fixes[k];
        removed++;
      }
    }
    saveConfig();
    if (typeof WKFurigana !== "undefined" && WKFurigana.clearCache) WKFurigana.clearCache();
    rescan();
    notifyConfigUI();
    return removed;
  }

  /** 清洗一条 span 列表：空词 / 超长 / 位置对不上的都丢掉（坏数据会把整行弄花） */
  function sanitizeSpans(list, line) {
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var sp = list[i];
      if (!sp || sp.length < 2) continue;
      var at = typeof sp[0] === "number" ? sp[0] : parseInt(sp[0], 10);
      var word = String(sp[1] == null ? "" : sp[1]);
      var kana = String(sp[2] == null ? "" : sp[2]);
      if (!(at >= 0) || !word) continue;
      if (word.length > 12) continue; // 合并时算歪过就会存下一大段
      if (line.substr(at, word.length) !== word) continue;
      if (kana && !/[\u3041-\u3096\u30A1-\u30FA\u30FC]/.test(kana)) continue;
      out.push([at, word, kana]);
    }
    return out;
  }

  function lineSpans(line) {
    if (lineSpansCache.gen !== spansGen) lineSpansCache = { gen: spansGen, map: new Map() };
    if (lineSpansCache.map.has(line)) return lineSpansCache.map.get(line) || null;
    var got = computeLineSpans(line);
    if (lineSpansCache.map.size >= 300) lineSpansCache.map.clear();
    lineSpansCache.map.set(line, got || null);
    return got || null;
  }

  function computeLineSpans(line) {
    var map = config.furiganaLineSpans;
    if (!map || typeof map !== "object") return null;
    var list = map[line];
    if (list && list.length) {
      var clean = sanitizeSpans(list, line);
      if (clean && clean.length) return clean;
    }
    /*
     * 只认精确的行键。
     *
     * 以前这里还有一层"别的键包含这一行就把位置平移过来"的兜底，是给早期
     * "键里夹着罗马音 / 翻译"的旧格式准备的。旧的缓存数据已经由
     * purgeStaleInlineFixes 清过一次，现在新存的键就是整行原文；这层兜底
     * 只会在短行上误伤 —— `{ "愛してる": [[0,"愛","めぐみ"]] }` 会让另一行
     * 单独的 `愛` 也注成 めぐみ，而且 resetSongReadings 按精确键删还清不掉。
     */
    return null;
  }

  /**
   * 老版本的「就地改读音」是按词存的（`furiganaLineFixes[整行] = {词: 读音}`），
   * 改一处等于把这一行里所有同字都改了（真机现象：只想把 辛辛 改 からがら，
   * 结果两个 辛 全变）。启动时把它迁成按位置的写法：每个出现位置各存一条。
   */
  /**
   * 一次性清掉老版本留下的「就地改读音」缓存。
   *
   * 1.13 之前行文本的算法不一样（带罗马音 / 翻译 / 缩进），那些条目现在根本对不上任何一行；
   * 用户看到的是「这里为什么没注音」，而界面上又看不出来是旧数据挡住的。
   * 清一次就好（用 flag 记住），之后的修改一条都不动。
   */
  function purgeStaleInlineFixes() {
    var FLAG = "lyric-ruby.spans.purge2";
    try {
      if (typeof localStorage === "undefined") return;
      if (localStorage.getItem(FLAG)) return;
      localStorage.setItem(FLAG, "1");
    } catch (e) {
      return;
    }
    var had = 0;
    try {
      if (config.furiganaLineSpans && typeof config.furiganaLineSpans === "object") {
        for (var k in config.furiganaLineSpans) {
          if (Object.prototype.hasOwnProperty.call(config.furiganaLineSpans, k)) had++;
        }
      }
      if (config.furiganaLineFixes && typeof config.furiganaLineFixes === "object") {
        for (var k2 in config.furiganaLineFixes) {
          if (Object.prototype.hasOwnProperty.call(config.furiganaLineFixes, k2)) had++;
        }
      }
    } catch (e2) {
      had = 0;
    }
    if (!had) return;
    config.furiganaLineSpans = {};
    config.furiganaLineFixes = {};
    saveConfig();
    if (typeof WKFurigana !== "undefined" && WKFurigana.clearCache) WKFurigana.clearCache();
    log("清掉 " + had + " 条老版本留下的就地读音缓存（算法已经变了，那些条目对不上现在的行）");
  }

  function migrateLineFixes() {
    var old = config.furiganaLineFixes;
    if (!old || typeof old !== "object") return;
    var lines = [];
    for (var line in old) if (Object.prototype.hasOwnProperty.call(old, line)) lines.push(line);
    if (!lines.length) return;
    var spans = config.furiganaLineSpans;
    if (!spans || typeof spans !== "object") spans = config.furiganaLineSpans = {};
    for (var i = 0; i < lines.length; i++) {
      var text = lines[i];
      var words = old[text];
      var list = spans[text] || [];
      for (var w in words) {
        if (!Object.prototype.hasOwnProperty.call(words, w)) continue;
        var kana = String(words[w] == null ? "" : words[w]);
        var from = 0;
        while (w && from <= text.length - w.length) {
          var at = text.indexOf(w, from);
          if (at < 0) break;
          from = at + 1;
          // 空读音 = 留空，也要迁移（以前这里跳过了，老用户的留空全丢了）
          list.push([at, w, kana]);
        }
      }
      if (list.length) spans[text] = list;
    }
    config.furiganaLineFixes = {};
    saveConfig();
    if (typeof WKFurigana !== "undefined" && WKFurigana.clearCache) WKFurigana.clearCache();
  }

  /**
   * 括号读音（`謎(なぞ)る` / `舞台 (セカイ)`）在行文本里占的那几格。
   *
   * 这几格会被包进 `wk-hide` 藏起来，但**仍然属于行文本**（见 originalText）。
   * 就地改读音存的是"在行文本里的第几个字"，所以要能把它换算回"看得见的第几个字"。
   * 两类写法都要认：vendor 的紧贴写法（含 ・ 和数字）和上面的宽松写法（中间有空格）。
   */
  var RE_HIDE_PAREN = /([0-9\uFF10-\uFF19]*[\u3005\u3006\u3007\u4E00-\u9FFF\u3400-\u4DBF]+)[ \t\u3000]*[（(][ \t\u3000]*[\u3041-\u3096\u30A1-\u30FA\u30FC\u30FB]{1,20}[ \t\u3000]*[）)]/g;
  /** 行文本 -> 每个"看得见的字"在行文本里的下标（没有括号读音时返回 null） */
  function visibleIndexMap(line) {
    var hidden = [];
    var m;
    RE_HIDE_PAREN.lastIndex = 0;
    while ((m = RE_HIDE_PAREN.exec(line))) {
      var open = m[0].indexOf("（");
      if (open < 0) open = m[0].indexOf("(");
      if (open < 0) continue;
      var hs = m.index + open;
      hidden.push([hs, m.index + m[0].length]);
    }
    if (!hidden.length) return null;
    var vis = [];
    for (var i = 0; i < line.length; i++) {
      var hid = false;
      for (var h = 0; h < hidden.length; h++) {
        if (i >= hidden[h][0] && i < hidden[h][1]) {
          hid = true;
          break;
        }
      }
      if (!hid) vis.push(i);
    }
    return vis;
  }

  /**
   * 一次性修好"括号读音后面那几条"的位置（1.20 及以前存歪的）。
   *
   * 老版本的起始位置是数"看得见的字"数出来的，括号那截（`(なぞ)`）没算进去；
   * 于是 `オトで謎(なぞ)る星空の軌跡` 里切 軌跡 存成了 る=き / 星=せき ——
   * 整行往后错位（用户报的就是这个）。1.20 之前存的条目全是按这个歪口径算的
   * （1.20 启动时刚把更老的清过一次），所以把落在括号后面的条目整体换算回行坐标就行：
   * 底字按换算后的位置重新取，读音不动。
   */
  function repairParenSpans() {
    var FLAG = "lyric-ruby.spans.paren1";
    try {
      if (typeof localStorage === "undefined") return;
      if (localStorage.getItem(FLAG)) return;
      localStorage.setItem(FLAG, "1");
    } catch (e) {
      return;
    }
    var map = config.furiganaLineSpans;
    if (!map || typeof map !== "object") return;
    var changed = 0;
    for (var line in map) {
      if (!Object.prototype.hasOwnProperty.call(map, line)) continue;
      var list = map[line];
      if (!list || !list.length) continue;
      var vis = visibleIndexMap(line);
      if (!vis) continue;
      var next = [];
      var touched = false;
      for (var i = 0; i < list.length; i++) {
        var sp = list[i];
        if (!sp) continue;
        var at = typeof sp[0] === "number" ? sp[0] : parseInt(sp[0], 10);
        var word = String(sp[1] == null ? "" : sp[1]);
        var kana = sp[2] == null ? "" : String(sp[2]);
        if (!(at >= 0) || !word || at >= vis.length) {
          next.push(sp);
          continue;
        }
        var lineAt = vis[at];
        if (lineAt === at) {
          next.push(sp); // 括号前面的条目位置本来就对
          continue;
        }
        var fixedWord = line.substr(lineAt, word.length);
        if (fixedWord.length !== word.length) {
          next.push(sp);
          continue;
        }
        next.push([lineAt, fixedWord, kana]);
        touched = true;
        changed++;
      }
      if (!touched) continue;
      next.sort(function (a, b) {
        return a[0] - b[0];
      });
      map[line] = next;
    }
    if (!changed) return;
    saveConfig();
    if (typeof WKFurigana !== "undefined" && WKFurigana.clearCache) WKFurigana.clearCache();
    log("修好 " + changed + " 条被括号读音挤歪的就地读音（括号那截以前没算进位置）");
  }

  /*
   * 问模型"这个汉字读什么"时只给**这一句**。
   *
   * 以前还拼上一句 / 下一句当上下文，想提高准确率，实际反而更差：邻句里的
   * 汉字（上一句的 上々）会把这一句的 上 带成 じょうじょう。句子本身就是
   * 它自己最好的语境，多给的只有噪音 —— 所以整首行列表 / 前后句那套都删了。
   */

  /*
   * 「这一行该用哪些修正」的缓存。
   *
   * furiganaFixes 会被**每个文本节点**问一次（逐字歌词一行十几个节点、每轮扫描都问），
   * 而它里面要解析一遍规则文本、还要把这一段拿去问模型的候选读音 —— 同一个节点
   * 每 40ms 重算一遍纯属浪费。键是"整行 + 这一段"，只在同一轮 pass 内有效
   * （fixesPassGen 每轮 +1），所以模型答案回来、规则改了，下一轮就是新的。
   */
  var fixesPassGen = 0;
  var fixesCache = { gen: -1, map: new Map() };

  /** 这一行该用哪些修正：手填规则（按作用范围匹配） + 模型给过的（按 词+这句 缓存） */
  function furiganaFixes(line, text, host) {
    var cacheKey = line + "\u0001" + text;
    if (fixesCache.gen !== fixesPassGen) {
      fixesCache.gen = fixesPassGen;
      fixesCache.map.clear();
    }
    if (fixesCache.map.has(cacheKey)) return fixesCache.map.get(cacheKey);
    var computed = furiganaFixesUncached(line, text, host);
    if (fixesCache.map.size > 4000) fixesCache.map.clear();
    fixesCache.map.set(cacheKey, computed);
    return computed;
  }

  function furiganaFixesUncached(line, text, host) {
    var fixes = {};
    /*
     * 最高优先级：用户在歌词界面里就地改的（双击注音改的那份）。
     *
     * 两套存法都认：
     *   - `furiganaLineSpans[整行] = [[起点, 底字, 读音], ...]`（现在用的，按位置 ——
     *     同一个字在一行里出现两次时只改点中的那一个）；
     *   - `furiganaLineFixes[整行] = {词: 读音}`（老版本，按词 —— 改一处整行同字全改，
     *     启动时已经迁成上面那套，这里留着只是兜底）。
     */
    var inline = config.furiganaLineFixes;
    if (inline && typeof inline === "object" && Object.prototype.hasOwnProperty.call(inline, line)) {
      var mine = inline[line];
      for (var k0 in mine) if (Object.prototype.hasOwnProperty.call(mine, k0)) fixes[k0] = mine[k0];
    }
    var rules = parseFuriganaRules(config.furiganaOverrides);
    for (var i = 0; i < rules.length; i++) {
      if (line.indexOf(rules[i].scope) < 0) continue;
      fixes[rules[i].word] = rules[i].kana;
    }
    return fixes;
  }

  /*
   * 音译行也按"宿主"缓存一轮 pass 的结果：逐字歌词里同一行的十几个节点
   * 都要往上爬三层找一次 `-romaji` 兄弟节点，纯属重复劳动。
   */
  var romajiCache = { gen: -1, map: new WeakMap() };

  /**
   * 整行切词时"从哪个元素往上找音译层"。
   *
   * `romajiOf(host)` 是从 host 的**父元素**的子节点里找 `-romaji` 那一层的
   * （逐字层是 line > karaoke > word > span，音译是 line > -romaji）。
   * 整行改写交给它的 host 是"区域"自己（rnp-lyrics-line），音译层就在它**里面**，
   * 从区域往上找永远找不到 —— 于是音译兜底（读不出的汉字用页面音译补读音）整条失效。
   * 所以先钻到"原文"那一层（音译层和它是兄弟）。
   */
  function lineTokenHost(region) {
    if (!region || region.nodeType !== 1) return region;
    var kids = region.children || [];
    var i;
    var el;
    for (i = 0; i < kids.length; i++) {
      el = kids[i];
      if (fontSkipped(el)) continue;
      var own = ownText(el);
      if (own && own.replace(/\s+/g, "")) return el;
    }
    /*
     * 逐字歌词（RNP）：区域是 `div.rnp-lyrics-line`，原文层 `-karaoke` 里
     * 文字全在更深的词格里，ownText 看不见 —— 以前这里直接返回区域自己，
     * 而 `romajiOf(区域)` 只往**父节点**找兄弟，标题里的 `-romaji` 是区域的
     * 子元素，于是逐字行的"音译兜底"整条失效（读不出的汉字一直空着）。
     * 再按"这一层下面有没有原文文字"找一次，找到原文层，音译层就成了它的兄弟。
     */
    for (i = 0; i < kids.length; i++) {
      el = kids[i];
      if (fontSkipped(el)) continue;
      var nested = "";
      try {
        nested = originalText(el);
      } catch (eNested) {
        nested = "";
      }
      if (nested && nested.replace(/\s+/g, "")) return el;
    }
    return region;
  }

  /** 同一条歌词的音译层（RNP / NCM 都可能把罗马音放在兄弟节点里） */
  function romajiOf(host) {
    if (!host || typeof host !== "object") return "";
    if (romajiCache.gen !== fixesPassGen) {
      romajiCache.gen = fixesPassGen;
      romajiCache.map = new WeakMap();
    }
    if (romajiCache.map.has(host)) return romajiCache.map.get(host);
    var got = romajiOfUncached(host);
    romajiCache.map.set(host, got);
    return got;
  }

  function romajiOfUncached(host) {
    var box = host && host.parentNode;
    /*
     * 三级：逐字层是 `line > karaoke > word > span`，音译是 `line > -romaji`，
     * 从 span 往上要爬三层才看得到（少一层就"逐字模式下音译兜底失效"）。
     */
    for (var depth = 0; box && depth < 3; depth++) {
      var kids = box.children || [];
      for (var i = 0; i < kids.length; i++) {
        var el = kids[i];
        if (el === host) continue;
        var cn = typeof el.className === "string" ? el.className : "";
        if (/romaji|romanized/i.test(cn)) return el.textContent || "";
      }
      box = box.parentNode;
    }
    return "";
  }

  // ------------------------------------------------------------ 外部网站读音（UtaTen）

  /*
   * 外部网站默认关，第一次开要在面板里确认（歌词 / 读音的著作权属于权利人及相应网站，
   * 以程序方式获取可能违反网站的使用条款，仅限个人学习）。确认后按"歌名 + 歌手"查
   * UtaTen，歌词页里的振假名缓存在 localStorage，按行对齐当前歌词；对不上的行照旧
   * 用词典 / 音译 / 大模型。网站请求走 utaten.com 的隐形 iframe（站点要求 Referer，
   * 跨域 fetch 也会被 CORS 拦住）。
   */
  var EXTERNAL_CACHE_KEY = "lyric-ruby.external.v1";
  var externalState = { key: null, index: null, status: "", loading: false, url: "", skipFile: false };

  function externalEnabled() {
    return config.externalUtaten === true && config.externalConsent === true;
  }

  /** 歌名附注（feat./cover/remix/翻唱）先清掉，搜索命中率高很多 */
  function cleanExternalTitle(title) {
    var s = String(title == null ? "" : title);
    s = s.replace(/[\(（\[【][^\)）\]】]*(?:feat|ft|cover|remix|翻唱|カバー|アレンジ)[^\)）\]】]*[\)）\]】]/gi, "");
    s = s.replace(/\s+(?:feat|ft)\.?\s+.*$/i, "");
    s = s.replace(/\s*[-–—]\s*(?:cover|remix|翻唱|カバー).*$/i, "");
    return s.replace(/\s+/g, " ").replace(/^\s+|\s+$/g, "");
  }

  /** 从网易云的 Redux store 取当前曲目（class 名会变，store 结构不会） */
  function looksLikeStore(o) {
    return !!(o && typeof o === "object" && typeof o.getState === "function" && typeof o.dispatch === "function");
  }
  function storeIn(value, depth) {
    if (!value || typeof value !== "object" || depth > 2) return null;
    if (looksLikeStore(value)) return value;
    if (looksLikeStore(value.store)) return value.store;
    var keys = ["value", "_currentValue", "stores"];
    for (var i = 0; i < keys.length; i++) {
      var s = storeIn(value[keys[i]], depth + 1);
      if (s) return s;
    }
    return null;
  }
  var externalStoreCache = null;
  var externalStoreTriedAt = 0;
  function findReduxStore() {
    if (externalStoreCache) return externalStoreCache;
    /*
     * 找不到就别每一轮再翻一遍：React fiber 树走一遍是几千个节点，
     * 每轮 pass 都翻（歌词滚动时一秒几十轮）就是实打实的卡顿。
     * 十秒内只试一次；找到了就一直用缓存。
     */
    var now = Date.now();
    if (externalStoreTriedAt && now - externalStoreTriedAt < 10000) return null;
    externalStoreTriedAt = now;
    try {
      var sels = ["#root", "#portal_root", "body"];
      for (var i = 0; i < sels.length; i++) {
        var el = document.querySelector(sels[i]);
        if (!el) continue;
        var key = null;
        var keys = Object.keys(el);
        for (var k = 0; k < keys.length; k++) {
          if (keys[k].indexOf("__reactContainer$") === 0 || keys[k].indexOf("__reactFiber$") === 0) {
            key = keys[k];
            break;
          }
        }
        var fiber = key ? el[key] : null;
        if (!fiber && el._reactRootContainer && el._reactRootContainer._internalRoot) fiber = el._reactRootContainer._internalRoot.current;
        if (!fiber) continue;
        var queue = [fiber];
        // Set 查重是 O(1)；用数组 indexOf 的话 2 万个节点就是 4 亿次比较（真卡在这里）
        var seen = typeof Set === "function" ? new Set() : null;
        var seenList = seen ? null : [];
        var budget = 8000;
        var head = 0;
        while (head < queue.length && budget-- > 0) {
          var f = queue[head++];
          if (!f) continue;
          if (seen) {
            if (seen.has(f)) continue;
            seen.add(f);
          } else {
            if (seenList.indexOf(f) >= 0) continue;
            seenList.push(f);
          }
          var st = storeIn(f.memoizedProps, 0) || storeIn(f.memoizedState, 0);
          if (st) {
            externalStoreCache = st;
            return st;
          }
          if (f.child) queue.push(f.child);
          if (f.sibling) queue.push(f.sibling);
        }
      }
    } catch (e) {
      /* 老版本没有 React fiber，退回 DOM / 详情接口 */
    }
    return null;
  }

  /** 播放栏标题 / 歌手的可见原文（跳过注音的 <rt> 和音译 / 翻译层） */
  function playbarText(el) {
    if (!el) return "";
    var s = "";
    try {
      s = originalText(el);
    } catch (e) {
      s = String(el.textContent || "");
    }
    return String(s == null ? "" : s).replace(/^\s+|\s+$/g, "");
  }

  /** 当前歌曲：曲目 id + 歌名 + 歌手（store / 测试替身 / 播放栏 / 页面标题） */
  function externalIdentity() {
    var override = typeof window !== "undefined" ? window.__WK_TRACK__ : null;
    if (override && (override.id || override.title)) {
      return {
        id: override.id ? String(override.id) : "",
        title: String(override.title || ""),
        artists: override.artists || (override.artist ? [override.artist] : []),
      };
    }
    try {
      var store = findReduxStore();
      if (store) {
        var root = store.getState();
        var p = root && root.playing;
        if (p) {
          var id = p.resourceTrackId || p.trackId || (p.playingTrack && (p.playingTrack.id || p.playingTrack.trackId));
          var list = [p.curTrack, p.playingTrack, p.track, p.resourceTrack];
          for (var i = 0; i < list.length; i++) {
            var t = list[i];
            if (!t || !t.name || String(t.id || t.trackId) !== String(id)) continue;
            var artists = [];
            var src = t.ar || t.artists || [];
            for (var j = 0; j < src.length; j++) if (src[j] && src[j].name) artists.push(src[j].name);
            return { id: id ? String(id) : "", title: String(t.name), artists: artists };
          }
          if (id) return { id: String(id), title: "", artists: [] };
        }
      }
    } catch (eStore) {
      externalStoreCache = null;
    }
    var title = "";
    var artist = "";
    try {
      var n = document.querySelector(".m-playbar .words .name a, .m-playbar .words .name");
      var b = document.querySelector(".m-playbar .words .by a, .m-playbar .words .by");
      /*
       * 不能直接读 textContent：播放栏标题也会被我们注音，textContent 里会多出
       * <rt> 的假名（`泡沫の夢` → `泡沫の夢うたかた…`），标题一变 externalKeyOf
       * 就变了，于是每一次注音都被当成"换歌"：清索引、作废在途请求、重新搜索，
       * 而且搜的还是带假名的标题，通常搜不到。
       */
      if (n) title = playbarText(n);
      if (b) artist = playbarText(b);
    } catch (e) {
      title = "";
    }
    if (!title) {
      try {
        var t2 = String(document.title || "").replace(/\s*[-–—]\s*网易云音乐.*$/, "");
        var parts = t2.split(/\s+[-–—]\s+/);
        if (parts.length >= 2) {
          title = parts[0];
          if (!artist) artist = parts[1];
        }
      } catch (e2) {
        title = "";
      }
    }
    return { id: "", title: title, artists: artist ? [artist] : [] };
  }

  function externalKeyOf(id) {
    if (id.id) return "id:" + String(id.id);
    return String(id.title || "") + "\u0000" + (id.artists || []).join("/");
  }

  /*
   * 早期版本把整首网站歌词存在 localStorage 的 `lyric-ruby.external.v1` 里（最多 8 首）。
   * 现在读音一律按"每首歌一个 JSON 文件"缓存在 lyrics/jp-furigana 下，那份短缓存没用了 ——
   * 只在启动时清一次（用户要求把这些没用上的旧缓存清干净）。
   */
  var LEGACY_CACHE_PURGE_FLAG = "lyric-ruby.cache.purge1";

  /**
   * 清掉早期版本留下的外部读音缓存（用户要求）。
   *
   *   ① localStorage 的 `lyric-ruby.external.v1`：文件缓存之前用的短缓存，整首歌词
   *      塞在 localStorage 里，现在只读 ② 的那些文件；
   *   ② `<数据目录>/lyrics/lyric-ruby/`：老目录。里面有的歌新目录里还没有，
   *      所以先搬到 `lyrics/jp-furigana/` 再删，搬不动就留着（下次再试）。
   *
   * 只碰 `*.json`，别的文件一概不动。
   */
  function purgeLegacyCache() {
    var result = { ls: false, moved: 0, removed: 0 };
    try {
      if (typeof localStorage !== "undefined" && localStorage.getItem(EXTERNAL_CACHE_KEY)) {
        localStorage.removeItem(EXTERNAL_CACHE_KEY);
        result.ls = true;
      }
    } catch (e) {
      /* localStorage 不可用就算了 */
    }
    var fs0 = fsApi();
    var legacy = legacyCacheDir();
    if (!fs0 || !legacy || typeof fs0.readDir !== "function") return Promise.resolve(result);
    /*
     * readDir 在有些环境里是同步抛异常的（目录不存在 / 权限）：一定要包成 reject，
     * 否则这个"清理旧缓存"的启动任务会把整个初始化一起炸掉。
     */
    var listing;
    try {
      listing = Promise.resolve(fs0.readDir(legacy));
    } catch (eRead) {
      return Promise.resolve(result);
    }
    return listing.then(
      function (names) {
        var jobs = [];
        for (var i = 0; i < (names || []).length; i++) {
          var n = String(names[i]).replace(/^.*[\\/]/, "");
          if (!/^\d+\.json$/.test(n)) continue;
          jobs.push(migrateLegacyFile(n.replace(/\.json$/, ""), legacy, result));
        }
        return Promise.all(jobs).then(function () {
          return result;
        });
      },
      function () {
        return result; // 老目录不存在（多数机器都是这样）
      }
    );
  }

  /** 老目录里的单个文件：能读就写进新目录，然后删掉老文件 */
  function migrateLegacyFile(id, legacyDir, result) {
    var from = legacyDir + "/" + String(id) + ".json";
    return readSongFile(id)
      .then(function (rec) {
        if (!rec) return false;
        return writeSongFile(id, rec).then(function () {
          result.moved++;
          return true;
        });
      })
      .then(function () {
        return fsRemove(from).then(
          function () {
            result.removed++;
          },
          function () {}
        );
      })
      .then(
        function () {},
        function () {}
      );
  }

  /** 启动时清一次（带标记，避免每次启动都扫目录） */
  function purgeLegacyCacheOnce() {
    try {
      if (typeof localStorage === "undefined") return;
      if (localStorage.getItem(LEGACY_CACHE_PURGE_FLAG)) return;
      localStorage.setItem(LEGACY_CACHE_PURGE_FLAG, "1");
    } catch (e) {
      return;
    }
    /*
     * 这个任务是"顺手清一清"，任何异常都不许冒泡到初始化 ——
     * 之前 fs.readDir 同步抛 ENOENT 时，整个插件初始化跟着失败（真机就是"注音全没了"）。
     */
    try {
      purgeLegacyCache().then(
        function (r) {
          if (r.moved || r.removed || r.ls) {
            log(
              "清掉旧版外部读音缓存：本地存储 " + (r.ls ? "1 份" : "无") +
                "、老目录搬过来 " + r.moved + " 首、删除 " + r.removed + " 个文件"
            );
          }
        },
        function () {}
      );
    } catch (ePurge) {
      /* 清理失败不影响注音 */
    }
  }

  function refreshExternalUI() {
    try {
      var el = document.querySelector('[data-v="extStatus"]');
      if (el) {
        if (!config.externalUtaten) el.textContent = "未启用";
        else if (externalState.loading) el.textContent = externalState.status || "正在获取…";
        else el.textContent = externalState.status || (externalState.index ? "已获取" : "等待获取");
      }
    } catch (e) {
      /* 面板没开 */
    }
    try {
      if (state.rnpPanel && state.rnpPanel.refresh) state.rnpPanel.refresh();
    } catch (e2) {
      /* RNP 面板没挂 */
    }
  }

  /** 把一条网站记录挂到当前歌词上（缓存命中 / 刚获取都走这里） */
  function applyExternalRecord(rec, key, note) {
    if (typeof WKExternal === "undefined") return false;
    var built = null;
    try {
      built = WKExternal.buildIndex(rec);
    } catch (e) {
      built = null;
    }
    if (!built || !built.count) {
      externalState.status = "网站歌词解析失败";
      refreshExternalUI();
      return false;
    }
    externalState.key = key;
    externalState.index = built;
    externalState.url = String((rec && rec.url) || "");
    externalState.status = note + " · " + built.count + " 行";
    try {
      if (typeof WKFurigana !== "undefined" && WKFurigana.clearCache) WKFurigana.clearCache();
    } catch (e2) {
      /* 缓存清不掉就下一轮再说 */
    }
    refreshExternalUI();
    try {
      /*
       * 不能在 pass() 里直接 rescan（会递归）：延迟到这一轮扫描结束后再 restore + 重扫。
       * 只 schedule(0) 不够 —— 已经有注音的行会被当成"注过、没变"跳过，网站读音换不上去。
       */
      setTimeout(function () {
        try {
          rescan();
        } catch (eR) {
          /* 扫描还没起来 */
        }
      }, 0);
    } catch (e3) {
      /* 定时器都排不上就算了 */
    }
    return true;
  }

  /**
   * 从网站的隐形 iframe 里取 HTML（站点要求 Referer；跨域 fetch 会被 CORS 拦）。
   *
   * 两家的来源页必须是**各自的域名**：拿 utaten.com 的 iframe 去 fetch uta-net.com
   * 是跨域，必被拦；所以按目标地址选 origin。
   */
  function fetchExternalHtml(url) {
    if (typeof WKExternal === "undefined" || !WKExternal.allowedURL(url)) {
      return Promise.reject(new Error("只允许访问 UtaTen / Uta-net"));
    }
    var override = typeof window !== "undefined" ? window.__WK_EXTERNAL_FETCH__ : null;
    if (typeof override === "function") return Promise.resolve(override(url));
    var origin = /uta-net\.com/i.test(String(url)) ? "https://www.uta-net.com" : "https://utaten.com";
    return new Promise(function (resolve, reject) {
      var frame = null;
      var timer = null;
      var done = false;
      function finish(err, html) {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        if (frame) {
          frame.onload = null;
          frame.onerror = null;
          if (frame.parentNode) frame.parentNode.removeChild(frame);
        }
        if (err) reject(err);
        else resolve(html);
      }
      timer = setTimeout(function () {
        finish(new Error("请求超时"));
      }, 25000);
      try {
        frame = document.createElement("iframe");
        frame.setAttribute("sandbox", "allow-same-origin");
        frame.setAttribute("aria-hidden", "true");
        frame.style.display = "none";
        frame.onload = function () {
          try {
            var win = frame.contentWindow;
            if (!win || !win.location || win.location.origin !== origin) {
              finish(new Error("网站来源页没有加载"));
              return;
            }
            win
              .fetch(url, { credentials: "omit", referrer: origin + "/", referrerPolicy: "origin", cache: "no-store" })
              .then(function (r) {
                if (!r.ok) throw new Error("HTTP " + r.status);
                return r.text();
              })
              .then(function (html) {
                finish(null, html);
              }, function (err) {
                finish(err || new Error("请求失败"));
              });
          } catch (e) {
            finish(e);
          }
        };
        frame.onerror = function () {
          finish(new Error("网站来源页没有加载"));
        };
        frame.src = origin + "/robots.txt";
        (document.body || document.documentElement).appendChild(frame);
      } catch (e2) {
        finish(e2);
      }
    });
  }

  /** 歌曲详情接口：store 里没带歌名时兜底 */
  function fetchTrackInfo(id) {
    var url =
      "https://music.163.com/api/song/detail/?id=" + encodeURIComponent(id) + "&ids=" + encodeURIComponent("[" + id + "]");
    return fetch(url, { credentials: "omit" }).then(
      function (r) {
        if (!r.ok) throw new Error("歌曲信息 HTTP " + r.status);
        return r.json();
      }
    ).then(function (data) {
      var songs = (data && data.songs) || [];
      for (var i = 0; i < songs.length; i++) {
        if (String(songs[i].id) !== String(id)) continue;
        var s = songs[i];
        var artists = [];
        var list = s.ar || s.artists || [];
        for (var j = 0; j < list.length; j++) if (list[j] && list[j].name) artists.push(list[j].name);
        return { title: s.name || "", artists: artists };
      }
      throw new Error("歌曲详情里没有这一首");
    });
  }

  function externalSearchOnce(url, title, artists, provider) {
    return fetchExternalHtml(url)
      .then(function (html) {
        return WKExternal.parseSearch(html, provider);
      })
      .then(function (candidates) {
        for (var i = 0; i < artists.length; i++) {
          var hit = WKExternal.pick(candidates, title, artists[i]);
          if (hit) return hit;
        }
        // 只按歌名搜：同名结果唯一才收，避免套错版本
        var same = [];
        for (var j = 0; j < candidates.length; j++) {
          if (WKExternal.keyOf(candidates[j].title) === WKExternal.keyOf(title)) same.push(candidates[j]);
        }
        return same.length === 1 ? same[0] : null;
      });
  }

  /** 一个来源的完整流程：搜索页 -> 候选 -> 歌词页 -> 解析 */
  function tryProvider(provider, urls, at, title, artists) {
    var name = provider === "utanet" ? "Uta-net" : "UtaTen";
    if (at >= urls.length) return Promise.reject(new Error(name + " 没找到匹配的歌曲"));
    return externalSearchOnce(urls[at], title, artists, provider).then(function (hit) {
      if (!hit) return tryProvider(provider, urls, at + 1, title, artists);
      return fetchExternalHtml(hit.url).then(function (html) {
        return provider === "utanet"
          ? WKExternal.parseUtanet(html, hit.url, hit)
          : WKExternal.parseLyric(html, hit.url);
      });
    });
  }

  /** 按配置的来源顺序依次试：自动 = 先 UtaTen，失败再 Uta-net */
  function externalProviders() {
    var want = config.externalProvider;
    if (want === "utaten") return ["utaten"];
    if (want === "utanet") return ["utanet"];
    return ["utaten", "utanet"];
  }

  function tryExternalSearch(clean, artists) {
    var providers = externalProviders();
    var at = 0;
    function next() {
      if (at >= providers.length) return Promise.reject(new Error("两个网站都没找到匹配的歌曲"));
      var provider = providers[at++];
      var urls = [];
      if (provider === "utanet") {
        // Uta-net 的搜索页只认歌名，歌手在候选里核对
        var one = WKExternal.searchURL(clean, "", "utanet");
        if (one) urls.push(one);
      } else {
        for (var i = 0; i < artists.length; i++) {
          var u = WKExternal.searchURL(clean, artists[i]);
          if (u && urls.indexOf(u) < 0) urls.push(u);
        }
        var titleOnly = WKExternal.searchURL(clean, "");
        if (titleOnly && urls.indexOf(titleOnly) < 0) urls.push(titleOnly);
      }
      if (!urls.length) return next();
      externalState.status = "正在查询 " + (provider === "utanet" ? "Uta-net" : "UtaTen") + "…";
      refreshExternalUI();
      return tryProvider(provider, urls, 0, clean, artists).then(null, function (err) {
        externalState.status = (provider === "utanet" ? "Uta-net" : "UtaTen") + "：" + String((err && err.message) || err);
        refreshExternalUI();
        return next();
      });
    }
    return next();
  }

  // ------------------------------------------------------------ 每首歌的 JSON 缓存
  /*
   * 格式和目录都跟上游 jp-furigana 一致，两个插件可以共用同一份缓存：
   *   <BetterNCM 数据目录>/lyrics/jp-furigana/<歌曲ID>.json
   *   { schema:1, songId, fetchedAt:"ISO", provider:"utaten"|"utanet", url, title, artists, lines }
   *     UtaTen 的行：{ text, segments:[{ text, rt? }] }
   *     Uta-net 的行：{ text, romaji }
   * 读到上游文件里带的 `userEdits` / `manualSource` 时原样保留（我们不用，但别给人家删了）。
   * 老版本我们自己写在 `lyrics/lyric-ruby/` 下的文件也认，读取时会一起找。
   *
   * 为什么还要 localStorage：文件读写是异步的（betterncm.fs），有些环境干脆没有 fs；
   * localStorage 那份是"当场就能用"的短缓存，文件那份是长期缓存。
   */
  function dataRoot() {
    var base = "";
    try {
      if (typeof plugin !== "undefined" && plugin && plugin.pluginPath) base = String(plugin.pluginPath);
    } catch (e) {
      base = "";
    }
    base = base.replace(/[\\/]+$/, "");
    // 插件目录形如 <数据目录>/plugins_runtime/<slug>；退一级就是数据目录
    var m = base.match(/^(.*)[\\/](?:plugins_runtime|plugins)[\\/][^\\/]+$/i);
    return m ? m[1] : base;
  }

  function externalCacheDir() {
    var custom = String(config.externalCacheDir == null ? "" : config.externalCacheDir).replace(/^\s+|\s+$/g, "");
    if (custom) return custom.replace(/[\\/]+$/, "");
    var root = dataRoot();
    return root + "/lyrics/jp-furigana";
  }

  /** 老版本我们自己的目录（只读兼容，新写入一律走 jp-furigana 目录） */
  function legacyCacheDir() {
    var custom = String(config.externalCacheDir == null ? "" : config.externalCacheDir).replace(/^\s+|\s+$/g, "");
    if (custom) return "";
    return dataRoot() + "/lyrics/lyric-ruby";
  }

  function songFilePath(id) {
    return externalCacheDir() + "/" + String(id) + ".json";
  }

  /** 这首歌可能存在的文件（新目录优先，老目录兜底） */
  function songFilePaths(id) {
    var out = [songFilePath(id)];
    var legacy = legacyCacheDir();
    if (legacy) {
      var p = legacy + "/" + String(id) + ".json";
      if (p !== out[0]) out.push(p);
    }
    return out;
  }

  function fsApi() {
    try {
      if (typeof betterncm !== "undefined" && betterncm && betterncm.fs) return betterncm.fs;
    } catch (e) {
      /* 没有 fs 就算了 */
    }
    return null;
  }

  /*
   * 文件接口：**一律包成 Promise.reject**。
   * 有些环境的 fs 是同步抛异常的（同步实现 / 权限错误），直接 return Promise.resolve(fn())
   * 会把异常抛到调用栈上 —— 注音那一趟里"读缓存失败"就变成整轮扫描崩掉
   * （真机轨迹：扫描异常 ENOENT，后面整首歌不注音）。
   */
  function fsReadText(path) {
    var fs0 = fsApi();
    if (!fs0) return Promise.reject(new Error("没有文件接口"));
    try {
      if (typeof fs0.readFileText === "function") return Promise.resolve(fs0.readFileText(path));
      if (typeof fs0.readFile === "function") {
        return Promise.resolve(fs0.readFile(path)).then(function (data) {
          if (typeof data === "string") return data;
          if (data && typeof data.text === "function") return data.text();
          if (data && typeof data.arrayBuffer === "function") {
            return data.arrayBuffer().then(function (ab) {
              return new TextDecoder("utf-8").decode(ab);
            });
          }
          return String(data || "");
        });
      }
    } catch (e) {
      return Promise.reject(e);
    }
    return Promise.reject(new Error("没有读文件的接口"));
  }

  function fsWriteText(path, text) {
    var fs0 = fsApi();
    if (!fs0) return Promise.reject(new Error("没有文件接口"));
    try {
      if (typeof fs0.writeFileText === "function") return Promise.resolve(fs0.writeFileText(path, text));
      if (typeof fs0.writeFile === "function") return Promise.resolve(fs0.writeFile(path, text));
    } catch (e) {
      return Promise.reject(e);
    }
    return Promise.reject(new Error("没有写文件的接口"));
  }

  function fsRemove(path) {
    var fs0 = fsApi();
    try {
      if (fs0 && typeof fs0.remove === "function") return Promise.resolve(fs0.remove(path));
    } catch (e) {
      /* 换一个入口再试 */
    }
    try {
      if (typeof betterncm_native !== "undefined" && betterncm_native.fs && typeof betterncm_native.fs.remove === "function") {
        return Promise.resolve(betterncm_native.fs.remove(path));
      }
    } catch (e2) {
      /* 两个都没有 */
    }
    return Promise.reject(new Error("没有删除文件的接口"));
  }

  function validSongFile(record, id) {
    if (!record || typeof record !== "object") return false;
    if (record.schema !== 1) return false;
    if (String(record.songId) !== String(id)) return false;
    if (record.provider !== "utaten" && record.provider !== "utanet") return false;
    if (!WKExternal.allowedURL(record.url)) return false;
    if (!record.lines || !record.lines.length) return false;
    return true;
  }

  /** 读这首歌的 JSON（先找新目录 / 再找老目录；没有或坏了返回 null） */
  function readSongFile(id) {
    if (!id) return Promise.resolve(null);
    var paths = songFilePaths(id);
    function attempt(at) {
      if (at >= paths.length) return Promise.resolve(null);
      return fsReadText(paths[at]).then(
        function (text) {
          var rec = null;
          try {
            rec = JSON.parse(String(text || ""));
          } catch (e) {
            rec = null;
          }
          if (validSongFile(rec, id)) return rec;
          return attempt(at + 1);
        },
        function () {
          return attempt(at + 1);
        }
      );
    }
    return attempt(0);
  }

  /**
   * 写这首歌的 JSON。格式按 jp-furigana 的：`fetchedAt` 是 ISO 字符串；
   * 已有文件里的 `userEdits` / `manualSource` 原样带过去，不丢人家的修改。
   */
  function writeSongFile(id, rec) {
    if (!id) return Promise.resolve(false);
    var data = {
      schema: 1,
      /*
       * 解析器版本：2 = 认片假名读音（UtaTen 有 `午前一時 = エーエムワンオクロック`
       * 这种片假名注音，1 版的解析把它整条丢掉，缓存里就只剩没有读音的底字）。
       * 读到没有这个字段的旧文件时会在后台重抓一次（见 refreshExternal）。
       */
      parser: 2,
      songId: String(id),
      fetchedAt: new Date().toISOString(),
      provider: rec.provider === "utanet" ? "utanet" : "utaten",
      url: rec.url || "",
      title: rec.title || "",
      artists: rec.artists || [],
      lines: rec.lines || [],
    };
    return readSongFile(id).then(function (old) {
      if (old) {
        if (old.userEdits !== undefined) data.userEdits = old.userEdits;
      }
      if (rec.manualSource) data.manualSource = rec.manualSource;
      else if (old && old.manualSource !== undefined) data.manualSource = old.manualSource;
      return fsWriteText(songFilePath(id), JSON.stringify(data, null, 1)).then(
        function () {
          return true;
        },
        function () {
          return false;
        }
      );
    });
  }

  /** 缓存里有哪些歌（给「本地歌词」管理用） */
  function listSongFiles() {
    var dir = externalCacheDir();
    var fs0 = fsApi();
    if (fs0 && typeof fs0.readDir === "function") {
      /*
       * readDir 在有的环境里是**同步抛**的（目录还没建 / 没权限）：不包起来，
       * 设置面板末尾刷新列表那一下就会把整个面板构建打断（purgeLegacyCache
       * 那边早就包过了，这里漏了）。
       */
      var listing;
      try {
        listing = Promise.resolve(fs0.readDir(dir));
      } catch (eRead) {
        return Promise.resolve([]);
      }
      return listing.then(
        function (names) {
          var out = [];
          for (var i = 0; i < (names || []).length; i++) {
            var n = String(names[i]).replace(/^.*[\\/]/, "");
            if (!/^\d+\.json$/.test(n)) continue;
            out.push(n.replace(/\.json$/, ""));
          }
          return out;
        },
        function () {
          return [];
        }
      );
    }
    return Promise.resolve([]);
  }

  /*
   * 换歌的代际号：每次"目标这首歌变了"就 +1。
   *
   * 异步回调（搜歌 / 读本地 JSON / 补抓）回来时靠它判断"还作不作数"。
   * 为什么不在回调里重新算一遍歌名再比：我们自己的注音会改播放栏的文字
   * （`泡沫の夢` 注上音之后 textContent 里就多了假名），重算出来的键跟发请求时
   * 不一样 —— 正常结果会被误判成"旧歌的"，表现是"开了外部网站却永远只读词典"。
   */
  var externalGen = 0;

  /**
   * 这条异步回调还算不算数（gen 是发请求那一刻取的）。
   *
   * 只有"还没人接手"时才允许把 loading 归零：新歌已经开跑的话，清掉
   * 会把 loadExternalSong 开头的早退打开，同一首会发起两次请求。
   */
  function externalStale(gen, key) {
    /*
     * 外部网站被关掉 / 同意被撤销之后，在途的请求也不许再落地：
     * 以前只比 gen，而切换来源、撤销同意那几处都没动 gen —— 结果关掉之后
     * 请求回来照样写盘、照样把索引装回来（"已获取"显示的其实是词典）。
     */
    var off = !externalEnabled();
    if (gen === externalGen && !off) return false;
    if (externalState.key === key) externalState.loading = false;
    return true;
  }

  function loadExternalSong(key, id, title, artists) {
    if (externalState.loading || typeof WKExternal === "undefined") return;
    // 这次请求属于哪一代（换歌就作废，见 externalStale）
    var gen = externalGen;
    // store 只给了曲目 id：先查详情拿歌名 / 歌手
    if (!title && id) {
      externalState.loading = true;
      externalState.key = key;
      externalState.status = "正在获取歌曲信息…";
      refreshExternalUI();
      fetchTrackInfo(id).then(
        function (meta) {
          if (externalStale(gen, key)) return;
          externalState.loading = false;
          loadExternalSong(key, id, meta.title, meta.artists);
        },
        function (err) {
          if (externalStale(gen, key)) return;
          externalState.loading = false;
          externalState.status = "歌曲信息获取失败：" + String((err && err.message) || err);
          refreshExternalUI();
        }
      );
      return;
    }
    var manualMap = config.externalManualUrls && typeof config.externalManualUrls === "object" ? config.externalManualUrls : {};
    var manual = String(manualMap[key] || "");
    if (manual && !WKExternal.allowedURL(manual)) manual = "";
    var clean = cleanExternalTitle(title);
    if (!manual && !clean) {
      externalState.status = "没有可搜索的歌名";
      refreshExternalUI();
      return;
    }
    externalState.loading = true;
    externalState.key = key;
    externalState.status = manual ? "正在获取手动指定的歌词页…" : "正在查询外部网站…";
    refreshExternalUI();
    var job;
    if (manual) {
      job = fetchExternalHtml(manual).then(function (html) {
        return WKExternal.parseLyric(html, manual);
      });
    } else {
      job = tryExternalSearch(clean, artists);
    }
    job.then(
      function (rec) {
        if (externalStale(gen, key)) return;
        externalState.loading = false;
        if (manual) rec.manualSource = { provider: "utaten", url: manual };
        if (id) {
          // 写盘本身没问题（那是这首歌自己的缓存），但状态行只属于仍然在放的那首
          writeSongFile(id, rec).then(
            function (ok) {
              if (ok || externalStale(gen, key)) return;
              externalState.status = "已获取（JSON 缓存写入失败，下次会重新查）";
              refreshExternalUI();
            },
            function () {
              /* 写盘失败不影响这一轮：下次换歌会重新查 */
            }
          );
        }
        applyExternalRecord(rec, key, manual ? "已用指定的歌词页" : "已获取网站读音");
      },
      function (err) {
        if (externalStale(gen, key)) return;
        externalState.loading = false;
        externalState.status = "获取失败：" + String((err && err.message) || err);
        refreshExternalUI();
      }
    );
  }

  /** 每轮扫描前看一眼：换歌 / 开关变了就重新取（缓存命中不联网） */
  function maybeExternal() {
    if (!externalEnabled()) {
      if (externalState.index || externalState.url || externalState.loading) {
        externalState.index = null;
        externalState.loading = false;
        externalState.url = "";
        externalState.status = "";
        refreshExternalUI();
      }
      return;
    }
    var id = externalIdentity();
    if (!id.id && !id.title) {
      externalState.status = "等待播放歌曲…";
      refreshExternalUI();
      return;
    }
    var key = externalKeyOf(id);
    // 换歌了：先把上一首的索引清掉，别把上一首的读音套到这一首上（非日语歌也一样）
    if (externalState.key !== key) {
      externalState.index = null;
      externalState.loading = false;
      externalState.url = ""; // 来源网页也是上一首的，别让人点开旧歌
      songScopeAt = 0; // 整首专属读音要按新歌重算，别等那 1.5 秒
      externalGen++; // 旧歌还在飞的回调从这一刻起一律作废
    }
    if (!songLooksJapanese()) {
      externalState.key = key;
      externalState.loading = false; // loading 属于当前 key，别卡在 true 上
      externalState.status = "非日语歌，跳过外部网站";
      refreshExternalUI();
      return;
    }
    // 这首已经试过了（成功 / 失败 / 正在请求）就不再自动重来；失败要用户点「重新获取本首」
    if (externalState.key === key) return;
    /*
     * 先从磁盘读那首歌的 JSON（换一次播放器 / 清过浏览器缓存也还在）。
     * localStorage 那份早期短缓存已经废弃（见 purgeLegacyCache）。
     */
    if (id.id) {
      if (externalState.skipFile) {
        externalState.skipFile = false;
        loadExternalSong(key, id.id, id.title, id.artists || []);
        return;
      }
      externalState.key = key;
      externalState.loading = true;
      externalState.status = "正在读取本地歌词…";
      refreshExternalUI();
      var gen = externalGen;
      readSongFile(id.id).then(
        function (fileRec) {
          if (externalStale(gen, key)) return;
          externalState.loading = false;
          if (fileRec && applyExternalRecord(fileRec, key, "本地歌词")) {
            /*
             * 老解析器写的缓存（没有 parser:2）里片假名读音是缺的 —— 先用着，
             * 后台按歌名 / 歌手重抓一次，成功后 writeSongFile 会把它改写掉。
             * 补抓那一刻再判一次"还是不是这首歌"：2 秒足够换一首。
             */
            if (fileRec.parser !== 2) {
              setTimeout(function () {
                try {
                  if (externalStale(gen, key)) return;
                  loadExternalSong(key, id.id, id.title, id.artists || []);
                } catch (eStale) {
                  /* 重抓失败就算了，下次换歌再试 */
                }
              }, 2000);
            }
            return;
          }
          loadExternalSong(key, id.id, id.title, id.artists || []);
        },
        function (err) {
          if (externalStale(gen, key)) return;
          externalState.loading = false;
          externalState.status = "读取本地歌词失败：" + String((err && err.message) || err);
          refreshExternalUI();
        }
      );
      return;
    }
    loadExternalSong(key, id.id, id.title, id.artists || []);
  }

  /*
   * 前缀 / 去括号的对齐结果按"索引对象"缓存：逐字歌词里一行有十几个节点，
   * 每个节点都会问一遍 —— 对齐要折空白、去括号、必要时还得扫一遍整首索引。
   * 用 WeakMap 挂在索引对象上，换歌 / 重新获取时索引一换，缓存自然作废。
   */
  var externalLineCache = new WeakMap();

  /** 外部网站这一行匹配到的读音 token（对不上返回 null） */
  function externalTokensFor(line) {
    if (!externalEnabled() || !externalState.index) return null;
    if (typeof WKExternal === "undefined") return null;
    var cache = externalLineCache.get(externalState.index);
    if (!cache) {
      cache = new Map();
      externalLineCache.set(externalState.index, cache);
    }
    var key = String(line == null ? "" : line);
    if (cache.has(key)) return cache.get(key);
    var got = externalTokensForUncached(key);
    if (cache.size > 2000) cache.clear();
    cache.set(key, got);
    return got;
  }

  function externalTokensForUncached(line) {
    try {
      /*
       * 两家给的读音形式不一样：
       *   UtaTen 直接给每段的振假名（tokensFor）
       *   Uta-net 只给整行罗马音（romajiFor）—— 用和"音译兜底"同一套对齐算法反推，
       *   但这里**整行都交给罗马音**（那是它唯一的读音来源），不是只补读不出的字
       */
      var ext = WKExternal.tokensFor(line, externalState.index);
      if (ext && ext.length) return ext;
      var romaji = WKExternal.romajiFor(line, externalState.index);
      if (romaji && typeof WKFurigana !== "undefined" && WKFurigana.romajiTokens) {
        var toks = WKFurigana.romajiTokens(
          line,
          romaji,
          config.furiganaKana === "katakana" ? "katakana" : "hiragana"
        );
        if (toks && toks.length) return toks;
      }
    } catch (e) {
      return null;
    }
    return null;
  }

  /**
   * 读音的比较形式：去空白/中点，片假名折平假名（长音符原样保留）。
   * 见下面的 sameKana（"两边读音一样、只是切得粗细不同"那种判据要用它）。
   */
  function normKana(s) {
    var t = String(s == null ? "" : s).replace(/[\s\u3000・]/g, "");
    return t.replace(/[\u30A1-\u30FA\u30FC]/g, function (c) {
      var code = c.charCodeAt(0);
      if (code === 0x30FC) return "\u30FC";
      return String.fromCharCode(code - 0x60);
    });
  }

  function sameKana(a, b) {
    return normKana(a) === normKana(b);
  }

  /**
   * 网站那几段有没有把 [from, to) **整段**拼满；拼满了返回用到的段数，否则 0。
   *
   * 用来区分"网站只是另一种切法"（拼满 ≥2 段：`斜界` 被切成 斜/界）和
   * "网站只标了其中一部分"（`翔ろ天` 只标 天）—— 前者别把作者的括号读音顶掉。
   */
  function coveredSpanCount(list, from, to) {
    var n = 0;
    var at = from;
    for (var i = 0; i < list.length; i++) {
      var t = list[i];
      if (!t || t.end <= at) continue;
      if (t.start > at) break; // 中间断了，拼不满
      if (t.start !== at) continue;
      n++;
      at = t.end;
      if (at >= to) return n;
    }
    return 0;
  }

  /**
   * 外部网站读音压过词典 / 探测 / 罗马音，但**不压用户自己改的**（kind:"user"）、
   * 也不碰留空和藏起来的括号。
   *
   * 例外：两边的读音其实一样、只是切得粗细不同时，取**切得更细**的那一方。
   */
  function mergeExternalTokens(line, list) {
    var ext = externalTokensFor(line);
    if (!ext || !ext.length) return list;
    var base = list || [];
    var out = [];
    var i;
    var j;
    /*
     * 先标出"读音相同、底字切得更细"的那些网站 token：它们不该压掉细的那几段。
     * 判据：网站那一格正好被 2 段以上的本地 token 拼满，且拼起来的读音一样。
     */
    /*
     * 快路径：两批 token 都按 start 排好了，先按位置把"可能重叠"的那几对挑出来，
     * 别每行都做 base×ext 的全量两层循环 —— 一行几十个词 × 整首一百多段，
     * 每轮 pass 乘起来就是卡顿（用户报"有括号读音的歌词有点卡"）。
     */
    function overlaps(a, b) {
      return a.start < b.end && b.start < a.end;
    }
    var coarser = [];
    for (j = 0; j < ext.length; j++) {
      var inside = [];
      for (i = 0; i < base.length; i++) {
        var bt = base[i];
        if (!bt) continue;
        if (bt.start >= ext[j].end) break; // 后面的都比完了
        if (!overlaps(bt, ext[j])) continue;
        if (bt.hide || bt.blank || !bt.kana) continue;
        if (bt.start >= ext[j].start && bt.end <= ext[j].end) inside.push(bt);
      }
      if (inside.length < 2) continue;
      inside.sort(function (a, b) {
        return a.start - b.start;
      });
      if (inside[0].start !== ext[j].start || inside[inside.length - 1].end !== ext[j].end) continue;
      var joined = "";
      var contiguous = true;
      for (i = 0; i < inside.length; i++) {
        if (i > 0 && inside[i].start !== inside[i - 1].end) contiguous = false;
        joined += inside[i].kana;
      }
      if (contiguous && sameKana(joined, ext[j].kana)) coarser[j] = true;
    }
    /*
     * 同一条读音、网站切得更窄时用网站的：作者写 `翔ろ天(スターダム)`，网站只把 `天` 标成
     * スターダム（翔 是 かけ）—— 括号那种"连同前面几个字一起"的底字范围太宽，
     * 会把 翔 的读音也盖掉。判据：读音一样、结尾对齐、网站那段更短。
     */
    var narrowInline = [];
    var anyInline = false;
    for (i = 0; i < base.length; i++) if (base[i] && base[i].kind === "inline") anyInline = true;
    if (anyInline) {
      var extByEnd = {};
      for (j = 0; j < ext.length; j++) {
        var key = String(ext[j].end);
        if (!extByEnd[key]) extByEnd[key] = [];
        extByEnd[key].push(ext[j]);
      }
      for (i = 0; i < base.length; i++) {
        var itk = base[i];
        if (!itk || itk.kind !== "inline" || !itk.kana) continue;
        /*
         * 网站把这段**整段**重新切了一遍（≥2 段、首尾正好拼满）时不让：
         * 那只是同一段文字的另一种切法，作者在括号里写的就是官方读法。
         * 真机：`斜界(しゃかい)` 网站标 斜=はす / 界=しゃかい —— 让给网站之后
         * 读音落到 界 一个字上，屏幕上就是「斜界只注了界」（用户报的）。
         * 网站只标了其中**一部分**（`翔ろ天(スターダム)` 只标 天）时才让给它：
         * 那种情况是作者括号写得宽了，会把 翔 的读音一起盖掉。
         */
        if (coveredSpanCount(ext, itk.start, itk.end) >= 2) continue;
        var cands = extByEnd[String(itk.end)];
        if (!cands) continue;
        for (j = 0; j < cands.length; j++) {
          if (itk.start >= cands[j].start) continue;
          if (!sameKana(itk.kana, cands[j].kana)) continue;
          narrowInline.push(itk);
          /*
           * 让出底字的时候，括号那段还要藏起来 —— 这里**不用**再补一条 hide token：
           * 括号读音的 hide 是注音层和 inline 一起产出的一条（见 furigana 的
           * parenReadings），下面那条循环对 hide 是无条件 push 的，就算 inline 让给了
           * 网站，hide 照样在。
           *
           * 以前这里补过一条，范围写成 `line.slice(itk.start, itk.end)` 再找括号 ——
           * 可 itk.end 就是括号的起点，切出来的那段里永远没有括号，`parenAt` 恒为 -1，
           * 补了个寂寞（注释里那句「这个ラングラー没省略」的真凶是空格：隐藏段
           * ` （ランゲラー）` 在 splitSpaceTokens 里丢了 hide 标记，那已经修了）。
           */
          break;
        }
      }
    }
    /*
     * 网站那一段正好在本地更粗的 token **尾巴上**、读音也一致 —— 这条不许把它顶掉。
     *
     * 真机：`100回` 分词给的是 100回=ひゃっかい，网站只把 回 标成 かい。
     * 按"有交集就替换"的规矩，粗的那条被丢掉、网站那条补上 —— 结果 `100`
     * 一个读音都没有（用户报的「100 没读音」）。读音对得上就说明是同一条，
     * 粗的那条信息更全，留着。
     */
    function siteTailOfCoarser(extTok) {
      var mine = normKana(extTok.kana);
      if (!mine) return false;
      for (var q = 0; q < base.length; q++) {
        var bt2 = base[q];
        if (!bt2 || !bt2.kana || bt2.hide || bt2.blank) continue;
        if (bt2.start >= extTok.start) continue; // 没有更靠前的部分，不是"尾巴"
        if (bt2.end !== extTok.end) continue; // 尾巴必须对齐
        var theirs = normKana(bt2.kana);
        if (theirs.length > mine.length && theirs.slice(theirs.length - mine.length) === mine) return true;
      }
      return false;
    }
    var siteCoarser = [];
    for (j = 0; j < ext.length; j++) {
      if (siteTailOfCoarser(ext[j])) siteCoarser[j] = true;
    }

    /**
     * 本地一条 token 被网站切走一部分之后，剩下那几截各自该读什么。
     *
     * 按**字数比例**切读音（4 个字 10 个假名，前 2 个字让出去，后 2 个拿后半截）。
     * 切出来读音是空的就整截丢掉 —— 宁可不注，也不把半截读音贴上去。
     */
    function siteRemainders(tk) {
      var text = String(tk.text || "");
      var kana = String(tk.kana || "");
      if (!text || !kana) return [tk];
      var covered = [];
      for (var q = 0; q < ext.length; q++) {
        if (coarser[q] || siteCoarser[q]) continue;
        var a = Math.max(tk.start, ext[q].start);
        var b = Math.min(tk.end, ext[q].end);
        if (b > a) covered.push([a, b]);
      }
      if (!covered.length) return [tk];
      covered.sort(function (x, y) {
        return x[0] - y[0];
      });
      var merged = [];
      for (var m = 0; m < covered.length; m++) {
        var last = merged[merged.length - 1];
        if (last && covered[m][0] <= last[1]) last[1] = Math.max(last[1], covered[m][1]);
        else merged.push([covered[m][0], covered[m][1]]);
      }
      var pieces = [];
      var pos = tk.start;
      for (var g = 0; g < merged.length; g++) {
        if (merged[g][0] > pos) pieces.push([pos, merged[g][0]]);
        pos = Math.max(pos, merged[g][1]);
      }
      if (pos < tk.end) pieces.push([pos, tk.end]);
      var kept = [];
      for (var p = 0; p < pieces.length; p++) {
        var from = pieces[p][0] - tk.start;
        var to = pieces[p][1] - tk.start;
        if (!(to > from)) continue;
        var kFrom = Math.round((kana.length * from) / text.length);
        var kTo = Math.round((kana.length * to) / text.length);
        var piece = kana.slice(kFrom, kTo);
        if (!piece) continue;
        kept.push({
          text: text.slice(from, to),
          start: tk.start + from,
          end: tk.start + to,
          kana: piece,
          kind: tk.kind,
          source: tk.source,
        });
      }
      return kept;
    }
    for (i = 0; i < base.length; i++) {
      var tk = base[i];
      if (!tk) continue;
      if (narrowInline.indexOf(tk) >= 0) continue; // 让给网站更窄的那一段
      /*
       * 用户自己改的（user）、括号里作者标的读音（inline）、留空（blank）、藏起来的括号（hide）
       * 都不许被网站覆盖：作者在括号里写的就是官方读法。
       * 真机：`限界超え（みのり）` 网站标的是 限界 = げんかい / 超 = こ，一旦让网站压过去，
       * 括号被藏了、读音却换成词典的（= 括号读音整段消失）。
       */
      if (tk.kind === "user" || tk.kind === "inline" || tk.hide || tk.blank) {
        out.push(tk);
        continue;
      }
      var hit = false;
      for (j = 0; j < ext.length; j++) {
        if (coarser[j] || siteCoarser[j]) continue; // 这一格比本地切得粗 / 只是粗那条的尾巴：本地那几段留着
        if (ext[j].start < tk.end && tk.start < ext[j].end) {
          hit = true;
          break;
        }
      }
      if (!hit) out.push(tk);
      else {
        /*
         * 网站只在本地这条 token **里面**标了一段（更细）：让给网站，但**剩下的字
         * 不能一起丢**。
         *
         * 真机：`正真正銘` 词典给一整条 正真正銘=しょうしんしょうめい，网站只标了
         * `正真`=しょうしん，于是整条被丢掉、`正銘` 一个字读音都没有（用户截图）。
         * 这里按"没被网站盖住的那几截"把读音按字数比例切回来（4 个字 10 个假名，
         * 前 2 个字让出去，后 2 个拿 しょうめい）。
         */
        var remainder = siteRemainders(tk);
        for (var r = 0; r < remainder.length; r++) out.push(remainder[r]);
      }
    }
    for (j = 0; j < ext.length; j++) {
      if (coarser[j] || siteCoarser[j]) continue;
      var blocked = false;
      for (i = 0; i < base.length; i++) {
        var keepTk = base[i];
        if (!keepTk) continue;
        if (narrowInline.indexOf(keepTk) >= 0) continue; // 这条已经让给网站了，不算阻挡
        if (keepTk.kind !== "user" && keepTk.kind !== "inline" && !keepTk.hide && !keepTk.blank) continue;
        if (ext[j].start < keepTk.end && keepTk.start < ext[j].end) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;
      /*
       * 网站给的读音**照原样显示**：它标的是片假名（`午前一時 = エーエムワンオクロック`）
       * 就出片假名，不跟着面板的平假名设置转 —— 和括号读音同一个规矩（用户要求）。
       */
      out.push({ text: ext[j].text, start: ext[j].start, end: ext[j].end, kana: ext[j].kana, kind: "external" });
    }
    out.sort(function (a, b) {
      return a.start - b.start;
    });
    /*
     * 注意：这里曾经把"相邻的两个汉字读音"合并成一个注音单元（为了 共鳴 ともな），
     * 但逐字歌词里每个字是一个节点、token 边界和宿主切分并不总一致，合并会把
     * 两段读音拼起来（`自分` 显示成 じぶんぶん）。合并改由编辑器的「←」「→」按钮
     * 手动做，这里不再自动合。
     */
    return out;
  }

  /**
   * 日语行的振假名 token：汉字片段交给 core/furigana.js（kuromoji + IPADIC）。
   *
   * 词典是懒加载的：这一趟读不到就返回 null，等 onReady 触发重扫时再补上。
   * 面板里关掉之后一条都不产出（现有注音由 rescan 里的 restore 撤掉）。
   */
  function furiganaTokens(s, context, host, offset, lineText) {    if (config.furigana === false) return null;
    if (typeof WKFurigana === "undefined") return null;
    /*
     * 用哪段文字当"整行"：优先注音层算好的 __wkLineText（只含原文、不含翻译层），
     * 它比 context 可靠 —— 逐字歌词里 context 可能就退化成一个字。
     */
    /*
     * 整行文本：优先用注音层算好的 __wkLineText（只含原文），
     * 它就算和这一段一样长也要用它 —— 退到 context 的话，RNP 里那串
     * "原文 + 罗马音 + 翻译"会被当成整行，偏移量全对不上，整行反而注不出来。
     */
    var line = "";
    if (lineText && lineText.length >= s.length) line = lineText;
    else if (context && context.length > s.length) line = context;
    if (!line) line = s;
    var fixes = furiganaFixes(line, s, host);
    var spans = lineSpans(line);
    /*
     * 页面上的「音译」行（RNP 的 -romaji 层）：词典读不出的汉字拿它兜底
     * （`ha re ru` → 霽 は）。它只补"完全没有读音"的那几个字，不覆盖词典。
     */
    var romajiLine = "";
    try {
      romajiLine = romajiOf(host) || "";
    } catch (eRom) {
      romajiLine = "";
    }
    /*
     * 逐字歌词：一行被拆成"一个字一格"，这个节点的起点是 offset。
     * 按**整行**分词，然后照 jp-furigana 的分组做法把词对回格子：
     *
     *   - 一个词跨好几格（`物語`、`狂狂`、括号读音 `怒れる人`）时，整段读音只
     *     **挂在这一组的第一格**上，组里其余的格子清空 —— 那几格的字跟着头一个字
     *     的时间一起亮。jp-furigana 的 groupHosts 就是这么做的，注释里写了原因：
     *     每格都是独立的 inline-block，ruby 只能落在其中一格上，那个盒子被读音
     *     撑宽、后面的字被挤开，看着就是"注音跑到字左边、字之间裂开"。
     *   - 按字数把读音摊到每一格（上一版的做法）虽然每格都有读音，但一格里
     *     挤着半个词，唱到那一格时更明显。
     */
    if (typeof offset === "number" && line && line.length > s.length) {
      var whole = WKFurigana.tokens(line, {
        kana: config.furiganaKana === "katakana" ? "katakana" : "hiragana",
        fixes: fixes,
        spans: spans,
        romaji: romajiLine,
        tags: parenTags,
      });
      whole = mergeExternalTokens(line, whole || []);
      if (!whole.length) return null;
      /*
       * 逐字层（RNP）每个字后面跟的那个空格是排版用的，行文本里已经去掉了 ——
       * 节点自己的文字里还留着，所以切片时要跳过它，底字别把空格圈进 ruby
       * （否则 rt 会往右偏、那一格还会被撑宽）。
       */
      var lead = 0;
      while (lead < s.length && /[\s\u3000]/.test(s.charAt(lead))) lead++;
      var tail = s.length;
      while (tail > lead && /[\s\u3000]/.test(s.charAt(tail - 1))) tail--;
      var nodeStart = offset + lead; // 这个节点的正文在整行里的区间
      var nodeEnd = offset + tail;
      /*
       * 分组边界：这一格的结尾如果落在某个词的中间，就把这一组延伸到那个词的结尾
       * （组的边界必须落在词的边界上，否则词的读音会被切成两截）。
       */
      var groupStart = nodeStart;
      var groupEnd = nodeEnd;
      for (var g = 0; g < whole.length; g++) {
        var gt = whole[g];
        /*
         * 括号读音那一段（hide）不参与分组：它本来就一格一格藏
         * （`（シメ）` 横跨好几个格子），按格子处理才是对的。
         */
        if (gt.hide) continue;
        if (gt.start < groupStart && groupStart < gt.end) groupStart = gt.start; // 这一格是组里的后半截
        if (gt.start < groupEnd && groupEnd < gt.end) groupEnd = gt.end; // 结尾落在词中间 → 并进来
      }
      // 被前面的格子吃掉了：这一格的文字显示在组里第一格上，这里清空（annotate 的 absorb）
      if (groupStart < nodeStart) return [{ text: "", start: 0, end: 0, kana: "", absorb: true }];
      var mine = [];
      for (var i = 0; i < whole.length; i++) {
        var tk = whole[i];
        /*
         * 起点兜底：整行文字和这一轮 DOM 算出来的偏移偶尔会差一两格（重复词
         * `ずっとずっと`、别人插了节点、RNP 重排）。差一点就用附近能找到的位置，
         * 对不上才放弃 —— 不然读音会整体贴到隔壁字上（真机：`星` 头上的 すたー
         * 跑到 `と` 和 `消` 之间）。
         */
        var tkFrom = tk.start;
        if (line.charAt(tkFrom) !== tk.text.charAt(0)) {
          var near = line.indexOf(tk.text, Math.max(0, tkFrom - 4));
          if (near >= 0 && Math.abs(near - tkFrom) <= 4) tkFrom = near;
        }
        var tkTo = tkFrom + (tk.end - tk.start);
        var a = Math.max(tkFrom, nodeStart);
        var b = Math.min(tkTo, groupEnd);
        if (b <= a) continue; // 不在这一组里
        /*
         * 对齐校验：这一段文字必须和词里对应位置的文字一模一样。
         * 节点偏移量在"注音完一遍之后"可能因为空文本节点/我们插的节点算歪一格，
         * 歪了就会把 帳 注成 帷 的读音（とばり）。对不上就宁可不注。
         */
        if (s.charAt(a - offset) !== tk.text.charAt(a - tkFrom)) continue;
        /*
         * 词的底字取整段（可能比这一格长）：这一格是第一格时，把整个词都写在这里，
         * 组里后面几格会被 absorb 清空。
         */
        var pieceStart = a - offset;
        var piece = tk.hide ? s.slice(pieceStart, Math.min(b - offset, s.length)) : tk.text;
        var pieceEnd = tk.hide ? Math.min(b - offset, s.length) : tk.end - offset;
        if (!piece) continue;
        mine.push({
          text: piece,
          start: pieceStart,
          end: pieceEnd,
          kana: tk.kana || "",
          kind: tk.kind,
          hide: tk.hide,
        });
      }
      if (mine.length) return mine;
      /* 整行一条都没落下来 -> 往下走"只按这个节点自己的文字"那条兜底 */
    }
    /*
     * 兜底：整行对齐一条都落不下来（偏移量对不上、逐字节点的 __wkOffset 算歪了）
     * 时，至少按这个节点自己的文字注一次。
     *
     * 不加这一层的话，只要整行路径失败，这一行就**一个注音都没有**，而且因为
     * "没有 token" 不算 skip，面板/控制台上完全看不出发生了什么（真机现象：
     * 整页歌词干干净净）。单字读音可能不如整词准，但总比没有强。
     */
    var out = WKFurigana.tokens(s, {
      kana: config.furiganaKana === "katakana" ? "katakana" : "hiragana",
      fixes: fixes,
      spans: spans,
      romaji: romajiLine,
      tags: parenTags,
    });
    out = mergeExternalTokens(s, out || []);
    return out.length ? out : null;
  }

  /**
   * 汉字 / 谚文的注音 token（core/cjk.js 扫出来，读音已经定好）。
   *
   * 两道闸门，缺一不可：
   *   1. 这一行有假名 -> 是日语行，一个字都不碰（`東京` 要读 トウキョウ，不是 ドンジン）；
   *   2. 整首是日语歌 -> 同理，歌里夹的纯汉字行也不碰。
   * 非日语歌整首跳过那一档（annotateNonJapanese = false）在 pass() 里就返回了，到不了这里。
   */
  /*
   * 中文歌里的数字按普通话读（唱出来是 スー / イー / アール…），不按日语读。
   *
   * 以前数字走的是日语那条（core/numbers.js：4 → よん / し），中文歌里注出来
   * 就是日本人念法（真机：`【4人合唱+空雨\十四和】` 的 4 注成了 レン/シ）。
   * 这里只处理"这一段是中文行"的情况，逐位注音 —— 歌词里的数字基本都是
   * 一位一位唱出来的（233 → アールサンサン）。
   */
  var CN_DIGIT_KANA = {
    "0": "リン",
    "1": "イー",
    "2": "アール",
    "3": "サン",
    "4": "スー",
    "5": "ウー",
    "6": "リョウ",
    "7": "チー",
    "8": "パー",
    "9": "ジウ",
  };

  function cnDigitTokens(s) {
    var out = [];
    var i = 0;
    while (i < s.length) {
      var c = s.charAt(i);
      var d = null;
      if (c >= "0" && c <= "9") d = c;
      else if (/[\uFF10-\uFF19]/.test(c)) d = String.fromCharCode(c.charCodeAt(0) - 0xFEE0);
      if (d == null) {
        i++;
        continue;
      }
      var j = i;
      var kana = "";
      while (j < s.length) {
        var c2 = s.charAt(j);
        var d2 = null;
        if (c2 >= "0" && c2 <= "9") d2 = c2;
        else if (/[\uFF10-\uFF19]/.test(c2)) d2 = String.fromCharCode(c2.charCodeAt(0) - 0xFEE0);
        if (d2 == null) break;
        kana += CN_DIGIT_KANA[d2] || "";
        j++;
      }
      if (kana) out.push({ text: s.slice(i, j), start: i, end: j, kana: kana, kind: "num", source: "cjk" });
      i = j > i ? j : i + 1;
    }
    return out;
  }

  function cjkTokens(text, context) {
    var han = config.annotateHanzi === true;
    var hangul = config.annotateHangul === true;
    if (!han && !hangul) return null;
    if (typeof WKCJK === "undefined") return null;
    var s = String(text == null ? "" : text);
    if (!s) return null;
    var hasHan = han && WKCJK.hasHan(s);
    var hasHangul = hangul && WKCJK.hasHangul(s);
    // 只有数字的行也要进来（中文歌里的 \ 按普通话注）
    var hasNum = /[0-9\uFF10-\uFF19]/.test(s);
    if (!hasHan && !hasHangul && !hasNum) return null;
    if (RE_KANA_ANY.test(s)) return null;
    /*
     * 这里不再按"整首是不是日语歌"拦：分流已经在 extraTokens 里按行做完了
     * （日语歌里夹的中文行要能走到这里，按普通话读音注）。
     */
    var out = WKCJK.scan(s, { han: hasHan, hangul: hasHangul });
    /*
     * 数字：中文行里的数字按普通话逐位注（`4` → スー）。注音层不管数字，
     * 不给的话中文歌里的 4 / 233 要么没读音、要么被日语那条读成 よん。
     */
    var nums = cnDigitTokens(s);
    if (nums.length) {
      if (!out) out = [];
      for (var ni = 0; ni < nums.length; ni++) out.push(nums[ni]);
      out.sort(function (a, b) {
        return a.start - b.start;
      });
    }
    if (!out || !out.length) return null;
    /*
     * 多音字：离线表只给"最常见的那一档"，所以再问一次大模型，由它按这一句挑候选读音。
     *
     *   - 已经有答案：直接用（source 记 llm，"按来源着色"能看出来）
     *   - 还没问过：先用离线读音顶着、标成暂定（wk-pending），同时把这句记进队列；
     *     答案回来后 relabel() 会走 resolveReading 拿到它并改写
     *   - 这一层没开 / 没配 key：什么都不做，就用离线读音
     */
    var line = context || s;
    for (var i = 0; i < out.length; i++) {
      var tk = out[i];
      if (tk.kind !== "han") continue;
      var opts = polyOptions(tk.text);
      if (!opts) continue;
      var fixed = hanziFromLLM(tk.text, line);
      if (fixed) {
        tk.kana = fixed.kana;
        tk.source = "llm";
      } else if (llmAvailable() && state.llm) {
        try {
          state.llm.want(tk.text, line, opts);
        } catch (e) {
          /* 记不上不影响注音 */
        }
      }
    }
    return out;
  }

  /**
   * 注音层的 extraTokens：按"这一段文字是不是日文"分岔。
   *
   *   - 日文 -> 振假名（汉字标读音，平/片假名看配置）
   *   - 中文 / 朝鲜语 -> core/cjk.js，逐字
   *
   * **判语种看这一段自己的文字（s），不看整块的 context**：真机上"极简歌词"那种卡面
   * 把 原文 + 罗马音 + 中文翻译 塞进同一个元素，拿 context 去判会读到同一块里的中文翻译，
   * 于是日文原文被当成中文、逐字注上普通话读音（真机现象：`妄想感傷代償連盟` 上面是 ワンシャン…）。
   */
  /**
   * 一行里有汉字没被任何词盖住时，用**本地词典**单字补读音。
   *
   * 真机现象：`無いの？ もっと愛 哀 哀` 里两个「哀」没有注音 —— 分词、网站读音、
   * 括号读音几路合并之后偶尔会漏掉一两个字。这里按行扫一遍：没被 token 盖住的
   * 汉字逐个单字查一遍本地词典（kuromoji + 汉字表，全程离线），查到就补上。
   *
   * 只补汉字：假名 / 标点 / 罗马音不动；括号读音那几格本来就有 hide token 盖着，
   * 不会被补成读音。查不到就跳过 —— 宁可不注，也不瞎注。
   *
   * `opts.dict === false` 时**不用本地词典**兜底，只留着"本地读不出来 → 问大模型"
   * 那一档。普通歌词行走这条：它的分词本来就是整行一次，漏字大多是有意的留白
   * （真机：好几行末尾的 良 被补成 よ），但**本地词典完全读不出来的字**
   * （表外字 / 人名用字，比如 `愛莉` 的 莉）还是该问一句大模型 —— 只问这一档，
   * 不会把留白补上，也不会瞎补。
   */
  function fillGapReadings(line, tokens, opts) {
    var s = String(line == null ? "" : line);
    if (!s || typeof WKFurigana === "undefined") return tokens;
    var useDict = !(opts && opts.dict === false);
    var covered = {};
    var list = tokens || [];
    var i;
    for (i = 0; i < list.length; i++) {
      var t = list[i];
      if (!t || !(t.end > t.start)) continue;
      // 有读音的词、括号读音（hide）算"已经处理过"；没读音的词留给下面补
      if (!t.kana && !t.hide && !t.blank) continue;
      for (var p = t.start; p < t.end; p++) covered[p] = 1;
    }
    var out = null;
    for (i = 0; i < s.length; i++) {
      if (covered[i]) continue;
      var ch = s.charAt(i);
      // 只有汉字值得补；假名、标点、数字、拉丁都不管
      if (!/[\u3400-\u4DBF\u4E00-\u9FFF]/.test(ch)) continue;
      var local = singleCharReading(ch);
      // 普通行只补"本地根本读不出来"的字，读得出来的留白一律不动
      if (!useDict && local) continue;
      var kana = local;
      var src = "dict";
      if (!kana) {
        /*
         * 本地读不出来 -> 问大模型（表外字 / 人名用字，比如 爱莉 的 莉）。
         * 问过一次之后答案在缓存里，下一轮（onAnswer 会重扫这一行）就补上了。
         */
        kana = kanjiFromLLM(ch, s);
        src = "llm";
      }
      if (!kana) continue;
      if (!out) out = list.slice();
      out.push({ text: ch, start: i, end: i + 1, kana: kana, source: src });
    }
    if (!out) return tokens;
    out.sort(function (a, b) {
      return a.start - b.start;
    });
    return out;
  }

  /*
   * 大模型兜底（日语汉字）：本地词典 / 汉字表 / kuromoji 都读不出来的单字
   * （表外字、人名用字，比如 `愛莉` 的 莉），问一句"这个词在这句里怎么读"。
   *
   * 模型那边 `kind: "ja"` 就是干这个的：只看这一句的词，只答平假名。
   * 第一次问返回 null（排队），答回来之后 onAnswer 会让这一行重扫，
   * 那时 lookup 就命中缓存、读音自己就上屏了。
   */
  var JA_LLM_EXTRA = { kind: "ja" };

  /**
   * 一个 token 里不许带空格。
   *
   * 真机现象（截图）：`正 真` 那一行，读音 しょうしん 挂在 `真` 上、`正` 反而没有 ——
   * 网站给的词是 `正真`（两个字），可这一行的原文里两个词之间有个空格，
   * 于是按字数对位置时整体错开一格，空格还被算进了底字。
   *
   * 这里按空格把这种 token 拆开，读音按"非空格字符数"比例切开
   * （两个字对两个字就是对半分），宁可粗一点也不让空格进底字。
   */
  function splitSpaceTokens(tokens, text) {
    var s = String(text == null ? "" : text);
    var out = [];
    var list = tokens || [];
    for (var i = 0; i < list.length; i++) {
      var t = list[i];
      if (!t || !(t.end > t.start)) continue;
      /*
       * 作者括号读音（inline）与用户就地改的（user）**不拆**：它们的底字里带空格是
       * 有意义的 —— `「　　」(カラ)` 的底字就是"空引号对"（见 furigana 的
       * emptyBracketBefore）。按空格拆开会变成 `「`=カ / `」`=ラ 两条，屏幕上
       * 注音只盖住左半个（用户报的）。
       */
      if (t.kind === "inline" || t.kind === "user") {
        out.push(t);
        continue;
      }
      var seg = s.slice(t.start, t.end);
      if (!/[ \u3000]/.test(seg)) {
        out.push(t);
        continue;
      }
      // 拆成"非空格段 + 空格段"，再按非空格字符数切读音
      var runs = [];
      var cur = null;
      for (var k = 0; k < seg.length; k++) {
        var sp = /[ \u3000]/.test(seg.charAt(k));
        if (sp) {
          cur = null;
          continue;
        }
        if (!cur) {
          cur = { from: k, len: 0 };
          runs.push(cur);
        }
        cur.len++;
      }
      var total = 0;
      for (var r = 0; r < runs.length; r++) total += runs[r].len;
      if (!total) continue;
      var kana = String(t.kana || "");
      /*
       * 按"已经分出去多少字 / 一共多少字"排队切读音，每一截拿 [上一个边界, 这个边界)。
       *
       * 以前第一截按字数取（单字就取 1 个假名），最后一截拿剩下的 ——
       * `嫌　嫌　嫌`（3 个字、いやいやいや）被切成 い / や / いやいや，
       * 屏幕上是「い・や・いやいや」，读起来全错（真机截图）。
       * 现在按累计字符数取整：6 个假名 3 个字 → 2 / 2 / 2。
       */
      var kanaLen = kana.length;
      var done = 0;
      var prev = 0;
      for (var q = 0; q < runs.length; q++) {
        var run = runs[q];
        done += run.len;
        var cut = q === runs.length - 1 ? kanaLen : Math.round((kanaLen * done) / total);
        if (cut < prev) cut = prev;
        if (cut > kanaLen) cut = kanaLen;
        var piece = kana.slice(prev, cut);
        prev = cut;
        var one = {
          text: seg.substr(run.from, run.len),
          start: t.start + run.from,
          end: t.start + run.from + run.len,
        };
        if (piece) one.kana = piece;
        if (t.source && one.kana) one.source = t.source;
        if (t.kind) one.kind = t.kind;
        /*
         * 标记位要跟着走：以前只抄 text/start/end（外加 kana），带空格的
         * **藏起来的括号**（`（　シメ）`）被拆完就丢了 hide —— 括号原样露在屏幕上。
         */
        if (t.hide) one.hide = true;
        if (t.blank) one.blank = true;
        if (t.absorb) one.absorb = true;
        out.push(one);
      }
    }
    return out;
  }

  /*
   * 「本地读不出来 -> 问大模型」这条兜底到底走了没有（导出诊断用）。
   *
   * 真机上这条链路很容易看起来像"没接"：没填 key、这一层没开、句子还没重扫，
   * 屏幕上都是"这个字没有读音"。所以每个字一条记录：是没开、排队中、还是拿到了。
   */
  var gapDiag = [];
  var GAP_DIAG_KEEP = 10;
  var gapSeen = {};

  function noteGapDiag(ch, line, state, kana) {
    var s = String(line == null ? "" : line).slice(0, 60);
    var key = ch + "\u0004" + s;
    if (gapSeen[key] === state) return;
    gapSeen[key] = state;
    gapDiag.push({ at: Date.now(), ch: ch, state: state, kana: kana || "", line: s });
    while (gapDiag.length > GAP_DIAG_KEEP) {
      var old = gapDiag.shift();
      if (old) delete gapSeen[old.ch + "\u0004" + old.line];
    }
  }

  function kanjiFromLLM(ch, line) {
    if (!state.llm || !llmAvailable()) {
      noteGapDiag(ch, line, "off");
      return null;
    }
    var got = null;
    try {
      got = state.llm.lookup(ch, line, null, JA_LLM_EXTRA);
      if (!got) {
        state.llm.want(ch, line, null, JA_LLM_EXTRA);
        noteGapDiag(ch, line, "ask");
        return null;
      }
    } catch (e) {
      noteGapDiag(ch, line, "error");
      return null;
    }
    if (typeof got !== "string") return null;
    // 只收纯假名（模型偶尔会答汉字 / 罗马字）
    if (!/^[\u3041-\u3096\u30A1-\u30FA\u30FC]+$/.test(got)) {
      noteGapDiag(ch, line, "bad", got);
      return null;
    }
    noteGapDiag(ch, line, "hit", got);
    return got;
  }

  /** 单字查本地词典（汉字表 → kuromoji 单字，不联网） */
  function singleCharReading(ch) {
    var kana = null;
    try {
      if (typeof WKDict !== "undefined" && WKDict.words && WKDict.words[ch]) {
        var v = WKDict.words[ch];
        kana = typeof v === "string" ? v : v && v.kana;
      }
    } catch (e0) {
      kana = null;
    }
    if (!kana && typeof WKKanjiReadings !== "undefined" && WKKanjiReadings.table) {
      try {
        var kun = WKKanjiReadings.kunOf(ch) || [];
        var on = WKKanjiReadings.onOf(ch) || [];
        kana = kun[0] || on[0] || null;
      } catch (e1) {
        kana = null;
      }
    }
    if (!kana) {
      try {
        var got = WKFurigana.tokens(ch, {
          kana: config.furiganaKana === "katakana" ? "katakana" : "hiragana",
        });
        if (got && got.length && got[0] && got[0].text === ch && got[0].kana) kana = got[0].kana;
      } catch (e2) {
        kana = null;
      }
    }
    if (!kana) return null;
    // 训读可能带送假名标记（た.べる），只取点前面那段
    kana = String(kana).split(".")[0];
    if (!kana) return null;
    var hira = kana.replace(/[\u30A1-\u30F6]/g, function (c) {
      return String.fromCharCode(c.charCodeAt(0) - 0x60);
    });
    return config.furiganaKana === "katakana" ? kanaByConfig(hira) : hira;
  }

  /*
   * 逐字歌词的排障记录（面板「操作 → 导出诊断」用）。
   *
   * 「高亮只跑头一格」「括号读音没合并」这类毛病只有真机上才出得来，
   * 真机又开不了开发者工具 —— 所以在插件里留一圈最近的逐字行：
   * 行文本（含空格位置）、每个格子的原文、切出来的 token（hide / 括号读音都在里面）、
   * 以及整行改写那边的记账。点一下导出成 JSON 文件，不用现场抄。
   */
  var lineDiag = [];
  var LINE_DIAG_KEEP = 12;

  function isKaraokeRegion(region) {
    try {
      var cn = region && typeof region.className === "string" ? region.className : "";
      if (/karaoke/i.test(cn)) return true;
      return !!(region && region.querySelector && region.querySelector(".rnp-karaoke-word"));
    } catch (e) {
      return false;
    }
  }

  /** 一行里各逐字格的原文（导出时要能看清"格子里的空格"和"括号落在哪一格"） */
  function cellsOf(region) {
    var out = [];
    try {
      var words = region.querySelectorAll(".rnp-karaoke-word");
      for (var i = 0; i < words.length && i < 80; i++) {
        var w = words[i];
        var span = w.children && w.children[0];
        var raw = span ? String(span.textContent || "") : "";
        var row = { cls: String(w.className || ""), text: raw };
        var sp = [];
        for (var k = 0; k < raw.length; k++) {
          if (/[ \u3000]/.test(raw.charAt(k))) sp.push(k);
        }
        if (sp.length) row.spaces = sp;
        /*
         * 替身里现在到底写着什么字。
         *
         * 排障用：替身是"亮起来"的那一层，它要是还留着上一句 / 上一首的字，
         * 屏幕上就是两层字叠在一起（真机现象「播放第二首歌的时候出现了
         * 第一首歌歌词的逐字动画」）。这里把替身的可见文字一起带走，
         * 导出后一比就能看出是哪一层在捣鬼，不用现场盯着看。
         */
        var twin = null;
        var kids = w.children || [];
        for (var q = 0; q < kids.length; q++) {
          if (kids[q] !== span && /rnp-karaoke-word-filler/.test(String(kids[q].className || ""))) {
            twin = kids[q];
            break;
          }
        }
        if (twin) row.filler = String(twin.textContent || "").slice(0, 40);
        /*
         * 几何：格子的位置和宽度。字挤成一团（重叠）时这两个数一眼就能看出来 ——
         * jsdom 里拿到的是 0，只有真机才有值，所以只在有宽度时记。
         */
        try {
          var r = w.getBoundingClientRect ? w.getBoundingClientRect() : null;
          if (r && r.width > 0) {
            row.x = Math.round(r.left);
            row.w = Math.round(r.width);
          }
        } catch (eR) {
          /* 拿不到几何就算了 */
        }
        out.push(row);
      }
    } catch (e) {
      /* 结构不认识就少导一点 */
    }
    return out;
  }

  /**
   * 相邻格子有没有横向重叠（字挤成一团的直接证据）。
   *
   * 正常逐字格里，下一个格子的起点应该 ≥ 上一个格子的起点 + 宽度；重叠超过
   * 一个字的四成，说明这一行的排版已经乱了（真机截图里那种"字叠在一起"）。
   */
  function overlapOf(cells) {
    var n = 0;
    for (var i = 1; i < cells.length; i++) {
      var a = cells[i - 1];
      var b = cells[i];
      if (a.x == null || b.x == null || !a.w || !b.w) continue;
      var over = a.x + a.w - b.x;
      if (over > Math.min(a.w, b.w) * 0.4) n++;
    }
    return n;
  }

  /** 最近几次"就地改读音"的保存细节（排障导出用，见 collectDiag 的 edits） */
  var editDiag = [];
  var EDIT_DIAG_KEEP = 6;

  function noteEditDiag(row) {
    editDiag.push({
      at: Date.now(),
      line: String(row.line || "").slice(0, 80),
      lineLen: String(row.line || "").length,
      at: row.at,
      word: row.word,
      kana: row.kana,
      src: row.src || "",
      // 起点和底字对不对得上（对不上就等于保存了一条永远匹配不到的记录）
      matches: String(row.line || "").substr(row.at, String(row.word || "").length) === String(row.word || ""),
    });
    while (editDiag.length > EDIT_DIAG_KEEP) editDiag.shift();
  }

  function noteLineDiag(text, region, tokens) {
    var s = String(text == null ? "" : text);
    var row = { at: Date.now(), text: s, len: s.length, tokens: [] };
    /*
     * 这一行有没有"就地改过的读音"（spans）。真机上括号不合并的一种原因是：
     * 早先改读音时按错位置存了一条，于是括号读音让位给用户那条、括号留在了屏幕上。
     * 排障时把这个一起带走，一眼就能看出来。
     */
    try {
      var sp = config.furiganaLineSpans && config.furiganaLineSpans[s];
      if (sp && sp.length) row.spans = sp;
    } catch (eSp) {
      /* 没有就算了 */
    }
    var sp2 = [];
    for (var i = 0; i < s.length; i++) {
      if (/[ \u3000]/.test(s.charAt(i))) sp2.push(i);
    }
    if (sp2.length) row.spaces = sp2;
    row.cells = cellsOf(region);
    for (var j = 0; j < (tokens || []).length; j++) {
      var t = tokens[j];
      if (!t) continue;
      row.tokens.push({
        s: t.start,
        e: t.end,
        t: t.text,
        kana: t.kana || "",
        kind: t.kind || "",
        hide: t.hide ? 1 : 0,
      });
    }
    lineDiag.push(row);
    while (lineDiag.length > LINE_DIAG_KEEP) lineDiag.shift();
  }

  function diagFilePath() {
    return dataRoot() + "/lyrics/lyric-ruby-diag.json";
  }

  function pluginVersion() {
    try {
      if (typeof plugin !== "undefined" && plugin && plugin.manifest && plugin.manifest.version) {
        return String(plugin.manifest.version);
      }
    } catch (e) {
      /* 没有就算空 */
    }
    return "";
  }

  /**
   * 最近一轮扫描的结论（导出诊断用，字段和 annotator.pass 的返回值对齐）。
   *
   * 用户开不了控制台，诊断文件是唯一通道 —— "扫到 60 行、标上 0 行、跳过原因：
   * 文本在动 3 次/1s" 这种话以前只写在 console 里，导出来什么都看不到。
   */
  function passSummary() {
    var r = state.lastResult || {};
    return {
      scanned: r.scanned || 0,
      changed: r.changed || 0,
      restored: r.restored || 0,
      skipped: r.skipped || 0,
      unstable: r.unstable || 0,
      retryInMs: r.retryInMs || 0,
      skips: (r.skips || []).slice(0, 12),
      errors: (r.errors || []).slice(0, 6),
      ms: state.lastPassMs || 0,
      at: state.lastPassAt || 0,
      // 词典读进来了没有 —— "整页一个字都没注"最常见的两三个原因之一
      dict: typeof WKFurigana !== "undefined" && WKFurigana.status ? WKFurigana.status() : null,
    };
  }

  /** 收集一份排障快照（面板「导出诊断」和 WK.diag() 共用） */
  function collectDiag() {
    var info = {};
    try {
      info = externalIdentity() || {};
    } catch (e) {
      info = {};
    }
    var dom = [];
    try {
      var lines = document.querySelectorAll(".rnp-lyrics-line");
      /*
       * 只带当前句附近的那些行。
       *
       * 以前是从文档第一行开始抓 40 行 —— RNP 把整首歌的行都渲染出来了，当前句
       * 往往排在第 47 行往后，导出来的永远是歌开头那几句（用户报「这句没有标注，
       * 已导出诊断」，结果文件里根本没有那一句）。现在先按 offset 取 ±8 行
       * （当前句在其中，还带 html），不够 40 行再按文档顺序补齐。
       */
      var near = [];
      var far = [];
      for (var i = 0; i < lines.length; i++) {
        var offRaw = lines[i].getAttribute("offset");
        var offNum = offRaw == null || offRaw === "" ? NaN : parseInt(offRaw, 10);
        if (isNaN(offNum) || Math.abs(offNum) <= 8) near.push(lines[i]);
        else far.push(lines[i]);
      }
      var picked = near.concat(far);
      for (var i2 = 0; i2 < picked.length && i2 < 40; i2++) {
        var el = picked[i2];
        var t = "";
        try {
          t = state.annotator ? state.annotator.textOf(el) : el.textContent;
        } catch (e2) {
          t = "";
        }
        var cells = cellsOf(el);
        var row = {
          offset: el.getAttribute("offset"),
          karaoke: !!el.querySelector(".rnp-karaoke-word"),
          text: t,
          cells: cells,
          hide: el.querySelectorAll(".wk-hide").length,
          ruby: el.querySelectorAll(".wk-ruby").length,
          rt: el.querySelectorAll(".wk-rt").length,
        };
        /*
         * 格子横向重叠的个数（>0 就是"字挤成一团"）。只在真机有几何时才有意义。
         * 另外把当前句的 DOM 原样带一小段回去 —— 叠字这类毛病光看 text 看不出
         * 是哪一层多出来的，得看结构。
         */
        if (cells.length) {
          var ov = overlapOf(cells);
          if (ov) row.overlap = ov;
        }
        /*
         * 当前句的 DOM 原样带一小段回去（叠字、错位这类毛病光看 text 看不出是哪一层），
         * 不限于逐字行 —— 普通行的 ruby 底字 / 读音就在这段 HTML 里。
         */
        if (el.getAttribute("offset") === "0" || el.getAttribute("offset") === "") {
          try {
            row.html = String(el.innerHTML || "").slice(0, 4000);
          } catch (eH) {
            /* 拿不到就算了 */
          }
        }
        dom.push(row);
      }
    } catch (e3) {
      /* 歌词层还没渲染出来 */
    }
    return {
      at: new Date().toISOString(),
      plugin: pluginVersion(),
      song: { id: (info && info.id) || "", title: (info && info.title) || "", artist: (info && info.artist) || "" },
      /*
       * 这几项以前没带，恰好是"导出来看不出为什么"的主要原因：
       * 误关了「非日语歌也注音」、范围被设成自定义、层序被拖乱，全都只能从这几个键看出来。
       */
      config: {
        enabled: config.enabled !== false,
        furigana: config.furigana,
        kana: config.furiganaKana,
        scope: config.scope,
        annotateAll: !!config.annotateAll,
        annotateNonJapanese: config.annotateNonJapanese !== false,
        online: config.online !== false,
        external: config.externalUtaten,
        annotateLatin: config.annotateLatin,
        layerOrder: (config.layerOrder || []).slice(),
        wrapLines: config.wrapLines,
      },
      // 这一轮扫描的现场（扫到几行 / 标上几行 / 跳过原因 / 有没有抛异常）
      pass: passSummary(),
      error: state.error || "",
      tokens: lineDiag.slice(),
      /*
       * 学到的"括号里是唱歌人的名字"（这类括号不当读音，原样留着）。
       * 真机排障要看的：`(カラ)` 这种喊话读音被误判成名字时，括号就露在屏幕上。
       */
      learned: { nameTags: Object.keys(parenTags), seen: parenSeen },
      edits: editDiag.slice(),
      gaps: gapDiag.slice(),
      wrap: state.annotator && state.annotator.diagLines ? state.annotator.diagLines() : [],
      retimes: state.annotator && state.annotator.diagRetimes ? state.annotator.diagRetimes() : [],
      dom: dom,
    };
  }

  /*
   * 括号里是**唱歌人的名字**时，那不是这一句的读音 ——
   * 真机：`Jump!! 限界超え(みのり)`，括号是"这句谁唱的"（实乃里），
   * 以前被当成 限界超え 的读法，注出个 みのり 来。
   *
   * 两条判据（都只看数据，不猜语义）：
   *   1. 括号里以 さん / ちゃん / くん / 君 / さま 收尾 —— 那是称呼，不是读音
   *   2. 同一个括号内容在这首歌里挂到过**不同的底字**上（`(みのり)` 出现在很多行）
   * 判出来就记进 tagSet，注音层见到这些括号直接不当读音（括号原样留着）。
   */
  var parenSeen = Object.create(null); // 括号内容（平假名）→ { base: 第一次挂的底字, line: 在哪一行 }
  var parenTags = Object.create(null); // 括号内容 → 1（判成唱歌人的名字）
  var parenSongKey = null;

  function isNameTagKana(kana) {
    return /(?:\u3055\u3093|\u3061\u3083\u3093|\u304f\u3093|\u541b|\u3055\u307e)$/.test(kana);
  }

  /** 学一遍这一行的括号读音，返回"有没有学到新的标注"（学到了要重扫一次） */
  function learnParenTags(tokens, lineText) {
    var key = null;
    try {
      key = externalKeyOf(externalIdentity());
    } catch (e) {
      key = null;
    }
    if (key !== parenSongKey) {
      parenSongKey = key;
      parenSeen = Object.create(null);
      parenTags = Object.create(null);
    }
    var line = String(lineText == null ? "" : lineText);
    var learned = false;
    for (var i = 0; i < (tokens || []).length; i++) {
      var t = tokens[i];
      if (!t || t.kind !== "inline" || !t.kana) continue;
      var kana = hiraOnly(String(t.kana));
      var base = String(t.text || "");
      if (!kana || !base) continue;
      if (isNameTagKana(kana)) {
        if (!parenTags[kana]) {
          parenTags[kana] = 1;
          learned = true;
        }
        continue;
      }
      var seen = parenSeen[kana];
      /*
       * 判成"唱歌人的名字"必须跨**行**：同一行里同一个读音挂在两个不同的底字上，
       * 那是歌词在重复（真机：`弄人(ろうにん) 牢人(ろうにん)` —— 一行里两个
       * "ろうにん"，按"底字变了就是人名"判就成了人名，括号反而合并不了、
       * 原样露在屏幕上）。所以同行重复不算，只有换了一行、底字又变了才算。
       */
      if (seen && seen.line !== line && seen.base !== base) {
        if (!parenTags[kana]) {
          parenTags[kana] = 1;
          learned = true;
        }
        continue;
      }
      if (!seen || seen.line !== line) parenSeen[kana] = { base: base, line: line };
    }
    return learned;
  }

  var parenRescanTimer = null;
  function scheduleParenRescan() {
    if (parenRescanTimer) return;
    parenRescanTimer = setTimeout(function () {
      parenRescanTimer = null;
      if (typeof WKFurigana !== "undefined" && WKFurigana.clearCache) WKFurigana.clearCache();
      rescan();
    }, 60);
  }

  function extraTokens(text, context, host, offset, lineText) {
    var s = String(text == null ? "" : text);
    if (!s) return null;
    var base = nodeLooksJapanese(s, lineText, context, offset)
      ? furiganaTokens(s, context, host, offset, lineText)
      : cjkTokens(s, context);
    /*
     * 用户在歌词页双击改过的读音（spans）也要能压过**西文**词：西文的读音是本插件
     * 之外那套切词器给的，日语行走 furigana 那档、非日语行走 cjk 那档 —— 西文两头
     * 都不管，所以两条路都把 spans 交出去（真机现象：`MY HEART` 想改成 ハート，
     * 改完页面上还是原来的读音）。
     */
    var ov = userSpanTokens(s, context, lineText, offset);
    if (!ov.length) return base;
    var out = [];
    var i;
    for (i = 0; i < ov.length; i++) out.push(ov[i]);
    for (i = 0; i < (base || []).length; i++) {
      var clash = false;
      for (var k = 0; k < ov.length; k++) {
        if (ov[k].start < base[i].end && base[i].start < ov[k].end) {
          clash = true;
          break;
        }
      }
      if (!clash) out.push(base[i]);
    }
    out.sort(function (a, b) {
      return a.start - b.start;
    });
    return out.length ? out : null;
  }

  /**
   * 就地改读音里、落在这一段文字里的那几条（位置 → 本节点的局部坐标）。
   *
   * 日语行走的是 furigana 那套（core/furigana.js 的 spansIn），这里管**非日语行**：
   * 西文词的读音由注音层的切词器给，用户改的那条只能从 extraTokens 这一侧插进去。
   * 留空（读音写成空串）也交出去，注音层会给它包一层可点的壳。
   */
  function userSpanTokens(s, context, lineText, offset) {
    var out = [];
    var line = "";
    if (lineText && lineText.length >= s.length) line = lineText;
    else if (context && context.length > s.length) line = context;
    if (!line) line = s;
    var spans = lineSpans(line);
    if (!spans || !spans.length) return out;
    var base = typeof offset === "number" ? offset : 0;
    for (var i = 0; i < spans.length; i++) {
      var sp = spans[i];
      if (!sp) continue;
      var at = typeof sp[0] === "number" ? sp[0] : parseInt(sp[0], 10);
      var word = String(sp[1] == null ? "" : sp[1]);
      var kana = String(sp[2] == null ? "" : sp[2]).trim();
      if (!(at >= 0) || !word) continue;
      if (line.substr(at, word.length) !== word) continue; // 位置对不上：这条作废
      var from = Math.max(at, base);
      var to = Math.min(at + word.length, base + s.length);
      if (!(to > from)) continue;
      var piece = s.slice(from - base, to - base);
      if (!piece) continue;
      out.push({
        text: piece,
        start: from - base,
        end: to - base,
        kana: kana,
        blank: !kana,
        kind: "user",
      });
    }
    return out;
  }

  /**
   * 这一小段该按日文注吗。
   *
   * 逐字歌词把一行拆成"一个字一个节点"，单看一个字根本分不出语种：
   *   `莉` / `雫` 在 `(ツンデレ・ガール 愛莉)` / `(G・U・T・S雫)` 里是日文
   *   （り / しずく），在中文歌里就是中文（真机现象：莉 被注成 リ、雫 被注成 ナ，
   *   都是按普通话读音来的）。
   *
   * 所以"这一小段自己没假名、又短得看不出语种"时，借**整行原文**
   * （注音层算好的 __wkLineText，只含原文、不含翻译层）来判。
   * 仍然守住原来的底线：整块 context 可能混着中文翻译，只在最后才退到它。
   */
  function nodeLooksJapanese(s, lineText, context, offset) {
    if (RE_KANA_ANY.test(s)) return true;
    /*
     * 逐字歌词：这几个字的语种由**整行**决定，不单独判。
     * 单独判会走"这一行没有中文痕迹、日语词典又读得出 → 当日语"那条（见 lineLooksJapanese），
     * 于是中文行里的 `害` 会被读成 がい。
     */
    if (typeof offset === "number" && s.length <= 4) {
      /*
       * 优先用注音层算好的整行原文（\`__wkLineText\`，只含原文）；
       * 只有它拿不到时才退到 context —— context 可能是"原文 + 罗马音 + 翻译"
       * 混在一起的容器，拿它判语种会被翻译里的中文带偏（真机现象：RNP 的
       * 「今夜、」被按普通话注成 ジンイェ）。
       */
      var line = lineText || context || "";
      if (line && line.length > s.length) return lineLooksJapanese(line);
    }
    return lineLooksJapanese(s);
  }

  /** 这个汉字是不是多音字；是就返回它构建期算好的候选读音 */
  function polyOptions(ch) {
    if (typeof WKHanzi === "undefined" || !WKHanzi.vary) return null;
    if (!Object.prototype.hasOwnProperty.call(WKHanzi.vary, ch)) return null;
    var list = WKHanzi.vary[ch];
    return list && list.length > 1 ? list : null;
  }

  /** 大模型对这个多音字在这句里的答案（没有 / 不在候选里都返回 null） */
  function hanziFromLLM(ch, line) {
    if (!llmAvailable() || !state.llm) return null;
    var opts = polyOptions(ch);
    if (!opts) return null;
    var got = null;
    try {
      got = state.llm.lookup(ch, line, opts);
    } catch (e) {
      got = null;
    }
    if (!got || typeof got !== "string") return null;
    // 只认候选里的那一个（模型自己造的读音不用，理由见 core/llm.js 的提示词）
    if (opts.indexOf(got) < 0) return null;
    return { kana: got, source: "llm" };
  }

  /** 整首专属读音（见 SONG_READINGS）的缓存：同一首歌不必每轮重算 */
  var songScopeCache = { key: null, words: null };
  /** 上次算"整首读音"的时刻（1.5 秒一次，换歌清零） */
  var songScopeAt = 0;
  /** 上次看到的曲目身份（id / 歌名 / 歌手）：变了就是换歌，节流也要让路 */
  var songScopeSongId = null;
  /**
   * 一个区域的"可见原文"（不含任何注音）。
   *
   * 判"这首歌是不是日语歌"、判整首语种、匹配整首专属读音都必须用它，不能直接用
   * textContent —— 注音之后 textContent 里全是片假名，会被当成"这行有假名"：
   * 第一行注完之后整首就被判成日语歌，后面几行不再注音（中文 / 朝鲜语那档
   * 在真机上就只标了当前一句）。
   */
  function regionText(region) {
    try {
      if (!region) return "";
      /*
       * 一律用我们自己的 walker（originalText）：它只跳过 <rt> / 隐藏的括号注音 /
       * 音译翻译层，**保留 ruby 的底字**。
       * 以前这里先用 textOf()（annotator 的 visibleText），它会连底字一起跳过 ——
       * 于是 `(aha) 唸る 808` 这种行算出来的行文本是 `() 唸る 808`，
       * 就地改读音存的键和注音时对不上，改了不生效（用户报的 808 就是这样）。
       */
      /*
       * RNP 的一个区域是 \`div.rnp-lyrics-line\`，里面装着 -original / -romaji / -translated 三层。
       * 整块取文字会把**罗马音和中文翻译**也算成这一行的原文 ——
       * 于是「今夜、」这种纯汉字日语行的判据里混进了中文翻译，整首被投票成中文歌，
       * 行也被按普通话注成 ジンイェ（真机现象）。
       * 这里和注音层用同一套"跳过哪些子层"的判据，只取原文。
       */
      return originalText(region);
    } catch (e) {
      return "";
    }
  }

  /** 区域里"原文"那部分（跳过音译 / 翻译层和注音本身） */
  /*
   * RNP slide 动画的替身（`span.rnp-karaoke-word-filler`）：内容与本体一字不差，
   * 绝对定位叠在本体上。它**不是歌词** —— 算进行文本的话整行每个字都会出现两遍
   * （就地改读音存的键、判语种、量行宽全都跟着错）。注音层的 originalTextOf
   * 一直跳过它，这里必须一致。
   */
  var RE_FILLER_TWIN = /(^|\s)rnp-karaoke-word-filler(\s|$)/;
  /** 注音层整行改写的那个 wrap（`span.wk-line`） */
  var RE_WRAP_LINE = /(^|\s)wk-line(\s|$)/;
  /**
   * 逐字歌词（RNP 的 `div.rnp-karaoke-word > span`）里那个**尾随空格**不算歌词。
   *
   * 口径只有一份：core/annotate.js 的 karaokeTextOf（注音层用它算行原文，
   * 这里用它算"就地改读音存的键"，两边差一个空格就整行对不上）。
   * 以前这里是抄的一份，注释要求"必须一字不差"—— 现在直接调过去，改不动歪。
   */
  function karaokeTextOf(node) {
    if (typeof WKAnnotate !== "undefined" && WKAnnotate.karaokeTextOf) {
      return WKAnnotate.karaokeTextOf(node);
    }
    // 注音层没注入时（插件整体降级）只做最保守的事：原文照搬
    return node && node.nodeValue ? node.nodeValue : "";
  }

  function originalText(region) {
    var out = "";
    try {
      var walker = document.createTreeWalker(region, 4, null, false); // 4 = SHOW_TEXT
      var node;
      while ((node = walker.nextNode())) {
        var p = node.parentNode;
        var skipped = false;
        /*
         * 先整条向上看一眼：这段文字在不在逐字层的**替身**里
         * （`span.rnp-karaoke-word-filler`，里面挂着我们补的同一份 ruby）。
         * 必须在下面的"到了自己的 ruby 就停"之前判 —— 那个 break 是为了别让
         * ruby 的来源 class（wk-src-romaji）被 fontSkipped 误判，但它会让替身
         * 也被算进原文：整行变成 `ねえ123123で`，就地改读音存的键对不上，
         * 改完不生效（用户报的「逐字模式下改不动数字的读音」）。
         */
        for (var f = p; f && f !== region.parentNode && f.nodeType === 1; f = f.parentNode) {
          if (RE_FILLER_TWIN.test(typeof f.className === "string" ? f.className : "")) {
            skipped = true;
            break;
          }
        }
        for (var q = skipped ? null : p; q && q !== region.parentNode; q = q.parentNode) {
          if (!q || q.nodeType !== 1) continue;
          if (q.tagName === "RT" || q.tagName === "RP") {
            skipped = true;
            break;
          }
          var cn = typeof q.className === "string" ? q.className : "";
          // 只跳过注音（wk-rt）；wk-hide 是作词者写的括号读音，属于原文，要算进行文本
          if (/(^|\s)wk-rt(\s|$)/.test(cn)) {
            skipped = true;
            break;
          }
          /*
           * 到了我们自己的 ruby 就停：里面是**底字**（原文），要算进来。
           * 不特判的话会踩到下面 fontSkipped 的坑 —— ruby 的来源 class 可能是
           * `wk-src-romaji`，而那个判据里有 romaji 字样，整块底字就被当成音译层跳过了
           * （真机现象：`(aha) 唸る 808` 的行文本变成 `() 唸る 808`，就地改读音对不上）。
           */
          /*
           * 逐字层那个替身（`span.rnp-karaoke-word-filler`）里也挂着我们注的 ruby ——
           * 它和本体一字不差，算进行文本的话整行会变成 `ねえ123123で`（就地改读音存的键
           * 和注音时对不上，改完不生效：用户报的「逐字模式下改不动数字的读音」）。
           * 所以这一条要**排在自己的 ruby 之前**：先认出替身，整层跳过。
           */
          if (RE_FILLER_TWIN.test(cn)) {
            skipped = true;
            break;
          }
          if (/(^|\s)(wk-ruby|kt-ruby|fg-ruby)(\s|$)/.test(cn)) break;
          if (q !== region && fontSkipped(q)) {
            skipped = true;
            break;
          }
        }
        if (skipped) continue;
        if (node.parentNode === region && !String(node.nodeValue || "").replace(/\s+/g, "")) continue;
        out += karaokeTextOf(node);
      }
    } catch (e) {
      return out;
    }
    return out;
  }

  function songLooksJapanese() {
    if (songJaGen === songLangGen) return songJaValue;
    songJaGen = songLangGen;
    songJaValue = computeSongLooksJapanese();
    return songJaValue;
  }

  function computeSongLooksJapanese() {
    if (!state.annotator || !state.annotator.findRegions) return true;
    var regions = [];
    try {
      regions = state.annotator.findRegions("lyrics");
    } catch (e) {
      return true;
    }
    if (!regions || !regions.length) return true; // 歌词还没加载出来：先别下结论
    for (var i = 0; i < regions.length; i++) {
      if (RE_KANA_ANY.test(regionText(regions[i]))) return true;
    }
    return false;
  }

  function pass() {
    if (!config.enabled || !state.annotator) return;
    /*
     * 新一轮扫描：语种投票 / 整首判定要重算一次（见 songKind 上面的说明）。
     * 只在这一处加一，这样一轮 pass 里几百个节点共用同一个结论。
     */
    songLangGen++;
    // 同理："这一行该用哪些修正"也每轮重算一次（见 furiganaFixes 的缓存）
    fixesPassGen++;
    if (emergencyOff()) {
      warn("检测到紧急开关，停用插件");
      disable();
      return;
    }
    /*
     * 设置里关掉「非日语歌也注音」时：整首跳过（连播放栏标题一起），
     * 并把之前已经注上的撤掉 —— 否则换歌之后还留着上一首的注音。
     */
    if (config.annotateNonJapanese === false && !songLooksJapanese()) {
      try {
        if (state.annotator.injectedCount && state.annotator.injectedCount() > 0) state.annotator.restoreAll();
      } catch (e0) {
        /* 还原失败不影响下面 */
      }
      /*
       * 网易云换歌会复用 <li>/<p>：上一首日语歌写在这行上的日文字体内联
       * （font-family !important + data-wk-font）和行高要一起收走，
       * 不然切到中文歌之后整行还是日文字体，还带着那个行高。
       */
      try {
        var markedFont = document.querySelectorAll("[data-wk-font]");
        for (var fmi = 0; fmi < markedFont.length; fmi++) {
          markedFont[fmi].style.removeProperty("font-family");
          markedFont[fmi].removeAttribute("data-wk-font");
        }
        clearLineHeights();
        jpFontApplied = false;
        jpFontCss = "";
      } catch (eFontClean) {
        /* 清不掉不影响这次判定 */
      }
      state.lastResult = { scanned: 0, changed: 0, restored: 0, skipped: 0, unstable: 0, nonJapanese: true };
      return;
    }
    var t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
    try {
      state.error = ""; // 扫描成功就说明这次没出事；上一次的异常别一直挂在诊断里
      /*
       * 先定"整首专属读音"是哪一张（见 SONG_READINGS）：换歌之后这一句会重算，
       * 之后注音层查到的 `state.songWords` 就是这首歌的。
       */
      updateSongScope();
      maybeExternal();
      var regions = null;
      if (config.scope === "lyrics") regions = state.annotator.findRegions("lyrics");
      else if (config.scope === "titles") regions = state.annotator.findRegions("titles");
      else if (config.scope === "custom") {
        regions = state.annotator.customRegions(config.customSelector);
        if (!regions.length) regions = state.annotator.findRegions("safe");
      } else if (!config.annotateAll) {
        regions = state.annotator.findRegions("lyrics");
      }
      state.lastResult = state.annotator.pass(regions);
      // 行距用 pass 交回来的"原文行"，不再自己查一遍 DOM（见 updateLineHeight 的说明）
      updateLineHeight(state.lastResult && state.lastResult.lyricRegions);
      /*
       * 字体放在 pass 之后、并且用 pass 交回来的行：新行刚注上音才需要补字体，
       * 没注到新行时这一句会直接跳过（见 updateJapaneseFont 的缓存判据）。
       */
      updateJapaneseFont(false, state.lastResult && state.lastResult.lyricRegions, state.lastResult ? state.lastResult.changed : 0);
      /*
       * "扫到了歌词区域，却一个注音都没加上"是最常见的那种故障（"这首歌整页都没
       * 注音"）。原因（图案行 / 署名行 / 无译文 / 认输期）只写在控制台的 skips 里，
       * 界面上看不到 —— 顺手写进轨迹，下次直接读轨迹就知道是哪一条吃掉的。
       * 只在"确实扫到了区域但一个都没改"时记，平时不占轨迹。
       */
      if (state.lastResult && state.lastResult.scanned > 0 && state.lastResult.changed === 0) {
        trace(
          "blank",
          "regions=" +
            state.lastResult.scanned +
            " " +
            ((state.lastResult.skips && state.lastResult.skips.join(" | ")) || "（没有跳过记录）")
        );
      }
      /*
       * 这一轮有节点因为「文本在动」（换歌/滚动把手抖的那几轮）或「认输期」被跳过时，
       * 注音层会告诉我们过多久可以重试。必须自己排下一次扫描：
       * 换歌之后如果页面不再变动（最典型的是歌处于暂停，歌词渲染一次就不动了），
       * 就再也没有事件来触发下一轮 —— 那一行会一直空着，看着就像插件坏了。
       */
      if (state.lastResult && state.lastResult.retryInMs > 0) {
        schedule(state.lastResult.retryInMs);
      }
    } catch (e) {
      state.error = (e && e.message) || String(e);
      warn("扫描异常", e);
    } finally {
      // MutationObserver 的回调在本轮同步任务之后才跑，光靠标志位挡不住
      // 我们自己造成的变更；把记录队列清空，否则会自激成死循环。
      if (state.observer) state.observer.takeRecords();
      state.lastPassMs = Math.round((typeof performance !== "undefined" ? performance.now() : Date.now()) - t0);
      state.lastPassAt = Date.now();
      // 把"词典有没有读进来 / 这一首标上了几行"留一份在 localStorage 里
      reportStatus();
    }
  }

  /**
   * 合并短时间内的多次触发，最多排一个待执行的 pass。
   *
   * delay=0 表示「观测到 DOM 变了，要立刻补注音」：必须赶在下一帧绘制之前
   * 跑完，否则那一帧画出来就是没有注音的样子 —— 肉眼就是一闪。
   *
   * 但如果上一轮本身就很慢（大页面 / 逐字歌词：一轮几十毫秒），"每 40ms 再跑一轮"
   * 就等于把主线程占满，歌词动画直接变卡。所以这里按上一轮的耗时自适应拉长间隔：
   * 一轮 80ms 就至少隔 160ms 再跑，宁可晚一点补，也不让画面掉帧。
   */
  var MIN_PASS_GAP_MS = 40;
  function schedule(delay) {
    if (state.timer) return;
    var d = delay == null ? 250 : delay;
    if (d > 0) {
      state.timer = setTimeout(function () {
        state.timer = null;
        pass();
      }, d);
      return;
    }
    var gap = MIN_PASS_GAP_MS;
    if (state.lastPassMs > 30) gap = Math.min(250, Math.round(state.lastPassMs * 2));
    var since = Date.now() - (state.lastPassAt || 0);
    var wait = since < gap ? gap - since : 0;
    var run = function () {
      state.timer = null;
      state.timerIsRaf = false;
      if (typeof document !== "undefined" && document.hidden) {
        // 窗口在后台：没必要扫，回来再说
        state.timer = setTimeout(run, 500);
        return;
      }
      pass();
    };
    if (wait > 0) {
      state.timer = setTimeout(run, wait);
      return;
    }
    if (typeof requestAnimationFrame === "function") {
      state.timer = requestAnimationFrame(run);
      state.timerIsRaf = true;
    } else {
      state.timer = setTimeout(run, 0);
    }
  }

  /*
   * 变更是否和歌词有关。
   *
   * **整页都在变**：网易云自己的界面（歌单、评论、侧栏、播放页控制条）每一帧都在改 DOM，
   * 而 observer 挂在整个 body 上 —— 以前任何一处改动都会排一轮注音扫描
   * （findRegions 是 11 个选择器横扫文档），于是"整个网易云都卡"。
   * 这里先花几次 parentNode 走一圈判断改动是不是落在歌词 / 播放栏里，不是就直接忽略。
   */
  var RE_LYRIC_HOST = /(^|[\s_-])(m-lyric|lyric|lyrics|rnp-lyrics|rnp-lyrics-line|rnp-karaoke|lyricbar|m-playbar|playbar|songName|artistName|nowPlaying)([\s_-]|$)/i;
  function touchesLyrics(node) {
    var el = node && node.nodeType === 1 ? node : node && node.parentNode;
    for (var d = 0; el && d < 14; el = el.parentNode, d++) {
      if (!el || el.nodeType !== 1) continue;
      if (el.hasAttribute && el.hasAttribute("data-wk-region")) return true;
      if (el.hasAttribute && el.hasAttribute("data-wk-font")) return true;
      var cn = typeof el.className === "string" ? el.className : "";
      if (cn && RE_LYRIC_HOST.test(cn)) return true;
    }
    return false;
  }

  function startObserver() {
    if (state.observer) return;
    var observer = new MutationObserver(function (records) {
      try {
        for (var i = 0; i < records.length; i++) {
          var r = records[i];
          /*
           * 逐字歌词换行时 RNP 只改两样东西：这一行的 `offset` 属性、以及每个
           * 词格的 inline style（当前行才有逐字时长）。这两样不改就发现不了
           * 「这一行开始唱了」—— 跨格词的时长要在那一刻重新加一次。
           * style 每帧都在变，只认 offset（一行只变一次）。
           */
          if (r.type === "attributes") {
            if (r.attributeName !== "offset") continue;
            if (!touchesLyrics(r.target)) continue;
            schedule(0);
            return;
          }
          if (r.type !== "characterData" && r.type !== "childList") continue;
          if (!touchesLyrics(r.target)) continue;
          schedule(0);
          return;
        }
      } catch (e) {
        warn("MutationObserver 回调异常", e);
      }
    });
    state.observer = observer;
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["offset"],
    });

    // 兜底：observer 可能漏掉（React 换了元素、或我们自己在 pass 里清了记录）。
    // 但先花一次选择器确认页面上真有一块歌词 —— 没有就别排扫描了。
    state.tickTimer = setInterval(function () {
      if (!config.enabled || !state.annotator) return;
      try {
        if (!document.querySelector(".m-lyric, ul.lyric, .rnp-lyrics, .rnp-lyrics-line, .m-playbar")) return;
      } catch (e) {
        return;
      }
      schedule(0);
    }, 1500);
    if (state.tickTimer && typeof state.tickTimer.unref === "function") state.tickTimer.unref();
  }

  // ------------------------------------------------------------ 启用/禁用

  function enable() {
    if (!state.annotator) return;
    if (!state.applied) {
      state.applied = true;
      startObserver();
    }
    // 停用时把 <style> 一并摘掉了，启用时要补回来
    updateStyles();
    schedule(0);
  }

  function disable() {
    state.applied = false;
    if (state.timer) {
      clearTimeout(state.timer);
      if (state.timerIsRaf && typeof cancelAnimationFrame === "function") cancelAnimationFrame(state.timer);
      state.timer = null;
      state.timerIsRaf = false;
    }
    /*
     * 停用要把观察器 / 兜底定时器一起收掉：以前只停了状态标志，
     * observer 还挂在 body 上、每 1.5 秒的 timer 也还在跑（虽然 pass 会早退）。
     */
    if (state.observer) {
      try {
        state.observer.disconnect();
      } catch (eObs) {
        /* 已经断开 */
      }
      state.observer = null;
    }
    if (state.tickTimer) {
      clearInterval(state.tickTimer);
      state.tickTimer = null;
    }
    if (state.annotator) state.annotator.restoreAll();
    // 内联行高是我们写的，停用时要一起收走（DOM 还原测试会逐字节比对）
    clearLineHeights();
    if (typeof WKAnnotate !== "undefined" && WKAnnotate.removeStyles) {
      WKAnnotate.removeStyles(document);
    }
  }

  function rescan() {
    if (state.annotator) state.annotator.restoreAll();
    if (state.corrector) state.corrector.retryMisses();
    schedule(0);
  }

  /*
   * 把这些行**重扫一遍**（大模型的读音答案回来了用）。
   *
   * 为什么不能只 relabel()：答案可能把两个已经注好的 ruby 合成一个词，
   * relabel 只会改写已有 ruby 的读音，合不成一个，旧的错切分会一直留在屏幕上。
   * 攒一下再扫（每行都整块重扫会看着在闪）。
   */
  var rescanLinePending = {};
  var rescanLineTimer = null;
  function rescanLines(lines) {
    for (var i = 0; lines && i < lines.length; i++) rescanLinePending[lines[i]] = 1;
    if (rescanLineTimer) return;
    rescanLineTimer = setTimeout(function () {
      rescanLineTimer = null;
      var want = rescanLinePending;
      rescanLinePending = {};
      if (!config.enabled || !state.annotator || !state.annotator.rescanRegions) return;
      var regions = [];
      try {
        regions = state.annotator.findRegions("lyrics");
      } catch (e) {
        return;
      }
      /*
       * 按"包含"匹配就够了：调用方给的可能是宿主可见原文（RNP 里带罗马音 / 翻译），
       * 和区域原文不是逐字节相等。宁可多重扫一行，也别漏掉那一行。
       */
      var hit = [];
      for (var j = 0; j < regions.length; j++) {
        var t = regionText(regions[j]);
        if (!t) continue;
        for (var k2 in want) {
          if (!Object.prototype.hasOwnProperty.call(want, k2)) continue;
          if (!k2) continue;
          if (t.indexOf(k2) >= 0 || k2.indexOf(t) >= 0) {
            hit.push(regions[j]);
            break;
          }
        }
      }
      if (!hit.length) return;
      try {
        state.annotator.rescanRegions(hit);
      } catch (e2) {
        /* 重扫失败不影响别处 */
      }
      notifyConfigUI();
    }, 400);
  }

  /**
   * 日语歌的歌词字体。
   *
   * 两条腿一起走，为什么：
   *   - 样式表（<head> 里那条规则）覆盖面广，但真机上**不生效** —— 播放页的歌词
   *     NCM 自己用更高优先级的规则（或内联样式）钉死了 font-family，我们的 !important
   *     照样输。面板里的预览用的是内联样式，所以预览有效、歌词没效，就是这个原因。
   *   - 所以真正起作用的是**内联样式**：给注音层已经标过的区域（[data-wk-region]）逐个
   *     写 `style="font-family: … !important"`，只有它压得过页面自己的规则。
   *     每个元素只写一次（值相同就跳过），关掉时按印记 data-wk-font 撤掉。
   *
   * 样式表留着当兜底：还没注过音的行（第一轮之前）先按它渲染，不至于闪一下。
   */
  var jpFontCss = null;

  /** 罗马音 / 翻译 / 占位那一类行：注音层不碰，字体也不许换（换了中文翻译行会变日文字形） */
  var RE_FONT_SKIP = /rnp-lyrics-(?:overview-)?line-(?:romaji|translated|translation|placeholder)|lyricSubLine|lyricSubText|lyricTrans|(?:^|[\s_-])(?:romaji|romanized|translated|translation|transLine|transText)(?:[\s_-]|$)/i;

  function fontSkipped(el) {
    var cn = el && typeof el.className === "string" ? el.className : "";
    return RE_FONT_SKIP.test(cn);
  }

  /**
   * 这一行该不该换日文字体。
   *
   * 判据看这一行**自己的直接文本**长什么样，不按选择器猜：
   *   - 直接文本里有假名 -> 日文原文行，换
   *   - 罗马音 / 中文翻译那一类（class 已经是这几种）-> 不换
   *   - 直接文本里没有汉字（纯拉丁 = 罗马音行）-> 不换
   *   - 有汉字但明显是中文（core/cn-line.js 判）-> 不换
   *   - 其余（纯汉字日文行，比如 `東京`）-> 换
   */
  function ownText(el) {
    var t = "";
    try {
      for (var n = el.firstChild; n; n = n.nextSibling) {
        if (n.nodeType === 3) t += n.nodeValue || "";
        /*
         * 整行改写之后，这一行自己的文字全在 `span.wk-line` 里（注音层把
         * 一行的内容包成一个 wrap，见 annotate.js 的 wrapLineNow）。
         * 不把它算成"这一层自己的文本"，行高 / 日文字体的目标就会落到 wrap 上 ——
         * 真机现象：`line-height` 写进了 span，统一行距看起来完全没生效。
         */
        else if (n.nodeType === 1 && RE_WRAP_LINE.test(String(n.className || ""))) {
          t += originalText(n);
        }
      }
    } catch (e) {
      return "";
    }
    return t;
  }

  function wantsJapaneseFont(el, text) {
    var t = typeof text === "string" ? text : ownText(el);
    if (!t) return false;
    if (RE_KANA_ANY.test(t)) return true;
    if (fontSkipped(el)) return false;
    if (!/[\u4E00-\u9FFF]/.test(t)) return false;
    /*
     * 和注音层用同一套「这一行是不是日文」的判据。
     * 以前这里只问 isChineseLine，中文歌里那些"没有中文特有字形"的纯汉字行
     * （`不用害怕` / `毫不得意`）就全被换成了日文字形（真机现象：中文歌词显示成日文字体）。
     */
    if (typeof WKCnLine !== "undefined" && WKCnLine.isChineseLine && WKCnLine.isChineseLine(t)) return false;
    return lineLooksJapanese(t);
  }

  /**
   * 找出"真的要换字体"的最内层元素。
   *
   * 为什么不能直接给区域容器写字体：真机上"极简歌词"那种一行的三行排版是把
   * 原文 / 罗马音 / 中文翻译塞进**同一个容器**的，给容器写 font-family，三行一起变 ——
   * 中文和罗马字按日文字形渲染，很丑。所以往下钻，只认"自己的直接文本里有假名"的那一层。
   */
  function fontTargets(root) {
    var out = [];
    function walk(el) {
      if (!el || el.nodeType !== 1) return;
      var own = ownText(el);
      if (own && wantsJapaneseFont(el, own)) {
        out.push(el);
        return; // 这一层就是原文行，不再往下
      }
      for (var c = el.firstElementChild; c; c = c.nextElementSibling) walk(c);
    }
    walk(root);
    return out;
  }

  /**
   * 找出"每一行原文"的最内层元素（行距写在这上面）。
   *
   * 为什么不能直接写在**区域**上：RNP 一个区域是 `div.rnp-lyrics-line`，
   * 里面装着 `-original` / `-romaji` / `-translated` 三层 —— 给区域写 line-height，
   * 罗马音和翻译那两行也会跟着变（真机现象：音译/翻译行的行距也被改了）。
   * 所以往下钻到"自己有直接文本、又不是音译/翻译层"的那一层。
   */
  function lineTargets(root) {
    var out = [];
    function walk(el) {
      if (!el || el.nodeType !== 1) return;
      if (fontSkipped(el)) return; // -romaji / -translated / 占位行
      var own = ownText(el);
      // 只有空白（换行 / 缩进）不算"这一层是原文行"，继续往下钻
      if (own && own.replace(/\s+/g, "")) {
        out.push(el);
        return; // 这一层就是一行原文，不再往下
      }
      for (var c = el.firstElementChild; c; c = c.nextElementSibling) walk(c);
    }
    walk(root);
    return out;
  }

  /**
   * 把字体写进目标元素的内联样式；family 为空 = 撤掉我们写过的那些。
   *
   * 真机上只有内联样式压得过播放页自己的规则（面板预览也是内联，所以预览一直有效）。
   */
  function applyJapaneseFontInline(family, regions) {
    var targets = [];
    var seen = [];
    function add(el) {
      if (!el || el.nodeType !== 1 || !el.style) return;
      if (seen.indexOf(el) >= 0) return;
      seen.push(el);
      targets.push(el);
    }
    function scan(root) {
      var list = fontTargets(root);
      for (var i = 0; i < list.length; i++) add(list[i]);
    }
    /*
     * 行元素：优先用 pass 已经算好的那一批（省掉一次 findRegions —— 那是 11 个
     * 选择器横扫整个文档，每 2 秒一次就够卡了）。
     */
    if (regions && regions.length) {
      for (var r = 0; r < regions.length; r++) scan(regions[r]);
    } else {
      try {
        var tagged = document.querySelectorAll("[data-wk-region]");
        for (var i = 0; i < tagged.length; i++) scan(tagged[i]);
      } catch (e) {
        /* 查不到就算了 */
      }
      try {
        if (state.annotator && state.annotator.findRegions) {
          var found = state.annotator.findRegions("lyrics");
          for (var j = 0; j < found.length; j++) scan(found[j]);
        }
      } catch (e2) {
        /* 同上 */
      }
    }
    /*
     * 以前写过、现在不该写的元素也要能撤掉（换行 / 语言变了 / 关掉开关）。
     * 这些元素上一定留着 data-wk-font 印记，直接按它找。
     */
    try {
      var marked = document.querySelectorAll("[data-wk-font]");
      for (var m = 0; m < marked.length; m++) {
        var old = marked[m];
        if (targets.indexOf(old) >= 0) continue;
        if (family && wantsJapaneseFont(old)) add(old);
        else {
          try {
            old.style.removeProperty("font-family");
            old.removeAttribute("data-wk-font");
          } catch (eOld) {
            /* 撤不掉就算 */
          }
        }
      }
    } catch (e3) {
      /* 同上 */
    }
    for (var k = 0; k < targets.length; k++) {
      var el = targets[k];
      try {
        if (family) {
          var now = el.style.getPropertyValue("font-family");
          var pri = el.style.getPropertyPriority("font-family");
          if (now !== family || pri !== "important") el.style.setProperty("font-family", family, "important");
          if (el.getAttribute("data-wk-font") !== "1") el.setAttribute("data-wk-font", "1");
        } else if (el.getAttribute("data-wk-font") === "1") {
          el.style.removeProperty("font-family");
          el.removeAttribute("data-wk-font");
        }
      } catch (e4) {
        /* 单个元素写不进去不影响其它行 */
      }
    }
  }

  var jpFontAt = 0;
  var jpFontApplied = null; // 上一轮实际写下去的开关状态（true / false / null=没写过）
  /**
   * @param {boolean} [force] 改设置 / 换歌时强制重算
   * @param {Array<Element>} [regions] pass 已经算好的原文行（别自己再查一遍 DOM）
   * @param {number} [changed] 这一轮注音改了几个节点（改了才需要给新行补字体）
   */
  function updateJapaneseFont(force, regions, changed) {
    /*
     * 字体这件事以前每 2 秒扫一遍：`querySelectorAll("[data-wk-region]")` +
     * `findRegions("lyrics")`（11 个选择器横扫整个文档）+ 逐元素走子树 ——
     * 整首歌词几十行、几百个节点，每秒半次就足够让整个客户端发涩
     * （用户报的「整个网易云都卡」）。
     *
     * 现在只在真的有用时才动：开关变了、换歌了、或者这一轮刚注了新行。
     */
    var now = Date.now();
    var want = config.jpnFont === true && songLooksJapanese();
    /*
     * 一条就够：`changed === 0 && want === jpFontApplied && 8 秒内`。
     * （以前下面还有一条 1000ms 的"节流"，条件被这一条完全包含，永远走不到 ——
     *  注释里写的 1 秒节流其实并不存在，删掉免得后人对着一行死代码猜。）
     */
    if (!force && changed === 0 && want === jpFontApplied && now - jpFontAt < 8000) return;
    jpFontAt = now;
    jpFontApplied = want;
    if (want) applyJapaneseFontInline(fontStack(config.jpnFontFamily), regions);
    else applyJapaneseFontInline("", regions);
    /*
     * 样式表整个不用了：它只能按选择器命中，而真机上"原文 / 罗马音 / 翻译"常常在同一个
     * 容器里（或者都匹配同一批选择器），写成 `SEL, SEL *` 会连子节点一起换。
     * 真正起作用的一直是内联样式（面板预览也是内联），这里只负责把老版本留下的样式表收走。
     */
    try {
      var el = document.getElementById("lyric-ruby-font");
      if (el && el.parentNode) el.parentNode.removeChild(el);
    } catch (e) {
      /* 没有就算了 */
    }
    jpFontCss = want ? "inline" : "";
  }

  /**
   * 统一行距。
   *
   * 有注音的行会被 <rt> 撑高一点，于是"唱到那行时整块歌词往上跳"。
   * 只靠 rt 的 line-height 归零不够（不同歌词插件对行高的写法不一样），
   * 干脆给**每一行原文**一个固定的 line-height：有注音、没注音一样高。
   *
   * 只碰原文行，**不碰音译 / 翻译**：以前写的是一条 CSS 规则
   * （`ul.lyric li p` + `[data-wk-region]`），而网易云默认页一行是
   * `li.line > p × 2`（第一个 p 原文、第二个 p 中文翻译）—— 选择器把翻译那一行
   * 也一起改了行高（真机现象：音译/翻译行忽宽忽窄，和原文对不上）。
   * 现在改成**逐元素内联样式**，作用的正是注音层认下的那些"原文行"
   * （findRegions("lyrics") 已经把翻译层和 RNP 的 -romaji / -translated 踢掉了）。
   */
  var lhEls = [];
  /** 撤掉所有内联行高（停用 / 关掉开关时用） */
  function clearLineHeights() {
    for (var i = 0; i < lhEls.length; i++) {
      try {
        if (lhEls[i] && lhEls[i].style) lhEls[i].style.removeProperty("line-height");
      } catch (e) {
        /* 元素已经丢了就算了 */
      }
    }
    lhEls = [];
  }
  /**
   * @param {Array<Element>} [regions] 这次要覆盖的"原文行"，由 annotate 的 pass() 交回来。
   *        不给时自己查一遍（改设置、面板预览这种一次性调用）。
   *
   * 性能上必须做到两件事，否则歌词滚动会发涩（真机报过"卡"）：
   *   1. 不要自己再调 findRegions("lyrics") —— 那是 11 个选择器 + 逐元素可见性判断，
   *      每轮扫描多查一遍 DOM，代价比注音本身还大；
   *   2. 已经写过同一个值的元素**一个字都别再写** —— 写 style 会触发样式重算，
   *      每轮给几十行写一遍就是稳定掉帧。
   */
  function updateLineHeight(regions) {
    var want = config.uniformLineHeight !== false;
    var lh = Number(config.lineHeight);
    if (!(lh >= 1.1 && lh <= 3)) lh = 1.6;
    var v = String(lh);
    var list = regions;
    if (!list && want && state.annotator && state.annotator.findRegions) {
      try {
        list = state.annotator.findRegions("lyrics");
      } catch (e) {
        list = [];
      }
    }
    if (!list) list = [];
    /*
     * 区域 -> 真正的"原文行"那一层（RNP 的区域包着 romaji / translated 三层，
     * 写在这上面那两行也会跟着变）。这一步只是往下钻一层，很便宜。
     */
    if (list.length) {
      var leaves = [];
      for (var li0 = 0; li0 < list.length; li0++) {
        var sub = lineTargets(list[li0]);
        if (!sub.length) continue;
        for (var sj = 0; sj < sub.length; sj++) leaves.push(sub[sj]);
      }
      list = leaves;
    }
    if (!want) {
      // 关掉开关：把写过的内联行高全撤掉，然后什么都不加
      clearLineHeights();
      try {
        var css0 = document.getElementById("lyric-ruby-lineheight");
        if (css0 && css0.parentNode) css0.parentNode.removeChild(css0);
      } catch (e6) {
        /* 没有就算了 */
      }
      return;
    }
    // 稳态：这一批元素身上已经都是这个值 → 直接返回（这条是滚动流畅的关键）
    if (want && list.length === lhEls.length) {
      var same = true;
      for (var s = 0; s < list.length; s++) {
        var el0 = list[s];
        if (el0 !== lhEls[s] || !el0 || !el0.style) {
          same = false;
          break;
        }
        try {
          if (el0.style.getPropertyValue("line-height") !== v) {
            same = false;
            break;
          }
        } catch (e0) {
          same = false;
          break;
        }
      }
      if (same) return;
    }
    // 撤掉已经不在这一批里的（换歌 / 关掉开关）
    for (var i = lhEls.length - 1; i >= 0; i--) {
      var old = lhEls[i];
      if (list.indexOf(old) >= 0) continue;
      lhEls.splice(i, 1);
      try {
        if (old && old.style) old.style.removeProperty("line-height");
      } catch (e2) {
        /* 元素已经被丢掉就算了 */
      }
    }
    if (want) {
      for (var k = 0; k < list.length; k++) {
        var el = list[k];
        if (!el || !el.style) continue;
        var cur = "";
        try {
          cur = el.style.getPropertyValue("line-height");
        } catch (e3) {
          cur = "";
        }
        if (cur !== v) {
          try {
            el.style.setProperty("line-height", v, "important");
          } catch (e4) {
            continue;
          }
        }
        if (lhEls.indexOf(el) < 0) lhEls.push(el);
      }
    }
    // 1.8.0 之前写的是样式表，留在这里会连翻译行一起改，收走
    try {
      var css = document.getElementById("lyric-ruby-lineheight");
      if (css && css.parentNode) css.parentNode.removeChild(css);
    } catch (e5) {
      /* 没有就算了 */
    }
  }

  function updateStyles() {
    if (typeof WKAnnotate !== "undefined" && WKAnnotate.applyStyles) {
      WKAnnotate.applyStyles(document, {
        rtSize: config.rtSize,
        rtOpacity: config.rtOpacity,
      });
    }
  }

  /*
   * 改了一个配置项之后要做什么 —— BetterNCM 设置页和 RNP 播放页「注音」栏共用这一份。
   * 以前这段写在设置面板的 change 回调里，RNP 那边要再加一遍；现在只有这一处。
   */
  var NEEDS_RESCAN = ["annotateAll", "scope", "customSelector", "annotateNonJapanese", "annotateHanzi", "annotateHangul", "annotateLatin", "annotateLatinJa", "furigana", "furiganaKana", "furiganaOverrides"];
  // 字体只影响渲染，不用重扫：清掉缓存值让它下一轮重算一遍样式表
  var NEEDS_FONT = ["jpnFont", "jpnFontFamily"];
  var NEEDS_LINEHEIGHT = ["uniformLineHeight", "lineHeight"];
  var NEEDS_RESTYLE = ["rtSize", "rtOpacity"];

  function applyConfigChange(key) {
    saveConfig();
    updateStyles();
    if (key === "enabled") {
      config.enabled ? enable() : disable();
      return;
    }
    if (key === "online") {
      if (state.corrector) state.corrector.setOnline(config.online);
      if (config.online) rescan();
      return;
    }
    if (key === "externalProvider") {
      // 设置面板里换"查询哪家"：和 RNP 面板走同一套（清状态、作废旧请求、重扫）
      externalState.key = null;
      externalState.index = null;
      externalState.loading = false;
      externalState.url = "";
      externalGen++;
      externalState.skipFile = true;
      externalState.status = "等待获取";
      refreshExternalUI();
      rescan();
      return;
    }
    if (key === "externalCacheDir") {
      // 缓存目录换了：索引和"已获取"状态都属于旧目录
      externalState.key = null;
      externalState.index = null;
      externalState.loading = false;
      externalState.url = "";
      externalGen++;
      refreshExternalUI();
      rescan();
      return;
    }
    if (key.indexOf("llm") === 0) {
      // 接口地址 / 模型 / key 变了，把新配置推给客户端再重扫：
      // 关掉或清空 key 时，已经命中缓存的那些词也要退回去，所以必须重扫
      if (state.llm) {
        state.llm.configure({
          enabled: config.llmEnabled !== false,
          endpoint: config.llmEndpoint,
          model: config.llmModel,
          key: config.llmKey,
        });
      }
      rescan();
      return;
    }
    if (NEEDS_RESCAN.indexOf(key) >= 0) {
      // 自定义读音改了要先灌进振假名层，再重扫才会用新读音
      if (key === "furiganaOverrides" && typeof WKFurigana !== "undefined" && WKFurigana.clearCache) {
        WKFurigana.clearCache();
      }
      rescan();
      return;
    }
    if (NEEDS_LINEHEIGHT.indexOf(key) >= 0) {
      updateLineHeight();
      return;
    }
    if (NEEDS_FONT.indexOf(key) >= 0) {
      // 字体只改渲染：清掉缓存值，下一轮 pass 重算一次
      jpFontCss = null;
      updateJapaneseFont(true);
      return;
    }
    if (NEEDS_RESTYLE.indexOf(key) >= 0) {
      if (state.annotator) state.annotator.restoreAll();
      schedule(0);
    }
  }

  // ------------------------------------------------------------ 设置面板

  var REPO = REPO_URL;

  function buildConfigUI() {
    var root = document.createElement("div");
    root.id = "lyric-ruby-config";
    root.innerHTML =
      "<style>" +
      "#lyric-ruby-config { font-size: 14px; line-height: 1.9; }" +
      "#lyric-ruby-config h3 { margin: 12px 0 4px; font-size: 15px; }" +
      "#lyric-ruby-config .wk-row { margin: 3px 0; }" +
      "#lyric-ruby-config .wk-source { margin: 6px 0 10px; padding: 8px 10px; border: 1px solid rgba(128,128,128,.3); border-radius: 8px; background: rgba(128,128,128,.06); }" +
      "#lyric-ruby-config .wk-hint { opacity: .65; font-size: 12px; line-height: 1.5; }" +
      "#lyric-ruby-config .wk-cache-list { max-height: 220px; overflow: auto; font-size: 13px; line-height: 1.8; }" +
      "#lyric-ruby-config .wk-cache-row { display: flex; gap: 8px; align-items: center; justify-content: space-between; border-bottom: 1px solid rgba(128,128,128,.15); padding: 2px 0; }" +
      "#lyric-ruby-config .wk-cache-row span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }" +
      "#lyric-ruby-config input[type=text], #lyric-ruby-config input[type=password] { width: 300px; padding: 2px 6px; }" +
      "#lyric-ruby-config textarea { width: 320px; padding: 4px 6px; font-family: inherit; font-size: 13px; line-height: 1.5; vertical-align: top; }" +
      "#lyric-ruby-config .wk-preview { padding: 8px 10px; border: 1px solid rgba(128,128,128,.35); border-radius: 6px; font-size: 18px; }" +
      "#lyric-ruby-config .wk-preview-trans { margin-top: 2px; font-size: 14px; opacity: .6; }" +
      "#lyric-ruby-config .wk-preview { background: linear-gradient(darkslategray 0%, midnightblue 100%); color: #fff; }" +
      "#lyric-ruby-config .wk-pv-line { font-size: 22px; line-height: 2.3; }" +
      "#lyric-ruby-config .wk-pv-line.wk-pv-dim { font-size: 17px; line-height: 2.5; }" +
      "#lyric-ruby-config .wk-preview rt.wk-rt { font-size: 55%; line-height: 1.1; }" +
      "#lyric-ruby-config .wk-pv-bold { font-weight: bold; }" +
      "#lyric-ruby-config .wk-pv-dim { font-size: 18px; opacity: .75; }" +
      "#lyric-ruby-config .wk-layer { display: flex; align-items: center; gap: 6px; line-height: 1.8; }" +
      "#lyric-ruby-config .wk-layer-name { min-width: 110px; }" +
      "#lyric-ruby-config .wk-layer-note { opacity: .6; font-size: 12px; flex: 1; }" +
      "#lyric-ruby-config .wk-layer-btn { min-width: 26px; }" +
      "#lyric-ruby-config .wk-layer-btn[disabled] { opacity: .35; }" +
      "#lyric-ruby-config .wk-layer-warn { color: #e8a33d; margin-top: 4px; }" +
      "#lyric-ruby-config .wk-warn { color: #e8a33d; }" +
      "#lyric-ruby-config .wk-links { margin-bottom: 4px; }" +
      "#lyric-ruby-config .wk-links a { margin-right: 14px; }" +
      // 高级设置整块折叠：面板默认只有"开关 / 大模型 / 预览"三块，其余收起来
      "#lyric-ruby-config details.wk-adv { margin-top: 12px; border-top: 1px solid rgba(128,128,128,.25); padding-top: 6px; }" +
      "#lyric-ruby-config details.wk-adv > summary { cursor: pointer; opacity: .8; }" +
      "#lyric-ruby-config details.wk-adv > summary:hover { opacity: 1; }" +
      "</style>" +
      '<div class="wk-links">' +
      '<a href="#" data-open="' + REPO + '">源码仓库</a>' +
      '<a href="#" data-open="' + REPO + '/issues">反馈问题</a>' +
      "</div>" +
      /*
       * 主面板只放"天天会动的开关"。其余（接口 / 外观细节 / 范围 / 读音顺序 / 用量 / 操作）
       * 全部收进下面那个「高级设置」折叠里 —— 原来两家的设置项按"用户还是要调得到"合并进来：
       * 振假名写法、日文字体（含字体名）、字号，一样不少，只是不再占着主面板。
       */
      '<div class="wk-row"><label><input type="checkbox" data-k="enabled"> <b>启用注音</b></label></div>' +
      '<div class="wk-row wk-hint"><span data-v="health"></span> <button data-a="dictRetry">重试词典</button></div>' +
      '<div class="wk-source">' +
      '<div class="wk-row"><b>读音来源</b> <select data-src>' +
      '<option value="dict">离线词典</option><option value="external">外部网站 · UtaTen / Uta-net</option>' +
      '</select> <span data-v="extStatus"></span></div>' +
      '<div class="wk-row"><label>查询哪家 <select data-k="externalProvider">' +
      '<option value="auto">自动（先 UtaTen，没有再试 Uta-net）</option>' +
      '<option value="utaten">只用 UtaTen</option>' +
      '<option value="utanet">只用 Uta-net</option>' +
      "</select></label></div>" +
      '<div class="wk-hint">词典完全离线。外部网站按歌名 / 歌手查 UtaTen（有振假名），没有收录时再查 Uta-net' +
      "（只有罗马音，按行对齐成读音）；命中的行用网站读音，对不上的行回退词典 / 音译 / 大模型。" +
      "只对日语歌生效，仅限个人学习。</div>" +
      '<div class="wk-row"><button data-a="extRetry">重新获取本首</button> ' +
      '<button data-a="extOpen">查看来源网页</button> <button data-a="extRevoke">撤销网站同意</button></div>' +
      '<div class="wk-row"><label>手动指定歌词页 <input type="text" data-manual placeholder="https://utaten.com/lyric/…/"></label></div>' +
      "</div>" +
      "<h3>日语歌词</h3>" +
      '<div class="wk-row"><label><input type="checkbox" data-k="furigana"> 标振假名</label> ' +
      '<select data-k="furiganaKana"><option value="hiragana">平假名</option><option value="katakana">片假名</option></select></div>' +
      '<div class="wk-row"><label><input type="checkbox" data-k="jpnFont"> 日语歌词用日文字体</label></div>' +
      "<h3>其它语言</h3>" +
      '<div class="wk-row"><label><input type="checkbox" data-k="annotateLatin"> 西文歌词标片假名</label></div>' +
      '<div class="wk-row"><label><input type="checkbox" data-k="annotateLatinJa"> 日语歌里夹的西文也标</label></div>' +
      '<div class="wk-row"><label><input type="checkbox" data-k="annotateHanzi"> 中文歌词标普通话读音</label></div>' +
      '<div class="wk-row"><label><input type="checkbox" data-k="annotateHangul"> 朝鲜语歌词标朝鲜语读音</label></div>' +
      "<h3>大模型校正</h3>" +
      /*
       * 大模型管两件事：西文词的片假名读音（词典没收录、规则只能拼个大概的那些，
       * `kaleidoscope` → カレイドスコープ）、中文歌词的多音字（行 xíng / háng）。
       * **日语汉字的振假名不走它**（用户明确要求删掉那一路）：那一路的读音只来自
       * 词典 / 罗马音 / 网站 / 规则，可复现、不花钱、不会因为模型换个答案就变。
       */
      '<div class="wk-row"><label><input type="checkbox" data-k="llmEnabled"> 用大模型校正读音</label></div>' +
      '<div class="wk-row"><input type="password" data-k="llmKey" placeholder="大模型 API Key（留空则不用）"> ' +
      '<button data-a="llmTest">测试</button> <span data-v="llmTest"></span></div>' +
      '<div class="wk-hint">管西文词的片假名读音和中文多音字；日语汉字的振假名不用大模型。</div>' +
      "<h3>预览</h3>" +
      '<div class="wk-preview"></div>' +
      '<details class="wk-adv"><summary>高级设置</summary>' +
      "<h3>外观</h3>" +
      '<div class="wk-row"><label>注音字号 <input type="range" data-k="rtSize" min="30" max="120" step="1"> <span data-v="rtSize"></span></label></div>' +
      '<div class="wk-row"><label>注音不透明度 <input type="range" data-k="rtOpacity" min="10" max="100" step="1"> <span data-v="rtOpacity"></span></label></div>' +
      '<div class="wk-row"><label><input type="checkbox" data-k="uniformLineHeight"> 统一行距（有注音/没注音一样高）</label></div>' +
      '<div class="wk-row"><label>行高 <input type="range" data-k="lineHeight" min="1.2" max="2.6" step="0.1"> <span data-v="lineHeight"></span></label></div>' +
      '<div class="wk-row"><label>日文字体 <input type="text" data-k="jpnFontFamily"></label> ' +
      '<button data-a="fontReset">重置</button> <span data-v="fontReset"></span></div>' +
      '<div class="wk-hint">填字体名（逗号分隔多个），只对日语歌生效；清空 = 用默认</div>' +
      "<h3>范围</h3>" +
      '<div class="wk-row"><label>标注范围 <select data-k="scope">' +
      '<option value="all">歌词 + 播放栏 (默认)</option>' +
      '<option value="lyrics">只标歌词</option>' +
      '<option value="titles">只标播放栏</option>' +
      '<option value="custom">自定义选择器</option>' +
      "</select></label></div>" +
      '<div class="wk-row"><label>自定义选择器 <input type="text" data-k="customSelector" placeholder="例如 ul.lyric > li"></label></div>' +
      '<div class="wk-row"><label><input type="checkbox" data-k="annotateAll"> 也标播放栏的歌名 / 歌手</label></div>' +
      '<div class="wk-row"><label><input type="checkbox" data-k="annotateNonJapanese"> 非日语歌也注音 (纯英文 / 西文各语种 / 中文歌)</label></div>' +
      '<div class="wk-row"><label><input type="checkbox" data-k="online"> 规则没把握时联网校正 (免费接口)</label></div>' +
      '<div class="wk-hint">关掉「非日语歌也注音」= 只标日语歌: 整首歌词一个假名都没有的整首跳过; ' +
      "判据看整首, 所以日语歌里的纯英文行照旧注音</div>" +
      "<h3>本地歌词</h3>" +
      '<div class="wk-row"><label>缓存目录 <input type="text" data-k="externalCacheDir" placeholder="留空 = BetterNCM 数据目录/lyrics/jp-furigana"></label></div>' +
      '<div class="wk-hint">每首歌一个 <code>&lt;歌曲ID&gt;.json</code>，格式与 <b>jp-furigana</b> 一致（两个插件可共用同一份缓存）；' +
      "放在插件目录之外，更新插件不会丢；缓存命中不联网。</div>" +
      '<div class="wk-row"><button data-a="cacheRefresh">刷新列表</button> <button data-a="cachePurge">清理旧缓存</button> <span data-v="cacheInfo"></span></div>' +
      '<div class="wk-hint">「清理旧缓存」= 删掉早期版本留下的旧目录 <code>lyrics/lyric-ruby</code> ' +
      "（里面的歌先搬进上面的目录）和 localStorage 里那份整首短缓存；现在的 <code>&lt;歌曲ID&gt;.json</code> 不动。</div>" +
      '<div class="wk-cache-list" data-v="cacheList"></div>' +
      "<h3>接口</h3>" +
      '<div class="wk-row"><label>接口地址 <input type="text" data-k="llmEndpoint"></label></div>' +
      '<div class="wk-row"><label>模型 <input type="text" data-k="llmModel"></label></div>' +
      '<div class="wk-hint">Key 只存本机 localStorage, 不会进仓库; 粘文档里的 <code>base_url</code> 也行, 会自动补成 <code>/chat/completions</code></div>' +
      "<h3>读音来源顺序</h3>" +
      '<div class="wk-hint">越靠上越优先; 把<b>英文音译规则</b>提到在线层前面 = 一个请求都不发 (纯离线)<br>' +
      "记号 / 缩写 / 字母名 (<code>D/N/A</code>、<code>I'll</code>、<code>LDK</code>) 不参与排序, 永远最先判</div>" +
      '<div class="wk-layers"></div>' +
      '<div class="wk-row"><button data-a="layersReset">恢复默认顺序</button> <span data-v="layersReset"></span></div>' +
      "<h3>API 用量</h3>" +
      '<div class="wk-usage"></div>' +
      '<div class="wk-row"><label>输入单价 <input type="number" data-k="usagePriceIn" min="0" step="0.01" style="width:80px"> 元/百万 token　' +
      '输出单价 <input type="number" data-k="usagePriceOut" min="0" step="0.01" style="width:80px"> 元/百万 token</label></div>' +
      '<div class="wk-row">' +
      '<button data-a="usageReset" data-scope="session">清零本次</button> ' +
      '<button data-a="usageReset" data-scope="today">清零今天</button> ' +
      '<button data-a="usageReset" data-scope="all">清零累计</button>' +
      "</div>" +
      "<h3>操作</h3>" +
      '<div class="wk-row">' +
      '<button data-a="rescan">重新扫描</button> ' +
      '<button data-a="resetSong">重置本首读音</button> ' +
      '<button data-a="retry">重试没结果的词</button> ' +
      '<button data-a="exportWords">导出词库素材</button> ' +
      '<button data-a="diag">导出诊断</button> ' +
      '<button data-a="clearCache">清除校正缓存</button>' +
      "</div>" +
      '<div class="wk-row"><span data-v="diag"></span></div>' +
      '<div class="wk-row"><span data-v="learned"></span> ' +
      '<button data-a="learnClear">清空已学会的词</button></div>' +
      "</details>";


    function fmt(key) {
      // 只有字号 / 不透明度是百分数；行高是倍数（1.6），加上 % 会显示成 "1.6%"
      if (key === "lineHeight") return String(config[key]);
      return config[key] + "%";
    }

    var preview = root.querySelector(".wk-preview");
    var layersBox = root.querySelector(".wk-layers");
    var usageBox = root.querySelector(".wk-usage");

    /** 每一层右边那句小字：一眼看出这层现在能不能用 */
    function layerNote(id) {
      if (id === "dict") return "(" + (typeof WKDict !== "undefined" ? WKDict.count : "?") + " 条, 纯离线)";
      if (id === "romaji") return "(歌词里的日式罗马字, 纯离线)";
      if (id === "rule") return "(拼写音译, 永远给得出结果)";
      if (id === "llm") return llmAvailable() ? "(已启用)" : "(没启用 / 没填 key)";
      if (id === "google") return googleAvailable() ? "(已开启)" : "(已关闭)";
      return "";
    }

    function refreshLayers() {
      if (!layersBox) return;
      layersBox.innerHTML = "";
      for (var i = 0; i < config.layerOrder.length; i++) {
        (function (index) {
          var id = config.layerOrder[index];
          var row = document.createElement("div");
          row.className = "wk-layer";

          var name = document.createElement("span");
          name.className = "wk-layer-name";
          name.textContent = (index + 1) + ". " + (LAYER_NAMES[id] || id);
          row.appendChild(name);

          var note = document.createElement("span");
          note.className = "wk-layer-note";
          note.textContent = layerNote(id);
          row.appendChild(note);

          row.appendChild(mkMoveBtn(index, id, -1, "↑"));
          row.appendChild(mkMoveBtn(index, id, 1, "↓"));
          layersBox.appendChild(row);
        })(i);
      }
      /*
       * 挡路提醒：「英文音译规则」对每个词都给得出答案（它就是拼写猜测），
       * 所以排在它下面的同步层永远轮不到 —— 实际就是这么踩的：
       * 把词典往下拖了几格，于是 `the` -> 规则层的 セ、`this` 变黄（也是规则层）、
       * `I'll` 被拆成「イ + ル」= イル，而且大模型也不再被咨询（规则先答了）。
       * 面板里的 ↑↓ 已经不让这么换；这里兜住"手改配置 / 老配置"的情况。
       */
      var blocked = ruleBlocksSync();
      if (blocked.length) {
        var warnEl = document.createElement("div");
        warnEl.className = "wk-hint wk-layer-warn";
        warnEl.textContent =
          "⚠ " + blocked.join(" / ") + " 排在「英文音译规则」下面: 规则对每个词都会给答案, " +
          "这几层 (还有它下面的在线层) 就永远用不上 —— the 会变成规则猜的 セ" +
          "; 点「恢复默认顺序」即可";
        layersBox.appendChild(warnEl);
      } else if (
        config.layerOrder.indexOf("romaji") >= 0 &&
        config.layerOrder.indexOf("romaji") < config.layerOrder.indexOf("dict")
      ) {
        /*
         * 罗马音排在词典前面 —— 它同样"能切成音节就收"，英文词也会被按罗马音读：
         * Shoo→ショオ、Gimme→ギッメ、more→モレ、Do→ド、Re→レ。
         * 罗马字歌多的库这么排确实有道理（能切的都按罗马音），但要知道这个代价；
         * 不改也能用：罗马音行我们本来就会按罗马音读（lineLooksRomaji）。
         */
        var warn2 = document.createElement("div");
        warn2.className = "wk-hint wk-layer-warn";
        warn2.textContent =
          "⚠ 「日式罗马音」排在「离线词典」前面: 它同样是「能切成音节就收」, " +
          "英文词也会被按罗马音读 (Shoo→ショオ、more→モレ、Do→ド); 除非你就是想要这样, " +
          "否则点「恢复默认顺序」更稳";
        layersBox.appendChild(warn2);
      }
    }

    /**
     * 这一对层能不能互换。
     *
     * 「英文音译规则」对每个词都给得出答案（它就是拼写猜测），一旦排到
     * 离线词典 / 日式罗马音前面，那两层就永远轮不到 —— 实际就是这么踩的：
     * 把词典往下拖了几格，于是 `the` -> セ、`this` 变黄（规则层）、
     * `I'll` 被拆成「イ + ル」= イル，而且大模型也不再被咨询（规则先答了）。
     * 所以面板里直接不让这么换；真要"只用规则"就走控制台
     * `WK.layers(['rule','dict',...])`（文档里有）。
     */
    function canSwap(index, delta) {
      var to = index + delta;
      if (to < 0 || to >= config.layerOrder.length) return false;
      var a = config.layerOrder[index];
      var b = config.layerOrder[to];
      var sync = function (x) {
        return x === "dict" || x === "romaji";
      };
      if ((a === "rule" && sync(b)) || (b === "rule" && sync(a))) return false;
      return true;
    }

    function mkMoveBtn(index, id, delta, label) {
      var b = document.createElement("button");
      b.className = "wk-layer-btn";
      b.textContent = label;
      b.setAttribute("data-layer", id);
      b.setAttribute("data-dir", delta < 0 ? "up" : "down");
      var allowed = canSwap(index, delta);
      b.disabled = !allowed;
      if (!allowed) {
        b.title = "「英文音译规则」不能排到「离线词典 / 日式罗马音」前面: 它会给每个词都出答案, 那两层就永远用不上";
      }
      b.addEventListener("click", function () {
        moveLayer(id, delta);
      });
      return b;
    }

    /**
     * 上下调一层。改完顺序必须重扫：已经注过音的词可能要换一个来源，
     * rescan() 会先整篇还原再按新顺序重注（relabel 只管"暂定 -> 最终"）。
     */
    function moveLayer(id, delta) {
      var from = config.layerOrder.indexOf(id);
      var to = from + delta;
      if (from < 0 || to < 0 || to >= config.layerOrder.length) return;
      config.layerOrder[from] = config.layerOrder[to];
      config.layerOrder[to] = id;
      saveConfig();
      applyLayerOrder();
      rescan();
      refreshAll();
    }

    /** 用量区块：把 usage 模块的账本渲染成几行 */
    /*
     * 「学会的词」那一行：模型答案沉淀成的离线词条。
     *
     * 它要做的正是这个 —— 让模型答过的词自动进词库、以后不再花钱问。
     * 这里只说数量：具体哪些词用 `WK.learn.list()` 看（面板塞不下一长串）。
     */
    function refreshLearned() {
      var box = root.querySelector('[data-v="learned"]');
      if (!box) return;
      if (!state.learned) {
        box.textContent = "学会的词: 不可用 (core/learn.js 没注入)";
        return;
      }
      var s = state.learned.stats();
      box.textContent =
        "学会的词: " +
        s.count +
        " 个" +
        (s.pending ? " (还有 " + s.pending + " 个只听过一次, 再听一句就收)" : "") +
        (s.usedSession ? "; 本次用上 " + s.usedSession + " 个 (省下同样多次提问)" : "");
    }

    function refreshUsage() {
      if (!usageBox) return;
      usageBox.innerHTML = "";
      if (!state.usage) {
        usageBox.textContent = "用量统计不可用 (core/usage.js 没注入)";
        return;
      }
      var snap = state.usage.snapshot();
      var priceIn = Number(config.usagePriceIn) || 0;
      var priceOut = Number(config.usagePriceOut) || 0;
      var rows = [
        { label: "本次", bucket: snap.session },
        { label: "今天", bucket: snap.today },
        { label: "累计", bucket: snap.total },
      ];
      for (var i = 0; i < rows.length; i++) {
        var line = document.createElement("div");
        line.className = "wk-usage-row";
        line.textContent = rows[i].label + "：" + usageLine(rows[i].bucket, priceIn, priceOut);
        usageBox.appendChild(line);
      }
      var saved = document.createElement("div");
      saved.className = "wk-hint";
      var llmStats = state.llm ? state.llm.stats() : null;
      var savedHits = (llmStats ? llmStats.cacheHits : 0) + (state.corrector ? state.corrector.stats().memoryHits : 0);
      saved.textContent =
        "缓存命中 " + savedHits + " 次 (这些没发请求)" +
        (priceIn || priceOut ? "" : "; 填了单价才会算花费");
      usageBox.appendChild(saved);
    }

    /** 一个桶一行字：请求/成功/失败/词/字符/token */
    function usageLine(bucket, priceIn, priceOut) {
      var parts = [];
      for (var k = 0; k < USAGE_KINDS.length; k++) {
        var kind = USAGE_KINDS[k];
        var b = bucket[kind];
        if (!b || (!b.requests && !b.failures)) continue;
        var seg = (kind === "llm" ? "大模型 " : "免费接口 ") + b.requests + " 次请求";
        if (b.failures) seg += " (成功 " + b.ok + " / 失败 " + b.failures + ")";
        if (b.words) seg += "・" + b.words + " 词";
        if (b.chars) seg += "・" + b.chars + " 字符";
        // 只有大模型那层有 token（Google 那两个接口不回 usage）；免费接口就算被
        // 灌了 token 也不显示，免得账本看着像是两种计费混在一起
        if (kind === "llm" && (b.promptTokens || b.completionTokens)) {
          seg += "・输入 " + b.promptTokens + " / 输出 " + b.completionTokens + " tok";
        }
        parts.push(seg);
      }
      if (!parts.length) return "还没发过请求";
      var text = parts.join("　|　");
      var money = state.usage.cost(bucket, priceIn, priceOut);
      if (money > 0) text += "　≈ " + money.toFixed(4) + " 元";
      return text;
    }

    /** 从 usage 模块拿两层 id（别在 main.js 里写死一份） */
    var USAGE_KINDS = typeof WKUsage !== "undefined" ? WKUsage.KINDS : ["llm", "google"];

    /**
     * 预览：照 JapaneseFonts 的样子 —— 一个深色框里几行日语示例，汉字带振假名，第二行加粗。
     *
     * 比原来那句英文示例更贴近现在的场景（日语歌），而且字号 / 不透明度 / 振假名写法 /
     * 日文字体 一改，这里马上能看到效果 —— 相当于把两家的预览合成一个。
     * 第三行留一个西文词，提醒"西文字母也照旧注片假名"。
     */
    /**
     * 预览里的英文句子：逐个词取读音（只走本地那几层：词典 -> 字母名 -> 规则）。
     *
     * 为什么不在预览里写死几个词：用户看到的是「预览标不全」，而实际歌词是全的 ——
     * 预览应该和真机一致。这里只取同步层，不会因为打开面板就去问模型。
     */
    function previewEnglishRubies(text) {
      var out = [];
      var re = /[A-Za-z][A-Za-z'\u2019-]*/g;
      var m;
      while ((m = re.exec(text))) {
        var word = m[0];
        var kana = null;
        try {
          var r0 = state.reader ? state.reader.read(word) : null;
          if (r0 && r0.kana) kana = r0.kana;
        } catch (e) {
          kana = null;
        }
        if (!kana) continue;
        out.push([word, kana]);
      }
      return out;
    }

    function refreshPreview() {
      preview.innerHTML = "";
      var kata = config.furiganaKana === "katakana";
      // 每个 ruby 的底字在整行里的位置；写法跟着面板上的「平假名 / 片假名」走
      var lines = [
        {
          text: "天気が良いから",
          rubies: [
            ["天気", kata ? "テンキ" : "てんき"],
            ["良", kata ? "イ" : "い"],
          ],
          bold: false,
        },
        {
          text: "散歩しましょう",
          rubies: [["散歩", kata ? "サンポ" : "さんぽ"]],
          bold: true,
        },
        {
          // 第三、四行：英文句子 —— 读音按真实引擎现算（词典 / 字母名 / 规则），
          // 不是手写一小撮，否则看起来「标不全」。
          text: "Excuse me. Can you tell me how much the shirt is?",
          rubies: previewEnglishRubies("Excuse me. Can you tell me how much the shirt is?"),
          bold: false,
          dim: true,
        },
        {
          text: "Yes, it's nine fifteen.",
          rubies: previewEnglishRubies("Yes, it's nine fifteen."),
          bold: false,
          dim: true,
        },
      ];
      for (var i = 0; i < lines.length; i++) {
        var line = lines[i];
        var row = document.createElement("div");
        row.className = "wk-pv-line" + (line.bold ? " wk-pv-bold" : "") + (line.dim ? " wk-pv-dim" : "");
        var pos = 0;
        /*
           * 按 rubies 给的顺序（就是文本顺序）依次定位。
           *
           * 以前是「按 indexOf 排序，然后从 pos 往后找」：同一句里出现两次 `me` 时，
           * 两次的 indexOf 都指向第一个 me，第二次找不到位置就被跳过，后面的词跟着乱/丢
           * （用户看到的就是「预览标不全」）。现在严格按 pos 往后找一个，重复词也不会丢。
           */
        var pieces = line.rubies.slice();
        for (var j = 0; j < pieces.length; j++) {
          var base = pieces[j][0];
          var reading = pieces[j][1];
          var at = line.text.indexOf(base, pos);
          if (at < 0) continue;
          if (at > pos) row.appendChild(document.createTextNode(line.text.slice(pos, at)));
          var ruby = document.createElement("ruby");
          ruby.className = "wk-ruby";
          ruby.appendChild(document.createTextNode(base));
          var rt = document.createElement("rt");
          rt.className = "wk-rt";
          rt.textContent = reading;
          ruby.appendChild(rt);
          row.appendChild(ruby);
          pos = at + base.length;
        }
        if (pos < line.text.length) row.appendChild(document.createTextNode(line.text.slice(pos)));
        preview.appendChild(row);
      }
      /*
       * 字体：日文字体开着时，预览跟着用那套字体 —— 这正是"换日文字体"要看的东西
       * （中文黑体里的日文汉字笔画是中文写法）。
       */
      try {
        preview.style.fontFamily = config.jpnFont === true ? String(config.jpnFontFamily || "") : "";
      } catch (e) {
        /* 样式挂不上不影响预览内容 */
      }
    }

    function refreshAll() {
      refreshLayers();
      refreshPreview();
      refreshUsage();
      refreshLearned();
      refreshExternalUI();
      renderHealth();
    }

    /*
     * 面板开着的时候每秒轻量刷一下数字（不重跑预览和状态那种重活）。
     *
     * 为什么需要：这些数字是快照，而模型层是在持续干活的 —— 面板上看到
     * 「队列里还有 184 个词在等」时，其实可能下一秒就排完了；反过来，
     * 队列真的卡住时也需要看得出来。不刷新的话，那种"额度满着、
     * 队列一大坨"会像卡死了。面板一关就自己停（isConnected 检查）。
     */
    var liveTimer = setInterval(function () {
      if (!root.isConnected) {
        clearInterval(liveTimer);
        return;
      }
      refreshUsage();
      refreshLearned();
      refreshExternalUI();
      renderHealth();
    }, 1000);

    var inputs = root.querySelectorAll("[data-k]");
    for (var i = 0; i < inputs.length; i++) {
      (function (el) {
        var key = el.dataset.k;
        if (el.type === "checkbox") el.checked = !!config[key];
        else el.value = config[key];

        var commit = function () {
          if (el.type === "checkbox") config[key] = el.checked;
          else if (el.type === "range" || el.type === "number") config[key] = Number(el.value);
          else config[key] = el.value;
          /*
           * 接口地址当场纠正：多数人粘的是文档里的 base_url
           * （`https://api.deepseek.com` 或 `…/v1`），那样 POST 过去是 404。
           * 纠正后的值写回输入框，免得每次都得记住补 `/chat/completions`。
           */
          if (key === "llmEndpoint" && typeof WKLLM !== "undefined" && WKLLM.normalizeEndpoint) {
            var fixed = WKLLM.normalizeEndpoint(config.llmEndpoint);
            if (fixed !== config.llmEndpoint) {
              config.llmEndpoint = fixed;
              el.value = fixed;
            }
          }
          /*
           * key 也当场洗一遍：从网页上复制 key 很容易带上引号、空格，甚至整个
           * "Bearer xxx"。这些都会让请求 401（看到的就是"大模型请求全失败"），
           * 洗完之后写回输入框，免得每次都要自己盯着看有没有多余字符。
           */
          if (key === "llmKey" && typeof WKLLM !== "undefined" && WKLLM.normalizeKey) {
            var clean = WKLLM.normalizeKey(config.llmKey);
            if (clean !== config.llmKey) {
              config.llmKey = clean;
              el.value = clean;
            }
          }
          applyConfigChange(key);
          var out = root.querySelector('[data-v="' + key + '"]');
          if (out) out.textContent = fmt(key);
          refreshAll();
        };
        el.addEventListener("change", commit);
        if (el.type === "range") el.addEventListener("input", commit);

        var out0 = root.querySelector('[data-v="' + key + '"]');
        if (out0) out0.textContent = fmt(key);
      })(inputs[i]);
    }

    /*
     * 读音来源：词典 / 外部网站（UtaTen）。外部网站第一次切过去要先确认条款；
     * 取消就退回词典，不联网。
     */
    var srcSel = root.querySelector("[data-src]");
    function syncSourceUI() {
      if (srcSel) srcSel.value = externalEnabled() ? "external" : "dict";
      refreshExternalUI();
    }
    if (srcSel) {
      syncSourceUI();
      srcSel.addEventListener("change", function () {
        var wantExternal = srcSel.value === "external";
        if (wantExternal && !config.externalConsent) {
          var agreed = false;
          try {
            agreed = window.confirm(
              "外部网站读音来自 UtaTen。\n\n" +
                "歌词和读音的著作权属于权利人及相应网站；以程序方式获取可能违反网站的使用条款，请自行判断并仅用于个人学习。\n\n" +
                "确认后会按歌名 / 歌手联网获取当前歌曲的振假名，并缓存在本机。可以随时在这里切回词典或撤销同意。"
            );
          } catch (eConfirm) {
            agreed = false;
          }
          if (!agreed) {
            srcSel.value = "dict";
            return;
          }
          config.externalConsent = true;
        }
        config.externalUtaten = wantExternal;
        externalState.key = null;
        externalState.index = null;
        externalState.loading = false;
        externalState.url = "";
        externalGen++; // 在途请求一律作废（关掉之后不许再写盘 / 装回索引）
        externalState.status = wantExternal ? "等待获取" : "";
        saveConfig();
        syncSourceUI();
        rescan();
      });
    }

    // 手动指定 UtaTen 歌词页：只存当前歌曲，留空 = 回到自动搜索
    var manualInput = root.querySelector("[data-manual]");
    if (manualInput) {
      var mId = externalIdentity();
      var mKey = externalKeyOf(mId);
      var mMap = config.externalManualUrls && typeof config.externalManualUrls === "object" ? config.externalManualUrls : {};
      manualInput.value = String(mMap[mKey] || "");
      manualInput.addEventListener("change", function () {
        var v = String(manualInput.value || "").replace(/^\s+|\s+$/g, "");
        if (v && !(typeof WKExternal !== "undefined" && WKExternal.providerOfURL && WKExternal.providerOfURL(v) === "utaten")) {
          manualInput.value = "";
          externalState.status = "只接受 UtaTen 的 https 歌词页";
          refreshExternalUI();
          return;
        }
        var map = config.externalManualUrls && typeof config.externalManualUrls === "object" ? config.externalManualUrls : {};
        if (v) map[mKey] = v;
        else delete map[mKey];
        config.externalManualUrls = map;
        saveConfig();
        externalState.key = null;
        externalState.index = null;
        externalState.status = v ? "等待获取（手动页面）" : "";
        refreshExternalUI();
        rescan();
      });
    }

    // ---------------------------------------------------------- 本地歌词（JSON 缓存）
    var cacheListEl = root.querySelector('[data-v="cacheList"]');
    var cacheInfoEl = root.querySelector('[data-v="cacheInfo"]');
    function cacheRow(rec) {
      var row = document.createElement("div");
      row.className = "wk-cache-row";
      var label = document.createElement("span");
      var arts = (rec && rec.artists && rec.artists.length ? " · " + rec.artists.join(" / ") : "");
      label.textContent =
        (rec && rec.title ? rec.title : "（无法读取）") +
        arts +
        (rec && rec.lines ? " · " + rec.lines.length + " 行" : "") +
        (rec && rec.provider ? " · " + (rec.provider === "utanet" ? "Uta-net" : "UtaTen") : "");
      row.appendChild(label);
      if (rec && rec.songId) {
        var del = document.createElement("button");
        del.textContent = "删除";
        del.dataset.del = String(rec.songId);
        row.appendChild(del);
      }
      return row;
    }
    function refreshCacheList() {
      if (!cacheListEl) return;
      cacheListEl.textContent = "读取中…";
      listSongFiles().then(function (ids) {
        if (!cacheListEl) return;
        cacheListEl.textContent = "";
        if (!ids.length) {
          cacheListEl.textContent = "还没有本地歌词（目录：" + externalCacheDir() + "）";
          if (cacheInfoEl) cacheInfoEl.textContent = "";
          return;
        }
        var jobs = [];
        for (var i = 0; i < ids.length && i < 60; i++) jobs.push(readSongFile(ids[i]));
        Promise.all(jobs).then(function (recs) {
          if (!cacheListEl) return;
          cacheListEl.textContent = "";
          for (var j = 0; j < recs.length; j++) cacheListEl.appendChild(cacheRow(recs[j]));
          if (cacheInfoEl) cacheInfoEl.textContent = "共 " + ids.length + " 首" + (ids.length > 60 ? "（只列前 60）" : "");
        });
      });
    }
    if (cacheListEl) {
      cacheListEl.addEventListener("click", function (e) {
        var btn = e.target && e.target.closest ? e.target.closest("[data-del]") : null;
        if (!btn) return;
        var sid = btn.dataset.del;
        var ok = false;
        try {
          ok = window.confirm("删除这首歌的本地歌词（" + songFilePath(sid) + "）？");
        } catch (eConfirm) {
          ok = false;
        }
        if (!ok) return;
        var paths = songFilePaths(sid);
        var jobs = [];
        for (var pi = 0; pi < paths.length; pi++) {
          jobs.push(
            fsRemove(paths[pi]).then(
              function () {},
              function () {}
            )
          );
        }
        Promise.all(jobs).then(function () {
          if (cacheInfoEl) cacheInfoEl.textContent = "已删除";
          refreshCacheList();
        });
      });
      refreshCacheList();
    }

    // 外链交给系统浏览器，直接跳会把网易云本身导航走
    var links = root.querySelectorAll("[data-open]");
    for (var li = 0; li < links.length; li++) {
      (function (a) {
        a.addEventListener("click", function (e) {
          e.preventDefault();
          try {
            betterncm.ncm.openUrl(a.dataset.open);
          } catch (err) {
            warn("打开链接失败", err);
          }
        });
      })(links[li]);
    }

    var actions = root.querySelectorAll("[data-a]");
    for (var ai = 0; ai < actions.length; ai++) {
      (function (b) {
        b.addEventListener("click", function () {
          var what = b.dataset.a;
          if (what === "rescan") {
            rescan();
          } else if (what === "extOpen") {
            var extUrl = externalState.url;
            if (extUrl) {
              try {
                betterncm.ncm.openUrl(extUrl);
              } catch (eOpen) {
                warn("打开来源网页失败", eOpen);
              }
            }
          } else if (what === "extRetry") {
            var extId = externalIdentity();
            var extKey = externalKeyOf(extId);
            externalState.key = null;
            externalState.index = null;
            externalState.loading = false;
            // 用户明确要重查：跳过磁盘上那份 JSON（否则又直接读回来了）
            externalState.skipFile = true;
            externalState.status = "重新获取…";
            refreshExternalUI();
            rescan();
          } else if (what === "extRevoke") {
            config.externalUtaten = false;
            config.externalConsent = false;
            saveConfig();
            if (srcSel) srcSel.value = "dict";
            externalState.key = null;
            externalState.index = null;
            externalState.loading = false;
            externalState.status = "";
            externalState.url = "";
            externalGen++; // 撤销同意后，在途请求回来也不许写盘
            refreshExternalUI();
            rescan();
          } else if (what === "resetSong") {
            // 清掉这一首里"就地改过的读音"（面板里的通用规则 / 模型缓存都不动）
            var n0 = resetSongReadings();
            b.textContent = n0 ? "已重置 " + n0 + " 条" : "没有改动";
            setTimeout(function () {
              b.textContent = "重置本首读音";
            }, 1500);          } else if (what === "fontReset") {
            /*
             * 恢复默认日文字体栈。字体名是串 CSS，改坏了（多写了竖线 / 拼错）就会静默失效 ——
             * 留一个一键回到默认的口子，不用自己去翻默认值。
             */
            config.jpnFontFamily = JP_FONT_DEFAULT;
            var input = root.querySelector('[data-k="jpnFontFamily"]');
            if (input) input.value = JP_FONT_DEFAULT;
            jpFontCss = null;
            updateJapaneseFont(true);
            saveConfig();
            b.textContent = "已恢复默认";
            setTimeout(function () {
              b.textContent = "重置";
            }, 1500);
          } else if (what === "cacheRefresh") {
            refreshCacheList();
          } else if (what === "cachePurge") {
            // 只清"早期版本留下的"（老目录 + localStorage 短缓存），现在的 JSON 不动
            var okPurge = false;
            try {
              okPurge = window.confirm("清理早期版本留下的外部读音缓存？\n\n会删掉：\n· 老目录 lyrics/lyric-ruby（里面的歌先搬进现在的目录）\n· localStorage 里那份整首短缓存\n\n现在的 <歌曲ID>.json 不受影响。");
            } catch (ePurgeConfirm) {
              okPurge = false;
            }
            if (okPurge) {
              purgeLegacyCache().then(function (r) {
                if (cacheInfoEl) {
                  cacheInfoEl.textContent = "已清理：搬过来 " + r.moved + " 首，删掉 " + r.removed + " 个文件" + (r.ls ? "，短缓存 1 份" : "");
                }
                refreshCacheList();
              });
            }
          } else if (what === "dictRetry") {
            if (typeof WKFurigana !== "undefined" && WKFurigana.retry) {
              WKFurigana.retry();
              b.textContent = "重试中…";
              setTimeout(function () {
                b.textContent = "重试词典";
                renderHealth();
                rescan();
              }, 2500);
            }
          } else if (what === "retry") {
            // 两层一起清：免费接口那些"查过、没有"的，和模型那些"问过但没收下"的
            var n = state.corrector ? state.corrector.retryMisses() : 0;
            var m = state.llm && state.llm.retryMisses ? state.llm.retryMisses() : 0;
            rescan();
            b.textContent = "已重新排队 " + n + " + " + m + " 个";
            setTimeout(function () {
              b.textContent = "重试没结果的词";
            }, 1500);
          } else if (what === "exportWords") {
            /*
             * 导出「可以沉淀进离线词典」的素材（已学会的词 + 两层缓存命中）。
             * 面板里没有文件系统可用，所以：打一份到控制台 + 尽量复制到剪贴板，
             * 存成 data/learned.json 之后跑 npm run promote:learned。
             */
            var payload = collectWordExport();
            var json = JSON.stringify(payload, null, 2);
            var count = payload.learned.length + payload.llm.length + payload.google.length;
            var copied = false;
            try {
              var ta = root.ownerDocument.createElement("textarea");
              ta.value = json;
              ta.style.position = "fixed";
              ta.style.opacity = "0";
              root.ownerDocument.body.appendChild(ta);
              ta.select();
              copied = root.ownerDocument.execCommand && root.ownerDocument.execCommand("copy");
              root.ownerDocument.body.removeChild(ta);
            } catch (eCopy) {
              copied = false;
            }
            try {
              console.log("[lyric-ruby] 词库素材（" + count + " 条）：", json);
            } catch (eLog) {
              /* 控制台打不出来就算了 */
            }
            b.textContent = copied ? "已复制 " + count + " 条" : "已打印到控制台 " + count + " 条";
            setTimeout(function () {
              b.textContent = "导出词库素材";
            }, 2500);
          } else if (what === "diag") {
            /*
             * 把最近几行逐字歌词的排障快照写成文件（面板里拿不到开发者工具，
             * 但 betterncm.fs 能写盘）。写不了就退到剪贴板 / 控制台。
             */
            var diagJson = "";
            var outEl = root.querySelector('[data-v="diag"]');
            try {
              diagJson = JSON.stringify(collectDiag(), null, 1);
            } catch (eDiag) {
              diagJson = "";
              if (outEl) outEl.textContent = "导出失败：" + ((eDiag && eDiag.message) || eDiag);
            }
            if (diagJson) {
              var diagPath = diagFilePath();
              var noteOk = function (msg) {
                if (outEl) outEl.textContent = msg;
              };
              fsWriteText(diagPath, diagJson).then(
                function () {
                  noteOk("已写到 " + diagPath);
                },
                function (eW) {
                  try {
                    console.log("[lyric-ruby] 诊断：", diagJson);
                  } catch (eL2) {
                    /* ignore */
                  }
                  noteOk("写文件失败（" + ((eW && eW.message) || eW) + "），已打印到控制台");
                }
              );
            }
          } else if (what === "clearCache") {
            if (state.corrector) state.corrector.clearCache();
            if (state.llm) state.llm.clearCache();
            rescan();
            b.textContent = "已清空";
            setTimeout(function () {
              b.textContent = "清除校正缓存";
            }, 1500);
          } else if (what === "learnClear") {
            if (state.learned) {
              var gone = state.learned.clear();
              rescan();
              b.textContent = "已清掉 " + gone + " 个";
              setTimeout(function () {
                b.textContent = "清空已学会的词";
              }, 1500);
            }
          } else if (what === "usageReset") {
            var scope = b.dataset.scope || "session";
            if (state.usage) state.usage.reset(scope);
          } else if (what === "layersReset") {
            config.layerOrder = normalizeLayerOrder(DEFAULTS.layerOrder);
            saveConfig();
            applyLayerOrder();
            rescan();
          } else if (what === "llmTest") {
            var out = root.querySelector('[data-v="llmTest"]');
            if (!state.llm) {
              if (out) out.textContent = "核心模块未加载";
            } else {
              if (out) out.textContent = "测试中…";
              state.llm.test().then(function (r) {
                if (out) out.textContent = (r.ok ? "✅ " : "❌ ") + r.message;
                refreshAll();
              });
            }
          }
          refreshAll();
        });
      })(actions[ai]);
    }

    refreshAll();
    return root;
  }

  /**
   * 收集「可以沉淀进离线词典」的素材：已学会的词 + 两层缓存的命中。
   * 只收集，不筛选 —— 筛选在构建期（tools/promote-learned.js），
   * 那里能看到完整词典、黑名单，也能调阈值。
   */
  function collectWordExport() {
    var learned = state.learned ? state.learned.list() : [];
    var llm = state.llm && state.llm.exportWords ? state.llm.exportWords() : [];
    var google = state.corrector && state.corrector.exportWords ? state.corrector.exportWords() : [];
    return {
      version: 1,
      exportedAt: new Date().toISOString(),
      learned: learned.map(function (x) {
        return { word: x.word, kana: x.kana, at: x.at };
      }),
      llm: llm,
      google: google,
    };
  }

  function notifyConfigUI() {
    try {
      /*
       * 这里**不重建面板**。
       *
       * 原来写的是"没有 configRoot 就 buildConfigUI() 一个" —— 但 buildConfigUI 返回的是
       * 游离节点（isConnected === false），紧接着又被置回 null，于是每收到一批
       * 模型 / 免费接口的结果就白建一整个面板（140 行 innerHTML + 全量 querySelector
       * + refreshAll + 一个 1 秒定时器），播放时持续发生。
       * 面板由 plugin.onConfig 建（那里会把 root 记进 state.configRoot），这里只负责
       * "面板还挂着的话刷一下状态文字"。
       */
      if (state.configRoot && state.configRoot.isConnected === false) {
        // 面板被关掉过：下次 onConfig 会重建
        state.configRoot = null;
      }
      renderHealth();
    } catch (e) {
      /* 面板只是显示用，不能因为它把插件搞崩 */
    }
  }

  /**
   * 面板上那行"体检结果"：词典有没有读进来、这一首到底标上了几行。
   *
   * 为什么要在界面上写这两句：注音一条都不出来时，原因几乎只可能是
   * "词典没读进来"或"这一首一行都没扫到"，而这两种情况以前只在控制台里
   * 能看到 —— 用户看到的就是"插件坏了"。写在这里，截图就能定位。
   */
  function healthText() {
    var bits = [];
    var f = typeof WKFurigana !== "undefined" && WKFurigana.status ? WKFurigana.status() : null;
    if (!f) bits.push("振假名模块没注入");
    else if (f.ready) bits.push("词典就绪");
    else if (f.loading) bits.push("词典读取中…");
    else if (f.error) bits.push("词典读取失败：" + f.error);
    else bits.push("词典未开始加载");
    var r = state.lastResult;
    if (r) bits.push("本首：扫到 " + (r.scanned || 0) + " 行，标上 " + (r.changed || 0) + " 行");
    if (state.lastPassMs > 60) bits.push("最近一轮 " + state.lastPassMs + " ms");
    if (r && f && !f.ready && r.scanned > 0 && !r.changed) bits.push("→ 词典没就绪，所以一个读音都没有");
    return bits.join(" · ");
  }

  function renderHealth() {
    try {
      var el = document.querySelector('[data-v="health"]');
      if (el) el.textContent = healthText();
    } catch (e) {
      /* 面板没开 */
    }
  }

  /** 把体检结果写进 localStorage（真机没法开控制台时，靠它把现场带出来） */
  var STATUS_KEY = "lyric-ruby.status.v1";
  var lastStatusAt = 0;
  function reportStatus() {
    var now = Date.now();
    /*
     * localStorage 是同步写盘，写得勤会顶住主线程（真机上是能感觉到的顿一下）。
     * 10 秒一次，而且内容和上次一样就不写。
     */
    if (lastStatusAt && now - lastStatusAt < 10000) return;
    lastStatusAt = now;
    try {
      var f = typeof WKFurigana !== "undefined" && WKFurigana.status ? WKFurigana.status() : null;
      var r = state.lastResult || null;
      var rec = {
        at: now,
        dict: f
          ? { ready: f.ready, loading: f.loading, error: f.error, path: f.path || "", tried: f.tried || [] }
          : null,
        pass: r
          ? {
              scanned: r.scanned || 0,
              changed: r.changed || 0,
              skips: (r.skips || []).slice(0, 6),
              errors: (r.errors || []).slice(0, 4),
            }
          : null,
        // 这一轮扫描花了多久（卡顿时看它）
        ms: state.lastPassMs || 0,
        // 外部网站这一路的状态：开没开、有没有取到、取到几行
        ext: {
          on: externalEnabled(),
          lines: externalState.index ? externalState.index.count : 0,
          status: externalState.status || "",
        },
      };
      var prev = "";
      try {
        prev = localStorage.getItem(STATUS_KEY) || "";
      } catch (ePrev) {
        prev = "";
      }
      /*
       * 内容没变就不写。以前比的是 `prev.indexOf('"ms":' + ms)` —— 前缀匹配，
       * `"ms":3` 会命中 `"ms":30`，于是 ms 落在同一位数区间时状态**根本不更新**
       * （排障时看的就是这份文件）。改成解析后逐字段比。
       */
      if (prev) {
        try {
          var old = JSON.parse(prev);
          if (
            old &&
            old.ms === rec.ms &&
            (!old.dict) === (!rec.dict) &&
            (!old.pass) === (!rec.pass) &&
            (!old.ext) === (!rec.ext) &&
            (!rec.dict || (old.dict.ready === rec.dict.ready &&
              old.dict.loading === rec.dict.loading &&
              old.dict.error === rec.dict.error)) &&
            (!rec.pass || (old.pass.scanned === rec.pass.scanned && old.pass.changed === rec.pass.changed)) &&
            (!rec.ext || (old.ext.lines === rec.ext.lines && old.ext.status === rec.ext.status))
          ) {
            return;
          }
        } catch (eOld) {
          /* 旧文件坏了：照写 */
        }
      }
      localStorage.setItem(STATUS_KEY, JSON.stringify(rec));
    } catch (e) {
      /* localStorage 满了 / 不可用都不影响注音 */
    }
  }

  // ------------------------------------------------------------ 生命周期

  if (emergencyOff()) {
    try {
      console.log(LOG, "检测到紧急开关，插件不启动");
    } catch (e) {
      /* ignore */
    }
    return;
  }

  plugin.onConfig(function () {
    /*
     * 面板节点要留住（notifyConfigUI 靠它判断"面板还挂着没有"）。
     * 以前这里直接 `return buildConfigUI()`，root 没人拿、面板一关就成了游离节点，
     * 于是 notifyConfigUI 每次都以为"还没有面板"。
     */
    state.configRoot = buildConfigUI();
    return state.configRoot;
  });

  plugin.onLoad(function () {
    trace("boot", "onLoad 开始 off=" + emergencyOff() + " enabled=" + config.enabled +
      " scope=" + config.scope + " annotateAll=" + config.annotateAll +
      " 模块 matcher=" + typeof WKMatcher + " reading=" + typeof WKReading +
      " dict=" + typeof WKDict + " annotate=" + typeof WKAnnotate);

    if (typeof WKMatcher === "undefined" || typeof WKReading === "undefined" ||
        typeof WKAnnotate === "undefined" || typeof WKDict === "undefined") {
      warn("核心模块未注入，检查 manifest.json 的 injects 顺序");
      return;
    }
    // 语言层是可选的：没注入时只剩英语/罗马音（老行为），注音照常工作
    if (typeof WKLangs === "undefined") warn("core/langs.js 没注入：法语 / 德语 / 拉丁语等西文语种不生效");

    try {
      betterncm.app.getBetterNCMVersion().then(
        function (v) {
          state.betterncmVersion = v;
        },
        function () {
          /* 只是给状态区看的，拿不到就算了 */
        }
      );
    } catch (e) {
      /* ignore */
    }

    try {
      updateStyles();
      /*
       * 用量统计（本次 / 今天 / 累计）。core/usage.js 没注入时整块功能缺席，
       * 但注音本身照常工作 —— 统计是附属品，不能拖累主流程。
       */
      if (typeof WKUsage !== "undefined") {
        state.usage = WKUsage.createUsage();
      }
      state.corrector = WKCorrect.createCorrector({
        online: config.online,
        // 纯片假名还不够：还要像这个词的音译（tick 不能被回成 カチカチ）
        validate: validateAnswer,
        // 免费接口没有 token 概念，用请求数 + 字符数记账
        onUsage: function (fields) {
          if (state.usage) state.usage.add("google", fields);
        },
        log: function () {
        },
        onStatus: function (msg) {
          log(msg);
          notifyConfigUI();
        },
        onUpdate: function () {
          /*
           * 在线结果回来了 → 就地改写已有注音，不要 restoreAll。
           *
           * restoreAll 会把所有注音先撤掉再重注，而重注时那些"还没拿到结果"的词
           * 给不出读音（在线优先、规则垫底），于是整行会变空、过一会儿才补回来 ——
           * "全英文行标注后有概率消失"就是这个。
           */
          if (!config.enabled) return;
          if (state.annotator && state.annotator.relabel) state.annotator.relabel();
          schedule(0); // 顺手把这一轮新拿到结果的词补上（已注的音一个都不动）
          notifyConfigUI();
        },
      });
      state.reader = WKReading.createReader({
        dict: WKDict.words,
        // 英文常用词表：罗马音层靠它判断"这看着像英文词"，判出来就交给在线层仲裁
        enWords: typeof WKEnWords !== "undefined" ? WKEnWords.words : null,
        // 同步层按配置的层序（异步层由 readForDisplay 处理，见那里）
        order: syncLayerOrder(),
        log: function () {
        },
      });
      applyLayerOrder();
      /*
       * 「学会的词」：把模型答过两次、而且纠正了本地读音的词沉淀成离线词条
       * （见 core/learn.js）。它压在最前面、按离线词典的名次参与层序 ——
       * 这些词以后不会再问模型，"自动沉淀进词典"就是这个。
       */
      if (typeof WKLearn !== "undefined") {
        state.learned = WKLearn.createLearned({
          normalize: function (word) {
            return typeof WKMatcher !== "undefined" ? WKMatcher.normalize(word) : String(word == null ? "" : word).toLowerCase();
          },
        });
      }
      // 大模型校正：没填 key 就整层不工作（lookup 一律返回 null），自动退回上面的 Google 路子
      if (typeof WKLLM !== "undefined") {
        state.llm = WKLLM.createClient({          enabled: config.llmEnabled !== false,
          endpoint: config.llmEndpoint,
          model: config.llmModel,
          key: config.llmKey,
          // 用量：token 数由接口响应里的 usage 给（没给就只记次数）
          onUsage: function (fields) {
            if (state.usage) state.usage.add("llm", fields);
          },
          /*
           * 收下了一个模型答案 -> 试着沉淀成离线词条。
           * 规矩（宁缺毋滥，理由见 core/learn.js）：
           *   - 本地层本来就对的不学（学了也没用）；
           *   - "两可"的短音节不学（读音取决于那句话）；
           *   - 要在两个不同的句子里答出同一个读音才收（learn.js 记账）。
           */
          onAnswer: function (word, kana, line) {
            if (!state.learned) return;
            /*
             * 单字母不沉淀：它的读音取决于语境（冠词 `a` ア、字母名
             * `(A, B)` エー、段标 `(A:` 不标），词级词条钉死一个必然出错 ——
             * 机器上那条 `a → アー` 就是这么来的（模型在 `(A:` 的行里答的），
             * 结果拉丁语歌词里的段标一直带着 アー。和"两可短音节不收"同一个道理。
             */
            if (/^[A-Za-z]$/.test(word)) return;
            /*
             * 汉字 / 谚文也不沉淀：多音字的读音取决于那一句（行 ハン / シン），
             * 钉成词级词条之后别的句子一定会读错。它们本来就是"每句问一次"。
             */
            if (typeof WKCJK !== "undefined" && (WKCJK.hasHan(word) || WKCJK.hasHangul(word))) {
              /*
               * 日语歌词里汉字的振假名答案：同样不沉淀成词级词条（同一个词不同句读法不同），
               * 但要让这一屏重扫一次 —— 答案在「词 + 这句」的缓存里，重扫时会用上。
               */
              /*
               * 只重扫那一行。为什么不能只 schedule(0)：这个词所在的文本节点
               * 可能已经因为"同行别的词注上了"而有了记录，增量 pass 会整条跳过它 ——
               * 模型刚给的读音永远上不了屏（真机现象：霽 / 掻 一直空着）。
               */
              if (RE_KANA_ANY.test(line || "") || songLooksJapanese()) rescanLines([line]);
              return;
            }
            var local = state.reader ? state.reader.read(word) : null;
            if (!local || !local.kana) return;
            if (isTwoWayShort(word, local.kana)) return;
            var r = state.learned.note(word, kana, line, local.kana);
            if (r === "learned" || r === "drop") {
              log(
                (r === "learned" ? "学会一个词：" : "撤销一个学会的词（模型改口）：") +
                  word +
                  " -> " +
                  kana +
                  "（已学会 " +
                  state.learned.stats().count +
                  " 个）"
              );
              // 让页面立刻用上这个读音，并把面板上的数字刷新
              if (state.annotator && state.annotator.relabel) state.annotator.relabel();
              schedule(0);
              notifyConfigUI();
            }
          },
          // 同上：拦住"意译/拟声词"（案例 tick -> カチカチ）
          validate: validateAnswer,
          log: function () {
            trace("llm", Array.prototype.join.call(arguments, " "));
          },
          onStatus: function (msg) {
            log(msg);
            notifyConfigUI();
          },
          onUpdate: function () {
            // 大模型的结果回来了：就地改写已有注音（见上面正确器那段的说明），
            // 再排一次扫描把新拿到结果的词补上
            if (!config.enabled) return;
            if (state.annotator && state.annotator.relabel) state.annotator.relabel();
            schedule(0);
            notifyConfigUI();
          },
        });
      }
      /*
     * 振假名词典（kuromoji + IPADIC，17 MB）是懒加载的：这里只登记"读完要重扫"，
     * 真正读盘发生在第一行日语歌词出现时。读完重扫一次，屏幕上已经渲染出来的
     * 汉字行就能补上注音，不用等下一次歌词滚动。
     */
    if (typeof WKFurigana !== "undefined" && WKFurigana.configure) {
      WKFurigana.configure({
        onReady: function () {
          try {
            rescan();
          } catch (e) {
            /* 还没进主循环时忽略 */
          }
        },
      });
      // 自定义读音是按行匹配的，不用在这里灌；清一次缓存即可
      if (WKFurigana.clearCache) WKFurigana.clearCache();
    }

    purgeStaleInlineFixes();
    migrateLineFixes();
    repairParenSpans();
    purgeLegacyCacheOnce();
    installInlineEditor();

    state.annotator = WKAnnotate.createAnnotator({
        // 返回 { kana, source }：source 用来给"按来源着色"的排障功能打标
        // 第三个参数是这个词的 token（段标 `M:` 那类判断要看 token 的位置，不能只看整行）
        lookup: function (word, line, token) {
          return resolveReading(word, line, token);
        },
        // 暂定读音（在线那层还在问）会在注音上打一个淡一点的标记
        pending: function (word, line, token) {
          return isProvisional(word, line, token);
        },
        // 排障用：这段文字里有没有被判成"打码"的重复字母串
        censoredRun: function (text) {
          return looksCensoredRun(text);
        },
        // 振假名 / 汉字 / 谚文：读音在切的时候就定了，注音层只负责包成 ruby（见 extraTokens）
        extraTokens: function (text, context, host, offset, lineText) {
          return extraTokens(text, context, host, offset, lineText);
        },
        /*
         * 整行改写引擎要的 token：整行一次切完（见 core/annotate.js 的 wrapOneLine）。
         *
         * 和老路径的 extraTokens 是同一套判据，区别只在"切什么"：
         * 老路径切的是一个文本节点的文字（逐字歌词一行几十个格子就要把整行切几十遍，
         * 那是卡顿的主因），这里切的是整行原文 —— 一行一次。
         */
        lineTokens: function (text, region) {
          /*
           * 整行切完再把漏掉的汉字用本地词典补上（见 fillGapReadings）。
           *
           * 只在**逐字歌词**上补：普通歌词行的分词本来就一行一次，漏字的情况
           * 几乎都出在逐字层（一格一个字，词被拆开之后容易被丢掉）；普通行补了
           * 反而会把"故意留白"的地方注上（真机：好几行末尾的 良 被补成 よ）。
           */
          var toks = splitSpaceTokens(extraTokens(text, text, lineTokenHost(region), undefined, text), text);
          var karaoke = isKaraokeRegion(region);
          /*
           * 逐字行允许本地词典兜底；普通行只借大模型补"本地读不出来"的字。
           *
           * 这条兜底只属于**日语句子**：它查的是日语词典 / 汉字表（singleCharReading），
           * 关掉振假名（furigana:false）或非日语行（中文 / 朝鲜语）时再多注一遍，
           * 结果就是「关了振假名，逐字歌词上照样冒出一堆假名」、中文行注出日语读法
           * （中文 我 → われ）。所以先按行语种和开关放行（extraTokens 已经按同样的
           * 判据走过一遭，这里保持一致）。
           */
          var jpLine = nodeLooksJapanese(text, text, lineTokenHost(region), undefined);
          var final = jpLine && config.furigana !== false ? fillGapReadings(text, toks, { dict: karaoke }) : toks;
          /*
           * 学一下这里的括号读音是不是"唱歌人的名字"（见 learnParenTags）。
           * 学到了要重扫一次：前面已经注过的行要按新判据重新切。
           */
          try {
            if (learnParenTags(final, text)) scheduleParenRescan();
          } catch (eLearn) {
            /* 学不到就算了，不影响这一行 */
          }
          /*
           * 每一行都记（不只是逐字行）：真机上报"这个词没读音 / 括号没合并"时，
           * 只有把这一行切出来的 token 原样带走才看得出是哪一步丢的
           * （网站读音对不上、字典切得更细、空格错位……）。
           */
          try {
            noteLineDiag(text, region, final);
          } catch (eD) {
            /* 排障记录失败不影响注音 */
          }          return final;
        },
        wrapLines: config.wrapLines !== false,
        annotateAll: config.annotateAll !== false,
        /*
         * 西文要不要标：总开关 + 日语歌里那一档（每个节点都会问一次，
         * 所以写成函数 —— 换歌、改开关都不必重建注音器）。
         */
        annotateLatin: function () {
          if (config.annotateLatin === false) return false;
          if (config.annotateLatinJa === false && songLooksJapanese()) return false;
          return true;
        },
        log: function () {
          trace("annotate", Array.prototype.join.call(arguments, " "));
        },
      });
    } catch (e) {
      state.error = (e && e.message) || String(e);
      warn("初始化失败", e);
      return;
    }

    /*
     * 钩子：装了共存补丁的 jp-furigana 重建完一行后会直接调 window.__ktRepairLine，
     * 让我们在同一个任务里把注音补回去（等下一帧就是可见的一闪）。
     *
     * 这里必须链上去而不是覆盖：另一个片假名注音插件可能已经挂了一个同名钩子，
     * 直接赋值会把它顶掉，那边立刻开始闪。两个插件都要被叫到。
     */
    try {
      var prevHook = typeof window.__ktRepairLine === "function" ? window.__ktRepairLine : null;
      window.__ktRepairLine = function (lineEl) {
        var mine = false;
        try {
          if (config.enabled && state.annotator && state.annotator.repairLine) {
            if (state.observer) state.observer.takeRecords();
            mine = state.annotator.repairLine(lineEl);
          }
        } catch (e) {
          /* ignore */
        }
        // 再去叫前一个（可能是另一个片假名注音插件）
        if (prevHook) {
          try {
            prevHook(lineEl);
          } catch (e) {
            /* ignore */
          }
        }
        return mine;
      };
    } catch (e) {
      /* 挂不上就算了，还有 MutationObserver 那条路 */
    }

    if (config.enabled) enable();
    else state.annotator.restoreAll();

    /*
     * RNP 播放页设置里的「注音」一栏（可选适配）：装了 RefinedNowPlayingNext 才有，
     * 结构对不上就什么都不做 —— 设置仍然在 BetterNCM 的插件设置页里。
     */
    if (typeof WKRnpPanel !== "undefined" && WKRnpPanel.install) {
      try {
        state.rnpPanel = WKRnpPanel.install({
          config: function () {
            return {
              enabled: config.enabled !== false,
              furigana: config.furigana !== false,
              furiganaKana: config.furiganaKana === "katakana" ? "katakana" : "hiragana",
              jpnFont: config.jpnFont === true,
              jpnFontFamily: config.jpnFontFamily || "",
              annotateLatin: config.annotateLatin !== false,
              annotateLatinJa: config.annotateLatinJa !== false,
              annotateHanzi: config.annotateHanzi === true,
              annotateHangul: config.annotateHangul === true,
              rtSize: Number(config.rtSize) || 55,
              rtOpacity: Number(config.rtOpacity) || 80,
              uniformLineHeight: config.uniformLineHeight !== false,
              lineHeight: Number(config.lineHeight) || 1.6,
              external: externalEnabled(),
              provider: config.externalProvider || "auto",
            };
          },
          set: function (key, value) {
            if (key === "enabled") {
              config.enabled = !!value;
              applyConfigChange(key);
              return;
            }
            if (key === "externalProvider") {
              config.externalProvider = value === "utaten" || value === "utanet" ? value : "auto";
              saveConfig();
              externalState.key = null;
              externalState.index = null;
              externalState.loading = false;
              externalState.url = "";
              externalGen++;
              externalState.status = "等待获取";
              externalState.skipFile = true;
              rescan();
              return;
            }
            if (key === "external") {
              var want = !!value;
              if (want && !config.externalConsent) {
                var agreed = false;
                try {
                  agreed = window.confirm(
                    "外部网站读音来自 UtaTen / Uta-net。\n\n" +
                      "歌词和读音的著作权属于权利人及相应网站；以程序方式获取可能违反网站的使用条款，请自行判断并仅用于个人学习。\n\n" +
                      "确认后会按歌名 / 歌手联网获取当前歌曲的读音，并缓存在本机。"
                  );
                } catch (eConfirm) {
                  agreed = false;
                }
                if (!agreed) return;
                config.externalConsent = true;
              }
              config.externalUtaten = want;
              externalState.key = null;
              externalState.index = null;
              externalState.loading = false;
              externalState.url = "";
              externalGen++;
              externalState.status = want ? "等待获取" : "";
              saveConfig();
              rescan();
              return;
            }
            /*
             * 其余都是普通配置项：写进去，然后走和设置面板同一套"改完要做什么"
             * （重扫 / 改行高 / 换字体 / 重画注音）。
             */
            config[key] = value;
            applyConfigChange(key);
          },
          status: function () {
            var text = externalState.status || (externalEnabled() ? "外部网站已开" : "离线词典");
            if (externalEnabled() && externalState.index) {
              text += " · " + externalState.index.count + " 行";
              if (externalState.index.provider === "utanet") text += "（罗马音对齐）";
            }
            return { text: text, canRetry: externalEnabled(), canOpen: !!externalState.url };
          },
          retry: function () {
            var extId = externalIdentity();
            var extKey = externalKeyOf(extId);
            externalState.key = null;
            externalState.index = null;
            externalState.loading = false;
            externalState.skipFile = true;
            externalState.status = "重新获取…";
            refreshExternalUI();
            rescan();
          },
          openSource: function () {
            if (!externalState.url) return;
            try {
              betterncm.ncm.openUrl(externalState.url);
            } catch (eOpen) {
              /* 打不开就算了 */
            }
          },
        });
      } catch (eRnp) {
        state.rnpPanel = null;
      }
    }

    trace("boot", "初始化完成，annotator=" + !!state.annotator + " reader=" + !!state.reader);

    window.WesternKatakana = {
      config: config,
      state: state,
      set: function (key, value) {
        config[key] = value;
        if (key === "layerOrder") config.layerOrder = normalizeLayerOrder(config.layerOrder);
        saveConfig();
        applyLayerOrder();
        updateStyles();
        if (key === "enabled") config.enabled ? enable() : disable();
        else rescan();
        return config[key];
      },
      /*
       * 读音来源顺序：WK.layers() 看当前顺序，WK.layers(['llm','dict',...]) 直接改。
       * 设置面板里那对 ↑↓ 按钮走的就是同一条路（改完同样会重扫）。
       */
      layers: function (order) {
        if (order === undefined) return config.layerOrder.slice();
        config.layerOrder = normalizeLayerOrder(order);
        saveConfig();
        applyLayerOrder();
        rescan();
        return config.layerOrder.slice();
      },
      /*
       * API 用量：WK.usage() 看账本（本次/今天/累计，两层分开），
       * WK.usageReset('session'|'today'|'all') 清零。设置面板里那几个按钮走同一条路。
       */
      usage: function () {
        return state.usage ? state.usage.snapshot() : null;
      },
      usageReset: function (scope) {
        if (state.usage) state.usage.reset(scope || "session");
        return state.usage ? state.usage.snapshot() : null;
      },
      read: function (word) {
        // 本地那几层的读音（不含大模型/联网校正）—— 看 source 就知道是谁给的
        return state.reader ? state.reader.read(word) : null;
      },
      /*
       * 「学会的词」：模型答过两次、且纠正了本地读音的词，已经沉淀成离线词条
       * （它们不再走模型，省钱就在这里）。面板上那一行显示的就是这份东西。
       *   WK.learn.list()        看学会了哪些（按最近用到的排前面）
       *   WK.learn.stats()       数量 / 待定数量 / 本次用上几个
       *   WK.learn.forget('xxx') 忘掉一个（读音不对时用）
       *   WK.learn.clear()       全清（等于回到"每次都得问模型"）
       */
      /*
       * 「把常用词沉淀进离线词典」的素材导出。
       *
       * 运行期写不进仓库里的 src/core/dict.js（那是构建产物），所以流程是：
       *   面板「操作 → 导出词库素材」或控制台 WK.exportWords()
       *   → 得到一段 JSON（已学会的词 + 大模型缓存命中 + 免费接口缓存命中）
       *   → 存成 data/learned.json
       *   → `npm run promote:learned` 筛选后写进 tools/seed-words-learned.js
       *   → `npm run build:dict` 合并进词典
       * 筛选（一致性、纯片假名、与现有词典冲突、黑名单）都在构建期做，
       * 见 tools/promote-learned.js。
       */
      exportWords: function () {
        return collectWordExport();
      },
      exportWordsJson: function () {
        return JSON.stringify(collectWordExport(), null, 2);
      },
      /** 逐字歌词的排障快照（面板「操作 → 导出诊断」用的是同一份，见 collectDiag） */
      diag: function () {
        return collectDiag();
      },
      diagJson: function () {
        return JSON.stringify(collectDiag(), null, 1);
      },
      learn: {
        list: function () {
          return state.learned ? state.learned.list() : [];
        },
        stats: function () {
          return state.learned ? state.learned.stats() : null;
        },
        forget: function (word) {
          return state.learned ? state.learned.forget(word) : false;
        },
        clear: function () {
          var n = state.learned ? state.learned.clear() : 0;
          rescan();
          return n;
        },
        flush: function () {
          if (state.learned) state.learned.flush();
        },
      },
      learned: function () {
        // 短别名：WK.learned() 直接看列表
        return state.learned ? state.learned.list() : [];
      },
      display: function (word) {
        /*
         * 页面上实际用的那个读音：按配置的层序取（默认
         * 词典 -> 罗马音 -> 大模型 -> Google -> 规则）。
         * 判断"某个词到底是谁给的读音"就用它：和 WK.read() 比一下，
         * 不一样就说明被大模型（或联网）换过了。
         */
        return readForDisplay(word);
      },
      dict: function () {
        return typeof WKDict !== "undefined" ? WKDict.words : {};
      },
      /*
       * 借词表（core/loan.js）：哪些词"日语里就是这么写的"。
       * WK.loan() 看条数，WK.loan('de') 看德语那张表。
       */
      loan: function (langId) {
        if (typeof WKLoan === "undefined") return null;
        if (!langId) return { count: WKLoan.count, langs: Object.keys(WKLoan.tables) };
        return WKLoan.get(langId);
      },
      /*
       * 语言判定：WK.lang('这一行歌词') 看它被判成什么语言。
       * 插件支持法语 / 德语 / 拉丁语 / 葡萄牙语 / 荷兰语 / 斯瓦希里语 /
       * 汉语拼音 / 俄语 / 希腊语，判不出来返回 null（那就走词典/罗马音/英文规则）。
       */
      lang: function (text) {
        if (typeof WKLangs === "undefined") return null;
        var id = text === undefined || text === null ? null : WKLangs.detect(String(text));
        return { id: id, label: id ? WKLangs.label(id) : "（没判出来）" };
      },
      stats: function () {
        return {
          layers: config.layerOrder.slice(), // 当前层序（WK.layers() 改的就是它）
          lastPass: state.lastResult || null, // 含 skips：这一轮"为什么有行没注音"
          reading: state.reader ? state.reader.stats() : null,
          correct: state.corrector ? state.corrector.stats() : null,
          llm: state.llm ? state.llm.stats() : null,
          learned: state.learned ? state.learned.stats() : null,
        };
      },
      llm: {
        stats: function () {
          return state.llm ? state.llm.stats() : null;
        },
        /*
         * 「大模型到底生效了没有」——一句话回答。
         * 最常要回答的就是这个，而裸 stats() 的数字要自己解读：
         * requests=0 既可能是"没配 key"，也可能是"歌词里的词全在词典里、这层没活干"。
         * 这里把两种都分开说清楚。
         */
        check: function () {
          if (!state.llm) return "大模型层没加载（core/llm.js 没注入？）";
          var s = state.llm.stats();
          var lines = [];
          lines.push("启用：" + (s.enabled ? "是" : "否"));
          lines.push("API Key：" + (s.hasKey ? "已填" : "没填"));
          if (s.hasKey) {
            /*
             * Key 体检：真机上"请求全失败"最常见的原因不是服务端，而是粘进来的 key
             * 不干净（带引号 / 前后空格 / 整个 "Bearer xxx"）。这三样我们在配置阶段
             * 就收拾掉了，顺手在这里说清楚 —— 否则只能看到一句 401。
             */
            var odd = [];
            if (s.keyShape !== "sk-") odd.push("形状不像（一般以 sk- 开头）");
            if (s.keyLength < 20) odd.push("太短（只有 " + s.keyLength + " 个字符）");
            lines.push("Key 体检：" + (odd.length ? "⚠ " + odd.join("；") : "✓ 长度 " + s.keyLength));
            if (s.keyCleaned) lines.push("　（粘进去时带了引号/空格/Bearer，已自动去掉）");
          }
          lines.push("接口：" + s.endpoint + "　模型：" + s.model);
          lines.push(
            "请求 " + s.requests + " 次，命中 " + s.hits + "，模型没给 " + s.misses + "，失败 " + s.failures
          );
          lines.push("缓存 " + s.cached + " 条，队列 " + s.pending + " 个词" + (s.inflight ? "（正在请求）" : ""));
          if (s.missesCached) {
            lines.push(
              "问过但没收下（不会再自动重问）：" + s.missesCached + " 条，其中首音校验判掉 " + s.rejected + " 次"
            );
            lines.push("→ 想再问一次：点设置里的「重试没结果的词」；想查模型当时说了什么：WK.llm.rejects()");
          }
          if (typeof s.roomThisMinute === "number") lines.push("本分钟还剩 " + s.roomThisMinute + " 次请求额度");
          if (s.cooldownMs > 0) lines.push("退避中：还要等 " + Math.round(s.cooldownMs / 1000) + " 秒");
          if (s.lastError) lines.push("最后一次错误：" + s.lastError);
          if (!s.enabled) lines.push("→ 设置面板里把「用大模型校正」打开");
          else if (!s.hasKey) lines.push("→ 设置面板里填 API Key，然后点「测试连接」");
          else if (s.failures > 0 && s.hits === 0) {
            lines.push("→ 请求都没成功，照上面的错误信息对号入座：");
            lines.push("　 401/403 = key 不对；402 = 余额用完；429 = 被限流；404 = 地址少了 /chat/completions；400 = 模型名不对");
            lines.push("　 没有状态码的那句（Failed to fetch 之类）= 网络不通，或被跨域拦住（服务商得允许 music.163.com 这个来源）");
          } else if (s.hits > 0) lines.push("→ 已经生效 ✓（想看某个词是谁给的：WK.display('词') 对比 WK.read('词')）");
          else if (s.requests > 0) lines.push("→ 请求发出去了但一个都没命中，看上面「模型没给 / 失败」的数字");
          else
            lines.push(
              "→ 还没问过任何词：说明到目前为止歌词里的拉丁词**全在离线词典里**（" +
                (typeof WKDict !== "undefined" ? WKDict.count : "?") +
                " 条），这一层没活干。想立刻验证：点设置里的「测试连接」，或找一首带生僻词/英文人名的歌"
            );
          return lines.join("\n");
        },
        test: function () {
          return state.llm ? state.llm.test() : Promise.resolve({ ok: false, message: "核心模块未加载" });
        },
        flush: function () {
          return state.llm ? state.llm.flush() : Promise.resolve(null);
        },
        /*
         * 「模型当时到底回了什么、为什么没收下」—— 排障用。
         * 出现「某个词一直不矫正」时，这里通常一眼就能看出原因
         * （首音校验误伤 / 回的不是片假名 / 服务商没给）。
         */
        rejects: function (limit) {
          if (!state.llm || !state.llm.rejects) return [];
          return state.llm.rejects(limit);
        },
        retryMisses: function () {
          return state.llm && state.llm.retryMisses ? state.llm.retryMisses() : 0;
        },
        /*
         * 手动把「大模型矫正」这根管子接回去：清掉退避，并把"要过但还没结论"的词
         * （包括注音那一刻这一层不可用、根本没问上的）立刻重新排一次。
         */
        retry: function () {
          return state.llm && state.llm.retryNow ? state.llm.retryNow() : null;
        },
        clearCache: function () {
          if (state.llm) state.llm.clearCache();
          rescan();
        },
        configure: function (next) {
          if (!state.llm) return null;
          state.llm.configure(next || {});
          if (next && next.key !== undefined) {
            config.llmKey = String(next.key || "");
            saveConfig();
          }
          if (next && next.enabled !== undefined) {
            config.llmEnabled = !!next.enabled;
            saveConfig();
          }
          rescan();
          return state.llm.stats();
        },
      },
      scan: function (text) {
        return WKMatcher.scan(text);
      },
      pass: pass,
      rescan: rescan,
      enable: enable,
      disable: disable,
      clearCache: function () {
        if (state.corrector) state.corrector.clearCache();
        rescan();
      },
      rubyLayout: function () {
        return WKAnnotate.hasRubyLayout(document);
      },
      repairLine: function (lineEl) {
        return state.annotator && state.annotator.repairLine ? state.annotator.repairLine(lineEl) : false;
      },
    };

    /*
     * 四个名字都挂着：
     *   window.WesternKatakana  长名（插件现在的身份）
     *   window.WK               短名，控制台里敲的就是它（文档里写的 WK.stats() / WK.lang()）
     *   window.LK               改名前的短名 ┐老文档 / 老脚本里是它们，各留一行别名不至于失效
     *   window.LatinKatakana    改名前的长名 ┘
     */
    window.WK = window.WesternKatakana;
    window.LK = window.WesternKatakana;
    window.LatinKatakana = window.WesternKatakana;

    log("已加载");
    notifyConfigUI();
  });
})();
