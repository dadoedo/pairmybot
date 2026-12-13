// Copies the setup prompt on the homepage. No dependencies, no network, no eval.
(function () {
  var button = document.getElementById("copy-prompt");
  var source = document.querySelector(".prompt-text");
  var note = document.querySelector(".prompt-note");
  var status = document.getElementById("copy-status");
  if (!button || !source) return;
  var iconTimer = 0;
  var noteTimer = 0;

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

  // Only called after a successful copy; a failed copy shows nothing. Every call restarts both timers.
  function done() {
    window.clearTimeout(iconTimer);
    window.clearTimeout(noteTimer);
    button.setAttribute("data-copied", "");
    button.setAttribute("aria-label", "Copied");
    if (note) note.classList.add("show");
    if (status && note) status.textContent = note.textContent;
    iconTimer = window.setTimeout(function () {
      button.removeAttribute("data-copied");
      button.setAttribute("aria-label", "Copy prompt");
    }, 1500);
    noteTimer = window.setTimeout(function () {
      if (note) note.classList.remove("show");
      if (status) status.textContent = "";
    }, 3000);
  }

  button.addEventListener("click", function () {
    copy(source.textContent || "").then(function (ok) { if (ok) done(); }, function () {});
  });
})();
