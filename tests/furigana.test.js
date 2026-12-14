/*
 * 振假名（日语汉字标读音）。
 *
 * 两条路线都测：
 *   1. 用假分词器测 core/furigana.js 的切片 / 平片假名 / 缓存 / 兜底（快，不开词典）；
 *   2. 真的把 vendor/kuromoji.js + vendor/dict 读起来跑一遍（慢 1~3 秒，验词典能用）。
 */
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { loadCore, loadScripts, CORE_FILES, VENDOR_FILES, VENDOR_KUROMOJI, ROOT } = require("./helpers.js");

/** 一个够用的假分词器：按给定的表切词，读音是片假名（kuromoji 的 reading 也是片假名） */
function fakeTokenizer(table) {
  return {
    tokenize(text) {
      const out = [];
      let i = 0;
      while (i < text.length) {
        let hit = null;
        for (const surface of Object.keys(table)) {
          if (text.startsWith(surface, i)) {
            hit = surface;
            break;
          }
        }
        if (hit) {
          out.push({ surface_form: hit, reading: table[hit], pronunciation: table[hit] });
          i += hit.length;
        } else {
          const ch = text.charAt(i);
          out.push({ surface_form: ch, reading: ch, pronunciation: ch });
          i += 1;
        }
      }
      return out;
    },
  };
}

function newWindow(html) {
  const ctx = loadCore(
    html || '<!doctype html><html><body><ul class="lyric"><li class="line"><p>そんな筈はないだろ</p></li></ul></body></html>',
    { reader: false, files: CORE_FILES }
  );
  // 文本层（vendor/furigana.js）是纯函数，30 KB，所有用例都注入
  loadScripts(ctx.dom, VENDOR_FILES);
  return ctx;
}

test("振假名：汉字片段拿到读音，假名 / 标点原样留着", () => {
  const ctx = newWindow();
  const W = ctx.window;
  W.WKFurigana.setTokenizer(
    fakeTokenizer({ そんな: "ソンナ", 筈: "ハズ", は: "ハ", ない: "ナイ", だろ: "ダロ" })
  );

  const tokens = W.WKFurigana.tokens("そんな筈はないだろ");
  assert.deepStrictEqual(
    Array.from(tokens, (t) => [t.text, t.kana]),
    [["筈", "はず"]],
    "只有汉字那一拍要注音（默认平假名）：" + JSON.stringify(tokens)
  );
  // 位置是整行里的下标：注音层要按它切底字
  assert.strictEqual(tokens[0].start, 3);
  assert.strictEqual(tokens[0].end, 4);

  // 片假名写法
  const kata = W.WKFurigana.tokens("そんな筈はないだろ", { kana: "katakana" });
  assert.strictEqual(kata[0].kana, "ハズ", "面板切成片假名时要跟着变");
});

test("振假名：送假名不注音（食べる -> 食 た），熟字训整词注", () => {
  const ctx = newWindow();
  const W = ctx.window;
  W.WKFurigana.setTokenizer(
    fakeTokenizer({ 食べる: "タベル", 今日: "キョウ", 東京: "トウキョウ", の: "ノ", 空: "ソラ" })
  );

  const t1 = W.WKFurigana.tokens("食べる");
  assert.deepStrictEqual(
    Array.from(t1, (t) => [t.text, t.kana]),
    [["食", "た"]],
    "送假名要留在底字外面：" + JSON.stringify(t1)
  );

  const t2 = W.WKFurigana.tokens("今日の東京の空");
  assert.deepStrictEqual(
    Array.from(t2, (t) => [t.text, t.kana]),
    [["今日", "きょう"], ["東京", "とうきょう"], ["空", "そら"]],
    "熟字训按词注：" + JSON.stringify(t2)
  );
});

test("振假名：没有汉字 / 没有分词器 / 读不出读音时不产出 token（宁可留白）", () => {
  const ctx = newWindow();
  const W = ctx.window;
  // 还没装分词器：返回 null，并自动尝试加载词典（测试里没有 betterncm.fs，失败也不该抛）
  assert.strictEqual(W.WKFurigana.tokens("そんな筈はないだろ"), null, "没有词典时返回 null");
  assert.strictEqual(W.WKFurigana.ready(), false);

  W.WKFurigana.setTokenizer(fakeTokenizer({ そんな: "ソンナ", は: "ハ", ない: "ナイ" }));
  assert.strictEqual(W.WKFurigana.tokens("そんなはない"), null, "这一行没有汉字");
  assert.deepStrictEqual(W.WKFurigana.tokens(""), null);

  // 词典读不出（reading 是 *）的字不注
  W.WKFurigana.setTokenizer({
    tokenize: (text) => [{ surface_form: text, reading: "*", pronunciation: "*" }],
  });
  assert.strictEqual(W.WKFurigana.tokens("謎"), null, "读不出读音就不注");
});

test("振假名：同一行第二次直接命中缓存", () => {
  const ctx = newWindow();
  const W = ctx.window;
  let calls = 0;
  const base = fakeTokenizer({ 東京: "トウキョウ" });
  W.WKFurigana.setTokenizer({
    tokenize(text) {
      calls++;
      return base.tokenize(text);
    },
  });
  const a = W.WKFurigana.tokens("東京");
  const b = W.WKFurigana.tokens("東京");
  assert.strictEqual(calls, 1, "同一行只分词一次");
  assert.deepStrictEqual(a, b);
  W.WKFurigana.clearCache();
  W.WKFurigana.tokens("東京");
  assert.strictEqual(calls, 2, "清缓存之后要重新分词");
});

test("按行修正：fixes 只对这一行生效（同一个词换个句子可以不一样）", () => {
  /*
   * 同一个词在不同句子里读音不同（解 と / かい / ほど、明日 あした / あす），
   * 所以修正不是全局词表，而是调用方按"这一行"算好再传进来。
   */
  const ctx = newWindow();
  const W = ctx.window;
  W.WKFurigana.setTokenizer(fakeTokenizer({ 明日: "アス", 解: "カイ", 好き: "スキ" }));

  // 这一行里 明日 读 あした
  assert.deepStrictEqual(
    Array.from(W.WKFurigana.tokens("明日も", { fixes: { 明日: "あした" } }), (t) => [t.text, t.kana]),
    [["明日", "あした"]],
    "这一行按修正读"
  );
  // 换一行、不带修正：回到词典读音
  assert.deepStrictEqual(
    Array.from(W.WKFurigana.tokens("明日は雨"), (t) => [t.text, t.kana]),
    [["明日", "あした"]],
    "没带修正就用词典（词典本身把 明日 读 あした）"
  );
  // 同一行里 解 可以读 と
  assert.deepStrictEqual(
    Array.from(W.WKFurigana.tokens("解けない", { fixes: { 解: "と" } }), (t) => [t.text, t.kana]),
    [["解", "と"]],
    "按修正读"
  );

  // 片假名写法：用户填平假名也会跟着切成片假名
  assert.deepStrictEqual(
    Array.from(W.WKFurigana.tokens("明日も", { fixes: { 明日: "あした" }, kana: "katakana" }), (t) => [t.text, t.kana]),
    [["明日", "アシタ"]],
    "写法要跟着模式转"
  );
});

test("按行修正：读音写成空串 = 留空（这一行不给这个词注音）", () => {
  /*
   * 当て字（帷帳 とばり 这种）在某些句子里干脆不该注音 ——
   * 面板 / 就地编辑器把读音写成空串就表示"留空"。
   */
  const ctx = newWindow();
  const W = ctx.window;
  W.WKFurigana.setTokenizer(fakeTokenizer({ 帷: "トバリ", 帳: "チョウ" }));
  const kept = Array.from(W.WKFurigana.tokens("帷帳の奥", { fixes: { 帷: "" } }) || [], (t) => [t.text, t.kana, t.blank]);
  // 留空的那一段不产生注音，但会给一个 blank 标记（annotate 用它包一层壳，好让页面上还能改回来）
  assert.deepStrictEqual(kept[0][0], "帷", "留空的是 帷：" + JSON.stringify(kept));
  assert.strictEqual(kept[0][2], true, "留空的段要标成 blank：" + JSON.stringify(kept));
  assert.ok(!kept[0][1], "留空就没有读音：" + JSON.stringify(kept));
  assert.deepStrictEqual(
    kept.filter((x) => !x[2]).map((x) => [x[0], x[1]]),
    [["帳", "ちょう"]],
    "留空的词不注，其余照旧：" + JSON.stringify(kept)
  );
});

test("按行修正：长词优先，重叠的短词不重复注", () => {
  const ctx = newWindow();
  const W = ctx.window;
  W.WKFurigana.setTokenizer(fakeTokenizer({ 大: "ダイ", 好き: "スキ", 大好き: "ダイスキ" }));
  assert.deepStrictEqual(
    Array.from(W.WKFurigana.tokens("大好き", { fixes: { 大: "おお", 大好き: "だいすき" } }), (t) => [t.text, t.kana]),
    [["大好き", "だいすき"]],
    "长词压过短词，且只注一次"
  );
});

test("振假名：数字 + 假名只注数字那一段（1つ ひとつ，つ 不注）", async () => {
  /*
   * 真机现象：`たった1つの音をか` 里 `つ` 上面也顶着一层假名（ひとつ 盖住了 1つ）。
   * 假名本来就会读，再盖一层注音纯属噪音 —— 底字只留数字。
   * 数字后面跟的是汉字时（10日 とおか）不能截，汉字本身要注。
   */
  const ctx = newWindow();
  const W = ctx.window;
  loadScripts(ctx.dom, [VENDOR_KUROMOJI].concat(VENDOR_FILES));
  W.betterncm = {
    fs: {
      readFile(p) {
        const buf = fs.readFileSync(p);
        const u8 = new W.Uint8Array(buf.length);
        u8.set(buf);
        return u8.buffer;
      },
    },
  };
  W.WKFurigana.configure({ dicPath: path.join(ROOT, "vendor", "dict") });
  await new Promise((resolve, reject) => {
    const t0 = Date.now();
    W.WKFurigana.load(() => resolve(true));
    const timer = setInterval(() => {
      if (W.WKFurigana.ready()) {
        clearInterval(timer);
        resolve(true);
      } else if (Date.now() - t0 > 30000) {
        clearInterval(timer);
        reject(new Error("词典加载超时"));
      }
    }, 50);
  });

  const one = W.WKFurigana.tokens("1つ");
  // 底字只留数字，读音也把尾巴那一截（つ）截掉：1 = ひと（和 一 = ひと 同一个规矩）
  assert.deepStrictEqual(Array.from(one, (t) => [t.text, t.kana, t.start, t.end]), [["1", "ひと", 0, 1]], "つ 不许被注：" + JSON.stringify(one));

  // 全角数字也要认（以前整行直接返回 null）
  const zen = W.WKFurigana.tokens("３つの");
  assert.deepStrictEqual(Array.from(zen, (t) => [t.text, t.kana]), [["３", "みっ"]], "全角数字也要截尾巴：" + JSON.stringify(zen));

  // 数字 + 汉字：底字不截
  const ni = W.WKFurigana.tokens("2人で");
  assert.deepStrictEqual(Array.from(ni, (t) => [t.text, t.kana]), [["2人", "ふたり"]], "汉字要留下来：" + JSON.stringify(ni));

  const hi = W.WKFurigana.tokens("10日");
  assert.deepStrictEqual(Array.from(hi, (t) => [t.text, t.kana]), [["10日", "とおか"]], "熟字训整词：" + JSON.stringify(hi));
});

test("振假名：绝对路径读不进去时，自动退到相对路径把词典读起来", async () => {
  /*
   * 真机现象：整页一个注音都没有，而控制台之外什么都看不到。
   * 原因可以是 betterncm.fs 不接受 pluginPath 拼出来的绝对路径 —— 这时必须自己
   * 再试 "vendor/dict"，并把成功的那条路径写进 status().path（面板上要显示）。
   */
  const ctx = newWindow();
  const W = ctx.window;
  loadScripts(ctx.dom, [VENDOR_KUROMOJI].concat(VENDOR_FILES));
  W.plugin = { pluginPath: "C:/nope/lyric-ruby" };
  W.betterncm = {
    fs: {
      readFile(p) {
        assert.ok(p.indexOf("C:/nope") < 0, "绝对路径这次读不到：" + p);
        const buf = fs.readFileSync(p);
        const u8 = new W.Uint8Array(buf.length);
        u8.set(buf);
        return u8.buffer;
      },
    },
  };
  await new Promise((resolve, reject) => {
    const t0 = Date.now();
    W.WKFurigana.load(() => resolve(true));
    const timer = setInterval(() => {
      if (W.WKFurigana.ready()) {
        clearInterval(timer);
        resolve(true);
      } else if (Date.now() - t0 > 30000) {
        clearInterval(timer);
        reject(new Error("没有退到相对路径："));
      }
    }, 50);
  });
  const st = W.WKFurigana.status();
  assert.ok(/vendor\/dict/.test(st.path), "记录真正读成功的路径：" + JSON.stringify(st));
  const tokens = W.WKFurigana.tokens("東京の空");
  assert.deepStrictEqual(
    Array.from(tokens, (t) => [t.text, t.kana]),
    [["東京", "とうきょう"], ["空", "そら"]]
  );
});

test("振假名：全部路径都读不到时，status().error 里要带上试过的路径", async () => {
  const ctx = newWindow();
  const W = ctx.window;
  loadScripts(ctx.dom, [VENDOR_KUROMOJI].concat(VENDOR_FILES));
  W.plugin = { pluginPath: "C:/nope/lyric-ruby" };
  W.betterncm = {
    fs: {
      readFile() {
        return Promise.reject(new Error("没有这个文件"));
      },
    },
  };
  await new Promise((resolve) => {
    W.WKFurigana.load(function () {});
    const timer = setInterval(() => {
      const st = W.WKFurigana.status();
      if (!st.loading && st.error) {
        clearInterval(timer);
        assert.ok(st.tried.length >= 2, "要把试过的路径都记下来：" + JSON.stringify(st));
        resolve(true);
      }
    }, 50);
  });
  assert.ok(W.WKFurigana.status().error);
});

test("振假名：真的读出 IPADIC 的读音（kuromoji + vendor/dict）", async () => {
  const ctx = newWindow();
  const W = ctx.window;
  // 注入第三方底座（按注入顺序：kuromoji -> furigana）
  loadScripts(ctx.dom, [VENDOR_KUROMOJI].concat(VENDOR_FILES));
  assert.ok(W.kuromoji, "kuromoji 要挂到窗口上");
  assert.ok(W.FuriganaCore, "furigana.js 要挂到窗口上");

  // 测试里没有 betterncm.fs：直接给一个读本机文件的实现（返回 ArrayBuffer）
  W.betterncm = {
    fs: {
      readFile(p) {
        const buf = fs.readFileSync(p);
        // 用窗口 realm 的 ArrayBuffer：跨 realm 的 instanceof 判不过，这里就按真实形态造
        const u8 = new W.Uint8Array(buf.length);
        u8.set(buf);
        return u8.buffer;
      },
    },
  };
  W.WKFurigana.configure({ dicPath: path.join(ROOT, "vendor", "dict") });

  const ready = await new Promise((resolve, reject) => {
    const t0 = Date.now();
    W.WKFurigana.load(() => resolve(true));
    const timer = setInterval(() => {
      if (W.WKFurigana.ready()) {
        clearInterval(timer);
        resolve(true);
      } else if (Date.now() - t0 > 30000) {
        clearInterval(timer);
        reject(new Error("词典加载超时：" + JSON.stringify(W.WKFurigana.status())));
      }
    }, 50);
  });
  assert.ok(ready);

  const tokens = W.WKFurigana.tokens("そんな筈はないだろ");
  assert.deepStrictEqual(
    Array.from(tokens, (t) => [t.text, t.kana]),
    [["筈", "はず"]],
    "真词典也要读对：" + JSON.stringify(tokens)
  );

  const t2 = W.WKFurigana.tokens("東京の空");
  assert.deepStrictEqual(
    Array.from(t2, (t) => [t.text, t.kana]),
    [["東京", "とうきょう"], ["空", "そら"]],
    "東京 とうきょう / 空 そら：" + JSON.stringify(t2)
  );
});

test("振假名：叠字符 々 整词注（日々 ひび）、数字+汉字整词读（一歩 / 万回 / 千切れる）", async () => {
  const ctx = newWindow();
  const W = ctx.window;
  loadScripts(ctx.dom, [VENDOR_KUROMOJI].concat(VENDOR_FILES));
  W.betterncm = {
    fs: {
      readFile(p) {
        const buf = fs.readFileSync(p);
        const u8 = new W.Uint8Array(buf.length);
        u8.set(buf);
        return u8.buffer;
      },
    },
  };
  W.WKFurigana.configure({ dicPath: path.join(ROOT, "vendor", "dict") });
  await new Promise((resolve, reject) => {
    const t0 = Date.now();
    W.WKFurigana.load(() => resolve(true));
    const timer = setInterval(() => {
      if (W.WKFurigana.ready()) {
        clearInterval(timer);
        resolve(true);
      } else if (Date.now() - t0 > 30000) {
        clearInterval(timer);
        reject(new Error("词典加载超时"));
      }
    }, 50);
  });

  const pairs = (s) => Array.from(W.WKFurigana.tokens(s) || [], (t) => [t.text, t.kana]);
  assert.deepStrictEqual(pairs("日々"), [["日々", "ひび"]], "叠字符跟着整词注");
  assert.deepStrictEqual(pairs("あとがきで日々"), [["日々", "ひび"]], "一行里也一样");
  assert.deepStrictEqual(pairs("一歩"), [["一歩", "いっぽ"]], "一歩 いっぽ（不是 いちほ）");
  assert.deepStrictEqual(pairs("万回"), [["万回", "まんかい"]], "万回 まんかい（不是 いちまんかい）");
  assert.deepStrictEqual(pairs("一万回"), [["一万回", "いちまんかい"]], "一万回 不变");
  assert.deepStrictEqual(pairs("千切れる"), [["千切", "ちぎ"]], "千切れる ちぎれる");
  /*
   * 星々 在 IPADIC 里不是一个词（切成 星 + 々，々 的读音就是它自己），
   * 以前 々 上面什么都没有（真机现象：`あの星々は` 只注了 星）。
   * 现在 々 跟着前一个字读，并按连浊浊化：ほし → ぼし。
   */
  assert.deepStrictEqual(pairs("あの星々は"), [["星", "ほし"], ["々", "ぼし"]], "叠字符跟着前一个字读：" + JSON.stringify(pairs("あの星々は")));
});

test("单字 + 固定语法：良 よ / 皆 みな（皆一緒 かいいっしょ）/ 等 など / 達 たち / 故 ゆえ", async () => {
  /*
   * IPADIC 单独看一个字时会按音読み / 罕见训読み给：
   *   良 → リョウ（形容词词干应该 よ）
   *   皆 + 一緒 → カイ + イッショ（歌词里是 みないっしょ）
   *   等 → ヒトシ（などの 等）、達 → イタル（たち）、故 → コ（ゆえ）
   * 这些读音由后面的语法定，改单字那条，整词（良質 / 皆無 / 等分 / 故郷）不动。
   */
  const ctx = newWindow();
  const W = ctx.window;
  loadScripts(ctx.dom, [VENDOR_KUROMOJI].concat(VENDOR_FILES));
  W.betterncm = {
    fs: {
      readFile(p) {
        const buf = fs.readFileSync(p);
        const u8 = new W.Uint8Array(buf.length);
        u8.set(buf);
        return u8.buffer;
      },
    },
  };
  W.WKFurigana.configure({ dicPath: path.join(ROOT, "vendor", "dict") });
  await new Promise((resolve, reject) => {
    const t0 = Date.now();
    W.WKFurigana.load(() => resolve(true));
    const timer = setInterval(() => {
      if (W.WKFurigana.ready()) {
        clearInterval(timer);
        resolve(true);
      } else if (Date.now() - t0 > 30000) {
        clearInterval(timer);
        reject(new Error("词典加载超时"));
      }
    }, 50);
  });

  const pairs = (s) => Array.from(W.WKFurigana.tokens(s) || [], (t) => [t.text, t.kana]);
  assert.deepStrictEqual(pairs("良"), [["良", "よ"]], "单独一个 良：" + JSON.stringify(pairs("良")));
  assert.deepStrictEqual(pairs("良、"), [["良", "よ"]], "后面是标点也一样");
  assert.deepStrictEqual(pairs("良かった"), [["良", "よ"]], "形容词活用照旧");
  assert.deepStrictEqual(pairs("良質"), [["良質", "りょうしつ"]], "整词 りょう 不动");
  assert.deepStrictEqual(pairs("良心"), [["良心", "りょうしん"]], "整词 りょう 不动");

  assert.deepStrictEqual(pairs("皆一緒"), [["皆", "みな"], ["一緒", "いっしょ"]], "皆一緒 みないっしょ：" + JSON.stringify(pairs("皆一緒")));
  assert.deepStrictEqual(pairs("皆一緒に"), [["皆", "みな"], ["一緒", "いっしょ"]], "皆一緒に 也一样");
  assert.deepStrictEqual(pairs("皆無"), [["皆無", "かいむ"]], "整词 かい 不动");
  assert.deepStrictEqual(pairs("皆勤"), [["皆勤", "かいきん"]], "整词 かい 不动");
  assert.deepStrictEqual(pairs("皆さん"), [["皆", "みな"]], "皆さん みな");

  assert.deepStrictEqual(pairs("等"), [["等", "など"]], "单独一个 等：" + JSON.stringify(pairs("等")));
  assert.deepStrictEqual(pairs("等、"), [["等", "など"]], "后面是标点也一样");
  assert.deepStrictEqual(pairs("等しい"), [["等", "ひと"]], "等しい 是 ひとしい，不是 など：" + JSON.stringify(pairs("等しい")));
  assert.deepStrictEqual(pairs("等分"), [["等分", "とうぶん"]], "整词 とう 不动");
  assert.deepStrictEqual(pairs("達"), [["達", "たち"]], "单独一个 達：" + JSON.stringify(pairs("達")));
  assert.deepStrictEqual(pairs("達する"), [["達", "たっ"]], "達する 是 たっする，不是 たち：" + JSON.stringify(pairs("達する")));
  assert.deepStrictEqual(pairs("故"), [["故", "ゆえ"]], "单独一个 故：" + JSON.stringify(pairs("故")));
  assert.deepStrictEqual(pairs("故郷"), [["故郷", "こきょう"]], "整词 こ 不动");

  /*
   * 用户就地改的读音压过单字固定读法。
   *
   * 回归：spans（kind: "user"）先进了 out，可 BARE_READINGS 那一轮不看来源，
   * 把它们又改回去了 —— 用户把 達 改成 だち，屏幕上过一轮又变回 たち，就是
   * 「改了没反应」。这条规则和上面"整词不动"是两回事，不能一起吞掉。
   */
  const userPairs = (s, spans) => Array.from(W.WKFurigana.tokens(s, { spans }) || [], (t) => [t.text, t.kana]);
  assert.deepStrictEqual(userPairs("達、", [[0, "達", "だち"]]), [["達", "だち"]], "用户改的 だち 不许被 たち 盖回去");
  assert.deepStrictEqual(userPairs("皆", [[0, "皆", "みんな"]]), [["皆", "みんな"]], "用户改的 みんな 不许被 みな 盖回去");
  assert.deepStrictEqual(userPairs("良", [[0, "良", "よい"]]), [["良", "よい"]], "用户改的 よい 不许被 よ 盖回去");

  /*
   * 候选：同一个写法在 IPADIC 里的**所有**读法（不是 tokenizer 选中的那一条）。
   * 灯 七个、弄る 两个；行く 的候选只取词干（い / ゆ），按钮上显示整个词的读音。
   */
  const vars = (line, at, word) => Array.from(W.WKFurigana.variants(line, at, word) || [], (v) => [v.kana, v.label]);
  assert.deepStrictEqual(
    vars("灯", 0, "灯"),
    [["あかり", "あかり"], ["ひ", "ひ"], ["とう", "とう"], ["とぼし", "とぼし"], ["あかし", "あかし"], ["ともし", "ともし"], ["とも", "とも"]],
    "灯 的全部读音：" + JSON.stringify(vars("灯", 0, "灯"))
  );
  assert.deepStrictEqual(vars("弄る", 0, "弄"), [["いじく", "いじくる"], ["いじ", "いじる"]], "弄る いじくる / いじる");
  assert.deepStrictEqual(vars("空", 0, "空"), [["そら", "そら"], ["から", "から"], ["くう", "くう"]], "空 そら / から / くう");
  assert.deepStrictEqual(vars("泡沫", 0, "泡沫"), [["ほうまつ", "ほうまつ"], ["うたかた", "うたかた"]], "泡沫");
  assert.deepStrictEqual(vars("行く", 0, "行"), [["い", "いく"], ["ゆ", "ゆく"]], "行く 取词干");
  assert.deepStrictEqual(vars("入る", 0, "入"), [["はい", "はいる"], ["い", "いる"]], "入る はい / い");
  /*
   * 动词按**原形**给候选：`食べた` 的按钮是 た(べる)，不是 た(べた) ——
   * 原形才是这个词的读法，词形只是这一句的活用。
   */
  assert.deepStrictEqual(vars("食べた", 0, "食"), [["た", "たべる"]], "食べた → たべる：" + JSON.stringify(vars("食べた", 0, "食")));
  assert.deepStrictEqual(vars("奏でた", 0, "奏"), [["かな", "かなでる"]], "奏でた → かなでる：" + JSON.stringify(vars("奏でた", 0, "奏")));
});

test("词典读不出的汉字：用「字 + 送假名」探读音（掻 か）", async () => {
  /*
   * 掻 单独的 IPADIC 词条没有读音，整段留白（真机现象：「掻鳴らせ」的 掻 一直空着）。
   * 现在拿这个字去喂 掻く / 掻き / 掻る…，几种写法读音一致就按它注。
   */
  const ctx = newWindow();
  const W = ctx.window;
  loadScripts(ctx.dom, [VENDOR_KUROMOJI].concat(VENDOR_FILES));
  W.betterncm = {
    fs: {
      readFile(p) {
        const buf = fs.readFileSync(p);
        const u8 = new W.Uint8Array(buf.length);
        u8.set(buf);
        return u8.buffer;
      },
    },
  };
  W.WKFurigana.configure({ dicPath: path.join(ROOT, "vendor", "dict") });
  await new Promise((resolve, reject) => {
    const t0 = Date.now();
    W.WKFurigana.load(() => resolve(true));
    const timer = setInterval(() => {
      if (W.WKFurigana.ready()) {
        clearInterval(timer);
        resolve(true);
      } else if (Date.now() - t0 > 30000) {
        clearInterval(timer);
        reject(new Error("词典加载超时"));
      }
    }, 50);
  });
  const pairs = (s) => Array.from(W.WKFurigana.tokens(s) || [], (t) => [t.text, t.kana]);
  assert.deepStrictEqual(pairs("掻鳴らせ"), [["掻", "か"], ["鳴", "な"]], "掻 要探出 か：" + JSON.stringify(pairs("掻鳴らせ")));
  assert.deepStrictEqual(pairs("轍のあと"), [["轍", "わだち"]], "轍 わだち");
});

test("按行修正：数字 + 假名只注数字（fixes / spans 两种都成立）", () => {
  /*
   * 大模型切词 / 就地编辑器给的「1つ ひとつ」也要按同一条规矩截底字，
   * 否则同一个 1つ 会出现两种注法（ひとつ 又盖到 つ 上面去）。
   */
  const ctx = newWindow();
  const W = ctx.window;
  W.WKFurigana.setTokenizer(fakeTokenizer({ 1: null, つ: "ツ", 音: "オト" }));
  const pairs = (opts) => Array.from(W.WKFurigana.tokens("たった1つの音をか", opts) || [], (t) => [t.text, t.kana]);
  assert.deepStrictEqual(pairs({ fixes: { "1つ": "ひとつ" } }), [["1", "ひとつ"], ["音", "おと"]], "fixes 也要截");
  assert.deepStrictEqual(pairs({ spans: [[3, "1つ", "ひとつ"]] }), [["1", "ひとつ"], ["音", "おと"]], "spans 也要截");
});

test("作词者的括号读音：中间夹空格也要采（舞台 (セカイ)）", () => {
  /*
   * `舞台(セカイ)` 紧贴着写的形式 vendor 本来就认；但歌词里常见 `舞台 (セカイ)`
   * （中间一个空格 / 换行），那条正则要求紧贴，于是 舞台 还是按词典读 ぶたい，
   * 括号里的官方读音被丢掉，屏幕上还多出一截 "(セカイ)"（真机现象）。
   */
  const ctx = newWindow();
  const W = ctx.window;
  W.WKFurigana.setTokenizer(fakeTokenizer({ 舞台: "ブタイ", 響: "ヒビ", に: "ニ", く: "ク" }));

  const tight = Array.from(W.WKFurigana.tokens("舞台(セカイ)") || [], (t) => [t.text, t.kana || (t.hide ? "HIDE" : "")]);
  assert.deepStrictEqual(tight, [["舞台", "セカイ"], ["(セカイ)", "HIDE"]], "紧贴写法：" + JSON.stringify(tight));

  const spaced = Array.from(W.WKFurigana.tokens("舞台 (セカイ) に響く") || [], (t) => [t.text, t.kana || (t.hide ? "HIDE" : "")]);
  assert.deepStrictEqual(
    spaced,
    [["舞台", "セカイ"], [" (セカイ)", "HIDE"], ["響", "ひび"]],
    "中间有空格也要采括号里的读音：" + JSON.stringify(spaced)
  );

  /*
   * 优先级：用户就地改的（spans）> 作词者的括号读音 > 大模型 / 面板规则（fixes）> 词典。
   * 真机事故：幕 (エンドロール) 里模型按罗马音答了 まく，把括号里的 エンドロール 顶掉了。
   */
  const byFix = Array.from(W.WKFurigana.tokens("舞台 (セカイ)", { fixes: { 舞台: "ぶたい" } }) || [], (t) => [
    t.text,
    t.kana || (t.hide ? "HIDE" : ""),
  ]);
  assert.deepStrictEqual(byFix, [["舞台", "セカイ"], [" (セカイ)", "HIDE"]], "括号读音要压过模型 / 规则：" + JSON.stringify(byFix));

  const bySpan = Array.from(W.WKFurigana.tokens("舞台 (セカイ)", { spans: [[0, "舞台", "ぶたい"]] }) || [], (t) => [
    t.text,
    t.kana || (t.hide ? "HIDE" : ""),
  ]);
  /*
   * 用户自己改的读音最优先 —— 但**括号照样要藏**：读音让给用户，不等于把括号
   * 又摆回歌词里（真机「心の（こころん）」改了读音之后括号冒出来）。
   */
  assert.deepStrictEqual(
    bySpan,
    [["舞台", "ぶたい"], [" (セカイ)", "HIDE"]],
    "用户改过读音时括号也要藏：" + JSON.stringify(bySpan)
  );
});

test("符号读音 / 括号读音带上左边的符号（∞回 なんかい、∞ むげん）", () => {
  /*
   * ∞ 这种符号 kuromoji 一个读音都不给。括号读音 `∞回(なんかい)` 要把它一起圈进去，
   * 单独出现的 ∞ 也要有读音（むげん）。
   */
  const ctx = newWindow();
  const W = ctx.window;
  W.WKFurigana.setTokenizer(fakeTokenizer({ 回: "カイ", 不死: "フシ", 議: "ギ", 鳥: "トリ", 壊: "コワ" }));
  const pairs = (s) => Array.from(W.WKFurigana.tokens(s) || [], (t) => [t.text, t.kana || (t.hide ? "HIDE" : "")]);
  assert.deepStrictEqual(
    pairs("∞回(なんかい)オチても"),
    [["∞回", "なんかい"], ["(なんかい)", "HIDE"]],
    "∞ 要跟 回 一起注：" + JSON.stringify(pairs("∞回(なんかい)オチても"))
  );
  assert.deepStrictEqual(pairs("∞回"), [["∞", "むげん"], ["回", "かい"]], "单独的 ∞ 也要有读音：" + JSON.stringify(pairs("∞回")));
});

test("括号读音：底字是符号 / 叠字符时也要合并（〆（シメ））", () => {
  /*
   * `〆（シメ）にまった` 的 〆 不是汉字（vendor 的 KANJI 表里没有它），
   * 以前的括号正则只认汉字，括号那截一直露在屏幕上（真机现象：括号没合并）。
   * 现在 〆 也算底字：读音取括号里的，括号那段藏起来。
   */
  const ctx = newWindow();
  const W = ctx.window;
  W.WKFurigana.setTokenizer(fakeTokenizer({ に: "ニ", まっ: "マッ", た: "タ" }));
  const pairs = (s) => Array.from(W.WKFurigana.tokens(s) || [], (t) => [t.text, t.kana || (t.hide ? "HIDE" : "")]);
  assert.deepStrictEqual(pairs("〆（シメ）にまった"), [["〆", "シメ"], ["（シメ）", "HIDE"]], "全角括号：" + JSON.stringify(pairs("〆（シメ）にまった")));
  assert.deepStrictEqual(pairs("〆(シメ)にまった"), [["〆", "シメ"], ["(シメ)", "HIDE"]], "半角括号：" + JSON.stringify(pairs("〆(シメ)にまった")));
});

test("括号读音的底字按网站的范围取（假名 / 西文 / 符号都算），读音照原样显示", () => {
  /*
   * 底字的范围照 UtaTen 标的来：括号前面那一整段（汉字 + 送假名 / 西文 / 符号）都是底字。
   * 以前只认 `[汉字]+`：`怒れる人(ラングラー)` 只注到 人、`HEART(ココロ)` 一个 token 都不出
   * （整行没有汉字就被早退丢掉），括号里的官方读音全白写。
   *
   * 读音**照原样**显示：括号里写的是片假名就出片假名，不跟着面板的平假名设置走 ——
   * 那是作词者标的读法（用户明确要求）。
   */
  const ctx = newWindow();
  const W = ctx.window;
  W.WKFurigana.setTokenizer(fakeTokenizer({ 怒: "イカ", 人: "ヒト", 一度: "イチド", 嘲笑: "チョウショウ", 回: "カイ" }));
  const pairs = (s, opts) => Array.from(W.WKFurigana.tokens(s, opts) || [], (t) => [t.text, t.kana || (t.hide ? "HIDE" : "")]);

  assert.deepStrictEqual(
    pairs("怒れる人(ラングラー)"),
    [["怒れる人", "ラングラー"], ["(ラングラー)", "HIDE"]],
    "含送假名的底字整段算：" + JSON.stringify(pairs("怒れる人(ラングラー)"))
  );
  /*
   * 西文底字的括号：纯假名的当读音（`HEART(ココロ)`、`HEART(マイココロ)`），
   * 带 ッ 的当喊话（`More More（フップー）`）—— 后者真机上是唱出来的拟声，
   * 整段藏掉屏幕上就少了歌词。这条判据是用户拿着截图要的第二版：
   * 以前西文底字一律不认，于是 `HEART(マイココロ)` 的括号一直露在歌词里。
   */
  assert.deepStrictEqual(
    pairs("HEART(ココロ)"),
    [["HEART", "ココロ"], ["(ココロ)", "HIDE"]],
    "西文底字 + 纯假名括号 = 读音：" + JSON.stringify(pairs("HEART(ココロ)"))
  );
  assert.deepStrictEqual(
    pairs("MY HEART(マイココロ)"),
    [["HEART", "マイココロ"], ["(マイココロ)", "HIDE"]],
    "带空格的西文词只圈最后一个词：" + JSON.stringify(pairs("MY HEART(マイココロ)"))
  );
  assert.deepStrictEqual(
    pairs("My Heart(マイハート)"),
    [["Heart", "マイハート"], ["(マイハート)", "HIDE"]],
    "括号里有长音也是读音：" + JSON.stringify(pairs("My Heart(マイハート)"))
  );
  assert.deepStrictEqual(pairs("More More（フップー）"), [], "括号里的喊话（ッ）不当读音");
  /*
   * 假名底字：括号里是片假名就是读音（`ド(カラ)`）；括号前挡着收尾引号时，
   * 底字从引号左边取（`「ド」(カラ)`），引号本身既不当底字也不藏。
   */
  assert.deepStrictEqual(
    pairs("ド(カラ)"),
    [["ド", "カラ"], ["(カラ)", "HIDE"]],
    "假名底字 + 片假名括号 = 读音：" + JSON.stringify(pairs("ド(カラ)"))
  );
  assert.deepStrictEqual(
    pairs("「ド」(カラ)"),
    [["ド", "カラ"], ["(カラ)", "HIDE"]],
    "括号前有引号时底字在引号左边：" + JSON.stringify(pairs("「ド」(カラ)"))
  );
  assert.deepStrictEqual(pairs("ド(から)"), [], "假名底字的平假名括号不当读音");
  /*
   * 括号里是拉丁串的也不是读音（真机：翻译行里的 `（Hz）` 被当成 良い 的读音，
   * 注出个 "Hz" 来）。网站提供的拉丁读音（UtaTen 的 `口吻 = kiss`）走 external 那条路。
   */
  assert.deepStrictEqual(pairs("転んだって良い（Hz）"), [], "括号里的 Hz 不当读音");
  assert.deepStrictEqual(pairs("口吻（kiss）をした"), [], "括号里的 kiss 也不当读音");
  assert.deepStrictEqual(
    pairs("イナイイナイ×点(ばってん)"),
    [["×点", "ばってん"], ["(ばってん)", "HIDE"]],
    "左边的假名是前一个词，不许圈进来：" + JSON.stringify(pairs("イナイイナイ×点(ばってん)"))
  );
  assert.deepStrictEqual(
    pairs("一度嘲笑(わら)"),
    [["嘲笑", "わら"], ["(わら)", "HIDE"]],
    "纯汉字底字仍按拍数收窄：" + JSON.stringify(pairs("一度嘲笑(わら)"))
  );
  // 平假名写法在「全片假名」模式下也照原样（不跟着设置改）
  assert.deepStrictEqual(
    pairs("舞台(せかい)", { kana: "katakana" }),
    [["舞台", "せかい"], ["(せかい)", "HIDE"]],
    "括号里的平假名也不会被改成片假名：" + JSON.stringify(pairs("舞台(せかい)", { kana: "katakana" }))
  );
});

test("括号读音的底字只取最后一个词（助词切一刀），整句念的短语有特例表", () => {
  /*
   * 真机案例：`奇を衒った奴らの芸術（アルス）に` —— 括号里的读音只属于 芸術，
   * 不是整句 10 个字。判据是"助词切一刀"：单个助词（を が は に へ と で も の や）
   * 后面紧跟正文就是词边界。`怒れる人(ラングラー)` 这种整句念的走特例表。
   */
  const ctx = newWindow();
  const W = ctx.window;
  W.WKFurigana.setTokenizer(
    fakeTokenizer({ 奇: "キ", 衒: "テラ", 奴: "ヤツ", 芸術: "ゲイジュツ", 怒: "イカ", 人: "ヒト", 夜: "ヨル", 越: "コ" })
  );
  const pairs = (s) => Array.from(W.WKFurigana.tokens(s) || [], (t) => [t.text, t.kana || (t.hide ? "HIDE" : "")]);
  assert.deepStrictEqual(
    pairs("奇を衒った奴らの芸術（アルス）に"),
    [["奇", "き"], ["衒", "てら"], ["奴", "やつ"], ["芸術", "アルス"], ["（アルス）", "HIDE"]],
    "只注最后一个词：" + JSON.stringify(pairs("奇を衒った奴らの芸術（アルス）に"))
  );
  assert.deepStrictEqual(
    pairs("怒れる人(ラングラー)"),
    [["怒れる人", "ラングラー"], ["(ラングラー)", "HIDE"]],
    "整句念的短语（特例表）：" + JSON.stringify(pairs("怒れる人(ラングラー)"))
  );
  // 拍数对不上底字时（6 拍盖过 越えて 的容量）退回整段
  assert.deepStrictEqual(
    pairs("夜を越えて(よるをこえて)"),
    [["夜を越えて", "よるをこえて"], ["(よるをこえて)", "HIDE"]],
    "拍数比底字长太多就整段：" + JSON.stringify(pairs("夜を越えて(よるをこえて)"))
  );
  /*
   * 真机：`心の（こころん）レシピは`。尾巴上的助词被削掉之后 心 只有 2 拍，
   * こころん 是 4 拍 —— 以前直接不认，括号一直露着（用户报的）。
   * 放宽一个字的余量、并且允许整段念（心の = こころん）。
   */
  assert.deepStrictEqual(
    pairs("心の（こころん）レシピは"),
    [["心", "こころん"], ["（こころん）", "HIDE"]],
    "单个汉字不按拍数卡（谺(こだま) 同理），括号要合并：" + JSON.stringify(pairs("心の（こころん）レシピは"))
  );
  // 但"跟着唱的问句"仍然不许当读音（拍数差得太多，括号原样留着）
  assert.strictEqual(
    pairs("もう一回（もういいかい）").some((x) => x[1] === "HIDE"),
    false,
    "跟着唱的问句不许藏：" + JSON.stringify(pairs("もう一回（もういいかい）"))
  );
});

test("留空压过模型 / 面板规则给的读音", () => {
  /*
   * 用户把某一处留空（读音写成空串）之后，模型或面板规则给的读音也不许注回来 ——
   * 不然屏幕上又冒出读音，留空等于没起作用（真机现象：留了空也不为空）。
   */
  const ctx = newWindow();
  const W = ctx.window;
  W.WKFurigana.setTokenizer(fakeTokenizer({ 人: "ヒト", 痛: "イタ" }));
  const line = "痛みと怒れる人";
  const at = line.indexOf("人");
  const pairs = (opts) =>
    Array.from(W.WKFurigana.tokens(line, opts) || [], (t) => [t.text, t.kana || "", !!t.blank]);
  assert.deepStrictEqual(pairs({ spans: [[at, "人", ""]] }), [["痛", "いた", false], ["人", "", true]], "留空就只剩 blank：" + JSON.stringify(pairs({ spans: [[at, "人", ""]] })));
  assert.deepStrictEqual(
    pairs({ spans: [[at, "人", ""]], fixes: { 人: "ひと" } }),
    [["痛", "いた", false], ["人", "", true]],
    "模型给的读音也不许注回来：" + JSON.stringify(pairs({ spans: [[at, "人", ""]], fixes: { 人: "ひと" } }))
  );
});

test("音译兜底：词典读不出的汉字按页面上的音译行反推读音", () => {
  /*
   * 表外字（霽 / 鬱 这种词典里没有的）以前只能留空或问大模型。
   * 页面上本来就有「音译」那一行（`a me a ga ri no ha re`）——
   * 拿它反推：已知的片段负责对齐，读不出的那个字吃掉中间剩下的那几拍。
   * 音译对不上这一行（换行切错 / 另一句）时必须整行放弃，一个都不许乱填。
   */
  const ctx = newWindow();
  const W = ctx.window;
  W.WKFurigana.setTokenizer(fakeTokenizer({})); // 什么词都没读过，全靠音译
  const pairs = (s, romaji) =>
    Array.from(W.WKFurigana.tokens(s, romaji ? { romaji: romaji } : undefined) || [], (t) => [t.text, t.kana || (t.hide ? "HIDE" : "")]);

  assert.deepStrictEqual(pairs("雨上がりの霽れ"), [], "没有音译时读不出就是读不出");
  assert.deepStrictEqual(
    pairs("雨上がりの霽れ", "a me a ga ri no ha re"),
    [["雨上", "あめあ"], ["霽", "は"]],
    "读不出的字要从音译里拿到读音（霽 は）：" + JSON.stringify(pairs("雨上がりの霽れ", "a me a ga ri no ha re"))
  );
  assert.deepStrictEqual(
    pairs("雨上がりの霽れ", "ki mi no ko e ga too ku"),
    [],
    "音译是另一句时不许乱填：" + JSON.stringify(pairs("雨上がりの霽れ", "ki mi no ko e ga too ku"))
  );
  // 词典读得出来的地方不许被音译盖掉
  const W2 = newWindow();
  W2.window.WKFurigana.setTokenizer(fakeTokenizer({ 空: "ソラ", に: "ニ", 虹: "ニジ", が: "ガ" }));
  const got = Array.from(W2.window.WKFurigana.tokens("空に虹が架かる", { romaji: "so ra ni ni ji ga ka ka ru" }) || [], (t) => [
    t.text,
    t.kana,
  ]);
  assert.deepStrictEqual(
    got,
    [["空", "そら"], ["虹", "にじ"], ["架", "か"]],
    "有词典读音的照旧，没读音的才补：" + JSON.stringify(got)
  );
});

test("音译兜底：会被唱出来的符号（×）也注上", () => {
  /*
   * 词典对 × 一个读音都不给，但音译里它占着一拍 —— `イナイイナイ×点` 的 × 唱 ば。
   * 现在符号也当成"读不出的格"去对齐音译；不带音译时照旧留白。
   */
  const ctx = newWindow();
  const W = ctx.window;
  W.WKFurigana.setTokenizer(fakeTokenizer({}));
  const pairs = (s, romaji) =>
    Array.from(W.WKFurigana.tokens(s, romaji ? { romaji: romaji } : undefined) || [], (t) => [t.text, t.kana]);
  assert.deepStrictEqual(pairs("イナイイナイ×点"), [], "没有音译时读不出就是读不出");
  assert.deepStrictEqual(
    pairs("イナイイナイ×点", "i na i i na i ba te n"),
    [["×", "ば"], ["点", "てん"]],
    "× 要从音译里拿到 ば：" + JSON.stringify(pairs("イナイイナイ×点", "i na i i na i ba te n"))
  );
});

test("括号读音：空引号对就是底字（「　　」(カラ) 整对注音，括号藏起来）", () => {
  /*
   * 真机（バグ「SAD　SAD　突っ伏して「　　」(カラ)」）：引号里是空的，括号写的是
   * 喊出来的读音。以前底字收窄逻辑被引号里的空格卡住、一个字都不认，结果是网站那条
   * `「」` 只盖住左半个（カラ 全挤在左括号上）、后面的 (カラ) 还露在屏幕上。
   * 现在：整对空引号就是底字，读音照括号里那个，括号整段藏起来。
   */
  const ctx = newWindow();
  const W = ctx.window;
  W.WKFurigana.setTokenizer(fakeTokenizer({ ド: "ド", カラ: "カラ" }));
  const pairs = (s2) => Array.from(W.WKFurigana.tokens(s2) || [], (t) => [t.text, t.kana || (t.hide ? "HIDE" : "")]);

  assert.deepStrictEqual(
    pairs("「　　」(カラ)"),
    [["「　　」", "カラ"], ["(カラ)", "HIDE"]],
    "整对空引号要一起注音、括号藏起来：" + JSON.stringify(pairs("「　　」(カラ)"))
  );
  assert.deepStrictEqual(
    pairs("SAD SAD 突っ伏して「　　」(カラ)"),
    [["「　　」", "カラ"], ["(カラ)", "HIDE"]],
    "行中间也一样：" + JSON.stringify(pairs("SAD SAD 突っ伏して「　　」(カラ)"))
  );
  // 引号里**有字**时照旧：引号不进底字，只注里面那一段
  assert.deepStrictEqual(pairs("「ド」(カラ)"), [["ド", "カラ"], ["(カラ)", "HIDE"]], "引号里有字时底字还是里面的字");
});

test("词典缺词的汉字词：既読 按音读合成 きどく（不许切成 既=すん + 読=没读音）", () => {
  /*
   * 真机（ベノム「存在感 既読 ドク 欲しがルル」）：IPADIC 没有 既読 这个词，
   * 切成 既(名詞・一般・スンデ) + 読(名詞・一般・读音是 *)，结果屏幕上
   * 既 顶着一个 すんで，読 一点注音都没有。
   *
   * 现在：相邻的单字普通名词里只要有一个完全没读音，就按"汉字词 = 音读连起来"
   * 合成一条（き + どく）。接尾词（感）不参与，免得把上一个词吞掉。
   */
  const toks = {
    存在: { pos: "名詞", d1: "サ変接続", r: "ソンザイ" },
    感: { pos: "名詞", d1: "接尾", r: "カン" },
    既: { pos: "名詞", d1: "一般", r: "スンデ" },
    読: { pos: "名詞", d1: "一般", r: "*" },
    一: { pos: "名詞", d1: "一般", r: "イチ" },
    人: { pos: "名詞", d1: "一般", r: "ヒト" },
    花: { pos: "名詞", d1: "一般", r: "ハナ" },
    火: { pos: "名詞", d1: "一般", r: "ヒ" },
  };
  const tok = {
    tokenize(text) {
      const out = [];
      let i = 0;
      while (i < text.length) {
        let hit = null;
        for (const s of Object.keys(toks)) {
          if (text.startsWith(s, i)) {
            hit = s;
            break;
          }
        }
        if (hit) {
          out.push({ surface_form: hit, reading: toks[hit].r, pronunciation: toks[hit].r, pos: toks[hit].pos, pos_detail_1: toks[hit].d1 });
          i += hit.length;
        } else {
          const ch = text.charAt(i);
          out.push({ surface_form: ch, reading: ch, pronunciation: ch });
          i += 1;
        }
      }
      return out;
    },
  };
  const W = newWindow().window;
  W.WKFurigana.setTokenizer(tok);
  const pairs = (s2) => Array.from(W.WKFurigana.tokens(s2) || [], (t) => [t.text, t.kana || (t.hide ? "HIDE" : "")]);

  assert.deepStrictEqual(pairs("既読"), [["既読", "きどく"]], "缺读音的汉字词要合起来注：" + JSON.stringify(pairs("既読")));
  assert.deepStrictEqual(
    pairs("存在感既読"),
    [["存在", "そんざい"], ["感", "かん"], ["既読", "きどく"]],
    "接尾的 感 不许被并进 既読：" + JSON.stringify(pairs("存在感既読"))
  );
  // 每个字本来就有读音的不动（花 / 火 是两条，不是一条 はなひ）
  assert.deepStrictEqual(
    pairs("花火"),
    [["花", "はな"], ["火", "ひ"]],
    "两个字都有读音时不许合：" + JSON.stringify(pairs("花火"))
  );
});

test("括号里是唱歌人的名字时不当读音（Jump!! 限界超え(みのり)）", () => {
  /*
   * 真机：`Jump!! 限界超え(みのり)` —— 括号是"这句谁唱的"（实乃里），
   * 不是 限界超え 的读法。以前注出个 みのり 盖在 限界超え 上。
   *
   * 判据在主进程里学（同一个人名挂到不同底字上 / 带 さん 之类的称呼后缀），
   * 学到之后通过 `tags` 交给这里：这些括号整个不当读音，括号原样留着。
   */
  const ctx = newWindow();
  const W = ctx.window;
  W.WKFurigana.setTokenizer(fakeTokenizer({ 限界: "ゲンカイ", 超: "コ", 完全無欠: "カンゼンムケツ", 目指: "メザ" }));
  const pairs = (s2, opts) => Array.from(W.WKFurigana.tokens(s2, opts) || [], (t) => [t.text, t.kana || (t.hide ? "HIDE" : "")]);

  const withTag = pairs("限界超え(みのり)", { tags: { "みのり": 1 } });
  assert.deepStrictEqual(
    withTag,
    [["限界", "げんかい"], ["超", "こ"]],
    "判成人名标注后，括号不当读音也不藏（括号原样留在歌词里）：" + JSON.stringify(withTag)
  );

  const withoutTag = pairs("限界超え(みのり)");
  assert.deepStrictEqual(
    withoutTag,
    [["限界超え", "みのり"], ["(みのり)", "HIDE"]],
    "没判成人名时还是照旧当括号读音：" + JSON.stringify(withoutTag)
  );

  // 换成 さん 收尾的称呼也一样（(ミクさん) 那种）
  const mikusan = pairs("限界超え(ミクさん)", { tags: { "みくさん": 1 } });
  assert.deepStrictEqual(mikusan, [["限界", "げんかい"], ["超", "こ"]], "称呼后缀的也一样：" + JSON.stringify(mikusan));
});

test("单字词头读法：掻 かき、切 きり、奏 かなでる 都要能查出来", async () => {
  /*
   * 常用漢字表只列"字"的读音（掻 连一条都没有），可歌词里它总以词的形式出现：
   * 掻き / 切る / 奏でる。这里拿"字 + 送假名"喂真词典，把整词的读音反推出来。
   */
  const ctx = newWindow();
  const W = ctx.window;
  loadScripts(ctx.dom, [VENDOR_KUROMOJI].concat(VENDOR_FILES));
  W.betterncm = {
    fs: {
      readFile(p) {
        const buf = fs.readFileSync(p);
        const u8 = new W.Uint8Array(buf.length);
        u8.set(buf);
        return u8.buffer;
      },
    },
  };
  W.WKFurigana.configure({ dicPath: path.join(ROOT, "vendor", "dict") });
  W.WKFurigana.load(() => {});
  await new Promise((resolve, reject) => {
    const t0 = Date.now();
    const timer = setInterval(() => {
      if (W.WKFurigana.ready()) {
        clearInterval(timer);
        resolve(true);
      } else if (Date.now() - t0 > 30000) {
        clearInterval(timer);
        reject(new Error("词典加载超时"));
      }
    }, 50);
  });

  const pick = (ch) => (W.WKFurigana.wordReadingsOfChar(ch) || []).map((x) => x.kana + "|" + x.label);
  const kas = pick("掻");
  assert.ok(kas.indexOf("か|かく") >= 0, "掻 要有辞书形 か(く)：" + JSON.stringify(kas));
  assert.ok(kas.indexOf("かき|かき") >= 0, "掻 要有连用形 かき：" + JSON.stringify(kas));
  // 其他活用形不许列（かけ / かこ / かか）
  assert.ok(kas.indexOf("かけ|かけ") < 0 && kas.indexOf("かこ|かこ") < 0, "不许列其他活用形：" + JSON.stringify(kas));
  const kiri = pick("切");
  assert.ok(kiri.indexOf("き|きる") >= 0, "切 要有辞书形 き(る)：" + JSON.stringify(kiri));
  assert.ok(kiri.indexOf("きり|きり") >= 0, "切 要有连用形 きり：" + JSON.stringify(kiri));
  const kanade = pick("奏");
  assert.ok(kanade.indexOf("かな|かなでる") >= 0, "奏 要有辞书形 かな(でる)：" + JSON.stringify(kanade));
  assert.ok(kanade.indexOf("かなで|かなで") >= 0, "奏 要有连用形 かなで：" + JSON.stringify(kanade));
  /*
   * 死ぬ 是日语里唯一常用的 ぬ 结尾动词。以前 WORD_TAILS 里没有 ぬ，探到的是
   * 文语的 **死す**（しす）—— 候选只有 し(す) / しし，`死にたい` 改成 しに 改不出来
   * （用户报「死 给不出 しに」）。
   */
  const shini = pick("死");
  assert.ok(shini.indexOf("し|しぬ") >= 0, "死 要有辞书形 し(ぬ)：" + JSON.stringify(shini));
  assert.ok(shini.indexOf("しに|しに") >= 0, "死 要有连用形 しに：" + JSON.stringify(shini));
  assert.ok(shini.indexOf("し|しす") < 0, "别取到文语的 死す：" + JSON.stringify(shini));
  // 一律平假名
  assert.ok(!/[ァ-ヶー]/.test(JSON.stringify(kas)), "候选不许是片假名：" + JSON.stringify(kas));
});

test("括号里跟着唱的拟声 / 耳语（ぱふぱふ・じいいい・ドンドンドン）不当读音", async () => {
  /*
   * 真机（ありきたりな恋の歌）：
   *   `緊張！体フラフラ（ぱふぱふ）` / `好みのタイプにクルリ（じいいい）` /
   *   `姿キラキラ（ドンドンドン）` —— 这些括号是唱出来的拟声、耳语、打击声，
   *   不是前面那个词的读法。以前把括号内容当成读音：屏幕上 ぱふぱふ 顶在 フラフラ 上面，
   *   括号本身还被藏掉（用户："这些括号并不是读音"）。
   *
   * 判据：底字里本来就写着的那截假名（`体フラフラ` 的 フラフラ、`好みのタイプにクルリ`
   * 的 クルリ），真读音必须把它念出来 —— 括号里一个字都对不上就不是读音。
   * 顺带两处底字收窄：助词后面跟片假名（`の`+`タ`、`に`+`ク`）以前不算词边界，
   * 整串被收成一个底字；长音符 ー 以前被当成"非假名"，`ハート` 会被削成 `ト`。
   */
  const ctx = newWindow();
  const W = ctx.window;
  loadScripts(ctx.dom, [VENDOR_KUROMOJI].concat(VENDOR_FILES));
  W.betterncm = {
    fs: {
      readFile(p) {
        const buf = fs.readFileSync(p);
        const u8 = new W.Uint8Array(buf.length);
        u8.set(buf);
        return u8.buffer;
      },
    },
  };
  W.WKFurigana.configure({ dicPath: path.join(ROOT, "vendor", "dict") });
  W.WKFurigana.load(() => {});
  await new Promise((resolve, reject) => {
    const t0 = Date.now();
    const timer = setInterval(() => {
      if (W.WKFurigana.ready()) {
        clearInterval(timer);
        resolve(true);
      } else if (Date.now() - t0 > 30000) {
        clearInterval(timer);
        reject(new Error("词典加载超时"));
      }
    }, 50);
  });

  const pairs = (s2) => Array.from(W.WKFurigana.tokens(s2) || [], (t) => [t.text, t.kana || (t.hide ? "HIDE" : "")]);

  assert.deepStrictEqual(
    pairs("緊張！体フラフラ（ぱふぱふ）"),
    [["緊張", "きんちょう"], ["体", "からだ"]],
    "ぱふぱふ 不是 体フラフラ 的读音，括号也不许藏：" + JSON.stringify(pairs("緊張！体フラフラ（ぱふぱふ）"))
  );
  assert.deepStrictEqual(
    pairs("好みのタイプにクルリ（じいいい）"),
    [["好", "この"]],
    "じいいい 不是 クルリ 的读音：" + JSON.stringify(pairs("好みのタイプにクルリ（じいいい）"))
  );
  assert.deepStrictEqual(
    pairs("姿キラキラ（ドンドンドン）"),
    [["姿", "すがた"]],
    "ドンドンドン 不是 キラキラ 的读音：" + JSON.stringify(pairs("姿キラキラ（ドンドンドン）"))
  );

  // 真读音照旧要认（底字尾巴上的假名对得上）
  assert.deepStrictEqual(
    pairs("怒れる人（ランゲラー）"),
    [["怒れる人", "ランゲラー"], ["（ランゲラー）", "HIDE"]],
    "整段念的括号读音要留着：" + JSON.stringify(pairs("怒れる人（ランゲラー）"))
  );
  assert.deepStrictEqual(
    pairs("君のことが好き（すき）"),
    [["君", "きみ"], ["好き", "すき"], ["（すき）", "HIDE"]],
    "助词后面跟片假名/动词要能切开：" + JSON.stringify(pairs("君のことが好き（すき）"))
  );
  assert.deepStrictEqual(
    pairs("君のハート（ハート）"),
    [["君", "きみ"], ["ハート", "ハート"], ["（ハート）", "HIDE"]],
    "长音符 ー 不许当成非假名把底字削掉（ハート 不能只剩 ト）：" + JSON.stringify(pairs("君のハート（ハート）"))
  );
});

test("括号读音的底字不许圈进前一个词（何故か感情（こころ）只注 感情、浅い悪夢（ゆめ）只注 悪夢）", async () => {
  /*
   * 用户报「括号注音覆盖太激进」：
   *   `何故か感情（こころ）がただ騒ぎ続けていた` → こころ 原来盖住整个 何故か感情
   *   `浅い悪夢（ゆめ）なら全て許せたのに` → ゆめ 原来盖住整个 浅い悪夢
   * 括号标的是最后那个汉字词。开头那截假名（もう一回 的 もう）以前会削，但
   * "汉字 + 假名 + 汉字"夹在中间的（浅い悪夢 / 何故か感情 / 終わらない歌）不会 ——
   * 现在按「结尾是汉字、前面还能切」再收窄一次。
   *
   * 送假名夹在汉字中间的词靠词典读音守住：`落ち葉（おちば）`、`食べ物（たべもの）`、
   * `見た目（みため）` 拼的是整个词，不能削成 葉 / 物 / 目。
   */
  const ctx = newWindow();
  const W = ctx.window;
  loadScripts(ctx.dom, [VENDOR_KUROMOJI].concat(VENDOR_FILES));
  W.betterncm = {
    fs: {
      readFile(p) {
        const buf = fs.readFileSync(p);
        const u8 = new W.Uint8Array(buf.length);
        u8.set(buf);
        return u8.buffer;
      },
    },
  };
  W.WKFurigana.configure({ dicPath: path.join(ROOT, "vendor", "dict") });
  W.WKFurigana.load(() => {});
  await new Promise((resolve, reject) => {
    const t0 = Date.now();
    const timer = setInterval(() => {
      if (W.WKFurigana.ready()) {
        clearInterval(timer);
        resolve(true);
      } else if (Date.now() - t0 > 30000) {
        clearInterval(timer);
        reject(new Error("词典加载超时"));
      }
    }, 50);
  });

  const pairs = (s2) => Array.from(W.WKFurigana.tokens(s2) || [], (t) => [t.text, t.kana || (t.hide ? "HIDE" : "")]);

  assert.deepStrictEqual(
    pairs("何故か感情（こころ）がただ騒ぎ続けていた"),
    [["何故", "なぜ"], ["感情", "こころ"], ["（こころ）", "HIDE"], ["騒", "さわ"], ["続", "つづ"]],
    "括号只管 感情：" + JSON.stringify(pairs("何故か感情（こころ）がただ騒ぎ続けていた"))
  );
  assert.deepStrictEqual(
    pairs("浅い悪夢（ゆめ）なら全て許せたのに"),
    [["浅", "あさ"], ["悪夢", "ゆめ"], ["（ゆめ）", "HIDE"], ["全", "すべ"], ["許", "ゆる"]],
    "括号只管 悪夢：" + JSON.stringify(pairs("浅い悪夢（ゆめ）なら全て許せたのに"))
  );
  assert.deepStrictEqual(
    pairs("終わらない歌（うた）"),
    [["終", "お"], ["歌", "うた"], ["（うた）", "HIDE"]],
    "括号只管 歌：" + JSON.stringify(pairs("終わらない歌（うた）"))
  );

  // 送假名夹在汉字中间的词：括号拼的是整个词的标准读音，不收窄
  assert.deepStrictEqual(
    pairs("落ち葉（おちば）"),
    [["落ち葉", "おちば"], ["（おちば）", "HIDE"]],
    "落ち葉 不能削成 葉：" + JSON.stringify(pairs("落ち葉（おちば）"))
  );
  assert.deepStrictEqual(
    pairs("食べ物（たべもの）"),
    [["食べ物", "たべもの"], ["（たべもの）", "HIDE"]],
    "食べ物 不能削成 物：" + JSON.stringify(pairs("食べ物（たべもの）"))
  );
  assert.deepStrictEqual(
    pairs("見た目（みため）"),
    [["見た目", "みため"], ["（みため）", "HIDE"]],
    "見た目 不能削成 目：" + JSON.stringify(pairs("見た目（みため）"))
  );
  // 整段念的照旧（特例表）：怒れる人 不能被削成 人
  assert.deepStrictEqual(
    pairs("怒れる人（ランゲラー）"),
    [["怒れる人", "ランゲラー"], ["（ランゲラー）", "HIDE"]],
    "整段念的短语照旧：" + JSON.stringify(pairs("怒れる人（ランゲラー）"))
  );
  // 括号里是 感情 的标准读音：底字同样只到 感情，不能圈进 何故か
  assert.deepStrictEqual(
    pairs("何故か感情（かんじょう）"),
    [["何故", "なぜ"], ["感情", "かんじょう"], ["（かんじょう）", "HIDE"]],
    "标准读音只管 感情：" + JSON.stringify(pairs("何故か感情（かんじょう）"))
  );
});
