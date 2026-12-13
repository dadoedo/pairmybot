// Copies the setup prompt on the homepage. No dependencies, no network, no eval.
(function () {
  var button = document.getElementById("copy-prompt");
  var source = document.querySelector(".prompt-text");
  var alt = document.querySelector(".prompt-alt");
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

  // Only called after a successful copy; a failed copy changes nothing. Every call restarts the timer.
  // While data-copied is set, CSS swaps the sentence for its replacement and the icon for a checkmark.
  function done() {
    window.clearTimeout(timer);
    button.setAttribute("data-copied", "");
    button.setAttribute("aria-label", "Copied");
    if (status && alt) status.textContent = alt.textContent;
    timer = window.setTimeout(function () {
      button.removeAttribute("data-copied");
      button.setAttribute("aria-label", "Copy prompt");
      if (status) status.textContent = "";
    }, 2500);
  }

  button.addEventListener("click", function () {
    copy(source.textContent || "").then(function (ok) { if (ok) done(); }, function () {});
  });
})();
