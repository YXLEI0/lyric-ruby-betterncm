/*
 * 日语歌词的振假名：给汉字标上读音（平假名 / 片假名）。
 *
 * 和 core/cjk.js 分工：
 *   - 这个模块只管**日语行**：分词交给 kuromoji + IPADIC（离线，词典在插件目录的 dict/ 下），
 *     切出来的汉字片段由 vendor/furigana.js 对齐出「底字 -> 读音」；
 *   - 中文 / 朝鲜语那档（core/cjk.js）只管非日语行，两边的入口在 main.js 的 extraTokens 里分岔。
 *
 * 为什么要有 kuromoji：歌词里的读音靠单字表必错（今日 きょう、一人 ひとり、生きる いきる
 * 都要看词和活用）。IPADIC 有词形 + 读音，这一层就够用了。
 *
 * 词典是懒加载的：默认不碰那 17 MB 数据，等真正出现日语行、且面板里开着振假名时才读，
 * 读完通过 onReady 通知上层重扫（这时页面上还没注音的行会被补上）。
 *
 * 挂到 globalThis.WKFurigana。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.WKFurigana = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  /*
   * 运行时依赖：
   *   - kuromoji（vendor/kuromoji.js）与 FuriganaCore（vendor/furigana.js）从全局取；
   *   - 测试里用 configure({ tokenizer }) 直接递一个分词器进来，不必加载 17 MB 词典。
   */
  var injected = { tokenizer: null, core: null, dicPath: null };

  var state = {
    tokenizer: null,
    loading: false,
    error: null,
    loadedAt: 0,
    onReady: null,
    dicPath: "",
    tried: [],
  };

  // 行文本 -> 片段（kana 变体也分开缓存：面板切平/片假名不会读到旧的）
  var cache = new Map();
  var CACHE_MAX = 4000;

  function deps() {
    return {
      core: injected.core || (typeof FuriganaCore !== "undefined" ? FuriganaCore : null),
      tokenizer: injected.tokenizer || state.tokenizer,
    };
  }

  function configure(next) {
    next = next || {};
    if (next.tokenizer) state.tokenizer = next.tokenizer;
    if (next.core) injected.core = next.core;
    if (next.dicPath) injected.dicPath = next.dicPath;
    if (next.onReady !== undefined) state.onReady = next.onReady;
    if (next.tokenizer) state.loadedAt = Date.now();
  }

  function ready() {
    return !!deps().tokenizer;
  }

  function status() {
    return {
      ready: ready(),
      loading: state.loading,
      error: state.error ? String(state.error.message || state.error) : null,
      cached: cache.size,
      loadedAt: state.loadedAt,
      // 真正读成功的那条路径 / 这次试过的路径：真机排查"词典读不进来"就看它
      path: state.dicPath || "",
      tried: state.tried || [],
    };
  }

  /**
   * 词典目录的候选列表（按顺序试）。
   *
   * 为什么不是一个路径：真机上 `betterncm.fs` 对绝对路径 / 相对路径的解析方式
   * 随版本变过（有的版本把相对路径解析到插件目录，有的只收绝对路径）。
   * 以前只赌 `pluginPath + "/vendor/dict"`，一旦这个拼法不被接受，17 MB 词典就
   * 永远读不进来 —— 表现是"一个注音都没有"，而且控制台之外看不到任何提示。
   * 现在把常见的几种写法都试一遍，命中哪个记在 status().path 里。
   */
  function dicPaths() {
    var out = [];
    var push = function (p) {
      p = String(p == null ? "" : p);
      if (!p) return;
      if (out.indexOf(p) < 0) out.push(p);
    };
    if (injected.dicPath) push(injected.dicPath);
    var base = "";
    try {
      if (typeof plugin !== "undefined" && plugin && plugin.pluginPath) base = String(plugin.pluginPath);
    } catch (e) {
      base = "";
    }
    base = base.replace(/[\\/]+$/, "");
    if (base) {
      push(base + "/vendor/dict");
      push(base + "/dict");
    }
    // 相对路径：BetterNCM 的 fs 有可能就是以插件目录为根的
    push("vendor/dict");
    push("./vendor/dict");
    if (!out.length) push("vendor/dict");
    return out;
  }

  /**
   * 让 kuromoji 用 betterncm.fs 读词典。
   *
   * kuromoji 的浏览器版走 XHR（相对 URL 解析到页面 origin，读不到插件目录），
   * vendor/kuromoji.js 里留了 globalThis.__FURIGANA_DICT_LOADER__ 这个钩子。
   */
  function installLoader() {
    var g = typeof globalThis !== "undefined" ? globalThis : root;
    g.__FURIGANA_DICT_LOADER__ = function (path) {
      if (typeof betterncm === "undefined" || !betterncm.fs) {
        return Promise.reject(new Error("没有 betterncm.fs，读不到词典"));
      }
      return Promise.resolve()
        .then(function () {
          return betterncm.fs.readFile(path);
        })
        .then(function (data) {
          if (data instanceof ArrayBuffer) return data;
          if (data && typeof data.arrayBuffer === "function") return data.arrayBuffer();
          if (data && data.buffer instanceof ArrayBuffer) return data.buffer;
          /*
           * 跨 realm 的 ArrayBuffer / TypedArray（jsdom、iframe 里很常见）过不了
           * instanceof，但字节还在 —— 按 byteLength 兜一层，拷成自己的 buffer。
           */
          if (data && typeof data.byteLength === "number") return new Uint8Array(data).buffer;
          throw new Error("无法识别 betterncm.fs.readFile 的返回类型");
        });
    };
  }

  /**
   * 异步加载词典。失败只记一笔（面板能看到），不影响其它注音功能。
   *
   * 依次试 dicPaths() 里的每个候选目录：某一个读不进来（路径拼法不被
   * betterncm.fs 接受、文件缺失）就换下一个，全部失败才记错误。
   * @param {function} [onReady] 加载成功后的回调（上层用来重扫）
   */
  function load(onReady) {
    if (onReady) state.onReady = onReady;
    if (ready() || state.loading) return;
    var g = typeof globalThis !== "undefined" ? globalThis : root;
    if (typeof g.kuromoji === "undefined") {
      state.error = new Error("kuromoji 没注入（检查 manifest 的 injects 顺序）");
      return;
    }
    state.loading = true;
    state.error = null;
    var paths = dicPaths();
    state.tried = paths.slice();
    installLoader();

    var at = 0;
    var lastErr = null;
    function attempt() {
      if (at >= paths.length) {
        state.loading = false;
        state.error = lastErr || new Error("词典目录都读不到：" + paths.join(" / "));
        if (typeof console !== "undefined" && console.warn) {
          console.warn("[歌词注音] 振假名词典加载失败：" + state.error.message);
        }
        return;
      }
      var dicPath = paths[at++];
      var done = false;
      try {
        g.kuromoji.builder({ dicPath: dicPath }).build(function (err, tokenizer) {
          if (done) return;
          done = true;
          if (err || !tokenizer) {
            lastErr = err || new Error("词典读取失败：" + dicPath);
            attempt();
            return;
          }
          state.loading = false;
          state.error = null;
          state.dicPath = dicPath;
          state.tokenizer = tokenizer;
          state.loadedAt = Date.now();
          cache.clear();
          allReadingsCache.clear();
          if (state.onReady) {
            try {
              state.onReady();
            } catch (e) {
              /* 上层重扫失败不该影响词典就绪 */
            }
          }
        });
      } catch (e) {
        lastErr = e;
        attempt();
      }
    }
    attempt();
  }

  /** 手动重来一次（面板上的「重试」/ 词典检测到没就绪时用） */
  function retry() {
    if (state.loading) return false;
    state.error = null;
    lastAutoLoad = 0;
    load();
    return true;
  }

  /** 失败时 20 秒才重试一次（词典读不进来时别每个文本节点都去敲磁盘） */
  var lastAutoLoad = 0;
  function autoLoad(onReady) {
    if (ready() || state.loading) return;
    var now = Date.now();
    if (lastAutoLoad && now - lastAutoLoad < 20000) return;
    lastAutoLoad = now;
    load(onReady);
  }

  /** 把"人名标注"集合拼成缓存键的一部分（稳定的字典序） */
  function tagsKey(tagSet) {
    if (!tagSet) return "";
    var keys = [];
    for (var k in tagSet) if (Object.prototype.hasOwnProperty.call(tagSet, k) && tagSet[k]) keys.push(k);
    keys.sort();
    return keys.join(",");
  }

  function cacheKey(text, kana) {
    return kana + "\u0000" + text;
  }

  function remember(key, segs) {
    if (cache.size >= CACHE_MAX) {
      // Map 保持插入顺序：丢最早的一批
      var drop = cache.size - CACHE_MAX + 1;
      var it = cache.keys();
      for (var i = 0; i < drop; i++) {
        var next = it.next();
        if (next.done) break;
        cache.delete(next.value);
      }
    }
    cache.set(key, segs);
    return segs;
  }

  /*
   * 括号读音（作词者写的 `漢字(かな)`）在行里的位置。
   *
   * 底字的字集照 UtaTen 标的范围来：汉字、假名、西文、数字、会唱的符号都算，
   * 中间可以夹空格（`舞台 (セカイ)`）。
   */
  var RE_PAREN_BASE_CHAR =
    /[\u3005\u3006\u3007\u4E00-\u9FFF\u3400-\u4DBF\u3041-\u3096\u30A1-\u30FA\u30FC0-9\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5AA-Za-z\u00C0-\u024F\u221E\u2605\u2606\u266A\u2661\u2665\u00D7\u00F7\u2211\u221A\u203B]/;
  var RE_ONLY_KANA = /^[\u3041-\u3096\u30A1-\u30FA\u30FC]$/;
  /*
   * "助词后面还接着假名，所以不算词边界"这条只认**平假名**。
   * `ありがとう`（と+う）、`について`（に+つ）后面接的还是平假名；
   * 片假名紧跟助词就是下一个词了：`好みのタイプにクルリ`（の+タ、に+ク）、
   * `君のハート`（の+ハ）。以前把片假名也当成"还是假名"，整串被收成一个底字，
   * 括号读音被拉成一整行注音。
   */
  var RE_HIRA_ONLY = /^[\u3041-\u3096\u30FC]$/;
  /*
   * 括号里**只认假名**：`口吻（kiss）`、`良い（Hz）` 这种括号里的拉丁串多半不是读音
   * （真机：翻译行里的 `（Hz）` 会被当成 良い 的读音，注出个 "Hz" 来）。
   * 网站给的拉丁读音（UtaTen 的 `口吻 = kiss`）走 external 那条路，不受这里影响。
   */
  var RE_PAREN_READING = /[（(][ \t\u3000]*([\u3041-\u3096\u30A1-\u30FA\u30FC\u30FB]{1,24})[ \t\u3000]*[）)]/g;
  /*
   * 括号读音的底字一般在**最后一个词**上，前面那些字是上一句的词：
   *   `奇を衒った奴らの芸術（アルス）` → 芸術（不是整句 10 个字）
   *   `氷を溶かす太陽（たいよう）` → 太陽
   * 切词边界靠"夹在字中间的单个助词"（を が は に へ と で も の や）来认，
   * 这是歌词里最常见的写法；真正的单字助词两边都是正文时才会切。
   */
  var PAREN_PARTICLES = "をがはにへとでのやをもな";
  /*
   * 段落式的括号读音特例：括号里标的其实是**一整句**（作者把短语当一个词念）。
   * 值 = 从括号前面那段文字里往左取几字（0 = 整段）。
   */
  var PAREN_WHOLE = ["怒れる人", "夜を越えて", "大人になった", "生きている"];

  /**
   * 括号读音的底字该往左取多远：字符 / 起点（起点是"那一段"在行里的下标）
   * @returns {{base:string, start:number}|null}
   */
  function parenBaseOf(run, runStart, kana) {
    if (!run) return null;
    /*
     * 西文底字整段算：`HEART(ココロ)`、`My Heart(マイハート)`。
     * 西文没有"送假名"那种切法，按拍数收窄反而会把 HEART 削成 ART。
     */
    if (!/[\u3041-\u3096\u30A1-\u30FA\u3005\u3006\u3007\u4E00-\u9FFF\u3400-\u4DBF]/.test(run)) {
      return { base: run, start: runStart };
    }
    // 特例：整段都是这个词（见 PAREN_WHOLE）
    for (var w = 0; w < PAREN_WHOLE.length; w++) {
      var whole = PAREN_WHOLE[w];
      if (run.length >= whole.length && run.slice(run.length - whole.length) === whole) {
        return { base: whole, start: runStart + run.length - whole.length };
      }
    }
    /*
     * 按"助词"切一刀，取最后那一段：`奇を衒った奴らの芸術` 在 の 后面切，剩 芸術。
     * 判定只看它右边：单个助词后面紧跟正文（非假名）就是词边界
     * （`奴らの芸術` 的 の、`君のことが好き` 的 が）；`ありがとう` 里的 が / と 后面还是假名，不切。
     */
    /*
     * 底字不该以助词收尾（`心の（こころん）` 的读音只管 心）—— 先把尾巴上的助词去掉。
     * 但原样要留一份：拍数不够时还能整段念（心の = こころん）。
     */
    var runFull = run;
    while (run.length > 1 && PAREN_PARTICLES.indexOf(run.charAt(run.length - 1)) >= 0) {
      run = run.slice(0, run.length - 1);
    }
    var cut = 0;
    for (var i = 0; i < run.length - 1; i++) {
      if (PAREN_PARTICLES.indexOf(run.charAt(i)) < 0) continue;
      if (RE_HIRA_ONLY.test(run.charAt(i + 1))) continue;
      cut = i + 1;
    }
    var base = run.slice(cut);
    var start = runStart + cut;
    /*
     * 剩下的开头的假名是前一个词的尾巴（`イナイイナイ×点`）—— 只在后面确实还有
     * 汉字 / 西文 / 符号可注时才削；纯假名的底字（`ありがとう(センキュー)`）
     * 一个字都不能削，否则只剩最后一个假名。
     * 长音符 ー 也算假名：`ハート` 以前被判成"里面还有非假名"，ハ 和 ー 被当尾巴削掉，
     * 注释只剩一个 ト（读音却是 ハート）。
     */
    if (/[^\u3041-\u3096\u30A1-\u30FA\u30FC]/.test(base)) {
      var lead = 0;
      while (lead < base.length - 1 && RE_ONLY_KANA.test(base.charAt(lead))) lead++;
      base = base.slice(lead);
      start += lead;
    }
    if (!base) return { base: run, start: runStart };
    /*
     * 底字里**夹着假名的前一个词**也会被圈进来（用户报的"覆盖太激进"）：
     *   `浅い悪夢（ゆめ）` → 应该只注 悪夢，不是 浅い悪夢
     *   `何故か感情（こころ）` → 应该只注 感情，不是 何故か感情
     * 判据和左边那截假名一样：结尾是汉字 / 符号、前面还能再切的时候，取最后那一段。
     *
     * 但送假名夹在汉字中间的词不能切：`落ち葉（おちば）`、`食べ物（たべもの）`、
     * `見た目（みため）` 的括号拼的是整个词的标准读音。拿词典把整段读一遍，
     * 对得上就不收窄（`何故か感情（かんじょう）` 也会因此保持整段 —— 那是整句念的）。
     */
    if (/[\u3041-\u3096\u30A1-\u30FA\u30FC]/.test(base) && !RE_ONLY_KANA.test(base.charAt(base.length - 1))) {
      var cutAt = base.length;
      while (cutAt > 0 && !RE_ONLY_KANA.test(base.charAt(cutAt - 1))) cutAt--;
      var tailBase = base.slice(cutAt);
      if (cutAt > 0 && tailBase && tailBase !== base) {
        var parenHira = toHira(kana);
        var fullHira = standardReadingOf(base);
        if (!fullHira || fullHira !== parenHira) {
          base = tailBase;
          start += cutAt;
        }
      }
    }
    /*
     * 拍数校验：这个底字本身的读音有没有这么长。
     *   汉字最多约 2.5 拍、假名 1 拍、数字 1~2 拍 ——
     *   `夜を越えて(よるをこえて)` 的 越えて 就只有 5 拍的量，6 拍一定盖了前面的词；
     *   `もう一回(もういいかい)` 的括号其实是跟着唱的问句（不是"回"的读法），
     *   6 拍 > 一回 能有的 5 拍 → 不当读音、括号留着。
     */
    function capacity(t) {
      var left = String(t).replace(/[\u3041-\u3096\u30A1-\u30FA\u30FC]/g, "");
      return Math.floor(left.length * 2.5) + (t.length - left.length);
    }
    /*
     * 全片假名的括号读音是"标注"（`幕（エンドロール）`、`拍手（ポップコーン）`、
     * `天（スターダム）`）—— 借词本来就比汉字长，不按拍数卡。
     * 单个汉字也不卡：`谺(こだま)` 这种表外字的读法本来就长。
     * 只有"两个以上汉字 + 平假名长短语"才用拍数判（`もう一回（もういいかい）`）。
     */
    var katakanaOnly = /^[\u30A1-\u30FA\u30FC\u30FB]+$/.test(kana);
    var baseNonKana = String(base).replace(/[\u3041-\u3096\u30A1-\u30FA\u30FC]/g, "");
    if (!katakanaOnly && baseNonKana.length > 1 && kana.length > capacity(base)) {
      /*
       * 拍数比底字能有的读音还长 → 括号里那句**不是这个字的读音**
       * （`もう一回（もういいかい）` 是跟着唱的问句，`一回` 顶多 5 拍）。
       * 先看整段能不能装下（`夜を越えて(よるをこえて)` 这种整段念的），装不下就不认，
       * 括号原样留在歌词里。
       *
       * 放宽一个假名：底字尾巴上的助词被削掉之后，整段往往还装得下
       * （`心の（こころん）` —— 心 只有 2 拍，心の 有 3 拍，加一个字的余量正好 4 拍）。
       * 但这个余量只给"整段念"的那两种情形用（助词切过 / 尾巴助词削过）；
       * 一次都没切过的是"跟着唱的问句"（`もう一回（もういいかい）`），照旧不认。
       */
      var widened = cut > 0 || runFull !== run;
      if (widened && kana.length <= capacity(runFull) + (runFull !== run ? 1 : 0)) {
        return { base: runFull, start: runStart };
      }
      return null;
    }
    return { base: base, start: start };
  }

  /**
   * 一段文字的"标准读音"（词典分词给的，全平假名）。
   *
   * 只给括号底字收窄用：判断 `落ち葉（おちば）` 这种"括号拼的是整个词"的情况，
   * 对不上才收窄（见 parenBaseOf 末尾）。没装分词器 / 分词失败就返回空串，
   * 调用方按"对不上"处理（宁可收窄，也别把整句圈进来）。
   */
  function standardReadingOf(text) {
    var s = String(text == null ? "" : text);
    if (!s) return "";
    var d = deps();
    if (!d || !d.core || !d.tokenizer || !d.core.tokensToSegments) return "";
    try {
      var segs = d.core.tokensToSegments(mergeBareKanji(d.tokenizer.tokenize(s)), { kana: "katakana" });
      var out = "";
      for (var i = 0; i < segs.length; i++) {
        var seg = segs[i];
        if (!seg) continue;
        /*
         * 有注音的段用 rt，没有注音的是假名 / 标点本身：两样都要拼进来，
         * 否则 `食べ物` 会拼成 タモノ（丢了 べ），永远对不上括号里的 たべもの。
         */
        if (seg.rt) out += seg.rt;
        else if (seg.text) out += seg.text;
      }
      return toHira(out);
    } catch (e) {
      return "";
    }
  }

  /**
   * 括号里是不是"同一小段反复唱"（`オーオーオー…`、`らららら`）。
   * 命中就不当读音：那种括号是歌词里的喊话，藏掉就少一句。
   */
  function isRepeatedSyllables(kana) {
    var s = String(kana == null ? "" : kana);
    if (s.length < 6) return false; // 太短的（`オーオー`）不判，宁可不误杀
    for (var len = 1; len <= 3; len++) {
      if (s.length < len * 3) continue;
      var unit = s.slice(0, len);
      var same = true;
      for (var i = 0; i < s.length; i++) {
        if (s.charAt(i) !== unit.charAt(i % len)) {
          same = false;
          break;
        }
      }
      if (same) return true;
    }
    return false;
  }

  /**
   * 括号读音：[{ start, end, base, kana, hideStart, hideEnd }]
   *
   * 只看括号自己 —— 括号里写的读法对左边的哪一段起作用，按上面的收窄规则定。
   */
  var CLOSE_CHARS = /[\u300D\u300F\u3011\u3015\u300B\u3009\u201D\u2019]/;
  var OPEN_OF = {
    "\u300D": "\u300C",
    "\u300F": "\u300E",
    "\u3011": "\u3010",
    "\u3015": "\u3014",
    "\u300B": "\u300A",
    "\u3009": "\u3008",
    "\u201D": "\u201C",
    "\u2019": "\u2018",
  };

  /**
   * 括号前面是不是"一对空引号"（`「　　」(カラ)`）。
   *
   * 普通写法里引号不算底字（`「ド」(カラ)` 只注 ド），但只要引号**里面只有空格**
   * （`「　　」`、`「 」`），那对引号就是作者留的"空位"，读音指的就是它。
   * 真机（バグ「SAD　SAD　突っ伏して「　　」(カラ)」）：引号里的空格把底字收窄
   * 逻辑卡死，网站那条 `「」` 又只盖住左边一半 —— 屏幕上 カラ 全挤在左括号上，
   * 后面的 `(カラ)` 还明晃晃留着。
   */
  function emptyBracketBefore(s, at) {
    var open = OPEN_OF[s.charAt(at - 1)];
    if (!open || at < 2) return null;
    for (var b = at - 2; b >= 0; b--) {
      var c = s.charAt(b);
      if (c === open) return { start: b, end: at, base: s.slice(b, at) };
      if (!/[ \t\u3000]/.test(c)) return null;
    }
    return null;
  }

  /**
   * 底字尾巴上**本来就写着**的那一串假名（`体フラフラ` → フラフラ、`怒れる人` → ""）。
   * 末尾的助词不算（`心の` 的 の 是助词，读音是 こころん 那种整段念）。
   */
  function kanaTailOf(base) {
    var s = String(base == null ? "" : base);
    var i = s.length;
    while (i > 0 && /[\u3041-\u3096\u30A1-\u30FA\u30FC]/.test(s.charAt(i - 1))) i--;
    return s.slice(i).replace(/[をがはにへとでのやをもな]+$/, "");
  }

  function parenReadings(s, tagSet) {
    var list = [];
    if (!s || (s.indexOf("(") < 0 && s.indexOf("（") < 0)) return list;
    RE_PAREN_READING.lastIndex = 0;
    var m;
    while ((m = RE_PAREN_READING.exec(s))) {
      var pStart = m.index;
      var pEnd = m.index + m[0].length;
      // 括号前面可能有个空格（`舞台 (セカイ)`）：先跳过去，再往左收底字
      var q = pStart;
      while (q > 0 && /[ \t\u3000]/.test(s.charAt(q - 1))) q--;
      // 藏的范围从"括号（含前面那个空格）"开始 —— 底字往前收的时候不许把它带进去
      var hideFrom = q;
      var kana = m[1].replace(/[・\s]/g, "");
      if (!kana) continue;
      /*
       * `「　　」(カラ)`：整对空引号就是底字（见 emptyBracketBefore 的说明）。
       * 这条要在"收尾引号不进底字"那套规则之前走，不然底字会被空格卡成空的。
       */
      var quoted = emptyBracketBefore(s, q);
      if (quoted) {
        if (tagSet && tagSet[toHira(kana)]) continue;
        if (isRepeatedSyllables(kana)) continue;
        // 底字里既没汉字也没假名：只有括号里是片假名才当读音（和 `ド(カラ)` 同一条）
        if (!/^[\u30A1-\u30FA\u30FC]+$/.test(kana)) continue;
        list.push({ start: quoted.start, end: quoted.end, base: quoted.base, kana: kana, hideStart: hideFrom, hideEnd: pEnd });
        continue;
      }
      /*
       * 括号前面还挡着一个收尾引号 / 书名号时（`「ド」(カラ)`），底字在引号左边。
       * 引号本身不进底字，也不藏（它是歌词的一部分）。
       */
      while (q > 0 && CLOSE_CHARS.test(s.charAt(q - 1))) q--;
      var baseStop = q;
      while (q > 0 && RE_PAREN_BASE_CHAR.test(s.charAt(q - 1))) q--;
      if (q >= baseStop) continue;
      var run = s.slice(q, baseStop);
      /*
       * 已经认出来"这不是读音，是唱歌人的名字"的括号，直接跳过（见 main.js 的
       * learnParenTags：真机 `Jump!! 限界超え(みのり)`，括号里是这一句谁唱的，
       * 不是 限界超え 的读法）。
       */
      if (tagSet && tagSet[toHira(kana)]) continue;
      var unit = parenBaseOf(run, q, kana);
      if (!unit || !unit.base) continue;
      var base = unit.base;
      var unitStart = unit.start;
      /*
       * 括号里是"喊出来的重复音节"（`振れた気持ちを(オーオーオーオーオーオー)`）
       * 就不是读音，是跟着唱的词 —— 重复 ≥3 遍的短音节一律不当读音（用户要求
       * "对括号读音的判断保守一点"）。
       */
      if (isRepeatedSyllables(kana)) continue;
      /*
       * 底字里**本来就写着**的那截假名，真读音必须把它念出来。
       * 真机（ありきたりな恋の歌）：`緊張！体フラフラ（ぱふぱふ）`、`好みのタイプに
       * クルリ（じいいい）`、`姿キラキラ（ドンドンドン）` —— 括号里是跟着唱的拟声 /
       * 耳语，不是这个词的读法。底字的 フラフラ / クルリ 明明白白写在歌词里，括号里
       * 却一个字都对不上，就不认（用户："这些括号并不是读音"），括号原样留在歌词里。
       * 反过来 `好き（すき）`、`忘れないで（わすれないで）` 都对得上，照旧注。
       *
       * 只判"有意思的尾巴"：片假名（フラフラ / キラキラ / クルリ 这种整个词都写着假名）
       * 或者三个假名以上的平假名尾巴。送假名（`限界超え` 的 え、`好き` 的 き）不判 ——
       * 那是作者给整段标的读音（`限界超え（みのり）` 这种名字标注照旧走原来的路）。
       */
      var baseTail = kanaTailOf(base);
      var tailDecisive = /[\u30A1-\u30FA\u30FC]/.test(baseTail) || baseTail.length >= 3;
      if (tailDecisive && baseTail.length < base.length && toHira(kana).indexOf(toHira(baseTail)) < 0) continue;
      var hasKanji = /[\u4E00-\u9FFF\u3400-\u4DBF\u3005\u3006\u3007]/.test(base);
      /*
       * 底字不是汉字时，得多问一句"括号里这是读音吗"（以前一律不认，于是
       * `HEART(マイココロ)`、`ド(カラ)` 的括号一直露在歌词里 —— 用户报的）。
       *
       * 真机反例：`More More（フップー）, More More（yahoo!）` —— 括号里是唱出来的
       * 拟声 / 喊话，不是写法说明，整段藏掉屏幕上就少了歌词。所以非汉字底字
       * 再加一道保守判据（见下）；拿不准就不藏。
       *   - 括号里带 ッ 的当喊话（フップー 那种就长这样）
       *   - 假名底字：只有括号里是片假名才当读音（假名读假名很常见）
       *   - 括号里的拉丁串（`口吻（kiss）`）本来就被 RE_PAREN_READING 挡住了
       */
      if (!hasKanji) {
        /*
         * 括号里带 ッ 的多半是"喊出来的"（`More More（フップー）` 那种拟声），
         * 不是写法说明 —— 宁可留着不藏（藏错了屏幕上就少一句歌词）。
         */
        if (/[\u30C3]/.test(kana)) continue;
        var latinBase = /[A-Za-z\u00C0-\u024F\uFF21-\uFF3A\uFF41-\uFF5A0-9]/.test(base);
        // 假名底字：只有括号里是片假名才当读音（`ド(カラ)`；假名读假名很常见）
        if (!latinBase && !/^[\u30A1-\u30FA\u30FC]+$/.test(kana)) continue;
      }
      /*
       * 纯汉字 / 符号的底字再按拍数收窄一次：`一度嘲笑(わら)` 只该注 嘲笑
       * （vendor 会把 一度嘲笑 整串都注成 わら）。带假名 / 西文的底字不动 ——
       * 那本来就是一段词（怒れる人、HEART 要是按拍数收窄就只剩 ART 了）。
       */
      if (!/[\u3041-\u3096\u30A1-\u30FA]/.test(base) && !/[A-Za-z\u00C0-\u024F\uFF21-\uFF3A\uFF41-\uFF5A]/.test(base)) {
        var narrow = Math.min(base.length, kana.length);
        if (narrow > 0 && narrow < base.length) {
          unitStart += base.length - narrow;
          base = base.slice(base.length - narrow);
        }
      }
      list.push({ start: unitStart, end: baseStop, base: base, kana: kana, hideStart: hideFrom, hideEnd: pEnd });
    }
    return list;
  }

  /*
   * IPADIC 切不开的汉字词：`既読` 被切成 既 / 読，而且 読 连读音都没有
   * （真机：既読 注成了 すんで，読 一点注音都没有）。
   *
   * 判据收得很窄，只认这四条同时成立：
   *   1. 相邻的 2~3 个 token 都是「单字汉字名词」；
   *   2. 里面至少一个 token 完全没有假名读音（IPADIC 给 * 的那种）；
   *   3. 每个字都有音读（WKKanjiReadings）；
   *   4. 整段没有被数字 / 空格 / 假名打断（token 本来就是连着的）。
   * 这时基本可以断定是词典里没有的汉字词，按"汉字词 = 音读连起来"合成一条
   * （き + どく = きどく）。带送假名的（掻鳴らせ 的 鳴ら 是动词）、
   * 每个字本来就有读音的（一人）都不动，行为跟以前一样。
   */
  var RE_ONE_KANJI = /^[\u4E00-\u9FFF]$/;

  function hasKanaReading(t) {
    return !!t.reading && t.reading !== "*" && /[\u3041-\u3096\u30A1-\u30FA]/.test(t.reading);
  }

  function mergeBareKanji(list) {
    var tbl = typeof WKKanjiReadings !== "undefined" ? WKKanjiReadings : null;
    if (!tbl || !tbl.onOf || !list || list.length < 2) return list;
    /*
     * 只认"普通名词"的单字：接尾（感 / 性 / 化）、固有名詞、代名詞 都不参与 ——
     * 接尾词一律是前一个词的一部分，拉进来就会把上一个词一起吞掉
     * （`存在感 既読` 曾经合成 `感既読` = かんきどく，注音横跨两格）。
     */
    function plainNoun(t) {
      if (!t || t.number || t.pos !== "名詞") return false;
      var d1 = t.pos_detail_1;
      return !d1 || d1 === "一般" || d1 === "サ変接続";
    }
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var run = [];
      var j = i;
      while (j < list.length && run.length < 3 && plainNoun(list[j]) && RE_ONE_KANJI.test(String(list[j].surface_form || ""))) {
        run.push(list[j]);
        j++;
      }
      if (run.length < 2) {
        out.push(list[i]);
        continue;
      }
      var bare = 0;
      var on = [];
      var bad = false;
      for (var k = 0; k < run.length; k++) {
        if (!hasKanaReading(run[k])) bare++;
        var pick = tbl.onOf(run[k].surface_form);
        if (!pick || !pick.length) {
          bad = true;
          break;
        }
        on.push(pick[0]);
      }
      if (bad || !bare) {
        out.push(list[i]);
        continue;
      }
      out.push({
        surface_form: run.map(function (t) { return t.surface_form; }).join(""),
        reading: on.join(""),
        pronunciation: on.join(""),
        pos: "名詞",
        pos_detail_1: "一般",
      });
      i = j - 1;
    }
    return out;
  }

  /**
   * 一行歌词的注音片段。
   *
   * @param {string} text 一行的可见原文
   * @param {{kana?:string}} [opts] kana: "hiragana"（默认）| "katakana"
   * @returns {Array<{text:string,start:number,end:number,kana:string,kind:string}>|null}
   *          词典没就绪 / 没有汉字时返回 null（调用方按"这一行没有振假名"处理）
   */
  function tokens(text, opts) {
    var s = String(text == null ? "" : text);
    if (!s) return null;
    var d = deps();
    if (!d.core || !d.tokenizer) {
      autoLoad();
      return null;
    }
    // 只有数字的行也要注（kuromoji 不给阿拉伯数字读音，由 core/numbers.js 补）
    // 全角数字（１２３）同样算 —— 歌词里经常是全角的
    // 只有会唱的符号 / 叠字符的行也要进来：`〆` しめ、`∞` むげん、`×` 音译兜底
    // 括号读音也算：`HEART(ココロ)` 里一个汉字都没有，可括号里写着读音（以前整行丢掉）
    var tagSet = (opts && opts.tags) || null;
    var inlineUnits = parenReadings(s, tagSet);
    if (
      !inlineUnits.length &&
      !d.core.hasKanji(s) &&
      !/[0-9\uFF10-\uFF19]/.test(s) &&
      !/[\u00D7\u00F7\u221E\u2605\u2606\u266A\u2661\u2665\u3006\u203B\u2211\u221A]/.test(s)
    )
      return null;
    var kana = (opts && opts.kana) || "hiragana";
    var key =
      cacheKey(s, kana) +
      "\u0001" +
      fixesKey(opts && opts.fixes) +
      "\u0002" +
      spansKey(opts && opts.spans) +
      // 音译行也会改结果（见下面的"音译兜底"），必须进键 —— 否则关了音译还读到旧的
      "\u0003" +
      String((opts && opts.romaji) || "") +
      // 被判成"人名标注"的括号也影响结果，必须进键
      "\u0004" +
      tagsKey(tagSet);
    var hit = cache.get(key);
    if (hit) return hit.length ? hit : null;
    /*
     * 分词直接用原文。中文行（含简体字）不会走到这里 —— main.js 按行分流，
     * 中文行走中文读音那档（core/cjk.js），日文行才进来查日语读音。
     */
    /*
     * 这一行专用的读音修正（调用方按行算好再传进来）。
     *
     * 刻意**不做全局词表**：同一个词在不同句子里读音就不一样
     * （解 と / かい / ほど，明日 あした / あす），钉死一个必然出错。
     * 所以修正只对"这一行"生效，键是行文本里的词。
     */
    var fixed = fixesIn(s, (opts && opts.fixes) || null, kana);
    var suppressed = suppressedIn(s, opts && opts.fixes);
    /*
     * 就地编辑器按**位置**存的那几条（`[[起点, 底字, 读音], ...]`）。
     *
     * 为什么要按位置：同一个字在一行里出现两次时，用户只想改其中一处
     * （`魂辛辛` 里 辛辛 是 からがら，不是 からし + からし）。按"词"存的话
     * 改一处等于把这一行里所有相同的字都改了。
     */
    var spans = spansIn(s, opts && opts.spans, kana);
    // 按位置存的"留空"（编辑器里把读音清空）也要并进 suppressed
    suppressed = suppressed.concat(spansSuppressedIn(s, opts && opts.spans));
    var segs = null;
    /*
     * 全角数字先折成半角再分词（长度一一对应，下标不用换算）。
     *
     * 为什么必须折：kuromoji 只认半角，「３つ」会当成一个无读音的怪词，整行读不出来；
     * 折成「3つ」之后它就能切出「数字 + 助数词」，读音是 みっつ。
     */
    var tokText = s.replace(/[\uFF10-\uFF19]/g, function (c) {
      return String.fromCharCode(c.charCodeAt(0) - 0xFEE0);
    });
    try {
      segs = d.core.tokensToSegments(mergeBareKanji(d.tokenizer.tokenize(tokText)), { kana: kana });
    } catch (e) {
      segs = null;
    }
    var out = [];
    for (var f0 = 0; f0 < fixed.length; f0++) {
      var clashed = false;
      for (var sp = 0; sp < spans.length; sp++) {
        if (spans[sp].start < fixed[f0].end && fixed[f0].start < spans[sp].end) {
          clashed = true;
          break;
        }
      }
      /*
       * 用户把这一处留空（读音写成空串）时，模型 / 面板规则给的读音也不许注回来 ——
       * 不然屏幕上又冒出读音，留空等于没起作用（用户报的「留了空也不为空」）。
       */
      for (var sg = 0; !clashed && sg < suppressed.length; sg++) {
        if (suppressed[sg][0] < fixed[f0].end && fixed[f0].start < suppressed[sg][1]) {
          clashed = true;
          break;
        }
      }
      if (!clashed) out.push(fixed[f0]);
    }
    for (var sp2 = 0; sp2 < spans.length; sp2++) out.push(spans[sp2]);
    /*
     * 用户就地改过的读音（spans）压过同位置的其他条目：
     * `嘲笑(わら)` 里 vendor 会把整段 一度嘲笑 都注成 わら，用户只想改 嘲笑 ——
     * 不把旧条目删掉的话，先命中的还是它（真机现象：改了没反应）。
     */
    if (spans.length) {
      var keptByUser = [];
      for (var ku = 0; ku < out.length; ku++) {
        var tu = out[ku];
        if (!tu || tu.kind === "user") {
          keptByUser.push(tu);
          continue;
        }
        var hitUser = false;
        for (var ks = 0; ks < spans.length; ks++) {
          if (spans[ks].start < tu.end && tu.start < spans[ks].end) {
            hitUser = true;
            break;
          }
        }
        if (!hitUser) keptByUser.push(tu);
      }
      out = keptByUser;
    }

    /*
     * 数字 + 假名的修正（用户就地改的 / 大模型切词给的「1つ ひとつ」）：
     * 底字只留数字，尾巴上的假名不进 ruby —— 和自动分词那条路同一个规矩，
     * 否则同一个 1つ 会出现两种注法（ひとつ 又盖到 つ 上面去）。
     */
    for (var nk = 0; nk < out.length; nk++) {
      var ntk = out[nk];
      if (!ntk || ntk.hide) continue;
      if (!/^[0-9\uFF10-\uFF19]/.test(ntk.text)) continue;
      var cut = 0;
      while (cut < ntk.text.length && /[0-9\uFF10-\uFF19]/.test(ntk.text.charAt(cut))) cut++;
      if (cut > 0 && cut < ntk.text.length && !/[\u4E00-\u9FFF\u3005]/.test(ntk.text.slice(cut))) {
        ntk.end = ntk.start + cut;
        ntk.text = ntk.text.slice(0, cut);
      }
    }
    if (segs && segs.length) {
      for (var i = 0; i < segs.length; i++) {
        var seg = segs[i];
        if (!seg) continue;
        /*
         * 作词者自己写的括号注音「漢字(かな)」：括号那一段标了 hidden —— 它是读法不是歌词，
         * 交给注音层藏起来（否则屏幕上会同时出现假名注音和原句里的括号假名）。
         */
        if (seg.hidden) {
          var hAt = typeof seg.at === "number" ? seg.at : s.indexOf(seg.text);
          if (hAt >= 0 && seg.text) {
            out.push({ text: s.substr(hAt, seg.text.length) || seg.text, start: hAt, end: hAt + seg.text.length, hide: true, kind: "hide" });
          }
          continue;
        }
        if (!seg.rt) {
          /*
           * 词典对这几个字一个读音都没给（表外字 / 生词：掻 / 謎 / 轍）。
           * 逐字探一次：拿这个字去喂"字 + 送假名"的各种写法，看词典给出的读音里
           * 有没有一致的 —— `掻く` `掻き` 都读 か，就按 か 注。
           *
           * 为什么值得做：这类字以前整段留白（真机现象：「掻鳴らせ」的 掻 一直空着），
           * 而它们恰恰是歌词里最需要注音的那批字。宁可给出一个一致的猜测，
           * 也不要在屏幕上空着。探不出来的（霽 / 燦 这种词典里根本没有的）仍然留白，
           * 交给大模型（见 candidates 的 no-reading）。
           */
          var nat = typeof seg.at === "number" ? seg.at : s.indexOf(seg.text);
          if (nat >= 0 && seg.text) {
            for (var pc = 0; pc < seg.text.length; pc++) {
              var ch = seg.text.charAt(pc);
              if (!/[\u4E00-\u9FFF\u3005]/.test(ch)) continue;
              if (coveredByFixed(nat + pc, nat + pc + 1)) continue;
              var pr = probeKanjiReading(ch);
              if (!pr) continue;
              out.push({
                text: s.substr(nat + pc, 1),
                start: nat + pc,
                end: nat + pc + 1,
                kana: toKanaMode(pr, kana),
                kind: "probe",
              });
            }
          }
          continue; // 没有读音的片段（标点 / 假名 / 拉丁）不注
        }
        // at 是这一片段在整行里的起点；长度按底字算
        var at = typeof seg.at === "number" ? seg.at : s.indexOf(seg.text);
        if (at < 0) continue;
        // 底字取原文那一段（位置一一对应），读音来自换过写法的分词结果
        var text0 = s.substr(at, seg.text.length);
        if (!text0) continue;
        /*
         * 数字 + 假名（`1つ` ひとつ / `2人` ふたり / `10日` とおか）：
         * 只给数字那一小段注音，后面的假名留在底字外面。
         *
         * 为什么：假名本来就会读，再盖一层注音（真机现象：「1つ」的 つ 上面
         * 也顶着一层假名）纯属噪音。后面跟的是**汉字**时（10日）就不能截 ——
         * 汉字自己需要读音，截掉就漏标了。
         */
        var baseLen = text0.length;
        var kanaCut = 0; // 尾巴上的假名有几个字，读音就要跟着截几个
        if (seg.num && seg.num.len > 0 && seg.num.len < baseLen) {
          if (!/[\u4E00-\u9FFF\u3400-\u4DBF\u3005]/.test(text0.slice(seg.num.len))) {
            baseLen = seg.num.len;
            kanaCut = (seg.num.rt || "").length;
          }
        }
        text0 = text0.slice(0, baseLen);
        /*
         * 读音也截掉尾巴那一截的假名：1つ 读 ひとつ，但底字只有 1，
         * 注「ひとつ」会向两边溢出、盖到 つ 上面（用户报的就是这个）。
         * 截完是 1 = ひと，和 一 = ひと 同一个规矩（送假名不注音）。
         */
        var rt0 = seg.rt;
        if (kanaCut > 0 && rt0.length > kanaCut) {
          var tailRt = rt0.slice(rt0.length - kanaCut);
          if (seg.num && seg.num.rt && tailRt === seg.num.rt) rt0 = rt0.slice(0, rt0.length - kanaCut);
        }
        if (!text0) continue;
        if (coveredByFixed(at, at + text0.length)) continue; // 用户已经指定了这段怎么读
        var gone = false;
        for (var q2 = 0; q2 < suppressed.length; q2++) {
          if (suppressed[q2][0] < at + text0.length && at < suppressed[q2][1]) {
            gone = true;
            break;
          }
        }
        if (gone) continue; // 用户把这段的注音留空了
        if (!rt0) continue;
        out.push({ text: text0, start: at, end: at + text0.length, kana: rt0, kind: "kanji" });
      }
    }
    /*
     * 单字 + 固定语法：IPADIC 单独看一个字时会按音読み / 罕见的训読み给读音。
     *   良 —— 形容词词干（良く・良かった・良ければ・良さ），单独出现也读 よ；
     *   皆 —— 在 一緒 前面会被切成「皆 カイ + 一緒」，歌词里是 みないっしょ；
     *   等 / 達 / 故 —— 单独一个字的固定读法是 など / たち / ゆえ。
     *
     * 只改"底字正好是这一个字"的片段：良質 / 皆無 / 皆勤 / 皆伝 / 皆目 / 故郷 这些
     * 整词自带的读音一律不动。良 后面紧跟汉字时也不动 —— 那多半是 良+質 这种被切开的
     * 音読み复合词（规则在 BARE_READINGS 的 notBeforeKanji）。
     */
    for (var bq = 0; bq < out.length; bq++) {
      var bt = out[bq];
      if (!bt || bt.hide || bt.blank || !bt.kana) continue;
      /*
       * 用户就地改过的读音不许动（spans 在前面已经并进 out 了，kind: "user"）。
       * 少了这一条，「達」被改成 だち 之后又被这条规则写回 たち —— 屏幕上就是
       * "改了没反应"，而且每轮都会再改一次（真机用户报的就是这个）。
       * spans 压过其他条目的规矩见上面 709 行那一段，这里是同一件事的第二处出口。
       */
      if (bt.kind === "user") continue;
      var bareRule = BARE_READINGS[bt.text];
      if (!bareRule) continue;
      if (bareRule.notBeforeKanji && /[\u4E00-\u9FFF\u3400-\u4DBF\u3005]/.test(s.charAt(bt.end))) continue;
      /*
       * particleOnly：后面跟的是送假名时不动 —— `等しい` ひとしい、`達する` たっする、
       * `故に` ゆえに 是词典那边对的读音，不是单字。只有后面是助词 / 标点 / 行尾时
       * 才按单字的固定读法改（`等の` などの、`達、` たち、`故` ゆえ）。
       */
      if (bareRule.particleOnly) {
        var nextCh = s.charAt(bt.end);
        if (/[\u3041-\u3096\u30A1-\u30FA\u30FC]/.test(nextCh) && PARTICLE_CHARS.indexOf(nextCh) < 0) continue;
      }
      if (toHira(bt.kana) === bareRule.kana) continue;
      bt.kana = toKanaMode(bareRule.kana, kana);
    }
    /*
     * 作词者自己写的括号读音（`狂狂(くるくる)` / `怒れる人(ラングラー)` / `舞台 (セカイ)`）。
     *
     * 底字的范围照 UtaTen 那样取"括号前面那一整段"：汉字、假名、西文、数字、会唱的符号
     * 都算。vendor 那条正则只认 `[汉字]+`，于是 `怒れる人(ラングラー)` 只注到 人、
     * `HEART(ココロ)` 整行一条都不出（真机现象：括号读音被丢掉、括号还留在屏幕上）。
     *
     * 两条收窄规则（不改的都有反例）：
     *   - 左边那些假名多半是**前一个词**（`イナイイナイ×点(ばってん)` 的 イナイイナイ）：
     *     假名只有夹在汉字中间时才算进来（怒れる人 的 れる 是送假名）—— 从左边把假名削掉，
     *     削光了才退回整段（`ありがとう(センキュー)` 这种纯假名底字）。
     *   - 纯汉字 / 符号的底字按拍数收窄（`一度嘲笑(わら)` 只该注 嘲笑、`∞回(なんかい)`
     *     两拍对两个字符正好整段）。
     *
     * 读音**照原样显示**（用户要求）：括号里写的是片假名就出片假名，不跟着面板的
     * 平假名 / 片假名设置走 —— 那是作词者标的读法，改写法等于改人家的东西。
     */
    var inlineUnits = parenReadings(s, tagSet);
    /*
     * 括号**不是**读音的那些（`もう一回（もういいかい）`：括号里是跟着唱的问句）：
     * vendor 那条 `[汉字]+(かな)` 正则已经把它当成读音藏起来了，这里要把那几条撤掉，
     * 让括号原样留在歌词里（用户要求"这个一回不用注，保留括号"）。
     */
    if (s.indexOf("(") >= 0 || s.indexOf("（") >= 0) {
      RE_PAREN_READING.lastIndex = 0;
      var pm0;
      while ((pm0 = RE_PAREN_READING.exec(s))) {
        var claimed = false;
        for (var cu = 0; cu < inlineUnits.length; cu++) {
          if (inlineUnits[cu].hideStart >= pm0.index && inlineUnits[cu].hideStart <= pm0.index + pm0[0].length) {
            claimed = true;
            break;
          }
        }
        if (claimed) continue;
        var parenKana = String(pm0[1] || "").replace(/[・\s]/g, "");
        var keptParen = [];
        for (var kp = 0; kp < out.length; kp++) {
          var okp = out[kp];
          // 藏起来的括号、压在括号上的那几条，都撤掉
          if (okp.hide) continue;
          if (okp.start < pm0.index + pm0[0].length && pm0.index < okp.end) continue;
          /*
           * vendor 把括号里的读法直接写在前一个词上（`一回` = もういいかい）：
           * 读音和括号内容一样的，也一并撤掉 —— 这个字回到"不注"的状态。
           */
          if (okp.end === pm0.index && okp.kana && toHira(okp.kana) === toHira(parenKana)) continue;
          keptParen.push(okp);
        }
        out = keptParen;
      }
    }
    for (var iu = 0; iu < inlineUnits.length; iu++) {
      var unit = inlineUnits[iu];
      /*
       * 只有"用户就地改过的"（spans）能让括号读音让位。
       * 大模型 / 面板规则给的读音（fixed）要让位给括号 —— 真机现象：
       * 幕 (エンドロール) 里模型按罗马音答了 まく，于是括号里的 エンドロール 被丢掉、
       * 括号还留在屏幕上（用户报的"这个没被采用"）。
       */
      var userFixed = false;
      for (var uq2 = 0; uq2 < spans.length; uq2++) {
        if (spans[uq2].start < unit.end && unit.start < spans[uq2].end) userFixed = true;
      }
      if (userFixed) {
        /*
         * 用户就地改过这一处的读音 —— 读音让给用户，但**括号照样要藏**
         * （不然括号明晃晃留在歌词里：真机「心の（こころん）」改了读音之后
         * 括号又冒出来了）。只藏括号，不动读音。
         */
        out.push({
          text: s.slice(unit.hideStart, unit.hideEnd),
          start: unit.hideStart,
          end: unit.hideEnd,
          hide: true,
          kind: "hide",
        });
        continue;
      }
      /*
       * 覆盖掉词典 / 模型 / vendor 给的那几条（舞台 ぶたい、狂 きょう）：
       * 作词者在括号里写的才是官方读法。vendor 藏好的括号也一起摘掉 ——
       * 这里会重新藏一遍（底字变宽了，藏着的那段也要跟着变）。
       */
      var kept = [];
      for (var kq = 0; kq < out.length; kq++) {
        if (out[kq].start < unit.hideEnd && unit.start < out[kq].end) continue;
        kept.push(out[kq]);
      }
      out = kept;
      out.push({ text: unit.base, start: unit.start, end: unit.end, kana: unit.kana, kind: "inline" });
      out.push({
        text: s.slice(unit.hideStart, unit.hideEnd),
        start: unit.hideStart,
        end: unit.hideEnd,
        hide: true,
        kind: "hide",
      });
    }
    /*
     * 符号读音：歌词里会直接唱出来的那几个（∞ むげん、〆 しめ）。
     * kuromoji 对它们一个读音都不给，不给的话 ∞ 就光秃秃地晾在那儿。
     */
    for (var sy = 0; sy < s.length; sy++) {
      var symKana = SYMBOL_READINGS[s.charAt(sy)];
      if (!symKana) continue;
      var symCovered = false;
      for (var sc = 0; sc < out.length; sc++) {
        if (out[sc].start <= sy && sy < out[sc].end) {
          symCovered = true;
          break;
        }
      }
      if (symCovered) continue;
      if (coveredByFixed(sy, sy + 1)) continue;
      out.push({ text: s.charAt(sy), start: sy, end: sy + 1, kana: toKanaMode(symKana, kana), kind: "symbol" });
    }
    /*
     * 叠字符 々：跟着前面那个汉字读（浊化按日语的一般规律）。
     *
     * kuromoji 对 `星々` 会把 々 单独切出来、读音写成它自己（`々`），于是 星 有读音、
     * 々 空着 —— 真机现象：`あの星々は` 的 々 没有注音。`日々` / `人々` / `時々`
     * 这种 IPADIC 里整词收着的，已经被上面的 token 覆盖，到不了这里。
     *
     * 浊化：`星々` ほし → ぼし、`日々` ひ → び、`人々` ひと → びと。读音里已经带了
     * 浊音就不再浊化 —— `次々` 是 つぎつぎ，不是 づぎづぎ。
     */
    for (var rp = 0; rp < s.length; rp++) {
      if (s.charAt(rp) !== "\u3005") continue;
      if (coveredByFixed(rp, rp + 1)) continue;
      var repBase = null;
      for (var rb = 0; rb < out.length; rb++) {
        var tb = out[rb];
        if (!tb || tb.hide || tb.blank || tb.kind === "repeat" || !tb.kana) continue;
        if (tb.end === rp && tb.start < rp) {
          repBase = tb;
          break;
        }
      }
      if (!repBase) continue;
      var repKana = repeatReading(repBase.kana);
      if (!repKana) continue;
      out.push({ text: "\u3005", start: rp, end: rp + 1, kana: toKanaMode(repKana, kana), kind: "repeat" });
    }
    /*
     * 音译兜底：词典 + 逐字探测都给不出读音的汉字（表外字：霽 / 燦 / 鬱 这类），
     * 拿页面上的**音译行**反推 —— 「音译负责读音、词典负责断词」。
     *
     * 符号也算"读不出的字"：`イナイイナイ×点` 的 × 唱的是 ば（音译里写着 ba），
     * 词典对它一个读音都没有，但它在音译里占一拍 —— 现在也能被注上。
     *
     * 只在完全没有读音的地方补，绝不覆盖词典 / 探测 / 用户给的（重叠的一律跳过）。
     * 对不上的音译（换行、少一句、机器切错）在 alignRomaji 里就整行放弃，
     * 这里再加一道"这段字必须还没有读音"，双保险。
     */
    if (opts && opts.romaji) {
      var derivedRomaji = derivedFromRomaji(s, out, opts.romaji);
      for (var dr = 0; dr < derivedRomaji.length; dr++) {
        var dseg = derivedRomaji[dr];
        if (!dseg || !dseg.kana) continue;
        var dAt = dseg.start;
        var dEnd = dseg.end;
        if (!(dEnd > dAt) || dEnd > s.length) continue;
        var dSkip = false;
        for (var dq = 0; !dSkip && dq < out.length; dq++) {
          if (out[dq].start < dEnd && dAt < out[dq].end) dSkip = true;
        }
        for (var dq2 = 0; !dSkip && dq2 < suppressed.length; dq2++) {
          if (suppressed[dq2][0] < dEnd && dAt < suppressed[dq2][1]) dSkip = true;
        }
        if (dSkip) continue;
        out.push({ text: s.slice(dAt, dEnd), start: dAt, end: dEnd, kana: toKanaMode(dseg.kana, kana), kind: "romaji" });
      }
    }

    /*
     * 用户把读音留空的那些位置也交出去：annotate 会给它包一层 <span class="wk-blank">，
     * 这样这一处还能双击改回来（以前什么都不插，改出去就回不来）。
     */
    for (var bq = 0; bq < suppressed.length; bq++) {
      var b0 = suppressed[bq][0];
      var b1 = suppressed[bq][1];
      if (!(b1 > b0) || b1 > s.length) continue;
      var dupBlank = false;
      for (var dq2 = 0; dq2 < out.length; dq2++) {
        if (out[dq2].start < b1 && b0 < out[dq2].end) {
          dupBlank = true;
          break;
        }
      }
      if (dupBlank) continue;
      out.push({ text: s.slice(b0, b1), start: b0, end: b1, blank: true, kind: "blank" });
    }
    out.sort(function (a, b) {
      return a.start - b.start;
    });
    function coveredByFixed(a, b) {
      for (var q = 0; q < out.length; q++) {
        if (out[q].start < b && a < out[q].end) return true;
      }
      return false;
    }
    /*
     * 数字：kuromoji 对阿拉伯数字不给读音（`105` 的 reading 是 `*`），这里自己补。
     * 已经有读音的段（`1つ` ひとつ）不重复注：跟它重叠的数字段跳过。
     */
    if (typeof WKNumbers !== "undefined" && WKNumbers.reading) {
      var runs = WKNumbers.scan(s);
      for (var r = 0; r < runs.length; r++) {
        var run = runs[r];
        var covered = false;
        for (var q = 0; q < out.length; q++) {
          if (out[q].start < run.end && run.start < out[q].end) {
            covered = true;
            break;
          }
        }
        if (covered) continue;
        var numGone = false;
        for (var q3 = 0; q3 < suppressed.length; q3++) {
          if (suppressed[q3][0] < run.end && run.start < suppressed[q3][1]) {
            numGone = true;
            break;
          }
        }
        if (numGone) continue;
        var numKana = WKNumbers.reading(run.text);
        if (!numKana) continue;
        out.push({
          text: run.text,
          start: run.start,
          end: run.end,
          kana: kana === "katakana" ? numKana : numKana.replace(/[\u30A1-\u30F6]/g, function (c) {
            return String.fromCharCode(c.charCodeAt(0) - 0x60);
          }),
          kind: "num",
        });
      }
      out.sort(function (a, b) {
        return a.start - b.start;
      });
    }
    remember(key, out);
    return out.length ? out : null;
  }

  /**
   * 这一行里"该问模型"的汉字段：(a) 词典没给出读音，(b) 读音跟官方音译对不上。
   *
   * @param {string} text 一行原文
   * @param {string} [romaji] 同一行的官方音译（NCM 的罗马音层），没有就不比较
   * @param {{kana?:string}} [opts]
   * @returns {Array<{text:string,start:number,end:number,why:string}>}
   */
  function candidates(text, romaji, opts) {
    var s = String(text == null ? "" : text);
    if (!s) return [];
    var d = deps();
    if (!d.core || !d.tokenizer) return [];
    var kana = (opts && opts.kana) || "hiragana";
    // 音译兜底也算"有读音"（见上面的 derivedFromRomaji），否则这些字会被当成读不出、
    // 白白问一遍大模型
    var toks = tokens(s, { kana: kana, romaji: (opts && opts.romaji) || "", fixes: opts && opts.fixes, spans: opts && opts.spans }) || [];
    var out = [];
    /*
     * (a) 没读音：**逐字**看有没有被 tokens() 覆盖。
     *
     * 为什么按字不按整段：`掻鳴らせ` 里 鳴 有读音、掻 没有，整段比的话"有交集=覆盖"，
     * 掻 就被判成"已经注过了"，永远不会去问模型（真机现象：掻 一直空着）。
     * 连着的几个没读音的字合成一条（`謎謎` 问一次就够）。
     */
    var re = /[\u4E00-\u9FFF\u3005]/g;
    var m;
    var run = null;
    while ((m = re.exec(s))) {
      var a = m.index;
      var b = a + 1;
      var covered = false;
      for (var i = 0; i < toks.length; i++) {
        if (toks[i].start <= a && a < toks[i].end) {
          covered = true;
          break;
        }
      }
      if (covered) {
        if (run) {
          out.push(run);
          run = null;
        }
        continue;
      }
      if (run && run.end === a) {
        run.end = b;
        run.text = s.slice(run.start, b);
      } else {
        if (run) out.push(run);
        run = { text: m[0], start: a, end: b, why: "no-reading" };
      }
    }
    if (run) out.push(run);
    /*
     * (b) 跟音译对不上：用官方的罗马音推一遍读音，跟词典给的比。
     * 只比"两边都读得出来"的段 —— 一边空的交给 (a)。
     */
    if (romaji && d.core.romajiToKana && d.core.segmentsFromReading) {
      var rk = null;
      try {
        rk = d.core.romajiToKana(String(romaji));
      } catch (e) {
        rk = null;
      }
      if (rk) {
        var derived = null;
        try {
          derived = d.core.segmentsFromReading(s, rk, d.core.tokensToSegments(d.tokenizer.tokenize(s), { kana: kana }), { kana: kana });
        } catch (e2) {
          derived = null;
        }
        if (derived && derived.length) {
          for (var q = 0; q < derived.length; q++) {
            var seg = derived[q];
            if (!seg || !seg.rt) continue;
            var at = typeof seg.at === "number" ? seg.at : s.indexOf(seg.text);
            if (at < 0) continue;
            var mine = null;
            for (var t = 0; t < toks.length; t++) {
              if (toks[t].start === at) {
                mine = toks[t];
                break;
              }
            }
            if (!mine) continue;
            if (sameReading(mine.kana, seg.rt)) continue;
            out.push({ text: mine.text, start: mine.start, end: mine.end, why: "romaji-mismatch" });
          }
        }
      }
    }
    return out;
  }

  /**
   * 音译行（`ha ki da su i ki ga ...`）→ 读不出的那几个汉字的读音。
   *
   * 做法：把这一行切成"已知读音的片 / 假名 / 读不出的汉字段"三种格子，
   * 再把音译（已转成假名）从左往右对上去 —— 已知的必须一模一样，
   * 假名照字面，读不出的那几格正好吃掉中间剩下的那几拍。
   * 对上了：那一格就是它的读音（`霽` 在 `…の ha re` 里 → は）。
   * 对不上（音译是另一句 / 换行切错 / 歌手改词）：返回空数组，照旧留空问大模型。
   *
   * 为什么不用 vendor 的 segmentsFromReading：它是给"官方音译 + 词典断词"设计的，
   * 碰到 `がりの霽れ` 这种"假名夹着一个读不出的汉字"的整块片段会整段放弃
   * （真机现象：开了音译，读不出的字还是空的）。
   */
  var romajiFillCache = new Map();
  var ROMAJI_FILL_MAX = 400;
  function derivedFromRomaji(s, toks, romaji) {
    /*
     * 结果依赖的不只是原文和音译，还有**已经切出来的 token**（用户就地改的读音、
     * 词典片段都在里面）—— 只拿 s + romaji 当键的话，用户改一处读音后重扫，
     * 命中的还是改之前那份对齐结果（补出来的读音跟着旧 token 走）。
     * 把 token 指纹一起算进键里（每条最多几百字，比对齐一次便宜得多）。
     */
    var fp = "";
    for (var fpi = 0; fpi < (toks ? toks.length : 0); fpi++) {
      var fpt = toks[fpi];
      if (!fpt) continue;
      fp += fpt.start + "," + fpt.end + "," + (fpt.kana || "") + (fpt.hide ? "h" : "") + (fpt.blank ? "b" : "") + ";";
    }
    var key = s + "\u0001" + romaji + "\u0001" + fp;
    var hit = romajiFillCache.get(key);
    if (hit !== undefined) return hit;
    var out = [];
    var d = deps();
    try {
      var rk = d.core && d.core.romajiToKana ? d.core.romajiToKana(String(romaji)) : null;
      if (rk) out = alignRomaji(s, toHira(rk), toks);
    } catch (e) {
      out = [];
    }
    if (romajiFillCache.size >= ROMAJI_FILL_MAX) romajiFillCache.clear();
    romajiFillCache.set(key, out);
    return out;
  }

  /** 音译里 を 写作 o、は 写作 wa —— 这几个假名要算"对得上" */
  var KANA_SAME = { "を": "お", "は": "わ", "へ": "え", "づ": "ず", "ぢ": "じ" };
  function kanaCharSame(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    return KANA_SAME[a] === b || KANA_SAME[b] === a;
  }
  function kanaMatches(rk, ki, kana) {
    if (ki + kana.length > rk.length) return false;
    for (var i = 0; i < kana.length; i++) {
      if (!kanaCharSame(rk.charAt(ki + i), kana.charAt(i))) return false;
    }
    return true;
  }

  /** 把整行对齐一遍，返回 [{ start, end, kana }]（只含读不出的汉字段） */
  function alignRomaji(s, rk, toks) {
    if (!s || !rk) return [];
    /*
     * 起止相同的片段只留最长的那个（词典片段可能和用户改的重叠）。
     */
    var byStart = {};
    for (var i = 0; i < toks.length; i++) {
      var tk = toks[i];
      if (!tk || tk.hide || tk.blank || !tk.kana) continue;
      if (!(tk.end > tk.start) || tk.start < 0) continue;
      var old = byStart[tk.start];
      if (!old || tk.end > old.end) byStart[tk.start] = tk;
    }
    var units = [];
    var at = 0;
    while (at < s.length) {
      var hitTok = byStart[at];
      if (hitTok) {
        units.push({ kind: "k", kana: toHira(String(hitTok.kana)), start: at, end: hitTok.end });
        at = hitTok.end;
        continue;
      }
      var ch = s.charAt(at);
      if (/[\u3041-\u3096\u30A1-\u30FA\u30FC]/.test(ch)) {
        units.push({ kind: "k", kana: toHira(ch), start: at, end: at + 1 });
        at++;
        continue;
      }
      if (/[\u4E00-\u9FFF\u3005]/.test(ch)) {
        var b = at + 1;
        while (b < s.length && /[\u4E00-\u9FFF\u3005]/.test(s.charAt(b)) && !byStart[b]) b++;
        units.push({ kind: "u", start: at, end: b });
        at = b;
        continue;
      }
      /*
       * 会被唱出来的符号（× ÷ ∞ ★ ☆ ♪ ♡ ♥ 〆 ※ ∑ √）也当"读不出的格"：
       * `イナイイナイ×点` 的 × 唱的是 ば，音译里明明写着 ba，词典却没有它的读音。
       */
      if (/[\u00D7\u00F7\u221E\u2605\u2606\u266A\u2661\u2665\u3006\u203B\u2211\u221A]/.test(ch)) {
        units.push({ kind: "u", start: at, end: at + 1 });
        at++;
        continue;
      }
      // 标点 / 数字 / 拉丁：不占拍（音译里常常也没有它们）
      units.push({ kind: "s", start: at, end: at + 1 });
      at++;
    }
    var choice = {};
    var choiceKi = {};
    var dead = {};
    function go(ui, ki) {
      if (ui === units.length) return ki === rk.length;
      var memo = ui + "," + ki;
      if (dead[memo]) return false;
      var u = units[ui];
      var ok = false;
      if (u.kind === "k") {
        if (kanaMatches(rk, ki, u.kana)) ok = go(ui + 1, ki + u.kana.length);
      } else if (u.kind === "s") {
        ok = go(ui + 1, ki);
      } else {
        // 读不出的字：吃掉中间剩下的一截，长度由后面对不对得上来决定
        for (var len = 1; ki + len <= rk.length; len++) {
          choice[ui] = len;
          choiceKi[ui] = ki;
          if (go(ui + 1, ki + len)) {
            ok = true;
            break;
          }
        }
        if (!ok) {
          delete choice[ui];
          delete choiceKi[ui];
        }
      }
      if (!ok) dead[memo] = 1;
      return ok;
    }
    if (!go(0, 0)) return [];
    var out = [];
    for (var ui2 = 0; ui2 < units.length; ui2++) {
      var uu = units[ui2];
      if (uu.kind !== "u" || !choice[ui2]) continue;
      out.push({ text: "", start: uu.start, end: uu.end, kana: rk.substr(choiceKi[ui2], choice[ui2]) });
    }
    return out;
  }


  /** 两边读音比一下：长音、促音、浊音的写法差异不算"对不上" */
  function sameReading(a, b) {
    var norm = function (x) {
      return String(x == null ? "" : x)
        .replace(/[\u30A1-\u30F6]/g, function (c) {
          return String.fromCharCode(c.charCodeAt(0) - 0x60);
        })
        .replace(/ー/g, "")
        .replace(/っ/g, "")
        .replace(/[\u3099\u309A]/g, "");
    };
    var x = norm(a);
    var y = norm(b);
    if (!x || !y) return false;
    return x === y || x.indexOf(y) >= 0 || y.indexOf(x) >= 0;
  }

  /*
   * 单个汉字的读音：拿它去喂"字 + 送假名"的几种写法，看词典给出的一不一致。
   *
   * 只用来兜"词典对这个字在**这一行**里给不出读音"那种情况（表外字 / 生词）。
   * 例：掻 单独 IPADIC 没有读音，但 掻く / 掻き 都是 か → 取 か。
   * 探不出来（霽 / 燦 这种词典里根本没有的）返回 null，留给大模型。
   *
   * 结论按字缓存（探一次要分词十来次，别每轮都做）。
   */
  var probeCache = new Map();
  var PROBE_TAILS = ["く", "き", "る", "れ", "ぬ", "す", "つ", "う", "い", "む"];
  function probeKanjiReading(ch) {
    if (!ch) return null;
    if (probeCache.has(ch)) return probeCache.get(ch);
    var d = deps();
    var best = null;
    if (d.core && d.tokenizer) {
      var counts = {};
      for (var i = 0; i < PROBE_TAILS.length; i++) {
        var segs = null;
        try {
          segs = d.core.tokensToSegments(d.tokenizer.tokenize(ch + PROBE_TAILS[i]), { kana: "katakana" });
        } catch (e) {
          segs = null;
        }
        if (!segs) continue;
        for (var j = 0; j < segs.length; j++) {
          var sg = segs[j];
          if (!sg || !sg.rt) continue;
          if (!sg.text || sg.text.charAt(0) !== ch) continue;
          // 读音必须是纯假名、而且短（一个字最多三拍）
          if (!/^[\u30A1-\u30F6\u30FC]{1,3}$/.test(sg.rt)) continue;
          counts[sg.rt] = (counts[sg.rt] || 0) + 1;
        }
      }
      var bestN = 0;
      for (var k in counts) {
        if (Object.prototype.hasOwnProperty.call(counts, k) && counts[k] > bestN) {
          bestN = counts[k];
          best = k;
        }
      }
      // 至少两种写法一致才算数（只命中一种可能只是那个词的特例）
      if (bestN < 2) best = null;
    }
    probeCache.set(ch, best);
    return best;
  }

  /**
   * 单字在词典里"当词头"的读法（排障 / 候选用）。
   *
   * 常用漢字表只给"字"的读音（掻 连一条都没有），可歌词里它总是以词的形式出现：
   *   掻く → か、掻き → か(き)、切る → き(る)、奏でる → かな(でる)。
   * 做法和 probeKanjiReading 一样：拿"字 + 送假名"去喂 IPADIC，看词典怎么读；
   * 返回落在汉字上的那一截（kana）和整个词的读音（label），编辑器里显示成 か(き)。
   */
  var WORD_TAILS = [
    "く", "き", "け", "か", "こ", "っ", "て", "た", "と",
    /*
     * す より前に ぬ を試す：日本語で ぬ で終わる動詞は 死ぬ（と 往ぬ）だけなので、
     * ここが す より後ろだと 死 が **死す**（しす、文語）に取られてしまい、
     * 連用形の候補が しし になる（ユーザー報「死 给不出 しに」）。
     * 死ぬ が先に当たれば し(ぬ) / しに が出る。
     */
    "ぬ", "す", "し", "せ", "さ", "そ", "る", "れ", "ら", "り", "ろ", "う", "い", "え", "お",
    "む", "め", "も", "ぶ", "ば", "び", "ぐ", "げ", "ご", "ず", "ぜ", "ぞ", "だ", "で", "ど", "じ",
    "に", "の", "ね", "な", "ひ", "ふ", "へ", "ほ", "み", "ま", "や", "ゆ", "よ", "わ", "ん", "でる", "ける",
  ];
  /*
   * 五段动词的连用形：把词尾换成同一个 い段 的假名（く→き、る→り、う→い…）。
   * 用户要的就是这一档：掻く → かき、切る → きり、書く → かき。别的活用形
   * （く / け / こ / っ）一律不列，省得一屏都是用不上的读音。
   */
  var RENYOU = {
    う: "い", く: "き", ぐ: "ぎ", す: "し", つ: "ち", ぬ: "に", ぶ: "び", む: "み", る: "り",
  };
  var toHira = function (t) {
    return String(t == null ? "" : t).replace(/[\u30A1-\u30F6]/g, function (c) {
      return String.fromCharCode(c.charCodeAt(0) - 0x60);
    });
  };
  var wordCache = new Map();
  function wordReadingsOfChar(ch) {
    if (!ch || !/^[\u4E00-\u9FFF]$/.test(ch)) return [];
    if (wordCache.has(ch)) return wordCache.get(ch);
    var d = deps();
    var out = [];
    var verbs = [];
    var seen = {};
    var toKata = function (t) {
      return String(t == null ? "" : t).replace(/[\u3041-\u3096]/g, function (c) {
        return String.fromCharCode(c.charCodeAt(0) + 0x60);
      });
    };
    if (d.core && d.tokenizer) {
      for (var i = 0; i < WORD_TAILS.length; i++) {
        var tail = WORD_TAILS[i];
        var raw = null;
        try {
          raw = d.tokenizer.tokenize(ch + tail);
        } catch (e) {
          raw = null;
        }
        if (!raw || !raw.length) continue;
        var t0 = raw[0];
        if (!t0) continue;
        /*
         * 只认"整段就是一个词"的那些：`掻く` / `切る` / `奏でる` 会被 IPADIC 当成一个词，
         * `切く` 这种它只会切成 切 + く —— 后者的读音是 セツ，跟送假名没关系。
         */
        if (String(t0.surface_form || "") !== ch + tail) continue;
        /*
         * 只要**辞书形**：`掻く` 的 basic_form 就是它自己，`掻け` / `掻か` 的 basic_form
         * 是 `掻く` —— 那些是同一个词的其他活用形，不该一个个列出来（用户明确要求省略）。
         */
        var baseForm = String(t0.basic_form || t0.surface_form || "");
        if (baseForm !== String(t0.surface_form || "")) continue;
        var rd = String(t0.reading || t0.pronunciation || "");
        if (!rd) continue;
        if (rd.slice(-tail.length) !== toKata(tail)) continue;
        /*
         * 两种形式都要列，送假名都不省：
         *   辞书形  掻く → か(く)、切る → き(る)、奏でる → かな(でる)
         *   连用形  掻く → かき、  切る → きり、  奏でる → かなで
         * 一段动词的判据：送假名以 る 收尾、而且 る 前面是 い段 / え段 的假名
         * （奏でる 的 で、食べる 的 べ）—— 这种连用形是去掉 る，不是把 る 换 り。
         */
        var renyou = "";
        var prevHira = tail.length >= 2 ? toHira(tail.charAt(tail.length - 2)) : "";
        var isIchidan =
          tail.charAt(tail.length - 1) === "る" && /[いきしちにちひみりぎじびぴえけせてねへめれげぜでべぺ]/.test(prevHira);
        var lastHira = toHira(tail.charAt(tail.length - 1));
        if (isIchidan) {
          renyou = tail.slice(0, -1);
        } else if (RENYOU[lastHira]) {
          renyou = tail.slice(0, -1) + RENYOU[lastHira];
        }
        var stemKata = rd.slice(0, rd.length - tail.length);
        if (!/^[\u30A1-\u30F6\u30FC]{1,4}$/.test(stemKata)) continue;
        var stem = toHira(stemKata);
        var full = toHira(rd);
        /*
         * 一个辞书形只列两条，别的活用形一律不列（用户要求省略）：
         *   辞书形  掻く → か(く)   （读音 か 落在汉字上，送假名放括号）
         *   连用形  掻く → かき     （整个读音都留着）
         */
        var pairList = [{ kana: stem, label: full }];
        if (renyou) {
          var renyouKana = stem + renyou;
          pairList.push({ kana: renyouKana, label: renyouKana });
        }
        verbs.push({ stem: stem, pairs: pairList });
        if (verbs.length >= 8) break;
      }
    }
    /*
     * 同一个字能探出好几个动词（掻く / 掻ける、切る / 切れる、そうす / 奏でる），
     * 全列出来又是一屏噪音 —— 只留**一个**动词的两条。
     *
     * 挑法：这个字有训读时优先读法以训读开头的那个（奏 → かな 而不是 そう），
     * 没有训读（掻 在汉字表里一条都没有）就取第一个探到的。
     */
    var kun = [];
    try {
      var tbl = typeof WKKanjiReadings !== "undefined" ? WKKanjiReadings : null;
      if (tbl && tbl.kunOf) kun = tbl.kunOf(ch) || [];
    } catch (eKun) {
      kun = [];
    }
    var chosen = null;
    if (kun.length) {
      for (var vi = 0; vi < verbs.length && !chosen; vi++) {
        for (var ki = 0; ki < kun.length; ki++) {
          if (verbs[vi].stem.indexOf(toHira(kun[ki])) === 0) {
            chosen = verbs[vi];
            break;
          }
        }
      }
    }
    if (!chosen) chosen = verbs[0] || null;
    if (chosen) {
      for (var pi = 0; pi < chosen.pairs.length; pi++) out.push(chosen.pairs[pi]);
    }
    wordCache.set(ch, out);
    return out;
  }

  /** 词典读不出来、但歌词里会唱的符号 */
  var SYMBOL_READINGS = { "\u221E": "むげん", "\u3006": "しめ" };

  /*
   * 单个汉字的固定读法（底字正好是这一个字时才生效，见 tokens 里的 BARE_READINGS 循环）。
   *
   * notBeforeKanji: 后面紧跟汉字就不改 —— 那多半是音読み的复合词被切开
   * （良+質 / 等+分 / 故+人），按词典给的音読み才对。
   */
  var BARE_READINGS = {
    "良": { kana: "よ", notBeforeKanji: true },
    "皆": { kana: "みな" },
    "等": { kana: "など", notBeforeKanji: true, particleOnly: true },
    "達": { kana: "たち", notBeforeKanji: true, particleOnly: true },
    "故": { kana: "ゆえ", notBeforeKanji: true, particleOnly: true }
  };

  /** 单字后面可能是助词的那几个假名（particleOnly 用；送假名 しい / する 不在里面） */
  var PARTICLE_CHARS = "のにはがをともへやかねよなだでわぞぜさま";

  /*
   * 叠字符 々 的读音：前一个字的读音，按日语的连浊规律浊化第一个假名。
   * 已经带浊音 / 半浊音的读音不再浊化（次々 つぎつぎ 不是 づぎづぎ）。
   */
  var REPEAT_DAKU = {
    "か": "が", "き": "ぎ", "く": "ぐ", "け": "げ", "こ": "ご",
    "さ": "ざ", "し": "じ", "す": "ず", "せ": "ぜ", "そ": "ぞ",
    "た": "だ", "ち": "ぢ", "つ": "づ", "て": "で", "と": "ど",
    "は": "ば", "ひ": "び", "ふ": "ぶ", "へ": "べ", "ほ": "ぼ"
  };
  var REPEAT_VOICED = "がぎぐげござじずぜぞだぢづでどばびぶべぼぱぴぷぺぽ";
  function repeatReading(kana) {
    var t = toHira(String(kana == null ? "" : kana));
    if (!t) return "";
    for (var i = 0; i < t.length; i++) {
      if (REPEAT_VOICED.indexOf(t.charAt(i)) >= 0) return t;
    }
    var head = t.charAt(0);
    var daku = REPEAT_DAKU[head];
    return daku ? daku + t.slice(1) : t;
  }

  /** 片假名 → 平假名（音译对齐全按平假名比） */
  function toHira(t) {
    return String(t == null ? "" : t).replace(/[\u30A1-\u30F6]/g, function (c) {
      return String.fromCharCode(c.charCodeAt(0) - 0x60);
    });
  }

  /** 平假名 / 片假名互转（用户两种写法都可能填） */
  function toKanaMode(kana, mode) {    var t = String(kana == null ? "" : kana);
    if (mode === "katakana") {
      return t.replace(/[\u3041-\u3096]/g, function (c) {
        return String.fromCharCode(c.charCodeAt(0) + 0x60);
      });
    }
    return t.replace(/[\u30A1-\u30F6]/g, function (c) {
      return String.fromCharCode(c.charCodeAt(0) - 0x60);
    });
  }

  /** {词: 读音} -> 稳定的字符串（进缓存键） */
  function fixesKey(fixes) {
    if (!fixes) return "";
    var keys = [];
    for (var k in fixes) if (Object.prototype.hasOwnProperty.call(fixes, k)) keys.push(k);
    keys.sort();
    var out = "";
    for (var i = 0; i < keys.length; i++) out += keys[i] + "=" + fixes[keys[i]] + ";";
    return out;
  }

  /** [[起点, 底字, 读音], ...] -> 稳定的字符串（进缓存键） */
  function spansKey(spans) {
    if (!spans || !spans.length) return "";
    var parts = [];
    for (var i = 0; i < spans.length; i++) {
      var sp = spans[i];
      if (!sp) continue;
      parts.push(String(sp[0]) + ":" + String(sp[1]) + "=" + String(sp[2]));
    }
    parts.sort();
    return parts.join(";");
  }

  /**
   * 按位置存的修正：`[[起点, 底字, 读音], ...]`（就地编辑器写的）。
   *
   * 起点在整行里对不上（用户改了别的行 / 行文本变了）就整条丢掉 ——
   * 宁可回到词典读音，也不要把读音安到错的位置上。
   */
  function spansIn(s, spans, mode) {
    var out = [];
    if (!spans || !spans.length) return out;
    for (var i = 0; i < spans.length; i++) {
      var sp = spans[i];
      if (!sp) continue;
      var at = typeof sp[0] === "number" ? sp[0] : parseInt(sp[0], 10);
      var word = String(sp[1] == null ? "" : sp[1]);
      var kana = String(sp[2] == null ? "" : sp[2]).trim();
      if (!(at >= 0) || !word) continue;
      if (!kana) continue; // 空读音 = 留空，交给 suppress
      if (s.substr(at, word.length) !== word) continue; // 位置对不上：这条作废
      out.push({ text: word, start: at, end: at + word.length, kana: toKanaMode(kana, mode), kind: "user" });
    }
    out.sort(function (a, b) {
      return a.start - b.start;
    });
    return out;
  }

  /** 按位置存的"留空"条目占的区间（读音写成空串 = 这一段不注音） */
  function spansSuppressedIn(s, spans) {
    var out = [];
    if (!spans || !spans.length) return out;
    for (var i = 0; i < spans.length; i++) {
      var sp = spans[i];
      if (!sp) continue;
      var at = typeof sp[0] === "number" ? sp[0] : parseInt(sp[0], 10);
      var word = String(sp[1] == null ? "" : sp[1]);
      var kana = String(sp[2] == null ? "" : sp[2]).trim();
      if (!(at >= 0) || !word || kana) continue;
      if (s.substr(at, word.length) !== word) continue;
      out.push([at, at + word.length]);
    }
    return out;
  }

  /**
   * 把"这一行的读音修正"套到行文本上：长的词先匹配，重叠的跳过。
   * @param {string} s 行文本
   * @param {Object} fixes {词: 假名}
   * @param {string} mode hiragana | katakana
   */
  function fixesIn(s, fixes, mode) {
    var out = [];
    if (!fixes) return out;
    var list = [];
    for (var k in fixes) if (Object.prototype.hasOwnProperty.call(fixes, k)) list.push([k, fixes[k]]);
    list.sort(function (a, b) {
      return b[0].length - a[0].length;
    });
    var taken = [];
    for (var i = 0; i < list.length; i++) {
      var word = list[i][0];
      var kana = String(list[i][1] || "").trim();
      if (!word) continue;
      if (!kana) continue; // 空读音 = 留空，交给调用方按 suppress 处理
      var from = 0;
      while (from <= s.length - word.length) {
        var at = s.indexOf(word, from);
        if (at < 0) break;
        from = at + 1;
        var clash = false;
        for (var t = 0; t < taken.length; t++) {
          if (taken[t][0] < at + word.length && at < taken[t][1]) {
            clash = true;
            break;
          }
        }
        if (clash) continue;
        taken.push([at, at + word.length]);
        out.push({ text: word, start: at, end: at + word.length, kana: toKanaMode(kana, mode), kind: "override" });
      }
    }
    out.sort(function (a, b) {
      return a.start - b.start;
    });
    return out;
  }

  /** fixes 里"值为空"的词 = 这一行不要注音，返回它们占的区间 */
  function suppressedIn(s, fixes) {
    var out = [];
    if (!fixes) return out;
    for (var k in fixes) {
      if (!Object.prototype.hasOwnProperty.call(fixes, k)) continue;
      if (String(fixes[k] == null ? "" : fixes[k]).trim()) continue;
      if (!k) continue;
      var from = 0;
      while (from <= s.length - k.length) {
        var at = s.indexOf(k, from);
        if (at < 0) break;
        from = at + 1;
        out.push([at, at + k.length]);
      }
    }
    return out;
  }

  function clearCache() {
    cache.clear();
    allReadingsCache.clear();
  }

  /*
   * 词典里同一个表层形的**全部**读音。
   *
   * tokenizer 只给 Viterbi 选中的那一条，拿不到同一个写法在别的词性下的读法：
   *   良 リョウ / ヨ / イ、皆 ミナ / ミンナ / カイ、灯 アカリ / ヒ / トウ / トモシ …
   * 这里直接翻 IPADIC 的 trie（base.dat）和词条表（tid_pos.dat）：
   *   表层形 -> trie 值 -> 若干 token_info_id -> 每条 features 的「读音」。
   * 只收纯假名读音，并剔掉固有名詞 / 接頭詞 / 接尾 —— 那几种不是这个词单独唱出来的读法
   * （光 アキラ、達 イタル、日 ニチ 是名字 / 接尾的读法）。
   */
  var allReadingsCache = new Map();
  function allReadings(surface) {
    var s = String(surface == null ? "" : surface);
    if (!s) return [];
    if (allReadingsCache.has(s)) return allReadingsCache.get(s);
    var out = [];
    var suffix = [];
    var d = deps();
    var tok = d.tokenizer;
    try {
      var trie = tok && tok.viterbi_builder && tok.viterbi_builder.trie;
      var tid = tok && tok.token_info_dictionary;
      if (trie && tid) {
        var found = trie.commonPrefixSearch(s) || [];
        for (var i = 0; i < found.length; i++) {
          var f = found[i];
          if (!f || f.k !== s) continue;
          var ids = tid.target_map[f.v] || [];
          for (var j = 0; j < ids.length; j++) {
            var feat = null;
            try {
              feat = tid.getFeatures(ids[j]);
            } catch (eFeat) {
              feat = null;
            }
            if (!feat) continue;
            var parts = feat.split(",");
            var reading = parts[8];
            if (!reading || reading === "*") continue;
            var hira = toHira(reading);
            if (!/^[\u3041-\u3096\u30FC]+$/.test(hira)) continue;
            if (parts[1] === "接頭詞" || parts[2] === "固有名詞") continue;
            // 接尾读音（星 ぼし、山 さん、歌 か）对**单字**来说是另一种读法，留着当候选；
            // 多字词里的接尾读音（日 にち 在 今日 里）不是这个词的读法，剔掉。
            // 排的时候一般读法在前、接尾在后（灯 あかり / ひ 在前，とう 在后）。
            if (parts[2] === "接尾" && s.length > 1) continue;
            var bucket = parts[2] === "接尾" ? suffix : out;
            if (bucket.indexOf(hira) < 0) bucket.push(hira);
          }
        }
      }
    } catch (eAll) {
      out = [];
    }
    if (allReadingsCache.size > 4000) allReadingsCache.clear();
    allReadingsCache.set(s, out.concat(suffix));
    return out.concat(suffix);
  }

  /**
   * 就地编辑器用：这个词（底字 + 后面的送假名）在词典里的**所有**读法。
   *
   * 返回 `[{kana, label}]`：kana 是底字那一段的读音（注音存的就是它），
   * label 是按整个词显示的读音 —— `行く` 的候选是 {kana:'ゆ', label:'ゆく'}，
   * 点一下把 行 注成 ゆ，く 留在底字外面；`弄る` 是 いじく / いじ。
   */
  function variants(line, at, word) {
    var s = String(line == null ? "" : line);
    var w = String(word == null ? "" : word);
    if (!s || !w || !(at >= 0)) return [];
    var d = deps();
    if (!d.tokenizer || !d.core) return [];
    var surface = w;
    var tok = null;
    try {
      var toks = d.tokenizer.tokenize(s);
      var pos = 0;
      for (var i = 0; i < toks.length; i++) {
        var sf = String(toks[i].surface_form || "");
        if (pos === at && sf.indexOf(w) === 0) {
          surface = sf;
          tok = toks[i];
          break;
        }
        pos += sf.length;
        if (pos > at) break;
      }
    } catch (eTok) {
      surface = w;
    }
    /*
     * 动词 / 形容词按**原形**取读音：`食べた` 的候选要是 `た(べる)`，
     * 不是 `た(べた)` —— 原形才是这个词真正的读法，词形只是这一句的活用。
     * kuromoji 的 basic_form 就是原形；只有词形真变了、且剩下的送假名全是假名时才换。
     */
    if (tok && tok.basic_form) {
      var bf = String(tok.basic_form);
      var posName = String(tok.pos || "");
      if (bf && bf !== "*" && bf !== surface && /^(動詞|形容詞)/.test(posName)) {
        var bfTail = bf.slice(w.length);
        if (bfTail && /^[\u3041-\u3096\u30FC]+$/.test(bfTail)) surface = bf;
      }
    }
    var tail = surface.slice(w.length);
    // 词后面跟的是汉字（今日中 的 中）就不是送假名，退回按底字本身查
    if (tail && !/^[\u3041-\u3096\u30FC]+$/.test(tail)) {
      surface = w;
      tail = "";
    }
    var out = [];
    var list = allReadings(surface);
    for (var k = 0; k < list.length; k++) {
      var r = list[k];
      var base = r;
      if (tail) {
        // 读音必须真以送假名收尾，否则这条候选和这个词对不上（食べる べる -> た）
        if (r.slice(r.length - tail.length) !== tail) continue;
        base = r.slice(0, r.length - tail.length);
      }
      if (!base) continue;
      var dup = false;
      for (var q = 0; q < out.length; q++) {
        if (out[q].kana === base) {
          dup = true;
          break;
        }
      }
      if (!dup) out.push({ kana: base, label: r });
    }
    return out;
  }

  /**
   * 只靠一行罗马音反推读音（Uta-net 用）。
   *
   * 和"音译兜底"的区别：那条只补词典读不出的字，这条是**整行的读音都交给罗马音**
   * （Uta-net 没有振假名，罗马音是它唯一给的读音）。对不上整行就返回 null，
   * 调用方回退词典 —— 宁可不套，也不套错。
   *
   * @param {string} text 这一行的原文
   * @param {string} romaji 同一行的罗马音
   * @param {string} [kanaMode] "hiragana"（默认）| "katakana"
   * @returns {Array<{text:string,start:number,end:number,kana:string}>|null}
   */
  function romajiTokens(text, romaji, kanaMode) {
    var s = String(text == null ? "" : text);
    if (!s || !romaji) return null;
    var d = deps();
    if (!d.core || !d.core.romajiToKana) return null;
    var mode = kanaMode === "katakana" ? "katakana" : "hiragana";
    var rk = null;
    try {
      rk = d.core.romajiToKana(String(romaji));
    } catch (e) {
      return null;
    }
    if (!rk) return null;
    var derived = [];
    try {
      derived = alignRomaji(s, toHira(rk), []);
    } catch (e2) {
      return null;
    }
    if (!derived || !derived.length) return null;
    var out = [];
    for (var i = 0; i < derived.length; i++) {
      var t = derived[i];
      if (!t || !t.kana || !(t.end > t.start)) continue;
      out.push({
        text: s.slice(t.start, t.end),
        start: t.start,
        end: t.end,
        kana: toKanaMode(t.kana, mode),
      });
    }
    return out.length ? out : null;
  }

  return {
    configure: configure,
    load: load,
    retry: retry,
    autoLoad: autoLoad,
    ready: ready,
    status: status,
    tokens: tokens,
    romajiTokens: romajiTokens,
    clearCache: clearCache,
    candidates: candidates,
    variants: variants,
    wordReadingsOfChar: wordReadingsOfChar,
    /** 给测试用：直接塞一个分词器 */
    setTokenizer: function (tokenizer) {
      state.tokenizer = tokenizer;
      state.loadedAt = Date.now();
      cache.clear();
      allReadingsCache.clear();
    },
  };
});
