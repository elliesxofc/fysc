// Profile picture fallback for the pages that don't have their own.
// When a channel's picture doesn't load, this asks the FYSC server for it
// (/avatar/<channel id>: your own picture -> YouTube -> the YouTube page -> banner.yt -> unavatar.io
//  -> the saved copy -> the default picture).
// If even the server can't answer, it shows a faceless grey person.
(function () {
  var LAST = 'data:image/svg+xml,' + encodeURIComponent(
    "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 128 128'>" +
    "<rect width='128' height='128' fill='#9aa0a6'/>" +
    "<circle cx='64' cy='50' r='24' fill='#e8eaed'/>" +
    "<path d='M18 128c3-28 22-44 46-44s43 16 46 44z' fill='#e8eaed'/></svg>");
  var AVATAR_SRC = /yt3\.|ggpht\.com|googleusercontent\.com|banner\.yt|vecteezy\.com|\/avatar\//;

  // the channel id: from data-cid, or an id like "UC..." / "imgUC..." on the picture or a parent
  function cidOf(img) {
    for (var el = img; el && el.getAttribute; el = el.parentElement) {
      var m = /(UC[\w-]{22})$/.exec(el.getAttribute('data-cid') || el.id || '');
      if (m) return m[1];
    }
    return null;
  }

  document.addEventListener('error', function (ev) {
    var img = ev.target;
    if (!img || img.tagName !== 'IMG') return;
    var cid = cidOf(img);
    if (!cid && img.id !== 'cimage' && !AVATAR_SRC.test(img.getAttribute('src') || '')) return;  // not a channel picture
    var step = Number(img.getAttribute('data-avatar-step') || 0);
    img.setAttribute('data-avatar-step', step + 1);
    if (step === 0) img.src = cid ? '/avatar/' + cid : '/avatar/default';
    else if (step === 1) img.src = LAST;
  }, true);
})();
