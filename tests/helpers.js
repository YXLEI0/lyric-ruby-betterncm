/*
 * 测试用的小工具：把 src/core/*.js 按 manifest 的顺序「注入」进 jsdom 窗口，
 * 模拟 BetterNCM 的 <script> 加载方式。核心模块都是 UMD，浏览器分支挂在
 * globalThis 上，注入完就能从 window 上取到 WK*。
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { JSDOM } = require("jsdom");
const { after } = require("node:test");

const ROOT = path.join(__dirname, "..");
const SRC = path.join(ROOT, "src");

/**
 * 按 manifest 顺序注入的核心模块。
 *
 * 以前是手抄的一份清单（加文件时要记得两处都改）：manifest 里加了新模块而这里没加，
 * 单测就注入不到它；这里加了而 manifest 没加，又会掩盖注入顺序的错。现在直接从
 * manifest 读：只取 Main 的注入项，跳过 vendor/ 和 main.js（那几份测试各自按需加载）。
 */
function coreFilesFromManifest() {
  const manifest = JSON.parse(fs.readFileSync(path.join(SRC, "manifest.json"), "utf8"));
  const list = (manifest.injects && manifest.injects.Main) || [];
  return list
    .map((it) => (it && typeof it.file === "string" ? it.file : ""))
    .filter((f) => f && f.indexOf("vendor/") !== 0 && f !== "main.js");
}
const CORE_FILES = coreFilesFromManifest();

/** 第三方底座（按需注入：只有振假名的测试需要） */
const VENDOR_FILES = ["vendor/furigana.js"];
const VENDOR_KUROMOJI = "vendor/kuromoji.js";

/**
 * jsdom 的窗口里会有 setInterval / MutationObserver，不关掉进程就不退出。
 * 在 node:test 里注册 after 钩子，测试结束自动关。
 */
function autoClose(window) {
  try {
    after(() => {
      try {
        window.close();
      } catch (e) {
        /* 已经关了 */
      }
    });
  } catch (e) {
    // 不在 node:test 上下文里（例如被脚本直接 require）就跳过
  }
}

/** 按顺序注入任意 src/ 下的模块（files 换掉就是另一套清单） */
function loadScripts(dom, files) {
  for (const f of files) {
    const base = f.indexOf("vendor/") === 0 ? ROOT : SRC;
    const code = fs.readFileSync(path.join(base, f), "utf8");
    vm.runInContext(code, dom.getInternalVMContext(), { filename: f });
  }
}

/** 按顺序注入核心模块，返回 { dom, window, WK* } */
function loadCore(html, options) {
  options = options || {};
  const dom = new JSDOM(html || "<!doctype html><html><head></head><body></body></html>", {
    runScripts: "outside-only",
    pretendToBeVisual: true,
    // 必须有真实 origin：默认的 about:blank 是 opaque origin，
    // jsdom 会拒绝 localStorage（"not available for opaque origins"），
    // 那样在线校正缓存的读写就测不到了。
    url: options.url || "https://music.163.com/",
  });
  const window = dom.window;
  autoClose(window);

  loadScripts(dom, options.files || CORE_FILES);

  const out = {
    dom,
    window,
    document: window.document,
    WKMatcher: window.WKMatcher,
    WKDict: window.WKDict,
    WKReading: window.WKReading,
    WKLoan: window.WKLoan,
    WKLangs: window.WKLangs,
    WKCorrect: window.WKCorrect,
    WKLLM: window.WKLLM,
    WKLearn: window.WKLearn,
    WKAnnotate: window.WKAnnotate,
  };

  if (options.reader !== false) {
    out.reader = out.WKReading.createReader({ dict: out.WKDict.words });
  }
  return out;
}

/** 建一个可用的 annotator（读音只走离线：词典 -> 罗马音 -> 规则） */
function makeAnnotator(ctx, opts) {
  opts = opts || {};
  const reader = opts.reader || ctx.reader;
  // opts.annotator 里可以塞任意 createAnnotator 选项（motionWindowMs / churnBaseMs 这类排障旋钮）
  return ctx.WKAnnotate.createAnnotator(
    Object.assign({}, opts.annotator || {}, {
      document: ctx.document,
      lookup: function (word) {
        const r = reader ? reader.read(word) : null;
        return r && r.kana ? r.kana : null;
      },
      annotateAll: opts.annotateAll !== false,
      log: opts.log || function () {},
    })
  );
}

/** 把 jsdom 的 ruby 支持探针固定住，免得测试结果依赖布局引擎 */
function forceRubyLayout(ctx, supported) {
  // jsdom 没有布局引擎，getBoundingClientRect 全返回 0，探针必然判成「不支持」。
  // annotate.js 认这个开关，方便分别测 ruby 分支和降级分支。
  ctx.window.__WK_FORCE_RUBY__ = supported;
}

module.exports = { loadCore, makeAnnotator, forceRubyLayout, loadScripts, SRC, ROOT, CORE_FILES, VENDOR_FILES, VENDOR_KUROMOJI };
