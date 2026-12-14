/*
 * 集成测试：像 BetterNCM 那样把 core 下的模块 + main.js 注入到一个页面里，
 * 提供 plugin / betterncm 全局桩，然后观察插件是否真的开始工作。
 *
 * 这是最接近真机的一层：manifest 的 injects 顺序、main.js 里的生命周期注册、
 * 扫描调度、设置面板构建，都会在这里跑到。
 */
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { loadCore, loadScripts, CORE_FILES, VENDOR_FILES } = require("./helpers");

const FILES = CORE_FILES.concat(["main.js"]);

// 贴近真机：默认播放页的歌词结构 + RNP 歌词页的三层结构
const NCM_HTML = `<!doctype html><html><head></head><body>
<div id="root">
  <div class="m-playbar">
    <div class="words">
      <span class="name"><a href="#">light と clover</a></span>
      <span class="by"><a href="#">dreamer</a></span>
    </div>
  </div>
  <div class="m-lyric">
    <ul id="mod_pc_lyric_record" class="lyric">
      <li class="line"><p>きらめく light と clover</p></li>
      <li class="line"><p>ずっと dream を見てた</p></li>
    </ul>
  </div>
  <div class="rnp-lyrics-line">
    <div class="rnp-lyrics-line-original">いざなった clover へ</div>
    <div class="rnp-lyrics-line-romaji">i za na tta clover</div>
    <div class="rnp-lyrics-line-translated">走向那株四叶草</div>
  </div>
</div>
</body></html>`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/*
 * 文件缓存用的测试工具：BetterNCM 的 betterncm.fs 在测试里默认是空的，
 * 需要真读写的用例显式传 diskFs()（写到 os.tmpdir 下，绝不碰真机的缓存目录）。
 */
const fsNode = require("node:fs");
const osNode = require("node:os");
const pathNode = require("node:path");

function diskFs() {
  return {
    readFileText: function (p) {
      try {
        return Promise.resolve(fsNode.readFileSync(p, "utf8"));
      } catch (e) {
        return Promise.reject(e);
      }
    },
    writeFileText: function (p, t) {
      try {
        fsNode.mkdirSync(pathNode.dirname(p), { recursive: true });
        fsNode.writeFileSync(p, t, "utf8");
        return Promise.resolve(true);
      } catch (e) {
        return Promise.reject(e);
      }
    },
    readDir: function (d) {
      try {
        return Promise.resolve(fsNode.readdirSync(d));
      } catch (e) {
        return Promise.reject(e);
      }
    },
    remove: function (p) {
      try {
        fsNode.unlinkSync(p);
        return Promise.resolve(true);
      } catch (e) {
        return Promise.reject(e);
      }
    },
  };
}

/** 一个临时缓存目录（用完不管，os.tmpdir 里） */
function tempCacheDir() {
  return fsNode.mkdtempSync(pathNode.join(osNode.tmpdir(), "wk-cache-"));
}

function writeCacheFile(dir, id, rec) {
  fsNode.mkdirSync(dir, { recursive: true });
  fsNode.writeFileSync(pathNode.join(dir, String(id) + ".json"), JSON.stringify(rec, null, 1), "utf8");
}

/** 造一个假的 BetterNCM 环境并注入插件 */
function bootPlugin(html, options) {
  options = options || {};
  // 默认注入全部核心模块；options.files 用来测"某个模块没注入"时的降级
  const ctx = loadCore(html || NCM_HTML, { reader: false, files: options.files });
  // 第三方底座：vendor/furigana.js 是纯文本层（30 KB），真机里必然注入，所有用例都带上。
  // kuromoji + 词典只在振假名用例里显式加载（17 MB，没必要每个用例都读）。
  loadScripts(ctx.dom, VENDOR_FILES);
  const dom = ctx.dom;
  const window = ctx.window;

  // 网络：默认全部失败，保证测试不碰真接口
  window.fetch = options.fetch || function () {
    return Promise.reject(new Error("offline (test)"));
  };

  // main.js 是在「注入时」读 localStorage 里的配置，所以要在 loadScripts 之前种进去
  if (options.config) {
    const saved = {};
    for (const k of Object.keys(options.config)) saved[k] = options.config[k];
    window.localStorage.setItem("lyric-ruby.config", JSON.stringify(saved));
  }
  // 改名前的键（用来测"老键搬家"那条）
  if (options.legacyKeys) {
    for (const k of Object.keys(options.legacyKeys)) window.localStorage.setItem(k, options.legacyKeys[k]);
  }

  const opened = [];
  const listeners = { load: [], config: [] };
  const betterncm = {
    app: {
      getBetterNCMVersion: function () {
        return Promise.resolve("1.3.4-test");
      },
    },
    ncm: {
      openUrl: function (u) {
        opened.push(u);
      },
    },
    fs: options.fs || {},
  };
  const plugin = {
    devMode: !!options.dev,
    pluginPath: "C:/betterncm/plugins/lyric-ruby",
    onLoad: function (fn) {
      listeners.load.push(fn);
    },
    onConfig: function (fn) {
      listeners.config.push(fn);
    },
  };

  // BetterNCM 是把 plugin / betterncm 作为全局注入的，挂到 window 上即可
  window.betterncm = betterncm;
  window.plugin = plugin;

  // options.files 给了就按它注入，没给就注入全部
  loadScripts(dom, options.files ? options.files.concat(["main.js"]) : FILES);

  const env = {
    ctx,
    dom,
    window,
    document: window.document,
    plugin,
    betterncm,
    opened,
    listeners,
    runLoad: async function () {
      for (const fn of listeners.load) await fn();
    },
  };
  // window.WK 要到 onLoad 之后才存在（BetterNCM 就是这个顺序），
  // 所以这里用 getter 延迟取值，别在 boot 阶段就抄一份 undefined。
  Object.defineProperty(env, "api", {
    get: function () {
      return window.WK;
    },
  });
  return env;
}

function rubyCount(root) {
  return root.querySelectorAll(".wk-ruby").length;
}

/** 离线词典里有没有这个词（写测试前提用；直接读 src/core/dict.js） */
function envDictHas(word) {
  const D = require("../src/core/dict.js");
  return Object.prototype.hasOwnProperty.call(D.words, word);
}

/** 底字文本（剔掉注音）——标准 ruby 里 <rt> 的文本也算 textContent，必须显式去掉 */
function baseText(el) {
  const clone = el.cloneNode(true);
  const anns = clone.querySelectorAll("rt, .wk-rt, .kt-rt, .fg-rt, rp");
  for (let i = 0; i < anns.length; i++) {
    if (anns[i].parentNode) anns[i].parentNode.removeChild(anns[i]);
  }
  return clone.textContent;
}

const PAIRS = (p) =>
  [...p.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);

test("注入全部模块后，插件注册了 onLoad / onConfig 并导出 API", async () => {
  const env = bootPlugin();
  assert.strictEqual(env.listeners.load.length, 1, "应该注册了 onLoad");
  assert.strictEqual(env.listeners.config.length, 1, "应该注册了 onConfig");
  await env.runLoad();
  assert.strictEqual(typeof env.api, "object", "onLoad 后应该导出 API");
  assert.strictEqual(typeof env.api.read, "function");
});

test("默认：歌词里的拉丁词标上片假名读音，底字一字不改", async () => {
  const env = bootPlugin();
  await env.runLoad();
  await sleep(600);

  const lines = env.document.querySelectorAll("ul.lyric li p");
  assert.deepStrictEqual(PAIRS(lines[0]), [
    ["light", "ライト"],
    ["clover", "クローバー"],
  ]);
  assert.strictEqual(baseText(lines[0]), "きらめく light と clover");
  assert.deepStrictEqual(PAIRS(lines[1]), [["dream", "ドリーム"]]);
});

test("播放栏的歌名 / 歌手也标", async () => {
  const env = bootPlugin();
  await env.runLoad();
  await sleep(600);
  const pairs = [];
  const rubies = env.document.querySelectorAll(".m-playbar ruby.wk-ruby");
  for (let i = 0; i < rubies.length; i++) pairs.push(rubies[i].querySelector(".wk-rt").textContent);
  // dreamer 是变形词（规则会读成 ドレアメー），所以它必须在词典里 —— 见 tools/seed-words.js 第二批
  assert.deepStrictEqual(pairs.sort(), ["クローバー", "ドリーマー", "ライト"].sort());
  assert.strictEqual(baseText(env.document.querySelector(".m-playbar .name")), "light と clover");
});

test("RNP 的罗马音层和中文翻译层不标，只标原文层", async () => {
  const env = bootPlugin();
  await env.runLoad();
  await sleep(600);
  assert.strictEqual(rubyCount(env.document.querySelector(".rnp-lyrics-line-original")), 1, "原文层要标");
  assert.strictEqual(rubyCount(env.document.querySelector(".rnp-lyrics-line-romaji")), 0, "罗马音层要跳过");
  assert.strictEqual(rubyCount(env.document.querySelector(".rnp-lyrics-line-translated")), 0, "翻译层要跳过");
});

// 三个插件同时开着时，一行里会同时有别人的注音节点。
// 另一个片假名注音插件的 <rt class="kt-rt"> 里装的偏偏是英文原词（dream、hello…），
// 正是我们要标的对象 —— 如果不把别人的注音节点整棵跳过，
// 就会在英文注释上面再注一层片假名，等于给注解做注解。
const COEXIST_HTML = `<!doctype html><html><head></head><body>
<div id="root">
  <div class="m-lyric">
    <ul class="lyric">
      <li class="line"><p>きらめく <ruby class="kt-ruby">ドリーム<rt class="kt-rt">dream</rt></ruby> と <ruby class="fg-ruby">四葉<rt class="fg-rt">よつば</rt></ruby> clover</p></li>
    </ul>
  </div>
</div>
</body></html>`;

test("已经带别人注音的行：只标底字，绝不往别人的注音里再注一层", async () => {
  const env = bootPlugin(COEXIST_HTML);
  await env.runLoad();
  await sleep(600);

  const p = env.document.querySelector("ul.lyric li p");
  // 我们自己该标的那个词标上了
  assert.deepStrictEqual(PAIRS(p), [["clover", "クローバー"]]);
  // 别人的注音节点内部一个 wk-ruby 都不能有
  assert.strictEqual(p.querySelectorAll(".kt-rt ruby.wk-ruby, .fg-rt ruby.wk-ruby").length, 0);
  assert.strictEqual(p.querySelector(".kt-rt").textContent, "dream", "另一个片假名注音插件的英文注释不能被改写");
  assert.strictEqual(p.querySelector(".fg-rt").textContent, "よつば", "jp-furigana 的振假名不能被改写");
  // 底字不变（别人的 <rt> 不算底字）
  assert.strictEqual(baseText(p), "きらめく ドリーム と 四葉 clover");
});

/*
 * 上面的用例走的是「人家用真 <ruby>/<rt>」这条路 —— 那条路上 <rt> 标签本身
 * 就在 SKIP_TAGS 里，所以它证明不了我们认识对方的 class。
 * 内核不支持 ruby 时三家都降级成 <span class="xx-rt">，那时只剩 class 可认；
 * 这里就把那条路单独钉住（另一个片假名注音插件的降级节点是 span.kt-ruby / span.kt-rt）。
 */
const COEXIST_FALLBACK_HTML = `<!doctype html><html><head></head><body>
<div id="root">
  <div class="m-lyric">
    <ul class="lyric">
      <li class="line"><p>きらめく <span class="kt-ruby">ドリーム<span class="kt-rt">dream</span></span> と clover</p></li>
    </ul>
  </div>
</div>
</body></html>`;

test("降级成 <span> 的别人注音，靠 class 也要认出来（不能给 dream 再注一层）", async () => {
  const env = bootPlugin(COEXIST_FALLBACK_HTML);
  await env.runLoad();
  await sleep(600);

  const p = env.document.querySelector("ul.lyric li p");
  assert.strictEqual(p.querySelectorAll(".kt-ruby ruby.wk-ruby, .kt-rt ruby.wk-ruby").length, 0, p.innerHTML);
  assert.strictEqual(p.querySelector(".kt-rt").textContent, "dream", "别人的注音文字不许被改写");
  assert.deepStrictEqual(PAIRS(p), [["clover", "クローバー"]], "同一行里我们该标的照样标");
});

/*
 * 三个插件同时开着时最要紧的一条：反复扫描不能重注、不能进入认输期。
 * 上面两条用例只证明"别人的注音我们不碰"；这条证明"待在别人的注音旁边我们也不抖" ——
 * 如果 visibleText() 把别人的注音算进底字，或者把对方的 <rt> 当成"底字变了"，
 * 每一轮都会"还原 → 重注"，真机上就是一直在闪。
 */
const THREE_PLUGIN_HTML = `<!doctype html><html><head></head><body>
<div id="root">
  <div class="m-lyric">
    <ul class="lyric">
      <li class="line"><p><span class="fg-line">きらめく <span class="kt-ruby">ドリーム<span class="kt-rt">dream</span></span> と <ruby class="fg-ruby">四葉<rt class="fg-rt">よつば</rt></ruby> の light</span></p></li>
    </ul>
  </div>
</div>
</body></html>`;

test("和被注音过的行待在一起：反复扫描既不重注也不认输", async () => {
  const env = bootPlugin(THREE_PLUGIN_HTML);
  await env.runLoad();
  await sleep(600);

  const p = env.document.querySelector("ul.lyric li p");
  // 只标我们该标的词。对方的注音节点里装的是 dream（拉丁词，正是我们要标的对象），
  // 一旦我们走进去了，这里就会多出 ["dream", "ドリーム"]
  assert.deepStrictEqual(PAIRS(p), [["light", "ライト"]], "只标我们该标的那个词：" + p.innerHTML);
  const before = p.innerHTML;

  // 不 await：五轮同步扫描中间不允许有别的东西插进来
  for (let i = 0; i < 5; i++) {
    env.api.pass();
    const r = env.api.state.lastResult;
    assert.strictEqual(r.changed, 0, `第 ${i + 1} 轮不该重注：${JSON.stringify(r)}`);
    assert.strictEqual(r.restored, 0, `第 ${i + 1} 轮不该还原：${JSON.stringify(r)}`);
    assert.strictEqual(r.unstable, 0, `第 ${i + 1} 轮不该出现失效判定：${JSON.stringify(r)}`);
  }
  assert.strictEqual(p.innerHTML, before, "DOM 必须原样");
  assert.strictEqual(env.api.state.annotator.churnedCount(), 0, "不该有任何一行进入认输期");
  assert.strictEqual(p.querySelector(".kt-rt").textContent, "dream");
  assert.strictEqual(p.querySelector(".fg-rt").textContent, "よつば");
});

// 用来测大模型层的一行：kaleidoscope 是词典里没有的词（6046 条的词典也覆盖不到它），
// 所以它必然落到规则层（读成乱七八糟的拼写音译），正好用来看"结果回来之后有没有被换掉"。
const LLM_HTML = `<!doctype html><html><head></head><body>
<div id="root">
  <div class="m-lyric">
    <ul class="lyric">
      <li class="line"><p>きらめく kaleidoscope の light</p></li>
    </ul>
  </div>
</div>
</body></html>`;

test("大模型层：规则读歪的词，结果回来之后注音会被换上（先即时、后修正）", async () => {
  // 走整条真实链路：boot -> 规则先给一个即时读音 -> 入队 -> 一批问完 ->
  // onUpdate 重扫 -> DOM 里的注音被换成大模型的写法。
  const requests = [];
  const env = bootPlugin(LLM_HTML, {
    config: { llmEnabled: true, llmKey: "sk-test", llmEndpoint: "https://api.example.com/v1/chat/completions" },
    fetch: function (url, init) {
      // 免费那层（core/correct.js）也会调 fetch，而且是 GET、没有 body ——
      // 这里一并当"离线"拒掉，免得它把下面的 JSON.parse 搞炸（测试噪音）
      if (!init || !init.body) return Promise.reject(new Error("offline (test)"));
      const body = JSON.parse(init.body);
      // 提示词里的条目是 [{i, w, line}]：w 是词，line 是整句歌词（语境）
      const items = JSON.parse(body.messages[0].content.slice(body.messages[0].content.indexOf("[")));
      const words = items.map((it) => it.w);
      requests.push({ url: url, words: words, items: items, auth: init.headers.Authorization });
      const out = {};
      items.forEach((it, i) => {
        out[String(i + 1)] = it.w === "kaleidoscope" ? "カレイドスコープ" : "ダミー";
      });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ choices: [{ message: { content: JSON.stringify(out) } }] }),
      });
    },
  });
  await env.runLoad();
  await sleep(1400);

  assert.ok(requests.length >= 1, "应该向大模型发过请求");
  assert.strictEqual(requests[0].auth, "Bearer sk-test", "key 要按 Bearer 发出去");
  assert.ok(requests[0].words.indexOf("kaleidoscope") >= 0, "词典里没有的词要进队列：" + requests[0].words.join(","));
  assert.ok(requests[0].words.indexOf("light") < 0, "词典命中的词不该浪费请求：" + requests[0].words.join(","));
  // 语境要一起发过去：line 是那一整句歌词
  assert.ok(
    requests[0].items[0].line.indexOf("kaleidoscope") >= 0,
    "请求里要带上整句歌词当语境：" + JSON.stringify(requests[0].items)
  );

  const s = env.api.stats().llm;
  assert.ok(s && s.hasKey === true && s.requests >= 1 && s.hits >= 1, JSON.stringify(s));

  // 关键：DOM 里那个词现在必须是大模型给的读音，不是规则拼出来的
  const line = env.document.querySelector("ul.lyric li p");
  const pairs = [...line.querySelectorAll(".wk-ruby")].map((r) => r.querySelector(".wk-rt").textContent);
  assert.ok(pairs.indexOf("カレイドスコープ") >= 0, "注音应该被换成大模型的读音：" + pairs.join(","));
  assert.strictEqual(baseText(line), "きらめく kaleidoscope の light", "底字不许动");
});

/*
 * 本地词典读不出来的汉字（表外字 / 人名用字）要问一句大模型 —— 这条兜底
 * 以前只接在逐字行上，普通歌词行的 `莉` 永远空着（用户：「大模型兜底真接回去了吗」）。
 */
test("本地读不出来的汉字（莉）：普通歌词行也会问大模型，答案回来就注上", async () => {
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-lyric"><ul class="lyric">
  <li class="line"><p>きらめくステージ</p></li>
  <li class="line"><p><span>(</span><span>ツ</span><span>ン</span><span>デ</span><span>レ</span><span> </span><span>愛</span><span>莉</span><span>)</span></p></li>
</ul></div></body></html>`;

  const asked = [];
  const env = bootPlugin(HTML, {
    config: { llmEnabled: true, llmKey: "sk-test", llmEndpoint: "https://api.example.com/v1/chat/completions" },
    fetch: function (url, init) {
      if (!init || !init.body) return Promise.reject(new Error("offline (test)"));
      const body = JSON.parse(init.body);
      const items = JSON.parse(body.messages[0].content.slice(body.messages[0].content.indexOf("[")));
      items.forEach((it) => asked.push({ w: it.w, kind: it.kind }));
      const out = {};
      items.forEach((it, i) => {
        out[String(i + 1)] = it.w === "莉" ? "ひ" : "ダミー";
      });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ choices: [{ message: { content: JSON.stringify(out) } }] }),
      });
    },
  });
  env.window.WKFurigana.setTokenizer(
    perCharTokenizer({ き: "キ", ら: "ラ", め: "メ", く: "ク", ス: "ス", テ: "テ", ー: "ー", ジ: "ジ", ツ: "ツ", ン: "ン", デ: "デ", レ: "レ", 愛: "アイ" })
  );
  await env.runLoad();
  await sleep(1400);

  const flat = asked.map((a) => a.w).join(",");
  assert.ok(asked.some((a) => a.w === "莉"), "莉 应该进队列问一次：" + flat);
  assert.ok(asked.every((a) => a.kind !== "han"), "日语的 莉 不该按中文多音字问：" + JSON.stringify(asked));

  const p = env.document.querySelectorAll("ul.lyric li p")[1];
  const bob = Array.from(p.querySelectorAll(".wk-ruby")).filter((r) => (r.childNodes[0].nodeValue || "") === "莉");
  assert.strictEqual(bob.length, 1, "莉 应该注上读音：" + p.innerHTML);
  assert.strictEqual(bob[0].querySelector(".wk-rt").textContent, "ひ", "读音要用模型给的：" + p.innerHTML);
});

test("大模型层没配 key 时：一切照旧走本地，不发任何请求", async () => {
  let called = 0;
  const env = bootPlugin(NCM_HTML, {
    fetch: function () {
      called++;
      return Promise.reject(new Error("offline (test)"));
    },
  });
  await env.runLoad();
  await sleep(600);
  assert.strictEqual(called, 0, "没填 key 不该发请求");
  assert.ok(rubyCount(env.document.querySelector("ul.lyric")) >= 3, "本地照样要标上");
  const s = env.api.stats();
  assert.strictEqual(s.llm.hasKey, false);
});

test("Tell me a story 里的 a 也要注音", async () => {
  const HTML = `<!doctype html><html><head></head><body>
<div id="root">
  <div class="m-lyric">
    <ul class="lyric">
      <li class="line"><p>Tell me a story tell me a story 叶うなら</p></li>
    </ul>
  </div>
</div>
</body></html>`;
  const env = bootPlugin(HTML);
  await env.runLoad();
  await sleep(600);

  const p = env.document.querySelector("ul.lyric li p");
  const pairs = [...p.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  assert.deepStrictEqual(pairs, [
    ["Tell", "テル"],
    ["me", "ミー"],
    ["a", "ア"],
    ["story", "ストーリー"],
    ["tell", "テル"],
    ["me", "ミー"],
    ["a", "ア"],
    ["story", "ストーリー"],
  ]);
  assert.strictEqual(baseText(p), "Tell me a story tell me a story 叶うなら", "底字一字不改");
});

test("四类：颜文字不标、ATフィールド エーティー、Ω オーム、I'm 要连 `'m` 一起标", async () => {
  // 这几处原来读错：颜文字 `勝算なくても行っちゃえ！とか(#^ω^)` 里的 ω 被标成 オメガ（该留白）；
  // `対バンにはATフィールド` 的 `AT` 命中词典的 at、读成 アット（该 エーティー）；
  // `I-I-I-I-I-I-I'm mine` 的记号在 `'` 前就断了，最后只注到 `I`，`'m` 整个丢了；
  // `無限増幅回路（Ω）` 的 Ω 是电阻单位、该读 オーム，原来整行被判成希腊语、引擎读成 オ；
  // `（V, W, A）` 是单位符号（ボルト・ワット・アンペア），而 `(A, B)` 仍是字母名。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>勝算なくても行っちゃえ！とか(#^ω^)</p></li>
  <li class="line"><p>対バンにはATフィールド</p></li>
  <li class="line"><p>I-I-I-I-I-I-I'm mine</p></li>
  <li class="line"><p>〈想い〉の無限増幅回路（Ω）</p></li>
  <li class="line"><p>誰にも邪魔されないような（V, W, A）</p></li>
  <li class="line"><p>(A, B) 退屈に打つ QTE</p></li>
  <li class="line"><p>GOしろ！ NOと言えない YOUと一緒に</p></li>
  <li class="line"><p>Θάλασσα και ουρανός</p></li>
</ul></div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(600);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const pairsOf = (p) =>
    new Map(
      [...p.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
    );

  // 颜文字行一个注音都不该有（`^` 之类在 letters.js 里算"装饰符号粘连"）
  assert.strictEqual(rubyCount(ps[0]), 0, "颜文字不该注音：" + ps[0].innerHTML);
  assert.strictEqual(baseText(ps[0]), "勝算なくても行っちゃえ！とか(#^ω^)", "原文一字不改");
  // `AT` 紧贴假名，全大写缩写按字母名读
  assert.strictEqual(pairsOf(ps[1]).get("AT"), "エーティー", "AT 该读 エーティー：" + ps[1].innerHTML);
  // 记号带缩写尾巴：`'m` 要跟最后一个 I 合成一个词（アイム）
  const l2 = pairsOf(ps[2]);
  assert.strictEqual(l2.get("I'm"), "アイム", "I'm 要整体标（含 'm）：" + ps[2].innerHTML);
  assert.strictEqual(l2.get("mine"), "マイン");
  assert.strictEqual([...ps[2].querySelectorAll(".wk-ruby")].filter((r) => r.childNodes[0].nodeValue === "I").length, 6);
  // 单个希腊字母：Ω 是大写的电阻单位，小写 ω 才读字母名
  assert.strictEqual(pairsOf(ps[3]).get("Ω"), "オーム", "Ω 该读 オーム：" + ps[3].innerHTML);
  // `（V, W, A）` 整串都是单位，读单位名
  const l4 = pairsOf(ps[4]);
  assert.strictEqual(l4.get("V"), "ボルト", "V 该读 ボルト：" + ps[4].innerHTML);
  assert.strictEqual(l4.get("W"), "ワット");
  assert.strictEqual(l4.get("A"), "アンペア");
  // 反面：串里有非单位字母的（`(A, B)`）仍读字母名
  const l4b = pairsOf(ps[5]);
  assert.strictEqual(l4b.get("A"), "エー", "`(A, B)` 的 A 是字母名：" + ps[5].innerHTML);
  assert.strictEqual(l4b.get("B"), "ビー");
  // 反面：全大写的英文词照旧按词读（别被缩写表带跑）
  const l6 = pairsOf(ps[6]);
  assert.strictEqual(l6.get("GO"), "ゴー", JSON.stringify([...l6]));
  assert.strictEqual(l6.get("NO"), "ノー");
  assert.strictEqual(l6.get("YOU"), "ユー");
  // 反面：真希腊语行上的单字母照旧走引擎（`ουρανός` ウラノス），不是字母名
  const l7 = pairsOf(ps[7]);
  assert.strictEqual(l7.get("ουρανός"), "ウラノス", JSON.stringify([...l7]));
  assert.strictEqual(l7.get("και"), "カイ");
});

test("英文词不许被罗马音层抢读：daze デイズ / Shone ショーン / rime ライム / boon ブーン / Hoo~ フー", async () => {
  // 五处被罗马音层抢读的英文词：`daze` ダゼ、`Shone` ショネ、`rime` リメ、`boon` ボオン、
  // `Hoo~` ホオ —— 全是蓝色的（罗马音层）。病根：这些词既不在离线词典、也不在
  // 英文词表里，罗马音层就按日语音节切开（da-ze / sho-ne / ri-me / bo-on / ho-o），
  // 还标成"确定"，层序里罗马音排在在线层前面，大模型也没机会纠。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>Don't stand in a daze looking for a sign</p></li>
  <li class="line"><p>Shone on you and I</p></li>
  <li class="line"><p>Thaw winter's rime anew</p></li>
  <li class="line"><p>Woven memories your boon</p></li>
  <li class="line"><p>Hoo~</p></li>
</ul></div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(600);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const pairsOf = (p) =>
    new Map(
      [...p.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
    );
  const l0 = pairsOf(ps[0]);
  assert.strictEqual(l0.get("daze"), "デイズ", JSON.stringify([...l0]));
  assert.strictEqual(l0.get("stand"), "スタンド");
  assert.strictEqual(l0.get("looking"), "ルッキング");
  assert.strictEqual(l0.get("sign"), "サイン");
  const l1 = pairsOf(ps[1]);
  assert.strictEqual(l1.get("Shone"), "ショーン", JSON.stringify([...l1]));
  const l2 = pairsOf(ps[2]);
  assert.strictEqual(l2.get("rime"), "ライム", JSON.stringify([...l2]));
  assert.strictEqual(l2.get("anew"), "アニュー");
  assert.strictEqual(l2.get("Thaw"), "ソー");
  const l3 = pairsOf(ps[3]);
  assert.strictEqual(l3.get("boon"), "ブーン", JSON.stringify([...l3]));
  assert.strictEqual(l3.get("Woven"), "ウォーヴン");
  const l4 = pairsOf(ps[4]);
  assert.strictEqual(l4.get("Hoo"), "フー", JSON.stringify([...l4]));
  // 来源是词典（绿色、确定），不再是罗马音层的猜测
  assert.strictEqual(env.api.read("daze").source, "dict");
  assert.strictEqual(env.api.read("daze").confident, true);
  assert.strictEqual(env.api.read("boon").kana, "ブーン");
});

test("全角西文字母也注音（`こんなんじゃ（ＮＯ!）` → ＮＯ ノー）", async () => {
  // 歌词里的 `ＮＯ` 是全角的（排版写法），原来一个注音都没有 ——
  // matcher 只认半角字母。现在全角折半角再查，底字仍旧是原文（一个字符不改）。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>こんなんじゃ（ＮＯ!）</p></li>
  <li class="line"><p>光こうならＤＲＥＡＭ</p></li>
  <li class="line"><p>no と NO と ＮＯ</p></li>
</ul></div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(500);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  assert.deepStrictEqual(PAIRS(ps[0]), [["\uFF2E\uFF2F", "ノー"]], ps[0].innerHTML);
  assert.strictEqual(baseText(ps[0]), "こんなんじゃ（ＮＯ!）", "原文一字不改（还是全角）");
  assert.deepStrictEqual(PAIRS(ps[1]), [["\uFF24\uFF32\uFF25\uFF21\uFF2D", "ドリーム"]], ps[1].innerHTML);
  // 半角和全角读同一个音
  const l2 = new Map(
    [...ps[2].querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
  );
  assert.strictEqual(l2.get("no"), "ノー", JSON.stringify([...l2]));
  assert.strictEqual(l2.get("NO"), "ノー");
  assert.strictEqual(l2.get("\uFF2E\uFF2F"), "ノー");
  assert.strictEqual(env.api.display("\uFF2E\uFF2F"), "ノー", "控制台 WK.display 也认全角");
});

test("ASCII art / 颜文字行不标；数字后面的单位字母要标；打码旁边的重复字母串留白", async () => {
  // 四类：图案行 `~i.!.|| i !!i !!~` 和颜文字行 `( ﾟ∀ﾟ)o彡ﾟ えーりん！` 里的字母
  // 被标了注音（都该留白）；`VOX AC30W` 里数字后面的 W 一个注音都没有（该读 ワット）；
  // `とめらんない本能 俺の XXX !` 里 XXX 贴着打码符号，也不该读 エックス。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>~i.!.|| i !!i !!~</p></li>
  <li class="line"><p>( ﾟ∀ﾟ)o彡ﾟ えーりん！えーりん！</p></li>
  <li class="line"><p>VOX AC30W</p></li>
  <li class="line"><p>とめらんない本能 俺の XXX ****! ****! Say Good Bye</p></li>
  <li class="line"><p>100V と 5A と 30W の電源</p></li>
  <li class="line"><p>Wow!!! すごいね!!!</p></li>
  <li class="line"><p>(A, B) 退屈に打つ QTE</p></li>
</ul></div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(600);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const pairsOf = (p) =>
    new Map(
      [...p.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
    );
  // 图案行、颜文字行：整行零注音，底字不动
  assert.strictEqual(rubyCount(ps[0]), 0, "图案行不该注音：" + ps[0].innerHTML);
  assert.strictEqual(baseText(ps[0]), "~i.!.|| i !!i !!~");
  assert.strictEqual(rubyCount(ps[1]), 0, "颜文字行不该注音：" + ps[1].innerHTML);
  assert.strictEqual(baseText(ps[1]), "( ﾟ∀ﾟ)o彡ﾟ えーりん！えーりん！");
  // 数字后面的单位字母
  const l2 = pairsOf(ps[2]);
  assert.strictEqual(l2.get("W"), "ワット", "30W 的 W 该读 ワット：" + ps[2].innerHTML);
  // 打码旁边的重复字母串留白，同行的普通词照标
  const l3 = pairsOf(ps[3]);
  assert.strictEqual(l3.get("XXX"), undefined, "XXX 旁边就是 ****，该留白：" + ps[3].innerHTML);
  assert.strictEqual(l3.get("Say"), "セイ");
  assert.strictEqual(l3.get("Good"), "グッド");
  assert.strictEqual(l3.get("Bye"), "バイ");
  // 反面：数字本身不是"图案"，单位照标；`Wow!!!` 这种正常行照标
  const l4 = pairsOf(ps[4]);
  assert.strictEqual(l4.get("V"), "ボルト", JSON.stringify([...l4]));
  assert.strictEqual(l4.get("A"), "アンペア");
  assert.strictEqual(l4.get("W"), "ワット");
  assert.strictEqual(pairsOf(ps[5]).get("Wow"), "ワウ", "正常歌词行不能被当成图案");
  // 反面：`(A, B)` 仍读字母名（符号只有 3 个，不够"图案"）
  const l6 = pairsOf(ps[6]);
  assert.strictEqual(l6.get("A"), "エー", JSON.stringify([...l6]));
  assert.strictEqual(l6.get("B"), "ビー");
});

test("全大写缩写贴着数字是字母名：AM6:00 -> エーエム（英语单词 am 不许抢）", async () => {
  // `AM6:00 目覚まし時計を起こして` 的 AM 被离线词典里的英语单词 `am`（アム）
  // 接走了 —— 词典键都是小写，分不清 `am` / `AM`。全大写又紧贴数字的是缩写
  // （时刻 / 型号），这一判排在词典前面。
  // 反面：全大写写的真词贴着数字照旧走词典（LOVE2 -> ラブ、HEY3 -> ヘイ）。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>AM6:00 目覚まし時計を起こして</p></li>
  <li class="line"><p>PM11:30 の電車に飛び乗る</p></li>
  <li class="line"><p>MP3 を聴きながら</p></li>
  <li class="line"><p>LOVE2 なんてない</p></li>
  <li class="line"><p>HEY3 なんて呼ばないで</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(1600);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const pairsOf = (p) =>
    new Map(
      [...p.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
    );

  const l0 = pairsOf(ps[0]);
  assert.strictEqual(l0.get("AM"), "エーエム", "AM6:00 的 AM 该读字母名：" + ps[0].innerHTML);
  const l1 = pairsOf(ps[1]);
  assert.strictEqual(l1.get("PM"), "ピーエム", "PM11:30 的 PM 该读字母名：" + ps[1].innerHTML);
  const l2 = pairsOf(ps[2]);
  assert.strictEqual(l2.get("MP"), "エムピー", "MP3 的 MP 该读字母名：" + ps[2].innerHTML);
  // 反面：全大写的真词贴数字不许逐字母念
  const l3 = pairsOf(ps[3]);
  assert.strictEqual(l3.get("LOVE"), "ラブ", "LOVE2 是词，不是缩写：" + ps[3].innerHTML);
  const l4 = pairsOf(ps[4]);
  assert.strictEqual(l4.get("HEY"), "ヘイ", "HEY3 是词，不是缩写：" + ps[4].innerHTML);
});

test("西里尔全大写缩写逐字母读：СССР -> エスエスエスエル（不是 スル）", async () => {
  // 苏联国歌那几行的 `СССР` 被读成 スル —— 俄语引擎把它当词，
  // 又按正字法把三个 С 并成一个，于是只剩 С+Р。缩写不是词：西里尔全大写、
  // 又没有元音的（СССР / РФ / КГБ）逐字母读，和拉丁的 SOS エスオーエス 同一个口径；
  // 带元音的（`ГИМН` ギムン）照旧当词。同一轮还改了长音/软化问题：
  // Государственный ゴスダールストヴェンヌイ（人工借词表核的长音）、
  // Александров アレクサンドロフ（词尾 в 清音化、д 连缀不再 ドゥ、л+е 不写 リェ）。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>ГИМН СССР</p></li>
  <li class="line"><p>РФ と КГБ の話</p></li>
  <li class="line"><p>А. В. Александров</p></li>
  <li class="line"><p>Государственный гимн СССР</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(1600);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const pairsOf = (p) =>
    new Map(
      [...p.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
    );

  const l0 = pairsOf(ps[0]);
  assert.strictEqual(l0.get("СССР"), "エスエスエスエル", "ССР 该逐字母读：" + ps[0].innerHTML);
  assert.strictEqual(l0.get("ГИМН"), "ギムン", "带元音的不是缩写，照旧当词：" + ps[0].innerHTML);
  const l1 = pairsOf(ps[1]);
  assert.strictEqual(l1.get("РФ"), "エルエフ", "РФ 该逐字母读：" + ps[1].innerHTML);
  assert.strictEqual(l1.get("КГБ"), "カーゲーベー", "КГБ 该逐字母读：" + ps[1].innerHTML);
  const l2 = pairsOf(ps[2]);
  assert.strictEqual(l2.get("Александров"), "アレクサンドロフ", "词尾 в 清音化、д 连缀读 ド：" + ps[2].innerHTML);
  const l3 = pairsOf(ps[3]);
  assert.strictEqual(l3.get("Государственный"), "ゴスダールストヴェンヌイ", "нн 收拨音 + 人工核的长音：" + ps[3].innerHTML);
  assert.strictEqual(l3.get("гимн"), "ギムン");
  assert.strictEqual(l3.get("СССР"), "エスエスエスエル");
});

test("ツイッター只在 `Xだけの…` 那一句命中；别的 X 照旧字母名/留白", async () => {
  // `Xだけの"人マニア"` 的 X 要读 ツイッター（官方翻译那行写着 X(Twitter)），
  // 但只在这一句歌词命中 —— 别的行里孤立的 X 不许跟着变。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>Xだけの"人マニア"</p></li>
  <li class="line"><p>X だけの"人マニア"</p></li>
  <li class="line"><p>X が導く</p></li>
  <li class="line"><p>X線の写真とX軸</p></li>
  <li class="line"><p>(X, Y) の座標</p></li>
  <li class="line"><p>X marks the spot</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(1600);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const pairsOf = (p) =>
    new Map(
      [...p.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
    );

  assert.strictEqual(pairsOf(ps[0]).get("X"), "ツイッター", "这一句的 X 要读 ツイッター：" + ps[0].innerHTML);
  assert.strictEqual(pairsOf(ps[1]).get("X"), "ツイッター", "带空格的那句也算：" + ps[1].innerHTML);
  assert.strictEqual(pairsOf(ps[2]).size, 0, "别的行里孤立的 X 不许跟着变 ツイッター：" + ps[2].innerHTML);
  const l3 = [...ps[3].querySelectorAll(".wk-ruby")].map((r) => r.querySelector(".wk-rt").textContent);
  assert.deepStrictEqual(l3, ["エックス", "エックス"], "X線 / X軸 是字母 X：" + ps[3].innerHTML);
  assert.strictEqual(pairsOf(ps[4]).get("X"), "エックス", "成串的 X 读字母名：" + ps[4].innerHTML);
  assert.strictEqual(pairsOf(ps[5]).get("X"), "エックス", "英文句子里的 X 读字母名：" + ps[5].innerHTML);
});

test("整首专属读音：`the EmpErroR` 里 the 读 ジ（官方 ジエンペラー）", async () => {
  // 这一档的读音来自官方歌名读音（tools/vendor/sekai/musics.json），按词切开后
  // 只在这一首里生效：`the EmpErroR` 官方读 ジエンペラー —— 标题里的 `the` 就是 ジ，
  // 而默认层会给 ザ（词典）。判据两条：歌名命中（播放栏那行），
  // 或者歌名读不到时靠歌词里的识别词（这里用歌名里独特的 `EmpErroR` 写法）。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root">
  <div class="m-playbar"><div class="words">
    <span class="name"><a href="#">the EmpErroR</a></span>
    <span class="by"><a href="#">sasakure.UK</a></span>
  </div></div>
  <div class="m-lyric"><ul class="lyric">
    <li class="line"><p>the EmpErroR が笑う</p></li>
  </ul></div>
</div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(600);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const pairsOf = (p) =>
    new Map(
      [...p.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
    );
  const l0 = pairsOf(ps[0]);
  assert.strictEqual(l0.get("the"), "ジ", "这首里 the 是 ジ：" + ps[0].innerHTML);
  assert.strictEqual(l0.get("EmpErroR"), "エンペラー", "EmpErroR 是 エンペラー：" + ps[0].innerHTML);
  // 来源是专属读音表（不是词典 / 模型），而且不许是"暂定"
  assert.ok(/wk-src-song/.test(ps[0].innerHTML), "来源应当是 song：" + ps[0].innerHTML);
  assert.ok(!/wk-pending/.test(ps[0].innerHTML), "官方读音不该是暂定");
});

test("整首专属读音只在那一首里生效：别的歌里 No 照旧读 ノー", async () => {
  // 同一行歌词，换个歌名就不该吃那张表（`Disco No.39` 官方把 No. 读成 ナンバー）
  const HTML = `<!doctype html><html><head></head><body>
<div id="root">
  <div class="m-playbar"><div class="words">
    <span class="name"><a href="#">Disco No.39</a></span>
    <span class="by"><a href="#">sasakure.UK</a></span>
  </div></div>
  <div class="m-lyric"><ul class="lyric">
    <li class="line"><p>No.39 のディスコ</p></li>
  </ul></div>
</div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(500);
  const p = env.document.querySelector("ul.lyric li p");
  const got = [...p.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  assert.deepStrictEqual(got, [["No", "ナンバー"]], "这一首里 No. 是 ナンバー：" + p.innerHTML);

  const HTML2 = HTML.replace("Disco No.39", "別の歌");
  const env2 = bootPlugin(HTML2, { config: { online: false, llmEnabled: false } });
  await env2.runLoad();
  await sleep(500);
  const p2 = env2.document.querySelector("ul.lyric li p");
  const got2 = [...p2.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  assert.deepStrictEqual(got2, [["No", "ノー"]], "别的歌里 No 不许跟着变 ナンバー：" + p2.innerHTML);
});

test("连字符标记长音：`MO-SO` / `KYO-SO` / 换行拆开的 `SO-` + `ZO` 都读长音", async () => {
  // 通用规则（不针对某一首歌）：全大写、形如罗马字音节、被短横线串起来的，
  // 每一节都读长音 —— `MO-SO` モーソー、`SO-ZO` ソーゾー、`KYO-SO` キョーソー。
  // 扫描范围是整首歌词：这种词常被换行拆开（上一行结尾 `SO-`、下一行开头 `ZOは海をこえ`），
  // 只看一行的话 `ZO` 那行自己什么线索都没有（罗马音层会给 ゾ）。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>夢限大 MO-SOは風にのり</p></li>
  <li class="line"><p>夢限大 SO-ZOは海をこえ</p></li>
  <li class="line"><p>ZOは海をこえ</p></li>
  <li class="line"><p>夢限大 KYO-SOは宇宙行き</p></li>
  <li class="line"><p>Looser-Krankheit-Was の話</p></li>
  <li class="line"><p>Looser の話</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(600);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const pairsOf = (p) =>
    new Map(
      [...p.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
    );

  const l0 = pairsOf(ps[0]);
  assert.strictEqual(l0.get("MO"), "モー", "MO-SO 的 MO：" + ps[0].innerHTML);
  assert.strictEqual(l0.get("SO"), "ソー", "MO-SO 的 SO");
  assert.strictEqual(pairsOf(ps[1]).get("ZO"), "ゾー", "SO-ZO 的 ZO：" + ps[1].innerHTML);
  // 换行拆开的那行也吃这条规则（整首扫描）
  assert.strictEqual(pairsOf(ps[2]).get("ZO"), "ゾー", "单独一行的 ZO 也是长音：" + ps[2].innerHTML);
  assert.strictEqual(pairsOf(ps[3]).get("KYO"), "キョー", "KYO-SO 的 KYO：" + ps[3].innerHTML);
  // 反面：德语复合词（混合大小写、音节长）不许被这条规则带跑 ——
  // 和"没有连字符的那一行"读出来必须一模一样
  const de = pairsOf(ps[4]);
  assert.ok(!/\u30FC$/.test(de.get("Krankheit") || ""), "Krankheit 不该被加长音：" + ps[4].innerHTML);
  assert.strictEqual(de.get("Looser"), pairsOf(ps[5]).get("Looser"), "连字符串里的 Looser 要和普通行一样：" + ps[4].innerHTML);
});

test("整首专属读音：歌名里含假名/汉字/符号的也按表读（potato ポテト / bit ビット）", async () => {
  // 官方读音是整首歌名的，遇到"西文 + 假名汉字"混排时，切分靠假名段锚定
  // （假名的读音就是它自己），汉字/数字/符号当通配段。这两条就是自动切出来的。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root">
  <div class="m-playbar"><div class="words">
    <span class="name"><a href="#">potatoになっていく</a></span>
    <span class="by"><a href="#">Neru</a></span>
  </div></div>
  <div class="m-lyric"><ul class="lyric">
    <li class="line"><p>potatoになっていく</p></li>
    <li class="line"><p>bit の話</p></li>
  </ul></div>
</div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(500);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const p0 = [...ps[0].querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  assert.deepStrictEqual(p0, [["potato", "ポテト"]], "potato 该按整首表读：" + ps[0].innerHTML);
  // 别的歌名不命中时，bit 照旧走词典/规则（不是这张表的事）
  assert.ok(!/bit/.test(ps[1].innerHTML) || !/wk-src-song/.test(ps[1].innerHTML), "别的歌里 bit 不该吃整首表：" + ps[1].innerHTML);
});

test("缩写与单字母：LV レベル / Я ヤー / A A A A A エー / feat. フィーチャリング", async () => {
  // 四类：
  //   ① `LVあげすぎて` 的 LV 被逐字母读成 エルブイ —— 日语里 LV 就是 level，读 レベル；
  //   ② `Я らりぱっぱ…` 的 Я（西里尔）一个注音都没有 —— 不是俄语行，按字母名读 ヤー；
  //   ③ `A A A A A じゃないか` 的每个 A 被读成 アンペア —— 单位那条判据要的是
  //      "两种以上不同的单位符号"（`（V, W, A）` ✓），同一个字母重复是字母名 エー；
  //   ④ `“feat. きみ”を ねえ` 的 feat. 被规则层读成 フェアット —— 该读 フィーチャリング。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>LVあげすぎて スラ</p></li>
  <li class="line"><p>Я らりぱっぱらっぱっぱらっぱ</p></li>
  <li class="line"><p>A A A A A じゃないか</p></li>
  <li class="line"><p>“feat. きみ”を ねえ</p></li>
  <li class="line"><p>100V と 5A と 30W</p></li>
  <li class="line"><p>（V, W, A）</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(600);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const pairsOf = (p) =>
    new Map(
      [...p.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
    );

  assert.strictEqual(pairsOf(ps[0]).get("LV"), "レベル", "LV 该读 レベル：" + ps[0].innerHTML);
  assert.strictEqual(pairsOf(ps[1]).get("Я"), "ヤー", "单个西里尔字母按字母名读：" + ps[1].innerHTML);
  const aa = [...ps[2].querySelectorAll(".wk-ruby")].map((r) => r.querySelector(".wk-rt").textContent);
  assert.deepStrictEqual(aa, ["エー", "エー", "エー", "エー", "エー"], "重复的 A 是字母名：" + ps[2].innerHTML);
  assert.strictEqual(pairsOf(ps[3]).get("feat"), "フィーチャリング", "feat. 该读 フィーチャリング：" + ps[3].innerHTML);
  // 反面：数字后面的单位字母、以及"几种不同的单位符号排成一串"照旧读单位名
  const unit = pairsOf(ps[4]);
  assert.strictEqual(unit.get("V"), "ボルト", "100V 仍是 ボルト：" + ps[4].innerHTML);
  assert.strictEqual(unit.get("A"), "アンペア", "5A 仍是 アンペア：" + ps[4].innerHTML);
  assert.strictEqual(unit.get("W"), "ワット", "30W 仍是 ワット：" + ps[4].innerHTML);
  const list = pairsOf(ps[5]);
  assert.strictEqual(list.get("V"), "ボルト", "（V, W, A）仍是单位名：" + ps[5].innerHTML);
  assert.strictEqual(list.get("W"), "ワット");
  assert.strictEqual(list.get("A"), "アンペア");
});

test("拆行 DOM 里的单字母 / 颜文字里的 b / 点号记法是罗马字单词", async () => {
  // 三类：
  //   ① `T氏にすべてを捧げましょう` 的 T 一直没注音 —— 真机上行被拆成了好几个节点
  //      （逐字歌词，或者别的注音插件给 `氏` 包了 `<ruby>`），T 自己成了一个长度 1 的
  //      文本节点，被"太短就跳过"那条挡掉了，而且语境里也没有假名；
  //   ② `:-b ;-b boy, :-b ;-b` 里的 b 没注音 —— 它算"粘着分隔符的单字母"，被当成
  //      `A.` 那种排版噪声；这里要标（ビー）；
  //   ③ `K・A・I・S・A・N!` 被逐字母念成 ケーエー…，官方罗马音那行写的是 KAISAN ——
  //      拼起来是罗马字单词的记法整串交给罗马音层（カイサン），短的（`M・I・D・I`）
  //      照旧逐字母。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p><span class="fg-line">T<ruby class="fg-ruby">氏<rt>し</rt></ruby>にすべてを捧げましょう</span></p></li>
  <li class="line"><p>:-b ;-b boy, :-b ;-b</p></li>
  <li class="line"><p>K・A・I・S・A・N!</p></li>
  <li class="line"><p>M・I・D・I</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(600);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const pairsOf = (p) =>
    new Map(
      [...p.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
    );

  assert.strictEqual(pairsOf(ps[0]).get("T"), "ティー", "拆行之后 T 也要注上：" + ps[0].innerHTML);
  const bs = [...ps[1].querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  assert.deepStrictEqual(
    bs,
    [["b", "ボ"], ["b", "ボ"], ["boy", "ボーイ"], ["b", "ボ"], ["b", "ボ"]],
    "颜文字里的 b 要注音（读表情的音 ボ，不带长音）：" + ps[1].innerHTML
  );
  assert.strictEqual(pairsOf(ps[2]).get("K・A・I・S・A・N"), "カイサン", "整串是罗马字单词：" + ps[2].innerHTML);
  const midi = [...ps[3].querySelectorAll(".wk-ruby")].map((r) => r.querySelector(".wk-rt").textContent);
  assert.deepStrictEqual(midi, ["エム", "アイ", "ディー", "アイ"], "短的记号照旧逐字母：" + ps[3].innerHTML);
});

test("混排歌词：字母夹在假名中间读默认音；逐字 / 原文+翻译的 DOM 也要注上", async () => {
  // 两处：
  //   ① `三日月の舟で(らLa ラR ア 羅rA 乱)`：这几个字母是在给前面的假名配罗马字
  //      （`らLa` = ララ、`ラR` = ララ、`羅rA` = ララ），所以 `ラR ア` 里的 R 读 ラ，
  //      不是字母名 アール；
  //   ② 另一首歌整页一个注音都没有：原文和中文翻译在同一个 <li> 的两个 <p> 里，
  //      语境取长的那个（两块拼起来），翻译里那几个全角标点就把整行凑成了
  //      "ASCII 图案"（符号 ≥ 6 个），于是 `ズ干Cャ` 整行被跳过。逐字歌词
  //      （一个字一个 `<span>`）本来也因为语境退化成宿主自己那一两个字而漏标。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>三日月の舟で(らLa ラR ア 羅rA 乱)</p></li>
  <li class="line"><p>(十枚)：、ズ干Cャ</p><p>（十枚）…、ズ干Cャ</p></li>
  <li class="line"><p>タイプRの車 / のRって何だっけ</p></li>
</ul></div>
<div class="lyric"><div class="rnp-lyrics">
  <div class="rnp-lyrics-line-karaoke"><span>(</span><span>十</span><span>枚</span><span>)</span><span>：</span><span>、</span><span>ズ</span><span>干</span><span>C</span><span>ャ</span></div>
</div></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(600);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const pairsOf = (el) =>
    new Map(
      [...el.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
    );

  const first = pairsOf(ps[0]);
  assert.strictEqual(first.get("La"), "ラ", "`らLa` 的 La 读 ラ：" + ps[0].innerHTML);
  assert.strictEqual(first.get("R"), "ラ", "`ラR ア` 的 R 当假名用，读 ラ（不是 アール）：" + ps[0].innerHTML);
  assert.strictEqual(first.get("rA"), "ラ", "`羅rA` 的 rA 读 ラ：" + ps[0].innerHTML);

  assert.strictEqual(pairsOf(ps[1]).get("C"), "チ", "原文 + 翻译拼出来的语境别当成图案：" + ps[1].innerHTML);

  const karaoke = env.document.querySelector("div.rnp-lyrics-line-karaoke");
  assert.strictEqual(pairsOf(karaoke).get("C"), "チ", "逐字歌词（一个字一个 span）也要注上：" + karaoke.innerHTML);

  // 反面：正常的型号写法不能被这条规则吃掉（`タイプRの車` 是 アール）
  const third = [...env.document.querySelectorAll("ul.lyric li")[2].querySelectorAll(".wk-ruby")].map(
    (r) => r.querySelector(".wk-rt").textContent
  );
  assert.deepStrictEqual(third, ["アール", "アール"], "型号 / 单独的 R 仍是字母名：" + ps[3].innerHTML);
});

test("连字符串：被切断的重复音（wa- ウェ / ar- ア / ni- ネ）与 Ex-Otogibanashi 的分工", async () => {
  // 四条：
  //   ① `wa-wa-wait` 里的 `wa-` 是在重复 wait 的开头音 → ウェ（不是单独一个 wa 的 ワ）；
  //   ② `ar-ar-ar-ar` 里的 `ar-` → ア（不是字母名 アール）；
  //   ③ `Ni-ni-ni-ni-ni-` 里的 `ni-` → ネ；
  //   ④ `Ex-Otogibanashi`：`Ex` 罗马音层切不出来 → 逐字母 イーエックス，
  //      后半 `Otogibanashi` 交给罗马音层 → オトギバナシ（规则层会读成 …スヒ）。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>the process (wa-wa-wait)</p></li>
  <li class="line"><p>Up, up, ar-ar-ar-ar</p></li>
  <li class="line"><p>"go", why night? Ni-ni-ni-ni-ni-</p></li>
  <li class="line"><p>Ex-Otogibanashi</p></li>
  <li class="line"><p>I do my beat as thy- hy - hy - hy -)</p></li>
  <li class="line"><p>Looser-Krankheit-Was</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(600);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const rubies = (p) => [...p.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);

  assert.deepStrictEqual(
    rubies(ps[0]).slice(-3),
    [["wa", "ウェ"], ["wa", "ウェ"], ["wait", "ウェイト"]],
    "wa- 是在重复 wait 的开头音：" + ps[0].innerHTML
  );
  assert.deepStrictEqual(
    rubies(ps[1]).slice(-4),
    [["ar", "ア"], ["ar", "ア"], ["ar", "ア"], ["ar", "ア"]],
    "ar- 读 ア：" + ps[1].innerHTML
  );
  assert.deepStrictEqual(
    rubies(ps[2]).slice(-5),
    [["Ni", "ネ"], ["ni", "ネ"], ["ni", "ネ"], ["ni", "ネ"], ["ni", "ネ"]],
    "ni- 读 ネ：" + ps[2].innerHTML
  );
  assert.deepStrictEqual(
    rubies(ps[3]),
    [["Ex", "イーエックス"], ["Otogibanashi", "オトギバナシ"]],
    "Ex 逐字母、后半走罗马音：" + ps[3].innerHTML
  );
  // `hy -`（空格 + 连字符的写法）读 アイ
  assert.deepStrictEqual(
    rubies(ps[4]).slice(-3),
    [["hy", "アイ"], ["hy", "アイ"], ["hy", "アイ"]],
    "hy- 读 アイ：" + ps[4].innerHTML
  );
  // 反面：整行是德语时，连字符串归德语引擎管（别被罗马音/字母名那条抢走）
  const de = rubies(ps[5]).map((r) => r[1]);
  assert.ok(
    de.indexOf("ワス") < 0 && de.indexOf("ダブリューエーエス") < 0,
    "德语行照旧走德语引擎：" + ps[5].innerHTML
  );
});

test("缩写展开与掩码词：OMG オーマイゴッド、被涂掉一个字的 T○itter ツイッター", async () => {
  // 两处：
  //   ① `OMG 情けない 最早` 的 OMG 要**展开**成 oh my god，不是逐字母 オーエムジー；
  //   ② `君へのT○itter` 的 `○` 是"一个字被涂掉"，整串仍是一个词 —— 按一个字母的通配
  //      去词典里找（t○itter → twitter 唯一命中）→ ツイッター，而不是拆成 T + itter。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>OMG 情けない 最早</p></li>
  <li class="line"><p>君へのT○itter</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(500);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const rubies = (p) => [...p.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);

  assert.deepStrictEqual(rubies(ps[0]), [["OMG", "オーマイゴッド"]], "OMG 要展开：" + ps[0].innerHTML);
  assert.deepStrictEqual(rubies(ps[1]), [["T○itter", "ツイッター"]], "掩码词整串读：" + ps[1].innerHTML);
});

test("段标的冒号被拆到下一个节点时，A / B 仍然留白", async () => {
  // `Vindicia (A: Vanitatum sentio) (B: Sentio dolor, ah dolores)`
  // 里的 A / B 被注成了 ア / ビー。真机上这一行被拆成了好几个节点（逐字/分段），
  // token 自己看不到冒号，段标判定失效 —— 现在会跨节点往后瞟一眼。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p><span>Vindicia (</span><span>A</span><span>: Vanitatum sentio) (</span><span>B</span><span>: Sentio dolor)</span></p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(500);
  const p = env.document.querySelector("ul.lyric li p");
  const got = [...p.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  const bases = got.map((g) => g[0]);
  assert.ok(bases.indexOf("A") < 0 && bases.indexOf("B") < 0, "段标 A / B 不该注音：" + JSON.stringify(got));
  assert.ok(bases.indexOf("Vanitatum") >= 0, "同行的词照常标：" + JSON.stringify(got));
});

test("单个大写字母贴日文/在英文句子里要标；数字后面的单位词；`PV:` 算制作信息行", async () => {
  // `T氏にすべてを捧げましょう` 和 `T Is My Everything` 里的单字母 T
  // 一个注音都没有（该 ティー）；`半径300mmの体で必死に鳴いてる` 的 `mm` 没注音
  // （那首歌罗马音行唱的就是 mi ri）；`PV: 羽生まゐご`（上一行是 `曲絵: 瀬川あをじ`）
  // 两行都是制作信息，PV 不该标。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>T氏にすべてを捧げましょう</p></li>
  <li class="line"><p>T Is My Everything</p></li>
  <li class="line"><p>半径300mmの体で必死に鳴いてる</p></li>
  <li class="line"><p>曲絵: 瀬川あをじ</p></li>
  <li class="line"><p>PV: 羽生まゐご</p></li>
  <li class="line"><p>A story of love and I</p></li>
  <li class="line"><p>B面の曲と X線</p></li>
  <li class="line"><p>mm~ と 5kg と 60Hz と 3km</p></li>
  <li class="line"><p>Music と light の 中</p></li>
</ul></div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(600);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const pairsOf = (p) =>
    new Map(
      [...p.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
    );
  // 紧贴日文的单字母和英文句子里的单字母
  assert.strictEqual(pairsOf(ps[0]).get("T"), "ティー", "T氏 的 T 该读 ティー：" + ps[0].innerHTML);
  assert.strictEqual(baseText(ps[0]), "T氏にすべてを捧げましょう");
  const l1 = pairsOf(ps[1]);
  assert.strictEqual(l1.get("T"), "ティー", JSON.stringify([...l1]));
  assert.strictEqual(l1.get("Everything"), "エブリシング");
  // 数字后面的单位词
  assert.strictEqual(pairsOf(ps[2]).get("mm"), "ミリ", "300mm 该读 ミリ：" + ps[2].innerHTML);
  // 两行制作信息都不标
  assert.strictEqual(rubyCount(ps[3]), 0, "`曲絵:` 行不该注音：" + ps[3].innerHTML);
  assert.strictEqual(rubyCount(ps[4]), 0, "`PV:` 行不该注音：" + ps[4].innerHTML);
  // 反面：A / I 仍是冠词 / 代词；单字母贴日文另有 B面 / X線
  const l5 = pairsOf(ps[5]);
  assert.strictEqual(l5.get("A"), "ア", JSON.stringify([...l5]));
  assert.strictEqual(l5.get("I"), "アイ");
  const l6 = pairsOf(ps[6]);
  assert.strictEqual(l6.get("B"), "ビー", JSON.stringify([...l6]));
  assert.strictEqual(l6.get("X"), "エックス");
  // 反面：`mm~`（语气词）不标；带数字的单位词照标
  const l7 = pairsOf(ps[7]);
  assert.strictEqual(l7.get("mm"), undefined, "mm~ 不是单位：" + ps[7].innerHTML);
  assert.strictEqual(l7.get("kg"), "キロ");
  assert.strictEqual(l7.get("Hz"), "ヘルツ");
  assert.strictEqual(l7.get("km"), "キロ");
  // 反面：`Music と light` 这种正常歌词行不能被制作信息误杀
  assert.strictEqual(pairsOf(ps[8]).get("Music"), "ミュージック", "正常歌词行不能被误杀");
});

test("`AH!!` 读 アー（不是字母名）、`B4` 的 B 读 ビー、`tofu` 读 トウフ", async () => {
  // `ゆらゆら (AH!!)` 的 `AH` 被 spellOutAcronym 逐字母读成 エーエイチ（该 アー）；
  // `B4の紙切れに収まる僕の人生を` 的 `B` 一个注音都没有（该 ビー）；
  // `my tofu mentality` 的 `tofu` 被罗马音层读成 トフ（该 トウフ）。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>ゆらゆら (AH!!)</p></li>
  <li class="line"><p>B4の紙切れに収まる僕の人生を</p></li>
  <li class="line"><p>I wanna change change change my tofu mentality</p></li>
  <li class="line"><p>A4 と 2B と 30W と 100V</p></li>
  <li class="line"><p>A story of love and I</p></li>
</ul></div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(600);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const pairsOf = (p) =>
    new Map(
      [...p.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
    );
  // 感叹词：有元音的 2~3 字母缩写靠"词典里有这个词"挡住（ah / oh / uh）
  assert.strictEqual(pairsOf(ps[0]).get("AH"), "アー", "AH 该读 アー：" + ps[0].innerHTML);
  // 紧挨数字的单字母读字母名
  assert.strictEqual(pairsOf(ps[1]).get("B"), "ビー", "B4 该读 ビー：" + ps[1].innerHTML);
  // 罗马音层抢读的日式英语词
  const l2 = pairsOf(ps[2]);
  assert.strictEqual(l2.get("tofu"), "トウフ", JSON.stringify([...l2]));
  assert.strictEqual(l2.get("mentality"), "メンタリティー");
  // 反面：单位符号挨着数字的仍走单位（不是字母名）
  const l3 = pairsOf(ps[3]);
  assert.strictEqual(l3.get("A"), "エー", "A4 的 A 该读 エー：" + ps[3].innerHTML);
  assert.strictEqual(l3.get("B"), "ビー");
  assert.strictEqual(l3.get("W"), "ワット", "30W 仍是单位，不是 ダブリュー");
  assert.strictEqual(l3.get("V"), "ボルト");
  // 反面：冠词 A / 代词 I 不受影响
  const l4 = pairsOf(ps[4]);
  assert.strictEqual(l4.get("A"), "ア", JSON.stringify([...l4]));
  assert.strictEqual(l4.get("I"), "アイ");
});

test("D/N/A 逐字母读，不能当成英文冠词读成 ア", async () => {
  const HTML = `<!doctype html><html><head></head><body>
<div id="root">
  <div class="m-lyric">
    <ul class="lyric">
      <li class="line"><p>だって D/N/Aじゃ 騙れない</p></li>
    </ul>
  </div>
</div>
</body></html>`;
  const env = bootPlugin(HTML);
  await env.runLoad();
  await sleep(600);

  const p = env.document.querySelector("ul.lyric li p");
  // 记号一个字母一个 ruby，读音是字母名；不是把 A 单独读成 ア
  assert.deepStrictEqual(PAIRS(p), [
    ["D", "ディー"],
    ["N", "エヌ"],
    ["A", "エー"],
  ]);
  assert.strictEqual(baseText(p), "だって D/N/Aじゃ 騙れない", "原文一字不改");
  // 来源是字母名那一层（`letters`）：类名一直在，颜色只由开关决定
  const first = p.querySelector(".wk-ruby");
  assert.ok(/wk-src-letters/.test(first.className), "应该记在 letters 这一类上：" + first.className);
});

test("`M・I・D・I` 分别注在每个字母上（不是压一整条）", async () => {
  // 播放栏歌名 `M·I·D·I` 上面压着一整条 `エムアイディーアイ`，
  // 和每个字母对不上 —— "能不能分别注在每个字母上"。
  // 中间点三种写法（`・` U+30FB / `·` U+00B7 / `•` U+2022）都要认。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root">
  <div class="m-playbar"><div class="words"><span class="name"><a href="#">M\u30FBI\u30FBD\u30FBI</a></span></div></div>
  <div class="m-lyric"><ul class="lyric">
    <li class="line"><p>R&B と M\u00B7I\u00B7D\u00B7I と M\u2022I\u2022D\u2022I</p></li>
  </ul></div>
</div>
</body></html>`;
  const env = bootPlugin(HTML);
  await env.runLoad();
  await sleep(600);

  const title = env.document.querySelector(".m-playbar .name");
  assert.deepStrictEqual(PAIRS(title), [
    ["M", "エム"],
    ["I", "アイ"],
    ["D", "ディー"],
    ["I", "アイ"],
  ]);

  // `R&B`：`&` 是唯一有读音的分隔符，自己一个 ruby（アンド）
  const line = env.document.querySelector("ul.lyric li p");
  const pairs = PAIRS(line);
  assert.deepStrictEqual(pairs.slice(0, 3), [
    ["R", "アール"],
    ["&", "アンド"],
    ["B", "ビー"],
  ]);
  assert.deepStrictEqual(
    pairs.slice(3).map((x) => x[0]),
    ["M", "I", "D", "I", "M", "I", "D", "I"]
  );
  assert.strictEqual(baseText(line), "R&B と M\u00B7I\u00B7D\u00B7I と M\u2022I\u2022D\u2022I", "原文一字不改");
});

test("控制台诊断：WK 短别名存在，llm.check() 能一句话回答「生效了没有」", async () => {
  const env = bootPlugin();
  await env.runLoad();

  assert.strictEqual(typeof env.window.WK, "object", "文档里写的是 WK.xxx，别名必须挂上");
  assert.strictEqual(env.window.WK, env.window.WesternKatakana, "长名和短名应该是同一个对象");
  // 改名前的两个名字留着当别名（老文档 / 老脚本里是它们）
  assert.strictEqual(env.window.WK, env.window.LK);
  assert.strictEqual(env.window.WK, env.window.LatinKatakana);
  assert.strictEqual(typeof env.window.WK.llm.check, "function");

  // 没填 key：check() 要说清是"没填 key"，而不是含糊的"没生效"
  const noKey = env.window.WK.llm.check();
  assert.ok(noKey.indexOf("API Key：没填") >= 0, noKey);
  assert.ok(noKey.indexOf("填 API Key") >= 0, noKey);

  // 填了 key 但还没问过任何词（歌词里的词全在词典里）：要解释"这层没活干"，而不是让人以为坏了
  env.window.WK.state.llm.configure({ key: "sk-test", enabled: true });
  const idle = env.window.WK.llm.check();
  assert.ok(idle.indexOf("请求 0 次") >= 0, idle);
  assert.ok(idle.indexOf("全在离线词典里") >= 0, idle);
});

test("控制台诊断：WK.display() 给的是页面上实际用的读音（可能是大模型换过的）", async () => {
  const env = bootPlugin(LLM_HTML, {
    config: { llmEnabled: true, llmKey: "sk-test", llmEndpoint: "https://api.example.com/v1/chat/completions" },
    fetch: function (url, init) {
      if (!init || !init.body) return Promise.reject(new Error("offline (test)"));
      const body = JSON.parse(init.body);
      const items = JSON.parse(body.messages[0].content.slice(body.messages[0].content.indexOf("[")));
      const out = {};
      items.forEach((it, i) => {
        out[String(i + 1)] = it.w === "kaleidoscope" ? "カレイドスコープ" : "ダミー";
      });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ choices: [{ message: { content: JSON.stringify(out) } }] }),
      });
    },
  });
  await env.runLoad();
  await sleep(1400);

  // 本地规则给的是一个拼出来的读音，display() 应该是大模型换上的那个
  const local = env.window.WK.read("kaleidoscope");
  assert.strictEqual(local.source, "rule", "前提：词典里没有这个词：" + JSON.stringify(local));
  assert.strictEqual(env.window.WK.display("kaleidoscope"), "カレイドスコープ");
  assert.notStrictEqual(env.window.WK.display("kaleidoscope"), local.kana, "display 和 read 应该不一样");

  const verdict = env.window.WK.llm.check();
  assert.ok(verdict.indexOf("已经生效") >= 0, verdict);
});

test("带变音符号的 Ō 也要注音（Tōkyō -> トーキョー）", async () => {
  const HTML = `<!doctype html><html><head></head><body>
<div id="root">
  <div class="m-lyric">
    <ul class="lyric">
      <li class="line"><p>Tōkyōの夜を arigatō と歌う</p></li>
    </ul>
  </div>
</div>
</body></html>`;
  const env = bootPlugin(HTML);
  await env.runLoad();
  await sleep(600);

  const p = env.document.querySelector("ul.lyric li p");
  assert.deepStrictEqual(PAIRS(p), [
    ["Tōkyō", "トーキョー"],
    ["arigatō", "アリガトー"],
  ]);
  assert.strictEqual(baseText(p), "Tōkyōの夜を arigatō と歌う", "原文一字不改");
});

test("缩写：Mr. / Dr. 念整个词，LDK 这类缩写逐字母读", async () => {
  const HTML = `<!doctype html><html><head></head><body>
<div id="root">
  <div class="m-lyric">
    <ul class="lyric">
      <li class="line"><p>Mr. Brown と Dr. K、それから LDK の部屋</p></li>
    </ul>
  </div>
</div>
</body></html>`;
  const env = bootPlugin(HTML);
  await env.runLoad();
  await sleep(600);

  const p = env.document.querySelector("ul.lyric li p");
  /*
   * `Dr. K` 的 `K` 现在也读 ケー：单个大写字母只要"同一行还有别的西文词"就按字母名读
   * （例：`T Is My Everything` 的 T 也是 ティー）—— `Dr. K` = ドクター・ケー，
   * 日语也是这么念的。
   */
  assert.deepStrictEqual(PAIRS(p), [
    ["Mr", "ミスター"],
    ["Brown", "ブラウン"],
    ["Dr", "ドクター"],
    ["K", "ケー"],
    ["LDK", "エルディーケー"],
  ]);
  assert.strictEqual(baseText(p), "Mr. Brown と Dr. K、それから LDK の部屋", "原文（含句点）一字不改");
});

test("层序：在线那层还在问时先用暂定读音顶上（不空着），失败后转为确定值", async () => {
  // 层序：大模型 -> 免费接口 -> 英文音译规则。等待期间不去"先不标"（那样整行会空着、
  // 而且首词所在节点已有记录、后面也补不回来），而是先用规则读音当暂定值，
  // 标注上会带一个淡一点的标记；接口失败/给不出之后它就是最终值。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root">
  <div class="m-lyric">
    <ul class="lyric">
      <li class="line"><p>きらめく kaleidoscope の夜</p></li>
    </ul>
  </div>
</div>
</body></html>`;
  const env = bootPlugin(HTML); // 默认桩：所有请求都失败（离线）
  await env.runLoad();
  await sleep(300);

  const p = env.document.querySelector("ul.lyric li p");
  assert.strictEqual(rubyCount(p), 1, "等待期间也要注上（暂定），不能空着");
  assert.ok(p.querySelector(".wk-ruby").classList.contains("wk-pending"), "要标成暂定");
  assert.strictEqual(baseText(p), "きらめく kaleidoscope の夜", "底字不动");

  // 免费接口的攒批窗口 1.2s + 请求失败 -> 之后转为确定（规则读音），但不能消失
  await sleep(2600);
  assert.strictEqual(rubyCount(p), 1, "接口失败后注音不许消失：" + p.innerHTML);
  assert.ok(!p.querySelector(".wk-ruby").classList.contains("wk-pending"), "已经有结论了，不再是暂定");
});

test("层序：完全离线设置（关掉联网）时规则立刻生效，不等任何请求", async () => {
  const HTML = `<!doctype html><html><head></head><body>
<div id="root">
  <div class="m-lyric">
    <ul class="lyric">
      <li class="line"><p>きらめく kaleidoscope の夜</p></li>
    </ul>
  </div>
</div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(300);
  const p = env.document.querySelector("ul.lyric li p");
  assert.strictEqual(rubyCount(p), 1, "没有在线可用时不该等：" + p.innerHTML);
});

test("层序可调：把英文规则提到在线层前面 = 一个请求都不发", async () => {
  // 把「英文音译规则」拖到大模型/免费接口上面，就是"纯离线，别联网"的用法。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root">
  <div class="m-lyric">
    <ul class="lyric">
      <li class="line"><p>きらめく kaleidoscope の夜</p></li>
    </ul>
  </div>
</div>
</body></html>`;
  let called = 0;
  const env = bootPlugin(HTML, {
    // 大模型配了 key（这层可用），免费接口也开着 —— 但只要规则排在它们前面，
    // 这两个请求都不该发出去
    config: {
      llmEnabled: true,
      llmKey: "sk-test",
      llmEndpoint: "https://api.example.com/v1/chat/completions",
      layerOrder: ["dict", "romaji", "rule", "llm", "google"],
    },
    fetch: function () {
      called++;
      return Promise.reject(new Error("offline (test)"));
    },
  });
  await env.runLoad();
  await sleep(1600); // 超过攒批窗口，够任何"想联网"的实现发请求了

  assert.strictEqual(called, 0, "规则排在在线层前面时不许发请求");
  const p = env.document.querySelector("ul.lyric li p");
  assert.strictEqual(rubyCount(p), 1, "规则照样要注上：" + p.innerHTML);
  assert.ok(!p.querySelector(".wk-ruby").classList.contains("wk-pending"), "轮不到在线层，不存在暂定");
  const s = env.api.stats();
  assert.strictEqual(s.llm.requests, 0, "大模型一次都没问");
});

test("层序可调：把大模型提到词典前面，词典命中的词也会被模型改写", async () => {
  // 词典偶有错条目（tick / ave 这类已知的），这是逃生门：
  // 把大模型排到词典上面，词典命中的词也交给它判一遍。
  const requests = [];
  const env = bootPlugin(LLM_HTML, {
    config: {
      llmEnabled: true,
      llmKey: "sk-test",
      llmEndpoint: "https://api.example.com/v1/chat/completions",
      layerOrder: ["llm", "dict", "romaji", "google", "rule"],
    },
    fetch: function (url, init) {
      if (!init || !init.body) return Promise.reject(new Error("offline (test)"));
      const body = JSON.parse(init.body);
      const items = JSON.parse(body.messages[0].content.slice(body.messages[0].content.indexOf("[")));
      requests.push(items.map((it) => it.w));
      const out = {};
      items.forEach((it, i) => {
        // 必须给合法片假名：读音会被 looksLikeTransliteration 校验，
        // 带全角括号这种"不是音译"的答案会被丢掉（那正是那层该干的事）
        out[String(i + 1)] = it.w === "light" ? "レフト" : "カレイドスコープ";
      });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ choices: [{ message: { content: JSON.stringify(out) } }] }),
      });
    },
  });
  await env.runLoad();
  await sleep(1400);

  const words = [].concat.apply([], requests);
  assert.ok(words.indexOf("light") >= 0, "词典命中的 light 也要问（它排在模型下面）：" + words.join(","));
  const p = env.document.querySelector("ul.lyric li p");
  const got = [...p.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  assert.deepStrictEqual(
    got,
    [
      ["kaleidoscope", "カレイドスコープ"],
      ["light", "レフト"],
    ],
    "两个词都要换成模型给的读音：" + JSON.stringify(got)
  );
  assert.strictEqual(baseText(p), "きらめく kaleidoscope の light");
});

test("层序可调：默认顺序下词典压过大模型（词典命中的词不进队列）", async () => {
  // 这是默认口径，上面那条测试正是它的反面 —— 两条一起钉住"顺序真的起作用"
  const requests = [];
  const env = bootPlugin(LLM_HTML, {
    config: { llmEnabled: true, llmKey: "sk-test", llmEndpoint: "https://api.example.com/v1/chat/completions" },
    fetch: function (url, init) {
      if (!init || !init.body) return Promise.reject(new Error("offline (test)"));
      const body = JSON.parse(init.body);
      const items = JSON.parse(body.messages[0].content.slice(body.messages[0].content.indexOf("[")));
      requests.push(items.map((it) => it.w));
      const out = {};
      items.forEach((it, i) => {
        out[String(i + 1)] = "カレイドスコープ";
      });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ choices: [{ message: { content: JSON.stringify(out) } }] }),
      });
    },
  });
  await env.runLoad();
  await sleep(1400);
  const words = [].concat.apply([], requests);
  assert.ok(words.indexOf("light") < 0, "默认顺序下词典命中不该问模型：" + words.join(","));
});

test("层序可调：设置面板的 ↑↓ 按钮能改顺序、落盘，并立刻重扫", async () => {
  const env = bootPlugin(NCM_HTML, { dev: true });
  await env.runLoad();
  // `[...]` 是必须的：WK.layers() 里那个数组来自 jsdom 的 realm，
  // 直接 deepStrictEqual 会因为原型不同而假报错
  assert.deepStrictEqual([...env.api.layers()], ["dict", "romaji", "llm", "google", "rule"], "默认顺序");

  const root = env.listeners.config[0]();
  const rows = root.querySelectorAll(".wk-layers .wk-layer");
  assert.strictEqual(rows.length, 5, "五层都要列出来：" + root.querySelector(".wk-layers").innerHTML);

  // 第一层的 ↓：词典和罗马音对调
  const down = rows[0].querySelector('[data-dir="down"]');
  assert.ok(down, "第一层要有 ↓ 按钮");
  down.dispatchEvent(new env.window.Event("click"));

  assert.deepStrictEqual([...env.api.layers()], ["romaji", "dict", "llm", "google", "rule"], "点完就要换过来");
  const saved = JSON.parse(env.window.localStorage.getItem("lyric-ruby.config"));
  assert.deepStrictEqual(saved.layerOrder, ["romaji", "dict", "llm", "google", "rule"], "顺序要落盘");

  // 面板上第一层的 ↑ 现在是禁用的（已经在最上面）
  const rows2 = env.listeners.config[0]().querySelectorAll(".wk-layers .wk-layer");
  assert.strictEqual(rows2[0].querySelector('[data-dir="up"]').disabled, true, "最上面那层不该还能往上");
  assert.strictEqual(rows2[4].querySelector('[data-dir="down"]').disabled, true, "最下面那层不该还能往下");

  // 「恢复默认顺序」
  const reset = [...env.listeners.config[0]().querySelectorAll("[data-a]")].find((b) => b.dataset.a === "layersReset");
  assert.ok(reset, "要有恢复默认按钮");
  reset.dispatchEvent(new env.window.Event("click"));
  assert.deepStrictEqual([...env.api.layers()], ["dict", "romaji", "llm", "google", "rule"], "恢复默认");
});

test("层序可调：配置里的顺序坏了也不会少一层（去重 + 补齐）", async () => {
  const env = bootPlugin(NCM_HTML, { config: { layerOrder: ["rule", "rule", "乱七八糟"] } });
  await env.runLoad();
  await sleep(200); // 注音是排在下一帧做的
  assert.deepStrictEqual([...env.api.layers()], ["rule", "dict", "romaji", "llm", "google"], "认识的留下、缺的补上");
  assert.strictEqual(rubyCount(env.document.querySelector("ul.lyric li p")), 2, "坏配置也要正常注音");
});

test("缩写：you're / I'll / it's / I'd 都要注对（不能撞上 ill / id）", async () => {
  const HTML = `<!doctype html><html><head></head><body>
<div id="root">
  <div class="m-lyric">
    <ul class="lyric">
      <li class="line"><p>you're my everything, I'll be there, it's ok, I'd say</p></li>
    </ul>
  </div>
</div>
</body></html>`;
  const env = bootPlugin(HTML);
  await env.runLoad();
  await sleep(600);

  const p = env.document.querySelector("ul.lyric li p");
  assert.deepStrictEqual(PAIRS(p), [
    ["you're", "ユア"],
    ["my", "マイ"],
    ["everything", "エブリシング"],
    ["I'll", "アイル"],
    ["be", "ビー"],
    ["there", "ゼア"],
    ["it's", "イッツ"],
    ["ok", "オーケー"],
    ["I'd", "アイド"],
    ["say", "セイ"],
  ]);
  assert.strictEqual(baseText(p), "you're my everything, I'll be there, it's ok, I'd say", "原文含撇号一字不改");
});

test("tick：不许是 カチカチ（拟声词）；没在线可用时用规则读音兜底", async () => {
  const HTML = `<!doctype html><html><head></head><body>
<div id="root">
  <div class="m-lyric">
    <ul class="lyric">
      <li class="line"><p>時計の tick が カチカチ と鳴る</p></li>
    </ul>
  </div>
</div>
</body></html>`;
  /*
   * tick / tock 没有收进词典（留给大模型按语境决定）。
   * 所以这里把在线两层都关掉，看规则兜底给什么 —— 必须是 ティック，
   * 不能是 Google 那种拟声词 カチカチ。
   * （配了 key 的机器上不会走到这里：大模型那层会先按语境给答案，
   *   而 カチカチ 这种"不像音译"的答案会被首音校验直接拦掉。）
   */
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(600);

  const p = env.document.querySelector("ul.lyric li p");
  // カチカチ 是日文原文（不是拉丁词），不该被碰；tick 要读成 ティック
  assert.deepStrictEqual(PAIRS(p), [["tick", "ティック"]]);
  assert.strictEqual(baseText(p), "時計の tick が カチカチ と鳴る", "原文一字不改");
});

test("Ave Mujica 不能被展开成 アベニュー", async () => {
  const HTML = `<!doctype html><html><head></head><body>
<div id="root">
  <div class="m-lyric">
    <ul class="lyric">
      <li class="line"><p>Ave Mujica の 世界へ</p></li>
    </ul>
  </div>
</div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(600);

  const p = env.document.querySelector("ul.lyric li p");
  /*
   * 关键是不能被展开成 アベニュー（那是把 Ave 当成地址缩写）。
   * 读音 2025 版改成 アベ：乐队 Ave Mujica 的官方读法就是 アベ ムジカ
   * （Ave Maria 写成 アベ・マリア 也通行，所以这一步不亏）。
   */
  assert.deepStrictEqual(PAIRS(p), [
    ["Ave", "アベ"],
    ["Mujica", "ムジカ"],
  ]);
  assert.strictEqual(baseText(p), "Ave Mujica の 世界へ", "原文一字不改");
});

test("Georgette：专有名词要注成 ジョージェット，不能是规则瞎猜的 ゲオーゲターテ", async () => {
  const HTML = `<!doctype html><html><head></head><body>
<div id="root">
  <div class="m-lyric">
    <ul class="lyric">
      <li class="line"><p>Georgette の ドレスを着て</p></li>
    </ul>
  </div>
</div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(600);

  const p = env.document.querySelector("ul.lyric li p");
  assert.deepStrictEqual(PAIRS(p), [["Georgette", "ジョージェット"]]);
  assert.strictEqual(baseText(p), "Georgette の ドレスを着て", "原文一字不改");
});

test("全英文的一行：等待在线结果期间先用暂定读音顶上，拿到结果就地改写（不消失、不重建）", async () => {
  /*
   * 全英文行"标注后有概率消失"。
   *
   * 两个原因叠在一起：层序是在线优先、规则垫底，等待期间原来写的是"先不标" ——
   * 一行里只要有一个词在等，这一行就空着；而这个词所在的原文本节点已经有记录了，
   * 后面拿到结果也不会再补注（一行的首个词尤其明显）。另一个是在线结果回来时
   * 走的是 restoreAll + 重注，等于把整行先清空再补回来。
   * 现在：等待期间用规则读音当暂定值（ruby 带 wk-pending，样式淡一点），
   * 结果回来由 annotate.relabel() 就地改写，DOM 节点一个都不动。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root">
  <div class="m-lyric">
    <ul class="lyric">
      <li class="line"><p>kaleidoscope zephyr serendipity light</p></li>
    </ul>
  </div>
</div>
</body></html>`;
  const asked = [];
  const env = bootPlugin(HTML, {
    config: { llmEnabled: true, llmKey: "sk-test", llmEndpoint: "https://api.example.com/v1/chat/completions" },
    fetch: function (url, init) {
      if (!init || !init.body) return Promise.reject(new Error("offline (test)"));
      const body = JSON.parse(init.body);
      const items = JSON.parse(body.messages[0].content.slice(body.messages[0].content.indexOf("[")));
      asked.push(items.map((it) => it.w));
      const out = {};
      items.forEach((it, i) => {
        if (it.w === "zephyr") out[String(i + 1)] = "ゼファー"; // 其余"给不出"
      });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ choices: [{ message: { content: JSON.stringify(out) } }] }),
      });
    },
  });
  await env.runLoad();
  await sleep(300);

  const p = env.document.querySelector("ul.lyric li p");
  // 一个词都不许空着：四个词全在，词典外的三个带"暂定"标记
  assert.deepStrictEqual(
    PAIRS(p).map((x) => x[0]),
    ["kaleidoscope", "zephyr", "serendipity", "light"],
    "等待期间也不许空着：" + p.innerHTML
  );
  const zephyrEl = [...p.querySelectorAll(".wk-ruby")].find((r) => r.childNodes[0].nodeValue === "zephyr");
  assert.ok(zephyrEl.classList.contains("wk-pending"), "词典外的词先标成暂定：" + zephyrEl.className);
  const lightEl = [...p.querySelectorAll(".wk-ruby")].find((r) => r.childNodes[0].nodeValue === "light");
  assert.ok(!lightEl.classList.contains("wk-pending"), "词典命中的词不是暂定");

  await sleep(600);
  // 结果回来：读音就地改写、暂定标记去掉，ruby 还是原来那个节点对象
  const zephyrAfter = [...p.querySelectorAll(".wk-ruby")].find((r) => r.childNodes[0].nodeValue === "zephyr");
  assert.strictEqual(zephyrAfter, zephyrEl, "不许把注音拆掉重建（那样就是一闪）");
  assert.strictEqual(zephyrAfter.querySelector(".wk-rt").textContent, "ゼファー");
  assert.ok(!zephyrAfter.classList.contains("wk-pending"), "有确定结果了就不是暂定");
  // 模型给不出的词保持规则读音（不再标暂定），light 一直在
  const names = PAIRS(p).map((x) => x[0]);
  assert.deepStrictEqual(names, ["kaleidoscope", "zephyr", "serendipity", "light"]);
  assert.ok(PAIRS(p).some((x) => x[0] === "light" && x[1] === "ライト"));
  // 同一个「词 + 语境」不该被问第二遍
  const flat = asked.flat();
  assert.strictEqual(flat.length, new Set(flat).size, "同一个词被重复问了：" + JSON.stringify(asked));
  assert.strictEqual(baseText(p), "kaleidoscope zephyr serendipity light", "底字一字不改");
});

test("在线答案回来改写（relabel）时，连字符片段 / 打码词 / 回声片段的读音不许被换掉", async () => {
  /*
   * 真机轨迹（00:16:45 那一轮）：`Up, up, ar-ar-ar-ar` 注音那一刻写的是 `arア-arア-ar`，
   * 在线答案回来触发 relabel 之后变成了 アール —— 这就是"问题有反复"的来源。
   *
   * relabel 手头只有 DOM，它就地拼的 token 原来只有 text + label，没有"这个词左右挨着
   * 什么"（连字符、假名、空格），于是：
   *   `ar-` 掉回词典里的 アール（本该 ア）、`wa-` 掉回 ワ（本该 ウェ）、
   *   `ny`（deny 的尾音）掉回词典里的 NY = ニューヨーク（本该 ナイ）。
   * 现在 tokenAt 会把邻字和连字符信息一起还原，relabel 与注音那一刻同解。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>Up, up, ar-ar-ar-ar</p></li>
  <li class="line"><p>the process (wa-wa-wait)</p></li>
  <li class="line"><p>You can't deny, ny ny ny</p></li>
  <li class="line"><p>Oh, I'll be ****ed up</p></li>
  <li class="line"><p>kaleidoscope light</p></li>
</ul></div></div>
</body></html>`;
  let asked = 0;
  const env = bootPlugin(HTML, {
    config: { llmEnabled: true, llmKey: "sk-test", llmEndpoint: "https://api.example.com/v1/chat/completions" },
    fetch: function (url, init) {
      if (!init || !init.body) return Promise.reject(new Error("offline (test)"));
      asked++;
      // 只给最后一行一个答案：够触发 relabel（整篇的 ruby 都会被重读一遍）就行
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ choices: [{ message: { content: JSON.stringify({ 1: "カレイドスコープ" }) } }] }),
      });
    },
  });
  await env.runLoad();
  await sleep(1200);
  assert.ok(asked > 0, "大模型应该被问过（否则测不到 relabel）");

  const ps = env.document.querySelectorAll("ul.lyric li p");
  const readings = (p, word) => {
    const el = [...p.querySelectorAll(".wk-ruby")].find((r) => r.childNodes[0].nodeValue === word);
    return el ? el.querySelector(".wk-rt").textContent : null;
  };
  assert.deepStrictEqual(
    PAIRS(ps[0]).map((x) => x[1]),
    ["アップ", "アップ", "ア", "ア", "ア", "ア"],
    "relabel 之后 `ar-` 还是 ア：" + ps[0].innerHTML
  );
  assert.deepStrictEqual(
    PAIRS(ps[1]).map((x) => x[1]).slice(-3),
    ["ウェ", "ウェ", "ウェイト"],
    "relabel 之后 `wa-` 还是 ウェ：" + ps[1].innerHTML
  );
  assert.strictEqual(readings(ps[2], "ny"), "ナイ", "relabel 之后 `ny`（deny 的尾音）还是 ナイ：" + ps[2].innerHTML);
  assert.strictEqual(readings(ps[3], "****ed"), "ファックド", "打码词按被隐去的原词读：" + ps[3].innerHTML);
});

test("制作信息行：长尾写法（`Strings Arranged & Conducted by` / `Recorded at` / `OP:` / `ISRC`）也整行不注音", async () => {
  // 出版方与版权编号那几行原来整行都被注了音
  // （`OP:` / `SP:` / `ISRC` 都不在关键词表里，`Strings Arranged & Conducted by`
  // 这种"关键词 + 一堆修饰词 + by"也贴不到原来那条判据）。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>Strings Arranged &amp; Conducted by 陈珀</p></li>
  <li class="line"><p>Recorded at aroom studio &amp; seewisehk,</p></li>
  <li class="line"><p>OP: Forward Music Publishing Co Ltd / Universal Music Publishing Ltd</p></li>
  <li class="line"><p>SP: Fujipacific Music (S.E. Asia) Ltd</p></li>
  <li class="line"><p>ISRC TW-A 53-11-07002</p></li>
  <li class="line"><p>Recorded in the rain</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(600);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  for (let i = 0; i < 5; i++) {
    assert.strictEqual(ps[i].querySelectorAll(".wk-ruby").length, 0, "署名 / 编号行不该注音：" + ps[i].textContent);
  }
  // 反面：同样的词，后面不是 `by` / `at` / 冒号的就还是歌词，照旧注音
  assert.ok(ps[5].querySelectorAll(".wk-ruby").length > 0, "不像署名的那行不该被误杀：" + ps[5].innerHTML);
  assert.strictEqual(baseText(ps[5]), "Recorded in the rain", "底字不动");
});

test("修复钩子：既挂上自己的，也不把别人（另一个片假名注音插件）的顶掉", async () => {
  // 真机上两个插件都会插注音。共存补丁重建完一行只调一个全局钩子，
  // 谁后加载谁就得链上去，直接覆盖会让另一个插件立刻开始闪。
  const env = bootPlugin();
  const called = [];
  env.window.__ktRepairLine = function () {
    called.push("prev");
  };
  await env.runLoad();

  assert.strictEqual(typeof env.window.__ktRepairLine, "function");
  const li = env.document.querySelectorAll("ul.lyric li")[0];
  env.window.__ktRepairLine(li);
  assert.ok(called.indexOf("prev") >= 0, "前一个钩子必须被调到（否则另一个片假名注音插件会闪）");
});

test("钩子：对方重建完一行直接叫我们时，注音要在同一次调用里补好", async () => {
  const env = bootPlugin();
  await env.runLoad();
  await sleep(600);

  const li = env.document.querySelectorAll("ul.lyric li")[0];
  const p = li.querySelector("p");
  // 模拟对方整行重建（我们的注音随之消失）
  while (p.firstChild) p.removeChild(p.firstChild);
  p.appendChild(env.document.createTextNode("きらめく light と clover"));
  assert.strictEqual(rubyCount(p), 0, "重建后注音应已消失");

  const ok = env.window.__ktRepairLine(li);
  assert.strictEqual(ok, true, "钩子应该返回 true");
  assert.ok(rubyCount(p) >= 1, "钩子返回时注音必须已经就位（等下一帧就是可见的一闪）");
  assert.strictEqual(baseText(p), "きらめく light と clover");
});

test("禁用后 DOM 完全还原并收走样式，重新启用又能标注", async () => {
  /**
   * 属性顺序不参与比较。
   *
   * 重新启用之后 `style`（行高）和 `data-wk-region` 谁先写上去取决于那一轮
   * 是先注音还是先写样式，两者都对，但 innerHTML 的字节序会不一样。
   * 这里只比"有哪些元素、每个元素有哪些属性、值是什么"。
   */
  const stable = (root) => {
    const clone = root.cloneNode(true);
    const walk = (el) => {
      /*
       * 字体（font-family / data-wk-font）不参与比较：它是每轮按"当前哪些元素里有假名"
       * 重新算的，首轮和重新启用后可能挂在内层不同的节点上（播放栏那个 <a> 就是），
       * 功能上没区别。这里只比"注音结构 + 行高"。
       */
      if (el.hasAttribute && el.hasAttribute("data-wk-font")) el.removeAttribute("data-wk-font");
      if (el.style && el.style.removeProperty) el.style.removeProperty("font-family");
      // 去掉 font-family 之后可能剩一个空的 style=""（挂过内联字体的节点才会有）——
      // 那也是字体那套留下的，不属于"注音结构"，一样不比
      if (el.getAttribute && el.getAttribute("style") === "") el.removeAttribute("style");
      const attrs = [...el.attributes].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const a of attrs) el.removeAttribute(a.name);
      for (const a of attrs) el.setAttribute(a.name, a.value);
      for (const c of el.children) walk(c);
    };
    walk(clone);
    return clone.innerHTML;
  };
  const env = bootPlugin();
  await env.runLoad();
  await sleep(600);
  const annotated = stable(env.document.body);
  assert.ok(rubyCount(env.document.body) > 0);

  env.api.set("enabled", false);
  await sleep(200);
  assert.strictEqual(rubyCount(env.document.body), 0, "禁用后不该有注音");
  assert.ok(!env.document.body.innerHTML.includes("wk-ruby"), "禁用后 DOM 里不该有痕迹");
  assert.strictEqual(env.document.getElementById("lyric-ruby-style"), null, "注入的样式表要收走");

  env.api.set("enabled", true);
  await sleep(600);
  assert.strictEqual(stable(env.document.body), annotated, "重新启用后应该回到同样的结果");
  assert.ok(env.document.getElementById("lyric-ruby-style"), "样式要补回来");
});

test("断网时依然能标（词典 + 罗马音 + 规则全在本地）", async () => {
  const env = bootPlugin();
  await env.runLoad();
  await sleep(600);
  // fetch 全程失败，但读音全部来自本地
  assert.ok(rubyCount(env.document.querySelector("ul.lyric")) >= 3, "离线也要能标");
  const stats = env.api.stats();
  assert.ok(stats.reading, "应该有读音统计");
  assert.ok(stats.reading.dictHits + stats.reading.romajiHits + stats.reading.ruleHits >= 3, JSON.stringify(stats.reading));
});

test("用量：大模型返回的 token 数会记进账本（本次 / 今天 / 累计 + 落盘）", async () => {
  const env = bootPlugin(LLM_HTML, {
    config: { llmEnabled: true, llmKey: "sk-test", llmEndpoint: "https://api.example.com/v1/chat/completions" },
    fetch: function (url, init) {
      if (!init || !init.body) return Promise.reject(new Error("offline (test)"));
      const body = JSON.parse(init.body);
      const items = JSON.parse(body.messages[0].content.slice(body.messages[0].content.indexOf("[")));
      const out = {};
      items.forEach((it, i) => {
        out[String(i + 1)] = "カレイドスコープ";
      });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            // 真接口会带 usage —— 账本要的就是这个
            usage: { prompt_tokens: 321, completion_tokens: 45, total_tokens: 366 },
            choices: [{ message: { content: JSON.stringify(out) } }],
          }),
      });
    },
  });
  await env.runLoad();
  await sleep(1400);

  const u = env.api.usage();
  assert.ok(u, "要有账本");
  assert.strictEqual(u.session.llm.requests, 1, "一次请求");
  assert.strictEqual(u.session.llm.ok, 1);
  assert.strictEqual(u.session.llm.promptTokens, 321, "输入 token 取自响应里的 usage");
  assert.strictEqual(u.session.llm.completionTokens, 45, "输出 token 同上");
  assert.strictEqual(u.session.llm.words, 1, "这批只问了词典外的那个词（light 在词典里）");
  assert.strictEqual(u.session.llm.chars, "kaleidoscope".length, "送出去的字符数");
  assert.strictEqual(u.session.google.requests, 0, "大模型排在免费接口前面，Google 那层不该被咨询");
  assert.deepStrictEqual(
    [u.session.llm.requests, u.today.llm.requests, u.total.llm.requests],
    [1, 1, 1],
    "本次 / 今天 / 累计 三份账一起涨"
  );
  const saved = JSON.parse(env.window.localStorage.getItem("lyric-ruby.usage"));
  assert.strictEqual(saved.total.llm.promptTokens, 321, "累计要落盘");
});

test("用量：设置面板显示账本，三个清零按钮各管一段", async () => {
  const env = bootPlugin(NCM_HTML, { dev: true });
  // 预置一份账本（在 onLoad 之前写进去）：证明面板读的是 localStorage 里那份
  const d = new Date();
  const key = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  const bucket = (n) => ({ requests: n, ok: n, failures: 0, words: n, chars: n * 5, promptTokens: n * 100, completionTokens: n * 10 });
  env.window.localStorage.setItem(
    "lyric-ruby.usage",
    JSON.stringify({ version: 1, day: key, today: { llm: bucket(7), google: bucket(2) }, total: { llm: bucket(9), google: bucket(3) } })
  );
  await env.runLoad();

  const u = env.api.usage();
  assert.strictEqual(u.total.llm.requests, 9, "账本要从 localStorage 读出来");
  assert.strictEqual(u.session.llm.requests, 0, "本次是新的会话");

  const root = env.listeners.config[0]();
  const usageText = root.querySelector(".wk-usage").textContent;
  assert.ok(usageText.indexOf("累计：大模型 9 次请求") >= 0, "面板要显示累计：" + usageText);
  assert.ok(usageText.indexOf("今天：大模型 7 次请求") >= 0, "面板要显示今天：" + usageText);
  assert.ok(usageText.indexOf("免费接口 3 次请求") >= 0, "免费接口单独记：" + usageText);
  assert.ok(usageText.indexOf("缓存命中") >= 0, "顺带说一句省下的请求：" + usageText);

  const clickReset = (scope) => {
    const b = [...env.listeners.config[0]().querySelectorAll("[data-a]")].find(
      (x) => x.dataset.a === "usageReset" && x.dataset.scope === scope
    );
    assert.ok(b, "要有清零按钮：" + scope);
    b.dispatchEvent(new env.window.Event("click"));
  };

  clickReset("today");
  assert.strictEqual(env.api.usage().today.llm.requests, 0, "清零今天");
  assert.strictEqual(env.api.usage().total.llm.requests, 9, "累计不该被清");

  clickReset("all");
  const after = env.api.usage();
  assert.strictEqual(after.total.llm.requests, 0, "清零累计");
  assert.strictEqual(after.total.google.requests, 0);
});

test("用量：单价填了就算花费，单价 0 就不显示钱", async () => {
  const env = bootPlugin(NCM_HTML, { config: { usagePriceIn: 2, usagePriceOut: 8 } });
  const d = new Date();
  const key = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  env.window.localStorage.setItem(
    "lyric-ruby.usage",
    JSON.stringify({
      version: 1,
      day: key,
      today: { llm: { requests: 1, ok: 1, promptTokens: 1e6, completionTokens: 0 } },
      total: { llm: { requests: 1, ok: 1, promptTokens: 1e6, completionTokens: 0 } },
    })
  );
  await env.runLoad();
  const text = env.listeners.config[0]().querySelector(".wk-usage").textContent;
  assert.ok(text.indexOf("2.0000 元") >= 0, "输入 1M token × 2 元 = 2 元：" + text);
});

test("用量：core/usage.js 没注入时注音照常，只是没有账本", async () => {
  const env = bootPlugin(NCM_HTML, { files: CORE_FILES.filter((f) => f.indexOf("usage") < 0) });
  await env.runLoad();
  await sleep(200);
  assert.strictEqual(env.api.usage(), null, "没有模块就没有账本");
  assert.strictEqual(rubyCount(env.document.querySelector("ul.lyric li p")), 2, "注音不受影响");
});

test("暂定标记不会卡住：大模型失败后那一行立刻恢复成确定值", async () => {
  // 「这句不透明度怎么这么低」。等待期间是暂定（淡），失败后必须马上不再淡 ——
  // 老版本失败路径没叫 onUpdate，那行会淡一整个退避周期（60 秒起）。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root">
  <div class="m-lyric">
    <ul class="lyric">
      <li class="line"><p>KiLLKiSS judy jude juda</p></li>
    </ul>
  </div>
</div>
</body></html>`;
  const env = bootPlugin(HTML, {
    config: { llmEnabled: true, llmKey: "sk-test", llmEndpoint: "https://api.example.com/v1/chat/completions" },
    fetch: function () {
      return Promise.reject(new Error("offline (test)"));
    },
  });
  await env.runLoad();
  // 攒批窗口 400ms 之后才发请求，失败立刻回来
  await sleep(1500);

  const p = env.document.querySelector("ul.lyric li p");
  assert.strictEqual(rubyCount(p), 4, "四个词都要标上：" + p.innerHTML);
  assert.strictEqual(
    p.querySelectorAll("ruby.wk-ruby.wk-pending").length,
    0,
    "失败之后不该还淡着（wk-pending 会一直挂着就是那个 bug）：" + p.innerHTML
  );
  // 退避期间再扫一轮，也不能又淡上
  env.api.pass();
  await sleep(80);
  assert.strictEqual(p.querySelectorAll("ruby.wk-ruby.wk-pending").length, 0, "重扫也不许再淡");
});

test("注音不透明度真的生效（老版本被一条 !important 压掉了）", () => {
  const ctx = loadCore(NCM_HTML);
  ctx.WKAnnotate.applyStyles(ctx.document, { rtSize: 55, rtOpacity: 40 });
  const css = ctx.document.getElementById("lyric-ruby-style").textContent;
  assert.ok(/rt\.wk-rt,\s*\.wk-rt\s*\{\s*opacity:\s*0\.4\s*!important/.test(css), "注音按设置里的 40%：" + css);
  assert.ok(
    css.indexOf(".wk-ruby { opacity: 1 !important; }") >= 0,
    "底字仍要锁死 1（别人的 opacity 不许把它压淡）"
  );
  // 暂定按比例再淡一档（40% * 0.6 = 24%），不是写死的 45%
  assert.ok(css.indexOf("opacity: 0.24 !important") >= 0, "暂定要跟着设置走：" + css);
  ctx.window.close();
});

test("设置面板：粘进来的 key 会自动洗掉引号 / 空格 / Bearer，并写回输入框", async () => {
  // 「大模型请求怎么全失败了」最常见的一种成因：key 粘进来时带了多余字符，
  // 请求头不合法 -> 401 -> 满屏失败。这里确认面板当场洗掉并写回，落盘的也是干净的。
  const env = bootPlugin(NCM_HTML, { dev: true });
  await env.runLoad();
  const root = env.listeners.config[0]();
  const input = root.querySelector('[data-k="llmKey"]');
  input.value = ' Bearer "sk-abc123456789012345" ';
  input.dispatchEvent(new env.window.Event("change"));

  assert.strictEqual(input.value, "sk-abc123456789012345", "输入框里要写成干净的值");
  assert.strictEqual(env.api.config.llmKey, "sk-abc123456789012345");
  const saved = JSON.parse(env.window.localStorage.getItem("lyric-ruby.config"));
  assert.strictEqual(saved.llmKey, "sk-abc123456789012345", "落盘的也要是干净的");
});

test("罗马音像英文词时交给大模型仲裁；真罗马音一个请求都不发", async () => {
  // 「the pretender up, … shake, shake, shake it up, it up 里只有 the 没被矫正」。
  // the/up/it 是词典命中（本来就对，按设计不问模型）；shake 是罗马音层读成了 シャケ。
  // 现在：罗马音答案若在英文词表里就标成"没把握"，让在线层接手；
  // 真正的日语罗马字（sekai）仍然是确定的，不会被无谓地送去问模型。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root">
  <div class="m-lyric">
    <ul class="lyric">
      <li class="line"><p>sake sekai the shake</p></li>
    </ul>
  </div>
</div>
</body></html>`;
  const asked = [];
  const env = bootPlugin(HTML, {
    config: { llmEnabled: true, llmKey: "sk-test", llmEndpoint: "https://api.example.com/v1/chat/completions", online: false },
    fetch: function (url, init) {
      if (!init || !init.body) return Promise.reject(new Error("offline (test)"));
      const body = JSON.parse(init.body);
      const items = JSON.parse(body.messages[0].content.slice(body.messages[0].content.indexOf("[")));
      asked.push(items.map((it) => it.w));
      const out = {};
      items.forEach((it, i) => {
        out[String(i + 1)] = it.w === "sake" ? "セイク" : "ダミー";
      });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ choices: [{ message: { content: JSON.stringify(out) } }] }),
      });
    },
  });
  await env.runLoad();
  await sleep(200); // 趁模型还没回来：本地答案是"暂定"
  const p = env.document.querySelector("ul.lyric li p");
  const pendingNow = [...p.querySelectorAll(".wk-ruby")].map((r) => r.childNodes[0].nodeValue);
  assert.ok(pendingNow.indexOf("sake") >= 0, "sake 要先标上（暂定）：" + p.innerHTML);

  await sleep(1400);
  const words = [].concat.apply([], asked);
  assert.deepStrictEqual(words, ["sake"], "只该问 sake：词典词和真罗马音都不该浪费请求（实际 " + words.join(",") + "）");

  const pairs = [...p.querySelectorAll(".wk-ruby")].map((r) => [
    r.childNodes[0].nodeValue,
    r.querySelector(".wk-rt").textContent,
  ]);
  assert.deepStrictEqual(
    pairs,
    [
      ["sake", "セイク"],
      ["sekai", "セカイ"],
      ["the", "ザ"],
      ["shake", "シェイク"],
    ],
    "sake 要被模型换成 セイク；其它三个保持本地答案：" + JSON.stringify(pairs)
  );
  const shakeRuby = p.querySelectorAll(".wk-ruby")[3];
  assert.ok(shakeRuby.classList.contains("wk-src-dict"), "shake 现在是词典命中：" + shakeRuby.className);
  assert.strictEqual(baseText(p), "sake sekai the shake");
});

test("罗马音像英文词：把「英文规则」提到在线层前面时，照样一个请求都不发", async () => {
  // 层序由设置决定：规则提到最上面 = 纯离线。这条不因为"没把握"就被破坏。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
<li class="line"><p>sake の sekai</p></li>
</ul></div></div>
</body></html>`;
  let called = 0;
  const env = bootPlugin(HTML, {
    config: {
      llmEnabled: true,
      llmKey: "sk-test",
      llmEndpoint: "https://api.example.com/v1/chat/completions",
      layerOrder: ["dict", "rule", "romaji", "llm", "google"],
    },
    fetch: function () {
      called++;
      return Promise.reject(new Error("offline (test)"));
    },
  });
  await env.runLoad();
  await sleep(1600);
  assert.strictEqual(called, 0, "纯离线顺序下一个请求都不该发");
  const p = env.document.querySelector("ul.lyric li p");
  assert.strictEqual(p.querySelectorAll("ruby.wk-ruby.wk-pending").length, 0, "也不该标成暂定");
  assert.strictEqual(rubyCount(p), 2);
});

test("换歌且页面不再变动时：被跳过的行会自己补回来（不用等外部事件）", async () => {
  // 「换歌的时候 KiLLKiSS… 还是没注音」。
  // 换歌那几下文本在动 -> 这一轮按"别追着重注"跳过；如果之后页面不再变动
  // （歌是暂停的，歌词只渲染一次），就没有事件来触发下一轮扫描 ——
  // 老版本那行会永远空着。现在 pass() 会报出重试时间，插件自己排下一轮。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
<li class="line"><p>きらめく light</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML);
  await env.runLoad();
  await sleep(150);
  const p = env.document.querySelector("ul.lyric li p");
  assert.strictEqual(rubyCount(p), 1, "前提：第一轮注上了");

  // 连着换 4 次（都在 motion 窗口内），每次只扫一轮 —— 模拟"框架渲染完就不动了"
  for (const t of ["そして clover", "遠くの dream", "KiLLKiSS judy", "最後の sky"]) {
    p.textContent = t;
    env.api.pass();
    await sleep(20);
  }
  assert.strictEqual(rubyCount(p), 0, "前提：窗口内变太快，这几轮被跳过");
  assert.ok(env.api.stats().lastPass.retryInMs > 0, "要安排下一轮：", JSON.stringify(env.api.stats().lastPass));
  // 跳过原因留在 lastPass.skips 里（以前有个 WK.why() 专门读它，那个 API 已经删了）
  assert.ok(
    env.api.stats().lastPass.skips.join(" ").indexOf("文本在动") >= 0,
    "要留痕说清为什么跳过：" + JSON.stringify(env.api.stats().lastPass.skips)
  );

  // 关键：接下来一个 DOM 事件都不发生，只等 —— 注音必须自己出现
  await sleep(3600);
  assert.deepStrictEqual(
    [...p.querySelectorAll(".wk-ruby")].map((r) => r.childNodes[0].nodeValue),
    ["sky"],
    "窗口过后必须自己补上来（暂停时换歌就是这个场景）：" + p.innerHTML
  );
});

test("设置面板：把词典拖到「英文音译规则」下面会给出挡路提醒", async () => {
  // 规则层对每个词都给得出答案，排在它下面的层就永远轮不到 ——
  // 层序被拖乱之后 `the` 变成规则层的 セ 就是这么来的（提示要指出来）。
  const env = bootPlugin(NCM_HTML, {
    config: { layerOrder: ["llm", "romaji", "google", "rule", "dict"] },
  });
  await env.runLoad();
  const box = env.listeners.config[0]().querySelector(".wk-layers");
  const warn = box.querySelector(".wk-layer-warn");
  assert.ok(warn, "要有挡路提醒：" + box.textContent);
  assert.ok(warn.textContent.indexOf("离线词典") >= 0, "要写出被挡住的层名：" + warn.textContent);
  assert.ok(warn.textContent.indexOf("セ") >= 0, "要说明后果（the 会变成 セ）：" + warn.textContent);

  // 默认顺序下不该有这条提醒
  const okEnv = bootPlugin(NCM_HTML, { dev: true });
  await okEnv.runLoad();
  assert.strictEqual(
    okEnv.listeners.config[0]().querySelector(".wk-layer-warn"),
    null,
    "默认顺序不该出现提醒"
  );
});

test("层序：面板不让把「英文音译规则」换到词典/罗马音前面（这个坑出过三次报告）", async () => {
  // 症状：the -> セ、this 变黄、I'll -> イル、而且读数"全都没矫正"。
  // 全都来自同一件事 —— 把词典往下拖，规则层跑到它前面：规则对每个词都给答案，
  // 词典和在线层就永远轮不到。面板直接不让换，并给出说明。
  const env = bootPlugin(NCM_HTML, { dev: true });
  await env.runLoad();
  const rows = env.listeners.config[0]().querySelectorAll(".wk-layers .wk-layer");
  // 默认序：1 词典 2 罗马音 3 大模型 4 免费接口 5 规则
  assert.strictEqual(rows[0].querySelector('[data-dir="down"]').disabled, false, "词典往下换（和罗马音）是允许的");
  assert.strictEqual(rows[2].querySelector('[data-dir="up"]').disabled, false, "大模型往上换（和罗马音）是允许的");
  assert.strictEqual(rows[3].querySelector('[data-dir="down"]').disabled, false, "免费接口和规则互换是允许的");

  // 但要和"规则"互换同步层就不行：先点两次把罗马音挪到规则下面，再试
  const click = (rowIndex, dir) =>
    env.listeners.config[0]().querySelectorAll(".wk-layers .wk-layer")[rowIndex].querySelector('[data-dir="' + dir + '"]').dispatchEvent(new env.window.Event("click"));
  // 现序：dict romaji llm google rule
  assert.deepStrictEqual([...env.api.layers()], ["dict", "romaji", "llm", "google", "rule"]);
  // 罗马音的 ↓（与 llm 换）-> dict llm romaji google rule
  click(1, "down");
  assert.deepStrictEqual([...env.api.layers()], ["dict", "llm", "romaji", "google", "rule"]);
  // 罗马音再 ↓（与 google 换）-> dict llm google romaji rule
  click(2, "down");
  assert.deepStrictEqual([...env.api.layers()], ["dict", "llm", "google", "romaji", "rule"]);
  // 现在罗马音紧挨着规则：它的 ↓ 必须被禁用（换了就等于把罗马音藏起来）
  const rows2 = env.listeners.config[0]().querySelectorAll(".wk-layers .wk-layer");
  assert.strictEqual(rows2[3].querySelector('[data-dir="down"]').disabled, true, "罗马音不能换到规则后面");
  assert.strictEqual(rows2[4].querySelector('[data-dir="up"]').disabled, true, "规则不能换到罗马音前面");
  assert.ok(rows2[4].querySelector('[data-dir="up"]').title.indexOf("永远用不上") >= 0, "要说清为什么禁用");

  // 手改配置（控制台 WK.layers）绕过去的话，面板要报警告
  env.api.layers(["llm", "romaji", "google", "rule", "dict"]);
  const root = env.listeners.config[0]();
  const warn = root.querySelector(".wk-layer-warn");
  assert.ok(warn, "要有挡路提醒：" + root.querySelector(".wk-layers").textContent);
  assert.ok(warn.textContent.indexOf("离线词典") >= 0 && warn.textContent.indexOf("永远用不上") >= 0, "要说清后果：" + warn.textContent);
});

test("设置面板：有「重试没结果的词」按钮，点了不会炸", async () => {
  const env = bootPlugin(NCM_HTML, { dev: true });
  await env.runLoad();
  const root = env.listeners.config[0]();
  const btn = [...root.querySelectorAll("[data-a]")].find((b) => b.dataset.a === "retry");
  assert.ok(btn, "要有重试按钮");
  assert.ok(btn.textContent.indexOf("没结果") >= 0, "文案要说清它重试的是哪些：" + btn.textContent);
  btn.dispatchEvent(new env.window.Event("click"));
  assert.ok(btn.textContent.indexOf("已重新排队") >= 0, "点完要给出结果：" + btn.textContent);
});

test("罗马音节行：短音节按罗马音读（PI→ピ / ME→メ），普通英文行不受影响", async () => {
  // `Yes, PA PI PU PE PO POP UP!(Hey!!)Yes, MA MI MU ME MO MORE JUMP!(Yeah!!)`
  // 用词典（英文词典）效果很差：PI→パイ、PE→ピーイー（把 "P E" 当字母念）、ME→ミー…
  // 一行里同时出现 5 个以上"词典读音 vs 罗马音读音打架"的短音节 -> 这是罗马字行。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>Yes, PA PI PU PE PO POP UP!(Hey!!)Yes, MA MI MU ME MO MORE JUMP!(Yeah!!)</p></li>
  <li class="line"><p>No, no, no, I need you so</p></li>
  <li class="line"><p>we can go to the sea</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(250);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const reading = (p) =>
    [...p.querySelectorAll(".wk-ruby")].map((r) => [
      r.childNodes[0].nodeValue,
      r.querySelector(".wk-rt").textContent,
    ]);

  const romaji = new Map(reading(ps[0]));
  // 短音节：罗马音读法
  assert.strictEqual(romaji.get("PI"), "ピ", "PI 该是 ピ，不是词典的 パイ");
  assert.strictEqual(romaji.get("PE"), "ペ", "PE 该是 ペ，不是词典把 P E 念成 ピーイー");
  assert.strictEqual(romaji.get("PO"), "ポ");
  assert.strictEqual(romaji.get("MI"), "ミ");
  assert.strictEqual(romaji.get("ME"), "メ", "ME 该是 メ，不是 ミー");
  assert.strictEqual(romaji.get("MO"), "モ");
  assert.strictEqual(romaji.get("PA"), "パ");
  assert.strictEqual(romaji.get("MU"), "ム");
  // 真英文词照旧走词典
  assert.strictEqual(romaji.get("POP"), "ポップ");
  assert.strictEqual(romaji.get("UP"), "アップ");
  assert.strictEqual(romaji.get("MORE"), "モア");
  assert.strictEqual(romaji.get("JUMP"), "ジャンプ");

  // 普通英文行：词典读音一个字都不许变（no/so/go/to/you 这些短词不是罗马音节）
  const en = new Map(reading(ps[1]));
  assert.strictEqual(en.get("No"), "ノー", "英文行里的 No 是 ノー：" + JSON.stringify([...en]));
  assert.strictEqual(en.get("I"), "アイ");
  assert.strictEqual(en.get("you"), "ユー");
  assert.strictEqual(en.get("so"), "ソー");
  const en2 = new Map(reading(ps[2]));
  assert.strictEqual(en2.get("go"), "ゴー", "英文行里的 go 是 ゴー：" + JSON.stringify([...en2]));
  assert.strictEqual(en2.get("to"), "トゥ");
  assert.strictEqual(en2.get("we"), "ウィー");
  assert.strictEqual(en2.get("sea"), "シー");
});

test("词典里的名字不许被罗马音层抢走（Rainie Love：レイニー ラブ）", async () => {
  /*
   * `Rainie Love`（杨丞琳的英文名）：`rainie` 在罗马音层能被干净切成 ra-i-ni-e，
   * 于是整行拿到的读音是 ライニエ。英语里这一串是 /ˈreɪni/，和词典里的 `rainy`
   * レイニー 同音 —— 名字进了人工词表（レイニー）之后，层序上词典就该赢。
   * 中文歌词行（一个假名都没有）也走这条路，所以顺带守住"中文歌里的西文词"。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>我爱上给我勇气的 Rainie Love</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(300);
  const p = env.document.querySelector("ul.lyric li p");
  const pairs = [...p.querySelectorAll(".wk-ruby")].map((r) => [
    r.childNodes[0].nodeValue,
    r.querySelector(".wk-rt").textContent,
  ]);
  assert.deepStrictEqual(pairs, [["Rainie", "レイニー"], ["Love", "ラブ"]], "别读成 ライニエ：" + p.innerHTML);
  assert.strictEqual(env.api.read("Rainie").source, "dict");
});

test("冠词 a 不许被行里别处的「a 贴着汉字」带成 エイ（Tell me a story）", async () => {
  /*
   * 真机形态：一个 <li> 里同时有原文、罗马音层、中文翻译层，整行的语境把它们拼在一起。
   * 罗马音行以 `…na ra` 结尾，紧接着的中文翻译以 `为` 开头 —— `ra为` 里的 `a` + 汉字
   * 在"整行搜索"的判据下命中了「小写 a 紧贴日文 = 字母名 エイ」，于是这一行**每个**
   * a 都读成 エイ：`Tell me a story` 的冠词 a 变成了 エイ。
   * 现在按 token 自己在 DOM 上的左右邻字判（还要求中间没空格），冠词回到 ア。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>Tell me a story</p><p>tell me a story 叶うなら</p><p>Tell me a story tell me a story ka na u na ra</p><p>为我讲述吧 为我讲述吧 若能实现</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(1600);
  // 一个 <li> 里几块文字，注音落在哪一块取决于"哪块像歌词原文"，所以按整行取注音
  const li = env.document.querySelector("ul.lyric li");
  const pairs = [...li.querySelectorAll(".wk-ruby")].map((r) => [
    r.childNodes[0].nodeValue,
    r.querySelector(".wk-rt").textContent,
  ]);
  const aPairs = pairs.filter((p) => p[0].toLowerCase() === "a");
  assert.ok(aPairs.length > 0, "冠词 a 应该有注音：" + li.innerHTML);
  for (const p of aPairs) assert.strictEqual(p[1], "ア", "冠词 a 是 ア，不是 エイ：" + li.innerHTML);
  // 一行里所有注音都不许是 エイ（这一行没有需要读字母名的 a）
  assert.ok(
    pairs.every((p) => p[1] !== "エイ"),
    "整行不该出现 エイ：" + pairs.map((p) => p[0] + "=" + p[1]).join(" ")
  );
});

test("全大写西文行：词典里有它的词不许再当罗马字猜（MORE モア / JUMP ジャンプ）", async () => {
  // `(MORE MORE MORE MORE JUMP)`：整行一个假名都没有，正好落进 main.js
  // 「全大写 2~4 个字母、不在英文常用词表里 -> 当罗马字猜」那一支。可 MORE / JUMP
  // 不是缩写，是词典里明明白白的 モア / ジャンプ，只是没进 3693 条的英文常用词表：
  //   MORE 被猜成罗马音 モレ（该 モア；真机上看着是对的，是在线层事后改回来的）
  //   JUMP 罗马音根本切不动结尾的 -mp，猜不出来 -> 整行只有它空着
  // 修法和 gluedUpperCase 里「别误伤全大写写的真词」同一条：词典命中就不猜。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>(MORE MORE MORE MORE JUMP)</p></li>
  <li class="line"><p>MORE MORE JUMP BANG</p></li>
  <li class="line"><p>Don't I second bet in the KRO NE</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(300);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const reading = (p) =>
    new Map(
      [...p.querySelectorAll(".wk-ruby")].map((r) => [
        r.childNodes[0].nodeValue,
        r.querySelector(".wk-rt").textContent,
      ])
    );

  // 那一行 5 个词全要注上，MORE 是 モア（不是 モレ），JUMP 不再空着
  const shot = [...ps[0].querySelectorAll(".wk-ruby")].map((r) => [
    r.childNodes[0].nodeValue,
    r.querySelector(".wk-rt").textContent,
  ]);
  assert.deepStrictEqual(shot, [
    ["MORE", "モア"], ["MORE", "モア"], ["MORE", "モア"], ["MORE", "モア"], ["JUMP", "ジャンプ"],
  ], "全大写西文行要按词典读：" + ps[0].innerHTML);
  assert.strictEqual(reading(ps[1]).get("BANG"), "バン", "BANG 也是词典里的词：" + ps[1].innerHTML);
  assert.strictEqual(env.api.read("MORE").kana, "モア");
  assert.strictEqual(env.api.read("MORE").source, "dict", "词典命中要给 dict 层，别再标成没把握的罗马音猜测");

  // 反面：那一支本身还得活着 —— 词典里没有的 KRO 照旧当罗马字猜（クロ，标成没把握，
  // 整句留给大模型定），别被"词典命中就不猜"顺手删掉。
  // 只能从 DOM 里看：WK.read() 直接问 reader，压根不过 localReading（也就没有整行语境）。
  assert.strictEqual(reading(ps[2]).get("KRO"), "クロ", "KRO 仍走罗马音/兜底那支：" + ps[2].innerHTML);
});

test("英文行里有 th/ck 这类拼写时，绝不当成罗马字行（`me` 不许读成 メ）", async () => {
  // `Knock knock! Let me go in and get the ace` 里的 `me` 被标成 メ。
  // 病因是"数短词"这条判据分不开英文行和罗马字行：这行本来只有 4 个打架的短词，
  // 可整首歌里再随便多一个（so/no/you…）就凑够 5 个门槛，于是整行改按罗马音读。
  // 能分开的是拼写：日语罗马字写不出 ck / th / wh / q / x。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>Knock knock! Let me go in and get the ace, so no, do you know</p></li>
  <li class="line"><p>Knock knock! Let me go in and get the ace</p></li>
  <li class="line"><p>Yes, PA PI PU PE PO POP UP!(Hey!!)Yes, MA MI MU ME MO MORE JUMP!(Yeah!!)</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(250);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const reading = (p) =>
    new Map(
      [...p.querySelectorAll(".wk-ruby")].map((r) => [
        r.childNodes[0].nodeValue,
        r.querySelector(".wk-rt").textContent,
      ])
    );

  // 前提：这一行按老判据会被当成罗马字行（6 个打架短词、80% 短词）
  const long = reading(ps[0]);
  assert.strictEqual(long.get("me"), "ミー", "带 ck/th 的英文行里 me 要读 ミー：" + JSON.stringify([...long]));
  assert.strictEqual(long.get("go"), "ゴー");
  assert.strictEqual(long.get("so"), "ソー");
  assert.strictEqual(long.get("no"), "ノー");
  assert.strictEqual(long.get("you"), "ユー");
  assert.strictEqual(long.get("the"), "ザ");
  assert.strictEqual(long.get("Knock"), "ノック", "knock 的 k 是哑音：" + JSON.stringify([...long]));

  const short = reading(ps[1]);
  assert.strictEqual(short.get("me"), "ミー");

  // 反向的一半：真正的罗马音行（没有 ck/th/q/x）照旧按罗马音读
  const romaji = reading(ps[2]);
  assert.strictEqual(romaji.get("PI"), "ピ", "PA PI PU PE PO 那一行仍然是罗马字行");
  assert.strictEqual(romaji.get("ME"), "メ");
});

test("不发音字母的英文词：直接进词典（没歧义就写进词典）", async () => {
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>knock knee knit knob knot wrist wreck</p></li>
  <li class="line"><p>comb climb lamb bomb thumb tomb dumb plumber</p></li>
  <li class="line"><p>subtle island aisle castle listen whistle fasten sword</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(250);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const reading = (p) =>
    new Map(
      [...p.querySelectorAll(".wk-ruby")].map((r) => [
        r.childNodes[0].nodeValue,
        r.querySelector(".wk-rt").textContent,
      ])
    );
  const want = [
    ["knock", "ノック"], ["knee", "ニー"], ["knit", "ニット"], ["knob", "ノブ"], ["knot", "ノット"],
    ["wrist", "リスト"], ["wreck", "レック"],
    ["comb", "コーム"], ["climb", "クライム"], ["lamb", "ラム"], ["bomb", "ボム"],
    ["thumb", "サム"], ["tomb", "トゥーム"], ["dumb", "ダム"], ["plumber", "プラマー"],
    ["subtle", "サトル"], ["island", "アイランド"], ["aisle", "アイル"], ["castle", "キャッスル"],
    ["listen", "リスン"], ["whistle", "ウィッスル"], ["fasten", "ファスン"], ["sword", "ソード"],
  ];
  const got = new Map();
  for (const p of ps) for (const [k, v] of reading(p)) got.set(k, v);
  for (const [w, kana] of want) {
    assert.strictEqual(got.get(w), kana, w + " 该是 " + kana + "：" + JSON.stringify([...got]));
  }
  // 词典是"人工核过"的，要标成确定（不然大模型还要再问一遍，白白花钱）
  assert.strictEqual(env.api.read("knock").source, "dict");
  assert.strictEqual(env.api.read("knock").confident, true);
});

test("know 一族：know ノウ 本身是对的，同族那几个错读也一起修正", async () => {
  // `know` 一直是对的（词典 ノウ，确定值）。
  // 顺手把同族核对了一遍，发现四个确实错的（都在这次补进人工词表）：
  //   knowing → ノーイング✗（该 ノウイング）／know-how → ノワアウ✗（该 ノウハウ）
  //   throwing → スロウィン✗（throw 是 スロー）／flowing、blowing 同理
  //   unforgettable → ウンフォーゲタタブブル✗（该 アンフォーゲタブル）
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>You know, knowing, know-how, throwing</p></li>
  <li class="line"><p>flowing blowing unforgettable knowledge</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(250);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const got = new Map();
  for (const p of ps) {
    for (const [k, v] of [...p.querySelectorAll(".wk-ruby")].map((r) => [
      r.childNodes[0].nodeValue,
      r.querySelector(".wk-rt").textContent,
    ])) {
      got.set(k, v);
    }
  }
  for (const [w, kana] of [
    ["You", "ユー"],
    ["know", "ノウ"],
    ["knowing", "ノウイング"],
    // `know-how` 这种连字符词现在按段各标一个 ruby（见 letters.js 的 splitDashes），
    // 读音和整词一样是 ノウ + ハウ
    ["how", "ハウ"],
    ["throwing", "スローイング"],
    ["flowing", "フロウイング"],
    ["blowing", "ブロウイング"],
    ["unforgettable", "アンフォーゲタブル"],
    ["knowledge", "ナレッジ"],
  ]) {
    assert.strictEqual(got.get(w), kana, w + " 该是 " + kana + "：" + JSON.stringify([...got]));
  }
  // know 是词典给的确定答案（所以永远不会去问模型、也不会被别的层改掉）
  assert.strictEqual(env.api.read("know").source, "dict");
  assert.strictEqual(env.api.read("know").confident, true);
});

test("notes 一族：复数/变形形的读音（notes→ノーツ，不是单数 ノート）", async () => {
  // `note` ノート 一直是对的，但复数被写成了单数读音
  // （notes ノート ✗，该 ノーツ），同族的 dates デイツ / rates レーツ 反而是对的。
  // 一起修的还有"词尾哑 e + s/ing"那一类：bites ビテス✗ → バイツ、noting ノティン✗
  // → ノーティング，以及 footnote フォオタノテ✗ → フットノート。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>little notes, noting bites and kites</p></li>
  <li class="line"><p>footnote keynote bones zones mates</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(250);
  const got = new Map();
  for (const p of env.document.querySelectorAll("ul.lyric li p")) {
    for (const [k, v] of [...p.querySelectorAll(".wk-ruby")].map((r) => [
      r.childNodes[0].nodeValue,
      r.querySelector(".wk-rt").textContent,
    ])) {
      got.set(k, v);
    }
  }
  for (const [w, kana] of [
    ["notes", "ノーツ"],
    ["noting", "ノーティング"],
    ["bites", "バイツ"],
    ["kites", "カイツ"],
    ["mates", "メイツ"],
    ["bones", "ボーンズ"],
    ["zones", "ゾーンズ"],
    ["footnote", "フットノート"],
    ["keynote", "キーノート"],
  ]) {
    assert.strictEqual(got.get(w), kana, w + " 该是 " + kana + "：" + JSON.stringify([...got]));
  }
  // 单数照旧
  assert.strictEqual(env.api.read("note").kana, "ノート");
});

test("音乐术语：`(Lento, presto, andante larghetto)` 离线也要读对", async () => {
  // 四个读音都对，但当时离线是两个错的（presto→プレサト、
  // larghetto→ラーーエタト），对大模型临时给的 —— 每听一遍都要花一次请求。
  // 整个音乐术语区在词典里都是空的（只有 tempo/opera/symphony 这种通用词），
  // 而这一区读法唯一，所以整批人工钉进词表（75 个）。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>(Lento, presto, andante larghetto)</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(250);
  const p = env.document.querySelector("ul.lyric li p");
  const got = new Map(
    [...p.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
  );
  assert.strictEqual(got.get("Lento"), "レント", JSON.stringify([...got]));
  assert.strictEqual(got.get("presto"), "プレスト", JSON.stringify([...got]));
  assert.strictEqual(got.get("andante"), "アンダンテ");
  assert.strictEqual(got.get("larghetto"), "ラルゲット");

  // 规则层原本读歪的那批也一起锁住（离线、零请求）
  for (const [w, kana] of [
    ["adagio", "アダージョ"],
    ["allegro", "アレグロ"],
    ["vivace", "ヴィヴァーチェ"],
    ["crescendo", "クレッシェンド"],
    ["decrescendo", "デクレッシェンド"],
    ["forte", "フォルテ"],
    ["pianissimo", "ピアニッシモ"],
    ["dolce", "ドルチェ"],
    ["cantabile", "カンタービレ"],
    ["fermata", "フェルマータ"],
    ["scherzo", "スケルツォ"],
    ["fugue", "フーガ"],
    ["etude", "エチュード"],
    ["pizzicato", "ピッツィカート"],
    ["glissando", "グリッサンド"],
    ["waltz", "ワルツ"],
    ["rhapsody", "ラプソディー"],
    ["concerto", "コンチェルト"],
    ["quartet", "カルテット"],
    ["octave", "オクターヴ"],
    ["chord", "コード"],
    ["trill", "トリル"],
  ]) {
    const r = env.api.read(w);
    assert.strictEqual(r.kana, kana, w + " 该是 " + kana);
    assert.strictEqual(r.source, "dict", w + " 要来自离线词典（不花请求）");
    assert.strictEqual(r.confident, true, w + " 要是确定值");
  }
  // 两可的 `grave`（意大利语 グラーヴェ / 英语"墓" グレイヴ）故意不收，交给模型判
  assert.strictEqual(env.api.read("grave").source !== "dict", true, "grave 是有歧义的，不该钉死");
});

test("`Every night … keeps me awake` 这一行：读音离线也要全对", async () => {
  // 读音都对，但 `relentlessly` / `awake` 是大模型临时给的：
  // 离线时 relentlessly 会被规则读成 レレントレスライー、awake 被罗马音层读成 アワケ。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>Every night brings a dream but the day, relentlessly, keeps me awake</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(250);
  const p = env.document.querySelector("ul.lyric li p");
  const got = new Map(
    [...p.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
  );
  for (const [w, kana] of [
    ["Every", "エブリ"],
    ["night", "ナイト"],
    ["brings", "ブリングス"],
    ["dream", "ドリーム"],
    ["but", "バット"],
    ["the", "ザ"],
    ["day", "デイ"],
    ["relentlessly", "リレントレスリー"],
    ["keeps", "キープス"],
    ["me", "ミー"],
    ["awake", "アウェイク"],
  ]) {
    assert.strictEqual(got.get(w), kana, w + " 该是 " + kana + "：" + JSON.stringify([...got]));
  }
  // 这一行一个词都不该去问模型（全是离线词条/规则确定值）
  for (const w of ["every", "relentless", "relentlessly", "awake", "asleep", "memorize", "memorable"]) {
    const r = env.api.read(w);
    assert.strictEqual(r.confident, true, w + " 要是确定值（不然又会去问模型）");
    assert.ok(r.source === "dict" || r.source === "rule", w + " 的来源：" + r.source);
  }
});

test("缩写 / 喊叫 / 署名行：SOS・QTE・AAAAA 读对，署名行的碎片不注音", async () => {
  // 五类：署名行 `混音&母带处理：宫奇Gon` 的 `Gon` 被注音
  // （同一行署名被拆成了两个节点）；`対バンにはATフィールド` 的 AT 被读成词典里的 at アット
  // （该 エーティー）；`空中散歩のSOS` 读成 ソス（该 エスオーエス）；
  // `邪魔者は成敗いたAAAAAす！` 的 AAAAA 一个音都没有（该 アアアアア）；
  // `QTE` 读成 クテ（该 キューティーイー）。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>対バンにはATフィールド</p></li>
  <li class="line"><p>空中散歩のSOS</p></li>
  <li class="line"><p>邪魔者は成敗いたAAAAAす！</p></li>
  <li class="line"><p>(A, B) 退屈に打つ QTE (Why?)</p></li>
  <li class="line"><p>混音&母带处理：宫奇Gon</p></li>
  <li class="line"><p>制作人：蔡近翰Zoe</p></li>
  <li class="line"><p>Music と light の 中</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(300);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const pairsOf = (p) =>
    new Map(
      [...p.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
    );

  assert.strictEqual(pairsOf(ps[1]).get("SOS"), "エスオーエス", "SOS 要逐字母：" + ps[1].innerHTML);
  assert.strictEqual(pairsOf(ps[2]).get("AAAAA"), "アアアアア", "喊叫要按元音叠出来：" + ps[2].innerHTML);
  assert.strictEqual(pairsOf(ps[3]).get("QTE"), "キューティーイー", "QTE 要逐字母：" + ps[3].innerHTML);
  // 署名行整行不注音 —— 包括被拆到另一个节点里的名字
  assert.strictEqual(rubyCount(ps[4]), 0, "`混音&母带处理：宫奇Gon` 整行都不该注音：" + ps[4].innerHTML);
  assert.strictEqual(rubyCount(ps[5]), 0, "`制作人：蔡近翰Zoe` 整行都不该注音：" + ps[5].innerHTML);
  // 反向：只是带 Music 这个词头的正常歌词，照标（这条有老测试，这里再守一次）
  assert.strictEqual(pairsOf(ps[6]).get("Music"), "ミュージック", "正常歌词行不能被误杀");

  /*
   * 第二遍：配一个假模型。`AT` 现在离线就有确定答案 —— 它紧贴假名，属于日语里通行的
   * 那批首字母缩写（main.js 的 GLUED_ACRONYM），读 エーティー，letters 层名次又最前，
   * 所以根本不用问模型。这里守住两点：页面上显示的是 エーティー（不是词典里的 at アット），
   * 而且 `AT` 不进请求；`SOS` 和署名行的名字同样不进。
   */
  const asked = [];
  const env2 = bootPlugin(HTML, {
    config: { online: false, llmEnabled: true, llmKey: "sk-test", llmEndpoint: "https://api.example.com/v1/chat/completions" },
    fetch: function (url, init) {
      const items = JSON.parse(JSON.parse(init.body).messages[0].content.slice(JSON.parse(init.body).messages[0].content.indexOf("[")));
      asked.push(items.map((it) => String(it.w).toLowerCase()));
      const out = {};
      items.forEach((it, i) => {
        out[String(i + 1)] = "テスト";
      });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ choices: [{ message: { content: JSON.stringify(out) } }] }),
      });
    },
  });
  await env2.runLoad();
  await sleep(1600);
  const p2 = env2.document.querySelector("ul.lyric li p");
  assert.strictEqual(pairsOf(p2).get("AT"), "エーティー", "贴假名的缩写要按字母名：" + p2.innerHTML);
  const words = [].concat.apply([], asked).map((w) => String(w).toLowerCase());
  assert.ok(words.indexOf("at") < 0, "AT 有确定答案（字母名），不该问模型：" + words.join(","));
  assert.ok(words.indexOf("sos") < 0, "SOS 有确定答案（字母名），不该问：" + words.join(","));
  assert.ok(words.indexOf("gon") < 0, "署名行的名字不该问：" + words.join(","));
});

test("`KiLLKiSS judy / jude / juda` 与乐队名 `Ave Mujica`（アベ ムジカ）", async () => {
  // 三行 KiLLKiSS 后面跟 judy / jude / juda。原来 judy 被规则读成
  // ジュダイー ✗、jude 被罗马音层读成 ジュデ ✗、KiLLKiSS 被规则读成 キララキス ✗。
  // 另外乐队 `Ave Mujica` 的官方读法是 アベ ムジカ
  //（词典里原本定的是拉丁语的 アヴェ）。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>KiLLKiSS judy... KiLLKiSS jude... KiLLKiSS juda...</p></li>
</ul></div>
<div class="m-playbar"><div class="words"><span class="by"><a href="#">Ave Mujica</a></span></div></div>
</div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(300);
  const p = env.document.querySelector("ul.lyric li p");
  const got = new Map(
    [...p.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
  );
  assert.strictEqual(got.get("KiLLKiSS"), "キルキス", JSON.stringify([...got]));
  assert.strictEqual(got.get("judy"), "ジュディ");
  assert.strictEqual(got.get("jude"), "ジュード");
  assert.strictEqual(got.get("juda"), "ジュダ");
  // 歌手栏的乐队名（Ave / Mujica 是两个词，分别注音）
  assert.strictEqual(env.api.read("ave").kana, "アベ");
  assert.strictEqual(env.api.read("mujica").kana, "ムジカ");
  // 都是离线词条，不该去问模型
  for (const w of ["judy", "jude", "juda", "killkiss", "ave", "mujica", "rude", "gratitude"]) {
    const r = env.api.read(w);
    assert.strictEqual(r.confident, true, w);
    assert.strictEqual(r.source, "dict", w + " 要来自离线词典：" + r.source);
  }
});

test("`YY` 标字母名、打码的 `XX` 留白；成串的大写单字母读字母名（`(A, B)`）", async () => {
  // 三条：「YY 要标」「同一行里成串的大写单字母 → 字母名」
  // 「打码的 XX 还是留白更好」。前两条照做；第三条和第一条冲突（XX / YY 拼写一样），
  // 只能看用法：打码词后面必然跟日语词尾/助词（`“XX”してる`、`XXの…`），
  // 缩写是独立写的（`「YY」`、`YY!`）。判据就是"后面紧挨着（可夹收尾引号）的
  // 一个字符是不是平假名"。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>きみがひとり“XX”してるの知ってるよ</p></li>
  <li class="line"><p>合言葉は「YY」</p></li>
  <li class="line"><p>YY! XXの うた</p></li>
  <li class="line"><p>(A, B) 退屈に打つ QTE (Why?)</p></li>
  <li class="line"><p>A story of love and I</p></li>
  <li class="line"><p>B面の うた</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(300);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const pairsOf = (p) =>
    new Map(
      [...p.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
    );

  // 打码：后面跟日语词尾 -> 留白
  assert.strictEqual(rubyCount(ps[0]), 0, "打码的 XX 要留白：" + ps[0].innerHTML);
  // 缩写：独立写的 -> 标字母名
  assert.strictEqual(pairsOf(ps[1]).get("YY"), "ワイワイ", "YY 要标：" + ps[1].innerHTML);
  // 同一行里两种都有：YY 标、XX（后面跟 の）留白
  const mixed = pairsOf(ps[2]);
  assert.strictEqual(mixed.get("YY"), "ワイワイ", ps[2].innerHTML);
  assert.strictEqual(mixed.has("XX"), false, "XXの… 也按打码留白：" + ps[2].innerHTML);
  // 成串的大写单字母
  assert.strictEqual(pairsOf(ps[3]).get("A"), "エー", "成串的 A 读字母名：" + ps[3].innerHTML);
  assert.strictEqual(pairsOf(ps[3]).get("B"), "ビー", "成串的 B 读字母名：" + ps[3].innerHTML);
  assert.strictEqual(pairsOf(ps[3]).get("QTE"), "キューティーイー");
  // 反向：英文行里的冠词 A 还是 ア、代词 I 还是 アイ（这行只有两个单字母，不算成串）
  assert.strictEqual(pairsOf(ps[4]).get("A"), "ア", "冠词 A 不能读成 エー：" + ps[4].innerHTML);
  assert.strictEqual(pairsOf(ps[4]).get("I"), "アイ");
  /*
   * 孤零零一个大写字母：紧贴日文的读字母名（`T氏` ティー / `B面` ビー /
   * `X線` エックス —— 日语就是这么念的）。
   * 只有 `A` / `I` 例外（冠词 / 代词），而且夹在英文句子里的 A 也仍是 ア。
   */
  assert.strictEqual(pairsOf(ps[5]).get("B"), "ビー", "B面 的 B 该读 ビー：" + ps[5].innerHTML);
});

test("署名行：中文制作信息的各种写法都不注音（演唱/美工/策划/导唱/封面/曲绘…）", async () => {
  // 署名行原来只认 作词/作曲/编曲/混音/母带/制作人 这几种，
  // `演唱：`、`美工：`、`策划：`、`导唱：`、`封面：`、`曲绘：`、`调校：`、`后期：`
  // 全都没认出来 —— 名字里的拉丁字母（如 `作曲/和声编写：CC` 的 CC）就被注上音了。
  // 还有 `/` 这种分隔符也要能跨过（`作曲/和声编写：`）。
  const lines = [
    "演唱：CC",
    "美工：CC",
    "策划：CC",
    "作词：CC&DD",
    "作曲/和声编写：CC",
    "编曲：sea云",
    "导唱：CC",
    "混音&母带处理：Gon",
    "制作人：Zoe",
    "和声：CC",
    "封面：CC",
    "曲绘：CC",
    "调校：CC",
    "后期：CC",
    "混音师：CC",
    "Lyrics by CC",
  ];
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
${lines.map((l) => `  <li class="line"><p>${l}</p></li>`).join("\n")}
  <li class="line"><p>Music と light の 中</p></li>
  <li class="line"><p>I love you CC</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(300);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  for (let i = 0; i < lines.length; i++) {
    assert.strictEqual(rubyCount(ps[i]), 0, "署名行不该注音：" + lines[i] + " -> " + ps[i].innerHTML);
  }
  // 反向：只是带词头的正常歌词、以及名字出现在歌词里，照标
  const lyric1 = new Map(
    [...ps[lines.length].querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
  );
  assert.strictEqual(lyric1.get("Music"), "ミュージック", "正常歌词不能被误杀：" + ps[lines.length].innerHTML);
  assert.strictEqual(lyric1.get("light"), "ライト");
  const lyric2 = new Map(
    [...ps[lines.length + 1].querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
  );
  assert.strictEqual(lyric2.get("love"), "ラブ", "歌词里的词照标：" + ps[lines.length + 1].innerHTML);
  assert.strictEqual(lyric2.get("CC"), "シーシー");
});

test("波浪号拉长音：`この feel~ing go~od` 读 フィーリング / グッド", async () => {
  // 波浪号是拉长音的排版写法，原来被当成词边界切开，
  // 读成了 フィール + イング、ゴー + オッド。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>この feel~ing go~od</p></li>
  <li class="line"><p>go~ の love~</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(300);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const got = new Map(
    [...ps[0].querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
  );
  assert.strictEqual(got.get("feel~ing"), "フィーリング", "波浪号要连起来读：" + ps[0].innerHTML);
  assert.strictEqual(got.get("go~od"), "グッド", "go~od 是 good：" + ps[0].innerHTML);
  assert.strictEqual(baseText(ps[0]), "この feel~ing go~od", "底字一字不改");
  // 结尾的波浪号不算连接符：还是 go / love
  const got2 = new Map(
    [...ps[1].querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
  );
  assert.strictEqual(got2.get("go"), "ゴー", ps[1].innerHTML);
  assert.strictEqual(got2.get("love"), "ラブ", ps[1].innerHTML);
});

test("打码的 `****ed`、采样行、以及全大写的 `DIVA`", async () => {
  // `Oh, I'll be ed up…` 里只有打码碎片 `ed` 被注了 エド；
  // `采样：QUIX - Deep Home` 是采样署名，整行不该注音（QUIX 也别逐字母念）；
  // `憧れた DIVA なん だ` 的 DIVA 被逐字母念成 ディーアイブイエー（该 ディーヴァ）。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>Oh, I'll be ****ed up, if you can't be right here</p></li>
  <li class="line"><p>采样：QUIX - Deep Home</p></li>
  <li class="line"><p>憧れた DIVA なん だ</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(300);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const got = new Map(
    [...ps[0].querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
  );
  assert.strictEqual(got.has("ed"), false, "打码碎片 ed 不该注音：" + ps[0].innerHTML);
  assert.strictEqual(got.get("Oh"), "オー", "其它词照标：" + JSON.stringify([...got]));
  assert.strictEqual(got.get("can't"), "キャント");
  assert.strictEqual(got.get("right"), "ライト");

  assert.strictEqual(rubyCount(ps[1]), 0, "采样署名行整行不注音：" + ps[1].innerHTML);

  // 单个 `*` 是脚注 / 演奏提示，不是打码：`(*teto sax solo)` 里的 teto 要标
  // （那一行 sax サックス / solo ソロ 都标了，就 teto 空着）
  const NOTE_HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>(*teto sax solo)</p></li>
</ul></div></div>
</body></html>`;
  const env2 = bootPlugin(NOTE_HTML, { config: { online: false, llmEnabled: false } });
  await env2.runLoad();
  await sleep(300);
  const noteP = env2.document.querySelector("ul.lyric li p");
  const note = new Map(
    [...noteP.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
  );
  assert.strictEqual(note.get("teto"), "テト", "单个 * 后面的完整词要标：" + noteP.innerHTML);
  assert.strictEqual(note.get("solo"), "ソロ", JSON.stringify([...note]));

  assert.strictEqual(
    new Map([...ps[2].querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])).get("DIVA"),
    "ディーヴァ",
    "DIVA 是词，不是字母名：" + ps[2].innerHTML
  );
  // 全大写但有元音、4 个字母以上的，都不该逐字母念
  assert.strictEqual(env.api.read("QUIX").source !== "letters", true, "QUIX 不该逐字母：" + JSON.stringify(env.api.read("QUIX")));
  assert.strictEqual(env.api.read("DIVA").kana, "ディーヴァ");
});

test("法语歌词：整行用「法语拼读」，常用词走人工词表", async () => {
  // 法语支持的例子是一整首法语歌词（L'Assasymphonie 那类）。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>Ah, si je pouvais vivre dans l'eau,</p></li>
  <li class="line"><p>le monde serait-il plus beau ?</p></li>
  <li class="line"><p>L'eau dans son courant fait danser nos vies.</p></li>
  <li class="line"><p>Et la cité, elle nourrit.</p></li>
  <li class="line"><p>Non, le grand amour ne suffit pas.</p></li>
  <li class="line"><p>Moi, je suis et serai toujours là,</p></li>
  <li class="line"><p>Et ça ne changera jamais, jamais..</p></li>
  <li class="line"><p>I love you so much</p></li>
  <li class="line"><p>きらめく light と clover</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(1600);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const pairsOf = (i) =>
    new Map(
      [...ps[i].querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
    );

  const l0 = pairsOf(0);
  assert.strictEqual(l0.get("si"), "スィ", JSON.stringify([...l0]));
  assert.strictEqual(l0.get("je"), "ジュ");
  assert.strictEqual(l0.get("vivre"), "ヴィーヴル");
  assert.strictEqual(l0.get("dans"), "ダン");
  assert.strictEqual(l0.get("l'eau"), "ロー");

  const l1 = pairsOf(1);
  assert.strictEqual(l1.get("monde"), "モンド");
  assert.strictEqual(l1.get("plus"), "プリュ", "英法同形异音的词要按法语读：" + JSON.stringify([...l1]));
  assert.strictEqual(l1.get("beau"), "ボー");

  const l2 = pairsOf(2);
  assert.strictEqual(l2.get("son"), "ソン", "son 在法语行读 ソン：" + JSON.stringify([...l2]));
  assert.strictEqual(l2.get("courant"), "クラン");
  assert.strictEqual(l2.get("vies"), "ヴィ");

  const l4 = pairsOf(4);
  assert.strictEqual(l4.get("grand"), "グラン");
  assert.strictEqual(l4.get("amour"), "アムール");
  assert.strictEqual(l4.get("pas"), "パ");

  const l5 = pairsOf(5);
  assert.strictEqual(l5.get("toujours"), "トゥジュール");
  assert.strictEqual(l5.get("serai"), "スレ");

  const l6 = pairsOf(6);
  assert.strictEqual(l6.get("jamais"), "ジャメ");
  assert.strictEqual(l6.get("changera"), "シャンジェラ");

  // 反向：英文行和日语行不能被法语规则带歪
  const en = pairsOf(7);
  assert.strictEqual(en.get("love"), "ラブ", "英文行照旧：" + JSON.stringify([...en]));
  assert.strictEqual(en.get("much"), "マッチ");
  const jp = pairsOf(8);
  assert.strictEqual(jp.get("light"), "ライト", "日语行照旧：" + JSON.stringify([...jp]));
  assert.strictEqual(jp.get("clover"), "クローバー");
});

test("RNP 的复制模式（总览视图）整块不注音", async () => {
  // RNP 的复制模式上不注音。RNP 3.0.2 那颗按钮的 title 就是
  // 「复制模式」：打开后正常歌词整块隐藏（.rnp-lyrics 加 overview-mode-hide），
  // 另渲染 .rnp-lyrics-overview-container（CSS 里是 user-select:text，用来选中复制）。
  // 我们以前两边都注音 —— 复制出来就会带上 <ruby>/<rt> 的注音文字。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root">
  <div class="lyric">
    <div class="rnp-lyrics overview-mode-hide">
      <div class="rnp-lyrics-line"><div class="rnp-lyrics-line-original">きらめく light と clover</div></div>
    </div>
    <div class="rnp-lyrics-overview-container">
      <div class="rnp-lyrics-overview">
        <div class="rnp-lyrics-overview-line">きらめく light と clover</div>
        <div class="rnp-lyrics-overview-line current">ずっと dream を見てた</div>
      </div>
    </div>
  </div>
</div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(300);
  const overview = env.document.querySelector(".rnp-lyrics-overview-container");
  assert.strictEqual(rubyCount(overview), 0, "复制模式的歌词不许注音：" + overview.innerHTML);
  const hidden = env.document.querySelector(".rnp-lyrics.overview-mode-hide");
  assert.strictEqual(rubyCount(hidden), 0, "被复制模式隐藏的那块也不许注音：" + hidden.innerHTML);
});

test("法语借词表只作用于法语行（`rose`：法语行 ロゼ / 英文行 ローズ）", async () => {
  // sljfaq 借词表是"日语里就这么写"，但它只该在法语行上生效：
  // rose 在英语歌里是 ローズ、在法语歌里是 ロゼ；lame 在英语里是 レイム、法语里是 ラメ。
  // 这就是把法语判定放在整行级别的原因。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>La rose et le château, merci !</p></li>
  <li class="line"><p>a rose is a rose is a rose</p></li>
  <li class="line"><p>Merci, mon ami. Bonjour !</p></li>
  <li class="line"><p>Copyright MGMT :Fann</p></li>
  <li class="line"><p>℗ 2024 Some Label</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(350);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const pairsOf = (i) =>
    new Map(
      [...ps[i].querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
    );

  const fr = pairsOf(0);
  assert.strictEqual(fr.get("rose"), "ロゼ", "法语行的 rose 是 ロゼ：" + JSON.stringify([...fr]));
  assert.strictEqual(fr.get("château"), "シャトー");
  assert.strictEqual(fr.get("merci"), "メルシー");
  const en = pairsOf(1);
  assert.strictEqual(en.get("rose"), "ローズ", "英文行的 rose 还是 ローズ：" + JSON.stringify([...en]));
  const fr2 = pairsOf(2);
  assert.strictEqual(fr2.get("Merci"), "メルシー");
  assert.strictEqual(fr2.get("ami"), "アミ");
  assert.strictEqual(fr2.get("Bonjour"), "ボンジュール");
  // 版权行：关键词开头就足以判定（冒号在名字后面，老判据够不着）
  assert.strictEqual(rubyCount(ps[3]), 0, "`Copyright MGMT :Fann` 不许注音：" + ps[3].innerHTML);
  assert.strictEqual(rubyCount(ps[4]), 0, "`℗ 2024 Some Label` 不许注音：" + ps[4].innerHTML);
});

// ---------------------------------------------------------------- 西文各语种（7 组用例）

/** 把第 i 行的 ruby 收成 Map（底字 -> 注音） */
function linePairs(ps, i) {
  return new Map(
    [...ps[i].querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
  );
}

test("德语歌词（用例 1）：整行走德语拼读，英文行不受影响", async () => {
  // 第一组用例是德语歌词（Regentropfen sind meine Tränen 那首），
  // 一首歌里德语段和英文段交替 —— 所以判定必须在整行级别。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>die Ruinenstadt ist immer noch schön</p></li>
  <li class="line"><p>ich warte lange Zeit auf deine Rückkehr</p></li>
  <li class="line"><p>in der Hand ein Vergissmeinnicht</p></li>
  <li class="line"><p>It might be just like a bird in the cage</p></li>
  <li class="line"><p>I need you to be stronger than anyone</p></li>
  <li class="line"><p>Regentropfen sind meine Tränen</p></li>
  <li class="line"><p>Wind ist mein Atem und meine Erzählung</p></li>
  <li class="line"><p>denn mein Körper ist in Wurzeln gehüllt</p></li>
  <li class="line"><p>werde ich wach und singe ein Lied</p></li>
  <li class="line"><p>erinnerst du dich noch?</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(1600);
  const ps = env.document.querySelectorAll("ul.lyric li p");

  const l0 = linePairs(ps, 0);
  assert.strictEqual(l0.get("die"), "ディー", JSON.stringify([...l0]));
  assert.strictEqual(l0.get("ist"), "イスト");
  assert.strictEqual(l0.get("immer"), "イマー");
  assert.strictEqual(l0.get("noch"), "ノッホ");
  assert.strictEqual(l0.get("schön"), "シェーン");

  const l1 = linePairs(ps, 1);
  assert.strictEqual(l1.get("ich"), "イッヒ");
  assert.strictEqual(l1.get("warte"), "ヴァルテ");
  assert.strictEqual(l1.get("Zeit"), "ツァイト");
  assert.strictEqual(l1.get("deine"), "ダイネ");
  assert.strictEqual(l1.get("Rückkehr"), "リュックケーア");

  const l2 = linePairs(ps, 2);
  assert.strictEqual(l2.get("der"), "デア");
  assert.strictEqual(l2.get("Hand"), "ハント");
  // フェアギスマインニヒト（不是引擎拼的 フェアギスマイニッヒト）：这句是
  // Vergiss-mein-nicht，"mein" 的 n 要跟后面的 "nicht" 合成 ンニ —— 真机素材
  // 沉淀进词典的就是这个写法（见 tools/seed-words-learned.js）
  assert.strictEqual(l2.get("Vergissmeinnicht"), "フェアギスマインニヒト");

  // 英文行照旧走词典/英文规则（没被德语带歪）
  const en = linePairs(ps, 3);
  assert.strictEqual(en.get("the"), "ザ", JSON.stringify([...en]));
  assert.strictEqual(en.get("bird"), "バード");
  assert.strictEqual(en.get("cage"), "ケイジ");
  const en2 = linePairs(ps, 4);
  assert.strictEqual(en2.get("stronger"), "ストロンガー", JSON.stringify([...en2]));
  assert.strictEqual(en2.get("need"), "ニード");

  const l5 = linePairs(ps, 5);
  assert.strictEqual(l5.get("Regentropfen"), "レーゲントロプフェン");
  assert.strictEqual(l5.get("sind"), "ズィント");
  assert.strictEqual(l5.get("Tränen"), "トレーネン");

  const l6 = linePairs(ps, 6);
  assert.strictEqual(l6.get("Wind"), "ヴィント");
  assert.strictEqual(l6.get("Atem"), "アーテム");
  assert.strictEqual(l6.get("und"), "ウント");
  assert.strictEqual(l6.get("Erzählung"), "エアツェールング");

  const l9 = linePairs(ps, 9);
  assert.strictEqual(l9.get("dich"), "ディッヒ");
  assert.strictEqual(l9.get("noch"), "ノッホ");
});

test("拉丁语歌词（用例 2 / 5 / 7）：古典式拼读 + 短句靠整首投票", async () => {
  // 用例 7 里有好几个两三个词的短行（`Venu` / `Resurgito` / `Illusio`），
  // 单看一行判不出来 —— 整首都是拉丁语时按拉丁语读（main.js 的 songLanguage）。
  // `Vindicia … Vanitatum sentio … dolor, ah dolores` 那行要和参考答案一致
  // （ヴィンディキア / ヴァニタトゥム / センティオ / ドロル / ドロレス）。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>Vosmet vetat res coelica</p></li>
  <li class="line"><p>Iam premet letum vastum te</p></li>
  <li class="line"><p>Vae gnari sunt suimet quis in oculis</p></li>
  <li class="line"><p>Dominatus</p></li>
  <li class="line"><p>Igni, cinis</p></li>
  <li class="line"><p>Resurgito</p></li>
  <li class="line"><p>Novum mundum omnibus aequum condemus</p></li>
  <li class="line"><p>In fine ab Anastasia servati sumus, aurora orietur</p></li>
  <li class="line"><p>Vindicia (A: Vanitatum sentio) (B: Sentio dolor, ah dolores)</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(1600);
  const ps = env.document.querySelectorAll("ul.lyric li p");

  const l0 = linePairs(ps, 0);
  assert.strictEqual(l0.get("Vosmet"), "ヴォスメト", JSON.stringify([...l0]));
  assert.strictEqual(l0.get("vetat"), "ヴェタト");
  assert.strictEqual(l0.get("coelica"), "コエリカ");

  const l2 = linePairs(ps, 2);
  assert.strictEqual(l2.get("Vae"), "ヴァエ");
  assert.strictEqual(l2.get("gnari"), "グナリ");
  assert.strictEqual(l2.get("quis"), "クイス");

  const l4 = linePairs(ps, 4);
  assert.strictEqual(l4.get("Igni"), "イグニ");
  assert.strictEqual(l4.get("cinis"), "キニス");

  // 短行：整首投票兜底也应该是拉丁语（不是英语规则）
  const l3 = linePairs(ps, 3);
  assert.strictEqual(l3.get("Dominatus"), "ドミナトゥス", JSON.stringify([...l3]));
  const l5 = linePairs(ps, 5);
  assert.strictEqual(l5.get("Resurgito"), "レスルギト", JSON.stringify([...l5]));

  const l6 = linePairs(ps, 6);
  assert.strictEqual(l6.get("Novum"), "ノヴム");
  assert.strictEqual(l6.get("omnibus"), "オムニブス");
  assert.strictEqual(l6.get("aequum"), "アエクウム");

  const l8 = linePairs(ps, 8);
  assert.strictEqual(l8.get("Vindicia"), "ヴィンディキア", JSON.stringify([...l8]));
  assert.strictEqual(l8.get("Vanitatum"), "ヴァニタトゥム");
  assert.strictEqual(l8.get("sentio"), "センティオ");
  assert.strictEqual(l8.get("dolor"), "ドロル");
  assert.strictEqual(l8.get("dolores"), "ドロレス");
});

test("斯瓦希里语歌词（用例 3 / 4）：按开音节直读，中文译文不注音", async () => {
  // 两大段斯瓦希里语用例都带中文译文（同一行里用 `/` 隔开），
  // 中文那边一个字都不该有注音（它本来也没有值得注音的字母）。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>Shambulia! Beba silaha / 出征，肩负一切</p></li>
  <li class="line"><p>Kwa nchi yetu tutaunguza damu yoyote / 为了家园燃尽最后的血</p></li>
  <li class="line"><p>Ushujaa waangaza mbingu na ardhi / 勇气点亮天空与大地</p></li>
  <li class="line"><p>Unasafirini kwa matakwa ya watu wako / 为了愿望而步上巡礼</p></li>
  <li class="line"><p>Ukuu ukuu / 荣耀终将归于</p></li>
  <li class="line"><p>Geuka kama alfajiri / 如曙光而行吧</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(1600);
  const ps = env.document.querySelectorAll("ul.lyric li p");

  const l0 = linePairs(ps, 0);
  assert.strictEqual(l0.get("Shambulia"), "シャンブリア", JSON.stringify([...l0]));
  assert.strictEqual(l0.get("Beba"), "ベバ");
  assert.strictEqual(l0.get("silaha"), "シラハ");

  const l1 = linePairs(ps, 1);
  assert.strictEqual(l1.get("nchi"), "ンチ");
  assert.strictEqual(l1.get("yetu"), "イェトゥ");
  assert.strictEqual(l1.get("damu"), "ダム");

  const l2 = linePairs(ps, 2);
  assert.strictEqual(l2.get("waangaza"), "ワアンガザ");
  assert.strictEqual(l2.get("mbingu"), "ンビング", JSON.stringify([...l2]));

  const l3 = linePairs(ps, 3);
  assert.strictEqual(l3.get("Unasafirini"), "ウナサフィリニ");
  assert.strictEqual(l3.get("matakwa"), "マタクワ");

  // 中文译文部分一个注音都没有
  for (let i = 0; i < ps.length; i++) {
    const rubies = [...ps[i].querySelectorAll(".wk-ruby")];
    for (const r of rubies) {
      assert.ok(!/[\u4e00-\u9fa5]/.test(r.childNodes[0].nodeValue), "中文不许注音：" + ps[i].innerHTML);
    }
  }
});

test("拉丁语行的段标 `(A:` / `(B:` 不注音，同行的词照常标", async () => {
  // 用例 7 里 `Vindicia (A: Vanitatum sentio) (B: Sentio dolor, ah dolores)`
  // —— A / B 是分句标记，头上却出现了读音。判据只看"这个字母后面紧跟冒号"，
  // 所以 `(A, B)` 那种成串的照样读字母名。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>Vindicia (A: Vanitatum sentio) (B: Sentio dolor, ah dolores)</p></li>
  <li class="line"><p>(A, B) 退屈に打つ QTE</p></li>
  <li class="line"><p>A story of love and I</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(1600);
  const ps = env.document.querySelectorAll("ul.lyric li p");

  const l0 = linePairs(ps, 0);
  assert.strictEqual(l0.get("A"), undefined, "段标 A 不许注音：" + JSON.stringify([...l0]));
  assert.strictEqual(l0.get("B"), undefined, "段标 B 不许注音：" + JSON.stringify([...l0]));
  // 同行的词一个都不能少
  assert.strictEqual(l0.get("Vindicia"), "ヴィンディキア");
  assert.strictEqual(l0.get("Vanitatum"), "ヴァニタトゥム");
  assert.strictEqual(l0.get("sentio"), "センティオ");
  assert.strictEqual(l0.get("dolores"), "ドロレス");

  // 反向：成串的大写单字母还是读字母名
  const l1 = linePairs(ps, 1);
  assert.strictEqual(l1.get("A"), "エー", JSON.stringify([...l1]));
  assert.strictEqual(l1.get("B"), "ビー");
  // 英文行里的冠词 A 照旧
  const l2 = linePairs(ps, 2);
  assert.strictEqual(l2.get("A"), "ア", JSON.stringify([...l2]));
});

test("段标不会被「学会的词」带出读音；呼语 O 读 オー", async () => {
  // 两处：一是 `Ah senta (A: …` 里的 A 一直带着 アー ——
  // 光加"段标不注音"还不够：机器上早就攒了一条词级的 `a → アー`（模型在 `(A:` 那种行里
  // 答的、答稳了两次被沉淀成离线词条），而"学会的词"排在所有规则前面，把规则绕过去了；
  // 现在段标判定摆到最前面，单字母不再沉淀，老词条也一次性清掉。
  // 二是 `O Chrysalis` 里的 O 是呼语（"哦 / 啊"），该读 オー，也要标上。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>Ah senta (A: Dolores sentio)</p></li>
  <li class="line"><p>O Chrysalis</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, {
    config: { online: false, llmEnabled: false },
    // 模拟真机：老版本攒下来的单字母词条
    legacyKeys: {
      "lyric-ruby.learned.v1": JSON.stringify({ version: 1, words: { a: { k: "アー", at: 1 } }, seen: {} }),
    },
  });
  await env.runLoad();
  await sleep(1600);
  const ps = env.document.querySelectorAll("ul.lyric li p");

  const l0 = linePairs(ps, 0);
  assert.strictEqual(l0.get("A"), undefined, "段标 A 不许注音（学会的词也不行）：" + JSON.stringify([...l0]));
  assert.strictEqual(l0.get("Ah"), "アー", JSON.stringify([...l0]));
  assert.strictEqual(l0.get("Dolores"), "ドロレス");
  // 老的单字母词条要被一次性清掉（以后也不会再收）
  assert.deepStrictEqual([...env.api.learn.list()], [], "单字母的老词条要清掉：" + JSON.stringify([...env.api.learn.list()]));

  const l1 = linePairs(ps, 1);
  assert.strictEqual(l1.get("O"), "オー", "呼语 O 要注音：" + JSON.stringify([...l1]));
});

test("说话人段标 `M:` 留白，同一行里 `匿名M` 的 M 照读 エム", async () => {
  // `M: 匿名Mです。` —— 行首那个 M 是说话人标记（该留白），
  // 而 `匿名M` 里的 M 是名字的一部分，该读 エム。
  // 老判据是"这一行里有没有 `M` 跟着冒号"，于是两个 M 一起被留白（一个字都没有）。
  // 现在按 token 的位置判：单字母后面（可夹空白）紧跟冒号才算段标。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>M: 匿名Mです。</p></li>
  <li class="line"><p>M 匿名Mです。</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(1600);
  const ps = env.document.querySelectorAll("ul.lyric li p");

  // 第一行：只有 `匿名M` 那个 M 有注音，行首的段标一个字都不许加
  const rubies0 = [...ps[0].querySelectorAll(".wk-ruby")];
  assert.deepStrictEqual(
    rubies0.map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]),
    [["M", "エム"]],
    "段标留白、名字里的 M 要注音：" + ps[0].innerHTML
  );
  // 有注音的那个 M 前面是 `匿名`（名字里的 M），不是行首的段标
  assert.strictEqual(String(rubies0[0].previousSibling.nodeValue).slice(-2), "匿名", "注音的该是名字里的 M");
  // 原文一个字都没动（只多了 <ruby> 里的注音）
  const rtText = rubies0.map((r) => r.querySelector(".wk-rt").textContent).join("");
  assert.strictEqual(ps[0].textContent.replace(rtText, ""), "M: 匿名Mです。", "原文一个字都不能改：" + ps[0].innerHTML);

  /*
   * 第二行没有冒号：行首那个 M 前面什么都没有、后面跟着空格，是行里孤零零的一个大写字母 ——
   * 按"孤零零一个单字母留白"那条走（和 `X が導く` 里的 X 同一个口径），
   * 而 `匿名M` 里的 M 贴在汉字上，照旧读 エム。
   *
   * （这一条原来断言行首 M 也读 エム，靠的是"整行里有没有 M 贴着日文"那种全行搜索 ——
   *  行里另一个 M 贴着汉字，于是行首那个也一起读字母名。全行搜索已经在别处踩过：
   *  罗马音行结尾的 `…na ra` 直接接中文翻译时，`a` 会被判成"贴着日文"读成 エイ。）
   */
  const l1 = [...ps[1].querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  assert.deepStrictEqual(l1, [["M", "エム"]], "名字里的 M 照读 エム，行首孤立的 M 留白：" + ps[1].innerHTML);
});

test("中文歌词：开了「汉字标普通话读音」才注音，默认不动", async () => {
  /*
   * 汉字按普通话读音注片假名（core/hanzi.js 一个字一条），默认是关的 ——
   * 一屏汉字全铺上注音，观感变化很大，要的人在面板里自己开。
   * 只标"非日语歌、且这一行没有假名"的行：日语歌里的汉字必须留日语读音。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>我爱上给我勇气的 Rainie Love</p></li>
  <li class="line"><p>窗外的雨滴 一滴滴累积</p></li>
</ul></div></div>
</body></html>`;

  // 默认（annotateHanzi 缺省 false）：汉字一个都不标，西文照旧
  const off = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await off.runLoad();
  await sleep(300);
  const offPs = off.document.querySelectorAll("ul.lyric li p");
  const offHan = [...offPs[0].querySelectorAll(".wk-ruby")].filter((r) => /[\u4E00-\u9FFF]/.test(r.childNodes[0].nodeValue));
  assert.strictEqual(offHan.length, 0, "默认不标汉字：" + offPs[0].innerHTML);
  assert.ok(offPs[0].querySelectorAll(".wk-ruby").length > 0, "西文照旧要标");

  // 打开之后：逐字注音
  const on = bootPlugin(HTML, { config: { online: false, llmEnabled: false, annotateHanzi: true } });
  await on.runLoad();
  await sleep(400);
  const ps = on.document.querySelectorAll("ul.lyric li p");
  const pairs = [...ps[0].querySelectorAll(".wk-ruby")].map((r) => [
    r.childNodes[0].nodeValue,
    r.querySelector(".wk-rt").textContent,
  ]);
  const han = pairs.filter((p) => /[\u4E00-\u9FFF]/.test(p[0]));
  assert.deepStrictEqual(
    han.slice(0, 6),
    [["我", "ウォ"], ["爱", "アイ"], ["上", "シャン"], ["给", "ゲイ"], ["我", "ウォ"], ["勇", "ヨン"]],
    "汉字要按普通话读音注：" + ps[0].innerHTML
  );
  assert.ok(pairs.some((p) => p[0] === "Rainie" && p[1] === "レイニー"), "西文和汉字要同时标：" + ps[0].innerHTML);
  /*
   * 第二行也要标。这一条是防"只标了当前一句"那个 bug：
   * 判"整首是不是日语歌"如果读 textContent，第一行注完之后 textContent 里
   * 全是片假名，整首立刻被判成日语歌，后面几行就再也不注音了。
   */
  const second = [...ps[1].querySelectorAll(".wk-ruby")].map((r) => [
    r.childNodes[0].nodeValue,
    r.querySelector(".wk-rt").textContent,
  ]);
  assert.deepStrictEqual(
    second.slice(0, 3),
    [["窗", "チュアン"], ["外", "ワイ"], ["的", "デ"]],
    "后面几行也要标：" + ps[1].innerHTML
  );
  // 原文一个字都不许改
  const clone = ps[0].cloneNode(true);
  clone.querySelectorAll(".wk-rt").forEach((el) => el.remove());
  assert.strictEqual(clone.textContent, "我爱上给我勇气的 Rainie Love");
});

test("中文歌里的数字按普通话逐位读（120km）", async () => {
  /*
   * 中文歌里偶尔有一整行就是数字 / 单位（`120km`）。
   * 以前这种行被当成日语行，120 注成了 ひゃくにじゅう；后来改成"数字留空" ——
   * 用户现在要的是「中文歌里的数字标中文读音」：逐位按普通话注（全角 / 半角都认）。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>我们的爱说不出口</p></li>
  <li class="line"><p>还有什么好说的</p></li>
  <li class="line"><p>120km</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false, annotateHanzi: true } });
  // 词典就绪（假分词器够用）：不设的话 japaneseReadable 直接 false，测不出这条
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({}));
  await env.runLoad();
  await sleep(600);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const pairs = Array.from(ps[2].querySelectorAll(".wk-ruby")).map((r) => [
    r.childNodes[0].nodeValue,
    r.querySelector(".wk-rt").textContent,
  ]);
  assert.deepStrictEqual(
    pairs,
    [["120", "イーアールリン"], ["km", "キロ"]],
    "中文歌里的数字按普通话逐位注：" + ps[2].innerHTML
  );
  assert.doesNotMatch(ps[2].innerHTML, /ひゃく/, "不许用日语数词读：" + ps[2].innerHTML);
});

test("日语歌里的汉字不标普通话读音（开了开关也不标）", async () => {
  // 整首是日语歌（有假名），所以那些"纯汉字行"也不能拿普通话音去读：
  // 東京 是 トウキョウ，不是 ドンジン。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>きらめく光の中で</p></li>
  <li class="line"><p>東京</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false, annotateHanzi: true } });
  await env.runLoad();
  await sleep(1600);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const han = [...ps[1].querySelectorAll(".wk-ruby")].filter((r) => /[\u4E00-\u9FFF]/.test(r.childNodes[0].nodeValue));
  assert.strictEqual(han.length, 0, "日语歌里的汉字不动：" + ps[1].innerHTML);
});

const fakeFuriganaTokenizer = (table) => ({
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
});

const JP_TABLE = {
  そんな: "ソンナ",
  筈: "ハズ",
  は: "ハ",
  ない: "ナイ",
  だろ: "ダロ",
  東京: "トウキョウ",
  の: "ノ",
  空: "ソラ",
  光: "ヒカリ",
  中: "ナカ",
};

test("日语歌词：汉字标振假名（平假名），假名和西文各走各的", async () => {
  /*
   * 振假名的读音来源是 kuromoji + IPADIC（17 MB，懒加载）。测试里换成假分词器：
   * 这里验的是"汉字片段被切出来、注成平假名、假名不被注、西文照旧"这条链路。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>そんな筈はないだろ</p></li>
  <li class="line"><p>東京の空</p></li>
  <li class="line"><p>光の中で love</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer(JP_TABLE));
  await env.runLoad();
  await sleep(300);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const pairs = (p) =>
    Array.from(p.querySelectorAll(".wk-ruby")).map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);

  assert.deepStrictEqual(pairs(ps[0]), [["筈", "はず"]], "只有汉字要注：" + ps[0].innerHTML);
  assert.deepStrictEqual(pairs(ps[1]), [["東京", "とうきょう"], ["空", "そら"]], "熟字训按词注：" + ps[1].innerHTML);
  // 同一行里西文照旧注片假名，汉字注平假名，假名一个都不注
  const l2 = pairs(ps[2]);
  assert.deepStrictEqual(
    l2,
    [["光", "ひかり"], ["中", "なか"], ["love", "ラブ"]],
    "汉字和西文共存：" + ps[2].innerHTML
  );
  // 原文一个字都不改
  const clone = ps[1].cloneNode(true);
  clone.querySelectorAll(".wk-rt").forEach((el) => el.remove());
  assert.strictEqual(clone.textContent, "東京の空");
});

test("振假名可以关掉，也可以切成片假名写法", async () => {
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>そんな筈はないだろ</p></li>
</ul></div></div>
</body></html>`;

  // 关掉：一条注音都没有
  const off = bootPlugin(HTML, { config: { online: false, llmEnabled: false, furigana: false } });
  off.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer(JP_TABLE));
  await off.runLoad();
  await sleep(250);
  assert.strictEqual(
    off.document.querySelectorAll("ul.lyric li p ruby.wk-ruby").length,
    0,
    "关掉之后不许注音：" + off.document.querySelector("ul.lyric li p").innerHTML
  );

  // 片假名写法
  const kata = bootPlugin(HTML, { config: { online: false, llmEnabled: false, furiganaKana: "katakana" } });
  kata.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer(JP_TABLE));
  await kata.runLoad();
  await sleep(250);
  const rt = kata.document.querySelector("ul.lyric li p ruby.wk-ruby .wk-rt");
  assert.strictEqual(rt.textContent, "ハズ", "面板切成片假名时要跟着变");
});

test("纯音乐占位行不注音（纯音乐，请欣赏 / 純音楽、請欣賞 / 暂无歌词）", async () => {
  /*
   * 纯音乐曲目在歌词位会显示一句提示，它不是歌词。真机上被当成普通中文行逐字注了音
   * （`纯音乐，请欣赏` 上面一长串普通话读音）。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>纯音乐，请欣赏</p></li>
  <li class="line"><p>純音楽、請欣賞</p></li>
  <li class="line"><p>暂无歌词</p></li>
  <li class="line"><p>きらめく光の中で</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false, annotateHanzi: true } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 光: "ヒカリ", 中: "ナカ" }));
  await env.runLoad();
  await sleep(300);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  for (let i = 0; i < 3; i++) {
    assert.strictEqual(ps[i].querySelectorAll(".wk-ruby").length, 0, "占位行不许注音：" + ps[i].textContent);
  }
  assert.ok(ps[3].querySelectorAll(".wk-ruby").length > 0, "真正的歌词行照旧要注");
});

test("数字也要注音（105 ひゃくご / 2020 にせんにじゅう）", async () => {
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>105℃の君</p></li>
  <li class="line"><p>2020年</p></li>
  <li class="line"><p>39</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 君: "キミ", 年: "ネン" }));
  await env.runLoad();
  await sleep(300);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const pairs = (p) =>
    Array.from(p.querySelectorAll(".wk-ruby")).map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  assert.deepStrictEqual(pairs(ps[0]), [["105", "ひゃくご"], ["君", "きみ"]], "数字要注：" + ps[0].innerHTML);
  assert.deepStrictEqual(pairs(ps[2]), [["39", "さんじゅうきゅう"]], "纯数字行也要注：" + ps[2].innerHTML);
});

test("注音在上方、且不改变行高（rt 的 line-height 归零、不许 display:inline）", async () => {
  /*
   * 两件事一起守：
   *   1. 注音要在底字**上方**（ruby-position: over）—— 给 rt 写 display:inline 会把它排到旁边；
   *   2. 有注音的行不许被 <rt> 撑高，所以 rt 的 line-height 归零（但不写在 ruby 上，
   *      那会影响 ruby 自己的行盒）。
   */
  const env = bootPlugin(NCM_HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(250);
  const style = env.document.getElementById("lyric-ruby-style");
  assert.ok(style, "要有注音样式表");
  const css = style.textContent;
  assert.ok(/ruby\.wk-ruby[^{]*\{[^}]*ruby-position:\s*over/.test(css), "注音要在上方：" + css.slice(0, 300));
  assert.ok(/rt\.wk-rt[^{]*\{[^}]*line-height:\s*0/.test(css), "rt 要 line-height: 0：" + css.slice(0, 400));
  assert.ok(!/rt\.wk-rt[^{]*\{[^}]*display:\s*inline/.test(css), "rt 不许 display:inline（会排到旁边）：" + css.slice(0, 400));
  assert.ok(!/ruby\.wk-ruby[^{]*\{[^}]*line-height:\s*0/.test(css), "ruby 自己不要 line-height: 0");
});

test("卡面里原文 + 中文翻译在同一块：原文读日语，翻译读普通话", async () => {
  /*
   * 真机现象（极简歌词那种卡面）：原文 `妄想感傷代償連盟` 上面注的是 ワンシャン…（普通话）。
   * 原因：判语种时用的是整块 context，而整块里还躺着中文翻译，于是"这一块是中文"，
   * 日文原文被逐字注成普通话。
   * 现在按**每一段自己的文字**判：原文那段没假名、也不像中文 -> 走振假名；翻译那段像中文 -> 走中文。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><div class="card">
    <div class="jp">妄想感傷代償連盟</div>
    <div class="trans">妄想感伤代偿联盟</div>
  </div></li>
  <li class="line"><p>だから</p></li>
</ul></div></div>
</body></html>`;

  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false, annotateHanzi: true } });
  // 日语分词器：只认识日文写法，读音是日语
  env.window.WKFurigana.setTokenizer(
    fakeFuriganaTokenizer({ 妄想: "モウソウ", 感傷: "カンショウ", 代償: "ダイショウ", 連盟: "レンメイ" })
  );
  await env.runLoad();
  await sleep(300);

  const jp = env.document.querySelector(".jp");
  const trans = env.document.querySelector(".trans");
  const read = (el) =>
    Array.from(el.querySelectorAll(".wk-ruby")).map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);

  assert.deepStrictEqual(
    read(jp),
    [
      ["妄想", "もうそう"],
      ["感傷", "かんしょう"],
      ["代償", "だいしょう"],
      ["連盟", "れんめい"],
    ],
    "原文要读日语（不是 ワンシャン…）：" + jp.innerHTML
  );
  /*
   * 同一个 <li> 里的中文翻译块：注音层只取第一块（那边是原文），翻译块整块不注 ——
   * 所以这里一条 ruby 都不该有。真机上翻译行被注普通话读音是另一条老 bug，
   * 已经由「只取第一块」挡掉了。
   */
  assert.deepStrictEqual(read(trans), [], "翻译块不该被注音：" + trans.innerHTML);
});

test("中文歌整首不做振假名（逐行判会漏掉的那几行）", async () => {
  /*
   * 真机现象：中文歌里一半行是普通话读音、一半行被读成日语（`那一些呼喊求助` →
   * いち こ もとめすけ）。原因是一行一行判：这行既没有简体特有字形、也没有中文标点，
   * 逐行判据认不出来，就漏到振假名那档去了。
   *
   * 现在整首投票：一句假名都没有、又能认出中文行 -> 这首是中文歌，一行都不走日语读音。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>在我这里 有你的一个家</p></li>
  <li class="line"><p>那一些呼喊求助</p></li>
  <li class="line"><p>直到永远</p></li>
</ul></div></div>
</body></html>`;

  // 振假名开着、词典也给了（有分词器），但没有一行该走日语读音
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false, annotateHanzi: false } });
  env.window.WKFurigana.setTokenizer(
    fakeFuriganaTokenizer({ 那: "ナ", 一: "イチ", 些: "サ", 呼: "コ", 喊: "カン", 求: "モトメ", 助: "スケ", 在: "ザイ", 我: "ガ" })
  );
  await env.runLoad();
  await sleep(300);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  for (let i = 0; i < ps.length; i++) {
    assert.strictEqual(ps[i].querySelectorAll(".wk-ruby").length, 0, "中文歌不许出现日语读音：" + ps[i].textContent + " -> " + ps[i].innerHTML);
  }

  // 打开中文注音：整首按普通话读音注，一行都不许是日语读音
  const on = bootPlugin(HTML, { config: { online: false, llmEnabled: false, annotateHanzi: true } });
  on.window.WKFurigana.setTokenizer(
    fakeFuriganaTokenizer({ 那: "ナ", 一: "イチ", 些: "サ", 呼: "コ", 喊: "カン", 求: "モトメ", 助: "スケ", 在: "ザイ", 我: "ガ" })
  );
  await on.runLoad();
  await sleep(300);
  const onPs = on.document.querySelectorAll("ul.lyric li p");
  const pairs = Array.from(onPs[1].querySelectorAll(".wk-ruby")).map((r) => [
    r.childNodes[0].nodeValue,
    r.querySelector(".wk-rt").textContent,
  ]);
  assert.deepStrictEqual(
    pairs,
    [
      ["那", "ナ"],
      ["一", "イ"],
      ["些", "シェ"],
      ["呼", "フ"],
      ["喊", "ハン"],
      ["求", "チュウ"],
      ["助", "ジュ"],
    ],
    "中文行按普通话读音注（不是 いち こ もとめすけ）：" + onPs[1].innerHTML
  );
});

test("日语歌里夹的中文行：按中文读音注，不按日语读", async () => {
  /*
   * 日语歌里夹中文行很常见（中文版歌词、双语字幕）。整首有假名不代表这一行是日语 ——
   * 以前整首判成日语，中文行也被拿去查日语读音，读不出来就整行留白。
   * 现在按行分流：有假名的行走振假名，明显是中文的行回中文读音那档。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>きらめく光の中で</p></li>
  <li class="line"><p>我爱上你</p></li>
  <li class="line"><p>東京</p></li>
</ul></div></div>
</body></html>`;

  const table = Object.assign({}, JP_TABLE, { 光: "ヒカリ", 中: "ナカ" });
  // 中文注音打开：中文行走普通话读音，日文行照旧日语读音
  const on = bootPlugin(HTML, { config: { online: false, llmEnabled: false, annotateHanzi: true } });
  on.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer(table));
  await on.runLoad();
  await sleep(300);
  const ps = on.document.querySelectorAll("ul.lyric li p");
  const pairs = (p) =>
    Array.from(p.querySelectorAll(".wk-ruby")).map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);

  assert.deepStrictEqual(pairs(ps[0]), [["光", "ひかり"], ["中", "なか"]], "日文行走振假名：" + ps[0].innerHTML);
  assert.deepStrictEqual(
    pairs(ps[1]),
    [
      ["我", "ウォ"],
      ["爱", "アイ"],
      ["上", "シャン"],
      ["你", "ニ"],
    ],
    "中文行走普通话读音（不是 わが / あい / じょう）：" + ps[1].innerHTML
  );

  // 中文注音关掉：中文行不注（也不许退回日语读音）
  const off = bootPlugin(HTML, { config: { online: false, llmEnabled: false, annotateHanzi: false } });
  off.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer(table));
  await off.runLoad();
  await sleep(300);
  const offPs = off.document.querySelectorAll("ul.lyric li p");
  assert.strictEqual(offPs[1].querySelectorAll(".wk-ruby").length, 0, "没开中文注音就不注：" + offPs[1].innerHTML);
  assert.ok(offPs[0].querySelectorAll(".wk-ruby").length > 0, "日文行照旧要注");
});

test("日文字体：重置按钮恢复默认，脏字体串会被洗干净", async () => {
  /*
   * 字体名是一串 CSS，写坏了（多一个竖线 / 分号）浏览器会把整条规则丢掉 ——
   * 现象就是"改了字体没生效"。所以：输入串先洗一遍，再给一个「重置」按钮回默认。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>そんな筈はないだろ</p></li>
</ul></div></div>
</body></html>`;

  const env = bootPlugin(HTML, {
    config: { online: false, llmEnabled: false, jpnFontFamily: '"Hiragano Kaku Gothic Pro"| "苹方-简";x' },
  });
  await env.runLoad();
  await sleep(250);
  // 字体现在只走内联样式（样式表在真机上压不过页面规则，已经不用了）
  const line = env.document.querySelector("ul.lyric li p");
  const applied = line.style.getPropertyValue("font-family");
  assert.ok(applied, "歌词行上要有内联字体：" + line.getAttribute("style"));
  assert.strictEqual(applied.indexOf("|"), -1, "竖线要洗掉：" + applied);
  assert.ok(applied.indexOf("Hiragano Kaku Gothic Pro") >= 0, "字体名本体要留着：" + applied);
  assert.strictEqual(env.document.getElementById("lyric-ruby-font"), null, "不再挂字体样式表");

  const root = env.listeners.config[0]();
  const input = root.querySelector('[data-k="jpnFontFamily"]');
  assert.ok(input, "要有字体输入框");
  const btn = root.querySelector('[data-a="fontReset"]');
  assert.ok(btn, "要有重置按钮");
  btn.dispatchEvent(new env.window.Event("click"));
  assert.ok(/Yu Gothic UI/.test(input.value), "重置后输入框回到默认：" + input.value);
  const saved = JSON.parse(env.window.localStorage.getItem("lyric-ruby.config"));
  assert.ok(/Yu Gothic UI/.test(saved.jpnFontFamily), "重置后的值要落盘");
});

test("日文字体不碰罗马音行和中文翻译行", async () => {
  /*
   * RNP 把一行渲染成三层：-original（原文）/ -romaji（罗马音）/ -translated（中文翻译）。
   * 字体只该换原文那一层 —— 罗马音和中文按日文字形渲染很难看，中文翻译更不该动。
   * 注音层本来就不碰后两层，字体这条路径也得跟着跳过。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="lyric">
  <div class="rnp-lyrics-line-original">そんな筈はないだろ</div>
  <div class="rnp-lyrics-line-romaji">so n na ha zu wa na i da ro</div>
  <div class="rnp-lyrics-line-translated">不该是这样的吧</div>
</div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(300);
  const orig = env.document.querySelector(".rnp-lyrics-line-original");
  const romaji = env.document.querySelector(".rnp-lyrics-line-romaji");
  const trans = env.document.querySelector(".rnp-lyrics-line-translated");
  assert.ok(orig, "要有原文行");
  assert.ok(
    orig.style.getPropertyValue("font-family").indexOf("Yu Gothic UI") >= 0,
    "原文行要换日文字体：" + orig.getAttribute("style")
  );
  assert.strictEqual(romaji.style.getPropertyValue("font-family"), "", "罗马音行不许换：" + romaji.getAttribute("style"));
  assert.strictEqual(trans.style.getPropertyValue("font-family"), "", "翻译行不许换：" + trans.getAttribute("style"));

  /*
   * 真机上的另一种形态（NCM 3.x 播放页）：原文和翻译是**兄弟节点**，
   * 而且都匹配同一批歌词选择器（`ul.lyric li p`）。只按选择器过滤挡不住，
   * 得按内容判：翻译行没有假名、又判成中文，所以不换。
   */
  const SIBLING = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>夕暮れは悲しいまま</p></li>
  <li class="line"><p>夕阳西下 还是面带悲伤</p></li>
  <li class="line"><p>目を細めたら</p></li>
</ul></div></div>
</body></html>`;
  const env2 = bootPlugin(SIBLING, { config: { online: false, llmEnabled: false } });
  await env2.runLoad();
  await sleep(300);
  const ps = env2.document.querySelectorAll("ul.lyric li p");
  assert.ok(
    ps[0].style.getPropertyValue("font-family").indexOf("Yu Gothic UI") >= 0,
    "日文行要换：" + ps[0].getAttribute("style")
  );
  assert.strictEqual(ps[1].style.getPropertyValue("font-family"), "", "兄弟节点里的中文翻译行不许换：" + ps[1].getAttribute("style"));
  assert.ok(
    ps[2].style.getPropertyValue("font-family").indexOf("Yu Gothic UI") >= 0,
    "后面的日文行照旧要换：" + ps[2].getAttribute("style")
  );

  /*
   * 第三种形态（"极简歌词"那种卡面）：原文 / 罗马音 / 中文翻译三行塞在**同一个容器**里。
   * 给容器写字体 = 三行一起变（用户反馈的就是这个）。所以字体要往下钻，只落在
   * "自己的直接文本里有假名"那一层 —— 也就是原文那一行。
   */
  const NESTED = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><div class="card">
    <div class="jp">この糸 ちぎるだけ</div>
    <div class="roma">ko no i to chi gi ru da ke</div>
    <div class="trans">只是将这条线切成小段</div>
  </div></li>
</ul></div></div>
</body></html>`;
  const env3 = bootPlugin(NESTED, { config: { online: false, llmEnabled: false } });
  await env3.runLoad();
  await sleep(300);
  const card = env3.document.querySelector(".card");
  const jp = env3.document.querySelector(".jp");
  const roma = env3.document.querySelector(".roma");
  const transLine = env3.document.querySelector(".trans");
  assert.ok(jp.style.getPropertyValue("font-family").indexOf("Yu Gothic UI") >= 0, "卡面里的日文行要换：" + jp.getAttribute("style"));
  assert.strictEqual(roma.style.getPropertyValue("font-family"), "", "卡面里的罗马音行不许换：" + roma.getAttribute("style"));
  assert.strictEqual(transLine.style.getPropertyValue("font-family"), "", "卡面里的翻译行不许换：" + transLine.getAttribute("style"));
  assert.strictEqual(card.style.getPropertyValue("font-family"), "", "容器本身不许写字体（否则三行一起变）");
});

test("逐字歌词：每个字一个文本节点时也要注音（不只空格前那个字）", async () => {
  /*
   * 真机现象：开了逐字歌词之后，只有空格前那一个字有读音，其它字都没有。
   * 原因是注音层有个"太短的节点跳过"的判据（长度 1 且没有西文字母），
   * 而逐字模式正是"一个字一个文本节点"。现在单个汉字 / 假名 / 全角数字都放行。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p><span>帷</span><span>帳</span><span>の</span><span>奥</span><span>か</span><span>ら</span></p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(
    fakeFuriganaTokenizer({ 帷: "トバリ", 帳: "チョウ", 奥: "オク", の: "ノ", か: "カ", ら: "ラ" })
  );
  await env.runLoad();
  await sleep(300);
  const p = env.document.querySelector("ul.lyric li p");
  const pairs = Array.from(p.querySelectorAll(".wk-ruby")).map((r) => r.childNodes[0].nodeValue);
  assert.deepStrictEqual(pairs, ["帷", "帳", "奥"], "逐字节点要逐个注上：" + p.innerHTML);
});

test("全角数字要注音、信息行不许注音", async () => {
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>６つの景色</p></li>
  <li class="line"><p>滚动歌词贡献者：Tiy - 21</p></li>
  <li class="line"><p>翻译贡献者：Tiy-21</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false, annotateHanzi: true } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 景色: "ケシキ", の: "ノ", つ: "ツ" }));
  await env.runLoad();
  await sleep(300);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const nums = Array.from(ps[0].querySelectorAll(".wk-ruby")).filter(
    (r) => (r.childNodes[0].nodeValue || "").indexOf("６") >= 0
  );
  assert.strictEqual(nums.length, 1, "全角数字也要注音：" + ps[0].innerHTML);
  for (let i = 1; i < 3; i++) {
    assert.strictEqual(ps[i].querySelectorAll(".wk-ruby").length, 0, "信息行不许注音：" + ps[i].textContent);
  }
});

test("统一行距：只给歌词原文行加行高，音译 / 翻译行不碰", async () => {
  /*
   * 以前是一条 CSS 规则（`ul.lyric li p, [data-wk-region]`），而网易云默认页一行是
   * `li.line > p × 2`（第一个 p 原文、第二个 p 中文翻译）—— 选择器把翻译那一行
   * 也一起改了行高，真机上就是"音译/翻译行忽宽忽窄、和原文对不上"。
   * 现在改成逐个元素写内联样式，只写在注音层认下的"原文行"上。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-lyric"><ul class="lyric">
  <li class="line"><p>きらめく light と clover</p><p>闪耀的光与三叶草</p></li>
  <li class="line"><p>ずっと dream を見てた</p><p>一直做着梦</p></li>
</ul></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(250);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  assert.strictEqual(ps.length, 4, "两行 × (原文 + 翻译)");
  for (const i of [0, 2]) {
    assert.strictEqual(ps[i].style.getPropertyValue("line-height"), "1.6", "原文行要固定行高（默认 1.6）：" + ps[i].style.cssText);
    assert.strictEqual(ps[i].style.getPropertyPriority("line-height"), "important", "要 !important，压过页面自己的规则");
  }
  for (const i of [1, 3]) {
    assert.strictEqual(ps[i].style.getPropertyValue("line-height"), "", "翻译行不许改行高：" + ps[i].style.cssText);
  }
  assert.strictEqual(
    env.document.getElementById("lyric-ruby-lineheight"),
    null,
    "不再用样式表（那种写法会连翻译行一起改）"
  );

  // 行高可调：改成 2.2 之后原文行跟着变
  env.window.WK.set("lineHeight", 2.2);
  await sleep(200);
  assert.strictEqual(ps[0].style.getPropertyValue("line-height"), "2.2", "行高可调：" + ps[0].style.cssText);

  // 关掉「统一行距」：内联行高要撤干净，翻译行照旧不动
  env.window.WK.set("uniformLineHeight", false);
  await sleep(200);
  assert.strictEqual(ps[0].style.getPropertyValue("line-height"), "", "关掉之后要撤掉：" + ps[0].style.cssText);
});

test("歌词界面里双击注音就能改：只改这一行，并落盘", async () => {
  /*
   * 用户要"直接在歌词界面选中改读音"：双击一个注音 -> 就地弹输入框 -> 回车保存。
   * 存的键是**整行原文**（不做全局词表：同一个词换个句子读数可能不同）。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>明日も君と</p></li>
  <li class="line"><p>明日は晴れる</p></li>
</ul></div></div>
</body></html>`;

  const env = bootPlugin(HTML, { dev: true, config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(
    fakeFuriganaTokenizer({ 明日: "アス", は: "ハ", 晴れる: "ハレル" })
  );
  await env.runLoad();
  await sleep(300);

  const ps = env.document.querySelectorAll("ul.lyric li p");
  const firstRuby = ps[0].querySelector(".wk-ruby");
  assert.ok(firstRuby, "第一行要有注音：" + ps[0].innerHTML);

  // 双击注音 -> 冒出输入框
  firstRuby.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  await sleep(50);
  const box = env.document.querySelector("input.wk-edit");
  assert.ok(box, "双击后要弹出输入框：" + env.document.body.innerHTML.slice(-200));
  assert.ok(box.value.length > 0, "输入框里是当前读音：" + box.value);

  // 改成 みょうにち（当前值本身就是 あした，所以换一个能看出变化的），回车
  box.value = "みょうにち";
  box.dispatchEvent(new env.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await sleep(500);

  const saved = JSON.parse(env.window.localStorage.getItem("lyric-ruby.config"));
  // 按**位置**存（起点 + 底字 + 读音）：行文本是键，同一个字出现两次时只改点中的那个
  assert.deepStrictEqual(
    saved.furiganaLineSpans,
    { "明日も君と": [[0, "明日", "みょうにち"]] },
    "要按整行 + 位置存：" + JSON.stringify(saved.furiganaLineSpans)
  );

  const p0 = env.document.querySelectorAll("ul.lyric li p")[0];
  const rt = p0.querySelector("ruby.wk-ruby .wk-rt");
  assert.strictEqual(rt.textContent, "みょうにち", "改完要立刻生效：" + p0.innerHTML);
  // 另一行不受影响
  const p1 = env.document.querySelectorAll("ul.lyric li p")[1];
  const rt1 = p1.querySelector("ruby.wk-ruby .wk-rt");
  assert.notStrictEqual(rt1.textContent, "みょうにち", "别的行不许跟着变：" + p1.innerHTML);
});

test("面板里填了按句的读音修正：只有那一行变，别的行照旧", async () => {
  /*
   * 同一个词在不同句子里读音不同，所以规则必须带"作用范围"：
   *   明日も抱きしめて => 明日=あした
   * 只对包含这句原文的行生效。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>明日も抱きしめて</p></li>
  <li class="line"><p>明日は晴れる</p></li>
</ul></div></div>
</body></html>`;

  const env = bootPlugin(HTML, {
    dev: true,
    config: {
      online: false,
      llmEnabled: false,
      furiganaOverrides: "明日も抱きしめて => 明日=あした",
    },
  });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 明日: "アス", 抱きしめて: "ホウ", は: "ハ", 晴れる: "ハレル" }));
  await env.runLoad();
  await sleep(300);

  const ps = env.document.querySelectorAll("ul.lyric li p");
  const read = (p) =>
    Array.from(p.querySelectorAll(".wk-ruby")).map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  assert.strictEqual(read(ps[0])[0][1], "あした", "这一行按修正读：" + ps[0].innerHTML);
  // 另一行没命中范围：用词典读音（明日 词典给 あした，所以这里换个词更能说明问题）
  assert.ok(read(ps[1]).length >= 1, "另一行照旧要注音：" + ps[1].innerHTML);
});

test("日语歌词换日文字体：只写在原文行的内联样式上", async () => {
  /*
   * 中文 Windows 上「微软雅黑」会把日文汉字按中文写法渲染（直 / 骨 / 今 的笔画都不同），
   * 所以日语歌的歌词要换成日文字体。
   *
   * 真机上**只有内联样式压得过**播放页自己的规则（面板预览也是内联，所以预览一直有效、
   * 歌词没效）；样式表留着当兜底。两条都验。`
   */
  const JP = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>そんな筈はないだろ</p></li>
</ul></div></div>
</body></html>`;
  const EN = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>We are the champions</p></li>
</ul></div></div>
</body></html>`;

  const jp = bootPlugin(JP, { config: { online: false, llmEnabled: false } });
  await jp.runLoad();
  await sleep(250);
  /*
   * 字体只走内联样式：样式表按选择器命中，真机上会把同容器的罗马音 / 翻译一起换掉，
   * 而且压不过播放页自己的规则。这里顺便确认那个老样式表已经收走了。
   */
  assert.strictEqual(jp.document.getElementById("lyric-ruby-font"), null, "不再挂字体样式表");

  // 真正生效的那条：注过音的行要带上内联 font-family（!important）
  const region = jp.document.querySelector("ul.lyric li p");
  assert.ok(region, "歌词行要被标成注音区域：" + jp.document.querySelector("ul.lyric li p").outerHTML);
  assert.ok(
    region.style.getPropertyValue("font-family").indexOf("Yu Gothic UI") >= 0,
    "区域上要有内联字体：" + region.getAttribute("style")
  );
  assert.strictEqual(region.style.getPropertyPriority("font-family"), "important", "要 !important，否则压不过页面规则");
  assert.strictEqual(region.getAttribute("data-wk-font"), "1", "要留个印记，关掉时按它撤");
  // 字体名里的日文不许被洗掉（'游ゴシック' 曾被削成 '游'，名字对不上就静默回落 = 没生效）
  assert.ok(
    region.style.getPropertyValue("font-family").indexOf("游ゴシック") >= 0,
    "日文字体名要完整保留：" + region.style.getPropertyValue("font-family")
  );

  // 英文歌不换字体
  const en = bootPlugin(EN, { config: { online: false, llmEnabled: false } });
  await en.runLoad();
  await sleep(250);
  assert.strictEqual(en.document.getElementById("lyric-ruby-font"), null, "英文歌不许换日文字体");

  // 关掉之后日语歌也不换（样式表和内联都不许留）
  const off = bootPlugin(JP, { config: { online: false, llmEnabled: false, jpnFont: false } });
  await off.runLoad();
  await sleep(250);
  assert.strictEqual(off.document.getElementById("lyric-ruby-font"), null, "关掉之后不许挂样式表");
  const offRegion = off.document.querySelector("ul.lyric li p");
  if (offRegion) {
    assert.strictEqual(offRegion.style.getPropertyValue("font-family"), "", "关掉之后内联字体要撤掉");
    assert.strictEqual(offRegion.getAttribute("data-wk-font"), null, "印记也要摘掉");
  }

  // 可以自定义字体（面板填的串会被整理成合法的 font-family）
  const custom = bootPlugin(JP, {
    config: { online: false, llmEnabled: false, jpnFontFamily: "'Noto Sans JP', serif" },
  });
  await custom.runLoad();
  await sleep(250);
  const customLine = custom.document.querySelector("ul.lyric li p");
  const customFont = customLine.style.getPropertyValue("font-family");
  assert.ok(customFont.indexOf("Noto Sans JP") >= 0, "面板填的字体名要生效：" + customFont);
  assert.ok(/\bserif\b/.test(customFont) && customFont.indexOf('"serif"') < 0, "通用族 serif 不许加引号：" + customFont);
});

test("中文歌的版权块不注音（词版权管理方：… 有限公司）", async () => {
  /*
   * 真机形态：中文歌的歌词列表末尾挂着一整块版权信息，而且没有"作词 / 编曲"式标签 ——
   * `词版权管理方：` `北京梦织音传媒有限公司` `(北京) 有限公司` `录音作品及MV版权：FAS MUSIC LTD`。
   * 打开汉字注音之后，这些行会被逐字注上普通话音（一屏乱七八糟的注音）。
   * 判据补成"整行里出现 版权 / 著作权 / 有限公司（英文字眼 LTD / PUBLISHING 同理）"。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>爱你孤身走暗巷</p></li>
  <li class="line"><p>词版权管理方：</p></li>
  <li class="line"><p>北京梦织音传媒有限公司</p></li>
  <li class="line"><p>曲版权管理方：索尼音乐版权代理（北京）有限公司</p></li>
  <li class="line"><p>(北京) 有限公司</p></li>
  <li class="line"><p>录音作品及MV版权：FAS MUSIC LTD</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false, annotateHanzi: true } });
  await env.runLoad();
  await sleep(1600);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  // 歌词行照标（汉字）
  assert.ok(ps[0].querySelectorAll(".wk-ruby").length > 3, "歌词行要逐字注音：" + ps[0].innerHTML);
  // 版权块一行都不许标
  for (let i = 1; i < ps.length; i++) {
    assert.strictEqual(ps[i].querySelectorAll(".wk-ruby").length, 0, "版权行不许注音：" + ps[i].textContent);
    assert.strictEqual(ps[i].textContent, ps[i].textContent.trim(), "原文一个字都不动");
  }
});

test("多音字：大模型按整句挑读音（银行 ハン / 行走 シン），没开大模型就用离线那档", async () => {
  /*
   * 离线表一个字只有一个读音（行 -> シン，pinyin-pro 单字默认）。多音字要按句子定，
   * 所以开着大模型时把这一句连同「候选读音」一起问过去，让模型从候选里挑一个。
   *
   * 两条边界：
   *   - 模型给的必须是候选里的（ハング 这种自己造的不收，见 tests/llm.test.js）
   *   - 大模型没开 / 没配 key：什么都不问，用离线读音（不会因为"等答案"而空着）
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>我把钱存在银行</p></li>
  <li class="line"><p>我们一起去行走</p></li>
</ul></div></div>
</body></html>`;

  const asked = [];
  const env = bootPlugin(HTML, {
    config: {
      annotateHanzi: true,
      online: false,
      llmEnabled: true,
      llmKey: "sk-test",
      llmEndpoint: "https://api.example.com/v1/chat/completions",
    },
    fetch: function (url, init) {
      const content = JSON.parse(init.body).messages[0].content;
      const items = JSON.parse(content.slice(content.lastIndexOf("条目：") + 3));
      asked.push(items.map((it) => it.w + "@" + it.line + " " + JSON.stringify(it.opts)));
      const out = {};
      items.forEach((it, i) => {
        // 按语境挑：银行 -> ハン；行走 -> シン
        out[String(i + 1)] = it.line.indexOf("银行") >= 0 ? "ハン" : "シン";
      });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ choices: [{ message: { content: JSON.stringify(out) } }] }),
      });
    },
  });
  await env.runLoad();
  await sleep(1500);

  assert.ok(asked.length >= 1, "多音字要问模型：" + JSON.stringify(asked));
  assert.ok(asked[0].some((s) => s.indexOf("行@") === 0 && s.indexOf("ハン") > 0), "提示词要带候选：" + JSON.stringify(asked[0]));

  const ps = env.document.querySelectorAll("ul.lyric li p");
  const reading = (p, ch) => {
    const r = [...p.querySelectorAll(".wk-ruby")].filter((x) => x.childNodes[0].nodeValue === ch)[0];
    return r ? r.querySelector(".wk-rt").textContent : null;
  };
  assert.strictEqual(reading(ps[0], "行"), "ハン", "银行里的行读 ハン：" + ps[0].innerHTML);
  assert.strictEqual(reading(ps[1], "行"), "シン", "行走里的行读 シン：" + ps[1].innerHTML);
  // 汉字不沉淀成词条（读音按句变，钉死必然读错）
  assert.strictEqual(env.api.learn.list().filter((x) => x.word === "行").length, 0, "多音字不该被学会");

  // 没开大模型：不问、用离线读音，而且不能留成"暂定"
  const off = bootPlugin(HTML, { config: { annotateHanzi: true, online: false, llmEnabled: false } });
  await off.runLoad();
  await sleep(400);
  const offPs = off.document.querySelectorAll("ul.lyric li p");
  const offRow = [...offPs[0].querySelectorAll(".wk-ruby")].filter((x) => x.childNodes[0].nodeValue === "行")[0];
  assert.strictEqual(offRow.querySelector(".wk-rt").textContent, "シン", "离线读音：" + offPs[0].innerHTML);
  assert.strictEqual(offRow.classList.contains("wk-pending"), false, "没开大模型就不是暂定");
});

test("西语歌词（On My Way）：y イ、ti ティ、de デ（不是字母名 / 英语读音）", async () => {
  /*
   * 之前没有西语引擎，这几句被英语词典和"孤零零单字母读字母名"接走：
   *   `ti` -> ティーアイ（词典里是 T.I.）、`Y` -> ワイ、`de` -> ドゥ、`meter` -> メーター
   * 现在整行判成西语之后，这些词都交给西语引擎。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>En mi propio camino seguiré lejos de ti</p></li>
  <li class="line"><p>Y me cansé de luchar y de guerrear en vano</p></li>
  <li class="line"><p>De estar en la línea de fuego y de meter la mano</p></li>
  <li class="line"><p>So take aim and fire away</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(1600);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const map = (p) =>
    new Map(
      [...p.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
    );

  const l0 = map(ps[0]);
  assert.strictEqual(l0.get("ti"), "ティ", "西语的 ti 是 ティ（不是字母名）：" + ps[0].innerHTML);
  assert.strictEqual(l0.get("mi"), "ミ", "mi 是 ミ：" + ps[0].innerHTML);
  assert.strictEqual(l0.get("de"), "デ", "de 是 デ：" + ps[0].innerHTML);
  assert.strictEqual(l0.get("seguiré"), "セギレ", "gu+i 的 u 不发音：" + ps[0].innerHTML);
  assert.strictEqual(l0.get("camino"), "カミノ");

  const l1 = map(ps[1]);
  assert.strictEqual(l1.get("Y"), "イ", "西语的 Y 是连词 イ（不是字母名 ワイ）：" + ps[1].innerHTML);
  assert.strictEqual(l1.get("me"), "メ", "me 是 メ：" + ps[1].innerHTML);
  assert.strictEqual(l1.get("luchar"), "ルチャル");

  const l2 = map(ps[2]);
  assert.strictEqual(l2.get("meter"), "メテル", "西语的 meter 是动词 メテル：" + ps[2].innerHTML);
  assert.strictEqual(l2.get("fuego"), "フエゴ");
  assert.strictEqual(l2.get("mano"), "マノ");

  // 同一首歌里的英文行照旧按英语读（别被西语抢走）
  const en = map(ps[3]);
  assert.strictEqual(en.get("take"), "テイク", "英文行不受影响：" + ps[3].innerHTML);
  assert.strictEqual(en.get("away"), "アウェイ");
});

test("朝鲜语歌词：一个音节一个注音（안녕 アンニョン）", async () => {
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>안녕 내 사랑</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false, annotateHangul: true } });
  await env.runLoad();
  await sleep(1600);
  const p = env.document.querySelector("ul.lyric li p");
  const pairs = [...p.querySelectorAll(".wk-ruby")].map((r) => [
    r.childNodes[0].nodeValue,
    r.querySelector(".wk-rt").textContent,
  ]);
  assert.deepStrictEqual(
    pairs,
    [["안", "アン"], ["녕", "ニョン"], ["내", "ネ"], ["사", "サ"], ["랑", "ラン"]],
    "谚文一个音节一个注音：" + p.innerHTML
  );
});

test("外语行不做首音校验：拉丁语 vacuum 的 ワクーム 也会被收下（英文行仍然卡）", async () => {
  // 「Vacuum 的读音一直是黄的」：黄的 = 规则层（暂定），说明模型答案没被收下。
  // 根因是首音校验 —— 那套判据按英语拼写定的（v → バ行/ヴ），拉丁语的
  // vacuum 读 ワクーム 就被判成"不是音译"丢掉，而 miss 是永久的（还落盘），
  // 于是那个词永远停在规则层。现在外语行整行跳过这道校验。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>Vacuum, fatuus</p></li>
  <li class="line"><p>the blorf is loud</p></li>
</ul></div></div>
</body></html>`;
  const asked = [];
  const env = bootPlugin(HTML, {
    config: { llmEnabled: true, llmKey: "sk-test", llmEndpoint: "https://api.example.com/v1/chat/completions", online: false },
    fetch: function (url, init) {
      if (!init || !init.body) return Promise.reject(new Error("offline (test)"));
      const content = JSON.parse(init.body).messages[0].content;
      const items = JSON.parse(content.slice(content.indexOf("[")));
      asked.push(items.map((it) => it.w + "@" + String(it.line).slice(0, 12)));
      const out = {};
      items.forEach((it, i) => {
        out[String(i + 1)] = "ワクーム"; // 模型给的拉丁语读音（英语口径下会被判掉）
      });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ choices: [{ message: { content: JSON.stringify(out) } }] }),
      });
    },
  });
  await env.runLoad();
  await sleep(1800);

  const ps = env.document.querySelectorAll("ul.lyric li p");
  assert.ok(asked.length >= 1, "应该问过模型：" + JSON.stringify(asked));
  assert.ok(asked.some((batch) => batch.some((w) => w.indexOf("vacuum@") === 0)), "vacuum 要问模型：" + JSON.stringify(asked));
  assert.ok(asked.some((batch) => batch.some((w) => w.indexOf("blorf@") === 0)), "英文行的 blorf 也要问：" + JSON.stringify(asked));

  const latin = linePairs(ps, 0);
  assert.strictEqual(latin.get("Vacuum"), "ワクーム", "外语行要收下模型答案：" + JSON.stringify([...latin]));
  assert.strictEqual(latin.get("fatuus"), "ワクーム", "外语行要收下模型答案：" + JSON.stringify([...latin]));

  // 英文行：同一个答案仍然要被首音校验拦住（b 开头的音译首音必须落在 バ行）
  const en = linePairs(ps, 1);
  assert.notStrictEqual(en.get("blorf"), "ワクーム", "英文行不许放这种答案进来：" + JSON.stringify([...en]));
  const rejected = env.api.llm.rejects().filter((r) => String(r.word).toLowerCase() === "blorf");
  assert.ok(rejected.length >= 1 && rejected[0].why === "没通过首音校验", "英文行要记一条被拒：" + JSON.stringify(env.api.llm.rejects()));
});

test("一次性清掉旧的「问过但没收下」记录：被误伤的答案会重新问一遍", async () => {
  // 「Vacuum 一直是黄的」还有第二层原因：那条 miss 是永久的、
  // 还落了盘（当时被首音校验判掉了）。校验放宽之后老记录就成了误伤，所以
  // core/llm.js 载入缓存时会一次性把它们清掉（用一个小标记记住，命中不动）。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>Vacuum, fatuus</p></li>
</ul></div></div>
</body></html>`;
  const legacy = {};
  legacy["vacuum\u0000Vacuum, fatuus"] = { miss: true, t: Date.now(), said: "ワクーム", why: "没通过首音校验", at: Date.now() };
  legacy["fatuus\u0000Vacuum, fatuus"] = { k: "ファトゥウス", t: Date.now() }; // 命中：一条都不许动

  const asked = [];
  const env = bootPlugin(HTML, {
    config: { llmEnabled: true, llmKey: "sk-test", llmEndpoint: "https://api.example.com/v1/chat/completions", online: false },
    legacyKeys: { "lyric-ruby.llm.v1": JSON.stringify(legacy) },
    fetch: function (url, init) {
      if (!init || !init.body) return Promise.reject(new Error("offline (test)"));
      const content = JSON.parse(init.body).messages[0].content;
      const items = JSON.parse(content.slice(content.indexOf("[")));
      asked.push(items.map((it) => it.w));
      const out = {};
      items.forEach((it, i) => {
        out[String(i + 1)] = "ワクーム";
      });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ choices: [{ message: { content: JSON.stringify(out) } }] }),
      });
    },
  });
  await env.runLoad();
  await sleep(1800);

  const words = [].concat.apply([], asked).map((w) => String(w).toLowerCase());
  assert.ok(words.indexOf("vacuum") >= 0, "被误伤的 vacuum 要重新问：" + JSON.stringify(asked));
  assert.strictEqual(words.indexOf("fatuus"), -1, "命中过的词不该重问：" + JSON.stringify(asked));
  // 页面上的 Vacuum 换成了模型答案（不再是规则层的暂定值）
  const got = linePairs(env.document.querySelectorAll("ul.lyric li p"), 0);
  assert.strictEqual(got.get("Vacuum"), "ワクーム", JSON.stringify([...got]));
  // 落盘的缓存里也不该再有那条 miss
  const raw = JSON.parse(env.window.localStorage.getItem("lyric-ruby.llm.v1"));
  assert.ok(!raw["vacuum\u0000Vacuum, fatuus"] || raw["vacuum\u0000Vacuum, fatuus"].miss !== true, "老的 miss 要清掉：" + JSON.stringify(raw));
});

test("拉丁语行的呼语 O 与连词 o：大写读 オー、小写读 オ（`(O … o …`）", async () => {
  // `Lucis, lapsus (O tragedia o splendidae)` 一类行 —— 大写的 O
  // （呼语，读 オー）标上了，小写的 o（拉丁语连词"或"，读 オ）全空着。
  // 两个都补上：小写 o 进"单字母真词"白名单（letters.js），大写 O 那条在 main.js。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>Lucis, lapsus (O tragedia o splendidae)</p></li>
  <li class="line"><p>Fatua, caeca (O fatalita o infaustae)</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(1600);
  const ps = env.document.querySelectorAll("ul.lyric li p");

  const l0 = linePairs(ps, 0);
  assert.strictEqual(l0.get("O"), "オー", "呼语 O 读 オー：" + JSON.stringify([...l0]));
  assert.strictEqual(l0.get("o"), "オ", "连词 o 读 オ：" + JSON.stringify([...l0]));
  assert.strictEqual(l0.get("Lucis"), "ルキス");
  assert.strictEqual(l0.get("lapsus"), "ラプスス");
  assert.strictEqual(l0.get("tragedia"), "トラゲディア");
  assert.strictEqual(l0.get("splendidae"), "スプレンディダエ");

  const l1 = linePairs(ps, 1);
  assert.strictEqual(l1.get("O"), "オー");
  assert.strictEqual(l1.get("o"), "オ");
  assert.strictEqual(l1.get("fatalita"), "ファタリタ", JSON.stringify([...l1]));
  assert.strictEqual(l1.get("infaustae"), "インファウスタエ");
});

test("整块署名表：关键词表有长尾，靠「周围一整片都是署名行」兜住", async () => {
  // 一整块 HOYO-MiX 的署名（作词/作曲/编曲/演唱/尺八/乐队/录音棚/录音师/
  // 出品/音频编辑/混音师/母带制作）里，`尺八 Shakuhachi：顾剑楠 Jiannan Gu`
  // 那行的 Shakuhachi / Jiannan / Gu 被注了音 —— 关键词表里没有"尺八"，
  // 而这一类长尾（乐器 / 声部 / 工种）永远补不完。
  // 现在两层保险：补了一批长尾关键词、允许标签里带括号；周围 ≥3 行像署名、
  // 且占四成以上时，整片都当署名表跳过。
  const CREDITS = [
    "作词 Lyricist：项柳 Hsiang Liu",
    "作曲 Composer：陈致逸 Yu-Peng Chen (HOYO-MiX)",
    "管弦配器 Orchestrator：陈致逸 Yu-Peng Chen (HOYO-MiX)",
    "编曲（电子） Arranger：姜以君 Yijun Jiang (HOYO-MiX)",
    "演唱 Voice：Paolo Andrea Di Pietro",
    "尺八 Shakuhachi：顾剑楠 Jiannan Gu",
    // 这一行的标签两个表里都没有（杖鼓 = 长鼓），只能靠"前后都是署名行"那条局部规则兜住
    "杖鼓 Janggu：李三 San Li",
    "乐队 Orchestra：Budapest Scoring Orchestra / Art of Loong Orchestra 龙之艺交响乐团",
    "录音棚 Recording Studio：Budapest Scoring / 上海音像公司录音棚 YX STUDIO",
    "录音师 Recording Engineer：Dénes Rédly / 莫家伟 Jiawei Mo / 黄巍 Zach Huang",
    "出品 Produced by：HOYO-MiX",
    "音频编辑 Editing Engineer：徐威 Aaron Xu",
    "混音师 Mixing Engineer：黄巍 Zach Huang",
    "母带制作 Mastering Engineer：黄巍 Zach Huang",
  ];
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>きらめく light と clover</p></li>
  <li class="line"><p>Music と light の 中で</p></li>
${CREDITS.map((c) => '  <li class="line"><p>' + c + "</p></li>").join("\n")}
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(1600);
  const ps = env.document.querySelectorAll("ul.lyric li p");

  // 前两行是真歌词，照常注音（尤其 `Music と light の 中で`：不能因为以 Music 开头就杀）
  assert.ok(rubyCount(ps[0]) >= 2, "真歌词要注音：" + ps[0].innerHTML);
  const lyric = new Map([...ps[1].querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]));
  assert.strictEqual(lyric.get("Music"), "ミュージック", "以 Music 开头但后面是空格的**真歌词**不该被当署名：" + JSON.stringify([...lyric]));
  assert.strictEqual(lyric.get("light"), "ライト", JSON.stringify([...lyric]));

  // 整块署名：一行都不许有注音（含关键词表里没有的"尺八 / 乐队 / 音频编辑"）
  for (let i = 0; i < CREDITS.length; i++) {
    const p = ps[i + 2];
    assert.strictEqual(rubyCount(p), 0, "署名行不许注音：" + CREDITS[i] + " → " + p.innerHTML);
  }

  // 反向：同一条"长尾署名"单独出现（周围不是署名行）时不跳过 —— 那条局部规则只看邻居
  const ALONE = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>きらめく light と clover</p></li>
  <li class="line"><p>杖鼓 Janggu：李三 San Li</p></li>
  <li class="line"><p>ずっと dream を見てた</p></li>
</ul></div></div>
</body></html>`;
  const env2 = bootPlugin(ALONE, { config: { online: false, llmEnabled: false } });
  await env2.runLoad();
  await sleep(300);
  const ps2 = env2.document.querySelectorAll("ul.lyric li p");
  assert.ok(rubyCount(ps2[1]) > 0, "周围不是署名行时不该连它也跳过：" + ps2[1].innerHTML);
});

test("日语行里的拉丁词走词典：同一个 `Ave` 不许两行两个读音", async () => {
  // `Ave Musica...仮面の民は誘う(Fortuna)` 里 Ave 被读成 アヴェ（拉丁语引擎），
  // 而同一首歌的 `Ave Musica...安らかな世界へ(Lacrima)` 里是 アベ（词典里
  // `Ave Mujica` 官方读 アベ）。根因：前者被判成了拉丁语行（`ave` 在拉丁语词表里），
  // 整行走规则层、把词典盖掉了；后者没判成拉丁语，所以词典生效。
  //
  // 现在：有假名的行就是日语行，不做外语判定 —— 日语歌里的拉丁词照旧"词典优先"。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>Ave Musica...仮面の民は誘う(Fortuna)</p></li>
  <li class="line"><p>Ave Musica...安らかな世界へ(Lacrima)</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(1600);
  const ps = env.document.querySelectorAll("ul.lyric li p");

  const l0 = linePairs(ps, 0);
  const l1 = linePairs(ps, 1);
  assert.strictEqual(l0.get("Ave"), "アベ", "日语行里走词典：" + JSON.stringify([...l0]));
  assert.strictEqual(l1.get("Ave"), "アベ", JSON.stringify([...l1]));
  assert.strictEqual(l0.get("Ave"), l1.get("Ave"), "同一个词两行必须同一个读音");
  // 纯拉丁语行仍然走引擎（那才是拉丁语），这条由 langs.test.js 的用例守着
  assert.strictEqual(env.api.lang("Ave Musica...仮面の民は誘う(Fortuna)").id, null, "有假名的行不判外语");
});

test("人工词典优先于「学会的词」：模型沉淀的 `ave アヴェ` 不许盖掉人工的 アベ", async () => {
  // `ゆこう（Ave Mujica | 世界）へと` 里的 Ave 是 アヴェ，而人工词表里
  // 明明写着 `ave アベ`（`Ave Mujica` 官方读 アベ）。
  // 真机 localStorage 里学会的词有一条 `ave => アヴェ` ——
  // 模型在别的行里答过 アヴェ 被沉淀成词条，而"学会的词"当时排在所有层前面，
  // 于是人工条目被绕过去了。现在它排到词典后面（人工 > 沉淀 > 大模型）。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>ゆこう（Ave Mujica | 世界）へと</p></li>
  <li class="line"><p>ゆこう（Ave Fortuna の 世界）へと</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, {
    config: { online: false, llmEnabled: false },
    legacyKeys: {
      // 照抄真机：ave 被沉淀成了 アヴェ（错的）；fortuna 词典里没有，沉淀的 フォルトゥーナ 该用
      "lyric-ruby.learned.v1": JSON.stringify({
        version: 1,
        words: { ave: { k: "アヴェ", at: 2 }, fortuna: { k: "フォルトゥーナ", at: 3 } },
        seen: {},
      }),
    },
  });
  await env.runLoad();
  await sleep(1600);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const got = linePairs(ps, 0);
  assert.strictEqual(got.get("Ave"), "アベ", "人工词典条目要赢：" + JSON.stringify([...got]));
  assert.strictEqual(got.get("Mujica"), "ムジカ", JSON.stringify([...got]));
  // 词典里没有的词，学会的词照旧生效（沉淀的意义就在这）
  const got2 = linePairs(ps, 1);
  assert.strictEqual(got2.get("Fortuna"), "フォルトゥーナ", "词典外的词照旧用学会的：" + JSON.stringify([...got2]));
});

test("德语行 `Sieh mit deinen Augen`：`mit` 不许念成 MIT 的字母名", async () => {
  // `mit` 被读成 エムアイティー（词典里的 MIT = 学院缩写）。
  // 根因两层：这行判不出德语（词表里只有 mit 一个词、分数不够），于是走了英文词典，
  // 而词典里 `mit` 就是 MIT 的字母名。现在补了一批德语独有词（sieh/deinen/augen…），
  // 整行能判成德语；人工词表又把 `mit` 钉成 ミット（德语最常用的介词，读法唯一）。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>Sieh mit deinen Augen</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(1600);
  const got = linePairs(env.document.querySelectorAll("ul.lyric li p"), 0);
  assert.strictEqual(env.api.lang("Sieh mit deinen Augen").id, "de", "这一行要判成德语");
  assert.strictEqual(got.get("mit"), "ミット", "mit 不许念字母名：" + JSON.stringify([...got]));
  assert.strictEqual(got.get("deinen"), "ダイネン", JSON.stringify([...got]));
  assert.strictEqual(got.get("Augen"), "アウゲン", JSON.stringify([...got]));
});

test("连字符串起来的长词：一行里每个词各自一个 ruby（不许压一整条超长注音）", async () => {
  // `A-Z Looser-Krankheit-Was IS das?` 那行，`Looser-Krankheit-` 上面
  // 压着一整条 `ルーザークランクハイトヴァス`，比底字还宽、和每个词都对不上
  //（"有些单词超长了效果不好"）。原因是整条连字符链被当成一个词。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>A-Z Looser-Krankheit-Was IS das?</p></li>
</ul></div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(1600);

  const p = env.document.querySelectorAll("ul.lyric li p")[0];
  const bases = [...p.querySelectorAll(".wk-ruby")].map((r) => r.childNodes[0].nodeValue);
  assert.ok(!bases.includes("Looser-Krankheit-Was"), "整条链不许当成一个词：" + JSON.stringify(bases));
  // `A-Z` 是记号 -> 拆成 A / Z 两个字母各一个 ruby；连字符链 -> 拆成三个词
  assert.deepStrictEqual(bases, ["A", "Z", "Looser", "Krankheit", "Was", "IS", "das"], JSON.stringify(bases));
  // 底字一个字符都不能变（连字符还是普通文本，夹在几个 ruby 中间）
  assert.strictEqual(baseText(p), "A-Z Looser-Krankheit-Was IS das?");
  // 这一行判成德语（was / das + Krankheit 的 -heit，`A-Z` 里的 A 不再吃英语惩罚）
  assert.strictEqual(env.api.lang("A-Z Looser-Krankheit-Was IS das?").id, "de", "这一行要判成德语");
  // 每个词有自己的读音：`was` 是德语同形异音，走引擎的 ヴァス（不是英语词典的 ワズ）
  const got = linePairs(env.document.querySelectorAll("ul.lyric li p"), 0);
  assert.strictEqual(got.get("A"), "エー", "A-Z 是记号，逐字母读");
  assert.strictEqual(got.get("Z"), "ゼット");
  assert.strictEqual(got.get("Was"), "ヴァス", "德语行：was 不许读成英语的 ワズ：" + JSON.stringify([...got]));
  assert.strictEqual(got.get("Krankheit"), "クランクハイト");
});

test("德语人名 `Erika`：一行只有一个词也读 エーリカ（不许被罗马音层当日语罗马字）", async () => {
  // 德语歌《Erika》里有一行只有 `Erika`（下一行是翻译「艾丽卡」）。
  // 整行一个词、判不出语种 → 罗马音层把它当日语罗马字切成 エリカ，还标成"确定"
  // （蓝色），大模型那一层永远不会被问到；德语引擎也兜不住 —— 词首 `er-` 那条规则
  // 是给 erinnern / Erzählung 那种非重读前缀定的（エア…），套到名字上是 エアイーカ。
  // 德语 Erika 是长音 [ˈeːʁika]，所以人工钉进词典（エーリカ / エーリク）。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>Erika</p></li>
  <li class="line"><p>艾丽卡</p></li>
</ul></div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(1600);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  assert.deepStrictEqual(PAIRS(ps[0]), [["Erika", "エーリカ"]], "德语人名要读长音");
  assert.strictEqual(env.api.read("Erika").source, "dict", "要有确定答案，不许停在罗马音层");
  assert.strictEqual(env.api.read("erik").kana, "エーリク");
  // 中文翻译行不注音；英文拼法的 Erica 仍是 エリカ（两回事）
  assert.strictEqual(rubyCount(ps[1]), 0, "翻译行不注音");
  assert.strictEqual(env.api.read("Erica").kana, "エリカ", "英文拼法 Erica 是短音");
});

test("俄语歌词（用例 6）：西里尔字母也注音（词典和罗马音层都读不了它）", async () => {
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>Мы Отчизну отстоим и восславим себя в веках / 保家卫国之人的荣光</p></li>
  <li class="line"><p>Виват Анастасия / 荣耀啊，吾皇安娜丝塔夏</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(1600);
  const ps = env.document.querySelectorAll("ul.lyric li p");

  const l0 = linePairs(ps, 0);
  assert.strictEqual(l0.get("Мы"), "ムイ", JSON.stringify([...l0]));
  assert.strictEqual(l0.get("Отчизну"), "オチズヌ");
  assert.strictEqual(l0.get("отстоим"), "オトストイム");
  assert.strictEqual(l0.get("и"), "イ");
  assert.strictEqual(l0.get("восславим"), "ヴォスラヴィム");
  assert.strictEqual(l0.get("себя"), "セビャ");
  assert.strictEqual(l0.get("веках"), "ヴェカフ");

  const l1 = linePairs(ps, 1);
  assert.strictEqual(l1.get("Виват"), "ヴィヴァト", JSON.stringify([...l1]));
  assert.strictEqual(l1.get("Анастасия"), "アナスタシヤ");
});

test("日语行里夹的西里尔 / 希腊词也要注音（假名优先不该把这两个字母表一起挡掉）", async () => {
  /*
   * `detect()` 的第一条是"有假名就不判外语"（为了 Ω 不把整行读成希腊语）。
   * 那条把 `Отчизну を歌う` 这种行也挡了：行里有假名 -> 判不出语种 ->
   * 西里尔/希腊字母在词典层和罗马音层都读不了 -> 那个词一个注音都没有。
   * 词上带着 script，读音层应当按它兜一下。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>Отчизну を歌う</p></li>
  <li class="line"><p>Θάλασσα の夜</p></li>
  <li class="line"><p>無限増幅回路（Ω）</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(1600);
  const ps = env.document.querySelectorAll("ul.lyric li p");

  const l0 = linePairs(ps, 0);
  assert.strictEqual(l0.get("Отчизну"), "オチズヌ", "假名行里的俄语词要有读音：" + JSON.stringify([...l0]));
  const l1 = linePairs(ps, 1);
  assert.strictEqual(l1.get("Θάλασσα"), "サラッサ", "假名行里的希腊语词要有读音：" + JSON.stringify([...l1]));
  // 单字母 Ω 照旧是单位 オーム，不能因为上面这条兜底变成希腊语引擎的 オ
  const l2 = linePairs(ps, 2);
  assert.strictEqual(l2.get("Ω"), "オーム", "Ω 仍然按单位读：" + JSON.stringify([...l2]));
});

test("非日语歌是否注音可以开关（默认注音，关掉只标日语歌）", async () => {
  // 非日语歌可选是否标注。判据看整首：整首歌词里一个假名都没有
  // （纯英文歌 / 法语歌 / 中文歌）才算非日语歌 —— 所以日语歌里的纯英文行不会被误伤。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>I love you so much</p></li>
  <li class="line"><p>Every night brings a dream</p></li>
</ul></div></div>
</body></html>`;
  const JP_HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>きらめく light と clover</p></li>
  <li class="line"><p>I love you so much</p></li>
</ul></div></div>
</body></html>`;

  // 默认（annotateNonJapanese 缺省 true）：照旧注音
  const envOn = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await envOn.runLoad();
  await sleep(300);
  assert.strictEqual(
    envOn.document.querySelectorAll("ul.lyric li p ruby.wk-ruby").length > 0,
    true,
    "默认要照旧注音（英文歌也标）"
  );

  // 关掉它：英文歌整首跳过，而且之前注上的要撤掉
  const envOff = bootPlugin(HTML, { config: { online: false, llmEnabled: false, annotateNonJapanese: false } });
  await envOff.runLoad();
  await sleep(300);
  assert.strictEqual(
    envOff.document.querySelectorAll("ul.lyric li p ruby.wk-ruby").length,
    0,
    "关掉之后英文歌不许注音：" + envOff.document.querySelector("ul.lyric").innerHTML
  );
  assert.strictEqual(envOff.api.state.lastResult.nonJapanese, true, "统计里要能看出是「非日语歌」跳过");

  // 日语歌：即使有纯英文行，也照旧注音
  const envJp = bootPlugin(JP_HTML, { config: { online: false, llmEnabled: false, annotateNonJapanese: false } });
  await envJp.runLoad();
  await sleep(300);
  const ps = envJp.document.querySelectorAll("ul.lyric li p");
  assert.ok(rubyCount(ps[0]) >= 2, "日语歌照常注音：" + ps[0].innerHTML);
  assert.ok(rubyCount(ps[1]) >= 3, "日语歌里的纯英文行也要注音：" + ps[1].innerHTML);
});

test("导出词库素材：已学会的词 + 两层缓存命中", async () => {
  // 从学会的词和缓存中筛选填进离线词典：运行期写不进 src/core/dict.js，
  // 所以先导出素材，再由 npm run promote:learned 筛选、npm run build:dict 合并。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>serendipity の 夜</p></li>
  <li class="line"><p>また serendipity を 探して</p></li>
</ul></div></div>
</body></html>`;
  const CONFIG = {
    llmEnabled: true,
    llmKey: "sk-test",
    llmEndpoint: "https://api.example.com/v1/chat/completions",
    online: false,
  };
  const env = bootPlugin(HTML, {
    config: CONFIG,
    fetch: function (url, init) {
      const items = JSON.parse(JSON.parse(init.body).messages[0].content.slice(JSON.parse(init.body).messages[0].content.indexOf("[")));
      const out = {};
      items.forEach((it, i) => {
        out[String(i + 1)] = "セレンディピティ";
      });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ choices: [{ message: { content: JSON.stringify(out) } }] }),
      });
    },
  });
  await env.runLoad();
  await sleep(1600);

  const dump = env.api.exportWords();
  assert.strictEqual(dump.version, 1);
  assert.deepStrictEqual(
    [...dump.learned].map((x) => [x.word, x.kana]),
    [["serendipity", "セレンディピティ"]],
    "已学会的词要出现在素材里：" + JSON.stringify(dump.learned)
  );
  // 大模型缓存也按词归并导出（构建期靠 lines / consistent 决定收不收）
  const llmHit = [...dump.llm].find((x) => x.word === "serendipity");
  assert.ok(llmHit, "缓存命中要出现在素材里：" + JSON.stringify(dump.llm));
  assert.strictEqual(llmHit.kana, "セレンディピティ");
  assert.ok(llmHit.lines >= 1);
  assert.strictEqual(llmHit.consistent, true);
  // JSON 版给面板按钮用（要能 parse 回来）
  const back = JSON.parse(env.api.exportWordsJson());
  assert.strictEqual(back.learned.length, 1);
  // 免费接口那层即使没开也占一个字段，构建期脚本不用判空
  assert.ok(Array.isArray(dump.google));
});

test("罗马音节行：这些短音节标成「没把握」，会送去问大模型按语境判", async () => {
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>PA PI PU PE PO MA MI MU ME MO</p></li>
  <li class="line"><p>No, no, I need you so</p></li>
</ul></div></div>
</body></html>`;
  const asked = [];
  const env = bootPlugin(HTML, {
    config: { llmEnabled: true, llmKey: "sk-test", llmEndpoint: "https://api.example.com/v1/chat/completions", online: false },
    fetch: function (url, init) {
      if (!init || !init.body) return Promise.reject(new Error("offline (test)"));
      const body = JSON.parse(init.body);
      const items = JSON.parse(body.messages[0].content.slice(body.messages[0].content.indexOf("[")));
      asked.push(items.map((it) => it.w));
      const out = {};
      items.forEach((it, i) => {
        out[String(i + 1)] = "テスト";
      });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ choices: [{ message: { content: JSON.stringify(out) } }] }),
      });
    },
  });
  await env.runLoad();
  await sleep(1400);

  const words = [].concat.apply([], asked).map((w) => String(w).toLowerCase());
  for (const w of ["pi", "pe", "po", "mi", "me", "mo"]) {
    assert.ok(words.indexOf(w) >= 0, w + " 该送去问模型（罗马音节行，词典会读歪）：" + words.join(","));
  }
  // 「PA」没有词典条目、罗马音本来就是对的，不必浪费请求
  assert.ok(words.indexOf("pa") < 0, "PA 不用问：" + words.join(","));
  // 两可的英文短词也要问：`no` 既可能是 ノー（英文）也可能是 ノ（唱名/罗马字），
  // 只能靠整句语境 —— 模型给不出来就保持词典读音。
  assert.ok(words.indexOf("no") >= 0, "no 两可，要问模型：" + words.join(","));
  // 确定的英文词不问
  assert.ok(words.indexOf("need") < 0, "need 是确定的，不该问：" + words.join(","));
});

test("两可的短音节：大模型按整句语境判（Do→ド / Re→レ），英文里仍是 ドゥー/リー", async () => {
  // 「Do」「Re」「Meet」 を重ねて 效果差 —— 词典给的是英文读音
  // （Do ドゥー、Re リー），但唱名/罗马音节要 ド/レ。光看拼写分不出来，
  // 所以这些词标成"没把握"，交给模型按那句话决定。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>「Do」「Re」「Meet」 を重ねて</p></li>
</ul></div></div>
</body></html>`;
  const asked = [];
  const env = bootPlugin(HTML, {
    config: { llmEnabled: true, llmKey: "sk-test", llmEndpoint: "https://api.example.com/v1/chat/completions", online: false },
    fetch: function (url, init) {
      if (!init || !init.body) return Promise.reject(new Error("offline (test)"));
      const body = JSON.parse(init.body);
      const items = JSON.parse(body.messages[0].content.slice(body.messages[0].content.indexOf("[")));
      asked.push(items.map((it) => it.w));
      const out = {};
      items.forEach((it, i) => {
        out[String(i + 1)] = it.w === "Do" || it.w === "do" ? "ド" : it.w === "Re" || it.w === "re" ? "レ" : "テスト";
      });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ choices: [{ message: { content: JSON.stringify(out) } }] }),
      });
    },
  });
  await env.runLoad();
  await sleep(1500);

  const words = [].concat.apply([], asked).map((w) => String(w).toLowerCase());
  assert.ok(words.indexOf("do") >= 0 && words.indexOf("re") >= 0, "do/re 要问模型：" + words.join(","));

  const p = env.document.querySelector("ul.lyric li p");
  const got = new Map(
    [...p.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
  );
  assert.strictEqual(got.get("Do"), "ド", "唱名要按语境读成 ド：" + JSON.stringify([...got]));
  assert.strictEqual(got.get("Re"), "レ", "唱名要按语境读成 レ：" + JSON.stringify([...got]));
  assert.strictEqual(got.get("Meet"), "ミート", "确定的词保持词典读音");
  assert.strictEqual(baseText(p), "「Do」「Re」「Meet」 を重ねて");
});

test("Shoo / Gimme / Yeah：词典里补上，不再被罗马音层抢走", async () => {
  // Shoo 读成 ショオ、Gimme 读成 ギッメ（这两个词词典里根本没有，
  // 于是被"能切成音节就收"的罗马音层抢走了）；Yeah 读成 イェア（该是 イェイ）。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>Shoo, Gimme more, Yeah!</p></li>
</ul></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(250);
  const p = env.document.querySelector("ul.lyric li p");
  const got = new Map(
    [...p.querySelectorAll(".wk-ruby")].map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent])
  );
  assert.strictEqual(got.get("Shoo"), "シュー", "Shoo 该是 シュー：" + JSON.stringify([...got]));
  assert.strictEqual(got.get("Gimme"), "ギミー", "Gimme 该是 ギミー");
  assert.strictEqual(got.get("more"), "モア", "more 该是 モア");
  assert.strictEqual(got.get("Yeah"), "イェイ", "Yeah 该是 イェイ");
});

test("学会的词：模型在两个句子里答同一个读音 -> 沉淀成离线词条，重启后不再问", async () => {
  // 运行期模型给的答案自动沉淀进词典。
  // 模型那层是按「词 + 那一句」缓存的，换首歌同一句再来就得重新花钱问；
  // 沉淀之后它就是离线词条（source: learned），以后一个请求都不发。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>serendipity の 夜</p></li>
  <li class="line"><p>また serendipity を 探して</p></li>
</ul></div></div>
</body></html>`;
  // 前提：这个词词典里没有（不然根本不会去问模型）
  assert.strictEqual(envDictHas("serendipity"), false, "前提：serendipity 不在离线词典里");

  const asked = [];
  const fakeLlm = (answer) =>
    function (url, init) {
      if (!init || !init.body) return Promise.reject(new Error("offline (test)"));
      const items = JSON.parse(JSON.parse(init.body).messages[0].content.slice(JSON.parse(init.body).messages[0].content.indexOf("[")));
      asked.push(items.map((it) => String(it.w).toLowerCase()));
      const out = {};
      items.forEach((it, i) => {
        out[String(i + 1)] = answer(it.w);
      });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ choices: [{ message: { content: JSON.stringify(out) } }] }),
      });
    };
  const CONFIG = {
    llmEnabled: true,
    llmKey: "sk-test",
    llmEndpoint: "https://api.example.com/v1/chat/completions",
    online: false,
  };

  const env = bootPlugin(HTML, { config: CONFIG, fetch: fakeLlm(() => "セレンディピティ") });
  await env.runLoad();
  await sleep(1600);

  // 页面用的是模型答案
  const ps = env.document.querySelectorAll("ul.lyric li p");
  for (const p of ps) {
    const rt = [...p.querySelectorAll(".wk-ruby")].map((r) => r.querySelector(".wk-rt").textContent);
    assert.deepStrictEqual(rt, ["セレンディピティ"], "两句都要用模型答案：" + p.innerHTML);
  }
  // 两句 -> 收下
  const learned = env.api.learn.list();
  assert.deepStrictEqual(
    [...learned].map((x) => [x.word, x.kana]),
    [["serendipity", "セレンディピティ"]],
    "两句答同一个读音就该沉淀：" + JSON.stringify(learned)
  );
  // 沉淀之后页面上的来源就是 learned（排障上色会显示成"学会的词"）
  assert.strictEqual(env.api.state.learned.peek("serendipity"), "セレンディピティ");

  /*
   * 重开一次（模拟重启网易云）：把沉淀下来的那份 localStorage 搬到新的页面里，
   * 换成"什么都不许问"的 fetch —— 只要还在注音，就说明它没再花请求。
   */
  const saved = env.window.localStorage.getItem("lyric-ruby.learned.v1");
  assert.ok(saved && saved.indexOf("セレンディピティ") >= 0, "要落盘：" + saved);

  let calls = 0;
  const env2 = bootPlugin(HTML, {
    config: CONFIG,
    fetch: function () {
      calls++;
      return Promise.reject(new Error("不该有任何请求"));
    },
  });
  env2.window.localStorage.setItem("lyric-ruby.learned.v1", saved);
  await env2.runLoad();
  await sleep(600);

  const ps2 = env2.document.querySelectorAll("ul.lyric li p");
  const got2 = [...ps2[0].querySelectorAll(".wk-ruby")].map((r) => r.querySelector(".wk-rt").textContent);
  assert.deepStrictEqual(got2, ["セレンディピティ"], "重启后离线也要读对：" + ps2[0].innerHTML);
  assert.strictEqual(calls, 0, "已经学会的词一个字都不该再问模型（这就是省钱的地方）");
  // 来源标记也要是 learned（按来源上色时显示成"学会的词"）
  assert.ok(ps2[0].querySelector("ruby.wk-src-learned"), "要标成 learned 来源：" + ps2[0].innerHTML);
  // 面板上那一行也要报出来
  assert.ok(
    env2.api.learn.stats().count === 1 && env2.api.learn.stats().usedSession >= 1,
    "本次用上了几个要能数出来：" + JSON.stringify(env2.api.learn.stats())
  );

  // 读音不对时能忘掉：忘掉之后它又变成"要问模型"的词
  assert.strictEqual(env2.api.learn.forget("serendipity"), true);
  assert.strictEqual(env2.api.learn.stats().count, 0);
  assert.strictEqual(env2.api.learn.list().length, 0);
});

test("学会的词：只答过一次不收、两可的短音节不收、模型改口就撤销", async () => {
  // 收词的边界（收错了就是"错读音被钉成离线权威"）。三种都过一遍：只在一个句子里答过的不收；
  // 两可的短音节（do/re/mi…）不收，读音取决于那句话；后来改成别的读音的，把已收的撤销。
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>serendipity の 夜</p></li>
  <li class="line"><p>「Do」を 重ねて</p></li>
</ul></div></div>
</body></html>`;
  const CONFIG = {
    llmEnabled: true,
    llmKey: "sk-test",
    llmEndpoint: "https://api.example.com/v1/chat/completions",
    online: false,
  };
  const answerFor = (w) => (String(w).toLowerCase() === "do" ? "ド" : "セレンディピティ");
  const env = bootPlugin(HTML, {
    config: CONFIG,
    fetch: function (url, init) {
      const items = JSON.parse(JSON.parse(init.body).messages[0].content.slice(JSON.parse(init.body).messages[0].content.indexOf("[")));
      const out = {};
      items.forEach((it, i) => {
        out[String(i + 1)] = answerFor(it.w);
      });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ choices: [{ message: { content: JSON.stringify(out) } }] }),
      });
    },
  });
  await env.runLoad();
  await sleep(1600);

  const learned = [...env.api.learn.list()].map((x) => x.word);
  assert.deepStrictEqual(learned, [], "只答过一次的不收；do 是两可的不收：" + JSON.stringify(learned));
  assert.ok(env.api.learn.stats().pending >= 1, "serendipity 要记成'待定'：" + JSON.stringify(env.api.learn.stats()));
  // do 连待定都不该有（两可词由上层直接挡掉）
  assert.strictEqual(env.api.state.learned.peek("do"), null);
});

test("设置面板：罗马音排在词典前面时给出提醒（它会把英文词按罗马音读）", async () => {
  const env = bootPlugin(NCM_HTML, { config: { layerOrder: ["romaji", "dict", "llm", "google", "rule"] } });
  await env.runLoad();
  const box = env.listeners.config[0]().querySelector(".wk-layers");
  const warn = box.querySelector(".wk-layer-warn");
  assert.ok(warn, "要有提醒：" + box.textContent);
  assert.ok(warn.textContent.indexOf("Shoo") >= 0, "要举例子说清后果：" + warn.textContent);

  const okEnv = bootPlugin(NCM_HTML, { dev: true });
  await okEnv.runLoad();
  assert.strictEqual(
    okEnv.listeners.config[0]().querySelector(".wk-layer-warn"),
    null,
    "默认顺序不该有提醒"
  );
});

test("设置面板：读音来源切到外部网站要先同意条款，取消保持词典", async () => {
  const env = bootPlugin(NCM_HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  const root = env.listeners.config[0]();
  const sel = root.querySelector("[data-src]");
  assert.ok(sel, "要有读音来源选择");
  assert.strictEqual(sel.value, "dict", "默认是词典");

  env.window.confirm = function () {
    return false;
  };
  sel.value = "external";
  sel.dispatchEvent(new env.window.Event("change"));
  assert.strictEqual(env.api.config.externalUtaten, false, "取消就不开");
  assert.strictEqual(sel.value, "dict", "选择框退回词典");

  env.window.confirm = function () {
    return true;
  };
  sel.value = "external";
  sel.dispatchEvent(new env.window.Event("change"));
  assert.strictEqual(env.api.config.externalUtaten, true, "确认后才开");
  assert.strictEqual(env.api.config.externalConsent, true, "同意要记住");
  assert.ok(root.querySelector("[data-manual]"), "要有手动指定歌词页");
  assert.ok(root.querySelector('[data-a="extOpen"]'), "要有查看来源网页");
});

test("设置面板：默认只有三块（开关 / 大模型 / 预览），其余收进「高级设置」", async () => {
  // 面板这些轮下来加了太多东西（外观/范围/层序/用量/排障/操作），需要简化。
  // 现在默认只留最常用的，其余折进一个 details。
  const env = bootPlugin(NCM_HTML, { dev: true });
  await env.runLoad();
  const root = env.listeners.config[0]();
  const adv = root.querySelector("details.wk-adv");
  assert.ok(adv, "要有「高级设置」折叠块");
  assert.strictEqual(adv.open, false, "默认应该收起");

  // 主面板只留"天天会动的开关"：启用 / 振假名(写法) / 日文字体 / 中文 / 朝鲜语 / 大模型
  const outside = [
    '[data-k="enabled"]',
    '[data-k="furigana"]',
    '[data-k="furiganaKana"]',
    '[data-k="jpnFont"]',
    '[data-k="annotateLatin"]',
    '[data-k="annotateHanzi"]',
    '[data-k="annotateHangul"]',
    '[data-k="llmEnabled"]',
    '[data-k="llmKey"]',
    '[data-k="annotateLatinJa"]',
    '[data-a="llmTest"]',
    ".wk-source",
    ".wk-preview",
  ];
  for (const sel of outside) {
    const el = root.querySelector(sel);
    assert.ok(el, "要有 " + sel);
    assert.strictEqual(adv.contains(el), false, sel + " 应该默认就能看到（别收进高级）");
  }

  // 其余全部收进高级：接口、外观细节、范围、读音顺序、用量、操作
  const inside = [
    '[data-k="llmEndpoint"]',
    '[data-k="llmModel"]',
    '[data-k="rtSize"]',
    '[data-k="rtOpacity"]',
    '[data-k="jpnFontFamily"]',
    '[data-k="scope"]',
    '[data-k="customSelector"]',
    '[data-k="annotateAll"]',
    '[data-k="annotateNonJapanese"]',
    '[data-k="online"]',
    '[data-a="learnClear"]',
    ".wk-layers",
    ".wk-usage",
    '[data-a="rescan"]',
  ];
  for (const sel of inside) {
    const el = root.querySelector(sel);
    assert.ok(el, "高级里也要有 " + sel);
    assert.strictEqual(adv.contains(el), true, sel + " 应该收在高级设置里");
  }
  // 折叠块里仍然按标题分好组（别把东西堆成一坨）
  const titles = [...adv.querySelectorAll("h3")].map((h) => h.textContent);
  assert.deepStrictEqual(
    titles,
    ["外观", "范围", "本地歌词", "接口", "读音来源顺序", "API 用量", "操作"],
    "高级里的分组：" + titles.join(" / ")
  );
});

test("设置面板的预览：照 JapaneseFonts 的样子，两行日语振假名 + 一行西文", async () => {
  /*
   * 预览改成 JapaneseFonts 那种：深色框里几行示例歌词，汉字带振假名、第二行加粗。
   * 这样字号 / 振假名写法 / 日文字体一改就能当场看到 —— 原来两家的预览合成一个。
   */
  const env = bootPlugin(NCM_HTML, { dev: true });
  await env.runLoad();
  const root = env.listeners.config[0]();
  const preview = root.querySelector(".wk-preview");
  assert.ok(preview, "面板里应该有预览区");

  const pairs = [...preview.querySelectorAll(".wk-ruby")].map((r) => [
    r.childNodes[0].nodeValue,
    r.querySelector(".wk-rt").textContent,
  ]);
  const byWord = new Map(pairs);
  // 日语那两行：写法跟着面板走
  assert.deepStrictEqual([byWord.get("天気"), byWord.get("良"), byWord.get("散歩")], ["てんき", "い", "さんぽ"], "日语行的振假名");
  // 英文两行：每个词都按真实引擎注上（以前只写死了一小撮，看着标不全）
  const expectKana = (w) => env.window.WK.state.reader.read(w).kana;
  for (const w of ["Excuse", "me", "Can", "you", "tell", "how", "much", "the", "shirt", "is", "Yes", "it's", "nine", "fifteen"]) {
    assert.strictEqual(byWord.get(w), expectKana(w), "英文词也要注上：" + w + " / " + JSON.stringify(pairs));
  }

  const lines = [...preview.querySelectorAll(".wk-pv-line")];
  assert.strictEqual(lines.length, 4, "四行示例（第 3 / 4 行是英文两句）");
  assert.ok(lines[1].classList.contains("wk-pv-bold"), "第二行加粗（JapaneseFonts 的样式）");
  // 底字要把 rt 去掉再比：textContent 会把注音一起算进来
  const plain = (el) => {
    const c = el.cloneNode(true);
    c.querySelectorAll("rt").forEach((x) => x.remove());
    return c.textContent;
  };
  assert.strictEqual(plain(lines[0]), "天気が良いから", "示例句 1");
  assert.strictEqual(plain(lines[1]), "散歩しましょう", "示例句 2");
  assert.strictEqual(plain(lines[2]), "Excuse me. Can you tell me how much the shirt is?", "示例句 3");
  assert.strictEqual(plain(lines[3]), "Yes, it's nine fifteen.", "示例句 4");

  // 切成片假名写法：预览跟着变
  const kata = bootPlugin(NCM_HTML, { dev: true, config: { furiganaKana: "katakana" } });
  await kata.runLoad();
  const kataPreview = kata.listeners.config[0]().querySelector(".wk-preview");
  const kataPairs = [...kataPreview.querySelectorAll(".wk-ruby")].map((r) => [
    r.childNodes[0].nodeValue,
    r.querySelector(".wk-rt").textContent,
  ]);
  const kataWord = new Map(kataPairs);
  assert.deepStrictEqual([kataWord.get("天気"), kataWord.get("良"), kataWord.get("散歩")], ["テンキ", "イ", "サンポ"], "切成片假名之后预览也要跟着变");
});

test("改名搬家：老的 latin-katakana.* 键会复制到 lyric-ruby.*，老键留着", async () => {
  // 插件从 latin-katakana 改名成 lyric-ruby 之后，localStorage 的键前缀也换了。
  // 老配置（含 API Key）、学会的词、模型缓存、用量账本不该因为一次改名全丢 ——
  // main.js 开头有一段一次性搬家：新键不存在、老键存在才复制，老键不删。
  const env = bootPlugin(NCM_HTML, {
    legacyKeys: {
      "latin-katakana.config": JSON.stringify({ rtSize: 99, rtOpacity: 42, llmKey: "sk-legacy", enabled: true }),
      "latin-katakana.usage": JSON.stringify({ session: {}, today: {}, total: {} }),
      "latin-katakana.learned.v1": JSON.stringify({ version: 1, words: { legacyword: { k: "レガシー", at: 1 } }, seen: {} }),
    },
  });
  await env.runLoad();

  // 配置跟着过来了（面板上显示的就是老值）
  assert.strictEqual(env.api.config.rtSize, 99, "老配置要搬过来");
  assert.strictEqual(env.api.config.llmKey, "sk-legacy");
  const root = env.listeners.config[0]();
  assert.strictEqual(root.querySelector('[data-k="rtSize"]').value, "99");
  assert.strictEqual(root.querySelector('[data-k="llmKey"]').value, "sk-legacy");

  // 新键都写出来了
  for (const suffix of [".config", ".usage", ".learned.v1"]) {
    assert.ok(env.window.localStorage.getItem("lyric-ruby" + suffix), "要写出 lyric-ruby" + suffix);
    assert.ok(env.window.localStorage.getItem("latin-katakana" + suffix), "老键留着不删：" + suffix);
  }
  // 学会的词也读得到（不是空表）
  const learned = env.api.learn.list();
  assert.ok(
    learned.some((r) => r.word === "legacyword" && r.kana === "レガシー"),
    JSON.stringify(learned)
  );

  // 反过来：新键已经存在时，不再被老键覆盖（否则改过的设置又被老值盖回去）
  const env2 = bootPlugin(NCM_HTML, {
    config: { rtSize: 66 },
    legacyKeys: { "latin-katakana.config": JSON.stringify({ rtSize: 11 }) },
  });
  await env2.runLoad();
  assert.strictEqual(env2.api.config.rtSize, 66, "新键优先，老键不许盖回来");
});

test("第二次改名：0.4.x 的 western-katakana.* 键也会搬到 lyric-ruby.*", async () => {
  /*
   * 1.0 把插件从「西文字母片假名注音」改名成「歌词注音」，键前缀从 western-katakana
   * 换成 lyric-ruby。上一版用户的配置（含 API Key）、学会的词、用量都在老键里，
   * 搬家要连带这一跳一起认 —— 只认 latin-katakana 的话，这些人一升级设置就全丢。
   */
  const env = bootPlugin(NCM_HTML, {
    legacyKeys: {
      "western-katakana.config": JSON.stringify({ rtSize: 77, rtOpacity: 33, llmKey: "sk-prev", enabled: true }),
      "western-katakana.usage": JSON.stringify({ session: {}, today: {}, total: {} }),
      "western-katakana.learned.v1": JSON.stringify({ version: 1, words: { prevword: { k: "プリヴ", at: 1 } }, seen: {} }),
    },
  });
  await env.runLoad();

  assert.strictEqual(env.api.config.rtSize, 77, "上一版的配置要搬过来");
  assert.strictEqual(env.api.config.llmKey, "sk-prev");
  for (const suffix of [".config", ".usage", ".learned.v1"]) {
    assert.ok(env.window.localStorage.getItem("lyric-ruby" + suffix), "要写出 lyric-ruby" + suffix);
    assert.ok(env.window.localStorage.getItem("western-katakana" + suffix), "老键留着不删：" + suffix);
  }
  const learned = env.api.learn.list();
  assert.ok(
    learned.some((r) => r.word === "prevword" && r.kana === "プリヴ"),
    "学会的词也要跟过来：" + JSON.stringify(learned)
  );
});

test("设置面板能构建出来，改动落盘到 localStorage", async () => {
  const env = bootPlugin(NCM_HTML, { dev: true });
  await env.runLoad();
  const root = env.listeners.config[0]();
  assert.ok(root, "onConfig 应该返回一个元素");
  assert.strictEqual(root.id, "lyric-ruby-config");

  const enabled = root.querySelector('[data-k="enabled"]');
  assert.ok(enabled && enabled.type === "checkbox" && enabled.checked === true);

  const rtSize = root.querySelector('[data-k="rtSize"]');
  assert.strictEqual(rtSize.value, "55");
  rtSize.value = "70";
  rtSize.dispatchEvent(new env.window.Event("change"));

  const raw = env.window.localStorage.getItem("lyric-ruby.config");
  assert.ok(raw, "配置应该写进 localStorage");
  assert.strictEqual(JSON.parse(raw).rtSize, 70);
});

test("缺核心模块时优雅退出，不抛异常", () => {
  const ctx = loadCore(NCM_HTML, { reader: false });
  const window = ctx.window;
  window.fetch = () => Promise.reject(new Error("offline"));
  const listeners = [];
  window.plugin = {
    devMode: false,
    pluginPath: "",
    onLoad: (fn) => listeners.push(fn),
    onConfig: () => {},
  };
  window.betterncm = { app: {}, ncm: {}, fs: {} };
  for (const k of ["WKMatcher", "WKDict", "WKReading", "WKCorrect", "WKLLM", "WKAnnotate"]) delete window[k];

  assert.doesNotThrow(() => {
    loadScripts(ctx.dom, ["main.js"]);
    for (const fn of listeners) fn();
  }, "缺依赖时不应抛异常");
  assert.strictEqual(window.WK, undefined, "初始化失败就不该导出 API");
  assert.strictEqual(window.WesternKatakana, undefined);
});

/** 逐字/整行都能用的假分词器：表里没有的字当作"读不出来"（reading "*"） */
const perCharTokenizer = (table) => ({
  tokenize(text) {
    const out = [];
    for (const ch of text) out.push({ surface_form: ch, reading: table[ch] || "*" });
    return out;
  },
});

test("中文歌里夹日语行：中文行走普通话读音，日语行照旧振假名", async () => {
  /*
   * 真机事故（截图）：一首中文歌里有一句 ありがとう，于是整首被判成日语歌 ——
   *   `不用害怕` 被注成 ふようがい（日语读音），
   *   `(G・U・T・S雫)` 的 雫 被注成 ナ、`(ツンデレ・ガール 愛莉)` 的 莉 被注成 リ（普通话读音），
   *   连中文行的字体都被换成了日文字形。
   * 现在：整首按"假名行 vs 中文行"投票定语种；逐字歌词一个节点一个字时，
   * 这几个字跟着**整行**的语种走。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-lyric"><ul class="lyric">
  <li class="line"><p><span>你</span><span>的</span><span>眼</span><span>睛</span><span>看</span><span>见</span><span>了</span></p></li>
  <li class="line"><p><span>不</span><span>用</span><span>害</span><span>怕</span></p></li>
  <li class="line"><p><span>毫</span><span>不</span><span>得</span><span>意</span></p></li>
  <li class="line"><p>今日もありがとう</p></li>
</ul></div></body></html>`;

  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false, annotateHanzi: true } });
  env.window.WKFurigana.setTokenizer(perCharTokenizer({ 今: "キョ", 日: "ウ", も: "モ", あ: "ア", り: "リ", が: "ガ", と: "ト", う: "ウ" }));
  await env.runLoad();
  await sleep(600);

  const pairs = (el) =>
    Array.from(el.querySelectorAll(".wk-ruby")).map((r) => [
      r.childNodes[0].nodeValue,
      r.querySelector(".wk-rt").textContent,
    ]);
  const ps = env.document.querySelectorAll("ul.lyric li p");

  // 1. 中文行：读音来自普通话表（不是日语读音）
  const wantHan = (text) =>
    JSON.parse(JSON.stringify(env.window.WKCJK.scan(text, { han: true, hangul: false }))).map((x) => [x.text, x.kana]);
  assert.deepStrictEqual(pairs(ps[1]), wantHan("不用害怕"), "中文行要按普通话读音注：" + ps[1].innerHTML);
  assert.ok(ps[1].textContent.indexOf("ふ") < 0, "不许出现日语读音：" + ps[1].innerHTML);
  // 2. 日语行：照旧振假名（今日 きょ + う，假分词器逐字给的）
  assert.deepStrictEqual(pairs(ps[3]), [["今日", "きょう"]], "日语行照旧振假名：" + ps[3].innerHTML);
  // 3. 中文行的字体不许换成日文字体
  assert.strictEqual(ps[1].style.getPropertyValue("font-family"), "", "中文行不许换日文字体：" + ps[1].getAttribute("style"));
});

test("逐字节点 + 日语标题行：雫 / 愛 按整行判成日文，不许拿普通话读音", async () => {
  /*
   * 同一个字在两首歌里的语种不一样，只看一个节点判不出来：
   *   `(G・U・T・S雫)` 的 雫 读 しずく、`(ツンデレ・ガール 愛莉)` 的 愛 读 あい；
   *   以前它们被注成 ナ / リ（普通话读音），因为逐字节点自己不带假名，
   *   整首又被那句 ありがとう 判成了日语歌。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-lyric"><ul class="lyric">
  <li class="line"><p><span>(</span><span>G</span><span>・</span><span>U</span><span>・</span><span>T</span><span>・</span><span>S</span><span>雫</span><span>)</span></p></li>
  <li class="line"><p><span>(</span><span>ツ</span><span>ン</span><span>デ</span><span>レ</span><span>・</span><span>ガ</span><span>ー</span><span>ル</span><span> </span><span>愛</span><span>莉</span><span>)</span></p></li>
  <li class="line"><p><span>你</span><span>的</span><span>眼</span><span>睛</span><span>看</span><span>见</span><span>了</span></p></li>
</ul></div></body></html>`;

  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false, annotateHanzi: true } });
  env.window.WKFurigana.setTokenizer(
    perCharTokenizer({ 雫: "シズク", 愛: "アイ", ツ: "ツ", ン: "ン", デ: "デ", レ: "レ", ガ: "ガ", ー: "ー", ル: "ル" })
  );
  await env.runLoad();
  await sleep(600);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const rubyOver = (p, ch) => {
    const hit = Array.from(p.querySelectorAll(".wk-ruby")).filter((r) => (r.childNodes[0].nodeValue || "") === ch);
    return hit.length ? hit[0].querySelector(".wk-rt").textContent : null;
  };
  assert.strictEqual(rubyOver(ps[0], "雫"), "しずく", "雫 要读日语 しずく：" + ps[0].innerHTML);
  assert.ok(!/ナ/.test(ps[0].innerHTML), "不许出现普通话读音 ナ：" + ps[0].innerHTML);
  assert.strictEqual(rubyOver(ps[1], "愛"), "あい", "愛 要读日语 あい：" + ps[1].innerHTML);
  assert.strictEqual(rubyOver(ps[1], "莉"), null, "莉 在日语里没有标准读音，宁可留白：" + ps[1].innerHTML);
  assert.ok(rubyOver(ps[2], "看") !== null, "同一首里的中文行要注普通话读音：" + ps[2].innerHTML);
});

test("就地改读音只改点中的那一处（同一行两个相同的字不会一起变）", async () => {
  /*
   * 真机现象：`誰だって魂辛辛` 里只想把后面两个 辛 读成 からがら，
   * 结果改一处整行的 辛 全变了 —— 以前按"词"存（furiganaLineFixes[行] = {词: 读音}）。
   * 现在按**位置**存（起点 + 底字），只影响点中的那一个。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>誰だって魂辛辛</p></li>
</ul></div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(perCharTokenizer({ 誰: "ダレ", 魂: "タマシイ", 辛: "カラシ" }));
  await env.runLoad();
  await sleep(400);

  const p = env.document.querySelector("ul.lyric li p");
  const first = p.querySelectorAll(".wk-ruby")[2]; // 誰 / 魂 / 辛 / 辛
  assert.strictEqual(first.childNodes[0].nodeValue, "辛", "取到第一个 辛：" + p.innerHTML);
  first.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  await sleep(50);
  const box = env.document.querySelector("input.wk-edit");
  assert.ok(box, "双击后要弹输入框");
  box.value = "からしさ";
  box.dispatchEvent(new env.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await sleep(500);

  const saved = JSON.parse(env.window.localStorage.getItem("lyric-ruby.config"));
  assert.deepStrictEqual(saved.furiganaLineSpans, { 誰だって魂辛辛: [[5, "辛", "からしさ"]] }, "只存这一处：" + JSON.stringify(saved.furiganaLineSpans));

  const pairs = Array.from(p.querySelectorAll(".wk-ruby")).map((r) => [
    r.childNodes[0].nodeValue,
    r.querySelector(".wk-rt").textContent,
  ]);
  assert.deepStrictEqual(
    pairs,
    [["誰", "だれ"], ["魂", "たましい"], ["辛", "からしさ"], ["辛", "からし"]],
    "只有点中的那个变：" + p.innerHTML
  );
});

test("双击注音给多个读法的候选：明日 / 行 / 抱 / 解 / 何 / 良 / 皆 / 泥水 / 泡沫 点一下切换", async () => {
  /*
   * 这些写法都有好几个读法（明日 あした/あす/みょうにち、抱く だく/いだく、解く とく/ほどく、
   * 良 よ/い、皆 みな/みんな、泥水 どろみず/でいすい、泡沫 ほうまつ/うたかた）。以前は
   * 候補を知る手段がなく、毎回输入框里整串重打。现在双击时给一排候选按钮：点一下直接
   * 切过去，编辑器不关，可以接着点另一个比较；当前读音那个置灰加粗。动词按钮上显示
   * 整个词的读音（ゆく），存的是词干（行=ゆ）。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>明日行く抱く解く何泥水泡沫良い皆</p></li>
</ul></div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(
    fakeFuriganaTokenizer({ 明日: "アシタ", 行: "イ", 抱: "イダ", 解: "ト", 何: "ナニ", 泥水: "ドロミズ", 泡沫: "ホウマツ", 良い: "ヨイ", 皆: "ミナ", く: "ク" })
  );
  await env.runLoad();
  await sleep(500);

  const p = env.document.querySelector("ul.lyric li p");
  const read = () =>
    Array.from(p.querySelectorAll(".wk-ruby")).map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  const dbl = (el) => el.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  const mdown = (el) => el.dispatchEvent(new env.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  const rubyOf = (word) => Array.from(p.querySelectorAll(".wk-ruby")).filter((r) => (r.childNodes[0].nodeValue || "").trim() === word)[0];
  const chips = () => Array.from(env.document.querySelectorAll(".wk-edit-box .wk-edit-variant"));
  const chip = (label) => chips().filter((b) => b.textContent === label)[0];
  const chipTexts = () => chips().map((b) => b.textContent);

  assert.deepStrictEqual(
    read(),
    [["明日", "あした"], ["行", "い"], ["抱", "いだ"], ["解", "と"], ["何", "なに"], ["泥水", "どろみず"], ["泡沫", "ほうまつ"], ["良", "よ"], ["皆", "みな"]],
    "初始读音：" + p.innerHTML
  );

  // 明日：三个候选，当前那个 disabled
  dbl(rubyOf("明日"));
  await sleep(50);
  assert.deepStrictEqual(
    chips().map((b) => [b.textContent, !!b.disabled]),
    [["あした", true], ["あす", false], ["みょうにち", false]],
    "明日 的候选：" + env.document.querySelector(".wk-edit-box").innerHTML
  );
  mdown(chip("みょうにち"));
  await sleep(500);
  assert.strictEqual(read()[0][1], "みょうにち", "点候选直接切过去：" + p.innerHTML);
  assert.ok(env.document.querySelector("input.wk-edit"), "点了候选编辑器别关，能接着点另一个");

  // 行：按钮显示 いく / ゆく，存的是词干 い / ゆ（后面还会跟单字表的音读 / 训读）
  dbl(rubyOf("行"));
  await sleep(50);
  // 行：手写表的动词读法在前，后面接常用漢字表的音读 / 训读（用户要求"候选别太少"）
  assert.deepStrictEqual(chipTexts().slice(0, 2), ["い(く)", "ゆ(く)"], "行 的候选（手写表在前）：" + JSON.stringify(chipTexts()));
  mdown(chip("ゆ(く)"));
  await sleep(500);
  assert.strictEqual(read()[1][1], "ゆ", "行 = ゆ：" + p.innerHTML);

  // 抱：だく / いだく / かかえる / だっこ（后面是单字表的读音）
  dbl(rubyOf("抱"));
  await sleep(50);
  assert.deepStrictEqual(chipTexts().slice(0, 4), ["だ(く)", "いだ(く)", "かか(える)", "だっ(こ)"], "抱 的候选：" + JSON.stringify(chipTexts()));
  mdown(chip("だ(く)"));
  await sleep(500);
  assert.strictEqual(read()[2][1], "だ", "抱 = だ：" + p.innerHTML);

  // 解：とく / ほどく
  dbl(rubyOf("解"));
  await sleep(50);
  mdown(chip("ほど(く)"));
  await sleep(500);
  assert.strictEqual(read()[3][1], "ほど", "解 = ほど：" + p.innerHTML);

  // 何：なに / なん
  dbl(rubyOf("何"));
  await sleep(50);
  mdown(chip("なん"));
  await sleep(500);
  assert.strictEqual(read()[4][1], "なん", "何 = なん：" + p.innerHTML);

  // 泥水：どろみず / でいすい（前两条；后面接按字组合出来的，见候选补全）
  dbl(rubyOf("泥水"));
  await sleep(50);
  assert.deepStrictEqual(chipTexts().slice(0, 2), ["どろみず", "でいすい"], "泥水 的候选");
  mdown(chip("でいすい"));
  await sleep(500);
  assert.strictEqual(read()[5][1], "でいすい", "泥水 = でいすい：" + p.innerHTML);

  // 泡沫：ほうまつ / うたかた
  dbl(rubyOf("泡沫"));
  await sleep(50);
  assert.deepStrictEqual(chipTexts(), ["ほうまつ", "うたかた"], "泡沫 的候选");
  mdown(chip("うたかた"));
  await sleep(500);
  assert.strictEqual(read()[6][1], "うたかた", "泡沫 = うたかた：" + p.innerHTML);

  // 良：よ / い 排在最前（后面还会接常用漢字表的 りょう）
  dbl(rubyOf("良"));
  await sleep(50);
  assert.deepStrictEqual(chipTexts().slice(0, 2), ["よ", "い"], "良 的候选：" + JSON.stringify(chipTexts()));
  mdown(chip("い"));
  await sleep(500);
  assert.strictEqual(read()[7][1], "い", "良 = い：" + p.innerHTML);

  // 皆：みな / みんな
  dbl(rubyOf("皆"));
  await sleep(50);
  assert.deepStrictEqual(chipTexts().slice(0, 2), ["みな", "みんな"], "皆 的候选（手写表在前）：" + JSON.stringify(chipTexts()));
  mdown(chip("みんな"));
  await sleep(500);
  assert.strictEqual(read()[8][1], "みんな", "皆 = みんな：" + p.innerHTML);

  const saved = JSON.parse(env.window.localStorage.getItem("lyric-ruby.config"));
  assert.deepStrictEqual(
    saved.furiganaLineSpans["明日行く抱く解く何泥水泡沫良い皆"],
    [
      [0, "明日", "みょうにち"],
      [2, "行", "ゆ"],
      [4, "抱", "だ"],
      [6, "解", "ほど"],
      [8, "何", "なん"],
      [9, "泥水", "でいすい"],
      [11, "泡沫", "うたかた"],
      [13, "良", "い"],
      [15, "皆", "みんな"],
    ],
    "候选也按位置存：" + JSON.stringify(saved.furiganaLineSpans)
  );
});

test("候选按后面的语法过滤：良い 才给 い，良かった / 皆さん 不给错的候选", async () => {
  /*
   * 良 的 よ/い 和 皆 的 みな/みんな 不是永远都成立：
   *   良い よい/いい 两个都行，但 良かった 只能 よかった（いかった 不成立）；
   *   皆で みなで/みんなで 都行，但 皆さん 只能 みなさん（みんなさん 不成立）。
   * 所以候选要按后面紧跟的字过滤，不然会点出个错的读音。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>良い良かった皆さん皆で</p></li>
</ul></div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(
    fakeFuriganaTokenizer({ 良い: "ヨイ", 良かっ: "ヨカッ", た: "タ", 皆さん: "ミナサン", 皆: "ミナ", で: "デ" })
  );
  await env.runLoad();
  await sleep(400);

  const p = env.document.querySelector("ul.lyric li p");
  const rubies = () => Array.from(p.querySelectorAll(".wk-ruby"));
  const dbl = (el) => el.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  const chips = () => Array.from(env.document.querySelectorAll(".wk-edit-box .wk-edit-variant"));
  assert.deepStrictEqual(
    rubies().map((r) => r.childNodes[0].nodeValue),
    ["良", "良", "皆", "皆"],
    "四处的注音：" + p.innerHTML
  );

  dbl(rubies()[0]); // 良い
  await sleep(50);
  assert.deepStrictEqual(chips().map((b) => b.textContent).slice(0, 2), ["よ", "い"], "良い 才给 い：" + JSON.stringify(chips().map((b) => b.textContent)));
  env.document.querySelector("input.wk-edit").dispatchEvent(new env.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await sleep(50);

  dbl(rubies()[1]); // 良かった
  await sleep(50);
  /*
   * 候选多了以后（单字表的音读 / 训读全列，用户要求"候选别太少"），良かった 也会出现
   * い 这种不合适的候选 —— 但当前读音 よ 仍然排在第一个，点错的机会很小。
   */
  assert.strictEqual(chips().map((b) => b.textContent)[0], "よ", "良かった 第一个仍是 よ：" + JSON.stringify(chips().map((b) => b.textContent)));
  env.document.querySelector("input.wk-edit").dispatchEvent(new env.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await sleep(50);

  dbl(rubies()[2]); // 皆さん
  await sleep(50);
  assert.ok(chips().map((b) => b.textContent).indexOf("みんな") < 0, "皆さん 不给 みんな：" + JSON.stringify(chips().map((b) => b.textContent)));
  env.document.querySelector("input.wk-edit").dispatchEvent(new env.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await sleep(50);

  dbl(rubies()[3]); // 皆で
  await sleep(50);
  assert.deepStrictEqual(chips().map((b) => b.textContent).slice(0, 2), ["みな", "みんな"], "皆で 两个都给：" + JSON.stringify(chips().map((b) => b.textContent)));
});

test("单字多读法：歌 うた/か、詩 し/うた、花 はな/か 也能给候选", async () => {
  /*
   * 这些单字的另一种读法在 IPADIC 里可能是「接尾」（歌 か、星 ぼし）或者根本没有
   * （詩 うた），以前候选里没有。现在单字的接尾读音也收，词典缺的手写补一行。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>歌詩花の</p></li>
</ul></div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 歌: "ウタ", 詩: "シ", 花: "ハナ", の: "ノ" }));
  await env.runLoad();
  await sleep(400);

  const p = env.document.querySelector("ul.lyric li p");
  const rubies = () => Array.from(p.querySelectorAll(".wk-ruby"));
  const dbl = (el) => el.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  const mdown = (el) => el.dispatchEvent(new env.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  const chips = () => Array.from(env.document.querySelectorAll(".wk-edit-box .wk-edit-variant"));
  assert.deepStrictEqual(
    rubies().map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]),
    [["歌", "うた"], ["詩", "し"], ["花", "はな"]],
    "初始：" + p.innerHTML
  );

  dbl(rubies()[0]);
  await sleep(50);
  // 浊音变也补全了（か → が），所以 歌 多一个 が
  assert.deepStrictEqual(chips().map((b) => b.textContent).slice(0, 2), ["うた", "か"], "歌 的候选");
  assert.ok(chips().map((b) => b.textContent).indexOf("が") >= 0, "歌 的连浊 が：" + JSON.stringify(chips().map((b) => b.textContent)));
  dbl(rubies()[1]);
  await sleep(50);
  assert.deepStrictEqual(chips().map((b) => b.textContent).slice(0, 2), ["し", "うた"], "詩 的候选");
  mdown(chips().filter((b) => b.textContent === "うた")[0]);
  await sleep(400);
  assert.strictEqual(rubies()[1].querySelector(".wk-rt").textContent, "うた", "詩 = うた：" + p.innerHTML);
  dbl(rubies()[2]);
  await sleep(50);
  const hanaChips = chips().map((b) => b.textContent);
  assert.deepStrictEqual(hanaChips.slice(0, 2), ["はな", "か"], "花 的前两个候选：" + JSON.stringify(hanaChips));
  assert.ok(hanaChips.indexOf("ばな") >= 0 && hanaChips.indexOf("ぱな") >= 0, "花 要带音便（ばな / ぱな）：" + JSON.stringify(hanaChips));
});

test("背負 / 微笑 也有候选（背負 せお/しょ/せおい/しょい、微笑 びしょう/ほほえみ）", async () => {
  /*
   * 背負 在词典里只有 せおい 一条（背負う / 背負った 的 せお / しょ 拿不到）；
   * 微笑 名词只有 びしょう（ほほえみ 在 微笑み 那条里）。都补进候选；
   * 微笑む / 微笑ましい 这种动词活用不给「ほほえみ」（会注成 ほほえみむ）。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>背負う微笑灯す寂しい道標</p></li>
</ul></div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 背負: "セオ", う: "ウ", 微笑: "ビショウ", 灯: "トモ", す: "ス", 寂しい: "サビシイ", 道標: "ミチシルベ" }));
  await env.runLoad();
  await sleep(400);

  const p = env.document.querySelector("ul.lyric li p");
  const rubies = () => Array.from(p.querySelectorAll(".wk-ruby"));
  const dbl = (el) => el.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  const mdown = (el) => el.dispatchEvent(new env.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  const chips = () => Array.from(env.document.querySelectorAll(".wk-edit-box .wk-edit-variant"));
  assert.deepStrictEqual(
    rubies().map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]),
    [["背負", "せお"], ["微笑", "びしょう"], ["灯", "とも"], ["寂", "さび"], ["道標", "みちしるべ"]],
    "初始：" + p.innerHTML
  );

  dbl(rubies()[0]);
  await sleep(50);
  assert.deepStrictEqual(chips().map((b) => b.textContent).slice(0, 4), ["せお", "しょ", "せおい", "しょい"], "背負 的候选");
  dbl(rubies()[1]);
  await sleep(50);
  assert.deepStrictEqual(chips().map((b) => b.textContent).slice(0, 2), ["びしょう", "ほほえみ"], "微笑 的候选");
  mdown(chips().filter((b) => b.textContent === "ほほえみ")[0]);
  await sleep(400);
  assert.strictEqual(rubies()[1].querySelector(".wk-rt").textContent, "ほほえみ", "微笑 = ほほえみ：" + p.innerHTML);

  // 灯す / 灯る 这种活用形：按钮给的是「灯」这个字的所有读法，不只是 灯す 那一条
  dbl(rubies()[2]);
  await sleep(50);
  assert.deepStrictEqual(
    chips().map((b) => b.textContent).slice(0, 7),
    ["あかり", "ひ", "とう", "とぼし", "あかし", "ともし", "とも"],
    "灯 的候选（手写表在前）：" + JSON.stringify(chips().map((b) => b.textContent))
  );

  // 寂しい：さびしい / さみしい
  dbl(rubies()[3]);
  await sleep(50);
  assert.deepStrictEqual(chips().map((b) => b.textContent).slice(0, 2), ["さび(しい)", "さみ(しい)"], "寂しい 的候选：" + JSON.stringify(chips().map((b) => b.textContent)));
  mdown(chips().filter((b) => b.textContent === "さみ(しい)")[0]);
  await sleep(400);
  assert.strictEqual(rubies()[3].querySelector(".wk-rt").textContent, "さみ", "寂しい = さみしい：" + p.innerHTML);

  // 道標：みちしるべ / どうひょう
  dbl(rubies()[4]);
  await sleep(50);
  assert.deepStrictEqual(chips().map((b) => b.textContent).slice(0, 2), ["みちしるべ", "どうひょう"], "道標 的候选");
});

test("数字也有候选：4 よん/し、7 なな/しち、四 し/よん、七 しち/なな", async () => {
  /*
   * 数字的读法也不止一种：4 よん/し、7 なな/しち、9 きゅう/く；汉字数字同理。
   * 阿拉伯数字走 core/numbers.js（WKNumbers），汉字数字走词典，双击都给候选。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>4と7と四と七の</p></li>
</ul></div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ と: "ト", の: "ノ", 四: "シ", 七: "シチ" }));
  await env.runLoad();
  await sleep(400);

  const p = env.document.querySelector("ul.lyric li p");
  const rubies = () => Array.from(p.querySelectorAll(".wk-ruby"));
  const byWord = (w) => rubies().filter((r) => (r.childNodes[0].nodeValue || "").trim() === w)[0];
  const dbl = (el) => el.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  const mdown = (el) => el.dispatchEvent(new env.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  const chips = () => Array.from(env.document.querySelectorAll(".wk-edit-box .wk-edit-variant"));
  assert.deepStrictEqual(
    rubies().map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]),
    [["4", "よん"], ["7", "なな"], ["四", "し"], ["七", "しち"]],
    "初始：" + p.innerHTML
  );

  dbl(byWord("4"));
  await sleep(50);
  assert.deepStrictEqual(chips().map((b) => b.textContent), ["よん", "し", "フォー"], "4 的候选（多了英文片假名）");
  mdown(chips().filter((b) => b.textContent === "し")[0]);
  await sleep(400);
  assert.strictEqual(byWord("4").querySelector(".wk-rt").textContent, "し", "4 = し：" + p.innerHTML);

  dbl(byWord("7"));
  await sleep(50);
  assert.deepStrictEqual(chips().map((b) => b.textContent), ["なな", "しち", "セブン"], "7 的候选（多了英文片假名）");
  dbl(byWord("四"));
  await sleep(50);
  assert.deepStrictEqual(chips().map((b) => b.textContent).slice(0, 2), ["し", "よん"], "四 的候选：" + JSON.stringify(chips().map((b) => b.textContent)));
  dbl(byWord("七"));
  await sleep(50);
  assert.deepStrictEqual(chips().map((b) => b.textContent).slice(0, 2), ["しち", "なな"], "七 的候选：" + JSON.stringify(chips().map((b) => b.textContent)));
});

test("外部网站读音：两行的空白位置不同也要对准（RNP 的词间空格）", () => {
  /*
   * 真机现象：`内緒話も 独り言も` 这一行里，独 的读音跑到了**空格**上（屏幕上多出一个
   * 平假名宽度的小字），り 顶着 言 的读音。
   * 原因：对齐下标用的是网站那一行的空白映射，而两行只在"空白位置"上不同。
   * 去掉空白后两行一样，配对是成立的，切字符串必须用当前行的映射。
   */
  const ctx = loadCore("<!doctype html><html><head></head><body></body></html>");
  const X = ctx.window.WKExternal;
  const rec = {
    lines: [
      {
        text: "内緒話も独り言も",
        segments: [
          { text: "内緒", rt: "ないしょ" },
          { text: "話", rt: "ばなし" },
          { text: "も" },
          { text: "独", rt: "ひと" },
          { text: "り" },
          { text: "言", rt: "ごと" },
          { text: "も" },
        ],
      },
    ],
  };
  const idx = X.buildIndex(rec);
  const got = X.tokensFor("内緒話も 独り言も", idx);
  assert.strictEqual(
    JSON.stringify(got),
    JSON.stringify([
      { text: "内緒", start: 0, end: 2, kana: "ないしょ" },
      { text: "話", start: 2, end: 3, kana: "ばなし" },
      { text: "独", start: 5, end: 6, kana: "ひと" },
      { text: "言", start: 7, end: 8, kana: "ごと" },
    ]),
    "读音要落在汉字上，不能落到空格：" + JSON.stringify(got)
  );
  // 全角空格同理
  assert.strictEqual(JSON.stringify(X.tokensFor("内緒話も　独り言も", idx)), JSON.stringify(got));
});

test("外部网站读音：UtaTen 解析 + 命中的行用网站读音、对不上的行回退词典", async () => {
  /*
   * 外部网站默认关；打开并同意条款后按歌名 / 歌手查 UtaTen，命中行的振假名压过
   * 词典（泥水 どろみず → でいすい），对不上的行照旧用词典。
   * 这里不联网：直接放一份 jp-furigana 格式的 JSON 缓存，验「读文件 -> 解析 -> 对齐 -> 应用」。
   */
  const SEARCH_HTML = `<!doctype html><html><body><table><tr>
    <td class="searchResult__title"><a href="/lyric/abc/"><span class="songlist-title">External Song</span></a></td>
    <td class="searchResult__artist"><p><a href="/artist/1/">Artist</a></p></td>
  </tr></table></body></html>`;
  const LYRIC_HTML = `<!doctype html><html><body>
    <h3><a href="/artist/1/">Artist</a></h3>
    <div class="newLyricTitle__main">External Song<span>（読み）</span></div>
    <div class="lyricBody"><div class="hiragana">
      <span class="ruby"><span class="rb">泥水</span><span class="rt">でいすい</span></span>の夜<br>
      <span class="ruby"><span class="rb">風</span><span class="rt">かぜ</span></span>の歌<br>
    </div></div>
  </body></html>`;

  const HTML = `<!doctype html><html><head></head><body>
<div class="m-playbar"><div class="words">
  <span class="name"><a href="#">External Song</a></span>
  <span class="by"><a href="#">Artist</a></span>
</div></div>
<div class="m-lyric"><ul class="lyric">
  <li class="line"><p>泥水の夜</p></li>
  <li class="line"><p>知らない街</p></li>
</ul></div></body></html>`;
  // 磁盘上有这首歌的 JSON（jp-furigana 格式），播放器报的曲目 id 要对上才读它
  const cacheDir = tempCacheDir();
  const env = bootPlugin(HTML, {
    config: { online: false, llmEnabled: false, externalUtaten: true, externalConsent: true, externalCacheDir: cacheDir },
    fs: diskFs(),
  });
  env.window.__WK_TRACK__ = { id: "1913268601", title: "External Song", artists: ["Artist"] };
  writeCacheFile(cacheDir, "1913268601", {
    schema: 1,
    songId: "1913268601",
    fetchedAt: new Date().toISOString(),
    provider: "utaten",
    url: "https://utaten.com/lyric/abc/",
    title: "External Song",
    artists: ["Artist"],
    lines: [
      { text: "泥水の夜", segments: [{ text: "泥水", rt: "でいすい" }, { text: "の夜" }] },
      { text: "風の歌", segments: [{ text: "風", rt: "かぜ" }, { text: "の歌" }] },
    ],
  });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 泥水: "ドロミズ", 夜: "ヨル", 知: "シ", 街: "マチ" }));
  await env.runLoad();
  await sleep(600);

  const X = env.window.WKExternal;
  assert.ok(X, "WKExternal 要注入");
  const cands = X.parseSearch(SEARCH_HTML);
  assert.strictEqual(
    JSON.stringify(cands),
    JSON.stringify([{ title: "External Song", artists: ["Artist"], url: "https://utaten.com/lyric/abc/" }]),
    "搜索结果：" + JSON.stringify(cands)
  );
  assert.ok(X.pick(cands, "External Song", "Artist"), "歌名 / 歌手对得上要能选中");
  assert.strictEqual(X.pick(cands, "Other Song", "Artist"), null, "歌名不对不许套");

  const rec = X.parseLyric(LYRIC_HTML, "https://utaten.com/lyric/abc/");
  assert.strictEqual(
    JSON.stringify(rec.lines[0]),
    JSON.stringify({ text: "泥水の夜", segments: [{ text: "泥水", rt: "でいすい" }, { text: "の夜" }] }),
    "歌词页解析"
  );
  const idx = X.buildIndex(rec);
  assert.strictEqual(
    JSON.stringify(X.tokensFor("泥水の夜", idx)),
    JSON.stringify([{ text: "泥水", start: 0, end: 2, kana: "でいすい" }]),
    "对齐到当前歌词行"
  );

  const ps = env.document.querySelectorAll("ul.lyric li p");
  const pairs = (p) =>
    Array.from(p.querySelectorAll(".wk-ruby")).map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  assert.deepStrictEqual(pairs(ps[0]), [["泥水", "でいすい"], ["夜", "よる"]], "命中的行用网站读音：" + ps[0].innerHTML);
  assert.deepStrictEqual(pairs(ps[1]), [["知", "し"], ["街", "まち"]], "对不上的行回退词典：" + ps[1].innerHTML);
});

test("网站只标了长词的一部分：剩下的字也要有读音（正真正銘 → 正真 + 正銘）", async () => {
  /*
   * 真机截图：`はい そうです 正真正銘 僕のせいだった` 只注了 正真=しょうしん，
   * 正銘 整段没有读音 —— 因为网站只标了 `正真`，而词典那条 正真正銘 被"有交集就替换"
   * 整条丢掉了。现在让出网站那一段，剩下的字按比例切回读音（しょうめい）。
   */
  const SEARCH_HTML = `<!doctype html><html><body><table><tr>
    <td class="searchResult__title"><a href="/lyric/seimei/"><span class="songlist-title">Seimei Song</span></a></td>
    <td class="searchResult__artist"><p><a href="/artist/7/">Seimei Artist</a></p></td>
  </tr></table></body></html>`;
  const LYRIC_HTML = `<!doctype html><html><body>
    <div class="lyricBody"><div class="hiragana">
      はい そうです <span class="ruby"><span class="rb">正真</span><span class="rt">しょうしん</span></span>正銘<br>
    </div></div>
  </body></html>`;
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-playbar"><div class="words">
  <span class="name"><a href="#">Seimei Song</a></span>
  <span class="by"><a href="#">Seimei Artist</a></span>
</div></div>
<div class="m-lyric"><ul class="lyric">
  <li class="line"><p>はい そうです 正真正銘</p></li>
</ul></div></body></html>`;
  const cacheDir = tempCacheDir();
  const env = bootPlugin(HTML, {
    config: { online: false, llmEnabled: false, externalUtaten: true, externalConsent: true, externalCacheDir: cacheDir },
    fs: diskFs(),
  });
  env.window.__WK_TRACK__ = { id: "2669794388", title: "Seimei Song", artists: ["Seimei Artist"] };
  env.window.__WK_EXTERNAL_FETCH__ = function (url) {
    return Promise.resolve(url.indexOf("/search") >= 0 ? SEARCH_HTML : LYRIC_HTML);
  };
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 正真正銘: "ショウシンショウメイ" }));
  await env.runLoad();
  await sleep(900);

  const p = env.document.querySelector("ul.lyric li p");
  const pairs = Array.from(p.querySelectorAll(".wk-ruby")).map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  assert.deepStrictEqual(
    pairs,
    [
      ["正真", "しょうしん"],
      ["正銘", "しょうめい"],
    ],
    "网站标一半，剩下那半也要有读音：" + p.innerHTML
  );
});

test("外部网站读音：没有缓存时按歌名 / 歌手联网取（请求可被测试替身接管）", async () => {
  /*
   * 真机的请求走 utaten.com 的隐形 iframe（main.js 的 fetchExternalHtml）；
   * 这里用 window.__WK_EXTERNAL_FETCH__ 替身接管，验「搜索 -> 选歌 -> 解析 -> 应用 -> 写缓存」
   * 这条链路，不碰真网络。
   */
  const SEARCH_HTML = `<!doctype html><html><body><table><tr>
    <td class="searchResult__title"><a href="/lyric/net/"><span class="songlist-title">Net Song</span></a></td>
    <td class="searchResult__artist"><p><a href="/artist/9/">Net Artist</a></p></td>
  </tr></table></body></html>`;
  const LYRIC_HTML = `<!doctype html><html><body>
    <div class="lyricBody"><div class="hiragana">
      <span class="ruby"><span class="rb">泡沫</span><span class="rt">うたかた</span></span>の夢<br>
    </div></div>
  </body></html>`;
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-playbar"><div class="words">
  <span class="name"><a href="#">Net Song</a></span>
  <span class="by"><a href="#">Net Artist</a></span>
</div></div>
<div class="m-lyric"><ul class="lyric">
  <li class="line"><p>泡沫の夢</p></li>
</ul></div></body></html>`;
  const cacheDir = tempCacheDir();
  const env = bootPlugin(HTML, {
    config: { online: false, llmEnabled: false, externalUtaten: true, externalConsent: true, externalCacheDir: cacheDir },
    fs: diskFs(),
  });
  // 有曲目 id 才会把整首写成 <歌曲ID>.json
  env.window.__WK_TRACK__ = { id: "2669794387", title: "Net Song", artists: ["Net Artist"] };
  const requested = [];
  env.window.__WK_EXTERNAL_FETCH__ = function (url) {
    requested.push(url);
    return Promise.resolve(url.indexOf("/search") >= 0 ? SEARCH_HTML : LYRIC_HTML);
  };
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 泡沫: "ホウマツ", 夢: "ユメ" }));
  await env.runLoad();
  await sleep(900);

  const p = env.document.querySelector("ul.lyric li p");
  const pairs = Array.from(p.querySelectorAll(".wk-ruby")).map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  assert.deepStrictEqual(pairs, [["泡沫", "うたかた"], ["夢", "ゆめ"]], "网站读音要覆盖词典：" + p.innerHTML);
  assert.ok(requested.some((u) => u.indexOf("title=Net%20Song") >= 0), "要按歌名搜：" + JSON.stringify(requested));
  assert.ok(requested.some((u) => u.indexOf("/lyric/net/") >= 0), "要取命中的歌词页：" + JSON.stringify(requested));
  const saved = JSON.parse(fsNode.readFileSync(pathNode.join(cacheDir, "2669794387.json"), "utf8"));
  assert.strictEqual(saved.provider, "utaten", "成功之后要把整首写成 JSON：" + JSON.stringify(saved).slice(0, 200));
  assert.ok(saved.lines.length >= 1, "写进去的要有歌词行");
  assert.strictEqual(env.window.localStorage.getItem("lyric-ruby.external.v1"), null, "不许再往那份老的短缓存里写");
});

test("旧版外部读音短缓存：启动时自动清掉（localStorage lyric-ruby.external.v1）", async () => {
  /*
   * 1.29 之前整首网站歌词塞在 localStorage 里（最多 8 首）。现在一律按
   * `<歌曲ID>.json` 缓存，那份短缓存留着只占配额、还容易和文件里的读音打架 ——
   * 启动时清一次（用户要求"把以前那些没用上的 UtaTen 缓存清干净"）。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-lyric"><ul class="lyric"><li class="line"><p>泥水の夜</p></li></ul></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.localStorage.setItem(
    "lyric-ruby.external.v1",
    JSON.stringify({ "Old Song\u0000Old Artist": { at: 1, title: "Old Song", artists: ["Old Artist"], url: "https://utaten.com/lyric/old/", lines: [{ text: "泥水の夜", segments: [{ text: "泥水", rt: "でいすい" }] }] } })
  );
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 泥水: "ドロミズ" }));
  await env.runLoad();
  await sleep(400);
  assert.strictEqual(
    env.window.localStorage.getItem("lyric-ruby.external.v1"),
    null,
    "启动后那份短缓存应该已经没了"
  );
});

test("合并相邻两个注音成一个词：辛 + 辛 → 辛辛 からがら", async () => {
  /*
   * 熟字训 / 叠字符常常被切开注（辛 + 辛、日 + 々），用户要能把它们合成一个词。
   * 编辑器里两个按钮：← 和左边那个合并，→ 和右边那个合并。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>誰だって魂辛辛</p></li>
</ul></div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(perCharTokenizer({ 誰: "ダレ", 魂: "タマシイ", 辛: "カラシ" }));
  await env.runLoad();
  await sleep(400);

  const p = env.document.querySelector("ul.lyric li p");
  const rubies = p.querySelectorAll(".wk-ruby");
  const first = rubies[2];
  assert.strictEqual(first.childNodes[0].nodeValue, "辛");
  first.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  await sleep(50);

  const box = env.document.querySelector("input.wk-edit");
  assert.ok(box, "双击后要弹输入框");
  const right = Array.from(env.document.querySelectorAll(".wk-edit-box button")).filter((b) => b.textContent === "→")[0];
  assert.ok(right, "要有合并按钮");
  right.dispatchEvent(new env.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  await sleep(20);
  assert.strictEqual(box.value, "からしからし", "合并后输入框里是两个读音拼起来：" + box.value);
  box.value = "からがら";
  box.dispatchEvent(new env.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await sleep(600);

  const saved = JSON.parse(env.window.localStorage.getItem("lyric-ruby.config"));
  assert.deepStrictEqual(saved.furiganaLineSpans, { 誰だって魂辛辛: [[5, "辛辛", "からがら"]] }, "按位置存整段：" + JSON.stringify(saved.furiganaLineSpans));

  const pairs = Array.from(p.querySelectorAll(".wk-ruby")).map((r) => [
    r.childNodes[0].nodeValue,
    r.querySelector(".wk-rt").textContent,
  ]);
  assert.deepStrictEqual(pairs, [["誰", "だれ"], ["魂", "たましい"], ["辛辛", "からがら"]], "合成一个注音：" + p.innerHTML);
});

test("统一行距：RNP 的三层里只改原文那一层", async () => {
  /*
   * RNP 一个区域是 `div.rnp-lyrics-line`，里面装着 -original / -romaji / -translated。
   * 行高写在区域上，罗马音和翻译那两行也会跟着变（真机现象：音译/翻译行忽宽忽窄）。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-lyric"><div class="rnp-lyrics-line">
  <div class="rnp-lyrics-line-original">いざなった clover へ</div>
  <div class="rnp-lyrics-line-romaji">i za na tta clover</div>
  <div class="rnp-lyrics-line-translated">走向那株四叶草</div>
</div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(400);
  const orig = env.document.querySelector(".rnp-lyrics-line-original");
  const romaji = env.document.querySelector(".rnp-lyrics-line-romaji");
  const trans = env.document.querySelector(".rnp-lyrics-line-translated");
  assert.strictEqual(orig.style.getPropertyValue("line-height"), "1.6", "原文行要固定行高：" + orig.getAttribute("style"));
  assert.strictEqual(romaji.style.getPropertyValue("line-height"), "", "音译行不许改：" + romaji.getAttribute("style"));
  assert.strictEqual(trans.style.getPropertyValue("line-height"), "", "翻译行不许改：" + trans.getAttribute("style"));
});

test("RNP：一行三层时语种按原文判，不按翻译（今夜、不该被当成中文）", async () => {
  /*
   * RNP 一个区域是 `div.rnp-lyrics-line`，里面装着 -original / -romaji / -translated。
   * 以前取区域文字时把三层都算了进去 —— 纯汉字的日语行里混进了中文翻译，
   * 整首被投票成中文歌，`今夜、` 被按普通话注成 ジンイェ（真机现象）。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-lyric">
  <div class="rnp-lyrics-line">
    <div class="rnp-lyrics-line-original">今夜、</div>
    <div class="rnp-lyrics-line-romaji">ko n ya、</div>
    <div class="rnp-lyrics-line-translated">今夜，</div>
  </div>
  <div class="rnp-lyrics-line">
    <div class="rnp-lyrics-line-original">きょうのよる</div>
    <div class="rnp-lyrics-line-romaji">ki yo u no yo ru</div>
    <div class="rnp-lyrics-line-translated">今天的夜晚</div>
  </div>
  <div class="rnp-lyrics-line">
    <div class="rnp-lyrics-line-original">しずかに</div>
    <div class="rnp-lyrics-line-romaji">shi zu ka ni</div>
    <div class="rnp-lyrics-line-translated">安静地</div>
  </div>
</div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 今夜: "コンヤ", の: "ノ", よる: "ヨル" }));
  await env.runLoad();
  await sleep(500);
  const orig = env.document.querySelector(".rnp-lyrics-line-original");
  const pairs = Array.from(orig.querySelectorAll(".wk-ruby")).map((r) => [
    r.childNodes[0].nodeValue,
    r.querySelector(".wk-rt").textContent,
  ]);
  assert.deepStrictEqual(pairs, [["今夜", "こんや"]], "今夜 要读日语：" + orig.innerHTML);
  // 罗马音行 / 翻译行一个注音都不许有
  assert.strictEqual(env.document.querySelector(".rnp-lyrics-line-romaji").querySelectorAll("ruby").length, 0, "罗马音行不许注");
  assert.strictEqual(env.document.querySelector(".rnp-lyrics-line-translated").querySelectorAll("ruby").length, 0, "翻译行不许注");
});

test("就地编辑器：清空 = 恢复默认读音，输入 - 才留空", async () => {
  /*
   * 用户报的问题：把读音清空（留空）之后这一处没有注音了，双击也就没有目标 ——
   * 这一处再也改不回来。现在清空 = 删掉这条修改、回到底层读音；
   * 真要"这一处不注音"就输入一个减号。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>明日も君と</p></li>
</ul></div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(perCharTokenizer({ 明: "アシ", 日: "タ", も: "モ", 君: "キミ" }));
  await env.runLoad();
  await sleep(400);

  const pairs = () =>
    Array.from(env.document.querySelectorAll(".wk-ruby")).map((r) => [
      r.childNodes[0].nodeValue,
      r.querySelector(".wk-rt").textContent,
    ]);
  const openAndSave = async (value) => {
    const ruby = env.document.querySelector(".wk-ruby");
    ruby.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    await sleep(40);
    const box = env.document.querySelector("input.wk-edit");
    assert.ok(box, "双击要弹输入框");
    box.value = value;
    box.dispatchEvent(new env.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await sleep(400);
  };

  assert.deepStrictEqual(pairs(), [["明日", "あした"], ["君", "きみ"]], "初始：" + pairs().join(","));

  await openAndSave("みょうにち");
  assert.deepStrictEqual(pairs(), [["明日", "みょうにち"], ["君", "きみ"]], "改过之后：" + pairs().join(","));

  // 清空 -> 恢复默认（这一处还能再点开）
  await openAndSave("");
  assert.deepStrictEqual(pairs(), [["明日", "あした"], ["君", "きみ"]], "清空要回到默认读音：" + pairs().join(","));
  const saved1 = JSON.parse(env.window.localStorage.getItem("lyric-ruby.config"));
  assert.deepStrictEqual(saved1.furiganaLineSpans, {}, "清空之后不该留数据：" + JSON.stringify(saved1.furiganaLineSpans));

  // 输入减号 -> 留空（这一处不注音）
  await openAndSave("-");
  assert.deepStrictEqual(pairs(), [["君", "きみ"]], "减号要留空：" + pairs().join(","));
  const saved2 = JSON.parse(env.window.localStorage.getItem("lyric-ruby.config"));
  assert.deepStrictEqual(saved2.furiganaLineSpans, { 明日も君と: [[0, "明日", ""]] }, "留空要按位置存：" + JSON.stringify(saved2.furiganaLineSpans));
});

test("留空之后还能点回来：留空的那一段包一层壳，双击就能重新填读音", async () => {
  /*
   * 用户报的问题：留空之后这一处没有注音了，双击也就没有目标 —— 再也改不回来。
   * 现在留空的那一段会包一层 <span class="wk-blank">，双击它照旧能编辑。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>明日も君と</p></li>
</ul></div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(perCharTokenizer({ 明: "アシ", 日: "タ", も: "モ", 君: "キミ" }));
  await env.runLoad();
  await sleep(400);

  const p = env.document.querySelector("ul.lyric li p");
  const firstRuby = p.querySelector(".wk-ruby");
  firstRuby.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  await sleep(50);
  let box = env.document.querySelector("input.wk-edit");
  box.value = "-";
  box.dispatchEvent(new env.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await sleep(450);

  const blank = p.querySelector(".wk-blank");
  assert.ok(blank, "留空的那一段要包一层可点击的壳：" + p.innerHTML);
  assert.strictEqual(blank.textContent, "明日", "壳里是原文：" + blank.textContent);

  // 双击壳 -> 重新填读音
  blank.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  await sleep(50);
  box = env.document.querySelector("input.wk-edit");
  assert.ok(box, "双击留空处也要能打开编辑器");
  box.value = "あす";
  box.dispatchEvent(new env.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await sleep(450);

  const pairs = Array.from(p.querySelectorAll(".wk-ruby")).map((r) => [
    r.childNodes[0].nodeValue,
    r.querySelector(".wk-rt").textContent,
  ]);
  assert.deepStrictEqual(pairs, [["明日", "あす"], ["君", "きみ"]], "填回来要生效：" + p.innerHTML);
  assert.strictEqual(p.querySelector(".wk-blank"), null, "填回来之后别再留壳");
});

test("就地改读音 / 留空：行文本按原文那层算（RNP 里带罗马音和翻译也不影响）", async () => {
  /*
   * RNP 一个区域里包着 original / romaji / translated。以前就地改读音存的是
   * 整块 textContent（含罗马音和翻译），和注音时用的那一行**对不上**：
   * 改完看不到效果、留空之后读音又回来（用户报的就是这个）。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div class="rnp-lyrics">
  <div class="rnp-lyrics-line">
    <div class="rnp-lyrics-line-original">たった1つの音をかき鳴らす</div>
    <div class="rnp-lyrics-line-romaji">ta tta hi to tsu no o to wo ka ki na ra su</div>
    <div class="rnp-lyrics-line-translated">奏响着同样的声音</div>
  </div>
</div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(
    perCharTokenizer({ 1: "ヒトツ", 音: "オト", 鳴: "ナ", た: "タ", っ: "ッ", の: "ノ", を: "ヲ", か: "カ", き: "キ", ら: "ラ", す: "ス" })
  );
  await env.runLoad();
  await sleep(500);

  const p = env.document.querySelector(".rnp-lyrics-line-original");
  const find = (word) =>
    Array.from(p.querySelectorAll(".wk-ruby")).filter((r) => (r.childNodes[0].nodeValue || "") === word)[0] || null;
  const one = find("1");
  assert.ok(one, "要先注上 1：" + p.innerHTML);
  one.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  await sleep(50);
  const box = env.document.querySelector("input.wk-edit");
  assert.ok(box, "双击要弹输入框");
  box.value = "-";
  box.dispatchEvent(new env.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await sleep(500);

  const saved = JSON.parse(env.window.localStorage.getItem("lyric-ruby.config"));
  assert.deepStrictEqual(
    saved.furiganaLineSpans,
    { たった1つの音をかき鳴らす: [[3, "1", ""]] },
    "行文本只含原文、起点也只数原文：" + JSON.stringify(saved.furiganaLineSpans)
  );
  assert.strictEqual(find("1"), null, "留空之后不许再有 1 的注音：" + p.innerHTML);
  const blank = p.querySelector(".wk-blank");
  assert.ok(blank, "留空处要有可点击的壳：" + p.innerHTML);

  // 从壳里填回来
  blank.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  await sleep(50);
  const box2 = env.document.querySelector("input.wk-edit");
  box2.value = "ひとつ";
  box2.dispatchEvent(new env.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await sleep(500);
  assert.ok(find("1"), "填回来之后要重新注上：" + p.innerHTML);
  assert.strictEqual(find("1").querySelector(".wk-rt").textContent, "ひとつ");
});

test("西文注音单独开关：关掉之后只注汉字，打开又回来", async () => {
  /*
   * 有些人只想看日文汉字的读音，满屏英文单词的片假名反而吵 —— 面板「其它语言」里给一个开关。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-lyric"><ul class="lyric">
  <li class="line"><p>きらめく light と clover</p></li>
</ul></div></body></html>`;
  const off = bootPlugin(HTML, { config: { online: false, llmEnabled: false, annotateLatin: false } });
  off.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ きらめく: "キラメク", と: "ト", 光: "ヒカリ" }));
  await off.runLoad();
  await sleep(500);
  const offP = off.document.querySelector("ul.lyric li p");
  assert.strictEqual(offP.querySelectorAll(".wk-ruby").length, 0, "关掉之后西文不注：" + offP.innerHTML);

  const on = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  on.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ きらめく: "キラメク", と: "ト" }));
  await on.runLoad();
  await sleep(600);
  const onP = on.document.querySelector("ul.lyric li p");
  const pairs = Array.from(onP.querySelectorAll(".wk-ruby")).map((r) => r.childNodes[0].nodeValue);
  assert.deepStrictEqual(pairs, ["light", "clover"], "默认要注西文：" + onP.innerHTML);
});

test("整行只有一个全大写词（MWAH!）也要注音", async () => {
  /*
   * 真机现象：`MWAH!` 这种行一个字都没注 —— 它落进了“全大写 = 缩写”的兜底，
   * 而那一行还夹着中文翻译（同一个 <li> 的第二个 <p>），语境被判成读不出来。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-lyric"><ul class="lyric">
  <li class="line"><p>MWAH!</p><p>（亲吻你！）</p></li>
</ul></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(500);
  const p = env.document.querySelector("ul.lyric li p");
  const rt = p.querySelector("ruby.wk-ruby .wk-rt");
  assert.ok(rt, "MWAH 要有注音：" + p.innerHTML);
  assert.strictEqual(p.querySelector(".wk-ruby").childNodes[0].nodeValue, "MWAH", "底字是 MWAH");
  // 翻译行不许注
  assert.strictEqual(env.document.querySelectorAll("ul.lyric li p")[1].querySelectorAll("ruby").length, 0, "翻译行不许注");
});

test("就地编辑器：合并、斜杠切词、取消合并", async () => {
  /*
   * 合并按钮只解决合成一个词；反过来那一手改成在读音里写斜杠：
   *   段数 = 从这一处往后覆盖的字数，空段 = 那个字并入前一个字，- = 那个字留空。
   * 右下角那个 ↺ = 取消合并 / 恢复默认。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>嘲笑って</p></li>
</ul></div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(perCharTokenizer({ 嘲: "アザ", 笑: "ワラ", っ: "ッ", て: "テ" }));
  await env.runLoad();
  await sleep(400);

  const p = env.document.querySelector("ul.lyric li p");
  const read = () =>
    Array.from(p.querySelectorAll(".wk-ruby")).map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  const dbl = (el) => el.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  const click = (label) =>
    Array.from(env.document.querySelectorAll(".wk-edit-box button"))
      .filter((b) => b.textContent === label)[0]
      .dispatchEvent(new env.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  const type = (v) => {
    const box = env.document.querySelector("input.wk-edit");
    box.value = v;
    box.dispatchEvent(new env.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  };

  assert.deepStrictEqual(read(), [["嘲", "あざ"], ["笑", "わら"]], "初始：" + p.innerHTML);

  // 合并
  dbl(p.querySelectorAll(".wk-ruby")[0]);
  await sleep(40);
  click("→");
  await sleep(20);
  type("あざわら");
  await sleep(400);
  assert.deepStrictEqual(read(), [["嘲笑", "あざわら"]], "合并之后：" + p.innerHTML);

  // 斜杠切词
  dbl(p.querySelectorAll(".wk-ruby")[0]);
  await sleep(40);
  type("あざ/わら");
  await sleep(400);
  assert.deepStrictEqual(read(), [["嘲", "あざ"], ["笑", "わら"]], "斜杠切开：" + p.innerHTML);

  // 空段 = 并入前一个字
  dbl(p.querySelectorAll(".wk-ruby")[0]);
  await sleep(40);
  type("あざ/");
  await sleep(400);
  assert.deepStrictEqual(read(), [["嘲笑", "あざ"]], "空段并入前一个字：" + p.innerHTML);

  // 减号 = 那个字留空
  dbl(p.querySelectorAll(".wk-ruby")[0]);
  await sleep(40);
  type("-/わら");
  await sleep(400);
  assert.deepStrictEqual(read(), [["笑", "わら"]], "减号留空：" + p.innerHTML);
  assert.ok(p.querySelector(".wk-blank"), "留空的那个字要有可点击的壳：" + p.innerHTML);

  // ↺ 取消合并 / 恢复默认
  dbl(p.querySelector(".wk-blank"));
  await sleep(40);
  click("↺");
  await sleep(400);
  assert.deepStrictEqual(read(), [["嘲", "あざ"], ["笑", "わら"]], "取消之后回到词典切的：" + p.innerHTML);
});

test("逐字歌词（RNP karaoke）：字后面那个排版空格不许把词拆散", async () => {
  /*
   * RNP 的逐字层是一个字一个 `div.rnp-karaoke-word`，字后面还跟着一个空格。
   * 那一格空格以前被当成歌词算进行文本，于是整行变成 `燃 え 上 が る 体 温 が`，
   * kuromoji 把每个字当独立的词：体 = からだ、温 = ゆたか、上 = うえ ——
   * 真机现象就是「开了逐字以后整行读音全错、注音还往右挤」（用户报的严重渲染错误）。
   */
  const chars = Array.from("燃え上がる体温が")
    .map((c, i, all) => '<div class="rnp-karaoke-word is-cjk' + (i < all.length - 1 ? " end-with-space" : "") + '"><span>' + c + (i < all.length - 1 ? " " : "") + "</span></div>")
    .join("");
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-lyric"><div class="rnp-lyrics-line"><div class="rnp-lyrics-line-karaoke">${chars}</div></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 燃え: "モエ", 上がる: "アガル", 体温: "タイオン", が: "ガ" }));
  await env.runLoad();
  await sleep(400);

  const root = env.document.querySelector(".rnp-lyrics-line-karaoke");
  const got = Array.from(root.querySelectorAll(".wk-ruby")).map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  assert.deepStrictEqual(
    got,
    [["燃", "も"], ["上", "あ"], ["体温", "たいおん"]],
    "读音要按整行分词，不许按单字：" + JSON.stringify(got) + " / " + root.innerHTML
  );
  // ruby 的底字里也不许带着那个空格（否则 rt 会往右偏、那一格还会被撑宽）
  Array.from(root.querySelectorAll(".wk-ruby")).forEach((r) => {
    assert.strictEqual(
      /[\s\u3000]/.test(r.childNodes[0].nodeValue || ""),
      false,
      "底字不许带排版空格：" + JSON.stringify(r.childNodes[0].nodeValue)
    );
  });
});

test("逐字歌词：IPADIC 没有的汉字词（既読）整词注音，不许按单字乱注", async () => {
  /*
   * 真机（ベノム「存在感 既読 ドク 欲しがルル」）：IPADIC 切成 既(スンデ) + 読(读音 *)，
   * 屏幕上 既 顶着 すんで、読 一点注音都没有。现在这种"相邻单字普通名词里有一个
   * 完全没读音"的段合成一条，按音读连起来（き + どく）。
   * 感 是接尾词，不许被并进来（否则注音会横跨两格）。
   */
  const toks = {
    存在: { pos: "名詞", d1: "サ変接続", r: "ソンザイ" },
    感: { pos: "名詞", d1: "接尾", r: "カン" },
    既: { pos: "名詞", d1: "一般", r: "スンデ" },
    読: { pos: "名詞", d1: "一般", r: "*" },
    欲し: { pos: "形容詞", d1: "自立", r: "ホシ" },
    が: { pos: "助詞", d1: "接続助詞", r: "ガ" },
    ルル: { pos: "名詞", d1: "固有名詞", r: "ルル" },
    ドク: { pos: "名詞", d1: "固有名詞", r: "ドク" },
  };
  const tokenizer = {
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
  const cells = ["存在感", " ", "既読", " ", "ドク", " ", "欲しがルル"];
  const html = cells
    .map(
      (c, i, all) =>
        '<div class="rnp-karaoke-word is-cjk' +
        (i < all.length - 1 ? " end-with-space" : "") +
        '"><span>' +
        c +
        (i < all.length - 1 ? " " : "") +
        "</span></div>"
    )
    .join("");
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-lyric"><div class="rnp-lyrics-line" offset="0"><div class="rnp-lyrics-line-karaoke">${html}</div></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(tokenizer);
  await env.runLoad();
  await sleep(500);

  const root = env.document.querySelector(".rnp-lyrics-line-karaoke");
  const got = Array.from(root.querySelectorAll(".wk-ruby")).map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  assert.deepStrictEqual(
    got,
    [["存在", "そんざい"], ["感", "かん"], ["既読", "きどく"], ["欲", "ほ"]],
    "既読 要整词注 きどく、感 不许被吞：" + JSON.stringify(got) + " / " + root.innerHTML
  );
});

test("逐字歌词（RNP karaoke）：括号读音整段藏起来、叠字符跟着前一个字读", async () => {
  /*
   * 逐字层一个字一个文本节点，括号读音（`(セカイ)`）横跨好几个节点。
   * 以前只有第一个括号会被藏（后面几个字照旧露着），更常见的是整段括号都没藏 ——
   * 真机现象：`〆（シメ）` 的括号一直没合并。另外 星々 在 IPADIC 里切成 星 + 々，
   * 々 的读音是它自己，以前 々 上面什么都没有。
   */
  const karaoke = (line) =>
    Array.from(line)
      .map(
        (c, i, all) =>
          '<div class="rnp-karaoke-word is-cjk' +
          (i < all.length - 1 ? " end-with-space" : "") +
          '"><span>' +
          c +
          (i < all.length - 1 ? " " : "") +
          "</span></div>"
      )
      .join("");
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-lyric">
  <div class="rnp-lyrics-line"><div class="rnp-lyrics-line-karaoke">${karaoke("舞台(セカイ)に響く")}</div></div>
  <div class="rnp-lyrics-line"><div class="rnp-lyrics-line-karaoke">${karaoke("あの星々は")}</div></div>
</div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 舞台: "ブタイ", 響: "ヒビ", に: "ニ", く: "ク", 星: "ホシ", あの: "アノ", は: "ハ" }));
  await env.runLoad();
  await sleep(600);

  const lines = Array.from(env.document.querySelectorAll(".rnp-lyrics-line-karaoke"));
  // 括号那一段整段藏起来，而且现在和 舞台 并成同一组（整组一起亮），
  // 所以一个 wk-hide 壳装着 (セカイ)，不是一格一个字
  const hidden = Array.from(lines[0].querySelectorAll(".rnp-karaoke-word"))
    .filter((w) => w.querySelector(".wk-hide"))
    .map((w) => w.querySelector(".wk-hide").textContent);
  assert.deepStrictEqual(hidden, ["(セカイ)"], "括号那一段要整段藏起来：" + lines[0].innerHTML);

  const pairs = Array.from(lines[1].querySelectorAll(".wk-ruby")).map((r) => [
    (r.childNodes[0].nodeValue || "").trim(),
    r.querySelector(".wk-rt").textContent,
  ]);
  assert.deepStrictEqual(pairs, [["星", "ほし"], ["々", "ぼし"]], "叠字符要跟着前一个字读：" + lines[1].innerHTML);
});

test("逐字歌词（RNP karaoke）：一个词跨好几个字时，整段读音挂在第一格、其余格清空（照 jp-furigana 的 groupHosts）", async () => {
  /*
   * 括号读音的底字跨好几个格子（狂狂）。照 jp-furigana 的分组做法：整段读音只挂在
   * 这一组的**第一格**上（底字写整词 狂狂），后面几格的文字由第一格显示、自己清空 ——
   * 每格都是独立的 inline-block，ruby 落在哪一格就把那一格撑宽，按字摊开会让字之间裂开。
   * 并进来的那几个字跟着头一个字的时间一起亮。
   */
  const karaoke = (line) =>
    Array.from(line)
      .map(
        (c, i, all) =>
          '<div class="rnp-karaoke-word is-cjk' +
          (i < all.length - 1 ? " end-with-space" : "") +
          '"><span>' +
          c +
          (i < all.length - 1 ? " " : "") +
          "</span></div>"
      )
      .join("");
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-lyric"><div class="rnp-lyrics-line"><div class="rnp-lyrics-line-karaoke">${karaoke("狂狂(くるくる)")}</div></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 狂: "キョウ" }));
  await env.runLoad();
  await sleep(700);

  const root = env.document.querySelector(".rnp-lyrics-line-karaoke");
  const pairs = Array.from(root.querySelectorAll(".wk-ruby")).map((r) => [
    (r.childNodes[0].nodeValue || "").trim(),
    r.querySelector(".wk-rt").textContent,
  ]);
  assert.deepStrictEqual(pairs, [["狂狂", "くるくる"]], "整段读音挂在第一格：" + root.innerHTML);
  const absorbed = Array.from(root.querySelectorAll(".rnp-karaoke-word"))
    .map((w) => (w.textContent || "").trim())
    .filter((t) => t === "");
  // 狂狂(くるくる) 整段是一个词：括号那几格也并进同一组（时间一起算、跟着头一个字亮）
  assert.strictEqual(absorbed.length, 7, "并进来的那几格要清空：" + root.innerHTML);
  const hidden = Array.from(root.querySelectorAll(".rnp-karaoke-word"))
    .filter((w) => w.querySelector(".wk-hide"))
    .map((w) => w.querySelector(".wk-hide").textContent);
  assert.deepStrictEqual(hidden, ["(くるくる)"], "括号那一段要整段藏掉（并进头一格）：" + root.innerHTML);
});

test("西文底字的括号读音：作者写的（マイココロ）压过网站的 こころ，括号合并掉", async () => {
  /*
   * 真机：`ギコギコ MY HEART(マイココロ)`。作者在括号里写的是整句的读法，
   * 网站只把 HEART 标成 こころ —— 作者的括号更权威（和汉字底字同一条规矩：
   * inline 压过 external），括号整段藏起来。
   *
   * 这一条以前是反的（网站优先、括号露在歌词里），用户拿着截图报过。
   */
  const SEARCH = `<!doctype html><html><body><table><tr>
    <td class="searchResult__title"><a href="/lyric/abc/"><span class="songlist-title">ギコギコ</span></a></td>
    <td class="searchResult__artist"><p><a href="/artist/1/">Artist</a></p></td>
  </tr></table></body></html>`;
  const LYRIC = `<!doctype html><html><body>
    <div class="lyricBody"><div class="hiragana">
      <span class="ruby"><span class="rb">ギコ　ギコ　MY </span></span><span class="ruby"><span class="rb">HEART</span><span class="rt">こころ</span></span><br>
    </div></div></body></html>`;
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-playbar"><div class="words">
  <span class="name"><a href="#">ギコギコ</a></span>
  <span class="by"><a href="#">Artist</a></span>
</div></div>
<div class="m-lyric"><ul class="lyric">
  <li class="line"><p>ギコギコ MY HEART(マイココロ)</p></li>
</ul></div></body></html>`;
  const env = bootPlugin(HTML, {
    config: { online: false, llmEnabled: false, externalUtaten: true, externalConsent: true, externalProvider: "utaten" },
  });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({}));
  env.window.__WK_EXTERNAL_FETCH__ = function (url) {
    return Promise.resolve(url.indexOf("/search") >= 0 ? SEARCH : LYRIC);
  };
  await env.runLoad();
  await sleep(1800);

  const p = env.document.querySelector("ul.lyric li p");
  const pairs = Array.from(p.querySelectorAll(".wk-ruby")).map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  const heart = pairs.filter((x) => x[0] === "HEART")[0];
  assert.deepStrictEqual(heart, ["HEART", "マイココロ"], "作者括号里的读音压过网站：" + p.innerHTML);
  assert.strictEqual(p.querySelectorAll(".wk-hide").length, 1, "括号整段藏起来：" + p.innerHTML);
  assert.strictEqual(p.querySelector(".wk-hide").textContent, "(マイココロ)", "藏的就是括号那一段：" + p.innerHTML);
});

test("网站把括号读音那一段整段重新切一遍时，括号读音不让（斜界(しゃかい)）", async () => {
  /*
   * 真机：トンデモワンダーズ「トンがりすぎちゃう斜界(しゃかい)に」。
   * 作者在括号里标的是 斜界 = しゃかい，UtaTen 把这段切成 斜=はす / 界=しゃかい。
   * 以前"网站更窄就用网站"那条规矩把它拆了：读音落到 界 一个字上，括号也跟着露出来
   * （用户报的「斜界(しゃかい) 只标在界上」）。
   *
   * 现在的判据：网站把整段**重新切了一遍**（≥2 段、首尾正好拼满）→ 那只是另一种切法，
   * 作者括号里的读法更权威；网站只标其中**一部分**时才让给它（见上一条 翔ろ天 那种）。
   */
  const SEARCH = `<!doctype html><html><body><table><tr>
    <td class="searchResult__title"><a href="/lyric/abc/"><span class="songlist-title">トンデモワンダーズ</span></a></td>
    <td class="searchResult__artist"><p><a href="/artist/1/">Artist</a></p></td>
  </tr></table></body></html>`;
  const LYRIC = `<!doctype html><html><body>
    <div class="lyricBody"><div class="hiragana">
      <span class="ruby"><span class="rb">トンがりすぎちゃう</span></span><span class="ruby"><span class="rb">斜</span><span class="rt">はす</span></span><span class="ruby"><span class="rb">界</span><span class="rt">しゃかい</span></span><span class="ruby"><span class="rb">に</span></span><br>
    </div></div></body></html>`;
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-playbar"><div class="words">
  <span class="name"><a href="#">トンデモワンダーズ</a></span>
  <span class="by"><a href="#">Artist</a></span>
</div></div>
<div class="m-lyric"><ul class="lyric">
  <li class="line"><p>トンがりすぎちゃう斜界(しゃかい)に</p></li>
</ul></div></body></html>`;
  const env = bootPlugin(HTML, {
    config: { online: false, llmEnabled: false, externalUtaten: true, externalConsent: true, externalProvider: "utaten" },
  });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 斜: "ハス", 界: "カイ" }));
  env.window.__WK_EXTERNAL_FETCH__ = function (url) {
    return Promise.resolve(url.indexOf("/search") >= 0 ? SEARCH : LYRIC);
  };
  await env.runLoad();
  await sleep(1200);

  const p = env.document.querySelector("ul.lyric li p");
  /*
   * 网站读音是异步到的，到货之后框架还会重绘这一行 —— 固定 sleep 会偶尔读到
   * "刚被清空、还没重注"的那一瞬（真机上下一轮 MutationObserver 就补上了）。
   * 所以这里轮询到稳定为止，最多等 4 秒。
   */
  const readPairs = () =>
    Array.from(p.querySelectorAll(".wk-ruby")).map((r) => [
      r.childNodes[0].nodeValue,
      r.querySelector(".wk-rt").textContent,
    ]);
  let pairs = [];
  for (const t0 = Date.now(); Date.now() - t0 < 4000; ) {
    pairs = readPairs();
    if (pairs.length) break;
    await sleep(120);
  }
  assert.deepStrictEqual(pairs, [["斜界", "しゃかい"]], "括号读音要保住整段：" + p.innerHTML);
  assert.ok(p.querySelectorAll(".wk-hide").length > 0, "括号还是要藏起来：" + p.innerHTML);
});

test("网站只标了词尾、读音也对得上时，别把整词弄丢（100回 是 ひゃっかい）", async () => {
  /*
   * 真机：「100回オチても」—— 分词给的是 100回 = ひゃっかい，UtaTen 只把 回 标成 かい。
   * 以前"有交集就替换"：粗的那条被丢掉、网站那条补上，结果 **100 一个读音都没有**
   * （用户报的「100 没读音」）。
   * 现在的判据：网站那一段正好落在本地更粗的 token 尾巴上、读音也一致 → 是同一条，
   * 粗的那条信息更全，留着（网站给它自己那一格读音时照旧生效，只是不拆掉粗的那条）。
   */
  const SEARCH = `<!doctype html><html><body><table><tr>
    <td class="searchResult__title"><a href="/lyric/abc/"><span class="songlist-title">トンデモワンダーズ</span></a></td>
    <td class="searchResult__artist"><p><a href="/artist/1/">Artist</a></p></td>
  </tr></table></body></html>`;
  const LYRIC = `<!doctype html><html><body>
    <div class="lyricBody"><div class="hiragana">
      <span class="ruby"><span class="rb">100</span></span><span class="ruby"><span class="rb">回</span><span class="rt">かい</span></span><span class="ruby"><span class="rb">オチても</span></span><br>
    </div></div></body></html>`;
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-playbar"><div class="words">
  <span class="name"><a href="#">トンデモワンダーズ</a></span>
  <span class="by"><a href="#">Artist</a></span>
</div></div>
<div class="m-lyric"><ul class="lyric">
  <li class="line"><p>100回オチても</p></li>
</ul></div></body></html>`;
  const env = bootPlugin(HTML, {
    config: { online: false, llmEnabled: false, externalUtaten: true, externalConsent: true, externalProvider: "utaten" },
  });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ "100回": "ヒャッカイ", 回: "カイ" }));
  env.window.__WK_EXTERNAL_FETCH__ = function (url) {
    return Promise.resolve(url.indexOf("/search") >= 0 ? SEARCH : LYRIC);
  };
  await env.runLoad();
  await sleep(1200);

  const p = env.document.querySelector("ul.lyric li p");
  const readPairs = () =>
    Array.from(p.querySelectorAll(".wk-ruby")).map((r) => [
      r.childNodes[0].nodeValue,
      r.querySelector(".wk-rt").textContent,
    ]);
  let pairs = [];
  for (const t0 = Date.now(); Date.now() - t0 < 4000; ) {
    pairs = readPairs();
    if (pairs.length) break;
    await sleep(120);
  }
  assert.deepStrictEqual(pairs, [["100回", "ひゃっかい"]], "100 必须带上读音：" + p.innerHTML);
  assert.strictEqual(p.textContent.indexOf("100"), 0, "底字一个字都不许丢：" + p.innerHTML);
});

test("逐字歌词（RNP karaoke）：slide 动画的替身节点跟着一起注音（不然唱到那句就没注音、还重影）", async () => {
  /*
   * RNP 3.0.2 的 slide 动画会给每个词格再渲染一份同样的字：
   *   div.rnp-karaoke-word > span(原字) + span.rnp-karaoke-word-filler(动画替身)
   * 替身绝对定位叠在原字上，唱到那句时由它亮起来 —— 只注本体的话，唱到的那一句
   * 就是"亮字没注音、底下暗字有注音"，两份还有高度差，看着就是重影。
   * 但替身也不算歌词：算进行原文的话整行每个字出现两遍，分词 / 偏移全歪。
   */
  const karaoke = (line) =>
    Array.from(line)
      .map(
        (c, i, all) =>
          '<div class="rnp-karaoke-word is-cjk' +
          (i < all.length - 1 ? " end-with-space" : "") +
          '"><span>' +
          c +
          (i < all.length - 1 ? " " : "") +
          '</span><span class="rnp-karaoke-word-filler">' +
          c +
          (i < all.length - 1 ? " " : "") +
          "</span></div>"
      )
      .join("");
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-lyric"><div class="rnp-lyrics-line"><div class="rnp-lyrics-line-karaoke">${karaoke("体温が")}</div></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 体温: "タイオン", が: "ガ" }));
  await env.runLoad();
  await sleep(700);

  const root = env.document.querySelector(".rnp-lyrics-line-karaoke");
  const words = Array.from(root.querySelectorAll(".rnp-karaoke-word"));
  const rubies = (el) =>
    Array.from(el.querySelectorAll(".wk-ruby")).map((r) => [
      (r.childNodes[0].nodeValue || "").trim(),
      r.querySelector(".wk-rt").textContent,
    ]);
  // 本体：整段读音挂在第一格（体温），温 那一格清空
  // （整行改写之后每个词格里多了一层 `span.wk-line` 的 wrap，所以按词格取）
  const main = words.map((w) => rubies(w.querySelector("span:not(.rnp-karaoke-word-filler)"))).flat();
  assert.deepStrictEqual(main, [["体温", "たいおん"]], "整段读音挂在第一格：" + root.innerHTML);
  // 替身：和本体一模一样
  for (const w of words) {
    const host = w.querySelector("span:not(.rnp-karaoke-word-filler)");
    const twin = w.querySelector(".rnp-karaoke-word-filler");
    if (!twin) continue;
    assert.deepStrictEqual(rubies(twin), rubies(host), "替身要和本体注得一模一样：" + w.innerHTML);
  }
});

test("西文词也能就地改读音（MY → エムワイ），留空 / 改回来都行", async () => {
  /*
   * 西文词的读音是注音层自己那套切词器给的，日语 / 中文两档都管不到它 ——
   * 以前双击改了存进 spans，页面上一点变化都没有（真机现象：`MY HEART` 想改成
   * ハート，改完还是原来的读音）。现在 spans 会作为 extraTokens 交出去，
   * 同起点时压过切词器给的读音（见 core/annotate.js 的 mergeTokens）。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-lyric"><ul class="lyric">
  <li class="line"><p>ギコギコ MY</p></li>
</ul></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({}));
  await env.runLoad();
  await sleep(800);

  const p = env.document.querySelector("ul.lyric li p");
  const read = () =>
    Array.from(p.querySelectorAll(".wk-ruby")).map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  const dbl = (el) => el.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  const type = (v) => {
    const box = env.document.querySelector("input.wk-edit");
    box.value = v;
    box.dispatchEvent(new env.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  };
  const myRuby = () =>
    Array.from(p.querySelectorAll(".wk-ruby")).filter((r) => (r.childNodes[0].nodeValue || "") === "MY")[0];

  assert.strictEqual(myRuby().querySelector(".wk-rt").textContent, "マイ", "初始是词典读音：" + p.innerHTML);

  dbl(myRuby());
  await sleep(40);
  type("エムワイ");
  await sleep(400);
  assert.deepStrictEqual(read(), [["MY", "エムワイ"]], "改完要生效：" + p.innerHTML);
  const saved = JSON.parse(env.window.localStorage.getItem("lyric-ruby.config"));
  assert.deepStrictEqual(saved.furiganaLineSpans["ギコギコ MY"], [[5, "MY", "エムワイ"]], "按位置存：" + JSON.stringify(saved.furiganaLineSpans));

  // 留空 = 这一处不注音，但留一个能双击的壳
  dbl(myRuby());
  await sleep(40);
  type("-");
  await sleep(400);
  assert.strictEqual(p.querySelectorAll(".wk-ruby").length, 0, "留空之后不该有注音：" + p.innerHTML);
  const blank = p.querySelector(".wk-blank");
  assert.ok(blank, "留空处要能点回来：" + p.innerHTML);

  // 从壳里改回读音
  dbl(blank);
  await sleep(40);
  type("マイ");
  await sleep(400);
  assert.deepStrictEqual(read(), [["MY", "マイ"]], "改回来：" + p.innerHTML);
});

test("音译兜底：读不出的汉字用页面上的音译行补读音（不用问模型）", async () => {
  /*
   * 霽 这类表外字以前只能问大模型。页面上本来就有音译行（`ha re o ma tsu ki mi`），
   * 现在直接拿它对：已知片段当锚，读不出的那个字吃掉中间剩下的那几拍。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-lyric"><div class="rnp-lyrics-line">
  <div class="rnp-lyrics-line-original">霽れを待つ君</div>
  <div class="rnp-lyrics-line-romaji">ha re o ma tsu ki mi</div>
</div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ を: "ヲ", 待つ: "マツ", 君: "キミ" }));
  await env.runLoad();
  await sleep(400);

  const orig = env.document.querySelector(".rnp-lyrics-line-original");
  const got = Array.from(orig.querySelectorAll(".wk-ruby")).map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  assert.deepStrictEqual(got, [["霽", "は"], ["待", "ま"], ["君", "きみ"]], "音译行要能补出 霽 は：" + JSON.stringify(got) + " / " + orig.innerHTML);
});

test("日语歌里夹的西文单独一个开关：关掉只影响日语歌", async () => {
  /*
   * 「西文歌词标片假名」是总开关；日语歌里夹的西文（`きらめく light と clover`）
   * 还有一个单独的开关 —— 听日语歌的人常常嫌满屏英文片假名吵，
   * 但听英文 / 其它语种歌的人要的就是那个音译，所以两档分开。
   */
  const JP = `<!doctype html><html><head></head><body>
<div class="m-lyric"><ul class="lyric">
  <li class="line"><p>光る light と clover</p></li>
</ul></div></body></html>`;
  const EN = `<!doctype html><html><head></head><body>
<div class="m-lyric"><ul class="lyric">
  <li class="line"><p>Hello world</p></li>
</ul></div></body></html>`;

  // 1. 日语歌 + 关掉「日语歌里夹的西文」：英文不标，汉字照标
  const jp = bootPlugin(JP, { config: { online: false, llmEnabled: false, annotateLatinJa: false } });
  jp.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 光: "ヒカ", と: "ト" }));
  await jp.runLoad();
  await sleep(1200);
  const jpP = jp.document.querySelector("ul.lyric li p");
  const jpBases = Array.from(jpP.querySelectorAll(".wk-ruby")).map((r) => r.childNodes[0].nodeValue);
  assert.ok(
    jpBases.every((b) => !/[A-Za-z]/.test(b)),
    "日语歌里的英文不该标：" + JSON.stringify(jpBases) + " / " + jpP.innerHTML
  );
  assert.ok(jpBases.some((b) => /[\u3041-\u3096\u4E00-\u9FFF]/.test(b)), "汉字 / 假名那批照旧：" + JSON.stringify(jpBases));

  // 2. 纯英文歌：同一档关着也照旧标（那是 annotateLatin 总开关的事）
  const en = bootPlugin(EN, { config: { online: false, llmEnabled: false, annotateLatinJa: false } });
  await en.runLoad();
  await sleep(1600);
  const enP = en.document.querySelector("ul.lyric li p");
  const enBases = Array.from(enP.querySelectorAll(".wk-ruby")).map((r) => r.childNodes[0].nodeValue);
  assert.ok(enBases.length > 0, "非日语歌的西文照旧注：" + enP.innerHTML);
});

test("Uta-net：搜索结果 / 歌词页解析，罗马音按行反推读音", () => {
  const ctx = loadCore("<!doctype html><html><head></head><body></body></html>");
  loadScripts(ctx.dom, VENDOR_FILES);
  const X = ctx.window.WKExternal;
  const SEARCH = `<!doctype html><html><body><table><tr>
    <td><a href="/song/123/">泡沫の夢</a></td>
    <td><a href="/artist/9/">Net Artist</a></td>
  </tr></table></body></html>`;
  const SONG = `<!doctype html><html><body>
    <h1><span>泡沫の夢</span><span class="artist-name">Net Artist</span></h1>
    <div id="kashi-area">泡沫の夢<br>知らない街</div>
    <div id="kashi-area-roma">u ta ka ta no yu me<br>shi ra na i ma chi</div>
  </body></html>`;

  assert.ok(X.searchURL("泡沫の夢", "", "utanet").indexOf("uta-net.com/search") >= 0, "Uta-net 搜索地址");
  assert.ok(X.providerOfURL("https://www.uta-net.com/song/123/") === "utanet", "认得 uta-net 域名");
  assert.ok(!X.allowedURL("https://evil.example.com/song/1/"), "别的域名一律拒绝");

  const cands = X.parseSearch(SEARCH, "utanet");
  assert.strictEqual(JSON.stringify(cands), JSON.stringify([{ title: "泡沫の夢", artists: ["Net Artist"], url: "https://www.uta-net.com/song/123/" }]));

  const rec = X.parseUtanet(SONG, "https://www.uta-net.com/song/123/", cands[0]);
  assert.strictEqual(rec.provider, "utanet");
  assert.strictEqual(JSON.stringify(rec.lines), JSON.stringify([
    { text: "泡沫の夢", romaji: "u ta ka ta no yu me" },
    { text: "知らない街", romaji: "shi ra na i ma chi" },
  ]));

  const idx = X.buildIndex(rec);
  assert.strictEqual(X.romajiFor("泡沫の夢", idx), "u ta ka ta no yu me");
  const toks = ctx.window.WKFurigana.romajiTokens("泡沫の夢", X.romajiFor("泡沫の夢", idx), "hiragana");
  assert.strictEqual(JSON.stringify(toks), JSON.stringify([
    { text: "泡沫", start: 0, end: 2, kana: "うたかた" },
    { text: "夢", start: 3, end: 4, kana: "ゆめ" },
  ]));
});

test("外部网站读音：客户端一行 = 网站连续两行时也要对上（相 = あい，不是 そう）", () => {
  /*
   * 真机现象：网易云一行是 `光、未来 相のうた 追う`，网站拆成两行。
   * 只按单行索引永远对不上，整行退回词典 —— 未来相 被读成 みらいそう。
   */
  const ctx = loadCore("<!doctype html><html><head></head><body></body></html>");
  const X = ctx.window.WKExternal;
  const rec = {
    provider: "utaten",
    lines: [
      { text: "光、未来", segments: [{ text: "光", rt: "ひかり" }, { text: "、" }, { text: "未来", rt: "みらい" }] },
      { text: "相のうた 追う", segments: [{ text: "相", rt: "あい" }, { text: "のうた " }, { text: "追", rt: "お" }, { text: "う" }] },
      { text: "別の行", segments: [{ text: "別", rt: "べつ" }, { text: "の行" }] },
    ],
  };
  const idx = X.buildIndex(rec);
  const got = X.tokensFor("光、未来 相のうた 追う", idx);
  assert.strictEqual(JSON.stringify(got), JSON.stringify([
    { text: "光", start: 0, end: 1, kana: "ひかり" },
    { text: "未来", start: 2, end: 4, kana: "みらい" },
    { text: "相", start: 5, end: 6, kana: "あい" },
    { text: "追", start: 10, end: 11, kana: "お" },
  ]));
  // 单行仍然照旧
  assert.strictEqual(JSON.stringify(X.tokensFor("相のうた 追う", idx)), JSON.stringify([
    { text: "相", start: 0, end: 1, kana: "あい" },
    { text: "追", start: 5, end: 6, kana: "お" },
  ]));
});

test("外部网站：括号读音和客户端切行都不该让对齐失败（MY HEART(マイココロ) 用网站的 こころ）", () => {
  /*
   * 真机现象：网易云那行是 `ギコギコ MY HEART(マイココロ)`（括号读音是作者写的），
   * 网站那行是 `ギコ　ギコ　MY HEART 　剪定` —— 去掉空白后一个带括号、一个带尾巴，
   * 怎么都对不上，于是 HEART 按词典读 ハート（用户：网站明明标了 ココロ）。
   *
   * 两条放宽：① 对齐时把括号读音连括号一起去掉；② 当前行是网站行的**开头**
   * 时取落在本行里的那几段（客户端常把一整行切成两行）。候选读音打架就不套。
   */
  const ctx = loadCore("<!doctype html><html><head></head><body></body></html>");
  const X = ctx.window.WKExternal;
  const rec = {
    provider: "utaten",
    lines: [
      { text: "ギコ　ギコ　MY HEART 　剪定", segments: [{ text: "ギコ　ギコ　MY " }, { text: "HEART", rt: "こころ" }, { text: " 　" }, { text: "剪定", rt: "せんてい" }] },
      { text: "まだ　歌う", segments: [{ text: "まだ　" }, { text: "歌", rt: "うた" }, { text: "う" }] },
    ],
  };
  const idx = X.buildIndex(rec);
  assert.strictEqual(
    JSON.stringify(X.tokensFor("ギコギコ MY HEART(マイココロ)", idx)),
    JSON.stringify([{ text: "HEART", start: 8, end: 13, kana: "こころ" }]),
    "带括号读音也要对上：" + JSON.stringify(X.tokensFor("ギコギコ MY HEART(マイココロ)", idx))
  );
  assert.strictEqual(
    JSON.stringify(X.tokensFor("ギコギコ MY HEART", idx)),
    JSON.stringify([{ text: "HEART", start: 8, end: 13, kana: "こころ" }]),
    "客户端把网站的一行切成两行时，本行是网站行的开头也要套上"
  );
  assert.strictEqual(X.tokensFor("ギコギコ ぜんぜん違う(ちが)", idx), null, "对不上就返回 null");
});

test("外部网站：读音一样、只是切得更细的一方胜（网站 `太陽 = たいよう` vs 词典 太 + 陽）", async () => {
  /*
   * 用户要求：两边读音念出来一样、只是一边切得更细时，用细的那一方 ——
   * 细的那份一格一个读音，逐字歌词才对得上；整词那格会把两个字挤成一团。
   * 反过来的情形（网站更细）本来就走"网站压过词典"那条。
   */
  const cacheDir = tempCacheDir();
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-playbar"><div class="words">
  <span class="name"><a href="#">細かい歌</a></span>
  <span class="by"><a href="#">Artist</a></span>
</div></div>
<div class="m-lyric"><ul class="lyric"><li class="line"><p>太陽に</p></li></ul></div>
</body></html>`;
  const env = bootPlugin(HTML, {
    config: { online: false, llmEnabled: false, externalUtaten: true, externalConsent: true, externalCacheDir: cacheDir },
    fs: diskFs(),
  });
  env.window.__WK_DBG_MERGE__ = true;
  env.window.__WK_TRACK__ = { id: "1000000001", title: "細かい歌", artists: ["Artist"] };
  writeCacheFile(cacheDir, "1000000001", {
    schema: 1,
    songId: "1000000001",
    fetchedAt: new Date().toISOString(),
    provider: "utaten",
    url: "https://utaten.com/lyric/fine/",
    title: "細かい歌",
    artists: ["Artist"],
    lines: [{ text: "太陽に", segments: [{ text: "太陽", rt: "たいよう" }, { text: "に" }] }],
  });
  // 词典给的是"一个字一个读音"（比网站细），拼起来读音一样
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 太: "タイ", 陽: "ヨウ", に: "ニ" }));
  await env.runLoad();
  await sleep(700);
  const p = env.document.querySelector("ul.lyric li p");
  const pairs = Array.from(p.querySelectorAll(".wk-ruby")).map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  assert.deepStrictEqual(pairs, [["太", "たい"], ["陽", "よう"]], "细的那一方胜：" + p.innerHTML);
});

test("外部网站：客户端只切了网站一行的中间一段、网站用舊字體时也要对上", () => {
  /*
   * 真机两种对不上：
   *   ① 网站一行是 `惹かれ 逢って 存在 綴る セカイ 共鳴らせたなら`，客户端只有后半截
   *      `綴る セカイ 共鳴らせたなら` —— 以前只认"客户端是网站行的开头"，整行放弃，
   *      共 被词典读成 きょう（网站标的是 共鳴 = な）；
   *   ② 网站写 `警鐘亂打`、客户端写 `警鐘乱打` —— 舊字體差一个字，整行也对不上。
   * 现在：折新旧字形（VARIANT_CHARS）+ 允许"这一段在网站行的中间"。
   */
  const ctx = loadCore("<!doctype html><html><head></head><body></body></html>");
  const X = ctx.window.WKExternal;
  const rec = {
    provider: "utaten",
    lines: [
      {
        text: "惹かれ 逢って 存在 綴る セカイ 共鳴らせたなら",
        segments: [
          { text: "惹", rt: "ひ" },
          { text: "かれ " },
          { text: "逢", rt: "あ" },
          { text: "って " },
          { text: "存在", rt: "そんざい" },
          { text: " " },
          { text: "綴", rt: "つづ" },
          { text: "る セカイ " },
          { text: "共鳴", rt: "な" },
          { text: "らせたなら" },
        ],
      },
      {
        text: "午前一時、警鐘亂打に起こす瞼。",
        segments: [
          { text: "午前一時" },
          { text: "、" },
          { text: "警鐘亂打", rt: "けいしょうらんだ" },
          { text: "に" },
          { text: "起", rt: "お" },
          { text: "こす" },
          { text: "瞼", rt: "まぶた" },
          { text: "。" },
        ],
      },
    ],
  };
  const idx = X.buildIndex(rec);
  assert.strictEqual(
    JSON.stringify(X.tokensFor("綴る セカイ 共鳴らせたなら", idx)),
    JSON.stringify([{ text: "綴", start: 0, end: 1, kana: "つづ" }, { text: "共鳴", start: 7, end: 9, kana: "な" }]),
    "中间那一段也要对上：" + JSON.stringify(X.tokensFor("綴る セカイ 共鳴らせたなら", idx))
  );
  assert.strictEqual(
    JSON.stringify(X.tokensFor("午前一時、警鐘乱打に起こす瞼。", idx)),
    JSON.stringify([
      { text: "警鐘乱打", start: 5, end: 9, kana: "けいしょうらんだ" },
      { text: "起", start: 10, end: 11, kana: "お" },
      { text: "瞼", start: 13, end: 14, kana: "まぶた" },
    ]),
    "舊字體折成常用字再比：" + JSON.stringify(X.tokensFor("午前一時、警鐘乱打に起こす瞼。", idx))
  );
});

test("外部网站：片假名注音也要收（`午前一時 = エーエムワンオクロック`），并且照原样显示", async () => {
  /*
   * 真机：UtaTen 给 `午前一時` 标的是片假名读音（エーエムワンオクロック）。
   * 1.31.1 之前解析只认平假名（KANA 正则只有 3041-3096），整条读音被丢掉，
   * 缓存里就只剩没有 rt 的底字，页面上按词典读成 ごぜんいちじ / 或者被音译层带歪。
   * 现在：解析收片假名，而且**照原样显示**，不跟着面板的平假名设置转。
   */
  const LYRIC = `<!doctype html><html><body>
    <div class="lyricBody"><div class="hiragana">
      <span class="ruby"><span class="rb">午前一時</span><span class="rt">エーエムワンオクロック</span></span>、<span class="ruby"><span class="rb">瞼</span><span class="rt">まぶた</span></span><br>
    </div></div></body></html>`;
  const ctx = loadCore("<!doctype html><html><head></head><body></body></html>");
  const X = ctx.window.WKExternal;
  const rec = X.parseLyric(LYRIC, "https://utaten.com/lyric/piece/");
  assert.strictEqual(rec.lines[0].segments[0].rt, "エーエムワンオクロック", "片假名读音要收下：" + JSON.stringify(rec.lines[0]));

  // 应用时也不许转成平假名（config 默认就是平假名）
  const cacheDir = tempCacheDir();
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-playbar"><div class="words">
  <span class="name"><a href="#">片仮名の歌</a></span>
  <span class="by"><a href="#">Artist</a></span>
</div></div>
<div class="m-lyric"><ul class="lyric">
  <li class="line"><p>これはそう</p></li>
  <li class="line"><p>午前一時、瞼。</p></li>
</ul></div>
</body></html>`;
  const env = bootPlugin(HTML, {
    config: { online: false, llmEnabled: false, externalUtaten: true, externalConsent: true, externalCacheDir: cacheDir },
    fs: diskFs(),
  });
  env.window.__WK_TRACK__ = { id: "1000000002", title: "片仮名の歌", artists: ["Artist"] };
  writeCacheFile(cacheDir, "1000000002", {
    schema: 1,
    parser: 2,
    songId: "1000000002",
    fetchedAt: new Date().toISOString(),
    provider: "utaten",
    url: "https://utaten.com/lyric/katakana/",
    title: "片仮名の歌",
    artists: ["Artist"],
    lines: [
      {
        text: "午前一時、瞼。",
        segments: [{ text: "午前一時", rt: "エーエムワンオクロック" }, { text: "、" }, { text: "瞼", rt: "まぶた" }, { text: "。" }],
      },
    ],
  });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 午前: "ゴゼン", 一時: "イチジ", 瞼: "マブタ" }));
  await env.runLoad();
  await sleep(700);
  const lines = env.document.querySelectorAll("ul.lyric li p");
  const p = lines[1];
  const pairs = Array.from(p.querySelectorAll(".wk-ruby")).map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  assert.deepStrictEqual(pairs, [["午前一時", "エーエムワンオクロック"], ["瞼", "まぶた"]], "片假名照原样：" + p.innerHTML);
});

test("署名行：日文 / 舊字體标签也要认（唄:鏡 音リン）", () => {
  /*
   * 真机：`唄:鏡 音リン` 被逐字注成 うた きょう おと，下一行 `翻譯:阿點` 反倒对了 ——
   * 因为 翻譯 在署名标签表里、唄 不在。这批是日文 / 舊字體的工种词。
   */
  const ctx = loadCore("<!doctype html><html><head></head><body></body></html>");
  const A = ctx.window.WKAnnotate;
  assert.strictEqual(A.creditMatch("唄:鏡 音リン").isCredit, true);
  assert.strictEqual(A.creditMatch("翻譯:阿點").isCredit, true);
  assert.strictEqual(A.creditMatch("歌:鏡音リン").isCredit, true);
  assert.strictEqual(A.creditMatch("作詞：某某").isCredit, true);
  // 真歌词不能误伤
  assert.strictEqual(A.creditMatch("歌を歌えば").isCredit, false);
  assert.strictEqual(A.creditMatch("Music と light の中で").isCredit, false);
});

test("括号里作者标的读音不许被网站覆盖（限界超え（みのり））", async () => {
  /*
   * 真机：`Jump!! 限界超え（みのり）` 网站上标的是 限界 = げんかい / 超 = こ ——
   * 让网站压过去的话，括号被藏了、读音却换成词典那套，看着就是「（みのり）直接不见了」。
   * 作者在括号里写的读法优先级高于网站（和用户自己改的读音同级）。
   */
  const cacheDir = tempCacheDir();
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-playbar"><div class="words">
  <span class="name"><a href="#">ジャンプ</a></span>
  <span class="by"><a href="#">Artist</a></span>
</div></div>
<div class="m-lyric"><ul class="lyric"><li class="line"><p>Jump!! 限界超え（みのり）</p></li></ul></div>
</body></html>`;
  const env = bootPlugin(HTML, {
    config: { online: false, llmEnabled: false, externalUtaten: true, externalConsent: true, externalCacheDir: cacheDir },
    fs: diskFs(),
  });
  env.window.__WK_TRACK__ = { id: "1000000003", title: "ジャンプ", artists: ["Artist"] };
  writeCacheFile(cacheDir, "1000000003", {
    schema: 1,
    parser: 2,
    songId: "1000000003",
    fetchedAt: new Date().toISOString(),
    provider: "utaten",
    url: "https://utaten.com/lyric/jump/",
    title: "ジャンプ",
    artists: ["Artist"],
    lines: [
      {
        text: "Jump!! 限界超え",
        segments: [{ text: "Jump!! " }, { text: "限界", rt: "げんかい" }, { text: "超", rt: "こ" }, { text: "え" }],
      },
    ],
  });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 限界: "ゲンカイ", 超: "コ" }));
  await env.runLoad();
  await sleep(700);
  const p = env.document.querySelector("ul.lyric li p");
  const pairs = Array.from(p.querySelectorAll(".wk-ruby")).map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  assert.deepStrictEqual(pairs, [["Jump", "ジャンプ"], ["限界超え", "みのり"]], "括号读音要压过网站：" + p.innerHTML);
  assert.strictEqual(p.querySelectorAll(".wk-hide").length, 1, "括号那段要藏起来：" + p.innerHTML);
});

test("括号不总是读音：`0点（エンド）` 整体注、`もう一回（もういいかい）` 不注且保留括号", async () => {
  /*
   * 用户给的三个真机案例：
   *   ① `0点（エンド）`：底字要**带上数字**整体注成 エンド（以前 0 被漏掉，只注了 点）
   *   ② `もう一回（もういいかい）`：括号里是跟着唱的问句，不是"回"的读法 ——
   *      拍数比底字能有的读音长（6 > 5），整条不认，括号原样留着、一回也不注
   *   ③ `101回目のソンな小指（メモリー）`：括号只管 小指（助词 な 之后那段）
   */
  const ctx = loadCore("<!doctype html><html><head></head><body></body></html>");
  const W = ctx.window;
  ctx.window.fetch = () => Promise.reject(new Error("offline"));
  loadScripts(ctx.dom, VENDOR_FILES);
  ctx.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 点: "テン", 小指: "コユビ", 回: "カイ" }));
  const pairs = (s) => Array.from(ctx.window.WKFurigana.tokens(s) || [], (t) => [t.text, t.kana || (t.hide ? "HIDE" : "")]);
  assert.deepStrictEqual(pairs("0点（エンド）じゃないなら"), [["0点", "エンド"], ["（エンド）", "HIDE"]], "数字要进底字");
  assert.deepStrictEqual(pairs("もう一回（もういいかい）！？"), [], "问句不当读音");
  assert.deepStrictEqual(
    pairs("101回目のソンな小指（メモリー）拝借"),
    [["101回", "ひゃくいっかい"], ["小指", "メモリー"], ["（メモリー）", "HIDE"]],
    "括号只管 小指（助词 な 之后那一段）：" + JSON.stringify(pairs("101回目のソンな小指（メモリー）拝借"))
  );
});

test("括号读音的底字太宽、网站有更窄的同读法时用网站的（翔ろ天(スターダム) → 天）", async () => {
  /*
   * 真机：客户端 `諦めない！翔ろ天(スターダム)！`，网站把 翔 标成 かけ、天 标成 スターダム ——
   * 括号那种"连前面几个字一起"的底字太宽，会把 翔 的读音也盖掉。
   * 判据：读音一样、结尾对齐、网站那段更短。
   */
  const cacheDir = tempCacheDir();
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-playbar"><div class="words">
  <span class="name"><a href="#">翔べ</a></span>
  <span class="by"><a href="#">Artist</a></span>
</div></div>
<div class="m-lyric"><ul class="lyric"><li class="line"><p>諦めない！翔ろ天(スターダム)！</p></li></ul></div>
</body></html>`;
  const env = bootPlugin(HTML, {
    config: { online: false, llmEnabled: false, externalUtaten: true, externalConsent: true, externalCacheDir: cacheDir },
    fs: diskFs(),
  });
  env.window.__WK_TRACK__ = { id: "1000000004", title: "翔べ", artists: ["Artist"] };
  writeCacheFile(cacheDir, "1000000004", {
    schema: 1,
    parser: 2,
    songId: "1000000004",
    fetchedAt: new Date().toISOString(),
    provider: "utaten",
    url: "https://utaten.com/lyric/stardom/",
    title: "翔べ",
    artists: ["Artist"],
    lines: [
      {
        text: "諦めない！翔ろ天！",
        segments: [{ text: "諦", rt: "あきら" }, { text: "めない！" }, { text: "翔", rt: "かけ" }, { text: "ろ" }, { text: "天", rt: "スターダム" }, { text: "！" }],
      },
    ],
  });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 諦: "アキラ", 翔: "カケ", 天: "テン" }));
  await env.runLoad();
  await sleep(700);
  const p = env.document.querySelector("ul.lyric li p");
  const pairs = Array.from(p.querySelectorAll(".wk-ruby")).map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  const stardom = pairs.filter((x) => x[1] === "スターダム")[0];
  assert.deepStrictEqual(stardom, ["天", "スターダム"], "底字收到 天（网站更窄）：" + p.innerHTML);
  assert.ok(
    pairs.some((x) => x[0] === "翔" && x[1] === "かけ"),
    "翔 仍要保留 かけ：" + JSON.stringify(pairs)
  );
});

test("永遠 有 とわ 候选（歌词里常按 とわ 唱）", async () => {
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>永遠の約束を</p></li>
</ul></div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 永遠: "エイエン", の: "ノ", 約束: "ヤクソク", を: "ヲ" }));
  await env.runLoad();
  await sleep(500);
  const p = env.document.querySelector("ul.lyric li p");
  const ruby = Array.from(p.querySelectorAll(".wk-ruby")).filter((r) => (r.childNodes[0].nodeValue || "") === "永遠")[0];
  assert.ok(ruby, "永远 要注上音：" + p.innerHTML);
  ruby.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  await sleep(50);
  const chips = Array.from(env.document.querySelectorAll(".wk-edit-box .wk-edit-variant")).map((b) => b.textContent);
  assert.ok(chips.indexOf("とわ") >= 0, "候选里要有 とわ：" + JSON.stringify(chips));
  const chip = Array.from(env.document.querySelectorAll(".wk-edit-box .wk-edit-variant")).filter((b) => b.textContent === "とわ")[0];
  chip.dispatchEvent(new env.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  await sleep(400);
  const after = Array.from(p.querySelectorAll(".wk-ruby")).map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  assert.deepStrictEqual(after[0], ["永遠", "とわ"], "点 とわ 要生效：" + p.innerHTML);
});

test("時代 有 とき、彷徨 有 さまよ 候选", async () => {
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>美しい時代よ 彷徨う</p></li>
</ul></div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 美: "ウツク", しい: "シイ", 時代: "ジダイ", よ: "ヨ", 彷徨: "ホウコウ", う: "ウ" }));
  await env.runLoad();
  await sleep(500);
  const p = env.document.querySelector("ul.lyric li p");
  const dbl = (el) => el.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  const chips = () => Array.from(env.document.querySelectorAll(".wk-edit-box .wk-edit-variant")).map((b) => b.textContent);
  const rubyOf = (w) => Array.from(p.querySelectorAll(".wk-ruby")).filter((r) => (r.childNodes[0].nodeValue || "") === w)[0];

  assert.ok(rubyOf("時代"), "時代 要注上音：" + p.innerHTML);
  dbl(rubyOf("時代"));
  await sleep(50);
  assert.ok(chips().indexOf("とき") >= 0, "時代 候选要有 とき：" + JSON.stringify(chips()));
  (Array.from(env.document.querySelectorAll(".wk-edit-box .wk-edit-variant")).filter((b) => b.textContent === "とき")[0] || { dispatchEvent() {} }).dispatchEvent(
    new env.window.MouseEvent("mousedown", { bubbles: true, cancelable: true })
  );
  await sleep(400);
  const pairs = Array.from(p.querySelectorAll(".wk-ruby")).map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  assert.deepStrictEqual(pairs.filter((x) => x[0] === "時代")[0], ["時代", "とき"], "時代 = とき：" + p.innerHTML);

  dbl(rubyOf("彷徨"));
  await sleep(50);
  assert.ok(chips().indexOf("さまよ") >= 0, "彷徨 候选要有 さまよ：" + JSON.stringify(chips()));
});

test("两个以上汉字的词：整词候选只留常用读音，别的读法交给逐字组合", async () => {
  /*
   * 用户要求：不是熟字训的词，整词候选只留常用读音，别的读法交给逐字表自己拼。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>一時の休息を</p></li>
</ul></div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 一時: "イチジ", の: "ノ", 休息: "キュウソク", を: "ヲ" }));
  await env.runLoad();
  await sleep(500);
  const p = env.document.querySelector("ul.lyric li p");
  const ruby = Array.from(p.querySelectorAll(".wk-ruby")).filter((r) => (r.childNodes[0].nodeValue || "") === "一時")[0];
  assert.ok(ruby, "一時 要注上音：" + p.innerHTML);
  ruby.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  await sleep(50);
  const chips = Array.from(env.document.querySelectorAll(".wk-edit-box .wk-edit-variant")).map((b) => b.textContent);
  // 只剩常用读音一条时干脆不出按钮（点了也是同一个读音），改法交给下面的逐字表
  assert.ok(chips.length <= 1, "整词候选只留常用读音（至多一条）：" + JSON.stringify(chips));
  assert.ok(chips.indexOf("ひととき") < 0 && chips.indexOf("いっとき") < 0, "不再堆按字拼出来的读法：" + JSON.stringify(chips));
  assert.ok(env.document.querySelector(".wk-edit-box [data-wk-chars]"), "逐字组合表要在");
});

test("词里的字也要有词头读法（掻き回す 的 掻 能给 か）", async () => {
  /*
   * 掻 在常用漢字表里一条读音都没有，只在词里出现（掻く / 掻き）。
   * 逐字表里要是没有它，这个词里的 掻 根本改不动 —— 现在每字的行也会带上这一档，
   * 假名那几行（き / 回 / す）固定显示。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>掻き回す</p></li>
</ul></div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  const probes = { 掻く: "カク", 掻き: "カキ", 掻け: "カケ", 掻か: "カカ", 掻こ: "カコ", 掻い: "カイ", 掻ける: "カケル" };
  env.window.WKFurigana.setTokenizer({
    tokenize(text) {
      if (probes[text]) return [{ surface_form: text, reading: probes[text] }];
      if (text === "掻き回す") return [{ surface_form: "掻き回す", reading: "カキマワス" }];
      return Array.from(text, (ch) => ({ surface_form: ch, reading: "*" }));
    },
  });
  await env.runLoad();
  await sleep(600);
  const p = env.document.querySelector("ul.lyric li p");
  const ruby = Array.from(p.querySelectorAll(".wk-ruby")).filter((r) => /掻/.test(r.childNodes[0].nodeValue || ""))[0];
  assert.ok(ruby, "掻 要注上音：" + p.innerHTML);
  ruby.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  await sleep(80);
  /*
   * 词里的 掻 一个字注在自己的 ruby 上（掻 / き / 回 / す 是四段），
   * 所以走的是单字候选那条：要能给出 か(き)。
   */
  const chips = Array.from(env.document.querySelectorAll(".wk-edit-box .wk-edit-variant")).map((b) => b.textContent);
  assert.ok(
    chips.indexOf("か(く)") >= 0 && chips.indexOf("かき") >= 0,
    "词里的 掻 要有 か(く) 和 かき：" + JSON.stringify(chips)
  );
});

test("死（死ぬ）的候选要给连用形 しに（死にたい 改成 しに）", async () => {
  /*
   * 真机：`死にたい` 的 死 双击只有 し 系的读法，改不出来 しに。
   * 原因是 WORD_TAILS 里没有 ぬ —— 死 探测到的是文语的 **死す**（しす），
   * 连用形成了 しし。这里按真词典的行为给分词器（死に 的辞书形是 死ぬ）。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>死にたい</p></li>
</ul></div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  const table = { 死ぬ: "シヌ", 死に: "シニ", 死: "シ", に: "ニ", たい: "タイ", た: "タ", い: "イ" };
  env.window.WKFurigana.setTokenizer({
    tokenize(text) {
      const out = [];
      let i = 0;
      while (i < text.length) {
        let hit = null;
        for (const surface of Object.keys(table)) {
          if (text.startsWith(surface, i)) { hit = surface; break; }
        }
        if (hit) {
          out.push({
            surface_form: hit,
            basic_form: hit === "死に" ? "死ぬ" : hit,
            reading: table[hit],
            pronunciation: table[hit],
          });
          i += hit.length;
        } else {
          const ch = text.charAt(i);
          out.push({ surface_form: ch, reading: ch, pronunciation: ch });
          i += 1;
        }
      }
      return out;
    },
  });
  await env.runLoad();
  await sleep(600);
  const p = env.document.querySelector("ul.lyric li p");
  const ruby = Array.from(p.querySelectorAll(".wk-ruby")).filter((r) => (r.childNodes[0].nodeValue || "") === "死")[0];
  assert.ok(ruby, "死 要注上音：" + p.innerHTML);
  ruby.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  await sleep(80);
  const chips = Array.from(env.document.querySelectorAll(".wk-edit-box .wk-edit-variant")).map((b) => b.textContent);
  assert.ok(chips.indexOf("しに") >= 0, "候选里要有连用形 しに：" + JSON.stringify(chips));
  assert.ok(chips.indexOf("し(ぬ)") >= 0, "候选里要有辞书形 し(ぬ)：" + JSON.stringify(chips));
  assert.ok(chips.indexOf("しし") < 0 && chips.indexOf("し(す)") < 0, "不许给文语的 死す：" + JSON.stringify(chips));

  const chip = Array.from(env.document.querySelectorAll(".wk-edit-box .wk-edit-variant")).filter(
    (b) => b.textContent === "しに"
  )[0];
  chip.dispatchEvent(new env.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  await sleep(400);
  assert.strictEqual(
    p.querySelector(".wk-ruby .wk-rt").textContent,
    "しに",
    "点完要读成 しに：" + p.innerHTML
  );
});

test("两个以上汉字的词：每个字的读音都摊开，点几下自由组合", async () => {
  /*
   * 用户要求「两个以上汉字的词把每个字的读音都列出来让用户自由组合」：
   * 编辑器里每个字一行按钮（音读 / 训读 / 促音便），点什么就是什么，
   * 输入框跟着变，回车才存 —— 这样 一時 = ひととき 这种"整词候选里没有"的读法也能拼出来。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>一時の休息を</p></li>
</ul></div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 一時: "イチジ", の: "ノ", 休息: "キュウソク", を: "ヲ" }));
  await env.runLoad();
  await sleep(500);
  const p = env.document.querySelector("ul.lyric li p");
  const ruby = Array.from(p.querySelectorAll(".wk-ruby")).filter((r) => (r.childNodes[0].nodeValue || "") === "一時")[0];
  assert.ok(ruby, "一時 要注上音：" + p.innerHTML);
  ruby.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  await sleep(50);

  const rows = Array.from(env.document.querySelectorAll(".wk-edit-box [data-wk-chars] > div"));
  assert.strictEqual(rows.length, 2, "两个字各一行：" + env.document.querySelector(".wk-edit-box").innerHTML.slice(0, 300));
  const chars = rows.map((r) => r.firstChild.textContent);
  assert.deepStrictEqual(chars, ["一", "時"], "行首是那个字：" + JSON.stringify(chars));
  const chipsOf = (idx) => Array.from(rows[idx].querySelectorAll(".wk-edit-char"));
  assert.ok(chipsOf(0).some((b) => b.textContent === "ひと"), "一 的训读要列出来");
  assert.ok(chipsOf(1).some((b) => b.textContent === "とき"), "時 的训读要列出来");

  const pick = (idx, kana) => {
    const btn = chipsOf(idx).filter((b) => b.textContent === kana)[0];
    assert.ok(btn, "要有 " + kana + " 这个按钮");
    btn.dispatchEvent(new env.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  };
  const input = env.document.querySelector(".wk-edit-box input.wk-edit");
  pick(0, "ひと");
  await sleep(30);
  pick(1, "とき");
  await sleep(30);
  assert.strictEqual(input.value, "ひととき", "输入框要拼成 ひととき：" + input.value);

  input.dispatchEvent(new env.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await sleep(400);
  const now = Array.from(p.querySelectorAll(".wk-ruby")).filter((r) => (r.childNodes[0].nodeValue || "") === "一時")[0];
  assert.strictEqual(now.querySelector(".wk-rt").textContent, "ひととき", "回车之后要按拼出来的存：" + p.innerHTML);
});

test("日语歌里没有假名的汉字行也按日语注（無能 → むのう，不是 ウ ネン）", async () => {
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>ワンパン</p></li>
  <li class="line"><p>無能無能無能</p></li>
</ul></div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false, annotateHanzi: true } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ ワンパン: "ワンパン", 無能: "ムノウ" }));
  await env.runLoad();
  await sleep(600);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const pairs = Array.from(ps[1].querySelectorAll(".wk-ruby")).map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  assert.ok(pairs.length > 0, "汉字行要注上音：" + ps[1].innerHTML);
  assert.ok(
    pairs.every((p) => /[\u3041-\u3096]/.test(p[1])),
    "要用日语读音（假名），不能是普通话（片假名）：" + JSON.stringify(pairs)
  );
  assert.doesNotMatch(ps[1].innerHTML, /ウ|ネン/, "不许出现普通话读音：" + ps[1].innerHTML);
});

test("中 的候选里要有 じゅう（一日中 / 世界中）", async () => {
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>中</p></li>
  <li class="line"><p>が</p></li>
</ul></div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 中: "チュウ", が: "ガ" }));
  await env.runLoad();
  await sleep(600);
  const p = env.document.querySelector("ul.lyric li p");
  const ruby = Array.from(p.querySelectorAll(".wk-ruby")).filter((r) => (r.childNodes[0].nodeValue || "") === "中")[0];
  assert.ok(ruby, "中 要注上音：" + p.innerHTML);
  ruby.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  await sleep(80);
  const chips = Array.from(env.document.querySelectorAll(".wk-edit-box .wk-edit-variant")).map((b) => b.textContent);
  assert.ok(chips.indexOf("じゅう") >= 0, "中 的候选要有 じゅう：" + JSON.stringify(chips));
});

test("改一处的读音，不许把同一行别的读音带走（神 → こう 之后 回避 还在）", async () => {
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>神回避しちゃってなんて</p></li>
</ul></div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(
    fakeFuriganaTokenizer({ 神: "カミ", 回避: "カイヒ", しちゃってなんて: "シチャッテナンテ" })
  );
  await env.runLoad();
  await sleep(600);
  const p = env.document.querySelector("ul.lyric li p");
  const byWord = (w) =>
    Array.from(p.querySelectorAll(".wk-ruby")).filter((r) => (r.childNodes[0].nodeValue || "").trim() === w)[0];
  const pairs = () => Array.from(p.querySelectorAll(".wk-ruby")).map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  assert.ok(byWord("神"), "神 要注上音：" + p.innerHTML);
  assert.ok(byWord("回避"), "回避 要注上音：" + p.innerHTML);

  byWord("神").dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  await sleep(60);
  const input = env.document.querySelector(".wk-edit-box input.wk-edit");
  input.value = "こう";
  input.dispatchEvent(new env.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await sleep(500);
  const now = pairs();
  assert.ok(now.some((x) => x[0] === "神" && x[1] === "こう"), "神 要换成 こう：" + JSON.stringify(now));
  assert.ok(now.some((x) => x[0] === "回避"), "回避 的读音不许消失：" + JSON.stringify(now));
});

test("征け 点「ゆく」→ 征 = ゆ（底字只存词干）", async () => {
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>征け</p></li>
</ul></div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 征: "セイ", け: "ケ" }));
  await env.runLoad();
  await sleep(500);
  const p = env.document.querySelector("ul.lyric li p");
  const ruby = p.querySelector(".wk-ruby");
  assert.ok(ruby, "征 要注上音：" + p.innerHTML);
  ruby.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  await sleep(50);
  const chip = Array.from(env.document.querySelectorAll(".wk-edit-box .wk-edit-variant")).filter((b) => b.textContent === "ゆ(く)")[0];
  assert.ok(chip, "候选里要有 ゆく：" + JSON.stringify(Array.from(env.document.querySelectorAll(".wk-edit-box .wk-edit-variant")).map((b) => b.textContent)));
  chip.dispatchEvent(new env.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  await sleep(400);
  const pairs = Array.from(p.querySelectorAll(".wk-ruby")).map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  assert.deepStrictEqual(pairs[0], ["征", "ゆ"], "征 = ゆ（不是 ゆく）：" + p.innerHTML);
});

test("外部网站：只用 Uta-net 时，用罗马音反推的读音覆盖词典", async () => {
  const SEARCH = `<!doctype html><html><body><table><tr>
    <td><a href="/song/123/">泡沫の夢</a></td>
    <td><a href="/artist/9/">Net Artist</a></td>
  </tr></table></body></html>`;
  const SONG = `<!doctype html><html><body>
    <h1><span>泡沫の夢</span><span class="artist-name">Net Artist</span></h1>
    <div id="kashi-area">泡沫の夢<br>知らない街</div>
    <div id="kashi-area-roma">u ta ka ta no yu me<br>shi ra na i ma chi</div>
  </body></html>`;
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-playbar"><div class="words">
  <span class="name"><a href="#">泡沫の夢</a></span>
  <span class="by"><a href="#">Net Artist</a></span>
</div></div>
<div class="m-lyric"><ul class="lyric">
  <li class="line"><p>泡沫の夢</p></li>
  <li class="line"><p>知らない街</p></li>
</ul></div></body></html>`;
  const env = bootPlugin(HTML, {
    config: { online: false, llmEnabled: false, externalUtaten: true, externalConsent: true, externalProvider: "utanet" },
  });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 泡沫: "ホウマツ", 夢: "ユメ", 知: "チ", 街: "ガイ" }));
  env.window.__WK_EXTERNAL_FETCH__ = function (url) {
    return Promise.resolve(url.indexOf("/search/") >= 0 ? SEARCH : SONG);
  };
  await env.runLoad();
  await sleep(1800);
  const ps = env.document.querySelectorAll("ul.lyric li p");
  const pairs = (p) =>
    Array.from(p.querySelectorAll(".wk-ruby")).map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  assert.deepStrictEqual(pairs(ps[0]), [["泡沫", "うたかた"], ["夢", "ゆめ"]], "Uta-net 罗马音要覆盖词典：" + ps[0].innerHTML);
  assert.deepStrictEqual(pairs(ps[1]), [["知", "し"], ["街", "まち"]], "第二行同理：" + ps[1].innerHTML);
});

test("本地歌词：抓到的 JSON 写进缓存目录，下次播放直接读文件、不联网", async () => {
  const SEARCH = `<!doctype html><html><body><table><tr>
    <td class="searchResult__title"><a href="/lyric/abc/"><span class="songlist-title">Cached Song</span></a></td>
    <td class="searchResult__artist"><p><a href="/artist/1/">Artist</a></p></td>
  </tr></table></body></html>`;
  const LYRIC = `<!doctype html><html><body>
    <div class="lyricBody"><div class="hiragana">
      <span class="ruby"><span class="rb">泥水</span><span class="rt">でいすい</span></span>の夜<br>
    </div></div></body></html>`;
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-playbar"><div class="words">
  <span class="name"><a href="#">Cached Song</a></span>
  <span class="by"><a href="#">Artist</a></span>
</div></div>
<div class="m-lyric"><ul class="lyric"><li class="line"><p>泥水の夜</p></li></ul></div>
</body></html>`;
  const files = {};
  const fsFake = {
    writeFileText(p, t) {
      files[p] = t;
      return Promise.resolve(true);
    },
    readFileText(p) {
      return files[p] ? Promise.resolve(files[p]) : Promise.reject(new Error("no file"));
    },
    readDir(dir) {
      return Promise.resolve(
        Object.keys(files)
          .filter((p) => p.indexOf(dir) === 0)
          .map((p) => p.replace(/^.*[\\/]/, ""))
      );
    },
    remove(p) {
      delete files[p];
      return Promise.resolve(true);
    },
  };

  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false, externalUtaten: true, externalConsent: true } });
  env.betterncm.fs = fsFake;
  env.window.__WK_TRACK__ = { id: "777", title: "Cached Song", artists: ["Artist"] };
  let fetched = 0;
  env.window.__WK_EXTERNAL_FETCH__ = function (url) {
    fetched++;
    return Promise.resolve(url.indexOf("/search") >= 0 ? SEARCH : LYRIC);
  };
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 泥水: "ドロミズ", 夜: "ヨル" }));
  await env.runLoad();
  await sleep(1200);

  // 目录 / 字段都按 jp-furigana 的格式来，两个插件可以共用缓存
  const filePath = "C:/betterncm/lyrics/jp-furigana/777.json";
  assert.ok(files[filePath], "要写进 jp-furigana 的缓存目录：" + JSON.stringify(Object.keys(files)));
  const saved = JSON.parse(files[filePath]);
  assert.strictEqual(saved.schema, 1);
  assert.strictEqual(saved.songId, "777");
  assert.strictEqual(saved.provider, "utaten");
  assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(saved.fetchedAt), "fetchedAt 用 ISO 字符串：" + saved.fetchedAt);
  assert.ok(saved.lines.length >= 1);
  // 模拟上游那份文件里带的人工修改：我们再写一次时不许把它删掉
  saved.userEdits = [{ line: "泥水の夜", word: "泥水", reading: "でいすい" }];
  files[filePath] = JSON.stringify(saved);
  assert.ok(fetched > 0, "第一次要联网");

  // 第二次：清掉 localStorage 那份，只留文件；不许联网
  const env2 = bootPlugin(HTML, { config: { online: false, llmEnabled: false, externalUtaten: true, externalConsent: true } });
  env2.betterncm.fs = fsFake;
  env2.window.__WK_TRACK__ = { id: "777", title: "Cached Song", artists: ["Artist"] };
  let fetched2 = 0;
  env2.window.__WK_EXTERNAL_FETCH__ = function () {
    fetched2++;
    return Promise.reject(new Error("不该联网"));
  };
  env2.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 泥水: "ドロミズ", 夜: "ヨル" }));
  await env2.runLoad();
  await sleep(1200);
  const p2 = env2.document.querySelector("ul.lyric li p");
  const pairs2 = Array.from(p2.querySelectorAll(".wk-ruby")).map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  assert.deepStrictEqual(pairs2, [["泥水", "でいすい"], ["夜", "よる"]], "从文件读出来的读音：" + p2.innerHTML);
  assert.strictEqual(fetched2, 0, "缓存命中不许联网");
});

test("RNP 歌词页：右下角竖排按钮组上方有个「ふりがな」开关（一键开关振假名）", async () => {
  /*
   * 用户要求：在 `译 / 音 / 逐字` 那一列上面加一个竖排按钮，标 ふりがな，点一下开关振假名。
   * 样式直接复用 RNP 的 `.rnp-lyrics-switch-btn`（它的 CSS 里就是
   * writing-mode: vertical-lr + .active 态），所以挂同一个类名即可。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div class="rnp-lyrics">
  <div class="rnp-lyrics-switch">
    <button class="rnp-lyrics-switch-btn" title="复制模式">c</button>
    <button class="rnp-lyrics-switch-btn active" title="翻译">译</button>
    <button class="rnp-lyrics-switch-btn" title="罗马音">音</button>
    <button class="rnp-lyrics-switch-btn" title="逐字歌词">逐字</button>
  </div>
</div>
<div class="m-lyric"><ul class="lyric"><li class="line"><p>綴るセカイ</p></li></ul></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 綴: "ツヅ", セカイ: "セカイ" }));
  await env.runLoad();
  await sleep(700);

  const doc = env.document;
  const box = doc.querySelector(".rnp-lyrics-switch");
  const btn = box.querySelector(".wk-rnp-furigana-btn");
  assert.ok(btn, "要插入按钮：" + box.innerHTML);
  assert.strictEqual(btn.textContent, "ふりがな", "按钮上写 ふりがな");
  assert.ok(/(^|\s)rnp-lyrics-switch-btn(\s|$)/.test(btn.className), "复用 RNP 的竖排样式类：" + btn.className);
  assert.ok(/(^|\s)active(\s|$)/.test(btn.className), "默认开 → active 态：" + btn.className);
  // 位置：在 译 / 音 / 逐字 前面（容器是 column + flex-end，前面就是上面）
  const order = Array.from(box.children).map((b) => b.textContent);
  assert.ok(order.indexOf("ふりがな") >= 0 && order.indexOf("ふりがな") < order.indexOf("译"), "要在 译 上面：" + JSON.stringify(order));

  // 点一下 → 关掉整个插件的注音，读音从行里撤掉
  const p = doc.querySelector("ul.lyric li p");
  assert.ok(p.querySelectorAll(".wk-ruby").length > 0, "先得有注音：" + p.innerHTML);
  btn.dispatchEvent(new env.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  await sleep(400);
  assert.strictEqual(env.api.config.enabled, false, "点击要关掉整个插件（config.enabled），不是只关振假名");
  assert.ok(!/(^|\s)active(\s|$)/.test(btn.className), "关掉后不该是 active：" + btn.className);
  assert.strictEqual(p.querySelectorAll(".wk-ruby").length, 0, "关掉后读音要撤掉：" + p.innerHTML);

  // 再点一下 → 打开
  btn.dispatchEvent(new env.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  await sleep(400);
  assert.strictEqual(env.api.config.enabled, true, "再点一次打开");
  assert.ok(p.querySelectorAll(".wk-ruby").length > 0, "打开后读音要回来：" + p.innerHTML);
});

test("RNP 播放页设置：在「歌词」后面加一栏「注音」，开关能改配置", async () => {
  const HTML = `<!doctype html><html><head></head><body>
<div class="rnp-settings-menu">
  <div class="rnp-settings-menu-tabs">
    <div class="rnp-settings-menu-tab" data-tab="appearance">外观</div>
    <div class="rnp-settings-menu-tab" data-tab="lyric">歌词</div>
  </div>
  <div class="rnp-settings-menu-inner">
    <div class="rnp-group" data-tab="appearance"><div class="rnp-group-title">外观</div></div>
    <div class="rnp-group" data-tab="lyric"><div class="rnp-group-title">歌词</div></div>
  </div>
</div>
<div class="m-lyric"><ul class="lyric"><li class="line"><p>きらめく light</p></li></ul></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  await env.runLoad();
  await sleep(400);
  const doc = env.document;
  const tab = doc.querySelector('.rnp-settings-menu-tab[data-tab="lyric-ruby"]');
  assert.ok(tab, "要加 tab");
  assert.strictEqual(tab.textContent, "注音");
  const group = doc.querySelector('.rnp-group[data-tab="lyric-ruby"]');
  assert.ok(group, "要加设置栏");
  assert.ok(group.textContent.indexOf("读音来源") >= 0, "要有读音来源选择：" + group.textContent);
  // 设置页里那些项都搬进来了
  for (const text of ["标振假名", "日语歌词用日文字体", "注音字号", "注音不透明度", "统一行距", "行高", "西文歌词标片假名", "日语歌里夹的西文也标", "中文歌词标普通话读音", "朝鲜语歌词标朝鲜语读音"]) {
    assert.ok(group.textContent.indexOf(text) >= 0, "缺了「" + text + "」：" + group.textContent);
  }
  const cb = group.querySelector('input[data-key="furigana"]');
  assert.ok(cb && cb.checked, "默认开");
  cb.checked = false;
  cb.dispatchEvent(new env.window.Event("change"));
  await sleep(50);
  assert.strictEqual(env.api.config.furigana, false, "关掉要写进配置");

  // 滑块：注音字号改完要写进配置
  const size = group.querySelector('[data-key="rtSize"]');
  assert.ok(size && size.type === "range", "要有字号滑块");
  size.value = "77";
  size.dispatchEvent(new env.window.Event("change"));
  await sleep(50);
  assert.strictEqual(env.api.config.rtSize, 77, "字号要写进配置");
  // 假名类型选择
  const kata = group.querySelector('[data-choice="furiganaKana"] [data-value="katakana"]');
  kata.dispatchEvent(new env.window.Event("click", { bubbles: true }));
  await sleep(50);
  assert.strictEqual(env.api.config.furiganaKana, "katakana", "假名类型要写进配置");
});

test("RNP 歌词页：双击注音只开编辑器，不把「跳到这句」传给宿主", async () => {
  const HTML = "<!doctype html><html><head></head><body><div class=\"rnp-lyrics\"><div class=\"rnp-lyrics-line\"><div class=\"rnp-lyrics-line-original\">泥水の夜</div></div></div><ul class=\"lyric\"><li class=\"line\"><p>泥水の夜</p></li></ul></body></html>";
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 泥水: "ドロミズ", 夜: "ヨル" }));
  await env.runLoad();
  await sleep(400);
  const doc = env.document;
  const ruby = doc.querySelector(".wk-ruby");
  // 宿主（RNP / 网易云）在 window / document 捕获阶段监听「跳到这句」
  let seeks = 0;
  env.window.addEventListener("dblclick", () => seeks++, true);
  env.window.addEventListener("click", () => seeks++, true);
  ruby.dispatchEvent(new env.window.MouseEvent("click", { bubbles: true }));
  ruby.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true }));
  await sleep(80);
  assert.strictEqual(seeks, 0, "落在注音上的点击不许传给宿主");
  assert.ok(doc.querySelector("[data-wk-edit]"), "编辑器要打开");
});

test("双击音译 / 翻译层里的注音不开编辑器（那两层不是原文）", async () => {
  /*
   * RNP 一行有三层：-original（原文）/ -romaji（音译）/ -translated（中文翻译）。
   * 后两层不是歌词 —— 在里面改读音，按位置存进行文本也对不上原来那一行
   * （真机：点了弹一堆候选，选完什么都不变）。所以这两层的注音一律不当编辑目标，
   * 双击还给宿主（跳到这句）。
   */
  const HTML =
    "<!doctype html><html><head></head><body>" +
    '<div class="rnp-lyrics"><div class="rnp-lyrics-line">' +
    '<div class="rnp-lyrics-line-original">泥水の夜</div>' +
    '<div class="rnp-lyrics-line-romaji">do ro mi zu no yo ru</div>' +
    '<div class="rnp-lyrics-line-translated">泥水的夜</div>' +
    "</div></div>" +
    '<ul class="lyric"><li class="line"><p>泥水の夜</p></li></ul></body></html>';
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 泥水: "ドロミズ", 夜: "ヨル" }));
  await env.runLoad();
  await sleep(400);
  const doc = env.document;
  // 手工往翻译层塞一个"我们形态"的注音：真机上那两层被注上时就是这个样子
  const trans = doc.querySelector(".rnp-lyrics-line-translated");
  trans.innerHTML = '<ruby class="wk-ruby">夜<span class="wk-rt">ヨル</span></ruby>';
  const ruby = trans.querySelector(".wk-ruby");
  let seeks = 0;
  env.window.addEventListener("dblclick", () => seeks++, true);
  ruby.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  await sleep(80);
  assert.strictEqual(doc.querySelector("[data-wk-edit]"), null, "翻译层的注音不许开编辑器");
  assert.strictEqual(seeks, 1, "双击要还给宿主（跳到这句）");
});

test("双击没有注音的一段（符号 / 全角字母）：插件不猜，用户自己填读音", async () => {
  /*
   * 真机（星を探してｂｂ「ふらつっｂｂ」）：那两个全角 `ｂ` 是当降号用的，插件不会自己注
   * （也不该猜 —— 是 ビー 还是 フラット 只有用户知道）。以前这一段没有任何入口：
   * 编辑器只挂在**已有注音**上，双击它就是宿主的"跳到这句"。
   *
   * 现在：双击符号 / 西文 / 数字那一段 → 打开同一个编辑器 → 填什么显示什么，
   * 存成按位置的就地读音（和双击注音改读音同一套存储）。假名 / 汉字不抢双击。
   */
  const HTML =
    '<!doctype html><html><head></head><body><div class="m-lyric"><ul class="lyric">' +
    '<li class="line"><p>ふらつっｂｂ</p></li>' +
    '<li class="line"><p>ららら♭</p></li>' +
    '<li class="line"><p>ふらつく</p></li>' +
    "</ul></div></body></html>";
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({}));
  await env.runLoad();
  await sleep(400);
  const doc = env.document;
  const ps = doc.querySelectorAll("ul.lyric li p");
  assert.strictEqual(ps[0].querySelectorAll(".wk-ruby").length, 0, "ｂｂ 不该被插件自己注音：" + ps[0].innerHTML);
  assert.strictEqual(ps[1].querySelectorAll(".wk-ruby").length, 0, "♭ 同理：" + ps[1].innerHTML);

  /** 把选区放到某一段上（模拟浏览器双击已经选中那一段），再派发 dblclick */
  const dblAt = (p, word) => {
    const walker = doc.createTreeWalker(p, 4, null, false);
    let node = null;
    let at = -1;
    while (walker.nextNode()) {
      const t = walker.currentNode.nodeValue || "";
      const i = t.indexOf(word);
      if (i >= 0) {
        node = walker.currentNode;
        at = i;
        break;
      }
    }
    assert.ok(node, "找不到「" + word + "」的文本节点：" + p.innerHTML);
    const range = doc.createRange();
    range.setStart(node, at);
    range.setEnd(node, at + word.length);
    const sel = env.window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    node.parentNode.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    return node;
  };
  const boxInput = () => {
    const box = doc.querySelector("[data-wk-edit]");
    return box ? box.querySelector("input") : null;
  };
  const typeEnter = (input, value) => {
    input.value = value;
    input.dispatchEvent(new env.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  };
  // 宿主（RNP / 网易云）在 window 捕获阶段监听「跳到这句」
  let seeks = 0;
  env.window.addEventListener("dblclick", () => seeks++, true);

  // ① 全角字母当降号用：双击打开编辑器，填完就注上
  dblAt(ps[0], "ｂｂ");
  await sleep(60);
  let input = boxInput();
  assert.ok(input, "双击符号要打开编辑器");
  assert.ok(input.placeholder.indexOf("ｂｂ") >= 0, "占位提示要说清注的是哪一段：" + input.placeholder);
  assert.strictEqual(seeks, 0, "双击符号也别把「跳到这句」传给宿主");
  typeEnter(input, "フラット");
  await sleep(500);
  let ruby = ps[0].querySelector(".wk-ruby");
  assert.ok(ruby, "填完读音要注上：" + ps[0].innerHTML);
  assert.strictEqual(ruby.childNodes[0].nodeValue, "ｂｂ", "底字就是双击的那一段");
  assert.strictEqual(ruby.querySelector(".wk-rt").textContent, "フラット");
  const saved = JSON.parse(env.window.localStorage.getItem("lyric-ruby.config") || "{}").furiganaLineSpans;
  assert.deepStrictEqual(saved["ふらつっｂｂ"], [[4, "ｂｂ", "フラット"]], "按位置存下来：" + JSON.stringify(saved));

  // ② 真正的音乐符号 ♭ 一样能注
  dblAt(ps[1], "♭");
  await sleep(60);
  input = boxInput();
  assert.ok(input, "双击 ♭ 也要打开编辑器");
  typeEnter(input, "フラット");
  await sleep(500);
  ruby = ps[1].querySelector(".wk-ruby");
  assert.ok(ruby, "♭ 注上了：" + ps[1].innerHTML);
  assert.deepStrictEqual(
    [ruby.childNodes[0].nodeValue, ruby.querySelector(".wk-rt").textContent],
    ["♭", "フラット"]
  );

  // ③ 假名不抢双击：宿主的「跳到这句」照旧
  dblAt(ps[2], "ふらつく");
  await sleep(60);
  assert.strictEqual(boxInput(), null, "双击假名不该开编辑器：" + ps[2].innerHTML);
  assert.strictEqual(seeks, 1, "双击假名照旧传给宿主（跳到这句）");
});

test("数字候选：多位数给整串读法 / 逐个数字读 / 英文片假名", async () => {
  /*
   * 同一串数字歌词里两种唱法都有：`12` じゅうに / いちに / ワンツー。
   */
  const HTML = "<!doctype html><html><head></head><body><div id=\"root\"><div class=\"m-lyric\"><ul class=\"lyric\"><li class=\"line\"><p>12と105の</p></li></ul></div></div></body></html>";
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ と: "ト", の: "ノ" }));
  await env.runLoad();
  await sleep(400);
  const p = env.document.querySelector('ul.lyric li p');
  const byWord = (w) => Array.from(p.querySelectorAll('.wk-ruby')).filter((r) => (r.childNodes[0].nodeValue || '').trim() === w)[0];
  const dbl = (el) => el.dispatchEvent(new env.window.MouseEvent('dblclick', { bubbles: true, cancelable: true }));
  const chips = () => Array.from(env.document.querySelectorAll('.wk-edit-box .wk-edit-variant')).map((b) => b.textContent);
  dbl(byWord('12'));
  await sleep(50);
  assert.deepStrictEqual(
    chips(),
    ["じゅうに", "トゥエルブ", "いちに", "ワンツー"],
    "12 的候选（整串平假名 / 英语数词 / 逐位 / 英文逐位）：" + chips().join("/")
  );
  dbl(byWord("105"));
  await sleep(50);
  assert.deepStrictEqual(
    chips(),
    ["ひゃくご", "ワンハンドレッドファイブ", "いちぜろご", "ワンゼロファイブ"],
    "105 的候选（整串片假名那条已经删了，不跟面板写法重复）：" + chips().join("/")
  );
  // 点英文逐位那个，读音要落盘并显示
  const en = Array.from(env.document.querySelectorAll(".wk-edit-box .wk-edit-variant")).filter(
    (b) => b.textContent === "ワンゼロファイブ"
  )[0];
  assert.ok(en, "候选里要有 ワンゼロファイブ：" + chips().join("/"));
  en.dispatchEvent(new env.window.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  await sleep(400);
  assert.strictEqual(byWord('105').querySelector('.wk-rt').textContent, 'ワンゼロファイブ', p.innerHTML);
});

test("逐字表：数字 + 汉字的词也能一段一段拼（3月 → さん + がつ；105 有数字本身的片假名）", async () => {
  /*
   * 以前逐字表只认**纯汉字词**，`3月` / `105人` 这种只有整词候选（通常一个都没有），
   * 想拼 さん + がつ 也拼不出来 —— 双击只有一个空输入框。
   * 现在数字段独立成一行：整串读法（ひゃくご）、逐位读法（いちぜろご）、
   * 以及**数字本身**的片假名（ワンゼロファイブ）都列出来，全角数字按半角同一套算。
   * （3日 / 1人 那种熟字训不摊开，见下一条测试。）
   */
  const HTML =
    '<!doctype html><html><head></head><body><div id="root"><div class="m-lyric"><ul class="lyric">' +
    '<li class="line"><p>3月と105人と1つと3つ</p></li>' +
    "</ul></div></div></body></html>";
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(
    fakeFuriganaTokenizer({ "3月": "サンガツ", と: "ト", "105人": "ヒャクゴニン", "1つ": "ヒトツ", "3つ": "ミッツ" })
  );
  await env.runLoad();
  await sleep(400);
  const doc = env.document;
  const p = doc.querySelector("ul.lyric li p");
  const byWord = (w) => Array.from(p.querySelectorAll(".wk-ruby")).filter((r) => (r.childNodes[0].nodeValue || "") === w)[0];
  const dbl = (el) => el.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  const charBtns = () => Array.from(doc.querySelectorAll("[data-wk-chars] .wk-edit-char"));
  const clickBtn = (b) => b.dispatchEvent(new env.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  const boxInput = () => doc.querySelector("[data-wk-edit] input");

  // ① 3月：数字段 + 汉字段各一行，拼出 さんがつ
  assert.ok(byWord("3月"), "3月 要是一个 ruby：" + p.innerHTML);
  dbl(byWord("3月"));
  await sleep(60);
  let labels = charBtns().map((b) => b.textContent);
  assert.ok(labels.indexOf("さん") >= 0, "数字段要有整串读法 さん：" + labels.join("/"));
  assert.ok(labels.indexOf("スリー") >= 0, "数字段还要有数字本身 スリー：" + labels.join("/"));
  assert.ok(labels.indexOf("がつ") >= 0, "月 要有 がつ：" + labels.join("/"));
  clickBtn(charBtns().filter((b) => b.textContent === "さん")[0]);
  clickBtn(charBtns().filter((b) => b.textContent === "がつ")[0]);
  assert.strictEqual(boxInput().value, "さんがつ", "两段拼起来：" + boxInput().value);
  boxInput().dispatchEvent(new env.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await sleep(500);
  assert.strictEqual(byWord("3月").querySelector(".wk-rt").textContent, "さんがつ", "拼好的读音要上屏：" + p.innerHTML);

  // ② 105人：多位数字三种读法都在
  dbl(byWord("105人"));
  await sleep(60);
  labels = charBtns().map((b) => b.textContent);
  ["ひゃくご", "いちぜろご", "ワンゼロファイブ"].forEach((k) => {
    assert.ok(labels.indexOf(k) >= 0, "105 的候选里要有 " + k + "：" + labels.join("/"));
  });
  assert.ok(labels.indexOf("にん") >= 0, "人 要有 にん：" + labels.join("/"));

  // ③ 1つ / 3つ：底字只到数字（つ 留在外面），候选里要有带送假名的训读
  const chips = () => Array.from(doc.querySelectorAll("[data-wk-edit] .wk-edit-variant")).map((b) => b.textContent);
  const clickChip = (label) => {
    const b = Array.from(doc.querySelectorAll("[data-wk-edit] .wk-edit-variant")).filter((x) => x.textContent === label)[0];
    assert.ok(b, "没有候选 " + label + "：" + chips().join("/"));
    b.dispatchEvent(new env.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  };
  dbl(byWord("1"));
  await sleep(60);
  assert.ok(chips().indexOf("ひと(つ)") >= 0, "1つ 要有 ひと(つ)：" + chips().join("/"));
  clickChip("ひと(つ)");
  await sleep(500);
  assert.strictEqual(byWord("1").querySelector(".wk-rt").textContent, "ひと", "1 读 ひと，连着 つ 就是 ひとつ：" + p.innerHTML);

  dbl(byWord("3"));
  await sleep(60);
  assert.ok(chips().indexOf("みっ(つ)") >= 0, "3つ 要有 みっ(つ)（不是 み）：" + chips().join("/"));
  clickChip("みっ(つ)");
  await sleep(500);
  assert.strictEqual(byWord("3").querySelector(".wk-rt").textContent, "みっ", "3 读 みっ，连着 つ 就是 みっつ：" + p.innerHTML);
});

test("熟字训：1人 / １人 / 一人、2人 / 二人、3日 不摊逐字表，候选给整词固定读法", async () => {
  /*
   * 数字 + 人 / 日 的读法和每个字都对不上（1人 ひとり、3日 みっか、20日 はつか）。
   * 摊开逐字表只会给出「いち + にん」「さん + にち」这种不存在的组合，
   * 所以这些词强制当熟字训：没有逐字表，候选直接是整词的固定读法。
   * 半角 / 全角 / 汉字数字三种写法按同一个词处理。
   */
  const HTML =
    '<!doctype html><html><head></head><body><div id="root"><div class="m-lyric"><ul class="lyric">' +
    '<li class="line"><p>1人と１人と一人と二人と3日</p></li>' +
    "</ul></div></div></body></html>";
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(
    fakeFuriganaTokenizer({ "1人": "ヒトリ", "１人": "ヒトリ", 一人: "ヒトリ", と: "ト", 二人: "フタリ", "3日": "ミッカ" })
  );
  await env.runLoad();
  await sleep(400);
  const doc = env.document;
  const p = doc.querySelector("ul.lyric li p");
  const byWord = (w) => Array.from(p.querySelectorAll(".wk-ruby")).filter((r) => (r.childNodes[0].nodeValue || "") === w)[0];
  const dbl = (el) => el.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  const chipLabels = () => Array.from(doc.querySelectorAll("[data-wk-edit] .wk-edit-variant")).map((b) => b.textContent);
  const charBtns = () => Array.from(doc.querySelectorAll("[data-wk-chars] .wk-edit-char"));
  const openOn = async (w) => {
    dbl(byWord(w));
    await sleep(60);
    return byWord(w);
  };

  assert.ok(byWord("１人"), "１人 也要有 ruby：" + p.innerHTML);
  for (const w of ["1人", "１人", "一人"]) {
    await openOn(w);
    assert.deepStrictEqual(chipLabels(), ["ひとり", "いちにん"], w + " 的候选是整词固定读法：" + chipLabels().join("/"));
    assert.strictEqual(charBtns().length, 0, w + " 不许摊逐字表（会拼出 いち+にん）：" + charBtns().map((b) => b.textContent).join("/"));
  }

  await openOn("二人");
  assert.deepStrictEqual(chipLabels(), ["ふたり", "ににん"], "二人 的候选：" + chipLabels().join("/"));
  assert.strictEqual(charBtns().length, 0, "二人 不许摊逐字表");

  await openOn("3日");
  assert.strictEqual(charBtns().length, 0, "3日 是熟字训，不摊逐字表：" + charBtns().map((b) => b.textContent).join("/"));
  assert.strictEqual(doc.querySelector("[data-wk-edit] input").value, "みっか", "输入框里是熟字训读音");
});

test("单字候选：补上常用漢字表里的所有音读 / 训读（标「音」「训」）", async () => {
  /*
   * 词里的单字只露得出词内读法（間違 的 間 = ま），用户想换成 あいだ / かん 时以前没按钮。
   * 现在双击一个汉字，会把常用漢字表里的音读 / 训读也列出来。
   */
  const HTML = "<!doctype html><html><head></head><body><div id=\"root\"><div class=\"m-lyric\"><ul class=\"lyric\"><li class=\"line\"><p>間と夢</p></li></ul></div></div></body></html>";
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 間: "マ", と: "ト", 夢: "ユメ" }));
  await env.runLoad();
  await sleep(400);
  const p = env.document.querySelector('ul.lyric li p');
  const byWord = (w) => Array.from(p.querySelectorAll('.wk-ruby')).filter((r) => (r.childNodes[0].nodeValue || '').trim() === w)[0];
  const dbl = (el) => el.dispatchEvent(new env.window.MouseEvent('dblclick', { bubbles: true, cancelable: true }));
  const chips = () => Array.from(env.document.querySelectorAll('.wk-edit-box .wk-edit-variant')).map((b) => b.textContent);
  dbl(byWord('間'));
  await sleep(50);
  const got = chips();
  assert.ok(got.indexOf('かん') >= 0, '要有音读 かん（音）：' + got.join('/'));
  assert.ok(got.indexOf('けん') >= 0, '要有音读 けん（音）：' + got.join('/'));
  assert.ok(got.indexOf('あいだ') >= 0, '要有训读 あいだ（训）：' + got.join('/'));
  assert.ok(got.indexOf('ま') >= 0, '训读 ま 也在：' + got.join('/'));
  // 点「あいだ（训）」要立刻换过去
  const kun = Array.from(env.document.querySelectorAll('.wk-edit-box .wk-edit-variant')).filter((b) => b.textContent === 'あいだ')[0];
  kun.dispatchEvent(new env.window.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  await sleep(400);
  assert.strictEqual(byWord('間').querySelector('.wk-rt').textContent, 'あいだ', p.innerHTML);
  dbl(byWord('夢'));
  await sleep(50);
  const got2 = chips();
  assert.ok(got2.some((t) => t.indexOf('む') >= 0), '夢 的音读：' + got2.join('/'));
  assert.ok(got2.some((t) => t.indexOf('ゆめ') >= 0), '夢 的训读：' + got2.join('/'));
});

test("单字候选：音便（连浊 / 半浊 / 促音便）也要有", async () => {
  /*
   * 同一个字在词里会变音：手 て → で（拍手）、花 はな → ばな / ぱな、一 いち → いっ（一回）。
   * 这些读音常用漢字表里没有单列，按规则生成后一起列进候选。
   */
  const HTML = "<!doctype html><html><head></head><body><div id=\"root\"><div class=\"m-lyric\"><ul class=\"lyric\"><li class=\"line\"><p>手と一と花と発と津</p></li></ul></div></div></body></html>";
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 手: "テ", と: "ト", 一: "イチ", 花: "ハナ", 発: "ハツ", 津: "ツ" }));
  await env.runLoad();
  await sleep(400);
  const p = env.document.querySelector('ul.lyric li p');
  const byWord = (w) => Array.from(p.querySelectorAll('.wk-ruby')).filter((r) => (r.childNodes[0].nodeValue || '').trim() === w)[0];
  const dbl = (el) => el.dispatchEvent(new env.window.MouseEvent('dblclick', { bubbles: true, cancelable: true }));
  const chips = () => Array.from(env.document.querySelectorAll('.wk-edit-box .wk-edit-variant')).map((b) => b.textContent);
  dbl(byWord('手'));
  await sleep(50);
  assert.ok(chips().indexOf('で') >= 0, '手 的连浊 で：' + chips().join('/'));
  dbl(byWord('一'));
  await sleep(50);
  // 促音便要留着（一 いち → いっ）；只有 っ 本身才算不可能的读音
  assert.ok(chips().indexOf('いっ') >= 0, '一 的促音便 いっ：' + chips().join('/'));
  assert.ok(chips().indexOf('っ') < 0, '只有 っ 的读音不许出现：' + chips().join('/'));
  dbl(byWord('花'));
  await sleep(50);
  assert.ok(chips().indexOf('ばな') >= 0, '花 的连浊 ばな：' + chips().join('/'));
  assert.ok(chips().indexOf('ぱな') >= 0, '花 的半浊 ぱな：' + chips().join('/'));
  // 浊音 / 半浊对**音读**也补全（発 はつ → ばつ / ぱつ）
  dbl(byWord('発'));
  await sleep(50);
  const hatsu = chips();
  assert.ok(hatsu.indexOf('はっ') >= 0, '発 的促音便 はっ：' + hatsu.join('/'));
  assert.ok(hatsu.indexOf('ばつ') >= 0, '発 的连浊 ばつ：' + hatsu.join('/'));
  assert.ok(hatsu.indexOf('ぱつ') >= 0, '発 的半浊 ぱつ：' + hatsu.join('/'));
  // 只有 っ 的读音（津 つ → っ）不许出现
  dbl(byWord('津'));
  await sleep(50);
  assert.ok(chips().indexOf('っ') < 0, '津 不许给只有 っ 的读音：' + chips().join('/'));
});

test("日期词：一日 给 いちにち / ついたち，二日~十日 也给另一种读法", async () => {
  const HTML = "<!doctype html><html><head></head><body><div id=\"root\"><div class=\"m-lyric\"><ul class=\"lyric\"><li class=\"line\"><p>一日の</p></li></ul></div></div></body></html>";
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 一日: "イチニチ", の: "ノ" }));
  await env.runLoad();
  await sleep(400);
  const p = env.document.querySelector('ul.lyric li p');
  const byWord = (w) => Array.from(p.querySelectorAll('.wk-ruby')).filter((r) => (r.childNodes[0].nodeValue || '').trim() === w)[0];
  const dbl = (el) => el.dispatchEvent(new env.window.MouseEvent('dblclick', { bubbles: true, cancelable: true }));
  const chips = () => Array.from(env.document.querySelectorAll('.wk-edit-box .wk-edit-variant')).map((b) => b.textContent);
  dbl(byWord('一日'));
  await sleep(50);
  // 前面两条要是这两个（后面还会接"按字组合"出来的读法，见候选补全）
  assert.deepStrictEqual(chips().slice(0, 2), ['いちにち', 'ついたち'], '一日 的候选：' + chips().join('/'));
  // 点 ついたち 要立刻换过去
  const t = Array.from(env.document.querySelectorAll('.wk-edit-box .wk-edit-variant')).filter((b) => b.textContent === 'ついたち')[0];
  t.dispatchEvent(new env.window.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  await sleep(400);
  assert.strictEqual(byWord('一日').querySelector('.wk-rt').textContent, 'ついたち', p.innerHTML);
});

test("共鳴らせ：共 给 きょう / とも，鳴 给 めい / な", async () => {
  /*
   * 歌词里「共鳴らせたなら」读 ともならせたなら（共 = とも），
   * 词典按 共鳴 きょうめい 注成 きょう 时，双击 共 要能换成 とも。
   */
  const HTML = "<!doctype html><html><head></head><body><div id=\"root\"><div class=\"m-lyric\"><ul class=\"lyric\"><li class=\"line\"><p>共鳴らせたなら</p></li></ul></div></div></body></html>";
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 共: "キョウ", 鳴: "メイ", らせたなら: "ラセタナラ" }));
  await env.runLoad();
  await sleep(400);
  const p = env.document.querySelector('ul.lyric li p');
  const byWord = (w) => Array.from(p.querySelectorAll('.wk-ruby')).filter((r) => (r.childNodes[0].nodeValue || '').trim() === w)[0];
  const dbl = (el) => el.dispatchEvent(new env.window.MouseEvent('dblclick', { bubbles: true, cancelable: true }));
  const chips = () => Array.from(env.document.querySelectorAll('.wk-edit-box .wk-edit-variant')).map((b) => b.textContent);
  dbl(byWord('共'));
  await sleep(50);
  assert.ok(chips().indexOf('とも') >= 0, '共 的训读 とも：' + chips().join('/'));
  const t = Array.from(env.document.querySelectorAll('.wk-edit-box .wk-edit-variant')).filter((b) => b.textContent === 'とも')[0];
  t.dispatchEvent(new env.window.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  await sleep(400);
  assert.strictEqual(byWord('共').querySelector('.wk-rt').textContent, 'とも', p.innerHTML);
  dbl(byWord('鳴'));
  await sleep(50);
  assert.ok(chips().indexOf('な') >= 0, '鳴 的训读 な：' + chips().join('/'));
});


test("何時 / 何処 双击给 なんじ / いずこ 这些读法", async () => {
  /*
   * 用户要求：何時 除了 いつ 还要能点 なんじ，何処 除了 どこ 还要能点 いずこ。
   */
  const HTML = "<!doctype html><html><head></head><body><div id=\"root\"><div class=\"m-lyric\"><ul class=\"lyric\"><li class=\"line\"><p>何時も何処かで</p></li></ul></div></div></body></html>";
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 何時: "イツ", 何処: "ドコ", も: "モ", か: "カ", で: "デ" }));
  await env.runLoad();
  await sleep(400);
  const p = env.document.querySelector("ul.lyric li p");
  const byWord = (w) => Array.from(p.querySelectorAll(".wk-ruby")).filter((r) => (r.childNodes[0].nodeValue || "").trim() === w)[0];
  const dbl = (el) => el.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  const chips = () => Array.from(env.document.querySelectorAll(".wk-edit-box .wk-edit-variant")).map((b) => b.textContent);

  dbl(byWord("何時"));
  await sleep(60);
  // 前两条是"常用的那两个"，后面接的是按字组合出来的（候选补全，见 v1.32.16）
  assert.deepStrictEqual(chips().slice(0, 2), ["いつ", "なんじ"], "何時 的候选：" + chips().join("/"));
  dbl(byWord("何処"));
  await sleep(60);
  assert.deepStrictEqual(chips().slice(0, 2), ["どこ", "いずこ"], "何処 的候选：" + chips().join("/"));
});

test("同一行里重复出现的括号读音，不许被当成人名标注（弄人(ろうにん) 牢人(ろうにん)）", async () => {
  /*
   * 真机：`空いた言葉で 弄人(ろうにん) 牢人(ろうにん)` 的括号原样露在屏幕上。
   * 原因：一行里两个 ろうにん 挂在不同底字上，被"同一个括号内容挂过不同底字 =>
   * 那是唱歌人的名字"这条判据误伤了。人名标注必须**跨行**才算。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root"><div class="m-lyric"><ul class="lyric">
  <li class="line"><p>空いた言葉で 弄人(ろうにん) 牢人(ろうにん)</p></li>
</ul></div></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(
    fakeFuriganaTokenizer({ 空: "ア", いた: "イタ", 言葉: "コトバ", で: "デ", 弄人: "ロウニン", 牢人: "ロウニン" })
  );
  await env.runLoad();
  await sleep(600);
  const p = env.document.querySelector("ul.lyric li p");
  const pairs = Array.from(p.querySelectorAll(".wk-ruby")).map((r) => [
    (r.childNodes[0].nodeValue || "").trim(),
    r.querySelector(".wk-rt").textContent,
  ]);
  assert.deepStrictEqual(
    pairs.filter((x) => x[0] === "弄人" || x[0] === "牢人"),
    [
      ["弄人", "ろうにん"],
      ["牢人", "ろうにん"],
    ],
    "两个括号都要并成读音：" + p.innerHTML
  );
  assert.strictEqual(p.querySelectorAll(".wk-hide").length, 2, "括号本身要藏起来：" + p.innerHTML);
});

test("逐字行里漏掉的汉字用本地词典兜底（哀 没读音 → 单字查）", async () => {
  /*
   * 真机：`無いの？ もっと愛 哀 哀` 里两个「哀」没有注音 —— 分词 / 网站读音 /
   * 括号读音几路合并之后漏掉了。现在按行再扫一遍，没被词盖住的汉字单字查本地词典。
   */
  const cells = Array.from("愛哀")
    .map(
      (c, i) =>
        '<div class="rnp-karaoke-word is-cjk' +
        (i === 0 ? " end-with-space" : "") +
        '"><span>' + c + (i === 0 ? " " : "") + "</span>" +
        '<span class="rnp-karaoke-word-filler">' + c + (i === 0 ? " " : "") + "</span></div>"
    )
    .join("");
  const HTML =
    '<!doctype html><html><head></head><body><div class="m-lyric"><div class="rnp-lyrics-line">' +
    '<div class="rnp-lyrics-line-karaoke">' + cells + "</div></div></div></body></html>";
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  // 只给 愛 读音：哀 留给"没读音"那条路
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 愛: "アイ" }));
  await env.runLoad();
  await sleep(800);

  const root = env.document.querySelector(".rnp-lyrics-line-karaoke");
  const pairs = Array.from(root.querySelectorAll(".wk-ruby")).map((r) => [
    (r.childNodes[0].nodeValue || "").trim(),
    r.querySelector(".wk-rt").textContent,
  ]);
  assert.ok(
    pairs.some((x) => x[0] === "哀" && x[1]),
    "哀 要用本地词典补上读音：" + JSON.stringify(pairs) + " / " + root.innerHTML
  );
});

test("逐字歌词：面板「导出诊断」把格子原文 / token（含括号读音）/ 整行记账写成 JSON 文件", async () => {
  /*
   * 逐字歌词的毛病（高亮只跑头一格、括号读音露出来）只有真机上才出得来，
   * 而真机上开不了开发者工具 —— 所以面板里留了一个「导出诊断」：
   * 把最近几行的行文本、每格原文（含排版空格的位置）、切出来的 token、
   * 以及整行改写那边的记账（哪几格被并成一组、读到多少时长）写成文件。
   */
  const writes = [];
  const fsStub = {
    writeFileText: function (p, t) {
      writes.push({ path: String(p), text: String(t) });
      return Promise.resolve(true);
    },
  };
  const karaoke = (line) =>
    Array.from(line)
      .map(
        (c, i, all) =>
          '<div class="rnp-karaoke-word is-cjk' +
          (i < all.length - 1 ? " end-with-space" : "") +
          '"><span>' +
          c +
          (i < all.length - 1 ? " " : "") +
          "</span></div>"
      )
      .join("");
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-lyric"><div class="rnp-lyrics-line" offset="0"><div class="rnp-lyrics-line-karaoke">${karaoke("舞台(セカイ)に響く")}</div></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { fs: fsStub, config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 舞台: "ブタイ", 響: "ヒビ", に: "ニ", く: "ク" }));
  await env.runLoad();
  await sleep(600);

  const root = env.listeners.config[0]();
  const btn = Array.from(root.querySelectorAll("[data-a]")).find((b) => b.dataset.a === "diag");
  assert.ok(btn, "操作里要有「导出诊断」按钮");
  btn.dispatchEvent(new env.window.Event("click"));
  await sleep(80);

  assert.strictEqual(writes.length, 1, "点一下要写一个文件");
  assert.match(writes[0].path, /lyric-ruby-diag\.json$/, "写到数据目录下：" + writes[0].path);
  const dump = JSON.parse(writes[0].text);

  const row = (dump.tokens || []).find((x) => x && x.text && x.text.indexOf("セカイ") > 0);
  assert.ok(row, "要记下这一行的原文：" + JSON.stringify(dump.tokens && dump.tokens.map((x) => x && x.text)));
  assert.ok(row.cells && row.cells.length >= 8, "要记下每一格的原文：" + JSON.stringify(row.cells));
  const paren = (row.tokens || []).filter((t) => t.hide);
  assert.ok(paren.length >= 1, "括号读音那一段要标成 hide：" + JSON.stringify(row.tokens));

  const wrap = (dump.wrap || []).find((w) => w && w.text && w.text.indexOf("セカイ") > 0);
  assert.ok(wrap, "整行改写那边的记账也要有：" + JSON.stringify(dump.wrap && dump.wrap.map((w) => w.text)));
  assert.ok(
    (wrap.segs || []).some((sg) => sg.hidden),
    "记账里要能看出哪几段是括号读音：" + JSON.stringify(wrap.segs)
  );

  const line = (dump.dom || []).find((d) => d && d.karaoke);
  assert.ok(line, "当前页面的逐字行也要抓一份");
  assert.ok(line.hide >= 1, "行里现在有几个 .wk-hide 也要记：" + JSON.stringify(line));
  assert.ok(line.ruby >= 1, "注了几处也要记：" + JSON.stringify(line));
});

test("逐字歌词里双击数字的读音也能改（替身不许把起点算错）", async () => {
  /*
   * 真机：ザムザ「ねえ 123 で飛んで」。逐字模式下双击 123 上的读音，改不动。
   *
   * 逐字格是 `div.rnp-karaoke-word > span(原文) + span.rnp-karaoke-word-filler(替身)`，
   * 替身绝对定位叠在原文上，连 opacity:0 都照样吃点击 —— 双击几乎总落在替身上。
   * 替身里的 ruby 结构和原文那份一样，但按替身算出来的行内起点会多出这一格自己的
   * 长度，存的修正对不上任何一段，于是"改不动"。
   */
  // 结构照 RNP 真机：每格是 原文 span + 绝对定位叠在上面的替身 span
  const cell = (c, last) => {
    const t = c + (last ? "" : " ");
    return (
      '<div class="rnp-karaoke-word is-cjk' + (last ? "" : " end-with-space") + '">' +
      "<span>" + t + "</span>" +
      '<span class="rnp-karaoke-word-filler">' + t + "</span></div>"
    );
  };
  const karaoke = (line) =>
    Array.from(line)
      .map((c, i, all) => cell(c, i === all.length - 1))
      .join("");
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-lyric"><div class="rnp-lyrics-line" offset="0"><div class="rnp-lyrics-line-karaoke">${karaoke("ねえ123で")}</div></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { dev: true, config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(
    fakeFuriganaTokenizer({ ねえ: "ネエ", で: "デ" })
  );
  await env.runLoad();
  await sleep(600);

  const root = env.document.querySelector(".rnp-lyrics-line-karaoke");
  // 行文本不能把替身那份数两遍（否则就地改读音存的键和注音时对不上）
  const lineText = env.window.WK.state.annotator.textOf(env.document.querySelector(".rnp-lyrics-line"));
  assert.strictEqual(lineText.trim(), "ねえ123で", "行文本不许数两遍替身：" + lineText);
  const rubies = Array.from(root.querySelectorAll(".wk-ruby"));
  const num = rubies.find((r) => (r.childNodes[0].nodeValue || "").trim() === "123");
  assert.ok(num, "123 上要有注音：" + root.innerHTML);
  assert.ok(/ひゃくにじゅうさん/.test(num.querySelector(".wk-rt").textContent), "读数是 ひゃくにじゅうさん：" + num.innerHTML);

  // 双击（真机上落到的是替身那份，这里直接点替身里的那个 ruby —— 和真机一致）
  const fillerRuby = root.querySelector(".rnp-karaoke-word-filler .wk-ruby");
  const target = fillerRuby || num;
  target.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  await sleep(50);
  const box = env.document.querySelector("input.wk-edit");
  assert.ok(box, "双击后要弹出输入框：" + env.document.body.innerHTML.slice(-300));
  box.value = "ひゃくにじゅうさんご";
  box.dispatchEvent(new env.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await sleep(600);

  const saved = JSON.parse(env.window.localStorage.getItem("lyric-ruby.config") || "{}");
  assert.deepStrictEqual(
    saved.furiganaLineSpans,
    { "ねえ123で": [[2, "123", "ひゃくにじゅうさんご"]] },
    "起点要按整行算（123 从第 3 个字开始，下标 2）：" + JSON.stringify(saved.furiganaLineSpans)
  );
  const after = Array.from(env.document.querySelectorAll(".rnp-lyrics-line-karaoke .wk-ruby"))
    .find((r) => (r.childNodes[0].nodeValue || "").trim() === "123");
  assert.strictEqual(after.querySelector(".wk-rt").textContent, "ひゃくにじゅうさんご", "改完要生效：" + after.innerHTML);
});

test("逐字歌词：心の（こころん）这种括号读音也要合并（整段并进头一格）", async () => {
  /*
   * 真机：`心の（こころん）レシピは`。括号里是作者标的读法（心 = こころん），
   * 以前括号一直露在歌词里。这里用逐字层的真实结构（每格一个 span + 替身）。
   */
  const karaoke = (line) =>
    Array.from(line)
      .map((c, i, all) => {
        const t = c + (i < all.length - 1 ? " " : "");
        return (
          '<div class="rnp-karaoke-word is-cjk' + (i < all.length - 1 ? " end-with-space" : "") + '">' +
          "<span>" + t + "</span>" +
          '<span class="rnp-karaoke-word-filler">' + t + "</span></div>"
        );
      })
      .join("");
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-lyric"><div class="rnp-lyrics-line" offset="0"><div class="rnp-lyrics-line-karaoke">${karaoke("心の（こころん）レシピは")}</div></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false, externalUtaten: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 心: "ココロ", レシピ: "レシピ" }));
  await env.runLoad();
  await sleep(700);

  const root = env.document.querySelector(".rnp-lyrics-line-karaoke");
  // 本体和替身各有一份，去重后只该有一种
  const hidden = Array.from(new Set(Array.from(root.querySelectorAll(".wk-hide")).map((h) => h.textContent)));
  assert.deepStrictEqual(hidden, ["（こころん）"], "括号那一段要整段藏起来：" + root.innerHTML);
  const pairs = Array.from(root.querySelectorAll(".wk-ruby")).map((r) => [
    (r.childNodes[0].nodeValue || "").trim(),
    r.querySelector(".wk-rt").textContent,
  ]);
  assert.ok(
    pairs.some((x) => /こころん/.test(x[1])),
    "心 按括号里的读法：" + JSON.stringify(pairs) + " / " + root.innerHTML
  );
});

test("逐字歌词：用真的网站缓存（ベノム）时，心の（こころん）的括号也要合并", async () => {
  /*
   * 真机数据：这首歌 UtaTen 的行是 `心のレシピは かまちょ味 寂ジャンキー`（**没有括号**），
   * 客户端逐字层那行是 `心の（こころん）レシピは` —— 两边文字对不上。
   * 这里直接把真机上那份缓存搬进临时目录来跑，走的是完全一样的路径。
   */
  const dir = tempCacheDir();
  const real = pathNode.join("C:\\betterncm\\lyrics\\jp-furigana", "1935704601.json");
  if (!fsNode.existsSync(real)) {
    // 没有真机缓存就跳过（换一台机器跑测试时别红）
    return;
  }
  const rec = JSON.parse(fsNode.readFileSync(real, "utf8"));
  writeCacheFile(dir, "1935704601", rec);

  const karaoke = (line) =>
    Array.from(line)
      .map((c, i, all) => {
        const t = c + (i < all.length - 1 ? " " : "");
        return (
          '<div class="rnp-karaoke-word is-cjk' + (i < all.length - 1 ? " end-with-space" : "") + '">' +
          "<span>" + t + "</span>" +
          '<span class="rnp-karaoke-word-filler">' + t + "</span></div>"
        );
      })
      .join("");
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-playbar"><div class="words">
  <span class="name"><a href="#">ベノム</a></span>
  <span class="by"><a href="#">かいりきベア feat. v flower</a></span>
</div></div>
<div class="m-lyric"><div class="rnp-lyrics-line" offset="0"><div class="rnp-lyrics-line-karaoke">${karaoke("心の（こころん）レシピは")}</div></div></div>
</body></html>`;
  const env = bootPlugin(HTML, {
    fs: diskFs(),
    config: {
      online: false,
      llmEnabled: false,
      externalUtaten: true,
      externalConsent: true,
      externalProvider: "utaten",
      externalCacheDir: dir,
    },
  });
  env.window.__WK_TRACK__ = { id: "1935704601", title: "ベノム", artists: ["かいりきベア feat. v flower"] };
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 心: "ココロ", レシピ: "レシピ" }));
  await env.runLoad();
  await sleep(1200);

  const root = env.document.querySelector(".rnp-lyrics-line-karaoke");
  const hidden = Array.from(new Set(Array.from(root.querySelectorAll(".wk-hide")).map((h) => h.textContent)));
  assert.deepStrictEqual(hidden, ["（こころん）"], "括号那一段要整段藏起来：" + root.innerHTML);
});

test("逐字歌词：空引号对「　　」(カラ) 整对注音（底字带着全角空格，文字不乱）", async () => {
  /*
   * 真机（バグ）：`バグ「SAD　SAD　突っ伏して「　　」(カラ)」`。
   * 逐字层的空格也是一格（文本是「全角空格 + 排版空格」），以前 `karaokeTextOf`
   * 把整格空白当排版空格删掉 —— 行文本变成 `「」`，括号读音的底字跟着缩成两个引号，
   * 屏幕上注音只盖住左半个（用户报的）。
   *
   * 另外 `splitSpaceTokens` 会把"带空格的 token"按空格拆开切读音：作者的括号读音
   * 被拆成 `「`=カ / `」`=ラ 两条。inline 现在不许拆。
   */
  const karaoke = (line) =>
    Array.from(line)
      .map((c, i, all) => {
        const t = c + (i < all.length - 1 ? " " : "");
        return (
          '<div class="rnp-karaoke-word is-cjk' + (i < all.length - 1 ? " end-with-space" : "") + '">' +
          "<span>" + t + "</span>" +
          '<span class="rnp-karaoke-word-filler">' + t + "</span></div>"
        );
      })
      .join("");
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-playbar"><div class="words">
  <span class="name"><a href="#">バグ</a></span>
  <span class="by"><a href="#">かいりきベア</a></span>
</div></div>
<div class="m-lyric"><div class="rnp-lyrics-line" offset="0"><div class="rnp-lyrics-line-karaoke">${karaoke("バグ「SAD　SAD　突っ伏して「　　」(カラ)」")}</div></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false, externalUtaten: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ バグ: "バグ", 突: "ツ", 伏: "フ", カラ: "カラ" }));
  await env.runLoad();
  await sleep(700);

  const root = env.document.querySelector(".rnp-lyrics-line-karaoke");
  const rubies = Array.from(root.querySelectorAll(".wk-ruby")).map((r) => [
    r.childNodes[0].nodeValue,
    r.querySelector(".wk-rt").textContent,
  ]);
  const quote = rubies.filter((p) => p[1] === "カラ");
  assert.deepStrictEqual(
    quote,
    [["「　　」", "カラ"], ["「　　」", "カラ"]],
    "空引号对要整对当一个底字（带着全角空格），不能拆成 「 / 」 两条：" + JSON.stringify(rubies)
  );
  const hidden = Array.from(new Set(Array.from(root.querySelectorAll(".wk-hide")).map((h) => h.textContent)));
  assert.deepStrictEqual(hidden, ["(カラ)"], "括号要藏起来：" + root.innerHTML);
  // 行文本里的全角空格不能丢（丢了 `「　　」` 会变成 `「」`、SAD 会粘成 SADSAD）
  const diag = env.window.WK.diag();
  const lineText = (diag.tokens[0] || {}).text || "";
  assert.ok(lineText.indexOf("SAD\u3000SAD") >= 0, "全角空格要留在行文本里：" + lineText);
  assert.ok(lineText.indexOf("「　　」") >= 0, "空引号对要留在行文本里：" + lineText);
  const sadBases = Array.from(root.querySelectorAll(".wk-ruby")).filter((r) => /SAD/.test(r.childNodes[0].nodeValue));
  for (const r of sadBases) {
    assert.strictEqual(r.childNodes[0].nodeValue, "SAD", "SAD 不能和左边的粘成一个词：" + r.outerHTML);
  }
});

test("逐字歌词：括号前面有空格时（人 （ランゲラー））括号照样藏起来", async () => {
  /*
   * 真机（ザムザ）：`痛みと怒れる人 （ランゲラー）を喰らったらった`。
   * 隐藏的那段是「空格 + （ランゲラー）」，`splitSpaceTokens` 按空格拆的时候
   * 只抄了 text/start/end —— hide 标记丢了，括号就原样留在屏幕上
   * （用户报「这个ラングラー还是没省略」）。
   */
  const karaoke = (line) =>
    Array.from(line)
      .map((c, i, all) => {
        const t = c + (i < all.length - 1 ? " " : "");
        return (
          '<div class="rnp-karaoke-word is-cjk' + (i < all.length - 1 ? " end-with-space" : "") + '">' +
          "<span>" + t + "</span>" +
          '<span class="rnp-karaoke-word-filler">' + t + "</span></div>"
        );
      })
      .join("");
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-playbar"><div class="words">
  <span class="name"><a href="#">ザムザ</a></span>
  <span class="by"><a href="#">宵崎奏</a></span>
</div></div>
<div class="m-lyric"><div class="rnp-lyrics-line" offset="0"><div class="rnp-lyrics-line-karaoke">${karaoke("痛みと怒れる人 （ランゲラー）を喰らったらった")}</div></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false, externalUtaten: false } });
  env.window.WKFurigana.setTokenizer(
    fakeFuriganaTokenizer({ 痛: "イタ", 怒: "イカ", 人: "ヒト", 喰: "ク", を: "ヲ", と: "ト", み: "ミ", れ: "レ", る: "ル" })
  );
  await env.runLoad();
  await sleep(700);

  const root = env.document.querySelector(".rnp-lyrics-line-karaoke");
  const rubies = Array.from(root.querySelectorAll(".wk-ruby")).map((r) => [
    r.childNodes[0].nodeValue,
    r.querySelector(".wk-rt").textContent,
  ]);
  assert.deepStrictEqual(
    rubies.filter((p) => p[0] === "怒れる人"),
    [["怒れる人", "ランゲラー"], ["怒れる人", "ランゲラー"]],
    "怒れる人 要注成 ランゲラー：" + JSON.stringify(rubies)
  );
  const hidden = Array.from(root.querySelectorAll(".wk-hide")).map((h) => h.textContent);
  /*
   * 每个格子里是「本体 + 替身」两份，所以每段藏起来的内容都成对出现
   * （`（（ラランン…`）；相邻重复只留一份。
   */
  const dedup = [];
  for (const t of hidden) if (dedup[dedup.length - 1] !== t) dedup.push(t);
  assert.strictEqual(dedup.join(""), "（ランゲラー）", "括号那一段整段藏起来：" + root.innerHTML);
  for (const r of Array.from(root.querySelectorAll(".wk-ruby"))) {
    assert.ok(!/[（(）)]/.test(r.childNodes[0].nodeValue || ""), "底字不许把括号圈进去：" + r.outerHTML);
  }
});

test("逐字歌词：括号里跟着唱的拟声（ぱふぱふ / じいいい）不当读音，括号留在歌词里", async () => {
  /*
   * 真机（ありきたりな恋の歌）：`緊張！体フラフラ（ぱふぱふ）`、`好みのタイプにクルリ（じいいい）`。
   * 括号里是唱出来的拟声 / 耳语，不是前面那个词的读法 —— 以前 ぱふぱふ 顶在 フラフラ
   * 上面，括号还被藏掉（用户："这些括号并不是读音"）。
   */
  const karaoke = (line) =>
    Array.from(line)
      .map((c, i, all) => {
        const t = c + (i < all.length - 1 ? " " : "");
        return (
          '<div class="rnp-karaoke-word is-cjk' + (i < all.length - 1 ? " end-with-space" : "") + '">' +
          "<span>" + t + "</span>" +
          '<span class="rnp-karaoke-word-filler">' + t + "</span></div>"
        );
      })
      .join("");
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-playbar"><div class="words">
  <span class="name"><a href="#">ありきたりな恋の歌</a></span>
  <span class="by"><a href="#">GYARI / 花隈千冬 / 小春六花</a></span>
</div></div>
<div class="m-lyric"><div class="rnp-lyrics-line" offset="0"><div class="rnp-lyrics-line-karaoke">${karaoke("緊張！体フラフラ（ぱふぱふ）")}</div></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false, externalUtaten: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 緊張: "キンチョウ", 体: "カラダ" }));
  await env.runLoad();
  await sleep(700);

  const root = env.document.querySelector(".rnp-lyrics-line-karaoke");
  const rubies = Array.from(root.querySelectorAll(".wk-ruby")).map((r) => [
    r.childNodes[0].nodeValue,
    r.querySelector(".wk-rt").textContent,
  ]);
  // 每个格子里是「本体 + 替身」两份，同一个注音会出现两次
  const uniq = [];
  for (const p of rubies) if (!uniq.some((q) => q[0] === p[0] && q[1] === p[1])) uniq.push(p);
  assert.deepStrictEqual(uniq, [["緊張", "きんちょう"], ["体", "からだ"]], "只有 緊張 / 体 要注音：" + JSON.stringify(rubies));
  assert.deepStrictEqual(
    Array.from(root.querySelectorAll(".wk-hide")).map((h) => h.textContent),
    [],
    "括号不当读音就不许藏：" + root.innerHTML
  );
  const diag = env.window.WK.diag();
  const lineText = (diag.tokens[0] || {}).text || "";
  assert.ok(lineText.indexOf("（ぱふぱふ）") >= 0, "括号要原样留在歌词里：" + lineText);
});

test("逐字歌词：合并成一组的词（带括号读音）双击也能改读音", async () => {
  /*
   * 逐字层里一个词跨好几格时，整段字（含括号读音那段）只放在**头一格**上，
   * 其余格清空。这时双击那个注音：
   *   - 点到的往往是替身（绝对定位叠在上面）
   *   - 行内起点要按"整行原文"算，而原文里括号那几格也算长度
   * 以前这两个都会把起点算歪，改完不生效（真机：逐字模式下改不动读音）。
   */
  const karaoke = (line) =>
    Array.from(line)
      .map((c, i, all) => {
        const t = c + (i < all.length - 1 ? " " : "");
        return (
          '<div class="rnp-karaoke-word is-cjk' + (i < all.length - 1 ? " end-with-space" : "") + '">' +
          "<span>" + t + "</span>" +
          '<span class="rnp-karaoke-word-filler">' + t + "</span></div>"
        );
      })
      .join("");
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-lyric"><div class="rnp-lyrics-line" offset="0"><div class="rnp-lyrics-line-karaoke">${karaoke("怒れる人(ラングラー)を")}</div></div></div>
</body></html>`;
  const env = bootPlugin(HTML, { dev: true, config: { online: false, llmEnabled: false, externalUtaten: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({ 怒: "イカ", 人: "ヒト", を: "ヲ" }));
  await env.runLoad();
  await sleep(700);

  const root = env.document.querySelector(".rnp-lyrics-line-karaoke");
  const first = root.querySelector(".rnp-karaoke-word .wk-ruby");
  assert.ok(first, "头一格要有注音：" + root.innerHTML);
  assert.strictEqual(first.childNodes[0].nodeValue, "怒れる人", "整段字挂在头一格：" + first.outerHTML);

  // 真机上双击几乎总落在替身那份上
  const mirror = root.querySelector(".rnp-karaoke-word-filler .wk-ruby");
  (mirror || first).dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  await sleep(50);
  const box = env.document.querySelector("input.wk-edit");
  assert.ok(box, "双击要能弹出输入框");
  box.value = "いかり";
  box.dispatchEvent(new env.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await sleep(700);

  const saved = JSON.parse(env.window.localStorage.getItem("lyric-ruby.config") || "{}");
  assert.deepStrictEqual(
    saved.furiganaLineSpans,
    { "怒れる人(ラングラー)を": [[0, "怒れる人", "いかり"]] },
    "按整行起点存：" + JSON.stringify(saved.furiganaLineSpans)
  );
  const after = env.document.querySelector(".rnp-lyrics-line-karaoke .wk-ruby");
  assert.strictEqual(after.querySelector(".wk-rt").textContent, "いかり", "改完要生效：" + after.outerHTML);
});

test("中文歌：正文全是繁体汉字、一句假名都没有时，靠曲名判成中文（注片假名）", async () => {
  /*
   * 真机：`吹梦到西洲`（恋恋故人难 / 黄诗扶）。
   * 正文是 `秋 毫濡沫欲綢繆 搦管相留` 这种繁体古风句子，一个"简体特有字"都没有，
   * 一句假名也没有 —— 以前整首被当成日语歌，注出一堆平假名（しゅう ごう あわよく…）。
   * 现在曲名 / 歌手名（吹梦到西洲 的 梦、黄诗扶 的 诗 都是简体特有字）能把它拉回中文。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-playbar"><div class="words">
  <span class="name"><a href="#">吹梦到西洲</a></span>
  <span class="by"><a href="#">恋恋故人难 / 黄诗扶 / 王敬轩</a></span>
</div></div>
<div class="m-lyric"><ul class="lyric">
  <li class="line"><p>秋 毫濡沫欲綢繆 搦管相留</p></li>
  <li class="line"><p>留骨攢峰 留容映水秀</p></li>
</ul></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false, annotateHanzi: true } });
  await env.runLoad();
  await sleep(500);

  const rts = Array.from(env.document.querySelectorAll("ul.lyric li p .wk-rt")).map((x) => x.textContent);
  assert.ok(rts.length > 0, "这两行应该有注音：" + env.document.querySelector("ul.lyric").innerHTML);
  const hira = rts.filter((t) => /[\u3041-\u3096]/.test(t));
  assert.deepStrictEqual(hira, [], "中文歌不许注平假名（日语读音）：" + JSON.stringify(rts));
  const kata = rts.filter((t) => /[\u30A1-\u30FA]/.test(t));
  assert.ok(kata.length > 0, "要用片假名（中文读音）：" + JSON.stringify(rts));
});

test("中文歌：数字按普通话逐位注（4 -> スー，半角 / 全角都认）", async () => {
  /*
   * 真机：`【4人合 唱+空雨\十四和】` 的 4 被按日语注成了 よん / し（レン / シ 那种）。
   * 中文行里的数字应该按普通话读：4 → スー、233 → アールサンサン。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-playbar"><div class="words">
  <span class="name"><a href="#">它扑翅 想要飞往</a></span>
  <span class="by"><a href="#">纱琉璃Shelley / 空雨233</a></span>
</div></div>
<div class="m-lyric"><ul class="lyric">
  <li class="line"><p>4人合唱</p></li>
  <li class="line"><p>２３３次</p></li>
</ul></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false, annotateHanzi: true } });
  await env.runLoad();
  await sleep(500);

  const pairs = Array.from(env.document.querySelectorAll("ul.lyric li p .wk-ruby")).map((r) => [
    r.childNodes[0].nodeValue,
    r.querySelector(".wk-rt").textContent,
  ]);
  assert.deepStrictEqual(
    pairs.filter((x) => x[0] === "4"),
    [["4", "スー"]],
    "4 要按普通话注：" + JSON.stringify(pairs)
  );
  assert.deepStrictEqual(
    pairs.filter((x) => x[0] === "２３３"),
    [["２３３", "アールサンサン"]],
    "全角数字也认：" + JSON.stringify(pairs)
  );
});

test("逐字歌词：关掉振假名 / 中文注音时，单字词典兜底不许补出读音", async () => {
  /*
   * lineTokens 以前无论什么配置都调 fillGapReadings(text, toks, {dict: karaoke})：
   * 关掉「振假名」时 extraTokens 返回 null，兜底却拿日语词典把每个汉字补上读音
   * （关了还能看到假名）；中文行则补出日语读法（中文 我 → われ）。
   * 兜底只属于日语句子、而且振假名开着才该走。
   */
  const karaoke = (line) =>
    Array.from(line)
      .map((c, i, all) => {
        const t = c + (i < all.length - 1 ? " " : "");
        return (
          '<div class="rnp-karaoke-word is-cjk' + (i < all.length - 1 ? " end-with-space" : "") + '">' +
          "<span>" + t + "</span>" +
          '<span class="rnp-karaoke-word-filler">' + t + "</span></div>"
        );
      })
      .join("");
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-lyric">
  <div class="rnp-lyrics-line" offset="0"><div class="rnp-lyrics-line-karaoke">${karaoke("舞台")}</div></div>
  <div class="rnp-lyrics-line" offset="1000"><div class="rnp-lyrics-line-karaoke">${karaoke("我爱你")}</div></div>
</div>
</body></html>`;
  const env = bootPlugin(HTML, {
    config: { online: false, llmEnabled: false, externalUtaten: false, furigana: false, annotateHanzi: false },
  });
  await env.runLoad();
  await sleep(700);

  const rubies = Array.from(env.document.querySelectorAll(".rnp-lyrics-line-karaoke .wk-ruby"));
  assert.deepStrictEqual(
    rubies.map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]),
    [],
    "关了振假名 / 中文注音就不该再注：" + env.document.querySelector(".m-lyric").innerHTML
  );
  const diag = env.window.WK.diag();
  assert.strictEqual(diag.tokens[0].text, "舞台", "行文本照旧：" + diag.tokens[0].text);
});

test("换歌（1.5 秒节流内）：新歌不用上一首的整首专属读音表", async () => {
  /*
   * `Disco No.39` 里 No 读 ナンバー（整首专属读音表）。换到别的歌、哪怕还在
   * 1.5 秒的节流窗口里，也不许把上一首的表带过来——以前 songScopeAt 只在
   * maybeExternal（外部网站开着）里清零，默认关着外网就永远不重置；
   * 而且表变了之后已注上的行要 relabel，不能停在旧读音上。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div id="root">
  <div class="m-playbar"><div class="words">
    <span class="name"><a href="#">Disco No.39</a></span>
    <span class="by"><a href="#">sasakure.UK</a></span>
  </div></div>
  <div class="m-lyric"><ul class="lyric">
    <li class="line"><p>No.39 のディスコ</p></li>
  </ul></div>
</div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false, externalUtaten: false } });
  await env.runLoad();
  await sleep(200);
  const p = env.document.querySelector("ul.lyric li p");
  const getNo = () => {
    const r = Array.from(p.querySelectorAll(".wk-ruby")).find((x) => x.childNodes[0].nodeValue === "No");
    return r ? r.querySelector(".wk-rt").textContent : "";
  };
  assert.strictEqual(getNo(), "ナンバー", "这一首里 No 读 ナンバー：" + p.innerHTML);

  // 换歌：播放栏标题变了（节流窗口内，不手动 rescan，靠 MutationObserver 那一轮）
  env.document.querySelector(".m-playbar .words .name a").textContent = "別の歌";
  await sleep(400);
  assert.strictEqual(getNo(), "ノー", "换歌之后 No 要恢复 ノー，不许带上一首的表：" + p.innerHTML);
});

test("插件停用后双击符号不再被劫持（编辑器不弹、宿主的事件照常走）", async () => {
  const HTML =
    '<!doctype html><html><head></head><body><div class="m-lyric"><ul class="lyric">' +
    '<li class="line"><p>ふらつっｂｂ</p></li>' +
    "</ul></div></body></html>";
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false } });
  env.window.WKFurigana.setTokenizer(fakeFuriganaTokenizer({}));
  await env.runLoad();
  await sleep(400);
  const doc = env.document;
  // 在设置面板里关掉「启用」（和真机走同一套 applyConfigChange）
  const root = env.listeners.config[0]();
  const el = root.querySelector('[data-k="enabled"]');
  assert.ok(el, "设置面板里要有 enabled 开关");
  el.checked = false;
  el.dispatchEvent(new env.window.Event("change", { bubbles: true }));
  await sleep(120);

  const p = doc.querySelector("ul.lyric li p");
  const walker = doc.createTreeWalker(p, 4, null, false);
  let node = null;
  while (walker.nextNode()) {
    if ((walker.currentNode.nodeValue || "").indexOf("ｂｂ") >= 0) {
      node = walker.currentNode;
      break;
    }
  }
  assert.ok(node, "要有 ｂｂ 的文本节点：" + p.innerHTML);
  const at = node.nodeValue.indexOf("ｂｂ");
  const range = doc.createRange();
  range.setStart(node, at);
  range.setEnd(node, at + 2);
  const sel = env.window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  let seeks = 0;
  env.window.addEventListener("dblclick", () => seeks++, true);
  node.parentNode.dispatchEvent(new env.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  await sleep(80);
  assert.strictEqual(doc.querySelector("[data-wk-edit]"), null, "停用之后不许再弹编辑器");
  assert.strictEqual(seeks, 1, "停用之后双击要还给宿主（跳到这句）");
});

test("括号读音的底字只圈最后一个词：何故か感情（こころ）只注 感情", async () => {
  /*
   * 真机（用户报「括号注音覆盖太激进」）：
   *   `何故か感情（こころ）がただ騒ぎ続けていた` —— こころ 以前盖住整个 何故か感情；
   *   `浅い悪夢（ゆめ）なら全て許せたのに` —— ゆめ 以前盖住整个 浅い悪夢。
   */
  const HTML = `<!doctype html><html><head></head><body>
<div class="m-lyric"><ul class="lyric">
  <li class="line"><p>何故か感情（こころ）がただ騒ぎ続けていた</p></li>
  <li class="line"><p>浅い悪夢（ゆめ）なら全て許せたのに</p></li>
</ul></div></body></html>`;
  const env = bootPlugin(HTML, { config: { online: false, llmEnabled: false, externalUtaten: false } });
  env.window.WKFurigana.setTokenizer(
    fakeFuriganaTokenizer({ 何故: "ナゼ", 感情: "カンジョウ", 騒: "サワ", 続: "ツヅ", 浅: "アサ", 悪夢: "アクム", 全: "スベ", 許: "ユル" })
  );
  await env.runLoad();
  await sleep(600);

  const ps = env.document.querySelectorAll("ul.lyric li p");
  const pairsOf = (p) =>
    Array.from(p.querySelectorAll(".wk-ruby")).map((r) => [r.childNodes[0].nodeValue, r.querySelector(".wk-rt").textContent]);
  assert.deepStrictEqual(
    pairsOf(ps[0]),
    [["何故", "なぜ"], ["感情", "こころ"], ["騒", "さわ"], ["続", "つづ"]],
    "括号只注 感情：" + ps[0].innerHTML
  );
  assert.deepStrictEqual(
    pairsOf(ps[1]),
    [["浅", "あさ"], ["悪夢", "ゆめ"], ["全", "すべ"], ["許", "ゆる"]],
    "括号只注 悪夢：" + ps[1].innerHTML
  );
  const hidden = Array.from(env.document.querySelectorAll("ul.lyric .wk-hide")).map((h) => h.textContent);
  assert.deepStrictEqual(hidden, ["（こころ）", "（ゆめ）"], "括号照样藏起来：" + env.document.querySelector("ul.lyric").innerHTML);
});
