/*
 * 最先执行的环境自检。必须写成最老的 ES5：它的用途就是在内核太旧、后面几个文件根本解析不了的时候，
 * 给用户一句人话，而不是白屏。（CSP 禁止 eval / new Function，所以只能查对象在不在，不能试语法。）
 */
(function () {
  var missing = [];
  if (typeof Promise === "undefined") missing.push("Promise");
  if (typeof fetch !== "function") missing.push("fetch");
  if (typeof BigInt === "undefined") missing.push("BigInt");
  if (!Object.assign) missing.push("Object.assign");
  if (!Array.prototype.includes) missing.push("Array.includes");
  if (!String.prototype.padStart) missing.push("String.padStart");
  if (typeof Map === "undefined" || typeof Set === "undefined") missing.push("Map/Set");
  if (!window.Uint32Array || !window.crypto || !window.crypto.getRandomValues) missing.push("crypto.getRandomValues");
  if (!missing.length) return;

  var show = function () {
    var box = document.createElement("div");
    box.className = "bootfail";
    box.innerHTML =
      "<b>手机系统内核太旧，这个应用跑不起来。</b>" +
      "<p>缺：" + missing.join("、") + "</p>" +
      "<p>请在应用商店里更新「Android System WebView」和系统浏览器（或者直接更新手机系统），然后重新打开。</p>";
    (document.body || document.documentElement).appendChild(box);
  };
  if (document.body) show();
  else document.addEventListener("DOMContentLoaded", show);
})();
