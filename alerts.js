/* Follow-alert matching, shared by the service worker (importScripts) and the tests.
 * tokenize() must stay identical to shared/src/text.ts; server/test/alerts.test.ts checks that.
 * Runs on the device only: it reads the published search index and the reader's own follows.
 */
(function (root) {
  var STOP = new Set(
    ('a an the and or but of to in on at for by with from as is are was were be been being it its this that these those he she they them his her their we you your our i me my ' +
      'live updates update watch video says said say after amid over news latest today breaking report exclusive explained know things need here how what why when where who which ' +
      'will would could should may might can has have had do does did not no yes into out up down about more than also just new one two three first last big top best ' +
      'vs via per').split(/\s+/),
  );
  var PREFIX = /^(live|watch|explained|breaking|opinion|analysis|exclusive|in pictures|video|update|updated)\s*[:|\-–—]\s*/i;

  function tokenize(title) {
    var t = String(title)
      .normalize('NFKC')
      .toLowerCase()
      .replace(PREFIX, '')
      .replace(/[’'‘]s\b/g, '')
      .replace(/[^\p{L}\p{N}\s]+/gu, ' ');
    var out = [];
    var words = t.split(/\s+/);
    for (var i = 0; i < words.length; i++) {
      var w = words[i];
      if (!w || STOP.has(w)) continue;
      if (w.length > 6 && w.endsWith('ing')) w = w.slice(0, -3);
      else if (w.length > 6 && w.endsWith('ed')) w = w.slice(0, -2);
      else if (w.length > 4 && w.endsWith('ies')) w = w.slice(0, -3) + 'y';
      else if (w.length > 4 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);
      if (w.length > 1 || /\d/.test(w)) out.push(w);
    }
    return out;
  }

  /** Same rule as the For you page: every topic word appears (or starts a headline word, for words of 4+ letters). */
  function matchesTopic(toks, topic) {
    return (
      topic.length > 0 &&
      topic.every(function (t) {
        return toks.some(function (w) {
          return w === t || (t.length >= 4 && w.startsWith(t));
        });
      })
    );
  }

  /**
   * Index rows ([id, title, source, url, publishedAt, section]) that match the follows and were published after
   * `since` (epoch ms), excluding ids in `skip`. Each result carries the reason it matched.
   */
  function matchRows(rows, follows, since, skip) {
    var topics = [];
    var sources = new Set();
    var sections = new Set();
    for (var i = 0; i < follows.length; i++) {
      var f = follows[i];
      if (f.kind === 'topic') topics.push({ label: f.value, toks: tokenize(f.value) });
      else if (f.kind === 'source') sources.add(f.value);
      else if (f.kind === 'section') sections.add(f.value);
    }
    var out = [];
    for (var j = 0; j < rows.length; j++) {
      var r = rows[j];
      if (skip && skip.has(r[0])) continue;
      var t = Date.parse(r[4]);
      if (!(t > since)) continue;
      var reason = null;
      if (sources.has(r[2])) reason = r[2];
      else if (sections.has(r[5])) reason = r[5];
      else if (topics.length) {
        var toks = tokenize(r[1]);
        for (var k = 0; k < topics.length; k++)
          if (matchesTopic(toks, topics[k].toks)) {
            reason = topics[k].label;
            break;
          }
      }
      if (reason) out.push({ id: r[0], title: r[1], source: r[2], url: r[3], publishedAt: r[4], reason: reason });
    }
    out.sort(function (a, b) {
      return Date.parse(b.publishedAt) - Date.parse(a.publishedAt);
    });
    return out;
  }

  root.PulseAlerts = { tokenize: tokenize, matchesTopic: matchesTopic, matchRows: matchRows };
})(typeof self !== 'undefined' ? self : globalThis);
