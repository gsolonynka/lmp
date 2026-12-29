/*
 * UA Онлайн — плагін для Lampa (Android TV)
 *
 * Додає кнопку "UA Онлайн" на картку фільму/серіалу:
 *   пошук на кількох українських сайтах -> (сезон) -> озвучка -> серія -> плеєр Lampa.
 *
 * Джерела (структуру перевірено 2026-12-29):
 *   AniTube (anitube.in.ua)
 *     пошук:    POST /index.php?do=search  do=search&subaction=search&story=...
 *               article.short > a.short-title[href], h2 ("Назва (1 сезон)"), .short-cat ("2023 · 28 сер. · ★ 9.6")
 *     сторінка: .playlists-ajax[data-news_id][data-xfname], var dle_login_hash = '...'
 *     плейлист: GET /engine/ajax/playlists.php?news_id=&xfield=&user_hash=  (потрібен Referer сторінки)
 *               JSON {success, response: html}; ієрархія .playlists-lists li[data-id] (0_0 -> 0_0_0 -> 0_0_0_0),
 *               серії .playlists-videos li[data-file][data-id]
 *   UAKino (uakino.best) — на ТВ зазвичай блокується Cloudflare (HTTP 403)
 *     пошук:    як у DLE, .movie-item > a.movie-title, .full-season, a[href*="/find/year/"]
 *     плейлист: /engine/ajax/playlists.php?news_id=&xfield=&time=  (X-Requested-With), li[data-file][data-voice]
 *     фільм:    iframe#pre-ashdivip
 *   Плеєр: підтримується лише ashdi.vip — new Playerjs({ file:'https://.../index.m3u8', subtitle:'[Укр]url,[Eng]url' })
 */
(function () {
  'use strict';

  if (window.uaonline_plugin_loaded) return;
  window.uaonline_plugin_loaded = true;

  var VERSION = '2.0';
  var UA = 'Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36';
  var PLAYABLE = /\/\/(www\.)?ashdi\.vip\//i;
  var net = new Lampa.Reguest();

  /* ================= helpers ================= */

  function abs(url, base) {
    if (!url) return '';
    url = url.trim();
    if (url.indexOf('//') === 0) return 'https:' + url;
    if (url.indexOf('/') === 0) return base + url;
    return url;
  }

  function parse(html) { return new DOMParser().parseFromString(html, 'text/html'); }

  function text(el) { return el ? (el.textContent || '').replace(/\s+/g, ' ').trim() : ''; }

  function isChallenge(html) {
    // увага: звичайні сторінки за Cloudflare теж містять "/cdn-cgi/challenge-platform/" — це не перевірка
    return typeof html === 'string' && /<title>\s*Just a moment|Performing security verification|window\._cf_chl_opt/i.test(html);
  }

  function get(url, ok, fail, opts) {
    opts = opts || {};
    var headers = { 'User-Agent': UA };
    if (opts.referer) headers.Referer = opts.referer;
    if (opts.ajax) headers['X-Requested-With'] = 'XMLHttpRequest';
    net.timeout(20000);
    net.native(url, function (res) {
      var body = typeof res === 'string' ? res : (res && typeof res === 'object' ? JSON.stringify(res) : String(res));
      if (isChallenge(body)) return fail('cloudflare');
      ok(body);
    }, function (a, c) {
      var body = (a && a.responseText) || '';
      var status = a && a.status;
      if (isChallenge(body) || status === 403 && /cloudflare/i.test(body)) return fail('cloudflare');
      fail('HTTP ' + (status === undefined ? '?' : status) + (c ? ' ' + c : ''));
    }, opts.post || false, { dataType: 'text', headers: headers });
  }

  function norm(s) {
    return (s || '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-яіїєґ0-9]/gi, '');
  }

  function yearOf(date) { return parseInt(((date || '') + '').slice(0, 4), 10) || 0; }

  function seasonOf(s) { return parseInt(((s || '').match(/(\d+)\s*сезон/i) || [])[1], 10) || 0; }

  // "Фрірен, що проводжає в останню путь (1 сезон)" -> "Фрірен, що проводжає в останню путь"
  function cleanTitle(s) {
    return (s || '').replace(/\s*[\(\[][^\)\]]*(сезон|частина|season)[^\)\]]*[\)\]]\s*/gi, ' ')
      .replace(/\s+\d+\s*сезон.*$/i, '').trim();
  }

  function queue(tasks, limit, done) {
    var i = 0, active = 0, finished = 0;
    if (!tasks.length) return done && done();
    function next() {
      while (active < limit && i < tasks.length) {
        active++;
        tasks[i++](function () {
          active--; finished++;
          if (finished === tasks.length) done && done();
          else next();
        });
      }
    }
    next();
  }

  /**
   * Розбір відповіді playlists.php (DLE) у список озвучок.
   * Повертає [ {name, episodes: [{title, url}]} ] лише з підтримуваними плеєрами.
   */
  function parsePlaylist(html, base) {
    var pl = parse(html);
    var labels = {};
    pl.querySelectorAll('.playlists-lists li[data-id]').forEach(function (li) {
      labels[li.getAttribute('data-id')] = text(li);
    });

    var order = [], map = {}, skipped = 0;
    pl.querySelectorAll('li[data-file]').forEach(function (li) {
      var file = abs(li.getAttribute('data-file'), base);
      if (!file) return;
      if (!PLAYABLE.test(file)) { skipped++; return; }

      var name = (li.getAttribute('data-voice') || '').trim();
      if (!name) {
        var id = li.getAttribute('data-id') || '';
        var parts = id.split('_'), path = [], suffix = '';
        for (var n = 2; n <= parts.length; n++) {
          var l = labels[parts.slice(0, n).join('_')];
          if (!l || /^пле[єе]р/i.test(l) || /^озвуч/i.test(l)) continue;
          if (/^субтитр/i.test(l)) { suffix = ' (субтитри)'; continue; }
          path.push(l);
        }
        name = (path.join(' · ') || 'Озвучка') + suffix;
      }
      if (!map[name]) { map[name] = []; order.push(name); }
      for (var i = 0; i < map[name].length; i++) if (map[name][i].url === file) return;
      map[name].push({ title: text(li) || ('Серія ' + (map[name].length + 1)), url: file });
    });

    var res = order.map(function (n) { return { name: n, episodes: map[n] }; });
    res.skipped = skipped;
    return res;
  }

  function findPlayerIframe(doc, base) {
    var iframe = null;
    doc.querySelectorAll('iframe[id^="pre-"]').forEach(function (f) {
      if (!iframe && f.id !== 'pre-trailer') iframe = f;
    });
    if (!iframe) iframe = doc.querySelector('iframe[src*="ashdi"]');
    return iframe ? abs(iframe.getAttribute('src') || iframe.getAttribute('data-src'), base) : '';
  }

  /* ================= sources ================= */

  var SOURCES = [];

  /* ---------- AniTube ---------- */
  SOURCES.push({
    id: 'anitube',
    name: 'AniTube',
    defBase: 'https://anitube.in.ua',

    search: function (query, ok, fail) {
      var base = this.base();
      get(base + '/index.php?do=search', function (html) {
        var doc = parse(html), res = [];
        doc.querySelectorAll('article.short').forEach(function (el) {
          var a = el.querySelector('a.short-title[href]');
          if (!a) return;
          var full = text(el.querySelector('h2')) || text(a);
          var meta = text(el.querySelector('.short-cat'));
          res.push({
            title: cleanTitle(full),
            full: full,
            url: abs(a.getAttribute('href'), base),
            year: parseInt((meta.match(/(19|20)\d{2}/) || [])[0], 10) || 0,
            season: seasonOf(full),
            info: meta.replace(/^(19|20)\d{2}\s*·\s*/, '')
          });
        });
        ok(res);
      }, fail, { post: 'do=search&subaction=search&story=' + encodeURIComponent(query), referer: base + '/' });
    },

    load: function (r, ok, fail) {
      var base = this.base();
      get(r.url, function (html) {
        var doc = parse(html);
        var ajax = doc.querySelector('.playlists-ajax[data-news_id]');
        var hash = (html.match(/dle_login_hash\s*=\s*['"]([a-f0-9]+)['"]/) || [])[1] || '';
        if (!ajax) {
          var src = findPlayerIframe(doc, base);
          if (src && PLAYABLE.test(src)) return ok({ type: 'single', url: src });
          return fail('плеєр не знайдено');
        }
        var url = base + '/engine/ajax/playlists.php?news_id=' + ajax.getAttribute('data-news_id') +
          '&xfield=' + (ajax.getAttribute('data-xfname') || 'playlist') + '&user_hash=' + hash;
        get(url, function (json) {
          var data = null;
          try { data = JSON.parse(json); } catch (e) { /* ignore */ }
          if (!data || !data.success || !data.response) return fail('плейлист: ' + ((data && data.message) || 'порожній'));
          var voices = parsePlaylist(data.response, base);
          if (!voices.length) return fail(voices.skipped ? 'немає серій з плеєром ashdi' : 'плейлист порожній');
          ok({ type: 'series', voices: voices });
        }, fail, { ajax: true, referer: r.url });
      }, fail, { referer: base + '/' });
    }
  });

  /* ---------- UAKino ---------- */
  SOURCES.push({
    id: 'uakino',
    name: 'UAKino',
    defBase: 'https://uakino.best',

    search: function (query, ok, fail) {
      var base = this.base();
      var self = this;
      function page(n, done, err) {
        get(base + '/index.php?do=search', function (html) {
          var doc = parse(html), res = [];
          doc.querySelectorAll('.movie-item').forEach(function (el) {
            var a = el.querySelector('a.movie-title');
            if (!a) return;
            var url = abs(a.getAttribute('href'), base);
            if (/\/news\//.test(url)) return;
            var seasonText = text(el.querySelector('.full-season'));
            var yearA = el.querySelector('a[href*="/find/year/"]');
            res.push({
              title: text(a),
              url: url,
              year: yearA ? parseInt(yearA.textContent, 10) || 0 : 0,
              season: seasonOf(seasonText) || parseInt((url.match(/-(\d+)-sezon/) || [])[1], 10) || 0,
              info: seasonText.replace(/^\d+\s*сезон\s*\/?\s*/i, '')
            });
          });
          done(res);
        }, err, { post: 'do=search&subaction=search&from_page=' + n + '&story=' + encodeURIComponent(query), referer: base + '/' });
      }
      page(1, function (p1) {
        if (p1.length < 10) return ok(p1);
        page(2, function (p2) { ok(p1.concat(p2)); }, function () { ok(p1); });
      }, fail);
    },

    load: function (r, ok, fail) {
      var base = this.base();
      get(r.url, function (html) {
        var doc = parse(html);
        var iframeSrc = findPlayerIframe(doc, base);
        var ajax = doc.querySelector('.playlists-ajax[data-news_id]');
        if (!ajax) {
          if (iframeSrc && PLAYABLE.test(iframeSrc)) return ok({ type: 'single', url: iframeSrc });
          return fail('плеєр не знайдено');
        }
        var url = base + '/engine/ajax/playlists.php?news_id=' + ajax.getAttribute('data-news_id') +
          '&xfield=' + (ajax.getAttribute('data-xfname') || 'playlist') + '&time=' + Date.now();
        get(url, function (json) {
          var data = null;
          try { data = JSON.parse(json); } catch (e) { /* ignore */ }
          var voices = data && data.success && data.response ? parsePlaylist(data.response, base) : [];
          if (voices.length) return ok({ type: 'series', voices: voices });
          if (iframeSrc && PLAYABLE.test(iframeSrc)) return ok({ type: 'single', url: iframeSrc });
          fail('плейлист порожній');
        }, fail, { ajax: true, referer: r.url });
      }, fail, { referer: base + '/' });
    }
  });

  SOURCES.forEach(function (s) {
    s.base = function () {
      return (Lampa.Storage.get('uaonline_base_' + s.id, s.defBase) || s.defBase).replace(/\/+$/, '');
    };
    s.enabled = function () {
      var v = Lampa.Storage.get('uaonline_on_' + s.id, true);
      return v !== false && v !== 'false';
    };
  });

  /* ================= player (ashdi) ================= */

  function extractStream(playerUrl, ok, fail) {
    get(playerUrl, function (html) {
      var res = parsePlayer(html);
      if (res) ok(res); else fail('посилання на відео не знайдено');
    }, fail, { referer: 'https://ashdi.vip/' });
  }

  function parsePlayer(html) {
    var arr = html.match(/file\s*:\s*'(\[[\s\S]*?\])'\s*[,}]/) || html.match(/file\s*:\s*"(\[[\s\S]*?\])"\s*[,}]/);
    if (arr) {
      try {
        var list = [];
        (function walk(items, prefix) {
          items.forEach(function (it) {
            var t = (prefix ? prefix + ' / ' : '') + (it.title || '');
            if (it.folder) walk(it.folder, t);
            else if (it.file) list.push({ title: t, url: bestUrl(it.file), subtitles: subs(it.subtitle) });
          });
        })(JSON.parse(arr[1]), '');
        if (list.length) return { playlist: list };
      } catch (e) { /* fallthrough */ }
    }
    var f = html.match(/file\s*:\s*(['"])(.+?)\1/);
    if (!f || !f[2]) return null;
    var s = html.match(/subtitle\s*:\s*(['"])(.*?)\1/);
    return { url: bestUrl(f[2]), subtitles: subs(s && s[2]) };
  }

  function bestUrl(file) {
    file = file.trim();
    if (file.charAt(0) !== '[') return abs(file.split(' or ')[0], '');
    var parts = file.split(/,(?=\[)/).map(function (p) { return p.replace(/^\[[^\]]*\]/, ''); });
    return abs(parts[parts.length - 1].split(' or ')[0], '');
  }

  function subs(str) {
    if (!str) return undefined;
    var list = str.split(/,(?=\[)|,(?=https?:)/).map(function (p) {
      var m = p.match(/^\[([^\]]*)\](.+)$/);
      return m ? { label: m[1], url: abs(m[2], '') } : { label: 'Субтитри', url: abs(p, '') };
    }).filter(function (s) { return s.url; });
    return list.length ? list : undefined;
  }

  /* ================= matching ================= */

  function match(results, movie) {
    var isSeries = !!(movie.name || movie.first_air_date);
    var titles = [movie.title, movie.name, movie.original_title, movie.original_name]
      .filter(Boolean).map(function (t) { return norm(cleanTitle(t)); });
    var y1 = yearOf(movie.release_date || movie.first_air_date);
    var y2 = yearOf(movie.last_air_date) || (isSeries ? 9999 : y1);

    return results.filter(function (r) {
      if (titles.indexOf(norm(r.title)) < 0) return false;
      if (!y1 || !r.year) return true;
      if (isSeries) return r.year >= y1 - 1 && r.year <= y2 + 1;
      return Math.abs(r.year - y1) <= 1;
    });
  }

  /* ================= UI ================= */

  function noty(msg) { Lampa.Noty.show(msg); }

  function errorText(e) {
    if (e === 'cloudflare') return 'сайт вимагає перевірку Cloudflare (заблоковано)';
    return e || 'помилка мережі';
  }

  function loading(on) {
    if (on) Lampa.Loading.start(function () { net.clear(); Lampa.Loading.stop(); });
    else Lampa.Loading.stop();
  }

  function back() { Lampa.Controller.toggle('full_start'); }

  function select(title, items, onSelect, onBack) {
    Lampa.Select.show({ title: title, items: items, onSelect: onSelect, onBack: onBack || back });
  }

  function pickFromPlayerPlaylist(title, list) {
    select(title, list.map(function (e, i) { return { title: e.title || ('Серія ' + (i + 1)), index: i }; }), function (a) {
      var pl = list.map(function (e) { return { title: e.title, url: e.url, subtitles: e.subtitles }; });
      Lampa.Player.play(pl[a.index]);
      Lampa.Player.playlist(pl);
    });
  }

  function playSingle(title, playerUrl) {
    loading(true);
    extractStream(playerUrl, function (res) {
      loading(false);
      if (res.playlist) return pickFromPlayerPlaylist(title, res.playlist);
      Lampa.Player.play({ title: title, url: res.url, subtitles: res.subtitles });
    }, function (e) { loading(false); noty('UA Онлайн: ' + errorText(e)); });
  }

  function playEpisode(showTitle, episodes, index) {
    loading(true);
    extractStream(episodes[index].url, function (res) {
      loading(false);
      if (res.playlist) return pickFromPlayerPlaylist(showTitle, res.playlist);

      var pl = episodes.map(function (e) { return { title: showTitle + ' — ' + e.title, url: '' }; });
      pl[index].url = res.url;
      pl[index].subtitles = res.subtitles;

      Lampa.Player.play(pl[index]);
      Lampa.Player.playlist(pl);

      // посилання інших серій — у фоні, починаючи з наступної
      var order = [];
      for (var i = index + 1; i < episodes.length; i++) order.push(i);
      for (var j = 0; j < index; j++) order.push(j);
      queue(order.map(function (k) {
        return function (done) {
          extractStream(episodes[k].url, function (r) {
            if (r.url) { pl[k].url = r.url; pl[k].subtitles = r.subtitles; }
            done();
          }, function () { done(); });
        };
      }), 3);
    }, function (e) { loading(false); noty('UA Онлайн: ' + errorText(e)); });
  }

  function openVoices(showTitle, voices, onBack) {
    function pickVoice(v) {
      select(v.name, v.episodes.map(function (e, i) { return { title: e.title, index: i }; }), function (a) {
        playEpisode(showTitle, v.episodes, a.index);
      }, voices.length > 1 ? function () { openVoices(showTitle, voices, onBack); } : onBack);
    }
    if (voices.length === 1) return pickVoice(voices[0]);
    select('Озвучка', voices.map(function (v) {
      return { title: v.name, subtitle: v.episodes.length + ' сер.', voice: v };
    }), function (a) { pickVoice(a.voice); }, onBack);
  }

  function openResult(r, onBack) {
    loading(true);
    r.source.load(r, function (info) {
      loading(false);
      var title = r.title + (r.season ? ' (' + r.season + ' сезон)' : '');
      if (info.type === 'single') return playSingle(title, info.url);
      openVoices(title, info.voices, onBack);
    }, function (e) { loading(false); noty(r.source.name + ': ' + errorText(e)); });
  }

  function resultItems(list, showSource) {
    return list.map(function (r) {
      return {
        title: (showSource ? '[' + r.source.name + '] ' : '') + r.title + (r.season ? ' — ' + r.season + ' сезон' : ''),
        subtitle: [r.year || '', r.info || ''].filter(Boolean).join(' · '),
        result: r
      };
    });
  }

  function showResults(title, list) {
    var multi = list.some(function (r) { return r.source !== list[0].source; });
    select(title, resultItems(list, multi), function (a) {
      openResult(a.result, function () { showResults(title, list); });
    });
  }

  function open(movie) {
    var title = movie.title || movie.name || '';
    var original = movie.original_title || movie.original_name || '';
    var queries = [title, original].filter(function (q, i, a) { return q && a.indexOf(q) === i; });
    var sources = SOURCES.filter(function (s) { return s.enabled(); });
    var all = [], seen = {}, errors = [];

    if (!sources.length) return noty('UA Онлайн: усі джерела вимкнено в налаштуваннях');

    var tasks = [];
    sources.forEach(function (s) {
      queries.forEach(function (q) {
        tasks.push(function (done) {
          s.search(q, function (list) {
            list.forEach(function (r) {
              if (seen[r.url]) return;
              seen[r.url] = true;
              r.source = s;
              all.push(r);
            });
            done();
          }, function (e) {
            var msg = s.name + ': ' + errorText(e);
            if (errors.indexOf(msg) < 0) errors.push(msg);
            done();
          });
        });
      });
    });

    loading(true);
    queue(tasks, 3, function () {
      loading(false);
      if (!all.length) {
        return noty('UA Онлайн ' + VERSION + ': нічого не знайдено' + (errors.length ? ' (' + errors.join('; ') + ')' : ''));
      }
      var found = match(all, movie);
      if (found.length) {
        found.sort(function (a, b) {
          return (SOURCES.indexOf(a.source) - SOURCES.indexOf(b.source)) || (a.season - b.season) || (a.year - b.year);
        });
        if (found.length === 1) return openResult(found[0], back);
        return showResults(title || original, found);
      }
      showResults('Результати: ' + (title || original), all);
    });
  }

  /* ================= settings ================= */

  try {
    if (Lampa.SettingsApi) {
      Lampa.SettingsApi.addComponent({
        component: 'uaonline',
        name: 'UA Онлайн',
        icon: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zm6 4v8l6-4-6-4z"/></svg>'
      });
      SOURCES.forEach(function (s) {
        Lampa.SettingsApi.addParam({
          component: 'uaonline',
          param: { name: 'uaonline_on_' + s.id, type: 'trigger', default: true },
          field: { name: s.name, description: 'Шукати на ' + s.defBase.replace('https://', '') }
        });
        Lampa.SettingsApi.addParam({
          component: 'uaonline',
          param: { name: 'uaonline_base_' + s.id, type: 'input', values: '', default: s.defBase, placeholder: s.defBase },
          field: { name: s.name + ': адреса', description: 'Змініть, якщо сайт переїхав на інше дзеркало' }
        });
      });
    }
  } catch (e) { /* стара версія Lampa */ }

  /* ================= button on card ================= */

  var ICON = '<svg viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg"><path d="M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zm6 4v8l6-4-6-4z"/></svg>';

  Lampa.Listener.follow('full', function (e) {
    if (e.type !== 'complite') return;
    var render = e.object.activity.render();
    if (render.find('.view--uaonline').length) return;
    var btn = $('<div class="full-start__button selector view--uaonline">' + ICON + '<span>UA Онлайн</span></div>');
    btn.on('hover:enter', function () { open(e.data.movie); });
    var after = render.find('.view--torrent');
    if (after.length) after.after(btn);
    else render.find('.full-start-new__buttons, .full-start__buttons').first().append(btn);
  });

  window.uaonline_debug = { SOURCES: SOURCES, match: match, parsePlayer: parsePlayer, parsePlaylist: parsePlaylist, extractStream: extractStream, open: open };
})();
