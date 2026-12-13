// Copies the setup prompt on the homepage. No dependencies, no network, no eval.
(function () {
  var button = document.getElementById("copy-prompt");
  var source = document.querySelector(".prompt-text");
  var status = document.getElementById("copy-status");
  if (!button || !source) return;
  var timer = 0;

  function fallbackCopy(text) {
    var area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "0";
    area.style.left = "-9999px";
    document.body.appendChild(area);
    area.select();
    var ok = false;
    try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
    document.body.removeChild(area);
    return ok;
  }

  function copy(text) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return fallbackCopy(text); });
    }
    return Promise.resolve(fallbackCopy(text));
  }

  function done() {
    button.setAttribute("data-copied", "");
    button.setAttribute("aria-label", "Copied");
    if (status) status.textContent = "Copied";
    window.clearTimeout(timer);
    timer = window.setTimeout(function () {
      button.removeAttribute("data-copied");
      button.setAttribute("aria-label", "Copy prompt");
      if (status) status.textContent = "";
    }, 1500);
  }

  button.addEventListener("click", function () {
    copy(source.textContent || "").then(function (ok) { if (ok) done(); }, function () {});
  });
})();
